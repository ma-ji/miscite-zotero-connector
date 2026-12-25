import { config } from "../../package.json";
import { clearPref, getPref, setPref } from "../utils/prefs";
import { defaultSleep } from "./miscite-api";
import { log } from "./utils";

export { getPref, setPref };

export const SYNC_STATE_FILENAME = "miscite-connector-state.json";
const WRITE_INTERVAL_MS = 1000;

export const LEGACY_SYNC_STATE_PREF_KEYS = [
  "lastSyncTime",
  "pushWatermark",
  "itemKeyMap",
  "collectionKeyMap",
  "collectionMetaMap",
  "fileKeyMap",
  "noteKeyMap",
  "itemSyncSnapshot",
  "collectionSyncSnapshot",
  "pendingZoteroKeys",
  "pendingZoteroColKeys",
  "deferredConflictKeys",
  "restoredItemKeys",
  "deleteQueue",
  "retryPullIds",
  "retryPushKeys",
  "dirtyCollectionItemKeys",
  "dirtyCollectionItemTimes",
  "skippedFileHashes",
] as const;

export type LegacySyncStatePrefKey =
  (typeof LEGACY_SYNC_STATE_PREF_KEYS)[number];

export interface KeyMap {
  [key: string]: string | number;
}

export interface FileKeyMapRecord {
  key: string;
  sha256?: string | null;
  /** Additional duplicate local attachment keys on the same item matching this server file. */
  extraKeys?: string[];
  /**
   * miscite item that has this file. The attachment may live elsewhere by now:
   * merging duplicates in Zotero moves it to the item that is kept. Unknown in
   * entries written before this field existed, until the server lists the file.
   */
  itemId?: number;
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

/** In `localFields`: the field was filled, its text at that time is not known. */
export const UNKNOWN_TEXT = "?";

/**
 * What the last sync left of a linked reference on either side. Zotero may
 * return a text in another form than it was given, so each side is compared
 * with its own past only: that the two differ is no edit.
 */
export interface ItemSyncSnapshotEntry {
  /** Server `updated_at` as of the last clean sync for this item. */
  serverUpdatedAt: string;
  /** Server `collections_updated_at` as of the last clean sync for this item. */
  serverCollectionsUpdatedAt: string;
  /** Sorted editable (non-locked, non-default) miscite collection IDs. */
  collectionIds: number[];
  /**
   * `getLocalVersion` of the Zotero item when its content was last read or
   * written, so a later edit shows even after the computer's clock ran fast.
   */
  localVersion?: string;
  /** What version 0.3.3 has instead: the item's last edit in epoch ms. */
  localModifiedMs?: number;
  /** Whether the item was inside the miscite.review subtree at last sync (legacy alias for inMisciteSubtree). */
  inRoot: boolean;
  /** Whether the item belonged to the miscite.review subtree (root or any subcollection) at last sync. */
  inMisciteSubtree?: boolean;
  /** Whether the item belonged to server-managed "Own publications" at last sync. */
  isOwnPublication?: boolean;
  /**
   * Fingerprint of each field on miscite at the last sync. Missing in state
   * files of version 0.3.3.
   */
  serverFields?: Record<string, string>;
  /** The same for the fields in Zotero: "" if empty, or `UNKNOWN_TEXT`. */
  localFields: Record<string, string>;
  /**
   * The Zotero key that miscite has for the reference, if it is that of the
   * copy on another computer. An edit is sent under that key.
   */
  otherKey?: string;
  /**
   * `detailsFingerprint` of what miscite has of volume, pages, editors and so
   * on. A push sends them again when they change.
   */
  sentDetails?: string;
  /**
   * Written after the last pull. The website may have got a file in between,
   * which the answer does not tell: the next pull lists the files.
   */
  mayHaveNewFiles?: boolean;
}

/** A Zotero item whose work is on miscite already, as another Zotero item. */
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
  /** End of the last sync that ran through, or "" when none has yet. */
  at: string;
  ok: boolean;
  created: number;
  updated: number;
  deleted: number;
  errors: number;
  /** The first few references that could not be synced completely. */
  failedTitles?: string[];
  /** Deletes that wait for the user's confirmation. */
  held?: number;
  /** References that Zotero Sync still has to bring from another computer. */
  awaited?: number;
  /** References deleted on miscite that stay until Zotero Sync has run. */
  awaitedDeletes?: number;
  /** References that are in Zotero twice; only one of each is on miscite. */
  duplicates?: number;
  /** The first few of them. */
  duplicateTitles?: string[];
  /** Why the sync did not run through, in the user's language. */
  message?: string;
}

export interface DeleteQueueEntry {
  type: string;
  id: string;
  ts: number;
}

/**
 * What the user wants to happen with deletes that are too many to pass on
 * unasked, by `item:m<id>` or `file:m<id>`: not decided yet, or bring back.
 */
export type HeldDeletes = Record<string, "later" | "keep">;

export interface SyncStateFileData {
  version: 1;
  /** miscite account the mappings below belong to. */
  accountId: string;
  /** Zotero key of the miscite.review folder at the last sync. */
  rootCollectionKey: string;
  lastSyncTime: string;
  pushWatermark: string;
  itemKeyMap: KeyMap;
  collectionKeyMap: KeyMap;
  collectionMetaMap: CollectionMetaMap;
  fileKeyMap: FileKeyMap;
  itemSyncSnapshot: ItemSyncSnapshotMap;
  /** By Zotero key: what was sent last, if miscite's answer did not arrive. */
  unansweredItems: ItemSyncSnapshotMap;
  collectionSyncSnapshot: CollectionSyncSnapshotMap;
  pendingZoteroKeys: Record<string, string>;
  pendingZoteroColKeys: Record<string, string>;
  /** Folders new in Zotero; the references in them still have to be filed. */
  arrivedCollectionIds: number[];
  /** A sync has begun to link things with miscite, and not ended yet. */
  isSyncOpen: boolean;
  deferredConflictKeys: DeferredConflictMap;
  /** Zotero items that the user wants back, here and on miscite. */
  restoredItemKeys: string[];
  restoredCollectionKeys: string[];
  /** Zotero items whose removal is done, here and on miscite. */
  removedItemKeys: string[];
  deleteQueue: DeleteQueueEntry[];
  heldDeletes: HeldDeletes;
  retryPullIds: number[];
  retryPushKeys: string[];
  dirtyCollectionItemKeys: string[];
  /** When the user touched these items and the `restoredCollectionKeys` last. */
  dirtyCollectionItemTimes: Record<string, number>;
  skippedFileHashes: Record<string, string>;
}

