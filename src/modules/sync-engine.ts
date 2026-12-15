/**
 * Core 5-phase Two-Computer Mirror Sync engine:
 *   Phase 1: Reconcile & push local deletes (including Zotero-Synced purges/trash
 *            and explicit removals from the miscite.review subtree).
 *   Phase 2: Pull collections (with tombstones), self-heal duplicate sibling
 *            collections/subtrees under miscite.review, and push collection changes.
 *   Phase 3: Pull items with 3-way baseline diffing, durable zotero_item_key CAS,
 *            and tombstone reconciliation (zero ghost resurrection or collection revert).
 *   Phase 4: Push local item, collection, clear_fields, and file changes atomically
 *            with 410 Gone / 409 Conflict handling.
 *   Phase 5: Advance server lastSyncTime past all local write timestamps and floor
 *            client pushWatermark to whole seconds matching Zotero SQLite precision.
 */
import {
  MisciteApiClient,
  extractHttpErrorBody,
  extractHttpStatus,
  type CreateItemRequest,
  type DeletedItemTombstone,
  type MisciteCollection,
  type MisciteItem,
  type UpdateItemRequest,
} from "./miscite-api";
import {
  extractYear,
  misciteToZoteroData,
  normalizeDoi,
  noteHtmlToPlainText,
  parseExtraMetadata,
  plainTextToNoteHtml,
  shortOpenAlexId,
  zoteroToMisciteData,
} from "./field-mapper";
import { getLibraryID, getRootCollectionID } from "./library";
import {
  hasSyncableUnmappedAttachment,
  pullFiles,
  pushFiles,
} from "./file-sync";
import {
  getCollectionMetaMap,
  getCollectionSyncSnapshot,
  getDeleteQueue,
  getDirtyCollectionItemKeys,
  getDirtyCollectionItemTimes,
  getFileEntryKey,
  getFileKeyMap,
  getItemSyncSnapshot,
  getKeyMap,
  getNoteKeyMap,
  getPendingZoteroColKeys,
  getPendingZoteroKeys,
  getPref,
  getRestoredItemKeys,
  getRetryPullIds,
  getRetryPushKeys,
  getSkippedFileHashes,
  normalizeZoteroKey,
  registerCollectionIdKey,
  setCollectionMetaMap,
  setCollectionSyncSnapshot,
  setDirtyCollectionItemKeys,
  setDirtyCollectionItemTimes,
  setFileKeyMap,
  setItemSyncSnapshot,
  setKeyMap,
  setNoteKeyMap,
  setPendingZoteroColKeys,
  setPendingZoteroKeys,
  setPref,
  setRestoredItemKeys,
  setRetryPullIds,
  setRetryPushKeys,
  setSuppressDeleteNotifier,
  type CollectionMeta,
  type CollectionMetaMap,
  type DeleteQueueEntry,
  type ItemSyncSnapshotMap,
  type KeyMap,
} from "./sync-state";
import { log } from "./utils";

/**
 * Reserved top-level collection roots rejected by the server's
 * `_validate_custom_collection_path` (including legacy `reading_list` aliases).
 */
const RESERVED_COLLECTION_ROOTS = new Set([
  "unfiled",
  "readlist",
  "own publications",
  "reading_list",
  "reading list",
]);

/** Server maximum collection path length (`service.py`). */
const MAX_COLLECTION_PATH_LENGTH = 120;

// Canonical separator for nested collection paths. Nesting is expressed by
// " / " (space-slash-space); a literal "/" inside a single segment is
// preserved. Must stay symmetric with `_getLocalCollectionPath`'s join and
// match the server's hierarchy split.
const COLLECTION_PATH_SEPARATOR = " / ";

const VENUE_FIELDS = [
  "publicationTitle",
  "bookTitle",
  "proceedingsTitle",
  "repository",
  "websiteTitle",
  "university",
  "institution",
  "publisher",
] as const;

export interface SyncResult {
  created: number;
  updated: number;
  deleted: number;
  errors: number;
}

export interface SyncOptions {
  /**
   * Perform a safe Full Re-sync: flush pending local deletes/edits, pull the
   * full server catalog with `include_deleted=true`, and preserve keymaps and
   * 3-way snapshots so no local edits or deletes are lost.
   */
  fullResync?: boolean;
}

/**
 * Parse a Zotero SQLite UTC date string (`"YYYY-MM-DD HH:MM:SS"`) or an ISO
 * 8601 timestamp into a JS `Date` strictly in UTC.
 *
 * Zotero stores `dateModified` in SQLite UTC without a `Z` suffix; passing
 * `"YYYY-MM-DD HH:MM:SS"` directly to `new Date(...)` interprets it in the
 * user's LOCAL timezone, breaking push/pull comparisons for every non-UTC user.
 */
export function parseZoteroUtcDate(raw: string | undefined | null): Date {
  if (!raw) return new Date(0);
  const trimmed = raw.trim();
  if (!trimmed) return new Date(0);

  // SQLite UTC format: "2026-06-01 15:00:00" (optional fractional seconds)
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)) {
    const parsed = new Date(`${trimmed.replace(" ", "T")}Z`);
    return isNaN(parsed.getTime()) ? new Date(0) : parsed;
  }

  // ISO datetime without timezone suffix: treat as UTC
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)) {
    const parsed = new Date(`${trimmed}Z`);
    return isNaN(parsed.getTime()) ? new Date(0) : parsed;
  }

  const parsed = new Date(trimmed);
  return isNaN(parsed.getTime()) ? new Date(0) : parsed;
}

/**
 * Floor an epoch millisecond timestamp to whole seconds (matching Zotero
 * SQLite's 1-second `dateModified` precision).
 */
export function floorToWholeSecondsMs(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.floor(ms / 1000) * 1000;
}

/**
 * Compute the effective local modification date of a Zotero item as
 * max(zItem.dateModified, non-deleted child attachments' dateModified,
 * non-deleted child notes' dateModified). Adding or editing a child
 * attachment or child note in Zotero does not always bump the parent's
 * `dateModified`.
 */
export function getEffectiveModifiedDate(zItem: Zotero.Item): Date {
  let maxDate = parseZoteroUtcDate(
    (zItem as { dateModified?: string }).dateModified,
  );
  const attIds =
    typeof zItem.getAttachments === "function" ? zItem.getAttachments() : [];
  for (const attId of attIds) {
    const att = Zotero.Items.get(attId);
    if (!att || att.deleted) continue;
    const attDate = parseZoteroUtcDate(
      (att as { dateModified?: string }).dateModified,
    );
    if (attDate > maxDate) {
      maxDate = attDate;
    }
  }
  const noteIds = typeof zItem.getNotes === "function" ? zItem.getNotes() : [];
  for (const noteId of noteIds) {
    const note = Zotero.Items.get(noteId);
    if (!note || note.deleted) continue;
    const noteDate = parseZoteroUtcDate(
      (note as { dateModified?: string }).dateModified,
    );
    if (noteDate > maxDate) {
      maxDate = noteDate;
    }
  }
  return maxDate;
}

/**
 * Detect whether Zotero's built-in Sync is configured on this profile.
 */
export function isZoteroSyncConfigured(): boolean {
  try {
    const users = (
      Zotero as unknown as {
        Users?: {
          getCurrentUserID?: () => number;
          getCurrentUsername?: () => string;
        };
      }
    ).Users;
    if (users) {
      const uid =
        typeof users.getCurrentUserID === "function"
          ? users.getCurrentUserID()
          : 0;
      if (uid && uid > 0) return true;
      const uname =
        typeof users.getCurrentUsername === "function"
          ? users.getCurrentUsername()
          : "";
      if (uname && uname.trim().length > 0) return true;
    }
  } catch {
    // Ignore Zotero.Users lookup errors
  }
  try {
    const syncUser = Zotero.Prefs.get("sync.server.username", true);
    if (typeof syncUser === "string" && syncUser.trim().length > 0) {
      return true;
    }
  } catch {
    // Ignore Prefs lookup errors
  }
  return false;
}

function inferCollectionMeta(mc: MisciteCollection): CollectionMeta {
  const lower = mc.name.trim().toLowerCase();
  const isMembershipLocked =
    typeof mc.is_membership_locked === "boolean"
      ? mc.is_membership_locked
      : mc.is_default ||
        (mc.is_system && (lower === "unfiled" || lower === "own publications"));
  return {
    is_system: !!mc.is_system,
    is_membership_locked: isMembershipLocked,
    is_default: !!mc.is_default,
    name: mc.name,
  };
}

function normalizeCollectionSegment(name: string): string {
  return (name || "").trim().replace(/\s+/g, " ").toLowerCase();
}

function sortUniqueNumbers(ids: Iterable<number>): number[] {
  return Array.from(new Set(ids)).sort((a, b) => a - b);
}

function sameNumberSet(a: number[], b: number[]): boolean {
  const sa = sortUniqueNumbers(a);
  const sb = sortUniqueNumbers(b);
  if (sa.length !== sb.length) return false;
  for (let i = 0; i < sa.length; i++) {
    if (sa[i] !== sb[i]) return false;
  }
  return true;
}

function pickNewerTimestamp(
  current: string,
  candidate?: string | null,
): string {
  if (!candidate) return current;
  if (!current) return candidate;
  return parseZoteroUtcDate(candidate) > parseZoteroUtcDate(current)
    ? candidate
    : current;
}

function getZoteroVenue(zItem: Zotero.Item): string {
  for (const field of VENUE_FIELDS) {
    try {
      const val = (zItem.getField(field) as string) || "";
      if (val.trim()) return val.trim();
    } catch {
      // Field not valid for this item type
    }
  }
  return "";
}

function computePopulatedFieldsFromZotero(zItem: Zotero.Item): string[] {
  const out: string[] = [];
  try {
    if (normalizeDoi(zItem.getField("DOI") as string)) out.push("doi");
  } catch {
    // Field not valid
  }
  if (getZoteroVenue(zItem)) out.push("source_display_name");
  try {
    if (extractYear(zItem.getField("date") as string) !== null) {
      out.push("publication_year");
    }
  } catch {
    // Field not valid
  }
  try {
    if (((zItem.getField("abstractNote") as string) || "").trim()) {
      out.push("abstract");
    }
  } catch {
    // Field not valid
  }
  try {
    const creators = zItem.getCreatorsJSON() as Array<{
      creatorType?: string;
      firstName?: string;
      lastName?: string;
      name?: string;
    }>;
    const hasAuthorOrEditor = creators.some(
      (c) =>
        (!c.creatorType ||
          c.creatorType === "author" ||
          c.creatorType === "editor") &&
        Boolean(
          (c.firstName || "").trim() || (c.lastName || c.name || "").trim(),
        ),
    );
    if (hasAuthorOrEditor) out.push("authors");
  } catch {
    // Ignore
  }
  const noteIds = typeof zItem.getNotes === "function" ? zItem.getNotes() : [];
  for (const noteId of noteIds) {
    const note = Zotero.Items.get(noteId);
    if (!note || note.deleted) continue;
    const raw = typeof note.getNote === "function" ? note.getNote() || "" : "";
    if (noteHtmlToPlainText(raw)) {
      out.push("notes");
      break;
    }
  }
  return out.sort();
}

function computePopulatedFieldsFromMiscite(mi: MisciteItem): string[] {
  const out: string[] = [];
  if (normalizeDoi(mi.doi)) out.push("doi");
  if ((mi.source_display_name || "").trim()) out.push("source_display_name");
  if (mi.publication_year != null) out.push("publication_year");
  if ((mi.abstract || "").trim()) out.push("abstract");
  if (Array.isArray(mi.authors) && mi.authors.length > 0) out.push("authors");
  if ((mi.notes || "").trim()) out.push("notes");
  return out.sort();
}

export class SyncEngine {
  // Per-sync-cycle caches (cleared at start of each sync)
  private _managedColIds: Set<number> | null = null;
  private _unfiledColId: number | null = null;
  private _reverseColMap: Map<number, string> | null = null;
  private _knownWorkTypes: Map<number, string> = new Map();
  private _maxWriteUpdatedAt = "";

  private _recordWriteTimestamp(ts: string | null | undefined): void {
    this._maxWriteUpdatedAt = pickNewerTimestamp(this._maxWriteUpdatedAt, ts);
  }

  async sync(
    apiOverride?: MisciteApiClient,
    options: SyncOptions = {},
  ): Promise<SyncResult> {
    // Reset per-cycle caches
    this._managedColIds = null;
    this._unfiledColId = null;
    this._reverseColMap = null;
    this._knownWorkTypes = new Map();
    this._maxWriteUpdatedAt = "";
    const api = apiOverride ?? new MisciteApiClient();

    // Verify connection first
    log("Testing API connection...");
    const me = await api.testConnection();
    log(`Authenticated as: ${me.email}`);

    const libraryID = await getLibraryID();
    log(`Using library ID: ${libraryID}`);

    // Upgrade any legacy numeric collectionKeyMap entries to stable Zotero keys
    // and populate the in-memory collectionID -> key cache for delete events.
    this._migrateCollectionKeyMap(libraryID);

    const lastSync = options.fullResync
      ? ""
      : (getPref("lastSyncTime") as string) || "";
    log(
      options.fullResync
        ? "Full re-sync requested (preserving local keymaps & snapshots)"
        : `Last sync: ${lastSync || "(first sync)"}`,
    );

    const result: SyncResult = {
      created: 0,
      updated: 0,
      deleted: 0,
      errors: 0,
    };

    try {
      // Phase 1: Reconcile & process local deletes FIRST so deleted, trashed,
      // merged, or Zotero-Synced-deleted items/collections are never resurrected
      // by Phase 2/3 pull.
      log("Phase 1: Reconciling & processing local deletes...");
      const deleteResult = await this._reconcileAndProcessDeletes(
        api,
        libraryID,
      );
      result.deleted += deleteResult.deleted;
      result.errors += deleteResult.errors;
      log(
        `Deletes: ${deleteResult.deleted} deleted` +
          `, ${deleteResult.errors} errors`,
      );

      // Phase 2a: Pull collections (with tombstones) & self-heal duplicate
      // sibling collections/subtrees under miscite.review.
      log("Phase 2: Pulling & deduplicating collections...");
      const pullCollectionsResult = await this._pullCollections(
        api,
        libraryID,
        lastSync,
        deleteResult.remoteCollections ?? undefined,
      );
      result.errors += pullCollectionsResult.errors;

      // Phase 2b: Push locally-created/renamed collections to miscite.
      const pushCollectionsResult = await this._pushCollections(
        api,
        libraryID,
        pullCollectionsResult.remoteCollections,
      );
      result.errors += pushCollectionsResult.errors;

      // Phase 3: Pull items from miscite -> Zotero (3-way snapshot aware).
      log("Phase 3: Pulling items...");
      const pullResult = await this._pullItems(
        api,
        libraryID,
        lastSync,
        Boolean(options.fullResync),
        pullCollectionsResult.resolvedPendingColIds,
      );
      result.created += pullResult.created;
      result.updated += pullResult.updated;
      result.deleted += pullResult.deleted;
      result.errors += pullResult.errors;
      log(
        `Pull: ${pullResult.created} created, ${pullResult.updated} updated` +
          `, ${pullResult.deleted} deleted, ${pullResult.errors} errors`,
      );

      // Capture the client-local push watermark floored to whole seconds
      // (matching Zotero SQLite's 1s `dateModified` precision) AFTER Phase 2+3
      // local writes finish and BEFORE Phase 4 begins.
      const pushStartFloorMs = floorToWholeSecondsMs(Date.now());

      // Phase 4: Push items, collection moves, clear_fields, and attachments
      // atomically from Zotero -> miscite.
      log("Phase 4: Pushing items...");
      const pushResult = await this._pushItems(
        api,
        libraryID,
        lastSync,
        pullResult.pulledMetadataKeys,
        pullResult.failedPullKeys,
      );
      result.created += pushResult.created;
      result.updated += pushResult.updated;
      result.deleted += pushResult.deleted;
      result.errors += pushResult.errors;
      log(
        `Push: ${pushResult.created} created, ${pushResult.updated} updated` +
          (pushResult.deleted > 0 ? `, ${pushResult.deleted} deleted` : "") +
          `, ${pushResult.errors} errors`,
      );

      // Phase 5: Persist server lastSyncTime ONLY when pull completed cleanly,
      // advancing past ALL server timestamps produced by our own Phase 1/2b/4
      // writes so the next sync has zero self-echo pulls.
      const pullErrors = pullCollectionsResult.errors + pullResult.errors;
      const pushErrors =
        deleteResult.errors + pushCollectionsResult.errors + pushResult.errors;
      if (pullResult.serverTime && pullErrors === 0) {
        let nextLastSync = pullResult.serverTime;
        if (pushErrors === 0) {
          nextLastSync = pickNewerTimestamp(
            nextLastSync,
            pushResult.maxUpdatedAt,
          );
          nextLastSync = pickNewerTimestamp(
            nextLastSync,
            this._maxWriteUpdatedAt,
          );
        }
        setPref("lastSyncTime", nextLastSync);
      } else if (pullErrors > 0) {
        log(
          `WARNING: Holding back lastSyncTime watermark due to ${pullErrors}` +
            ` pull error(s); failed items will be retried on next sync`,
        );
      }

      // Persist client-local pushWatermark ONLY when push collections,
      // push items, and local deletes completed cleanly.
      if (pushErrors === 0) {
        setPref("pushWatermark", new Date(pushStartFloorMs).toISOString());
      } else {
        log(
          `WARNING: Holding back pushWatermark due to ${pushErrors}` +
            ` push/delete error(s); failed items will be retried on next sync`,
        );
      }
    } catch (err) {
      result.errors++;
      throw err;
    }

    return result;
  }

  /**
   * Safe Full Re-sync: preserves keymaps, snapshots, and pending local deletes
   * while pulling the full server catalog with `include_deleted=true`.
   */
  async fullResync(apiOverride?: MisciteApiClient): Promise<SyncResult> {
    return this.sync(apiOverride, { fullResync: true });
  }

  // ── Collection Key Mapping Helpers ─────────────────────────────────

  private _resolveMappedCollection(
    libraryID: number,
    mappedVal: string | number | undefined,
  ): Zotero.Collection | null {
    if (mappedVal === undefined || mappedVal === null || mappedVal === "") {
      return null;
    }
    if (typeof mappedVal === "number") {
      const col = Zotero.Collections.get(mappedVal);
      if (col) {
        registerCollectionIdKey(col.id, col.key);
        return col;
      }
      return null;
    }
    const normKey = normalizeZoteroKey(mappedVal);
    if (!normKey) return null;
    const byKey = Zotero.Collections.getByLibraryAndKey(libraryID, normKey);
    if (byKey) {
      registerCollectionIdKey(byKey.id, byKey.key);
      return byKey;
    }
    // Fallback if stored string was a numeric ID string
    if (/^\d+$/.test(mappedVal)) {
      const col = Zotero.Collections.get(parseInt(mappedVal, 10));
      if (col) {
        registerCollectionIdKey(col.id, col.key);
        return col;
      }
    }
    return null;
  }

