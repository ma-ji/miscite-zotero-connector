/**
 * Resolve the library and root collection for miscite sync.
 * Uses the user's personal library with a dedicated
 * "miscite.review" collection, reconciling duplicate roots
 * if two Zotero-Synced computers created one concurrently.
 */
import { getPref, setPref } from "../utils/prefs";
import { normalizeZoteroKey, setSuppressDeleteNotifier } from "./sync-state";
import { log } from "./utils";

const COLLECTION_NAME = "miscite.review";

function _isCollectionDeleted(col: Zotero.Collection): boolean {
  try {
    return !!(col as any).deleted;
  } catch {
    return false;
  }
}

function _isTopLevelRootCandidate(col: Zotero.Collection): boolean {
  return (
    !col.parentKey &&
    !_isCollectionDeleted(col) &&
    (col.name || "").trim().toLowerCase() === COLLECTION_NAME
  );
}

function _collectionRichness(col: Zotero.Collection): number {
  const itemCount =
    typeof col.getChildItems === "function"
      ? col.getChildItems(true).length
      : 0;
  const subCount =
    typeof col.getDescendents === "function"
      ? col.getDescendents(false, "collection").length
      : 0;
  return itemCount + subCount;
}

/**
 * Add one or more items to a collection inside a Zotero DB transaction.
 *
 * In Zotero 7–10, both `Zotero.Collection.prototype.addItems()` and
 * `addItem()` call `Zotero.DB.requireTransaction()` and throw
 * `Error("Not in transaction")` unless executed inside
 * `Zotero.DB.executeTransaction(...)`.
 */
export async function addItemsToCollection(
  col: Zotero.Collection,
  itemIds: number[],
): Promise<void> {
  const toAdd = Array.from(new Set(itemIds)).filter((id) => !col.hasItem(id));
  if (toAdd.length === 0) return;
  setSuppressDeleteNotifier(true);
  try {
    await Zotero.DB.executeTransaction(async () => {
      if (typeof (col as { addItems?: unknown }).addItems === "function") {
        await col.addItems(toAdd, { skipDateModifiedUpdate: true });
        return;
      }
      for (const itemId of toAdd) {
        await col.addItem(itemId, { skipDateModifiedUpdate: true });
      }
    });
  } finally {
    setSuppressDeleteNotifier(false);
  }
}

/**
 * Reconcile any duplicate top-level "miscite.review" root collections (e.g.,
 * created concurrently on two computers before Zotero Sync merged them).
 * Deterministically picks one canonical winner, moves all items and child
 * collections into the winner, and erases the emptied duplicate root(s).
 */
export async function reconcileRootCollections(
  libraryID: number,
): Promise<number | null> {
  const allCollections = Zotero.Collections.getByLibrary(libraryID, true);
  const candidates = allCollections.filter(_isTopLevelRootCandidate);
  if (candidates.length === 0) {
    return null;
  }

  if (candidates.length === 1) {
    const only = candidates[0];
    if (only.name !== COLLECTION_NAME) {
      only.name = COLLECTION_NAME;
      await only.saveTx({ skipDateModifiedUpdate: true });
    }
    setPref("rootCollectionId", only.id);
    return only.id;
  }

  // Deterministic global winner across all Zotero-Synced computers:
  // 1) exact canonical casing ("miscite.review")
  // 2) highest item + descendant collection richness
  // 3) lexicographically smallest Zotero key
  candidates.sort((a, b) => {
    const exactDiff =
      Number(b.name === COLLECTION_NAME) - Number(a.name === COLLECTION_NAME);
    if (exactDiff !== 0) return exactDiff;
    const richDiff = _collectionRichness(b) - _collectionRichness(a);
    if (richDiff !== 0) return richDiff;
    return normalizeZoteroKey(a.key).localeCompare(normalizeZoteroKey(b.key));
  });

  const winner = candidates[0];
  const losers = candidates.slice(1);

  setSuppressDeleteNotifier(true);
  try {
    for (const loser of losers) {
      const childItems =
        typeof loser.getChildItems === "function"
          ? loser.getChildItems(true)
          : [];
      if (childItems.length > 0) {
        await addItemsToCollection(winner, childItems);
      }

      // Re-parent all direct child collections under the winning root
      for (const sub of allCollections) {
        if (!_isCollectionDeleted(sub) && sub.parentKey === loser.key) {
          sub.parentKey = winner.key;
          await sub.saveTx({ skipDateModifiedUpdate: true });
        }
      }

      await loser.eraseTx();
      log(
        `Merged duplicate root collection "${loser.name}" (${loser.key})` +
          ` into "${winner.name}" (${winner.key})`,
      );
    }

    if (winner.name !== COLLECTION_NAME) {
      winner.name = COLLECTION_NAME;
      await winner.saveTx({ skipDateModifiedUpdate: true });
    }
  } finally {
    setSuppressDeleteNotifier(false);
  }

  setPref("rootCollectionId", winner.id);
  return winner.id;
}

