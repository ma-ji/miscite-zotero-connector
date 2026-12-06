import { getPref, setPref } from "../utils/prefs";

export { getPref, setPref };

export interface KeyMap {
  [key: string]: string | number;
}

type KeyMapPref = "itemKeyMap" | "collectionKeyMap" | "fileKeyMap";

export function getKeyMap(key: KeyMapPref): KeyMap {
  const raw = getPref(key);
  try {
    return JSON.parse(raw || "{}");
  } catch {
    return {};
  }
}

export function setKeyMap(key: KeyMapPref, map: KeyMap): void {
  setPref(key, JSON.stringify(map));
}

export interface DeleteQueueEntry {
  type: string;
  id: string;
  ts: number;
}

export function getDeleteQueue(): DeleteQueueEntry[] {
  const raw = getPref("deleteQueue");
  try {
    return JSON.parse(raw || "[]");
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

/**
 * Flag to suppress Notifier delete-queue entries during sync-initiated
 * trashes (tombstone processing).  The sync engine sets this to true
 * before trashing items that were deleted on the server, preventing
 * the Notifier from queueing redundant delete entries.
 */
let _suppressDeleteNotifier = false;
export function setSuppressDeleteNotifier(v: boolean): void {
  _suppressDeleteNotifier = v;
}
export function isSuppressDeleteNotifier(): boolean {
  return _suppressDeleteNotifier;
}

function buildReverseMap(prefName: KeyMapPref): Record<string, string> {
  const keyMap = getKeyMap(prefName);
  const reverseByValue: Record<string, string> = {};
  for (const [mk, v] of Object.entries(keyMap)) {
    reverseByValue[String(v)] = mk;
  }
  return reverseByValue;
}

/**
 * Process Zotero Notifier delete/trash events and append deduplicated entries
 * to the persistent deleteQueue. Reverse keymaps are constructed lazily at
 * most once per notify() invocation so bulk deletes stay O(N + M) instead of
 * O(N * M).
 */
export function handleDeleteNotification(
  event: string,
  type: string,
  ids: (string | number)[],
  extraData: Record<string, unknown>,
): void {
  if (
    (event !== "delete" && event !== "trash") ||
    (type !== "item" && type !== "collection") ||
    isSuppressDeleteNotifier() ||
    ids.length === 0
  ) {
    return;
  }

  // For delete: extraData contains {[id]: {key}} for deleted items.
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
        // Notifier gives numeric ID; extraData has the Zotero key
        const extra = extraData[String(id)] as { key?: string } | undefined;
        zoteroKey = extra?.key;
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
