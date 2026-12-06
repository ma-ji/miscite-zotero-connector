import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  SyncEngine,
  getEffectiveModifiedDate,
} from "../src/modules/sync-engine";
import {
  MisciteApiClient,
  type ApiEnvelope,
  type MisciteCollection,
  type MisciteFile,
  type MisciteItem,
} from "../src/modules/miscite-api";
import {
  getKeyMap,
  getRetryPullIds,
  getRetryPushKeys,
} from "../src/modules/sync-state";
import { MockZoteroEnv, sha256Of } from "./helpers/zotero-mock";

function makeServerItem(overrides: Partial<MisciteItem> = {}): MisciteItem {
  return {
    id: 1,
    openalex_id: null,
    doi: "10.1000/test",
    title: "Test Paper",
    authors: ["Ada Lovelace"],
    source_display_name: "Journal of Testing",
    publication_year: 2025,
    work_type: "article",
    notes: null,
    abstract: "Abstract text",
    cited_by_count: null,
    fwci: null,
    payload: {},
    collection_ids: [],
    created_at: "2026-05-01T00:00:00Z",
    updated_at: "2026-06-01T10:00:00Z",
    ...overrides,
  };
}

function makeServerCollection(
  overrides: Partial<MisciteCollection> = {},
): MisciteCollection {
  return {
    id: 10,
    name: "Unfiled",
    description: null,
    is_default: true,
    is_system: true,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeStubApi(
  overrides: Partial<Record<keyof MisciteApiClient, (...args: any[]) => any>>,
): MisciteApiClient {
  const defaults: Record<string, (...args: any[]) => any> = {
    testConnection: async () => ({ user_id: "u1", email: "user@example.com" }),
    listCollections: async (): Promise<ApiEnvelope<MisciteCollection[]>> => ({
      data: [makeServerCollection()],
      server_time: "2026-06-01T12:00:00Z",
      has_more: false,
    }),
    createCollection: async (name: string) => ({
      data: makeServerCollection({
        id: 99,
        name,
        is_default: false,
        is_system: false,
      }),
      server_time: "2026-06-01T12:00:00Z",
      has_more: false,
    }),
    updateCollection: async (
      id: number,
      fields: Partial<MisciteCollection>,
    ) => ({
      data: makeServerCollection({
        id,
        name: fields.name ?? "Renamed",
        is_default: false,
        is_system: false,
      }),
      server_time: "2026-06-01T12:00:00Z",
      has_more: false,
    }),
    deleteCollection: async () => ({ ok: true }),
    listItems: async (): Promise<ApiEnvelope<MisciteItem[]>> => ({
      data: [],
      server_time: "2026-06-01T12:00:00Z",
      has_more: false,
    }),
    getItem: async (id: number): Promise<ApiEnvelope<MisciteItem>> => ({
      data: makeServerItem({ id }),
      server_time: "2026-06-01T12:00:00Z",
      has_more: false,
    }),
    createItem: async (item: Partial<MisciteItem>) => ({
      data: makeServerItem({ id: 500, title: item.title ?? "Created" }),
      server_time: "2026-06-01T12:00:00Z",
      has_more: false,
    }),
    updateItem: async (id: number, fields: Partial<MisciteItem>) => ({
      data: makeServerItem({ id, title: fields.title ?? "Updated" }),
      server_time: "2026-06-01T12:00:00Z",
      has_more: false,
    }),
    deleteItem: async () => ({ ok: true }),
    setItemCollections: async () => ({ ok: true }),
    listItemFiles: async (): Promise<ApiEnvelope<MisciteFile[]>> => ({
      data: [],
      server_time: "2026-06-01T12:00:00Z",
      has_more: false,
    }),
    downloadFile: async () => new Uint8Array([1, 2, 3]),
    uploadFile: async (itemId: number, filename: string) => ({
      data: {
        id: 700,
        item_id: itemId,
        filename,
        content_type: "application/pdf",
        file_size: 3,
        sha256: sha256Of(new Uint8Array([1, 2, 3])),
        source: "upload",
        created_at: "2026-06-01T12:00:00Z",
      },
      server_time: "2026-06-01T12:00:00Z",
      has_more: false,
    }),
    deleteFile: async () => ({ ok: true }),
  };

  return { ...defaults, ...overrides } as unknown as MisciteApiClient;
}

describe("SyncEngine watermarks, retries, attachments, and clock skew", () => {
  let env: MockZoteroEnv;
  let rootColId: number;

  beforeEach(() => {
    env = new MockZoteroEnv();
    env.installGlobals();
    const root = env.addCollection({ name: "miscite.review" });
    rootColId = root.id;
    env.setPref("rootCollectionId", rootColId);
  });

  it("advances both lastSyncTime and pushWatermark when sync completes cleanly", async () => {
    env.setPref("lastSyncTime", "2026-05-01T00:00:00Z");
    env.setPref("pushWatermark", "2026-05-01T00:00:00Z");

    const api = makeStubApi({
      listItems: async () => ({
        data: [makeServerItem({ id: 11, title: "Clean Item" })],
        server_time: "2026-06-01T12:34:56Z",
        has_more: false,
      }),
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);

    assert.equal(res.created, 1);
    assert.equal(res.errors, 0);
    assert.equal(env.getPref("lastSyncTime"), "2026-06-01T12:34:56Z");
    assert.notEqual(env.getPref("pushWatermark"), "2026-05-01T00:00:00Z");
    assert.deepEqual(getRetryPullIds(), []);
    assert.deepEqual(getRetryPushKeys(), []);
  });

  it("holds back lastSyncTime and queues retryPullIds when pull item fails, then recovers on next sync", async () => {
    env.setPref("lastSyncTime", "2026-05-01T00:00:00Z");

    // Existing mapped item whose saveTx fails on sync 1
    const failingLocal = env.addItem({
      key: "FAIL_PULL",
      dateModified: "2026-05-01T00:00:00Z",
      fields: { title: "Old Title" },
      saveTxError: new Error("DB locked"),
    });
    env.collections.get(rootColId)!.addItem(failingLocal.id);
    env.setPref("itemKeyMap", JSON.stringify({ m42: "FAIL_PULL" }));

    const serverItem = makeServerItem({
      id: 42,
      title: "New Title",
      updated_at: "2026-06-01T10:00:00Z",
    });

    const api = makeStubApi({
      listItems: async () => ({
        data: [serverItem],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
    });

    const engine = new SyncEngine();
    const res1 = await engine.sync(api);

    assert.equal(res1.errors, 1);
    assert.equal(env.getPref("lastSyncTime"), "2026-05-01T00:00:00Z");
    assert.deepEqual(getRetryPullIds(), [42]);

    // Sync 2: DB lock clears -> succeeds, retryPullIds clears, lastSyncTime advances
    failingLocal.saveTxError = undefined;
    const res2 = await engine.sync(api);

    assert.equal(res2.errors, 0);
    assert.equal(res2.updated, 1);
    assert.equal(failingLocal.getField("title"), "New Title");
    assert.deepEqual(getRetryPullIds(), []);
    assert.equal(env.getPref("lastSyncTime"), "2026-06-01T12:00:00Z");
  });

  it("holds back lastSyncTime and queues retryPullIds on pull file download error or hash mismatch", async () => {
    env.setPref("lastSyncTime", "2026-05-01T00:00:00Z");
    const goodBytes = new TextEncoder().encode("valid pdf bytes");
    const goodHash = sha256Of(goodBytes);

    let failMode: "mismatch" | "error" | "ok" = "mismatch";
    const api = makeStubApi({
      listItems: async () => ({
        data: [makeServerItem({ id: 77, title: "With PDF" })],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      listItemFiles: async () => ({
        data: [
          {
            id: 301,
            item_id: 77,
            filename: "paper.pdf",
            content_type: "application/pdf",
            file_size: goodBytes.length,
            sha256: goodHash,
            source: "upload",
            created_at: "2026-06-01T10:00:00Z",
          },
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      downloadFile: async () => {
        if (failMode === "mismatch") {
          return new TextEncoder().encode("corrupted bytes");
        }
        if (failMode === "error") {
          throw new Error("Network reset");
        }
        return goodBytes;
      },
    });

    const engine = new SyncEngine();

    // Sync 1: hash mismatch -> holds back lastSyncTime & queues item 77
    const r1 = await engine.sync(api);
    assert.equal(r1.errors, 1);
    assert.equal(env.getPref("lastSyncTime"), "2026-05-01T00:00:00Z");
    assert.deepEqual(getRetryPullIds(), [77]);

    // Sync 2: download error -> still holds back lastSyncTime
    failMode = "error";
    const r2 = await engine.sync(api);
    assert.equal(r2.errors, 1);
    assert.equal(env.getPref("lastSyncTime"), "2026-05-01T00:00:00Z");
    assert.deepEqual(getRetryPullIds(), [77]);

    // Sync 3: download succeeds -> file mapped, queue cleared, watermark advances
    failMode = "ok";
    const r3 = await engine.sync(api);
    assert.equal(r3.errors, 0);
    assert.deepEqual(getRetryPullIds(), []);
    assert.equal(env.getPref("lastSyncTime"), "2026-06-01T12:00:00Z");
    assert.ok(getKeyMap("fileKeyMap")["m301"]);
  });

  it("retries queued retryPullIds via getItem when absent from incremental listItems and treats 404 as resolved", async () => {
    env.setPref("lastSyncTime", "2026-06-01T10:00:00Z");
    env.setPref("retryPullIds", JSON.stringify([88, 99]));

    const getItemCalls: number[] = [];
    const api = makeStubApi({
      listItems: async () => ({
        data: [],
        server_time: "2026-06-01T13:00:00Z",
        has_more: false,
      }),
      getItem: async (id: number) => {
        getItemCalls.push(id);
        if (id === 99) {
          const err = new Error("Not found") as Error & { status: number };
          err.status = 404;
          throw err;
        }
        return {
          data: makeServerItem({ id: 88, title: "Recovered Via GetItem" }),
          server_time: "2026-06-01T13:00:00Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);

    assert.deepEqual(getItemCalls, [88, 99]);
    assert.equal(res.created, 1);
    assert.equal(res.errors, 0);
    assert.deepEqual(getRetryPullIds(), []);
    assert.equal(env.getPref("lastSyncTime"), "2026-06-01T13:00:00Z");
    assert.ok(getKeyMap("itemKeyMap")["m88"]);
  });

  it("does not double-process a retryPullIds item already returned by listItems", async () => {
    env.setPref("lastSyncTime", "2026-05-01T00:00:00Z");
    env.setPref("retryPullIds", JSON.stringify([88]));

    let getItemCalls = 0;
    const api = makeStubApi({
      listItems: async () => ({
        data: [makeServerItem({ id: 88, title: "Returned By ListItems" })],
        server_time: "2026-06-01T13:00:00Z",
        has_more: false,
      }),
      getItem: async () => {
        getItemCalls++;
        throw new Error("Should not call getItem for already processed item");
      },
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);

    assert.equal(getItemCalls, 0);
    assert.equal(res.created, 1);
    assert.equal(res.errors, 0);
    assert.deepEqual(getRetryPullIds(), []);
    assert.equal(env.getPref("lastSyncTime"), "2026-06-01T13:00:00Z");
  });

  it("holds back lastSyncTime when _pullCollections encounters an error", async () => {
    env.setPref("lastSyncTime", "2026-05-01T00:00:00Z");
    const root = env.collections.get(rootColId)!;
    const brokenCol = env.addCollection({
      name: "Stale Col",
      parentKey: root.key,
      eraseTxError: new Error("Erase failed"),
    });
    env.setPref("collectionKeyMap", JSON.stringify({ m33: brokenCol.id }));

    const api = makeStubApi({
      listCollections: async () => ({
        data: [],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      listItems: async () => ({
        data: [],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);

    assert.equal(res.errors, 1);
    assert.equal(env.getPref("lastSyncTime"), "2026-05-01T00:00:00Z");
  });

  it("holds back pushWatermark and persists retryPushKeys when item or file push fails, then retries even when dateModified <= pushWatermark", async () => {
    const oldWatermark = "2026-06-01T10:00:00.000Z";
    env.setPref("pushWatermark", oldWatermark);
    env.setPref("lastSyncTime", "2026-06-01T10:00:00Z");

    const pdfPath = "/zotero-storage/local/paper.pdf";
    env.files.set(pdfPath, new TextEncoder().encode("local pdf"));
    const att = env.addItem({
      key: "ATT_PUSH",
      itemType: "attachment",
      filePath: pdfPath,
      attachmentFilename: "paper.pdf",
      dateModified: "2026-06-01T11:00:00Z",
    });
    const localItem = env.addItem({
      key: "PUSH_ITEM",
      dateModified: "2026-06-01T11:00:00Z",
      fields: { title: "Local Paper" },
      attachments: [att.id],
    });
    env.collections.get(rootColId)!.addItem(localItem.id);
    env.setPref("itemKeyMap", JSON.stringify({ m50: "PUSH_ITEM" }));

    let failUpdate = true;
    let failUpload = true;
    let updateCalls = 0;
    let uploadCalls = 0;

    const api = makeStubApi({
      updateItem: async () => {
        updateCalls++;
        if (failUpdate) throw new Error("Temporary server error");
        return {
          data: makeServerItem({ id: 50, title: "Local Paper" }),
          server_time: "2026-06-01T12:00:00Z",
          has_more: false,
        };
      },
      uploadFile: async (itemId: number, filename: string) => {
        uploadCalls++;
        if (failUpload) throw new Error("Upload failed");
        return {
          data: {
            id: 701,
            item_id: itemId,
            filename,
            content_type: "application/pdf",
            file_size: 9,
            sha256: sha256Of("local pdf"),
            source: "upload",
            created_at: "2026-06-01T12:00:00Z",
          },
          server_time: "2026-06-01T12:00:00Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();

    // Sync 1: updateItem fails -> pushWatermark held back, PUSH_ITEM queued
    const r1 = await engine.sync(api);
    assert.equal(r1.errors, 1);
    assert.equal(env.getPref("pushWatermark"), oldWatermark);
    assert.deepEqual(getRetryPushKeys(), ["PUSH_ITEM"]);

    // Sync 2: updateItem succeeds, uploadFile fails -> pushWatermark still held back
    failUpdate = false;
    const r2 = await engine.sync(api);
    assert.equal(r2.errors, 1);
    assert.equal(env.getPref("pushWatermark"), oldWatermark);
    assert.deepEqual(getRetryPushKeys(), ["PUSH_ITEM"]);

    // Sync 3: even if pushWatermark were newer than dateModified, retryPushKeys forces retry
    env.setPref("pushWatermark", "2026-06-01T20:00:00.000Z");
    failUpload = false;
    const r3 = await engine.sync(api);
    assert.equal(r3.errors, 0);
    assert.equal(updateCalls, 3);
    assert.equal(uploadCalls, 2);
    assert.deepEqual(getRetryPushKeys(), []);
    assert.notEqual(env.getPref("pushWatermark"), "2026-06-01T20:00:00.000Z");
  });

  it("computes getEffectiveModifiedDate from max of item and non-deleted attachments", () => {
    const olderAtt = env.addItem({
      itemType: "attachment",
      dateModified: "2026-05-01T00:00:00Z",
    });
    const newerAtt = env.addItem({
      itemType: "attachment",
      dateModified: "2026-06-10T15:30:00Z",
    });
    const deletedNewerAtt = env.addItem({
      itemType: "attachment",
      deleted: true,
      dateModified: "2026-12-31T00:00:00Z",
    });
    const parent = env.addItem({
      dateModified: "2026-05-15T00:00:00Z",
      attachments: [olderAtt.id, newerAtt.id, deletedNewerAtt.id],
    });

    const effective = getEffectiveModifiedDate(
      parent as unknown as Zotero.Item,
    );
    assert.equal(effective.toISOString(), "2026-06-10T15:30:00.000Z");
  });

  it("pushes item when child attachment dateModified > pushWatermark or attachment is unmapped, even if parent dateModified <= pushWatermark", async () => {
    env.setPref("pushWatermark", "2026-06-01T12:00:00.000Z");
    env.setPref("lastSyncTime", "2026-06-01T12:00:00Z");

    // Case A: parent older than watermark, attachment newer than watermark
    const pdfA = "/zotero-storage/a/new.pdf";
    env.files.set(pdfA, new TextEncoder().encode("pdf-a"));
    const attA = env.addItem({
      key: "ATT_A",
      itemType: "attachment",
      filePath: pdfA,
      attachmentFilename: "new.pdf",
      dateModified: "2026-06-01T13:00:00Z",
    });
    const itemA = env.addItem({
      key: "PARENT_A",
      dateModified: "2026-05-01T00:00:00Z",
      fields: { title: "Parent A" },
      attachments: [attA.id],
    });

    // Case B: both parent AND attachment older than watermark, but attachment is unmapped on disk
    const pdfB = "/zotero-storage/b/unmapped.pdf";
    env.files.set(pdfB, new TextEncoder().encode("pdf-b"));
    const attB = env.addItem({
      key: "ATT_B",
      itemType: "attachment",
      filePath: pdfB,
      attachmentFilename: "unmapped.pdf",
      dateModified: "2026-04-01T00:00:00Z",
    });
    const itemB = env.addItem({
      key: "PARENT_B",
      dateModified: "2026-04-01T00:00:00Z",
      fields: { title: "Parent B" },
      attachments: [attB.id],
    });

    // Case C: parent and mapped attachment both older than watermark -> must NOT push
    const pdfC = "/zotero-storage/c/mapped.pdf";
    env.files.set(pdfC, new TextEncoder().encode("pdf-c"));
    const attC = env.addItem({
      key: "ATT_C",
      itemType: "attachment",
      filePath: pdfC,
      attachmentFilename: "mapped.pdf",
      dateModified: "2026-04-01T00:00:00Z",
    });
    const itemC = env.addItem({
      key: "PARENT_C",
      dateModified: "2026-04-01T00:00:00Z",
      fields: { title: "Parent C" },
      attachments: [attC.id],
    });

    const root = env.collections.get(rootColId)!;
    root.addItem(itemA.id);
    root.addItem(itemB.id);
    root.addItem(itemC.id);
    env.setPref(
      "itemKeyMap",
      JSON.stringify({ m1: "PARENT_A", m2: "PARENT_B", m3: "PARENT_C" }),
    );
    env.setPref("fileKeyMap", JSON.stringify({ m90: "ATT_C" }));

    const pushedIds: number[] = [];
    const uploadedFilenames: string[] = [];
    let nextFileId = 800;

    const api = makeStubApi({
      updateItem: async (id: number) => {
        pushedIds.push(id);
        return {
          data: makeServerItem({ id }),
          server_time: "2026-06-01T14:00:00Z",
          has_more: false,
        };
      },
      uploadFile: async (itemId: number, filename: string) => {
        uploadedFilenames.push(filename);
        return {
          data: {
            id: ++nextFileId,
            item_id: itemId,
            filename,
            content_type: "application/pdf",
            file_size: 5,
            sha256: sha256Of(filename),
            source: "upload",
            created_at: "2026-06-01T14:00:00Z",
          },
          server_time: "2026-06-01T14:00:00Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);

    assert.equal(res.errors, 0);
    assert.deepEqual(pushedIds.sort(), [1, 2]);
    assert.deepEqual(uploadedFilenames.sort(), ["new.pdf", "unmapped.pdf"]);
  });

  it("compares _pushCollections against client-local pushWatermark rather than server lastSyncTime under clock skew", async () => {
    const root = env.collections.get(rootColId)!;

    // Server clock (lastSyncTime) is 2 hours AHEAD of client clock!
    env.setPref("lastSyncTime", "2026-06-01T14:00:00Z");
    // Client-local pushWatermark is 10:00
    env.setPref("pushWatermark", "2026-06-01T10:00:00Z");

    // Local collection was renamed at client-local 11:00
    // (10:00 < 11:00 < 14:00: newer than pushWatermark, older than skewed lastSyncTime!)
    const localCol = env.addCollection({
      name: "Renamed Locally",
      parentKey: root.key,
      dateModified: "2026-06-01T11:00:00Z",
    });
    env.setPref("collectionKeyMap", JSON.stringify({ m25: localCol.id }));

    const updatedCollections: Array<{ id: number; name?: string }> = [];
    const api = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection({
            id: 25,
            name: "Original Name",
            is_default: false,
            is_system: false,
            updated_at: "2026-06-01T09:00:00Z",
          }),
        ],
        server_time: "2026-06-01T14:05:00Z",
        has_more: false,
      }),
      updateCollection: async (
        id: number,
        fields: Partial<MisciteCollection>,
      ) => {
        updatedCollections.push({ id, name: fields.name });
        return {
          data: makeServerCollection({
            id,
            name: fields.name ?? "",
            is_default: false,
            is_system: false,
          }),
          server_time: "2026-06-01T14:05:00Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);

    assert.equal(res.errors, 0);
    assert.deepEqual(updatedCollections, [{ id: 25, name: "Renamed Locally" }]);
  });

  it("holds back pushWatermark when _pushCollections fails and counts _processDeletes failures in result.errors", async () => {
    const root = env.collections.get(rootColId)!;
    const oldPushWatermark = "2026-06-01T10:00:00.000Z";
    env.setPref("pushWatermark", oldPushWatermark);

    // New local collection whose creation fails on server
    env.addCollection({
      name: "Broken Collection",
      parentKey: root.key,
      dateModified: "2026-06-01T11:00:00Z",
    });

    // Pending delete whose API call fails (500) + another that returns 404 (resolved)
    env.setPref("itemKeyMap", JSON.stringify({ m60: "K60", m61: "K61" }));
    env.setPref(
      "deleteQueue",
      JSON.stringify([
        { type: "item", id: "m60", ts: 1 },
        { type: "item", id: "m61", ts: 2 },
      ]),
    );

    const api = makeStubApi({
      createCollection: async () => {
        throw new Error("Server error creating collection");
      },
      deleteItem: async (id: number) => {
        if (id === 60) {
          const err = new Error("Internal error") as Error & { status: number };
          err.status = 500;
          throw err;
        }
        const err = new Error("Not found") as Error & { status: number };
        err.status = 404;
        throw err;
      },
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);

    // 1 error from createCollection + 1 error from failed deleteItem(60)
    assert.equal(res.errors, 2);
    // m61 (404) counted as deleted, m60 stays in deleteQueue
    assert.equal(res.deleted, 1);
    assert.equal(env.getPref("pushWatermark"), oldPushWatermark);
    const remainingDeletes = JSON.parse(env.getPref("deleteQueue") as string);
    assert.equal(remainingDeletes.length, 1);
    assert.equal(remainingDeletes[0].id, "m60");
  });
});
