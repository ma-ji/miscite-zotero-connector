import { createHash } from "node:crypto";
import { basename, join as pathJoin } from "node:path";

const PREFS_PREFIX = "extensions.miscite-connector";

export interface MockItemInit {
  id?: number;
  key?: string;
  libraryID?: number;
  itemType?: string;
  itemTypeID?: number;
  deleted?: boolean;
  dateModified?: string;
  fields?: Record<string, string>;
  creators?: Array<{
    creatorType?: string;
    firstName?: string;
    lastName?: string;
    name?: string;
  }>;
  collections?: number[];
  attachments?: number[];
  notes?: number[];
  noteText?: string;
  filePath?: string | null;
  attachmentFilename?: string;
  attachmentContentType?: string;
  parentKey?: string | false;
  saveTxError?: Error;
}

export class MockZoteroItem {
  id: number;
  key: string;
  libraryID: number;
  itemType: string;
  itemTypeID: number;
  deleted: boolean;
  dateModified: string;
  fields: Record<string, string>;
  creators: Array<{
    creatorType?: string;
    firstName?: string;
    lastName?: string;
    name?: string;
  }>;
  collections: number[];
  attachments: number[];
  notes: number[];
  noteText: string;
  filePath: string | null;
  attachmentFilename: string;
  attachmentContentType: string;
  parentKey: string | false;
  saveTxError?: Error;

  constructor(env: MockZoteroEnv, init: MockItemInit = {}) {
    this.id = init.id ?? env.nextId();
    this.key = init.key ?? `KEY_${this.id}`;
    this.libraryID = init.libraryID ?? 1;
    this.itemType = init.itemType ?? "journalArticle";
    this.itemTypeID = init.itemTypeID ?? env.getItemTypeID(this.itemType);
    this.deleted = init.deleted ?? false;
    this.dateModified = init.dateModified ?? "2026-01-01T00:00:00Z";
    this.fields = { ...(init.fields ?? {}) };
    this.creators = [...(init.creators ?? [])];
    this.collections = [...(init.collections ?? [])];
    this.attachments = [...(init.attachments ?? [])];
    this.notes = [...(init.notes ?? [])];
    this.noteText = init.noteText ?? "";
    this.filePath = init.filePath ?? null;
    this.attachmentFilename = init.attachmentFilename ?? "";
    this.attachmentContentType =
      init.attachmentContentType ?? "application/pdf";
    this.parentKey = init.parentKey ?? false;
    this.saveTxError = init.saveTxError;
  }

  isRegularItem(): boolean {
    return this.itemType !== "attachment" && this.itemType !== "note";
  }

  isAttachment(): boolean {
    return this.itemType === "attachment";
  }

  getField(field: string): string {
    return this.fields[field] ?? "";
  }

  setField(field: string, value: string): void {
    this.fields[field] = value;
  }

  getCreatorsJSON() {
    return this.creators;
  }

  setCreators(
    creators: Array<{
      creatorType?: string;
      firstName?: string;
      lastName?: string;
      name?: string;
    }>,
  ): void {
    this.creators = creators;
  }

  getCollections(): number[] {
    return [...this.collections];
  }

  addToCollection(colId: number): void {
    if (!this.collections.includes(colId)) {
      this.collections.push(colId);
    }
  }

  removeFromCollection(colId: number): void {
    this.collections = this.collections.filter((id) => id !== colId);
  }

  getAttachments(): number[] {
    return [...this.attachments];
  }

  getNotes(): number[] {
    return [...this.notes];
  }

  getNote(): string {
    return this.noteText;
  }

  setNote(text: string): void {
    this.noteText = text;
  }

  async getFilePathAsync(): Promise<string | false> {
    return this.filePath ?? false;
  }

  async saveTx(): Promise<number> {
    if (this.saveTxError) throw this.saveTxError;
    return this.id;
  }
}

export interface MockCollectionInit {
  id?: number;
  key?: string;
  libraryID?: number;
  name: string;
  parentKey?: string | false;
  deleted?: boolean;
  dateModified?: string;
  itemIds?: number[];
  saveTxError?: Error;
  eraseTxError?: Error;
}

export class MockZoteroCollection {
  id: number;
  key: string;
  libraryID: number;
  name: string;
  parentKey: string | false;
  deleted: boolean;
  dateModified: string;
  itemIds: Set<number>;
  saveTxError?: Error;
  eraseTxError?: Error;
  private env: MockZoteroEnv;

  constructor(env: MockZoteroEnv, init: MockCollectionInit) {
    this.env = env;
    this.id = init.id ?? env.nextId();
    this.key = init.key ?? `COL_${this.id}`;
    this.libraryID = init.libraryID ?? 1;
    this.name = init.name;
    this.parentKey = init.parentKey ?? false;
    this.deleted = init.deleted ?? false;
    this.dateModified = init.dateModified ?? "2026-01-01T00:00:00Z";
    this.itemIds = new Set(init.itemIds ?? []);
    this.saveTxError = init.saveTxError;
    this.eraseTxError = init.eraseTxError;
  }

