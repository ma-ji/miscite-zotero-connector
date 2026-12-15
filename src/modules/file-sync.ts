/**
 * Sync file attachments between miscite and Zotero.
 *
 * Deduplication & resilience strategy:
 * - fileKeyMap stores `{ key, sha256 }` (backward-compatible with legacy string
 *   entries) so server-side in-place replacements and purged local files are
 *   detected and re-synced reliably.
 * - Pre-upload validation mirrors the server's extension allowlist and 50 MiB
 *   cap before reading file bytes, reads each file once, and records permanent
 *   non-retryable skips for 413/415/400 so unsupported attachments never freeze
 *   pushWatermark or loop forever.
 */
import {
  extractHttpStatus,
  type MisciteApiClient,
  type MisciteFile,
} from "./miscite-api";
import {
  getFileEntryKey,
  getFileEntrySha256,
  getFileKeyMap,
  getSkippedFileHashes,
  setFileKeyMap,
  setSkippedFileHashes,
  setSuppressDeleteNotifier,
} from "./sync-state";
import { log } from "./utils";

/**
 * Mirrors server `LIBRARY_FILE_EXTENSIONS` in `server/miscite/core/storage.py`.
 */
export const ALLOWED_FILE_EXTENSIONS = new Set<string>([
  ".pdf",
  ".docx",
  ".doc",
  ".rtf",
  ".txt",
  ".md",
  ".odt",
  ".epub",
  ".html",
  ".htm",
  ".csv",
  ".xlsx",
  ".ods",
  ".pptx",
  ".odp",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".tiff",
  ".bmp",
  ".svg",
  ".zip",
]);

/** Server maximum library file upload size (50 MiB). */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

export function getFileExtension(filename: string): string {
  const base = filename.split(/[/\\]/).pop() || "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot).toLowerCase();
}

export function isAllowedFileExtension(filename: string): boolean {
  return ALLOWED_FILE_EXTENSIONS.has(getFileExtension(filename));
}

/**
 * Sanitize a server-provided filename into a safe single basename for
 * `PathUtils.join(tmpDir.path, ...)`, blocking path traversal (`..`, `/`, `\`)
 * and Windows/POSIX illegal or control characters.
 */
export function sanitizeDownloadFilename(
  filename: string | null | undefined,
  fallbackId: number,
): string {
  const raw = String(filename || "").trim();
  // Take final path segment only
  const lastSegment = raw.split(/[/\\]/).pop() || "";
  // eslint-disable-next-line no-control-regex -- stripping control chars is intentional
  let cleaned = lastSegment.replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, "_").trim();
  // Prevent dot-only or leading-dot traversal segments
  cleaned = cleaned.replace(/^\.+/, "").replace(/\.+$/, "").trim();
  if (!cleaned) {
    return `file_${fallbackId}`;
  }
  // Truncate while preserving extension so temp paths stay well under MAX_PATH
  const maxLen = 160;
  if (cleaned.length > maxLen) {
    const ext = getFileExtension(cleaned);
    const stemMax = Math.max(1, maxLen - ext.length);
    cleaned = cleaned.slice(0, stemMax) + ext;
  }
  return cleaned;
}

/**
 * Compute SHA-256 hex digest of a Uint8Array using the Mozilla
 * nsICryptoHash XPCOM component available in the Zotero environment.
 */
function sha256hex(data: Uint8Array): string {
  const hashComp = (Components.classes as Record<string, any>)[
    "@mozilla.org/security/hash;1"
  ];
  const ch: nsICryptoHash = hashComp.createInstance(
    Components.interfaces.nsICryptoHash,
  );
  ch.init(ch.SHA256!);
  ch.update(data, data.length);
  // finish(false) returns a binary string
  const binStr: string = ch.finish(false);
  let hex = "";
  for (let i = 0; i < binStr.length; i++) {
    hex += binStr.charCodeAt(i).toString(16).padStart(2, "0");
  }
  return hex;
}

async function getLocalFileSize(filePath: string): Promise<number | null> {
  try {
    const io = IOUtils as unknown as {
      stat?: (path: string) => Promise<{ size?: number }>;
    };
    if (typeof io.stat === "function") {
      const info = await io.stat(filePath);
      if (typeof info?.size === "number" && info.size >= 0) {
        return info.size;
      }
    }
  } catch {
    // Fall back to checking byteLength after read
  }
  return null;
}