type KeyMapPref = "itemKeyMap" | "collectionKeyMap" | "fileKeyMap";
type SyncStateField = Exclude<keyof SyncStateFileData, "version">;

const PREFS_PREFIX = config.prefsPrefix;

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

// ── External JSON State Store (Profile Directory) ────────────────────

let _state: SyncStateFileData | null = null;
let _initialized = false;
let _initPromise: Promise<void> | null = null;
let _stateFilePath: string | null = null;
let _dirty = false;
let _writeScheduled = false;
let _writeInFlight: Promise<void> | null = null;
let _lastWriteAt = 0;
/** What the state file has: a sync that changes nothing writes nothing. */
let _writtenJson = "";
let _generation = 0;
const _preInitTouchedFields = new Set<SyncStateField>();

function createEmptySyncState(): SyncStateFileData {
  return {
    version: 1,
    accountId: "",
    rootCollectionKey: "",
    lastSyncTime: "",
    pushWatermark: "",
    itemKeyMap: {},
    collectionKeyMap: {},
    collectionMetaMap: {},
    fileKeyMap: {},
    itemSyncSnapshot: {},
    unansweredItems: {},
    collectionSyncSnapshot: {},
    pendingZoteroKeys: {},
    pendingZoteroColKeys: {},
    arrivedCollectionIds: [],
    isSyncOpen: false,
    deferredConflictKeys: {},
    restoredItemKeys: [],
    restoredCollectionKeys: [],
    removedItemKeys: [],
    deleteQueue: [],
    heldDeletes: {},
    retryPullIds: [],
    retryPushKeys: [],
    dirtyCollectionItemKeys: [],
    dirtyCollectionItemTimes: {},
    skippedFileHashes: {},
  };
}

/**
 * Resolve the per-profile, per-machine Zotero profile directory across
 * Zotero 7–10 (preferring Gecko's `PathUtils.profileDir`, with defensive
 * fallbacks to `Zotero.Profile.dir` and `Zotero.getProfileDirectory().path`).
 */
function resolveProfileDir(): string | null {
  try {
    if (
      typeof PathUtils !== "undefined" &&
      typeof PathUtils.profileDir === "string" &&
      PathUtils.profileDir.trim()
    ) {
      return PathUtils.profileDir;
    }
  } catch {
    // Fall through
  }
  try {
    if (typeof Zotero !== "undefined") {
      const z = Zotero as unknown as {
        Profile?: { dir?: unknown };
        getProfileDirectory?: () => { path?: unknown } | null;
      };
      if (typeof z.Profile?.dir === "string" && z.Profile.dir.trim()) {
        return z.Profile.dir;
      }
      const nsDir = z.getProfileDirectory?.();
      if (typeof nsDir?.path === "string" && nsDir.path.trim()) {
        return nsDir.path;
      }
    }
  } catch {
    // Fall through
  }
  return null;
}

/**
 * Compute the platform-native path to `miscite-connector-state.json` inside
 * the Zotero profile directory via `PathUtils.join` (safe on Windows 11,
 * macOS, and Linux — never hardcodes `/`).
 */
export function getSyncStateFilePath(): string | null {
  const profileDir = resolveProfileDir();
  if (!profileDir || typeof PathUtils === "undefined") return null;
  try {
    return PathUtils.join(profileDir, SYNC_STATE_FILENAME);
  } catch {
    return null;
  }
}

// ── Normalizers & Clones ─────────────────────────────────────────────

function parseRawJson(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function normalizeKeyMapValue(raw: unknown): KeyMap {
  const parsed = parseRawJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const out: KeyMap = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === "string" || typeof v === "number") {
      out[k] = v;
    }
  }
  return out;
}

function normalizeFileKeyMapValue(raw: unknown): FileKeyMap {
  const parsed = parseRawJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const out: FileKeyMap = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === "string") {
      if (v) out[k] = v;
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      const rec = v as Partial<FileKeyMapRecord>;
      if (typeof rec.key === "string" && rec.key) {
        const extra = Array.isArray(rec.extraKeys)
          ? Array.from(
              new Set(
                rec.extraKeys.filter(
                  (ek): ek is string =>
                    typeof ek === "string" && ek.length > 0 && ek !== rec.key,
                ),
              ),
            )
          : [];
        const sha =
          typeof rec.sha256 === "string" && rec.sha256.length > 0
            ? rec.sha256
            : null;
        out[k] = {
          key: rec.key,
          sha256: sha,
          ...(extra.length > 0 && { extraKeys: extra }),
          ...(typeof rec.itemId === "number" && { itemId: rec.itemId }),
        };
      }
    }
  }
  return out;
}

function normalizeCollectionMetaMapValue(raw: unknown): CollectionMetaMap {
  const parsed = parseRawJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const out: CollectionMetaMap = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const entry = v as Partial<CollectionMeta>;
    out[k] = {
      is_system: Boolean(entry.is_system),
      is_membership_locked: Boolean(entry.is_membership_locked),
      is_default: Boolean(entry.is_default),
      name: typeof entry.name === "string" ? entry.name : "",
    };
  }
  return out;
}

/** An entry as version 0.3.3 wrote it, with the names of the filled fields. */
type OldSnapshotEntry = Partial<ItemSyncSnapshotEntry> & {
  populatedFields?: unknown;
};