  hasItem(itemId: number): boolean {
    return this.itemIds.has(itemId);
  }

  addItem(itemId: number): void {
    this.itemIds.add(itemId);
  }

  getChildItems(asIDs?: boolean): number[] {
    if (asIDs) return Array.from(this.itemIds);
    return Array.from(this.itemIds);
  }

  getDescendents(
    _includeTrashed?: boolean,
    _type?: string,
  ): Array<{ id: number; type: string }> {
    const out: Array<{ id: number; type: string }> = [];
    const queue = [this.key];
    while (queue.length > 0) {
      const parentKey = queue.shift()!;
      for (const col of this.env.collections.values()) {
        if (!col.deleted && col.parentKey === parentKey) {
          out.push({ id: col.id, type: "collection" });
          queue.push(col.key);
        }
      }
    }
    return out;
  }

  async saveTx(): Promise<number> {
    if (this.saveTxError) throw this.saveTxError;
    this.env.collections.set(this.id, this);
    return this.id;
  }

  async eraseTx(): Promise<void> {
    if (this.eraseTxError) throw this.eraseTxError;
    this.deleted = true;
    this.env.collections.delete(this.id);
  }
}

export type MockHttpHandler = (
  method: string,
  url: string,
  options?: Record<string, unknown>,
) => Promise<{ response: unknown; status?: number }>;

export class MockZoteroEnv {
  private _idCounter = 100;
  prefs = new Map<string, unknown>();
  prefGetCounts = new Map<string, number>();
  items = new Map<number, MockZoteroItem>();
  collections = new Map<number, MockZoteroCollection>();
  files = new Map<string, Uint8Array>();
  logs: unknown[][] = [];
  httpHandler: MockHttpHandler | null = null;
  httpCalls: Array<{
    method: string;
    url: string;
    options?: Record<string, unknown>;
  }> = [];
  private itemTypeMap = new Map<number, string>([
    [1, "journalArticle"],
    [2, "book"],
    [3, "conferencePaper"],
    [4, "preprint"],
    [5, "attachment"],
    [6, "note"],
  ]);

  constructor() {
    this.setPref("apiToken", "test-token");
    this.setPref("lastSyncTime", "");
    this.setPref("pushWatermark", "");
    this.setPref("rootCollectionId", 0);
    this.setPref("itemKeyMap", "{}");
    this.setPref("collectionKeyMap", "{}");
    this.setPref("fileKeyMap", "{}");
    this.setPref("deleteQueue", "[]");
    this.setPref("retryPullIds", "[]");
    this.setPref("retryPushKeys", "[]");
    this.setPref("showSyncNotifications", false);
  }

  nextId(): number {
    return ++this._idCounter;
  }

  getItemTypeID(name: string): number {
    for (const [id, n] of this.itemTypeMap.entries()) {
      if (n === name) return id;
    }
    const id = this.itemTypeMap.size + 1;
    this.itemTypeMap.set(id, name);
    return id;
  }

  setPref(shortKey: string, value: unknown): void {
    this.prefs.set(`${PREFS_PREFIX}.${shortKey}`, value);
  }

  getPref(shortKey: string): unknown {
    return this.prefs.get(`${PREFS_PREFIX}.${shortKey}`);
  }

  getPrefReadCount(shortKey: string): number {
    return this.prefGetCounts.get(`${PREFS_PREFIX}.${shortKey}`) ?? 0;
  }

  resetPrefReadCounts(): void {
    this.prefGetCounts.clear();
  }

  addItem(init: MockItemInit = {}): MockZoteroItem {
    const item = new MockZoteroItem(this, init);
    this.items.set(item.id, item);
    return item;
  }

  addCollection(init: MockCollectionInit): MockZoteroCollection {
    const col = new MockZoteroCollection(this, init);
    this.collections.set(col.id, col);
    return col;
  }

  installGlobals(): void {
    installMockGlobals(this);
  }
}

