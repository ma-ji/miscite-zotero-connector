/**
 * Core sync engine: pull from miscite, push from Zotero, handle deletes.
 */
import {
  MisciteApiClient,
  extractHttpStatus,
  type MisciteCollection,
  type MisciteItem,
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
  getDeleteQueue,
  getDirtyCollectionItemKeys,
  getFileEntryKey,
  getFileKeyMap,
  getKeyMap,
  getNoteKeyMap,
  getPref,
  getRetryPullIds,
  getRetryPushKeys,
  getSkippedFileHashes,
  setCollectionMetaMap,
  setDirtyCollectionItemKeys,
  setFileKeyMap,
  setKeyMap,
  setNoteKeyMap,
  setPref,
  setRetryPullIds,
  setRetryPushKeys,
  setSuppressDeleteNotifier,
  type CollectionMeta,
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

export interface SyncResult {
  created: number;
  updated: number;
  deleted: number;
  errors: number;
}

/**
 * Parse a Zotero SQLite UTC date string (`"YYYY-MM-DD HH:MM:SS"`) or an ISO
 * 8601 timestamp into a JS `Date` strictly in UTC.
 *
 * Zotero stores `dateModified` in SQLite UTC without a `Z` suffix; passing
 * `"YYYY-MM-DD HH:MM:SS"` directly to `new Date(...)` interprets it in the
 * user's LOCAL timezone, breaking push/pull comparisons for every non-UTC user.
 */
export function parseZoteroUtcDate(raw: string | undefined): Date {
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

export class SyncEngine {
  // Per-sync-cycle caches (cleared at start of each sync)
  private _managedColIds: Set<number> | null = null;
  private _unfiledColId: number | null = null;
  private _reverseColMap: Map<number, string> | null = null;
  private _knownWorkTypes: Map<number, string> = new Map();

  async sync(apiOverride?: MisciteApiClient): Promise<SyncResult> {
    // Reset per-cycle caches
    this._managedColIds = null;
    this._unfiledColId = null;
    this._reverseColMap = null;
    this._knownWorkTypes = new Map();
    const api = apiOverride ?? new MisciteApiClient();

    // Verify connection first
    log("Testing API connection...");
    const me = await api.testConnection();
    log(`Authenticated as: ${me.email}`);

    const libraryID = await getLibraryID();
    log(`Using library ID: ${libraryID}`);

    const lastSync = (getPref("lastSyncTime") as string) || "";
    log(`Last sync: ${lastSync || "(first sync)"}`);

    const result: SyncResult = {
      created: 0,
      updated: 0,
      deleted: 0,
      errors: 0,
    };

    try {
      // Phase 1: Pull collections from miscite
      log("Phase 1: Pulling collections...");
      const pullCollectionsResult = await this._pullCollections(
        api,
        libraryID,
        lastSync,
      );
      result.errors += pullCollectionsResult.errors;

      // Phase 1b: Push locally-created/renamed collections to miscite
      const pushCollectionsResult = await this._pushCollections(
        api,
        libraryID,
        pullCollectionsResult.remoteCollections,
      );
      result.errors += pushCollectionsResult.errors;

      // Phase 2: Pull items from miscite -> Zotero
      log("Phase 2: Pulling items...");
      const pullResult = await this._pullItems(api, libraryID, lastSync);
      result.created += pullResult.created;
      result.updated += pullResult.updated;
      result.deleted += pullResult.deleted;
      result.errors += pullResult.errors;
      log(
        `Pull: ${pullResult.created} created, ${pullResult.updated} updated` +
          `, ${pullResult.deleted} deleted, ${pullResult.errors} errors`,
      );

      // Capture the client-local push watermark AFTER Phase 1 + Phase 2 local
      // writes finish (so items/collections/attachments created or modified by
      // pull never exceed pushWatermark and re-push on the next sync), and
      // BEFORE Phase 3 begins (so user edits made during Phase 3 are caught
      // next cycle).
      const pushStart = new Date();

      // Phase 3: Push items from Zotero -> miscite
      // Skip items that were just pulled/linked to avoid redundant updates
      log("Phase 3: Pushing items...");
      const pushResult = await this._pushItems(
        api,
        libraryID,
        lastSync,
        pullResult.pulledKeys,
      );
      result.created += pushResult.created;
      result.updated += pushResult.updated;
      result.errors += pushResult.errors;
      log(
        `Push: ${pushResult.created} created, ${pushResult.updated} updated` +
          `, ${pushResult.errors} errors`,
      );

      // Phase 4: Process delete queue
      log("Phase 4: Processing deletes...");
      const deleteResult = await this._processDeletes(
        api,
        libraryID,
        pullCollectionsResult.remoteCollections,
      );
      result.deleted += deleteResult.deleted;
      result.errors += deleteResult.errors;
      log(
        `Deletes: ${deleteResult.deleted} deleted` +
          `, ${deleteResult.errors} errors`,
      );

      // Save server time from Page 1 of pull response ONLY when pull
      // collections AND pull items completed cleanly. When push also succeeded
      // cleanly and produced newer server-returned updated_at timestamps,
      // advance past our own Phase 3 writes to avoid redundant re-pulls.
      const pullErrors = pullCollectionsResult.errors + pullResult.errors;
      const pushErrors = pushCollectionsResult.errors + pushResult.errors;
      if (pullResult.serverTime && pullErrors === 0) {
        let nextLastSync = pullResult.serverTime;
        if (pushErrors === 0 && pushResult.maxUpdatedAt) {
          if (
            parseZoteroUtcDate(pushResult.maxUpdatedAt) >
            parseZoteroUtcDate(nextLastSync)
          ) {
            nextLastSync = pushResult.maxUpdatedAt;
          }
        }
        setPref("lastSyncTime", nextLastSync);
      } else if (pullErrors > 0) {
        log(
          `WARNING: Holding back lastSyncTime watermark due to ${pullErrors}` +
            ` pull error(s); failed items will be retried on next sync`,
        );
      }

      // Persist the client-local push watermark ONLY when push collections
      // AND push items completed cleanly.
      if (pushErrors === 0) {
        setPref("pushWatermark", pushStart.toISOString());
      } else {
        log(
          `WARNING: Holding back pushWatermark due to ${pushErrors}` +
            ` push error(s); failed items will be retried on next sync`,
        );
      }
    } catch (err) {
      result.errors++;
      throw err;
    }

    return result;
  }

  private async _pullCollections(
    api: MisciteApiClient,
    libraryID: number,
    _since: string,
  ): Promise<{
    errors: number;
    remoteCollections: Map<string, MisciteCollection>;
  }> {
    // Always fetch ALL collections (ignore `since`) so we can detect
    // server-side deletions.
    let errors = 0;
    const response = await api.listCollections();
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    const collectionMetaMap = getCollectionMetaMap();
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
    for (const mc of response.data) {
      const mapKey = `m${mc.id}`;
      remoteCollections.set(mapKey, mc);
      serverColIds.add(mapKey);
      collectionMetaMap[mapKey] = inferCollectionMeta(mc);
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
    //    of already-mapped collections when server is newer (or system).
    for (const mc of sortedRemote) {
      const mapKey = `m${mc.id}`;
      if (pendingCollectionDeleteKeys.has(mapKey)) {
        if (mc.is_system) {
          // System collections cannot be deleted on the server — immediately
          // prune the stale local delete-queue entry and recreate/remap now so
          // Phase 2 & 3 never lose Readlist/Unfiled/Own publications.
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
      if (collectionKeyMap[mapKey]) {
        try {
          const col = Zotero.Collections.get(
            collectionKeyMap[mapKey] as number,
          );
          if (!col || (col as any).deleted) {
            // Local collection was deleted or trashed — clear stale mapping
            delete collectionKeyMap[mapKey];
          } else {
            const localPath = await this._getLocalCollectionPath(col);
            const serverDate = parseZoteroUtcDate(mc.updated_at);
            const localDate = this._getZoteroModifiedDate(col);
            if (
              localPath !== mc.name &&
              (mc.is_system || serverDate > localDate)
            ) {
              await this._moveCollectionToPath(libraryID, col, pathSegments);
              log(
                `Updated collection ${mapKey}:` +
                  ` "${localPath}" -> "${mc.name}"`,
              );
            }
          }
        } catch (err) {
          log(`Failed to check/rename collection ${mapKey}: ${err}`);
          errors++;
        }
        if (collectionKeyMap[mapKey]) continue; // still mapped, skip creation
      }

      try {
        const colId = await this._ensureCollectionPath(
          libraryID,
          pathSegments,
          rootKey,
        );
        if (colId) {
          collectionKeyMap[mapKey] = colId;
          log(`Mapped collection "${mc.name}" (m${mc.id} -> ${colId})`);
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
      localColId: number;
      depth: number;
    }> = [];
    for (const mapKey of toDeleteKeys) {
      const localColId = collectionKeyMap[mapKey] as number;
      const col = Zotero.Collections.get(localColId);
      let depth = 0;
      if (col && !(col as any).deleted) {
        const lp = await this._getLocalCollectionPath(col);
        depth = this._parseCollectionPath(lp).length;
      }
      deleteTargets.push({ mapKey, localColId, depth });
    }
    deleteTargets.sort((a, b) => b.depth - a.depth);

    setSuppressDeleteNotifier(true);
    try {
      const mappedIdsAfterDelete = new Set<number>(
        Object.entries(collectionKeyMap)
          .filter(([mk]) => serverColIds.has(mk))
          .map(([, v]) => v as number),
      );

      for (const { mapKey, localColId } of deleteTargets) {
        let erased = false;
        let parentKeyForCleanup: string | false = false;
        try {
          const col = Zotero.Collections.get(localColId);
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
              `Deleted local collection ${localColId}` +
                ` (server collection ${mapKey} was removed)`,
            );
            erased = true;
          } else {
            erased = true;
          }
        } catch (err) {
          log(`Failed to delete local collection ${localColId}: ${err}`);
          errors++;
        }
        if (erased) {
          delete collectionKeyMap[mapKey];
          delete collectionMetaMap[mapKey];
          // Clean up any now-empty unmapped intermediate parent folder
          // (created solely as a container for a nested path like "A / B")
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
    this._managedColIds = null;
    this._reverseColMap = null;
    return { errors, remoteCollections };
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

  /**
   * Push locally-created and locally-renamed subcollections under
   * miscite.review to the server.
   */
  private async _pushCollections(
    api: MisciteApiClient,
    _libraryID: number,
    remoteCollectionsInput?: Map<string, MisciteCollection>,
  ): Promise<{ errors: number }> {
    let errors = 0;
    const rootColId = await getRootCollectionID();
    const rootCol = rootColId ? Zotero.Collections.get(rootColId) : null;
    if (!rootCol) return { errors };

    const collectionKeyMap = getKeyMap("collectionKeyMap");
    const collectionMetaMap = getCollectionMetaMap();
    const pushWatermark = (getPref("pushWatermark") as string) || "";
    const sinceDate = parseZoteroUtcDate(pushWatermark);
    let remoteCollections: Map<string, MisciteCollection> | null =
      remoteCollectionsInput ?? null;

    const mappedLocalIds = new Set<number>(
      Object.values(collectionKeyMap).map((v) => v as number),
    );

    // 1. Push local renames/moves for already-mapped NON-SYSTEM collections
    for (const [mapKey, localId] of Object.entries(collectionKeyMap)) {
      if (!mapKey.startsWith("m")) continue;
      const col = Zotero.Collections.get(localId as number);
      if (!col || (col as any).deleted) continue;

      const localDate = this._getZoteroModifiedDate(col);
      if (localDate <= sinceDate) continue;

      if (!remoteCollections) {
        const response = await api.listCollections();
        remoteCollections = new Map(
          response.data.map((mc) => [`m${mc.id}`, mc]),
        );
      }
      const remote = remoteCollections.get(mapKey);
      // Authoritative check: never push renames for server system collections
      if (!remote || remote.is_system) continue;

      const localPath = await this._getLocalCollectionPath(col);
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
        const updated = await api.updateCollection(misciteId, {
          name: localPath,
        });
        if (updated.data) {
          remoteCollections.set(mapKey, updated.data);
          collectionMetaMap[mapKey] = inferCollectionMeta(updated.data);
        }
        log(`Pushed collection path "${localPath}" -> ${mapKey}`);
      } catch (err) {
        const status = extractHttpStatus(err);
        if (status === 403 || status === 422) {
          // Permanent validation/policy rejection — log warning without
          // freezing pushWatermark forever.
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

    let pushed = 0;
    for (const { col, localPath } of unmappedEntries) {
      const invalidReason = this._validateCustomCollectionPath(localPath);
      if (invalidReason) {
        log(
          `Skipping unmapped collection "${localPath}": ${invalidReason}` +
            ` (items inside will still sync under their mapped ancestor)`,
        );
        continue;
      }

      try {
        const response = await api.createCollection(localPath);
        const newCol = response.data;
        const mapKey = `m${newCol.id}`;
        collectionKeyMap[mapKey] = col.id;
        collectionMetaMap[mapKey] = inferCollectionMeta(newCol);
        remoteCollections?.set(mapKey, newCol);
        pushed++;
        log(`Pushed new collection "${localPath}" -> ${mapKey}`);
      } catch (err) {
        const status = extractHttpStatus(err);
        if (status === 403 || status === 422) {
          log(
            `Skipped rejected collection "${localPath}" [HTTP ${status}]: ${err}`,
          );
        } else {
          log(`Failed to push collection "${col.name}": ${err}`);
          errors++;
        }
      }
    }

    if (pushed > 0) {
      setKeyMap("collectionKeyMap", collectionKeyMap);
      setCollectionMetaMap(collectionMetaMap);
      this._managedColIds = null;
      this._reverseColMap = null;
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

  private _getZoteroModifiedDate(obj: unknown): Date {
    const raw = (obj as { dateModified?: string }).dateModified;
    return parseZoteroUtcDate(raw);
  }

  private async _addItemsToCollection(
    col: Zotero.Collection,
    itemIds: number[],
  ): Promise<void> {
    const toAdd = itemIds.filter((id) => !col.hasItem(id));
    if (toAdd.length === 0) return;
    if (typeof (col as { addItems?: unknown }).addItems === "function") {
      await col.addItems(toAdd);
      return;
    }
    for (const itemId of toAdd) {
      await col.addItem(itemId);
    }
  }

  private async _ensureCollectionPath(
    libraryID: number,
    segments: string[],
    rootKey: string | false,
  ): Promise<number> {
    let parentKey = rootKey;
    let colId = 0;
    for (const segment of segments) {
      colId = await this._ensureChildCollection(libraryID, segment, parentKey);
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
    let parentKey: string | false = rootCol ? rootCol.key : false;
    const parentSegments = segments.slice(0, -1);
    for (const segment of parentSegments) {
      const parentId = await this._ensureChildCollection(
        libraryID,
        segment,
        parentKey,
      );
      const parent = Zotero.Collections.get(parentId);
      parentKey = parent ? parent.key : false;
    }

    const leafName = segments[segments.length - 1] || col.name;
    const targetParentKey = parentKey || false;

    // Avoid creating duplicate sibling folders if an unmapped collection with
    // the exact target name & parent already exists: absorb its items/children
    // into `col` before moving `col` into place.
    const existingAll = Zotero.Collections.getByLibrary(libraryID, true);
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    const mappedLocalIds = new Set<number>(
      Object.values(collectionKeyMap).map((v) => v as number),
    );
    for (const other of existingAll) {
      if (
        other.id !== col.id &&
        !(other as any).deleted &&
        other.name === leafName &&
        (targetParentKey === false
          ? !other.parentKey
          : other.parentKey === targetParentKey) &&
        !mappedLocalIds.has(other.id)
      ) {
        const orphanItems = other.getChildItems(true);
        if (orphanItems.length > 0) {
          await this._addItemsToCollection(col, orphanItems);
        }
        // Re-parent any child collections under the duplicate sibling
        for (const sub of existingAll) {
          if (!(sub as any).deleted && sub.parentKey === other.key) {
            sub.parentKey = col.key;
            await sub.saveTx({ skipDateModifiedUpdate: true });
          }
        }
        setSuppressDeleteNotifier(true);
        try {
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
  ): Promise<number> {
    const collections = Zotero.Collections.getByLibrary(libraryID, true);

    // 1. Exact match: same name + same parent
    for (const col of collections) {
      if (
        col.name === name &&
        !(col as any).deleted &&
        (parentKey === false ? !col.parentKey : col.parentKey === parentKey)
      ) {
        return col.id;
      }
    }

    // 2. Fuzzy match: same name under an orphaned or old "miscite.review" root
    if (parentKey) {
      for (const col of collections) {
        if (col.name !== name || (col as any).deleted || !col.parentKey) {
          continue;
        }
        let isOrphan: boolean;
        try {
          const parent = Zotero.Collections.getByLibraryAndKey(
            libraryID,
            col.parentKey,
          );
          isOrphan = !parent || parent.name === "miscite.review";
        } catch {
          isOrphan = true;
        }
        if (isOrphan) {
          log(
            `Re-parenting orphaned collection "${name}" ` +
              `from ${col.parentKey} to ${parentKey}`,
          );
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
    return col.id;
  }

  private async _pullSingleItem(
    api: MisciteApiClient,
    mi: MisciteItem,
    libraryID: number,
    itemKeyMap: KeyMap,
    noteKeyMap: Record<string, string>,
    claimedKeys: Set<string>,
    pulledKeys: Set<string>,
    pendingItemDeleteKeys: Set<string>,
    pendingFileDeleteKeys: Set<string>,
    forceSave = false,
  ): Promise<{ created: number; updated: number; fileErrors: number }> {
    let created = 0;
    let updated = 0;
    let fileErrors = 0;

    if (mi.work_type) {
      this._knownWorkTypes.set(mi.id, mi.work_type);
    }

    const mapKey = `m${mi.id}`;
    let existingKey = itemKeyMap[mapKey] as string | undefined;

    if (existingKey) {
      const zItem = Zotero.Items.getByLibraryAndKey(libraryID, existingKey);
      if (zItem && zItem.deleted) {
        claimedKeys.add(existingKey);
        log(`Skipping trashed item "${mi.title}" (${existingKey})`);
        return { created, updated, fileErrors };
      }
      if (!zItem) {
        // Local item was permanently deleted/purged. If a local delete is
        // pending for Phase 4, leave it alone; otherwise clear the ghost
        // mapping so it can be re-linked or recreated cleanly.
        if (pendingItemDeleteKeys.has(mapKey)) {
          log(`Skipping pull for pending local item delete ${mapKey}`);
          return { created, updated, fileErrors };
        }
        log(
          `Clearing stale ghost mapping ${mapKey} -> ${existingKey}` +
            ` (local Zotero item missing)`,
        );
        delete itemKeyMap[mapKey];
        delete noteKeyMap[mapKey];
        claimedKeys.delete(existingKey);
        existingKey = undefined;
      } else {
        claimedKeys.add(existingKey);
        const serverDate = parseZoteroUtcDate(mi.updated_at);
        const zoteroDate = parseZoteroUtcDate(zItem.dateModified);
        if (serverDate > zoteroDate) {
          const changed = await this._updateZoteroItem(
            zItem,
            mi,
            libraryID,
            noteKeyMap,
            forceSave,
          );
          if (changed) {
            updated++;
          }
          pulledKeys.add(existingKey);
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
        if (fileRes.downloaded > 0) {
          pulledKeys.add(existingKey);
        }
      }
    }

    if (!existingKey) {
      // Check for existing duplicate across the personal library (DOI, OpenAlex, title+year)
      const existing = await this._findExistingItem(mi, libraryID);
      if (existing && !claimedKeys.has(existing.key)) {
        itemKeyMap[mapKey] = existing.key;
        claimedKeys.add(existing.key);
        log(
          `Linked miscite item ${mi.id} to existing` +
            ` Zotero item "${mi.title}" (${existing.key})`,
        );

        const serverDate = parseZoteroUtcDate(mi.updated_at);
        const zoteroDate = parseZoteroUtcDate(existing.dateModified);
        if (serverDate > zoteroDate) {
          const changed = await this._updateZoteroItem(
            existing,
            mi,
            libraryID,
            noteKeyMap,
            forceSave,
          );
          if (changed) {
            updated++;
          }
          pulledKeys.add(existing.key);
        } else if (mi.notes) {
          // Adopt/sync note on first link if item has no local note yet
          await this._syncItemNote(mi, existing, libraryID, noteKeyMap, {
            allowClear: false,
          });
        }

        const rootColId = await getRootCollectionID();
        if (rootColId) {
          const rootCol = Zotero.Collections.get(rootColId);
          if (rootCol && !rootCol.hasItem(existing.id)) {
            await this._addItemsToCollection(rootCol, [existing.id]);
          }
        }

        const fileRes = await pullFiles(
          api,
          mi.id,
          existing,
          libraryID,
          pendingFileDeleteKeys,
        );
        fileErrors += fileRes.errors;
        if (fileRes.downloaded > 0) {
          pulledKeys.add(existing.key);
        }
      } else {
        const zItem = await this._createZoteroItem(mi, libraryID, noteKeyMap);
        if (zItem) {
          itemKeyMap[mapKey] = zItem.key;
          claimedKeys.add(zItem.key);
          pulledKeys.add(zItem.key);
          created++;

          const fileRes = await pullFiles(
            api,
            mi.id,
            zItem,
            libraryID,
            pendingFileDeleteKeys,
          );
          fileErrors += fileRes.errors;
        }
      }
    }

    const mappedKey = itemKeyMap[mapKey] as string | undefined;
    if (mappedKey) {
      await this._syncItemCollections(mi, mappedKey, libraryID);
    }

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
    pulledKeys: Set<string>;
    serverTime: string;
  }> {
    let created = 0;
    let updated = 0;
    let deleted = 0;
    let errors = 0;
    const pulledKeys = new Set<string>();
    const failedPullIds = new Set<number>();
    const processedServerIds = new Set<number>();
    let serverTime = "";
    let hasMore = true;
    let cursor: string | undefined = undefined;
    let firstPage = true;
    const itemKeyMap = getKeyMap("itemKeyMap");
    const noteKeyMap = getNoteKeyMap();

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

    // Pre-seed claimedKeys from all existing itemKeyMap values; once Page 1
    // returns deleted_ids, remove keys owned exclusively by deleted server IDs
    // so a re-created server item (same DOI/title) can re-link to the same
    // local Zotero item instead of creating a duplicate.
    const claimedKeys = new Set<string>(
      Object.values(itemKeyMap).map((v) => String(v)),
    );
    let deletedItemIds: number[] = [];

    while (hasMore) {
      const sinceParam = since || undefined;
      const response = await api.listItems(sinceParam, cursor);
      hasMore = response.has_more;

      // Preserve Page 1's pre-query server_time snapshot across all pages so
      // deletions occurring while pages 2..N download are never skipped.
      if (firstPage && response.server_time) {
        serverTime = response.server_time;
      }

      if (firstPage && response.deleted_ids?.length) {
        deletedItemIds = response.deleted_ids;
        const deletedMapKeys = new Set(deletedItemIds.map((id) => `m${id}`));
        // Rebuild claimedKeys excluding keys owned only by tombstoned server IDs
        claimedKeys.clear();
        for (const [mk, zk] of Object.entries(itemKeyMap)) {
          if (!deletedMapKeys.has(mk)) {
            claimedKeys.add(String(zk));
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
            claimedKeys,
            pulledKeys,
            pendingItemDeleteKeys,
            pendingFileDeleteKeys,
            prevRetryPullSet.has(mi.id),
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
        }
      }

      // Persist keymaps after each page
      setKeyMap("itemKeyMap", itemKeyMap);
      setNoteKeyMap(noteKeyMap);

      cursor = response.next_cursor ?? undefined;
      firstPage = false;
      if (!hasMore || !cursor) break;
    }

    // Retry any previously queued failed pulls that were not returned above
    const deletedIdSet = new Set<number>(deletedItemIds);
    for (const retryId of prevRetryPullIds) {
      if (processedServerIds.has(retryId) || deletedIdSet.has(retryId)) {
        continue;
      }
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
          claimedKeys,
          pulledKeys,
          pendingItemDeleteKeys,
          pendingFileDeleteKeys,
          true,
        );
        created += itemRes.created;
        updated += itemRes.updated;
        if (itemRes.fileErrors > 0) {
          errors += itemRes.fileErrors;
          failedPullIds.add(retryId);
        }
      } catch (err) {
        if (extractHttpStatus(err) === 404) {
          log(`Retry pull item ${retryId}: already gone (404)`);
        } else {
          log(`Failed to retry pull item ${retryId}: ${err}`);
          errors++;
          failedPullIds.add(retryId);
        }
      }
    }

    // Process server-side deletions (tombstones).
    if (deletedItemIds.length > 0) {
      const deletedMapKeys = new Set(deletedItemIds.map((id) => `m${id}`));
      // Keys currently owned by ANY non-deleted server item in itemKeyMap
      const liveZoteroKeys = new Set<string>();
      for (const [mk, zk] of Object.entries(itemKeyMap)) {
        if (!deletedMapKeys.has(mk)) {
          liveZoteroKeys.add(String(zk));
        }
      }

      setSuppressDeleteNotifier(true);
      try {
        const fileKeyMap = getFileKeyMap();
        for (const deletedId of deletedItemIds) {
          const mapKey = `m${deletedId}`;
          const zoteroKey = itemKeyMap[mapKey] as string | undefined;
          if (!zoteroKey) continue;

          // If this local item is now mapped to a live server item (e.g.,
          // deleted & re-saved with same DOI/title, even if local was newer),
          // do NOT trash it — just clean up the stale tombstone mapping.
          if (liveZoteroKeys.has(zoteroKey)) {
            delete itemKeyMap[mapKey];
            delete noteKeyMap[mapKey];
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
                  ` (server item ${deletedId} was deleted)`,
              );
            } else {
              trashed = true;
            }
          } catch (err) {
            log(`Failed to trash item for server item ${deletedId}: ${err}`);
            errors++;
          }
          if (trashed) {
            delete itemKeyMap[mapKey];
            delete noteKeyMap[mapKey];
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

    setKeyMap("itemKeyMap", itemKeyMap);
    setNoteKeyMap(noteKeyMap);
    setRetryPullIds(Array.from(failedPullIds));
    return { created, updated, deleted, errors, pulledKeys, serverTime };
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
    // Check if the note is still attached to zItem
    const noteIds =
      typeof zItem.getNotes === "function" ? zItem.getNotes() : [];
    if (noteIds.length > 0 && !noteIds.includes(tracked.id)) {
      return true;
    }
    return false;
  }

  private async _pushItems(
    api: MisciteApiClient,
    libraryID: number,
    _since: string,
    skipKeys?: Set<string>,
  ): Promise<{
    created: number;
    updated: number;
    errors: number;
    maxUpdatedAt: string;
  }> {
    let created = 0;
    let updated = 0;
    let errors = 0;
    let maxUpdatedAt = "";
    const recordServerUpdatedAt = (ts: string | undefined): void => {
      if (!ts) return;
      if (
        !maxUpdatedAt ||
        parseZoteroUtcDate(ts) > parseZoteroUtcDate(maxUpdatedAt)
      ) {
        maxUpdatedAt = ts;
      }
    };

    const itemKeyMap = getKeyMap("itemKeyMap");
    const noteKeyMap = getNoteKeyMap();

    // Build reverse map: zotero_key -> miscite_id
    const reverseMap: Record<string, number> = {};
    for (const [k, v] of Object.entries(itemKeyMap)) {
      if (k.startsWith("m")) {
        reverseMap[String(v)] = parseInt(k.slice(1), 10);
      }
    }

    // Build reverse set of mapped local attachment keys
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

    // Scan root collection, ALL descendant collections (including unmapped
    // subcollections like Readlist / Sub), and all mapped collections.
    const rootColId = await getRootCollectionID();
    const rootCol = rootColId ? Zotero.Collections.get(rootColId) : null;
    if (!rootCol) {
      return { created, updated, errors, maxUpdatedAt };
    }

    const allItemIDs = new Set<number>();
    for (const id of rootCol.getChildItems(true)) allItemIDs.add(id);
    for (const desc of rootCol.getDescendents(false, "collection")) {
      const sub = Zotero.Collections.get(desc.id);
      if (sub && !(sub as any).deleted) {
        for (const id of sub.getChildItems(true)) allItemIDs.add(id);
      }
    }
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    for (const colId of Object.values(collectionKeyMap)) {
      const sub = Zotero.Collections.get(colId as number);
      if (sub && !(sub as any).deleted) {
        for (const id of sub.getChildItems(true)) allItemIDs.add(id);
      }
    }

    const items = Array.from(allItemIDs)
      .map((id: number) => Zotero.Items.get(id))
      .filter((it): it is Zotero.Item => Boolean(it));

    const pushWatermark = (getPref("pushWatermark") as string) || "";
    const sinceDate = parseZoteroUtcDate(pushWatermark);

    for (const zItem of items) {
      if (!zItem.isRegularItem()) continue;
      if (zItem.deleted) continue;
      if (skipKeys?.has(zItem.key)) {
        processedDirtyKeys.add(zItem.key);
        continue;
      }

      const misciteId = reverseMap[zItem.key];
      const isUnmapped = !misciteId;
      const isRetry = prevRetryPushKeys.has(zItem.key);
      const isCollectionDirty = dirtyCollectionKeys.has(zItem.key);
      const trackedNoteKey = misciteId
        ? noteKeyMap[`m${misciteId}`]
        : undefined;
      const syncedNoteCleared = trackedNoteKey
        ? this._isTrackedNoteCleared(zItem, libraryID, trackedNoteKey)
        : false;
      const modified = getEffectiveModifiedDate(zItem);

      const needsPush =
        isUnmapped ||
        isRetry ||
        isCollectionDirty ||
        syncedNoteCleared ||
        modified > sinceDate ||
        (await hasSyncableUnmappedAttachment(
          zItem,
          mappedFileKeys,
          skippedFileHashes,
        ));
      if (!needsPush) continue;

      const data = zoteroToMisciteData(zItem, {
        hadSyncedNote: Boolean(trackedNoteKey),
        existingWorkType: misciteId
          ? (this._knownWorkTypes.get(misciteId) ?? null)
          : null,
      });

      try {
        let targetMisciteId: number;
        let fileErrors = 0;
        if (misciteId) {
          const resp = await api.updateItem(misciteId, data);
          recordServerUpdatedAt(resp?.data?.updated_at);
          updated++;
          targetMisciteId = misciteId;

          if (data.notes === "") {
            delete noteKeyMap[`m${misciteId}`];
          } else if (data.notes && !noteKeyMap[`m${misciteId}`]) {
            const firstNoteKey = this._firstNonEmptyNoteKey(zItem);
            if (firstNoteKey) noteKeyMap[`m${misciteId}`] = firstNoteKey;
          }

          const fileRes = await pushFiles(api, misciteId, zItem);
          fileErrors = fileRes.errors;
        } else {
          const response = await api.createItem(data as MisciteItem);
          const newItem = response.data;
          recordServerUpdatedAt(newItem?.updated_at);
          itemKeyMap[`m${newItem.id}`] = zItem.key;
          reverseMap[zItem.key] = newItem.id;
          if (newItem.work_type) {
            this._knownWorkTypes.set(newItem.id, newItem.work_type);
          }
          created++;
          targetMisciteId = newItem.id;

          if (data.notes) {
            const firstNoteKey = this._firstNonEmptyNoteKey(zItem);
            if (firstNoteKey) noteKeyMap[`m${newItem.id}`] = firstNoteKey;
          }

          const fileRes = await pushFiles(api, newItem.id, zItem);
          fileErrors = fileRes.errors;
        }

        // Push editable collection memberships (excluding membership-locked
        // server-authoritative collections like Own publications & Unfiled)
        const misciteColIds = this._getItemMisciteCollectionIds(
          zItem,
          rootColId,
          rootCol.key,
          libraryID,
        );
        const colResp = await api.setItemCollections(
          targetMisciteId,
          misciteColIds,
        );
        // Apply server's authoritative collection_ids (e.g. Unfiled dropped or
        // Own publications preserved) without bumping local dateModified.
        if (Array.isArray(colResp?.collection_ids)) {
          await this._syncItemCollections(
            {
              id: targetMisciteId,
              collection_ids: colResp.collection_ids,
            } as MisciteItem,
            zItem.key,
            libraryID,
          );
        }

        if (fileErrors > 0) {
          errors += fileErrors;
          failedPushKeys.add(zItem.key);
        } else {
          processedDirtyKeys.add(zItem.key);
        }
      } catch (err) {
        log(`Failed to push item "${zItem.getField("title")}": ${err}`);
        errors++;
        failedPushKeys.add(zItem.key);
      }
    }

    setKeyMap("itemKeyMap", itemKeyMap);
    setNoteKeyMap(noteKeyMap);
    setRetryPushKeys(Array.from(failedPushKeys));

    // Preserve failed dirty keys + any new keys added concurrently during Phase 3
    const currentDirty = getDirtyCollectionItemKeys();
    const survivingDirty = currentDirty.filter(
      (k) => !processedDirtyKeys.has(k) || failedPushKeys.has(k),
    );
    setDirtyCollectionItemKeys(survivingDirty);

    return { created, updated, errors, maxUpdatedAt };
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

  private async _processDeletes(
    api: MisciteApiClient,
    libraryID: number,
    remoteCollectionsInput?: Map<string, MisciteCollection>,
  ): Promise<{ deleted: number; errors: number }> {
    const deleteQueue = getDeleteQueue();
    if (deleteQueue.length === 0) return { deleted: 0, errors: 0 };

    const itemKeyMap = getKeyMap("itemKeyMap");
    const noteKeyMap = getNoteKeyMap();
    const fileKeyMap = getFileKeyMap();
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    const collectionMetaMap = getCollectionMetaMap();
    let deleted = 0;
    const failedEntries: typeof deleteQueue = [];
    let remoteCollections: Map<string, MisciteCollection> | null =
      remoteCollectionsInput ?? null;

    for (const entry of deleteQueue) {
      try {
        const mapKey = entry.id;
        if (!mapKey || !mapKey.startsWith("m")) continue;
        const misciteId = parseInt(mapKey.slice(1), 10);
        if (!misciteId) continue;

        if (entry.type === "item") {
          // Verify the local item is still trashed or absent (user may have
          // restored it from Zotero Trash before sync ran).
          const zKey = itemKeyMap[mapKey] as string | undefined;
          if (zKey) {
            const localItem = Zotero.Items.getByLibraryAndKey(libraryID, zKey);
            if (localItem && !localItem.deleted) {
              log(
                `Skipping server delete for item ${mapKey}:` +
                  ` local item ${zKey} was restored from Trash`,
              );
              continue;
            }
          }
          await api.deleteItem(misciteId);
          delete itemKeyMap[mapKey];
          delete noteKeyMap[mapKey];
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
          await api.deleteFile(misciteId);
          delete fileKeyMap[mapKey];
          deleted++;
        } else if (entry.type === "collection") {
          const localColId = collectionKeyMap[mapKey] as number | undefined;
          if (localColId) {
            const localCol = Zotero.Collections.get(localColId);
            if (localCol && !(localCol as any).deleted) {
              log(
                `Skipping server delete for collection ${mapKey}:` +
                  ` local collection ${localColId} still exists / was restored`,
              );
              continue;
            }
          }
          if (!remoteCollections) {
            const response = await api.listCollections();
            remoteCollections = new Map(
              response.data.map((mc) => [`m${mc.id}`, mc]),
            );
          }
          const remote = remoteCollections.get(mapKey);
          if (remote?.is_system) {
            log(`Skipped server delete for system collection ${mapKey}`);
          } else {
            await api.deleteCollection(misciteId);
            deleted++;
          }
          delete collectionKeyMap[mapKey];
          delete collectionMetaMap[mapKey];
        }
      } catch (err: any) {
        const status = extractHttpStatus(err);
        if (status === 404) {
          if (entry.type === "item") {
            delete itemKeyMap[entry.id];
            delete noteKeyMap[entry.id];
          } else if (entry.type === "file") {
            delete fileKeyMap[entry.id];
          } else if (entry.type === "collection") {
            delete collectionKeyMap[entry.id];
            delete collectionMetaMap[entry.id];
          }
          deleted++;
          log(`Delete ${entry.type} ${entry.id}: already gone (404)`);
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

    const processedIds = new Set(deleteQueue.map((e) => `${e.type}:${e.id}`));
    const currentQueue = getDeleteQueue();
    const surviving = currentQueue.filter(
      (e) => !processedIds.has(`${e.type}:${e.id}`),
    );
    const merged = [...failedEntries, ...surviving];
    setPref("deleteQueue", JSON.stringify(merged));
    return { deleted, errors: failedEntries.length };
  }

  /**
   * Find an existing Zotero item across the user's personal library matching a
   * miscite item. Tries DOI (case-insensitive, prefix-normalized), then
   * OpenAlex ID in Extra, then title + 4-digit publication year.
   */
  private async _findExistingItem(
    mi: MisciteItem,
    libraryID: number,
  ): Promise<Zotero.Item | null> {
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
  ): Promise<boolean> {
    const data = misciteToZoteroData(mi);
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

      // Non-destructive merge for bibliographic fields: never blank a
      // populated local field with an empty server value.
      if (value === undefined || value === null || value === "") continue;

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

    // Only overwrite creators when server actually has authors AND they differ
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
   * - Non-empty `mi.notes`: create or update the tracked note in place (adopting
   *   an identical existing child note on re-sync to avoid duplicates).
   * - Empty/null `mi.notes` with `allowClear=true`: explicitly trash the tracked
   *   synced note without touching unrelated user child notes.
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
      // (prevents duplicate notes after Full Re-sync).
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

    // Remote notes is empty/null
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

  private async _syncItemCollections(
    mi: MisciteItem,
    zoteroKey: string,
    libraryID: number,
  ): Promise<void> {
    const zItem = Zotero.Items.getByLibraryAndKey(libraryID, zoteroKey);
    if (!zItem) return;

    const collectionKeyMap = getKeyMap("collectionKeyMap");
    const managedIds = this._getManagedCollectionIds();
    const rootColId = await getRootCollectionID();

    const desiredColIds = new Set<number>();
    if (mi.collection_ids && mi.collection_ids.length > 0) {
      for (const mcId of mi.collection_ids) {
        const colZoteroId = collectionKeyMap[`m${mcId}`];
        if (!colZoteroId) {
          log(`No local collection mapped for miscite collection ${mcId}`);
          continue;
        }
        desiredColIds.add(colZoteroId as number);
      }
    }

    // Fallback: if no desired collections resolved, use Unfiled
    if (desiredColIds.size === 0) {
      const unfiledId = await this._getUnfiledCollectionId(libraryID);
      if (unfiledId) desiredColIds.add(unfiledId);
      log(
        `Item ${zoteroKey}: no server collections resolved, ` +
          `fallback to Unfiled (${unfiledId})`,
      );
    }

    const currentColIds: number[] = zItem.getCollections();
    let changed = false;

    for (const colId of currentColIds) {
      if (colId === rootColId) continue;
      if (!managedIds.has(colId)) continue;
      if (desiredColIds.has(colId)) continue;
      zItem.removeFromCollection(colId);
      changed = true;
    }

    const currentSet = new Set(currentColIds);
    for (const colId of desiredColIds) {
      if (!currentSet.has(colId)) {
        zItem.addToCollection(colId);
        changed = true;
        log(`Added item ${zoteroKey} to collection ${colId}`);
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

  private _getManagedCollectionIds(): Set<number> {
    if (this._managedColIds) return this._managedColIds;
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    this._managedColIds = new Set(
      Object.values(collectionKeyMap).map((v) => v as number),
    );
    return this._managedColIds;
  }

  private async _getUnfiledCollectionId(
    libraryID: number,
  ): Promise<number | null> {
    if (this._unfiledColId !== null) return this._unfiledColId;

    const collectionKeyMap = getKeyMap("collectionKeyMap");
    for (const colId of Object.values(collectionKeyMap)) {
      const col = Zotero.Collections.get(colId as number);
      if (col && !(col as any).deleted && col.name === "Unfiled") {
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
      );
      this._unfiledColId = id;
      return id;
    }

    return null;
  }

  private _getReverseCollectionMap(): Map<number, string> {
    if (this._reverseColMap) return this._reverseColMap;
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    this._reverseColMap = new Map<number, string>();
    for (const [mk, v] of Object.entries(collectionKeyMap)) {
      this._reverseColMap.set(v as number, mk);
    }
    return this._reverseColMap;
  }

  /**
   * Compute editable miscite collection IDs for a Zotero item:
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
    const reverseMap = this._getReverseCollectionMap();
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
    return result;
  }
}
