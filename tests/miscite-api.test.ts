import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  MisciteApiClient,
  JSON_REQUEST_TIMEOUT_MS,
  FILE_REQUEST_TIMEOUT_MS,
  extractHttpErrorBody,
  parseRetryAfterMs,
} from "../src/modules/miscite-api";
import { MockZoteroEnv } from "./helpers/zotero-mock";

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
    env.httpHandler = async () => {
      attempts++;
      if (attempts === 1) throw makeHttpError(502);
      if (attempts === 2) throw makeHttpError(504);
      const timeoutErr = new Error("Request timed out");
      timeoutErr.name = "TimeoutException";
      throw timeoutErr;
    };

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
      env.httpHandler = async () => {
        attempts++;
        throw makeHttpError(status);
      };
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
    env.httpHandler = async () => {
      post502Attempts++;
      throw makeHttpError(502);
    };
    await assert.rejects(() => api.createItem({ title: "Test 3" }), /HTTP 502/);
    assert.equal(post502Attempts, 1);

    // Timeout on POST -> must NOT retry
    let postTimeoutAttempts = 0;
    env.httpHandler = async () => {
      postTimeoutAttempts++;
      const err = new Error("Request timed out");
      err.name = "TimeoutException";
      throw err;
    };
    await assert.rejects(
      () => api.createItem({ title: "Test 4" }),
      /timed out/,
    );
    assert.equal(postTimeoutAttempts, 1);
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
});