function normalizeItemSyncSnapshotValue(
  raw: unknown,
  /** Of version 0.3.3: the items that had a note in Zotero, and its key. */
  noteKeyMap?: unknown,
): ItemSyncSnapshotMap {
  const parsed = parseRawJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const syncedNotes = (parseRawJson(noteKeyMap) ?? {}) as KeyMap;
  const out: ItemSyncSnapshotMap = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const entry = v as OldSnapshotEntry;
    const inSubtree = Boolean(entry.inMisciteSubtree ?? entry.inRoot);
    const filled = Array.isArray(entry.populatedFields)
      ? entry.populatedFields.map(String)
      : [];
    if (syncedNotes[k]) filled.push("notes");
    out[k] = {
      serverUpdatedAt:
        typeof entry.serverUpdatedAt === "string" ? entry.serverUpdatedAt : "",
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
      localFields:
        entry.localFields && typeof entry.localFields === "object"
          ? { ...entry.localFields }
          : Object.fromEntries(filled.map((field) => [field, UNKNOWN_TEXT])),
      inRoot: inSubtree,
      inMisciteSubtree: inSubtree,
      isOwnPublication: Boolean(entry.isOwnPublication),
    };
    if (typeof entry.localVersion === "string") {
      out[k].localVersion = entry.localVersion;
    } else if (typeof entry.localModifiedMs === "number") {
      out[k].localModifiedMs = entry.localModifiedMs;
    }
    if (entry.serverFields && typeof entry.serverFields === "object") {
      out[k].serverFields = { ...entry.serverFields };
    }
    if (typeof entry.otherKey === "string") out[k].otherKey = entry.otherKey;
    if (typeof entry.sentDetails === "string") {
      out[k].sentDetails = entry.sentDetails;
    }
    if (entry.mayHaveNewFiles) out[k].mayHaveNewFiles = true;
  }
  return out;
}

function normalizeCollectionSyncSnapshotValue(
  raw: unknown,
): CollectionSyncSnapshotMap {
  const parsed = parseRawJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const out: CollectionSyncSnapshotMap = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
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
}

function normalizeNormalizedKeyRecord(raw: unknown): Record<string, string> {
  const parsed = parseRawJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === "string") {
      const norm = normalizeZoteroKey(v);
      if (norm) out[k] = norm;
    }
  }
  return out;
}

function normalizeDeferredConflictMapValue(raw: unknown): DeferredConflictMap {
  const parsed = parseRawJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const out: DeferredConflictMap = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    const normKey = normalizeZoteroKey(k);
    if (!normKey || !v || typeof v !== "object" || Array.isArray(v)) continue;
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
}

function normalizeRestoredKeysValue(raw: unknown): string[] {
  const parsed = parseRawJson(raw);
  if (!Array.isArray(parsed)) return [];
  return Array.from(
    new Set(
      parsed
        .map((k) => (typeof k === "string" ? normalizeZoteroKey(k) : ""))
        .filter(Boolean),
    ),
  );
}

function normalizeDeleteQueueValue(raw: unknown): DeleteQueueEntry[] {
  const parsed = parseRawJson(raw);
  if (!Array.isArray(parsed)) return [];
  const out: DeleteQueueEntry[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const e = entry as Partial<DeleteQueueEntry>;
    if (typeof e.type === "string" && typeof e.id === "string" && e.id) {
      out.push({
        type: e.type,
        id: e.id,
        ts: typeof e.ts === "number" && Number.isFinite(e.ts) ? e.ts : 0,
      });
    }
  }
  return out;
}

function normalizeHeldDeletesValue(raw: unknown): HeldDeletes {
  const out: HeldDeletes = {};
  for (const [key, answer] of Object.entries((raw ?? {}) as HeldDeletes)) {
    if (answer === "later" || answer === "keep") out[key] = answer;
  }
  return out;
}

function normalizeRetryPullIdsValue(raw: unknown): number[] {
  const parsed = parseRawJson(raw);
  if (!Array.isArray(parsed)) return [];
  return Array.from(
    new Set(
      parsed.filter(
        (id): id is number =>
          typeof id === "number" && Number.isInteger(id) && id > 0,
      ),
    ),
  );
}

function normalizeStringListValue(raw: unknown): string[] {
  const parsed = parseRawJson(raw);
  if (!Array.isArray(parsed)) return [];
  return Array.from(
    new Set(
      parsed.filter(
        (key): key is string => typeof key === "string" && key.length > 0,
      ),
    ),
  );
}

function normalizeDirtyTimesValue(raw: unknown): Record<string, number> {
  const parsed = parseRawJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) {
      out[k] = v;
    }
  }
  return out;
}

function normalizeSkippedFileHashesValue(raw: unknown): Record<string, string> {
  const parsed = parseRawJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === "string" && v.length > 0) {
      out[k] = v;
    }
  }
  return out;
}

