import { getPref, setPref } from "../utils/prefs";

export { getPref, setPref };

export interface KeyMap {
  [key: string]: string | number;
}

export interface FileKeyMapRecord {
  key: string;
  sha256?: string | null;
  /** Additional duplicate local attachment keys on the same item matching this server file. */
  extraKeys?: string[];
}

export type FileKeyMapEntry = string | FileKeyMapRecord;

export interface FileKeyMap {
  [key: string]: FileKeyMapEntry;
}

export interface CollectionMeta {
  is_system: boolean;
  is_membership_locked: boolean;
  is_default: boolean;
  name: string;
}

export interface CollectionMetaMap {
  [key: string]: CollectionMeta;
}

export interface ItemSyncSnapshotEntry {
  /** Server `updated_at` as of the last clean sync for this item. */
  serverUpdatedAt: string;
  /** Server `collections_updated_at` as of the last clean sync for this item. */
  serverCollectionsUpdatedAt: string;
  /** Sorted editable (non-locked, non-default) miscite collection IDs. */
  collectionIds: number[];
  /** Whole-second floored epoch ms of Zotero effective modified date. */
  localModifiedMs: number;
  /** Sorted clearable field names that were non-empty at last sync. */
  populatedFields: string[];
  /** Whether the item was inside the miscite.review subtree at last sync (legacy alias for inMisciteSubtree). */
  inRoot: boolean;
  /** Whether the item belonged to the miscite.review subtree (root or any subcollection) at last sync. */
  inMisciteSubtree?: boolean;
  /** Whether the item belonged to server-managed "Own publications" at last sync. */
  isOwnPublication?: boolean;
}

export interface DeferredConflictEntry {
  mapKey: string;
  winnerKey: string;
}

export type DeferredConflictMap = Record<string, DeferredConflictEntry>;

export type ItemSyncSnapshotMap = Record<string, ItemSyncSnapshotEntry>;

export interface CollectionSyncSnapshotEntry {
  path: string;
  serverUpdatedAt: string;
}

export type CollectionSyncSnapshotMap = Record<
  string,
  CollectionSyncSnapshotEntry
>;

export interface LastSyncStatus {
  at: string;
  ok: boolean;
  created: number;
  updated: number;
  deleted: number;
  errors: number;
  message?: string;
}

type KeyMapPref = "itemKeyMap" | "collectionKeyMap" | "fileKeyMap";

/**
 * Normalize a Zotero item/collection key to canonical trimmed uppercase form.
 */
export function normalizeZoteroKey(raw: string | null | undefined): string {
  if (!raw || typeof raw !== "string") return "";
  return raw.trim().toUpperCase();
}

/**
 * In-memory cache mapping local Zotero numeric collectionID -> stable
 * collection.key so `collection` delete notifications still resolve even when
 * Zotero omits `key` from `extraData` after `collectionKeyMap` migrates to keys.
 */
const _collectionIdToKeyCache = new Map<number, string>();

export function registerCollectionIdKey(id: number, key: string): void {
  const norm = normalizeZoteroKey(key);
  if (id > 0 && norm) {
    _collectionIdToKeyCache.set(id, norm);
  }
}

export function getCachedCollectionKeyById(id: number): string | undefined {
  return _collectionIdToKeyCache.get(id);
}

export function clearCollectionIdKeyCache(): void {
  _collectionIdToKeyCache.clear();
}

export function getKeyMap(key: KeyMapPref): KeyMap {
  const raw = getPref(key);
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

export function setKeyMap(key: KeyMapPref, map: KeyMap): void {
  setPref(key, JSON.stringify(map));
}

export function getFileKeyMap(): FileKeyMap {
  const raw = getPref("fileKeyMap");
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as FileKeyMap)
      : {};
  } catch {
    return {};
  }
}

export function setFileKeyMap(map: FileKeyMap): void {
  setPref("fileKeyMap", JSON.stringify(map));
}

export function getFileEntryKey(
  entry: FileKeyMapEntry | undefined,
): string | null {
  if (!entry) return null;
  if (typeof entry === "string") return entry || null;
  if (typeof entry === "object" && typeof entry.key === "string") {
    return entry.key || null;
  }
  return null;
}

