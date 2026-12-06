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
  misciteToZoteroData,
  zoteroToMisciteData,
  normalizeDoi,
} from "./field-mapper";
import { getLibraryID, getRootCollectionID } from "./library";
import { pullFiles, pushFiles } from "./file-sync";
import {
  getPref,
  setPref,
  getKeyMap,
  setKeyMap,
  getDeleteQueue,
  getRetryPullIds,
  setRetryPullIds,
  getRetryPushKeys,
  setRetryPushKeys,
  setSuppressDeleteNotifier,
  type KeyMap,
} from "./sync-state";
import { log } from "./utils";

const SYSTEM_COLLECTION_NAMES = new Set([
  "unfiled",
  "readlist",
  "own publications",
]);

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

function parseDateSafe(raw: string | undefined): Date {
  const parsed = raw ? new Date(raw) : new Date(0);
  return isNaN(parsed.getTime()) ? new Date(0) : parsed;
}

/**
 * Compute the effective local modification date of a Zotero item as
 * max(zItem.dateModified, childAttachment.dateModified for all non-deleted
 * child attachments). Adding or modifying a child attachment in Zotero does
 * not always bump the parent item's dateModified.
 */
export function getEffectiveModifiedDate(zItem: Zotero.Item): Date {
  let maxDate = parseDateSafe(
    (zItem as { dateModified?: string }).dateModified,
  );
  const attIds =
    typeof zItem.getAttachments === "function" ? zItem.getAttachments() : [];
  for (const attId of attIds) {
    const att = Zotero.Items.get(attId);
    if (!att || att.deleted) continue;
    const attDate = parseDateSafe(
      (att as { dateModified?: string }).dateModified,
    );
    if (attDate > maxDate) {
      maxDate = attDate;
    }
  }
  return maxDate;
}

async function hasUnmappedLocalAttachment(
  zItem: Zotero.Item,
  mappedFileKeys: Set<string>,
): Promise<boolean> {
  const attIds =
    typeof zItem.getAttachments === "function" ? zItem.getAttachments() : [];
  for (const attId of attIds) {
    const att = Zotero.Items.get(attId);
    if (!att || !att.isAttachment() || att.deleted) continue;
    if (mappedFileKeys.has(att.key)) continue;
    try {
      const fp = await att.getFilePathAsync();
      if (fp) return true;
    } catch {
      // File may not exist on disk
    }
  }
  return false;
}

export class SyncEngine {
  // Per-sync-cycle caches (cleared at start of each sync)
  private _managedColIds: Set<number> | null = null;
  private _unfiledColId: number | null = null;
  private _reverseColMap: Map<number, string> | null = null;

