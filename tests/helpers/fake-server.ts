import type {
  CreateItemRequest,
  DeletedCollectionTombstone,
  DeletedItemTombstone,
  MisciteApiClient,
  MisciteCollection,
  MisciteFile,
  MisciteItem,
  UpdateCollectionRequest,
  UpdateItemRequest,
} from "../../src/modules/miscite-api";
import { isSameWork } from "../../src/modules/same-work";
import { makeStrictGeckoXhr, sha256Of } from "./zotero-mock";

const SEP = " / ";
export const UNFILED_ID = 10;
export const READLIST_ID = 11;

export function httpError(status: number, response: unknown = {}): Error {
  return Object.assign(new Error(`HTTP ${status}`), {
    status,
    xmlhttp: makeStrictGeckoXhr({ status, responseType: "json", response }),
  });
}

/** Title as the server compares it: no markup, single spaces, no case. */
const titleKey = (title: string): string =>
  title
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** What a PUT has to change for `updated_at` to move. */
const content = (item: MisciteItem): string =>
  JSON.stringify([
    item.title,
    item.doi,
    item.openalex_id,
    item.authors,
    item.source_display_name,
    item.publication_year,
    item.abstract,
    item.notes,
    item.payload,
    [...item.collection_ids].sort(),
  ]);

/** What the user may correct. The server notes what it was, and when. */
const correctable = (item: MisciteItem): Partial<MisciteItem> => ({
  title: item.title,
  doi: item.doi,
  authors: item.authors,
  source_display_name: item.source_display_name,
  publication_year: item.publication_year,
  abstract: (item.abstract ?? "").replace(/\s+/g, " "),
});

/**
 * In-memory miscite library that follows the server rules the connector relies
 * on (`routes/api_sync.py`): deletes are permanent, take the files along and
 * leave tombstones; Zotero keys are durable; notes are plain text cut at 8,000
 * characters; titles lose their markup; a PUT blanks a field only when
 * `clear_fields` names it; `updated_at` moves only when something changed.
 */
export class FakeServer {
  userId = "u1";
  /** From before `known_ids`; also matches by title and year alone. */
  isOld = false;
  pageSize = 100;
  items = new Map<number, MisciteItem>();
  collections = new Map<number, MisciteCollection>();
  files = new Map<number, { file: MisciteFile; bytes: Uint8Array }>();
  /** Files that somebody deleted, alone or together with their reference. */
  deletedFileIds = new Set<number>();
  deletedItems: DeletedItemTombstone[] = [];
  deletedCollections: DeletedCollectionTombstone[] = [];
  /** Method and argument of every call that was made, in order. */
  calls: string[] = [];
  /** The server's own clock; that of the computer may be wrong. */
  clock = (): number => Date.now();
  /** Set to make calls fail: gets the entry in `calls`, returns the error. */
  failure: (call: string) => Error | undefined = () => undefined;
  nextId = 1000;
  private lastTick = 0;

  constructor() {
    this.addCollection({
      id: UNFILED_ID,
      name: "Unfiled",
      is_default: true,
      is_system: true,
    });
    this.addCollection({ id: READLIST_ID, name: "Readlist", is_system: true });
  }

  /** Server time: the clock, but never the same instant twice. */
  now(): string {
    this.lastTick = Math.max(this.clock(), this.lastTick + 1);
    return new Date(this.lastTick).toISOString();
  }

  /** Saves the database; the returned function puts it back, as after a crash. */
  backup(): () => void {
    const copy = structuredClone({
      items: this.items,
      collections: this.collections,
      files: this.files,
      deletedFileIds: this.deletedFileIds,
      deletedItems: this.deletedItems,
      deletedCollections: this.deletedCollections,
      nextId: this.nextId,
    });
    return () => void Object.assign(this, structuredClone(copy));
  }

  addCollection(init: Partial<MisciteCollection> & { name: string }) {
    const at = this.now();
    const col: MisciteCollection = {
      id: this.nextId++,
      description: null,
      is_default: false,
      is_system: false,
      created_at: at,
      updated_at: at,
      ...init,
    };
    this.collections.set(col.id, col);
    return col;
  }

