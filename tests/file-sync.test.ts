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

  const encode = (text: string) => new TextEncoder().encode(text);
  const remoteFile = (id: number, filename: string, text: string) => ({
    id,
    item_id: 1,
    filename,
    content_type: "application/pdf",
    file_size: encode(text).byteLength,
    sha256: sha256Of(encode(text)),
    source: "upload",
    created_at: "2026-06-01T12:00:00Z",
  });
  const answer = (data: ReturnType<typeof remoteFile>[], extra = {}) => ({
    data,
    server_time: "2026-06-01T12:00:00Z",
    has_more: false,
    ...extra,
  });
  const addPdf = (key: string, filename: string, text: string) => {
    env.files.set(`/zotero/${key}.pdf`, encode(text));
    return env.addItem({
      key,
      itemType: "attachment",
      filePath: `/zotero/${key}.pdf`,
      attachmentFilename: filename,
    });
  };

  it("downloads a file that got the number of another one, and keeps the copy in Zotero", async () => {
    const old = addPdf("ATT_V1", "paper.pdf", "old pdf v1");
    const parent = env.addItem({ attachments: [old.id] });
    const sha256 = sha256Of(encode("old pdf v1"));
    env.setPref(
      "fileKeyMap",
      JSON.stringify({ m77: { key: "ATT_V1", sha256 } }),
    );
    // A file on the server never changes, so a backup must have been restored.
    const remote = remoteFile(77, "../weird/paper:v2.pdf", "new pdf v2");
    const api = makeApi({
      listItemFiles: async () => answer([remote]),
      downloadFile: async () => encode("new pdf v2"),
    });

    const res = await pullFiles(api, 1, parent as unknown as Zotero.Item, 1);

    assert.deepEqual(res, { downloaded: 1, errors: 0 });
    assert.equal(old.deleted, false);
    const entry = getFileKeyMap()["m77"];
    const newKey = getFileEntryKey(entry);
    assert.ok(newKey && newKey !== "ATT_V1");
    assert.equal(getFileEntrySha256(entry), remote.sha256);
    const imported = Array.from(env.items.values()).find(
      (i) => i.key === newKey,
    );
    assert.equal(imported?.attachmentFilename, "paper_v2.pdf");
  });

  it("keeps a PDF that was changed outside Zotero after an old version of the connector had synced it", async () => {
    const mine = addPdf("ATT_MINE", "paper.pdf", "pdf with my comments");
    const parent = env.addItem({ attachments: [mine.id] });
    env.setPref("fileKeyMap", JSON.stringify({ m77: "ATT_MINE" }));
    const remote = remoteFile(77, "paper.pdf", "pdf");
    const api = makeApi({ listItemFiles: async () => answer([remote]) });

    const res = await pullFiles(api, 1, parent as unknown as Zotero.Item, 1);

    assert.deepEqual(res, { downloaded: 0, errors: 0 });
    assert.equal(mine.deleted, false);
    const entry = getFileKeyMap()["m77"];
    assert.equal(getFileEntryKey(entry), "ATT_MINE");
    assert.equal(getFileEntrySha256(entry), remote.sha256);
  });

  it("keeps the outdated copies until every replacement has been downloaded", async () => {
    const attachments = [77, 78].map((id) =>
      addPdf(`OLD_${id}`, `${id}.pdf`, `old ${id}`),
    );
    const parent = env.addItem({ attachments: attachments.map((a) => a.id) });
    const entry = (id: number) => ({
      key: `OLD_${id}`,
      sha256: sha256Of(encode(`old ${id}`)),
      itemId: 1,
    });
    env.setPref(
      "fileKeyMap",
      JSON.stringify({ m77: entry(77), m78: entry(78) }),
    );
    let isBroken = true;
    const asked: number[][] = [];
    const api = makeApi({
      listItemFiles: async (_itemId: number, knownIds: number[] = []) => {
        asked.push([...knownIds].sort());
        return answer(
          [87, 88].map((id) => remoteFile(id, `${id - 10}.pdf`, `new ${id}`)),
          { deleted_ids: knownIds.filter((id) => id < 80) },
        );
      },
      downloadFile: async (id: number) => {
        if (id === 88 && isBroken) throw new Error("HTTP 500");
        return encode(`new ${id}`);
      },
    });
    const pull = () => pullFiles(api, 1, parent as unknown as Zotero.Item, 1);
    const areTrashed = () => attachments.map((a) => a.deleted);

    assert.deepEqual(await pull(), { downloaded: 1, errors: 1 });
    assert.deepEqual(areTrashed(), [false, false]);
    // Without a mapping they would be uploaded again.
    assert.equal(getFileEntryKey(getFileKeyMap()["m78"]), "OLD_78");

    isBroken = false;
    assert.deepEqual(await pull(), { downloaded: 1, errors: 0 });
    assert.deepEqual(areTrashed(), [true, true]);
    assert.deepEqual(Object.keys(getFileKeyMap()).sort(), ["m87", "m88"]);
    assert.deepEqual(asked, [
      [77, 78],
      [77, 78, 87],
    ]);
  });

  it("uploads a PDF next to one of the same name that Zotero never had", async () => {
    const mine = addPdf("ATT_MINE", "paper.pdf", "my scan");
    const parent = env.addItem({ attachments: [mine.id] });
    const uploads: string[] = [];
    const api = makeApi({
      deleteFile: async () => assert.fail("that PDF is not ours to delete"),
      listItemFiles: async () =>
        answer([remoteFile(10, "paper.pdf", "from the publisher")]),
      uploadFile: async (_itemId, filename, _type, data) => {
        const text = new TextDecoder().decode(data);
        uploads.push(text);
        return { ...answer([]), data: remoteFile(11, filename, text) };
      },
    });

    const res = await pushFiles(api, 1, parent as unknown as Zotero.Item);

    assert.deepEqual(res, { uploaded: 1, errors: 0 });
    assert.deepEqual(uploads, ["my scan"]);
    assert.equal(getFileEntryKey(getFileKeyMap()["m11"]), "ATT_MINE");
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