interface LocalAttachmentInfo {
  id: number;
  key: string;
  filename: string;
  filePath: string | null;
  fileSize: number | null;
  sha256: string | null;
  data: Uint8Array | null;
  syncable: boolean;
  skipReason?: string;
}

/**
 * Inspect local attachments for an item. Checks extension allowlist and
 * MAX_UPLOAD_BYTES via `IOUtils.stat` BEFORE reading file bytes, and retains
 * `data` when `retainBytes` is true so `pushFiles` reads each file only once.
 */
async function _getLocalAttachments(
  zoteroItem: Zotero.Item,
  options: { retainBytes?: boolean; enforceUploadPolicy?: boolean } = {},
): Promise<LocalAttachmentInfo[]> {
  const result: LocalAttachmentInfo[] = [];
  const retainBytes = options.retainBytes ?? false;
  const enforceUploadPolicy = options.enforceUploadPolicy ?? false;

  for (const attId of zoteroItem.getAttachments()) {
    const att = Zotero.Items.get(attId);
    if (!att || !att.isAttachment() || att.deleted) continue;

    let filename = "";
    let fp: string | null;
    let fileSize: number | null = null;
    let hash: string | null = null;
    let data: Uint8Array | null = null;
    let syncable = true;
    let skipReason: string | undefined;

    try {
      fp = (await att.getFilePathAsync()) || null;
      if (fp) {
        filename = PathUtils.filename(fp);
      }
    } catch {
      fp = null;
    }
    if (!filename) {
      filename = att.attachmentFilename || "";
    }

    if (!fp) {
      syncable = false;
      skipReason = "no file on disk";
    } else if (enforceUploadPolicy && !isAllowedFileExtension(filename)) {
      syncable = false;
      skipReason = `unsupported file extension "${getFileExtension(filename) || "(none)"}"`;
    } else {
      fileSize = await getLocalFileSize(fp);
      if (
        enforceUploadPolicy &&
        fileSize !== null &&
        fileSize > MAX_UPLOAD_BYTES
      ) {
        syncable = false;
        skipReason = `file exceeds 50 MiB limit (${fileSize} bytes)`;
      } else {
        try {
          const fileData = await IOUtils.read(fp);
          fileSize = fileData.byteLength;
          if (enforceUploadPolicy && fileSize > MAX_UPLOAD_BYTES) {
            syncable = false;
            skipReason = `file exceeds 50 MiB limit (${fileSize} bytes)`;
          } else {
            hash = sha256hex(fileData);
            if (retainBytes) {
              data = fileData;
            }
          }
        } catch {
          fp = null;
          syncable = false;
          skipReason = "file unreadable on disk";
        }
      }
    }

    result.push({
      id: attId,
      key: att.key,
      filename,
      filePath: fp,
      fileSize,
      sha256: hash,
      data,
      syncable,
      skipReason,
    });
  }
  return result;
}

/**
 * Determine whether `zItem` has at least one unmapped, syncable local
 * attachment on disk (ignoring web links, disallowed extensions, >50 MiB files,
 * and permanently skipped `(key, sha256)` attachments).
 */
export async function hasSyncableUnmappedAttachment(
  zItem: Zotero.Item,
  mappedFileKeys: Set<string>,
  skippedFileHashes: Record<string, string>,
): Promise<boolean> {
  const attIds =
    typeof zItem.getAttachments === "function" ? zItem.getAttachments() : [];
  for (const attId of attIds) {
    const att = Zotero.Items.get(attId);
    if (!att || !att.isAttachment() || att.deleted || !att.key) continue;
    if (mappedFileKeys.has(att.key)) continue;

    let fp: string | null;
    try {
      fp = (await att.getFilePathAsync()) || null;
    } catch {
      continue;
    }
    if (!fp) continue;

    const filename = PathUtils.filename(fp) || att.attachmentFilename || "";
    if (!isAllowedFileExtension(filename)) continue;

    const size = await getLocalFileSize(fp);
    if (size !== null && size > MAX_UPLOAD_BYTES) continue;

    const skippedMarker = skippedFileHashes[att.key];
    if (skippedMarker) {
      if (size !== null && skippedMarker === `size:${size}`) {
        continue;
      }
      try {
        const bytes = await IOUtils.read(fp);
        if (bytes.byteLength > MAX_UPLOAD_BYTES) continue;
        const hash = sha256hex(bytes);
        if (skippedMarker === hash) continue;
      } catch {
        continue;
      }
    }
    return true;
  }
  return false;
}

export interface PullFilesResult {
  downloaded: number;
  errors: number;
}