  private _migrateCollectionKeyMap(libraryID: number): void {
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    let changed = false;

    for (const [mk, rawVal] of Object.entries(collectionKeyMap)) {
      if (typeof rawVal === "number") {
        const col = Zotero.Collections.get(rawVal);
        if (col && col.key) {
          const norm = normalizeZoteroKey(col.key);
          collectionKeyMap[mk] = norm;
          registerCollectionIdKey(col.id, norm);
          changed = true;
        }
      } else if (typeof rawVal === "string") {
        const norm = normalizeZoteroKey(rawVal);
        if (norm && norm !== rawVal) {
          collectionKeyMap[mk] = norm;
          changed = true;
        }
        const col = norm
          ? Zotero.Collections.getByLibraryAndKey(libraryID, norm)
          : null;
        if (col) {
          registerCollectionIdKey(col.id, norm);
        }
      }
    }

    // Also register all current collections in the library for delete lookups
    try {
      const allCols = Zotero.Collections.getByLibrary(libraryID, true);
      for (const col of allCols) {
        if (col && col.id && col.key) {
          registerCollectionIdKey(col.id, col.key);
        }
      }
    } catch {
      // Ignore if getByLibrary is unavailable in a minimal mock
    }

    if (changed) {
      setKeyMap("collectionKeyMap", collectionKeyMap);
      this._managedColIds = null;
      this._reverseColMap = null;
    }
  }