  addItem(init: Partial<MisciteItem> = {}): MisciteItem {
    const at = this.now();
    const item: MisciteItem = {
      id: this.nextId++,
      openalex_id: null,
      doi: null,
      title: "Untitled",
      authors: [],
      source_display_name: null,
      publication_year: null,
      work_type: "article",
      notes: null,
      abstract: null,
      cited_by_count: null,
      fwci: null,
      payload: {},
      collection_ids: [UNFILED_ID],
      created_at: at,
      updated_at: at,
      collections_updated_at: at,
      ...init,
    };
    this.items.set(item.id, item);
    return item;
  }

  addFile(itemId: number, filename: string, text: string): MisciteFile {
    const bytes = new TextEncoder().encode(text);
    const file: MisciteFile = {
      id: this.nextId++,
      item_id: itemId,
      filename,
      content_type: "application/pdf",
      file_size: bytes.byteLength,
      sha256: sha256Of(bytes),
      source: "upload",
      created_at: this.now(),
    };
    this.files.set(file.id, { file, bytes });
    this.items.get(itemId)!.updated_at = this.now();
    return file;
  }

  /** Give a folder another name or place; those in it go with it. */
  renameFolder(id: number, name: string): void {
    const { name: was, is_system: isSystem } = this.collections.get(id)!;
    const all = Array.from(this.collections.values());
    const moved = all.filter((c) => `${c.name}${SEP}`.startsWith(was + SEP));
    const names = moved.map((c) => name + c.name.slice(was.length));
    const isTaken = all.some(
      (c) => !moved.includes(c) && names.includes(c.name),
    );
    if (isSystem) throw httpError(403);
    if (isTaken || name.startsWith(was + SEP)) throw httpError(422);
    const at = this.now();
    moved.forEach((c, i) =>
      Object.assign(c, { name: names[i], updated_at: at }),
    );
  }

  /** As `updateItem` does for references: one folder has one Zotero key. */
  private bindFolder(
    col: MisciteCollection,
    key: string | null | undefined,
    isForced = false,
  ): void {
    const owned = col.zotero_collection_key;
    if (!key || key === owned) return;
    if (owned && !isForced) {
      throw httpError(409, {
        existing_zotero_collection_key: owned,
        data: structuredClone(col),
      });
    }
    const holder = Array.from(this.collections.values()).find(
      (c) => c.zotero_collection_key === key,
    );
    if (holder) {
      throw httpError(409, {
        existing_zotero_collection_key: key,
        conflicting_collection_id: holder.id,
      });
    }
    col.zotero_collection_key = key;
    this.deletedCollections = this.deletedCollections.filter(
      (t) => t.zotero_collection_key !== key,
    );
  }

  /** Remove a file the way its owner does on the website. */
  removeFile(id: number): void {
    const { file } = this.files.get(id)!;
    this.files.delete(id);
    this.deletedFileIds.add(id);
    const item = this.items.get(file.item_id);
    if (item) item.updated_at = this.now();
  }

  /** Replace a file the way the website does: the new one gets a new ID. */
  replaceFile(id: number, text: string): MisciteFile {
    const { file } = this.files.get(id)!;
    this.removeFile(id);
    return this.addFile(file.item_id, file.filename, text);
  }

  /** What the files of one reference say, or all files. */
  fileTexts(itemId?: number): string[] {
    return Array.from(this.files.values())
      .filter(({ file }) => itemId === undefined || file.item_id === itemId)
      .map(({ bytes }) => new TextDecoder().decode(bytes))
      .sort();
  }

  /** Change an item the way its page on the website does. */
  edit(id: number, fields: Partial<MisciteItem>): void {
    const notes = fields.notes && { notes: fields.notes.slice(0, 8000) };
    const at = this.now();
    const item = this.items.get(id)!;
    this.change(item, { ...fields, ...notes, updated_at: at }, at);
  }

  /** Write to an item what the user edited, and note what was there before. */
  private change(
    item: MisciteItem,
    fields: Partial<MisciteItem>,
    at: string | null,
  ): void {
    const before = correctable(item);
    Object.assign(item, fields);
    const after = correctable(item);
    const corrections = { ...item.corrections };
    for (const [field, was] of Object.entries(before)) {
      const now = after[field as keyof MisciteItem];
      if (JSON.stringify(was) === JSON.stringify(now)) continue;
      corrections[field] = { was: corrections[field]?.was || was, at };
    }
    item.corrections = corrections;
  }