function normalizeSyncStateFileData(
  raw: Record<string, unknown>,
): SyncStateFileData {
  return {
    version: 1,
    accountId: typeof raw.accountId === "string" ? raw.accountId : "",
    rootCollectionKey:
      typeof raw.rootCollectionKey === "string"
        ? normalizeZoteroKey(raw.rootCollectionKey)
        : "",
    lastSyncTime: typeof raw.lastSyncTime === "string" ? raw.lastSyncTime : "",
    pushWatermark:
      typeof raw.pushWatermark === "string" ? raw.pushWatermark : "",
    itemKeyMap: normalizeKeyMapValue(raw.itemKeyMap),
    collectionKeyMap: normalizeKeyMapValue(raw.collectionKeyMap),
    collectionMetaMap: normalizeCollectionMetaMapValue(raw.collectionMetaMap),
    fileKeyMap: normalizeFileKeyMapValue(raw.fileKeyMap),
    itemSyncSnapshot: normalizeItemSyncSnapshotValue(
      raw.itemSyncSnapshot,
      raw.noteKeyMap,
    ),
    unansweredItems: normalizeItemSyncSnapshotValue(raw.unansweredItems),
    collectionSyncSnapshot: normalizeCollectionSyncSnapshotValue(
      raw.collectionSyncSnapshot,
    ),
    pendingZoteroKeys: normalizeNormalizedKeyRecord(raw.pendingZoteroKeys),
    pendingZoteroColKeys: normalizeNormalizedKeyRecord(
      raw.pendingZoteroColKeys,
    ),
    arrivedCollectionIds: normalizeRetryPullIdsValue(raw.arrivedCollectionIds),
    isSyncOpen: raw.isSyncOpen === true,
    deferredConflictKeys: normalizeDeferredConflictMapValue(
      raw.deferredConflictKeys,
    ),
    restoredItemKeys: normalizeRestoredKeysValue(raw.restoredItemKeys),
    restoredCollectionKeys: normalizeRestoredKeysValue(
      raw.restoredCollectionKeys,
    ),
    removedItemKeys: normalizeRestoredKeysValue(raw.removedItemKeys),
    deleteQueue: normalizeDeleteQueueValue(raw.deleteQueue),
    heldDeletes: normalizeHeldDeletesValue(raw.heldDeletes),
    retryPullIds: normalizeRetryPullIdsValue(raw.retryPullIds),
    retryPushKeys: normalizeStringListValue(raw.retryPushKeys),
    dirtyCollectionItemKeys: normalizeStringListValue(
      raw.dirtyCollectionItemKeys,
    ),
    dirtyCollectionItemTimes: normalizeDirtyTimesValue(
      raw.dirtyCollectionItemTimes,
    ),
    skippedFileHashes: normalizeSkippedFileHashesValue(raw.skippedFileHashes),
  };
}

function readRawLegacyPref(key: LegacySyncStatePrefKey): unknown {
  try {
    if (typeof Zotero !== "undefined" && Zotero.Prefs?.get) {
      return Zotero.Prefs.get(`${PREFS_PREFIX}.${key}`, true);
    }
  } catch {
    // Ignore missing/unreadable pref
  }
  return undefined;
}

function readLegacySyncStateFromPrefs(): {
  state: SyncStateFileData;
  hasAnyPrefSet: boolean;
  hasNonEmptyData: boolean;
} {
  const rawObj: Record<string, unknown> = {};
  let hasAnyPrefSet = false;
  let hasNonEmptyData = false;
  for (const key of LEGACY_SYNC_STATE_PREF_KEYS) {
    const val = readRawLegacyPref(key);
    if (val !== undefined && val !== null) {
      hasAnyPrefSet = true;
      rawObj[key] = val;
      if (
        typeof val === "string" &&
        val.length > 0 &&
        val !== "{}" &&
        val !== "[]"
      ) {
        hasNonEmptyData = true;
      }
    }
  }
  return {
    state: normalizeSyncStateFileData(rawObj),
    hasAnyPrefSet,
    hasNonEmptyData,
  };
}

function clearLegacySyncStatePrefs(): void {
  for (const key of LEGACY_SYNC_STATE_PREF_KEYS) {
    if (readRawLegacyPref(key) === undefined) continue;
    try {
      clearPref(key);
    } catch {
      // Ignore unset or non-clearable legacy pref
    }
  }
}

function mergePreInitMutations(
  base: SyncStateFileData,
  preInit: SyncStateFileData,
  touched: Set<SyncStateField>,
): SyncStateFileData {
  if (touched.size === 0) return base;
  const merged: SyncStateFileData = { ...base };
  for (const field of touched) {
    if (field === "deleteQueue") {
      const seen = new Set(base.deleteQueue.map((e) => `${e.type}:${e.id}`));
      const combined = [...base.deleteQueue];
      for (const e of preInit.deleteQueue) {
        const k = `${e.type}:${e.id}`;
        if (!seen.has(k)) {
          seen.add(k);
          combined.push(e);
        }
      }
      merged.deleteQueue = combined;
    } else if (field === "dirtyCollectionItemKeys") {
      merged.dirtyCollectionItemKeys = Array.from(
        new Set([
          ...base.dirtyCollectionItemKeys,
          ...preInit.dirtyCollectionItemKeys,
        ]),
      );
    } else if (field === "dirtyCollectionItemTimes") {
      const combined = { ...base.dirtyCollectionItemTimes };
      for (const [k, ts] of Object.entries(preInit.dirtyCollectionItemTimes)) {
        combined[k] = Math.max(combined[k] ?? 0, ts);
      }
      merged.dirtyCollectionItemTimes = combined;
    } else if (field === "restoredItemKeys") {
      merged.restoredItemKeys = Array.from(
        new Set([...base.restoredItemKeys, ...preInit.restoredItemKeys]),
      );
    } else {
      (merged as unknown as Record<string, unknown>)[field] = preInit[field];
    }
  }
  return merged;
}

async function writeStateAtomically(
  filePath: string,
  json: string,
): Promise<void> {
  if (
    typeof IOUtils === "undefined" ||
    typeof IOUtils.writeUTF8 !== "function"
  ) {
    return;
  }
  await IOUtils.writeUTF8(filePath, json, {
    tmpPath: `${filePath}.tmp`,
  });
}

async function drainPersistQueue(gen: number): Promise<void> {
  while (_writeInFlight) await _writeInFlight;
  if (gen !== _generation || !_dirty || !_state || !_stateFilePath) return;
  _dirty = false;
  const snapshotJson = JSON.stringify(_state);
  if (snapshotJson === _writtenJson) return;
  const targetPath = _stateFilePath;
  _lastWriteAt = Date.now();
  const run = (async () => {
    try {
      await writeStateAtomically(targetPath, snapshotJson);
      if (gen === _generation) _writtenJson = snapshotJson;
    } catch (err) {
      if (gen === _generation) _dirty = true;
      log(`Failed to persist sync state to ${targetPath}: ${err}`);
    }
  })();
  const tracked = run.finally(() => {
    if (_writeInFlight === tracked) {
      _writeInFlight = null;
    }
  });
  _writeInFlight = tracked;
  await tracked;
}