export interface PushFilesResult {
  uploaded: number;
  errors: number;
  maxUpdatedAt: string;
}

function pickNewerTimestamp(current: string, candidate?: string): string {
  if (!candidate) return current;
  if (!current) return candidate;
  const curMs = Date.parse(current);
  const candMs = Date.parse(candidate);
  if (!isNaN(candMs) && (isNaN(curMs) || candMs > curMs)) {
    return candidate;
  }
  return current;
}

/**
 * Sync files from miscite to Zotero for a given item.
 * Downloads missing or replaced files and attaches them to the Zotero item.
 */
export async function pullFiles(
  api: MisciteApiClient,
  misciteItemId: number,
  zoteroItem: Zotero.Item,
  libraryID: number,
  pendingFileDeleteKeys?: Set<string>,
): Promise<PullFilesResult> {
  const fileKeyMap = getFileKeyMap();
  const response = await api.listItemFiles(misciteItemId);
  const remoteFiles = response.data;
  let downloaded = 0;
  let errors = 0;

  const remoteIdSet = new Set(remoteFiles.map((rf) => `m${rf.id}`));
  const itemAttachments = new Map<string, Zotero.Item>();
  for (const id of zoteroItem.getAttachments()) {
    const att = Zotero.Items.get(id);
    if (att?.key) itemAttachments.set(att.key, att);
  }

  // 1. Clean up stale fileKeyMap entries for server-deleted files
  setSuppressDeleteNotifier(true);
  try {
    for (const mk of Object.keys(fileKeyMap)) {
      if (!mk.startsWith("m")) continue;
      const localKey = getFileEntryKey(fileKeyMap[mk]);
      if (!localKey) {
        delete fileKeyMap[mk];
        continue;
      }
      const localAttachment = itemAttachments.get(localKey);
      if (localAttachment && !remoteIdSet.has(mk)) {
        if (!localAttachment.deleted) {
          await Zotero.Items.trashTx(localAttachment.id);
          log(
            `Trashed local attachment ${localKey}` +
              ` (server file ${mk} was removed)`,
          );
        }
        delete fileKeyMap[mk];
      }
    }

    // 2. Verify already-mapped remote files still exist locally and match sha256
    //    (catches both purged local attachments and server in-place replacements).
    for (const rf of remoteFiles) {
      const mapKey = `m${rf.id}`;
      if (pendingFileDeleteKeys?.has(mapKey)) continue;

      const entry = fileKeyMap[mapKey];
      if (!entry) continue;

      const mappedKey = getFileEntryKey(entry);
      const mappedSha = getFileEntrySha256(entry);
      const localAtt = mappedKey ? itemAttachments.get(mappedKey) : undefined;

      if (!localAtt || localAtt.deleted) {
        log(
          `Mapped local attachment ${mappedKey ?? "(none)"} for ${mapKey}` +
            ` is missing/trashed — clearing stale mapping to re-download`,
        );
        delete fileKeyMap[mapKey];
        continue;
      }

      if (rf.sha256 && mappedSha && mappedSha !== rf.sha256) {
        // Server replaced file content under the same file ID
        await Zotero.Items.trashTx(localAtt.id);
        delete fileKeyMap[mapKey];
        log(
          `Server file ${mapKey} content changed (${mappedSha.slice(0, 8)}… ->` +
            ` ${rf.sha256.slice(0, 8)}…) — trashing old local attachment to re-download`,
        );
        continue;
      }

      if (rf.sha256 && !mappedSha && mappedKey) {
        // Legacy string entry: verify local hash once and upgrade to { key, sha256 }
        let localHash: string | null = null;
        try {
          const fp = (await localAtt.getFilePathAsync()) || null;
          if (fp) {
            const bytes = await IOUtils.read(fp);
            localHash = sha256hex(bytes);
          }
        } catch {
          localHash = null;
        }
        if (localHash && localHash !== rf.sha256) {
          await Zotero.Items.trashTx(localAtt.id);
          delete fileKeyMap[mapKey];
          log(
            `Legacy mapped file ${mapKey} content differs from server` +
              ` — re-downloading replacement`,
          );
        } else {
          fileKeyMap[mapKey] = { key: mappedKey, sha256: rf.sha256 };
        }
      }
    }
  } finally {
    setSuppressDeleteNotifier(false);
  }

  // Build local attachment index for dedup — only if there is at least
  // one unmapped remote file (skipping pending local deletes).
  const localByHash = new Map<string, LocalAttachmentInfo>();
  const localByName = new Map<string, LocalAttachmentInfo>();
  const hasUnmappedRemote = remoteFiles.some(
    (rf) =>
      !fileKeyMap[`m${rf.id}`] && !pendingFileDeleteKeys?.has(`m${rf.id}`),
  );
  if (hasUnmappedRemote) {
    const localAtts = await _getLocalAttachments(zoteroItem);
    for (const la of localAtts) {
      if (la.sha256) localByHash.set(la.sha256, la);
      if (la.filename) localByName.set(la.filename, la);
    }
  }

  for (const rf of remoteFiles) {
    const mapKey = `m${rf.id}`;
    if (pendingFileDeleteKeys?.has(mapKey)) {
      log(`Skipping pull for pending local file delete ${mapKey}`);
      continue;
    }
    if (fileKeyMap[mapKey]) continue; // Already mapped & verified

    // 1. Dedup by SHA256 — strongest match
    const hashMatch = rf.sha256 ? localByHash.get(rf.sha256) : null;
    if (hashMatch) {
      fileKeyMap[mapKey] = {
        key: hashMatch.key,
        sha256: rf.sha256 || hashMatch.sha256 || null,
      };
      log(
        `Re-linked file by SHA256: ${rf.filename}` +
          ` -> ${hashMatch.key} (${rf.sha256.slice(0, 8)}…)`,
      );
      continue;
    }

    // 2. Dedup by filename — fallback only when hashes are absent or match.
    const safeRemoteName = sanitizeDownloadFilename(rf.filename, rf.id);
    const nameMatch =
      localByName.get(rf.filename) || localByName.get(safeRemoteName);
    if (nameMatch) {
      const hashesMatch =
        !rf.sha256 || !nameMatch.sha256 || rf.sha256 === nameMatch.sha256;
      if (hashesMatch) {
        fileKeyMap[mapKey] = {
          key: nameMatch.key,
          sha256: rf.sha256 || nameMatch.sha256 || null,
        };
        log(`Re-linked file by name: ${rf.filename} -> ${nameMatch.key}`);
        continue;
      }
      log(
        `File ${rf.filename} exists locally but content differs` +
          ` (server=${rf.sha256?.slice(0, 8)}…,` +
          ` local=${nameMatch.sha256?.slice(0, 8)}…) — downloading`,
      );
    }

    // 3. No local match — download
    try {
      const data = await api.downloadFile(rf.id);

      // Verify downloaded content matches expected hash before importing.
      if (rf.sha256) {
        const dlHash = sha256hex(data);
        if (dlHash !== rf.sha256) {
          log(
            `Hash mismatch for ${rf.filename}:` +
              ` expected ${rf.sha256}, got ${dlHash}` +
              ` — skipping import, will retry next sync`,
          );
          errors++;
          continue;
        }
      }

      const attachment = await _importAttachment(
        data,
        rf,
        zoteroItem,
        libraryID,
      );
      if (attachment) {
        fileKeyMap[mapKey] = {
          key: attachment.key,
          sha256: rf.sha256 || null,
        };
        downloaded++;
        log(`Downloaded file: ${rf.filename} -> ${attachment.key}`);

        const info: LocalAttachmentInfo = {
          id: attachment.id,
          key: attachment.key,
          filename: safeRemoteName,
          filePath: null,
          fileSize: data.byteLength,
          sha256: rf.sha256 || null,
          data: null,
          syncable: true,
        };
        if (info.sha256) localByHash.set(info.sha256, info);
        localByName.set(safeRemoteName, info);
      } else {
        log(`Failed to import downloaded file ${rf.id} (${rf.filename})`);
        errors++;
      }
    } catch (err) {
      log(`Failed to download file ${rf.id}: ${err}`);
      errors++;
    }
  }

  setFileKeyMap(fileKeyMap);
  return { downloaded, errors };
}

