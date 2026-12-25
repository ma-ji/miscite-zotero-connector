/**
 * HTTP client for the miscite sync REST API.
 * Uses Zotero.HTTP.request instead of fetch (not available in sandbox).
 */
import { getPref } from "../utils/prefs";
import { log } from "./utils";

export const JSON_REQUEST_TIMEOUT_MS = 30_000;
export const FILE_REQUEST_TIMEOUT_MS = 120_000;
/** Slowest connection (about 0.8 Mbit/s) that a large file must get through. */
const MIN_FILE_BYTES_PER_MS = 100;

/** The timeout covers the whole transfer, so it has to grow with the file. */
function fileTimeoutMs(bytes: number): number {
  return FILE_REQUEST_TIMEOUT_MS + Math.round(bytes / MIN_FILE_BYTES_PER_MS);
}

const DEFAULT_MAX_RETRIES = 3;
const BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 15_000;
const MAX_RETRY_AFTER_MS = 30_000;

const RETRYABLE_IDEMPOTENT_STATUSES = new Set([429, 502, 503, 504]);
const RETRYABLE_POST_STATUSES = new Set([429, 503]);
/** Answers that are about the token or the server, not about one request. */
const OUTAGE_STATUSES = new Set([401, 429, 502, 503, 504]);
const ACCOUNT_PATH = "/me";
/** Most file IDs the server takes in one question. */
const MAX_KNOWN_FILE_IDS = 500;

export interface MisciteApiClientOptions {
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  maxRetries?: number;
}

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (
      typeof Zotero !== "undefined" &&
      typeof Zotero.setTimeout === "function"
    ) {
      Zotero.setTimeout(resolve, ms);
    } else {
      const globalSetTimeout = (
        globalThis as {
          setTimeout?: (fn: () => void, delay: number) => unknown;
        }
      ).setTimeout;
      if (globalSetTimeout) {
        globalSetTimeout(resolve, ms);
      } else {
        resolve();
      }
    }
  });
}

export function extractHttpStatus(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const e = err as { status?: unknown; xmlhttp?: { status?: unknown } };
  if (typeof e.status === "number" && e.status > 0) return e.status;
  try {
    if (typeof e.xmlhttp?.status === "number" && e.xmlhttp.status > 0) {
      return e.xmlhttp.status;
    }
  } catch {
    // Ignore getter errors on exotic XHR objects
  }
  return null;
}

function getObjectTag(value: unknown): string {
  return Object.prototype.toString.call(value);
}

function isArrayBufferLike(value: unknown): value is ArrayBuffer {
  return (
    value instanceof ArrayBuffer ||
    getObjectTag(value) === "[object ArrayBuffer]"
  );
}

function isBlobLike(value: unknown): boolean {
  return (
    (typeof Blob !== "undefined" && value instanceof Blob) ||
    getObjectTag(value) === "[object Blob]"
  );
}

function parseJsonObjectCandidate(
  candidate: unknown,
): Record<string, unknown> | null {
  if (!candidate) return null;
  if (isArrayBufferLike(candidate)) {
    try {
      const text = new TextDecoder("utf-8").decode(new Uint8Array(candidate));
      return parseJsonObjectCandidate(text);
    } catch {
      return null;
    }
  }
  if (ArrayBuffer.isView(candidate)) {
    try {
      const bytes = new Uint8Array(
        candidate.buffer,
        candidate.byteOffset,
        candidate.byteLength,
      );
      const text = new TextDecoder("utf-8").decode(bytes);
      return parseJsonObjectCandidate(text);
    } catch {
      return null;
    }
  }
  if (isBlobLike(candidate)) {
    return null;
  }
  if (typeof candidate === "object" && !Array.isArray(candidate)) {
    return candidate as Record<string, unknown>;
  }
  if (typeof candidate === "string") {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Not valid JSON
    }
  }
  return null;
}

