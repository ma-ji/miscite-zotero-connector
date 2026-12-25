/**
 * Two computers of one person, each with its own Zotero and its own record of
 * what was synced. They share a miscite account and, if they are to, Zotero Sync.
 */
import assert from "node:assert/strict";
import { mock } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { noteHtmlToPlainText } from "../../src/modules/field-mapper";
import {
  SyncEngine,
  type SyncOptions,
  type SyncResult,
} from "../../src/modules/sync-engine";
import {
  flushSyncState,
  getPendingZoteroKeys,
  getSyncStateFilePath,
  handleDeleteNotification,
  initSyncState,
  resetSyncStateStore,
} from "../../src/modules/sync-state";
import { FakeServer, httpError } from "./fake-server";
import {
  MockZoteroCollection,
  MockZoteroEnv,
  MockZoteroItem,
  formatSqlUtc,
  type MockCreator,
} from "./zotero-mock";

const SEP = " / ";

type Json = undefined | null | boolean | number | string | Json[] | Tree;
interface Tree {
  [name: string]: Json;
}

const isTree = (value: Json): value is Tree =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What two computers have made of `was`; `mine` if both changed one thing. */
function merge(was: Json, mine: Json, theirs: Json): Json {
  if (isDeepStrictEqual(was, theirs)) return mine;
  if (isDeepStrictEqual(was, mine)) return theirs;
  if (!isTree(mine) || !isTree(theirs)) return mine ?? theirs;
  const names = new Set([...Object.keys(mine), ...Object.keys(theirs)]);
  const before = isTree(was) ? was : {};
  const merged: Tree = {};
  for (const name of names) {
    // Zotero takes the date of the edit that zotero.org got first
    const value =
      name === "dateModified"
        ? theirs[name]
        : merge(before[name], mine[name], theirs[name]);
    if (value !== undefined) merged[name] = value;
  }
  return merged;
}

const linesOf = (text: string): string[] => text.split("\n").filter(Boolean);

/** The website, or the Zotero of one computer: what the user finds there. */
interface Library {
  titles(): string[];
  /** All lines of the notes of a reference. */
  notes(title: string): string[];
  folders(title: string): string[];
  pdfs(title: string): string[];
  /** The abstract and the journal. */
  fields(title: string): [abstract: string, journal: string];
  folderPaths(): string[];
}

class Website implements Library {
  constructor(private readonly server: FakeServer) {}

  private item(title: string) {
    const item = this.server.byTitle(title);
    assert.ok(item, `"${title}" is not on the website`);
    return item;
  }

  titles = (): string[] =>
    Array.from(this.server.items.values(), ({ title }) => title).sort();

  notes = (title: string): string[] => linesOf(this.item(title).notes ?? "");

  folders = (title: string): string[] =>
    this.item(title)
      .collection_ids.map((id) => this.server.collections.get(id)!.name)
      .sort();

  pdfs = (title: string): string[] =>
    this.server.fileTexts(this.item(title).id);

  fields = (title: string): [string, string] => {
    const item = this.item(title);
    return [item.abstract ?? "", item.source_display_name ?? ""];
  };

  folderPaths = (): string[] =>
    Array.from(this.server.collections.values())
      .filter((folder) => !folder.is_system)
      .map(({ name }) => name)
      .sort();
}

export class Computer implements Library {
  readonly env: MockZoteroEnv;
  /** What this Zotero and zotero.org had in common after the last Zotero Sync. */
  private synced: Tree = {};

  constructor(
    private readonly pair: TwoComputers,
    firstId: number,
  ) {
    this.env = new MockZoteroEnv(firstId);
    this.env.bumpDateModifiedOnSave = true;
  }

  // ── What the user sees in this Zotero ──────────────────────────────

  private living(): MockZoteroItem[] {
    return Array.from(this.env.items.values()).filter(
      (item) => item.isRegularItem() && !item.deleted,
    );
  }

