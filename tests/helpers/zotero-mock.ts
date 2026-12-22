import { createHash } from "node:crypto";
import { basename, join as pathJoin, win32 as win32Path } from "node:path";
import { resetSyncStateStore } from "../../src/modules/sync-state";

const PREFS_PREFIX = "extensions.miscite-connector";

/** Format a Date as Zotero's SQLite UTC string `"YYYY-MM-DD HH:MM:SS"`. */
export function formatSqlUtc(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}` +
    ` ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`
  );
}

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
  saveTxCalls: Array<{ skipDateModifiedUpdate?: boolean } | undefined> = [];
  eraseTxCalls: Array<{ skipDeleteLog?: boolean } | undefined> = [];
  protected env: MockZoteroEnv;

  constructor(env: MockZoteroEnv, init: MockItemInit = {}) {
    this.env = env;
    this.id = init.id ?? env.nextId();
    this.key = init.key ?? `KEY_${this.id}`;
    this.libraryID = init.libraryID ?? 1;
    this.itemType = init.itemType ?? "journalArticle";
    this.itemTypeID = init.itemTypeID ?? env.getItemTypeID(this.itemType);
    this.deleted = init.deleted ?? false;
    // Realistic Zotero SQLite UTC format (space separator, no "Z")
    this.dateModified = init.dateModified ?? "2026-01-01 00:00:00";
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
    const col = this.env.collections.get(colId);
    if (col) {
      col.itemIds.add(this.id);
    }
  }

  removeFromCollection(colId: number): void {
    this.collections = this.collections.filter((id) => id !== colId);
    const col = this.env.collections.get(colId);
    if (col) {
      col.itemIds.delete(this.id);
    }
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

  async save(opts?: { skipDateModifiedUpdate?: boolean }): Promise<number> {
    this.env.requireTransaction();
    if (this.saveTxError) throw this.saveTxError;
    if (!opts?.skipDateModifiedUpdate && this.env.bumpDateModifiedOnSave) {
      this.dateModified = formatSqlUtc(new Date());
    }
    return this.id;
  }

  async saveTx(opts?: { skipDateModifiedUpdate?: boolean }): Promise<number> {
    this.saveTxCalls.push(opts);
    return this.env.executeTransaction(() => this.save(opts));
  }

  async erase(_opts?: { skipDeleteLog?: boolean }): Promise<boolean> {
    this.env.requireTransaction();
    this.deleted = true;
    for (const colId of this.collections) {
      const col = this.env.collections.get(colId);
      col?.itemIds.delete(this.id);
    }
    this.collections = [];
    this.env.items.delete(this.id);
    return true;
  }

  async eraseTx(opts?: { skipDeleteLog?: boolean }): Promise<boolean> {
    this.eraseTxCalls.push(opts);
    return this.env.executeTransaction(() => this.erase(opts));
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
  eraseTxCalls: Array<{ skipDeleteLog?: boolean } | undefined> = [];
  private env: MockZoteroEnv;

  constructor(env: MockZoteroEnv, init: MockCollectionInit) {
    this.env = env;
    this.id = init.id ?? env.nextId();
    this.key = init.key ?? `COL_${this.id}`;
    this.libraryID = init.libraryID ?? 1;
    this.name = init.name;
    this.parentKey = init.parentKey ?? false;
    this.deleted = init.deleted ?? false;
    this.dateModified = init.dateModified ?? "2026-01-01 00:00:00";
    this.itemIds = new Set(init.itemIds ?? []);
    this.saveTxError = init.saveTxError;
    this.eraseTxError = init.eraseTxError;
  }

  hasItem(itemId: number): boolean {
    return this.itemIds.has(itemId);
  }

  async addItem(
    itemId: number,
    opts?: { skipDateModifiedUpdate?: boolean },
  ): Promise<void> {
    return this.addItems([itemId], opts);
  }

  async addItems(
    itemIds: number[],
    opts?: { skipDateModifiedUpdate?: boolean },
  ): Promise<void> {
    if (!itemIds || itemIds.length === 0) return;
    this.env.requireTransaction();
    const saveOpts = { ...(opts ?? {}), skipDateModifiedUpdate: true };
    for (const itemId of itemIds) {
      if (this.itemIds.has(itemId)) continue;
      this.itemIds.add(itemId);
      const item = this.env.items.get(itemId);
      if (item) {
        if (!item.collections.includes(this.id)) {
          item.collections.push(this.id);
        }
        await item.save(saveOpts);
      }
    }
  }

  async removeItem(
    itemId: number,
    opts?: { skipDateModifiedUpdate?: boolean },
  ): Promise<void> {
    return this.removeItems([itemId], opts);
  }

  async removeItems(
    itemIds: number[],
    opts?: { skipDateModifiedUpdate?: boolean },
  ): Promise<void> {
    if (!itemIds || itemIds.length === 0) return;
    this.env.requireTransaction();
    const saveOpts = { ...(opts ?? {}), skipDateModifiedUpdate: true };
    for (const itemId of itemIds) {
      if (!this.itemIds.has(itemId)) continue;
      this.itemIds.delete(itemId);
      const item = this.env.items.get(itemId);
      if (item) {
        item.collections = item.collections.filter((id) => id !== this.id);
        await item.save(saveOpts);
      }
    }
  }

  getChildItems(asIDs?: boolean): number[] {
    if (asIDs) return Array.from(this.itemIds);
    return Array.from(this.itemIds);
  }

  getChildCollections(asIDs?: boolean): number[] {
    const out: number[] = [];
    for (const col of this.env.collections.values()) {
      if (!col.deleted && col.parentKey === this.key) {
        out.push(col.id);
      }
    }
    return asIDs ? out : out;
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

  async save(opts?: { skipDateModifiedUpdate?: boolean }): Promise<number> {
    this.env.requireTransaction();
    if (this.saveTxError) throw this.saveTxError;
    if (!opts?.skipDateModifiedUpdate && this.env.bumpDateModifiedOnSave) {
      this.dateModified = formatSqlUtc(new Date());
    }
    this.env.collections.set(this.id, this);
    return this.id;
  }

  async saveTx(opts?: { skipDateModifiedUpdate?: boolean }): Promise<number> {
    return this.env.executeTransaction(() => this.save(opts));
  }

  async erase(_opts?: { skipDeleteLog?: boolean }): Promise<void> {
    this.env.requireTransaction();
    if (this.eraseTxError) throw this.eraseTxError;
    // Mirror real Zotero cascade: erasing a parent also deletes its descendants
    const descendants = this.getDescendents(false, "collection");
    const deletedIds = new Set<number>([this.id]);
    for (const desc of descendants) {
      deletedIds.add(desc.id);
      const sub = this.env.collections.get(desc.id);
      if (sub) {
        sub.deleted = true;
        this.env.collections.delete(sub.id);
      }
    }
    for (const item of this.env.items.values()) {
      if (item.collections.some((c) => deletedIds.has(c))) {
        item.collections = item.collections.filter((c) => !deletedIds.has(c));
      }
    }
    this.deleted = true;
    this.env.collections.delete(this.id);
  }

  async eraseTx(opts?: { skipDeleteLog?: boolean }): Promise<void> {
    this.eraseTxCalls.push(opts);
    return this.env.executeTransaction(() => this.erase(opts));
  }
}

export type MockHttpHandler = (
  method: string,
  url: string,
  options?: Record<string, unknown>,
) => Promise<{ response: unknown; status?: number }>;

export class MockZoteroEnv {
  private _idCounter = 100;
  private _inTransaction = false;
  transactionCount = 0;
  profileDir = "/tmp/zotero-profile";
  prefs = new Map<string, unknown>();
  prefGetCounts = new Map<string, number>();
  prefSetCalls: Array<{ key: string; value: unknown; bytes: number }> = [];
  prefClearCalls: string[] = [];
  largePrefWrites: Array<{ key: string; bytes: number }> = [];
  items = new Map<number, MockZoteroItem>();
  collections = new Map<number, MockZoteroCollection>();
  files = new Map<string, Uint8Array>();
  fileSizes = new Map<string, number>();
  fileReadCounts = new Map<string, number>();
  utf8WriteCalls: Array<{ path: string; tmpPath?: string; bytes: number }> = [];
  activeUtf8Writes = 0;
  maxConcurrentUtf8Writes = 0;
  utf8ReadDelayMs = 0;
  utf8WriteDelayMs = 0;
  utf8WriteError: Error | null = null;
  bumpDateModifiedOnSave = false;
  zoteroSyncUserID = 0;
  zoteroSyncUsername = "";
  zoteroSyncInProgress = false;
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
    [7, "bookSection"],
    [8, "thesis"],
    [9, "report"],
    [10, "webpage"],
  ]);

  constructor() {
    this.setPref("apiToken", "test-token");
    this.setPref("autoSyncEnabled", true);
    this.setPref("autoSyncInterval", 15);
    this.setPref("rootCollectionId", 0);
    this.setPref("lastSyncStatus", "");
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

  /**
   * Fixture helper to seed initial collection<->item membership directly in
   * tests without going through runtime DB APIs.
   */
  seedCollectionItems(
    col: MockZoteroCollection,
    itemIds: number | number[],
  ): void {
    const ids = Array.isArray(itemIds) ? itemIds : [itemIds];
    for (const itemId of ids) {
      col.itemIds.add(itemId);
      const item = this.items.get(itemId);
      if (item && !item.collections.includes(col.id)) {
        item.collections.push(col.id);
      }
    }
  }

  inTransaction(): boolean {
    return this._inTransaction;
  }

  requireTransaction(): void {
    if (!this._inTransaction) {
      throw new Error("Not in transaction");
    }
  }

  async executeTransaction<T>(func: () => T | Promise<T>): Promise<T> {
    if (this._inTransaction) {
      throw new Error(
        "Nested Zotero.DB.executeTransaction() deadlocks in Zotero",
      );
    }
    this._inTransaction = true;
    this.transactionCount++;
    try {
      return await func();
    } finally {
      this._inTransaction = false;
    }
  }

  installGlobals(): void {
    installMockGlobals(this);
  }
}

function installMockGlobals(env: MockZoteroEnv): void {
  resetSyncStateStore();
  class BoundItem extends MockZoteroItem {
    constructor(itemType?: string) {
      super(env, {
        itemType: itemType ?? "journalArticle",
        dateModified: formatSqlUtc(new Date()),
      });
    }
    override async save(opts?: {
      skipDateModifiedUpdate?: boolean;
    }): Promise<number> {
      await super.save(opts);
      env.items.set(this.id, this);
      if (this.itemType === "note" && this.parentKey) {
        for (const candidate of env.items.values()) {
          if (
            candidate.libraryID === this.libraryID &&
            candidate.key === this.parentKey
          ) {
            if (!candidate.notes.includes(this.id)) {
              candidate.notes.push(this.id);
            }
            break;
          }
        }
      }
      return this.id;
    }
  }

  class BoundCollection extends MockZoteroCollection {
    constructor() {
      super(env, { name: "", dateModified: formatSqlUtc(new Date()) });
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
            const val = item.getField("DOI");
            if (cond.operator === "contains") {
              if (!val.toLowerCase().includes(cond.value.toLowerCase())) {
                ok = false;
              }
            } else if (val !== cond.value) {
              ok = false;
            }
          } else if (cond.condition === "extra") {
            const val = item.getField("extra");
            if (cond.operator === "contains") {
              if (!val.toLowerCase().includes(cond.value.toLowerCase())) {
                ok = false;
              }
            } else if (val !== cond.value) {
              ok = false;
            }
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
    DB: {
      executeTransaction<T>(func: () => T | Promise<T>): Promise<T> {
        return env.executeTransaction(func);
      },
      inTransaction(): boolean {
        return env.inTransaction();
      },
      requireTransaction(): void {
        env.requireTransaction();
      },
    },
    Libraries: { userLibraryID: 1 },
    Users: {
      getCurrentUserID(): number {
        return env.zoteroSyncUserID;
      },
      getCurrentUsername(): string {
        return env.zoteroSyncUsername;
      },
    },
    Sync: {
      Runner: {
        get syncInProgress(): boolean {
          return env.zoteroSyncInProgress;
        },
      },
    },
    Prefs: {
      get(key: string): unknown {
        env.prefGetCounts.set(key, (env.prefGetCounts.get(key) ?? 0) + 1);
        return env.prefs.get(key);
      },
      set(key: string, value: unknown): void {
        const bytes =
          typeof value === "string" ? Buffer.byteLength(value, "utf8") : 0;
        env.prefSetCalls.push({ key, value, bytes });
        if (bytes > 4096) {
          env.largePrefWrites.push({ key, bytes });
        }
        env.prefs.set(key, value);
      },
      clear(key: string): void {
        env.prefClearCalls.push(key);
        env.prefs.delete(key);
      },
    },
    Profile: {
      get dir(): string {
        return env.profileDir;
      },
    },
    getProfileDirectory(): { path: string } {
      return { path: env.profileDir };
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
        const target = key.trim().toUpperCase();
        for (const item of env.items.values()) {
          if (
            item.libraryID === libraryID &&
            item.key.trim().toUpperCase() === target
          ) {
            return item;
          }
        }
        return undefined;
      },
      async trash(ids: number | number[]): Promise<void> {
        env.requireTransaction();
        const list = Array.isArray(ids) ? ids : [ids];
        for (const id of list) {
          const item = env.items.get(id);
          if (item) item.deleted = true;
        }
      },
      async trashTx(ids: number | number[]): Promise<void> {
        return env.executeTransaction(() => ZoteroMock.Items.trash(ids));
      },
      async erase(
        ids: number | number[],
        opts?: { skipDeleteLog?: boolean },
      ): Promise<void> {
        env.requireTransaction();
        const list = Array.isArray(ids) ? ids : [ids];
        for (const id of list) {
          const item = env.items.get(id);
          if (item) await item.erase(opts);
        }
      },
      async eraseTx(
        ids: number | number[],
        opts?: { skipDeleteLog?: boolean },
      ): Promise<void> {
        return env.executeTransaction(() => ZoteroMock.Items.erase(ids, opts));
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
        const target = key.trim().toUpperCase();
        for (const col of env.collections.values()) {
          if (
            col.libraryID === libraryID &&
            col.key.trim().toUpperCase() === target
          ) {
            return col;
          }
        }
        return undefined;
      },
      async erase(
        ids: number | number[],
        opts?: { skipDeleteLog?: boolean },
      ): Promise<void> {
        env.requireTransaction();
        const list = Array.isArray(ids) ? ids : [ids];
        for (const id of list) {
          const col = env.collections.get(id);
          if (col) await col.erase(opts);
        }
      },
    },
    Attachments: {
      async importFromFile(opts: {
        file: string;
        libraryID: number;
        parentItemID: number;
        contentType: string;
      }): Promise<MockZoteroItem> {
        return env.executeTransaction(async () => {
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
            dateModified: formatSqlUtc(new Date()),
          });
          const parent = env.items.get(opts.parentItemID);
          if (parent) {
            parent.attachments.push(att.id);
          }
          return att;
        });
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
    async exists(path: string): Promise<boolean> {
      return env.files.has(path);
    },
    async stat(path: string): Promise<{ size: number }> {
      if (env.fileSizes.has(path)) {
        return { size: env.fileSizes.get(path)! };
      }
      const data = env.files.get(path);
      if (!data) throw new Error(`ENOENT: ${path}`);
      return { size: data.byteLength };
    },
    async read(path: string): Promise<Uint8Array> {
      env.fileReadCounts.set(path, (env.fileReadCounts.get(path) ?? 0) + 1);
      const data = env.files.get(path);
      if (!data) throw new Error(`ENOENT: ${path}`);
      return data;
    },
    async readUTF8(path: string): Promise<string> {
      if (env.utf8ReadDelayMs > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, env.utf8ReadDelayMs),
        );
      }
      const data = await IOUtilsMock.read(path);
      return new TextDecoder("utf-8").decode(data);
    },
    async write(path: string, data: Uint8Array): Promise<void> {
      env.files.set(path, data);
    },
    async writeUTF8(
      path: string,
      content: string,
      options?: { tmpPath?: string },
    ): Promise<number> {
      env.activeUtf8Writes++;
      if (env.activeUtf8Writes > env.maxConcurrentUtf8Writes) {
        env.maxConcurrentUtf8Writes = env.activeUtf8Writes;
      }
      try {
        if (env.utf8WriteDelayMs > 0) {
          await new Promise((resolve) =>
            setTimeout(resolve, env.utf8WriteDelayMs),
          );
        }
        if (env.utf8WriteError) {
          throw env.utf8WriteError;
        }
        const bytes = new TextEncoder().encode(content);
        env.files.set(path, bytes);
        env.utf8WriteCalls.push({
          path,
          tmpPath: options?.tmpPath,
          bytes: bytes.byteLength,
        });
        return bytes.byteLength;
      } finally {
        env.activeUtf8Writes--;
      }
    },
    async move(sourcePath: string, destPath: string): Promise<void> {
      const data = env.files.get(sourcePath);
      if (!data) throw new Error(`ENOENT: ${sourcePath}`);
      env.files.set(destPath, data);
      env.files.delete(sourcePath);
    },
    async remove(path: string): Promise<void> {
      env.files.delete(path);
    },
  };

  const PathUtilsMock = {
    get profileDir(): string {
      return env.profileDir;
    },
    filename(path: string): string {
      return /^[A-Za-z]:[\\/]/.test(path)
        ? win32Path.basename(path)
        : basename(path);
    },
    join(...parts: string[]): string {
      if (parts.length > 0 && /^[A-Za-z]:[\\/]/.test(parts[0])) {
        return win32Path.join(...parts);
      }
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

/**
 * Create a realistic Gecko/Zotero 10 XMLHttpRequest mock whose `.responseText`
 * getter throws `InvalidStateError` whenever `responseType` is not `""` or
 * `"text"` (e.g. `"json"` or `"arraybuffer"`).
 */
export function makeStrictGeckoXhr(opts: {
  status: number;
  responseType: XMLHttpRequestResponseType;
  response?: unknown;
  responseText?: string;
  headers?: Record<string, string>;
}): {
  status: number;
  responseType: XMLHttpRequestResponseType;
  response: unknown;
  readonly responseText: string;
  getResponseHeader: (name: string) => string | null;
} {
  const hdrs = opts.headers ?? {};
  return {
    status: opts.status,
    responseType: opts.responseType,
    response: opts.response,
    get responseText(): string {
      if (opts.responseType !== "" && opts.responseType !== "text") {
        throw new DOMException(
          "XMLHttpRequest.responseText getter: responseText is only available if responseType is '' or 'text'.",
          "InvalidStateError",
        );
      }
      return opts.responseText ?? "";
    },
    getResponseHeader(name: string): string | null {
      const target = name.toLowerCase();
      for (const [k, v] of Object.entries(hdrs)) {
        if (k.toLowerCase() === target) return v;
      }
      return null;
    },
  };
}