export function extractHttpErrorBody(
  err: unknown,
): Record<string, unknown> | null {
  if (!err || typeof err !== "object") return null;
  const e = err as {
    body?: unknown;
    data?: unknown;
    xmlhttp?: {
      responseType?: unknown;
      response?: unknown;
      responseText?: unknown;
    };
  };

  const directBody = parseJsonObjectCandidate(e.body);
  if (directBody) return directBody;

  const directData = parseJsonObjectCandidate(e.data);
  if (directData) return directData;

  const xhr = e.xmlhttp;
  if (!xhr || typeof xhr !== "object") return null;

  try {
    const fromResponse = parseJsonObjectCandidate(xhr.response);
    if (fromResponse) return fromResponse;
  } catch {
    // Ignore XHR response getter failures
  }

  // Gecko/Firefox/Zotero throws InvalidStateError if responseText is accessed
  // when responseType is anything other than "" or "text" (e.g. "json",
  // "arraybuffer", "blob"). Guard responseType before touching responseText!
  let responseType = "";
  try {
    if (typeof xhr.responseType === "string") {
      responseType = xhr.responseType;
    }
  } catch {
    return null;
  }
  if (responseType === "" || responseType === "text") {
    try {
      return parseJsonObjectCandidate(xhr.responseText);
    } catch {
      return null;
    }
  }
  return null;
}

function extractRetryAfterHeader(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const e = err as {
    xmlhttp?: { getResponseHeader?: (name: string) => string | null };
    headers?: Record<string, string | undefined>;
  };
  try {
    const fromXhr = e.xmlhttp?.getResponseHeader?.("Retry-After");
    if (fromXhr) return fromXhr;
  } catch {
    // Ignore header lookup errors
  }
  if (e.headers) {
    for (const [key, value] of Object.entries(e.headers)) {
      if (key.toLowerCase() === "retry-after" && typeof value === "string") {
        return value;
      }
    }
  }
  return null;
}

/**
 * Parse an HTTP Retry-After header (numeric seconds or HTTP-date) into
 * milliseconds, clamped to [0, MAX_RETRY_AFTER_MS].
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs = Date.now(),
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = parseFloat(trimmed);
    if (!isNaN(seconds) && seconds >= 0) {
      return Math.min(Math.round(seconds * 1000), MAX_RETRY_AFTER_MS);
    }
  }

  const targetMs = Date.parse(trimmed);
  if (!isNaN(targetMs)) {
    const delta = Math.max(0, targetMs - nowMs);
    return Math.min(delta, MAX_RETRY_AFTER_MS);
  }

  return null;
}

export function isNetworkOrTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as {
    status?: unknown;
    name?: unknown;
    message?: unknown;
    xmlhttp?: { status?: unknown };
  };
  try {
    if (e.status === 0 || e.xmlhttp?.status === 0) return true;
  } catch {
    // Ignore getter errors
  }
  const text = `${String(e.name ?? "")} ${String(e.message ?? "")}`;
  return /timeout|timed out|network|offline|abort|econn|enotfound|ehostunreach/i.test(
    text,
  );
}

function isRetryableError(method: string, err: unknown): boolean {
  const upperMethod = method.toUpperCase();
  const status = extractHttpStatus(err);

  if (status !== null) {
    if (upperMethod === "POST") {
      return RETRYABLE_POST_STATUSES.has(status);
    }
    return RETRYABLE_IDEMPOTENT_STATUSES.has(status);
  }

  // Never retry non-idempotent POST on ambiguous network/timeout failures
  if (upperMethod === "POST") {
    return false;
  }
  return isNetworkOrTimeoutError(err);
}

export interface MisciteItem {
  id: number;
  openalex_id: string | null;
  doi: string | null;
  title: string;
  authors: string[];
  source_display_name: string | null;
  publication_year: number | null;
  work_type: string | null;
  notes: string | null;
  abstract: string | null;
  cited_by_count: number | null;
  fwci: number | null;
  payload: Record<string, unknown>;
  /**
   * What the user has typed or corrected, by field: what it was before, and
   * when (null: never since the reference was added to Zotero).
   */
  corrections?: Partial<Record<string, { was: unknown; at: string | null }>>;
  collection_ids: number[];
  zotero_item_key?: string | null;
  collections_updated_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface MisciteCollection {
  id: number;
  name: string;
  description: string | null;
  is_default: boolean;
  is_system: boolean;
  is_membership_locked?: boolean;
  zotero_collection_key?: string | null;
  created_at: string;
  updated_at: string;
}

