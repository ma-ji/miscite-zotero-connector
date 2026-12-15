import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  clearCollectionIdKeyCache,
  getDeleteQueue,
  getDirtyCollectionItemKeys,
  getDirtyCollectionItemTimes,
  getRestoredItemKeys,
  getRetryPullIds,
  setRetryPullIds,
  getRetryPushKeys,
  setRetryPushKeys,
  handleDeleteNotification,
  registerCollectionIdKey,
  setSuppressDeleteNotifier,
} from "../src/modules/sync-state";
import { MockZoteroEnv } from "./helpers/zotero-mock";

describe("sync-state delete notification hoisting and retry queues", () => {
  let env: MockZoteroEnv;

  beforeEach(() => {
    env = new MockZoteroEnv();
    env.installGlobals();
    setSuppressDeleteNotifier(false);
  });

  it("builds itemKeyMap/fileKeyMap reverse maps at most once on bulk item deletes", () => {
    const itemMap: Record<string, string> = {};
    const fileMap: Record<string, string> = {};
    const ids: number[] = [];
    const extraData: Record<string, { key: string }> = {};

    for (let i = 1; i <= 25; i++) {
      itemMap[`m${i}`] = `ITEM_${i}`;
      ids.push(1000 + i);
      extraData[String(1000 + i)] = { key: `ITEM_${i}` };
    }
    fileMap["m900"] = "FILE_900";
    ids.push(2000);
    extraData["2000"] = { key: "FILE_900" };

    env.setPref("itemKeyMap", JSON.stringify(itemMap));
    env.setPref("fileKeyMap", JSON.stringify(fileMap));
    env.resetPrefReadCounts();

    handleDeleteNotification("delete", "item", ids, extraData);

    // Reverse maps were hoisted: each pref read ONCE for 26 deleted IDs
    assert.equal(env.getPrefReadCount("itemKeyMap"), 1);
    assert.equal(env.getPrefReadCount("fileKeyMap"), 1);
    assert.equal(env.getPrefReadCount("collectionKeyMap"), 0);

    const queue = getDeleteQueue();
    assert.equal(queue.length, 26);
    assert.equal(queue.filter((e) => e.type === "item").length, 25);
    assert.equal(
      queue.filter((e) => e.type === "file" && e.id === "m900").length,
      1,
    );
  });

  it("deduplicates delete queue entries across repeated notifications", () => {
    env.setPref("itemKeyMap", JSON.stringify({ m10: "K10" }));
    env.setPref("collectionKeyMap", JSON.stringify({ m20: 555 }));

    handleDeleteNotification("delete", "item", [1, 1], {
      "1": { key: "K10" },
    });
    handleDeleteNotification("delete", "item", [1], {
      "1": { key: "K10" },
    });
    handleDeleteNotification("delete", "collection", [555, 555], {});

    const queue = getDeleteQueue();
    assert.equal(queue.length, 2);
    assert.deepEqual(
      queue.map((e) => `${e.type}:${e.id}`),
      ["item:m10", "collection:m20"],
    );
  });

  it("reads collectionKeyMap only once on bulk collection deletes", () => {
    env.setPref(
      "collectionKeyMap",
      JSON.stringify({ m1: 101, m2: 102, m3: 103, m4: 104 }),
    );
    env.resetPrefReadCounts();

    handleDeleteNotification("delete", "collection", [101, 102, 103, 104], {});

    assert.equal(env.getPrefReadCount("collectionKeyMap"), 1);
    assert.equal(env.getPrefReadCount("itemKeyMap"), 0);
    assert.equal(env.getPrefReadCount("fileKeyMap"), 0);
    assert.equal(getDeleteQueue().length, 4);
  });

  it("ignores delete notifications while suppress flag is active (including nested scopes)", () => {
    env.setPref("itemKeyMap", JSON.stringify({ m10: "K10" }));
    setSuppressDeleteNotifier(true);
    try {
      setSuppressDeleteNotifier(true);
      try {
        handleDeleteNotification("delete", "item", [1], {
          "1": { key: "K10" },
        });
      } finally {
        setSuppressDeleteNotifier(false);
      }
      // Outer scope MUST remain suppressed after inner scope releases!
      handleDeleteNotification("delete", "item", [1], { "1": { key: "K10" } });
      assert.equal(getDeleteQueue().length, 0);
    } finally {
      setSuppressDeleteNotifier(false);
    }
    // After outer scope releases, notifications are processed again
    handleDeleteNotification("delete", "item", [1], { "1": { key: "K10" } });
    assert.equal(getDeleteQueue().length, 1);
  });

  it("deduplicates and sanitizes retryPullIds and retryPushKeys", () => {
    setRetryPullIds([5, 10, 5, -1, 0]);
    assert.deepEqual(getRetryPullIds(), [5, 10]);

    setRetryPushKeys(["A", "B", "A", ""]);
    assert.deepEqual(getRetryPushKeys(), ["A", "B"]);

    env.setPref("retryPullIds", "not-json");
    assert.deepEqual(getRetryPullIds(), []);

    env.setPref("retryPushKeys", "{}");
    assert.deepEqual(getRetryPushKeys(), []);
  });

  it("handles extraData[id].old.key fallback, nullish extraData, and structured fileKeyMap entries", () => {
    env.setPref("itemKeyMap", JSON.stringify({ m10: "K_OLD" }));
    env.setPref(
      "fileKeyMap",
      JSON.stringify({ m99: { key: "F_STRUCT", sha256: "abc" } }),
    );

    // Nullish extraData must not throw
    handleDeleteNotification("delete", "item", [1], undefined);
    assert.equal(getDeleteQueue().length, 0);

    // Zotero permanent delete payload with { old: { key } }
    handleDeleteNotification("delete", "item", [1, 2], {
      "1": { old: { key: "K_OLD" } },
      "2": { old: { key: "F_STRUCT" } },
    });

    assert.deepEqual(
      getDeleteQueue().map((e) => `${e.type}:${e.id}`),
      ["item:m10", "file:m99"],
    );
  });

  it("tracks collection-item add/remove composite IDs for synced items and miscite.review subtree", () => {
    const root = env.addCollection({ name: "miscite.review" });
    const sub = env.addCollection({ name: "Readlist", parentKey: root.key });
    const outside = env.addCollection({ name: "Personal Unrelated" });
    env.setPref("rootCollectionId", root.id);

    const syncedItem = env.addItem({ key: "SYNCED_1" });
    const draggedItem = env.addItem({ key: "DRAGGED_2" });
    const unrelatedItem = env.addItem({ key: "UNRELATED_3" });
    env.setPref("itemKeyMap", JSON.stringify({ m1: "SYNCED_1" }));

    handleDeleteNotification(
      "add",
      "collection-item",
      [`${sub.id}-${draggedItem.id}`, `${outside.id}-${unrelatedItem.id}`],
      {},
    );
    handleDeleteNotification(
      "remove",
      "collection-item",
      [`${sub.id}-${syncedItem.id}`],
      {},
    );

    assert.deepEqual(getDirtyCollectionItemKeys().sort(), [
      "DRAGGED_2",
      "SYNCED_1",
    ]);
    const dirtyTimes = getDirtyCollectionItemTimes();
    assert.ok(dirtyTimes["DRAGGED_2"] > 0);
    assert.ok(dirtyTimes["SYNCED_1"] > 0);
  });

  it("extracts Zotero serialized old.primary.key on permanent delete, resolves key-mapped collection deletes, and tracks Trash restores", () => {
    clearCollectionIdKeyCache();
    env.setPref(
      "itemKeyMap",
      JSON.stringify({ m50: "SER_ITEM", m51: "REST_1" }),
    );
    env.setPref(
      "fileKeyMap",
      JSON.stringify({ m80: { key: "SER_ATT", sha256: "deadbeef" } }),
    );
    env.setPref("collectionKeyMap", JSON.stringify({ m30: "COL_KEY30" }));
    registerCollectionIdKey(777, "COL_KEY30");

    // 1. Permanent delete with Zotero DataObject.serialize() shape { old: { primary: { key } } }
    handleDeleteNotification("delete", "item", [10, 11], {
      "10": { old: { primary: { key: "SER_ITEM" } } },
      "11": { old: { primary: { key: "SER_ATT", itemType: "attachment" } } },
    });
    // 2. Collection delete resolved via cached collectionID -> key when extraData is empty
    handleDeleteNotification("delete", "collection", [777], {});

    assert.deepEqual(
      getDeleteQueue()
        .map((e) => `${e.type}:${e.id}`)
        .sort(),
      ["collection:m30", "file:m80", "item:m50"],
    );

    // 3. Explicit restore from Trash clears deleteQueue entry & records restoredItemKeys
    const restored = env.addItem({ key: "REST_1", deleted: false });
    env.setPref(
      "deleteQueue",
      JSON.stringify([{ type: "item", id: "m51", ts: 1 }]),
    );
    handleDeleteNotification("modify", "item", [restored.id], {
      [String(restored.id)]: { old: { primary: { deleted: true } } },
    });

    assert.equal(getDeleteQueue().length, 0);
    assert.deepEqual(getRestoredItemKeys(), ["REST_1"]);
  });
});