/**
 * Push new Zotero attachments to miscite for a given item.
 */
export async function pushFiles(
  api: MisciteApiClient,
  misciteItemId: number,
  zoteroItem: Zotero.Item,
): Promise<PushFilesResult> {
  const fileKeyMap = getFileKeyMap();
  const skippedFileHashes = getSkippedFileHashes();
  let skippedChanged = false;

  // Build reverse map: zotero_key -> miscite map key
  const reverseMap: Record<string, string> = {};
  for (const [k, entry] of Object.entries(fileKeyMap)) {
    const localKey = getFileEntryKey(entry);
    if (localKey) {
      reverseMap[localKey] = k;
    }
  }

  let uploaded = 0;
  let errors = 0;
  let maxUpdatedAt = "";

  // Skip listing remote files and hashing if every non-deleted attachment is
  // already mapped in fileKeyMap.
  const localAttKeys: string[] = [];
  for (const attId of zoteroItem.getAttachments()) {
    const att = Zotero.Items.get(attId);
    if (att?.isAttachment() && !att.deleted && att.key) {
      localAttKeys.push(att.key);
    }
  }
  const allLocalMapped =
    localAttKeys.length === 0 || localAttKeys.every((k) => reverseMap[k]);
  if (allLocalMapped) {
    setFileKeyMap(fileKeyMap);
    return { uploaded, errors, maxUpdatedAt };
  }

  // Read & hash syncable local attachments ONCE (pre-checking extension + 50 MiB)
  const localAtts = await _getLocalAttachments(zoteroItem, {
    retainBytes: true,
    enforceUploadPolicy: true,
  });

  // Check whether any unmapped attachment is actually eligible for upload
  const eligibleUnmapped = localAtts.filter((la) => {
    if (reverseMap[la.key]) return false;
    if (!la.syncable || !la.filePath) {
      if (la.filePath && la.skipReason) {
        log(
          `Skipping local attachment ${la.key} (${la.filename}): ${la.skipReason}`,
        );
      }
      return false;
    }
    const marker =
      la.sha256 || (la.fileSize !== null ? `size:${la.fileSize}` : "");
    if (marker && skippedFileHashes[la.key] === marker) {
      log(`Skipping previously rejected attachment ${la.key} (${la.filename})`);
      return false;
    }
    return true;
  });

  if (eligibleUnmapped.length === 0) {
    setFileKeyMap(fileKeyMap);
    return { uploaded, errors, maxUpdatedAt };
  }

  // Fetch existing remote files for dedup by hash and filename
  let remoteFiles: MisciteFile[] = [];
  try {
    const resp = await api.listItemFiles(misciteItemId);
    remoteFiles = resp.data;
  } catch (err) {
    // Proceed without client-side dedup (server still deduplicates by SHA256).
    log(`Failed to list remote files for item ${misciteItemId}: ${err}`);
  }

  const remoteByHash = new Map<string, MisciteFile>();
  const remoteByName = new Map<string, MisciteFile>();
  for (const rf of remoteFiles) {
    if (rf.sha256) remoteByHash.set(rf.sha256, rf);
    remoteByName.set(rf.filename, rf);
  }

  // Re-establish mappings for unlinked remote files.
  // Match by SHA256 first, then filename ONLY when hashes are absent or equal
  // (never silently link a modified local file to a stale remote row!).
  for (const rf of remoteFiles) {
    const mk = `m${rf.id}`;
    if (fileKeyMap[mk]) continue;

    const hashMatch = rf.sha256
      ? localAtts.find((la) => la.sha256 === rf.sha256)
      : null;
    const nameMatch = localAtts.find(
      (la) =>
        la.filename === rf.filename &&
        (!rf.sha256 || !la.sha256 || rf.sha256 === la.sha256),
    );
    const match = hashMatch || nameMatch;
    if (match) {
      fileKeyMap[mk] = {
        key: match.key,
        sha256: rf.sha256 || match.sha256 || null,
      };
      reverseMap[match.key] = mk;
      log(
        `Re-linked remote file ${rf.filename} (m${rf.id})` +
          ` -> local ${match.key}`,
      );
    }
  }

  for (const la of eligibleUnmapped) {
    if (reverseMap[la.key]) continue; // Mapped above
    if (!la.filePath || !la.data) continue;

    const skipMarker =
      la.sha256 || (la.fileSize !== null ? `size:${la.fileSize}` : "");

    try {
      // 1. Dedup by SHA256 — skip upload if identical content already on server
      if (la.sha256 && remoteByHash.has(la.sha256)) {
        const existing = remoteByHash.get(la.sha256)!;
        fileKeyMap[`m${existing.id}`] = {
          key: la.key,
          sha256: existing.sha256 || la.sha256,
        };
        reverseMap[la.key] = `m${existing.id}`;
        log(
          `Skipping upload of ${la.filename}` +
            ` — identical content on server (SHA256 match)`,
        );
        continue;
      }

      // 2. Dedup by filename — only skip when hashes are absent or match.
      //    When a same-named remote file has a KNOWN, DIFFERENT hash, upload
      //    the new content and delete the now-stale remote row.
      let stale: MisciteFile | null = null;
      if (remoteByName.has(la.filename)) {
        const existing = remoteByName.get(la.filename)!;
        const hashesMatch =
          !la.sha256 || !existing.sha256 || la.sha256 === existing.sha256;
        if (hashesMatch) {
          fileKeyMap[`m${existing.id}`] = {
            key: la.key,
            sha256: existing.sha256 || la.sha256 || null,
          };
          reverseMap[la.key] = `m${existing.id}`;
          log(`Skipping upload of ${la.filename} — already on server`);
          continue;
        }
        stale = existing;
        log(
          `Local attachment ${la.filename} differs from server` +
            ` (server=${existing.sha256?.slice(0, 8)}…,` +
            ` local=${la.sha256?.slice(0, 8)}…) — re-uploading`,
        );
      }

      // 3. Upload (reusing the bytes already read in _getLocalAttachments)
      const attItem = Zotero.Items.get(la.id);
      const contentType =
        attItem?.attachmentContentType || "application/octet-stream";

      log(
        `Uploading attachment ${la.key}` +
          ` (${la.filename})` +
          ` to miscite item ${misciteItemId}`,
      );
      const response = await api.uploadFile(
        misciteItemId,
        la.filename,
        contentType,
        la.data,
      );

      if (response.data) {
        maxUpdatedAt = pickNewerTimestamp(
          maxUpdatedAt,
          response.item_updated_at || response.server_time,
        );
        fileKeyMap[`m${response.data.id}`] = {
          key: la.key,
          sha256: response.data.sha256 || la.sha256 || null,
        };
        reverseMap[la.key] = `m${response.data.id}`;
        if (skippedFileHashes[la.key]) {
          delete skippedFileHashes[la.key];
          skippedChanged = true;
        }
        uploaded++;
        log(
          `Uploaded file: ${la.filename}` +
            ` -> miscite file ${response.data.id}`,
        );

        remoteByName.set(la.filename, response.data);
        if (response.data.sha256) {
          remoteByHash.set(response.data.sha256, response.data);
        }

        // Remove the stale remote row that this upload supersedes.
        if (stale && stale.id !== response.data.id) {
          try {
            const delResp = await api.deleteFile(stale.id);
            maxUpdatedAt = pickNewerTimestamp(
              maxUpdatedAt,
              delResp?.item_updated_at || delResp?.server_time,
            );
            delete fileKeyMap[`m${stale.id}`];
            if (
              stale.sha256 &&
              remoteByHash.get(stale.sha256)?.id === stale.id
            ) {
              remoteByHash.delete(stale.sha256);
            }
            log(
              `Deleted stale remote file ${stale.filename}` +
                ` (m${stale.id}) superseded by m${response.data.id}`,
            );
          } catch (delErr) {
            log(`Failed to delete stale remote file m${stale.id}: ${delErr}`);
          }
        }
      } else {
        log(`Upload response missing file metadata for ${la.key}`);
        errors++;
      }
    } catch (err) {
      const status = extractHttpStatus(err);
      if (status === 413 || status === 415 || status === 400) {
        // Permanent server rejection (size/type/invalid file): record skip so
        // it never freezes pushWatermark or loops on future syncs.
        if (skipMarker) {
          skippedFileHashes[la.key] = skipMarker;
          skippedChanged = true;
        }
        log(
          `Permanently skipping attachment ${la.key} (${la.filename})` +
            ` after HTTP ${status}: ${err}`,
        );
      } else {
        log(`Failed to push file ${la.key}: ${err}`);
        errors++;
      }
    }
  }

  setFileKeyMap(fileKeyMap);
  if (skippedChanged) {
    setSkippedFileHashes(skippedFileHashes);
  }
  return { uploaded, errors, maxUpdatedAt };
}

async function _importAttachment(
  data: Uint8Array,
  fileInfo: MisciteFile,
  parentItem: Zotero.Item,
  libraryID: number,
): Promise<Zotero.Item | null> {
  const tmpDir = Zotero.getTempDirectory();
  const safeFilename = sanitizeDownloadFilename(fileInfo.filename, fileInfo.id);
  const tmpFile = PathUtils.join(tmpDir.path, safeFilename);
  await IOUtils.write(tmpFile, data);

  try {
    const attachment = await Zotero.Attachments.importFromFile({
      file: tmpFile,
      libraryID,
      parentItemID: parentItem.id,
      contentType: fileInfo.content_type,
    });
    return attachment;
  } finally {
    try {
      await IOUtils.remove(tmpFile);
    } catch {
      // Ignore cleanup errors
    }
  }
}