export interface MisciteFile {
  id: number;
  item_id: number;
  filename: string;
  content_type: string;
  file_size: number;
  sha256: string;
  source: string;
  created_at: string;
}

export interface DeletedItemTombstone {
  id: number;
  zotero_item_key?: string | null;
  deleted_at?: string | null;
}

export interface DeletedCollectionTombstone {
  id: number;
  zotero_collection_key?: string | null;
  deleted_at?: string | null;
}

export interface ApiEnvelope<T> {
  data: T;
  server_time: string;
  has_more: boolean;
  next_cursor?: string;
  deleted_ids?: number[];
  deleted_items?: DeletedItemTombstone[];
  deleted_collections?: DeletedCollectionTombstone[];
  item_updated_at?: string;
  ignored_collection_ids?: number[];
}

interface ItemRequest extends Partial<MisciteItem> {
  /** When the user last edited it; null if never since it was added. */
  edited_at?: string | null;
}

export interface CreateItemRequest extends ItemRequest {
  collection_mode?: "merge" | "replace";
  allow_resurrect?: boolean;
  force_relink?: boolean;
}

export interface UpdateItemRequest extends ItemRequest {
  force_relink?: boolean;
  clear_fields?: string[];
}

export interface CreateCollectionOptions {
  zotero_collection_key?: string | null;
  force_relink?: boolean;
  allow_resurrect?: boolean;
}

export interface UpdateCollectionRequest extends Partial<MisciteCollection> {
  force_relink?: boolean;
}

export interface DeleteResponse {
  ok: boolean;
  already_deleted?: boolean;
  server_time?: string;
  item_id?: number;
  item_updated_at?: string;
  affected_item_ids?: number[];
  affected_item_updated_at?: string;
}

export interface SetItemCollectionsResponse {
  ok: boolean;
  collection_ids?: number[];
  updated_at?: string;
  collections_updated_at?: string;
  server_time?: string;
  ignored_collection_ids?: number[];
}

export class MisciteApiClient {
  private readonly baseUrl = "https://miscite.review";
  private token: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly maxRetries: number;
  /** Set once the server stops answering: later requests fail unsent. */
  private outage: unknown = null;

  constructor(options: MisciteApiClientOptions = {}) {
    this.token = ((getPref("apiToken") as string) || "").trim();
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  }

  private _requireToken(): string {
    if (!this.token) {
      throw new Error(
        "API token is not configured. Enter your miscite API token in Settings.",
      );
    }
    return this.token;
  }

  /**
   * When a request fails for a reason that may stop all others too, ask for the
   * account, the smallest request there is. If that fails as well, give up for
   * the rest of this sync. A laptop that goes offline half-way would otherwise
   * fail item by item, and wait before every retry.
   */
  private async _checkForOutage(url: string, err: unknown): Promise<void> {
    const status = extractHttpStatus(err);
    const mayAffectAll =
      status === null
        ? isNetworkOrTimeoutError(err)
        : OUTAGE_STATUSES.has(status);
    if (!mayAffectAll) return;
    if (url.endsWith(ACCOUNT_PATH)) {
      this.outage = err;
      return;
    }
    try {
      await this.testConnection();
    } catch {
      // Remembered in `this.outage`
    }
  }

