import { getPref, setPref } from "../utils/prefs";

export { getPref, setPref };

export interface KeyMap {
  [key: string]: string | number;
}

export interface FileKeyMapRecord {
  key: string;
  sha256?: string | null;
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
 * Flag to suppress Notifier delete/membership-queue entries during
 * sync-initiated mutations (tombstone processing, pull collection sync,
 * tracked note updates/deletes).
 */
let _suppressDeleteNotifier = false;
export function setSuppressDeleteNotifier(v: boolean): void {
  _suppressDeleteNotifier = v;
}
export function isSuppressDeleteNotifier(): boolean {
  return _suppressDeleteNotifier;
}

function buildReverseMap(prefName: KeyMapPref): Record<string, string> {
  if (prefName === "fileKeyMap") {
    const fileMap = getFileKeyMap();
    const reverseByValue: Record<string, string> = {};
    for (const [mk, entry] of Object.entries(fileMap)) {
      const k = getFileEntryKey(entry);
      if (k) reverseByValue[k] = mk;
    }
    return reverseByValue;
  }
  const keyMap = getKeyMap(prefName);
  const reverseByValue: Record<string, string> = {};
  for (const [mk, v] of Object.entries(keyMap)) {
    reverseByValue[String(v)] = mk;
  }
  return reverseByValue;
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
 * Process Zotero Notifier delete/trash/collection-item events and append
 * deduplicated entries to the persistent deleteQueue / dirtyCollectionItemKeys.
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
  // bump `item.dateModified`, so we record the affected item keys so the
  // next push cycle syncs their memberships (and uploads dragged-in items).
  if (type === "collection-item" && (event === "add" || event === "remove")) {
    const dirty = getDirtyCollectionItemKeys();
    const dirtySet = new Set(dirty);
    let dirtyChanged = false;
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
      let relevant = Boolean(getItemReverseMap()[zItem.key]);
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
      if (relevant && !dirtySet.has(zItem.key)) {
        dirty.push(zItem.key);
        dirtySet.add(zItem.key);
        dirtyChanged = true;
      }
    }

    if (dirtyChanged) {
      setDirtyCollectionItemKeys(dirty);
    }
    return;
  }

  if (
    (event !== "delete" && event !== "trash") ||
    (type !== "item" && type !== "collection")
  ) {
    return;
  }

  // For delete: extraData contains {[id]: {key}} or {[id]: {old: {key}}}.
  // For trash: item still exists in DB, look up key directly.
  // For collections: Zotero passes numeric IDs which match our map values.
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
        // Notifier gives numeric ID; extraData may hold { key } or { old: { key } }
        const extra = extraData?.[String(id)] as
          | { key?: string; old?: { key?: string } }
          | undefined;
        zoteroKey = extra?.key ?? extra?.old?.key;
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
        const fileMatch = getFileReverseMap()[zoteroKey];
        const itemMatch = getItemReverseMap()[zoteroKey];
        if (fileMatch && (isAttachment || !itemMatch)) {
          enqueue("file", fileMatch);
        } else if (itemMatch) {
          enqueue("item", itemMatch);
        } else if (fileMatch) {
          enqueue("file", fileMatch);
        }
      }
    } else {
      // Collection: numeric ID matches our map values directly
      const matchKey = getCollectionReverseMap()[String(id)];
      if (matchKey) enqueue("collection", matchKey);
    }
  }

  if (changed) {
    setPref("deleteQueue", JSON.stringify(deleteQueue));
  }
}