function schedulePersist(): void {
  _dirty = true;
  if (!_initialized || !_stateFilePath) {
    // Wait for initSyncState() before writing to disk so an early pre-init
    // write never clobbers the existing state file on disk.
    return;
  }
  if (_writeScheduled) return;
  _writeScheduled = true;
  const gen = _generation;
  // A change is written at once, unless there was a write just before: a sync
  // changes the state with every reference, and the file holds all of them.
  const wait = Math.min(
    _lastWriteAt + WRITE_INTERVAL_MS - Date.now(),
    WRITE_INTERVAL_MS, // the clock may have been set back
  );
  void (wait > 0 ? defaultSleep(wait) : Promise.resolve()).then(() => {
    if (gen !== _generation) return;
    _writeScheduled = false;
    void drainPersistQueue(gen);
  });
}

function ensureStateSync(): SyncStateFileData {
  if (!_state) {
    // Synchronous fallback before initSyncState(): read any legacy prefs in
    // memory WITHOUT clearing prefs (initSyncState handles disk load / atomic
    // migration + pref cleanup).
    _state = readLegacySyncStateFromPrefs().state;
  }
  return _state;
}

function updateStateField<K extends SyncStateField>(
  field: K,
  value: SyncStateFileData[K],
): void {
  const state = ensureStateSync();
  if (!_initialized) {
    _preInitTouchedFields.add(field);
  }
  state[field] = value;
  schedulePersist();
}

/**
 * Initialize the external JSON sync-state store from the Zotero profile
 * directory (`miscite-connector-state.json`). Performs a safe one-time
 * migration from legacy `Zotero.Prefs` entries on first run and clears legacy
 * prefs ONLY after the atomic file write succeeds. Safe to call repeatedly
 * (single-flight idempotent).
 */
export async function initSyncState(): Promise<void> {
  if (_initialized) return;
  if (_initPromise) {
    return _initPromise;
  }

  const gen = _generation;
  const task = (async () => {
    const filePath = getSyncStateFilePath();
    if (gen !== _generation) return;
    _stateFilePath = filePath;

    const canUseDisk =
      Boolean(filePath) &&
      typeof IOUtils !== "undefined" &&
      typeof IOUtils.exists === "function" &&
      typeof IOUtils.readUTF8 === "function" &&
      typeof IOUtils.writeUTF8 === "function";

    // Helper: read live pre-/mid-init mutations AFTER async disk reads finish
    // so no synchronous mutation arriving while suspended on I/O is ever lost.
    const mergeLivePendingMutations = (
      base: SyncStateFileData,
    ): { state: SyncStateFileData; hadPending: boolean } => {
      if (_state && _preInitTouchedFields.size > 0) {
        const merged = mergePreInitMutations(
          base,
          _state,
          _preInitTouchedFields,
        );
        return { state: merged, hadPending: true };
      }
      return { state: base, hadPending: false };
    };

    // Helper: commit initial state while keeping `_initialized = false` across
    // the initial atomic write so `schedulePersist()` CANNOT race on
    // `${filePath}.tmp`; any mutation arriving during `writeStateAtomically`
    // mutates live `_state` + `_preInitTouchedFields` and is flushed right after.
    const commitAndWriteInitialState = async (
      targetPath: string,
      baseState: SyncStateFileData,
      onWriteSucceeded?: () => void,
      onWriteFailed?: (err: unknown) => void,
    ): Promise<void> => {
      const { state: initialState } = mergeLivePendingMutations(baseState);
      if (gen !== _generation) return;
      _state = initialState;
      _preInitTouchedFields.clear();

      const snapshotJson = JSON.stringify(initialState);
      let writeOk = false;
      try {
        await writeStateAtomically(targetPath, snapshotJson);
        writeOk = true;
      } catch (err) {
        onWriteFailed?.(err);
      }

      if (gen !== _generation) return;
      if (writeOk) _writtenJson = snapshotJson;
      const hadMidWriteMutations = _preInitTouchedFields.size > 0;
      _preInitTouchedFields.clear();
      _initialized = true;

      if (writeOk) {
        onWriteSucceeded?.();
        if (hadMidWriteMutations) {
          _dirty = true;
          await drainPersistQueue(gen);
        } else {
          _dirty = false;
        }
      } else {
        _dirty = true;
      }
    };

    if (canUseDisk && filePath) {
      let fileExists = false;
      try {
        fileExists = await IOUtils.exists(filePath);
      } catch (err) {
        log(`Failed checking sync state file existence (${filePath}): ${err}`);
      }

      if (gen !== _generation) return;

      if (fileExists) {
        try {
          const raw = await IOUtils.readUTF8(filePath);
          const parsed: unknown = JSON.parse(raw);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("Sync state JSON root is not an object");
          }
          const diskState = normalizeSyncStateFileData(
            parsed as Record<string, unknown>,
          );
          if (gen !== _generation) return;
          const { state: loaded, hadPending } =
            mergeLivePendingMutations(diskState);
          _state = loaded;
          _writtenJson = raw;
          _preInitTouchedFields.clear();
          _initialized = true;
          // Clear any leftover legacy prefs from an interrupted prior migration
          clearLegacySyncStatePrefs();
          if (hadPending) {
            _dirty = true;
            await drainPersistQueue(gen);
          } else {
            _dirty = false;
          }
          return;
        } catch (err) {
          log(
            `Sync state file ${filePath} is corrupted or unreadable (${err});` +
              ` backing up and resetting safely`,
          );
          if (typeof IOUtils.move === "function") {
            const backupPath = `${filePath}.corrupt-${Date.now()}`;
            try {
              await IOUtils.move(filePath, backupPath);
              log(`Backed up corrupt sync state file to ${backupPath}`);
            } catch (moveErr) {
              log(`Failed backing up corrupt sync state file: ${moveErr}`);
            }
          }
          if (gen !== _generation) return;
          const legacy = readLegacySyncStateFromPrefs();
          const baseRecovered = legacy.hasNonEmptyData
            ? legacy.state
            : createEmptySyncState();
          await commitAndWriteInitialState(
            filePath,
            baseRecovered,
            () => {
              if (legacy.hasAnyPrefSet) {
                clearLegacySyncStatePrefs();
              }
            },
            (writeErr) => {
              log(`Failed writing recovered sync state file: ${writeErr}`);
            },
          );
          return;
        }
      }

      // State file does not exist yet: one-time migration from legacy Zotero.Prefs
      const legacy = readLegacySyncStateFromPrefs();
      await commitAndWriteInitialState(
        filePath,
        legacy.state,
        () => {
          if (legacy.hasAnyPrefSet) {
            clearLegacySyncStatePrefs();
            if (legacy.hasNonEmptyData) {
              log(
                `Migrated sync state from Zotero.Prefs to ${filePath}` +
                  ` and cleared legacy prefs`,
              );
            }
          }
        },
        (err) => {
          // Keep legacy prefs intact so no data is ever lost if disk write fails!
          log(
            `Failed migrating sync state to ${filePath}` +
              ` (legacy Zotero.Prefs preserved): ${err}`,
          );
        },
      );
      return;
    }

    // No profile dir / IOUtils available (e.g. stripped test environment)
    const legacy = readLegacySyncStateFromPrefs();
    if (gen !== _generation) return;
    const { state: loaded } = mergeLivePendingMutations(legacy.state);
    _state = loaded;
    _preInitTouchedFields.clear();
    _initialized = true;
  })();

  const tracked = task.finally(() => {
    if (_initPromise === tracked) {
      _initPromise = null;
    }
  });
  _initPromise = tracked;
  return tracked;
}

