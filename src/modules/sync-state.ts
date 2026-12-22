import { config } from "../../package.json";
import { clearPref, getPref, setPref } from "../utils/prefs";
import { log } from "./utils";

export { getPref, setPref };

export const SYNC_STATE_FILENAME = "miscite-connector-state.json";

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

export interface DeleteQueueEntry {
  type: string;
  id: string;
  ts: number;
}

export interface SyncStateFileData {
  version: 1;
  lastSyncTime: string;
  pushWatermark: string;
  itemKeyMap: KeyMap;
  collectionKeyMap: KeyMap;
  collectionMetaMap: CollectionMetaMap;
  fileKeyMap: FileKeyMap;
  noteKeyMap: Record<string, string>;
  itemSyncSnapshot: ItemSyncSnapshotMap;
  collectionSyncSnapshot: CollectionSyncSnapshotMap;
  pendingZoteroKeys: Record<string, string>;
  pendingZoteroColKeys: Record<string, string>;
  deferredConflictKeys: DeferredConflictMap;
  restoredItemKeys: string[];
  deleteQueue: DeleteQueueEntry[];
  retryPullIds: number[];
  retryPushKeys: string[];
  dirtyCollectionItemKeys: string[];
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
let _generation = 0;
let _lastFieldJson: Partial<Record<SyncStateField, string>> = {};
const _preInitTouchedFields = new Set<SyncStateField>();

function createEmptySyncState(): SyncStateFileData {
  return {
    version: 1,
    lastSyncTime: "",
    pushWatermark: "",
    itemKeyMap: {},
    collectionKeyMap: {},
    collectionMetaMap: {},
    fileKeyMap: {},
    noteKeyMap: {},
    itemSyncSnapshot: {},
    collectionSyncSnapshot: {},
    pendingZoteroKeys: {},
    pendingZoteroColKeys: {},
    deferredConflictKeys: {},
    restoredItemKeys: [],
    deleteQueue: [],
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
        out[k] =
          extra.length > 0
            ? { key: rec.key, sha256: sha, extraKeys: extra }
            : { key: rec.key, sha256: sha };
      }
    }
  }
  return out;
}