  titles(): string[] {
    return this.living()
      .map((item) => item.getField("title"))
      .sort();
  }

  item(title: string, isInTrash = false): MockZoteroItem {
    const item = Array.from(this.env.items.values()).find(
      (i) => i.getField("title") === title && i.deleted === isInTrash,
    );
    assert.ok(item, `"${title}" is not there`);
    return item;
  }

  notes(title: string): string[] {
    return this.item(title)
      .getNotes()
      .flatMap((id) =>
        linesOf(noteHtmlToPlainText(this.env.items.get(id)!.getNote())),
      );
  }

  folders(title: string): string[] {
    return this.item(title)
      .getCollections()
      .map((id) => this.path(this.env.collections.get(id)!))
      .sort();
  }

  pdfs(title: string): string[] {
    return this.item(title)
      .getAttachments()
      .map((id) => this.env.files.get(this.env.items.get(id)!.filePath!)!)
      .map((bytes) => new TextDecoder().decode(bytes))
      .sort();
  }

  fields(title: string): [string, string] {
    const item = this.item(title);
    return [item.getField("abstractNote"), item.getField("publicationTitle")];
  }

  folderPaths(): string[] {
    return Array.from(this.env.collections.values())
      .filter((folder) => !folder.deleted && folder.parentKey)
      .map((folder) => this.path(folder))
      .filter((path) => !["Unfiled", "Readlist"].includes(path))
      .sort();
  }

  folder(path: string): MockZoteroCollection {
    const folder = Array.from(this.env.collections.values()).find(
      (c) => !c.deleted && this.path(c) === path,
    );
    assert.ok(folder, `there is no folder "${path}"`);
    return folder;
  }

  private path(folder: MockZoteroCollection): string {
    const parent = Array.from(this.env.collections.values()).find(
      (c) => c.key === folder.parentKey,
    );
    return !parent?.parentKey
      ? folder.name
      : this.path(parent) + SEP + folder.name;
  }

  // ── What the user does here ────────────────────────────────────────

  /** Later on, somebody does something on this computer. */
  private async act(action: () => void | Promise<unknown>): Promise<void> {
    await this.pair.use(this);
    mock.timers.tick(60_000);
    await action();
  }

  private report(event: string, type: string, id: string | number): void {
    handleDeleteNotification(event, type, [id], {});
  }

  addReference(
    title: string,
    {
      folder = "Readlist",
      creators = [],
      ...fields
    }: { folder?: string; creators?: MockCreator[]; [field: string]: any } = {},
  ): Promise<void> {
    return this.act(() => {
      const item = this.env.addItem({
        fields: { title, date: "2019", ...fields },
        creators,
        dateAdded: formatSqlUtc(new Date()),
      });
      this.putIn(item, this.folder(folder));
    });
  }

  edit(title: string, fields: Record<string, string>): Promise<void> {
    return this.act(async () => {
      const item = this.item(title);
      for (const [field, value] of Object.entries(fields)) {
        item.setField(field, value);
      }
      await item.saveTx();
      this.report("modify", "item", item.id);
    });
  }

  addNote(title: string, noteText: string): Promise<void> {
    return this.addChild(title, { itemType: "note", noteText });
  }

  editNote(title: string, from: string, to: string): Promise<void> {
    return this.act(async () => {
      const note = this.note(title, from);
      note.setNote(note.getNote().replace(from, to));
      await note.saveTx();
    });
  }

  private note(title: string, text: string): MockZoteroItem {
    return this.item(title)
      .getNotes()
      .map((id) => this.env.items.get(id)!)
      .find((note) => note.getNote().includes(text))!;
  }

  addPdf(title: string, text: string, name = `${text}.pdf`): Promise<void> {
    const filePath = `/zotero/${name}`;
    this.env.files.set(filePath, new TextEncoder().encode(text));
    return this.addChild(title, {
      itemType: "attachment",
      filePath,
      attachmentFilename: name,
    });
  }

