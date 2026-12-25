import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import {
  MisciteApiClient,
  JSON_REQUEST_TIMEOUT_MS,
  FILE_REQUEST_TIMEOUT_MS,
  extractHttpErrorBody,
  parseRetryAfterMs,
} from "../src/modules/miscite-api";
import {
  MockZoteroEnv,
  makeStrictGeckoXhr,
  type MockHttpHandler,
} from "./helpers/zotero-mock";

function makeHttpError(
  status: number,
  retryAfter?: string,
): Error & {
  status: number;
  xmlhttp: {
    status: number;
    getResponseHeader: (name: string) => string | null;
  };
} {
  const err = new Error(`HTTP ${status}`) as Error & {
    status: number;
    xmlhttp: {
      status: number;
      getResponseHeader: (name: string) => string | null;
    };
  };
  err.status = status;
  err.xmlhttp = {
    status,
    getResponseHeader: (name: string) =>
      name.toLowerCase() === "retry-after" ? (retryAfter ?? null) : null,
  };
  return err;
}

/** One endpoint has a problem; the account request (`GET /me`) still works. */
function exceptAccount(
  handler: () => ReturnType<MockHttpHandler>,
): MockHttpHandler {
  return async (_method, url) =>
    url.endsWith("/me")
      ? { response: { user_id: "u1", email: "a@b.com" } }
      : handler();
}

