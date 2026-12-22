import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  hasSyncableUnmappedAttachment,
  MAX_UPLOAD_BYTES,
  pullFiles,
  pushFiles,
  sanitizeDownloadFilename,
} from "../src/modules/file-sync";
import type {
  ApiEnvelope,
  MisciteApiClient,
  MisciteFile,
} from "../src/modules/miscite-api";
import {
  getFileEntryKey,
  getFileEntryKeys,
  getFileEntrySha256,
  getFileKeyMap,
  getSkippedFileHashes,
} from "../src/modules/sync-state";
import {
  MockZoteroEnv,
  makeStrictGeckoXhr,
  sha256Of,
} from "./helpers/zotero-mock";
import { extractHttpErrorBody } from "../src/modules/miscite-api";

function makeApi(
  overrides: Partial<Record<keyof MisciteApiClient, (...args: any[]) => any>>,
): MisciteApiClient {
  const defaults: Record<string, (...args: any[]) => any> = {
    listItemFiles: async (): Promise<ApiEnvelope<MisciteFile[]>> => ({
      data: [],
      server_time: "2026-06-01T12:00:00Z",
      has_more: false,
    }),
    downloadFile: async () => new Uint8Array([1, 2, 3]),
    uploadFile: async (
      itemId: number,
      filename: string,
      _ct: string,
      data: Uint8Array,
    ) => ({
      data: {
        id: 900,
        item_id: itemId,
        filename,
        content_type: "application/pdf",
        file_size: data.byteLength,
        sha256: sha256Of(data),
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

describe("file-sync hardening (allowlist, 50 MiB, single-read, replace, sanitize)", () => {
  let env: MockZoteroEnv;

  beforeEach(() => {
    env = new MockZoteroEnv();
    env.installGlobals();
  });

  it("sanitizes unsafe server filenames against path traversal and OS-illegal characters", () => {
    assert.equal(sanitizeDownloadFilename("../../evil.pdf", 7), "evil.pdf");
    assert.equal(
      sanitizeDownloadFilename("dir\\Study: Part 1?.pdf", 8),
      "Study_ Part 1_.pdf",
    );
    assert.equal(sanitizeDownloadFilename("...", 9), "file_9");
    assert.equal(sanitizeDownloadFilename("", 10), "file_10");
  });

  it("skips unsupported extensions and >50 MiB files BEFORE reading bytes and reads eligible files once", async () => {
    const okPath = "/zotero/ok.pdf";
    const badExtPath = "/zotero/video.mp4";
    const hugePath = "/zotero/huge.pdf";
    const okBytes = new TextEncoder().encode("%PDF-1.4 ok");
    env.files.set(okPath, okBytes);
    env.files.set(badExtPath, new TextEncoder().encode("video bytes"));
    env.files.set(hugePath, new TextEncoder().encode("pretend huge"));
    env.fileSizes.set(hugePath, MAX_UPLOAD_BYTES + 1);

    const attOk = env.addItem({
      key: "ATT_OK",
      itemType: "attachment",
      filePath: okPath,
      attachmentFilename: "ok.pdf",
    });
    const attBad = env.addItem({
      key: "ATT_BAD",
      itemType: "attachment",
      filePath: badExtPath,
      attachmentFilename: "video.mp4",
    });
    const attHuge = env.addItem({
      key: "ATT_HUGE",
      itemType: "attachment",
      filePath: hugePath,
      attachmentFilename: "huge.pdf",
    });
    const parent = env.addItem({
      fields: { title: "File Policy Paper" },
      attachments: [attOk.id, attBad.id, attHuge.id],
    });

    const uploaded: string[] = [];
    const api = makeApi({
      uploadFile: async (
        itemId: number,
        filename: string,
        _ct: string,
        data: Uint8Array,
      ) => {
        uploaded.push(filename);
        return {
          data: {
            id: 501,
            item_id: itemId,
            filename,
            content_type: "application/pdf",
            file_size: data.byteLength,
            sha256: sha256Of(data),
            source: "upload",
            created_at: "2026-06-01T12:00:00Z",
          },
          server_time: "2026-06-01T12:00:00Z",
          has_more: false,
        };
      },
    });

    const res = await pushFiles(api, 1, parent as unknown as Zotero.Item);
    assert.equal(res.errors, 0);
    assert.equal(res.uploaded, 1);
    assert.deepEqual(uploaded, ["ok.pdf"]);
    // Unsupported extension & oversized file were NEVER read from disk
    assert.equal(env.fileReadCounts.get(badExtPath) ?? 0, 0);
    assert.equal(env.fileReadCounts.get(hugePath) ?? 0, 0);
    // Eligible file read ONCE (not twice for hash + upload)
    assert.equal(env.fileReadCounts.get(okPath), 1);

    const fmap = getFileKeyMap();
    assert.equal(getFileEntryKey(fmap["m501"]), "ATT_OK");
    assert.equal(getFileEntrySha256(fmap["m501"]), sha256Of(okBytes));
  });

  it("records permanent skip on HTTP 413/415/400 without counting errors or re-uploading next sync", async () => {
    const badDocx = "/zotero/corrupt.docx";
    const bytes = new TextEncoder().encode("not-a-valid-zip");
    env.files.set(badDocx, bytes);
    const att = env.addItem({
      key: "ATT_400",
      itemType: "attachment",
      filePath: badDocx,
      attachmentFilename: "corrupt.docx",
    });
    const parent = env.addItem({ attachments: [att.id] });

    let uploadAttempts = 0;
    const api = makeApi({
      uploadFile: async () => {
        uploadAttempts++;
        const err = new Error("Invalid DOCX") as Error & { status: number };
        err.status = 400;
        throw err;
      },
    });

    const r1 = await pushFiles(api, 1, parent as unknown as Zotero.Item);
    assert.equal(r1.errors, 0);
    assert.equal(r1.uploaded, 0);
    assert.equal(uploadAttempts, 1);
    assert.equal(getSkippedFileHashes()["ATT_400"], sha256Of(bytes));

    // Second push with same content does not retry
    const r2 = await pushFiles(api, 1, parent as unknown as Zotero.Item);
    assert.equal(r2.errors, 0);
    assert.equal(uploadAttempts, 1);
  });

  it("re-downloads when server replaces a file in place (same id, new sha256) or local attachment is missing", async () => {
    const oldBytes = new TextEncoder().encode("old pdf v1");
    const newBytes = new TextEncoder().encode("new pdf v2");
    const oldPath = "/zotero/v1.pdf";
    env.files.set(oldPath, oldBytes);

    const oldAtt = env.addItem({
      key: "ATT_V1",
      itemType: "attachment",
      filePath: oldPath,
      attachmentFilename: "paper.pdf",
    });
    const parent = env.addItem({ attachments: [oldAtt.id] });

    // Legacy string entry pointing to ATT_V1 (v1 bytes) while server now has v2 under SAME id m77
    env.setPref("fileKeyMap", JSON.stringify({ m77: "ATT_V1" }));

    const api = makeApi({
      listItemFiles: async () => ({
        data: [
          {
            id: 77,
            item_id: 1,
            filename: "../weird/paper:v2.pdf",
            content_type: "application/pdf",
            file_size: newBytes.byteLength,
            sha256: sha256Of(newBytes),
            source: "upload",
            created_at: "2026-06-01T12:00:00Z",
          },
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      downloadFile: async () => newBytes,
    });

    const res = await pullFiles(api, 1, parent as unknown as Zotero.Item, 1);
    assert.equal(res.errors, 0);
    assert.equal(res.downloaded, 1);
    assert.equal(oldAtt.deleted, true);

    const fmap = getFileKeyMap();
    const newKey = getFileEntryKey(fmap["m77"]);
    assert.ok(newKey && newKey !== "ATT_V1");
    assert.equal(getFileEntrySha256(fmap["m77"]), sha256Of(newBytes));

    // Verify sanitized filename was used during import
    const imported = Array.from(env.items.values()).find(
      (i) => i.key === newKey,
    );
    assert.equal(imported?.attachmentFilename, "paper_v2.pdf");
  });

  it("uploads edited same-named local file and deletes stale remote row instead of blindly re-linking by filename", async () => {
    const editedBytes = new TextEncoder().encode("edited pdf v2");
    const path = "/zotero/paper.pdf";
    env.files.set(path, editedBytes);

    const att = env.addItem({
      key: "ATT_EDITED",
      itemType: "attachment",
      filePath: path,
      attachmentFilename: "paper.pdf",
    });
    const parent = env.addItem({ attachments: [att.id] });

    const deletedIds: number[] = [];
    let uploadedBytes: Uint8Array | null = null;
    const api = makeApi({
      listItemFiles: async () => ({
        data: [
          {
            id: 10,
            item_id: 1,
            filename: "paper.pdf",
            content_type: "application/pdf",
            file_size: 5,
            sha256: sha256Of("stale server v1"),
            source: "upload",
            created_at: "2026-05-01T00:00:00Z",
          },
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      uploadFile: async (
        itemId: number,
        filename: string,
        _ct: string,
        data: Uint8Array,
      ) => {
        uploadedBytes = data;
        return {
          data: {
            id: 11,
            item_id: itemId,
            filename,
            content_type: "application/pdf",
            file_size: data.byteLength,
            sha256: sha256Of(data),
            source: "upload",
            created_at: "2026-06-01T12:00:00Z",
          },
          item_updated_at: "2026-06-01T12:00:01Z",
          server_time: "2026-06-01T12:00:01Z",
          has_more: false,
        };
      },
      deleteFile: async (id: number) => {
        deletedIds.push(id);
        return {
          ok: true,
          item_updated_at: "2026-06-01T12:00:02Z",
          server_time: "2026-06-01T12:00:02Z",
        };
      },
    });

    const res = await pushFiles(api, 1, parent as unknown as Zotero.Item);
    assert.equal(res.errors, 0);
    assert.equal(res.uploaded, 1);
    assert.equal(res.maxUpdatedAt, "2026-06-01T12:00:02Z");
    assert.deepEqual(uploadedBytes, editedBytes);
    assert.deepEqual(deletedIds, [10]);
    assert.equal(getFileEntryKey(getFileKeyMap()["m11"]), "ATT_EDITED");
    assert.equal(getFileKeyMap()["m10"], undefined);
  });

  it("treats missing on-demand disk files as non-syncable and binds duplicate identical-SHA256 local attachments via extraKeys without overwriting", async () => {
    const bytes = new TextEncoder().encode("%PDF-1.7 identical content");
    const hash = sha256Of(bytes);
    env.files.set("/zotero/dup1.pdf", bytes);
    env.files.set("/zotero/dup2.pdf", bytes);

    const missingAtt = env.addItem({
      key: "ATT_ABSENT",
      itemType: "attachment",
      filePath: "/zotero/not-downloaded-yet.pdf",
      attachmentFilename: "not-downloaded-yet.pdf",
    });
    const dup1 = env.addItem({
      key: "ATT_DUP01",
      itemType: "attachment",
      filePath: "/zotero/dup1.pdf",
      attachmentFilename: "paper.pdf",
    });
    const dup2 = env.addItem({
      key: "ATT_DUP02",
      itemType: "attachment",
      filePath: "/zotero/dup2.pdf",
      attachmentFilename: "paper.pdf",
    });
    const parent = env.addItem({
      key: "PARENT_DUP",
      attachments: [missingAtt.id, dup1.id, dup2.id],
    });

    // Missing-on-disk attachment alone is NOT syncable
    const missingParent = env.addItem({
      key: "PARENT_MISS",
      attachments: [missingAtt.id],
    });
    assert.equal(
      await hasSyncableUnmappedAttachment(
        missingParent as unknown as Zotero.Item,
        new Set<string>(),
        {},
      ),
      false,
    );

    const remoteFiles: MisciteFile[] = [
      {
        id: 50,
        item_id: 1,
        filename: "paper.pdf",
        content_type: "application/pdf",
        file_size: bytes.byteLength,
        sha256: hash,
        source: "upload",
        created_at: "2026-06-01T12:00:00Z",
      },
    ];
    let uploads = 0;
    let deletes = 0;
    const api = makeApi({
      listItemFiles: async () => ({
        data: remoteFiles,
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      uploadFile: async () => {
        uploads++;
        throw new Error("should not re-upload duplicate identical SHA-256");
      },
      deleteFile: async () => {
        deletes++;
        return { ok: true };
      },
    });

    const r1 = await pushFiles(api, 1, parent as unknown as Zotero.Item);
    assert.equal(r1.errors, 0);
    assert.equal(r1.uploaded, 0);
    assert.equal(uploads, 0);
    assert.equal(deletes, 0);
    // Both duplicate local keys are bound to m50 without overwriting primary key!
    assert.deepEqual(getFileEntryKeys(getFileKeyMap()["m50"]), [
      "ATT_DUP01",
      "ATT_DUP02",
    ]);

    // All bound keys (primary + extraKeys) are recognized, so next sync sees ZERO unmapped files!
    const mappedKeys = new Set<string>();
    for (const entry of Object.values(getFileKeyMap())) {
      for (const k of getFileEntryKeys(entry)) {
        mappedKeys.add(k);
      }
    }
    assert.equal(mappedKeys.has("ATT_DUP01"), true);
    assert.equal(mappedKeys.has("ATT_DUP02"), true);
    assert.equal(
      await hasSyncableUnmappedAttachment(
        parent as unknown as Zotero.Item,
        mappedKeys,
        getSkippedFileHashes(),
      ),
      false,
    );

    // Pull cycle also skips re-downloading because m50 is mapped locally
    const pr = await pullFiles(api, 1, parent as unknown as Zotero.Item, 1);
    assert.equal(pr.errors, 0);
    assert.equal(pr.downloaded, 0);
  });

  it("allows two live local attachments with the same filename and different SHA-256 to coexist without upload+delete ping-pong", async () => {
    const bytesA = new TextEncoder().encode("%PDF-1.7 preprint version A");
    const bytesB = new TextEncoder().encode("%PDF-1.7 published version B");
    const hashA = sha256Of(bytesA);
    const hashB = sha256Of(bytesB);
    env.files.set("/zotero/a/paper.pdf", bytesA);
    env.files.set("/zotero/b/paper.pdf", bytesB);

    const attA = env.addItem({
      key: "ATT_SAME_A",
      itemType: "attachment",
      filePath: "/zotero/a/paper.pdf",
      attachmentFilename: "paper.pdf",
    });
    const attB = env.addItem({
      key: "ATT_SAME_B",
      itemType: "attachment",
      filePath: "/zotero/b/paper.pdf",
      attachmentFilename: "paper.pdf",
    });
    const parent = env.addItem({
      key: "PARENT_9466",
      attachments: [attA.id, attB.id],
    });

    // Stateful server store deduplicating strictly by sha256 (matching library_files.py)
    let nextId = 100;
    const remoteFiles: MisciteFile[] = [];
    let uploads = 0;
    let deletes = 0;
    const api = makeApi({
      listItemFiles: async () => ({
        data: [...remoteFiles],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      uploadFile: async (
        itemId: number,
        filename: string,
        contentType: string,
        data: Uint8Array,
      ) => {
        uploads++;
        const sha = sha256Of(data);
        const existing = remoteFiles.find((f) => f.sha256 === sha);
        if (existing) {
          return {
            data: existing,
            server_time: "2026-06-01T12:00:01Z",
            has_more: false,
          };
        }
        const created: MisciteFile = {
          id: ++nextId,
          item_id: itemId,
          filename,
          content_type: contentType,
          file_size: data.byteLength,
          sha256: sha,
          source: "upload",
          created_at: "2026-06-01T12:00:01Z",
        };
        remoteFiles.push(created);
        return {
          data: created,
          item_updated_at: "2026-06-01T12:00:01Z",
          server_time: "2026-06-01T12:00:01Z",
          has_more: false,
        };
      },
      deleteFile: async (id: number) => {
        deletes++;
        const idx = remoteFiles.findIndex((f) => f.id === id);
        if (idx >= 0) remoteFiles.splice(idx, 1);
        return { ok: true, server_time: "2026-06-01T12:00:02Z" };
      },
    });

    // Cycle 1: both distinct PDFs upload cleanly; NEITHER deletes the other!
    const r1 = await pushFiles(api, 9466, parent as unknown as Zotero.Item);
    assert.equal(r1.errors, 0);
    assert.equal(r1.uploaded, 2);
    assert.equal(uploads, 2);
    assert.equal(deletes, 0);
    assert.equal(remoteFiles.length, 2);
    assert.equal(
      remoteFiles.some((f) => f.sha256 === hashA),
      true,
    );
    assert.equal(
      remoteFiles.some((f) => f.sha256 === hashB),
      true,
    );

    // Cycle 2: pull + push -> ZERO downloads, ZERO uploads, ZERO deletes!
    const p2 = await pullFiles(api, 9466, parent as unknown as Zotero.Item, 1);
    assert.equal(p2.errors, 0);
    assert.equal(p2.downloaded, 0);
    const r2 = await pushFiles(api, 9466, parent as unknown as Zotero.Item);
    assert.equal(r2.errors, 0);
    assert.equal(r2.uploaded, 0);
    assert.equal(uploads, 2);
    assert.equal(deletes, 0);
    assert.equal(remoteFiles.length, 2);
  });

  it("handles strict Gecko arraybuffer download errors and json upload 413/415 errors without InvalidStateError", async () => {
    const bytes = new TextEncoder().encode("%PDF-1.7 strict xhr test");
    env.files.set("/zotero/strict.pdf", bytes);
    const att = env.addItem({
      key: "ATT_STRICT",
      itemType: "attachment",
      filePath: "/zotero/strict.pdf",
      attachmentFilename: "strict.pdf",
    });
    const parent = env.addItem({
      key: "PARENT_STRICT",
      attachments: [att.id],
    });

    const dlXhr = makeStrictGeckoXhr({
      status: 404,
      responseType: "arraybuffer",
      response: new TextEncoder().encode(
        JSON.stringify({ detail: "Blob missing" }),
      ).buffer,
    });
    const uploadXhr = makeStrictGeckoXhr({
      status: 415,
      responseType: "json",
      response: { detail: "Unsupported media type" },
    });

    const api = makeApi({
      listItemFiles: async () => ({
        data: [
          {
            id: 4040,
            item_id: 1,
            filename: "missing.pdf",
            content_type: "application/pdf",
            file_size: 100,
            sha256: sha256Of("missing"),
            source: "upload",
            created_at: "2026-06-01T12:00:00Z",
          },
        ],
        server_time: "2026-06-01T12:00:00Z",
        has_more: false,
      }),
      downloadFile: async () => {
        const err = new Error("HTTP 404") as Error & {
          status: number;
          xmlhttp: unknown;
        };
        err.status = 404;
        err.xmlhttp = dlXhr;
        assert.deepEqual(extractHttpErrorBody(err), { detail: "Blob missing" });
        throw err;
      },
      uploadFile: async () => {
        const err = new Error("HTTP 415") as Error & {
          status: number;
          xmlhttp: unknown;
        };
        err.status = 415;
        err.xmlhttp = uploadXhr;
        assert.deepEqual(extractHttpErrorBody(err), {
          detail: "Unsupported media type",
        });
        throw err;
      },
    });

    const pr = await pullFiles(api, 1, parent as unknown as Zotero.Item, 1);
    assert.equal(pr.errors, 1);
    assert.equal(pr.downloaded, 0);

    const ur = await pushFiles(api, 1, parent as unknown as Zotero.Item);
    assert.equal(ur.errors, 0);
    assert.equal(ur.uploaded, 0);
    assert.equal(getSkippedFileHashes()["ATT_STRICT"], sha256Of(bytes));
  });
});