  private addChild(
    title: string,
    init: Parameters<MockZoteroEnv["addItem"]>[0],
  ): Promise<void> {
    return this.act(() => {
      const { key } = this.item(title);
      const dateModified = formatSqlUtc(new Date());
      this.env.addItem({ ...init, parentKey: key, dateModified });
      this.linkChildren();
    });
  }

  /** Trash a reference, or one of several copies of it. */
  trash(title: string, copy = 0): Promise<void> {
    const isIt = (item: MockZoteroItem) => item.getField("title") === title;
    return this.trashItem(() => this.living().filter(isIt)[copy]);
  }

  trashNote(title: string, text: string): Promise<void> {
    return this.trashItem(() => this.note(title, text));
  }

  trashPdf(title: string, index: number): Promise<void> {
    return this.trashItem(
      () => this.env.items.get(this.item(title).getAttachments()[index])!,
    );
  }

  private trashItem(find: () => MockZoteroItem): Promise<void> {
    return this.act(() => {
      const item = find();
      item.deleted = true;
      this.report("trash", "item", item.id);
    });
  }

  restore(title: string): Promise<void> {
    return this.act(() => {
      const item = this.item(title, true);
      item.deleted = false;
      this.report("modify", "item", item.id);
    });
  }

  move(title: string, from: string, to: string): Promise<void> {
    return this.act(() => {
      this.putIn(this.item(title), this.folder(to));
      this.removeFrom(this.folder(from), title);
    });
  }

  takeOut(title: string, from: string): Promise<void> {
    return this.act(() => this.removeFrom(this.folder(from), title));
  }

  private removeFrom({ id }: MockZoteroCollection, title: string): void {
    const item = this.item(title);
    item.removeFromCollection(id);
    this.report("remove", "collection-item", `${id}-${item.id}`);
  }

  private putIn(item: MockZoteroItem, { id }: MockZoteroCollection): void {
    item.addToCollection(id);
    this.report("add", "collection-item", `${id}-${item.id}`);
  }

  addFolder(name: string, parent = "miscite.review"): Promise<void> {
    return this.act(() => {
      this.env.addCollection({ name, parentKey: this.folder(parent).key });
    });
  }

  renameFolder(path: string, name: string): Promise<void> {
    return this.act(() => {
      const folder = this.folder(path);
      folder.name = name;
      this.report("modify", "collection", folder.id);
    });
  }

  moveFolder(path: string, parent = "miscite.review"): Promise<void> {
    return this.act(() => {
      const folder = this.folder(path);
      folder.parentKey = this.folder(parent).key;
      this.report("modify", "collection", folder.id);
    });
  }

  trashFolder(path: string): Promise<void> {
    return this.act(() => {
      const folder = this.folder(path);
      for (const { id } of [folder, ...folder.getDescendents()]) {
        this.env.collections.get(id)!.deleted = true;
      }
      this.report("trash", "collection", folder.id);
    });
  }

  // ── Syncs ──────────────────────────────────────────────────────────

  /** This connector syncs with miscite. */
  async syncMiscite(options?: SyncOptions): Promise<SyncResult> {
    let result: SyncResult | undefined;
    await this.act(async () => {
      const api = this.pair.server.api();
      result = await new SyncEngine().sync(api, options);
    });
    return result!;
  }

  /** The file with the record of the last sync is gone. */
  async loseRecord(): Promise<void> {
    await this.pair.use(this);
    await flushSyncState();
    this.env.files.delete(getSyncStateFilePath()!);
    resetSyncStateStore();
    await initSyncState();
  }

  /** Zotero is closed in a sync that has just sent this call to miscite. */
  async closeAfter(call: string): Promise<void> {
    const { server } = this.pair;
    const path = getSyncStateFilePath()!;
    let saved: Uint8Array | undefined;
    server.failure = (entry) => {
      if (saved) return httpError(0);
      if (entry.startsWith(call)) saved = this.env.files.get(path);
      return undefined;
    };
    await assert.rejects(this.syncMiscite());
    server.failure = () => undefined;
    this.env.files.set(path, saved!);
    resetSyncStateStore();
    await initSyncState();
  }