describe("MisciteApiClient timeouts and retries", () => {
  let env: MockZoteroEnv;

  beforeEach(() => {
    env = new MockZoteroEnv();
    env.installGlobals();
  });

  it("passes explicit timeout on JSON, downloadFile, and uploadFile requests", async () => {
    env.httpHandler = async (_method, url) => {
      if (url.endsWith("/download")) {
        return { response: new Uint8Array([1, 2, 3]).buffer };
      }
      if (url.endsWith("/files")) {
        return {
          response: { data: { id: 10 }, server_time: "", has_more: false },
        };
      }
      return { response: { user_id: "u1", email: "a@b.com" } };
    };

    const api = new MisciteApiClient({ sleep: async () => {} });
    await api.testConnection();
    await api.downloadFile(7);
    await api.uploadFile(
      1,
      "paper.pdf",
      "application/pdf",
      new Uint8Array([9]),
    );

    assert.equal(env.httpCalls.length, 3);
    assert.equal(env.httpCalls[0].options?.timeout, JSON_REQUEST_TIMEOUT_MS);
    assert.equal(env.httpCalls[1].options?.timeout, FILE_REQUEST_TIMEOUT_MS);
    assert.equal(env.httpCalls[2].options?.timeout, FILE_REQUEST_TIMEOUT_MS);
  });

  it("gives a large file enough time on a slow connection", async () => {
    env.httpHandler = async () => ({ response: new ArrayBuffer(0) });
    const api = new MisciteApiClient({ sleep: async () => {} });
    const size = 50 * 1024 * 1024;
    await api.downloadFile(7, size);
    await api.uploadFile(1, "scan.pdf", "", new Uint8Array(size));
    for (const { options } of env.httpCalls) {
      const seconds = Number(options?.timeout) / 1000;
      const mbitPerSecond = (size * 8) / 1e6 / seconds;
      assert.ok(mbitPerSecond < 1, `needs ${mbitPerSecond} Mbit/s`);
    }
  });

  it("turns off Zotero's own hour of retries, so that an outage is reported", async () => {
    env.httpHandler = async () => {
      throw makeHttpError(500);
    };
    const api = new MisciteApiClient({ sleep: async () => {} });
    await assert.rejects(api.testConnection());
    await assert.rejects(api.downloadFile(7));
    await assert.rejects(api.uploadFile(1, "a.pdf", "", new Uint8Array([1])));
    assert.equal(env.httpCalls.length, 3);
    for (const { options } of env.httpCalls) {
      assert.equal(options?.errorDelayMax, 0);
      assert.equal(options?.noRetryOnThrottle, true);
    }
  });

  it("retries 429 honoring numeric Retry-After header (clamped to 30s)", async () => {
    let attempts = 0;
    env.httpHandler = async () => {
      attempts++;
      if (attempts === 1) throw makeHttpError(429, "2");
      if (attempts === 2) throw makeHttpError(429, "120");
      return { response: { user_id: "u1", email: "ok@example.com" } };
    };

    const delays: number[] = [];
    const api = new MisciteApiClient({
      sleep: async (ms) => {
        delays.push(ms);
      },
      random: () => 0,
    });

    const res = await api.testConnection();
    assert.equal(res.email, "ok@example.com");
    assert.equal(attempts, 3);
    assert.deepEqual(delays, [2000, 30_000]);
  });

  it("parses HTTP-date Retry-After headers and clamps to 30s", () => {
    const now = Date.parse("2026-06-01T12:00:00Z");
    assert.equal(parseRetryAfterMs("Mon, 01 Jun 2026 12:00:05 GMT", now), 5000);
    assert.equal(
      parseRetryAfterMs("Mon, 01 Jun 2026 12:05:00 GMT", now),
      30_000,
    );
    assert.equal(parseRetryAfterMs("Mon, 01 Jun 2026 11:59:50 GMT", now), 0);
    assert.equal(parseRetryAfterMs("not-a-date", now), null);
  });

  it("retries 503 with exponential backoff and succeeds before maxRetries", async () => {
    let attempts = 0;
    env.httpHandler = async () => {
      attempts++;
      if (attempts <= 3) throw makeHttpError(503);
      return {
        response: {
          data: [],
          server_time: "2026-06-01T00:00:00Z",
          has_more: false,
        },
      };
    };

    const delays: number[] = [];
    const api = new MisciteApiClient({
      sleep: async (ms) => {
        delays.push(ms);
      },
      random: () => 0,
    });

    const res = await api.listItems();
    assert.deepEqual(res.data, []);
    assert.equal(attempts, 4);
    assert.deepEqual(delays, [500, 1000, 2000]);
  });

  it("retries GET on 502, 504, and timeout errors, then rethrows after maxRetries", async () => {
    let attempts = 0;
    env.httpHandler = exceptAccount(async () => {
      attempts++;
      if (attempts === 1) throw makeHttpError(502);
      if (attempts === 2) throw makeHttpError(504);
      const timeoutErr = new Error("Request timed out");
      timeoutErr.name = "TimeoutException";
      throw timeoutErr;
    });

    const delays: number[] = [];
    const api = new MisciteApiClient({
      sleep: async (ms) => {
        delays.push(ms);
      },
      random: () => 0,
    });

    await assert.rejects(() => api.listItems(), /timed out/);
    assert.equal(attempts, 4);
    assert.deepEqual(delays, [500, 1000, 2000]);
  });

  it("does NOT retry non-transient 4xx errors (400, 401, 403, 404, 413, 422)", async () => {
    for (const status of [400, 401, 403, 404, 413, 422]) {
      let attempts = 0;
      env.httpHandler = exceptAccount(async () => {
        attempts++;
        throw makeHttpError(status);
      });
      const delays: number[] = [];
      const api = new MisciteApiClient({
        sleep: async (ms) => {
          delays.push(ms);
        },
      });
      await assert.rejects(() => api.getItem(1), new RegExp(`HTTP ${status}`));
      assert.equal(attempts, 1, `status ${status} must not be retried`);
      assert.equal(delays.length, 0);
    }
  });

  it("for POST requests, retries 429/503 but does NOT retry 502/504/network timeout", async () => {
    // 429 on POST -> retries
    let post429Attempts = 0;
    env.httpHandler = async () => {
      post429Attempts++;
      if (post429Attempts === 1) throw makeHttpError(429, "1");
      return {
        response: { data: { id: 1 }, server_time: "", has_more: false },
      };
    };
    const delays: number[] = [];
    const api = new MisciteApiClient({
      sleep: async (ms) => {
        delays.push(ms);
      },
      random: () => 0,
    });
    const created = await api.createItem({ title: "Test" });
    assert.equal(created.data.id, 1);
    assert.equal(post429Attempts, 2);
    assert.deepEqual(delays, [1000]);

    // 503 on POST -> retries
    let post503Attempts = 0;
    env.httpHandler = async () => {
      post503Attempts++;
      if (post503Attempts === 1) throw makeHttpError(503);
      return {
        response: { data: { id: 2 }, server_time: "", has_more: false },
      };
    };
    const created2 = await api.createItem({ title: "Test 2" });
    assert.equal(created2.data.id, 2);
    assert.equal(post503Attempts, 2);

    // 502 on POST -> must NOT retry
    let post502Attempts = 0;
    env.httpHandler = exceptAccount(async () => {
      post502Attempts++;
      throw makeHttpError(502);
    });
    await assert.rejects(() => api.createItem({ title: "Test 3" }), /HTTP 502/);
    assert.equal(post502Attempts, 1);

    // Timeout on POST -> must NOT retry
    let postTimeoutAttempts = 0;
    env.httpHandler = exceptAccount(async () => {
      postTimeoutAttempts++;
      const err = new Error("Request timed out");
      err.name = "TimeoutException";
      throw err;
    });
    await assert.rejects(
      () => api.createItem({ title: "Test 4" }),
      /timed out/,
    );
    assert.equal(postTimeoutAttempts, 1);
  });

  it("stops trying for the rest of the sync once the connection or the token is gone", async () => {
    for (const [failure, tries] of [
      [Object.assign(new Error("failed"), { status: 0 }), 4], // offline
      [makeHttpError(401), 1],
    ] as const) {
      env.httpCalls = [];
      env.httpHandler = async () => {
        throw failure;
      };
      const api = new MisciteApiClient({ sleep: async () => {} });
      await assert.rejects(api.createItem({ title: "One" }));
      const asked = env.httpCalls.map(({ url }) => url.split("/sync")[1]);
      assert.deepEqual(asked, ["/items", ...Array(tries).fill("/me")]);

      for (let i = 0; i < 100; i++) {
        await assert.rejects(api.listItemFiles(i), failure);
      }
      assert.equal(env.httpCalls.length, 1 + tries);
    }
  });

  it("goes on when only one request is refused or too slow", async () => {
    for (const failure of [
      makeHttpError(500),
      makeHttpError(503),
      Object.assign(new Error("Request timed out"), {
        name: "TimeoutException",
      }),
    ]) {
      env.httpHandler = exceptAccount(async () => {
        throw failure;
      });
      const api = new MisciteApiClient({ sleep: async () => {} });
      await assert.rejects(api.listItemFiles(1));
      env.httpHandler = async () => ({ response: { data: [] } });
      assert.deepEqual((await api.listItemFiles(2)).data, []);
    }
  });

  it("trims whitespace from apiToken and short-circuits empty tokens without HTTP calls", async () => {
    env.setPref("apiToken", "   secret-tok-123\n ");
    env.httpHandler = async () => ({
      response: { user_id: "u1", email: "trimmed@example.com" },
    });
    const api = new MisciteApiClient({ sleep: async () => {} });
    const me = await api.testConnection();
    assert.equal(me.email, "trimmed@example.com");
    const headers = env.httpCalls[0].options?.headers as Record<string, string>;
    assert.equal(headers.Authorization, "Bearer secret-tok-123");

    env.httpCalls = [];
    env.setPref("apiToken", "   \n  ");
    const emptyApi = new MisciteApiClient({ sleep: async () => {} });
    await assert.rejects(
      () => emptyApi.testConnection(),
      /API token is not configured/,
    );
    assert.equal(env.httpCalls.length, 0);
  });

  it("sanitizes filename slashes/backslashes/quotes and contentType CRLF in uploadFile", async () => {
    env.httpHandler = async () => ({
      response: { data: { id: 42 }, server_time: "", has_more: false },
    });
    const api = new MisciteApiClient({ sleep: async () => {} });
    await api.uploadFile(
      1,
      '../dir\\bad"name\r\n.pdf',
      "application/pdf\r\nX-Injected: evil",
      new Uint8Array([1, 2]),
    );
    const rawBuf = env.httpCalls[0].options?.body as ArrayBuffer;
    const text = new TextDecoder().decode(new Uint8Array(rawBuf));
    assert.ok(text.includes('filename=".._dir_bad_name__.pdf"'));
    assert.ok(!text.includes("X-Injected:\r\n"));
    assert.ok(
      text.includes("Content-Type: application/pdfX-Injected: evil\r\n\r\n"),
    );
  });

  it("extracts structured JSON error bodies and sends include_deleted & zotero_collection_key params", async () => {
    assert.deepEqual(
      extractHttpErrorBody({
        xmlhttp: { responseText: '{"existing_zotero_item_key":"ABC12345"}' },
      }),
      { existing_zotero_item_key: "ABC12345" },
    );
    assert.equal(
      extractHttpErrorBody({ xmlhttp: { responseText: "not-json" } }),
      null,
    );

    env.httpHandler = async () => ({
      response: { data: [], server_time: "", has_more: false },
    });
    const api = new MisciteApiClient({ sleep: async () => {} });
    await api.listItems(undefined, undefined, true);
    await api.listCollections(undefined, true);
    await api.createCollection("MyFolder", undefined, {
      zotero_collection_key: "COLKEY01",
    });

    assert.ok(env.httpCalls[0].url.includes("include_deleted=true"));
    assert.ok(env.httpCalls[1].url.includes("include_deleted=true"));
    const createBody = JSON.parse(env.httpCalls[2].options?.body as string);
    assert.equal(createBody.zotero_collection_key, "COLKEY01");
  });

  it("asks which files were deleted, for at most 500 of them", async () => {
    const urls: string[] = [];
    env.httpHandler = async (_method, url) => {
      urls.push(url.split("/sync")[1]);
      return { response: { data: [], server_time: "", has_more: false } };
    };
    const api = new MisciteApiClient();
    await api.listItemFiles(1);
    await api.listItemFiles(2, [12, 13]);
    await api.listItemFiles(
      3,
      Array.from({ length: 501 }, (_, i) => i + 1),
    );
    assert.equal(urls[0], "/items/1/files");
    assert.equal(urls[1], "/items/2/files?known_ids=12,13");
    assert.ok(urls[2].endsWith(",499,500"));
  });

  it("never triggers InvalidStateError on Gecko XHR responseText getter for responseType json or arraybuffer", async () => {
    // 1. responseType: "json" with object body (e.g. 409 Conflict from createItem/updateItem)
    const jsonXhr = makeStrictGeckoXhr({
      status: 409,
      responseType: "json",
      response: {
        detail: "Already linked",
        conflicting_item_id: 9413,
        existing_zotero_item_key: "WINKEY01",
      },
    });
    assert.throws(() => jsonXhr.responseText, /InvalidStateError|responseText/);
    assert.deepEqual(extractHttpErrorBody({ status: 409, xmlhttp: jsonXhr }), {
      detail: "Already linked",
      conflicting_item_id: 9413,
      existing_zotero_item_key: "WINKEY01",
    });

    // 2. responseType: "json" with null/empty response (e.g. 502 HTML gateway error)
    const emptyJsonXhr = makeStrictGeckoXhr({
      status: 502,
      responseType: "json",
      response: null,
    });
    assert.equal(
      extractHttpErrorBody({ status: 502, xmlhttp: emptyJsonXhr }),
      null,
    );

    // 3. responseType: "arraybuffer" with JSON error bytes (e.g. downloadFile 404/410)
    const abErrorBytes = new TextEncoder().encode(
      JSON.stringify({ detail: "File not found", code: "file_missing" }),
    );
    const abJsonXhr = makeStrictGeckoXhr({
      status: 404,
      responseType: "arraybuffer",
      response: abErrorBytes.buffer,
    });
    assert.throws(
      () => abJsonXhr.responseText,
      /InvalidStateError|responseText/,
    );
    assert.deepEqual(
      extractHttpErrorBody({ status: 404, xmlhttp: abJsonXhr }),
      {
        detail: "File not found",
        code: "file_missing",
      },
    );

    // 4. responseType: "arraybuffer" with non-JSON binary/HTML body returns null (never raw ArrayBuffer!)
    const abHtmlBytes = new TextEncoder().encode(
      "<html>502 Bad Gateway</html>",
    );
    const abHtmlXhr = makeStrictGeckoXhr({
      status: 502,
      responseType: "arraybuffer",
      response: abHtmlBytes.buffer,
    });
    assert.equal(
      extractHttpErrorBody({ status: 502, xmlhttp: abHtmlXhr }),
      null,
    );

    // 5. responseType: "text" / "" safely reads responseText when response is empty
    const textXhr = makeStrictGeckoXhr({
      status: 409,
      responseType: "text",
      response: "",
      responseText: '{"existing_zotero_item_key":"TXTKEY99"}',
    });
    assert.deepEqual(extractHttpErrorBody({ status: 409, xmlhttp: textXhr }), {
      existing_zotero_item_key: "TXTKEY99",
    });

    // 6. downloadFile 2xx and 404 with strict Gecko XHR
    const pdfPayload = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55]);
    env.httpHandler = async (_method, url, opts) => {
      assert.equal(opts?.responseType, "arraybuffer");
      if (url.endsWith("/files/404/download")) {
        const err = new Error("HTTP 404") as Error & {
          status: number;
          xmlhttp: unknown;
        };
        err.status = 404;
        err.xmlhttp = abJsonXhr;
        throw err;
      }
      return makeStrictGeckoXhr({
        status: 200,
        responseType: "arraybuffer",
        response: pdfPayload.buffer,
      });
    };
    const api = new MisciteApiClient({ sleep: async () => {} });
    const downloaded = await api.downloadFile(200);
    assert.deepEqual(downloaded, pdfPayload);
    await assert.rejects(async () => {
      try {
        await api.downloadFile(404);
      } catch (err) {
        assert.deepEqual(extractHttpErrorBody(err), {
          detail: "File not found",
          code: "file_missing",
        });
        throw err;
      }
    }, /HTTP 404/);

    // 7. Cross-realm ArrayBuffer & Blob (mirrors Zotero chrome XHR vs plugin sandbox compartment!)
    const crossRealmBytes = new TextEncoder().encode(
      JSON.stringify({ detail: "Cross-realm error", code: "xrealm" }),
    );
    const crossRealmBuf = vm.runInNewContext(
      `new Uint8Array(${JSON.stringify(Array.from(crossRealmBytes))}).buffer`,
    ) as ArrayBuffer;
    assert.equal(crossRealmBuf instanceof ArrayBuffer, false);
    const crossRealmXhr = makeStrictGeckoXhr({
      status: 404,
      responseType: "arraybuffer",
      response: crossRealmBuf,
    });
    assert.deepEqual(
      extractHttpErrorBody({ status: 404, xmlhttp: crossRealmXhr }),
      { detail: "Cross-realm error", code: "xrealm" },
    );

    const crossRealmNonJsonBuf = vm.runInNewContext(
      `new Uint8Array(${JSON.stringify(Array.from(new TextEncoder().encode("not json")))}).buffer`,
    ) as ArrayBuffer;
    assert.equal(crossRealmNonJsonBuf instanceof ArrayBuffer, false);
    assert.equal(
      extractHttpErrorBody({
        status: 500,
        xmlhttp: makeStrictGeckoXhr({
          status: 500,
          responseType: "arraybuffer",
          response: crossRealmNonJsonBuf,
        }),
      }),
      null,
    );

    // Cross-realm Blob-tagged object returns null (never treated as JSON object!)
    const crossRealmBlob = { [Symbol.toStringTag]: "Blob" };
    assert.equal(
      extractHttpErrorBody({
        status: 500,
        xmlhttp: makeStrictGeckoXhr({
          status: 500,
          responseType: "blob",
          response: crossRealmBlob,
        }),
      }),
      null,
    );

    // downloadFile handles cross-realm ArrayBuffer cleanly
    const crossRealmPdfBuf = vm.runInNewContext(
      `new Uint8Array([37, 80, 68, 70]).buffer`,
    ) as ArrayBuffer;
    assert.equal(crossRealmPdfBuf instanceof ArrayBuffer, false);
    env.httpHandler = async () =>
      makeStrictGeckoXhr({
        status: 200,
        responseType: "arraybuffer",
        response: crossRealmPdfBuf,
      });
    const xrealmDl = await api.downloadFile(201);
    assert.deepEqual(Array.from(xrealmDl), [37, 80, 68, 70]);
  });
});
