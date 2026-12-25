import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  detailsFingerprint,
  fieldFingerprints,
  zoteroToMisciteData,
} from "../src/modules/field-mapper";
import {
  addItemsToCollection,
  reconcileRootCollections,
} from "../src/modules/library";
import {
  SyncEngine,
  floorToWholeSecondsMs,
  getEffectiveModifiedDate,
  parseZoteroUtcDate,
} from "../src/modules/sync-engine";
import {
  MisciteApiClient,
  type ApiEnvelope,
  type CreateItemRequest,
  type MisciteCollection,
  type MisciteFile,
  type MisciteItem,
  type UpdateItemRequest,
} from "../src/modules/miscite-api";
import {
  getDeferredConflictKeys,
  getDeleteQueue,
  getDirtyCollectionItemKeys,
  getFileEntryKey,
  getFileEntryKeys,
  getFileKeyMap,
  getItemSyncSnapshot,
  getKeyMap,
  getLastSyncTime,
  getPendingZoteroColKeys,
  getPendingZoteroKeys,
  getPushWatermark,
  getRestoredItemKeys,
  getRetryPullIds,
  getRetryPushKeys,
  getSyncStateFilePath,
  setFileKeyMap,
  setPushWatermark,
  type FileKeyMap,
  type ItemSyncSnapshotEntry,
} from "../src/modules/sync-state";
import { httpError } from "./helpers/fake-server";
import {
  MockZoteroEnv,
  type MockZoteroItem,
  formatSqlUtc,
  makeStrictGeckoXhr,
  sha256Of,
} from "./helpers/zotero-mock";

/**
 * Notes for these items (by `m<id>`) what a sync leaves behind; without it, the
 * next one asks the server for all items. `before` is what miscite got then, as
 * far as Zotero has something else now.
 */
function seedLastSync(
  env: MockZoteroEnv,
  items: Record<string, MockZoteroItem>,
  before: Partial<MisciteItem> = {},
  entry: Partial<ItemSyncSnapshotEntry> = {},
): void {
  const snapshot = JSON.parse(String(env.getPref("itemSyncSnapshot") || "{}"));
  for (const [mapKey, item] of Object.entries(items)) {
    const data = zoteroToMisciteData(item as unknown as Zotero.Item);
    snapshot[mapKey] = {
      serverUpdatedAt: "2026-05-01T00:00:00Z",
      serverCollectionsUpdatedAt: "2026-05-01T00:00:00Z",
      collectionIds: [],
      localVersion: "",
      inRoot: true,
      serverFields: fieldFingerprints({ ...data, ...before }),
      localFields: fieldFingerprints({ ...data, ...before }),
      sentDetails: detailsFingerprint(data),
      ...entry,
    };
  }
  env.setPref("itemSyncSnapshot", JSON.stringify(snapshot));
}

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