  /** The time of an edit in Zotero. Version 0.3.3 does not send it. */
  private editTime(body: { edited_at?: string | null }): string | null {
    const now = this.now();
    const { edited_at: at = now } = body;
    return at && at > now ? now : at;
  }

  byTitle(title: string): MisciteItem | undefined {
    return Array.from(this.items.values()).find((i) => i.title === title);
  }

  private stored(fields: Partial<MisciteItem>): Partial<MisciteItem> {
    const out: Partial<MisciteItem> = {};
    if (fields.title) {
      out.title = fields.title.replace(/<[^>]+>/g, "").trim();
    }
    if (fields.doi) out.doi = fields.doi;
    if (fields.openalex_id) out.openalex_id = fields.openalex_id;
    if (fields.authors?.length) {
      const names = new Map(fields.authors.map((n) => [n.toLowerCase(), n]));
      out.authors = Array.from(names.values());
    }
    if (fields.source_display_name) {
      out.source_display_name = fields.source_display_name;
    }
    if (fields.publication_year) out.publication_year = fields.publication_year;
    // The server keeps one abstract, in the payload; the one sent there counts.
    const abstract = fields.payload?.abstract || fields.abstract;
    if (abstract) out.abstract = String(abstract);
    if (fields.notes) out.notes = fields.notes.trim().slice(0, 8000);
    if (fields.zotero_item_key) out.zotero_item_key = fields.zotero_item_key;
    return out;
  }

  private file(item: MisciteItem, ids: number[] | undefined): void {
    if (!ids) return;
    const before = JSON.stringify([...item.collection_ids].sort());
    const next = ids.filter((id) => this.collections.has(id));
    item.collection_ids = next.length > 0 ? next : [UNFILED_ID];
    if (JSON.stringify([...item.collection_ids].sort()) !== before) {
      item.collections_updated_at = this.now();
    }
  }

  /** The item a POST writes to: same Zotero key, identifier, or work. */
  private find(body: CreateItemRequest): MisciteItem | undefined {
    const all = Array.from(this.items.values());
    const key = body.zotero_item_key;
    const byKey = key && all.find((i) => i.zotero_item_key === key);
    if (byKey) return byKey;
    const sharesId = (i: MisciteItem) =>
      Boolean(i.doi && i.doi.toLowerCase() === body.doi?.toLowerCase()) ||
      Boolean(i.openalex_id && i.openalex_id === body.openalex_id);
    // A chapter often carries the DOI of its book.
    const isChapter = (i: { work_type?: string | null }) =>
      i.work_type === "book-chapter";
    const byId = all.find(
      (i) =>
        sharesId(i) &&
        (this.isOld ||
          !(isChapter(i) || isChapter(body)) ||
          isSameWork(i, body)),
    );
    if (byId || !this.isOld) {
      return byId ?? all.find((i) => !sharesId(i) && isSameWork(i, body));
    }
    const title = titleKey(body.title ?? "");
    const same = all.filter((i) => titleKey(i.title) === title);
    const year = body.publication_year;
    if (!year) return same[0];
    return (
      same.find((i) => i.publication_year === year) ??
      same.find((i) => !i.publication_year)
    );
  }

  private get(id: number): MisciteItem {
    const item = this.items.get(id);
    if (item) return item;
    const gone = this.deletedItems.find((t) => t.id === id);
    if (!gone) throw httpError(404);
    throw httpError(410, {
      deleted: true,
      item_id: id,
      deleted_at: gone.deleted_at,
    });
  }

  private alreadyDeleted() {
    return { ok: true, already_deleted: true, server_time: this.now() };
  }

  private envelope<T>(data: T, extra: object = {}) {
    return {
      data: structuredClone(data),
      server_time: this.now(),
      has_more: false,
      ...extra,
    };
  }