function normalizeNoteKeyMapValue(raw: unknown): Record<string, string> {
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

function normalizeItemSyncSnapshotValue(raw: unknown): ItemSyncSnapshotMap {
  const parsed = parseRawJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const out: ItemSyncSnapshotMap = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const entry = v as Partial<ItemSyncSnapshotEntry>;
    const inSubtree = Boolean(entry.inMisciteSubtree ?? entry.inRoot);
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
      inRoot: inSubtree,
      inMisciteSubtree: inSubtree,
      isOwnPublication: Boolean(entry.isOwnPublication),
    };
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

function normalizeRestoredItemKeysValue(raw: unknown): string[] {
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
    lastSyncTime: typeof raw.lastSyncTime === "string" ? raw.lastSyncTime : "",
    pushWatermark:
      typeof raw.pushWatermark === "string" ? raw.pushWatermark : "",
    itemKeyMap: normalizeKeyMapValue(raw.itemKeyMap),
    collectionKeyMap: normalizeKeyMapValue(raw.collectionKeyMap),
    collectionMetaMap: normalizeCollectionMetaMapValue(raw.collectionMetaMap),
    fileKeyMap: normalizeFileKeyMapValue(raw.fileKeyMap),
    noteKeyMap: normalizeNoteKeyMapValue(raw.noteKeyMap),
    itemSyncSnapshot: normalizeItemSyncSnapshotValue(raw.itemSyncSnapshot),
    collectionSyncSnapshot: normalizeCollectionSyncSnapshotValue(
      raw.collectionSyncSnapshot,
    ),
    pendingZoteroKeys: normalizeNormalizedKeyRecord(raw.pendingZoteroKeys),
    pendingZoteroColKeys: normalizeNormalizedKeyRecord(
      raw.pendingZoteroColKeys,
    ),
    deferredConflictKeys: normalizeDeferredConflictMapValue(
      raw.deferredConflictKeys,
    ),
    restoredItemKeys: normalizeRestoredItemKeysValue(raw.restoredItemKeys),
    deleteQueue: normalizeDeleteQueueValue(raw.deleteQueue),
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

function rebuildSerializedCache(state: SyncStateFileData): void {
  _lastFieldJson = {};
  for (const key of LEGACY_SYNC_STATE_PREF_KEYS) {
    _lastFieldJson[key] = JSON.stringify(state[key]);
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

function drainPersistQueue(gen: number): Promise<void> {
  if (gen !== _generation) return Promise.resolve();
  if (_writeInFlight) {
    return _writeInFlight;
  }
  const run = (async () => {
    while (_dirty && gen === _generation && _state && _stateFilePath) {
      _dirty = false;
      const snapshotJson = JSON.stringify(_state);
      const targetPath = _stateFilePath;
      try {
        await writeStateAtomically(targetPath, snapshotJson);
      } catch (err) {
        if (gen === _generation) {
          _dirty = true;
        }
        log(`Failed to persist sync state to ${targetPath}: ${err}`);
        break;
      }
    }
  })();
  const tracked = run.finally(() => {
    if (_writeInFlight === tracked) {
      _writeInFlight = null;
    }
  });
  _writeInFlight = tracked;
  return tracked;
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
  Promise.resolve().then(() => {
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
    rebuildSerializedCache(_state);
  }
  return _state;
}

function updateStateField<K extends SyncStateField>(
  field: K,
  value: SyncStateFileData[K],
): void {
  const state = ensureStateSync();
  const nextJson = JSON.stringify(value);
  if (!_initialized) {
    _preInitTouchedFields.add(field);
  }
  if (_lastFieldJson[field] === nextJson) {
    return;
  }
  state[field] = value;
  _lastFieldJson[field] = nextJson;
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
      rebuildSerializedCache(initialState);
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
          rebuildSerializedCache(loaded);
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
    rebuildSerializedCache(loaded);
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
  _writeScheduled = false;
  const gen = _generation;
  if (_writeInFlight) {
    await _writeInFlight;
  }
  if (_dirty && gen === _generation) {
    await drainPersistQueue(gen);
  }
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
  _lastFieldJson = {};
  _preInitTouchedFields.clear();
  _collectionIdToKeyCache.clear();
}

// ── Typed Sync-State Accessors (External JSON Store) ─────────────────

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
  const src = ensureStateSync().fileKeyMap;
  const out: FileKeyMap = {};
  for (const [k, v] of Object.entries(src)) {
    if (typeof v === "string") {
      out[k] = v;
    } else {
      out[k] = v.extraKeys
        ? { key: v.key, sha256: v.sha256 ?? null, extraKeys: [...v.extraKeys] }
        : { key: v.key, sha256: v.sha256 ?? null };
    }
  }
  return out;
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

export function getNoteKeyMap(): Record<string, string> {
  return { ...ensureStateSync().noteKeyMap };
}

export function setNoteKeyMap(map: Record<string, string>): void {
  updateStateField("noteKeyMap", normalizeNoteKeyMapValue(map));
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

export function getItemSyncSnapshot(): ItemSyncSnapshotMap {
  const src = ensureStateSync().itemSyncSnapshot;
  const out: ItemSyncSnapshotMap = {};
  for (const [k, v] of Object.entries(src)) {
    out[k] = {
      ...v,
      collectionIds: [...v.collectionIds],
      populatedFields: [...v.populatedFields],
    };
  }
  return out;
}

export function setItemSyncSnapshot(map: ItemSyncSnapshotMap): void {
  updateStateField("itemSyncSnapshot", normalizeItemSyncSnapshotValue(map));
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
  updateStateField("restoredItemKeys", normalizeRestoredItemKeysValue(keys));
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
      setDeleteQueue(deleteQueue);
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
    setDeleteQueue(deleteQueue);
  }
}