  setUpZoteroSync(): void {
    this.env.zoteroSyncUserID = 7;
    this.env.zoteroSyncCredentials = true;
  }

  /** This Zotero syncs with zotero.org, if that is set up. */
  syncZotero(): Promise<void> {
    if (!this.env.zoteroSyncCredentials) return Promise.resolve();
    return this.act(() => {
      const mine = this.read();
      const merged = merge(this.synced, mine, this.pair.zoteroOrg) as Tree;
      for (const [key, object] of Object.entries(merged)) {
        if (!isTree(object) || object.isFolder) continue;
        if (isDeepStrictEqual(object, this.pair.zoteroOrg[key])) continue;
        object.version = ++this.pair.zoteroVersion;
      }
      this.write(mine, merged);
      this.pair.zoteroOrg = merged;
      this.synced = merged;
      this.env.zoteroLastSync = new Date();
    });
  }

  /** Numbers and keys of the references that wait for the other computer. */
  async awaited(): Promise<Record<string, string>> {
    await this.pair.use(this);
    return getPendingZoteroKeys();
  }

  /** Everything in this Zotero by its key, as Zotero Sync passes it on. */
  private read(): Tree {
    const { items, collections, files } = this.env;
    const library: Tree = {};
    for (const { key, name, parentKey, deleted } of collections.values()) {
      library[key] = { isFolder: true, name, parentKey, deleted };
    }
    for (const item of items.values()) {
      const { filePath, attachmentFilename, itemType, parentKey } = item;
      const { deleted, dateAdded, dateModified, noteText, version } = item;
      const folders = item.collections.map((id) => collections.get(id)?.key);
      library[item.key] = {
        ...{ itemType, parentKey, deleted, dateAdded, dateModified },
        ...{ noteText, version, filePath, attachmentFilename },
        content: new TextDecoder().decode(
          files.get(filePath ?? "") ?? new Uint8Array(),
        ),
        fields: { ...item.fields },
        creators: item.creators.map((creator) => ({ ...creator })),
        folders: Object.fromEntries(folders.map((key) => [key, true])),
      };
    }
    return library;
  }

  /** Make `library` of this Zotero, and report what changes as Zotero does. */
  private write(before: Tree, library: Tree): void {
    const { items, collections, files } = this.env;
    const events: Array<[event: string, type: string, id: string | number]> =
      [];
    const keys: Record<number, { key: string }> = {};
    const find = <T extends { key: string }>(
      all: Map<number, T>,
      key: string,
    ) => Array.from(all.values()).find((object) => object.key === key);
    const erase = (type: string, all: Map<number, { key: string }>): void => {
      for (const [id, { key }] of Array.from(all)) {
        if (library[key]) continue;
        all.delete(id);
        keys[id] = { key };
        events.push(["delete", type, id]);
      }
    };
    erase("item", items);
    erase("collection", collections);
    for (const { itemIds } of collections.values()) {
      for (const id of itemIds) if (!items.has(id)) itemIds.delete(id);
    }
    for (const item of items.values()) {
      item.collections = item.collections.filter((id) => collections.has(id));
    }
    const entries = Object.entries(library) as Array<[string, any]>;
    const noteChange = (type: string, id: number, key: string): void => {
      const [was, is] = [before[key] as Tree | undefined, library[key] as Tree];
      if (!was || isDeepStrictEqual(was, is)) return;
      const isTrashed = is.deleted && !was.deleted;
      events.push([isTrashed ? "trash" : "modify", type, id]);
    };
    for (const [key, { isFolder, name, parentKey, deleted }] of entries) {
      if (!isFolder) continue;
      const folder =
        find(collections, key) ?? this.env.addCollection({ key, name });
      Object.assign(folder, { name, parentKey, deleted });
      noteChange("collection", folder.id, key);
    }
    for (const [key, entry] of entries) {
      if (entry.isFolder) continue;
      const { content, folders, fields, creators, ...parts } = entry;
      const item =
        find(items, key) ?? this.env.addItem({ key, itemType: entry.itemType });
      Object.assign(item, parts, {
        fields: { ...fields },
        creators: [...creators],
      });
      if (parts.filePath) {
        files.set(parts.filePath, new TextEncoder().encode(content));
      }
      noteChange("item", item.id, key);
      for (const folder of collections.values()) {
        const isIn = item.collections.includes(folder.id);
        const place = `${folder.id}-${item.id}`;
        if (folders[folder.key] && !isIn) {
          item.addToCollection(folder.id);
          events.push(["add", "collection-item", place]);
        } else if (!folders[folder.key] && isIn) {
          item.removeFromCollection(folder.id);
          events.push(["remove", "collection-item", place]);
        }
      }
    }
    this.linkChildren();
    for (const [event, type, id] of events) {
      const extraData = { ...keys, skipAutoSync: true };
      handleDeleteNotification(event, type, [id], extraData);
    }
  }