  api(): MisciteApiClient {
    const calls: Record<string, (...args: any[]) => unknown> = {
      testConnection: () => ({
        user_id: this.userId,
        email: `${this.userId}@example.com`,
      }),
      listCollections: () =>
        this.envelope(Array.from(this.collections.values()), {
          deleted_collections: structuredClone(this.deletedCollections),
        }),
      createCollection: (name: string, _description, opts = {}) => {
        const key = opts.zotero_collection_key;
        const all = Array.from(this.collections.values());
        const found =
          all.find((c) => key && c.zotero_collection_key === key) ??
          all.find((c) => c.name === name) ??
          all.find((c) => c.name.toLowerCase() === name.toLowerCase());
        if (found) {
          this.bindFolder(found, key, opts.force_relink);
          return this.envelope(found);
        }
        const wasDeleted = this.deletedCollections.some(
          (t) => key && t.zotero_collection_key === key,
        );
        if (wasDeleted && !opts.allow_resurrect) {
          throw httpError(410, { deleted: true });
        }
        const col = this.addCollection({ name });
        this.bindFolder(col, key);
        return this.envelope(col);
      },
      updateCollection: (id: number, fields: UpdateCollectionRequest) => {
        const col = this.collections.get(id);
        if (!col) {
          const isDeleted = this.deletedCollections.some((t) => t.id === id);
          throw httpError(isDeleted ? 410 : 404);
        }
        const { zotero_collection_key: key, name } = fields;
        this.bindFolder(col, key, fields.force_relink);
        if (name && name !== col.name) this.renameFolder(id, name);
        return this.envelope(col);
      },
      deleteCollection: (id: number) => {
        if (!this.collections.has(id)) return this.alreadyDeleted();
        const { name } = this.collections.get(id)!;
        for (const col of Array.from(this.collections.values())) {
          if (col.name !== name && !col.name.startsWith(name + SEP)) continue;
          this.collections.delete(col.id);
          this.deletedCollections.push({
            id: col.id,
            zotero_collection_key: col.zotero_collection_key,
            deleted_at: this.now(),
          });
        }
        for (const item of this.items.values()) {
          const left = item.collection_ids.filter((c) =>
            this.collections.has(c),
          );
          if (left.length === item.collection_ids.length) continue;
          item.updated_at = this.now();
          this.file(item, left);
        }
        return { ok: true, server_time: this.now() };
      },
      listItems: (since?: string, cursor?: string, includeDeleted = false) => {
        const at = this.now();
        const place = (i: MisciteItem) => `${i.updated_at}|${i.id}`;
        const rows = Array.from(this.items.values())
          .filter((i) => !since || i.updated_at > since)
          .filter((i) => !cursor || place(i) > cursor)
          .sort((a, b) => (place(a) < place(b) ? -1 : 1));
        const page = rows.slice(0, this.pageSize);
        const hasMore = rows.length > page.length;
        const gone = this.deletedItems.filter((t) =>
          since ? t.deleted_at! > since : includeDeleted,
        );
        return {
          data: structuredClone(page),
          server_time: at,
          has_more: hasMore,
          next_cursor: hasMore ? place(page[page.length - 1]) : null,
          // Only with the first page, and only for who asks.
          ...(!cursor && (since || includeDeleted)
            ? {
                deleted_ids: gone.map((t) => t.id),
                deleted_items: structuredClone(gone),
              }
            : {}),
        };
      },
      getItem: (id: number) => {
        if (!this.items.has(id)) throw httpError(404);
        return this.envelope(this.items.get(id));
      },
      createItem: (body: CreateItemRequest) => {
        if (!body.title?.trim()) throw httpError(422);
        const key = body.zotero_item_key;
        let item = this.find(body);
        if (item?.zotero_item_key && item.zotero_item_key !== key) {
          throw httpError(409, {
            existing_zotero_item_key: item.zotero_item_key,
            data: structuredClone(item),
          });
        }
        const gone = this.deletedItems.find((t) => t.zotero_item_key === key);
        if (!item && gone && !body.allow_resurrect) {
          throw httpError(410, {
            deleted: true,
            zotero_item_key: key,
            deleted_at: gone.deleted_at,
          });
        }
        this.deletedItems = this.deletedItems.filter(
          (t) => t.zotero_item_key !== key,
        );
        const isNew = !item;
        item ??= this.addItem({
          title: "",
          work_type: body.work_type || "article",
        });
        this.change(item, this.stored(body), this.editTime(body));
        item.payload = { ...item.payload, ...body.payload };
        this.file(item, body.collection_ids);
        item.updated_at = this.now();
        if (isNew) {
          item.created_at = item.updated_at;
          item.collections_updated_at = item.updated_at;
        }
        return this.envelope(item);
      },
      updateItem: (id: number, body: UpdateItemRequest) => {
        const item = this.get(id);
        const key = body.zotero_item_key;
        const owned = item.zotero_item_key;
        if (key && owned && owned !== key && !body.force_relink) {
          throw httpError(409, {
            existing_zotero_item_key: owned,
            data: structuredClone(item),
          });
        }
        const holder = Array.from(this.items.values()).find(
          (i) => i !== item && key && i.zotero_item_key === key,
        );
        if (holder) {
          throw httpError(409, {
            existing_zotero_item_key: key,
            conflicting_item_id: holder.id,
          });
        }
        // A deleted reference that lives on under another number is not deleted
        this.deletedItems = this.deletedItems.filter(
          (t) => !key || t.zotero_item_key !== key,
        );
        const cleared: Partial<MisciteItem> = {};
        for (const f of body.clear_fields ?? []) {
          (cleared as Record<string, unknown>)[f] = f === "authors" ? [] : null;
        }
        if (body.notes === "") cleared.notes = null;
        const before = content(item);
        const fields = { ...this.stored(body), ...cleared };
        this.change(item, fields, this.editTime(body));
        item.payload = { ...item.payload, ...body.payload };
        this.file(item, body.collection_ids);
        if (content(item) !== before) item.updated_at = this.now();
        return this.envelope(item);
      },
      deleteItem: (id: number) => {
        if (!this.items.has(id)) return this.alreadyDeleted();
        const { zotero_item_key } = this.get(id);
        for (const { file } of Array.from(this.files.values())) {
          if (file.item_id === id) this.removeFile(file.id);
        }
        this.items.delete(id);
        this.deletedItems.push({ id, zotero_item_key, deleted_at: this.now() });
        return { ok: true, server_time: this.now() };
      },
      listItemFiles: (itemId: number, knownIds: number[] = []) => {
        if (!this.items.has(itemId)) throw httpError(404);
        const files = Array.from(this.files.values(), ({ file }) => file);
        const deleted = knownIds.filter((id) => this.deletedFileIds.has(id));
        return this.envelope(
          files.filter((file) => file.item_id === itemId),
          knownIds.length > 0 && !this.isOld ? { deleted_ids: deleted } : {},
        );
      },
      downloadFile: (id: number) => {
        if (!this.files.has(id)) throw httpError(404);
        return this.files.get(id)!.bytes;
      },
      uploadFile: (itemId: number, filename: string, _type, data) => {
        if (!this.items.has(itemId)) throw httpError(404);
        const sha256 = sha256Of(data);
        const twin = Array.from(this.files.values()).find(
          ({ file }) => file.item_id === itemId && file.sha256 === sha256,
        );
        const file =
          twin?.file ??
          this.addFile(itemId, filename, new TextDecoder().decode(data));
        const { updated_at } = this.items.get(itemId)!;
        return this.envelope(file, { item_updated_at: updated_at });
      },
      deleteFile: (id: number) => {
        if (!this.files.has(id)) throw httpError(404);
        const { item_id } = this.files.get(id)!.file;
        this.removeFile(id);
        return {
          ok: true,
          item_id,
          item_updated_at: this.items.get(item_id)?.updated_at,
          server_time: this.now(),
        };
      },
    };
    const api: Record<string, unknown> = {};
    for (const [name, call] of Object.entries(calls)) {
      api[name] = async (...args: unknown[]) => {
        const entry = `${name} ${args[0] ?? ""}`.trim();
        this.calls.push(entry);
        const error = this.failure(entry);
        if (error) throw error;
        return call(...args);
      };
    }
    return api as unknown as MisciteApiClient;
  }
}