/** What another computer makes of `makeServerItem({ title })` in Zotero. */
const asInZotero = (title: string) => ({
  fields: {
    title,
    DOI: "10.1000/test",
    publicationTitle: "Journal of Testing",
    date: "2025",
    abstractNote: "Abstract text",
  },
  creators: [{ firstName: "Ada", lastName: "Lovelace", creatorType: "author" }],
});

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
    createItem: async (item: CreateItemRequest) => ({
      data: makeServerItem({ id: 500, ...item }),
      server_time: "2026-06-01T12:00:00Z",
      has_more: false,
    }),
    updateItem: async (id: number, fields: UpdateItemRequest) => ({
      data: makeServerItem({ id, ...fields }),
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
    assert.equal(getLastSyncTime(), "2026-06-01T12:34:56Z");
    assert.notEqual(getPushWatermark(), "2026-05-01T00:00:00Z");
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
    env.seedCollectionItems(env.collections.get(rootColId)!, failingLocal.id);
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
    assert.equal(getLastSyncTime(), "2026-05-01T00:00:00Z");
    assert.deepEqual(getRetryPullIds(), [42]);

    // Sync 2: DB lock clears -> succeeds, retryPullIds clears, lastSyncTime advances
    failingLocal.saveTxError = undefined;
    const res2 = await engine.sync(api);

    assert.equal(res2.errors, 0);
    assert.equal(res2.updated, 1);
    assert.equal(failingLocal.getField("title"), "New Title");
    assert.deepEqual(getRetryPullIds(), []);
    assert.equal(getLastSyncTime(), "2026-06-01T12:00:00Z");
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
    assert.equal(getLastSyncTime(), "2026-05-01T00:00:00Z");
    assert.deepEqual(getRetryPullIds(), [77]);

    // Sync 2: download error -> still holds back lastSyncTime
    failMode = "error";
    const r2 = await engine.sync(api);
    assert.equal(r2.errors, 1);
    assert.equal(getLastSyncTime(), "2026-05-01T00:00:00Z");
    assert.deepEqual(getRetryPullIds(), [77]);

    // Sync 3: download succeeds -> file mapped, queue cleared, watermark advances
    failMode = "ok";
    const r3 = await engine.sync(api);
    assert.equal(r3.errors, 0);
    assert.deepEqual(getRetryPullIds(), []);
    assert.equal(getLastSyncTime(), "2026-06-01T12:00:00Z");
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
    assert.equal(getLastSyncTime(), "2026-06-01T13:00:00Z");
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
    assert.equal(getLastSyncTime(), "2026-06-01T13:00:00Z");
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
        deleted_collections: [{ id: 33 }],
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
    assert.equal(getLastSyncTime(), "2026-05-01T00:00:00Z");
    assert.ok(getKeyMap("collectionKeyMap")["m33"]); // to try again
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
    env.seedCollectionItems(env.collections.get(rootColId)!, localItem.id);
    env.setPref("itemKeyMap", JSON.stringify({ m50: "PUSH_ITEM" }));
    seedLastSync(env, { m50: localItem }, { title: "Before" });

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
    assert.equal(getPushWatermark(), oldWatermark);
    assert.deepEqual(getRetryPushKeys(), ["PUSH_ITEM"]);

    // Sync 2: updateItem succeeds, uploadFile fails -> pushWatermark still held back
    failUpdate = false;
    const r2 = await engine.sync(api);
    assert.equal(r2.errors, 1);
    assert.equal(getPushWatermark(), oldWatermark);
    assert.deepEqual(getRetryPushKeys(), ["PUSH_ITEM"]);

    // Sync 3: even if pushWatermark were newer than dateModified, retryPushKeys forces retry
    // of what is missing; the title went up in sync 2
    setPushWatermark("2026-06-01T20:00:00.000Z");
    failUpload = false;
    const r3 = await engine.sync(api);
    assert.equal(r3.errors, 0);
    assert.equal(updateCalls, 2);
    assert.equal(uploadCalls, 2);
    assert.deepEqual(getRetryPushKeys(), []);
    assert.notEqual(getPushWatermark(), "2026-06-01T20:00:00.000Z");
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

  it("uploads an attachment that is newer than pushWatermark or unmapped, even if parent dateModified <= pushWatermark", async () => {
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

    // Case C: parent and mapped attachment both older than watermark -> must NOT upload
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
    env.seedCollectionItems(root, [itemA.id, itemB.id, itemC.id]);
    env.setPref(
      "itemKeyMap",
      JSON.stringify({ m1: "PARENT_A", m2: "PARENT_B", m3: "PARENT_C" }),
    );
    env.setPref("fileKeyMap", JSON.stringify({ m90: "ATT_C" }));
    seedLastSync(env, { m1: itemA, m2: itemB, m3: itemC });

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
    assert.deepEqual(pushedIds, []); // nothing else has changed
    assert.deepEqual(uploadedFilenames.sort(), ["new.pdf", "unmapped.pdf"]);
  });

  it("keeps the name of a folder in Zotero if miscite has it as it was added, without a record of the last sync", async () => {
    const root = env.collections.get(rootColId)!;
    env.setPref("lastSyncTime", "2026-06-01T14:00:00Z");
    const localCol = env.addCollection({
      name: "Renamed Locally",
      parentKey: root.key,
    });
    const taken = env.addCollection({ name: "Old", parentKey: root.key });
    env.setPref(
      "collectionKeyMap",
      JSON.stringify({ m25: localCol.id, m26: taken.id }),
    );

    const updatedCollections: Array<{ id: number; name?: string }> = [];
    const api = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection({
            id: 25,
            name: "Original Name",
            is_default: false,
            is_system: false,
            created_at: "2026-06-01T09:00:00.000100Z",
            updated_at: "2026-06-01T09:00:00.000400Z",
          }),
          makeServerCollection({
            id: 26,
            name: "Renamed on the website",
            is_default: false,
            is_system: false,
            created_at: "2026-06-01T09:00:00Z",
            updated_at: "2026-06-01T09:05:00Z",
          }),
        ],
        server_time: "2026-06-01T14:05:00Z",
        has_more: false,
      }),
      updateCollection: async (
        id: number,
        fields: Partial<MisciteCollection>,
      ) => {
        if (fields.name) updatedCollections.push({ id, name: fields.name });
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
    assert.equal(taken.name, "Renamed on the website");
  });

  it("holds back pushWatermark when _pushCollections fails and counts _processDeletes failures in result.errors", async () => {
    const root = env.collections.get(rootColId)!;
    const oldPushWatermark = "2026-06-01T10:00:00.000Z";
    env.setPref("pushWatermark", oldPushWatermark);

    // New local collection whose creation fails on server
    env.addCollection({
      name: "Broken Collection",
      parentKey: root.key,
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
    assert.equal(getPushWatermark(), oldPushWatermark);
    const remainingDeletes = getDeleteQueue();
    assert.equal(remainingDeletes.length, 1);
    assert.equal(remainingDeletes[0].id, "m60");
  });

  it("parses Zotero SQLite UTC dateModified strings strictly as UTC regardless of host timezone", () => {
    const parsed = parseZoteroUtcDate("2026-06-01 15:30:45");
    assert.equal(parsed.toISOString(), "2026-06-01T15:30:45.000Z");

    const childNote = env.addItem({
      itemType: "note",
      dateModified: "2026-06-05 09:00:00",
    });
    const parent = env.addItem({
      dateModified: "2026-06-01 08:00:00",
      notes: [childNote.id],
    });
    assert.equal(
      getEffectiveModifiedDate(parent as unknown as Zotero.Item).toISOString(),
      "2026-06-05T09:00:00.000Z",
    );
  });

  it("preserves Page 1 server_time across multi-page pulls and avoids re-pushing pulled items on Sync 2", async () => {
    env.bumpDateModifiedOnSave = true;
    env.setPref("lastSyncTime", "2026-05-01T00:00:00Z");
    env.setPref("pushWatermark", "2026-05-01T00:00:00Z");

    let page = 0;
    const sync1PutPayloads: UpdateItemRequest[] = [];
    let sync2PutCalls = 0;
    const api = makeStubApi({
      listItems: async (_since?: string, cursor?: string) => {
        page++;
        if (!cursor) {
          return {
            data: [
              makeServerItem({
                id: 101,
                title: "Page 1 Paper",
                work_type: "journal-article",
                updated_at: "2026-06-01T11:00:00Z",
              }),
            ],
            server_time: "2026-06-01T12:00:00Z",
            has_more: true,
            next_cursor: "cur-2",
          };
        }
        return {
          data: [
            makeServerItem({
              id: 102,
              title: "Page 2 Paper",
              updated_at: "2026-06-01T11:30:00Z",
            }),
          ],
          // Later server_time on Page 2 must NOT overwrite Page 1's snapshot
          server_time: "2026-06-01T12:05:00Z",
          has_more: false,
        };
      },
      updateItem: async (id: number, fields: UpdateItemRequest) => {
        sync1PutPayloads.push(fields);
        return {
          data: makeServerItem({ id, zotero_item_key: fields.zotero_item_key }),
          server_time: "2026-06-01T12:06:00Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();
    const r1 = await engine.sync(api);
    assert.equal(r1.errors, 0);
    assert.equal(r1.created, 2);
    assert.equal(page, 2);
    assert.equal(getLastSyncTime(), "2026-06-01T12:00:00Z");
    // Sync 1 PUTs were strictly silent zotero_item_key bindings (no metadata pushes)
    assert.equal(sync1PutPayloads.length, 2);
    for (const payload of sync1PutPayloads) {
      assert.deepEqual(Object.keys(payload), ["zotero_item_key"]);
    }

    // Sync 2 returns empty delta: items created during Sync 1 must NOT re-push
    const api2 = makeStubApi({
      listItems: async () => ({
        data: [],
        server_time: "2026-06-01T12:15:00Z",
        has_more: false,
      }),
      updateItem: async () => {
        sync2PutCalls++;
        return {
          data: makeServerItem({ id: 101 }),
          server_time: "2026-06-01T12:15:00Z",
          has_more: false,
        };
      },
    });
    const r2 = await engine.sync(api2);
    assert.equal(r2.errors, 0);
    assert.equal(sync2PutCalls, 0);
  });

  for (const [cursors, expectedPages] of [
    [["next", undefined], 2],
    [["next", "next"], 2],
    [["one", "two", "one"], 3],
  ] as const) {
    it(`stops with an error, and asks again next time, when the pages go ${cursors.join(", ")}`, async () => {
      env.setPref("lastSyncTime", "2026-05-01T00:00:00Z");
      let page = 0;
      const api = makeStubApi({
        listItems: async () => ({
          data: [makeServerItem({ id: 100 + page, title: `Paper ${page}` })],
          server_time: "2026-06-01T12:00:00Z",
          has_more: true,
          next_cursor: cursors[page++],
        }),
      });
      const res = await new SyncEngine().sync(api);
      assert.equal(page, expectedPages);
      assert.equal(res.created, expectedPages);
      assert.equal(res.errors, 1);
      assert.equal(getLastSyncTime(), "2026-05-01T00:00:00Z");
    });
  }

  it("handles Readlist, Own publications (read-only), local system rename/delete, and Readlist subcollections without freezing pushWatermark", async () => {
    const root = env.collections.get(rootColId)!;
    env.setPref("lastSyncTime", "2026-05-01T00:00:00Z");
    env.setPref("pushWatermark", "2026-05-01T00:00:00.000Z");

    // User locally renamed Readlist -> "My Queue" AND created subcollection "My Queue / To Skim" + "reading_list"
    const localReadlist = env.addCollection({
      name: "My Queue",
      parentKey: root.key,
    });
    const subUnderReadlist = env.addCollection({
      name: "To Skim",
      parentKey: localReadlist.key,
    });
    env.addCollection({
      name: "reading_list",
      parentKey: root.key,
    });
    const localOwnPubs = env.addCollection({
      name: "Own publications",
      parentKey: root.key,
    });
    env.setPref(
      "collectionKeyMap",
      JSON.stringify({ m2: localReadlist.id, m3: localOwnPubs.id }),
    );
    // Simulate a stray local delete queued for system Readlist
    env.setPref(
      "deleteQueue",
      JSON.stringify([{ type: "collection", id: "m2", ts: 1 }]),
    );

    // Item sitting inside Readlist / To Skim AND Own publications
    const item = env.addItem({
      key: "SUB_ITEM",
      dateModified: "2026-06-01 11:10:00",
      fields: { title: "Subfolder Paper" },
      collections: [subUnderReadlist.id, localOwnPubs.id],
    });
    env.seedCollectionItems(subUnderReadlist, item.id);
    env.seedCollectionItems(localOwnPubs, item.id);
    env.setPref("itemKeyMap", JSON.stringify({ m88: "SUB_ITEM" }));
    seedLastSync(env, { m88: item });

    const pushedColCreates: string[] = [];
    const pushedSystemRenames: number[] = [];
    let sentCollectionIds: number[] = [];

    const api = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection({
            id: 1,
            name: "Unfiled",
            is_default: true,
            is_system: true,
            is_membership_locked: true,
          }),
          makeServerCollection({
            id: 2,
            name: "Readlist",
            is_default: false,
            is_system: true,
            is_membership_locked: false,
          }),
          makeServerCollection({
            id: 3,
            name: "Own publications",
            is_default: false,
            is_system: true,
            is_membership_locked: true,
          }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      createCollection: async (name: string) => {
        pushedColCreates.push(name);
        throw new Error(`Should not push reserved collection: ${name}`);
      },
      updateCollection: async (
        id: number,
        fields: Partial<MisciteCollection>,
      ) => {
        // Silent zotero_collection_key binding is allowed on system collections;
        // name/description edits must NEVER be sent for system collections.
        if (fields.name !== undefined || fields.description !== undefined) {
          pushedSystemRenames.push(id);
          throw new Error(`Should not rename system collection: ${id}`);
        }
        return {
          data: makeServerCollection({
            id,
            zotero_collection_key: fields.zotero_collection_key ?? null,
          }),
          server_time: "2026-06-01T12:00:00Z",
          has_more: false,
        };
      },
      updateItem: async (id: number, fields: UpdateItemRequest) => {
        sentCollectionIds = fields.collection_ids ?? [];
        // Server authoritatively keeps Own publications (3) alongside Readlist (2)
        return {
          data: makeServerItem({
            id,
            title: fields.title ?? "Subfolder Paper",
            collection_ids: [2, 3],
          }),
          server_time: "2026-06-01T12:00:00Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);

    assert.equal(res.errors, 0);
    // System collection Readlist snapped back to canonical name & pruned from deleteQueue
    assert.equal(localReadlist.name, "Readlist");
    assert.equal(getDeleteQueue().length, 0);
    // Neither Readlist rename, Readlist/To Skim, nor reading_list were sent to API
    assert.deepEqual(pushedColCreates, []);
    assert.deepEqual(pushedSystemRenames, []);
    // Item under Readlist / To Skim atomically pushed Readlist (2) and excluded locked Own publications (3)
    assert.deepEqual(sentCollectionIds, [2]);
    // Server's authoritative [2, 3] preserved Own publications locally
    assert.ok(item.getCollections().includes(localReadlist.id));
    assert.ok(item.getCollections().includes(localOwnPubs.id));
    // pushWatermark advanced cleanly
    assert.notEqual(getPushWatermark(), "2026-05-01T00:00:00.000Z");
  });

  it("pushes unmapped dragged items and dirty collection-item moves even when dateModified <= pushWatermark", async () => {
    const root = env.collections.get(rootColId)!;
    const proj = env.addCollection({
      id: 300,
      name: "Projects",
      parentKey: root.key,
    });
    env.setPref("lastSyncTime", "2026-06-01T12:00:00Z");
    env.setPref("pushWatermark", "2026-06-01T12:00:00.000Z");
    env.setPref("collectionKeyMap", JSON.stringify({ m20: proj.id }));

    const oldDragged = env.addItem({
      key: "OLD_UNMAPPED",
      dateModified: "2024-02-01 00:00:00",
      fields: { title: "Old Dragged Paper" },
      collections: [proj.id],
    });
    env.seedCollectionItems(proj, oldDragged.id);

    const movedSynced = env.addItem({
      key: "MOVED_SYNCED",
      dateModified: "2024-03-01 00:00:00",
      fields: { title: "Moved Paper" },
      collections: [proj.id],
    });
    env.seedCollectionItems(proj, movedSynced.id);
    env.setPref("itemKeyMap", JSON.stringify({ m44: "MOVED_SYNCED" }));
    env.setPref("dirtyCollectionItemKeys", JSON.stringify(["MOVED_SYNCED"]));
    seedLastSync(env, { m44: movedSynced });

    const createdTitles: string[] = [];
    const updatedIds: number[] = [];
    const setColCalls: Array<{ id: number; cols: number[] }> = [];

    const api = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection(),
          makeServerCollection({
            id: 20,
            name: "Projects",
            is_default: false,
            is_system: false,
          }),
        ],
        server_time: "2026-06-01T13:00:00Z",
        has_more: false,
      }),
      createItem: async (item: CreateItemRequest) => {
        createdTitles.push(item.title ?? "");
        assert.equal(item.collection_mode, "replace");
        setColCalls.push({ id: 501, cols: item.collection_ids ?? [] });
        return {
          data: makeServerItem({
            id: 501,
            title: item.title ?? "",
            collection_ids: item.collection_ids ?? [],
          }),
          server_time: "2026-06-01T13:00:00Z",
          has_more: false,
        };
      },
      updateItem: async (id: number, fields: UpdateItemRequest) => {
        updatedIds.push(id);
        setColCalls.push({ id, cols: fields.collection_ids ?? [] });
        return {
          data: makeServerItem({
            id,
            collection_ids: fields.collection_ids ?? [],
          }),
          server_time: "2026-06-01T13:00:00Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);

    assert.equal(res.errors, 0);
    assert.deepEqual(createdTitles, ["Old Dragged Paper"]);
    assert.deepEqual(updatedIds, [44]);
    assert.deepEqual(
      setColCalls.sort((a, b) => a.id - b.id),
      [
        { id: 44, cols: [20] },
        { id: 501, cols: [20] },
      ],
    );
    assert.deepEqual(getDirtyCollectionItemKeys(), []);
  });

  it("syncs notes two-way on create/update and supports explicit clearing in both directions", async () => {
    env.setPref("lastSyncTime", "2026-05-01T00:00:00Z");
    env.setPref("pushWatermark", "2026-06-01T10:00:00.000Z");

    // 1. Pull create with plain-text note
    const engine = new SyncEngine();
    const api1 = makeStubApi({
      listItems: async () => ({
        data: [
          makeServerItem({
            id: 70,
            title: "Noted Work",
            notes: "Initial note\nLine 2",
            updated_at: "2026-06-01T11:00:00Z",
          }),
        ],
        server_time: "2026-06-01T11:05:00Z",
        has_more: false,
      }),
    });
    await engine.sync(api1);

    const itemKey = getKeyMap("itemKeyMap")["m70"] as string;
    const zItem = Array.from(env.items.values()).find(
      (i) => i.key === itemKey,
    )!;
    const trackedNote = env.items.get(zItem.getNotes()[0])!;
    assert.equal(trackedNote.getNote(), "<p>Initial note<br/>Line 2</p>");

    // 2. Pull update editing server note -> updates trackedNote in place
    const editedItem = makeServerItem({
      id: 70,
      title: "Noted Work",
      notes: "Updated from web",
      updated_at: "2026-06-01T12:00:00Z",
    });
    const api2 = makeStubApi({
      getItem: async () => ({ data: editedItem }),
      listItems: async () => ({
        data: [editedItem],
        server_time: "2026-06-01T12:05:00Z",
        has_more: false,
      }),
    });
    await engine.sync(api2);
    assert.equal(trackedNote.getNote(), "<p>Updated from web</p>");

    // Also attach a personal Zotero note, which the server does not have yet — clearing server notes must NOT touch it
    const personalNote = env.addItem({
      itemType: "note",
      parentKey: zItem.key,
      noteText: "<p>Personal local note</p>",
    });
    zItem.notes.push(personalNote.id);

    // 3. Pull update clearing server note (notes: null) -> trashes ONLY trackedNote
    const clearedItem = makeServerItem({
      id: 70,
      title: "Noted Work",
      notes: null,
      updated_at: "2026-06-01T13:00:00Z",
    });
    const pushedNotes: UpdateItemRequest["notes"][] = [];
    const api3 = makeStubApi({
      getItem: async () => ({ data: clearedItem }),
      listItems: async () => ({
        data: [clearedItem],
        server_time: "2026-06-01T13:05:00Z",
        has_more: false,
      }),
      updateItem: async (id: number, fields: UpdateItemRequest) => {
        if ("notes" in fields) pushedNotes.push(fields.notes);
        return { data: { ...clearedItem, ...fields, id }, has_more: false };
      },
    });
    await engine.sync(api3);
    assert.equal(trackedNote.deleted, true);
    assert.equal(personalNote.deleted, false);
    assert.deepEqual(pushedNotes, ["Personal local note"]);

    // 4. The user writes a note in Zotero, and deletes it again after a sync -> pushes explicit notes: ""
    personalNote.deleted = true;
    const secondNote = env.addItem({
      itemType: "note",
      parentKey: zItem.key,
      noteText: "<p>Will delete locally</p>",
    });
    zItem.notes.push(secondNote.id);
    const api4 = makeStubApi({
      getItem: async (id: number) => ({
        data: makeServerItem({ id, notes: pushedNotes.at(-1) }),
      }),
      updateItem: async (id: number, fields: UpdateItemRequest) => {
        pushedNotes.push(fields.notes);
        return {
          data: makeServerItem({ id, ...fields }),
          server_time: "2026-06-01T16:00:00Z",
          has_more: false,
        };
      },
    });
    await engine.sync(api4);
    secondNote.deleted = true;
    await engine.sync(api4);
    assert.deepEqual(pushedNotes.slice(1), ["Will delete locally", ""]);
  });

  it("deduplicates across library by case-insensitive DOI, OpenAlex ID, and preserves precise Zotero date", async () => {
    const existingDoi = env.addItem({
      key: "EX_DOI",
      dateModified: "2026-05-01 00:00:00",
      fields: {
        title: "DOI Paper",
        DOI: "http://dx.doi.org/10.1093/mind/LIX.236.433",
        date: "2024-05-15",
      },
    });
    const existingOa = env.addItem({
      key: "EX_OA",
      dateModified: "2026-05-01 00:00:00",
      fields: {
        title: "No-DOI Paper",
        extra: "OpenAlex: W998877\nUserNote: keep",
      },
    });

    const api = makeStubApi({
      listItems: async () => ({
        data: [
          makeServerItem({
            id: 201,
            doi: "10.1093/mind/lix.236.433",
            title: "DOI Paper",
            publication_year: 2024,
            updated_at: "2026-06-01T12:00:00Z",
          }),
          makeServerItem({
            id: 202,
            doi: null,
            openalex_id: "https://openalex.org/W998877",
            title: "No-DOI Paper (Edited)",
            updated_at: "2026-06-01T12:00:00Z",
          }),
        ],
        server_time: "2026-06-01T12:05:00Z",
        has_more: false,
      }),
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);
    assert.equal(res.errors, 0);
    assert.equal(res.created, 0);
    assert.equal(getKeyMap("itemKeyMap")["m201"], existingDoi.key);
    assert.equal(getKeyMap("itemKeyMap")["m202"], existingOa.key);
    // Precise Zotero date preserved when publication_year matches
    assert.equal(existingDoi.getField("date"), "2024-05-15");
    assert.ok(existingOa.getField("extra").includes("UserNote: keep"));
  });

  it("handles nested server parent rename/delete without duplicates or orphaned child items", async () => {
    const root = env.collections.get(rootColId)!;
    const parentCol = env.addCollection({
      name: "AI",
      parentKey: root.key,
    });
    const childCol = env.addCollection({
      name: "Agents",
      parentKey: parentCol.key,
    });
    const childItem = env.addItem({
      key: "CHILD_ITEM",
      collections: [childCol.id],
    });
    env.seedCollectionItems(childCol, childItem.id);
    env.setPref(
      "collectionKeyMap",
      JSON.stringify({ m10: parentCol.id, m11: childCol.id }),
    );

    // Server returns child BEFORE parent with identical updated_at during rename AI -> ML
    const apiRename = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection(),
          makeServerCollection({
            id: 11,
            name: "ML / Agents",
            is_default: false,
            is_system: false,
            updated_at: "2026-06-01T12:00:00Z",
          }),
          makeServerCollection({
            id: 10,
            name: "ML",
            is_default: false,
            is_system: false,
            updated_at: "2026-06-01T12:00:00Z",
          }),
        ],
        server_time: "2026-06-01T12:05:00Z",
        has_more: false,
      }),
    });

    const engine = new SyncEngine();
    await engine.sync(apiRename);
    const mlCols = Array.from(env.collections.values()).filter(
      (c) => !c.deleted && c.name === "ML",
    );
    assert.equal(mlCols.length, 1);
    assert.equal(childCol.parentKey, parentCol.key);

    // Now server deletes BOTH m10 and m11 -> child must erase before parent so childItem is rescued into Unfiled (not orphaned or hidden in rootCol)!
    const apiDelete = makeStubApi({
      listCollections: async () => ({
        data: [makeServerCollection()],
        deleted_collections: [{ id: 10 }, { id: 11 }],
        server_time: "2026-06-01T13:00:00Z",
        has_more: false,
      }),
    });
    await engine.sync(apiDelete);
    const unfiledCol = Array.from(env.collections.values()).find(
      (c) => !c.deleted && c.name === "Unfiled" && c.parentKey === root.key,
    );
    assert.ok(unfiledCol);
    assert.equal(unfiledCol.hasItem(childItem.id), true);
    assert.equal(root.hasItem(childItem.id), false);
  });

  it("protects re-linked items from tombstones, pre-seeds claimedKeys, and cancels delete for items restored from Trash", async () => {
    // 1. Tombstone m10 must NOT trash Z1 when Z1 was re-linked to live m20 (even when Z1 is newer!)
    const z1 = env.addItem({
      key: "Z1",
      dateModified: "2026-06-01 15:00:00",
      fields: { title: "Re-saved Paper", DOI: "10.1000/resave" },
    });
    // 2. Unmodified mapped Z2 must NOT be hijacked by new server m30 with same title+year
    const z2 = env.addItem({
      key: "Z2",
      dateModified: "2026-05-01 00:00:00",
      fields: { title: "Shared Title", date: "2025" },
    });
    // 3. Restored item Z3 still queued in deleteQueue must NOT be deleted on server
    const z3 = env.addItem({
      key: "Z3",
      deleted: false,
      dateModified: "2026-05-01 00:00:00",
      fields: { title: "Restored Item" },
    });
    env.setPref("lastSyncTime", "2026-05-01T00:00:00Z");
    env.setPref(
      "itemKeyMap",
      JSON.stringify({ m10: "Z1", m12: "Z2", m13: "Z3" }),
    );
    seedLastSync(env, { m10: z1, m12: z2, m13: z3 }, {}, { inRoot: false });
    env.setPref(
      "deleteQueue",
      JSON.stringify([{ type: "item", id: "m13", ts: 1 }]),
    );

    const serverDeleted: number[] = [];
    const api = makeStubApi({
      listItems: async () => ({
        data: [
          makeServerItem({
            id: 20,
            title: "Re-saved Paper",
            doi: "10.1000/resave",
            updated_at: "2026-06-01T14:00:00Z",
          }),
          makeServerItem({
            id: 30,
            title: "Shared Title",
            doi: null,
            publication_year: 2025,
            updated_at: "2026-06-01T14:00:00Z",
          }),
        ],
        deleted_ids: [10],
        server_time: "2026-06-01T16:00:00Z",
        has_more: false,
      }),
      deleteItem: async (id: number) => {
        serverDeleted.push(id);
        return { ok: true };
      },
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);
    assert.equal(res.errors, 0);
    // Z1 survived tombstone m10 and is mapped to m20
    assert.equal(z1.deleted, false);
    assert.equal(getKeyMap("itemKeyMap")["m20"], "Z1");
    assert.equal(getKeyMap("itemKeyMap")["m10"], undefined);
    // Z2 was NOT hijacked by m30 (m30 created a distinct local item)
    assert.equal(getKeyMap("itemKeyMap")["m12"], "Z2");
    assert.notEqual(getKeyMap("itemKeyMap")["m30"], "Z2");
    // Restored Z3 was NOT deleted on server
    assert.deepEqual(serverDeleted, []);
    assert.equal(getKeyMap("itemKeyMap")["m13"], "Z3");
    assert.equal(getDeleteQueue().length, 0);
    // Verify fileKeyMap helper import stays exercised cleanly
    assert.equal(getFileEntryKey(getFileKeyMap()["m999"]), null);
    assert.equal(
      formatSqlUtc(new Date("2026-06-01T15:00:00Z")),
      "2026-06-01 15:00:00",
    );
    assert.equal(z2.deleted, false);
    assert.equal(z3.deleted, false);
  });
});

describe("Two-Computer Mirror Sync (v0.3.0) & Bug Report id=6 duplicate-collection self-healing", () => {
  let env: MockZoteroEnv;
  let rootColId: number;

  beforeEach(() => {
    env = new MockZoteroEnv();
    env.installGlobals();
    const root = env.addCollection({ key: "Q4IMJV8T", name: "miscite.review" });
    rootColId = root.id;
    env.setPref("rootCollectionId", rootColId);
  });

  it("never reverts a local or Zotero-Synced collection move when server enrichment bumps updated_at without changing collections_updated_at", async () => {
    const root = env.collections.get(rootColId)!;
    const colA = env.addCollection({
      key: "COLA0001",
      name: "ColA",
      parentKey: root.key,
    });
    const colB = env.addCollection({
      key: "COLB0002",
      name: "ColB",
      parentKey: root.key,
    });
    const localItem = env.addItem({
      key: "ITEM0050",
      dateModified: "2026-06-01 10:00:00",
      fields: { title: "Mirror Paper", abstractNote: "" },
      collections: [root.id, colB.id],
    });
    env.seedCollectionItems(root, localItem.id);
    env.seedCollectionItems(colB, localItem.id);

    // Baseline snapshot says last sync had [ColA (20)] at T1.
    // Zotero Sync moved item to ColB (21) while this PC was closed (so NO live
    // dirtyCollectionItemKeys entry exists!).
    env.setPref("lastSyncTime", "2026-06-01T10:00:00Z");
    env.setPref("pushWatermark", "2026-06-01T10:00:00.000Z");
    env.setPref("itemKeyMap", JSON.stringify({ m50: "ITEM0050" }));
    env.setPref(
      "collectionKeyMap",
      JSON.stringify({ m20: "COLA0001", m21: "COLB0002" }),
    );
    env.setPref(
      "itemSyncSnapshot",
      JSON.stringify({
        m50: {
          serverUpdatedAt: "2026-06-01T10:00:00Z",
          serverCollectionsUpdatedAt: "2026-06-01T10:00:00Z",
          collectionIds: [20],
          localModifiedMs: Date.parse("2026-06-01T10:00:00Z"),
          populatedFields: [],
          inRoot: true,
        },
      }),
    );

    const pushedUpdates: UpdateItemRequest[] = [];
    const api = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection({ id: 10, name: "Unfiled" }),
          makeServerCollection({
            id: 20,
            name: "ColA",
            is_default: false,
            is_system: false,
            zotero_collection_key: "COLA0001",
          }),
          makeServerCollection({
            id: 21,
            name: "ColB",
            is_default: false,
            is_system: false,
            zotero_collection_key: "COLB0002",
          }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      listItems: async () => ({
        data: [
          makeServerItem({
            id: 50,
            title: "Mirror Paper",
            abstract: "Enriched abstract from OpenAlex",
            zotero_item_key: "ITEM0050",
            collection_ids: [20], // Server still has old ColA!
            updated_at: "2026-06-01T11:30:00Z", // Bumped by enrichment!
            collections_updated_at: "2026-06-01T10:00:00Z", // Unchanged!
          }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      updateItem: async (id: number, fields: UpdateItemRequest) => {
        pushedUpdates.push(fields);
        return {
          data: makeServerItem({
            id,
            title: "Mirror Paper",
            abstract: "Enriched abstract from OpenAlex",
            zotero_item_key: "ITEM0050",
            collection_ids: fields.collection_ids ?? [21],
            updated_at: "2026-06-01T12:00:05Z",
            collections_updated_at: "2026-06-01T12:00:05Z",
          }),
          server_time: "2026-06-01T12:00:05Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);

    assert.equal(res.errors, 0);
    // Abstract from server enrichment WAS pulled cleanly
    assert.equal(
      localItem.getField("abstractNote"),
      "Enriched abstract from OpenAlex",
    );
    // Item stayed in ColB and was NEVER reverted back to ColA
    assert.equal(localItem.getCollections().includes(colB.id), true);
    assert.equal(localItem.getCollections().includes(colA.id), false);
    // Phase 4 pushed ONLY the collection move [21] atomically
    assert.equal(pushedUpdates.length, 1);
    assert.deepEqual(pushedUpdates[0].collection_ids, [21]);
    // The next pull starts where this one did, not at our own write: a website
    // edit in between must not be skipped
    assert.equal(getLastSyncTime(), "2026-06-01T12:00:00Z");
    assert.deepEqual(getItemSyncSnapshot()["m50"]?.collectionIds, [21]);
  });

  it("reconciles missing/trashed mapped items as deletes in Phase 1 instead of recreating them, and honors 410 Gone & explicit Trash restores", async () => {
    const root = env.collections.get(rootColId)!;
    // m100 was purged/merged via Zotero Sync (not in env.items; Zotero reported it)
    // m101 is in Zotero Trash (deleted=true, empty deleteQueue!)
    const trashedItem = env.addItem({
      key: "TRASH101",
      deleted: true,
      fields: { title: "Trashed Offline" },
    });
    // m102 is deleted on server during this sync (PUT gets 410 Gone)
    const serverDeletedItem = env.addItem({
      key: "SDEL0102",
      dateModified: "2026-06-01 11:00:00",
      fields: { title: "Deleted On Server" },
      collections: [root.id],
    });
    env.seedCollectionItems(root, serverDeletedItem.id);
    // Unmapped lagging copy on PC-B whose zotero_item_key is tombstoned on PC-A meanwhile (POST gets 410 Gone)
    const laggingCopy = env.addItem({
      key: "LAG00103",
      dateModified: "2026-06-01 09:00:00",
      fields: { title: "Lagging PC-B Copy" },
      collections: [root.id],
    });
    env.seedCollectionItems(root, laggingCopy.id);
    // Explicitly restored from local Trash -> sends allow_resurrect: true
    const restoredItem = env.addItem({
      key: "REST0104",
      dateModified: "2026-06-01 11:30:00",
      fields: { title: "Explicitly Restored" },
      collections: [root.id],
    });
    env.seedCollectionItems(root, restoredItem.id);

    env.setPref("lastSyncTime", "2026-06-01T10:00:00Z");
    env.setPref("pushWatermark", "2026-06-01T10:00:00.000Z");
    env.setPref(
      "itemKeyMap",
      JSON.stringify({
        m100: "PURGED10",
        m101: trashedItem.key,
        m102: serverDeletedItem.key,
      }),
    );
    seedLastSync(env, { m102: serverDeletedItem }, { title: "Before" });
    env.setPref("restoredItemKeys", JSON.stringify(["REST0104"]));
    env.setPref(
      "deleteQueue",
      JSON.stringify([{ type: "item", id: "m100", ts: 1 }]),
    );

    const tombstones = [
      { id: 102, zotero_item_key: "SDEL0102" },
      { id: 90, zotero_item_key: "LAG00103" },
    ].map((t) => ({ ...t, deleted_at: "2026-06-01T12:00:02.500Z" }));
    const gone = (id: number) => {
      const { deleted_at } = tombstones.find((t) => t.id === id)!;
      return httpError(410, { deleted: true, deleted_at });
    };
    let areListed = false;
    const deletedOnServer: number[] = [];
    const postPayloads: CreateItemRequest[] = [];
    const api = makeStubApi({
      deleteItem: async (id: number) => {
        deletedOnServer.push(id);
        return {
          ok: true,
          already_deleted: id === 100,
          server_time: "2026-06-01T12:00:01Z",
        };
      },
      listItems: async () => ({
        // Even if server echoed m100 (or had nothing), m100/m101 are already deleted
        data: [],
        deleted_items: areListed ? tombstones : [],
        server_time: "2026-06-01T12:00:02Z",
        has_more: false,
      }),
      updateItem: async (id: number) => {
        if (id === 102) throw gone(102);
        return {
          data: makeServerItem({ id }),
          server_time: "2026-06-01T12:00:03Z",
          has_more: false,
        };
      },
      createItem: async (body: CreateItemRequest) => {
        postPayloads.push(body);
        if (body.zotero_item_key === "LAG00103") throw gone(90);
        return {
          data: makeServerItem({
            id: 504,
            title: body.title ?? "",
            zotero_item_key: body.zotero_item_key,
          }),
          server_time: "2026-06-01T12:00:04Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);

    assert.equal(res.errors, 0);
    // Both missing m100 and trashed m101 propagated DELETE to server in Phase 1
    assert.deepEqual(
      deletedOnServer.sort((a, b) => a - b),
      [100, 101],
    );
    assert.equal(getKeyMap("itemKeyMap")["m100"], undefined);
    assert.equal(getKeyMap("itemKeyMap")["m101"], undefined);
    // 410 on PUT (m102) and POST (LAG00103) trashed nothing yet, without freezing watermark
    assert.equal(serverDeletedItem.deleted, false);
    assert.equal(laggingCopy.deleted, false);
    // Explicitly restored item sent allow_resurrect=true and cleared restoredItemKeys
    const restoredPost = postPayloads.find(
      (p) => p.zotero_item_key === "REST0104",
    );
    assert.equal(restoredPost?.allow_resurrect, true);
    assert.equal(getKeyMap("itemKeyMap")["m504"], "REST0104");
    assert.deepEqual(getRestoredItemKeys(), []);
    // pushWatermark advanced cleanly (not frozen!) and floored to whole seconds
    const pw = getPushWatermark();
    assert.notEqual(pw, "2026-06-01T10:00:00.000Z");
    assert.equal(pw.endsWith(".000Z"), true);
    assert.equal(floorToWholeSecondsMs(1700000000999), 1700000000000);

    // The next pull names both deletes and carries them out
    areListed = true;
    assert.equal((await engine.sync(api)).errors, 0);
    assert.equal(serverDeletedItem.deleted, true);
    assert.equal(laggingCopy.deleted, true);
    assert.equal(getKeyMap("itemKeyMap")["m102"], undefined);
  });

  it("mirrors removal from miscite.review root+subcollections only when snapshot.inRoot is true and not solely Own publications", async () => {
    const root = env.collections.get(rootColId)!;
    const personal = env.addCollection({
      key: "PERS0001",
      name: "Personal Folder",
    });
    env.addCollection({
      key: "FOLDER20",
      name: "Reading",
      parentKey: root.key,
    });
    env.setPref("collectionKeyMap", JSON.stringify({ m20: "FOLDER20" }));

    // Item A: previously inRoot=true, user removed from miscite.review completely
    const removedItem = env.addItem({
      key: "REM00001",
      fields: { title: "Removed From Miscite" },
      collections: [personal.id],
    });
    env.seedCollectionItems(personal, removedItem.id);

    // Item B: solely Own publications (server-managed) -> must NOT delete
    const ownPubItem = env.addItem({
      key: "OWNP0002",
      fields: { title: "My Verified Paper" },
      collections: [personal.id],
    });
    env.seedCollectionItems(personal, ownPubItem.id);

    // Item C: legacy v0.2.0 item with NO snapshot -> must NOT delete
    const legacyItem = env.addItem({
      key: "LEG00003",
      fields: { title: "Legacy Unrooted Item" },
      collections: [personal.id],
    });
    env.seedCollectionItems(personal, legacyItem.id);

    env.setPref(
      "itemKeyMap",
      JSON.stringify({ m1: "REM00001", m2: "OWNP0002", m3: "LEG00003" }),
    );
    env.setPref(
      "itemSyncSnapshot",
      JSON.stringify({
        m1: {
          serverUpdatedAt: "2026-06-01T10:00:00Z",
          serverCollectionsUpdatedAt: "2026-06-01T10:00:00Z",
          collectionIds: [20],
          localModifiedMs: 0,
          populatedFields: [],
          inRoot: true,
          isOwnPublication: false,
        },
        m2: {
          serverUpdatedAt: "2026-06-01T10:00:00Z",
          serverCollectionsUpdatedAt: "2026-06-01T10:00:00Z",
          collectionIds: [],
          localModifiedMs: 0,
          populatedFields: [],
          inRoot: true,
          isOwnPublication: true,
        },
      }),
    );

    const deletedIds: number[] = [];
    const api = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection(),
          makeServerCollection({
            id: 20,
            name: "Reading",
            is_default: false,
            is_system: false,
          }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      listItems: async () => ({
        data: [
          makeServerItem({ id: 2, title: "My Verified Paper" }),
          makeServerItem({ id: 3, title: "Legacy Unrooted Item" }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      deleteItem: async (id: number) => {
        deletedIds.push(id);
        return { ok: true, server_time: "2026-06-01T12:00:00Z" };
      },
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);

    assert.equal(res.errors, 0);
    assert.deepEqual(deletedIds, [1]);
    // Personal Zotero copy stays alive outside miscite.review
    assert.equal(removedItem.deleted, false);
    assert.equal(getKeyMap("itemKeyMap")["m1"], undefined);
    // Own publications and legacy items survived and were adopted into miscite.review/Unfiled (without hidden rootCol)
    assert.equal(getKeyMap("itemKeyMap")["m2"], "OWNP0002");
    assert.equal(getKeyMap("itemKeyMap")["m3"], "LEG00003");
    const adoptedUnfiled = Array.from(env.collections.values()).find(
      (c) => !c.deleted && c.name === "Unfiled" && c.parentKey === root.key,
    );
    assert.ok(adoptedUnfiled);
    assert.equal(adoptedUnfiled.hasItem(legacyItem.id), true);
    assert.equal(root.hasItem(legacyItem.id), false);
  });

  it("defers in-flight Zotero-Synced keys on PC-B and rolls back speculative duplicates on CAS 409 with skipDeleteLog", async () => {
    env.zoteroSyncUserID = 12345;
    env.zoteroSyncUsername = "researcher";

    const api1 = makeStubApi({
      listItems: async () => ({
        data: [
          // Item 200: PC-A already bound KEY_PCA, not yet delivered by Zotero Sync
          makeServerItem({
            id: 200,
            title: "In-Flight From PC-A",
            zotero_item_key: "KEY_PCA1",
          }),
          // Item 201: Brand-new web item (null key); PC-A wins CAS race milliseconds earlier
          makeServerItem({
            id: 201,
            title: "Simultaneous Race Item",
            zotero_item_key: null,
          }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      updateItem: async (id: number) => {
        if (id === 201) {
          const err = new Error("HTTP 409") as Error & {
            status: number;
            body: Record<string, unknown>;
          };
          err.status = 409;
          err.body = {
            detail: "Already claimed",
            existing_zotero_item_key: "KEY_PCA2",
          };
          throw err;
        }
        return {
          data: makeServerItem({ id }),
          server_time: "2026-06-01T12:00:00Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();
    const r1 = await engine.sync(api1);

    assert.equal(r1.errors, 0);
    // Zero duplicates created in Zotero!
    assert.equal(r1.created, 0);
    assert.equal(env.items.size, 0);
    // Both items deferred cleanly in pendingZoteroKeys, and lastSyncTime STILL advanced!
    assert.deepEqual(getPendingZoteroKeys(), {
      m200: "KEY_PCA1",
      m201: "KEY_PCA2",
    });
    assert.equal(getLastSyncTime(), "2026-06-01T12:00:00Z");

    // Now Zotero Sync delivers KEY_PCA1 to PC-B!
    const delivered = env.addItem({
      key: "KEY_PCA1",
      ...asInZotero("In-Flight From PC-A"),
      collections: [rootColId],
    });
    const getItemCalls: number[] = [];
    const api2 = makeStubApi({
      listItems: async () => ({
        data: [],
        server_time: "2026-06-01T12:05:00Z",
        has_more: false,
      }),
      getItem: async (id: number) => {
        getItemCalls.push(id);
        return {
          data: makeServerItem({
            id,
            title: "In-Flight From PC-A",
            zotero_item_key: "KEY_PCA1",
          }),
          server_time: "2026-06-01T12:05:00Z",
          has_more: false,
        };
      },
    });

    const r2 = await engine.sync(api2);
    assert.equal(r2.errors, 0);
    assert.deepEqual(getItemCalls, [200]);
    assert.equal(getKeyMap("itemKeyMap")["m200"], delivered.key);
    assert.deepEqual(getPendingZoteroKeys(), { m201: "KEY_PCA2" });
  });

  it("self-heals all 5 live Bug Report id=6 duplicate-collection cases, duplicate roots, and prevents _pushCollections map-flip", async () => {
    const root = env.collections.get(rootColId)!;
    // Duplicate top-level miscite.review root from concurrent 2-PC first run
    const twinRoot = env.addCollection({
      key: "Z999ROOT",
      name: "miscite.review",
    });
    const twinRootItem = env.addItem({
      key: "TWINROOT",
      fields: { title: "Item in Twin Root" },
    });
    env.seedCollectionItems(twinRoot, twinRootItem.id);

    // Helper to create items quickly
    const mkItem = (k: string) =>
      env.addItem({ key: k, fields: { title: `Paper ${k}` } });
    const i1 = mkItem("I0000001");
    const i2 = mkItem("I0000002");
    const i3 = mkItem("I0000003");
    const i4 = mkItem("I0000004");
    const i5 = mkItem("I0000005");

    // Case 1: llm_prosoc_attn + nested _to-verify twins (MNE8F6FF/PCWBW6GX & FA6YF43I/97HSVRYL)
    const llm1 = env.addCollection({
      key: "MNE8F6FF",
      name: "llm_prosoc_attn",
      parentKey: root.key,
    });
    const toVer1 = env.addCollection({
      key: "PCWBW6GX",
      name: "_to-verify",
      parentKey: llm1.key,
    });
    const llm2 = env.addCollection({
      key: "FA6YF43I",
      name: "llm_prosoc_attn",
      parentKey: root.key,
    });
    const toVer2 = env.addCollection({
      key: "97HSVRYL",
      name: "_to-verify",
      parentKey: llm2.key,
    });
    env.seedCollectionItems(llm1, [i1.id, i2.id]);
    env.seedCollectionItems(llm2, [i1.id, i2.id]);
    env.seedCollectionItems(toVer1, i1.id);
    env.seedCollectionItems(toVer2, i2.id);

    // Case 2: npo_wayback populated twins (37YZQQHU & KCUV3QHS)
    const npo1 = env.addCollection({
      key: "37YZQQHU",
      name: "npo_wayback",
      parentKey: root.key,
    });
    const npo2 = env.addCollection({
      key: "KCUV3QHS",
      name: "npo_wayback",
      parentKey: root.key,
    });
    env.seedCollectionItems(npo1, [i1.id, i3.id]);
    env.seedCollectionItems(npo2, [i1.id, i3.id]);

    // Case 3: platform_validity populated (ERH7QZU5) vs empty (7W6L37RF)
    const platPop = env.addCollection({
      key: "ERH7QZU5",
      name: "platform_validity",
      parentKey: root.key,
    });
    const platEmpty = env.addCollection({
      key: "7W6L37RF",
      name: "platform_validity",
      parentKey: root.key,
    });
    env.seedCollectionItems(platPop, [i1.id, i2.id]);

    // Case 4: prosocial_ai populated (UYESPEFM) vs empty (833EA54K)
    const prosPop = env.addCollection({
      key: "UYESPEFM",
      name: "prosocial_ai",
      parentKey: root.key,
    });
    const prosEmpty = env.addCollection({
      key: "833EA54K",
      name: "prosocial_ai",
      parentKey: root.key,
    });
    env.seedCollectionItems(prosPop, i3.id);

    // Case 5: Readlist (VV3R2UM9) vs lowercase readlist (LNGW5SDG) with unique item i5
    const readUpper = env.addCollection({
      key: "VV3R2UM9",
      name: "Readlist",
      parentKey: root.key,
    });
    const readLower = env.addCollection({
      key: "LNGW5SDG",
      name: "readlist",
      parentKey: root.key,
    });
    env.seedCollectionItems(readUpper, [i1.id, i4.id]);
    env.seedCollectionItems(readLower, [i1.id, i5.id]);

    // Case 6: Extra unmapped folder whose server POST idempotently returns m20 (map-flip guard!)
    const extraAlias = env.addCollection({
      key: "ALIAS999",
      name: "npo_wayback_alias",
      parentKey: root.key,
    });
    env.seedCollectionItems(extraAlias, i4.id);

    env.setPref("pushWatermark", "2026-06-01T12:00:00.000Z");

    const api = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection({
            id: 1,
            name: "Unfiled",
            is_default: true,
            is_system: true,
            is_membership_locked: true,
          }),
          makeServerCollection({
            id: 2,
            name: "Readlist",
            is_default: false,
            is_system: true,
            is_membership_locked: false,
          }),
          makeServerCollection({
            id: 10,
            name: "llm_prosoc_attn",
            is_default: false,
            is_system: false,
          }),
          makeServerCollection({
            id: 11,
            name: "llm_prosoc_attn / _to-verify",
            is_default: false,
            is_system: false,
          }),
          makeServerCollection({
            id: 20,
            name: "npo_wayback",
            is_default: false,
            is_system: false,
          }),
          makeServerCollection({
            id: 30,
            name: "platform_validity",
            is_default: false,
            is_system: false,
          }),
          makeServerCollection({
            id: 40,
            name: "prosocial_ai",
            is_default: false,
            is_system: false,
          }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      createCollection: async (name: string) => {
        if (name === "npo_wayback_alias") {
          // Simulate server idempotently returning existing m20
          return {
            data: makeServerCollection({
              id: 20,
              name: "npo_wayback",
              is_default: false,
              is_system: false,
            }),
            server_time: "2026-06-01T12:00:00Z",
            has_more: false,
          };
        }
        return {
          data: makeServerCollection({
            id: 99,
            name,
            is_default: false,
            is_system: false,
          }),
          server_time: "2026-06-01T12:00:00Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);
    assert.equal(res.errors, 0);

    const liveCols = Array.from(env.collections.values()).filter(
      (c) => !c.deleted,
    );
    // 1. Only ONE miscite.review root survived, and twinRoot's item was preserved (filed into Unfiled without hidden rootCol)
    assert.equal(
      liveCols.filter((c) => c.name.toLowerCase() === "miscite.review").length,
      1,
    );
    const survivingUnfiled = liveCols.find(
      (c) => c.name === "Unfiled" && c.parentKey === root.key,
    );
    assert.ok(survivingUnfiled);
    assert.equal(survivingUnfiled.hasItem(twinRootItem.id), true);
    assert.equal(root.hasItem(twinRootItem.id), false);
    assert.equal(twinRoot.deleted, true);

    // 2. Every duplicate group collapsed to exactly 1 canonical folder
    const countByNorm = (n: string) =>
      liveCols.filter((c) => c.name.toLowerCase() === n.toLowerCase()).length;
    assert.equal(countByNorm("llm_prosoc_attn"), 1);
    assert.equal(countByNorm("_to-verify"), 1);
    assert.equal(countByNorm("npo_wayback"), 1);
    assert.equal(countByNorm("platform_validity"), 1);
    assert.equal(countByNorm("prosocial_ai"), 1);
    assert.equal(countByNorm("readlist"), 1);

    // 3. Nested _to-verify preserved BOTH i1 and i2 under surviving llm_prosoc_attn
    const survivingToVer = liveCols.find((c) => c.name === "_to-verify")!;
    assert.equal(survivingToVer.hasItem(i1.id), true);
    assert.equal(survivingToVer.hasItem(i2.id), true);

    // 4. Populated folders beat empty twins
    assert.equal(platEmpty.deleted, true);
    assert.equal(platPop.deleted, false);
    assert.equal(prosEmpty.deleted, true);
    assert.equal(prosPop.deleted, false);

    // 5. Canonical Readlist beat lowercase readlist and absorbed i5
    assert.equal(readLower.deleted, true);
    assert.equal(readUpper.deleted, false);
    assert.equal(readUpper.name, "Readlist");
    assert.equal(readUpper.hasItem(i5.id), true);

    // 6. _pushCollections map-flip guard merged extraAlias into npo1 instead of flipping m20
    assert.equal(extraAlias.deleted, true);
    assert.equal(npo1.hasItem(i4.id), true);
    assert.equal(getKeyMap("collectionKeyMap")["m20"], "37YZQQHU");
  });

  it("does not revert child subcollections into a recreated old parent when renaming a parent collection locally", async () => {
    const root = env.collections.get(rootColId)!;
    // User renamed Parent -> NewParent at 11:00; Child.dateModified stayed at 08:00!
    const parentCol = env.addCollection({
      key: "PAR00010",
      name: "NewParent",
      parentKey: root.key,
    });
    const childCol = env.addCollection({
      key: "CHD00011",
      name: "Child",
      parentKey: parentCol.key,
    });
    env.setPref("pushWatermark", "2026-06-01T10:00:00.000Z");
    env.setPref(
      "collectionKeyMap",
      JSON.stringify({ m10: "PAR00010", m11: "CHD00011" }),
    );
    env.setPref(
      "collectionSyncSnapshot",
      JSON.stringify({
        m10: { path: "Parent", serverUpdatedAt: "2026-06-01T09:00:00Z" },
        m11: {
          path: "Parent / Child",
          serverUpdatedAt: "2026-06-01T09:00:00Z",
        },
      }),
    );

    const pushedRenames: Array<{ id: number; name?: string }> = [];
    const api = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection({ id: 1, name: "Unfiled" }),
          makeServerCollection({
            id: 10,
            name: "Parent",
            is_default: false,
            is_system: false,
            zotero_collection_key: "PAR00010",
            updated_at: "2026-06-01T09:00:00Z",
          }),
          makeServerCollection({
            id: 11,
            name: "Parent / Child",
            is_default: false,
            is_system: false,
            zotero_collection_key: "CHD00011",
            // Server updated_at (09:00) > Child.dateModified (08:00)!
            updated_at: "2026-06-01T09:00:00Z",
          }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      updateCollection: async (
        id: number,
        fields: Partial<MisciteCollection>,
      ) => {
        if (fields.name !== undefined) {
          pushedRenames.push({ id, name: fields.name });
        }
        return {
          data: makeServerCollection({
            id,
            name: fields.name ?? "",
            is_default: false,
            is_system: false,
            updated_at: "2026-06-01T12:00:01Z",
          }),
          server_time: "2026-06-01T12:00:01Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);
    assert.equal(res.errors, 0);
    // Old "Parent" was NEVER recreated, Child stayed under NewParent, and NewParent was pushed
    const oldParents = Array.from(env.collections.values()).filter(
      (c) => !c.deleted && c.name === "Parent",
    );
    assert.equal(oldParents.length, 0);
    assert.equal(childCol.parentKey, parentCol.key);
    assert.deepEqual(pushedRenames, [{ id: 10, name: "NewParent" }]);
  });

  it("mirrors explicit clear_fields in both directions while keeping newly-linked sparse items non-destructive", async () => {
    const root = env.collections.get(rootColId)!;
    // Item 1: previously had doi & abstract populated; user cleared both in Zotero
    const clearedLocal = env.addItem({
      key: "CLR00001",
      dateModified: "2026-06-01 11:00:00",
      fields: { title: "Cleared Fields Paper", DOI: "", abstractNote: "" },
      collections: [root.id],
    });
    env.seedCollectionItems(root, clearedLocal.id);

    // Item 2: server explicitly cleared doi that was previously populated
    const clearedServer = env.addItem({
      key: "CLR00002",
      dateModified: "2026-06-01 09:00:00",
      fields: { title: "Server Cleared DOI", DOI: "10.1000/wrong" },
      collections: [root.id],
    });
    env.seedCollectionItems(root, clearedServer.id);

    env.setPref("lastSyncTime", "2026-06-01T10:00:00Z");
    env.setPref("pushWatermark", "2026-06-01T10:00:00.000Z");
    env.setPref(
      "itemKeyMap",
      JSON.stringify({ m1: "CLR00001", m2: "CLR00002" }),
    );
    seedLastSync(
      env,
      { m1: clearedLocal },
      { doi: "10.1000/old", abstract: "Old abstract" },
    );
    seedLastSync(env, { m2: clearedServer }, { doi: "10.1000/wrong" });

    let pushedClearFields: string[] | undefined;
    const api = makeStubApi({
      listItems: async () => ({
        data: [
          makeServerItem({
            id: 2,
            title: "Server Cleared DOI",
            doi: null,
            zotero_item_key: "CLR00002",
            updated_at: "2026-06-01T11:30:00Z",
          }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      updateItem: async (id: number, fields: UpdateItemRequest) => {
        if (id === 1) pushedClearFields = fields.clear_fields;
        return {
          data: makeServerItem({ id, doi: null, abstract: null }),
          server_time: "2026-06-01T12:00:01Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);

    assert.equal(res.errors, 0);
    assert.deepEqual(pushedClearFields?.sort(), ["abstract", "doi"]);
    assert.equal(clearedServer.getField("DOI"), "");
  });

  it("fullResync flushes pending local deletes first and requests include_deleted=true without wiping keymaps", async () => {
    const root = env.collections.get(rootColId)!;
    // m1 was trashed locally; m2 was deleted on server (delivered via deleted_items)
    env.addItem({ key: "LOCDEL01", deleted: true });
    const srvDel = env.addItem({
      key: "SRVDEL02",
      fields: { title: "Deleted On Server" },
      collections: [root.id],
    });
    env.seedCollectionItems(root, srvDel.id);
    env.setPref("lastSyncTime", "2026-06-01T10:00:00Z");
    env.setPref(
      "itemKeyMap",
      JSON.stringify({ m1: "LOCDEL01", m2: "SRVDEL02" }),
    );

    const callOrder: string[] = [];
    let sawIncludeDeleted = false;
    let sawSince: string | undefined = "sentinel";
    const api = makeStubApi({
      deleteItem: async (id: number) => {
        callOrder.push(`delete:${id}`);
        return { ok: true, server_time: "2026-06-01T12:00:00Z" };
      },
      listItems: async (
        since?: string,
        _cursor?: string,
        includeDeleted?: boolean,
      ) => {
        callOrder.push("listItems");
        sawSince = since;
        sawIncludeDeleted = Boolean(includeDeleted);
        return {
          data: [],
          deleted_ids: [2],
          deleted_items: [
            {
              id: 2,
              zotero_item_key: "SRVDEL02",
              deleted_at: "2026-06-01T11:00:00Z",
            },
          ],
          server_time: "2026-06-01T12:00:05Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();
    const res = await engine.fullResync(api);

    assert.equal(res.errors, 0);
    // Local delete flushed BEFORE full pull
    assert.deepEqual(callOrder, ["delete:1", "listItems"]);
    assert.equal(sawSince, undefined);
    assert.equal(sawIncludeDeleted, true);
    // Server tombstone trashed SRVDEL02 cleanly (never re-pushed!)
    assert.equal(srvDel.deleted, true);
    assert.equal(getKeyMap("itemKeyMap")["m1"], undefined);
    assert.equal(getKeyMap("itemKeyMap")["m2"], undefined);
  });

  it("uses dirtyCollectionItemTimes on true concurrent moves and preserves locally-edited child notes via getEffectiveModifiedDate", async (t) => {
    const now = Date.parse("2026-06-01T12:40:00Z");
    t.mock.timers.enable({ apis: ["Date"], now });
    const root = env.collections.get(rootColId)!;
    const colA = env.addCollection({
      key: "CA000001",
      name: "ColA",
      parentKey: root.key,
    });
    const colB = env.addCollection({
      key: "CB000002",
      name: "ColB",
      parentKey: root.key,
    });
    const colC = env.addCollection({
      key: "CC000003",
      name: "ColC",
      parentKey: root.key,
    });

    // Parent item dateModified is OLD (09:00), but child note was edited at 12:30
    // (AFTER server updated_at 11:30!), AND local collection moved ColA -> ColB at 12:30
    // (AFTER server collections_updated_at 11:30 moving ColA -> ColC!).
    const childNote = env.addItem({
      key: "NOTE0099",
      itemType: "note",
      noteText: "<p>My newer local note</p>",
      dateModified: "2026-06-01 12:30:00",
    });
    const item = env.addItem({
      key: "CONC0099",
      dateModified: "2026-06-01 09:00:00",
      fields: { title: "Concurrent Paper" },
      collections: [root.id, colB.id],
      notes: [childNote.id],
    });
    childNote.parentKey = item.key;
    env.seedCollectionItems(root, item.id);
    env.seedCollectionItems(colB, item.id);

    env.setPref("lastSyncTime", "2026-06-01T10:00:00Z");
    env.setPref("pushWatermark", "2026-06-01T10:00:00.000Z");
    env.setPref("itemKeyMap", JSON.stringify({ m99: "CONC0099" }));
    env.setPref("noteKeyMap", JSON.stringify({ m99: "NOTE0099" }));
    env.setPref(
      "collectionKeyMap",
      JSON.stringify({ m20: "CA000001", m21: "CB000002", m22: "CC000003" }),
    );
    env.setPref("dirtyCollectionItemKeys", JSON.stringify(["CONC0099"]));
    env.setPref(
      "dirtyCollectionItemTimes",
      JSON.stringify({ CONC0099: Date.parse("2026-06-01T12:30:00Z") }),
    );
    env.setPref(
      "itemSyncSnapshot",
      JSON.stringify({
        m99: {
          serverUpdatedAt: "2026-06-01T10:00:00Z",
          serverCollectionsUpdatedAt: "2026-06-01T10:00:00Z",
          collectionIds: [20],
          localModifiedMs: Date.parse("2026-06-01T09:00:00Z"),
          populatedFields: ["notes"],
          inRoot: true,
        },
      }),
    );

    let pushedPayload: UpdateItemRequest | null = null;
    const serverItem = makeServerItem({
      id: 99,
      title: "Concurrent Paper",
      notes: "Stale server note",
      zotero_item_key: "CONC0099",
      collection_ids: [22],
      updated_at: "2026-06-01T11:30:00Z",
      collections_updated_at: "2026-06-01T11:30:00Z",
    });
    const api = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection({ id: 1, name: "Unfiled" }),
          makeServerCollection({
            id: 20,
            name: "ColA",
            is_default: false,
            is_system: false,
            zotero_collection_key: "CA000001",
          }),
          makeServerCollection({
            id: 21,
            name: "ColB",
            is_default: false,
            is_system: false,
            zotero_collection_key: "CB000002",
          }),
          makeServerCollection({
            id: 22,
            name: "ColC",
            is_default: false,
            is_system: false,
            zotero_collection_key: "CC000003",
          }),
        ],
        server_time: "2026-06-01T12:40:00Z",
        has_more: false,
      }),
      getItem: async () => ({ data: serverItem }),
      listItems: async () => ({
        data: [serverItem],
        server_time: "2026-06-01T12:40:00Z",
        has_more: false,
      }),
      updateItem: async (id: number, fields: UpdateItemRequest) => {
        pushedPayload = fields;
        return {
          data: makeServerItem({
            id,
            notes: fields.notes ?? null,
            collection_ids: fields.collection_ids ?? [21],
            updated_at: "2026-06-01T12:40:05Z",
            collections_updated_at: "2026-06-01T12:40:05Z",
          }),
          server_time: "2026-06-01T12:40:05Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);

    assert.equal(res.errors, 0);
    // Newer local child note survived pull (not overwritten with "Stale server note")
    assert.equal(childNote.getNote(), "<p>My newer local note</p>");
    // Newer local collection ColB won over older concurrent server move to ColC (and never reverted to ColA)
    assert.equal(item.getCollections().includes(colB.id), true);
    assert.equal(item.getCollections().includes(colC.id), false);
    assert.equal(item.getCollections().includes(colA.id), false);
    // Both pushed atomically to server
    // The state file is from before `serverFields`, so nobody knows whether the
    // website's note is new as well: both stay
    assert.equal(
      (pushedPayload as UpdateItemRequest | null)?.notes,
      "My newer local note\n\nStale server note",
    );
    assert.deepEqual(
      (pushedPayload as UpdateItemRequest | null)?.collection_ids,
      [21],
    );
  });

  it("preserves pending Zotero-Synced collection memberships during Phase 3/4 and converges once the collection arrives", async (t) => {
    const now = Date.parse("2026-06-01T12:00:00Z");
    t.mock.timers.enable({ apis: ["Date"], now });
    env.zoteroSyncUserID = 12345;
    env.zoteroSyncUsername = "researcher";
    const root = env.collections.get(rootColId)!;
    const unfiledCol = env.addCollection({
      key: "UNF00001",
      name: "Unfiled",
      parentKey: root.key,
    });
    const col10 = env.addCollection({
      key: "COL00010",
      name: "ExistingCol",
      parentKey: root.key,
    });
    const item1 = env.addItem({
      key: "ITEM0100",
      dateModified: "2026-06-01 10:00:00",
      fields: { title: "Only In Pending Col" },
      collections: [root.id],
    });
    const item2 = env.addItem({
      key: "ITEM0101",
      dateModified: "2026-06-01 11:30:00",
      fields: { title: "Edited While Col Pending" },
      collections: [root.id, col10.id],
    });
    const item3 = env.addItem({
      key: "ITEM0102",
      dateModified: "2026-06-01 10:00:00",
      fields: { title: "Moved From ColA To Pending ColX" },
      collections: [root.id, col10.id],
    });
    env.seedCollectionItems(root, [item1.id, item2.id, item3.id]);
    env.seedCollectionItems(col10, [item2.id, item3.id]);

    env.setPref("lastSyncTime", "2026-06-01T10:00:00Z");
    env.setPref("pushWatermark", "2026-06-01T10:00:00.000Z");
    env.setPref(
      "itemKeyMap",
      JSON.stringify({ m100: "ITEM0100", m101: "ITEM0101", m102: "ITEM0102" }),
    );
    env.setPref(
      "collectionKeyMap",
      JSON.stringify({ m1: "UNF00001", m10: "COL00010" }),
    );
    env.setPref(
      "itemSyncSnapshot",
      JSON.stringify({
        m100: {
          serverUpdatedAt: "2026-06-01T10:00:00Z",
          serverCollectionsUpdatedAt: "2026-06-01T10:00:00Z",
          collectionIds: [],
          localModifiedMs: Date.parse("2026-06-01T10:00:00Z"),
          populatedFields: [],
          inRoot: true,
        },
        m101: {
          serverUpdatedAt: "2026-06-01T10:00:00Z",
          serverCollectionsUpdatedAt: "2026-06-01T10:00:00Z",
          collectionIds: [10],
          localModifiedMs: Date.parse("2026-06-01T10:00:00Z"),
          populatedFields: [],
          inRoot: true,
        },
        m102: {
          serverUpdatedAt: "2026-06-01T10:00:00Z",
          serverCollectionsUpdatedAt: "2026-06-01T10:00:00Z",
          collectionIds: [10],
          localModifiedMs: Date.parse("2026-06-01T10:00:00Z"),
          populatedFields: [],
          inRoot: true,
        },
      }),
    );

    const serverCollections = [
      makeServerCollection({
        id: 1,
        name: "Unfiled",
        zotero_collection_key: "UNF00001",
      }),
      makeServerCollection({
        id: 10,
        name: "ExistingCol",
        is_default: false,
        is_system: false,
        zotero_collection_key: "COL00010",
      }),
      makeServerCollection({
        id: 50,
        name: "PendingColX",
        is_default: false,
        is_system: false,
        zotero_collection_key: "COL_X050",
      }),
    ];
    const sync1Puts: Array<{ id: number; cols?: number[] }> = [];
    const api1 = makeStubApi({
      listCollections: async () => ({
        data: serverCollections,
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      listItems: async () => ({
        data: [
          makeServerItem({
            id: 100,
            title: "Only In Pending Col",
            zotero_item_key: "ITEM0100",
            collection_ids: [50],
            updated_at: "2026-06-01T11:00:00Z",
            collections_updated_at: "2026-06-01T11:00:00Z",
          }),
          makeServerItem({
            id: 101,
            title: "Old Title",
            zotero_item_key: "ITEM0101",
            collection_ids: [10, 50],
            updated_at: "2026-06-01T11:00:00Z",
            collections_updated_at: "2026-06-01T11:00:00Z",
          }),
          makeServerItem({
            id: 102,
            title: "Moved From ColA To Pending ColX",
            zotero_item_key: "ITEM0102",
            collection_ids: [50],
            updated_at: "2026-06-01T11:00:00Z",
            collections_updated_at: "2026-06-01T11:00:00Z",
          }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      updateItem: async (id: number, fields: UpdateItemRequest) => {
        sync1Puts.push({ id, cols: fields.collection_ids });
        return {
          data: makeServerItem({
            id,
            title: fields.title ?? "",
            zotero_item_key: fields.zotero_item_key,
            collection_ids: fields.collection_ids ?? [10, 50],
            updated_at: "2026-06-01T12:00:01Z",
            collections_updated_at: "2026-06-01T11:00:00Z",
          }),
          server_time: "2026-06-01T12:00:01Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();
    const r1 = await engine.sync(api1);
    assert.equal(r1.errors, 0);
    // m50 was deferred into pendingZoteroColKeys
    assert.deepEqual(getPendingZoteroColKeys(), { m50: "COL_X050" });
    // Item 100 did NOT push an empty collection_ids wiping m50, and did NOT fall back to Unfiled!
    // Item 102 stays in col10 until m50 is there (NOT Unfiled), and did NOT push [10, 50]!
    // Item 101 pushed its local metadata edit and left [10, 50] alone!
    assert.deepEqual(sync1Puts, [{ id: 101, cols: undefined }]);
    assert.equal(item1.getCollections().includes(unfiledCol.id), false);
    assert.deepEqual(item3.getCollections(), [col10.id]);
    assert.deepEqual(getItemSyncSnapshot()["m100"]?.collectionIds, [50]);
    assert.deepEqual(getItemSyncSnapshot()["m101"]?.collectionIds, [10, 50]);
    assert.deepEqual(getItemSyncSnapshot()["m102"]?.collectionIds, [10]);

    // Sync 2: Zotero Sync delivers COL_X050 (empty) to PC-B
    const col50 = env.addCollection({
      key: "COL_X050",
      name: "PendingColX",
      parentKey: root.key,
    });
    const sync2Puts: number[] = [];
    const fetchedIds: number[] = [];
    const api2 = makeStubApi({
      listCollections: async () => ({
        data: serverCollections,
        server_time: "2026-06-01T12:05:00Z",
        has_more: false,
      }),
      listItems: async () => ({
        data: [],
        server_time: "2026-06-01T12:05:00Z",
        has_more: false,
      }),
      getItem: async (id: number) => {
        fetchedIds.push(id);
        const titleById: Record<number, string> = {
          100: "Only In Pending Col",
          101: "Edited While Col Pending",
          102: "Moved From ColA To Pending ColX",
        };
        const keyById: Record<number, string> = {
          100: "ITEM0100",
          101: "ITEM0101",
          102: "ITEM0102",
        };
        return {
          data: makeServerItem({
            id,
            title: titleById[id],
            zotero_item_key: keyById[id],
            collection_ids: id === 101 ? [10, 50] : [50],
            updated_at: "2026-06-01T12:00:01Z",
            collections_updated_at: "2026-06-01T11:00:00Z",
          }),
          server_time: "2026-06-01T12:05:00Z",
          has_more: false,
        };
      },
      updateItem: async (id: number) => {
        sync2Puts.push(id);
        return {
          data: makeServerItem({ id }),
          server_time: "2026-06-01T12:05:01Z",
          has_more: false,
        };
      },
    });

    const r2 = await engine.sync(api2);
    assert.equal(r2.errors, 0);
    assert.deepEqual(getPendingZoteroColKeys(), {});
    assert.deepEqual(
      fetchedIds.sort((a, b) => a - b),
      [100, 101, 102],
    );
    // All items converged into newly-arrived COL_X050 with zero redundant PUTs!
    assert.equal(item1.getCollections().includes(col50.id), true);
    assert.equal(item2.getCollections().includes(col50.id), true);
    assert.equal(item2.getCollections().includes(col10.id), true);
    assert.equal(item3.getCollections().includes(col50.id), true);
    assert.equal(item3.getCollections().includes(col10.id), false);
    assert.equal(item3.getCollections().includes(unfiledCol.id), false);
    // Transient rootCol anchor is cleanly stripped once col50 arrives!
    assert.equal(item3.getCollections().includes(root.id), false);
    assert.deepEqual(sync2Puts, []);
  });

  it("isolates per-item serverUpdatedAt snapshots across multi-item pushes without cross-item contamination", async () => {
    const root = env.collections.get(rootColId)!;
    const itemA = env.addItem({
      key: "ISO0000A",
      dateModified: "2026-06-01 11:00:00",
      fields: { title: "Item A" },
      collections: [root.id],
    });
    const itemB = env.addItem({
      key: "ISO0000B",
      dateModified: "2026-06-01 11:00:00",
      fields: { title: "Item B" },
      collections: [root.id],
    });
    env.seedCollectionItems(root, [itemA.id, itemB.id]);

    env.setPref("lastSyncTime", "2026-06-01T10:00:00Z");
    env.setPref("pushWatermark", "2026-06-01T10:00:00.000Z");
    env.setPref(
      "itemKeyMap",
      JSON.stringify({ m1: "ISO0000A", m2: "ISO0000B" }),
    );

    seedLastSync(env, { m1: itemA, m2: itemB }, { title: "Before" });

    const api = makeStubApi({
      updateItem: async (id: number) => ({
        data: makeServerItem({
          id,
          updated_at:
            id === 1 ? "2026-06-01T12:00:10Z" : "2026-06-01T12:00:05Z",
          collections_updated_at:
            id === 1 ? "2026-06-01T12:00:10Z" : "2026-06-01T12:00:05Z",
        }),
        server_time: "2026-06-01T12:00:10Z",
        has_more: false,
      }),
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);
    assert.equal(res.errors, 0);
    // Each item keeps its OWN updated_at (m2 is NOT contaminated by m1's 12:00:10Z!)
    const snap = getItemSyncSnapshot();
    assert.equal(snap["m1"]?.serverUpdatedAt, "2026-06-01T12:00:10Z");
    assert.equal(snap["m2"]?.serverUpdatedAt, "2026-06-01T12:00:05Z");
  });

  it("erases parent+child deleted_collections tombstones deepest-first rescuing child items and trashes a deleted pending item once it arrives", async () => {
    const root = env.collections.get(rootColId)!;
    const parentCol = env.addCollection({
      key: "DELPAR10",
      name: "OldParent",
      parentKey: root.key,
    });
    const childCol = env.addCollection({
      key: "DELCHD11",
      name: "OldChild",
      parentKey: parentCol.key,
    });
    const rescuedItem = env.addItem({
      key: "RESCUE01",
      fields: { title: "Rescued Child Item" },
      collections: [childCol.id],
    });
    env.seedCollectionItems(childCol, rescuedItem.id);

    // Arrived pending Zotero-Synced item that was deleted on server in the meantime
    const arrivedGone = env.addItem({
      key: "GONE0250",
      fields: { title: "Deleted Before Arrival" },
    });
    env.seedCollectionItems(root, arrivedGone.id);
    env.setPref(
      "collectionKeyMap",
      JSON.stringify({ m10: "DELPAR10", m11: "DELCHD11" }),
    );
    env.setPref("pendingZoteroKeys", JSON.stringify({ m250: "GONE0250" }));

    const api = makeStubApi({
      listCollections: async () => ({
        data: [makeServerCollection({ id: 1, name: "Unfiled" })],
        // Parent m10 listed BEFORE child m11 (matching server entity_id ASC order)
        deleted_collections: [
          {
            id: 10,
            zotero_collection_key: "DELPAR10",
            deleted_at: "2026-06-01T11:00:00Z",
          },
          {
            id: 11,
            zotero_collection_key: "DELCHD11",
            deleted_at: "2026-06-01T11:00:00Z",
          },
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      listItems: async () => ({
        data: [],
        deleted_items: [
          {
            id: 250,
            zotero_item_key: "GONE0250",
            deleted_at: "2026-06-01T11:00:00Z",
          },
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);
    assert.equal(res.errors, 0);
    // Child item rescued into Unfiled (not orphaned or hidden in rootCol) before parent/child collections erased!
    const rescuedUnfiled = Array.from(env.collections.values()).find(
      (c) => !c.deleted && c.name === "Unfiled" && c.parentKey === root.key,
    );
    assert.ok(rescuedUnfiled);
    assert.equal(rescuedUnfiled.hasItem(rescuedItem.id), true);
    assert.equal(root.hasItem(rescuedItem.id), false);
    assert.equal(parentCol.deleted, true);
    assert.equal(childCol.deleted, true);
    // Arrived pending item was trashed & its keymap cleaned up (no dangling mapping!)
    assert.equal(arrivedGone.deleted, true);
    assert.equal(getKeyMap("itemKeyMap")["m250"], undefined);
    assert.deepEqual(getPendingZoteroKeys(), {});
  });

  it("enforces Zotero.DB transaction invariants in mock and wraps addItemsToCollection / reconcileRootCollections in transactions", async () => {
    const root = env.collections.get(rootColId)!;
    const itemA = env.addItem({
      key: "TXITEM01",
      dateModified: "2026-06-01 10:00:00",
      fields: { title: "Tx Paper A" },
    });
    const itemB = env.addItem({
      key: "TXITEM02",
      dateModified: "2026-06-01 10:00:00",
      fields: { title: "Tx Paper B" },
    });

    // Non-Tx Zotero write APIs MUST reject with "Not in transaction" outside executeTransaction
    await assert.rejects(() => root.addItems([itemA.id]), /Not in transaction/);
    await assert.rejects(() => root.addItem(itemA.id), /Not in transaction/);
    await assert.rejects(
      () => root.removeItems([itemA.id]),
      /Not in transaction/,
    );
    await assert.rejects(() => root.removeItem(itemA.id), /Not in transaction/);
    await assert.rejects(() => itemA.save(), /Not in transaction/);
    await assert.rejects(() => itemA.erase(), /Not in transaction/);
    await assert.rejects(() => root.save(), /Not in transaction/);
    await assert.rejects(() => root.erase(), /Not in transaction/);
    await assert.rejects(
      () =>
        (
          Zotero.Items as unknown as {
            trash: (id: number) => Promise<void>;
          }
        ).trash(itemA.id),
      /Not in transaction/,
    );
    await assert.rejects(
      () =>
        (
          Zotero.Items as unknown as {
            erase: (id: number) => Promise<void>;
          }
        ).erase(itemA.id),
      /Not in transaction/,
    );
    await assert.rejects(
      () =>
        (
          Zotero.Collections as unknown as {
            erase: (id: number) => Promise<void>;
          }
        ).erase(root.id),
      /Not in transaction/,
    );

    // Nested executeTransaction / *Tx inside executeTransaction MUST reject (deadlocks in Zotero)
    await assert.rejects(
      () =>
        Zotero.DB.executeTransaction(async () => {
          await itemA.saveTx();
        }),
      /Nested Zotero\.DB\.executeTransaction/,
    );

    // addItemsToCollection wraps batch addItems inside a single DB transaction without bumping dateModified
    env.bumpDateModifiedOnSave = true;
    const txBefore = env.transactionCount;
    await addItemsToCollection(root as unknown as Zotero.Collection, [
      itemA.id,
      itemA.id,
      itemB.id,
    ]);
    assert.equal(env.transactionCount, txBefore + 1);
    assert.equal(Zotero.DB.inTransaction(), false);
    assert.equal(root.hasItem(itemA.id), true);
    assert.equal(root.hasItem(itemB.id), true);
    assert.equal(itemA.dateModified, "2026-06-01 10:00:00");
    assert.equal(itemB.dateModified, "2026-06-01 10:00:00");

    // Also verify single-item fallback when col.addItems is unavailable
    const fallbackCol = env.addCollection({
      key: "FBCOL001",
      name: "FallbackCol",
      parentKey: root.key,
    });
    const fallbackProxy = {
      id: fallbackCol.id,
      hasItem: (id: number) => fallbackCol.hasItem(id),
      addItem: (id: number, opts?: { skipDateModifiedUpdate?: boolean }) =>
        fallbackCol.addItem(id, opts),
    } as unknown as Zotero.Collection;
    const txBeforeFallback = env.transactionCount;
    await addItemsToCollection(fallbackProxy, [itemA.id, itemB.id]);
    assert.equal(env.transactionCount, txBeforeFallback + 1);
    assert.equal(fallbackCol.hasItem(itemA.id), true);
    assert.equal(fallbackCol.hasItem(itemB.id), true);

    // Duplicate top-level "miscite.review" root reconciliation runs cleanly inside transactions
    const dupRoot = env.addCollection({
      key: "ZZZ_DUPR",
      name: "miscite.review",
      parentKey: false,
    });
    const dupItem = env.addItem({
      key: "DUPITEM1",
      dateModified: "2026-06-01 09:00:00",
      fields: { title: "Dup Root Item" },
    });
    env.seedCollectionItems(dupRoot, dupItem.id);
    const winningId = await reconcileRootCollections(1);
    assert.equal(winningId, root.id);
    assert.equal(root.hasItem(dupItem.id), true);
    assert.equal(dupRoot.deleted, true);
    assert.equal(dupItem.dateModified, "2026-06-01 09:00:00");
    assert.equal(Zotero.DB.inTransaction(), false);
  });

  it("completes create, subcollection root-adoption, and duplicate-merge sync paths strictly inside Zotero.DB transactions", async () => {
    const root = env.collections.get(rootColId)!;
    const subA = env.addCollection({
      key: "AAA_SUB1",
      name: "Project",
      parentKey: root.key,
    });
    const subB = env.addCollection({
      key: "ZZZ_SUB2",
      name: "Project",
      parentKey: root.key,
    });
    // Item present only in duplicate subB (not yet in rootCol) -> hits both _mergeCollectionIntoWinner and _pushItems root adoption
    const localOnlyInSub = env.addItem({
      key: "SUBONLY1",
      dateModified: "2026-06-01 10:00:00",
      fields: { title: "Subcollection Only Paper" },
    });
    env.seedCollectionItems(subB, localOnlyInSub.id);

    env.bumpDateModifiedOnSave = true;
    const api = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection({ id: 1, name: "Unfiled" }),
          makeServerCollection({
            id: 10,
            name: "Project",
            is_default: false,
            is_system: false,
            zotero_collection_key: "AAA_SUB1",
          }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      listItems: async () => ({
        data: [
          makeServerItem({
            id: 500,
            title: "Brand New Pulled Paper",
            collection_ids: [10],
            updated_at: "2026-06-01T11:00:00Z",
            collections_updated_at: "2026-06-01T11:00:00Z",
          }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      createItem: async (payload: CreateItemRequest) => ({
        data: makeServerItem({
          id: 501,
          title: payload.title,
          zotero_item_key: payload.zotero_item_key,
          collection_ids: payload.collection_ids ?? [10],
          updated_at: "2026-06-01T12:00:01Z",
          collections_updated_at: "2026-06-01T12:00:01Z",
        }),
        server_time: "2026-06-01T12:00:01Z",
        has_more: false,
      }),
    });

    const txStart = env.transactionCount;
    const engine = new SyncEngine();
    const res = await engine.sync(api);

    assert.equal(res.errors, 0);
    assert.equal(res.created, 2);
    assert.ok(env.transactionCount > txStart);
    assert.equal(Zotero.DB.inTransaction(), false);
    assert.equal(subB.deleted, true);
    assert.equal(subA.hasItem(localOnlyInSub.id), true);
    assert.equal(root.hasItem(localOnlyInSub.id), false);
    assert.equal(localOnlyInSub.dateModified, "2026-06-01 10:00:00");
    // Newly created pulled item landed cleanly in Project (without hidden rootCol)
    const pulledKey = getKeyMap("itemKeyMap")["m500"] as string;
    const pulledItem = Zotero.Items.getByLibraryAndKey(1, pulledKey);
    assert.ok(pulledItem);
    assert.equal(root.hasItem(pulledItem.id), false);
    assert.equal(subA.hasItem(pulledItem.id), true);
  });

  it("auto-migrates hidden rootCol off v0.3.1 items so moving to a personal collection or removing from Unfiled never bounces back into Unfiled", async () => {
    const root = env.collections.get(rootColId)!;
    const unfiled = env.addCollection({
      key: "UNF00022",
      name: "Unfiled",
      parentKey: root.key,
    });
    const colA = env.addCollection({
      key: "COLA0051",
      name: "campaign_study / _to-verify",
      parentKey: root.key,
    });
    const colB = env.addCollection({
      key: "COLB0050",
      name: "campaign_study",
      parentKey: root.key,
    });
    const personalCol = env.addCollection({
      key: "PERS9999",
      name: "My Personal Reading",
    });

    // Simulate legacy v0.3.1 state: item9447 sits in BOTH hidden rootCol AND colA!
    const item9447 = env.addItem({
      key: "ZHFVA6K2",
      dateModified: "2026-06-01 10:00:00",
      fields: { title: "Calculating DAF Payout" },
      collections: [root.id, colA.id],
    });
    // Second item that will move between two mapped miscite.review subcollections (colA -> colB)
    const itemMoveInside = env.addItem({
      key: "INMOVE01",
      dateModified: "2026-06-01 10:00:00",
      fields: { title: "Moved Inside Miscite" },
      collections: [root.id, colA.id],
    });
    // Third item already in Unfiled (with hidden rootCol) that user will remove from Unfiled
    const itemUnfiled = env.addItem({
      key: "UNFREM01",
      dateModified: "2026-06-01 10:00:00",
      fields: { title: "Remove From Unfiled" },
      collections: [root.id, unfiled.id],
    });
    env.seedCollectionItems(root, [
      item9447.id,
      itemMoveInside.id,
      itemUnfiled.id,
    ]);
    env.seedCollectionItems(colA, [item9447.id, itemMoveInside.id]);
    env.seedCollectionItems(unfiled, itemUnfiled.id);

    env.setPref("lastSyncTime", "2026-06-01T10:00:00Z");
    env.setPref("pushWatermark", "2026-06-01T10:00:00.000Z");
    env.setPref(
      "itemKeyMap",
      JSON.stringify({
        m9447: "ZHFVA6K2",
        m9448: "INMOVE01",
        m9449: "UNFREM01",
      }),
    );
    env.setPref(
      "collectionKeyMap",
      JSON.stringify({ m22: "UNF00022", m50: "COLB0050", m51: "COLA0051" }),
    );
    env.setPref(
      "itemSyncSnapshot",
      JSON.stringify({
        m9447: {
          serverUpdatedAt: "2026-06-01T10:00:00Z",
          serverCollectionsUpdatedAt: "2026-06-01T10:00:00Z",
          collectionIds: [51],
          localModifiedMs: Date.parse("2026-06-01T10:00:00Z"),
          populatedFields: [],
          inRoot: true,
        },
        m9448: {
          serverUpdatedAt: "2026-06-01T10:00:00Z",
          serverCollectionsUpdatedAt: "2026-06-01T10:00:00Z",
          collectionIds: [51],
          localModifiedMs: Date.parse("2026-06-01T10:00:00Z"),
          populatedFields: [],
          inRoot: true,
        },
        m9449: {
          serverUpdatedAt: "2026-06-01T10:00:00Z",
          serverCollectionsUpdatedAt: "2026-06-01T10:00:00Z",
          collectionIds: [],
          localModifiedMs: Date.parse("2026-06-01T10:00:00Z"),
          populatedFields: [],
          inRoot: true,
        },
      }),
    );

    const serverCols = [
      makeServerCollection({
        id: 22,
        name: "Unfiled",
        is_default: true,
        is_system: true,
        zotero_collection_key: "UNF00022",
      }),
      makeServerCollection({
        id: 50,
        name: "campaign_study",
        is_default: false,
        is_system: false,
        zotero_collection_key: "COLB0050",
      }),
      makeServerCollection({
        id: 51,
        name: "campaign_study / _to-verify",
        is_default: false,
        is_system: false,
        zotero_collection_key: "COLA0051",
      }),
    ];
    const puts: Array<{ id: number; cols?: number[] }> = [];
    const deletedIds: number[] = [];
    const api = makeStubApi({
      listCollections: async () => ({
        data: serverCols,
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      // The first sync after the upgrade asks for all items, once
      listItems: async (since?: string) => ({
        data: since
          ? []
          : [item9447, itemMoveInside, itemUnfiled].map((item, i) =>
              makeServerItem({
                ...zoteroToMisciteData(item as unknown as Zotero.Item),
                id: 9447 + i,
                zotero_item_key: item.key,
                collection_ids: [[51], [51], [22]][i],
                updated_at: "2026-06-01T10:00:00Z",
                collections_updated_at: "2026-06-01T10:00:00Z",
              }),
            ),
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      updateItem: async (id: number, fields: UpdateItemRequest) => {
        puts.push({ id, cols: fields.collection_ids });
        return {
          data: makeServerItem({
            id,
            zotero_item_key: fields.zotero_item_key,
            collection_ids:
              fields.collection_ids && fields.collection_ids.length > 0
                ? fields.collection_ids
                : [22],
            updated_at: "2026-06-01T12:05:00Z",
            collections_updated_at: "2026-06-01T12:05:00Z",
          }),
          server_time: "2026-06-01T12:05:00Z",
          has_more: false,
        };
      },
      deleteItem: async (id: number) => {
        deletedIds.push(id);
        return { ok: true, server_time: "2026-06-01T12:05:00Z" };
      },
    });

    env.bumpDateModifiedOnSave = true;
    const engine = new SyncEngine();

    // Sync 1 (v0.3.2 upgrade): auto-strips hidden rootCol from all 3 items with 0 PUTs & untouched dateModified!
    const r1 = await engine.sync(api);
    assert.equal(r1.errors, 0);
    assert.deepEqual(puts, []);
    assert.deepEqual(deletedIds, []);
    assert.equal(root.hasItem(item9447.id), false);
    assert.equal(colA.hasItem(item9447.id), true);
    assert.equal(root.hasItem(itemMoveInside.id), false);
    assert.equal(colA.hasItem(itemMoveInside.id), true);
    assert.equal(root.hasItem(itemUnfiled.id), false);
    assert.equal(unfiled.hasItem(itemUnfiled.id), true);
    assert.equal(item9447.dateModified, "2026-06-01 10:00:00");

    // Now user moves in Zotero:
    // - item9447: colA -> personalCol (outside miscite.review)
    // - itemMoveInside: colA -> colB (inside miscite.review)
    // - itemUnfiled: removed from Unfiled
    item9447.removeFromCollection(colA.id);
    item9447.addToCollection(personalCol.id);
    itemMoveInside.removeFromCollection(colA.id);
    itemMoveInside.addToCollection(colB.id);
    itemUnfiled.removeFromCollection(unfiled.id);

    // Sync 2:
    // - item9447 & itemUnfiled cleanly DELETE from miscite (NEVER bounce into Unfiled!)
    // - item9447 stays alive in personalCol!
    // - itemMoveInside cleanly updates to [50] (colB) with zero Unfiled & zero DELETE!
    const r2 = await engine.sync(api);
    assert.equal(r2.errors, 0);
    assert.deepEqual(
      deletedIds.sort((a, b) => a - b),
      [9447, 9449],
    );
    assert.deepEqual(puts, [{ id: 9448, cols: [50] }]);
    assert.equal(item9447.deleted, false);
    assert.equal(personalCol.hasItem(item9447.id), true);
    assert.equal(unfiled.hasItem(item9447.id), false);
    assert.equal(root.hasItem(item9447.id), false);
    assert.equal(unfiled.hasItem(itemUnfiled.id), false);
    assert.equal(colB.hasItem(itemMoveInside.id), true);
    assert.equal(colA.hasItem(itemMoveInside.id), false);
    assert.equal(unfiled.hasItem(itemMoveInside.id), false);
    assert.equal(root.hasItem(itemMoveInside.id), false);
  });

  it("preserves personal Zotero items outside miscite.review on server tombstones and 410 Gone while trashing miscite-only items", async () => {
    const root = env.collections.get(rootColId)!;
    const colA = env.addCollection({
      key: "COLA0010",
      name: "ProjectA",
      parentKey: root.key,
    });
    const personal = env.addCollection({
      key: "PERS0001",
      name: "My Thesis",
    });

    // 1. Server tombstone (deleted_items) for item in BOTH colA + personal -> detach only, DO NOT trash!
    const personalTomb = env.addItem({
      key: "PTOMB001",
      fields: { title: "Personal + Miscite Tombstone" },
    });
    env.seedCollectionItems(colA, personalTomb.id);
    env.seedCollectionItems(root, personalTomb.id);
    env.seedCollectionItems(personal, personalTomb.id);

    // 2. Server tombstone (deleted_items) for item ONLY in colA -> trash!
    const misciteOnlyTomb = env.addItem({
      key: "MTOMB002",
      fields: { title: "Miscite Only Tombstone" },
    });
    env.seedCollectionItems(colA, misciteOnlyTomb.id);

    // 3. HTTP 410 on PUT, then a tombstone, for item in personal + colA -> detach only, DO NOT trash!
    const personal410 = env.addItem({
      key: "P410_003",
      dateModified: "2026-06-01 11:30:00",
      fields: { title: "Personal 410 Item" },
    });
    env.seedCollectionItems(colA, personal410.id);
    env.seedCollectionItems(personal, personal410.id);

    // 4. HTTP 404 on extraFetchIds (retryPullIds), 410 on POST, then a tombstone, for item in personal + colA -> detach only!
    const personalRetry410 = env.addItem({
      key: "PR410_04",
      fields: { title: "Personal Retry 410" },
    });
    env.seedCollectionItems(colA, personalRetry410.id);
    env.seedCollectionItems(personal, personalRetry410.id);

    env.setPref("lastSyncTime", "2026-06-01T10:00:00Z");
    env.setPref("pushWatermark", "2026-06-01T10:00:00.000Z");
    env.setPref("collectionKeyMap", JSON.stringify({ m10: "COLA0010" }));
    env.setPref(
      "itemKeyMap",
      JSON.stringify({
        m1: "PTOMB001",
        m2: "MTOMB002",
        m3: "P410_003",
        m4: "PR410_04",
      }),
    );
    env.setPref("retryPullIds", JSON.stringify([4]));
    seedLastSync(
      env,
      {
        m1: personalTomb,
        m2: misciteOnlyTomb,
        m3: personal410,
        m4: personalRetry410,
      },
      { title: "Before" },
      { collectionIds: [10] },
    );
    const deleted_at = "2026-06-01T12:00:01Z"; // during the first sync
    const gone = httpError(410, { deleted: true, deleted_at });
    let isSecondSync = false;

    const api = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection({ id: 1, name: "Unfiled" }),
          makeServerCollection({
            id: 10,
            name: "ProjectA",
            is_default: false,
            is_system: false,
            zotero_collection_key: "COLA0010",
          }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      listItems: async () => ({
        data: [],
        deleted_items: isSecondSync
          ? [
              { id: 3, zotero_item_key: "P410_003", deleted_at },
              { id: 4, zotero_item_key: "PR410_04", deleted_at },
            ]
          : [
              {
                id: 1,
                zotero_item_key: "PTOMB001",
                deleted_at: "2026-06-01T11:00:00Z",
              },
              {
                id: 2,
                zotero_item_key: "MTOMB002",
                deleted_at: "2026-06-01T11:00:00Z",
              },
            ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      getItem: async (id: number) => {
        if (id === 4) throw httpError(404);
        return {
          data: makeServerItem({ id }),
          server_time: "2026-06-01T12:00:00Z",
          has_more: false,
        };
      },
      createItem: async () => {
        throw gone;
      },
      updateItem: async (id: number) => {
        if (id === 3) throw gone;
        return {
          data: makeServerItem({ id }),
          server_time: "2026-06-01T12:00:00Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();
    assert.equal((await engine.sync(api)).errors, 0);
    isSecondSync = true;
    assert.equal((await engine.sync(api)).errors, 0);
    // Personal items preserved alive in `personal`, cleanly detached from miscite.review!
    assert.equal(personalTomb.deleted, false);
    assert.equal(personal.hasItem(personalTomb.id), true);
    assert.equal(colA.hasItem(personalTomb.id), false);
    assert.equal(root.hasItem(personalTomb.id), false);

    assert.equal(personal410.deleted, false);
    assert.equal(personal.hasItem(personal410.id), true);
    assert.equal(colA.hasItem(personal410.id), false);

    assert.equal(personalRetry410.deleted, false);
    assert.equal(personal.hasItem(personalRetry410.id), true);
    assert.equal(colA.hasItem(personalRetry410.id), false);

    // Miscite-only item was trashed cleanly
    assert.equal(misciteOnlyTomb.deleted, true);
    assert.deepEqual(getKeyMap("itemKeyMap"), {});
  });

  it("guards unmapped miscite.review subcollections from falling back to Unfiled and records pendingZoteroColKeys on POST /collections 409", async () => {
    env.zoteroSyncUserID = 12345;
    env.zoteroSyncUsername = "researcher";
    const root = env.collections.get(rootColId)!;
    const unfiled = env.addCollection({
      key: "UNF00001",
      name: "Unfiled",
      parentKey: root.key,
    });
    const colA = env.addCollection({
      key: "COLA0010",
      name: "ColA",
      parentKey: root.key,
    });
    // Local unmapped folder whose POST /collections returns 409 awaiting winner COL_WIN_50
    const colPending = env.addCollection({
      key: "COL_LOCB",
      name: "ColNew",
      parentKey: root.key,
    });

    const mappedItem = env.addItem({
      key: "GUARD001",
      dateModified: "2026-06-01 10:00:00",
      fields: { title: "Moved To Unmapped Folder" },
    });
    const unmappedItem = env.addItem({
      key: "GUARD002",
      dateModified: "2026-06-01 10:00:00",
      fields: { title: "New Item In Unmapped Folder" },
    });
    env.seedCollectionItems(colPending, [mappedItem.id, unmappedItem.id]);

    env.setPref("lastSyncTime", "2026-06-01T10:00:00Z");
    env.setPref("pushWatermark", "2026-06-01T10:00:00.000Z");
    env.setPref(
      "collectionKeyMap",
      JSON.stringify({ m1: "UNF00001", m10: "COLA0010" }),
    );
    env.setPref("itemKeyMap", JSON.stringify({ m100: "GUARD001" }));
    env.setPref(
      "itemSyncSnapshot",
      JSON.stringify({
        m100: {
          serverUpdatedAt: "2026-06-01T10:00:00Z",
          serverCollectionsUpdatedAt: "2026-06-01T10:00:00Z",
          collectionIds: [10],
          localModifiedMs: Date.parse("2026-06-01T10:00:00Z"),
          populatedFields: [],
          inRoot: true,
          inMisciteSubtree: true,
        },
      }),
    );

    const putCalls: UpdateItemRequest[] = [];
    let postItemCalls = 0;
    const api = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection({
            id: 1,
            name: "Unfiled",
            zotero_collection_key: "UNF00001",
          }),
          makeServerCollection({
            id: 10,
            name: "ColA",
            is_default: false,
            is_system: false,
            zotero_collection_key: "COLA0010",
          }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      createCollection: async () => {
        const err = new Error("HTTP 409") as Error & {
          status: number;
          body: Record<string, unknown>;
        };
        err.status = 409;
        err.body = {
          detail: "Collection already bound",
          existing_zotero_collection_key: "COL_WIN5",
          data: makeServerCollection({
            id: 50,
            name: "ColNew",
            is_default: false,
            is_system: false,
            zotero_collection_key: "COL_WIN5",
          }),
        };
        throw err;
      },
      updateItem: async (_id: number, fields: UpdateItemRequest) => {
        putCalls.push(fields);
        return {
          data: makeServerItem({ id: 100, collection_ids: [10] }),
          server_time: "2026-06-01T12:00:01Z",
          has_more: false,
        };
      },
      createItem: async () => {
        postItemCalls++;
        return {
          data: makeServerItem({ id: 101, collection_ids: [1] }),
          server_time: "2026-06-01T12:00:01Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);

    assert.equal(res.errors, 0);
    // POST /collections 409 recorded pendingZoteroColKeys
    assert.deepEqual(getPendingZoteroColKeys(), { m50: "COL_WIN5" });
    // Neither mapped nor unmapped item pushed collection_ids: [] -> Unfiled!
    assert.deepEqual(putCalls, []);
    assert.equal(postItemCalls, 0);
    assert.equal(unfiled.hasItem(mappedItem.id), false);
    assert.equal(unfiled.hasItem(unmappedItem.id), false);
    assert.equal(colPending.hasItem(mappedItem.id), true);
    assert.equal(colA.hasItem(mappedItem.id), false);
  });

  it("skips redundant PUT /items/{id} on file-only syncs, ignores missing-on-disk attachments, and preserves server files when deleting 1 of 2 duplicate local attachments", async () => {
    const root = env.collections.get(rootColId)!;
    const colA = env.addCollection({
      key: "COLA0010",
      name: "Papers",
      parentKey: root.key,
    });

    // Item 1: unchanged metadata/collections + absent on-disk PDF -> 0 PUTs, 0 uploads!
    const missingAtt = env.addItem({
      key: "ATT_MISS1",
      itemType: "attachment",
      filePath: "/zotero/missing-on-disk.pdf",
      attachmentFilename: "missing-on-disk.pdf",
      dateModified: "2026-06-01 10:00:00",
    });
    const itemMissing = env.addItem({
      key: "ITEM_M01",
      dateModified: "2026-06-01 10:00:00",
      fields: { title: "On-Demand Attachment Paper" },
      attachments: [missingAtt.id],
    });

    // Item 2: unchanged metadata/collections + brand-new readable PDF -> uploads file directly with 0 PUT /items/{id}!
    const newPdfBytes = new TextEncoder().encode("%PDF-1.7 brand new");
    env.files.set("/zotero/new.pdf", newPdfBytes);
    const newAtt = env.addItem({
      key: "ATT_NEW2",
      itemType: "attachment",
      filePath: "/zotero/new.pdf",
      attachmentFilename: "new.pdf",
      dateModified: "2026-06-01 10:00:00",
    });
    const itemNewFile = env.addItem({
      key: "ITEM_F02",
      dateModified: "2026-06-01 10:00:00",
      fields: { title: "File Only Upload Paper" },
      attachments: [newAtt.id],
    });

    // Item 3: 2 duplicate local attachments bound to m70; 1 trashed, 1 still live -> must NOT delete m70!
    const dupTrashed = env.addItem({
      key: "ATT_DUP_T",
      itemType: "attachment",
      deleted: true,
    });
    const dupLive = env.addItem({
      key: "ATT_DUP_L",
      itemType: "attachment",
      deleted: false,
    });
    const itemDupAtt = env.addItem({
      key: "ITEM_D03",
      dateModified: "2026-06-01 10:00:00",
      fields: { title: "Duplicate Attachment Item" },
      attachments: [dupTrashed.id, dupLive.id],
    });

    env.seedCollectionItems(colA, [
      itemMissing.id,
      itemNewFile.id,
      itemDupAtt.id,
    ]);
    env.setPref("lastSyncTime", "2026-06-01T10:00:00Z");
    env.setPref("pushWatermark", "2026-06-01T10:00:00.000Z");
    env.setPref("collectionKeyMap", JSON.stringify({ m10: "COLA0010" }));
    env.setPref(
      "itemKeyMap",
      JSON.stringify({ m1: "ITEM_M01", m2: "ITEM_F02", m3: "ITEM_D03" }),
    );
    seedLastSync(
      env,
      { m1: itemMissing, m2: itemNewFile, m3: itemDupAtt },
      {},
      { collectionIds: [10] },
    );
    setFileKeyMap({
      m70: {
        key: "ATT_DUP_T",
        sha256: sha256Of("dup"),
        extraKeys: ["ATT_DUP_L"],
      },
    });

    const putIds: number[] = [];
    const uploadedItemIds: number[] = [];
    const deletedFileIds: number[] = [];
    const api = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection({ id: 1, name: "Unfiled" }),
          makeServerCollection({
            id: 10,
            name: "Papers",
            is_default: false,
            is_system: false,
            zotero_collection_key: "COLA0010",
          }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      updateItem: async (id: number) => {
        putIds.push(id);
        return {
          data: makeServerItem({ id, collection_ids: [10] }),
          server_time: "2026-06-01T12:00:01Z",
          has_more: false,
        };
      },
      uploadFile: async (
        itemId: number,
        filename: string,
        _ct: string,
        data: Uint8Array,
      ) => {
        uploadedItemIds.push(itemId);
        return {
          data: {
            id: 80,
            item_id: itemId,
            filename,
            content_type: "application/pdf",
            file_size: data.byteLength,
            sha256: sha256Of(data),
            source: "upload",
            created_at: "2026-06-01T12:00:01Z",
          },
          item_updated_at: "2026-06-01T12:00:01Z",
          server_time: "2026-06-01T12:00:01Z",
          has_more: false,
        };
      },
      deleteFile: async (id: number) => {
        deletedFileIds.push(id);
        return { ok: true, server_time: "2026-06-01T12:00:01Z" };
      },
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);

    assert.equal(res.errors, 0);
    // Zero redundant PUT /items/{id} calls!
    assert.deepEqual(putIds, []);
    // Only item 2's readable new PDF uploaded directly
    assert.deepEqual(uploadedItemIds, [2]);
    // Server file m70 NOT deleted because ATT_DUP_L is still live; dead key pruned cleanly!
    assert.deepEqual(deletedFileIds, []);
    assert.deepEqual(getFileEntryKeys(getFileKeyMap()["m70"]), ["ATT_DUP_L"]);
  });

  it("resolves conflicting_item_id 409s, suppresses repeating deferred 409 POSTs, and advances lastSyncTime cleanly", async () => {
    env.zoteroSyncUserID = 12345;
    env.zoteroSyncUsername = "researcher";
    const root = env.collections.get(rootColId)!;
    const colA = env.addCollection({
      key: "COLA0010",
      name: "Project",
      parentKey: root.key,
    });

    // Item A: stale map m9413 whose PUT hits 409 with conflicting_item_id=888 (no data)
    const itemConf = env.addItem({
      key: "CONF0888",
      dateModified: "2026-06-01 11:30:00",
      fields: { title: "Cross-Mapped Item" },
    });
    // Item B: unmapped local duplicate whose POST hits 409 with winner WIN_KEY9 not yet arrived via Zotero Sync
    const itemDup = env.addItem({
      key: "LOCDUP02",
      dateModified: "2026-06-01 11:30:00",
      fields: { title: "Deferred Duplicate Item", DOI: "10.1000/test" },
    });
    env.seedCollectionItems(colA, [itemConf.id, itemDup.id]);

    env.setPref("lastSyncTime", "2026-06-01T10:00:00Z");
    env.setPref("pushWatermark", "2026-06-01T10:00:00.000Z");
    env.setPref("collectionKeyMap", JSON.stringify({ m10: "COLA0010" }));
    env.setPref("itemKeyMap", JSON.stringify({ m9413: "CONF0888" }));
    seedLastSync(
      env,
      { m9413: itemConf },
      { title: "Before" },
      { collectionIds: [10] },
    );

    const serverItems: Record<number, Partial<MisciteItem>> = {
      888: { title: "Cross-Mapped Item", zotero_item_key: "CONF0888" },
      777: { title: "Deferred Duplicate Item", zotero_item_key: "WIN_KEY9" },
    };
    const getItem = async (id: number) => {
      if (!serverItems[id]) throw httpError(404);
      return {
        data: makeServerItem({
          id,
          ...serverItems[id],
          collection_ids: [10],
          updated_at: "2026-06-01T11:00:00Z",
          collections_updated_at: "2026-06-01T11:00:00Z",
        }),
        server_time: "2026-06-01T12:00:01Z",
        has_more: false,
      };
    };
    let postCount = 0;
    const api1 = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection({ id: 1, name: "Unfiled" }),
          makeServerCollection({
            id: 10,
            name: "Project",
            is_default: false,
            is_system: false,
            zotero_collection_key: "COLA0010",
          }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      listItems: async () => ({
        data: [],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      updateItem: async (id: number) => {
        if (id === 9413) {
          const err = new Error("HTTP 409") as Error & {
            status: number;
            body: Record<string, unknown>;
          };
          err.status = 409;
          err.body = {
            detail: "Another library item already uses this Zotero key.",
            conflicting_item_id: 888,
            existing_zotero_item_key: "CONF0888",
          };
          throw err;
        }
        return {
          data: makeServerItem({ id, collection_ids: [10] }),
          server_time: "2026-06-01T12:00:01Z",
          has_more: false,
        };
      },
      getItem,
      createItem: async () => {
        postCount++;
        const err = new Error("HTTP 409") as Error & {
          status: number;
          body: Record<string, unknown>;
        };
        err.status = 409;
        err.body = {
          detail: "Library item is already linked to another Zotero key.",
          existing_zotero_item_key: "WIN_KEY9",
          data: makeServerItem({
            id: 777,
            title: "Deferred Duplicate Item",
            zotero_item_key: "WIN_KEY9",
            collection_ids: [10],
          }),
        };
        throw err;
      },
    });

    const engine = new SyncEngine();
    const r1 = await engine.sync(api1);
    assert.equal(r1.errors, 0);
    // m9413 rebound to m888!
    assert.equal(getKeyMap("itemKeyMap")["m9413"], undefined);
    assert.equal(getKeyMap("itemKeyMap")["m888"], "CONF0888");
    // LOCDUP02 deferred without error; lastSyncTime advanced cleanly!
    assert.deepEqual(getPendingZoteroKeys(), { m777: "WIN_KEY9" });
    assert.deepEqual(getDeferredConflictKeys(), {
      LOCDUP02: { mapKey: "m777", winnerKey: "WIN_KEY9" },
    });
    assert.equal(getLastSyncTime(), "2026-06-01T12:00:00Z");
    assert.equal(postCount, 1);

    // Cycle 2 (5 min later, WIN_KEY9 still in flight): ZERO repeat POST /items -> 409!
    const api2 = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection({ id: 1, name: "Unfiled" }),
          makeServerCollection({
            id: 10,
            name: "Project",
            is_default: false,
            is_system: false,
            zotero_collection_key: "COLA0010",
          }),
        ],
        server_time: "2026-06-01T12:05:00Z",
        has_more: false,
      }),
      listItems: async () => ({
        data: [],
        server_time: "2026-06-01T12:05:00Z",
        has_more: false,
      }),
      getItem,
      createItem: async () => {
        postCount++;
        throw new Error("should not repeat POST /items while deferred");
      },
    });
    const r2 = await engine.sync(api2);
    assert.equal(r2.errors, 0);
    assert.equal(postCount, 1);
    assert.equal(getLastSyncTime(), "2026-06-01T12:05:00Z");

    // Cycle 3: WIN_KEY9 arrives via Zotero Sync -> links m777, and LOCDUP02 stays: only the user can merge the two
    const winnerArrived = env.addItem({
      key: "WIN_KEY9",
      dateModified: "2026-06-01 11:00:00",
      ...asInZotero("Deferred Duplicate Item"),
    });
    env.seedCollectionItems(colA, winnerArrived.id);
    const api3 = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection({ id: 1, name: "Unfiled" }),
          makeServerCollection({
            id: 10,
            name: "Project",
            is_default: false,
            is_system: false,
            zotero_collection_key: "COLA0010",
          }),
        ],
        server_time: "2026-06-01T12:10:00Z",
        has_more: false,
      }),
      listItems: async () => ({
        data: [],
        server_time: "2026-06-01T12:10:00Z",
        has_more: false,
      }),
      getItem,
    });
    const r3 = await engine.sync(api3);
    assert.equal(r3.errors, 0);
    assert.equal(getKeyMap("itemKeyMap")["m777"], "WIN_KEY9");
    assert.equal(itemDup.deleted, false);
    assert.equal(colA.hasItem(itemDup.id), true);
    assert.deepEqual(r3.duplicateTitles, ["Deferred Duplicate Item"]);
    assert.deepEqual(getPendingZoteroKeys(), {});
    assert.equal(getLastSyncTime(), "2026-06-01T12:10:00Z");
  });

  it("force-relinks single-PC 409 conflicts when Zotero Sync is not configured", async () => {
    env.zoteroSyncUserID = 0;
    env.zoteroSyncUsername = "";
    const root = env.collections.get(rootColId)!;
    const colA = env.addCollection({
      key: "COLA0010",
      name: "Project",
      parentKey: root.key,
    });
    const localItem = env.addItem({
      key: "SINGLE01",
      dateModified: "2026-06-01 11:30:00",
      fields: { title: "Single PC Item", DOI: "10.1000/test" },
    });
    env.seedCollectionItems(colA, localItem.id);
    env.setPref("lastSyncTime", "2026-06-01T10:00:00Z");
    env.setPref("pushWatermark", "2026-06-01T10:00:00.000Z");
    env.setPref("collectionKeyMap", JSON.stringify({ m10: "COLA0010" }));

    const relinkPayloads: UpdateItemRequest[] = [];
    const api = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection({ id: 1, name: "Unfiled" }),
          makeServerCollection({
            id: 10,
            name: "Project",
            is_default: false,
            is_system: false,
            zotero_collection_key: "COLA0010",
          }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      createItem: async () => {
        const err = new Error("HTTP 409") as Error & {
          status: number;
          body: Record<string, unknown>;
        };
        err.status = 409;
        err.body = {
          detail: "Library item is already linked to another Zotero key.",
          existing_zotero_item_key: "OLDPC999",
          data: makeServerItem({
            id: 555,
            title: "Single PC Item",
            zotero_item_key: "OLDPC999",
            collection_ids: [10],
          }),
        };
        throw err;
      },
      updateItem: async (id: number, fields: UpdateItemRequest) => {
        relinkPayloads.push(fields);
        return {
          data: makeServerItem({
            id,
            title: "Single PC Item",
            zotero_item_key: "SINGLE01",
            collection_ids: [10],
            updated_at: "2026-06-01T12:00:01Z",
            collections_updated_at: "2026-06-01T12:00:01Z",
          }),
          server_time: "2026-06-01T12:00:01Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);
    assert.equal(res.errors, 0);
    // The key alone: the next pull compares the two before a field changes
    assert.deepEqual(relinkPayloads, [
      { zotero_item_key: "SINGLE01", force_relink: true },
    ]);
    assert.deepEqual(getRetryPullIds(), [555]);
    assert.equal(getKeyMap("itemKeyMap")["m555"], "SINGLE01");
    assert.deepEqual(getDeferredConflictKeys(), {});
    assert.equal(root.hasItem(localItem.id), false);
    assert.equal(colA.hasItem(localItem.id), true);
  });

  it("prunes stale fileKeyMap entries when a server delete detaches an item and on Phase 1 404 delete so re-adding the personal item uploads its PDF cleanly", async () => {
    const root = env.collections.get(rootColId)!;
    const colA = env.addCollection({
      key: "COLA0010",
      name: "Project",
      parentKey: root.key,
    });
    const personalCol = env.addCollection({
      key: "PERS0001",
      name: "My Personal Folder",
    });

    const pdfBytes = new TextEncoder().encode("%PDF-1.7 personal copy");
    const pdfHash = sha256Of(pdfBytes);
    env.files.set("/zotero/personal.pdf", pdfBytes);
    const att1 = env.addItem({
      key: "ATT_P410",
      itemType: "attachment",
      filePath: "/zotero/personal.pdf",
      attachmentFilename: "personal.pdf",
      dateModified: "2026-06-01 10:00:00",
    });
    const itemPersonal = env.addItem({
      key: "ITEM_P410",
      dateModified: "2026-06-01 11:30:00",
      fields: { title: "Detached Then Re-Added Paper" },
      attachments: [att1.id],
    });
    env.seedCollectionItems(colA, itemPersonal.id);
    env.seedCollectionItems(personalCol, itemPersonal.id);

    // Second item: moved out of miscite.review -> Phase 1 DELETE returns 404
    const att2 = env.addItem({
      key: "ATT_P404",
      itemType: "attachment",
      filePath: "/zotero/personal.pdf",
      attachmentFilename: "gone.pdf",
    });
    const itemGone = env.addItem({
      key: "ITEM_P404",
      dateModified: "2026-06-01 10:00:00",
      fields: { title: "Already Gone On Server" },
      attachments: [att2.id],
    });
    env.seedCollectionItems(personalCol, itemGone.id);

    env.setPref("lastSyncTime", "2026-06-01T10:00:00Z");
    env.setPref("pushWatermark", "2026-06-01T10:00:00.000Z");
    env.setPref("collectionKeyMap", JSON.stringify({ m10: "COLA0010" }));
    env.setPref(
      "itemKeyMap",
      JSON.stringify({ m55: "ITEM_P410", m56: "ITEM_P404" }),
    );
    seedLastSync(
      env,
      { m55: itemPersonal, m56: itemGone },
      { title: "Before" },
      { collectionIds: [10] },
    );
    setFileKeyMap({
      m550: { key: "ATT_P410", sha256: pdfHash },
      m560: { key: "ATT_P404", sha256: pdfHash },
    });

    const deleted_at = "2026-06-01T12:00:01Z";
    let areListed = false;
    const api1 = makeStubApi({
      listItems: async () => ({
        data: [],
        deleted_items: areListed
          ? [{ id: 55, zotero_item_key: "ITEM_P410", deleted_at }]
          : [],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      listCollections: async () => ({
        data: [
          makeServerCollection({ id: 1, name: "Unfiled" }),
          makeServerCollection({
            id: 10,
            name: "Project",
            is_default: false,
            is_system: false,
            zotero_collection_key: "COLA0010",
          }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      deleteItem: async (id: number) => {
        if (id === 56) {
          const err = new Error("HTTP 404") as Error & { status: number };
          err.status = 404;
          throw err;
        }
        return { ok: true, server_time: "2026-06-01T12:00:00Z" };
      },
      updateItem: async (id: number) => {
        if (id === 55) throw httpError(410, { deleted: true, deleted_at });
        return {
          data: makeServerItem({ id, collection_ids: [10] }),
          server_time: "2026-06-01T12:00:00Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();
    assert.equal((await engine.sync(api1)).errors, 0);
    assert.equal(colA.hasItem(itemPersonal.id), true); // the next pull decides
    areListed = true;
    assert.equal((await engine.sync(api1)).errors, 0);
    // ITEM_P410 detached from ColA, preserved in PersonalCol, AND fileKeyMap pruned!
    assert.equal(itemPersonal.deleted, false);
    assert.equal(colA.hasItem(itemPersonal.id), false);
    assert.equal(personalCol.hasItem(itemPersonal.id), true);
    assert.equal(getFileKeyMap()["m550"], undefined);
    // Phase 1 404 delete ALSO pruned fileKeyMap["m560"]!
    assert.equal(getFileKeyMap()["m560"], undefined);

    // Cycle 2: User drags ITEM_P410 back into ColA -> creates m200 AND uploads ATT_P1!
    env.seedCollectionItems(colA, itemPersonal.id);
    const uploadedFilenames: string[] = [];
    const api2 = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection({ id: 1, name: "Unfiled" }),
          makeServerCollection({
            id: 10,
            name: "Project",
            is_default: false,
            is_system: false,
            zotero_collection_key: "COLA0010",
          }),
        ],
        server_time: "2026-06-01T12:05:00Z",
        has_more: false,
      }),
      createItem: async () => ({
        data: makeServerItem({
          id: 200,
          title: "Detached Then Re-Added Paper",
          zotero_item_key: "ITEM_P410",
          collection_ids: [10],
          updated_at: "2026-06-01T12:05:01Z",
          collections_updated_at: "2026-06-01T12:05:01Z",
        }),
        server_time: "2026-06-01T12:05:01Z",
        has_more: false,
      }),
      uploadFile: async (
        itemId: number,
        filename: string,
        _ct: string,
        data: Uint8Array,
      ) => {
        uploadedFilenames.push(filename);
        return {
          data: {
            id: 999,
            item_id: itemId,
            filename,
            content_type: "application/pdf",
            file_size: data.byteLength,
            sha256: sha256Of(data),
            source: "upload",
            created_at: "2026-06-01T12:05:02Z",
          },
          item_updated_at: "2026-06-01T12:05:02Z",
          server_time: "2026-06-01T12:05:02Z",
          has_more: false,
        };
      },
    });

    const r2 = await engine.sync(api2);
    assert.equal(r2.errors, 0);
    assert.equal(getKeyMap("itemKeyMap")["m200"], "ITEM_P410");
    assert.deepEqual(uploadedFilenames, ["personal.pdf"]);
    assert.deepEqual(getFileEntryKeys(getFileKeyMap()["m999"]), ["ATT_P410"]);
  });

  it("links the winner of a 409 Case A and merges it on next cycle without wiping server collections to Unfiled", async () => {
    const root = env.collections.get(rootColId)!;
    const colA = env.addCollection({
      key: "COLA0010",
      name: "Project",
      parentKey: root.key,
    });
    const personalCol = env.addCollection({
      key: "PERS0001",
      name: "Personal Shelf",
    });

    // Winner lives outside miscite.review (not in ColA yet), with stale local title
    const winner = env.addItem({
      key: "WIN_LIVE",
      dateModified: "2026-06-01 08:00:00",
      fields: { title: "Older Local Title" },
    });
    env.seedCollectionItems(personalCol, winner.id);

    // Unmapped duplicate in ColA with a stale attachment mapping
    const dupAtt = env.addItem({
      key: "ATT_DUP88",
      itemType: "attachment",
    });
    const dupItem = env.addItem({
      key: "DUP_COL1",
      dateModified: "2026-06-01 11:30:00",
      fields: { title: "Canonical Server Title", DOI: "10.1000/test" },
      attachments: [dupAtt.id],
    });
    env.seedCollectionItems(colA, dupItem.id);

    env.setPref("lastSyncTime", "2026-06-01T10:00:00Z");
    env.setPref("pushWatermark", "2026-06-01T10:00:00.000Z");
    env.setPref("collectionKeyMap", JSON.stringify({ m10: "COLA0010" }));
    setFileKeyMap({
      m88: { key: "ATT_DUP88", sha256: sha256Of("dup") },
    });

    const serverWinner = makeServerItem({
      id: 777,
      title: "Canonical Server Title",
      notes: "Server Note",
      zotero_item_key: "WIN_LIVE",
      collection_ids: [10],
      updated_at: "2026-06-01T09:00:00Z",
      collections_updated_at: "2026-06-01T09:00:00Z",
    });

    const putPayloads: Array<{ id: number; fields: UpdateItemRequest }> = [];
    const api1 = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection({ id: 1, name: "Unfiled" }),
          makeServerCollection({
            id: 10,
            name: "Project",
            is_default: false,
            is_system: false,
            zotero_collection_key: "COLA0010",
          }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      createItem: async () => {
        const err = new Error("HTTP 409") as Error & {
          status: number;
          body: Record<string, unknown>;
        };
        err.status = 409;
        err.body = {
          detail: "Library item is already linked to another Zotero key.",
          existing_zotero_item_key: "WIN_LIVE",
          data: serverWinner,
        };
        throw err;
      },
      updateItem: async (id: number, fields: UpdateItemRequest) => {
        putPayloads.push({ id, fields });
        return {
          data: serverWinner,
          server_time: "2026-06-01T12:00:01Z",
          has_more: false,
        };
      },
    });

    const engine = new SyncEngine();
    const r1 = await engine.sync(api1);
    assert.equal(r1.errors, 0);
    assert.equal(getKeyMap("itemKeyMap")["m777"], "WIN_LIVE");
    // Duplicate stays as it is, and is named + stale file mapping pruned
    assert.equal(dupItem.deleted, false);
    assert.equal(colA.hasItem(dupItem.id), true);
    assert.deepEqual(r1.duplicateTitles, ["Canonical Server Title"]);
    assert.equal(getFileKeyMap()["m88"], undefined);
    assert.deepEqual(getRetryPullIds(), [777]);
    assert.deepEqual(putPayloads, []);

    // Cycle 2: retryPullIds fetches m777, updates metadata/notes, places the winner into ColA
    // (no hidden rootCol, personal shelf intact), and sends ZERO PUTs!
    const api2 = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection({ id: 1, name: "Unfiled" }),
          makeServerCollection({
            id: 10,
            name: "Project",
            is_default: false,
            is_system: false,
            zotero_collection_key: "COLA0010",
          }),
        ],
        server_time: "2026-06-01T12:05:00Z",
        has_more: false,
      }),
      listItems: async () => ({
        data: [],
        server_time: "2026-06-01T12:05:00Z",
        has_more: false,
      }),
      getItem: async (id: number) => {
        assert.equal(id, 777);
        return {
          data: serverWinner,
          server_time: "2026-06-01T12:05:00Z",
          has_more: false,
        };
      },
      updateItem: async (id: number, fields: UpdateItemRequest) => {
        putPayloads.push({ id, fields });
        return {
          data: serverWinner,
          server_time: "2026-06-01T12:05:01Z",
          has_more: false,
        };
      },
    });

    const r2 = await engine.sync(api2);
    assert.equal(r2.errors, 0);
    assert.equal(winner.getField("title"), "Canonical Server Title");
    assert.deepEqual(getItemSyncSnapshot()["m777"]?.collectionIds, [10]);
    assert.equal(colA.hasItem(winner.id), true);
    assert.equal(personalCol.hasItem(winner.id), true);
    assert.equal(root.hasItem(winner.id), false);
    assert.deepEqual(getRetryPullIds(), []);
    assert.deepEqual(putPayloads, []);
  });

  it("prunes orphaned fileKeyMap entries in Phase 1c (purged attachments & detached personal items) without deleting remote files", async () => {
    const root = env.collections.get(rootColId)!;
    const colA = env.addCollection({
      key: "COLA0010",
      name: "Project",
      parentKey: root.key,
    });
    const personalCol = env.addCollection({
      key: "PERS0001",
      name: "Outside Personal",
    });

    // Live synced item with live attachment -> MUST be kept!
    const liveAtt = env.addItem({
      key: "ATT_KEEP",
      itemType: "attachment",
    });
    const syncedItem = env.addItem({
      key: "ITEM_KEEP",
      dateModified: "2026-06-01 10:00:00",
      fields: { title: "Synced Paper" },
      attachments: [liveAtt.id],
    });
    env.seedCollectionItems(colA, syncedItem.id);

    // Unmapped personal item outside miscite.review carrying an old fileKeyMap attachment -> MUST be pruned!
    const detachedAtt = env.addItem({
      key: "ATT_DETACH",
      itemType: "attachment",
    });
    const personalItem = env.addItem({
      key: "ITEM_PERS",
      dateModified: "2026-06-01 10:00:00",
      fields: { title: "Personal Only Paper" },
      attachments: [detachedAtt.id],
    });
    env.seedCollectionItems(personalCol, personalItem.id);

    env.setPref("lastSyncTime", "2026-06-01T10:00:00Z");
    env.setPref("pushWatermark", "2026-06-01T10:00:00.000Z");
    env.setPref("collectionKeyMap", JSON.stringify({ m10: "COLA0010" }));
    env.setPref("itemKeyMap", JSON.stringify({ m1: "ITEM_KEEP" }));
    seedLastSync(env, { m1: syncedItem }, {}, { collectionIds: [10] });
    setFileKeyMap({
      m101: { key: "ATT_KEEP", sha256: sha256Of("keep") },
      m102: { key: "ATT_PURGED_GONE", sha256: sha256Of("purged") },
      m103: { key: "ATT_DETACH", sha256: sha256Of("detached") },
    });

    const deletedFileIds: number[] = [];
    const api = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection({ id: 1, name: "Unfiled" }),
          makeServerCollection({
            id: 10,
            name: "Project",
            is_default: false,
            is_system: false,
            zotero_collection_key: "COLA0010",
          }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      deleteFile: async (id: number) => {
        deletedFileIds.push(id);
        return { ok: true, server_time: "2026-06-01T12:00:00Z" };
      },
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);

    assert.equal(res.errors, 0);
    assert.deepEqual(deletedFileIds, []);
    const finalFileMap = getFileKeyMap();
    assert.deepEqual(Object.keys(finalFileMap), ["m101"]);
    assert.equal(getFileEntryKey(finalFileMap["m101"]), "ATT_KEEP");
  });

  it("handles strict Gecko responseType=json 409 Conflict without InvalidStateError and persists large >32 KB state to external JSON with zero large pref writes", async () => {
    const root = env.collections.get(rootColId)!;
    const colA = env.addCollection({
      key: "COLA0010",
      name: "Project",
      parentKey: root.key,
    });

    // Seed 350 live synced items+attachments so fileKeyMap exceeds 35 KB
    const itemMap: Record<string, string> = {};
    const items: Record<string, MockZoteroItem> = {};
    const bigFileMap: FileKeyMap = {};
    for (let i = 1; i <= 350; i++) {
      const att = env.addItem({
        key: `ATT${String(i).padStart(5, "0")}`,
        itemType: "attachment",
      });
      const it = env.addItem({
        key: `ITM${String(i).padStart(5, "0")}`,
        dateModified: "2026-06-01 10:00:00",
        fields: { title: `Paper ${i}` },
        attachments: [att.id],
      });
      env.seedCollectionItems(colA, it.id);
      itemMap[`m${i}`] = it.key;
      items[`m${i}`] = it;
      bigFileMap[`m${i}`] = {
        key: att.key,
        sha256: sha256Of(`pdf-content-${i}`),
      };
    }

    // Plus 1 item whose PUT hits a strict Gecko 409 Conflict (responseType: "json" -> responseText throws InvalidStateError!)
    const confItem = env.addItem({
      key: "GECKO409",
      dateModified: "2026-06-01 11:30:00",
      fields: { title: "Gecko Strict XHR 409 Item" },
    });
    env.seedCollectionItems(colA, confItem.id);
    itemMap["m9999"] = "GECKO409";

    env.setPref("lastSyncTime", "2026-06-01T10:00:00Z");
    env.setPref("pushWatermark", "2026-06-01T10:00:00.000Z");
    env.setPref("collectionKeyMap", JSON.stringify({ m10: "COLA0010" }));
    env.setPref("itemKeyMap", JSON.stringify(itemMap));
    const inProject = { collectionIds: [10] };
    seedLastSync(env, items, {}, inProject);
    seedLastSync(env, { m9999: confItem }, { title: "Before" }, inProject);
    env.setPref("fileKeyMap", JSON.stringify(bigFileMap));
    env.largePrefWrites = [];

    const api = makeStubApi({
      listCollections: async () => ({
        data: [
          makeServerCollection({ id: 1, name: "Unfiled" }),
          makeServerCollection({
            id: 10,
            name: "Project",
            is_default: false,
            is_system: false,
            zotero_collection_key: "COLA0010",
          }),
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      updateItem: async (id: number) => {
        if (id === 9999) {
          const err = new Error("HTTP 409") as Error & {
            status: number;
            xmlhttp: unknown;
          };
          err.status = 409;
          err.xmlhttp = makeStrictGeckoXhr({
            status: 409,
            responseType: "json",
            response: {
              detail: "Another library item already uses this Zotero key.",
              conflicting_item_id: 8888,
              existing_zotero_item_key: "GECKO409",
            },
          });
          throw err;
        }
        return {
          data: makeServerItem({ id, collection_ids: [10] }),
          server_time: "2026-06-01T12:00:01Z",
          has_more: false,
        };
      },
      getItem: async (id: number) => ({
        data: makeServerItem({
          id,
          title: "Gecko Strict XHR 409 Item",
          zotero_item_key: "GECKO409",
          collection_ids: [10],
          updated_at: "2026-06-01T11:00:00Z",
          collections_updated_at: "2026-06-01T11:00:00Z",
        }),
        server_time: "2026-06-01T12:00:01Z",
        has_more: false,
      }),
    });

    const engine = new SyncEngine();
    const res = await engine.sync(api);

    assert.equal(res.errors, 0);
    assert.equal(getKeyMap("itemKeyMap")["m8888"], "GECKO409");
    assert.equal(getKeyMap("itemKeyMap")["m9999"], undefined);
    assert.equal(getLastSyncTime(), "2026-06-01T12:00:00Z");

    // ZERO large writes to Zotero.Prefs (>4 KB), and external JSON file persisted cleanly!
    assert.equal(env.largePrefWrites.length, 0);
    assert.equal(env.getPref("fileKeyMap"), undefined);
    const statePath = getSyncStateFilePath()!;
    assert.equal(env.files.has(statePath), true);
    const persistedBytes = env.files.get(statePath)!.byteLength;
    assert.ok(persistedBytes > 32_000);
    const persisted = JSON.parse(
      new TextDecoder().decode(env.files.get(statePath)!),
    );
    assert.equal(Object.keys(persisted.fileKeyMap).length, 350);
    assert.equal(persisted.itemKeyMap["m8888"], "GECKO409");
  });
});