  /** Notes and attachments know their item: tell the items as well. */
  private linkChildren(): void {
    const all = Array.from(this.env.items.values());
    for (const item of all) {
      const children = all.filter((child) => child.parentKey === item.key);
      const isNote = (child: MockZoteroItem) => child.itemType === "note";
      item.notes = children.filter(isNote).map(({ id }) => id);
      item.attachments = children
        .filter((child) => !isNote(child))
        .map(({ id }) => id);
    }
  }
}

export class TwoComputers {
  readonly server = new FakeServer();
  readonly website: Library = new Website(this.server);
  readonly a: Computer;
  readonly b: Computer;
  zoteroOrg: Tree = {};
  zoteroVersion = 0;
  private current?: Computer;

  constructor(hasZoteroSync: boolean) {
    this.a = new Computer(this, 1_000);
    this.b = new Computer(this, 5_000);
    if (!hasZoteroSync) return;
    for (const computer of [this.a, this.b]) computer.setUpZoteroSync();
  }

  /** Both are set up, and have synced. */
  async start(): Promise<this> {
    await this.a.syncMiscite();
    await this.a.syncZotero();
    await this.b.syncZotero();
    await this.b.syncMiscite();
    return this;
  }

  /** The connector and Zotero's globals are those of one computer at a time. */
  async use(computer: Computer): Promise<void> {
    if (this.current === computer) return;
    if (this.current) await flushSyncState();
    this.current = computer;
    computer.env.installGlobals();
    await initSyncState();
  }

  /** Both computers go on syncing until nothing is left to do. */
  async settle(): Promise<void> {
    for (let round = 0; round < 3; round++) {
      for (const computer of [this.a, this.b]) {
        await computer.syncZotero();
        await computer.syncMiscite();
        await computer.syncZotero();
      }
    }
  }

  /** The website and both computers show the same. */
  everywhere<T>(read: (library: Library) => T, expected: T): void {
    const libraries = { website: this.website, a: this.a, b: this.b };
    const found = Object.entries(libraries).map(([name, library]) => [
      name,
      read(library),
    ]);
    const wanted = Object.keys(libraries).map((name) => [name, expected]);
    assert.deepEqual(Object.fromEntries(found), Object.fromEntries(wanted));
  }

  /** Change a reference on the website. */
  editOnWebsite(
    title: string,
    fields: Parameters<FakeServer["edit"]>[1],
  ): void {
    mock.timers.tick(60_000);
    this.server.edit(this.server.byTitle(title)!.id, fields);
  }

  async deleteOnWebsite(title: string): Promise<void> {
    mock.timers.tick(60_000);
    await this.server.api().deleteItem(this.server.byTitle(title)!.id);
  }
}
