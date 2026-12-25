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
 *   Phase 5: Set server lastSyncTime to the start of the pull and floor client
 *            pushWatermark to whole seconds matching Zotero SQLite precision.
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
  SYNCED_FIELDS,
  MAX_NOTES_LENGTH,
  UNTITLED,
  comparableFields,
  containsLines,
  detailsFingerprint,
  fieldFingerprints,
  findSyncedNotes,
  fingerprint,
  hasDetails,
  isFormattedNote,
  isPartOfNote,
  joinNotes,
  keepBlankLines,
  locateNoteEdit,
  mergeAuthorNames,
  misciteToZoteroData,
  normalizeDoi,
  noteHtmlToPlainText,
  patchNoteHtml,
  plainTextToNoteHtml,
  readDetails,
  readField,
  readNotes,
  readVenue,
  shortOpenAlexId,
  writeVenue,
  zoteroToMisciteData,
  type SyncedField,
  type ZoteroCreator,
} from "./field-mapper";
import {
  hasSameFields,
  listChanges,
  planPull,
  pulledLocalFields,
  readFormer,
  withUnanswered,
  type PullPlan,
} from "./item-record";
import { isSameWork } from "./same-work";
import {
  addItemsToCollection,
  findSyncedRoot,
  getLibraryID,
  getRootCollectionID,
} from "./library";
import {
  hasSyncableUnmappedAttachment,
  pullFiles,
  pushFiles,
  type PullFilesResult,
} from "./file-sync";
import {
  clearSyncState,
  flushSyncState,
  getAccountId,
  getArrivedCollectionIds,
  getCollectionMetaMap,
  getCollectionSyncSnapshot,
  getDeferredConflictKeys,
  getDeleteQueue,
  getDirtyCollectionItemKeys,
  getDirtyCollectionItemTimes,
  getFileEntryItemId,
  getFileEntryKeys,
  getFileKeyMap,
  getHeldDeletes,
  getItemSyncSnapshot,
  getKeyMap,
  getLastSyncTime,
  getPendingZoteroColKeys,
  getPendingZoteroKeys,
  getPushWatermark,
  getRemovedItemKeys,
  getRestoredCollectionKeys,
  getRestoredItemKeys,
  getRetryPullIds,
  getRetryPushKeys,
  getRootCollectionKey,
  getSkippedFileHashes,
  getUnansweredItems,
  initSyncState,
  isSyncOpen,
  normalizeZoteroKey,
  registerCollectionIdKey,
  setAccountId,
  setArrivedCollectionIds,
  setCollectionMetaMap,
  setCollectionSyncSnapshot,
  setDeferredConflictKeys,
  setDeleteQueue,
  setDirtyCollectionItemKeys,
  setDirtyCollectionItemTimes,
  setFileKeyMap,
  setHeldDeletes,
  setItemSyncSnapshot,
  setKeyMap,
  setLastSyncTime,
  setPendingZoteroColKeys,
  setPendingZoteroKeys,
  setPushWatermark,
  setRemovedItemKeys,
  setRestoredCollectionKeys,
  setRestoredItemKeys,
  setRetryPullIds,
  setRetryPushKeys,
  setRootCollectionKey,
  setSuppressDeleteNotifier,
  setSyncOpen,
  setUnansweredItems,
  withFileEntryKeys,
  type CollectionMeta,
  type CollectionMetaMap,
  type CollectionSyncSnapshotMap,
  type DeleteQueueEntry,
  type FileKeyMap,
  type HeldDeletes,
  type ItemSyncSnapshotEntry,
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

/** Zotero field -> synced miscite field; authors, venue and notes are extra. */
const SYNCED_ZOTERO_FIELDS: Record<string, SyncedField> = {
  title: "title",
  DOI: "doi",
  date: "publication_year",
  abstractNote: "abstract",
};

/**
 * Removing this many references from miscite in one sync needs the user's
 * word: it cannot be undone there, and a damaged or half-downloaded Zotero
 * database looks exactly like a big clean-up.
 */
const MASS_DELETE_MIN = 20;
/** A small library needs it sooner: from this many on, when half is gone. */
const MASS_DELETE_MIN_OF_HALF = 5;

/**
 * How long a computer leaves it to another one, which has linked a reference or
 * a folder before, to say what a difference between Zotero and miscite means.
 */
const WAIT_FOR_OTHER_MS = 24 * 60 * 60 * 1000;

/**
 * How far a pull looks back behind the last one: the website may date an edit
 * just before a pull reads the list of references, and save it just after. What
 * the last pull did read is recognized by its record.
 */
const LATE_SAVE_MS = 10_000;

const isLargeDelete =
  (total: number) =>
  (count: number): boolean =>
    count >= MASS_DELETE_MIN ||
    (count >= MASS_DELETE_MIN_OF_HALF && count * 2 >= total);

export type DeletedKind = "item" | "file";

export interface SyncResult {
  created: number;
  updated: number;
  deleted: number;
  errors: number;
  /** Deletes left undone until the user confirms them. */
  heldDeletes: number;
  /** References of another computer that Zotero Sync has not delivered yet. */
  awaitedItems: number;
  /** Deletes, here or on miscite, that wait until Zotero Sync has run. */
  awaitedDeletes: number;
  /** Titles of references that are in Zotero twice, but once on miscite. */
  duplicateTitles: string[];
  /** Titles of the references that the errors are about. */
  failedTitles: string[];
}

/** Questions only the user can answer. A background sync has nobody to ask. */
export interface SyncPrompts {
  confirmDeletes(
    count: number,
    kind: DeletedKind,
    /** The website has notes or files of them that Zotero never got. */
    hasUnseen: boolean,
  ): Promise<"delete" | "keep" | "later">;
  confirmAccountChange(email: string): Promise<boolean>;
}

export type SyncPauseReason =
  | "root-trashed"
  | "root-missing"
  | "zotero-sync-first"
  | "account-changed";

/** Nothing was synced, on purpose: going on could destroy references. */
export class SyncPausedError extends Error {
  constructor(readonly reason: SyncPauseReason) {
    super(`Sync paused: ${reason}`);
    this.name = "SyncPausedError";
  }
}

export interface SyncOptions {
  /** Present when the user started this sync and can answer. */
  prompts?: SyncPrompts;
  /**
   * Perform a safe Full Re-sync: flush pending local deletes/edits, pull the
   * full server catalog with `include_deleted=true`, and preserve keymaps and
   * 3-way snapshots so no local edits or deletes are lost.
   */
  fullResync?: boolean;
  /** Called with the number of references handled so far. */
  onProgress?: (count: number) => void;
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

/** So soon after it was added, a tag or folder was chosen while saving it. */
const SAVING_MS = 60_000;

/** When the user last edited a reference (ms); null if never since it was added. */
function getEditTime(zItem: Zotero.Item): number | null {
  const added = parseZoteroUtcDate(zItem.dateAdded).getTime();
  const modified = parseZoteroUtcDate(zItem.dateModified).getTime();
  return modified - added < SAVING_MS ? null : modified;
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

export function isZoteroSyncRunning(): boolean {
  try {
    const { Sync } = Zotero as unknown as {
      Sync?: { Runner?: { syncInProgress?: boolean } };
    };
    return Boolean(Sync?.Runner?.syncInProgress);
  } catch {
    return false;
  }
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

/** The segments of a path without case and extra blanks, to compare with. */
function toPathKey(segments: string[]): string {
  return segments
    .map(normalizeCollectionSegment)
    .join(COLLECTION_PATH_SEPARATOR);
}

/** Whether `path` is `outer` or leads to a folder in it. */
function isPathWithin(path: string, outer: string): boolean {
  return path === outer || path.startsWith(outer + COLLECTION_PATH_SEPARATOR);
}

function isFolderInside(
  inner: Zotero.Collection,
  outer: Zotero.Collection,
): boolean {
  return outer
    .getDescendents(false, "collection")
    .some(({ id }) => id === inner.id);
}

/** Whether a folder got another name or place on miscite after it was added. */
function isEditedFolder({
  created_at: createdAt,
  updated_at: updatedAt,
}: MisciteCollection): boolean {
  // miscite sets both one after the other when it adds a folder
  const [created, updated] = [createdAt, updatedAt].map((date) =>
    parseZoteroUtcDate(date).getTime(),
  );
  return updated - created > 1000;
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

/**
 * What the user edits in an item: its fields and its notes. Attachments are
 * synced on their own, and only to open one may touch it.
 */
function listContentParts(zItem: Zotero.Item): Zotero.Item[] {
  const notes = typeof zItem.getNotes === "function" ? zItem.getNotes() : [];
  return [
    zItem,
    ...notes
      .map((id) => Zotero.Items.get(id))
      .filter((note) => note && !note.deleted),
  ];
}

/** The date of the last edit of the item and of each of its notes, by key. */
function listEditDates(zItem: Zotero.Item): Map<string, string> {
  return new Map(
    listContentParts(zItem).map((part) => [part.key, part.dateModified]),
  );
}

/**
 * Changes with every edit of the content, whatever the clock says. When Zotero
 * Sync merges the edits of two computers, the date may stay; its own number of
 * the version does not.
 */
function getLocalVersion(zItem: Zotero.Item): string {
  const parts = listContentParts(zItem).map((part) =>
    [part.key, part.dateModified, part.version].join(" "),
  );
  return fingerprint(parts.sort().join("\n"));
}

/**
 * `getLocalVersion` to compare with at the next sync, or "" to look again: the
 * dates have whole seconds, and the user may be typing just now.
 */
function getSettledVersion(zItem: Zotero.Item): string {
  const thisSecond = floorToWholeSecondsMs(Date.now());
  const isBeingEdited = listContentParts(zItem).some(
    (part) => parseZoteroUtcDate(part.dateModified).getTime() >= thisSecond,
  );
  return isBeingEdited ? "" : getLocalVersion(zItem);
}

/** Whether the user edited the item or its notes since the last sync. */
function hasLocalEdit(
  zItem: Zotero.Item,
  snap: ItemSyncSnapshotEntry,
): boolean {
  if (snap.localVersion !== undefined) {
    return !snap.localVersion || snap.localVersion !== getLocalVersion(zItem);
  }
  // Written by version 0.3.3. The date does not show that the notes are gone
  const date = getEffectiveModifiedDate(zItem);
  return (
    floorToWholeSecondsMs(date.getTime()) > (snap.localModifiedMs ?? 0) ||
    (Boolean(snap.localFields.notes) && readNotes(zItem).length === 0)
  );
}

/** The Zotero key that miscite says it has instead of the one it was sent. */
function readOtherKey(err: unknown): string {
  if (extractHttpStatus(err) !== 409) return "";
  const key = extractHttpErrorBody(err)?.existing_zotero_item_key;
  return typeof key === "string" ? normalizeZoteroKey(key) : "";
}

/** As `readOtherKey`, for a folder. */
function readOtherFolderKey(err: unknown): string {
  if (extractHttpStatus(err) !== 409) return "";
  const key = extractHttpErrorBody(err)?.existing_zotero_collection_key;
  return typeof key === "string" ? normalizeZoteroKey(key) : "";
}

/** A Zotero note and its new HTML, or null to move it to the Trash. */
type NoteWrite = [Zotero.Item, string | null];
const toTrash = (note: Zotero.Item): NoteWrite => [note, null];

export class SyncEngine {
  // Per-sync-cycle caches (cleared at start of each sync)
  private _managedColIds: Set<number> | null = null;
  private _unfiledColId: number | null = null;
  private _reverseColMap: Map<number, string> | null = null;
  private _knownWorkTypes: Map<number, string> = new Map();
  private readonly _startedAt = new Date();
  /** Leave items and folders with a known key to Zotero Sync to deliver. */
  private _awaitZoteroSync = false;
  /** Server items to file in Zotero again from the server's folders. */
  private _refileItemIds: Set<number> = new Set();
  /** `m<id>` of server folders to create again: their old key is gone. */
  private _recreateColKeys: Set<string> = new Set();
  /** Folders that miscite does not take, because of their name. */
  private _rejectedColIds: Set<number> = new Set();
  /** `m<id>` of removed items whose delete waits or failed. */
  private _leaveAloneKeys: Set<string> = new Set();
  /** Changed server items whose Zotero item is in the Trash or not here. */
  private _skippedPullIds: Set<number> = new Set();
  private _failedTitles: Set<string> = new Set();
  /** Titles of references that are in Zotero twice and stay so. */
  private _duplicateTitles: string[] = [];
  /** When the last complete pull started, by the server's clock. */
  private _lastPull = "";
  private _isFullResync = false;
  /** Zotero was closed in the last sync: not all it linked is on record. */
  private _wasCutOff = false;
  /** How far the computer's clock is ahead of the server's. */
  private _clockLeadMs = 0;
  /** `deleted_at` of server deletes that Zotero Sync may know better. */
  private _awaitedDeletes: string[] = [];
  /** `deleted_at` of server deletes that no pull has named yet. */
  private _unseenDeletes: string[] = [];
  /** How many deletes here wait until Zotero Sync has told other computers. */
  private _unsentDeletes = 0;
  private _handledItems = 0;
  private _onProgress: SyncOptions["onProgress"];

  private _countHandledItem(): void {
    this._onProgress?.(++this._handledItems);
  }

  async sync(
    apiOverride?: MisciteApiClient,
    options: SyncOptions = {},
  ): Promise<SyncResult> {
    // Ensure external JSON sync-state file is initialized (and migrated from
    // legacy Zotero.Prefs if needed) before reading any maps or watermarks.
    await initSyncState();

    // Reset per-cycle caches
    this._managedColIds = null;
    this._unfiledColId = null;
    this._reverseColMap = null;
    this._knownWorkTypes = new Map();
    this._awaitZoteroSync =
      isZoteroSyncConfigured() || this._mayZoteroSyncDeliver();
    this._refileItemIds = new Set();
    this._recreateColKeys = new Set();
    this._rejectedColIds = new Set();
    this._leaveAloneKeys = new Set();
    this._skippedPullIds = new Set();
    this._failedTitles = new Set();
    this._duplicateTitles = [];
    this._isFullResync = Boolean(options.fullResync);
    this._wasCutOff = isSyncOpen();
    this._clockLeadMs = 0;
    this._awaitedDeletes = [];
    this._unseenDeletes = [];
    this._handledItems = 0;
    this._onProgress = options.onProgress;
    const api = apiOverride ?? new MisciteApiClient();

    // Verify connection first
    log("Testing API connection...");
    const me = await api.testConnection();
    log(`Authenticated as: ${me.email}`);
    await this._checkAccountAndRoot(me, options);

    const libraryID = await getLibraryID();
    log(`Using library ID: ${libraryID}`);
    const rootCol = Zotero.Collections.get(await getRootCollectionID());
    if (rootCol) setRootCollectionKey(rootCol.key);

    // Upgrade any legacy numeric collectionKeyMap entries to stable Zotero keys
    // and populate the in-memory collectionID -> key cache for delete events.
    this._migrateCollectionKeyMap(libraryID);

    this._lastPull = getLastSyncTime();
    const lastSync = options.fullResync ? "" : this._lastPull;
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
      heldDeletes: 0,
      awaitedItems: 0,
      awaitedDeletes: 0,
      duplicateTitles: [],
      failedTitles: [],
    };

    try {
      // Phase 1: Reconcile & process local deletes FIRST so deleted, trashed,
      // merged, or Zotero-Synced-deleted items/collections are never resurrected
      // by Phase 2/3 pull.
      log("Phase 1: Reconciling & processing local deletes...");
      const deleteResult = await this._reconcileAndProcessDeletes(
        api,
        libraryID,
        lastSync,
        options.prompts,
      );
      result.deleted += deleteResult.deleted;
      result.errors += deleteResult.errors;
      result.heldDeletes = Object.values(getHeldDeletes()).filter(
        (answer) => answer === "later",
      ).length;
      log(
        `Deletes: ${deleteResult.deleted} deleted` +
          `, ${deleteResult.errors} errors`,
      );

      // Phase 2a: Pull collections (with tombstones) & self-heal duplicate
      // sibling collections/subtrees under miscite.review.
      log("Phase 2: Pulling & deduplicating collections...");
      const pullCollectionsResult = await this._pullCollections(api, libraryID);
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
        this._lacksBaselines(libraryID) ? "" : lastSync,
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
        pullResult.failedPullKeys,
      );
      result.created += pushResult.created;
      result.updated += pushResult.updated;
      result.errors += pushResult.errors;
      log(
        `Push: ${pushResult.created} created, ${pushResult.updated} updated` +
          `, ${pushResult.errors} errors`,
      );

      // Phase 5: Persist server lastSyncTime ONLY when pull completed cleanly.
      // It is the time when the pull started, not that of our own later writes:
      // the website may have changed something in between. What this sync wrote
      // is listed once more, and recognized by its snapshot.
      const pullErrors = pullCollectionsResult.errors + pullResult.errors;
      const pushErrors =
        deleteResult.errors + pushCollectionsResult.errors + pushResult.errors;
      setSyncOpen(false);
      if (pullResult.serverTime && pullErrors === 0) {
        // Deletes that wait, or that only Phase 4 met, have to be named again.
        const earliestOpen = Math.min(
          ...[...this._awaitedDeletes, ...this._unseenDeletes].map((at) =>
            parseZoteroUtcDate(at).getTime(),
          ),
        );
        setLastSyncTime(
          earliestOpen < parseZoteroUtcDate(pullResult.serverTime).getTime()
            ? new Date(earliestOpen - 1).toISOString()
            : pullResult.serverTime,
        );
        // What miscite has is back, and what it lost stays in the Trash.
        const syncedKeys = new Set(Object.values(getKeyMap("itemKeyMap")));
        setRestoredItemKeys(
          getRestoredItemKeys().filter((key) => {
            const zItem = Zotero.Items.getByLibraryAndKey(libraryID, key);
            return zItem && !zItem.deleted && !syncedKeys.has(key);
          }),
        );
      } else if (pullErrors > 0) {
        log(
          `WARNING: Holding back lastSyncTime watermark due to ${pullErrors}` +
            ` pull error(s); failed items will be retried on next sync`,
        );
      }

      // Persist client-local pushWatermark ONLY when push collections,
      // push items, and local deletes completed cleanly.
      if (pushErrors === 0) {
        setPushWatermark(new Date(pushStartFloorMs).toISOString());
      } else {
        log(
          `WARNING: Holding back pushWatermark due to ${pushErrors}` +
            ` push/delete error(s); failed items will be retried on next sync`,
        );
      }

      // When the connection or the token was lost on the way, say so instead of
      // counting every reference that could not be reached any more.
      if (result.errors > 0) await api.testConnection();
      result.failedTitles = Array.from(this._failedTitles);
      result.awaitedItems = Object.keys(getPendingZoteroKeys()).length;
      result.awaitedDeletes = this._awaitedDeletes.length + this._unsentDeletes;
      result.duplicateTitles = this._duplicateTitles;
      this._tidyState(libraryID);
    } catch (err) {
      result.errors++;
      throw err;
    } finally {
      await flushSyncState();
    }

    return result;
  }

  /** Forget answers that were carried out, and removals that were undone. */
  private _tidyState(libraryID: number): void {
    const itemKeyMap = getKeyMap("itemKeyMap");
    const syncedKeys = new Set(Object.values(itemKeyMap).map(String));
    setRemovedItemKeys(
      getRemovedItemKeys().filter((key) => !syncedKeys.has(key)),
    );
    const fileKeyMap = getFileKeyMap();
    const rootKey = getRootCollectionKey();
    const root = Zotero.Collections.getByLibraryAndKey(libraryID, rootKey);
    const isStillGone = (id: string): boolean => {
      const [type, mapKey] = id.split(":");
      if (type === "file") {
        return getFileEntryKeys(fileKeyMap[mapKey]).some((key) => {
          const att = Zotero.Items.getByLibraryAndKey(libraryID, key);
          return !att || att.deleted;
        });
      }
      const key = itemKeyMap[mapKey];
      const zItem =
        key && Zotero.Items.getByLibraryAndKey(libraryID, String(key));
      return Boolean(
        key &&
        root &&
        (!zItem ||
          zItem.deleted ||
          !this._isItemInMisciteSubtree(zItem, root.id, rootKey, libraryID)),
      );
    };
    setHeldDeletes(
      Object.fromEntries(
        Object.entries(getHeldDeletes()).filter(
          ([id, answer]) => answer !== "keep" || isStillGone(id),
        ),
      ),
    );
  }

  /**
   * State files of older versions do not know what each field was at the last
   * sync. The first pull then lists everything once to note it; without it, an
   * edit in Zotero and one on the website of the same reference would collide.
   */
  private _lacksBaselines(libraryID: number): boolean {
    const snapshot = getItemSyncSnapshot();
    const isFetchedAnyway = new Set(getRetryPullIds().map((id) => `m${id}`));
    return Object.entries(getKeyMap("itemKeyMap")).some(([mapKey, key]) => {
      if (
        snapshot[mapKey]?.serverFields ||
        isFetchedAnyway.has(mapKey) ||
        this._leaveAloneKeys.has(mapKey)
      ) {
        return false;
      }
      const zItem = Zotero.Items.getByLibraryAndKey(libraryID, String(key));
      return Boolean(zItem && !zItem.deleted);
    });
  }

  private _setClockLead(serverTime: string | undefined): void {
    if (!serverTime) return;
    this._clockLeadMs = Date.now() - parseZoteroUtcDate(serverTime).getTime();
  }

  /** A time on the server, as the clock of this computer showed it (ms). */
  private _onLocalClock(serverTime: string): number {
    return parseZoteroUtcDate(serverTime).getTime() + this._clockLeadMs;
  }

  /** When the user last edited a reference, on the clock of the server. */
  private _readEditTime(zItem: Zotero.Item): string | null {
    const editedAt = getEditTime(zItem);
    return editedAt === null
      ? null
      : new Date(editedAt - this._clockLeadMs).toISOString();
  }

  /**
   * Whether to leave a reference alone that was deleted on miscite. On another
   * computer the user may only have taken it out of the folder; that arrives
   * with Zotero Sync, and to trash it here would trash it everywhere.
   */
  private _mustAwaitZoteroSync(deletedAt?: string | null): boolean {
    return this._isZoteroSyncDue(this._onLocalClock(deletedAt ?? ""));
  }

  /** Whether Zotero Sync is set up here and has not finished since then (ms). */
  private _isZoteroSyncDue(since: number): boolean {
    try {
      const { Local } = (Zotero as any).Sync.Data;
      if (!Local.hasCredentials()) return false;
      const finished = Local.getLastSyncTime() as Date | false;
      return !finished || finished.getTime() < since;
    } catch {
      return false;
    }
  }

  /**
   * Whether another computer may have linked what this one meets for the first
   * time. That one has the record of what was edited where, and Zotero Sync will
   * bring here what it makes of it. A day after the last change on miscite it
   * will not come any more; after a first or a full sync, or if Zotero was
   * closed in the last one, nobody may have a record. What has waited before
   * (`isAwaited`) is not from here.
   */
  private _mayOtherDecide(changedAt: string, isAwaited = false): boolean {
    return (
      this._awaitZoteroSync &&
      (isAwaited || (Boolean(this._lastPull) && !this._wasCutOff)) &&
      !this._isFullResync &&
      Date.now() - this._onLocalClock(changedAt) < WAIT_FOR_OTHER_MS
    );
  }

  /** Whether a request from here that got no answer may have added `mi`. */
  private _mayBeUnanswered(mi: MisciteItem, zoteroKey: string): boolean {
    const failedAt = getUnansweredItems()[zoteroKey]?.serverUpdatedAt ?? "";
    const createdAt = parseZoteroUtcDate(mi.created_at).getTime();
    return createdAt < parseZoteroUtcDate(failedAt).getTime() + 60_000;
  }

  /** To call before miscite gets a Zotero key: see `_mayOtherDecide`. */
  private async _noteLinking(): Promise<void> {
    if (!this._awaitZoteroSync || isSyncOpen()) return;
    setSyncOpen(true);
    await flushSyncState();
  }

  /**
   * Safe Full Re-sync: preserves keymaps, snapshots, and pending local deletes
   * while pulling the full server catalog with `include_deleted=true`.
   */
  async fullResync(apiOverride?: MisciteApiClient): Promise<SyncResult> {
    return this.sync(apiOverride, { fullResync: true });
  }

  /**
   * Stop before anything is compared when the saved mappings belong to another
   * account or the miscite.review folder is gone: both would read as "the user
   * deleted everything".
   */
  private async _checkAccountAndRoot(
    me: { user_id: string; email: string },
    options: SyncOptions,
  ): Promise<void> {
    const accountId = String(me.user_id ?? "");
    const lastAccountId = getAccountId();
    if (lastAccountId && accountId && accountId !== lastAccountId) {
      if (!(await options.prompts?.confirmAccountChange(me.email))) {
        throw new SyncPausedError("account-changed");
      }
      log("The API token belongs to another account: starting over");
      clearSyncState();
    }

    const folderKeys = Object.values(getKeyMap("collectionKeyMap"));
    const hasSyncedBefore =
      Object.keys(getKeyMap("itemKeyMap")).length > 0 || folderKeys.length > 0;
    if (hasSyncedBefore) {
      const libraryID = Zotero.Libraries.userLibraryID;
      const root = findSyncedRoot(libraryID, getRootCollectionKey());
      if (root === "trashed") throw new SyncPausedError("root-trashed");
      if (root === "missing") {
        // Also what a new or restored Zotero database looks like.
        if (this._mayZoteroSyncDeliver()) {
          throw new SyncPausedError("zotero-sync-first");
        }
        if (!options.prompts) throw new SyncPausedError("root-missing");
        log("The miscite.review folder is gone: downloading everything again");
        this._startOver(libraryID);
        this._awaitZoteroSync = false;
      } else if (
        root === "replaced" &&
        folderKeys.every(
          (key) => !this._resolveMappedCollection(libraryID, key),
        )
      ) {
        // The user, or the other computer, has made a new one meanwhile. What
        // went away with the old folder was not deleted one by one.
        log("The miscite.review folder is a new one: starting over");
        this._startOver(libraryID);
      }
    }
    setAccountId(accountId || lastAccountId);
  }

  /**
   * Forget what was synced, now that the folder is gone. References that went
   * to the Trash with it were not deleted one by one: the pull takes them out
   * again if miscite still has them.
   */
  private _startOver(libraryID: number): void {
    const trashedKeys = Object.values(getKeyMap("itemKeyMap"))
      .map((key) => Zotero.Items.getByLibraryAndKey(libraryID, String(key)))
      .filter((zItem): zItem is Zotero.Item => Boolean(zItem && zItem.deleted))
      .map((zItem) => zItem.key);
    clearSyncState();
    setRestoredItemKeys(trashedKeys);
  }

  /**
   * Whether Zotero Sync may still bring back what is missing in Zotero. It runs
   * when Zotero starts, so a replaced database is complete (as far as possible)
   * once it has finished in this session.
   */
  private _mayZoteroSyncDeliver(): boolean {
    return (
      isZoteroSyncRunning() || this._isZoteroSyncDue(this._startedAt.getTime())
    );
  }

  // ── Collection Key Mapping Helpers ─────────────────────────────────

  private _resolveMappedCollection(
    libraryID: number,
    mappedVal: string | number | null | undefined,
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

  /** The folder with this key, if it is there and not in the Trash. */
  private _getLivingFolder(
    libraryID: number,
    key: string | number | null | undefined,
  ): Zotero.Collection | null {
    const col = this._resolveMappedCollection(libraryID, key);
    return col && !(col as any).deleted ? col : null;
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

  /**
   * True if `zItem` belongs to at least one non-deleted subcollection inside
   * the `miscite.review` subtree (excluding direct membership in `rootCol`).
   */
  private _hasNonRootMisciteCollection(
    zItem: Zotero.Item,
    rootColId: number,
    rootColKey: string,
    libraryID: number,
  ): boolean {
    for (const colId of zItem.getCollections()) {
      if (colId === rootColId) continue;
      if (
        this._isCollectionInMisciteSubtree(
          colId,
          rootColId,
          rootColKey,
          libraryID,
        )
      ) {
        const col = Zotero.Collections.get(colId);
        if (col && !(col as any).deleted) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * True if `zItem` belongs to at least one non-deleted personal Zotero
   * collection OUTSIDE the `miscite.review` subtree.
   */
  private _hasOutsidePersonalCollection(
    zItem: Zotero.Item,
    rootColId: number,
    rootColKey: string,
    libraryID: number,
  ): boolean {
    for (const colId of zItem.getCollections()) {
      if (colId === rootColId) continue;
      if (
        !this._isCollectionInMisciteSubtree(
          colId,
          rootColId,
          rootColKey,
          libraryID,
        )
      ) {
        const col = Zotero.Collections.get(colId);
        if (col && !(col as any).deleted) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * True if `zItem` is in a folder inside `miscite.review` that miscite has not
   * got yet, because its push failed or it awaits Zotero Sync. Not counting
   * those that miscite rejects: the item would wait for them forever.
   */
  private _isInUnsentCollection(
    zItem: Zotero.Item,
    rootColId: number,
    rootColKey: string,
    libraryID: number,
  ): boolean {
    const reverseMap = this._getReverseCollectionMap(libraryID);
    return zItem
      .getCollections()
      .some(
        (id) =>
          id !== rootColId &&
          !reverseMap.has(id) &&
          !this._rejectedColIds.has(id) &&
          this._isCollectionInMisciteSubtree(
            id,
            rootColId,
            rootColKey,
            libraryID,
          ),
      );
  }

  /**
   * Those of a reference's folders on miscite that Zotero does not have (yet).
   * That it is not in them says nothing about what the user wants.
   */
  private _listAbsentCollections(
    libraryID: number,
    collectionIds: number[],
  ): number[] {
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    return collectionIds.filter(
      (id) => !this._getLivingFolder(libraryID, collectionKeyMap[`m${id}`]),
    );
  }

  /**
   * Apply a server-side item deletion locally without destroying items that
   * also live in outside personal Zotero collections:
   * - If `zItem` is not in `miscite.review` at all, leave it: the user took it
   *   out, which is what deleted it on the server.
   * - If `zItem` belongs to any collection outside `miscite.review`, remove it
   *   from `rootCol` and all `miscite.review` subcollections only (preserving
   *   the personal Zotero item across both computers).
   * - Otherwise move `zItem` to Zotero Trash via `Zotero.Items.trashTx`.
   */
  private async _applyServerItemDeletionLocally(
    zItem: Zotero.Item,
    rootColId: number,
    rootColKey: string,
    libraryID: number,
  ): Promise<"detached" | "trashed"> {
    if (
      !this._isItemInMisciteSubtree(zItem, rootColId, rootColKey, libraryID)
    ) {
      return "detached";
    }
    setSuppressDeleteNotifier(true);
    try {
      if (
        this._hasOutsidePersonalCollection(
          zItem,
          rootColId,
          rootColKey,
          libraryID,
        )
      ) {
        let changed = false;
        for (const colId of zItem.getCollections()) {
          if (
            this._isCollectionInMisciteSubtree(
              colId,
              rootColId,
              rootColKey,
              libraryID,
            )
          ) {
            zItem.removeFromCollection(colId);
            changed = true;
          }
        }
        if (changed) {
          await zItem.saveTx({ skipDateModifiedUpdate: true });
        }
        return "detached";
      }

      if (typeof Zotero.Items.trashTx === "function") {
        await Zotero.Items.trashTx([zItem.id]);
      } else {
        zItem.deleted = true;
        await zItem.saveTx();
      }
      return "trashed";
    } finally {
      setSuppressDeleteNotifier(false);
    }
  }

  /**
   * Forget the files of an item that is no longer on miscite, or no longer
   * under this ID. An attachment that lives on under another reference, after a
   * merge of duplicates, is then uploaded there.
   */
  private _dropFileMappings(mapKey: string, fileKeyMap?: FileKeyMap): void {
    const files = fileKeyMap ?? getFileKeyMap();
    for (const [fileMapKey, entry] of Object.entries(files)) {
      if (`m${getFileEntryItemId(entry)}` === mapKey) delete files[fileMapKey];
    }
    if (!fileKeyMap) setFileKeyMap(files);
  }

  /**
   * Note in entries from before `itemId` existed which item has the file: the
   * one that the attachment is under. After a merge in Zotero that may be the
   * wrong one, and the file may be gone with the discarded item: ask miscite.
   */
  private async _completeFileOwners(
    api: MisciteApiClient,
    fileKeyMap: FileKeyMap,
    itemOfAttachment: Map<string, string>,
    itemKeyMap: KeyMap,
    libraryID: number,
  ): Promise<void> {
    const unclear = new Map<string, string[]>();
    for (const [fileMapKey, entry] of Object.entries(fileKeyMap)) {
      if (getFileEntryItemId(entry)) continue;
      const mapKey = getFileEntryKeys(entry)
        .map((key) => itemOfAttachment.get(key))
        .find(Boolean);
      if (!mapKey) continue;
      const zItem = Zotero.Items.getByLibraryAndKey(
        libraryID,
        String(itemKeyMap[mapKey]),
      );
      if (zItem && !this._wasMerged(zItem)) {
        this._setFileOwner(fileKeyMap, fileMapKey, mapKey);
      } else {
        unclear.set(mapKey, [...(unclear.get(mapKey) ?? []), fileMapKey]);
      }
    }
    for (const [mapKey, fileMapKeys] of unclear) {
      try {
        const { data } = await api.listItemFiles(parseInt(mapKey.slice(1), 10));
        const listed = new Set(data.map((file) => `m${file.id}`));
        for (const fileMapKey of fileMapKeys) {
          if (listed.has(fileMapKey)) {
            this._setFileOwner(fileKeyMap, fileMapKey, mapKey);
          } else {
            delete fileKeyMap[fileMapKey]; // Phase 4 uploads it to this item
          }
        }
      } catch (err) {
        log(`Cannot tell yet which files item ${mapKey} has: ${err}`);
      }
    }
  }

  private _setFileOwner(
    fileKeyMap: FileKeyMap,
    fileMapKey: string,
    mapKey: string,
  ): void {
    const entry = fileKeyMap[fileMapKey];
    fileKeyMap[fileMapKey] = {
      ...withFileEntryKeys(entry, getFileEntryKeys(entry)),
      itemId: parseInt(mapKey.slice(1), 10),
    };
  }

  /** Whether duplicates were merged into this item in Zotero. */
  private _wasMerged(zItem: Zotero.Item): boolean {
    try {
      return zItem.getRelationsByPredicate("dc:replaces").length > 0;
    } catch {
      return true; // Cannot tell
    }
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

  /** What is in miscite.review and in the folders in it. */
  private async _listItemIds(): Promise<Set<number>> {
    const rootCol = Zotero.Collections.get(await getRootCollectionID());
    const ids = new Set<number>(rootCol ? rootCol.getChildItems(true) : []);
    const inside = rootCol ? rootCol.getDescendents(false, "collection") : [];
    for (const { id } of inside) {
      const col = Zotero.Collections.get(id);
      if (!col || (col as any).deleted) continue;
      for (const itemId of col.getChildItems(true)) ids.add(itemId);
    }
    return ids;
  }

  /**
   * Zotero Sync, if it was set up later, brings second copies of references that
   * both computers had. Where miscite goes by the new one, link that, as the
   * other computer does, and leave ours in Zotero. Before anything else: the
   * user may have trashed ours, as the duplicate that it is now.
   */
  private async _linkOtherCopies(api: MisciteApiClient): Promise<void> {
    const itemKeyMap = getKeyMap("itemKeyMap");
    const linkedKeys = Object.values(itemKeyMap).map(String);
    if (!isZoteroSyncConfigured() || linkedKeys.length === 0) return;
    const itemSnapshot = getItemSyncSnapshot();
    const deferredConflictKeys = getDeferredConflictKeys();
    const knownKeys = new Set([
      ...linkedKeys.map(normalizeZoteroKey),
      ...Object.keys(deferredConflictKeys),
    ]);
    const newKeys = new Set<string>();
    const newTitles = new Set<string>();
    for (const id of await this._listItemIds()) {
      const zItem = Zotero.Items.get(id);
      const key = normalizeZoteroKey(zItem?.key);
      if (!zItem?.isRegularItem() || knownKeys.has(key)) continue;
      newKeys.add(key);
      newTitles.add(fieldFingerprints(zoteroToMisciteData(zItem)).title);
    }
    for (const [mapKey, snap] of Object.entries(itemSnapshot)) {
      let key = snap.otherKey ?? "";
      if (!newKeys.has(key) && newTitles.has(snap.localFields.title)) {
        try {
          const { data } = await api.getItem(parseInt(mapKey.slice(1), 10));
          key = normalizeZoteroKey(data.zotero_item_key);
        } catch (err) {
          log(`Cannot tell which copy item ${mapKey} is: ${err}`);
        }
      }
      if (!newKeys.has(key)) continue;
      const ours = normalizeZoteroKey(String(itemKeyMap[mapKey]));
      deferredConflictKeys[ours] = { mapKey, winnerKey: key };
      itemKeyMap[mapKey] = key;
      delete itemSnapshot[mapKey];
      this._dropFileMappings(mapKey);
      log(`Item ${mapKey} is ${key} now, not ${ours}`);
    }
    setKeyMap("itemKeyMap", itemKeyMap);
    setItemSyncSnapshot(itemSnapshot);
    setDeferredConflictKeys(deferredConflictKeys);
  }

  private async _reconcileAndProcessDeletes(
    api: MisciteApiClient,
    libraryID: number,
    lastSync: string,
    prompts?: SyncPrompts,
  ): Promise<{
    deleted: number;
    errors: number;
  }> {
    await this._linkOtherCopies(api);
    const initialQueue = getDeleteQueue();
    let worklist: DeleteQueueEntry[] = [...initialQueue];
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

    // System folders cannot be deleted. Take one back out of the Trash before
    // anything else, or the items in it would look removed.
    for (const [mapKey, mappedVal] of Object.entries(collectionKeyMap)) {
      if (!this._isSystemCollectionMeta(mapKey, collectionMetaMap)) continue;
      const col = this._resolveMappedCollection(libraryID, mappedVal);
      if (!col || !(col as any).deleted) continue;
      setSuppressDeleteNotifier(true);
      try {
        (col as any).deleted = false;
        await col.saveTx({ skipDateModifiedUpdate: true });
        log(`Restored system folder "${col.name}" from the Trash`);
      } finally {
        setSuppressDeleteNotifier(false);
      }
    }

    const unfiledMapKey = Object.keys(collectionMetaMap).find(
      (mk) => collectionMetaMap[mk].is_default,
    );
    const isFolderGone = (mapKey: string): boolean => {
      if (pendingZoteroColKeys[mapKey]) return false; // not here yet
      const col = this._resolveMappedCollection(
        libraryID,
        collectionKeyMap[mapKey],
      );
      return !col || Boolean((col as any).deleted);
    };
    // What the user has deleted since the last sync. A folder that miscite does
    // not have yet is in the queue under its own key.
    const deletedFolderKeys = new Set(
      [
        ...Object.values(collectionKeyMap),
        ...initialQueue.filter((e) => e.type === "collection").map((e) => e.id),
      ]
        .map((key) => this._resolveMappedCollection(libraryID, key))
        .filter((col) => (col as any)?.deleted)
        .map((col) => col?.key),
    );
    const isDeletedFolder = (col: Zotero.Collection | false): boolean => {
      if (!col) return false;
      const { key, parentKey } = col;
      const isInside = (): boolean =>
        Boolean(parentKey) &&
        isDeletedFolder(
          Zotero.Collections.getByLibraryAndKey(libraryID, String(parentKey)),
        );
      return deletedFolderKeys.has(key) || isInside();
    };
    const isInDeletedFolder = (zItem: Zotero.Item): boolean =>
      (zItem as any)
        .getCollections(true) // also those in the Trash
        .some((id: number) => isDeletedFolder(Zotero.Collections.get(id)));
    const orphans: number[] = [];
    const mayStillArrive = this._mayZoteroSyncDeliver();
    const unreportedKeys = new Set<string>();

    // 1a. Reconcile itemKeyMap against local Zotero DB:
    //     - Missing (!zItem) or trashed (zItem.deleted) -> propagate delete
    //       (catches Shift+Delete, duplicate merge, offline deletes, and
    //       Zotero-Synced deletes from the other computer!).
    //     - Missing, but Zotero never reported a delete -> the database was
    //       restored from a backup or replaced, or this plugin was off: wait
    //       for Zotero Sync, then ask.
    //     - Alive but explicitly removed from miscite.review root + all
    //       subcollections (only when snapshot.inRoot === true and NOT solely
    //       a server-managed Own publications item) -> mirror removal.
    //     - Alive, but its folder was deleted: Zotero keeps the items of a
    //       deleted folder, so this is no request to delete them -> file them
    //       again where the server puts them (Unfiled). If the user had put it
    //       there since the last sync, miscite does not know: file it here.
    for (const [mapKey, rawZKey] of Object.entries(itemKeyMap)) {
      if (!mapKey.startsWith("m")) continue;
      const zKey = String(rawZKey);
      const zItem = Zotero.Items.getByLibraryAndKey(libraryID, zKey);
      if (!zItem || zItem.deleted) {
        if (!zItem && !queuedKeys.has(`item:${mapKey}`)) {
          if (mayStillArrive) continue;
          unreportedKeys.add(mapKey);
        }
        enqueueWork("item", mapKey);
        continue;
      }

      const snap = itemSnapshot[mapKey];
      const wasInSubtree = Boolean(
        snap && (snap.inMisciteSubtree ?? snap.inRoot),
      );
      if (
        wasInSubtree &&
        rootCol &&
        rootColKey &&
        !(snap.isOwnPublication && snap.collectionIds.length === 0) &&
        !this._isItemInMisciteSubtree(zItem, rootColId, rootColKey, libraryID)
      ) {
        const homes = snap.collectionIds.map((id) => `m${id}`);
        if (homes.length === 0 && unfiledMapKey) homes.push(unfiledMapKey);
        if (homes.some(isFolderGone)) {
          this._refileItemIds.add(parseInt(mapKey.slice(1), 10));
          continue;
        }
        if (isInDeletedFolder(zItem)) {
          orphans.push(zItem.id);
          continue;
        }
        removedFromRootMapKeys.add(mapKey);
        enqueueWork("item", mapKey);
      }
    }
    await this._fileInUnfiled(libraryID, orphans);

    // 1b. Reconcile non-system collectionKeyMap entries against local Zotero DB.
    //     Zotero may report only the parent when it erases a folder tree.
    const folderDeletesReported = initialQueue.some(
      (e) => e.type === "collection" && collectionKeyMap[e.id],
    );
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
        if (!col && !folderDeletesReported) {
          // Lost with the database, see 1a: Phase 2 brings it back.
          if (!mayStillArrive) this._recreateColKeys.add(mapKey);
          continue;
        }
        enqueueWork("collection", mapKey);
      }
    }

    // 1c. Reconcile fileKeyMap entries for trashed/purged attachments whose
    //     parent item is NOT being deleted right now, and prune stale/orphaned
    //     entries whose attachments no longer exist in Zotero or no longer
    //     belong to any synced item. When a server file maps to multiple
    //     duplicate local attachments (`extraKeys`), only enqueue a server
    //     delete if ALL local copies are trashed.
    const itemOfAttachment = new Map<string, string>();
    for (const [mapKey, rawZKey] of Object.entries(itemKeyMap)) {
      const zItem = Zotero.Items.getByLibraryAndKey(libraryID, String(rawZKey));
      for (const attId of zItem ? zItem.getAttachments(true) : []) {
        const att = Zotero.Items.get(attId);
        if (att && att.key) itemOfAttachment.set(att.key, mapKey);
      }
    }
    const initialFileKeyMapJson = JSON.stringify(fileKeyMap);
    await this._completeFileOwners(
      api,
      fileKeyMap,
      itemOfAttachment,
      itemKeyMap,
      libraryID,
    );
    const isLiveAttachment = (key: string): boolean => {
      const att = Zotero.Items.getByLibraryAndKey(libraryID, key);
      return Boolean(att && !att.deleted);
    };
    // Files of attachments that moved to another item and are uploaded there
    const movedFileKeys = new Set<string>();
    for (const [fileMapKey, entry] of Object.entries(fileKeyMap)) {
      const itemId = getFileEntryItemId(entry);
      const homeKey = itemId ? `m${itemId}` : "";
      if (queuedKeys.has(`item:${homeKey}`)) continue; // goes with its item
      const fKeys = getFileEntryKeys(entry);
      if (fKeys.length === 0 || (homeKey && !itemKeyMap[homeKey])) {
        delete fileKeyMap[fileMapKey];
        continue;
      }
      const liveKeys = fKeys.filter(isLiveAttachment);
      if (liveKeys.length > 0) {
        const isUploadedElsewhere = (key: string): boolean => {
          const nowAt = itemOfAttachment.get(key);
          return (
            nowAt !== undefined &&
            nowAt !== homeKey &&
            Object.values(fileKeyMap).some(
              (other) =>
                `m${getFileEntryItemId(other)}` === nowAt &&
                getFileEntryKeys(other).includes(key),
            )
          );
        };
        const isSynced = (key: string): boolean => {
          const nowAt = itemOfAttachment.get(key);
          if (nowAt) return !queuedKeys.has(`item:${nowAt}`);
          // Dragged from its item to one that miscite does not have yet
          const { parentKey } = Zotero.Items.getByLibraryAndKey(
            libraryID,
            key,
          ) as Zotero.Item;
          const parent =
            homeKey &&
            parentKey &&
            Zotero.Items.getByLibraryAndKey(libraryID, parentKey);
          return Boolean(
            parent &&
            !parent.deleted &&
            this._isItemInMisciteSubtree(
              parent,
              rootColId,
              rootColKey,
              libraryID,
            ),
          );
        };
        if (homeKey && liveKeys.every(isUploadedElsewhere)) {
          movedFileKeys.add(fileMapKey);
          enqueueWork("file", fileMapKey);
        } else if (
          !liveKeys.some(isSynced) &&
          !queuedKeys.has(`file:${fileMapKey}`)
        ) {
          delete fileKeyMap[fileMapKey];
        } else if (liveKeys.length < fKeys.length) {
          fileKeyMap[fileMapKey] = withFileEntryKeys(entry, liveKeys);
        }
        continue;
      }
      if (
        fKeys.some((key) => Zotero.Items.getByLibraryAndKey(libraryID, key))
      ) {
        enqueueWork("file", fileMapKey);
      } else if (!queuedKeys.has(`file:${fileMapKey}`)) {
        // Every referenced attachment key is permanently gone from Zotero and
        // not queued for server deletion: prune stale mapping cleanly.
        delete fileKeyMap[fileMapKey];
      }
    }

    const isRemoved = ({ type, id }: DeleteQueueEntry): boolean => {
      if (type === "file") {
        return (
          movedFileKeys.has(id) ||
          !getFileEntryKeys(fileKeyMap[id]).some(isLiveAttachment)
        );
      }
      if (type !== "item" || !itemKeyMap[id]) return true;
      const zItem = Zotero.Items.getByLibraryAndKey(
        libraryID,
        String(itemKeyMap[id]),
      );
      if (!zItem || zItem.deleted) return true;
      return (
        removedFromRootMapKeys.has(id) &&
        !this._isItemInMisciteSubtree(zItem, rootColId, rootColKey, libraryID)
      );
    };
    const removedItems = worklist
      .filter((e) => e.type === "item" && itemKeyMap[e.id] && isRemoved(e))
      .map((e) => e.id);
    // The server deletes the files of a deleted item itself
    const itemsWithFiles = new Set(removedItems);
    const goesWithItem = ({ id }: DeleteQueueEntry): boolean =>
      itemsWithFiles.has(`m${getFileEntryItemId(fileKeyMap[id])}`);
    // What was only taken out would go to the Trash on a computer that hears of
    // the delete on miscite before Zotero Sync has brought the rest.
    const touchedAt = getDirtyCollectionItemTimes();
    const isUnsent = (id: string): boolean => {
      const takenOutAt = touchedAt[String(itemKeyMap[id])];
      return (
        removedFromRootMapKeys.has(id) &&
        Date.now() - takenOutAt < WAIT_FOR_OTHER_MS &&
        this._isZoteroSyncDue(takenOutAt)
      );
    };
    const syncedItemCount = Object.keys(itemKeyMap).length;
    // Many wait together, for one question.
    const mustAllWait =
      isLargeDelete(syncedItemCount)(removedItems.length) &&
      removedItems.some(isUnsent);
    const unsentItems = removedItems.filter(
      (id) => mustAllWait || isUnsent(id),
    );
    this._unsentDeletes = unsentItems.length;
    const { answers, unchecked } = mustAllWait
      ? { answers: {} as HeldDeletes, unchecked: new Set<string>() }
      : await this._decideDeletes(api, lastSync, prompts, {
          items: removedItems.filter((id) => !unsentItems.includes(id)),
          files: worklist
            .filter(
              (e) =>
                e.type === "file" &&
                fileKeyMap[e.id] &&
                !movedFileKeys.has(e.id) &&
                !goesWithItem(e) &&
                isRemoved(e),
            )
            .map((e) => e.id),
          unreportedKeys,
          syncedItemCount,
          syncedFileCount: Object.keys(fileKeyMap).length,
        });
    for (const id of unsentItems) answers[`item:${id}`] = "later";
    // Folders and files wait as well: they may have gone together with the
    // items, which would otherwise come back without them.
    const itemAnswers = Object.keys(answers)
      .filter((key) => key.startsWith("item:"))
      .map((key) => answers[key]);
    const companionAnswer = ["later", "keep"].find((answer) =>
      itemAnswers.includes(answer as "later" | "keep"),
    );
    const answerTo = (e: DeleteQueueEntry): string | undefined =>
      answers[`${e.type}:${e.id}`] ??
      (e.type === "item" || movedFileKeys.has(e.id)
        ? undefined
        : companionAnswer);
    const waiting = worklist.filter((e) => answerTo(e) === "later");
    const returning = worklist.filter((e) => answerTo(e) === "keep");
    worklist = worklist.filter((e) => !answerTo(e));
    if (waiting.length > 0 || returning.length > 0) {
      const isDecided = (e: DeleteQueueEntry): boolean => !answerTo(e);
      // From the queue, the later phases know that these are not theirs.
      setDeleteQueue([
        ...getDeleteQueue().filter(isDecided),
        ...waiting.filter(
          (e) => e.type !== "item" || !unreportedKeys.has(e.id),
        ),
      ]);
      for (const { type, id } of waiting) {
        if (type === "item") this._leaveAloneKeys.add(id);
      }
    }
    const failedReturns = await this._undoLocalRemovals(
      libraryID,
      returning,
      itemKeyMap,
      collectionKeyMap,
      fileKeyMap,
    );
    let errors = failedReturns;

    if (worklist.length === 0) {
      if (JSON.stringify(fileKeyMap) !== initialFileKeyMapJson) {
        setFileKeyMap(fileKeyMap);
      }
      return { deleted: 0, errors };
    }

    let deleted = 0;
    const failedEntries: DeleteQueueEntry[] = [];
    const forgetFolder = (mapKey: string): void => {
      delete collectionKeyMap[mapKey];
      delete collectionMetaMap[mapKey];
      delete collectionSnapshot[mapKey];
      delete pendingZoteroColKeys[mapKey];
    };
    const forgetItem = (mapKey: string): void => {
      this._rememberRemoval(itemKeyMap[mapKey]);
      this._dropFileMappings(mapKey, fileKeyMap);
      delete itemKeyMap[mapKey];
      delete itemSnapshot[mapKey];
      delete pendingZoteroKeys[mapKey];
    };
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

        // Look again: this may be minutes after the question or the first look
        if (entry.type !== "collection" && !isRemoved(entry)) {
          log(`Skipping server delete for ${entry.type} ${mapKey}: it is back`);
          continue;
        }

        if (entry.type === "item") {
          if (unchecked.has(mapKey)) throw new Error("it could not be checked");
          await api.deleteItem(misciteId);
          forgetItem(mapKey);
          deleted++;
        } else if (entry.type === "file") {
          await api.deleteFile(misciteId);
          delete fileKeyMap[mapKey];
          deleted++;
        } else if (entry.type === "collection") {
          const remotes = await loadRemoteCollections();
          const remote = remotes.get(mapKey);
          // Restored meanwhile, or it went into that of another computer
          const living =
            this._getLivingFolder(libraryID, collectionKeyMap[mapKey]) ??
            this._getLivingFolder(libraryID, remote?.zotero_collection_key);
          if (living) {
            collectionKeyMap[mapKey] = normalizeZoteroKey(living.key);
            log(
              `Skipping server delete for collection ${mapKey}:` +
                ` ${living.key} is there`,
            );
            continue;
          }
          if (remote?.is_system) {
            log(`Skipped server delete for system collection ${mapKey}`);
          } else {
            if (remote) {
              await this._pushMovesOutOf(
                api,
                libraryID,
                remote,
                remotes,
                collectionKeyMap,
                collectionSnapshot,
              );
            }
            await api.deleteCollection(misciteId);
            deleted++;
          }
          forgetFolder(mapKey);
        }
      } catch (err: any) {
        const status = extractHttpStatus(err);
        if (status === 404 || status === 410) {
          if (entry.type === "item") {
            forgetItem(entry.id);
          } else if (entry.type === "file") {
            delete fileKeyMap[entry.id];
          } else if (entry.type === "collection") {
            forgetFolder(entry.id);
          }
          deleted++;
          log(`Delete ${entry.type} ${entry.id}: already gone (${status})`);
        } else {
          log(`Failed to process delete for ${entry.type} ${entry.id}: ${err}`);
          failedEntries.push(entry);
          // Phase 2a merges folders of one name, which miscite cannot have
          if (status !== 422) errors++;
          if (entry.type === "item") this._leaveAloneKeys.add(entry.id);
        }
      }
    }

    setKeyMap("itemKeyMap", itemKeyMap);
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
    setDeleteQueue(merged);
    return { deleted, errors };
  }

  /**
   * miscite has deleted these folders, and with that taken the references out of
   * them. Where the user has moved those here since is an edit to be sent. One
   * that is in no folder here keeps its record: see Phase 1a.
   */
  private async _takeOutOfFolders(
    libraryID: number,
    mapKeys: string[],
  ): Promise<void> {
    if (mapKeys.length === 0) return;
    const rootCol = Zotero.Collections.get(await getRootCollectionID());
    const itemKeyMap = getKeyMap("itemKeyMap");
    const itemSnapshot = getItemSyncSnapshot();
    const isDeleted = (id: number): boolean => mapKeys.includes(`m${id}`);
    for (const [mapKey, snap] of Object.entries(itemSnapshot)) {
      if (!rootCol || !snap.collectionIds.some(isDeleted)) continue;
      const zItem = Zotero.Items.getByLibraryAndKey(
        libraryID,
        String(itemKeyMap[mapKey]),
      );
      const place = [rootCol.id, rootCol.key, libraryID] as const;
      if (!zItem || !this._isItemInMisciteSubtree(zItem, ...place)) continue;
      snap.collectionIds = snap.collectionIds.filter((id) => !isDeleted(id));
    }
    setItemSyncSnapshot(itemSnapshot);
  }

  /**
   * Remember a Zotero item whose removal is complete, here and on miscite. If
   * it is in the folder again later, the user has put it back.
   */
  private _rememberRemoval(zoteroKey: string | number | undefined): void {
    if (!zoteroKey) return;
    const libraryID = Zotero.Libraries.userLibraryID;
    setRemovedItemKeys(
      [...getRemovedItemKeys(), String(zoteroKey)].filter((key) =>
        Zotero.Items.getByLibraryAndKey(libraryID, key),
      ),
    );
  }

  /**
   * Find the deletes that need the user's word and ask for it. An answer other
   * than "delete" is kept until the user gives another one or the references
   * are back, whatever happens to the numbers or this sync meanwhile. A
   * reference that miscite failed to show is `unchecked`: try again next time.
   */
  private async _decideDeletes(
    api: MisciteApiClient,
    lastSync: string,
    prompts: SyncPrompts | undefined,
    removed: {
      items: string[];
      files: string[];
      unreportedKeys: Set<string>;
      syncedItemCount: number;
      syncedFileCount: number;
    },
  ): Promise<{ answers: HeldDeletes; unchecked: Set<string> }> {
    const before = getHeldDeletes();
    const answers: HeldDeletes = {};
    const decide = async (
      type: DeletedKind,
      ids: string[],
      isUndecided: (id: string, isMany: boolean) => boolean,
      isMany: (count: number) => boolean,
      unseenKeys = new Set<string>(),
    ): Promise<void> => {
      const isHeld = (id: string): boolean => Boolean(before[`${type}:${id}`]);
      const undecided = ids.filter(
        (id) => isHeld(id) || isUndecided(id, isMany(ids.length)),
      );
      const open = undecided.filter((id) => before[`${type}:${id}`] !== "keep");
      const answer =
        open.length === 0
          ? "keep"
          : prompts
            ? await prompts.confirmDeletes(
                open.length,
                type,
                open.some((id) => unseenKeys.has(id)),
              )
            : "later";
      if (open.length > 0) {
        log(`${open.length} deletes (${type}) need confirmation: ${answer}`);
      }
      for (const id of undecided) {
        const decision = open.includes(id) ? answer : "keep";
        if (decision !== "delete") answers[`${type}:${id}`] = decision;
      }
    };

    const { unreportedKeys } = removed;
    let items = removed.items;
    let toCheck = items;
    const isManyItems = isLargeDelete(removed.syncedItemCount);
    if (
      isManyItems(items.length) ||
      items.some((id) => unreportedKeys.has(id) || before[`item:${id}`])
    ) {
      // What the server has deleted already (on the other computer's behalf)
      // does not count: there is nothing left to lose. Of many, look only at
      // those that may have something new, and only for the question.
      const { deleted, changed } = await this._listServerChanges(api, lastSync);
      items = items.filter((id) => !deleted.has(id));
      toCheck = isManyItems(items.length)
        ? items.filter((id) => prompts && changed.has(id))
        : items;
    }
    const unseenKeys = new Set<string>();
    const unchecked = new Set<string>();
    for (const id of toCheck) {
      try {
        if (await this._hasUnseenContent(api, id)) unseenKeys.add(id);
      } catch (err) {
        log(`Could not look at ${id} before its delete: ${err}`);
        unchecked.add(id);
      }
    }
    await decide(
      "item",
      items,
      (id, isMany) => isMany || unreportedKeys.has(id) || unseenKeys.has(id),
      isManyItems,
      unseenKeys,
    );
    await decide(
      "file",
      removed.files,
      (_id, isMany) => isMany,
      isLargeDelete(removed.syncedFileCount),
    );
    if (JSON.stringify(answers) !== JSON.stringify(before)) {
      setHeldDeletes(answers);
      await flushSyncState();
    }
    return { answers, unchecked };
  }

  /**
   * `m<id>` of the references that miscite has deleted since the last sync, and
   * of those that may have something there that Zotero never got.
   */
  private async _listServerChanges(
    api: MisciteApiClient,
    since: string,
  ): Promise<{ deleted: Set<string>; changed: Set<string> }> {
    const snapshot = getItemSyncSnapshot();
    const deleted = new Set<string>();
    const changed = new Set(getRetryPullIds().map((id) => `m${id}`));
    for (const [mapKey, { mayHaveNewFiles }] of Object.entries(snapshot)) {
      if (mayHaveNewFiles) changed.add(mapKey);
    }
    const readCursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await api.listItems(since || undefined, cursor, true);
      for (const id of page.deleted_ids ?? []) deleted.add(`m${id}`);
      for (const { id, updated_at: updatedAt } of page.data) {
        const lastUpdatedAt = snapshot[`m${id}`]?.serverUpdatedAt;
        if (updatedAt !== lastUpdatedAt) changed.add(`m${id}`);
      }
      if (cursor) readCursors.add(cursor);
      cursor = (page.has_more && page.next_cursor) || undefined;
    } while (cursor && !readCursors.has(cursor));
    return { deleted, changed };
  }

  /**
   * Whether the website has a note or an uploaded file of this reference that
   * Zotero never got: not even its Trash would have it after the delete.
   */
  private async _hasUnseenContent(
    api: MisciteApiClient,
    mapKey: string,
  ): Promise<boolean> {
    const id = parseInt(mapKey.slice(1), 10);
    const snap = getItemSyncSnapshot()[mapKey];
    const zItem = Zotero.Items.getByLibraryAndKey(
      Zotero.Libraries.userLibraryID,
      String(getKeyMap("itemKeyMap")[mapKey]),
    );
    try {
      const { data: mi } = await api.getItem(id);
      if (mi.updated_at === snap?.serverUpdatedAt && !snap.mayHaveNewFiles) {
        return false;
      }
      // Another reference that has its number: Zotero has nothing of it
      if (zItem && !this._isStillSameItem(mi, zItem, snap)) return true;
      const { notes } = fieldFingerprints(mi);
      if (mi.notes && notes !== snap?.serverFields?.notes) return true;
      const { data: files } = await api.listItemFiles(id);
      const fileKeyMap = getFileKeyMap();
      return files.some(
        (file) => file.source !== "auto_download" && !fileKeyMap[`m${file.id}`],
      );
    } catch (err) {
      if (extractHttpStatus(err) === 404) return false; // gone already
      throw err;
    }
  }

  /**
   * Bring back what was removed in Zotero: from the Trash or from miscite. One
   * reference that cannot be restored does not stop the others; its answer
   * stays, and the next sync tries again. Returns the number of failures.
   */
  private async _undoLocalRemovals(
    libraryID: number,
    entries: DeleteQueueEntry[],
    itemKeyMap: KeyMap,
    collectionKeyMap: KeyMap,
    fileKeyMap: FileKeyMap,
  ): Promise<number> {
    let failures = 0;
    // Folders first: the items go back into them.
    const order = ["collection", "item", "file"];
    const sorted = [...entries].sort(
      (a, b) => order.indexOf(a.type) - order.indexOf(b.type),
    );
    for (const { type, id } of sorted) {
      try {
        if (type === "collection") {
          const folder = this._resolveMappedCollection(
            libraryID,
            collectionKeyMap[id],
          );
          if (!folder) this._recreateColKeys.add(id);
          await this._takeOutOfTrash(folder);
        } else if (type === "item") {
          const key = String(itemKeyMap[id]);
          this._refileItemIds.add(parseInt(id.slice(1), 10));
          await this._takeOutOfTrash(
            Zotero.Items.getByLibraryAndKey(libraryID, key),
          );
        } else {
          const entry = fileKeyMap[id];
          const attachments = getFileEntryKeys(entry)
            .map((key) => Zotero.Items.getByLibraryAndKey(libraryID, key))
            .filter((att): att is Zotero.Item => Boolean(att));
          for (const attachment of attachments) {
            await this._takeOutOfTrash(attachment);
          }
          const itemId = getFileEntryItemId(entry);
          if (attachments.length === 0) {
            delete fileKeyMap[id];
            if (itemId) setRetryPullIds([...getRetryPullIds(), itemId]);
          }
        }
      } catch (err) {
        failures++;
        log(`Could not bring back ${type} ${id}: ${err}`);
      }
    }
    return failures;
  }

  private async _takeOutOfTrash(
    removed: Zotero.Item | Zotero.Collection | null | undefined | false,
  ): Promise<void> {
    if (!removed || !removed.deleted) return;
    setSuppressDeleteNotifier(true);
    try {
      removed.deleted = false;
      await removed.saveTx({ skipDateModifiedUpdate: true });
    } catch (err) {
      removed.deleted = true;
      throw err;
    } finally {
      setSuppressDeleteNotifier(false);
    }
  }

  // ── Phase 2a: Pull & Self-Heal Collections ─────────────────────────

  private async _pullCollections(
    api: MisciteApiClient,
    libraryID: number,
  ): Promise<{
    errors: number;
    remoteCollections: Map<string, MisciteCollection>;
  }> {
    // Always fetch ALL collections (ignore `since`) with tombstones so we can
    // detect server-side deletions and self-heal duplicates deterministically.
    let errors = 0;
    const response = await api.listCollections(undefined, true);
    this._setClockLead(response.server_time);
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    const collectionMetaMap = getCollectionMetaMap();
    const collectionSnapshot = getCollectionSyncSnapshot();
    const pendingZoteroColKeys = getPendingZoteroColKeys();

    const getFolder = (mapKey: string): Zotero.Collection | null =>
      this._getLivingFolder(libraryID, collectionKeyMap[mapKey]);
    const link = (mapKey: string, col: Zotero.Collection): void => {
      collectionKeyMap[mapKey] = normalizeZoteroKey(col.key);
      registerCollectionIdKey(col.id, col.key);
      delete pendingZoteroColKeys[mapKey];
    };
    const forgotten: string[] = [];
    const forget = (mapKey: string): void => {
      delete collectionKeyMap[mapKey];
      delete collectionMetaMap[mapKey];
      delete collectionSnapshot[mapKey];
      delete pendingZoteroColKeys[mapKey];
      forgotten.push(mapKey);
    };
    const knownKeys = new Set(
      Object.keys(collectionKeyMap).filter((mapKey) => getFolder(mapKey)),
    );

    const rootCol = Zotero.Collections.get(await getRootCollectionID());
    const rootKey = rootCol ? rootCol.key : false;

    log(
      `Collections: ${response.data.length} from server,` +
        ` ${Object.keys(collectionKeyMap).length} in keymap`,
    );

    const remoteCollections = new Map<string, MisciteCollection>();
    const livingKeys = new Set<string>();
    const folderAtPath = new Map<string, MisciteCollection>();
    for (const mc of response.data) {
      const mapKey = `m${mc.id}`;
      remoteCollections.set(mapKey, mc);
      collectionMetaMap[mapKey] = inferCollectionMeta(mc);
      if (mc.zotero_collection_key) {
        livingKeys.add(normalizeZoteroKey(mc.zotero_collection_key));
      }
      folderAtPath.set(toPathKey(this._parseCollectionPath(mc.name)), mc);
    }

    // 0a. The folder that miscite goes by is here, maybe since Zotero Sync has
    //     run: use that one, as the other computer does. One that was made here
    //     for the time being goes into it.
    for (const [mapKey, mc] of remoteCollections) {
      const theirs = this._getLivingFolder(libraryID, mc.zotero_collection_key);
      const ours = getFolder(mapKey);
      if (!theirs || ours?.id === theirs.id) continue;
      try {
        if (ours) {
          await this._mergeCollectionIntoWinner(
            libraryID,
            ours,
            theirs,
            collectionKeyMap,
          );
        }
        link(mapKey, theirs);
        log(`Linked collection "${mc.name}" (${mapKey}) -> ${theirs.key}`);
      } catch (err) {
        log(`Failed to link collection ${mapKey} to ${theirs.key}: ${err}`);
        errors++;
      }
    }

    // 0b. Erase what was deleted on miscite. A folder that miscite has under
    //     another number, as it was taken back out of the Trash, stays. One that
    //     is not linked here is up to Phase 2b, which gets to know when sending.
    //     It may not add the folder again if it was deleted after the user
    //     touched it here: another computer had sent it before.
    for (const mapKey of remoteCollections.keys()) {
      if (collectionKeyMap[mapKey]) {
        livingKeys.add(String(collectionKeyMap[mapKey]));
      }
    }
    const tombs = response.deleted_collections ?? [];
    const touchedAt = getDirtyCollectionItemTimes();
    setRestoredCollectionKeys(
      getRestoredCollectionKeys().filter(
        (key) =>
          !tombs.some(
            (tomb) =>
              normalizeZoteroKey(tomb.zotero_collection_key) === key &&
              this._onLocalClock(tomb.deleted_at ?? "") > touchedAt[key],
          ),
      ),
    );
    const failedDeletes = new Set<string>();
    for (const tomb of tombs) {
      const mapKey = `m${tomb.id}`;
      if (remoteCollections.has(mapKey)) continue;
      const col = getFolder(mapKey);
      try {
        if (col && !livingKeys.has(normalizeZoteroKey(col.key))) {
          const { parentKey } = col;
          await this._eraseFolder(libraryID, col);
          await this._pruneEmptyUnmappedParents(
            libraryID,
            parentKey || false,
            rootKey,
            this._collectMappedLocalIds(libraryID, collectionKeyMap),
          );
          log(`Erased folder ${col.key}: ${mapKey} was deleted on miscite`);
        }
        forget(mapKey);
      } catch (err) {
        log(`Failed to erase the folder of ${mapKey}: ${err}`);
        failedDeletes.add(mapKey);
        errors++;
      }
    }

    // 0c. Self-heal duplicate sibling collections & nested duplicate subtrees
    //     under miscite.review (fixes all 5 live patterns from Bug Report id=6:
    //     populated twins, empty twins, nested twin subtrees, and case-variants
    //     like Readlist vs readlist).
    if (rootCol) {
      await this._deduplicateChildrenOf(
        libraryID,
        rootCol.key,
        [],
        remoteCollections,
        collectionKeyMap,
      );
    }
    const pendingCollectionDeleteKeys = new Set(
      getDeleteQueue()
        .filter((entry) => entry.type === "collection")
        .map((entry) => entry.id),
    );
    const systemDeletesToPrune = new Set<string>();

    // The folder here for a path on miscite: the one that is linked, whatever
    // its name is here, or else the one of that name in the folder above.
    const findFolder = (segments: string[]): Zotero.Collection | null => {
      if (segments.length === 0) return rootCol || null;
      const mc = folderAtPath.get(toPathKey(segments));
      const linked = mc && getFolder(`m${mc.id}`);
      if (linked) return linked;
      const parent = findFolder(segments.slice(0, -1));
      return parent
        ? this._findChildFolder(
            libraryID,
            parent.key,
            segments[segments.length - 1],
            collectionKeyMap,
          )
        : null;
    };
    const ensureFolder = async (
      segments: string[],
    ): Promise<Zotero.Collection | null> => {
      const found = findFolder(segments);
      if (found || segments.length === 0) return found;
      const parent = await ensureFolder(segments.slice(0, -1));
      const id = await this._ensureChildCollection(
        libraryID,
        segments[segments.length - 1],
        parent ? parent.key : false,
        collectionKeyMap,
        segments.length === 1 ? rootKey : false,
      );
      return Zotero.Collections.get(id) || null;
    };

    // Sort depth-ascending (parents before children) so renaming/creating a
    // parent folder happens before its subcollections, preventing duplicates.
    const sortedRemote = [...response.data].sort((a, b) => {
      const depthDiff =
        this._parseCollectionPath(a.name).length -
        this._parseCollectionPath(b.name).length;
      return depthDiff !== 0 ? depthDiff : a.id - b.id;
    });
    const awaitedPaths: string[] = [];

    const getOuterPath = (path: string): string =>
      this._parseCollectionPath(path)
        .slice(0, -1)
        .join(COLLECTION_PATH_SEPARATOR);
    const lastFolders = new Map(
      Object.entries(collectionSnapshot).map(([mk, { path }]) => [path, mk]),
    );
    /** The path on miscite now of the folder that had this one before. */
    const getNewPath = (path: string): string =>
      remoteCollections.get(lastFolders.get(path) ?? "")?.name ?? path;

    // 1. Create / map new server collections locally, and update names/parents
    //    of already-mapped collections using 3-way snapshot diffing.
    for (const mc of sortedRemote) {
      const mapKey = `m${mc.id}`;
      if (pendingCollectionDeleteKeys.has(mapKey)) {
        if (!mc.is_system) {
          log(`Skipping pull for pending local collection delete ${mapKey}`);
          continue;
        }
        systemDeletesToPrune.add(mapKey);
        log(
          `Ignoring local delete for system collection "${mc.name}" (${mapKey}) — restoring`,
        );
      }

      const segments = this._parseCollectionPath(mc.name);
      const leaf = segments[segments.length - 1];
      const pathKey = toPathKey(segments);
      const remoteZKey = normalizeZoteroKey(mc.zotero_collection_key);
      const snapshot = { path: mc.name, serverUpdatedAt: mc.updated_at };
      const claim = (
        col: Zotero.Collection,
        wasJustMade: boolean,
      ): Promise<void> =>
        this._claimCollectionKeyOnServer(
          api,
          libraryID,
          mc,
          col,
          wasJustMade,
          collectionKeyMap,
          pendingZoteroColKeys,
          Boolean(remoteZKey),
        );
      try {
        const linked = getFolder(mapKey);
        if (linked) {
          const localPath = await this._getLocalCollectionPath(linked);
          const lastPath = collectionSnapshot[mapKey]?.path;
          if (
            lastPath === undefined &&
            localPath !== mc.name &&
            this._mayOtherDecide(mc.updated_at)
          ) {
            log(`Collection "${mc.name}" is "${localPath}" here: waiting`);
            continue;
          }
          // Zotero keeps no dates for folders. When the two meet, the name in
          // Zotero is the newer one if miscite has the folder as it was added.
          let isRenamed = lastPath === undefined && isEditedFolder(mc);
          let isMoved = isRenamed;
          if (mc.is_system) {
            isRenamed = isMoved = true;
          } else if (lastPath !== undefined) {
            isRenamed = leaf !== this._parseCollectionPath(lastPath).at(-1);
            isMoved =
              getOuterPath(mc.name) !== getNewPath(getOuterPath(lastPath));
          }
          if (localPath !== mc.name && (isRenamed || isMoved)) {
            const parent = isMoved
              ? await ensureFolder(segments.slice(0, -1))
              : this._getLivingFolder(libraryID, linked.parentKey);
            // If both were put into each other, Phase 2b sends what Zotero has
            if (parent && !isFolderInside(parent, linked)) {
              await this._moveFolder(
                libraryID,
                linked,
                parent.key,
                isRenamed ? leaf : linked.name,
                collectionKeyMap,
              );
              log(`Updated collection ${mapKey}: "${localPath}" -> ${mc.name}`);
            }
          }
          // Phase 2b compares with this, and sends a new name or place
          collectionSnapshot[mapKey] = snapshot;
          if (!remoteZKey) await claim(linked, false);
          continue;
        }

        // Check whether a matching local collection already exists at this path
        // (case-insensitive) BEFORE deciding to defer or create!
        const existing = findFolder(segments);
        if (existing) {
          link(mapKey, existing);
          if (existing.name !== leaf) {
            existing.name = leaf;
            await existing.saveTx({ skipDateModifiedUpdate: true });
          }
          collectionSnapshot[mapKey] = snapshot;
          if (!remoteZKey) await claim(existing, false);
          log(`Mapped existing "${mc.name}" (${mapKey} -> ${existing.key})`);
          continue;
        }

        // Zotero Sync will bring the folder that another computer has for it,
        // or the one that it belongs in: do not make a second one meanwhile.
        const zoteroSyncOn =
          this._awaitZoteroSync && !this._recreateColKeys.has(mapKey);
        if (remoteZKey && zoteroSyncOn && !mc.is_system) {
          pendingZoteroColKeys[mapKey] = remoteZKey;
          awaitedPaths.push(pathKey);
        }
        if (awaitedPaths.some((path) => isPathWithin(pathKey, path))) {
          log(`Collection "${mc.name}" (${mapKey}) awaits Zotero Sync`);
          continue;
        }

        const created = await ensureFolder(segments);
        if (created) {
          link(mapKey, created);
          collectionSnapshot[mapKey] = snapshot;
          log(`Mapped collection "${mc.name}" (${mapKey} -> ${created.key})`);
          // Claim zotero_collection_key on server (CAS protects against 2-PC
          // simultaneous creation of the same new web folder).
          if (!remoteZKey || !zoteroSyncOn) await claim(created, true);
          if (pendingZoteroColKeys[mapKey]) awaitedPaths.push(pathKey);
        }
      } catch (err) {
        log(`Failed to pull collection "${mc.name}" (${mapKey}): ${err}`);
        errors++;
      }
    }

    // Prune any system collection delete entries from deleteQueue
    if (systemDeletesToPrune.size > 0) {
      const currentQueue = getDeleteQueue();
      const filtered = currentQueue.filter(
        (e) => !(e.type === "collection" && systemDeletesToPrune.has(e.id)),
      );
      setDeleteQueue(filtered);
    }

    // 2. The server reports its deletes, see 0b. A folder that is neither there
    //    nor in the list has a new ID (the other computer took it back out of
    //    the Trash) or was lost: keep ours, only the old ID is void.
    for (const mapKey of Object.keys(collectionKeyMap)) {
      if (!remoteCollections.has(mapKey) && !failedDeletes.has(mapKey)) {
        forget(mapKey);
      }
    }

    setKeyMap("collectionKeyMap", collectionKeyMap);
    setCollectionMetaMap(collectionMetaMap);
    setCollectionSyncSnapshot(collectionSnapshot);
    setPendingZoteroColKeys(pendingZoteroColKeys);
    this._managedColIds = null;
    this._reverseColMap = null;
    await this._takeOutOfFolders(libraryID, forgotten);
    setArrivedCollectionIds([
      ...getArrivedCollectionIds(),
      ...response.data
        .map(({ id }) => id)
        .filter((id) => getFolder(`m${id}`) && !knownKeys.has(`m${id}`)),
    ]);
    return { errors, remoteCollections };
  }

  private _collectMappedLocalIds(
    libraryID: number,
    collectionKeyMap: KeyMap,
  ): Set<number> {
    const ids = new Set<number>();
    for (const key of Object.values(collectionKeyMap)) {
      const col = this._getLivingFolder(libraryID, key);
      if (col) ids.add(col.id);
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
      await this._noteLinking();
      await api.updateCollection(mc.id, payload);
      mc.zotero_collection_key = normKey;
    } catch (err) {
      const existingKey = readOtherFolderKey(err);
      if (!existingKey || existingKey === normKey) {
        // Non-fatal: key will be bound on a subsequent sync
        log(
          `Non-fatal: failed to bind zotero_collection_key for ${mapKey}: ${err}`,
        );
        return;
      }
      mc.zotero_collection_key = existingKey;
      const winner = this._getLivingFolder(libraryID, existingKey);
      if (winner) {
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
  }

  /**
   * Recursively find and merge duplicate sibling collections (exact twins,
   * empty twins, nested twin trees like `llm_prosoc_attn / _to-verify`, and
   * case-variants like `Readlist` vs `readlist`) anywhere under `rootCol`.
   */
  private async _deduplicateChildrenOf(
    libraryID: number,
    parentKey: string,
    parentSegments: string[],
    remoteCollections: Map<string, MisciteCollection>,
    collectionKeyMap: KeyMap,
  ): Promise<void> {
    const groups = new Map<string, Zotero.Collection[]>();
    for (const col of this._listChildFolders(libraryID, parentKey)) {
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
      if (group.length === 1) {
        const only = group[0];
        survivingChildren.push({
          col: only,
          segments: [...parentSegments, segKey],
        });
        continue;
      }

      const candidatePathKey = [...parentSegments, segKey].join(
        COLLECTION_PATH_SEPARATOR,
      );
      const isHere = ({ name }: MisciteCollection): boolean =>
        toPathKey(this._parseCollectionPath(name)) === candidatePathKey;
      const remotes = Array.from(remoteCollections.values());
      const canonical = remotes.filter(isHere).pop();
      const canonicalLeaf = canonical
        ? this._parseCollectionPath(canonical.name).pop() || ""
        : "";
      const listMapKeys = ({ id }: Zotero.Collection): string[] =>
        Object.keys(collectionKeyMap).filter(
          (mapKey) =>
            this._getLivingFolder(libraryID, collectionKeyMap[mapKey])?.id ===
            id,
        );
      const rank = (col: Zotero.Collection): number => {
        const mapKeys = listMapKeys(col);
        if (mapKeys.includes(`m${canonical?.id}`)) return 2;
        return mapKeys.length > 0 ? 1 : 0;
      };

      // Deterministic global winner across PC-A and PC-B:
      // 1) linked to the folder that miscite has here, or else to another one
      // 2) exact canonical server leaf casing (e.g. "Readlist" > "readlist")
      // 3) higher richness (child items + descendant collections)
      // 4) lexicographically smallest Zotero key
      const sorted = [...group].sort((a, b) => {
        if (rank(b) !== rank(a)) return rank(b) - rank(a);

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
        const movedHere = listMapKeys(loser).filter((mapKey) => {
          const mc = remoteCollections.get(mapKey);
          return mc && !isHere(mc);
        });
        await this._mergeCollectionIntoWinner(
          libraryID,
          loser,
          winner,
          collectionKeyMap,
        );
        // The user has put this folder next to another one of its name. Phase 4
        // files its references there, and the next sync deletes it on miscite.
        for (const mapKey of movedHere) delete collectionKeyMap[mapKey];
        setDeleteQueue([
          ...getDeleteQueue(),
          ...movedHere.map((id) => ({
            type: "collection",
            id,
            ts: Date.now(),
          })),
        ]);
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
        remoteCollections,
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
    options: { skipDeleteLog?: boolean } = {},
  ): Promise<void> {
    if (loser.id === winner.id) return;
    const loserNormKey = normalizeZoteroKey(loser.key);
    const winnerNormKey = normalizeZoteroKey(winner.key);

    setSuppressDeleteNotifier(true);
    try {
      // Erasing a collection erases those in it as well: get `winner` out first
      if (isFolderInside(winner, loser)) {
        winner.parentKey = loser.parentKey;
        await winner.saveTx({ skipDateModifiedUpdate: true });
      }

      const loserItems = loser.getChildItems(true);
      if (loserItems.length > 0) {
        await this._addItemsToCollection(winner, loserItems);
      }
      await this._moveSubfolders(libraryID, loser.key, winner.key);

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

      const { skipDeleteLog } = options;
      await loser.eraseTx(skipDeleteLog ? { skipDeleteLog } : undefined);
      log(
        `Merged duplicate collection "${loser.name}" (${loser.key})` +
          ` into "${winner.name}" (${winner.key})`,
      );
    } finally {
      setSuppressDeleteNotifier(false);
    }
  }

  private async _moveSubfolders(
    libraryID: number,
    fromKey: string,
    toKey: string | false,
  ): Promise<void> {
    for (const col of this._listChildFolders(libraryID, fromKey)) {
      (col as any).parentKey = toKey;
      await col.saveTx({ skipDateModifiedUpdate: true });
    }
  }

  /**
   * Erase a folder that was deleted on miscite, but nothing that was not: a
   * folder that the user has put into it moves one level up, and references that
   * are in no other folder go to Unfiled, as on miscite.
   */
  private async _eraseFolder(
    libraryID: number,
    col: Zotero.Collection,
  ): Promise<void> {
    const rootCol = Zotero.Collections.get(await getRootCollectionID());
    const isInOtherFolder = (zItem: Zotero.Item): boolean =>
      zItem.getCollections().some((id) => {
        const other = Zotero.Collections.get(id);
        return (
          other &&
          !(other as any).deleted &&
          id !== col.id &&
          rootCol &&
          id !== rootCol.id &&
          this._isCollectionInMisciteSubtree(
            id,
            rootCol.id,
            rootCol.key,
            libraryID,
          )
        );
      });
    setSuppressDeleteNotifier(true);
    try {
      await this._moveSubfolders(libraryID, col.key, col.parentKey || false);
      const orphans = col.getChildItems(true).filter((id) => {
        const zItem = Zotero.Items.get(id);
        return zItem && !isInOtherFolder(zItem);
      });
      await this._fileInUnfiled(libraryID, orphans, col.id);
      await col.eraseTx();
    } finally {
      setSuppressDeleteNotifier(false);
    }
  }

  /** Where miscite puts the references of a folder that it deletes. */
  private async _fileInUnfiled(
    libraryID: number,
    itemIds: number[],
    deletedColId?: number,
  ): Promise<void> {
    if (itemIds.length === 0) return;
    const unfiledId = await this._getUnfiledCollectionId(libraryID);
    const target =
      (unfiledId !== deletedColId && Zotero.Collections.get(unfiledId ?? 0)) ||
      Zotero.Collections.get(await getRootCollectionID());
    if (target) await this._addItemsToCollection(target, itemIds);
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
    remoteCollections: Map<string, MisciteCollection>,
  ): Promise<{ errors: number }> {
    let errors = 0;
    const rootColId = await getRootCollectionID();
    const rootCol = rootColId ? Zotero.Collections.get(rootColId) : null;
    if (!rootCol) return { errors };

    const collectionKeyMap = getKeyMap("collectionKeyMap");
    const collectionMetaMap = getCollectionMetaMap();
    const collectionSnapshot = getCollectionSyncSnapshot();
    const pendingZoteroColKeys = getPendingZoteroColKeys();
    const restoredColKeys = new Set<string>(getRestoredCollectionKeys());

    // 1. Push local renames/moves for already-mapped NON-SYSTEM collections,
    //    parents first: miscite moves what is in a folder with it.
    const renames = new Map<string, { path: string; depth: number }>();
    for (const [mapKey, key] of Object.entries(collectionKeyMap)) {
      const col = this._getLivingFolder(libraryID, key);
      const remote = remoteCollections.get(mapKey);
      if (!col || !remote || remote.is_system) continue;
      const path = await this._getLocalCollectionPath(col);
      const lastPath = collectionSnapshot[mapKey]?.path;
      if (!lastPath || path === remote.name || path === lastPath) continue;
      const invalidReason = this._validateCustomCollectionPath(path);
      if (invalidReason) {
        log(
          `Skipping rename push for collection ${mapKey} -> "${path}": ${invalidReason}`,
        );
        continue;
      }
      const depth = this._parseCollectionPath(path).length;
      renames.set(mapKey, { path, depth });
    }
    const push = async (mapKey: string, path: string): Promise<void> => {
      try {
        await this._pushFolderPath(
          api,
          mapKey,
          path,
          remoteCollections,
          collectionKeyMap,
          collectionSnapshot,
        );
        log(`Pushed collection path "${path}" -> ${mapKey}`);
      } catch (err) {
        const status = extractHttpStatus(err);
        if (status === 404 || status === 410) {
          delete collectionKeyMap[mapKey];
          delete collectionMetaMap[mapKey];
          delete collectionSnapshot[mapKey];
          log(
            `Removed stale collection mapping ${mapKey} after HTTP ${status}`,
          );
        } else if (status === 403 || status === 422) {
          log(
            `Skipped rejected collection update ${mapKey} ("${path}")` +
              ` [HTTP ${status}]: ${err}`,
          );
        } else {
          log(`Failed to update collection ${mapKey}: ${err}`);
          errors++;
        }
      }
    };
    const parentsFirst = [...renames].sort((a, b) => a[1].depth - b[1].depth);
    for (const [mapKey, { path }] of parentsFirst) {
      // Folders that swap their names wait for each other: one steps aside
      const occupant = [...renames.keys()].find(
        (other) =>
          other !== mapKey && remoteCollections.get(other)?.name === path,
      );
      if (occupant) await push(occupant, `${path} (${occupant.slice(1)})`);
      await push(mapKey, path);
      renames.delete(mapKey);
    }

    // 2. Push unmapped descendant collections of the root (parents first)
    const mappedLocalIds = this._collectMappedLocalIds(
      libraryID,
      collectionKeyMap,
    );
    const newFolders: Array<{ col: Zotero.Collection; depth: number }> = [];
    for (const { id } of rootCol.getDescendents(false, "collection")) {
      const col = Zotero.Collections.get(id);
      if (!col || mappedLocalIds.has(id)) continue;
      const path = await this._getLocalCollectionPath(col);
      const depth = this._parseCollectionPath(path).length;
      newFolders.push({ col, depth });
    }
    newFolders.sort((a, b) => a.depth - b.depth);

    for (const { col } of newFolders) {
      // Now, as the folder above may have gone and this one moved up
      const localPath = await this._getLocalCollectionPath(col);
      const invalidReason = this._validateCustomCollectionPath(localPath);
      if (invalidReason) {
        this._rejectedColIds.add(col.id);
        log(
          `Skipping unmapped collection "${localPath}": ${invalidReason}` +
            ` (items inside will still sync, under their mapped ancestor` +
            ` or Unfiled)`,
        );
        continue;
      }

      const colKey = normalizeZoteroKey(col.key);
      try {
        await this._noteLinking();
        const { data: newCol } = await api.createCollection(
          localPath,
          undefined,
          {
            zotero_collection_key: colKey,
            ...(restoredColKeys.has(colKey) ? { allow_resurrect: true } : {}),
          },
        );
        if (restoredColKeys.delete(colKey)) {
          setRestoredCollectionKeys(Array.from(restoredColKeys));
        }
        const mapKey = `m${newCol.id}`;

        // Guard against silent map-flip (Bug Report id=6): the server may
        // return a folder that is mapped to a DIFFERENT live local collection.
        // Go on with the one that it has the key of.
        const mapped = this._getLivingFolder(
          libraryID,
          collectionKeyMap[mapKey],
        );
        if (mapped && mapped.id !== col.id) {
          const isServers =
            normalizeZoteroKey(newCol.zotero_collection_key) === colKey;
          await this._mergeCollectionIntoWinner(
            libraryID,
            isServers ? mapped : col,
            isServers ? col : mapped,
            collectionKeyMap,
          );
          continue;
        }

        collectionKeyMap[mapKey] = colKey;
        registerCollectionIdKey(col.id, colKey);
        collectionMetaMap[mapKey] = inferCollectionMeta(newCol);
        collectionSnapshot[mapKey] = {
          path: newCol.name,
          serverUpdatedAt: newCol.updated_at,
        };
        remoteCollections.set(mapKey, newCol);
        log(`Pushed new collection "${localPath}" -> ${mapKey} (${colKey})`);
      } catch (err) {
        const status = extractHttpStatus(err);
        if (status === 409) {
          const existingKey = readOtherFolderKey(err);
          const dataObj = extractHttpErrorBody(err)?.data as
            | MisciteCollection
            | undefined;
          const winner = this._getLivingFolder(libraryID, existingKey);
          if (winner && winner.id !== col.id) {
            await this._mergeCollectionIntoWinner(
              libraryID,
              col,
              winner,
              collectionKeyMap,
            );
            if (dataObj?.id) {
              const mapKey = `m${dataObj.id}`;
              collectionKeyMap[mapKey] = normalizeZoteroKey(winner.key);
              collectionMetaMap[mapKey] = inferCollectionMeta(dataObj);
              collectionSnapshot[mapKey] = {
                path: dataObj.name,
                serverUpdatedAt: dataObj.updated_at,
              };
            }
            log(
              `Resolved 409 on collection "${localPath}": merged ${col.key} into ${winner.key}`,
            );
          } else {
            if (existingKey && dataObj?.id && isZoteroSyncConfigured()) {
              pendingZoteroColKeys[`m${dataObj.id}`] = existingKey;
            }
            log(
              `Skipped 409 collection "${localPath}" awaiting winner ${existingKey || "(unknown)"}`,
            );
          }
        } else if (status === 410) {
          // Server tombstoned this collection (e.g. deleted on PC-A while Zotero
          // Sync lagged on PC-B)
          await this._eraseFolder(libraryID, col);
          log(
            `Removed locally-stale collection "${localPath}" (${col.key}) after HTTP 410`,
          );
        } else if (status === 403 || status === 422) {
          this._rejectedColIds.add(col.id);
          log(
            `Skipped rejected collection "${localPath}" [HTTP ${status}]: ${err}`,
          );
        } else {
          log(`Failed to push collection "${col.name}": ${err}`);
          errors++;
        }
      }
    }

    setKeyMap("collectionKeyMap", collectionKeyMap);
    setCollectionMetaMap(collectionMetaMap);
    setCollectionSyncSnapshot(collectionSnapshot);
    setPendingZoteroColKeys(pendingZoteroColKeys);
    this._managedColIds = null;
    this._reverseColMap = null;
    return { errors };
  }

  /** Tell miscite the new name or place of a folder. */
  private async _pushFolderPath(
    api: MisciteApiClient,
    mapKey: string,
    path: string,
    remoteCollections: Map<string, MisciteCollection>,
    collectionKeyMap: KeyMap,
    collectionSnapshot: CollectionSyncSnapshotMap,
  ): Promise<void> {
    const remote = remoteCollections.get(mapKey);
    if (!remote || remote.name === path) return; // moved with its parent
    const lastPath = remote.name;
    const { data } = await api.updateCollection(remote.id, {
      name: path,
      // Without Zotero Sync, miscite has the key of one computer's folder
      zotero_collection_key: normalizeZoteroKey(
        remote.zotero_collection_key || String(collectionKeyMap[mapKey]),
      ),
    });
    // miscite has moved the folders in it as well
    for (const [key, mc] of remoteCollections) {
      if (key !== mapKey && !isPathWithin(mc.name, lastPath)) continue;
      mc.name = data.name + mc.name.slice(lastPath.length);
      mc.updated_at = data.updated_at;
      collectionSnapshot[key] = {
        path: mc.name,
        serverUpdatedAt: data.updated_at,
      };
    }
  }

  /**
   * miscite deletes the folders in a folder with it. Tell it first of those
   * that the user has moved elsewhere in Zotero.
   */
  private async _pushMovesOutOf(
    api: MisciteApiClient,
    libraryID: number,
    folder: MisciteCollection,
    remoteCollections: Map<string, MisciteCollection>,
    collectionKeyMap: KeyMap,
    collectionSnapshot: CollectionSyncSnapshotMap,
  ): Promise<void> {
    const inside = [...remoteCollections]
      .filter(([, { name }]) => isPathWithin(name, folder.name))
      .sort(([, a], [, b]) => a.name.length - b.name.length);
    for (const [mapKey] of inside) {
      const col = this._getLivingFolder(libraryID, collectionKeyMap[mapKey]);
      const path = col ? await this._getLocalCollectionPath(col) : "";
      if (!col || this._validateCustomCollectionPath(path)) continue;
      try {
        await this._pushFolderPath(
          api,
          mapKey,
          path,
          remoteCollections,
          collectionKeyMap,
          collectionSnapshot,
        );
      } catch (err) {
        const status = extractHttpStatus(err);
        if (status !== 404 && status !== 410) throw err; // else it is gone
      }
    }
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

  private async _addItemsToCollection(
    col: Zotero.Collection,
    itemIds: number[],
  ): Promise<void> {
    await addItemsToCollection(col, itemIds);
  }

  /** Rename and move a folder. An unlinked one of that name goes into it. */
  private async _moveFolder(
    libraryID: number,
    col: Zotero.Collection,
    parentKey: string,
    name: string,
    collectionKeyMap: KeyMap,
  ): Promise<void> {
    const twin = this._findChildFolder(
      libraryID,
      parentKey,
      name,
      collectionKeyMap,
    );
    col.name = name;
    col.parentKey = parentKey;
    await col.saveTx({ skipDateModifiedUpdate: true });
    if (twin) {
      await this._mergeCollectionIntoWinner(
        libraryID,
        twin,
        col,
        collectionKeyMap,
      );
    }
  }

  private _listChildFolders(
    libraryID: number,
    parentKey: string,
  ): Zotero.Collection[] {
    return Zotero.Collections.getByLibrary(libraryID, true).filter(
      (col) => !(col as any).deleted && col.parentKey === parentKey,
    );
  }

  /**
   * The folder of this name in another one. One that is linked is not meant: it
   * was moved here in Zotero, or away from here on the website.
   */
  private _findChildFolder(
    libraryID: number,
    parentKey: string,
    name: string,
    collectionKeyMap: KeyMap,
  ): Zotero.Collection | null {
    const linkedIds = this._collectMappedLocalIds(libraryID, collectionKeyMap);
    const wanted = normalizeCollectionSegment(name);
    return (
      this._listChildFolders(libraryID, parentKey).find(
        (col) =>
          normalizeCollectionSegment(col.name) === wanted &&
          !linkedIds.has(col.id),
      ) ?? null
    );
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
    collectionKeyMap: KeyMap,
    topLevelRootKey: string | false = false,
  ): Promise<number> {
    const linkedIds = this._collectMappedLocalIds(libraryID, collectionKeyMap);
    const collections = Zotero.Collections.getByLibrary(libraryID, true).filter(
      (col) => !linkedIds.has(col.id), // see `_findChildFolder`
    );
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

  /**
   * Tell miscite that `zItem` is the reference `mi`. If another computer was
   * faster, go on with its item if that is here, or wait (null) for Zotero Sync
   * to bring it. Without Zotero Sync every computer has a copy of its own, and
   * `mi` then says which one miscite knows.
   */
  private async _claimItemKey(
    api: MisciteApiClient,
    libraryID: number,
    mi: MisciteItem,
    zItem: Zotero.Item,
    isNew: boolean,
    forceRelink = false,
  ): Promise<Zotero.Item | null> {
    const key = normalizeZoteroKey(zItem.key);
    const payload: UpdateItemRequest = { zotero_item_key: key };
    if (forceRelink) payload.force_relink = true;
    await this._noteLinking();
    try {
      await api.updateItem(mi.id, payload);
      mi.zotero_item_key = key;
      return zItem;
    } catch (err) {
      const otherKey = readOtherKey(err);
      if (!otherKey || otherKey === key) {
        // Non-fatal: the key goes with the next edit
        log(`Non-fatal: failed to bind zotero_item_key for m${mi.id}: ${err}`);
        return zItem;
      }
      mi.zotero_item_key = otherKey;
      const winner = Zotero.Items.getByLibraryAndKey(libraryID, otherKey);
      const isHere = Boolean(winner && !winner.deleted);
      log(`Item m${mi.id} is ${otherKey} already, not ${key}`);
      if (!isHere && !isZoteroSyncConfigured()) return zItem;
      if (isNew) await this._eraseSpeculativeItem(zItem);
      return isHere ? (winner as Zotero.Item) : null;
    }
  }

  /**
   * Erase an item that this sync has just created, with its note, and keep both
   * out of Zotero's list of deleted objects, which Zotero Sync passes on.
   */
  private async _eraseSpeculativeItem(zItem: Zotero.Item): Promise<void> {
    setSuppressDeleteNotifier(true);
    try {
      const notes = zItem.getNotes().map((id) => Zotero.Items.get(id));
      for (const created of [...notes, zItem]) {
        await created.eraseTx({ skipDeleteLog: true });
      }
    } finally {
      setSuppressDeleteNotifier(false);
    }
  }

  /** Whether Zotero has the fields and folders of a reference as miscite. */
  private _isInStep(
    mi: MisciteItem,
    zItem: Zotero.Item,
    libraryID: number,
    rootColId: number,
    rootColKey: string,
  ): boolean {
    const place = [rootColId, rootColKey, libraryID] as const;
    const data = zoteroToMisciteData(zItem, { existingWorkType: mi.work_type });
    return (
      this._isItemInMisciteSubtree(zItem, ...place) &&
      hasSameFields(mi, data) &&
      sameNumberSet(
        this._getServerEditableCollectionIds(mi),
        this._getItemMisciteCollectionIds(zItem, ...place),
      )
    );
  }

  /**
   * Whether a mapped item still is the reference it was mapped to. A server
   * that was set back to a backup gives the numbers of lost items away again.
   */
  private _isStillSameItem(
    mi: MisciteItem,
    zItem: Zotero.Item,
    snap: ItemSyncSnapshotEntry | undefined,
  ): boolean {
    const boundKey = normalizeZoteroKey(mi.zotero_item_key);
    if (boundKey && boundKey === normalizeZoteroKey(zItem.key)) return true;
    if (snap?.serverUpdatedAt) {
      // It cannot be younger than its last sync
      const createdMs = parseZoteroUtcDate(mi.created_at).getTime();
      const syncedMs = parseZoteroUtcDate(snap.serverUpdatedAt).getTime();
      return createdMs <= syncedMs + 1000;
    }
    const local = zoteroToMisciteData(zItem);
    const differ = (one: string, other: string): boolean =>
      Boolean(one && other && one !== other);
    const hasOtherId =
      differ(normalizeDoi(mi.doi), normalizeDoi(local.doi)) ||
      differ(
        shortOpenAlexId(mi.openalex_id),
        shortOpenAlexId(local.openalex_id),
      );
    const titles = [mi, local].map((item) =>
      comparableFields(item).title.toLowerCase(),
    );
    return !(hasOtherId && differ(titles[0], titles[1]));
  }

  private async _pullSingleItem(
    api: MisciteApiClient,
    mi: MisciteItem,
    libraryID: number,
    itemKeyMap: KeyMap,
    itemSnapshot: ItemSyncSnapshotMap,
    pendingZoteroKeys: Record<string, string>,
    claimedKeys: Set<string>,
    dirtyCollectionKeys: Set<string>,
    dirtyCollectionTimes: Record<string, number>,
    clearedDirtyKeysFromPull: Set<string>,
    pendingItemDeleteKeys: Set<string>,
    pendingFileDeleteKeys: Set<string>,
    pushWatermarkDate: Date,
    rootColId: number,
    rootColKey: string,
    forceSave: boolean,
    arrivedColIds: Set<number>,
  ): Promise<{ created: number; updated: number; fileErrors: number }> {
    let created = 0;
    let updated = 0;
    let fileErrors = 0;

    if (mi.work_type) {
      this._knownWorkTypes.set(mi.id, mi.work_type);
    }

    const mapKey = `m${mi.id}`;
    if (pendingItemDeleteKeys.has(mapKey)) {
      this._skippedPullIds.add(mi.id);
      log(`Skipping pull for pending local item delete ${mapKey}`);
      return { created, updated, fileErrors };
    }

    const remoteZKey = normalizeZoteroKey(mi.zotero_item_key);
    // When the user asked to bring a purged item back, its old key will never
    // arrive through Zotero Sync, so do not wait for it.
    const refile = this._refileItemIds.has(mi.id);
    const zoteroSyncOn = this._awaitZoteroSync && !refile;
    const existingKey = itemKeyMap[mapKey] as string | undefined;
    let zItem: Zotero.Item | null = null;
    let newlyCreated = false;
    let newlyLinked = false;
    let localVersion = "";
    let createdData: Partial<MisciteItem> | undefined;
    let isNewPair = false;
    let fileRes: PullFilesResult | undefined;
    // Deleted on miscite and sent again, the reference has a new number: go on
    // with the record of the old one, which miscite does not know any more. It
    // says nothing about one that the website has added anew. If miscite has the
    // old one as well, the next sync makes an item of its own for it.
    const takeOver = (oldMapKey: string, isGone: boolean): void => {
      const record = itemSnapshot[oldMapKey];
      if (!isGone) {
        this._skippedPullIds.add(parseInt(oldMapKey.slice(1), 10));
      } else if (record && remoteZKey) {
        itemSnapshot[mapKey] = {
          ...record,
          serverUpdatedAt: mi.created_at,
          serverCollectionsUpdatedAt: "",
        };
      }
      delete itemKeyMap[oldMapKey];
      delete itemSnapshot[oldMapKey];
      this._dropFileMappings(oldMapKey);
      log(`Item ${oldMapKey} is ${mapKey} now`);
    };
    const findOldNumber = (key: string): string | undefined =>
      Object.keys(itemKeyMap).find((mk) => itemKeyMap[mk] === key);

    if (existingKey) {
      const found = Zotero.Items.getByLibraryAndKey(libraryID, existingKey);
      const isOtherItem =
        found &&
        !found.deleted &&
        !this._isStillSameItem(mi, found, itemSnapshot[mapKey]);
      if ((!found && refile) || isOtherItem) {
        if (isOtherItem) {
          log(`miscite gave the number of ${existingKey} to another item`);
          claimedKeys.delete(existingKey);
        }
        delete itemKeyMap[mapKey];
        delete itemSnapshot[mapKey];
        this._dropFileMappings(mapKey);
      } else if (!found || found.deleted) {
        // NEVER clear a ghost mapping and recreate a locally deleted/trashed
        // item! Phase 1 handles local delete propagation.
        claimedKeys.add(existingKey);
        this._skippedPullIds.add(mi.id);
        log(
          `Skipping pull for deleted/missing mapped item "${mi.title}"` +
            ` (${mapKey} -> ${existingKey})`,
        );
        return { created, updated, fileErrors };
      } else {
        zItem = found;
        claimedKeys.add(zItem.key);
      }
    }

    // Not locally mapped yet — try server's durable zotero_item_key first!
    if (!zItem && remoteZKey) {
      const byServerKey = Zotero.Items.getByLibraryAndKey(
        libraryID,
        remoteZKey,
      );
      if (byServerKey) {
        if (
          byServerKey.deleted &&
          getRestoredItemKeys().includes(byServerKey.key)
        ) {
          // See `_startOver`: it only has to leave the Trash, with its notes,
          // files and highlights.
          await this._takeOutOfTrash(byServerKey);
        }
        if (byServerKey.deleted && this._mustAwaitZoteroSync(mi.created_at)) {
          // Added to miscite after Zotero last synced here: on another computer
          // it was taken out of the Trash again.
          pendingZoteroKeys[mapKey] = remoteZKey;
          log(
            `Item ${mapKey} (${remoteZKey}) is in the Trash: Zotero Sync first`,
          );
          return { created, updated, fileErrors };
        }
        if (byServerKey.deleted) {
          // Arrived trashed via Zotero Sync: bind so next Phase 1 deletes on
          // server rather than recreating!
          itemKeyMap[mapKey] = byServerKey.key;
          claimedKeys.add(byServerKey.key);
          delete pendingZoteroKeys[mapKey];
          this._skippedPullIds.add(mi.id);
          log(
            `Mapped trashed Zotero-Synced item ${mapKey} -> ${byServerKey.key}` +
              ` (skipping recreation)`,
          );
          return { created, updated, fileErrors };
        }
        const oldNumber = findOldNumber(byServerKey.key);
        if (oldNumber) {
          takeOver(oldNumber, await this._isGone(api, oldNumber));
        } else if (
          zoteroSyncOn &&
          this._mayOtherDecide(mi.updated_at, mapKey in pendingZoteroKeys) &&
          !this._mayBeUnanswered(mi, byServerKey.key)
        ) {
          if (
            this._isInStep(mi, byServerKey, libraryID, rootColId, rootColKey)
          ) {
            fileRes = await pullFiles(
              api,
              mi.id,
              byServerKey,
              libraryID,
              pendingFileDeleteKeys,
              true,
            );
          }
          if (!fileRes || fileRes.isDifferent) {
            pendingZoteroKeys[mapKey] = remoteZKey;
            log(`Item ${mapKey} (${remoteZKey}) is not the same here: waiting`);
            return { created, updated, fileErrors };
          }
        }
        zItem = byServerKey;
        itemKeyMap[mapKey] = zItem.key;
        claimedKeys.add(zItem.key);
        delete pendingZoteroKeys[mapKey];
        newlyLinked = true;
        isNewPair = !itemSnapshot[mapKey];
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
      const existing = await this._findExistingItem(
        mi,
        libraryID,
        async (key) => {
          if (!claimedKeys.has(key)) return true;
          const oldNumber = findOldNumber(key);
          return Boolean(oldNumber && (await this._isGone(api, oldNumber)));
        },
      );
      const oldNumber = existing && findOldNumber(existing.key);
      if (oldNumber) takeOver(oldNumber, true);
      if (existing) {
        zItem = existing;
        log(
          `Linked miscite item ${mi.id} to existing` +
            ` Zotero item "${mi.title}" (${zItem.key})`,
        );
      } else {
        zItem = await this._createZoteroItem(mi, libraryID);
        // From here on, requests give the user time to edit it
        localVersion = getLocalVersion(zItem);
        createdData = zoteroToMisciteData(zItem, {
          existingWorkType: mi.work_type,
        });
      }
      // The item that miscite has the key of will not come here: relink
      const winner = await this._claimItemKey(
        api,
        libraryID,
        mi,
        zItem,
        !existing,
        Boolean(remoteZKey),
      );
      if (!winner) {
        pendingZoteroKeys[mapKey] = normalizeZoteroKey(mi.zotero_item_key);
        return { created, updated, fileErrors };
      }
      newlyCreated = !existing && winner === zItem;
      newlyLinked = !newlyCreated;
      isNewPair = winner === existing && !itemSnapshot[mapKey];
      zItem = winner;
      itemKeyMap[mapKey] = zItem.key;
      claimedKeys.add(zItem.key);
      delete pendingZoteroKeys[mapKey];
      if (newlyCreated) created++;
    }

    // Mapped before miscite kept the keys: this item stays, whoever is faster
    if (!newlyCreated && !newlyLinked && !remoteZKey) {
      await this._claimItemKey(api, libraryID, mi, zItem, false);
    }
    const ownKey = normalizeZoteroKey(zItem.key);
    const boundKey = normalizeZoteroKey(mi.zotero_item_key);

    const unansweredItems = getUnansweredItems();
    const sent = unansweredItems[zItem.key];
    if (sent && (itemSnapshot[mapKey] || remoteZKey === ownKey)) {
      if (itemSnapshot[mapKey] || this._mayBeUnanswered(mi, zItem.key)) {
        itemSnapshot[mapKey] = withUnanswered(mi, itemSnapshot[mapKey], sent);
      }
      delete unansweredItems[zItem.key];
      setUnansweredItems(unansweredItems);
    }
    const snap = itemSnapshot[mapKey];
    // Phase 4 linked the two after a conflict and left it to the pull to merge
    if (snap && !snap.serverUpdatedAt) isNewPair = true;
    const serverColsUpdatedAt = mi.collections_updated_at || mi.updated_at;
    const serverEditableColIds = this._getServerEditableCollectionIds(mi);
    const hasNewlyResolvedServerCol = serverEditableColIds.some((cid) =>
      arrivedColIds.has(cid),
    );
    const serverFields = fieldFingerprints(mi);
    // A field may be another one at the same time stamp: the website changed it
    // between the last pull and this connector's own write.
    const isEditedOnServer =
      mi.updated_at !== snap?.serverUpdatedAt ||
      SYNCED_FIELDS.some(
        (field) =>
          (snap.serverFields?.[field] ?? serverFields[field]) !==
          serverFields[field],
      );
    // Listed, but as the last sync left it: this connector's own write, or the
    // one listing that notes the baselines of an older version.
    const isServerUnchanged =
      Boolean(snap?.serverUpdatedAt) &&
      !isEditedOnServer &&
      !snap?.mayHaveNewFiles &&
      serverColsUpdatedAt === snap?.serverCollectionsUpdatedAt &&
      !hasNewlyResolvedServerCol &&
      !forceSave &&
      !refile &&
      !this._isFullResync;
    if (isServerUnchanged && snap?.serverFields?.title !== undefined) {
      return { created, updated, fileErrors };
    }
    // The server went back to an older backup: what it has is old, not new.
    const isServerSetBack =
      Boolean(snap?.serverUpdatedAt) &&
      parseZoteroUtcDate(mi.updated_at) <
        parseZoteroUtcDate(snap?.serverUpdatedAt);

    const localMetaChanged = snap
      ? hasLocalEdit(zItem, snap)
      : newlyLinked || getEffectiveModifiedDate(zItem) > pushWatermarkDate;
    // Of the item alone: a note or a file that was added does not make it newer.
    // One with the key that miscite has is no copy that was saved on its own.
    const localEditedAt =
      isNewPair && remoteZKey !== ownKey
        ? (getEditTime(zItem) ?? 0)
        : parseZoteroUtcDate(zItem.dateModified).getTime();
    const local =
      newlyCreated && createdData
        ? createdData
        : zoteroToMisciteData(zItem, { existingWorkType: mi.work_type });
    // Volume, pages and so on: miscite gets an edit of them, but not back what
    // another computer has corrected there
    const isDetailEdit =
      !newlyCreated &&
      !hasDetails(mi, local) &&
      (isServerSetBack || detailsFingerprint(local) !== snap?.sentDetails);
    let current = local;
    let localFields: Record<string, string> = fieldFingerprints(local);
    let needsPush = false;

    if (!newlyCreated) {
      // 3-way conflict resolution, field by field
      const plan = planPull(mi, local, snap, {
        serverMetaChanged: mi.updated_at !== snap?.serverUpdatedAt,
        localMetaChanged,
        isLater: (at) => this._onLocalClock(at) > localEditedAt,
        isServerSetBack,
        isNewPair,
      });
      // Phase 4 still has to send what the user changed here, also what is not
      // merged (volume, pages ...). A mere difference in form is no change.
      needsPush =
        (localMetaChanged || !snap || isServerSetBack || plan.hasNotesTwice) &&
        (plan.send.size > 0 || isDetailEdit);
      // Read before anything is awaited: an edit from here on is a new one.
      localVersion = getSettledVersion(zItem);
      if (isEditedOnServer || forceSave) {
        const dates = listEditDates(zItem);
        const hasChanged = await this._updateZoteroItem(zItem, mi, plan, {
          forceSave,
          fillGaps: isNewPair,
          lastNotes: snap?.serverFields?.notes,
        });
        if (hasChanged) updated++;
        // What this connector writes leaves the dates as they are
        const now = listEditDates(zItem);
        const isUntouched = Array.from(dates).every(
          ([key, date]) => (now.get(key) ?? date) === date,
        );
        current = isUntouched ? zoteroToMisciteData(zItem) : mi;
        localVersion =
          isUntouched && localVersion ? getLocalVersion(zItem) : "";
      }
      localFields = pulledLocalFields(mi, local, current, snap, plan);
    }

    // Always pull files — server may have new/replaced/auto-downloaded PDFs.
    if (!isServerUnchanged) {
      try {
        fileRes ??= await pullFiles(
          api,
          mi.id,
          zItem,
          libraryID,
          pendingFileDeleteKeys,
        );
        fileErrors += fileRes.errors;
      } catch (err) {
        // The fields are in Zotero already: the snapshot below has to say so
        log(`Failed to pull the files of item ${mi.id}: ${err}`);
        fileErrors++;
      }
    }

    // 3-way collection membership sync (NEVER unconditional!):
    // Compare editable collections against `snap.collectionIds` AND server
    // `collections_updated_at` so background enrichment/file/metadata bumps on
    // the server NEVER revert local or Zotero-Synced collection moves!
    // Also preserve collections that are not in Zotero, or have come in Phase 2a
    // only, so an in-flight Zotero-Synced folder is never treated as a local
    // removal or wiped off the server.
    const localEditableColIds = this._getItemMisciteCollectionIds(
      zItem,
      rootColId,
      rootColKey,
      libraryID,
    );
    const localColsDirtyFlag = dirtyCollectionKeys.has(zItem.key);
    const snapColIds = snap?.collectionIds ?? [];
    const effectiveLocalForDiff = sortUniqueNumbers([
      ...localEditableColIds,
      ...this._listAbsentCollections(libraryID, snapColIds),
      ...snapColIds.filter((cid) => arrivedColIds.has(cid)),
    ]);
    const localColsChanged =
      localColsDirtyFlag ||
      (snap
        ? !sameNumberSet(effectiveLocalForDiff, snap.collectionIds)
        : false);
    const serverColsChanged =
      newlyCreated ||
      !snap ||
      hasNewlyResolvedServerCol ||
      (serverColsUpdatedAt !== snap.serverCollectionsUpdatedAt &&
        !sameNumberSet(serverEditableColIds, snap.collectionIds));

    let serverEditableWins: boolean;
    if (newlyCreated || refile) {
      serverEditableWins = true;
    } else if (isServerSetBack) {
      serverEditableWins = false;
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
          this._onLocalClock(serverColsUpdatedAt) > localColTs;
      } else if (localColsDirtyFlag && !snap) {
        serverEditableWins = false;
      } else {
        serverEditableWins =
          this._onLocalClock(serverColsUpdatedAt) >
          getEffectiveModifiedDate(zItem).getTime();
      }
    } else {
      // Neither side changed relative to baseline; apply only if drifted
      serverEditableWins = !sameNumberSet(
        localEditableColIds,
        serverEditableColIds,
      );
    }

    // Until Zotero Sync has brought one of the folders that the website has
    // moved it to, it stays where it is
    if (
      serverEditableWins &&
      snap &&
      localEditableColIds.length > 0 &&
      serverEditableColIds.length > 0 &&
      this._listAbsentCollections(libraryID, serverEditableColIds).length ===
        serverEditableColIds.length
    ) {
      serverEditableWins = false;
      this._skippedPullIds.add(mi.id);
      log(`Item ${mapKey} awaits its new folder`);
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
    //   pushes the user's move! After a step back of the server, its folders
    //   are the baseline: Phase 4 sends Zotero's.
    // - If a local metadata edit remains (`needsPush`), let the item look edited
    //   so that Phase 4 pushes the user's edit!
    const inSubtree = this._isItemInMisciteSubtree(
      zItem,
      rootColId,
      rootColKey,
      libraryID,
    );
    const isOwnPub = this._hasOwnPublicationCollection(mi.collection_ids || []);
    const takesServerCols = serverEditableWins || isServerSetBack;
    itemSnapshot[mapKey] = {
      serverUpdatedAt: mi.updated_at,
      serverCollectionsUpdatedAt: takesServerCols
        ? serverColsUpdatedAt
        : (snap?.serverCollectionsUpdatedAt ?? serverColsUpdatedAt),
      collectionIds: takesServerCols
        ? serverEditableColIds
        : (snap?.collectionIds ?? serverEditableColIds),
      localVersion: needsPush ? "" : localVersion,
      inRoot: inSubtree,
      inMisciteSubtree: inSubtree,
      isOwnPublication: isOwnPub,
      serverFields,
      localFields,
      otherKey: boundKey && boundKey !== ownKey ? boundKey : undefined,
      sentDetails: isDetailEdit ? undefined : detailsFingerprint(current),
      mayHaveNewFiles: fileErrors > 0,
    };

    return { created, updated, fileErrors };
  }

  private async _pullItems(
    api: MisciteApiClient,
    libraryID: number,
    since: string,
  ): Promise<{
    created: number;
    updated: number;
    deleted: number;
    errors: number;
    failedPullKeys: Set<string>;
    serverTime: string;
  }> {
    let created = 0;
    let updated = 0;
    let deleted = 0;
    let errors = 0;
    const failedPullKeys = new Set<string>();
    const clearedDirtyKeysFromPull = new Set<string>();
    const failedPullIds = new Set<number>();
    const processedServerIds = new Set<number>();
    let serverTime = "";
    let isListComplete = false;
    let cursor: string | undefined = undefined;
    const readCursors = new Set<string>();
    let firstPage = true;

    const itemKeyMap = getKeyMap("itemKeyMap");
    const itemSnapshot = getItemSyncSnapshot();
    const pendingZoteroKeys = getPendingZoteroKeys();
    const dirtyCollectionKeys = new Set<string>(getDirtyCollectionItemKeys());
    const dirtyCollectionTimes = getDirtyCollectionItemTimes();
    const pushWatermark = getPushWatermark();
    const pushWatermarkDate = parseZoteroUtcDate(pushWatermark);

    const rootColId = await getRootCollectionID();
    const rootCol = rootColId ? Zotero.Collections.get(rootColId) : null;
    const rootColKey = rootCol?.key ?? "";

    const deleteQueue = getDeleteQueue();
    const pendingItemDeleteKeys = new Set([
      ...this._leaveAloneKeys,
      ...deleteQueue
        .filter((entry) => entry.type === "item")
        .map((entry) => entry.id),
    ]);
    const pendingFileDeleteKeys = new Set(
      deleteQueue
        .filter((entry) => entry.type === "file")
        .map((entry) => entry.id),
    );

    const prevRetryPullIds = getRetryPullIds();
    const prevRetryPullSet = new Set<number>(prevRetryPullIds);
    const arrivedColIds = new Set(getArrivedCollectionIds());

    // Zero-network local check for pendingZoteroKeys: if Zotero Sync delivered
    // a key that the other PC previously claimed, fetch the item. The pull links
    // it, or decides what it means that it is in the Trash.
    const arrivedPendingIds: number[] = [];
    for (const [mk, expectedKey] of Object.entries(pendingZoteroKeys)) {
      const arrived = Zotero.Items.getByLibraryAndKey(libraryID, expectedKey);
      if (!arrived) continue;
      arrivedPendingIds.push(parseInt(mk.slice(1), 10));
      log(`Zotero Sync has brought item ${mk}: ${arrived.key}`);
    }

    const claimedKeys = new Set<string>([
      ...Object.values(itemKeyMap).map((v) => String(v)),
      ...Object.values(pendingZoteroKeys),
    ]);
    let deletedItemIds: number[] = [];
    let deletedItemTombstones: DeletedItemTombstone[] = [];
    const from = since
      ? new Date(parseZoteroUtcDate(since).getTime() - LATE_SAVE_MS)
      : undefined;

    while (!isListComplete) {
      const response = await api.listItems(from?.toISOString(), cursor, !from);
      isListComplete = !response.has_more;

      // Preserve Page 1's pre-query server_time snapshot across all pages so
      // deletions occurring while pages 2..N download are never skipped.
      if (firstPage && response.server_time) {
        serverTime = response.server_time;
        this._setClockLead(serverTime);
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
          for (const [mk, zk] of [
            ...Object.entries(itemKeyMap),
            ...Object.entries(pendingZoteroKeys),
          ]) {
            if (!deletedMapKeys.has(mk)) {
              claimedKeys.add(String(zk));
            }
          }
        }
      }

      log(
        `API returned ${response.data.length} items` +
          ` (cursor=${cursor ?? "(none)"}, has_more=${response.has_more})`,
      );

      for (const mi of response.data) {
        processedServerIds.add(mi.id);
        this._countHandledItem();
        try {
          const itemRes = await this._pullSingleItem(
            api,
            mi,
            libraryID,
            itemKeyMap,
            itemSnapshot,
            pendingZoteroKeys,
            claimedKeys,
            dirtyCollectionKeys,
            dirtyCollectionTimes,
            clearedDirtyKeysFromPull,
            pendingItemDeleteKeys,
            pendingFileDeleteKeys,
            pushWatermarkDate,
            rootColId,
            rootColKey,
            prevRetryPullSet.has(mi.id),
            arrivedColIds,
          );
          created += itemRes.created;
          updated += itemRes.updated;
          if (itemRes.fileErrors > 0) {
            errors += itemRes.fileErrors;
            failedPullIds.add(mi.id);
            this._failedTitles.add(mi.title);
          }
        } catch (err) {
          log(`Failed to pull item ${mi.id} "${mi.title}": ${err}`);
          errors++;
          failedPullIds.add(mi.id);
          this._failedTitles.add(mi.title);
          const mappedKey = itemKeyMap[`m${mi.id}`] as string | undefined;
          if (mappedKey) failedPullKeys.add(mappedKey);
        }
      }

      // Persist keymaps & snapshots after each page
      setKeyMap("itemKeyMap", itemKeyMap);
      setItemSyncSnapshot(itemSnapshot);
      setPendingZoteroKeys(pendingZoteroKeys);

      cursor = response.next_cursor ?? undefined;
      firstPage = false;
      if (!isListComplete && (!cursor || readCursors.has(cursor))) {
        log("WARNING: miscite's list of references does not go on. Stopping");
        errors++;
        break;
      }
      if (cursor) readCursors.add(cursor);
    }

    // Retry any previously queued failed pulls, newly arrived Zotero-Synced
    // pending items, and mapped items of a collection that has come in Phase 2a.
    const arrivedColItemIds: number[] = [];
    if (arrivedColIds.size > 0) {
      for (const [mk, snap] of Object.entries(itemSnapshot)) {
        if (!mk.startsWith("m") || !itemKeyMap[mk]) continue;
        if (snap.collectionIds.some((cid) => arrivedColIds.has(cid))) {
          const parsedId = parseInt(mk.slice(1), 10);
          if (!isNaN(parsedId) && parsedId > 0) {
            arrivedColItemIds.push(parsedId);
          }
        }
      }
    }

    const deletedIdSet = new Set<number>(deletedItemIds);
    const extraFetchIds = Array.from(
      new Set<number>([
        ...prevRetryPullIds,
        ...arrivedPendingIds,
        ...arrivedColItemIds,
        ...this._refileItemIds,
      ]),
    );
    for (const retryId of extraFetchIds) {
      if (processedServerIds.has(retryId) || deletedIdSet.has(retryId)) {
        continue;
      }
      const localKey = itemKeyMap[`m${retryId}`];
      const local =
        localKey &&
        Zotero.Items.getByLibraryAndKey(libraryID, String(localKey));
      if (
        localKey &&
        (!local || local.deleted) &&
        !this._refileItemIds.has(retryId)
      ) {
        this._skippedPullIds.add(retryId); // until it is back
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
          itemSnapshot,
          pendingZoteroKeys,
          claimedKeys,
          dirtyCollectionKeys,
          dirtyCollectionTimes,
          clearedDirtyKeysFromPull,
          pendingItemDeleteKeys,
          pendingFileDeleteKeys,
          pushWatermarkDate,
          rootColId,
          rootColKey,
          isRetry,
          arrivedColIds,
        );
        created += itemRes.created;
        updated += itemRes.updated;
        if (itemRes.fileErrors > 0) {
          errors += itemRes.fileErrors;
          failedPullIds.add(retryId);
          this._failedTitles.add(mi.title);
        }
      } catch (err) {
        const status = extractHttpStatus(err);
        if (status === 404 || status === 410) {
          // Deleted a moment ago, or lost. Phase 4 sends what is in Zotero as
          // new and learns which it is.
          const mk = `m${retryId}`;
          delete itemKeyMap[mk];
          delete itemSnapshot[mk];
          delete pendingZoteroKeys[mk];
          this._dropFileMappings(mk);
          log(`Item ${retryId} is not on miscite any more (${status})`);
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

      const restoredKeys = new Set(getRestoredItemKeys());
      const removedKeys = new Set(getRemovedItemKeys());
      const lastPullMs = parseZoteroUtcDate(this._lastPull).getTime();
      setSuppressDeleteNotifier(true);
      try {
        const fileKeyMap = getFileKeyMap();
        for (const tomb of deletedItemTombstones) {
          const mapKey = `m${tomb.id}`;
          delete pendingZoteroKeys[mapKey];
          const mappedKey = itemKeyMap[mapKey] as string | undefined;
          const zoteroKey = normalizeZoteroKey(
            mappedKey || tomb.zotero_item_key || "",
          );
          if (!zoteroKey) continue;
          const forgetItem = (): void => {
            delete itemKeyMap[mapKey];
            delete itemSnapshot[mapKey];
            this._dropFileMappings(mapKey, fileKeyMap);
          };

          if (liveZoteroKeys.has(zoteroKey)) {
            forgetItem();
            log(
              `Skipping trash for ${mapKey}: item ${zoteroKey}` +
                ` is mapped to a live server item`,
            );
            continue;
          }

          let trashed = false;
          try {
            const zItem = Zotero.Items.getByLibraryAndKey(libraryID, zoteroKey);
            const isInFolder =
              zItem &&
              !zItem.deleted &&
              this._isItemInMisciteSubtree(
                zItem,
                rootColId,
                rootColKey,
                libraryID,
              );
            // Another computer had sent what the user added here before
            const isNewDelete =
              !mappedKey &&
              this._onLocalClock(tomb.deleted_at ?? "") >
                dirtyCollectionTimes[zoteroKey];
            // Unmapped, so the delete is complete here: the user has taken it
            // out of miscite.review, or has put it back since. Mapped, it may
            // have come out of the Trash before this sync could carry it out.
            // Phase 4 sends what was put back.
            const isPutBack =
              (restoredKeys.has(zoteroKey) && !isNewDelete) ||
              (!mappedKey &&
                (removedKeys.has(zoteroKey) ||
                  parseZoteroUtcDate(tomb.deleted_at).getTime() <= lastPullMs));
            if (zItem && (isPutBack || (!mappedKey && !isInFolder))) {
              forgetItem();
              continue;
            }
            const isOthers =
              !mappedKey && this._mayOtherDecide(tomb.deleted_at ?? "");
            if (
              isInFolder &&
              (isOthers || this._mustAwaitZoteroSync(tomb.deleted_at))
            ) {
              this._awaitedDeletes.push(tomb.deleted_at!);
              this._leaveAloneKeys.add(mapKey).add(zItem.key);
              log(
                `Item ${zoteroKey} was deleted on miscite: Zotero Sync first`,
              );
              continue;
            }
            if (zItem && !zItem.deleted) {
              const outcome = await this._applyServerItemDeletionLocally(
                zItem,
                rootColId,
                rootColKey,
                libraryID,
              );
              trashed = true;
              log(
                outcome === "detached"
                  ? `Detached item ${zoteroKey} from miscite.review` +
                      ` (preserved in personal collection; server item ${tomb.id} deleted)`
                  : `Trashed item ${zoteroKey}` +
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
            forgetItem();
            this._rememberRemoval(zoteroKey);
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

    // The list had everything. A mapped item that is neither there nor among
    // the deleted ones was lost on the server: Phase 4 sends it again.
    if (!since && isListComplete) {
      for (const mapKey of Object.keys(itemKeyMap)) {
        const id = parseInt(mapKey.slice(1), 10);
        if (
          processedServerIds.has(id) ||
          deletedIdSet.has(id) ||
          pendingItemDeleteKeys.has(mapKey)
        ) {
          continue;
        }
        delete itemKeyMap[mapKey];
        delete itemSnapshot[mapKey];
        this._dropFileMappings(mapKey);
        log(`Server does not list item ${id}: sending it again`);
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
    setItemSyncSnapshot(itemSnapshot);
    setPendingZoteroKeys(pendingZoteroKeys);
    setRetryPullIds([...failedPullIds, ...this._skippedPullIds]);
    if (errors === 0) setArrivedCollectionIds([]);
    return {
      created,
      updated,
      deleted,
      errors,
      failedPullKeys,
      serverTime,
    };
  }

  // ── Phase 4: Atomic Item, Collection & File Push ───────────────────

  private async _pushItems(
    api: MisciteApiClient,
    libraryID: number,
    failedPullKeys: Set<string>,
  ): Promise<{ created: number; updated: number; errors: number }> {
    let created = 0;
    let updated = 0;
    let errors = 0;

    const itemKeyMap = getKeyMap("itemKeyMap");
    const itemSnapshot = getItemSyncSnapshot();
    const pendingZoteroKeys = getPendingZoteroKeys();
    const deferredConflictKeys = getDeferredConflictKeys();
    let deferredConflictsChanged = false;
    // Deleted on the server before, and in the folder again: may be sent again
    const putBackKeys = new Set(
      [...getRestoredItemKeys(), ...getRemovedItemKeys()].map((key) =>
        normalizeZoteroKey(key),
      ),
    );
    const sentKeys = new Set<string>();
    const extraRetryPullIds = new Set<number>();
    const unansweredItems = getUnansweredItems();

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

    // Prune deferredConflictKeys entries whose local item no longer exists/is trashed
    for (const defKey of Object.keys(deferredConflictKeys)) {
      const candidate = Zotero.Items.getByLibraryAndKey(libraryID, defKey);
      if (!candidate || candidate.deleted) {
        delete deferredConflictKeys[defKey];
        deferredConflictsChanged = true;
      }
    }

    // Attachment key -> items that have it as a file; 0 if not noted yet
    const ownersOfFile = new Map<string, number[]>();
    for (const entry of Object.values(getFileKeyMap())) {
      for (const key of getFileEntryKeys(entry)) {
        const owners = ownersOfFile.get(key) ?? [];
        ownersOfFile.set(key, [...owners, getFileEntryItemId(entry) ?? 0]);
      }
    }
    const skippedFileHashes = getSkippedFileHashes();

    // Another computer has linked them, and the pull does so here
    const awaitedKeys = new Set(Object.values(pendingZoteroKeys));
    const prevRetryPushKeys = new Set<string>(getRetryPushKeys());
    const initialDirtyCollectionKeys = getDirtyCollectionItemKeys();
    const dirtyCollectionKeys = new Set<string>(initialDirtyCollectionKeys);
    const failedPushKeys = new Set<string>();
    const processedDirtyKeys = new Set<string>();

    const rootColId = await getRootCollectionID();
    const rootCol = rootColId ? Zotero.Collections.get(rootColId) : null;
    if (!rootCol) return { created, updated, errors };

    // Scan root collection, ALL descendant collections, all mapped collections,
    // AND any remaining alive mapped items in itemKeyMap (so legacy items
    // moved out of subcollections are still reconciled cleanly).
    const allItemIDs = await this._listItemIds();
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

    const pushWatermark = getPushWatermark();
    const sinceMs = floorToWholeSecondsMs(
      parseZoteroUtcDate(pushWatermark).getTime(),
    );
    // Linked in this phase: the next pull merges them before anything is sent
    const awaitsPullKeys = new Set<string>();
    const unmap = (mapKey: string): void => {
      const key = String(itemKeyMap[mapKey] ?? "");
      delete reverseMap[key];
      delete reverseMap[normalizeZoteroKey(key)];
      delete itemKeyMap[mapKey];
      delete itemSnapshot[mapKey];
      this._dropFileMappings(mapKey);
    };
    const save = (): void => {
      setKeyMap("itemKeyMap", itemKeyMap);
      setItemSyncSnapshot(itemSnapshot);
      setUnansweredItems(unansweredItems);
      setPendingZoteroKeys(pendingZoteroKeys);
      if (deferredConflictsChanged) {
        setDeferredConflictKeys(deferredConflictKeys);
      }
      if (extraRetryPullIds.size > 0) {
        setRetryPullIds([...getRetryPullIds(), ...extraRetryPullIds]);
      }
    };
    const linkForNextPull = (miscite: number, key: string): void => {
      itemKeyMap[`m${miscite}`] = key;
      reverseMap[key] = miscite;
      reverseMap[normalizeZoteroKey(key)] = miscite;
      delete pendingZoteroKeys[`m${miscite}`];
      extraRetryPullIds.add(miscite);
      awaitsPullKeys.add(key);
    };

    for (const zItem of items) {
      if (!zItem.isRegularItem()) continue;
      if (zItem.deleted) continue;
      if (failedPullKeys.has(zItem.key)) continue;
      if (awaitsPullKeys.has(zItem.key)) continue;

      const normZKey = normalizeZoteroKey(zItem.key);
      const misciteId = reverseMap[zItem.key] ?? reverseMap[normZKey];
      const mapKey = misciteId ? `m${misciteId}` : "";
      if (this._leaveAloneKeys.has(mapKey || zItem.key)) continue;
      const snap = mapKey ? itemSnapshot[mapKey] : undefined;
      const title = readField(zItem, "title") || UNTITLED;
      const isUnmapped = !misciteId;
      if (isUnmapped && awaitedKeys.has(normZKey)) continue;
      const isRetry = prevRetryPushKeys.has(zItem.key);

      // The second copy of a reference that is on miscite stays in Zotero and
      // is not sent, for as long as both are there and are the same work.
      const deferral = isUnmapped ? deferredConflictKeys[normZKey] : undefined;
      if (deferral) {
        const kept = Zotero.Items.getByLibraryAndKey(
          libraryID,
          deferral.winnerKey,
        );
        const isDuplicate =
          kept &&
          !kept.deleted &&
          itemKeyMap[deferral.mapKey] === kept.key &&
          isSameWork(zoteroToMisciteData(zItem), zoteroToMisciteData(kept));
        if (isDuplicate) this._duplicateTitles.push(title);
        if (isDuplicate || (!kept && pendingZoteroKeys[deferral.mapKey])) {
          processedDirtyKeys.add(zItem.key);
          log(
            `Skipping "${title}" (${zItem.key}): ${deferral.mapKey} is` +
              ` ${deferral.winnerKey}` +
              (isDuplicate ? "" : ", which Zotero Sync still has to bring"),
          );
          continue;
        }
        delete deferredConflictKeys[normZKey];
        deferredConflictsChanged = true;
      }

      const localEditableColIds = this._getItemMisciteCollectionIds(
        zItem,
        rootColId,
        rootCol.key,
        libraryID,
      );
      // Preserve server editable collections whose folder is not in Zotero, e.g.
      // still awaiting Zotero Sync, so Phase 4 never wipes them off the server!
      const absentColIds = snap
        ? this._listAbsentCollections(libraryID, snap.collectionIds)
        : [];
      const effectiveOutgoingColIds = sortUniqueNumbers([
        ...localEditableColIds,
        ...absentColIds,
      ]);
      // Guard: if the item sits in a folder inside miscite.review that miscite
      // has not got yet (e.g. POST /collections failed or 409'd), do NOT push
      // folders without it, nor an item that is on miscite into Unfiled only
      // because miscite rejects the name of its folder.
      const isInRejectedCol = zItem
        .getCollections()
        .some((id) => this._rejectedColIds.has(id));
      const holdsFolders =
        this._isInUnsentCollection(zItem, rootColId, rootCol.key, libraryID) ||
        (!isUnmapped &&
          isInRejectedCol &&
          effectiveOutgoingColIds.length === 0);
      if (isUnmapped && holdsFolders) {
        log(
          `Deferring push for unmapped item "${title}" (${zItem.key}):` +
            ` target subcollection under miscite.review is not yet mapped`,
        );
        continue;
      }

      const isCollectionDirty = holdsFolders
        ? false
        : dirtyCollectionKeys.has(zItem.key) ||
          (snap
            ? !sameNumberSet(effectiveOutgoingColIds, snap.collectionIds)
            : false);

      const localMetaChanged = snap
        ? hasLocalEdit(zItem, snap)
        : floorToWholeSecondsMs(getEffectiveModifiedDate(zItem).getTime()) >
          sinceMs;

      const mappedFileKeys = new Set(
        zItem
          .getAttachments()
          .map((id) => Zotero.Items.get(id)?.key ?? "")
          .filter((key) =>
            ownersOfFile
              .get(key)
              ?.some((owner) => !owner || owner === misciteId),
          ),
      );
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
        // Auto-migrate existing v0.3.1 items: strip redundant direct `rootCol`
        // membership whenever the item already lives in >=1 subcollection under
        // `miscite.review` (or file rootCol-only items into Unfiled so moving
        // an item out of its subcollection never bounces back into Unfiled!).
        if (misciteId) {
          const hasNonRoot = this._hasNonRootMisciteCollection(
            zItem,
            rootColId,
            rootCol.key,
            libraryID,
          );
          if (hasNonRoot && rootCol.hasItem(zItem.id)) {
            setSuppressDeleteNotifier(true);
            try {
              zItem.removeFromCollection(rootColId);
              await zItem.saveTx({ skipDateModifiedUpdate: true });
            } catch (migErr) {
              log(
                `Failed stripping redundant rootCol from ${zItem.key}: ${migErr}`,
              );
            } finally {
              setSuppressDeleteNotifier(false);
            }
          } else if (
            !hasNonRoot &&
            rootCol.hasItem(zItem.id) &&
            absentColIds.length === 0 &&
            !snap?.isOwnPublication
          ) {
            try {
              await this._syncItemCollections(
                { id: misciteId, collection_ids: [] },
                zItem.key,
                libraryID,
                { applyEditable: true },
              );
            } catch (migErr) {
              log(
                `Failed migrating rootCol-only item ${zItem.key} to Unfiled: ${migErr}`,
              );
            }
          }
          if (snap) {
            const inSubtree = this._isItemInMisciteSubtree(
              zItem,
              rootColId,
              rootCol.key,
              libraryID,
            );
            snap.inRoot = inSubtree;
            snap.inMisciteSubtree = inSubtree;
          }
        }
        continue;
      }
      this._countHandledItem();

      // Both are read before anything is awaited: an edit that the user makes
      // while this item is sent has another version, and goes with the next sync.
      const data = zoteroToMisciteData(zItem, {
        hadSyncedNote: Boolean(snap?.localFields.notes),
        existingWorkType: misciteId
          ? (this._knownWorkTypes.get(misciteId) ?? null)
          : null,
      });
      const localVersion = getSettledVersion(zItem);

      try {
        let targetMisciteId: number;
        let serverItemResp: MisciteItem | undefined;
        let serverUpdatedAt = "";
        let changes: UpdateItemRequest = {};
        // miscite may have the key of the copy on another computer. The key also
        // proves that the number still is this reference's.
        const sentKey = snap?.otherKey ?? normZKey;
        let fileErrors: number;
        let didItemWrite = false;

        if (misciteId) {
          targetMisciteId = misciteId;
          // Single atomic PUT carrying metadata + collection_ids + zotero_item_key
          // + optional clear_fields (omits collection_ids when guarding an
          // unmapped local subcollection so server preserves existing folders).
          // Nothing to say, no PUT: a new file alone, or a change of form only.
          if (localMetaChanged || !snap) changes = listChanges(data, snap);
          if (typeof changes.notes === "string") {
            const notes = await this._mergeNotes(
              api,
              misciteId,
              changes.notes,
              snap?.serverFields?.notes,
            );
            if (notes === null) {
              log(`The notes of "${title}" were edited on miscite: next pull`);
              continue;
            }
            changes.notes = notes;
          }
          if (!holdsFolders && (isCollectionDirty || !snap)) {
            changes.collection_ids = effectiveOutgoingColIds;
          }
          if (Object.keys(changes).length > 0) {
            const resp = await api.updateItem(misciteId, {
              ...changes,
              edited_at: this._readEditTime(zItem),
              zotero_item_key: sentKey,
            });
            serverItemResp = resp?.data;
            serverUpdatedAt =
              serverItemResp?.updated_at || resp?.server_time || "";
            updated++;
            didItemWrite = true;
          }

          const fileRes = await pushFiles(api, misciteId, zItem);
          fileErrors = fileRes.errors;
          if (!didItemWrite && fileRes.uploaded > 0) updated++;
        } else {
          // Single atomic POST carrying metadata + zotero_item_key +
          // collection_ids + collection_mode: "replace" (+ allow_resurrect ONLY
          // for items that the user has put back).
          const createPayload: CreateItemRequest = {
            ...data,
            title: data.title || UNTITLED,
            // If another computer has the same reference, the newer one counts
            edited_at: this._readEditTime(zItem),
            zotero_item_key: normZKey,
            collection_ids: effectiveOutgoingColIds,
            collection_mode: "replace",
          };
          if (putBackKeys.has(normZKey)) createPayload.allow_resurrect = true;

          await this._noteLinking();
          const response = await api.createItem(createPayload);
          const newItem = response.data;
          serverItemResp = newItem;
          serverUpdatedAt = newItem?.updated_at || response?.server_time || "";
          const newMapKey = `m${newItem.id}`;
          itemKeyMap[newMapKey] = zItem.key;
          reverseMap[zItem.key] = newItem.id;
          reverseMap[normZKey] = newItem.id;
          if (newItem.work_type) {
            this._knownWorkTypes.set(newItem.id, newItem.work_type);
          }
          sentKeys.add(normZKey);
          created++;
          didItemWrite = true;
          targetMisciteId = newItem.id;

          const fileRes = await pushFiles(api, newItem.id, zItem);
          fileErrors = fileRes.errors;
        }

        // Reconcile server's authoritative collection_ids (e.g. Unfiled dropped
        // or Own publications preserved) ONLY when we actually pushed the item.
        // Fallback to legacy setItemCollections ONLY if the server response
        // omitted `collection_ids` (e.g. legacy mock) and we aren't guarding an
        // unmapped local subcollection.
        let finalServerColIds: number[] | undefined =
          serverItemResp?.collection_ids;
        if (didItemWrite) {
          if (!Array.isArray(finalServerColIds) && !holdsFolders) {
            const colResp = await api.setItemCollections(
              targetMisciteId,
              effectiveOutgoingColIds,
            );
            serverUpdatedAt =
              colResp?.updated_at || colResp?.server_time || serverUpdatedAt;
            finalServerColIds = colResp?.collection_ids;
          }
          // Not if the user has moved it to another folder while it was sent
          const wasMoved = !sameNumberSet(
            localEditableColIds,
            this._getItemMisciteCollectionIds(
              zItem,
              rootColId,
              rootCol.key,
              libraryID,
            ),
          );
          if (Array.isArray(finalServerColIds) && !wasMoved) {
            await this._syncItemCollections(
              {
                id: targetMisciteId,
                collection_ids: finalServerColIds,
              } as MisciteItem,
              zItem.key,
              libraryID,
              { applyEditable: !holdsFolders },
            );
          }
        } else if (
          this._hasNonRootMisciteCollection(
            zItem,
            rootColId,
            rootCol.key,
            libraryID,
          ) &&
          rootCol.hasItem(zItem.id)
        ) {
          // Strip redundant rootCol even on file-only syncs
          setSuppressDeleteNotifier(true);
          try {
            zItem.removeFromCollection(rootColId);
            await zItem.saveTx({ skipDateModifiedUpdate: true });
          } finally {
            setSuppressDeleteNotifier(false);
          }
        }

        const finalMapKey = `m${targetMisciteId}`;
        const existingSnap = itemSnapshot[finalMapKey];
        const finalServerUpdatedAt =
          serverUpdatedAt || existingSnap?.serverUpdatedAt || "";
        const finalServerColsUpdatedAt =
          serverItemResp?.collections_updated_at ||
          serverItemResp?.updated_at ||
          existingSnap?.serverCollectionsUpdatedAt ||
          finalServerUpdatedAt;
        const storedEditableCols = Array.isArray(finalServerColIds)
          ? this._getServerEditableCollectionIds({
              collection_ids: finalServerColIds,
            } as MisciteItem)
          : holdsFolders && existingSnap
            ? existingSnap.collectionIds
            : effectiveOutgoingColIds;
        const inSubtree = this._isItemInMisciteSubtree(
          zItem,
          rootColId,
          rootCol.key,
          libraryID,
        );
        // A field that was not sent keeps its baseline: if the answer has
        // another value, the website changed it, and the next pull takes that.
        const answered = serverItemResp && fieldFingerprints(serverItemResp);
        const localFields: Record<string, string> = fieldFingerprints(data);
        const wasSent = (field: string): boolean =>
          misciteId
            ? field in changes || Boolean(changes.clear_fields?.includes(field))
            : field === "title" || Boolean(localFields[field]);
        itemSnapshot[finalMapKey] = {
          serverUpdatedAt: finalServerUpdatedAt,
          serverCollectionsUpdatedAt: finalServerColsUpdatedAt,
          collectionIds: storedEditableCols,
          localVersion,
          inRoot: inSubtree,
          inMisciteSubtree: inSubtree,
          isOwnPublication: Array.isArray(finalServerColIds)
            ? this._hasOwnPublicationCollection(finalServerColIds)
            : Boolean(existingSnap?.isOwnPublication),
          serverFields: answered
            ? Object.fromEntries(
                SYNCED_FIELDS.map((field) => [
                  field,
                  wasSent(field)
                    ? answered[field]
                    : (existingSnap?.serverFields?.[field] ?? ""),
                ]),
              )
            : existingSnap?.serverFields,
          localFields,
          otherKey: snap?.otherKey,
          sentDetails:
            !misciteId || changes.payload
              ? detailsFingerprint(data)
              : existingSnap?.sentDetails,
          // A POST may find an item that the website has got meanwhile
          mayHaveNewFiles: misciteId
            ? didItemWrite
            : serverItemResp?.created_at !== serverItemResp?.updated_at,
        };
        delete unansweredItems[zItem.key];
        // The user may close Zotero in the middle of a long upload
        if (didItemWrite && (created + updated) % 20 === 0) save();

        if (fileErrors > 0) {
          errors += fileErrors;
          failedPushKeys.add(zItem.key);
          this._failedTitles.add(title);
        } else {
          processedDirtyKeys.add(zItem.key);
        }
      } catch (err) {
        const status = extractHttpStatus(err);

        // 404 on PUT: a deleted item answers 410, so this one was not deleted.
        // The server has it under a new ID or has lost it, and Zotero may hold
        // the only copy: forget the old ID and send it again as a new item.
        if (status === 404 && misciteId) {
          unmap(mapKey);
          items.push(zItem);
          log(`Server does not know item ${misciteId}: sending it again`);
          continue;
        }

        const body = extractHttpErrorBody(err);
        // 410 Gone: deleted on the server. An unmapped item whose delete this
        // computer has carried out before is in the folder again because the
        // user put it back, or because another computer still has to carry it
        // out. Any other delete is new here: the next pull names it, and is the
        // only place that moves something to the Trash.
        if (status === 410) {
          const deletedAt =
            typeof body?.deleted_at === "string" ? body.deleted_at : "";
          const isOldDelete =
            !misciteId &&
            !putBackKeys.has(normZKey) &&
            deletedAt &&
            parseZoteroUtcDate(deletedAt) <= parseZoteroUtcDate(this._lastPull);
          if (isOldDelete && this._mayOtherDecide(deletedAt)) {
            log(`"${title}" (${zItem.key}) was deleted on miscite: waiting`);
          } else if (isOldDelete) {
            putBackKeys.add(normZKey);
            items.push(zItem);
            log(`"${title}" (${zItem.key}) was put back: sending it again`);
          } else {
            if (deletedAt) this._unseenDeletes.push(deletedAt);
            log(`"${title}" (${zItem.key}) was deleted on miscite: next pull`);
          }
          continue;
        }

        // 409 Conflict:
        // - Case B (`conflicting_item_id`): another server item has the key of
        //   `zItem` already. It is that one.
        // - Case A (`existing_zotero_item_key != normZKey` + `data`): the server
        //   item belongs to another Zotero item.
        const conflictingItemId = Number(body?.conflicting_item_id) || 0;
        const existingKey = readOtherKey(err);
        const serverData = body?.data as MisciteItem | undefined;
        if (status === 409 && conflictingItemId > 0) {
          if (misciteId) {
            unmap(mapKey);
            extraRetryPullIds.add(misciteId);
          }
          linkForNextPull(conflictingItemId, zItem.key);
          processedDirtyKeys.add(zItem.key);
          log(`"${title}" (${zItem.key}) is item ${conflictingItemId}`);
          continue;
        }
        if (existingKey && existingKey !== normZKey && serverData?.id) {
          const conflictMapKey = `m${serverData.id}`;
          const other = [existingKey, String(itemKeyMap[conflictMapKey] ?? "")]
            .filter((key) => key && key !== zItem.key)
            .map((key) => Zotero.Items.getByLibraryAndKey(libraryID, key))
            .find((item) => item);
          if (misciteId && !this._isStillSameItem(serverData, zItem, snap)) {
            // The server was set back and gave the number to another reference
            unmap(mapKey);
            items.push(zItem);
            log(
              `Item ${misciteId} is another work now: sending "${title}" anew`,
            );
            continue;
          }
          if (snap && !other && snap.otherKey !== existingKey) {
            // Each computer has a copy of its own: no need to fight for the key
            snap.otherKey = existingKey;
            items.push(zItem);
            continue;
          }
          const isSame = Boolean(misciteId) || isSameWork(data, serverData);
          const mayArrive = !other && isZoteroSyncConfigured();
          if (isSame && ((other && !other.deleted) || mayArrive)) {
            // Two Zotero items of one work, or soon to be. Neither is deleted:
            // a document may cite either, and only the user can merge them.
            if (misciteId) unmap(mapKey);
            deferredConflictKeys[normZKey] = {
              mapKey: conflictMapKey,
              winnerKey: other ? other.key : existingKey,
            };
            deferredConflictsChanged = true;
            if (!other) {
              pendingZoteroKeys[conflictMapKey] = existingKey;
            } else {
              this._duplicateTitles.push(title);
              if (itemKeyMap[conflictMapKey] !== other.key) {
                linkForNextPull(serverData.id, other.key);
              }
            }
            processedDirtyKeys.add(zItem.key);
            log(`"${title}" (${zItem.key}) is on miscite as ${existingKey}`);
            continue;
          }
          if (isSame) {
            // The other Zotero item is in the Trash, or was never here: this
            // one takes its place, and the next pull brings the two together.
            try {
              await api.updateItem(serverData.id, {
                zotero_item_key: normZKey,
                force_relink: true,
              });
              if (misciteId) {
                delete snap?.otherKey;
                items.push(zItem);
                continue;
              }
              if (itemKeyMap[conflictMapKey]) unmap(conflictMapKey);
              linkForNextPull(serverData.id, zItem.key);
              itemSnapshot[conflictMapKey] = {
                serverUpdatedAt: "", // Not merged yet
                serverCollectionsUpdatedAt: "",
                collectionIds: this._getServerEditableCollectionIds(serverData),
                localVersion: "",
                localFields: {},
                inRoot: true,
                inMisciteSubtree: true,
              };
              processedDirtyKeys.add(zItem.key);
              updated++;
              log(`Item ${serverData.id} is now "${title}" (${zItem.key})`);
              continue;
            } catch (relinkErr) {
              log(`Failed to relink item ${serverData.id}: ${relinkErr}`);
            }
          }
          // Another work, which miscite cannot tell from the one it has:
          // reported below as not synced
        }

        if (!status || status >= 500) {
          // miscite may have stored it all the same: see `withUnanswered`
          unansweredItems[zItem.key] = {
            serverUpdatedAt: new Date(
              Date.now() - this._clockLeadMs,
            ).toISOString(),
            serverCollectionsUpdatedAt: "",
            collectionIds: effectiveOutgoingColIds,
            localVersion: "",
            inRoot: true,
            inMisciteSubtree: true,
            serverFields: fieldFingerprints(data),
            localFields: fieldFingerprints(data),
            sentDetails: detailsFingerprint(data),
          };
        }
        log(`Failed to push item "${title}": ${err}`);
        errors++;
        failedPushKeys.add(zItem.key);
        this._failedTitles.add(title);
      }
    }

    save();
    setRetryPushKeys(Array.from(failedPushKeys));
    if (sentKeys.size > 0) {
      setRestoredItemKeys(
        getRestoredItemKeys().filter(
          (key) => !sentKeys.has(normalizeZoteroKey(key)),
        ),
      );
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

    return { created, updated, errors };
  }

  /**
   * The notes to send, with the blank lines that miscite has in them, or null if
   * the website has changed them since the pull. The next pull keeps both
   * versions; a PUT would replace what nobody could type again.
   */
  private async _mergeNotes(
    api: MisciteApiClient,
    misciteId: number,
    notes: string,
    base: string | undefined,
  ): Promise<string | null> {
    if (base === undefined) return notes;
    const { data } = await api.getItem(misciteId);
    if (fieldFingerprints(data).notes !== base) return null;
    return keepBlankLines(notes, data.notes ?? "");
  }

  /** Whether miscite does not have the item with this number any more. */
  private async _isGone(
    api: MisciteApiClient,
    mapKey: string,
  ): Promise<boolean> {
    try {
      await api.getItem(parseInt(mapKey.slice(1), 10));
      return false;
    } catch (err) {
      if ([404, 410].includes(extractHttpStatus(err) ?? 0)) return true;
      throw err;
    }
  }

  /**
   * Find an existing Zotero item of the same work across the user's personal
   * library, by DOI, by OpenAlex ID in Extra, then by title: one that is not
   * linked to another item of miscite.
   */
  private async _findExistingItem(
    mi: MisciteItem,
    libraryID: number,
    isFree: (key: string) => Promise<boolean>,
  ): Promise<Zotero.Item | null> {
    const search = async (
      field: string,
      operator: _ZoteroTypes.Search.Operator,
      value: string,
      work = mi,
    ): Promise<Zotero.Item | null> => {
      if (!value) return null;
      let ids: number[] = [];
      try {
        const s = new Zotero.Search();
        s.addCondition("libraryID", "is", String(libraryID));
        s.addCondition(field, operator, value);
        ids = await s.search();
      } catch (err) {
        log(`Search for ${field} "${value}" failed: ${err}`);
      }
      for (const id of ids) {
        const item = Zotero.Items.get(id);
        if (!item || !item.isRegularItem() || item.deleted) continue;
        if (!isSameWork(work, zoteroToMisciteData(item))) continue;
        if (await isFree(item.key)) return item;
      }
      return null;
    };
    const titleOf = (work: MisciteItem) => comparableFields(work).title; // "" for "Untitled"
    const former = readFormer(mi);
    return (
      (await search("DOI", "contains", normalizeDoi(mi.doi))) ||
      (await search("extra", "contains", shortOpenAlexId(mi.openalex_id))) ||
      (await search("title", "is", titleOf(mi))) ||
      (former && (await search("title", "is", titleOf(former), former)))
    );
  }

  private async _createZoteroItem(
    mi: MisciteItem,
    libraryID: number,
  ): Promise<Zotero.Item> {
    const data = misciteToZoteroData(mi);
    const itemType = (data.itemType as string) || "journalArticle";
    const item = new Zotero.Item(
      itemType as ConstructorParameters<typeof Zotero.Item>[0],
    );
    (item as unknown as Record<string, unknown>).libraryID = libraryID;

    const userExtra = mi.payload?.zotero_extra;
    if (typeof userExtra === "string") {
      data.extra = this._mergeExtraField(userExtra, String(data.extra ?? ""));
    }
    for (const [field, value] of [
      ...Object.entries(readDetails(mi)),
      ...Object.entries(data),
    ]) {
      if (field === "itemType" || field === "creators") continue;
      if (value === undefined || value === null || value === "") continue;
      try {
        item.setField(field, value as string);
      } catch {
        // Field may not be valid for this item type
      }
    }
    if (mi.source_display_name && !readVenue(item)) {
      writeVenue(item, mi.source_display_name);
    }

    if (Array.isArray(data.creators) && data.creators.length > 0) {
      item.setCreators(
        data.creators as Parameters<Zotero.Item["setCreators"]>[0],
      );
    }

    await item.saveTx();
    log(`Created Zotero item: "${mi.title}" -> ${item.key}`);

    if (mi.notes?.trim()) {
      await this._addNote(item, plainTextToNoteHtml(mi.notes));
    }
    return item;
  }

  private async _updateZoteroItem(
    zItem: Zotero.Item,
    mi: MisciteItem,
    { take, keepsNotes }: PullPlan,
    options: {
      forceSave: boolean;
      /** Also add volume, pages ... that Zotero lacks. */
      fillGaps: boolean;
      /** Fingerprint of the notes on miscite at the last sync. */
      lastNotes?: string;
    },
  ): Promise<boolean> {
    const { forceSave } = options;
    const data = misciteToZoteroData(mi);
    let fieldsChanged = false;
    const setField = (field: string, value: string): void => {
      if (readField(zItem, field) === value) return;
      try {
        zItem.setField(field, value);
        fieldsChanged = true;
      } catch {
        // Field may not be valid for this item type
      }
    };
    // The plan takes an empty value only for a field that miscite had filled
    for (const [field, syncedField] of Object.entries(SYNCED_ZOTERO_FIELDS)) {
      const value = String(data[field] ?? "");
      if (take.has(syncedField) && (value || field !== "title")) {
        setField(field, value);
      }
    }
    const venue = (mi.source_display_name || "").trim();
    if (take.has("source_display_name") && readVenue(zItem) !== venue) {
      writeVenue(zItem, venue);
      fieldsChanged = true;
    }
    if (options.fillGaps) {
      for (const [field, value] of Object.entries(readDetails(mi))) {
        if (!readField(zItem, field)) setField(field, value);
      }
    }
    if (data.extra) {
      const existing = readField(zItem, "extra");
      setField("extra", this._mergeExtraField(existing, String(data.extra)));
    }

    if (take.has("authors")) {
      zItem.setCreators(
        mergeAuthorNames(
          zItem.getCreatorsJSON() as ZoteroCreator[],
          mi.authors,
          Zotero.ItemTypes.getName(zItem.itemTypeID),
        ) as Parameters<Zotero.Item["setCreators"]>[0],
      );
      fieldsChanged = true;
    }

    if (fieldsChanged || forceSave) {
      await zItem.saveTx({ skipDateModifiedUpdate: true });
      log(`Updated Zotero item: "${mi.title}"`);
    }

    const notesChanged =
      take.has("notes") &&
      (await this._takeNotes(mi, zItem, keepsNotes, options.lastNotes));
    return fieldsChanged || forceSave || notesChanged;
  }

  /**
   * Carry an edit of the notes on the website over to the Zotero notes that it
   * is about: those that miscite had at the last sync. With `keepsNotes` the
   * user has typed here as well, or nothing is known of an earlier sync: then
   * no line of the others goes away. Returns whether a note changed.
   */
  private async _takeNotes(
    mi: MisciteItem,
    zItem: Zotero.Item,
    keepsNotes: boolean,
    lastNotes: string | undefined,
  ): Promise<boolean> {
    const incoming = (mi.notes || "").trim();
    const all = readNotes(zItem);
    const synced = findSyncedNotes(all, lastNotes);
    const isKnown = synced.length > 0;
    if (!incoming) {
      // A long text of which miscite had only the beginning is not cleared
      return joinNotes(synced).length <= MAX_NOTES_LENGTH
        ? this._writeNotes(
            zItem,
            synced.flatMap(({ notes, parts }) =>
              [...notes, ...parts].map(toTrash),
            ),
          )
        : false;
    }
    if (keepsNotes && !isKnown && containsLines(joinNotes(all), incoming)) {
      return false; // Zotero has all of it, and more
    }
    const notes = isKnown ? synced : all;
    const edits =
      isKnown || !keepsNotes || containsLines(incoming, joinNotes(all))
        ? locateNoteEdit(
            notes.map(({ text }) => text),
            incoming,
          )
        : null;
    const isRemoval = containsLines(joinNotes(notes), incoming);
    const writes = edits?.flatMap(({ index, text }) => [
      ...notes[index].notes.map((note): NoteWrite | undefined => {
        const html = note.getNote();
        const isPlain = !isFormattedNote(html);
        if (!text) return isRemoval || isPlain ? toTrash(note) : undefined;
        const edited =
          patchNoteHtml(html, text) ??
          (isPlain ? plainTextToNoteHtml(text) : null);
        return edited === null ? undefined : [note, edited];
      }),
      // Otherwise the old lines would go to miscite as a note of their own
      ...notes[index].parts
        .filter((part) => {
          const html = part.getNote();
          const isPart = isPartOfNote(noteHtmlToPlainText(html), text);
          return !isPart && !isFormattedNote(html);
        })
        .map(toTrash),
    ]);
    // Without knowing the order in which miscite has them, only one is sure
    const isClear = isKnown || (notes.length > 0 && edits && edits.length < 2);
    if (isClear && writes?.every((write) => write !== undefined)) {
      return this._writeNotes(zItem, writes);
    }
    if (notes.length > 0) {
      log(
        `Notes of item m${mi.id} changed on the website across formatting or` +
          ` several notes, or in Zotero too: adding the new text as a note`,
      );
    }
    await this._addNote(zItem, plainTextToNoteHtml(incoming));
    return true;
  }

  /**
   * Save the new HTML of each note, or move it to the Trash for null. If the
   * user has made one note of two on another computer, the one kept may be the
   * one that goes here, and Zotero Sync would leave both in the Trash. The new
   * text then gets a note of its own, unless it has pictures: they would go.
   */
  private async _writeNotes(
    zItem: Zotero.Item,
    writes: NoteWrite[],
  ): Promise<boolean> {
    const mustReplace =
      this._awaitZoteroSync &&
      writes.some(([, html]) => html === null) &&
      !writes.some(([, html]) => html?.includes("<img"));
    for (const [note, html] of writes) {
      if (html !== null && !mustReplace) {
        note.setNote(html);
        await note.saveTx({ skipDateModifiedUpdate: true });
        continue;
      }
      if (html !== null) await this._addNote(zItem, html);
      setSuppressDeleteNotifier(true);
      try {
        await Zotero.Items.trashTx(note.id);
      } finally {
        setSuppressDeleteNotifier(false);
      }
    }
    return writes.length > 0;
  }

  private async _addNote(zItem: Zotero.Item, html: string): Promise<void> {
    const note = new Zotero.Item("note");
    (note as unknown as Record<string, unknown>).libraryID = zItem.libraryID;
    note.parentKey = zItem.key;
    note.setNote(html);
    await note.saveTx({ skipDateModifiedUpdate: true });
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
    mi: Pick<MisciteItem, "id" | "collection_ids">,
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
    const rootCol = rootColId ? Zotero.Collections.get(rootColId) : null;
    const rootColKey = rootCol?.key ?? "";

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

    const desiredColIds = new Set<number>();
    let hasAbsentServerCol = false;
    for (const mcId of mi.collection_ids ?? []) {
      const col = this._getLivingFolder(
        libraryID,
        collectionKeyMap[`m${mcId}`],
      );
      if (col) desiredColIds.add(col.id);
      else hasAbsentServerCol = true;
    }

    if (applyEditable && desiredColIds.size === 0 && !hasAbsentServerCol) {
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

    // Drop hidden direct `rootCol` ("miscite.review") membership whenever the
    // item belongs to >=1 subcollection under `miscite.review` so moving an item
    // out of its subcollection to a personal folder never leaves `rootCol`
    // attached and bounces it into `Unfiled`. Keep `rootCol` ONLY transiently
    // when its folder is not in Zotero yet (zero resolved subcollections).
    if (rootColId && rootColKey) {
      const afterColIds = zItem.getCollections();
      const hasNonRootInSubtree = afterColIds.some(
        (colId) =>
          colId !== rootColId &&
          this._isCollectionInMisciteSubtree(
            colId,
            rootColId,
            rootColKey,
            libraryID,
          ),
      );
      if (hasNonRootInSubtree) {
        if (afterColIds.includes(rootColId)) {
          zItem.removeFromCollection(rootColId);
          changed = true;
        }
      } else if (
        applyEditable &&
        !afterColIds.includes(rootColId) &&
        (hasAbsentServerCol || desiredColIds.size === 0)
      ) {
        zItem.addToCollection(rootColId);
        changed = true;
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
        collectionKeyMap,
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