/**
 * Flush any pending in-memory sync-state mutations atomically to disk.
 * Safe to call at the end of `sync()`, before/after Full Re-sync, and on
 * shutdown.
 */
export async function flushSyncState(): Promise<void> {
  if (!_initialized) {
    await initSyncState();
  }
  await drainPersistQueue(_generation);
}

/**
 * Reset the in-memory state store (intended for test isolation between runs).
 */
export function resetSyncStateStore(): void {
  _generation++;
  _state = null;
  _initialized = false;
  _initPromise = null;
  _stateFilePath = null;
  _dirty = false;
  _writeScheduled = false;
  _writeInFlight = null;
  _lastWriteAt = 0;
  _writtenJson = "";
  _preInitTouchedFields.clear();
  _collectionIdToKeyCache.clear();
}

/**
 * Forget what was synced with which account and folder, so the next sync
 * starts as a first sync. Neither Zotero nor miscite is changed.
 */
export function clearSyncState(): void {
  const empty = createEmptySyncState();
  for (const key of Object.keys(empty) as Array<keyof SyncStateFileData>) {
    if (key !== "version") updateStateField(key, empty[key]);
  }
}

// ── Typed Sync-State Accessors (External JSON Store) ─────────────────

export function getAccountId(): string {
  return ensureStateSync().accountId;
}

export function setAccountId(value: string): void {
  updateStateField("accountId", value);
}

export function getRootCollectionKey(): string {
  return ensureStateSync().rootCollectionKey;
}

export function setRootCollectionKey(value: string): void {
  updateStateField("rootCollectionKey", normalizeZoteroKey(value));
}

export function getLastSyncTime(): string {
  return ensureStateSync().lastSyncTime;
}

export function setLastSyncTime(value: string): void {
  updateStateField("lastSyncTime", typeof value === "string" ? value : "");
}

export function getPushWatermark(): string {
  return ensureStateSync().pushWatermark;
}

export function setPushWatermark(value: string): void {
  updateStateField("pushWatermark", typeof value === "string" ? value : "");
}

export function getKeyMap(key: KeyMapPref): KeyMap {
  if (key === "fileKeyMap") {
    const fk = ensureStateSync().fileKeyMap;
    const out: KeyMap = {};
    for (const [mk, entry] of Object.entries(fk)) {
      const k = getFileEntryKey(entry);
      if (k) out[mk] = k;
    }
    return out;
  }
  return { ...ensureStateSync()[key] };
}

export function setKeyMap(key: KeyMapPref, map: KeyMap): void {
  if (key === "fileKeyMap") {
    const normalized: FileKeyMap = {};
    for (const [mk, v] of Object.entries(map)) {
      if (typeof v === "string" && v) {
        normalized[mk] = v;
      }
    }
    updateStateField("fileKeyMap", normalized);
    return;
  }
  updateStateField(key, normalizeKeyMapValue(map));
}

export function getFileKeyMap(): FileKeyMap {
  return { ...ensureStateSync().fileKeyMap };
}