  private _isCollectionInMisciteSubtree(
    colId: number,
    rootColId: number,
    rootColKey: string,
    libraryID: number,
  ): boolean {
    if (colId === rootColId) return true;
    const managedIds = this._getManagedCollectionIds(libraryID);
    if (managedIds.has(colId)) return true;
    let current: Zotero.Collection | false | undefined =
      Zotero.Collections.get(colId);
    const seen = new Set<number>();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      if (current.id === rootColId) return true;
      if (!current.parentKey) return false;
      if (current.parentKey === rootColKey) return true;
      current = Zotero.Collections.getByLibraryAndKey(
        libraryID,
        current.parentKey,
      );
    }
    return false;
  }

  private _isItemInMisciteSubtree(
    zItem: Zotero.Item,
    rootColId: number,
    rootColKey: string,
    libraryID: number,
  ): boolean {
    const colIds = zItem.getCollections();
    for (const colId of colIds) {
      if (
        this._isCollectionInMisciteSubtree(
          colId,
          rootColId,
          rootColKey,
          libraryID,
        )
      ) {
        return true;
      }
    }
    return false;
  }

  private _isSystemCollectionMeta(
    mapKey: string,
    metaMap: CollectionMetaMap,
  ): boolean {
    const meta = metaMap[mapKey];
    if (meta) return Boolean(meta.is_system || meta.is_default);
    return false;
  }

  // ── Phase 1: Reconcile & Process Local Deletes ─────────────────────

  private async _reconcileAndProcessDeletes(
    api: MisciteApiClient,
    libraryID: number,
  ): Promise<{
    deleted: number;
    errors: number;
    remoteCollections: Map<string, MisciteCollection> | null;
  }> {
    const initialQueue = getDeleteQueue();
    const worklist: DeleteQueueEntry[] = [...initialQueue];
    const queuedKeys = new Set<string>(
      worklist.map((entry) => `${entry.type}:${entry.id}`),
    );
    const enqueueWork = (type: string, mapKey: string): void => {
      const qk = `${type}:${mapKey}`;
      if (queuedKeys.has(qk)) return;
      worklist.push({ type, id: mapKey, ts: Date.now() });
      queuedKeys.add(qk);
    };

    const itemKeyMap = getKeyMap("itemKeyMap");
    const noteKeyMap = getNoteKeyMap();
    const fileKeyMap = getFileKeyMap();
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    const collectionMetaMap = getCollectionMetaMap();
    const itemSnapshot = getItemSyncSnapshot();
    const collectionSnapshot = getCollectionSyncSnapshot();
    const pendingZoteroKeys = getPendingZoteroKeys();
    const pendingZoteroColKeys = getPendingZoteroColKeys();

    const rootColId = await getRootCollectionID();
    const rootCol = rootColId ? Zotero.Collections.get(rootColId) : null;
    const rootColKey = rootCol?.key ?? "";

    // Track items removed from the entire miscite.review subtree (alive in
    // personal Zotero outside miscite.review) so we don't accidentally cancel
    // their server delete as "restored from Trash".
    const removedFromRootMapKeys = new Set<string>();
    const deletingItemAttachmentKeys = new Set<string>();

    // 1a. Reconcile itemKeyMap against local Zotero DB:
    //     - Missing (!zItem) or trashed (zItem.deleted) -> propagate delete
    //       (catches Shift+Delete, duplicate merge, offline deletes, and
    //       Zotero-Synced deletes from the other computer!).
    //     - Alive but explicitly removed from miscite.review root + all
    //       subcollections (only when snapshot.inRoot === true and NOT solely
    //       a server-managed Own publications item) -> mirror removal.
    for (const [mapKey, rawZKey] of Object.entries(itemKeyMap)) {
      if (!mapKey.startsWith("m")) continue;
      const zKey = String(rawZKey);
      const zItem = Zotero.Items.getByLibraryAndKey(libraryID, zKey);
      if (!zItem || zItem.deleted) {
        if (zItem) {
          for (const attId of zItem.getAttachments()) {
            const att = Zotero.Items.get(attId);
            if (att?.key) {
              deletingItemAttachmentKeys.add(att.key);
              deletingItemAttachmentKeys.add(normalizeZoteroKey(att.key));
            }
          }
        }
        enqueueWork("item", mapKey);
        continue;
      }

      const snap = itemSnapshot[mapKey];
      if (
        snap?.inRoot === true &&
        rootCol &&
        rootColKey &&
        !(snap.isOwnPublication && snap.collectionIds.length === 0) &&
        !this._isItemInMisciteSubtree(zItem, rootColId, rootColKey, libraryID)
      ) {
        removedFromRootMapKeys.add(mapKey);
        for (const attId of zItem.getAttachments()) {
          const att = Zotero.Items.get(attId);
          if (att?.key) {
            deletingItemAttachmentKeys.add(att.key);
            deletingItemAttachmentKeys.add(normalizeZoteroKey(att.key));
          }
        }
        enqueueWork("item", mapKey);
      }
    }

    // 1b. Reconcile non-system collectionKeyMap entries against local Zotero DB.
    for (const [mapKey, mappedVal] of Object.entries(collectionKeyMap)) {
      if (!mapKey.startsWith("m")) continue;
      const col = this._resolveMappedCollection(libraryID, mappedVal);
      if (!col || (col as any).deleted) {
        if (this._isSystemCollectionMeta(mapKey, collectionMetaMap)) {
          // System collections cannot be deleted — drop stale local map entry
          // so Phase 2 restores them cleanly.
          delete collectionKeyMap[mapKey];
          continue;
        }
        enqueueWork("collection", mapKey);
      }
    }

    // 1c. Reconcile fileKeyMap entries for trashed/purged attachments whose
    //     parent item is NOT being deleted right now.
    for (const [fileMapKey, entry] of Object.entries(fileKeyMap)) {
      if (!fileMapKey.startsWith("m")) continue;
      const fKey = getFileEntryKey(entry);
      if (!fKey) continue;
      if (
        deletingItemAttachmentKeys.has(fKey) ||
        deletingItemAttachmentKeys.has(normalizeZoteroKey(fKey))
      ) {
        continue;
      }
      const localAtt = Zotero.Items.getByLibraryAndKey(libraryID, fKey);
      if (localAtt && localAtt.deleted) {
        enqueueWork("file", fileMapKey);
      }
    }

    if (worklist.length === 0) {
      return { deleted: 0, errors: 0, remoteCollections: null };
    }

    let deleted = 0;
    const failedEntries: DeleteQueueEntry[] = [];
    let remoteCollections: Map<string, MisciteCollection> | null = null;
    const loadRemoteCollections = async (): Promise<
      Map<string, MisciteCollection>
    > => {
      if (!remoteCollections) {
        const response = await api.listCollections(undefined, true);
        remoteCollections = new Map(
          response.data.map((mc) => [`m${mc.id}`, mc]),
        );
      }
      return remoteCollections;
    };

    for (const entry of worklist) {
      try {
        const mapKey = entry.id;
        if (!mapKey || !mapKey.startsWith("m")) continue;
        const misciteId = parseInt(mapKey.slice(1), 10);
        if (!misciteId) continue;

        if (entry.type === "item") {
          const zKey = itemKeyMap[mapKey] as string | undefined;
          const isSubtreeRemoval = removedFromRootMapKeys.has(mapKey);
          if (zKey && !isSubtreeRemoval) {
            const localItem = Zotero.Items.getByLibraryAndKey(libraryID, zKey);
            if (localItem && !localItem.deleted) {
              log(
                `Skipping server delete for item ${mapKey}:` +
                  ` local item ${zKey} was restored from Trash`,
              );
              continue;
            }
          }
          const resp = await api.deleteItem(misciteId);
          this._recordWriteTimestamp(resp?.server_time);
          // Clean up any tracked child attachment mappings for this item
          if (zKey) {
            const localItem = Zotero.Items.getByLibraryAndKey(libraryID, zKey);
            if (localItem) {
              for (const attId of localItem.getAttachments()) {
                const att = Zotero.Items.get(attId);
                if (att?.key) {
                  for (const [fk, fv] of Object.entries(fileKeyMap)) {
                    if (getFileEntryKey(fv) === att.key) {
                      delete fileKeyMap[fk];
                    }
                  }
                }
              }
            }
          }
          delete itemKeyMap[mapKey];
          delete noteKeyMap[mapKey];
          delete itemSnapshot[mapKey];
          delete pendingZoteroKeys[mapKey];
          deleted++;
        } else if (entry.type === "file") {
          const fKey = getFileEntryKey(fileKeyMap[mapKey]);
          if (fKey) {
            const localAtt = Zotero.Items.getByLibraryAndKey(libraryID, fKey);
            if (localAtt && !localAtt.deleted) {
              log(
                `Skipping server delete for file ${mapKey}:` +
                  ` local attachment ${fKey} was restored from Trash`,
              );
              continue;
            }
          }
          const resp = await api.deleteFile(misciteId);
          this._recordWriteTimestamp(
            resp?.item_updated_at || resp?.server_time,
          );
          delete fileKeyMap[mapKey];
          deleted++;
        } else if (entry.type === "collection") {
          const mappedVal = collectionKeyMap[mapKey];
          if (mappedVal !== undefined) {
            const localCol = this._resolveMappedCollection(
              libraryID,
              mappedVal,
            );
            if (localCol && !(localCol as any).deleted) {
              log(
                `Skipping server delete for collection ${mapKey}:` +
                  ` local collection still exists / was restored`,
              );
              continue;
            }
          }
          let isSystem = this._isSystemCollectionMeta(
            mapKey,
            collectionMetaMap,
          );
          if (!isSystem && !collectionMetaMap[mapKey]) {
            const remotes = await loadRemoteCollections();
            isSystem = Boolean(remotes.get(mapKey)?.is_system);
          }
          if (isSystem) {
            log(`Skipped server delete for system collection ${mapKey}`);
          } else {
            const resp = await api.deleteCollection(misciteId);
            this._recordWriteTimestamp(
              resp?.affected_item_updated_at || resp?.server_time,
            );
            deleted++;
          }
          delete collectionKeyMap[mapKey];
          delete collectionMetaMap[mapKey];
          delete collectionSnapshot[mapKey];
          delete pendingZoteroColKeys[mapKey];
        }
      } catch (err: any) {
        const status = extractHttpStatus(err);
        if (status === 404 || status === 410) {
          if (entry.type === "item") {
            delete itemKeyMap[entry.id];
            delete noteKeyMap[entry.id];
            delete itemSnapshot[entry.id];
            delete pendingZoteroKeys[entry.id];
          } else if (entry.type === "file") {
            delete fileKeyMap[entry.id];
          } else if (entry.type === "collection") {
            delete collectionKeyMap[entry.id];
            delete collectionMetaMap[entry.id];
            delete collectionSnapshot[entry.id];
            delete pendingZoteroColKeys[entry.id];
          }
          deleted++;
          log(`Delete ${entry.type} ${entry.id}: already gone (${status})`);
        } else {
          log(`Failed to process delete for ${entry.type} ${entry.id}: ${err}`);
          failedEntries.push(entry);
        }
      }
    }

    setKeyMap("itemKeyMap", itemKeyMap);
    setNoteKeyMap(noteKeyMap);
    setFileKeyMap(fileKeyMap);
    setKeyMap("collectionKeyMap", collectionKeyMap);
    setCollectionMetaMap(collectionMetaMap);
    setItemSyncSnapshot(itemSnapshot);
    setCollectionSyncSnapshot(collectionSnapshot);
    setPendingZoteroKeys(pendingZoteroKeys);
    setPendingZoteroColKeys(pendingZoteroColKeys);
    this._managedColIds = null;
    this._reverseColMap = null;

    // Preserve failed entries + any new delete notifications added concurrently
    const processedIds = new Set(worklist.map((e) => `${e.type}:${e.id}`));
    const currentQueue = getDeleteQueue();
    const surviving = currentQueue.filter(
      (e) => !processedIds.has(`${e.type}:${e.id}`),
    );
    const merged = [...failedEntries, ...surviving];
    setPref("deleteQueue", JSON.stringify(merged));
    return { deleted, errors: failedEntries.length, remoteCollections };
  }

  // ── Phase 2a: Pull & Self-Heal Collections ─────────────────────────

  private async _pullCollections(
    api: MisciteApiClient,
    libraryID: number,
    _since: string,
    _preloadedRemote?: Map<string, MisciteCollection>,
  ): Promise<{
    errors: number;
    remoteCollections: Map<string, MisciteCollection>;
    resolvedPendingColIds: Set<number>;
  }> {
    // Always fetch ALL collections (ignore `since`) with tombstones so we can
    // detect server-side deletions and self-heal duplicates deterministically.
    let errors = 0;
    const resolvedPendingColIds = new Set<number>();
    const response = await api.listCollections(undefined, true);
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    const collectionMetaMap = getCollectionMetaMap();
    const collectionSnapshot = getCollectionSyncSnapshot();
    const pendingZoteroColKeys = getPendingZoteroColKeys();
    const pushWatermark = (getPref("pushWatermark") as string) || "";
    const pushWatermarkDate = parseZoteroUtcDate(pushWatermark);
    const zoteroSyncOn = isZoteroSyncConfigured();

    const rootColId = await getRootCollectionID();
    const rootCol = Zotero.Collections.get(rootColId);
    const rootKey = rootCol ? rootCol.key : false;

    const deleteQueue = getDeleteQueue();
    const pendingCollectionDeleteKeys = new Set(
      deleteQueue
        .filter((entry) => entry.type === "collection")
        .map((entry) => entry.id),
    );
    const systemDeletesToPrune = new Set<string>();

    log(
      `Collections: ${response.data.length} from server,` +
        ` ${Object.keys(collectionKeyMap).length} in keymap`,
    );

    const remoteCollections = new Map<string, MisciteCollection>();
    const serverColIds = new Set<string>();
    const serverKeySet = new Set<string>();
    const serverCanonicalNamesByPathKey = new Map<string, string>();
    for (const mc of response.data) {
      const mapKey = `m${mc.id}`;
      remoteCollections.set(mapKey, mc);
      serverColIds.add(mapKey);
      collectionMetaMap[mapKey] = inferCollectionMeta(mc);
      if (mc.zotero_collection_key) {
        serverKeySet.add(normalizeZoteroKey(mc.zotero_collection_key));
      }
      serverCanonicalNamesByPathKey.set(
        this._normalizeCollectionPathKey(mc.name),
        mc.name,
      );
    }

    // 0a. Resolve any pendingZoteroColKeys that arrived via Zotero Sync
    for (const [mk, expectedKey] of Object.entries(pendingZoteroColKeys)) {
      if (!serverColIds.has(mk)) {
        delete pendingZoteroColKeys[mk];
        continue;
      }
      const arrived = Zotero.Collections.getByLibraryAndKey(
        libraryID,
        expectedKey,
      );
      if (arrived && !(arrived as any).deleted) {
        collectionKeyMap[mk] = normalizeZoteroKey(arrived.key);
        registerCollectionIdKey(arrived.id, arrived.key);
        delete pendingZoteroColKeys[mk];
        const numericId = parseInt(mk.slice(1), 10);
        if (!isNaN(numericId) && numericId > 0) {
          resolvedPendingColIds.add(numericId);
        }
        log(`Resolved Zotero-Synced collection ${mk} -> ${arrived.key}`);
      }
    }

    // 0b. Apply explicit server deleted_collections tombstones (matched by ID
    //     OR zotero_collection_key) deepest-first so descendant items are
    //     always rescued into rootCol before parent erases cascade.
    if (response.deleted_collections?.length) {
      const tombTargets: Array<{
        mk: string;
        localCol: Zotero.Collection | null;
        depth: number;
      }> = [];
      for (const tomb of response.deleted_collections) {
        const mk = `m${tomb.id}`;
        if (serverColIds.has(mk)) continue;
        const zKey = tomb.zotero_collection_key
          ? normalizeZoteroKey(tomb.zotero_collection_key)
          : "";
        const mappedVal = collectionKeyMap[mk];
        const localCol =
          this._resolveMappedCollection(libraryID, mappedVal) ||
          (zKey
            ? Zotero.Collections.getByLibraryAndKey(libraryID, zKey) || null
            : null);
        let depth = 0;
        if (localCol && !(localCol as any).deleted) {
          const lp = await this._getLocalCollectionPath(localCol);
          depth = this._parseCollectionPath(lp).length;
        }
        tombTargets.push({ mk, localCol, depth });
      }
      tombTargets.sort((a, b) => b.depth - a.depth);

      setSuppressDeleteNotifier(true);
      try {
        for (const { mk, localCol } of tombTargets) {
          if (localCol && !(localCol as any).deleted) {
            const parentKeyForCleanup = localCol.parentKey || false;
            const rescueItemIds = this._collectSubtreeItemIds(localCol);
            if (rescueItemIds.length > 0 && rootCol) {
              await this._addItemsToCollection(rootCol, rescueItemIds);
            }
            await localCol.eraseTx();
            await this._pruneEmptyUnmappedParents(
              libraryID,
              parentKeyForCleanup,
              rootKey,
              this._collectMappedLocalIds(
                libraryID,
                collectionKeyMap,
                serverColIds,
              ),
            );
          }
          delete collectionKeyMap[mk];
          delete collectionMetaMap[mk];
          delete collectionSnapshot[mk];
          delete pendingZoteroColKeys[mk];
        }
      } catch (err) {
        log(`Failed processing deleted_collections tombstones: ${err}`);
        errors++;
      } finally {
        setSuppressDeleteNotifier(false);
      }
    }

    // 0c. Self-heal duplicate sibling collections & nested duplicate subtrees
    //     under miscite.review (fixes all 5 live patterns from Bug Report id=6:
    //     populated twins, empty twins, nested twin subtrees, and case-variants
    //     like Readlist vs readlist).
    if (rootCol) {
      await this._deduplicateCollectionsUnderRoot(
        libraryID,
        rootCol,
        serverKeySet,
        serverCanonicalNamesByPathKey,
        collectionKeyMap,
      );
    }

    // Sort depth-ascending (parents before children) so renaming/creating a
    // parent folder happens before its subcollections, preventing duplicates.
    const sortedRemote = [...response.data].sort((a, b) => {
      const depthDiff =
        this._parseCollectionPath(a.name).length -
        this._parseCollectionPath(b.name).length;
      return depthDiff !== 0 ? depthDiff : a.id - b.id;
    });

    // 1. Create / map new server collections locally, and update names/parents
    //    of already-mapped collections using 3-way snapshot diffing.
    for (const mc of sortedRemote) {
      const mapKey = `m${mc.id}`;
      if (pendingCollectionDeleteKeys.has(mapKey)) {
        if (mc.is_system) {
          systemDeletesToPrune.add(mapKey);
          pendingCollectionDeleteKeys.delete(mapKey);
          log(
            `Ignoring local delete for system collection "${mc.name}" (${mapKey}) — restoring`,
          );
        } else {
          log(`Skipping pull for pending local collection delete ${mapKey}`);
          continue;
        }
      }

      const pathSegments = this._parseCollectionPath(mc.name);
      const remoteZKey = normalizeZoteroKey(mc.zotero_collection_key);
      let col = this._resolveMappedCollection(
        libraryID,
        collectionKeyMap[mapKey],
      );
      if (col && (col as any).deleted) {
        col = null;
        delete collectionKeyMap[mapKey];
      }

      // If not locally mapped yet, try server's durable zotero_collection_key
      if (!col && remoteZKey) {
        const byServerKey = Zotero.Collections.getByLibraryAndKey(
          libraryID,
          remoteZKey,
        );
        if (byServerKey && !(byServerKey as any).deleted) {
          col = byServerKey;
          collectionKeyMap[mapKey] = normalizeZoteroKey(col.key);
          registerCollectionIdKey(col.id, col.key);
          delete pendingZoteroColKeys[mapKey];
          log(
            `Linked collection "${mc.name}" (${mapKey}) by zotero_collection_key -> ${col.key}`,
          );
        }
      }

      if (col) {
        try {
          const localPath = await this._getLocalCollectionPath(col);
          const snap = collectionSnapshot[mapKey];
          const serverDate = parseZoteroUtcDate(mc.updated_at);
          const effectiveLocalDate = this._getEffectiveCollectionModifiedDate(
            col,
            rootKey || "",
            libraryID,
          );
          const localPathChanged = snap
            ? localPath !== snap.path
            : effectiveLocalDate > pushWatermarkDate;
          const serverPathChanged = snap ? mc.name !== snap.path : true;

          const shouldApplyServerPath =
            localPath !== mc.name &&
            (mc.is_system ||
              (serverPathChanged && !localPathChanged) ||
              (serverPathChanged &&
                localPathChanged &&
                serverDate > effectiveLocalDate) ||
              (!snap && serverDate > effectiveLocalDate));

          if (shouldApplyServerPath) {
            await this._moveCollectionToPath(libraryID, col, pathSegments);
            collectionSnapshot[mapKey] = {
              path: mc.name,
              serverUpdatedAt: mc.updated_at,
            };
            log(
              `Updated collection ${mapKey}:` +
                ` "${localPath}" -> "${mc.name}"`,
            );
          } else if (localPath === mc.name) {
            collectionSnapshot[mapKey] = {
              path: mc.name,
              serverUpdatedAt: mc.updated_at,
            };
          } else if (!snap) {
            // Local rename won without a prior snapshot: record server's path
            // as baseline so Phase 2b pushes the local rename cleanly.
            collectionSnapshot[mapKey] = {
              path: mc.name,
              serverUpdatedAt: mc.updated_at,
            };
          }

          // Silently claim zotero_collection_key on server if missing (skip if
          // a local rename is about to push name + zotero_collection_key in Phase 2b)
          const pendingLocalRename =
            !mc.is_system && localPath !== mc.name && !shouldApplyServerPath;
          if (!remoteZKey && col.key && !pendingLocalRename) {
            await this._claimCollectionKeyOnServer(
              api,
              libraryID,
              mc,
              col,
              false,
              collectionKeyMap,
              pendingZoteroColKeys,
            );
          }
        } catch (err) {
          log(`Failed to check/rename collection ${mapKey}: ${err}`);
          errors++;
        }
        continue;
      }

      // Not mapped locally and not found by zotero_collection_key.
      // Check whether a matching local collection already exists at this path
      // (case-insensitive) BEFORE deciding to defer or create!
      const existingAtPath = await this._findExistingCollectionAtPath(
        libraryID,
        pathSegments,
        rootKey,
      );
      if (existingAtPath) {
        collectionKeyMap[mapKey] = normalizeZoteroKey(existingAtPath.key);
        registerCollectionIdKey(existingAtPath.id, existingAtPath.key);
        delete pendingZoteroColKeys[mapKey];
        if (existingAtPath.name !== pathSegments[pathSegments.length - 1]) {
          existingAtPath.name = pathSegments[pathSegments.length - 1];
          await existingAtPath.saveTx({ skipDateModifiedUpdate: true });
        }
        collectionSnapshot[mapKey] = {
          path: mc.name,
          serverUpdatedAt: mc.updated_at,
        };
        if (!remoteZKey && existingAtPath.key) {
          await this._claimCollectionKeyOnServer(
            api,
            libraryID,
            mc,
            existingAtPath,
            false,
            collectionKeyMap,
            pendingZoteroColKeys,
          );
        }
        log(
          `Mapped existing collection "${mc.name}" (${mapKey} -> ${existingAtPath.key})`,
        );
        continue;
      }

      // If another PC already claimed a zotero_collection_key on the server and
      // Zotero Sync is active, defer creating a duplicate twin folder while
      // Zotero Sync delivers the winner key!
      if (remoteZKey && zoteroSyncOn && !mc.is_system) {
        pendingZoteroColKeys[mapKey] = remoteZKey;
        log(
          `Deferring creation of collection "${mc.name}" (${mapKey}):` +
            ` awaiting Zotero Sync for key ${remoteZKey}`,
        );
        continue;
      }

      try {
        const colId = await this._ensureCollectionPath(
          libraryID,
          pathSegments,
          rootKey,
        );
        const createdCol = colId ? Zotero.Collections.get(colId) : null;
        if (createdCol) {
          const normKey = normalizeZoteroKey(createdCol.key);
          collectionKeyMap[mapKey] = normKey;
          registerCollectionIdKey(createdCol.id, normKey);
          collectionSnapshot[mapKey] = {
            path: mc.name,
            serverUpdatedAt: mc.updated_at,
          };
          log(`Mapped collection "${mc.name}" (${mapKey} -> ${normKey})`);

          // Claim zotero_collection_key on server (CAS protects against 2-PC
          // simultaneous creation of the same new web folder).
          if (!remoteZKey || !zoteroSyncOn) {
            await this._claimCollectionKeyOnServer(
              api,
              libraryID,
              mc,
              createdCol,
              true,
              collectionKeyMap,
              pendingZoteroColKeys,
              Boolean(remoteZKey && !zoteroSyncOn),
            );
          }
        }
      } catch (err) {
        log(`Failed to create collection "${mc.name}": ${err}`);
        errors++;
      }
    }

    // Prune any system collection delete entries from deleteQueue
    if (systemDeletesToPrune.size > 0) {
      const currentQueue = getDeleteQueue();
      const filtered = currentQueue.filter(
        (e) => !(e.type === "collection" && systemDeletesToPrune.has(e.id)),
      );
      setPref("deleteQueue", JSON.stringify(filtered));
    }

    // 2. Detect locally-mapped collections deleted on the server and remove
    //    them locally — deepest subcollections FIRST so every child's items
    //    are moved to rootCol before its parent is erased!
    const toDeleteKeys = Object.keys(collectionKeyMap).filter(
      (mk) => !serverColIds.has(mk),
    );
    const deleteTargets: Array<{
      mapKey: string;
      col: Zotero.Collection | null;
      depth: number;
    }> = [];
    for (const mapKey of toDeleteKeys) {
      const col = this._resolveMappedCollection(
        libraryID,
        collectionKeyMap[mapKey],
      );
      let depth = 0;
      if (col && !(col as any).deleted) {
        const lp = await this._getLocalCollectionPath(col);
        depth = this._parseCollectionPath(lp).length;
      }
      deleteTargets.push({ mapKey, col, depth });
    }
    deleteTargets.sort((a, b) => b.depth - a.depth);

    setSuppressDeleteNotifier(true);
    try {
      const mappedIdsAfterDelete = this._collectMappedLocalIds(
        libraryID,
        collectionKeyMap,
        serverColIds,
      );

      for (const { mapKey, col } of deleteTargets) {
        let erased = false;
        let parentKeyForCleanup: string | false = false;
        try {
          if (col && !(col as any).deleted) {
            parentKeyForCleanup = col.parentKey || false;
            const childItemIds: number[] = col.getChildItems(true);
            if (childItemIds.length > 0 && rootColId) {
              const latestRoot = Zotero.Collections.get(rootColId);
              if (latestRoot) {
                await this._addItemsToCollection(latestRoot, childItemIds);
              }
            }
            await col.eraseTx();
            log(
              `Deleted local collection ${col.key}` +
                ` (server collection ${mapKey} was removed)`,
            );
            erased = true;
          } else {
            erased = true;
          }
        } catch (err) {
          log(`Failed to delete local collection for ${mapKey}: ${err}`);
          errors++;
        }
        if (erased) {
          delete collectionKeyMap[mapKey];
          delete collectionMetaMap[mapKey];
          delete collectionSnapshot[mapKey];
          delete pendingZoteroColKeys[mapKey];
          await this._pruneEmptyUnmappedParents(
            libraryID,
            parentKeyForCleanup,
            rootKey,
            mappedIdsAfterDelete,
          );
        }
      }
    } finally {
      setSuppressDeleteNotifier(false);
    }

    setKeyMap("collectionKeyMap", collectionKeyMap);
    setCollectionMetaMap(collectionMetaMap);
    setCollectionSyncSnapshot(collectionSnapshot);
    setPendingZoteroColKeys(pendingZoteroColKeys);
    this._managedColIds = null;
    this._reverseColMap = null;
    return { errors, remoteCollections, resolvedPendingColIds };
  }

  /**
   * Collect all item IDs belonging to `col` and any non-deleted descendant
   * subcollections so cascading `eraseTx()` never orphans items.
   */
  private _collectSubtreeItemIds(col: Zotero.Collection): number[] {
    const ids = new Set<number>(col.getChildItems(true));
    if (typeof col.getDescendents === "function") {
      for (const desc of col.getDescendents(false, "collection")) {
        const sub = Zotero.Collections.get(desc.id);
        if (sub && !(sub as any).deleted) {
          for (const itemId of sub.getChildItems(true)) {
            ids.add(itemId);
          }
        }
      }
    }
    return Array.from(ids);
  }

  private _collectMappedLocalIds(
    libraryID: number,
    collectionKeyMap: KeyMap,
    allowedMapKeys?: Set<string>,
  ): Set<number> {
    const ids = new Set<number>();
    for (const [mk, v] of Object.entries(collectionKeyMap)) {
      if (allowedMapKeys && !allowedMapKeys.has(mk)) continue;
      const col = this._resolveMappedCollection(libraryID, v);
      if (col && !(col as any).deleted) {
        ids.add(col.id);
      }
    }
    return ids;
  }

  /**
   * Silently bind `zotero_collection_key` on the server via PUT (server does
   * not bump `updated_at` for key-binding-only PUTs). On CAS 409 Conflict
   * (another PC claimed a different key simultaneously), merge or erase the
   * speculative duplicate cleanly.
   */
  private async _claimCollectionKeyOnServer(
    api: MisciteApiClient,
    libraryID: number,
    mc: MisciteCollection,
    localCol: Zotero.Collection,
    wasSpeculativelyCreated: boolean,
    collectionKeyMap: KeyMap,
    pendingZoteroColKeys: Record<string, string>,
    forceRelink = false,
  ): Promise<void> {
    const mapKey = `m${mc.id}`;
    const normKey = normalizeZoteroKey(localCol.key);
    if (!normKey) return;
    try {
      const payload: { zotero_collection_key: string; force_relink?: boolean } =
        { zotero_collection_key: normKey };
      if (forceRelink) payload.force_relink = true;
      await api.updateCollection(mc.id, payload);
    } catch (err) {
      const status = extractHttpStatus(err);
      if (status === 409) {
        const body = extractHttpErrorBody(err);
        const existingKey = normalizeZoteroKey(
          typeof body?.existing_zotero_collection_key === "string"
            ? body.existing_zotero_collection_key
            : "",
        );
        if (existingKey && existingKey !== normKey) {
          const winner = Zotero.Collections.getByLibraryAndKey(
            libraryID,
            existingKey,
          );
          if (winner && !(winner as any).deleted) {
            await this._mergeCollectionIntoWinner(
              libraryID,
              localCol,
              winner,
              collectionKeyMap,
              { skipDeleteLog: wasSpeculativelyCreated },
            );
            collectionKeyMap[mapKey] = normalizeZoteroKey(winner.key);
          } else if (wasSpeculativelyCreated && isZoteroSyncConfigured()) {
            setSuppressDeleteNotifier(true);
            try {
              await localCol.eraseTx({ skipDeleteLog: true });
            } finally {
              setSuppressDeleteNotifier(false);
            }
            delete collectionKeyMap[mapKey];
            pendingZoteroColKeys[mapKey] = existingKey;
            log(
              `CAS 409 on collection ${mapKey}: erased speculative ${normKey}` +
                ` and deferred for winner ${existingKey}`,
            );
          }
        }
      } else {
        // Non-fatal: key will be bound on a subsequent sync
        log(
          `Non-fatal: failed to bind zotero_collection_key for ${mapKey}: ${err}`,
        );
      }
    }
  }

  /**
   * Recursively find and merge duplicate sibling collections (exact twins,
   * empty twins, nested twin trees like `llm_prosoc_attn / _to-verify`, and
   * case-variants like `Readlist` vs `readlist`) anywhere under `rootCol`.
   */
  private async _deduplicateCollectionsUnderRoot(
    libraryID: number,
    rootCol: Zotero.Collection,
    serverKeySet: Set<string>,
    serverCanonicalNamesByPathKey: Map<string, string>,
    collectionKeyMap: KeyMap,
  ): Promise<void> {
    await this._deduplicateChildrenOf(
      libraryID,
      rootCol.key,
      [],
      serverKeySet,
      serverCanonicalNamesByPathKey,
      collectionKeyMap,
    );
  }

  private async _deduplicateChildrenOf(
    libraryID: number,
    parentKey: string,
    parentSegments: string[],
    serverKeySet: Set<string>,
    serverCanonicalNamesByPathKey: Map<string, string>,
    collectionKeyMap: KeyMap,
  ): Promise<void> {
    const allCols = Zotero.Collections.getByLibrary(libraryID, true);
    const directChildren = allCols.filter(
      (c) => !(c as any).deleted && c.parentKey === parentKey,
    );

    const groups = new Map<string, Zotero.Collection[]>();
    for (const col of directChildren) {
      const segKey = normalizeCollectionSegment(col.name);
      if (!segKey) continue;
      const list = groups.get(segKey) ?? [];
      list.push(col);
      groups.set(segKey, list);
    }

    const survivingChildren: Array<{
      col: Zotero.Collection;
      segments: string[];
    }> = [];

    for (const [segKey, group] of groups.entries()) {
      const candidatePathKey = [...parentSegments, segKey].join(
        COLLECTION_PATH_SEPARATOR,
      );
      const canonicalFullPath =
        serverCanonicalNamesByPathKey.get(candidatePathKey);
      const canonicalLeaf = canonicalFullPath
        ? this._parseCollectionPath(canonicalFullPath).pop() || ""
        : "";

      if (group.length === 1) {
        const only = group[0];
        survivingChildren.push({
          col: only,
          segments: [...parentSegments, segKey],
        });
        continue;
      }

      // Deterministic global winner across PC-A and PC-B:
      // 1) matches server authoritative zotero_collection_key
      // 2) exact canonical server leaf casing (e.g. "Readlist" > "readlist")
      // 3) higher richness (child items + descendant collections)
      // 4) lexicographically smallest Zotero key
      const sorted = [...group].sort((a, b) => {
        const aServer = Number(serverKeySet.has(normalizeZoteroKey(a.key)));
        const bServer = Number(serverKeySet.has(normalizeZoteroKey(b.key)));
        if (bServer !== aServer) return bServer - aServer;

        if (canonicalLeaf) {
          const aExact = Number(a.name === canonicalLeaf);
          const bExact = Number(b.name === canonicalLeaf);
          if (bExact !== aExact) return bExact - aExact;
        }

        const aRich =
          a.getChildItems(true).length +
          a.getDescendents(false, "collection").length;
        const bRich =
          b.getChildItems(true).length +
          b.getDescendents(false, "collection").length;
        if (bRich !== aRich) return bRich - aRich;

        return normalizeZoteroKey(a.key).localeCompare(
          normalizeZoteroKey(b.key),
        );
      });

      const winner = sorted[0];
      const losers = sorted.slice(1);

      for (const loser of losers) {
        await this._mergeCollectionIntoWinner(
          libraryID,
          loser,
          winner,
          collectionKeyMap,
        );
      }

      if (canonicalLeaf && winner.name !== canonicalLeaf) {
        setSuppressDeleteNotifier(true);
        try {
          winner.name = canonicalLeaf;
          await winner.saveTx({ skipDateModifiedUpdate: true });
        } finally {
          setSuppressDeleteNotifier(false);
        }
      }

      survivingChildren.push({
        col: winner,
        segments: [...parentSegments, segKey],
      });
    }

    // Recurse AFTER merging losers at this level so re-parented duplicate
    // child subcollections (e.g. two `_to-verify` twins) are now siblings
    // under `winner` and merge cleanly on the next recursion step!
    for (const { col, segments } of survivingChildren) {
      await this._deduplicateChildrenOf(
        libraryID,
        col.key,
        segments,
        serverKeySet,
        serverCanonicalNamesByPathKey,
        collectionKeyMap,
      );
    }
  }

  /**
   * Move all items and direct child collections from `loser` into `winner`,
   * remap any `collectionKeyMap` entry pointing to `loser` -> `winner`, and
   * erase `loser` with delete notifier suppressed.
   */
  private async _mergeCollectionIntoWinner(
    libraryID: number,
    loser: Zotero.Collection,
    winner: Zotero.Collection,
    collectionKeyMap: KeyMap,
    eraseOpts?: { skipDeleteLog?: boolean },
  ): Promise<void> {
    if (loser.id === winner.id) return;
    const loserNormKey = normalizeZoteroKey(loser.key);
    const winnerNormKey = normalizeZoteroKey(winner.key);

    setSuppressDeleteNotifier(true);
    try {
      const loserItems = loser.getChildItems(true);
      if (loserItems.length > 0) {
        await this._addItemsToCollection(winner, loserItems);
      }

      // Re-parent all non-deleted direct child collections of `loser` BEFORE
      // erasing `loser` (erasing a parent cascades to children in Zotero!).
      const allCols = Zotero.Collections.getByLibrary(libraryID, true);
      for (const sub of allCols) {
        if (!(sub as any).deleted && sub.parentKey === loser.key) {
          sub.parentKey = winner.key;
          await sub.saveTx({ skipDateModifiedUpdate: true });
        }
      }

      // Remap any collectionKeyMap entries pointing to `loser` -> `winner`
      for (const [mk, val] of Object.entries(collectionKeyMap)) {
        const matchesLoser =
          (typeof val === "number" && val === loser.id) ||
          (typeof val === "string" &&
            (normalizeZoteroKey(val) === loserNormKey ||
              val === String(loser.id)));
        if (matchesLoser) {
          collectionKeyMap[mk] = winnerNormKey;
        }
      }

      await loser.eraseTx(eraseOpts);
      log(
        `Merged duplicate collection "${loser.name}" (${loser.key})` +
          ` into "${winner.name}" (${winner.key})`,
      );
    } finally {
      setSuppressDeleteNotifier(false);
    }
  }

  private async _pruneEmptyUnmappedParents(
    libraryID: number,
    startParentKey: string | false,
    rootKey: string | false,
    mappedIds: Set<number>,
  ): Promise<void> {
    let parentKey = startParentKey;
    const visited = new Set<string>();
    while (parentKey && parentKey !== rootKey && !visited.has(parentKey)) {
      visited.add(parentKey);
      const parent = Zotero.Collections.getByLibraryAndKey(
        libraryID,
        parentKey,
      );
      if (!parent || (parent as any).deleted) break;
      if (mappedIds.has(parent.id)) break;
      const hasItems = parent.getChildItems(true).length > 0;
      const hasChildren =
        typeof parent.getChildCollections === "function"
          ? parent.getChildCollections(true).length > 0
          : parent.getDescendents(false, "collection").length > 0;
      if (hasItems || hasChildren) break;
      const nextParent = parent.parentKey || false;
      try {
        await parent.eraseTx();
        log(`Pruned empty unmapped intermediate collection "${parent.name}"`);
      } catch {
        break;
      }
      parentKey = nextParent;
    }
  }

  // ── Phase 2b: Push Local Collection Changes ────────────────────────

  private async _pushCollections(
    api: MisciteApiClient,
    libraryID: number,
    remoteCollectionsInput?: Map<string, MisciteCollection>,
  ): Promise<{ errors: number }> {
    let errors = 0;
    const rootColId = await getRootCollectionID();
    const rootCol = rootColId ? Zotero.Collections.get(rootColId) : null;
    if (!rootCol) return { errors };

    const collectionKeyMap = getKeyMap("collectionKeyMap");
    const collectionMetaMap = getCollectionMetaMap();
    const collectionSnapshot = getCollectionSyncSnapshot();
    const pushWatermark = (getPref("pushWatermark") as string) || "";
    const sinceDate = parseZoteroUtcDate(pushWatermark);
    let remoteCollections: Map<string, MisciteCollection> | null =
      remoteCollectionsInput ?? null;

    let mapChanged = false;
    let snapshotChanged = false;

    // 1. Push local renames/moves for already-mapped NON-SYSTEM collections
    for (const [mapKey, mappedVal] of Object.entries(collectionKeyMap)) {
      if (!mapKey.startsWith("m")) continue;
      const col = this._resolveMappedCollection(libraryID, mappedVal);
      if (!col || (col as any).deleted) continue;

      const localPath = await this._getLocalCollectionPath(col);
      const snap = collectionSnapshot[mapKey];
      const effectiveLocalDate = this._getEffectiveCollectionModifiedDate(
        col,
        rootCol.key,
        libraryID,
      );
      const changedBySnapshot = Boolean(
        snap && localPath && localPath !== snap.path,
      );
      if (!changedBySnapshot && effectiveLocalDate <= sinceDate) continue;

      if (!remoteCollections) {
        const response = await api.listCollections(undefined, true);
        remoteCollections = new Map(
          response.data.map((mc) => [`m${mc.id}`, mc]),
        );
      }
      const remote = remoteCollections.get(mapKey);
      // Authoritative check: never push renames for server system collections
      if (!remote || remote.is_system) continue;

      if (!localPath || remote.name === localPath) continue;

      const invalidReason = this._validateCustomCollectionPath(localPath);
      if (invalidReason) {
        log(
          `Skipping rename push for collection ${mapKey} -> "${localPath}": ${invalidReason}`,
        );
        continue;
      }

      try {
        const misciteId = parseInt(mapKey.slice(1), 10);
        const oldPath = remote.name;
        const updated = await api.updateCollection(misciteId, {
          name: localPath,
          zotero_collection_key: normalizeZoteroKey(col.key),
        });
        if (updated.data) {
          this._recordWriteTimestamp(updated.data.updated_at);
          remoteCollections.set(mapKey, updated.data);
          collectionMetaMap[mapKey] = inferCollectionMeta(updated.data);
          collectionSnapshot[mapKey] = {
            path: updated.data.name,
            serverUpdatedAt: updated.data.updated_at,
          };
          snapshotChanged = true;

          // Server's reorganize_library_collection also rewrote descendant
          // paths atomically; update local snapshots & remote cache to match.
          const oldPrefix = `${oldPath}${COLLECTION_PATH_SEPARATOR}`;
          for (const [otherMk, otherRemote] of remoteCollections.entries()) {
            if (otherMk !== mapKey && otherRemote.name.startsWith(oldPrefix)) {
              const newDescPath = `${updated.data.name}${otherRemote.name.slice(oldPath.length)}`;
              otherRemote.name = newDescPath;
              otherRemote.updated_at = updated.data.updated_at;
              collectionSnapshot[otherMk] = {
                path: newDescPath,
                serverUpdatedAt: updated.data.updated_at,
              };
            }
          }
        }
        log(`Pushed collection path "${localPath}" -> ${mapKey}`);
      } catch (err) {
        const status = extractHttpStatus(err);
        if (status === 404 || status === 410) {
          delete collectionKeyMap[mapKey];
          delete collectionMetaMap[mapKey];
          delete collectionSnapshot[mapKey];
          mapChanged = true;
          snapshotChanged = true;
          log(
            `Removed stale collection mapping ${mapKey} after HTTP ${status}`,
          );
        } else if (status === 403 || status === 422) {
          log(
            `Skipped rejected collection update ${mapKey} ("${localPath}")` +
              ` [HTTP ${status}]: ${err}`,
          );
        } else {
          log(`Failed to update collection ${mapKey}: ${err}`);
          errors++;
        }
      }
    }

    // 2. Push unmapped descendant collections of the root (parents first)
    const mappedLocalIds = this._collectMappedLocalIds(
      libraryID,
      collectionKeyMap,
    );
    const descendents = rootCol.getDescendents(false, "collection");
    const unmappedEntries: Array<{
      col: Zotero.Collection;
      localPath: string;
      depth: number;
    }> = [];
    for (const desc of descendents) {
      if (mappedLocalIds.has(desc.id)) continue;
      const col = Zotero.Collections.get(desc.id);
      if (!col || (col as any).deleted) continue;
      const localPath = await this._getLocalCollectionPath(col);
      if (!localPath) continue;
      unmappedEntries.push({
        col,
        localPath,
        depth: this._parseCollectionPath(localPath).length,
      });
    }
    unmappedEntries.sort((a, b) => a.depth - b.depth);

    for (const { col, localPath } of unmappedEntries) {
      if ((col as any).deleted) continue;
      const invalidReason = this._validateCustomCollectionPath(localPath);
      if (invalidReason) {
        log(
          `Skipping unmapped collection "${localPath}": ${invalidReason}` +
            ` (items inside will still sync under their mapped ancestor)`,
        );
        continue;
      }

      try {
        const response = await api.createCollection(localPath, undefined, {
          zotero_collection_key: normalizeZoteroKey(col.key),
        });
        const newCol = response.data;
        const mapKey = `m${newCol.id}`;
        this._recordWriteTimestamp(newCol.updated_at || response.server_time);

        // Guard against silent map-flip (Bug Report id=6): if the server
        // idempotently returned an existing collection ID already mapped to a
        // DIFFERENT live local collection, merge `col` into that winner instead
        // of overwriting `collectionKeyMap[mapKey]`!
        const alreadyMapped = this._resolveMappedCollection(
          libraryID,
          collectionKeyMap[mapKey],
        );
        if (
          alreadyMapped &&
          !(alreadyMapped as any).deleted &&
          alreadyMapped.id !== col.id
        ) {
          await this._mergeCollectionIntoWinner(
            libraryID,
            col,
            alreadyMapped,
            collectionKeyMap,
          );
          mapChanged = true;
          log(
            `Merged duplicate local collection "${localPath}" (${col.key})` +
              ` into already-mapped ${alreadyMapped.key} (${mapKey})`,
          );
          continue;
        }

        const normKey = normalizeZoteroKey(col.key);
        collectionKeyMap[mapKey] = normKey;
        registerCollectionIdKey(col.id, normKey);
        collectionMetaMap[mapKey] = inferCollectionMeta(newCol);
        collectionSnapshot[mapKey] = {
          path: newCol.name,
          serverUpdatedAt: newCol.updated_at,
        };
        remoteCollections?.set(mapKey, newCol);
        mapChanged = true;
        snapshotChanged = true;
        log(`Pushed new collection "${localPath}" -> ${mapKey} (${normKey})`);
      } catch (err) {
        const status = extractHttpStatus(err);
        if (status === 409) {
          const body = extractHttpErrorBody(err);
          const existingKey = normalizeZoteroKey(
            typeof body?.existing_zotero_collection_key === "string"
              ? body.existing_zotero_collection_key
              : "",
          );
          const dataObj = body?.data as MisciteCollection | undefined;
          const winner = existingKey
            ? Zotero.Collections.getByLibraryAndKey(libraryID, existingKey)
            : null;
          if (winner && !(winner as any).deleted && winner.id !== col.id) {
            await this._mergeCollectionIntoWinner(
              libraryID,
              col,
              winner,
              collectionKeyMap,
            );
            if (dataObj?.id) {
              collectionKeyMap[`m${dataObj.id}`] = normalizeZoteroKey(
                winner.key,
              );
              collectionMetaMap[`m${dataObj.id}`] =
                inferCollectionMeta(dataObj);
              collectionSnapshot[`m${dataObj.id}`] = {
                path: dataObj.name,
                serverUpdatedAt: dataObj.updated_at,
              };
              snapshotChanged = true;
            }
            mapChanged = true;
            log(
              `Resolved 409 on collection "${localPath}": merged ${col.key} into ${winner.key}`,
            );
          } else {
            log(
              `Skipped 409 collection "${localPath}" awaiting winner ${existingKey || "(unknown)"}`,
            );
          }
        } else if (status === 410) {
          // Server tombstoned this collection (e.g. deleted on PC-A while Zotero
          // Sync lagged on PC-B): rescue subtree items to root and erase folder.
          setSuppressDeleteNotifier(true);
          try {
            const rescueItemIds = this._collectSubtreeItemIds(col);
            if (rescueItemIds.length > 0) {
              await this._addItemsToCollection(rootCol, rescueItemIds);
            }
            await col.eraseTx();
          } finally {
            setSuppressDeleteNotifier(false);
          }
          log(
            `Removed locally-stale collection "${localPath}" (${col.key}) after HTTP 410`,
          );
        } else if (status === 403 || status === 422) {
          log(
            `Skipped rejected collection "${localPath}" [HTTP ${status}]: ${err}`,
          );
        } else {
          log(`Failed to push collection "${col.name}": ${err}`);
          errors++;
        }
      }
    }

    if (mapChanged) {
      setKeyMap("collectionKeyMap", collectionKeyMap);
      setCollectionMetaMap(collectionMetaMap);
      this._managedColIds = null;
      this._reverseColMap = null;
    }
    if (snapshotChanged) {
      setCollectionSyncSnapshot(collectionSnapshot);
    }

    return { errors };
  }

  /**
   * Validate a custom collection path against server rules (reserved system
   * roots, legacy `reading_list` aliases, subcollections under system roots,
   * and 120-char path cap). Returns null if valid or a human-readable reason.
   */
  private _validateCustomCollectionPath(path: string): string | null {
    const trimmed = path.trim();
    if (!trimmed) return "empty collection path";
    if (trimmed.length > MAX_COLLECTION_PATH_LENGTH) {
      return `path exceeds ${MAX_COLLECTION_PATH_LENGTH}-character limit`;
    }
    const parts = this._parseCollectionPath(trimmed);
    if (parts.length === 0) return "empty collection path";
    const rootKey = parts[0].trim().replace(/\s+/g, " ").toLowerCase();
    if (RESERVED_COLLECTION_ROOTS.has(rootKey)) {
      return parts.length > 1
        ? `cannot create subcollection inside system/reserved collection "${parts[0]}"`
        : `reserved system/legacy collection name "${parts[0]}"`;
    }
    return null;
  }

  private _parseCollectionPath(path: string): string[] {
    const parts = path
      .split(COLLECTION_PATH_SEPARATOR)
      .map((part) => part.trim())
      .filter(Boolean);
    return parts.length > 0 ? parts : [path.trim()];
  }

  private _normalizeCollectionPathKey(path: string): string {
    return this._parseCollectionPath(path)
      .map(normalizeCollectionSegment)
      .join(COLLECTION_PATH_SEPARATOR);
  }

  private _getZoteroModifiedDate(obj: unknown): Date {
    const raw = (obj as { dateModified?: string }).dateModified;
    return parseZoteroUtcDate(raw);
  }

  /**
   * Effective modified date of a collection: max(col.dateModified, ancestor
   * collections' dateModified up to rootCol). Renaming a parent collection in
   * Zotero does NOT bump child collections' `dateModified`.
   */
  private _getEffectiveCollectionModifiedDate(
    col: Zotero.Collection,
    rootColKey: string,
    libraryID: number,
  ): Date {
    let maxDate = this._getZoteroModifiedDate(col);
    let parentKey = col.parentKey;
    const seen = new Set<string>();
    while (parentKey && parentKey !== rootColKey && !seen.has(parentKey)) {
      seen.add(parentKey);
      const parent = Zotero.Collections.getByLibraryAndKey(
        libraryID,
        parentKey,
      );
      if (!parent || (parent as any).deleted) break;
      const pDate = this._getZoteroModifiedDate(parent);
      if (pDate > maxDate) maxDate = pDate;
      parentKey = parent.parentKey;
    }
    return maxDate;
  }

  private async _addItemsToCollection(
    col: Zotero.Collection,
    itemIds: number[],
  ): Promise<void> {
    const toAdd = itemIds.filter((id) => !col.hasItem(id));
    if (toAdd.length === 0) return;
    setSuppressDeleteNotifier(true);
    try {
      if (typeof (col as { addItems?: unknown }).addItems === "function") {
        await col.addItems(toAdd);
        return;
      }
      for (const itemId of toAdd) {
        await col.addItem(itemId);
      }
    } finally {
      setSuppressDeleteNotifier(false);
    }
  }

  private async _findExistingCollectionAtPath(
    libraryID: number,
    segments: string[],
    rootKey: string | false,
  ): Promise<Zotero.Collection | null> {
    const collections = Zotero.Collections.getByLibrary(libraryID, true);
    let parentKey = rootKey;
    let current: Zotero.Collection | null = null;
    for (const segment of segments) {
      const targetNorm = normalizeCollectionSegment(segment);
      const found = collections.find(
        (col) =>
          !(col as any).deleted &&
          normalizeCollectionSegment(col.name) === targetNorm &&
          (parentKey === false ? !col.parentKey : col.parentKey === parentKey),
      );
      if (!found) return null;
      current = found;
      parentKey = found.key;
    }
    return current;
  }

  private async _ensureCollectionPath(
    libraryID: number,
    segments: string[],
    rootKey: string | false,
  ): Promise<number> {
    let parentKey = rootKey;
    let colId = 0;
    for (let i = 0; i < segments.length; i++) {
      colId = await this._ensureChildCollection(
        libraryID,
        segments[i],
        parentKey,
        i === 0 ? rootKey : false,
      );
      const col = Zotero.Collections.get(colId);
      parentKey = col ? col.key : false;
    }
    return colId;
  }

  private async _moveCollectionToPath(
    libraryID: number,
    col: Zotero.Collection,
    segments: string[],
  ): Promise<void> {
    const rootColId = await getRootCollectionID();
    const rootCol = Zotero.Collections.get(rootColId);
    const rootKey: string | false = rootCol ? rootCol.key : false;
    let parentKey: string | false = rootKey;
    const parentSegments = segments.slice(0, -1);
    for (let i = 0; i < parentSegments.length; i++) {
      const parentId = await this._ensureChildCollection(
        libraryID,
        parentSegments[i],
        parentKey,
        i === 0 ? rootKey : false,
      );
      const parent = Zotero.Collections.get(parentId);
      parentKey = parent ? parent.key : false;
    }

    const leafName = segments[segments.length - 1] || col.name;
    const leafNorm = normalizeCollectionSegment(leafName);
    const targetParentKey = parentKey || false;

    // Avoid creating duplicate sibling folders if an unmapped collection with
    // the same case-insensitive target name & parent already exists: absorb its
    // items/children into `col` before moving `col` into place.
    const existingAll = Zotero.Collections.getByLibrary(libraryID, true);
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    const mappedLocalIds = this._collectMappedLocalIds(
      libraryID,
      collectionKeyMap,
    );
    for (const other of existingAll) {
      if (
        other.id !== col.id &&
        !(other as any).deleted &&
        normalizeCollectionSegment(other.name) === leafNorm &&
        (targetParentKey === false
          ? !other.parentKey
          : other.parentKey === targetParentKey) &&
        !mappedLocalIds.has(other.id)
      ) {
        const orphanItems = other.getChildItems(true);
        if (orphanItems.length > 0) {
          await this._addItemsToCollection(col, orphanItems);
        }
        setSuppressDeleteNotifier(true);
        try {
          for (const sub of existingAll) {
            if (!(sub as any).deleted && sub.parentKey === other.key) {
              sub.parentKey = col.key;
              await sub.saveTx({ skipDateModifiedUpdate: true });
            }
          }
          await other.eraseTx();
        } finally {
          setSuppressDeleteNotifier(false);
        }
      }
    }

    col.name = leafName;
    (col as any).parentKey = targetParentKey;
    await col.saveTx({ skipDateModifiedUpdate: true });
  }

  private async _getLocalCollectionPath(
    col: Zotero.Collection,
  ): Promise<string> {
    const rootColId = await getRootCollectionID();
    const rootCol = Zotero.Collections.get(rootColId);
    if (!rootCol) return col.name;

    const segments: string[] = [col.name];
    let parentKey = col.parentKey;
    const seen = new Set<string>();
    while (parentKey && parentKey !== rootCol.key && !seen.has(parentKey)) {
      seen.add(parentKey);
      const parent = Zotero.Collections.getByLibraryAndKey(
        rootCol.libraryID,
        parentKey,
      );
      if (!parent || (parent as any).deleted) break;
      segments.unshift(parent.name);
      parentKey = parent.parentKey;
    }
    return segments.join(COLLECTION_PATH_SEPARATOR);
  }

  private async _ensureChildCollection(
    libraryID: number,
    name: string,
    parentKey: string | false,
    topLevelRootKey: string | false = false,
  ): Promise<number> {
    const collections = Zotero.Collections.getByLibrary(libraryID, true);
    const targetNorm = normalizeCollectionSegment(name);

    // 1. Sibling match under exact parent (case-insensitive to prevent
    //    `Readlist` vs `readlist` duplicates); prefer exact casing first.
    let caseInsensitiveMatch: Zotero.Collection | null = null;
    for (const col of collections) {
      if (
        !(col as any).deleted &&
        (parentKey === false ? !col.parentKey : col.parentKey === parentKey)
      ) {
        if (col.name === name) {
          return col.id;
        }
        if (
          !caseInsensitiveMatch &&
          normalizeCollectionSegment(col.name) === targetNorm
        ) {
          caseInsensitiveMatch = col;
        }
      }
    }
    if (caseInsensitiveMatch) {
      if (caseInsensitiveMatch.name !== name) {
        setSuppressDeleteNotifier(true);
        try {
          caseInsensitiveMatch.name = name;
          await caseInsensitiveMatch.saveTx({ skipDateModifiedUpdate: true });
        } finally {
          setSuppressDeleteNotifier(false);
        }
      }
      return caseInsensitiveMatch.id;
    }

    // 2. Fuzzy orphan adoption — restricted STRICTLY to top-level children
    //    directly under the `miscite.review` root (`parentKey === topLevelRootKey`)
    //    so nested subcollections can never be hijacked across parents.
    if (parentKey && topLevelRootKey && parentKey === topLevelRootKey) {
      for (const col of collections) {
        if (
          normalizeCollectionSegment(col.name) !== targetNorm ||
          (col as any).deleted ||
          !col.parentKey
        ) {
          continue;
        }
        let isOrphan: boolean;
        try {
          const parent = Zotero.Collections.getByLibraryAndKey(
            libraryID,
            col.parentKey,
          );
          isOrphan =
            !parent ||
            normalizeCollectionSegment(parent.name) === "miscite.review";
        } catch {
          isOrphan = true;
        }
        if (isOrphan) {
          log(
            `Re-parenting orphaned collection "${name}" ` +
              `from ${col.parentKey} to ${parentKey}`,
          );
          col.name = name;
          col.parentKey = parentKey;
          await col.saveTx({ skipDateModifiedUpdate: true });
          return col.id;
        }
      }
    }

    // 3. No match — create new collection under the parent
    const col = new Zotero.Collection();
    (col as unknown as Record<string, unknown>).libraryID = libraryID;
    col.name = name;
    if (parentKey) {
      col.parentKey = parentKey;
    }
    await col.saveTx();
    registerCollectionIdKey(col.id, col.key);
    return col.id;
  }

  // ── Phase 3: Pull Items (3-Way Mirror, Durable Keys, Zero Ghost Resurrect) ──

  private _getServerEditableCollectionIds(mi: MisciteItem): number[] {
    const metaMap = getCollectionMetaMap();
    const out: number[] = [];
    for (const cid of mi.collection_ids || []) {
      const meta = metaMap[`m${cid}`];
      if (meta && (meta.is_membership_locked || meta.is_default)) {
        continue;
      }
      out.push(cid);
    }
    return sortUniqueNumbers(out);
  }

  private _hasOwnPublicationCollection(collectionIds: number[]): boolean {
    const metaMap = getCollectionMetaMap();
    for (const cid of collectionIds) {
      const meta = metaMap[`m${cid}`];
      if (
        meta &&
        meta.is_system &&
        meta.name.trim().toLowerCase() === "own publications"
      ) {
        return true;
      }
    }
    return false;
  }

  private async _claimItemKeyOnServer(
    api: MisciteApiClient,
    libraryID: number,
    mi: MisciteItem,
    zItem: Zotero.Item,
    wasSpeculativelyCreated: boolean,
    itemKeyMap: KeyMap,
    noteKeyMap: Record<string, string>,
    pendingZoteroKeys: Record<string, string>,
    forceRelink = false,
  ): Promise<{
    outcome: "claimed" | "adopted" | "deferred";
    resolvedItem: Zotero.Item | null;
  }> {
    const mapKey = `m${mi.id}`;
    const normKey = normalizeZoteroKey(zItem.key);
    if (!normKey) return { outcome: "claimed", resolvedItem: zItem };
    try {
      const payload: UpdateItemRequest = { zotero_item_key: normKey };
      if (forceRelink) payload.force_relink = true;
      await api.updateItem(mi.id, payload);
      return { outcome: "claimed", resolvedItem: zItem };
    } catch (err) {
      const status = extractHttpStatus(err);
      if (status === 409) {
        const body = extractHttpErrorBody(err);
        const existingKey = normalizeZoteroKey(
          typeof body?.existing_zotero_item_key === "string"
            ? body.existing_zotero_item_key
            : "",
        );
        if (existingKey && existingKey !== normKey) {
          // Erase speculative duplicate (and any created note) without entering
          // Zotero's syncDeleteLog so we never pollute Zotero Sync!
          if (wasSpeculativelyCreated) {
            await this._eraseSpeculativeItem(
              libraryID,
              zItem,
              noteKeyMap[mapKey],
            );
            delete noteKeyMap[mapKey];
          }
          const winner = Zotero.Items.getByLibraryAndKey(
            libraryID,
            existingKey,
          );
          if (winner && !winner.deleted) {
            itemKeyMap[mapKey] = winner.key;
            log(
              `CAS 409 on item ${mapKey}: adopted winning Zotero key ${winner.key}`,
            );
            return { outcome: "adopted", resolvedItem: winner };
          }
          if (isZoteroSyncConfigured()) {
            delete itemKeyMap[mapKey];
            pendingZoteroKeys[mapKey] = existingKey;
            log(
              `CAS 409 on item ${mapKey}: erased speculative ${normKey}` +
                ` and deferred for winner ${existingKey}`,
            );
            return { outcome: "deferred", resolvedItem: null };
          }
        }
      } else {
        // Non-fatal: key will be bound on next sync
        log(`Non-fatal: failed to bind zotero_item_key for ${mapKey}: ${err}`);
      }
      return { outcome: "claimed", resolvedItem: zItem };
    }
  }

  private async _eraseSpeculativeItem(
    libraryID: number,
    zItem: Zotero.Item,
    createdNoteKey?: string,
  ): Promise<void> {
    setSuppressDeleteNotifier(true);
    try {
      if (createdNoteKey) {
        const note = Zotero.Items.getByLibraryAndKey(libraryID, createdNoteKey);
        if (note && !note.deleted) {
          if (typeof note.eraseTx === "function") {
            await note.eraseTx({ skipDeleteLog: true });
          } else {
            await Zotero.Items.trashTx(note.id);
          }
        }
      }
      if (typeof zItem.eraseTx === "function") {
        await zItem.eraseTx({ skipDeleteLog: true });
      } else {
        await Zotero.Items.trashTx(zItem.id);
      }
    } finally {
      setSuppressDeleteNotifier(false);
    }
  }

  private async _pullSingleItem(
    api: MisciteApiClient,
    mi: MisciteItem,
    libraryID: number,
    itemKeyMap: KeyMap,
    noteKeyMap: Record<string, string>,
    itemSnapshot: ItemSyncSnapshotMap,
    pendingZoteroKeys: Record<string, string>,
    claimedKeys: Set<string>,
    pulledMetadataKeys: Set<string>,
    dirtyCollectionKeys: Set<string>,
    dirtyCollectionTimes: Record<string, number>,
    clearedDirtyKeysFromPull: Set<string>,
    pendingItemDeleteKeys: Set<string>,
    pendingFileDeleteKeys: Set<string>,
    pushWatermarkDate: Date,
    rootColId: number,
    rootColKey: string,
    forceSave = false,
    resolvedPendingColIds?: Set<number>,
  ): Promise<{ created: number; updated: number; fileErrors: number }> {
    let created = 0;
    let updated = 0;
    let fileErrors = 0;

    if (mi.work_type) {
      this._knownWorkTypes.set(mi.id, mi.work_type);
    }

    const mapKey = `m${mi.id}`;
    if (pendingItemDeleteKeys.has(mapKey)) {
      log(`Skipping pull for pending local item delete ${mapKey}`);
      return { created, updated, fileErrors };
    }

    const remoteZKey = normalizeZoteroKey(mi.zotero_item_key);
    const zoteroSyncOn = isZoteroSyncConfigured();
    const existingKey = itemKeyMap[mapKey] as string | undefined;
    let zItem: Zotero.Item | null = null;
    let newlyCreated = false;
    let newlyLinked = false;

    if (existingKey) {
      const found = Zotero.Items.getByLibraryAndKey(libraryID, existingKey);
      if (!found || found.deleted) {
        // NEVER clear a ghost mapping and recreate a locally deleted/trashed
        // item! Phase 1 handles local delete propagation.
        claimedKeys.add(existingKey);
        log(
          `Skipping pull for deleted/missing mapped item "${mi.title}"` +
            ` (${mapKey} -> ${existingKey})`,
        );
        return { created, updated, fileErrors };
      }
      zItem = found;
      claimedKeys.add(zItem.key);
    }

    // Not locally mapped yet — try server's durable zotero_item_key first!
    if (!zItem && remoteZKey) {
      const byServerKey = Zotero.Items.getByLibraryAndKey(
        libraryID,
        remoteZKey,
      );
      if (byServerKey) {
        if (byServerKey.deleted) {
          // Arrived trashed via Zotero Sync: bind so next Phase 1 deletes on
          // server rather than recreating!
          itemKeyMap[mapKey] = byServerKey.key;
          claimedKeys.add(byServerKey.key);
          delete pendingZoteroKeys[mapKey];
          log(
            `Mapped trashed Zotero-Synced item ${mapKey} -> ${byServerKey.key}` +
              ` (skipping recreation)`,
          );
          return { created, updated, fileErrors };
        }
        zItem = byServerKey;
        itemKeyMap[mapKey] = zItem.key;
        claimedKeys.add(zItem.key);
        delete pendingZoteroKeys[mapKey];
        newlyLinked = true;
        log(`Linked miscite item ${mi.id} by zotero_item_key -> ${zItem.key}`);
      } else if (zoteroSyncOn) {
        // Another PC already claimed `remoteZKey` and Zotero Sync hasn't
        // delivered it here yet (or deleted it before this PC ever saw it):
        // defer rather than creating a duplicate or resurrecting!
        pendingZoteroKeys[mapKey] = remoteZKey;
        log(
          `Deferring pull for item ${mapKey} ("${mi.title}"):` +
            ` awaiting Zotero Sync for key ${remoteZKey}`,
        );
        return { created, updated, fileErrors };
      }
    }

    // Still unmapped (brand-new web item with zotero_item_key == null, OR
    // single-machine profile without Zotero Sync): deduplicate across library
    // or create a fresh Zotero item.
    if (!zItem) {
      const existing = await this._findExistingItem(mi, libraryID, claimedKeys);
      if (existing) {
        zItem = existing;
        itemKeyMap[mapKey] = zItem.key;
        claimedKeys.add(zItem.key);
        delete pendingZoteroKeys[mapKey];
        newlyLinked = true;
        log(
          `Linked miscite item ${mi.id} to existing` +
            ` Zotero item "${mi.title}" (${zItem.key})`,
        );

        // Bind zotero_item_key on server (CAS protects 2-PC races)
        if (!remoteZKey || !zoteroSyncOn) {
          const claim = await this._claimItemKeyOnServer(
            api,
            libraryID,
            mi,
            zItem,
            false,
            itemKeyMap,
            noteKeyMap,
            pendingZoteroKeys,
            Boolean(remoteZKey && !zoteroSyncOn),
          );
          if (claim.outcome === "deferred" || !claim.resolvedItem) {
            return { created, updated, fileErrors };
          }
          zItem = claim.resolvedItem;
          claimedKeys.add(zItem.key);
        }
      } else {
        const createdItem = await this._createZoteroItem(
          mi,
          libraryID,
          noteKeyMap,
        );
        if (!createdItem) {
          return { created, updated, fileErrors };
        }
        zItem = createdItem;
        itemKeyMap[mapKey] = zItem.key;
        claimedKeys.add(zItem.key);
        delete pendingZoteroKeys[mapKey];
        newlyCreated = true;

        // Claim zotero_item_key on server immediately via CAS
        if (!remoteZKey || !zoteroSyncOn) {
          const claim = await this._claimItemKeyOnServer(
            api,
            libraryID,
            mi,
            zItem,
            true,
            itemKeyMap,
            noteKeyMap,
            pendingZoteroKeys,
            Boolean(remoteZKey && !zoteroSyncOn),
          );
          if (claim.outcome === "deferred" || !claim.resolvedItem) {
            return { created, updated, fileErrors };
          }
          if (claim.outcome === "adopted") {
            zItem = claim.resolvedItem;
            claimedKeys.add(zItem.key);
            newlyCreated = false;
            newlyLinked = true;
          }
        }
        if (newlyCreated) {
          created++;
          pulledMetadataKeys.add(zItem.key);
        }
      }
    }

    // Ensure item is present in rootCol ("miscite.review")
    if (rootColId) {
      const rootCol = Zotero.Collections.get(rootColId);
      if (rootCol && !rootCol.hasItem(zItem.id)) {
        await this._addItemsToCollection(rootCol, [zItem.id]);
      }
    }

    // Silently bind zotero_item_key for already-mapped legacy items lacking one
    if (!newlyCreated && !newlyLinked && !remoteZKey && zItem.key) {
      await this._claimItemKeyOnServer(
        api,
        libraryID,
        mi,
        zItem,
        false,
        itemKeyMap,
        noteKeyMap,
        pendingZoteroKeys,
      );
    }

    const snap = itemSnapshot[mapKey];
    const effectiveLocalDate = getEffectiveModifiedDate(zItem);
    const effectiveLocalMs = floorToWholeSecondsMs(
      effectiveLocalDate.getTime(),
    );
    const serverDate = parseZoteroUtcDate(mi.updated_at);
    const localMetaChanged = snap
      ? effectiveLocalMs > snap.localModifiedMs
      : effectiveLocalDate > pushWatermarkDate;
    const serverMetaChanged = snap
      ? mi.updated_at !== snap.serverUpdatedAt
      : true;

    let metadataPulled = newlyCreated;

    if (!newlyCreated) {
      // 3-way metadata conflict resolution using effective local modified date
      // (includes child notes & attachments!).
      const shouldPullMetadata =
        forceSave ||
        (serverMetaChanged &&
          (!localMetaChanged || serverDate > effectiveLocalDate));

      if (shouldPullMetadata) {
        const changed = await this._updateZoteroItem(
          zItem,
          mi,
          libraryID,
          noteKeyMap,
          forceSave,
          snap?.populatedFields,
        );
        if (changed) {
          updated++;
        }
        if (changed || !localMetaChanged) {
          pulledMetadataKeys.add(zItem.key);
          metadataPulled = true;
        }
      } else if (newlyLinked && mi.notes) {
        // Adopt/sync note on first link if item has no local note yet
        await this._syncItemNote(mi, zItem, libraryID, noteKeyMap, {
          allowClear: false,
        });
      }
    }

    // Always pull files — server may have new/replaced/auto-downloaded PDFs.
    const fileRes = await pullFiles(
      api,
      mi.id,
      zItem,
      libraryID,
      pendingFileDeleteKeys,
    );
    fileErrors += fileRes.errors;
    if (fileRes.downloaded > 0 && !localMetaChanged) {
      pulledMetadataKeys.add(zItem.key);
    }

    // 3-way collection membership sync (NEVER unconditional!):
    // Compare editable collections against `snap.collectionIds` AND server
    // `collections_updated_at` so background enrichment/file/metadata bumps on
    // the server NEVER revert local or Zotero-Synced collection moves!
    // Also preserve collections still in `pendingZoteroColKeys` (or just
    // resolved in Phase 2a) so an in-flight Zotero-Synced folder is never
    // treated as a local removal or wiped off the server.
    const pendingZoteroColKeys = getPendingZoteroColKeys();
    const localEditableColIds = this._getItemMisciteCollectionIds(
      zItem,
      rootColId,
      rootColKey,
      libraryID,
    );
    const serverEditableColIds = this._getServerEditableCollectionIds(mi);
    const serverColsUpdatedAt = mi.collections_updated_at || mi.updated_at;
    const localColsDirtyFlag = dirtyCollectionKeys.has(zItem.key);
    const pendingOrResolvedSnapColIds = snap
      ? snap.collectionIds.filter(
          (cid) =>
            Boolean(pendingZoteroColKeys[`m${cid}`]) ||
            Boolean(resolvedPendingColIds?.has(cid)),
        )
      : [];
    const effectiveLocalForDiff = sortUniqueNumbers([
      ...localEditableColIds,
      ...pendingOrResolvedSnapColIds,
    ]);
    const localColsChanged =
      localColsDirtyFlag ||
      (snap
        ? !sameNumberSet(effectiveLocalForDiff, snap.collectionIds)
        : false);
    const hasNewlyResolvedServerCol = Boolean(
      resolvedPendingColIds &&
      resolvedPendingColIds.size > 0 &&
      serverEditableColIds.some((cid) => resolvedPendingColIds.has(cid)),
    );
    const serverColsChanged =
      newlyCreated ||
      !snap ||
      hasNewlyResolvedServerCol ||
      (serverColsUpdatedAt !== snap.serverCollectionsUpdatedAt &&
        !sameNumberSet(serverEditableColIds, snap.collectionIds));

    let serverEditableWins: boolean;
    if (newlyCreated) {
      serverEditableWins = true;
    } else if (!localColsChanged && serverColsChanged) {
      serverEditableWins = true;
    } else if (localColsChanged && !serverColsChanged) {
      serverEditableWins = false;
    } else if (localColsChanged && serverColsChanged) {
      // True concurrent move on both sides: newer timestamp wins; protect
      // an explicitly queued local dirty move when no baseline snapshot exists.
      const localColTs = dirtyCollectionTimes[zItem.key];
      if (localColTs) {
        serverEditableWins =
          parseZoteroUtcDate(serverColsUpdatedAt).getTime() > localColTs;
      } else if (localColsDirtyFlag && !snap) {
        serverEditableWins = false;
      } else {
        serverEditableWins =
          parseZoteroUtcDate(serverColsUpdatedAt).getTime() > effectiveLocalMs;
      }
    } else {
      // Neither side changed relative to baseline; apply only if drifted
      serverEditableWins = !sameNumberSet(
        localEditableColIds,
        serverEditableColIds,
      );
    }

    await this._syncItemCollections(mi, zItem.key, libraryID, {
      applyEditable: serverEditableWins,
    });

    if (serverEditableWins) {
      clearedDirtyKeysFromPull.add(zItem.key);
    }

    // Update 3-way baseline snapshot. Crucially:
    // - If local collection move WON (`!serverEditableWins && localColsChanged`),
    //   preserve the old baseline `collectionIds` so Phase 4 still detects and
    //   pushes the user's move!
    // - If local metadata edit WON (`!metadataPulled && localMetaChanged`),
    //   preserve the old `localModifiedMs` so Phase 4 pushes the user's edit!
    const postEffectiveMs = floorToWholeSecondsMs(
      getEffectiveModifiedDate(zItem).getTime(),
    );
    const rootCol = rootColId ? Zotero.Collections.get(rootColId) : null;
    const isOwnPub = this._hasOwnPublicationCollection(mi.collection_ids || []);
    itemSnapshot[mapKey] = {
      serverUpdatedAt: mi.updated_at,
      serverCollectionsUpdatedAt: serverEditableWins
        ? serverColsUpdatedAt
        : (snap?.serverCollectionsUpdatedAt ?? serverColsUpdatedAt),
      collectionIds: serverEditableWins
        ? serverEditableColIds
        : (snap?.collectionIds ?? serverEditableColIds),
      localModifiedMs:
        metadataPulled || !localMetaChanged
          ? postEffectiveMs
          : (snap?.localModifiedMs ?? 0),
      populatedFields: metadataPulled
        ? computePopulatedFieldsFromZotero(zItem)
        : (snap?.populatedFields ?? computePopulatedFieldsFromMiscite(mi)),
      inRoot: Boolean(rootCol && rootCol.hasItem(zItem.id)),
      isOwnPublication: isOwnPub,
    };

    return { created, updated, fileErrors };
  }

  private async _pullItems(
    api: MisciteApiClient,
    libraryID: number,
    since: string,
    includeDeleted = false,
    resolvedPendingColIds?: Set<number>,
  ): Promise<{
    created: number;
    updated: number;
    deleted: number;
    errors: number;
    pulledMetadataKeys: Set<string>;
    failedPullKeys: Set<string>;
    serverTime: string;
  }> {
    let created = 0;
    let updated = 0;
    let deleted = 0;
    let errors = 0;
    const pulledMetadataKeys = new Set<string>();
    const failedPullKeys = new Set<string>();
    const clearedDirtyKeysFromPull = new Set<string>();
    const failedPullIds = new Set<number>();
    const processedServerIds = new Set<number>();
    let serverTime = "";
    let hasMore = true;
    let cursor: string | undefined = undefined;
    let firstPage = true;

    const itemKeyMap = getKeyMap("itemKeyMap");
    const noteKeyMap = getNoteKeyMap();
    const itemSnapshot = getItemSyncSnapshot();
    const pendingZoteroKeys = getPendingZoteroKeys();
    const dirtyCollectionKeys = new Set<string>(getDirtyCollectionItemKeys());
    const dirtyCollectionTimes = getDirtyCollectionItemTimes();
    const pushWatermark = (getPref("pushWatermark") as string) || "";
    const pushWatermarkDate = parseZoteroUtcDate(pushWatermark);

    const rootColId = await getRootCollectionID();
    const rootCol = rootColId ? Zotero.Collections.get(rootColId) : null;
    const rootColKey = rootCol?.key ?? "";

    const deleteQueue = getDeleteQueue();
    const pendingItemDeleteKeys = new Set(
      deleteQueue
        .filter((entry) => entry.type === "item")
        .map((entry) => entry.id),
    );
    const pendingFileDeleteKeys = new Set(
      deleteQueue
        .filter((entry) => entry.type === "file")
        .map((entry) => entry.id),
    );

    const prevRetryPullIds = getRetryPullIds();
    const prevRetryPullSet = new Set<number>(prevRetryPullIds);

    // Zero-network local check for pendingZoteroKeys: if Zotero Sync delivered
    // a key that the other PC previously claimed, link it and fetch once!
    const arrivedPendingIds: number[] = [];
    for (const [mk, expectedKey] of Object.entries(pendingZoteroKeys)) {
      const arrived = Zotero.Items.getByLibraryAndKey(libraryID, expectedKey);
      if (arrived) {
        itemKeyMap[mk] = arrived.key;
        delete pendingZoteroKeys[mk];
        if (!arrived.deleted) {
          const parsedId = parseInt(mk.slice(1), 10);
          if (!isNaN(parsedId) && parsedId > 0) {
            arrivedPendingIds.push(parsedId);
          }
          log(`Resolved Zotero-Synced item ${mk} -> ${arrived.key}`);
        } else {
          log(
            `Resolved trashed Zotero-Synced item ${mk} -> ${arrived.key} (will delete next cycle)`,
          );
        }
      }
    }

    const claimedKeys = new Set<string>(
      Object.values(itemKeyMap).map((v) => String(v)),
    );
    let deletedItemIds: number[] = [];
    let deletedItemTombstones: DeletedItemTombstone[] = [];

    while (hasMore) {
      const sinceParam = since || undefined;
      const wantDeleted = includeDeleted || !sinceParam;
      const response = await api.listItems(sinceParam, cursor, wantDeleted);
      hasMore = response.has_more;

      // Preserve Page 1's pre-query server_time snapshot across all pages so
      // deletions occurring while pages 2..N download are never skipped.
      if (firstPage && response.server_time) {
        serverTime = response.server_time;
      }

      if (firstPage) {
        const tombMap = new Map<number, DeletedItemTombstone>();
        for (const id of response.deleted_ids ?? []) {
          tombMap.set(id, { id });
        }
        for (const t of response.deleted_items ?? []) {
          tombMap.set(t.id, t);
        }
        if (tombMap.size > 0) {
          deletedItemTombstones = Array.from(tombMap.values());
          deletedItemIds = Array.from(tombMap.keys());
          const deletedMapKeys = new Set(deletedItemIds.map((id) => `m${id}`));
          // Rebuild claimedKeys excluding keys owned only by tombstoned server IDs
          claimedKeys.clear();
          for (const [mk, zk] of Object.entries(itemKeyMap)) {
            if (!deletedMapKeys.has(mk)) {
              claimedKeys.add(String(zk));
            }
          }
        }
      }

      log(
        `API returned ${response.data.length} items` +
          ` (cursor=${cursor ?? "(none)"}, has_more=${hasMore})`,
      );

      for (const mi of response.data) {
        processedServerIds.add(mi.id);
        try {
          const itemRes = await this._pullSingleItem(
            api,
            mi,
            libraryID,
            itemKeyMap,
            noteKeyMap,
            itemSnapshot,
            pendingZoteroKeys,
            claimedKeys,
            pulledMetadataKeys,
            dirtyCollectionKeys,
            dirtyCollectionTimes,
            clearedDirtyKeysFromPull,
            pendingItemDeleteKeys,
            pendingFileDeleteKeys,
            pushWatermarkDate,
            rootColId,
            rootColKey,
            prevRetryPullSet.has(mi.id),
            resolvedPendingColIds,
          );
          created += itemRes.created;
          updated += itemRes.updated;
          if (itemRes.fileErrors > 0) {
            errors += itemRes.fileErrors;
            failedPullIds.add(mi.id);
          }
        } catch (err) {
          log(`Failed to pull item ${mi.id} "${mi.title}": ${err}`);
          errors++;
          failedPullIds.add(mi.id);
          const mappedKey = itemKeyMap[`m${mi.id}`] as string | undefined;
          if (mappedKey) failedPullKeys.add(mappedKey);
        }
      }

      // Persist keymaps & snapshots after each page
      setKeyMap("itemKeyMap", itemKeyMap);
      setNoteKeyMap(noteKeyMap);
      setItemSyncSnapshot(itemSnapshot);
      setPendingZoteroKeys(pendingZoteroKeys);

      cursor = response.next_cursor ?? undefined;
      firstPage = false;
      if (!hasMore || !cursor) break;
    }

    // Retry any previously queued failed pulls, newly arrived Zotero-Synced
    // pending items, and mapped items referencing a collection whose
    // pendingZoteroColKeys entry just resolved in Phase 2a.
    const resolvedPendingColItemIds: number[] = [];
    if (resolvedPendingColIds && resolvedPendingColIds.size > 0) {
      for (const [mk, snap] of Object.entries(itemSnapshot)) {
        if (!mk.startsWith("m") || !itemKeyMap[mk]) continue;
        if (snap.collectionIds.some((cid) => resolvedPendingColIds.has(cid))) {
          const parsedId = parseInt(mk.slice(1), 10);
          if (!isNaN(parsedId) && parsedId > 0) {
            resolvedPendingColItemIds.push(parsedId);
          }
        }
      }
    }

    const deletedIdSet = new Set<number>(deletedItemIds);
    const extraFetchIds = Array.from(
      new Set<number>([
        ...prevRetryPullIds,
        ...arrivedPendingIds,
        ...resolvedPendingColItemIds,
      ]),
    );
    for (const retryId of extraFetchIds) {
      if (processedServerIds.has(retryId) || deletedIdSet.has(retryId)) {
        continue;
      }
      const isRetry = prevRetryPullSet.has(retryId);
      try {
        const resp = await api.getItem(retryId);
        const mi = resp.data;
        processedServerIds.add(mi.id);
        const itemRes = await this._pullSingleItem(
          api,
          mi,
          libraryID,
          itemKeyMap,
          noteKeyMap,
          itemSnapshot,
          pendingZoteroKeys,
          claimedKeys,
          pulledMetadataKeys,
          dirtyCollectionKeys,
          dirtyCollectionTimes,
          clearedDirtyKeysFromPull,
          pendingItemDeleteKeys,
          pendingFileDeleteKeys,
          pushWatermarkDate,
          rootColId,
          rootColKey,
          isRetry,
          resolvedPendingColIds,
        );
        created += itemRes.created;
        updated += itemRes.updated;
        if (itemRes.fileErrors > 0) {
          errors += itemRes.fileErrors;
          failedPullIds.add(retryId);
        }
      } catch (err) {
        const status = extractHttpStatus(err);
        if (status === 404 || status === 410) {
          const mk = `m${retryId}`;
          const mappedKey = itemKeyMap[mk] as string | undefined;
          if (status === 410 && mappedKey) {
            const localItem = Zotero.Items.getByLibraryAndKey(
              libraryID,
              mappedKey,
            );
            if (localItem && !localItem.deleted) {
              setSuppressDeleteNotifier(true);
              try {
                localItem.deleted = true;
                await localItem.saveTx();
                deleted++;
              } finally {
                setSuppressDeleteNotifier(false);
              }
            }
          }
          delete itemKeyMap[mk];
          delete noteKeyMap[mk];
          delete itemSnapshot[mk];
          delete pendingZoteroKeys[mk];
          log(
            `Retry pull item ${retryId}: already gone (${status}), cleaned mapping`,
          );
        } else {
          log(`Failed to retry pull item ${retryId}: ${err}`);
          errors++;
          failedPullIds.add(retryId);
          const mappedKey = itemKeyMap[`m${retryId}`] as string | undefined;
          if (mappedKey) failedPullKeys.add(mappedKey);
        }
      }
    }

    // Process server-side deletions (tombstones), matching by BOTH m<id> AND
    // durable zotero_item_key (so even a PC with a fresh keymap trashes
    // server-deleted items cleanly during Full Re-sync!).
    if (deletedItemTombstones.length > 0) {
      const deletedMapKeys = new Set(
        deletedItemTombstones.map((t) => `m${t.id}`),
      );
      const liveZoteroKeys = new Set<string>();
      for (const [mk, zk] of Object.entries(itemKeyMap)) {
        if (!deletedMapKeys.has(mk)) {
          liveZoteroKeys.add(normalizeZoteroKey(String(zk)));
        }
      }

      setSuppressDeleteNotifier(true);
      try {
        const fileKeyMap = getFileKeyMap();
        for (const tomb of deletedItemTombstones) {
          const mapKey = `m${tomb.id}`;
          delete pendingZoteroKeys[mapKey];
          const mappedKey = itemKeyMap[mapKey] as string | undefined;
          const zoteroKey =
            mappedKey ||
            (tomb.zotero_item_key
              ? normalizeZoteroKey(tomb.zotero_item_key)
              : undefined);
          if (!zoteroKey) continue;

          if (liveZoteroKeys.has(normalizeZoteroKey(zoteroKey))) {
            delete itemKeyMap[mapKey];
            delete noteKeyMap[mapKey];
            delete itemSnapshot[mapKey];
            log(
              `Skipping trash for ${mapKey}: item ${zoteroKey}` +
                ` is mapped to a live server item`,
            );
            continue;
          }

          let trashed = false;
          try {
            const zItem = Zotero.Items.getByLibraryAndKey(libraryID, zoteroKey);
            if (zItem && !zItem.deleted) {
              for (const attId of zItem.getAttachments()) {
                const att = Zotero.Items.get(attId);
                if (att) {
                  for (const [fk, fv] of Object.entries(fileKeyMap)) {
                    if (getFileEntryKey(fv) === att.key) delete fileKeyMap[fk];
                  }
                }
              }
              zItem.deleted = true;
              await zItem.saveTx();
              trashed = true;
              log(
                `Trashed item "${zItem.getField("title")}"` +
                  ` (server item ${tomb.id} was deleted)`,
              );
            } else {
              trashed = Boolean(mappedKey);
            }
          } catch (err) {
            log(`Failed to trash item for server item ${tomb.id}: ${err}`);
            errors++;
          }
          if (trashed) {
            delete itemKeyMap[mapKey];
            delete noteKeyMap[mapKey];
            delete itemSnapshot[mapKey];
            deleted++;
          }
        }
        setFileKeyMap(fileKeyMap);
        if (deleted > 0) {
          log(`Processed ${deleted} server-side item deletions`);
        }
      } finally {
        setSuppressDeleteNotifier(false);
      }
    }

    // Clear dirty collection flags ONLY for items where server editable
    // collections actually won during pull!
    if (clearedDirtyKeysFromPull.size > 0) {
      const survivingDirty = getDirtyCollectionItemKeys().filter(
        (k) => !clearedDirtyKeysFromPull.has(k),
      );
      setDirtyCollectionItemKeys(survivingDirty);
      const times = getDirtyCollectionItemTimes();
      for (const k of clearedDirtyKeysFromPull) {
        delete times[k];
      }
      setDirtyCollectionItemTimes(times);
    }

    setKeyMap("itemKeyMap", itemKeyMap);
    setNoteKeyMap(noteKeyMap);
    setItemSyncSnapshot(itemSnapshot);
    setPendingZoteroKeys(pendingZoteroKeys);
    setRetryPullIds(Array.from(failedPullIds));
    return {
      created,
      updated,
      deleted,
      errors,
      pulledMetadataKeys,
      failedPullKeys,
      serverTime,
    };
  }

  private _isTrackedNoteCleared(
    zItem: Zotero.Item,
    libraryID: number,
    trackedNoteKey: string,
  ): boolean {
    const tracked = Zotero.Items.getByLibraryAndKey(libraryID, trackedNoteKey);
    if (!tracked || tracked.deleted) {
      return true;
    }
    const rawHtml =
      typeof tracked.getNote === "function" ? tracked.getNote() || "" : "";
    if (!noteHtmlToPlainText(rawHtml)) {
      return true;
    }
    const noteIds =
      typeof zItem.getNotes === "function" ? zItem.getNotes() : [];
    if (noteIds.length > 0 && !noteIds.includes(tracked.id)) {
      return true;
    }
    return false;
  }

  // ── Phase 4: Atomic Item, Collection & File Push ───────────────────

  private async _pushItems(
    api: MisciteApiClient,
    libraryID: number,
    _since: string,
    pulledMetadataKeys?: Set<string>,
    failedPullKeys?: Set<string>,
  ): Promise<{
    created: number;
    updated: number;
    deleted: number;
    errors: number;
    maxUpdatedAt: string;
  }> {
    let created = 0;
    let updated = 0;
    let deleted = 0;
    let errors = 0;
    let maxUpdatedAt = "";
    const recordServerUpdatedAt = (ts: string | null | undefined): void => {
      if (!ts) return;
      maxUpdatedAt = pickNewerTimestamp(maxUpdatedAt, ts);
      this._recordWriteTimestamp(ts);
    };

    const itemKeyMap = getKeyMap("itemKeyMap");
    const noteKeyMap = getNoteKeyMap();
    const itemSnapshot = getItemSyncSnapshot();
    const pendingZoteroKeys = getPendingZoteroKeys();
    const restoredItemKeys = new Set<string>(getRestoredItemKeys());
    let restoredKeysChanged = false;

    // Build reverse map: zotero_key -> miscite_id
    const reverseMap: Record<string, number> = {};
    for (const [k, v] of Object.entries(itemKeyMap)) {
      if (k.startsWith("m")) {
        const id = parseInt(k.slice(1), 10);
        const raw = String(v);
        reverseMap[raw] = id;
        reverseMap[normalizeZoteroKey(raw)] = id;
      }
    }

    const fileKeyMap = getFileKeyMap();
    const mappedFileKeys = new Set<string>();
    for (const entry of Object.values(fileKeyMap)) {
      const k = getFileEntryKey(entry);
      if (k) mappedFileKeys.add(k);
    }
    const skippedFileHashes = getSkippedFileHashes();

    const prevRetryPushKeys = new Set<string>(getRetryPushKeys());
    const initialDirtyCollectionKeys = getDirtyCollectionItemKeys();
    const dirtyCollectionKeys = new Set<string>(initialDirtyCollectionKeys);
    const failedPushKeys = new Set<string>();
    const processedDirtyKeys = new Set<string>();

    const rootColId = await getRootCollectionID();
    const rootCol = rootColId ? Zotero.Collections.get(rootColId) : null;
    if (!rootCol) {
      return { created, updated, deleted, errors, maxUpdatedAt };
    }

    // Scan root collection, ALL descendant collections, all mapped collections,
    // AND any remaining alive mapped items in itemKeyMap (so legacy items
    // moved out of subcollections are still reconciled cleanly).
    const allItemIDs = new Set<number>();
    for (const id of rootCol.getChildItems(true)) allItemIDs.add(id);
    for (const desc of rootCol.getDescendents(false, "collection")) {
      const sub = Zotero.Collections.get(desc.id);
      if (sub && !(sub as any).deleted) {
        for (const id of sub.getChildItems(true)) allItemIDs.add(id);
      }
    }
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    for (const mappedVal of Object.values(collectionKeyMap)) {
      const sub = this._resolveMappedCollection(libraryID, mappedVal);
      if (sub && !(sub as any).deleted) {
        for (const id of sub.getChildItems(true)) allItemIDs.add(id);
      }
    }
    for (const rawZKey of Object.values(itemKeyMap)) {
      const zItem = Zotero.Items.getByLibraryAndKey(libraryID, String(rawZKey));
      if (zItem && !zItem.deleted) {
        allItemIDs.add(zItem.id);
      }
    }

    const items = Array.from(allItemIDs)
      .map((id: number) => Zotero.Items.get(id))
      .filter((it): it is Zotero.Item => Boolean(it));

    const pushWatermark = (getPref("pushWatermark") as string) || "";
    const sinceMs = floorToWholeSecondsMs(
      parseZoteroUtcDate(pushWatermark).getTime(),
    );
    const pendingZoteroColKeys = getPendingZoteroColKeys();

    for (const zItem of items) {
      if (!zItem.isRegularItem()) continue;
      if (zItem.deleted) continue;
      if (failedPullKeys?.has(zItem.key)) continue;

      const normZKey = normalizeZoteroKey(zItem.key);
      const misciteId = reverseMap[zItem.key] ?? reverseMap[normZKey];
      const mapKey = misciteId ? `m${misciteId}` : "";
      const snap = mapKey ? itemSnapshot[mapKey] : undefined;
      const isUnmapped = !misciteId;
      const isRetry = prevRetryPushKeys.has(zItem.key);

      const localEditableColIds = this._getItemMisciteCollectionIds(
        zItem,
        rootColId,
        rootCol.key,
        libraryID,
      );
      // Preserve server editable collections whose local folder is still
      // awaiting Zotero Sync (`pendingZoteroColKeys`) so Phase 4 never wipes
      // them off the server!
      const pendingSnapColIds = snap
        ? snap.collectionIds.filter((cid) =>
            Boolean(pendingZoteroColKeys[`m${cid}`]),
          )
        : [];
      const effectiveOutgoingColIds = sortUniqueNumbers([
        ...localEditableColIds,
        ...pendingSnapColIds,
      ]);
      const isCollectionDirty =
        dirtyCollectionKeys.has(zItem.key) ||
        (snap
          ? !sameNumberSet(effectiveOutgoingColIds, snap.collectionIds)
          : false);

      const trackedNoteKey = mapKey ? noteKeyMap[mapKey] : undefined;
      const syncedNoteCleared = trackedNoteKey
        ? this._isTrackedNoteCleared(zItem, libraryID, trackedNoteKey)
        : false;
      const effectiveLocalMs = floorToWholeSecondsMs(
        getEffectiveModifiedDate(zItem).getTime(),
      );
      const wasMetadataJustPulled = Boolean(pulledMetadataKeys?.has(zItem.key));
      const localMetaChanged =
        !wasMetadataJustPulled &&
        (syncedNoteCleared ||
          (snap
            ? effectiveLocalMs > snap.localModifiedMs
            : effectiveLocalMs > sinceMs));

      const hasNewFile = await hasSyncableUnmappedAttachment(
        zItem,
        mappedFileKeys,
        skippedFileHashes,
      );

      const needsPush =
        isUnmapped ||
        isRetry ||
        isCollectionDirty ||
        localMetaChanged ||
        hasNewFile;

      if (!needsPush) {
        // Ensure legacy mapped items live in rootCol for future subtree tracking
        if (misciteId && !rootCol.hasItem(zItem.id)) {
          await this._addItemsToCollection(rootCol, [zItem.id]);
          if (snap) {
            snap.inRoot = true;
          }
        }
        if (wasMetadataJustPulled) {
          processedDirtyKeys.add(zItem.key);
        }
        continue;
      }

      // Compute explicit `clear_fields` ONLY for fields that were populated at
      // last sync and explicitly cleared locally in Zotero.
      const currentPopulated = computePopulatedFieldsFromZotero(zItem);
      const clearFields: string[] = [];
      if (misciteId && snap && localMetaChanged) {
        for (const field of snap.populatedFields) {
          if (field === "notes") continue; // Handled via notes: ""
          if (!currentPopulated.includes(field)) {
            clearFields.push(field);
          }
        }
      }

      const data = zoteroToMisciteData(zItem, {
        hadSyncedNote: Boolean(trackedNoteKey),
        existingWorkType: misciteId
          ? (this._knownWorkTypes.get(misciteId) ?? null)
          : null,
      });

      try {
        let targetMisciteId: number;
        let serverItemResp: MisciteItem | undefined;
        let fileErrors = 0;
        let itemWriteUpdatedAt = "";
        const recordItemTimestamp = (ts: string | null | undefined): void => {
          if (!ts) return;
          itemWriteUpdatedAt = pickNewerTimestamp(itemWriteUpdatedAt, ts);
          recordServerUpdatedAt(ts);
        };

        if (misciteId) {
          // Single atomic PUT carrying metadata + collection_ids + zotero_item_key
          // + optional clear_fields (eliminates the 2-step PUT -> setItemCollections
          // race and guarantees a single updated_at!).
          const updatePayload: UpdateItemRequest =
            localMetaChanged || isRetry || !snap
              ? {
                  ...data,
                  zotero_item_key: normZKey,
                  collection_ids: effectiveOutgoingColIds,
                  ...(clearFields.length > 0
                    ? { clear_fields: clearFields }
                    : {}),
                }
              : {
                  zotero_item_key: normZKey,
                  collection_ids: effectiveOutgoingColIds,
                };

          const resp = await api.updateItem(misciteId, updatePayload);
          serverItemResp = resp?.data;
          recordItemTimestamp(serverItemResp?.updated_at || resp?.server_time);
          updated++;
          targetMisciteId = misciteId;

          if (localMetaChanged || isRetry || !snap) {
            if (data.notes === "") {
              delete noteKeyMap[mapKey];
            } else if (data.notes && !noteKeyMap[mapKey]) {
              const firstNoteKey = this._firstNonEmptyNoteKey(zItem);
              if (firstNoteKey) noteKeyMap[mapKey] = firstNoteKey;
            }
          }

          const fileRes = await pushFiles(api, misciteId, zItem);
          fileErrors = fileRes.errors;
          recordItemTimestamp(fileRes.maxUpdatedAt);
        } else {
          // Single atomic POST carrying metadata + zotero_item_key +
          // collection_ids + collection_mode: "replace" (+ allow_resurrect ONLY
          // for explicitly Trash-restored items).
          const createPayload: CreateItemRequest = {
            ...data,
            zotero_item_key: normZKey,
            collection_ids: effectiveOutgoingColIds,
            collection_mode: "replace",
          };
          if (restoredItemKeys.has(normZKey)) {
            createPayload.allow_resurrect = true;
          }

          const response = await api.createItem(createPayload);
          const newItem = response.data;
          serverItemResp = newItem;
          recordItemTimestamp(newItem?.updated_at || response?.server_time);
          const newMapKey = `m${newItem.id}`;
          itemKeyMap[newMapKey] = zItem.key;
          reverseMap[zItem.key] = newItem.id;
          reverseMap[normZKey] = newItem.id;
          if (newItem.work_type) {
            this._knownWorkTypes.set(newItem.id, newItem.work_type);
          }
          if (restoredItemKeys.delete(normZKey)) {
            restoredKeysChanged = true;
          }
          created++;
          targetMisciteId = newItem.id;

          if (data.notes) {
            const firstNoteKey = this._firstNonEmptyNoteKey(zItem);
            if (firstNoteKey) noteKeyMap[newMapKey] = firstNoteKey;
          }

          const fileRes = await pushFiles(api, newItem.id, zItem);
          fileErrors = fileRes.errors;
          recordItemTimestamp(fileRes.maxUpdatedAt);
        }

        // Ensure synced item is present in rootCol ("miscite.review")
        if (!rootCol.hasItem(zItem.id)) {
          await this._addItemsToCollection(rootCol, [zItem.id]);
        }

        // Reconcile server's authoritative collection_ids (e.g. Unfiled dropped
        // or Own publications preserved). Fallback to legacy setItemCollections
        // ONLY if the server response omitted `collection_ids` (e.g. legacy mock).
        let finalServerColIds: number[] | undefined =
          serverItemResp?.collection_ids;
        if (!Array.isArray(finalServerColIds)) {
          const colResp = await api.setItemCollections(
            targetMisciteId,
            effectiveOutgoingColIds,
          );
          recordItemTimestamp(colResp?.updated_at || colResp?.server_time);
          finalServerColIds = colResp?.collection_ids;
        }
        if (Array.isArray(finalServerColIds)) {
          await this._syncItemCollections(
            {
              id: targetMisciteId,
              collection_ids: finalServerColIds,
            } as MisciteItem,
            zItem.key,
            libraryID,
            { applyEditable: true },
          );
        }

        const finalMapKey = `m${targetMisciteId}`;
        const finalServerUpdatedAt = itemWriteUpdatedAt;
        const finalServerColsUpdatedAt =
          serverItemResp?.collections_updated_at ||
          serverItemResp?.updated_at ||
          finalServerUpdatedAt;
        const storedEditableCols = Array.isArray(finalServerColIds)
          ? this._getServerEditableCollectionIds({
              collection_ids: finalServerColIds,
            } as MisciteItem)
          : effectiveOutgoingColIds;
        itemSnapshot[finalMapKey] = {
          serverUpdatedAt: finalServerUpdatedAt,
          serverCollectionsUpdatedAt: finalServerColsUpdatedAt,
          collectionIds: storedEditableCols,
          localModifiedMs: floorToWholeSecondsMs(
            getEffectiveModifiedDate(zItem).getTime(),
          ),
          populatedFields: currentPopulated,
          inRoot: rootCol.hasItem(zItem.id),
          isOwnPublication: this._hasOwnPublicationCollection(
            finalServerColIds || [],
          ),
        };

        if (fileErrors > 0) {
          errors += fileErrors;
          failedPushKeys.add(zItem.key);
        } else {
          processedDirtyKeys.add(zItem.key);
        }
      } catch (err) {
        const status = extractHttpStatus(err);

        // 410 Gone (or 404 on PUT): item was deleted/tombstoned on server!
        // Mirror the server deletion locally (trash in Zotero) instead of
        // resurrecting or freezing pushWatermark forever.
        if (status === 410 || (status === 404 && misciteId)) {
          setSuppressDeleteNotifier(true);
          try {
            if (!zItem.deleted) {
              zItem.deleted = true;
              await zItem.saveTx();
            }
          } finally {
            setSuppressDeleteNotifier(false);
          }
          if (mapKey) {
            delete itemKeyMap[mapKey];
            delete noteKeyMap[mapKey];
            delete itemSnapshot[mapKey];
            delete pendingZoteroKeys[mapKey];
          }
          if (restoredItemKeys.delete(normZKey)) {
            restoredKeysChanged = true;
          }
          processedDirtyKeys.add(zItem.key);
          deleted++;
          log(
            `Trashed local item "${zItem.getField("title")}" (${zItem.key})` +
              ` after server HTTP ${status} tombstone`,
          );
          continue;
        }

        // 409 Conflict: server already bound this item to another PC's key.
        if (status === 409) {
          const body = extractHttpErrorBody(err);
          const existingKey = normalizeZoteroKey(
            typeof body?.existing_zotero_item_key === "string"
              ? body.existing_zotero_item_key
              : "",
          );
          const serverData = body?.data as MisciteItem | undefined;
          if (existingKey && existingKey !== normZKey && serverData?.id) {
            const conflictMapKey = `m${serverData.id}`;
            const winner = Zotero.Items.getByLibraryAndKey(
              libraryID,
              existingKey,
            );
            if (winner && !winner.deleted) {
              itemKeyMap[conflictMapKey] = winner.key;
              if (!misciteId) {
                // Duplicate unmapped item matched an existing live winner
                setSuppressDeleteNotifier(true);
                try {
                  zItem.deleted = true;
                  await zItem.saveTx();
                } finally {
                  setSuppressDeleteNotifier(false);
                }
              }
              processedDirtyKeys.add(zItem.key);
              log(
                `Resolved 409 on item "${zItem.getField("title")}":` +
                  ` linked ${conflictMapKey} -> ${winner.key}`,
              );
              continue;
            }
            if (isZoteroSyncConfigured()) {
              pendingZoteroKeys[conflictMapKey] = existingKey;
              processedDirtyKeys.add(zItem.key);
              log(
                `Deferred 409 item ${conflictMapKey} awaiting winner ${existingKey}`,
              );
              continue;
            }
          }
        }

        log(`Failed to push item "${zItem.getField("title")}": ${err}`);
        errors++;
        failedPushKeys.add(zItem.key);
      }
    }

    setKeyMap("itemKeyMap", itemKeyMap);
    setNoteKeyMap(noteKeyMap);
    setItemSyncSnapshot(itemSnapshot);
    setPendingZoteroKeys(pendingZoteroKeys);
    setRetryPushKeys(Array.from(failedPushKeys));
    if (restoredKeysChanged) {
      setRestoredItemKeys(Array.from(restoredItemKeys));
    }

    // Preserve failed dirty keys + any new keys added concurrently during Phase 4
    const currentDirty = getDirtyCollectionItemKeys();
    const survivingDirty = currentDirty.filter(
      (k) => !processedDirtyKeys.has(k) || failedPushKeys.has(k),
    );
    setDirtyCollectionItemKeys(survivingDirty);
    const currentTimes = getDirtyCollectionItemTimes();
    let timesChanged = false;
    for (const k of processedDirtyKeys) {
      if (!failedPushKeys.has(k) && k in currentTimes) {
        delete currentTimes[k];
        timesChanged = true;
      }
    }
    if (timesChanged) {
      setDirtyCollectionItemTimes(currentTimes);
    }

    return { created, updated, deleted, errors, maxUpdatedAt };
  }

  private _firstNonEmptyNoteKey(zItem: Zotero.Item): string | null {
    const noteIds =
      typeof zItem.getNotes === "function" ? zItem.getNotes() : [];
    for (const noteId of noteIds) {
      const note = Zotero.Items.get(noteId);
      if (!note || note.deleted || !note.key) continue;
      const raw =
        typeof note.getNote === "function" ? note.getNote() || "" : "";
      if (noteHtmlToPlainText(raw)) {
        return note.key;
      }
    }
    return null;
  }

  /**
   * Find an existing unclaimed Zotero item across the user's personal library
   * matching a miscite item. Tries DOI (case-insensitive, prefix-normalized),
   * then OpenAlex ID in Extra, then title + 4-digit publication year.
   */
  private async _findExistingItem(
    mi: MisciteItem,
    libraryID: number,
    claimedKeys?: Set<string>,
  ): Promise<Zotero.Item | null> {
    const isClaimed = (key: string): boolean =>
      Boolean(
        claimedKeys &&
        (claimedKeys.has(key) || claimedKeys.has(normalizeZoteroKey(key))),
      );

    // 1. DOI match (case-insensitive substring search + exact normalized verify)
    const bareDoi = normalizeDoi(mi.doi);
    if (bareDoi) {
      try {
        const s = new Zotero.Search();
        s.addCondition("libraryID", "is", String(libraryID));
        s.addCondition("DOI", "contains", bareDoi);
        const ids = await s.search();
        for (const id of ids) {
          const item = Zotero.Items.get(id);
          if (!item || !item.isRegularItem() || item.deleted) continue;
          if (isClaimed(item.key)) continue;
          if (normalizeDoi(item.getField("DOI") as string) === bareDoi) {
            return item;
          }
        }
      } catch (err) {
        log(`DOI search failed for "${bareDoi}": ${err}`);
      }
    }

    // 2. OpenAlex ID match in Extra field
    const oaShort = shortOpenAlexId(mi.openalex_id);
    if (oaShort) {
      try {
        const s = new Zotero.Search();
        s.addCondition("libraryID", "is", String(libraryID));
        s.addCondition("extra", "contains", oaShort);
        const ids = await s.search();
        for (const id of ids) {
          const item = Zotero.Items.get(id);
          if (!item || !item.isRegularItem() || item.deleted) continue;
          if (isClaimed(item.key)) continue;
          const extra = (item.getField("extra") as string) || "";
          const meta = parseExtraMetadata(extra);
          if (shortOpenAlexId(meta.openalexId) === oaShort) {
            log(`Matched by OpenAlex ID ${oaShort} -> ${item.key}`);
            return item;
          }
        }
      } catch (err) {
        log(`OpenAlex search failed for "${oaShort}": ${err}`);
      }
    }

    // 3. Fallback: title + publication year across personal library
    const title = mi.title?.trim();
    if (!title) return null;

    try {
      const s = new Zotero.Search();
      s.addCondition("libraryID", "is", String(libraryID));
      s.addCondition("title", "is", title);
      const ids = await s.search();

      const normalizedTitle = title.toLowerCase();
      for (const id of ids) {
        const item = Zotero.Items.get(id);
        if (!item || !item.isRegularItem() || item.deleted) continue;
        if (isClaimed(item.key)) continue;

        const zTitle = ((item.getField("title") as string) || "")
          .trim()
          .toLowerCase();
        if (zTitle !== normalizedTitle) continue;

        if (mi.publication_year != null) {
          const zDate = (item.getField("date") as string) || "";
          const zYear = extractYear(zDate);
          if (zYear === null || zYear !== mi.publication_year) continue;
        }

        log(
          `Matched by title+year: "${title}"` +
            ` (${mi.publication_year ?? "?"}) -> ${item.key}`,
        );
        return item;
      }
    } catch (err) {
      log(`Title+year search failed for "${title}": ${err}`);
    }

    return null;
  }

  private async _createZoteroItem(
    mi: MisciteItem,
    libraryID: number,
    noteKeyMap: Record<string, string>,
  ): Promise<Zotero.Item | null> {
    const data = misciteToZoteroData(mi);
    const itemType = (data.itemType as string) || "journalArticle";
    const item = new Zotero.Item(
      itemType as ConstructorParameters<typeof Zotero.Item>[0],
    );
    (item as unknown as Record<string, unknown>).libraryID = libraryID;

    for (const [field, value] of Object.entries(data)) {
      if (field === "itemType" || field === "creators") continue;
      if (value === undefined || value === null || value === "") continue;
      try {
        item.setField(field, value as string);
      } catch {
        // Field may not be valid for this item type
      }
    }

    if (Array.isArray(data.creators) && data.creators.length > 0) {
      item.setCreators(
        data.creators as Parameters<Zotero.Item["setCreators"]>[0],
      );
    }

    await item.saveTx();
    log(`Created Zotero item: "${mi.title}" -> ${item.key}`);

    // Add item to the root miscite collection
    const rootColId = await getRootCollectionID();
    if (rootColId) {
      const rootCol = Zotero.Collections.get(rootColId);
      if (rootCol && !rootCol.hasItem(item.id)) {
        await this._addItemsToCollection(rootCol, [item.id]);
      }
    }

    // Create tracked child note if miscite item has notes
    await this._syncItemNote(mi, item, libraryID, noteKeyMap, {
      allowClear: false,
    });

    return item;
  }

  private async _updateZoteroItem(
    zItem: Zotero.Item,
    mi: MisciteItem,
    libraryID: number,
    noteKeyMap: Record<string, string>,
    forceSave = false,
    prevPopulatedFields?: string[],
  ): Promise<boolean> {
    const data = misciteToZoteroData(mi);
    const prevSet = new Set(prevPopulatedFields ?? []);
    let fieldsChanged = false;

    for (const [field, value] of Object.entries(data)) {
      if (field === "itemType" || field === "creators") continue;

      if (field === "extra" && value) {
        const existing = (zItem.getField("extra") as string) || "";
        const merged = this._mergeExtraField(existing, value as string);
        if (merged !== existing) {
          try {
            zItem.setField("extra", merged);
            fieldsChanged = true;
          } catch {
            // Field may not be valid
          }
        }
        continue;
      }

      if (value === undefined || value === null || value === "") {
        // Mirror explicit server clears ONLY for fields that were previously
        // synced as populated (keeps sparse/first-link pulls non-destructive!).
        const clearableKey =
          field === "DOI"
            ? "doi"
            : field === "abstractNote"
              ? "abstract"
              : field === "date"
                ? "publication_year"
                : (VENUE_FIELDS as readonly string[]).includes(field)
                  ? "source_display_name"
                  : "";
        if (clearableKey && prevSet.has(clearableKey)) {
          try {
            const currentVal = ((zItem.getField(field) as string) || "").trim();
            if (currentVal) {
              zItem.setField(field, "");
              fieldsChanged = true;
            }
          } catch {
            // Field not valid for this item type
          }
        }
        continue;
      }

      // Preserve a more precise Zotero date (e.g. "2024-05-15" or "May 2024")
      // when its 4-digit year already matches the server's publication_year.
      if (field === "date" && mi.publication_year != null) {
        const existingDate = ((zItem.getField("date") as string) || "").trim();
        if (
          existingDate.length > String(mi.publication_year).length &&
          extractYear(existingDate) === mi.publication_year
        ) {
          continue;
        }
      }

      try {
        const currentVal = (zItem.getField(field) as string) || "";
        if (currentVal !== String(value)) {
          zItem.setField(field, value as string);
          fieldsChanged = true;
        }
      } catch {
        // Field may not be valid for this item type
      }
    }

    if (Array.isArray(data.creators) && data.creators.length > 0) {
      const incomingCreators = data.creators as Array<{
        creatorType?: string;
        firstName?: string;
        lastName?: string;
      }>;
      const existingCreators = zItem.getCreatorsJSON() as Array<{
        creatorType?: string;
        firstName?: string;
        lastName?: string;
        name?: string;
      }>;
      const normalizeList = (
        list: Array<{
          creatorType?: string;
          firstName?: string;
          lastName?: string;
          name?: string;
        }>,
      ) =>
        list.map((c) =>
          `${c.creatorType || "author"}|${c.firstName || ""}|${c.lastName || c.name || ""}`.trim(),
        );
      const sameCreators =
        existingCreators.length === incomingCreators.length &&
        normalizeList(existingCreators).every(
          (val, idx) => val === normalizeList(incomingCreators)[idx],
        );
      if (!sameCreators) {
        zItem.setCreators(
          data.creators as Parameters<Zotero.Item["setCreators"]>[0],
        );
        fieldsChanged = true;
      }
    } else if (prevSet.has("authors")) {
      const existingCreators = zItem.getCreatorsJSON();
      if (existingCreators.length > 0) {
        zItem.setCreators([]);
        fieldsChanged = true;
      }
    }

    if (fieldsChanged || forceSave) {
      await zItem.saveTx({ skipDateModifiedUpdate: true });
      log(`Updated Zotero item: "${mi.title}"`);
    }

    // Two-way notes sync on update, INCLUDING explicit clear when server
    // `notes` is empty/null on an updated item.
    const noteChanged = await this._syncItemNote(
      mi,
      zItem,
      libraryID,
      noteKeyMap,
      { allowClear: true },
    );

    return fieldsChanged || forceSave || noteChanged;
  }

  /**
   * Sync `mi.notes` to a tracked Zotero child note (HTML <-> plain-text).
   */
  private async _syncItemNote(
    mi: MisciteItem,
    zItem: Zotero.Item,
    libraryID: number,
    noteKeyMap: Record<string, string>,
    options: { allowClear: boolean },
  ): Promise<boolean> {
    const mapKey = `m${mi.id}`;
    const incomingPlain = (mi.notes || "").trim();
    const trackedKey = noteKeyMap[mapKey];
    let trackedNote = trackedKey
      ? Zotero.Items.getByLibraryAndKey(libraryID, trackedKey)
      : undefined;
    if (trackedNote && trackedNote.deleted) {
      trackedNote = undefined;
      delete noteKeyMap[mapKey];
    }

    if (incomingPlain) {
      if (trackedNote) {
        const currentPlain = noteHtmlToPlainText(
          typeof trackedNote.getNote === "function"
            ? trackedNote.getNote()
            : "",
        );
        if (currentPlain === incomingPlain) {
          return false;
        }
        trackedNote.setNote(plainTextToNoteHtml(incomingPlain));
        await trackedNote.saveTx({ skipDateModifiedUpdate: true });
        return true;
      }

      // Check for an existing non-deleted child note with matching plain text
      const noteIds =
        typeof zItem.getNotes === "function" ? zItem.getNotes() : [];
      for (const noteId of noteIds) {
        const existingNote = Zotero.Items.get(noteId);
        if (!existingNote || existingNote.deleted || !existingNote.key) {
          continue;
        }
        const existingPlain = noteHtmlToPlainText(
          typeof existingNote.getNote === "function"
            ? existingNote.getNote()
            : "",
        );
        if (existingPlain === incomingPlain) {
          noteKeyMap[mapKey] = existingNote.key;
          return false;
        }
      }

      const note = new Zotero.Item("note");
      (note as unknown as Record<string, unknown>).libraryID = libraryID;
      note.parentKey = zItem.key;
      note.setNote(plainTextToNoteHtml(incomingPlain));
      await note.saveTx({ skipDateModifiedUpdate: true });
      if (
        Array.isArray((zItem as unknown as { notes?: number[] }).notes) &&
        !(zItem as unknown as { notes: number[] }).notes.includes(note.id)
      ) {
        (zItem as unknown as { notes: number[] }).notes.push(note.id);
      }
      noteKeyMap[mapKey] = note.key;
      return true;
    }

    if (options.allowClear) {
      if (trackedNote) {
        setSuppressDeleteNotifier(true);
        try {
          await Zotero.Items.trashTx(trackedNote.id);
        } finally {
          setSuppressDeleteNotifier(false);
        }
        delete noteKeyMap[mapKey];
        log(`Cleared synced note ${trackedNote.key} for item ${mapKey}`);
        return true;
      }
      if (trackedKey) {
        delete noteKeyMap[mapKey];
      }
    }
    return false;
  }

  /**
   * Merge managed OpenAlex ID + citation metrics into existing Extra field
   * content, preserving any user-added lines.
   */
  private _mergeExtraField(existing: string, incoming: string): string {
    const userLines = existing.split("\n").filter((line) => {
      const t = line.trim();
      if (!t) return false;
      if (/^OpenAlex(?:\s+ID)?:/i.test(t)) return false;
      if (/^\d+\s+citations\s+\(OpenAlex/i.test(t)) return false;
      if (/^FWCI:/i.test(t)) return false;
      return true;
    });

    const managedLines = incoming.split("\n").filter((line) => line.trim());
    return [...managedLines, ...userLines].join("\n");
  }

  /**
   * Sync server collection memberships onto a local Zotero item.
   * When `applyEditable` is false, user-editable collections are preserved
   * untouched while server-locked `Own publications` is still synced cleanly.
   */
  private async _syncItemCollections(
    mi: MisciteItem,
    zoteroKey: string,
    libraryID: number,
    options: { applyEditable?: boolean } = {},
  ): Promise<void> {
    const applyEditable = options.applyEditable ?? true;
    const zItem = Zotero.Items.getByLibraryAndKey(libraryID, zoteroKey);
    if (!zItem) return;

    const collectionKeyMap = getKeyMap("collectionKeyMap");
    const collectionMetaMap = getCollectionMetaMap();
    const managedIds = this._getManagedCollectionIds(libraryID);
    const reverseColMap = this._getReverseCollectionMap(libraryID);
    const rootColId = await getRootCollectionID();

    const isLockedCollectionId = (localColId: number): boolean => {
      const mk = reverseColMap.get(localColId);
      if (!mk) return false;
      const meta = collectionMetaMap[mk];
      if (meta) return meta.is_membership_locked || meta.is_default;
      const col = Zotero.Collections.get(localColId);
      const lower = (col ? col.name || "" : "").trim().toLowerCase();
      return lower === "own publications" || lower === "unfiled";
    };

    const isOwnPubCollectionId = (localColId: number): boolean => {
      const mk = reverseColMap.get(localColId);
      const meta = mk ? collectionMetaMap[mk] : undefined;
      if (meta) {
        return (
          meta.is_system &&
          meta.name.trim().toLowerCase() === "own publications"
        );
      }
      const col = Zotero.Collections.get(localColId);
      return (
        (col ? col.name || "" : "").trim().toLowerCase() === "own publications"
      );
    };

    const pendingZoteroColKeys = getPendingZoteroColKeys();
    const desiredColIds = new Set<number>();
    let hasPendingServerCol = false;
    if (mi.collection_ids && mi.collection_ids.length > 0) {
      for (const mcId of mi.collection_ids) {
        if (pendingZoteroColKeys[`m${mcId}`]) {
          hasPendingServerCol = true;
          continue;
        }
        const col = this._resolveMappedCollection(
          libraryID,
          collectionKeyMap[`m${mcId}`],
        );
        if (!col || (col as any).deleted) {
          log(`No live local collection mapped for miscite collection ${mcId}`);
          continue;
        }
        desiredColIds.add(col.id);
      }
    }

    if (applyEditable && desiredColIds.size === 0 && !hasPendingServerCol) {
      const unfiledId = await this._getUnfiledCollectionId(libraryID);
      if (unfiledId) desiredColIds.add(unfiledId);
      log(
        `Item ${zoteroKey}: no server collections resolved, ` +
          `fallback to Unfiled (${unfiledId})`,
      );
    }

    const currentColIds: number[] = zItem.getCollections();
    const currentSet = new Set(currentColIds);
    let changed = false;

    if (applyEditable) {
      for (const colId of currentColIds) {
        if (colId === rootColId) continue;
        if (!managedIds.has(colId)) continue;
        if (desiredColIds.has(colId)) continue;
        zItem.removeFromCollection(colId);
        changed = true;
      }

      for (const colId of desiredColIds) {
        if (!currentSet.has(colId)) {
          zItem.addToCollection(colId);
          changed = true;
          log(`Added item ${zoteroKey} to collection ${colId}`);
        }
      }
    } else {
      // Preserve local editable collections untouched; ONLY reconcile
      // server-locked `Own publications` membership!
      for (const colId of currentColIds) {
        if (isOwnPubCollectionId(colId) && !desiredColIds.has(colId)) {
          zItem.removeFromCollection(colId);
          changed = true;
        }
      }
      for (const colId of desiredColIds) {
        if (
          isLockedCollectionId(colId) &&
          isOwnPubCollectionId(colId) &&
          !currentSet.has(colId)
        ) {
          zItem.addToCollection(colId);
          changed = true;
        }
      }
    }

    if (changed) {
      setSuppressDeleteNotifier(true);
      try {
        await zItem.saveTx({ skipDateModifiedUpdate: true });
      } finally {
        setSuppressDeleteNotifier(false);
      }
    }
  }

  private _getManagedCollectionIds(libraryID: number): Set<number> {
    if (this._managedColIds) return this._managedColIds;
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    const ids = new Set<number>();
    for (const v of Object.values(collectionKeyMap)) {
      const col = this._resolveMappedCollection(libraryID, v);
      if (col && !(col as any).deleted) {
        ids.add(col.id);
      }
    }
    this._managedColIds = ids;
    return this._managedColIds;
  }

  private async _getUnfiledCollectionId(
    libraryID: number,
  ): Promise<number | null> {
    if (this._unfiledColId !== null) {
      const cached = Zotero.Collections.get(this._unfiledColId);
      if (cached && !(cached as any).deleted) return this._unfiledColId;
      this._unfiledColId = null;
    }

    const collectionKeyMap = getKeyMap("collectionKeyMap");
    for (const v of Object.values(collectionKeyMap)) {
      const col = this._resolveMappedCollection(libraryID, v);
      if (
        col &&
        !(col as any).deleted &&
        normalizeCollectionSegment(col.name) === "unfiled"
      ) {
        this._unfiledColId = col.id;
        return this._unfiledColId;
      }
    }

    const rootColId = await getRootCollectionID();
    const rootCol = rootColId ? Zotero.Collections.get(rootColId) : null;
    if (rootCol) {
      const id = await this._ensureChildCollection(
        libraryID,
        "Unfiled",
        rootCol.key,
        rootCol.key,
      );
      this._unfiledColId = id;
      return id;
    }

    return null;
  }

  private _getReverseCollectionMap(libraryID: number): Map<number, string> {
    if (this._reverseColMap) return this._reverseColMap;
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    this._reverseColMap = new Map<number, string>();
    for (const [mk, v] of Object.entries(collectionKeyMap)) {
      const col = this._resolveMappedCollection(libraryID, v);
      if (col && !(col as any).deleted) {
        this._reverseColMap.set(col.id, mk);
      }
    }
    return this._reverseColMap;
  }

  /**
   * Compute sorted editable miscite collection IDs for a Zotero item:
   * - Walks up unmapped subcollections (e.g. `Readlist / To Skim`) to their
   *   nearest mapped ancestor (`Readlist`) so items still sync cleanly.
   * - Excludes membership-locked collections (`Own publications`, `Unfiled`),
   *   which are server-authoritative.
   */
  private _getItemMisciteCollectionIds(
    zItem: Zotero.Item,
    rootColId: number,
    rootColKey: string,
    libraryID: number,
  ): number[] {
    const reverseMap = this._getReverseCollectionMap(libraryID);
    const metaMap = getCollectionMetaMap();
    const result: number[] = [];
    const seen = new Set<number>();

    const isLocked = (
      mk: string,
      col: Zotero.Collection | false | undefined,
    ): boolean => {
      const meta = metaMap[mk];
      if (meta) {
        return meta.is_membership_locked || meta.is_default;
      }
      const lower = (col ? col.name || "" : "").trim().toLowerCase();
      return lower === "own publications" || lower === "unfiled";
    };

    for (const colId of zItem.getCollections()) {
      if (colId === rootColId) continue;

      let currentCol: Zotero.Collection | false | undefined =
        Zotero.Collections.get(colId);
      const visited = new Set<number>();
      let resolvedMk: string | undefined;

      while (currentCol && !visited.has(currentCol.id)) {
        visited.add(currentCol.id);
        const mk = reverseMap.get(currentCol.id);
        if (mk) {
          resolvedMk = mk;
          break;
        }
        if (!currentCol.parentKey || currentCol.parentKey === rootColKey) {
          break;
        }
        currentCol = Zotero.Collections.getByLibraryAndKey(
          libraryID,
          currentCol.parentKey,
        );
      }

      if (!resolvedMk) continue;
      if (isLocked(resolvedMk, currentCol)) continue;

      const numericId = parseInt(resolvedMk.slice(1), 10);
      if (!isNaN(numericId) && !seen.has(numericId)) {
        seen.add(numericId);
        result.push(numericId);
      }
    }
    return sortUniqueNumbers(result);
  }
}