export function getFileEntryKeys(entry: FileKeyMapEntry | undefined): string[] {
  if (!entry) return [];
  if (typeof entry === "string") return entry ? [entry] : [];
  if (typeof entry !== "object") return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: unknown): void => {
    if (typeof raw !== "string" || !raw) return;
    if (seen.has(raw)) return;
    seen.add(raw);
    out.push(raw);
  };
  add(entry.key);
  if (Array.isArray(entry.extraKeys)) {
    for (const k of entry.extraKeys) {
      add(k);
    }
  }
  return out;
}

export function getFileEntrySha256(
  entry: FileKeyMapEntry | undefined,
): string | null {
  if (!entry || typeof entry !== "object") return null;
  return typeof entry.sha256 === "string" && entry.sha256.length > 0
    ? entry.sha256
    : null;
}

export function getNoteKeyMap(): Record<string, string> {
  const raw = getPref("noteKeyMap");
  try {
    const parsed = JSON.parse(raw || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string" && v.length > 0) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function setNoteKeyMap(map: Record<string, string>): void {
  setPref("noteKeyMap", JSON.stringify(map));
}

export function getCollectionMetaMap(): CollectionMetaMap {
  const raw = getPref("collectionMetaMap");
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as CollectionMetaMap)
      : {};
  } catch {
    return {};
  }
}

export function setCollectionMetaMap(map: CollectionMetaMap): void {
  setPref("collectionMetaMap", JSON.stringify(map));
}