  private async _httpRequestWithRetry(
    method: string,
    url: string,
    options: Parameters<typeof Zotero.HTTP.request>[2],
  ): Promise<XMLHttpRequest> {
    if (this.outage) throw this.outage;
    // Zotero repeats a request that got a 5xx answer, POST included, for up to
    // an hour unless told otherwise. This client decides itself what to repeat.
    const requestOptions = {
      ...options,
      errorDelayMax: 0,
      noRetryOnThrottle: true,
    };
    let attempt = 0;
    while (true) {
      try {
        return await Zotero.HTTP.request(method, url, requestOptions);
      } catch (err) {
        if (attempt >= this.maxRetries || !isRetryableError(method, err)) {
          await this._checkForOutage(url, err);
          throw err;
        }
        const status = extractHttpStatus(err);
        let delayMs: number | null = null;
        if (status === 429 || status === 503) {
          delayMs = parseRetryAfterMs(extractRetryAfterHeader(err));
        }
        if (delayMs === null) {
          const base = Math.min(
            BASE_BACKOFF_MS * Math.pow(2, attempt),
            MAX_BACKOFF_MS,
          );
          const jitter = Math.round(base * 0.2 * this.random());
          delayMs = Math.min(base + jitter, MAX_BACKOFF_MS);
        }
        attempt++;
        log(
          `HTTP ${method} ${url} failed` +
            ` (${status ?? "network/timeout"}),` +
            ` retrying in ${delayMs}ms (attempt ${attempt}/${this.maxRetries})`,
        );
        await this.sleep(delayMs);
      }
    }
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options?: { responseType?: string; timeout?: number },
  ): Promise<T> {
    const token = this._requireToken();
    const url = `${this.baseUrl}/api/v1/sync${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    // Zotero.HTTP.request throws on non-2xx status codes
    const response = await this._httpRequestWithRetry(method, url, {
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      responseType: (options?.responseType ??
        "json") as XMLHttpRequestResponseType,
      timeout: options?.timeout ?? JSON_REQUEST_TIMEOUT_MS,
    });
    return response.response as T;
  }

  async testConnection(): Promise<{
    user_id: string;
    email: string;
  }> {
    return this.request("GET", ACCOUNT_PATH);
  }

  async listItems(
    since?: string,
    cursor?: string,
    includeDeleted = false,
  ): Promise<ApiEnvelope<MisciteItem[]>> {
    const params: string[] = [];
    if (since) params.push(`since=${encodeURIComponent(since)}`);
    if (cursor) params.push(`cursor=${encodeURIComponent(cursor)}`);
    if (includeDeleted) params.push("include_deleted=true");
    const qs = params.length > 0 ? `?${params.join("&")}` : "";
    return this.request("GET", `/items${qs}`);
  }

  async getItem(id: number): Promise<ApiEnvelope<MisciteItem>> {
    return this.request("GET", `/items/${id}`);
  }

  async createItem(item: CreateItemRequest): Promise<ApiEnvelope<MisciteItem>> {
    return this.request("POST", "/items", item);
  }

  async updateItem(
    id: number,
    fields: UpdateItemRequest,
  ): Promise<ApiEnvelope<MisciteItem>> {
    return this.request("PUT", `/items/${id}`, fields);
  }

  async deleteItem(id: number): Promise<DeleteResponse> {
    return this.request("DELETE", `/items/${id}`);
  }

  async listCollections(
    since?: string,
    includeDeleted = false,
  ): Promise<ApiEnvelope<MisciteCollection[]>> {
    const params: string[] = [];
    if (since) params.push(`since=${encodeURIComponent(since)}`);
    if (includeDeleted) params.push("include_deleted=true");
    const qs = params.length > 0 ? `?${params.join("&")}` : "";
    return this.request("GET", `/collections${qs}`);
  }

  async createCollection(
    name: string,
    description?: string,
    opts?: CreateCollectionOptions,
  ): Promise<ApiEnvelope<MisciteCollection>> {
    const body: Record<string, unknown> = { name };
    if (description !== undefined) body.description = description;
    if (opts?.zotero_collection_key) {
      body.zotero_collection_key = opts.zotero_collection_key;
    }
    if (opts?.force_relink !== undefined) {
      body.force_relink = opts.force_relink;
    }
    if (opts?.allow_resurrect !== undefined) {
      body.allow_resurrect = opts.allow_resurrect;
    }
    return this.request("POST", "/collections", body);
  }

  async updateCollection(
    id: number,
    fields: UpdateCollectionRequest,
  ): Promise<ApiEnvelope<MisciteCollection>> {
    return this.request("PUT", `/collections/${id}`, fields);
  }

  async deleteCollection(id: number): Promise<DeleteResponse> {
    return this.request("DELETE", `/collections/${id}`);
  }

  async setItemCollections(
    itemId: number,
    collectionIds: number[],
  ): Promise<SetItemCollectionsResponse> {
    return this.request("POST", `/items/${itemId}/collections`, {
      collection_ids: collectionIds,
    });
  }

  /**
   * The files of an item. `deleted_ids` of the answer names those of `knownIds`
   * that the user deleted; any other file missing from the list got lost. A
   * server that does not know the question leaves `deleted_ids` out.
   */
  async listItemFiles(
    itemId: number,
    knownIds: number[] = [],
  ): Promise<ApiEnvelope<MisciteFile[]>> {
    const query = knownIds.length
      ? `?known_ids=${knownIds.slice(0, MAX_KNOWN_FILE_IDS).join(",")}`
      : "";
    return this.request("GET", `/items/${itemId}/files${query}`);
  }

  async downloadFile(fileId: number, fileSize = 0): Promise<Uint8Array> {
    const token = this._requireToken();
    const url = `${this.baseUrl}/api/v1/sync` + `/files/${fileId}/download`;
    const response = await this._httpRequestWithRetry("GET", url, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
      responseType: "arraybuffer",
      timeout: fileTimeoutMs(fileSize),
    });
    const raw = response.response as unknown;
    if (ArrayBuffer.isView(raw)) {
      return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    }
    return new Uint8Array(raw as ArrayBuffer);
  }

  async uploadFile(
    itemId: number,
    filename: string,
    contentType: string,
    data: Uint8Array,
  ): Promise<ApiEnvelope<MisciteFile>> {
    const token = this._requireToken();
    const url = `${this.baseUrl}/api/v1/sync` + `/items/${itemId}/files`;

    // Build multipart form data manually since FormData
    // is not available in the Zotero sandbox environment.
    // Sanitize the filename and content-type so CR/LF/quote/slash/backslash
    // or control chars can't corrupt the multipart headers.
    // eslint-disable-next-line no-control-regex -- stripping control chars is the intent
    const safeName = filename.replace(/[\r\n\x00-\x1f"\\/]/g, "_");
    const safeContentType =
      (contentType || "application/octet-stream")
        // eslint-disable-next-line no-control-regex -- stripping control chars is the intent
        .replace(/[\r\n\x00-\x1f]/g, "")
        .trim() || "application/octet-stream";
    const boundary = `----MisciteBoundary${Date.now()}`;
    const header =
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; ` +
      `name="file"; filename="${safeName}"\r\n` +
      `Content-Type: ${safeContentType}\r\n\r\n`;
    const footer = `\r\n--${boundary}--\r\n`;

    const headerBytes = new TextEncoder().encode(header);
    const footerBytes = new TextEncoder().encode(footer);
    const body = new Uint8Array(
      headerBytes.length + data.length + footerBytes.length,
    );
    body.set(headerBytes, 0);
    body.set(data, headerBytes.length);
    body.set(footerBytes, headerBytes.length + data.length);

    // Pass the raw ArrayBuffer to Zotero.HTTP.request so binary
    // content is not corrupted by string encoding
    const response = await this._httpRequestWithRetry("POST", url, {
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body: body.buffer as unknown as string,
      responseType: "json",
      timeout: fileTimeoutMs(data.length),
    });
    return response.response as ApiEnvelope<MisciteFile>;
  }

  async deleteFile(fileId: number): Promise<DeleteResponse> {
    return this.request("DELETE", `/files/${fileId}`);
  }
}
