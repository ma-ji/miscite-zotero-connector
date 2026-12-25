import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  LEGACY_SYNC_STATE_PREF_KEYS,
  SYNC_STATE_FILENAME,
  clearCollectionIdKeyCache,
  flushSyncState,
  getDeferredConflictKeys,
  getDeleteQueue,
  getDirtyCollectionItemKeys,
  getDirtyCollectionItemTimes,
  getFileKeyMap,
  getItemSyncSnapshot,
  getKeyMap,
  getLastSyncTime,
  getPushWatermark,
  getRestoredItemKeys,
  getRetryPullIds,
  getRetryPushKeys,
  getSyncStateFilePath,
  handleDeleteNotification,
  initSyncState,
  registerCollectionIdKey,
  resetSyncStateStore,
  setDeleteQueue,
  setFileKeyMap,
  setKeyMap,
  setLastSyncTime,
  setPushWatermark,
  setRetryPullIds,
  setRetryPushKeys,
  setSuppressDeleteNotifier,
  type FileKeyMap,
} from "../src/modules/sync-state";
import { MockZoteroEnv, sha256Of } from "./helpers/zotero-mock";

describe("sync-state external JSON store, migration, and delete notifier", () => {
  let env: MockZoteroEnv;

  beforeEach(() => {
    env = new MockZoteroEnv();
    env.installGlobals();
    setSuppressDeleteNotifier(false);
  });

  it("handles bulk item deletes in memory without reading or writing Zotero.Prefs", async () => {
    await initSyncState();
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

    setKeyMap("itemKeyMap", itemMap);
    setFileKeyMap(fileMap);
    env.resetPrefReadCounts();
    env.prefSetCalls = [];

    handleDeleteNotification("delete", "item", ids, extraData);

    // Zero Zotero.Prefs reads or writes for large maps / deleteQueue!
    assert.equal(env.getPrefReadCount("itemKeyMap"), 0);
    assert.equal(env.getPrefReadCount("fileKeyMap"), 0);
    assert.equal(env.getPrefReadCount("collectionKeyMap"), 0);
    assert.equal(env.prefSetCalls.length, 0);

    const queue = getDeleteQueue();
    assert.equal(queue.length, 26);
    assert.equal(queue.filter((e) => e.type === "item").length, 25);
    assert.equal(
      queue.filter((e) => e.type === "file" && e.id === "m900").length,
      1,
    );
  });

  it("deduplicates delete queue entries across repeated notifications", async () => {
    await initSyncState();
    setKeyMap("itemKeyMap", { m10: "K10" });
    setKeyMap("collectionKeyMap", { m20: 555 });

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

  it("processes bulk collection deletes from in-memory cache with zero pref reads", async () => {
    await initSyncState();
    setKeyMap("collectionKeyMap", { m1: 101, m2: 102, m3: 103, m4: 104 });
    env.resetPrefReadCounts();

    handleDeleteNotification("delete", "collection", [101, 102, 103, 104], {});

    assert.equal(env.getPrefReadCount("collectionKeyMap"), 0);
    assert.equal(env.getPrefReadCount("itemKeyMap"), 0);
    assert.equal(env.getPrefReadCount("fileKeyMap"), 0);
    assert.equal(getDeleteQueue().length, 4);
  });

  it("ignores delete notifications while suppress flag is active (including nested scopes)", async () => {
    await initSyncState();
    setKeyMap("itemKeyMap", { m10: "K10" });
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

  it("deduplicates and sanitizes retryPullIds and retryPushKeys", async () => {
    await initSyncState();
    setRetryPullIds([5, 10, 5, -1, 0]);
    assert.deepEqual(getRetryPullIds(), [5, 10]);

    setRetryPushKeys(["A", "B", "A", ""]);
    assert.deepEqual(getRetryPushKeys(), ["A", "B"]);

    // Malformed legacy prefs normalize cleanly during migration
    resetSyncStateStore();
    env.files.clear();
    env.setPref("retryPullIds", "not-json");
    env.setPref("retryPushKeys", "{}");
    await initSyncState();
    assert.deepEqual(getRetryPullIds(), []);
    assert.deepEqual(getRetryPushKeys(), []);
  });

  it("handles extraData[id].old.key fallback, nullish extraData, and structured fileKeyMap entries", async () => {
    await initSyncState();
    setKeyMap("itemKeyMap", { m10: "K_OLD" });
    setFileKeyMap({ m99: { key: "F_STRUCT", sha256: "abc" } });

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

  it("tracks collection-item add/remove composite IDs for synced items and miscite.review subtree", async () => {
    await initSyncState();
    const root = env.addCollection({ name: "miscite.review" });
    const sub = env.addCollection({ name: "Readlist", parentKey: root.key });
    const outside = env.addCollection({ name: "Personal Unrelated" });
    env.setPref("rootCollectionId", root.id);

    const syncedItem = env.addItem({ key: "SYNCED_1" });
    const draggedItem = env.addItem({ key: "DRAGGED_2" });
    const unrelatedItem = env.addItem({ key: "UNRELATED_3" });
    setKeyMap("itemKeyMap", { m1: "SYNCED_1" });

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

  it("extracts Zotero serialized old.primary.key on permanent delete, resolves key-mapped collection deletes, and tracks Trash restores", async () => {
    await initSyncState();
    clearCollectionIdKeyCache();
    setKeyMap("itemKeyMap", { m50: "SER_ITEM", m51: "REST_1" });
    setFileKeyMap({ m80: { key: "SER_ATT", sha256: "deadbeef" } });
    setKeyMap("collectionKeyMap", { m30: "COL_KEY30" });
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
    setDeleteQueue([{ type: "item", id: "m51", ts: 1 }]);
    handleDeleteNotification("modify", "item", [restored.id], {
      [String(restored.id)]: { old: { primary: { deleted: true } } },
    });

    assert.equal(getDeleteQueue().length, 0);
    assert.deepEqual(getRestoredItemKeys(), ["REST_1"]);
  });

  it("performs seamless one-time migration from legacy Zotero.Prefs to external JSON file and clears legacy prefs only after atomic write succeeds", async () => {
    // Use a realistic Windows 11 profile directory to verify PathUtils.join without hardcoded "/"
    env.profileDir =
      "C:\\Users\\Researcher\\AppData\\Roaming\\Zotero\\Zotero\\Profiles\\abcd1234.default";
    const expectedPath =
      "C:\\Users\\Researcher\\AppData\\Roaming\\Zotero\\Zotero\\Profiles\\abcd1234.default\\" +
      SYNC_STATE_FILENAME;

    // Seed a 35+ KB fileKeyMap plus other legacy prefs (simulating v0.3.2 upgrade)
    const bigFileMap: FileKeyMap = {};
    for (let i = 1; i <= 350; i++) {
      bigFileMap[`m${i}`] = {
        key: `ATT${String(i).padStart(5, "0")}`,
        sha256: sha256Of(`file-${i}`),
      };
    }
    const bigJson = JSON.stringify(bigFileMap);
    assert.ok(bigJson.length > 32_000, "fixture must exceed 31 KB");

    env.setPref("lastSyncTime", "2026-06-01T12:00:00Z");
    env.setPref("pushWatermark", "2026-06-01T11:59:00.000Z");
    env.setPref("itemKeyMap", JSON.stringify({ m10: "ITEM0010" }));
    env.setPref("fileKeyMap", bigJson);
    env.setPref(
      "itemSyncSnapshot",
      JSON.stringify({
        m10: {
          serverUpdatedAt: "2026-06-01T12:00:00Z",
          serverCollectionsUpdatedAt: "2026-06-01T12:00:00Z",
          collectionIds: [7],
          localModifiedMs: 1780315200000,
          populatedFields: ["doi"],
          inRoot: true,
          inMisciteSubtree: true,
        },
      }),
    );
    env.setPref(
      "deferredConflictKeys",
      JSON.stringify({ dup1: { mapKey: "m99", winnerKey: "win99" } }),
    );

    // 1. If the atomic write fails, legacy prefs MUST remain intact!
    env.utf8WriteError = new Error("ENOSPC: disk full");
    await initSyncState();
    assert.equal(getSyncStateFilePath(), expectedPath);
    assert.equal(env.getPref("fileKeyMap"), bigJson);
    assert.equal(
      env.getPref("itemKeyMap"),
      JSON.stringify({ m10: "ITEM0010" }),
    );
    assert.equal(Object.keys(getFileKeyMap()).length, 350);

    // 2. Retry on clean restart when disk is writable: migrates atomically & clears ALL 19 legacy prefs!
    resetSyncStateStore();
    env.utf8WriteError = null;
    env.largePrefWrites = [];
    await initSyncState();

    assert.equal(env.files.has(expectedPath), true);
    assert.equal(env.utf8WriteCalls.length, 1);
    assert.equal(env.utf8WriteCalls[0].path, expectedPath);
    assert.equal(env.utf8WriteCalls[0].tmpPath, `${expectedPath}.tmp`);
    assert.equal(env.largePrefWrites.length, 0);

    // All 19 legacy prefs cleared; small user prefs preserved!
    for (const key of LEGACY_SYNC_STATE_PREF_KEYS) {
      assert.equal(
        env.getPref(key),
        undefined,
        `legacy pref "${key}" must be cleared after migration`,
      );
    }
    assert.equal(env.getPref("apiToken"), "test-token");
    assert.equal(env.getPref("autoSyncEnabled"), true);

    // Restarting from disk loads all 350 file mappings + snapshots cleanly!
    resetSyncStateStore();
    await initSyncState();
    assert.equal(getLastSyncTime(), "2026-06-01T12:00:00Z");
    assert.equal(getPushWatermark(), "2026-06-01T11:59:00.000Z");
    assert.deepEqual(getKeyMap("itemKeyMap"), { m10: "ITEM0010" });
    assert.equal(Object.keys(getFileKeyMap()).length, 350);
    assert.deepEqual(getItemSyncSnapshot()["m10"]?.collectionIds, [7]);
    assert.deepEqual(getDeferredConflictKeys(), {
      DUP1: { mapKey: "m99", winnerKey: "WIN99" },
    });
  });

  it("serializes and coalesces rapid writes atomically via tmpPath and flushes cleanly", async () => {
    await initSyncState();
    env.utf8WriteCalls = [];
    env.utf8WriteDelayMs = 15;
    env.largePrefWrites = [];

    const bigFileMap: FileKeyMap = {};
    for (let i = 1; i <= 350; i++) {
      bigFileMap[`m${i}`] = {
        key: `KEY${String(i).padStart(5, "0")}`,
        sha256: sha256Of(`blob-${i}`),
      };
    }

    // Burst of synchronous mutations in a single tick
    setFileKeyMap(bigFileMap);
    setLastSyncTime("2026-06-01T12:01:00Z");
    setPushWatermark("2026-06-01T12:01:00.000Z");
    setKeyMap("itemKeyMap", { m1: "ITEM1", m2: "ITEM2" });

    // Trigger another mutation while the first write is still in flight
    await new Promise((r) => setTimeout(r, 5));
    setLastSyncTime("2026-06-01T12:02:00Z");
    await flushSyncState();

    // Writes never overlapped concurrently, used atomic tmpPath, and wrote 0 large prefs!
    assert.equal(env.maxConcurrentUtf8Writes, 1);
    assert.equal(env.largePrefWrites.length, 0);
    assert.ok(env.utf8WriteCalls.length >= 1 && env.utf8WriteCalls.length <= 2);
    for (const call of env.utf8WriteCalls) {
      assert.equal(call.tmpPath, `${call.path}.tmp`);
    }

    // Reload from disk and verify final state persisted completely
    const statePath = getSyncStateFilePath()!;
    const diskJson = JSON.parse(
      new TextDecoder().decode(env.files.get(statePath)!),
    );
    assert.equal(diskJson.version, 1);
    assert.equal(diskJson.lastSyncTime, "2026-06-01T12:02:00Z");
    assert.equal(Object.keys(diskJson.fileKeyMap).length, 350);

    // Subsequent independent write batch after prior flush completes must ALSO persist!
    setLastSyncTime("2026-06-01T12:03:00Z");
    await flushSyncState();
    const diskJson2 = JSON.parse(
      new TextDecoder().decode(env.files.get(statePath)!),
    );
    assert.equal(diskJson2.lastSyncTime, "2026-06-01T12:03:00Z");
  });

  it("writes a first change at once, and those of a long sync once a second", async (t) => {
    const now = Date.parse("2026-06-01T12:00:00Z");
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
    await initSyncState();
    t.mock.timers.tick(5_000);
    env.utf8WriteCalls = [];
    const change = async (retryPullId: number): Promise<number> => {
      setRetryPullIds([retryPullId]);
      await new Promise((resolve) => setImmediate(resolve));
      return env.utf8WriteCalls.length;
    };
    assert.equal(await change(1), 1);
    for (let i = 2; i <= 40; i++) {
      t.mock.timers.tick(100);
      await change(i);
    }
    assert.equal(env.utf8WriteCalls.length, 4);

    // At once if it must not be forgotten, and never without a change
    for (const retryPullId of [41, 41]) {
      setRetryPullIds([retryPullId]);
      await flushSyncState();
      assert.equal(env.utf8WriteCalls.length, 5);
    }
    const json = env.files.get(getSyncStateFilePath()!)!;
    const { retryPullIds } = JSON.parse(new TextDecoder().decode(json));
    assert.deepEqual(retryPullIds, [41]);

    // Nor does it have to wait for a clock that was set back
    t.mock.timers.tick(5_000);
    assert.equal(await change(42), 6);
    t.mock.timers.setTime(now - 3_600_000);
    await change(43);
    t.mock.timers.tick(1_000);
    assert.equal(await change(43), 7);
  });

  it("recovers gracefully from a corrupted external JSON file by backing it up and rewriting clean state", async () => {
    const statePath = getSyncStateFilePath()!;
    env.files.set(
      statePath,
      new TextEncoder().encode("{not-valid-json-truncated"),
    );

    await initSyncState();

    // Corrupt file moved to a .corrupt-* backup and replaced with valid JSON
    const backupPaths = Array.from(env.files.keys()).filter((p) =>
      p.startsWith(`${statePath}.corrupt-`),
    );
    assert.equal(backupPaths.length, 1);
    assert.equal(
      new TextDecoder().decode(env.files.get(backupPaths[0])!),
      "{not-valid-json-truncated",
    );
    const repaired = JSON.parse(
      new TextDecoder().decode(env.files.get(statePath)!),
    );
    assert.equal(repaired.version, 1);
    assert.deepEqual(repaired.itemKeyMap, {});
    assert.equal(getLastSyncTime(), "");
  });

  it("preserves mutations arriving mid-init (during read and during migration write) without concurrent .tmp races, and skips redundant pref clears", async () => {
    const statePath = getSyncStateFilePath()!;

    // Scenario A: mutation arrives WHILE first-run migration writeUTF8 is in flight
    env.setPref("itemKeyMap", JSON.stringify({ m10: "ITEM_10" }));
    env.utf8WriteDelayMs = 20;
    const initMigrating = initSyncState();
    await new Promise((r) => setTimeout(r, 5));
    // Fires while migration writeStateAtomically is suspended on disk I/O!
    handleDeleteNotification("delete", "item", [10], {
      "10": { key: "ITEM_10" },
    });
    setLastSyncTime("2026-06-02T00:00:00Z");
    await initMigrating;

    // Must serialize writes (NEVER overlap on .tmp!), clear legacy pref, and persist mid-write mutations!
    assert.equal(env.maxConcurrentUtf8Writes, 1);
    assert.equal(env.getPref("itemKeyMap"), undefined);
    assert.equal(getLastSyncTime(), "2026-06-02T00:00:00Z");
    assert.deepEqual(
      getDeleteQueue().map((e) => `${e.type}:${e.id}`),
      ["item:m10"],
    );
    const afterMigDisk = JSON.parse(
      new TextDecoder().decode(env.files.get(statePath)!),
    );
    assert.equal(afterMigDisk.lastSyncTime, "2026-06-02T00:00:00Z");
    assert.deepEqual(
      afterMigDisk.deleteQueue.map(
        (e: { type: string; id: string }) => `${e.type}:${e.id}`,
      ),
      ["item:m10"],
    );

    // Scenario B: mutation arrives WHILE post-migration readUTF8 is in flight + zero redundant clearPref calls
    resetSyncStateStore();
    env.prefClearCalls = [];
    env.utf8ReadDelayMs = 20;
    env.utf8WriteDelayMs = 0;
    const initReading = initSyncState();
    await new Promise((r) => setTimeout(r, 5));
    // Arrives mid-readUTF8 before disk load commits!
    setPushWatermark("2026-06-02T00:05:00.000Z");
    await initReading;

    assert.equal(env.prefClearCalls.length, 0);
    assert.equal(getLastSyncTime(), "2026-06-02T00:00:00Z");
    assert.equal(getPushWatermark(), "2026-06-02T00:05:00.000Z");
    const afterReadDisk = JSON.parse(
      new TextDecoder().decode(env.files.get(statePath)!),
    );
    assert.equal(afterReadDisk.lastSyncTime, "2026-06-02T00:00:00Z");
    assert.equal(afterReadDisk.pushWatermark, "2026-06-02T00:05:00.000Z");
  });
});