export function setFileKeyMap(map: FileKeyMap): void {
  updateStateField("fileKeyMap", normalizeFileKeyMapValue(map));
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

/** The miscite item that has this file, if the entry knows it. */
export function getFileEntryItemId(
  entry: FileKeyMapEntry | undefined,
): number | undefined {
  return typeof entry === "object" ? entry.itemId : undefined;
}

/** The same entry for these attachments only (at least one). */
export function withFileEntryKeys(
  entry: FileKeyMapEntry | undefined,
  keys: string[],
): FileKeyMapRecord {
  const [key, ...extraKeys] = keys;
  const itemId = getFileEntryItemId(entry);
  return {
    key,
    sha256: getFileEntrySha256(entry),
    ...(extraKeys.length > 0 && { extraKeys }),
    ...(itemId && { itemId }),
  };
}

export function getCollectionMetaMap(): CollectionMetaMap {
  const src = ensureStateSync().collectionMetaMap;
  const out: CollectionMetaMap = {};
  for (const [k, v] of Object.entries(src)) {
    out[k] = { ...v };
  }
  return out;
}

export function setCollectionMetaMap(map: CollectionMetaMap): void {
  updateStateField("collectionMetaMap", normalizeCollectionMetaMapValue(map));
}

export function getItemSyncSnapshot(
  field: "itemSyncSnapshot" | "unansweredItems" = "itemSyncSnapshot",
): ItemSyncSnapshotMap {
  const src = ensureStateSync()[field];
  const out: ItemSyncSnapshotMap = {};
  for (const [k, v] of Object.entries(src)) {
    out[k] = {
      ...v,
      collectionIds: [...v.collectionIds],
      localFields: { ...v.localFields },
    };
  }
  return out;
}

export function setItemSyncSnapshot(map: ItemSyncSnapshotMap): void {
  updateStateField("itemSyncSnapshot", normalizeItemSyncSnapshotValue(map));
}

export function getUnansweredItems(): ItemSyncSnapshotMap {
  return getItemSyncSnapshot("unansweredItems");
}

export function setUnansweredItems(map: ItemSyncSnapshotMap): void {
  updateStateField("unansweredItems", normalizeItemSyncSnapshotValue(map));
}

export function getCollectionSyncSnapshot(): CollectionSyncSnapshotMap {
  const src = ensureStateSync().collectionSyncSnapshot;
  const out: CollectionSyncSnapshotMap = {};
  for (const [k, v] of Object.entries(src)) {
    out[k] = { ...v };
  }
  return out;
}

export function setCollectionSyncSnapshot(
  map: CollectionSyncSnapshotMap,
): void {
  updateStateField(
    "collectionSyncSnapshot",
    normalizeCollectionSyncSnapshotValue(map),
  );
}

export function getPendingZoteroKeys(): Record<string, string> {
  return { ...ensureStateSync().pendingZoteroKeys };
}

export function setPendingZoteroKeys(map: Record<string, string>): void {
  updateStateField("pendingZoteroKeys", normalizeNormalizedKeyRecord(map));
}

export function getPendingZoteroColKeys(): Record<string, string> {
  return { ...ensureStateSync().pendingZoteroColKeys };
}

export function setPendingZoteroColKeys(map: Record<string, string>): void {
  updateStateField("pendingZoteroColKeys", normalizeNormalizedKeyRecord(map));
}

export function getArrivedCollectionIds(): number[] {
  return [...ensureStateSync().arrivedCollectionIds];
}

export function setArrivedCollectionIds(ids: number[]): void {
  updateStateField("arrivedCollectionIds", normalizeRetryPullIdsValue(ids));
}

export function isSyncOpen(): boolean {
  return ensureStateSync().isSyncOpen;
}

export function setSyncOpen(isOpen: boolean): void {
  updateStateField("isSyncOpen", isOpen);
}

export function getDeferredConflictKeys(): DeferredConflictMap {
  const src = ensureStateSync().deferredConflictKeys;
  const out: DeferredConflictMap = {};
  for (const [k, v] of Object.entries(src)) {
    out[k] = { ...v };
  }
  return out;
}

export function setDeferredConflictKeys(map: DeferredConflictMap): void {
  updateStateField(
    "deferredConflictKeys",
    normalizeDeferredConflictMapValue(map),
  );
}

export function getRestoredItemKeys(): string[] {
  return [...ensureStateSync().restoredItemKeys];
}

export function setRestoredItemKeys(keys: string[]): void {
  updateStateField("restoredItemKeys", normalizeRestoredKeysValue(keys));
}

export function getRestoredCollectionKeys(): string[] {
  return [...ensureStateSync().restoredCollectionKeys];
}

export function setRestoredCollectionKeys(keys: string[]): void {
  updateStateField("restoredCollectionKeys", normalizeRestoredKeysValue(keys));
}

export function getRemovedItemKeys(): string[] {
  return [...ensureStateSync().removedItemKeys];
}

export function setRemovedItemKeys(keys: string[]): void {
  updateStateField("removedItemKeys", normalizeRestoredKeysValue(keys));
}

export function getHeldDeletes(): HeldDeletes {
  return { ...ensureStateSync().heldDeletes };
}

export function setHeldDeletes(map: HeldDeletes): void {
  updateStateField("heldDeletes", normalizeHeldDeletesValue(map));
}

export function getDirtyCollectionItemTimes(): Record<string, number> {
  return { ...ensureStateSync().dirtyCollectionItemTimes };
}

export function setDirtyCollectionItemTimes(map: Record<string, number>): void {
  updateStateField("dirtyCollectionItemTimes", normalizeDirtyTimesValue(map));
}

export function getSkippedFileHashes(): Record<string, string> {
  return { ...ensureStateSync().skippedFileHashes };
}

export function setSkippedFileHashes(map: Record<string, string>): void {
  updateStateField("skippedFileHashes", normalizeSkippedFileHashesValue(map));
}

// Small UI summary pref (stays in Zotero.Prefs, ~150 bytes)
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

export function getDeleteQueue(): DeleteQueueEntry[] {
  return ensureStateSync().deleteQueue.map((e) => ({ ...e }));
}

export function setDeleteQueue(entries: DeleteQueueEntry[]): void {
  updateStateField("deleteQueue", normalizeDeleteQueueValue(entries));
}

export function getRetryPullIds(): number[] {
  return [...ensureStateSync().retryPullIds];
}

export function setRetryPullIds(ids: number[]): void {
  updateStateField("retryPullIds", normalizeRetryPullIdsValue(ids));
}

export function getRetryPushKeys(): string[] {
  return [...ensureStateSync().retryPushKeys];
}

export function setRetryPushKeys(keys: string[]): void {
  updateStateField("retryPushKeys", normalizeStringListValue(keys));
}

export function getDirtyCollectionItemKeys(): string[] {
  return [...ensureStateSync().dirtyCollectionItemKeys];
}

export function setDirtyCollectionItemKeys(keys: string[]): void {
  updateStateField("dirtyCollectionItemKeys", normalizeStringListValue(keys));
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
    const fileMap = ensureStateSync().fileKeyMap;
    const reverseByValue: Record<string, string> = {};
    for (const [mk, entry] of Object.entries(fileMap)) {
      for (const k of getFileEntryKeys(entry)) {
        reverseByValue[k] = mk;
        reverseByValue[normalizeZoteroKey(k)] = mk;
      }
    }
    return reverseByValue;
  }
  const keyMap = ensureStateSync()[prefName];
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

/** Tells whether a collection is miscite.review or sits below it. */
function makeUnderRootCheck(): (colId: number) => boolean {
  const rootColId = (getPref("rootCollectionId") as number) || 0;
  const rootCol = rootColId > 0 ? Zotero.Collections.get(rootColId) : null;
  const rootColKey = rootCol?.key ?? null;
  const libraryID =
    rootCol?.libraryID ??
    (typeof Zotero !== "undefined" ? Zotero.Libraries.userLibraryID : 1);
  const cache = new Map<number, boolean>();
  return (colId) => {
    let underRoot = cache.get(colId);
    if (underRoot === undefined) {
      underRoot = isCollectionUnderRoot(
        colId,
        rootColId,
        rootColKey,
        libraryID,
      );
      cache.set(colId, underRoot);
    }
    return underRoot;
  };
}

/**
 * Process Zotero Notifier delete/trash/modify/collection-item events and append
 * deduplicated entries to persistent queues (`deleteQueue`,
 * `dirtyCollectionItemKeys`, `dirtyCollectionItemTimes`, `restoredItemKeys`,
 * `restoredCollectionKeys`).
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

  // An item or folder that the user puts into miscite.review, edits there or
  // takes out of the Trash may have been deleted on the server before. Only
  // those keys may be recreated there (`allow_resurrect`). What Zotero Sync
  // writes does not count: a second computer that lags behind would undo the
  // delete.
  const fromZoteroSync = Boolean(extraData?.skipAutoSync);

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
    const addedKeys: string[] = [];
    let itemReverseMap: Record<string, string> | null = null;
    const getItemReverseMap = (): Record<string, string> =>
      (itemReverseMap ??= buildReverseMap("itemKeyMap"));
    const isUnderRoot = makeUnderRootCheck();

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
      if (!relevant && colId !== null && isUnderRoot(colId)) {
        relevant = true;
        if (event === "add" && !fromZoteroSync) addedKeys.push(zItem.key);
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
    if (addedKeys.length > 0) {
      setRestoredItemKeys([...getRestoredItemKeys(), ...addedKeys]);
    }
    return;
  }

  if (event === "modify" && type === "collection") {
    if (fromZoteroSync) return;
    const isUnderRoot = makeUnderRootCheck();
    const mapped = buildReverseMap("collectionKeyMap");
    const times = getDirtyCollectionItemTimes();
    const keys: string[] = [];
    for (const id of ids) {
      const col = Zotero.Collections.get(id as number);
      if (!col || (col as any).deleted || !isUnderRoot(col.id)) continue;
      const key = normalizeZoteroKey(col.key);
      if (!key || mapped[key]) continue;
      keys.push(key);
      times[key] = Date.now();
    }
    if (keys.length > 0) {
      setRestoredCollectionKeys([...getRestoredCollectionKeys(), ...keys]);
      setDirtyCollectionItemTimes(times);
    }
    return;
  }

  // Zotero's `modify` event does not say whether an item came from the Trash,
  // so every live, unmapped item inside miscite.review counts as brought back.
  if (event === "modify" && type === "item") {
    const isUnderRoot = makeUnderRootCheck();
    let deleteQueue: DeleteQueueEntry[] | null = null;
    let queuedItemIds: Set<string> | null = null;
    let itemReverseMap: Record<string, string> | null = null;
    let restoredKeys: string[] | null = null;
    let restoredSet: Set<string> | null = null;
    let dirtyTimes: Record<string, number> | null = null;
    let queueChanged = false;
    let restoredChanged = false;
    let timesChanged = false;

    for (const id of ids) {
      let zItem: Zotero.Item | undefined;
      let userTouched: boolean;
      try {
        zItem = Zotero.Items.get(id as number);
        userTouched =
          !fromZoteroSync &&
          Boolean(zItem?.isRegularItem()) &&
          zItem.getCollections().some(isUnderRoot);
      } catch {
        continue;
      }
      if (!zItem || zItem.deleted || !zItem.key) continue;

      deleteQueue ??= getDeleteQueue();
      if (!userTouched && deleteQueue.length === 0) continue;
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

      if (wasQueuedDelete || (userTouched && !mapKey)) {
        restoredKeys ??= getRestoredItemKeys();
        restoredSet ??= new Set(restoredKeys);
        const normKey = normalizeZoteroKey(zItem.key);
        if (normKey && !restoredSet.has(normKey)) {
          restoredKeys.push(normKey);
          restoredSet.add(normKey);
          restoredChanged = true;
        }
      }
      if (userTouched && !mapKey) {
        // Added here, not sent yet, and still wanted
        dirtyTimes ??= getDirtyCollectionItemTimes();
        if (dirtyTimes[zItem.key]) {
          dirtyTimes[zItem.key] = Date.now();
          timesChanged = true;
        }
      }
    }

    if (queueChanged && deleteQueue) {
      setDeleteQueue(deleteQueue);
    }
    if (restoredChanged && restoredKeys) {
      setRestoredItemKeys(restoredKeys);
    }
    if (timesChanged && dirtyTimes) {
      setDirtyCollectionItemTimes(dirtyTimes);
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
  const removedKeys = new Set<string>();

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
        removedKeys.add(normKey);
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
      const inTrash = event === "trash" && Zotero.Collections.get(numId);
      const colKey =
        extractKeyFromExtraData(extra) ||
        (inTrash && inTrash.key) ||
        (!isNaN(numId) ? getCachedCollectionKeyById(numId) : undefined);
      const cRev = getCollectionReverseMap();
      const matchKey =
        (colKey
          ? cRev[colKey] || cRev[normalizeZoteroKey(colKey)]
          : undefined) || cRev[String(id)];
      if (matchKey) {
        enqueue("collection", matchKey);
      } else if (inTrash && makeUnderRootCheck()(numId)) {
        // Not on miscite yet, but it may have references that are
        enqueue("collection", normalizeZoteroKey(inTrash.key));
      }
    }
  }

  if (changed) {
    setDeleteQueue(deleteQueue);
  }
  // Not wanted back any more, whatever the user did with it before
  const restoredKeys = getRestoredItemKeys();
  const stillWanted = restoredKeys.filter((key) => !removedKeys.has(key));
  if (stillWanted.length < restoredKeys.length) {
    setRestoredItemKeys(stillWanted);
  }
}