export function getItemSyncSnapshot(): ItemSyncSnapshotMap {
  const raw = getPref("itemSyncSnapshot");
  try {
    const parsed = JSON.parse(raw || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: ItemSyncSnapshotMap = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const entry = v as Partial<ItemSyncSnapshotEntry>;
      out[k] = {
        serverUpdatedAt:
          typeof entry.serverUpdatedAt === "string"
            ? entry.serverUpdatedAt
            : "",
        serverCollectionsUpdatedAt:
          typeof entry.serverCollectionsUpdatedAt === "string"
            ? entry.serverCollectionsUpdatedAt
            : "",
        collectionIds: Array.isArray(entry.collectionIds)
          ? entry.collectionIds.filter(
              (id): id is number =>
                typeof id === "number" && Number.isInteger(id) && id > 0,
            )
          : [],
        localModifiedMs:
          typeof entry.localModifiedMs === "number" &&
          Number.isFinite(entry.localModifiedMs)
            ? entry.localModifiedMs
            : 0,
        populatedFields: Array.isArray(entry.populatedFields)
          ? entry.populatedFields.filter(
              (f): f is string => typeof f === "string" && f.length > 0,
            )
          : [],
        inRoot: Boolean(entry.inMisciteSubtree ?? entry.inRoot),
        inMisciteSubtree: Boolean(entry.inMisciteSubtree ?? entry.inRoot),
        isOwnPublication: Boolean(entry.isOwnPublication),
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function setItemSyncSnapshot(map: ItemSyncSnapshotMap): void {
  setPref("itemSyncSnapshot", JSON.stringify(map));
}

export function getCollectionSyncSnapshot(): CollectionSyncSnapshotMap {
  const raw = getPref("collectionSyncSnapshot");
  try {
    const parsed = JSON.parse(raw || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: CollectionSyncSnapshotMap = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const entry = v as Partial<CollectionSyncSnapshotEntry>;
      if (typeof entry.path === "string") {
        out[k] = {
          path: entry.path,
          serverUpdatedAt:
            typeof entry.serverUpdatedAt === "string"
              ? entry.serverUpdatedAt
              : "",
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function setCollectionSyncSnapshot(
  map: CollectionSyncSnapshotMap,
): void {
  setPref("collectionSyncSnapshot", JSON.stringify(map));
}

function getStringRecordPref(
  prefName: "pendingZoteroKeys" | "pendingZoteroColKeys",
): Record<string, string> {
  const raw = getPref(prefName);
  try {
    const parsed = JSON.parse(raw || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") {
        const norm = normalizeZoteroKey(v);
        if (norm) out[k] = norm;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function getPendingZoteroKeys(): Record<string, string> {
  return getStringRecordPref("pendingZoteroKeys");
}

export function setPendingZoteroKeys(map: Record<string, string>): void {
  setPref("pendingZoteroKeys", JSON.stringify(map));
}

export function getPendingZoteroColKeys(): Record<string, string> {
  return getStringRecordPref("pendingZoteroColKeys");
}

export function setPendingZoteroColKeys(map: Record<string, string>): void {
  setPref("pendingZoteroColKeys", JSON.stringify(map));
}

export function getDeferredConflictKeys(): DeferredConflictMap {
  const raw = getPref("deferredConflictKeys");
  try {
    const parsed = JSON.parse(raw || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: DeferredConflictMap = {};
    for (const [k, v] of Object.entries(parsed)) {
      const normKey = normalizeZoteroKey(k);
      if (!normKey || !v || typeof v !== "object" || Array.isArray(v)) {
        continue;
      }
      const rec = v as Partial<DeferredConflictEntry>;
      const mapKey =
        typeof rec.mapKey === "string" && rec.mapKey.startsWith("m")
          ? rec.mapKey
          : "";
      const winnerKey = normalizeZoteroKey(rec.winnerKey);
      if (mapKey && winnerKey) {
        out[normKey] = { mapKey, winnerKey };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function setDeferredConflictKeys(map: DeferredConflictMap): void {
  setPref("deferredConflictKeys", JSON.stringify(map));
}

export function getRestoredItemKeys(): string[] {
  const raw = getPref("restoredItemKeys");
  try {
    const parsed = JSON.parse(raw || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((k) => (typeof k === "string" ? normalizeZoteroKey(k) : ""))
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function setRestoredItemKeys(keys: string[]): void {
  const unique = Array.from(
    new Set(keys.map((k) => normalizeZoteroKey(k)).filter(Boolean)),
  );
  setPref("restoredItemKeys", JSON.stringify(unique));
}

export function getDirtyCollectionItemTimes(): Record<string, number> {
  const raw = getPref("dirtyCollectionItemTimes");
  try {
    const parsed = JSON.parse(raw || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function setDirtyCollectionItemTimes(map: Record<string, number>): void {
  setPref("dirtyCollectionItemTimes", JSON.stringify(map));
}

export function getSkippedFileHashes(): Record<string, string> {
  const raw = getPref("skippedFileHashes");
  try {
    const parsed = JSON.parse(raw || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string" && v.length > 0) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function setSkippedFileHashes(map: Record<string, string>): void {
  setPref("skippedFileHashes", JSON.stringify(map));
}

export function getLastSyncStatus(): LastSyncStatus | null {
  const raw = getPref("lastSyncStatus");
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.at === "string" &&
      typeof parsed.ok === "boolean"
    ) {
      return parsed as LastSyncStatus;
    }
    return null;
  } catch {
    return null;
  }
}

export function setLastSyncStatus(status: LastSyncStatus | null): void {
  setPref("lastSyncStatus", status ? JSON.stringify(status) : "");
}

export interface DeleteQueueEntry {
  type: string;
  id: string;
  ts: number;
}

export function getDeleteQueue(): DeleteQueueEntry[] {
  const raw = getPref("deleteQueue");
  try {
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function getRetryPullIds(): number[] {
  const raw = getPref("retryPullIds");
  try {
    const parsed = JSON.parse(raw || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (id): id is number =>
        typeof id === "number" && Number.isInteger(id) && id > 0,
    );
  } catch {
    return [];
  }
}

export function setRetryPullIds(ids: number[]): void {
  const unique = Array.from(
    new Set(
      ids.filter(
        (id) => typeof id === "number" && Number.isInteger(id) && id > 0,
      ),
    ),
  );
  setPref("retryPullIds", JSON.stringify(unique));
}

export function getRetryPushKeys(): string[] {
  const raw = getPref("retryPushKeys");
  try {
    const parsed = JSON.parse(raw || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (key): key is string => typeof key === "string" && key.length > 0,
    );
  } catch {
    return [];
  }
}

export function setRetryPushKeys(keys: string[]): void {
  const unique = Array.from(
    new Set(keys.filter((key) => typeof key === "string" && key.length > 0)),
  );
  setPref("retryPushKeys", JSON.stringify(unique));
}

export function getDirtyCollectionItemKeys(): string[] {
  const raw = getPref("dirtyCollectionItemKeys");
  try {
    const parsed = JSON.parse(raw || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (key): key is string => typeof key === "string" && key.length > 0,
    );
  } catch {
    return [];
  }
}

export function setDirtyCollectionItemKeys(keys: string[]): void {
  const unique = Array.from(
    new Set(keys.filter((key) => typeof key === "string" && key.length > 0)),
  );
  setPref("dirtyCollectionItemKeys", JSON.stringify(unique));
}

/**
 * Re-entrant suppression counter to ignore Notifier delete/membership-queue
 * entries during nested sync-initiated mutations (tombstone processing, pull
 * collection sync, tracked note updates/deletes, duplicate-collection merges).
 */
let _suppressDeleteNotifierDepth = 0;
export function setSuppressDeleteNotifier(v: boolean): void {
  if (v) {
    _suppressDeleteNotifierDepth++;
  } else {
    _suppressDeleteNotifierDepth = Math.max(
      0,
      _suppressDeleteNotifierDepth - 1,
    );
  }
}
export function isSuppressDeleteNotifier(): boolean {
  return _suppressDeleteNotifierDepth > 0;
}

function buildReverseMap(prefName: KeyMapPref): Record<string, string> {
  if (prefName === "fileKeyMap") {
    const fileMap = getFileKeyMap();
    const reverseByValue: Record<string, string> = {};
    for (const [mk, entry] of Object.entries(fileMap)) {
      for (const k of getFileEntryKeys(entry)) {
        reverseByValue[k] = mk;
        reverseByValue[normalizeZoteroKey(k)] = mk;
      }
    }
    return reverseByValue;
  }
  const keyMap = getKeyMap(prefName);
  const reverseByValue: Record<string, string> = {};
  for (const [mk, v] of Object.entries(keyMap)) {
    const str = String(v);
    reverseByValue[str] = mk;
    if (typeof v === "string") {
      reverseByValue[normalizeZoteroKey(v)] = mk;
    }
  }
  return reverseByValue;
}

function extractKeyFromExtraData(extra: unknown): string | undefined {
  if (!extra || typeof extra !== "object") return undefined;
  const obj = extra as {
    key?: unknown;
    old?: {
      key?: unknown;
      primary?: { key?: unknown };
    };
  };
  const raw = obj.key ?? obj.old?.key ?? obj.old?.primary?.key;
  if (typeof raw === "string" && raw.trim()) {
    return raw.trim();
  }
  return undefined;
}

function isOldDeletedInExtraData(extra: unknown): boolean {
  if (!extra || typeof extra !== "object") return false;
  const obj = extra as {
    old?: {
      deleted?: unknown;
      primary?: { deleted?: unknown };
    };
  };
  return Boolean(obj.old?.deleted || obj.old?.primary?.deleted);
}

function isOldAttachmentInExtraData(extra: unknown): boolean {
  if (!extra || typeof extra !== "object") return false;
  const obj = extra as {
    old?: {
      itemType?: unknown;
      primary?: { itemType?: unknown };
    };
  };
  return (
    obj.old?.itemType === "attachment" ||
    obj.old?.primary?.itemType === "attachment"
  );
}

function isCollectionUnderRoot(
  colId: number,
  rootColId: number,
  rootColKey: string | null,
  libraryID: number,
): boolean {
  if (rootColId > 0 && colId === rootColId) return true;
  if (!rootColKey) return false;
  try {
    let col: Zotero.Collection | false | undefined =
      Zotero.Collections.get(colId);
    const seen = new Set<number>();
    while (col && !seen.has(col.id)) {
      seen.add(col.id);
      if (col.id === rootColId) return true;
      if (!col.parentKey) return false;
      if (col.parentKey === rootColKey) return true;
      col = Zotero.Collections.getByLibraryAndKey(libraryID, col.parentKey);
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Process Zotero Notifier delete/trash/modify/collection-item events and append
 * deduplicated entries to persistent queues (`deleteQueue`,
 * `dirtyCollectionItemKeys`, `dirtyCollectionItemTimes`, `restoredItemKeys`).
 * Reverse keymaps are constructed lazily at most once per notify() invocation
 * so bulk notifications stay O(N + M) instead of O(N * M).
 */
export function handleDeleteNotification(
  event: string,
  type: string,
  ids: (string | number)[],
  extraData?: Record<string, unknown> | null,
): void {
  if (isSuppressDeleteNotifier() || ids.length === 0) {
    return;
  }

  // Track collection membership changes (`collection-item` add/remove).
  // In Zotero Desktop, adding/removing an item from a collection does NOT
  // bump `item.dateModified`, so we record the affected item keys & timestamps
  // so the next push cycle syncs their memberships (and uploads dragged-in items).
  if (type === "collection-item" && (event === "add" || event === "remove")) {
    const dirty = getDirtyCollectionItemKeys();
    const dirtySet = new Set(dirty);
    const dirtyTimes = getDirtyCollectionItemTimes();
    const now = Date.now();
    let dirtyChanged = false;
    let timesChanged = false;
    let itemReverseMap: Record<string, string> | null = null;
    const getItemReverseMap = (): Record<string, string> =>
      (itemReverseMap ??= buildReverseMap("itemKeyMap"));

    const rootColId = (getPref("rootCollectionId") as number) || 0;
    const rootCol = rootColId > 0 ? Zotero.Collections.get(rootColId) : null;
    const rootColKey = rootCol?.key ?? null;
    const libraryID =
      rootCol?.libraryID ??
      (typeof Zotero !== "undefined" ? Zotero.Libraries.userLibraryID : 1);
    const colScopeCache = new Map<number, boolean>();

    for (const rawId of ids) {
      let colId: number | null = null;
      let itemId: number | null = null;
      if (typeof rawId === "string" && rawId.includes("-")) {
        const [cStr, iStr] = rawId.split("-");
        const parsedCol = parseInt(cStr, 10);
        const parsedItem = parseInt(iStr, 10);
        if (!isNaN(parsedCol)) colId = parsedCol;
        if (!isNaN(parsedItem)) itemId = parsedItem;
      } else {
        const parsedItem =
          typeof rawId === "number" ? rawId : parseInt(String(rawId), 10);
        if (!isNaN(parsedItem)) itemId = parsedItem;
      }
      if (itemId === null) continue;

      let zItem: Zotero.Item | undefined;
      try {
        zItem = Zotero.Items.get(itemId);
      } catch {
        continue;
      }
      if (!zItem || !zItem.isRegularItem() || zItem.deleted || !zItem.key) {
        continue;
      }

      // Only enqueue if the item is already synced with miscite OR the
      // collection belongs to the miscite.review subtree.
      const rev = getItemReverseMap();
      let relevant = Boolean(
        rev[zItem.key] || rev[normalizeZoteroKey(zItem.key)],
      );
      if (!relevant && colId !== null) {
        let underRoot = colScopeCache.get(colId);
        if (underRoot === undefined) {
          underRoot = isCollectionUnderRoot(
            colId,
            rootColId,
            rootColKey,
            libraryID,
          );
          colScopeCache.set(colId, underRoot);
        }
        relevant = underRoot;
      }
      if (relevant) {
        if (!dirtySet.has(zItem.key)) {
          dirty.push(zItem.key);
          dirtySet.add(zItem.key);
          dirtyChanged = true;
        }
        dirtyTimes[zItem.key] = now;
        timesChanged = true;
      }
    }

    if (dirtyChanged) {
      setDirtyCollectionItemKeys(dirty);
    }
    if (timesChanged) {
      setDirtyCollectionItemTimes(dirtyTimes);
    }
    return;
  }

  // Track explicit local restores from Trash so only genuinely restored items
  // pass `allow_resurrect: true` to POST /items (never stale copies on a
  // lagging second computer).
  if (event === "modify" && type === "item") {
    let deleteQueue: DeleteQueueEntry[] | null = null;
    let queuedItemIds: Set<string> | null = null;
    let itemReverseMap: Record<string, string> | null = null;
    let restoredKeys: string[] | null = null;
    let restoredSet: Set<string> | null = null;
    let queueChanged = false;
    let restoredChanged = false;

    for (const id of ids) {
      const extra = extraData?.[String(id)];
      const oldWasDeleted = isOldDeletedInExtraData(extra);
      if (!oldWasDeleted) {
        deleteQueue ??= getDeleteQueue();
        if (deleteQueue.length === 0) continue;
      }
      let zItem: Zotero.Item | undefined;
      try {
        zItem = Zotero.Items.get(id as number);
      } catch {
        continue;
      }
      if (!zItem || zItem.deleted || !zItem.key) continue;

      deleteQueue ??= getDeleteQueue();
      queuedItemIds ??= new Set(
        deleteQueue.filter((e) => e.type === "item").map((e) => e.id),
      );
      itemReverseMap ??= buildReverseMap("itemKeyMap");
      const mapKey =
        itemReverseMap[zItem.key] ||
        itemReverseMap[normalizeZoteroKey(zItem.key)];
      const wasQueuedDelete = Boolean(mapKey && queuedItemIds.has(mapKey));

      if (wasQueuedDelete && mapKey) {
        deleteQueue = deleteQueue.filter(
          (e) => !(e.type === "item" && e.id === mapKey),
        );
        queuedItemIds.delete(mapKey);
        queueChanged = true;
      }

      if (oldWasDeleted || wasQueuedDelete) {
        restoredKeys ??= getRestoredItemKeys();
        restoredSet ??= new Set(restoredKeys);
        const normKey = normalizeZoteroKey(zItem.key);
        if (normKey && !restoredSet.has(normKey)) {
          restoredKeys.push(normKey);
          restoredSet.add(normKey);
          restoredChanged = true;
        }
      }
    }

    if (queueChanged && deleteQueue) {
      setPref("deleteQueue", JSON.stringify(deleteQueue));
    }
    if (restoredChanged && restoredKeys) {
      setRestoredItemKeys(restoredKeys);
    }
    return;
  }

  if (
    (event !== "delete" && event !== "trash") ||
    (type !== "item" && type !== "collection")
  ) {
    return;
  }

  // For delete: extraData contains {[id]: {key}}, {[id]: {old: {key}}}, or
  // Zotero's serialized {[id]: {old: {primary: {key}}}}.
  // For trash: item still exists in DB, look up key directly.
  // For collections: match either collection.key (v0.3.0+) or legacy numeric ID.
  const deleteQueue = getDeleteQueue();
  const queued = new Set(
    deleteQueue.map((entry) => `${entry.type}:${entry.id}`),
  );

  // Lazy-built reverse maps (constructed at most once per notification batch)
  let fileReverseMap: Record<string, string> | null = null;
  let itemReverseMap: Record<string, string> | null = null;
  let collectionReverseMap: Record<string, string> | null = null;

  const getFileReverseMap = (): Record<string, string> =>
    (fileReverseMap ??= buildReverseMap("fileKeyMap"));
  const getItemReverseMap = (): Record<string, string> =>
    (itemReverseMap ??= buildReverseMap("itemKeyMap"));
  const getCollectionReverseMap = (): Record<string, string> =>
    (collectionReverseMap ??= buildReverseMap("collectionKeyMap"));

  let changed = false;
  const enqueue = (queueType: string, matchKey: string): void => {
    const queueKey = `${queueType}:${matchKey}`;
    if (queued.has(queueKey)) return;
    deleteQueue.push({
      type: queueType,
      id: matchKey,
      ts: Date.now(),
    });
    queued.add(queueKey);
    changed = true;
  };

  for (const id of ids) {
    if (type === "item") {
      let zoteroKey: string | undefined;
      let isAttachment = false;
      if (event === "delete") {
        const extra = extraData?.[String(id)];
        zoteroKey = extractKeyFromExtraData(extra);
        isAttachment = isOldAttachmentInExtraData(extra);
      } else {
        // Trash: item still exists, look up directly
        try {
          const zItem = Zotero.Items.get(id as number);
          zoteroKey = zItem?.key;
          isAttachment = !!zItem?.isAttachment();
        } catch {
          // Item lookup failed
        }
      }
      if (zoteroKey) {
        const normKey = normalizeZoteroKey(zoteroKey);
        const fRev = getFileReverseMap();
        const iRev = getItemReverseMap();
        const fileMatch = fRev[zoteroKey] || fRev[normKey];
        const itemMatch = iRev[zoteroKey] || iRev[normKey];
        if (fileMatch && (isAttachment || !itemMatch)) {
          enqueue("file", fileMatch);
        } else if (itemMatch) {
          enqueue("item", itemMatch);
        } else if (fileMatch) {
          enqueue("file", fileMatch);
        }
      }
    } else {
      // Collection: match by stable collection.key (from extraData or cache)
      // OR legacy numeric collectionID.
      const extra = extraData?.[String(id)];
      const numId = typeof id === "number" ? id : parseInt(String(id), 10);
      const colKey =
        extractKeyFromExtraData(extra) ||
        (!isNaN(numId) ? getCachedCollectionKeyById(numId) : undefined);
      const cRev = getCollectionReverseMap();
      const matchKey =
        (colKey
          ? cRev[colKey] || cRev[normalizeZoteroKey(colKey)]
          : undefined) || cRev[String(id)];
      if (matchKey) enqueue("collection", matchKey);
    }
  }

  if (changed) {
    setPref("deleteQueue", JSON.stringify(deleteQueue));
  }
}
