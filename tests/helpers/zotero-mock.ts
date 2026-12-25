import { createHash } from "node:crypto";
import { basename, join as pathJoin, win32 as win32Path } from "node:path";
import { resetSyncStateStore } from "../../src/modules/sync-state";
import { ZOTERO_CREATOR_TYPES, ZOTERO_FIELDS } from "./zotero-fields";

const PREFS_PREFIX = "extensions.miscite-connector";

/** Format a Date as Zotero's SQLite UTC string `"YYYY-MM-DD HH:MM:SS"`. */
export function formatSqlUtc(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}` +
    ` ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`
  );
}

export interface MockCreator {
  creatorType?: string;
  firstName?: string;
  lastName?: string;
  name?: string;
}

/**
 * Like Zotero: a creator has one name or two, never both, and a role that its
 * item type does not know becomes the main one of the type.
 */
function cleanCreator(creator: MockCreator, itemType: string): MockCreator {
  const { creatorType, firstName, lastName, name } = creator;
  if (name === undefined && lastName === undefined) {
    throw new Error(
      "Creator data must contain either 'name' or 'firstName'/'lastName' properties",
    );
  }
  if (name !== undefined && (firstName ?? lastName) !== undefined) {
    throw new Error(
      "Creator data cannot contain both 'name' and 'firstName'/'lastName' properties",
    );
  }
  if (!creatorType) {
    throw new Error("Creator data must include a valid 'creatorType'");
  }
  const [mainRole, ...otherRoles] = ZOTERO_CREATOR_TYPES.get(itemType)!;
  const tidy = (text = ""): string => text.trim().normalize();
  return {
    creatorType: otherRoles.includes(creatorType) ? creatorType : mainRole,
    ...(name === undefined
      ? { firstName: tidy(firstName), lastName: tidy(lastName) }
      : { name: tidy(name) }),
  };
}

export interface MockItemInit {
  id?: number;
  key?: string;
  libraryID?: number;
  itemType?: string;
  itemTypeID?: number;
  deleted?: boolean;
  dateAdded?: string;
  dateModified?: string;
  fields?: Record<string, string>;
  creators?: MockCreator[];
  collections?: number[];
  attachments?: number[];
  notes?: number[];
  annotations?: number[];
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
  dateAdded: string;
  dateModified: string;
  /** Zotero Sync gives everything that it sends or brings a new one. */
  version = 0;
  fields: Record<string, string> = {};
  creators: MockCreator[] = [];
  collections: number[];
  attachments: number[];
  notes: number[];
  annotations: number[];
  noteText: string;
  filePath: string | null;
  attachmentFilename: string;
  attachmentContentType: string;
  parentKey: string | false;
  /** Items that Zotero's "Merge Items" has merged into this one. */
  replaces: string[] = [];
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
    this.dateAdded = init.dateAdded ?? "2026-01-01 00:00:00";
    this.dateModified = init.dateModified ?? this.dateAdded;
    for (const [field, value] of Object.entries(init.fields ?? {})) {
      this.setField(field, value);
    }
    this.setCreators(init.creators ?? []);
    this.collections = [...(init.collections ?? [])];
    this.attachments = [...(init.attachments ?? [])];
    this.notes = [...(init.notes ?? [])];
    this.annotations = [...(init.annotations ?? [])];
    this.noteText = init.noteText ?? "";
    this.filePath = init.filePath ?? null;
    this.attachmentFilename = init.attachmentFilename ?? "";
    this.attachmentContentType =
      init.attachmentContentType ?? "application/pdf";
    this.parentKey = init.parentKey ?? false;
    this.saveTxError = init.saveTxError;
  }

  isRegularItem(): boolean {
    return !["attachment", "note", "annotation"].includes(this.itemType);
  }

  isAttachment(): boolean {
    return this.itemType === "attachment";
  }

  /** The name under which this item type stores a field, if it has it at all. */
  private storedField(field: string): string | undefined {
    const fields = ZOTERO_FIELDS.get(this.itemType)!;
    if (fields.has(field)) return field;
    return Array.from(fields.keys()).find((name) => fields.get(name) === field);
  }

  /**
   * Like Zotero: the title of a court case is its `caseName`, and `title` reads
   * as empty unless the caller asks for the mapping of base fields.
   */
  getField(
    field: string,
    _unformatted = false,
    includeBaseMapped = false,
  ): string {
    const name = includeBaseMapped ? this.storedField(field) : field;
    return (name && this.fields[name]) || "";
  }

  /** Like Zotero: refuses a value for a field that this item type lacks. */
  setField(field: string, value: unknown): void {
    const name = this.storedField(field);
    const text = String(value ?? "")
      .trim()
      .normalize();
    if (!name && text) {
      throw new Error(
        `'${field}' is not a valid field for type '${this.itemType}'`,
      );
    }
    if (name && text) this.fields[name] = text;
    else if (name) delete this.fields[name];
  }

  getDisplayTitle(): string {
    return this.getField("title", false, true);
  }

  getCreatorsJSON(): MockCreator[] {
    return this.creators.map((creator) => ({ ...creator }));
  }

  setCreators(creators: MockCreator[]): void {
    this.creators = creators.map((creator) =>
      cleanCreator(creator, this.itemType),
    );
  }

  // Like Zotero, these three leave out anything in the Trash unless asked.
  getCollections(includeTrashed = false): number[] {
    return this.collections.filter(
      (id) => includeTrashed || !this.env.collections.get(id)?.deleted,
    );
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

  getAttachments(includeTrashed = false): number[] {
    return this.attachments.filter(
      (id) => includeTrashed || !this.env.items.get(id)?.deleted,
    );
  }

  getNotes(includeTrashed = false): number[] {
    return this.notes.filter(
      (id) => includeTrashed || !this.env.items.get(id)?.deleted,
    );
  }

  getAnnotations(): number[] {
    return this.annotations;
  }

  getNote(): string {
    return this.noteText;
  }

  setNote(text: string): void {
    this.noteText = text;
  }

  getRelationsByPredicate(predicate: string): string[] {
    return predicate === "dc:replaces" ? this.replaces : [];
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

  // Like Zotero, notes and attachments go together with their item.
  async erase(opts?: { skipDeleteLog?: boolean }): Promise<boolean> {
    this.env.requireTransaction();
    for (const id of [...this.attachments, ...this.notes]) {
      await this.env.items.get(id)?.erase(opts);
    }
    this.deleted = true;
    for (const colId of this.collections) {
      const col = this.env.collections.get(colId);
      col?.itemIds.delete(this.id);
    }
    this.collections = [];
    for (const parent of this.env.items.values()) {
      parent.attachments = parent.attachments.filter((id) => id !== this.id);
      parent.notes = parent.notes.filter((id) => id !== this.id);
    }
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

  // Like Zotero, this leaves out items in the Trash unless asked for them.
  getChildItems(_asIDs?: boolean, includeTrashed = false): number[] {
    return Array.from(this.itemIds).filter(
      (id) => includeTrashed || !this.env.items.get(id)?.deleted,
    );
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
    _nested?: boolean,
    _type?: string,
    includeTrashed = false,
  ): Array<{ id: number; type: string }> {
    const out: Array<{ id: number; type: string }> = [];
    const queue = [this.key];
    while (queue.length > 0) {
      const parentKey = queue.shift()!;
      for (const col of this.env.collections.values()) {
        if (col.deleted && !includeTrashed) continue;
        if (col.parentKey === parentKey) {
          out.push({ id: col.id, type: "collection" });
          queue.push(col.key);
        }
      }
    }
    return out;
  }

  async save(_opts?: { skipDateModifiedUpdate?: boolean }): Promise<number> {
    this.env.requireTransaction();
    if (this.saveTxError) throw this.saveTxError;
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
    const descendants = this.getDescendents(false, "collection", true);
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
  zoteroSyncCredentials = false;
  zoteroLastSync: Date | false = false;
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

  /** Two computers never give one key to different things: start apart. */
  constructor(private _idCounter = 100) {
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
    const undo = this.remember();
    try {
      return await func();
    } catch (e) {
      undo();
      throw e;
    } finally {
      this._inTransaction = false;
    }
  }

  /** Zotero's database rolls back what a failed transaction did. */
  private remember(): () => void {
    const items = Array.from(this.items.values(), (item) => ({
      item,
      was: {
        ...item,
        fields: { ...item.fields },
        creators: [...item.creators],
        collections: [...item.collections],
        attachments: [...item.attachments],
        notes: [...item.notes],
      },
    }));
    const collections = Array.from(this.collections.values(), (col) => ({
      col,
      was: { ...col, itemIds: new Set(col.itemIds) },
    }));
    return () => {
      this.items.clear();
      for (const { item, was } of items) {
        this.items.set(was.id, Object.assign(item, was));
      }
      this.collections.clear();
      for (const { col, was } of collections) {
        this.collections.set(was.id, Object.assign(col, was));
      }
    };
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
        dateAdded: formatSqlUtc(new Date()),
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
            // Searching for a base field covers the fields that map to it.
            const title = item.getField("title", false, true);
            if (title.toLowerCase() !== cond.value.trim().toLowerCase()) {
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
      Data: {
        Local: {
          hasCredentials: () => env.zoteroSyncCredentials,
          getLastSyncTime: () => env.zoteroLastSync,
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
      getID(name: string): number | false {
        return ZOTERO_FIELDS.has(name) && env.getItemTypeID(name);
      },
    },
    // An item type and its main role share a number here
    CreatorTypes: {
      getName(id: number | false): string {
        const roles = ZOTERO_CREATOR_TYPES.get(
          env.itemTypeMap.get(Number(id)) ?? "",
        );
        return roles?.[0] ?? "";
      },
      getPrimaryIDForType(itemTypeID: number): number | false {
        const type = env.itemTypeMap.get(itemTypeID) ?? "";
        return ZOTERO_CREATOR_TYPES.has(type) && itemTypeID;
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
        recursive = false,
        includeTrashed = false,
      ): MockZoteroCollection[] {
        return Array.from(env.collections.values()).filter(
          (c) =>
            c.libraryID === libraryID &&
            (recursive || !c.parentKey) &&
            (includeTrashed || !c.deleted),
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
          const parent = env.items.get(opts.parentItemID);
          const att = env.addItem({
            libraryID: opts.libraryID,
            itemType: "attachment",
            parentKey: parent?.key,
            filePath: storedPath,
            attachmentFilename: filename,
            attachmentContentType: opts.contentType,
            dateModified: formatSqlUtc(new Date()),
          });
          parent?.attachments.push(att.id);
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