  async sync(apiOverride?: MisciteApiClient): Promise<SyncResult> {
    // Reset per-cycle caches
    this._managedColIds = null;
    this._unfiledColId = null;
    this._reverseColMap = null;
    const api = apiOverride ?? new MisciteApiClient();

    // Verify connection first
    log("Testing API connection...");
    const me = await api.testConnection();
    log(`Authenticated as: ${me.email}`);

    const libraryID = await getLibraryID();
    log(`Using library ID: ${libraryID}`);

    const lastSync = (getPref("lastSyncTime") as string) || "";
    log(`Last sync: ${lastSync || "(first sync)"}`);

    // Client-local watermark for the push gate. lastSyncTime is the SERVER
    // clock (used for the pull cursor); comparing local dateModified against
    // it would miss/re-push items under clock skew. Capture our own clock
    // BEFORE any work and persist it only after a fully successful push.
    const cycleStart = new Date();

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
      const pushCollectionsResult = await this._pushCollections(api, libraryID);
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
      const deleteResult = await this._processDeletes(api, libraryID);
      result.deleted += deleteResult.deleted;
      result.errors += deleteResult.errors;
      log(
        `Deletes: ${deleteResult.deleted} deleted` +
          `, ${deleteResult.errors} errors`,
      );

      // Save server time from pull response (drives the pull cursor only)
      // ONLY when pull collections AND pull items completed cleanly.
      const pullErrors = pullCollectionsResult.errors + pullResult.errors;
      if (pullResult.serverTime && pullErrors === 0) {
        setPref("lastSyncTime", pullResult.serverTime);
      } else if (pullErrors > 0) {
        log(
          `WARNING: Holding back lastSyncTime watermark due to ${pullErrors}` +
            ` pull error(s); failed items will be retried on next sync`,
        );
      }

      // Persist the client-local push watermark ONLY when push collections
      // AND push items completed cleanly.
      const pushErrors = pushCollectionsResult.errors + pushResult.errors;
      if (pushErrors === 0) {
        setPref("pushWatermark", cycleStart.toISOString());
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
  ): Promise<{ errors: number }> {
    // Always fetch ALL collections (ignore `since`) so we can detect
    // server-side deletions.  The collection list is small so this is
    // cheap.
    let errors = 0;
    const response = await api.listCollections();
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    const rootColId = await getRootCollectionID();
    const rootCol = Zotero.Collections.get(rootColId);
    const rootKey = rootCol ? rootCol.key : false;
    const pendingCollectionDeleteKeys = new Set(
      getDeleteQueue()
        .filter((entry) => entry.type === "collection")
        .map((entry) => entry.id),
    );

    log(
      `Collections: ${response.data.length} from server,` +
        ` ${Object.keys(collectionKeyMap).length} in keymap`,
    );

    // Build set of server collection IDs for deletion detection
    const serverColIds = new Set<string>(
      response.data.map((mc) => `m${mc.id}`),
    );

    // 1. Create / map new server collections locally, and update
    //    names of already-mapped collections if renamed on server.
    for (const mc of response.data) {
      const mapKey = `m${mc.id}`;
      if (pendingCollectionDeleteKeys.has(mapKey)) {
        log(`Skipping pull for pending local collection delete ${mapKey}`);
        continue;
      }
      const pathSegments = this._parseCollectionPath(mc.name);
      if (collectionKeyMap[mapKey]) {
        // Already mapped — check if the local collection still exists
        try {
          const col = Zotero.Collections.get(
            collectionKeyMap[mapKey] as number,
          );
          if (!col) {
            // Local collection was deleted — remove stale mapping so it
            // gets recreated below
            delete collectionKeyMap[mapKey];
          } else {
            const localPath = await this._getLocalCollectionPath(col);
            const serverDate = new Date(mc.updated_at);
            const localDate = this._getZoteroModifiedDate(col);
            if (localPath !== mc.name && serverDate > localDate) {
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

    // 2. Detect locally-mapped collections that no longer exist on the
    //    server (i.e. deleted on miscite) and remove them locally.
    //    Suppress the Notifier so eraseTx() doesn't queue spurious
    //    delete entries for server-initiated removals.
    setSuppressDeleteNotifier(true);
    try {
      for (const mapKey of Object.keys(collectionKeyMap)) {
        if (serverColIds.has(mapKey)) continue; // still exists on server

        const localColId = collectionKeyMap[mapKey] as number;
        let erased = false;
        try {
          const col = Zotero.Collections.get(localColId);
          if (col && !(col as any).deleted) {
            // Move items out of the collection before deleting it so
            // they remain in the root "miscite.review" collection.
            const childItemIds: number[] = col.getChildItems(true);
            if (childItemIds.length > 0 && rootColId) {
              const rootCol = Zotero.Collections.get(rootColId);
              if (rootCol) {
                for (const itemId of childItemIds) {
                  if (!rootCol.hasItem(itemId)) {
                    rootCol.addItem(itemId);
                  }
                }
                await rootCol.saveTx();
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
        }
      }
    } finally {
      setSuppressDeleteNotifier(false);
    }

    setKeyMap("collectionKeyMap", collectionKeyMap);
    return { errors };
  }

  /**
   * Push locally-created subcollections under miscite.review to the
   * server.  Any child collection of the root that is NOT already in
   * collectionKeyMap is treated as new and created on the server.
   */
  private async _pushCollections(
    api: MisciteApiClient,
    _libraryID: number,
  ): Promise<{ errors: number }> {
    let errors = 0;
    const rootColId = await getRootCollectionID();
    const rootCol = rootColId ? Zotero.Collections.get(rootColId) : null;
    if (!rootCol) return { errors };

    const collectionKeyMap = getKeyMap("collectionKeyMap");
    // Compare local collection dateModified against the CLIENT-LOCAL
    // pushWatermark (never server lastSyncTime) to avoid clock-skew bugs.
    const pushWatermark = (getPref("pushWatermark") as string) || "";
    const sinceDate = pushWatermark ? new Date(pushWatermark) : new Date(0);
    let remoteCollections: Map<string, MisciteCollection> | null = null;

    // Build reverse map: local Zotero collection ID → miscite map key
    const mappedLocalIds = new Set<number>(
      Object.values(collectionKeyMap).map((v) => v as number),
    );

    // Push local renames/moves for already-mapped collections when the
    // local nested path is newer than the client-local push watermark.
    for (const [mapKey, localId] of Object.entries(collectionKeyMap)) {
      if (!mapKey.startsWith("m")) continue;
      const col = Zotero.Collections.get(localId as number);
      if (!col || (col as any).deleted) continue;

      const localDate = this._getZoteroModifiedDate(col);
      if (localDate <= sinceDate) continue;

      const localPath = await this._getLocalCollectionPath(col);
      if (!localPath || this._isSystemCollectionPath(localPath)) continue;

      if (!remoteCollections) {
        const response = await api.listCollections();
        remoteCollections = new Map(
          response.data.map((mc) => [`m${mc.id}`, mc]),
        );
      }
      const remote = remoteCollections.get(mapKey);
      if (!remote || remote.name === localPath) continue;

      try {
        const misciteId = parseInt(mapKey.slice(1), 10);
        await api.updateCollection(misciteId, { name: localPath });
        log(`Pushed collection path "${localPath}" -> ${mapKey}`);
      } catch (err) {
        log(`Failed to update collection ${mapKey}: ${err}`);
        errors++;
      }
    }

    // Get descendant collections of the root
    const childColIds = rootCol
      .getDescendents(false, "collection")
      .map((desc) => desc.id);
    let pushed = 0;

    for (const colId of childColIds) {
      if (mappedLocalIds.has(colId)) continue; // already mapped
      const col = Zotero.Collections.get(colId);
      if (!col || (col as any).deleted) continue;

      try {
        const localPath = await this._getLocalCollectionPath(col);
        if (!localPath || this._isSystemCollectionPath(localPath)) continue;

        const response = await api.createCollection(localPath);
        const newCol = response.data;
        collectionKeyMap[`m${newCol.id}`] = colId;
        pushed++;
        log(`Pushed new collection "${localPath}" -> m${newCol.id}`);
      } catch (err) {
        log(`Failed to push collection "${col.name}": ${err}`);
        errors++;
      }
    }

    if (pushed > 0) {
      setKeyMap("collectionKeyMap", collectionKeyMap);
      // Reset managed-collection cache since keymap changed
      this._managedColIds = null;
      this._reverseColMap = null;
    }

    return { errors };
  }

  private _parseCollectionPath(path: string): string[] {
    const parts = path
      .split(COLLECTION_PATH_SEPARATOR)
      .map((part) => part.trim())
      .filter(Boolean);
    return parts.length > 0 ? parts : [path.trim()];
  }

  private _isSystemCollectionPath(path: string): boolean {
    return SYSTEM_COLLECTION_NAMES.has(path.trim().toLowerCase());
  }

  private _getZoteroModifiedDate(obj: unknown): Date {
    const raw = (obj as { dateModified?: string }).dateModified;
    const parsed = raw ? new Date(raw) : new Date(0);
    return isNaN(parsed.getTime()) ? new Date(0) : parsed;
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
    col.name = leafName;
    (col as any).parentKey = parentKey || false;
    await col.saveTx();
  }

  private async _getLocalCollectionPath(
    col: Zotero.Collection,
  ): Promise<string> {
    const rootColId = await getRootCollectionID();
    const rootCol = Zotero.Collections.get(rootColId);
    if (!rootCol) return col.name;

    const segments: string[] = [col.name];
    let parentKey = col.parentKey;
    while (parentKey && parentKey !== rootCol.key) {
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
    // recursive=true to include child collections (not just top-level)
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

    // 2. Fuzzy match: same name under a different "miscite.review" parent.
    //    This handles the case where the root collection was deleted and
    //    recreated (new key), leaving orphaned subcollections under the
    //    old parent.  Re-parent instead of creating a duplicate.
    if (parentKey) {
      for (const col of collections) {
        if (col.name !== name || (col as any).deleted || !col.parentKey) {
          continue;
        }
        // Check whether the current parent is (or was) a miscite root
        let isOrphan: boolean;
        try {
          const parent = Zotero.Collections.getByLibraryAndKey(
            libraryID,
            col.parentKey,
          );
          // Parent gone → orphan; parent is a miscite root → adopt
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
          await col.saveTx();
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
    claimedKeys: Set<string>,
    pulledKeys: Set<string>,
  ): Promise<{ created: number; updated: number; fileErrors: number }> {
    let created = 0;
    let updated = 0;
    let fileErrors = 0;

    const mapKey = `m${mi.id}`;
    const existingKey = itemKeyMap[mapKey] as string | undefined;

    if (existingKey) {
      // Update existing Zotero item
      claimedKeys.add(existingKey);
      const zItem = Zotero.Items.getByLibraryAndKey(libraryID, existingKey);
      if (zItem && zItem.deleted) {
        log(`Skipping trashed item "${mi.title}" (${existingKey})`);
        return { created, updated, fileErrors };
      }
      if (zItem) {
        const serverDate = new Date(mi.updated_at);
        const zoteroDate = new Date(zItem.dateModified);
        if (serverDate > zoteroDate) {
          await this._updateZoteroItem(zItem, mi);
          updated++;
          pulledKeys.add(existingKey);
        }
        // Always pull files — server may have new files (e.g.
        // auto-downloaded PDFs) without updating item metadata.
        // pullFiles deduplicates via fileKeyMap + SHA256.
        const fileRes = await pullFiles(api, mi.id, zItem, libraryID);
        fileErrors += fileRes.errors;
      }
    } else {
      // Check for existing duplicate by DOI or title
      const existing = await this._findExistingItem(mi, libraryID);
      if (existing && !claimedKeys.has(existing.key)) {
        // Link to the existing item instead of creating a duplicate.
        // The claimedKeys guard prevents two server items with the
        // same title+year from both mapping to the same local item.
        itemKeyMap[mapKey] = existing.key;
        claimedKeys.add(existing.key);
        log(
          `Linked miscite item ${mi.id} to existing` +
            ` Zotero item "${mi.title}" (${existing.key})`,
        );

        const serverDate = new Date(mi.updated_at);
        const zoteroDate = new Date(existing.dateModified);
        if (serverDate > zoteroDate) {
          await this._updateZoteroItem(existing, mi);
          updated++;
          pulledKeys.add(existing.key);
        }

        // Add to miscite root collection if not already there
        const rootColId = await getRootCollectionID();
        if (rootColId) {
          const rootCol = Zotero.Collections.get(rootColId);
          if (rootCol && !rootCol.hasItem(existing.id)) {
            rootCol.addItem(existing.id);
            await rootCol.saveTx();
          }
        }

        // Pull server files for the linked item
        const fileRes = await pullFiles(api, mi.id, existing, libraryID);
        fileErrors += fileRes.errors;
      } else {
        // Create new Zotero item
        const zItem = await this._createZoteroItem(mi, libraryID);
        if (zItem) {
          itemKeyMap[mapKey] = zItem.key;
          claimedKeys.add(zItem.key);
          pulledKeys.add(zItem.key);
          created++;

          // Sync files for new item
          const fileRes = await pullFiles(api, mi.id, zItem, libraryID);
          fileErrors += fileRes.errors;
        }
      }
    }

    // Sync collection memberships for EVERY mapped item — not just
    // ones whose metadata the server won. Gating on serverWon caused
    // server-side membership changes to be dropped when local metadata
    // was newer, and the subsequent push then overwrote them. Pull runs
    // before push and mutates local memberships, so push carries the
    // merged set forward.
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
    const claimedKeys = new Set<string>();
    let deletedItemIds: number[] = [];

    while (hasMore) {
      const sinceParam = since || undefined;
      const response = await api.listItems(sinceParam, cursor);
      hasMore = response.has_more;
      if (response.server_time) serverTime = response.server_time;
      // Capture tombstone IDs from the first page only (the server returns
      // deleted_ids exclusively when no cursor has been supplied yet).
      if (firstPage && response.deleted_ids?.length) {
        deletedItemIds = response.deleted_ids;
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
            claimedKeys,
            pulledKeys,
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

      // Persist keymap after each page so progress is not lost on
      // network failure during subsequent pages
      setKeyMap("itemKeyMap", itemKeyMap);

      // Advance the keyset cursor for the next page.
      cursor = response.next_cursor ?? undefined;
      firstPage = false;
      if (!hasMore) break;
    }

    // Retry any previously queued failed pulls that were not already returned
    // in the incremental listItems response above (and are not server-deleted).
    const prevRetryPullIds = getRetryPullIds();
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
          claimedKeys,
          pulledKeys,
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
    // Suppress the Notifier so it doesn't queue spurious delete entries
    // for items we're trashing on behalf of the server.
    if (deletedItemIds.length > 0) {
      setSuppressDeleteNotifier(true);
      try {
        const fileKeyMap = getKeyMap("fileKeyMap");
        for (const deletedId of deletedItemIds) {
          const mapKey = `m${deletedId}`;
          const zoteroKey = itemKeyMap[mapKey] as string | undefined;
          if (!zoteroKey) continue;

          // If this local item was just re-linked to a different server
          // item (e.g. deleted then re-added with same DOI/title), don't
          // trash it — just clean up the stale keymap entry.
          if (pulledKeys.has(zoteroKey)) {
            delete itemKeyMap[mapKey];
            log(
              `Skipping trash for ${mapKey}: item ${zoteroKey}` +
                ` was re-linked to a current server item`,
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
                    if (fv === att.key) delete fileKeyMap[fk];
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
            deleted++;
          }
        }
        setKeyMap("fileKeyMap", fileKeyMap);
        if (deleted > 0) {
          log(`Processed ${deleted} server-side item deletions`);
        }
      } finally {
        setSuppressDeleteNotifier(false);
      }
    }

    setKeyMap("itemKeyMap", itemKeyMap);
    setRetryPullIds(Array.from(failedPullIds));
    return { created, updated, deleted, errors, pulledKeys, serverTime };
  }

  private async _pushItems(
    api: MisciteApiClient,
    libraryID: number,
    _since: string,
    skipKeys?: Set<string>,
  ): Promise<{ created: number; updated: number; errors: number }> {
    let created = 0;
    let updated = 0;
    let errors = 0;
    const itemKeyMap = getKeyMap("itemKeyMap");

    // Build reverse map: zotero_key -> miscite_id
    const reverseMap: Record<string, number> = {};
    for (const [k, v] of Object.entries(itemKeyMap)) {
      if (k.startsWith("m")) {
        reverseMap[String(v)] = parseInt(k.slice(1), 10);
      }
    }

    // Build reverse set of mapped local attachment keys so unmapped local
    // files on disk trigger a push even if parent dateModified did not bump.
    const fileKeyMap = getKeyMap("fileKeyMap");
    const mappedFileKeys = new Set<string>(
      Object.values(fileKeyMap).map((v) => String(v)),
    );

    const prevRetryPushKeys = new Set<string>(getRetryPushKeys());
    const failedPushKeys = new Set<string>();

    // Get items from root collection and all managed subcollections
    const rootColId = await getRootCollectionID();
    const rootCol = rootColId ? Zotero.Collections.get(rootColId) : null;
    if (!rootCol) return { created, updated, errors };

    const allItemIDs = new Set<number>();
    for (const id of rootCol.getChildItems(true)) allItemIDs.add(id);
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    for (const colId of Object.values(collectionKeyMap)) {
      const sub = Zotero.Collections.get(colId as number);
      if (sub) {
        for (const id of sub.getChildItems(true)) allItemIDs.add(id);
      }
    }

    const items = Array.from(allItemIDs)
      .map((id: number) => Zotero.Items.get(id))
      .filter(Boolean);
    // Gate pushes on the CLIENT-LOCAL watermark, not the server `since`:
    // zItem.dateModified is the local clock, so comparing it against the
    // server clock would miss/re-push items under skew.
    const pushWatermark = (getPref("pushWatermark") as string) || "";
    const sinceDate = pushWatermark ? new Date(pushWatermark) : new Date(0);

    for (const zItem of items) {
      if (!zItem.isRegularItem()) continue;
      if (zItem.deleted) continue; // skip trashed items
      // Skip items just pulled/linked from server in this sync cycle
      if (skipKeys?.has(zItem.key)) continue;

      const isRetry = prevRetryPushKeys.has(zItem.key);
      const modified = getEffectiveModifiedDate(zItem);
      const needsPush =
        isRetry ||
        modified > sinceDate ||
        (await hasUnmappedLocalAttachment(zItem, mappedFileKeys));
      if (!needsPush) continue;

      const misciteId = reverseMap[zItem.key];
      const data = zoteroToMisciteData(zItem);

      try {
        let targetMisciteId: number;
        let fileErrors = 0;
        if (misciteId) {
          // Update existing miscite item if Zotero is newer
          await api.updateItem(misciteId, data);
          updated++;
          targetMisciteId = misciteId;

          // Push files
          const fileRes = await pushFiles(api, misciteId, zItem);
          fileErrors = fileRes.errors;
        } else {
          // Create new miscite item
          const response = await api.createItem(data as MisciteItem);
          const newItem = response.data;
          itemKeyMap[`m${newItem.id}`] = zItem.key;
          reverseMap[zItem.key] = newItem.id;
          created++;
          targetMisciteId = newItem.id;

          // Push files
          const fileRes = await pushFiles(api, newItem.id, zItem);
          fileErrors = fileRes.errors;
        }

        // Push collection memberships
        const misciteColIds = this._getItemMisciteCollectionIds(zItem);
        await api.setItemCollections(targetMisciteId, misciteColIds);

        if (fileErrors > 0) {
          errors += fileErrors;
          failedPushKeys.add(zItem.key);
        }
      } catch (err) {
        log(`Failed to push item "${zItem.getField("title")}": ${err}`);
        errors++;
        failedPushKeys.add(zItem.key);
      }
    }

    setKeyMap("itemKeyMap", itemKeyMap);
    setRetryPushKeys(Array.from(failedPushKeys));
    return { created, updated, errors };
  }

  private async _processDeletes(
    api: MisciteApiClient,
    _libraryID: number,
  ): Promise<{ deleted: number; errors: number }> {
    const deleteQueue = getDeleteQueue();
    if (deleteQueue.length === 0) return { deleted: 0, errors: 0 };

    const itemKeyMap = getKeyMap("itemKeyMap");
    const fileKeyMap = getKeyMap("fileKeyMap");
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    let deleted = 0;
    const failedEntries: typeof deleteQueue = [];
    let remoteCollections: Map<string, MisciteCollection> | null = null;

    for (const entry of deleteQueue) {
      try {
        // entry.id is now the miscite map key (e.g. "m123")
        const mapKey = entry.id;
        if (!mapKey || !mapKey.startsWith("m")) continue;
        const misciteId = parseInt(mapKey.slice(1), 10);
        if (!misciteId) continue;

        if (entry.type === "item") {
          await api.deleteItem(misciteId);
          delete itemKeyMap[mapKey];
          deleted++;
        } else if (entry.type === "file") {
          await api.deleteFile(misciteId);
          delete fileKeyMap[mapKey];
          deleted++;
        } else if (entry.type === "collection") {
          if (!remoteCollections) {
            const response = await api.listCollections();
            remoteCollections = new Map(
              response.data.map((mc) => [`m${mc.id}`, mc]),
            );
          }
          const remote = remoteCollections.get(mapKey);
          // The server is the source of truth on system status — name-based
          // fallback would incorrectly protect user-owned collections that
          // happen to share a reserved name.
          if (remote?.is_system) {
            log(`Skipped server delete for system collection ${mapKey}`);
          } else {
            await api.deleteCollection(misciteId);
            deleted++;
          }
          delete collectionKeyMap[mapKey];
        }
      } catch (err: any) {
        // Treat 404 as success — the item/collection is already gone
        const status = extractHttpStatus(err);
        if (status === 404) {
          if (entry.type === "item") {
            delete itemKeyMap[entry.id];
          } else if (entry.type === "file") {
            delete fileKeyMap[entry.id];
          } else if (entry.type === "collection") {
            delete collectionKeyMap[entry.id];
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
    setKeyMap("fileKeyMap", fileKeyMap);
    setKeyMap("collectionKeyMap", collectionKeyMap);
    // Replace the queue with failed entries + any entries the Notifier
    // added while we were processing (between getDeleteQueue and now).
    // This avoids the race where clearing the entire queue would wipe
    // entries that the Notifier wrote during our async processing.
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
   * Find an existing Zotero item matching a miscite item.
   * Tries DOI first, then falls back to title + publication year.
   */
  private async _findExistingItem(
    mi: MisciteItem,
    libraryID: number,
  ): Promise<Zotero.Item | null> {
    // 1. Try DOI match
    const bareDoi = normalizeDoi(mi.doi);
    if (bareDoi) {
      const doiVariants = [bareDoi, `https://doi.org/${bareDoi}`];
      for (const doi of doiVariants) {
        try {
          const s = new Zotero.Search();
          s.addCondition("libraryID", "is", String(libraryID));
          s.addCondition("DOI", "is", doi);
          const ids = await s.search();
          for (const id of ids) {
            const item = Zotero.Items.get(id);
            if (!item || !item.isRegularItem()) continue;
            if (item.deleted) continue;
            return item;
          }
        } catch (err) {
          log(`DOI search failed for "${doi}": ${err}`);
        }
      }
    }

    // 2. Fallback: title + publication year across entire library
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

        // Case-insensitive title comparison
        const zTitle = ((item.getField("title") as string) || "")
          .trim()
          .toLowerCase();
        if (zTitle !== normalizedTitle) continue;

        // When the server provides a year, require the Zotero item to
        // have a matching year.  If the Zotero date is missing/unparseable,
        // skip this candidate to avoid false positives on generic titles.
        if (mi.publication_year != null) {
          const zDate = (item.getField("date") as string) || "";
          const zYear = parseInt(zDate.substring(0, 4), 10);
          if (isNaN(zYear) || zYear !== mi.publication_year) continue;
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
  ): Promise<Zotero.Item | null> {
    const data = misciteToZoteroData(mi);
    const itemType = (data.itemType as string) || "journalArticle";
    const item = new Zotero.Item(
      itemType as ConstructorParameters<typeof Zotero.Item>[0],
    );
    (item as unknown as Record<string, unknown>).libraryID = libraryID;

    // Set fields
    for (const [field, value] of Object.entries(data)) {
      if (field === "itemType" || field === "creators") continue;
      try {
        item.setField(field, value as string);
      } catch {
        // Field may not be valid for this item type
      }
    }

    // Set creators
    if (Array.isArray(data.creators)) {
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
        rootCol.addItem(item.id);
        await rootCol.saveTx();
      }
    }

    // Add note if miscite item has notes
    if (mi.notes) {
      const note = new Zotero.Item("note");
      (note as unknown as Record<string, unknown>).libraryID = libraryID;
      note.parentKey = item.key;
      note.setNote(mi.notes);
      await note.saveTx();
    }

    return item;
  }

  private async _updateZoteroItem(
    zItem: Zotero.Item,
    mi: MisciteItem,
  ): Promise<void> {
    const data = misciteToZoteroData(mi);

    for (const [field, value] of Object.entries(data)) {
      if (field === "itemType" || field === "creators") continue;
      // Preserve user content in the Extra field — merge rather than replace.
      // Citation metrics are server-authored and always refreshed here.
      if (field === "extra" && value) {
        const existing = (zItem.getField("extra") as string) || "";
        const merged = this._mergeExtraField(existing, value as string);
        try {
          zItem.setField("extra", merged);
        } catch {
          // Field may not be valid
        }
        continue;
      }
      // Non-destructive merge: never blank a populated local field with an
      // empty server value. The server only overwrites a field when it
      // actually carries a value (and is the newer record, per the pull gate).
      if (value === undefined || value === null || value === "") continue;
      try {
        zItem.setField(field, value as string);
      } catch {
        // Field may not be valid
      }
    }

    // Only overwrite creators when the server actually has authors, so an
    // authorless miscite record never wipes locally-entered Zotero authors.
    if (Array.isArray(data.creators) && data.creators.length > 0) {
      zItem.setCreators(
        data.creators as Parameters<Zotero.Item["setCreators"]>[0],
      );
    }

    await zItem.saveTx();
    log(`Updated Zotero item: "${mi.title}"`);
  }

  /**
   * Merge citation metrics into existing Extra field content,
   * preserving any user-added lines.
   */
  private _mergeExtraField(existing: string, incoming: string): string {
    // Remove old metric lines from existing content
    const userLines = existing
      .split("\n")
      .filter((line) => {
        const t = line.trim();
        if (/^\d+\s+citations\s+\(OpenAlex/i.test(t)) return false;
        if (/^FWCI:/i.test(t)) return false;
        return true;
      })
      .filter((line) => line.trim());

    const metricLines = incoming.split("\n").filter((line) => line.trim());
    const all = [...metricLines, ...userLines];
    return all.join("\n");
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

    // Build desired local collection IDs from server's collection_ids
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

    // Current collections this item belongs to
    const currentColIds: number[] = zItem.getCollections();

    // Compute adds and removes, then batch-save the item once
    let changed = false;

    // Remove from managed collections that are NOT in the desired set
    for (const colId of currentColIds) {
      if (colId === rootColId) continue; // never touch root
      if (!managedIds.has(colId)) continue; // not managed by miscite
      if (desiredColIds.has(colId)) continue; // still desired
      zItem.removeFromCollection(colId);
      changed = true;
    }

    // Add to desired collections the item is not already in
    const currentSet = new Set(currentColIds);
    for (const colId of desiredColIds) {
      if (!currentSet.has(colId)) {
        zItem.addToCollection(colId);
        changed = true;
        log(`Added item ${zoteroKey} to collection ${colId}`);
      }
    }

    if (changed) {
      await zItem.saveTx();
    }
  }

  /** Set of local Zotero collection IDs managed by miscite (cached per sync). */
  private _getManagedCollectionIds(): Set<number> {
    if (this._managedColIds) return this._managedColIds;
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    this._managedColIds = new Set(
      Object.values(collectionKeyMap).map((v) => v as number),
    );
    return this._managedColIds;
  }

  /** Get the local Zotero ID of the "Unfiled" subcollection (cached per sync). */
  private async _getUnfiledCollectionId(
    libraryID: number,
  ): Promise<number | null> {
    if (this._unfiledColId !== null) return this._unfiledColId;

    // Check collectionKeyMap for an entry whose collection is named "Unfiled"
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    for (const colId of Object.values(collectionKeyMap)) {
      const col = Zotero.Collections.get(colId as number);
      if (col && col.name === "Unfiled") {
        this._unfiledColId = col.id;
        return this._unfiledColId;
      }
    }

    // Not mapped yet — try to create/find via _ensureChildCollection
    const rootColId = await getRootCollectionID();
    const rootCol = rootColId ? Zotero.Collections.get(rootColId) : null;
    if (rootCol) {
      const parentKey = rootCol.key;
      const id = await this._ensureChildCollection(
        libraryID,
        "Unfiled",
        parentKey,
      );
      this._unfiledColId = id;
      return id;
    }

    return null;
  }

  /**
   * Build reverse collectionKeyMap: local Zotero collection ID → miscite map
   * key (e.g. 1840 → "m24").  Cached per sync cycle.
   */
  private _getReverseCollectionMap(): Map<number, string> {
    if (this._reverseColMap) return this._reverseColMap;
    const collectionKeyMap = getKeyMap("collectionKeyMap");
    this._reverseColMap = new Map<number, string>();
    for (const [mk, v] of Object.entries(collectionKeyMap)) {
      this._reverseColMap.set(v as number, mk);
    }
    return this._reverseColMap;
  }

  /** Get miscite collection IDs for a Zotero item's current collection memberships. */
  private _getItemMisciteCollectionIds(zItem: Zotero.Item): number[] {
    const reverseMap = this._getReverseCollectionMap();
    const result: number[] = [];
    for (const colId of zItem.getCollections()) {
      const mk = reverseMap.get(colId);
      if (mk) {
        result.push(parseInt(mk.slice(1), 10));
      }
    }
    return result;
  }
}