function installMockGlobals(env: MockZoteroEnv): void {
  class BoundItem extends MockZoteroItem {
    constructor(itemType?: string) {
      super(env, { itemType: itemType ?? "journalArticle" });
    }
    override async saveTx(): Promise<number> {
      await super.saveTx();
      env.items.set(this.id, this);
      return this.id;
    }
  }

  class BoundCollection extends MockZoteroCollection {
    constructor() {
      super(env, { name: "" });
    }
  }

  class BoundSearch {
    private conditions: Array<{
      condition: string;
      operator: string;
      value: string;
    }> = [];
    addCondition(condition: string, operator: string, value: string): void {
      this.conditions.push({ condition, operator, value });
    }
    async search(): Promise<number[]> {
      const matched: number[] = [];
      for (const item of env.items.values()) {
        if (item.deleted) continue;
        let ok = true;
        for (const cond of this.conditions) {
          if (cond.condition === "libraryID") {
            if (String(item.libraryID) !== cond.value) ok = false;
          } else if (cond.condition === "DOI") {
            if (item.getField("DOI") !== cond.value) ok = false;
          } else if (cond.condition === "title") {
            if (
              item.getField("title").trim().toLowerCase() !==
              cond.value.trim().toLowerCase()
            ) {
              ok = false;
            }
          }
        }
        if (ok) matched.push(item.id);
      }
      return matched;
    }
  }

  const ZoteroMock = {
    Libraries: { userLibraryID: 1 },
    Prefs: {
      get(key: string): unknown {
        env.prefGetCounts.set(key, (env.prefGetCounts.get(key) ?? 0) + 1);
        return env.prefs.get(key);
      },
      set(key: string, value: unknown): void {
        env.prefs.set(key, value);
      },
      clear(key: string): void {
        env.prefs.delete(key);
      },
    },
    Item: BoundItem,
    Collection: BoundCollection,
    Search: BoundSearch,
    ItemTypes: {
      getName(id: number): string {
        return env.itemTypeMap.get(id) ?? "journalArticle";
      },
    },
    Items: {
      get(id: number): MockZoteroItem | undefined {
        return env.items.get(id);
      },
      getByLibraryAndKey(
        libraryID: number,
        key: string,
      ): MockZoteroItem | undefined {
        for (const item of env.items.values()) {
          if (item.libraryID === libraryID && item.key === key) return item;
        }
        return undefined;
      },
      async trashTx(id: number): Promise<void> {
        const item = env.items.get(id);
        if (item) item.deleted = true;
      },
    },
    Collections: {
      get(id: number): MockZoteroCollection | undefined {
        return env.collections.get(id);
      },
      getByLibrary(
        libraryID: number,
        _recursive?: boolean,
      ): MockZoteroCollection[] {
        return Array.from(env.collections.values()).filter(
          (c) => c.libraryID === libraryID,
        );
      },
      getByLibraryAndKey(
        libraryID: number,
        key: string,
      ): MockZoteroCollection | undefined {
        for (const col of env.collections.values()) {
          if (col.libraryID === libraryID && col.key === key) return col;
        }
        return undefined;
      },
    },
    Attachments: {
      async importFromFile(opts: {
        file: string;
        libraryID: number;
        parentItemID: number;
        contentType: string;
      }): Promise<MockZoteroItem> {
        const filename = basename(opts.file);
        const data = env.files.get(opts.file) ?? new Uint8Array();
        const storedPath = `/zotero-storage/${env.nextId()}/${filename}`;
        env.files.set(storedPath, data);
        const att = env.addItem({
          libraryID: opts.libraryID,
          itemType: "attachment",
          filePath: storedPath,
          attachmentFilename: filename,
          attachmentContentType: opts.contentType,
        });
        const parent = env.items.get(opts.parentItemID);
        if (parent) {
          parent.attachments.push(att.id);
        }
        return att;
      },
    },
    getTempDirectory(): { path: string } {
      return { path: "/tmp/zotero-test" };
    },
    HTTP: {
      async request(
        method: string,
        url: string,
        options?: Record<string, unknown>,
      ) {
        env.httpCalls.push({ method, url, options });
        if (!env.httpHandler) {
          throw new Error(`Unexpected HTTP call: ${method} ${url}`);
        }
        return env.httpHandler(method, url, options);
      },
    },
    setTimeout(fn: () => void, ms: number) {
      return setTimeout(fn, ms);
    },
  };

  const ComponentsMock = {
    interfaces: {
      nsICryptoHash: "nsICryptoHash",
    },
    classes: {
      "@mozilla.org/security/hash;1": {
        createInstance() {
          const chunks: Uint8Array[] = [];
          return {
            SHA256: "sha256",
            init() {
              chunks.length = 0;
            },
            update(data: Uint8Array) {
              chunks.push(data);
            },
            finish(_base64: boolean): string {
              const hash = createHash("sha256");
              for (const c of chunks) hash.update(c);
              const digest = hash.digest();
              let bin = "";
              for (const byte of digest) {
                bin += String.fromCharCode(byte);
              }
              return bin;
            },
          };
        },
      },
    },
  };

  const IOUtilsMock = {
    async read(path: string): Promise<Uint8Array> {
      const data = env.files.get(path);
      if (!data) throw new Error(`ENOENT: ${path}`);
      return data;
    },
    async write(path: string, data: Uint8Array): Promise<void> {
      env.files.set(path, data);
    },
    async remove(path: string): Promise<void> {
      env.files.delete(path);
    },
  };

  const PathUtilsMock = {
    filename(path: string): string {
      return basename(path);
    },
    join(...parts: string[]): string {
      return pathJoin(...parts);
    },
  };

  (globalThis as Record<string, unknown>).Zotero = ZoteroMock;
  (globalThis as Record<string, unknown>).ztoolkit = {
    log(...args: unknown[]) {
      env.logs.push(args);
    },
  };
  (globalThis as Record<string, unknown>).Components = ComponentsMock;
  (globalThis as Record<string, unknown>).IOUtils = IOUtilsMock;
  (globalThis as Record<string, unknown>).PathUtils = PathUtilsMock;
}

export function sha256Of(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}