/**
 * Look for the miscite.review folder of the last sync without creating one.
 * A folder that is in the Trash or gone must never read as "the user removed
 * every reference", so the caller has to ask before it goes on.
 */
export function findSyncedRoot(
  libraryID: number,
  lastRootKey: string,
): "ok" | "replaced" | "trashed" | "missing" {
  const byKey = lastRootKey
    ? Zotero.Collections.getByLibraryAndKey(libraryID, lastRootKey)
    : null;
  const collections = Zotero.Collections.getByLibrary(libraryID, true);
  if (collections.some(_isTopLevelRootCandidate)) {
    return lastRootKey && !byKey ? "replaced" : "ok";
  }

  // The user may have renamed the folder or moved it into another one. Prefer
  // the key: in a replaced database the numeric ID can be any other folder.
  const cachedId = getPref("rootCollectionId") || 0;
  const known =
    byKey ||
    (!lastRootKey && cachedId > 0 ? Zotero.Collections.get(cachedId) : null);
  if (!known) {
    setPref("rootCollectionId", 0);
    return "missing";
  }
  if (_isCollectionDeleted(known)) return "trashed";
  setPref("rootCollectionId", known.id);
  return "ok";
}

/**
 * Get the library ID for syncing.
 * Always returns the user's personal library and reconciles duplicate roots.
 */
export async function getLibraryID(): Promise<number> {
  const libraryID = Zotero.Libraries.userLibraryID;

  // Reconcile any duplicate root collections and ensure one exists
  const reconciled = await reconcileRootCollections(libraryID);
  if (!reconciled) {
    await getRootCollectionID();
  }

  return libraryID;
}

/**
 * Get the root collection ID for miscite items.
 * Scans existing collections first; creates only if not found.
 */
export async function getRootCollectionID(): Promise<number> {
  // Check cached value
  const cached = getPref("rootCollectionId");
  if (cached && cached > 0) {
    try {
      const col = Zotero.Collections.get(cached);
      if (col && !_isCollectionDeleted(col)) return cached;
    } catch {
      // Collection was deleted, fall through
    }
  }

  const libraryID = Zotero.Libraries.userLibraryID;

  // Scan and reconcile any existing top-level "miscite.review" collection(s)
  const existingId = await reconcileRootCollections(libraryID);
  if (existingId) {
    log(
      `Found existing root collection "${COLLECTION_NAME}" (ID: ${existingId})`,
    );
    return existingId;
  }

  // Not found — create it
  const col = new Zotero.Collection();
  (col as unknown as Record<string, unknown>).libraryID = libraryID;
  col.name = COLLECTION_NAME;
  await col.saveTx();
  setPref("rootCollectionId", col.id);
  log(`Created root collection "${COLLECTION_NAME}" (ID: ${col.id})`);
  return col.id;
}
