import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  getDeleteQueue,
  getRetryPullIds,
  setRetryPullIds,
  getRetryPushKeys,
  setRetryPushKeys,
  handleDeleteNotification,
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

  it("ignores delete notifications while suppress flag is active", () => {
    env.setPref("itemKeyMap", JSON.stringify({ m10: "K10" }));
    setSuppressDeleteNotifier(true);
    try {
      handleDeleteNotification("delete", "item", [1], { "1": { key: "K10" } });
      assert.equal(getDeleteQueue().length, 0);
    } finally {
      setSuppressDeleteNotifier(false);
    }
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
});
