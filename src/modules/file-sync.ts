/**
 * Sync file attachments between miscite and Zotero.
 *
 * Deduplication & resilience strategy:
 * - fileKeyMap stores `{ key, sha256, itemId }` (backward-compatible with legacy
 *   string entries), so purged local files are detected, and a file that moved
 *   to another reference is told from one that the server deleted.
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
  getFileEntryItemId,
  getFileEntryKeys,
  getFileEntrySha256,
  getFileKeyMap,
  getSkippedFileHashes,
  setFileKeyMap,
  setSkippedFileHashes,
  setSuppressDeleteNotifier,
  withFileEntryKeys,
  type FileKeyMap,
  type FileKeyMapEntry,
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

async function statLocalFile(
  filePath: string,
): Promise<{ exists: boolean; size: number | null }> {
  const io = IOUtils as unknown as {
    stat?: (path: string) => Promise<{ size?: number }>;
  };
  if (typeof io.stat !== "function") {
    return { exists: true, size: null };
  }
  try {
    const info = await io.stat(filePath);
    if (typeof info?.size === "number" && info.size >= 0) {
      return { exists: true, size: info.size };
    }
    return { exists: true, size: null };
  } catch {
    return { exists: false, size: null };
  }
}

/**
 * Bind `localKey` to `fileKeyMap[mapKey]` without evicting another live local
 * attachment key on the same item (stores duplicate local keys in `extraKeys`).
 */
function bindLocalKeyToRemoteFile(
  fileKeyMap: FileKeyMap,
  mappedKeys: Set<string> | null,
  mapKey: string,
  localKey: string,
  sha256: string | null,
  itemId: number,
  liveLocalKeys: Set<string>,
): void {
  const existing = fileKeyMap[mapKey];
  const existingKeys = getFileEntryKeys(existing);
  const liveExisting = existingKeys.filter(
    (k) => k !== localKey && liveLocalKeys.has(k),
  );
  fileKeyMap[mapKey] = {
    ...withFileEntryKeys(existing, [...liveExisting, localKey]),
    sha256: sha256 || getFileEntrySha256(existing),
    itemId,
  };
  mappedKeys?.add(localKey);
}

/** Save the map if the work on an item has changed one of its entries. */
function saveFileKeyMap(fileKeyMap: FileKeyMap, initial: FileKeyMap): void {
  const mapKeys = Object.keys(fileKeyMap);
  const isSame =
    mapKeys.length === Object.keys(initial).length &&
    mapKeys.every((mapKey) => fileKeyMap[mapKey] === initial[mapKey]);
  if (!isSame) setFileKeyMap(fileKeyMap);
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
      const st = await statLocalFile(fp);
      fileSize = st.size;
      if (!st.exists) {
        fp = null;
        syncable = false;
        skipReason = "file missing or not downloaded on disk";
      } else if (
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
 * Attachments that are on miscite as files of this item. One that moved here
 * from another reference is there only as a file of that one.
 */
export function getMappedAttachmentKeys(
  fileKeyMap: FileKeyMap,
  misciteItemId: number | undefined,
): Set<string> {
  return new Set(
    Object.values(fileKeyMap)
      .filter((entry) => {
        const itemId = getFileEntryItemId(entry);
        return !itemId || itemId === misciteItemId;
      })
      .flatMap((entry) => getFileEntryKeys(entry)),
  );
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

    const st = await statLocalFile(fp);
    if (!st.exists) continue;
    const size = st.size;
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
  /** With `onlyIfSame`: the files differ, and nothing was done. */
  isDifferent?: boolean;
}

export interface PushFilesResult {
  uploaded: number;
  errors: number;
}

/** Highlights and comments on a PDF live in Zotero only, not on the website. */
function hasAnnotations(attachment: Zotero.Item): boolean {
  try {
    return attachment.getAnnotations().length > 0;
  } catch {
    return true; // Cannot tell, so do not risk them
  }
}

/** Whether each file on miscite is in Zotero, and the other way round. */
function hasSameFiles(
  remoteFiles: MisciteFile[],
  localFiles: LocalAttachmentInfo[],
): boolean {
  const isSame = (rf: MisciteFile, la: LocalAttachmentInfo): boolean =>
    rf.sha256 && la.sha256
      ? rf.sha256 === la.sha256
      : la.filename === rf.filename ||
        la.filename === sanitizeDownloadFilename(rf.filename, rf.id);
  const isForMiscite = (la: LocalAttachmentInfo): boolean =>
    Boolean(la.sha256) &&
    isAllowedFileExtension(la.filename) &&
    (la.fileSize ?? 0) <= MAX_UPLOAD_BYTES;
  return (
    remoteFiles.every((rf) => localFiles.some((la) => isSame(rf, la))) &&
    localFiles
      .filter(isForMiscite)
      .every((la) => remoteFiles.some((rf) => isSame(rf, la)))
  );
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
  onlyIfSame = false,
): Promise<PullFilesResult> {
  const fileKeyMap = getFileKeyMap();
  const initialFileKeyMap = { ...fileKeyMap };
  const itemAttachments = new Map<string, Zotero.Item>();
  for (const id of zoteroItem.getAttachments()) {
    const att = Zotero.Items.get(id);
    if (att?.key) itemAttachments.set(att.key, att);
  }
  const idOf = (mapKey: string): number => parseInt(mapKey.slice(1), 10);
  const knownFiles = Object.entries(fileKeyMap).filter(([mapKey, entry]) => {
    if (pendingFileDeleteKeys?.has(mapKey)) return false;
    const itemId = getFileEntryItemId(entry);
    return itemId
      ? itemId === misciteItemId
      : getFileEntryKeys(entry).some((key) => itemAttachments.has(key));
  });
  const response = await api.listItemFiles(
    misciteItemId,
    knownFiles.map(([mapKey]) => idOf(mapKey)),
  );
  const remoteFiles = response.data;
  const deletedIds = response.deleted_ids;
  let downloaded = 0;
  let errors = 0;
  let localAtts: LocalAttachmentInfo[] | undefined;
  if (onlyIfSame) {
    localAtts = await _getLocalAttachments(zoteroItem);
    if (!hasSameFiles(remoteFiles, localAtts)) {
      return { downloaded, errors, isDifferent: true };
    }
  }

  // Local copies of files that the user deleted on the website. They stay until
  // the downloads below are done: the same content may only have got a new ID,
  // and a failed download must not leave the user with nothing.
  const outdated: Array<{
    mapKey: string;
    entry: FileKeyMapEntry;
    attachments: Zotero.Item[];
  }> = [];

  // 1. Files that the server no longer has. Without its word that the user
  //    deleted a file, Zotero may hold the only copy left: forget the mapping,
  //    and the push uploads it again. A server that cannot tell changes nothing.
  const remoteIds = new Set(remoteFiles.map((rf) => rf.id));
  for (const [mapKey, entry] of knownFiles) {
    if (remoteIds.has(idOf(mapKey)) || !deletedIds) continue;
    delete fileKeyMap[mapKey];
    // An entry without an item may come from a reference merged into this one:
    // then the file went away with that reference, not on its own.
    const isDeleted =
      deletedIds.includes(idOf(mapKey)) &&
      getFileEntryItemId(entry) === misciteItemId;
    if (isDeleted) {
      outdated.push({
        mapKey,
        entry,
        attachments: getFileEntryKeys(entry)
          .map((key) => itemAttachments.get(key))
          .filter((att): att is Zotero.Item => Boolean(att)),
      });
    }
    log(`Server file ${mapKey} was ${isDeleted ? "deleted" : "lost"}`);
  }

  // 2. Verify that files mapped before still exist in Zotero
  for (const rf of remoteFiles) {
    const mapKey = `m${rf.id}`;
    const entry = fileKeyMap[mapKey];
    if (!entry || pendingFileDeleteKeys?.has(mapKey)) continue;

    const syncedSha = getFileEntrySha256(entry);
    if (rf.sha256 && syncedSha && syncedSha !== rf.sha256) {
      // A file keeps its content, so this is another one: the server was set
      // back to a backup and gave the ID away again. Both files are wanted.
      delete fileKeyMap[mapKey];
      log(`Server file ${mapKey} is another file now — downloading it`);
      continue;
    }

    const keys = getFileEntryKeys(entry);
    const isLive = (att: Zotero.Item | false | undefined): boolean =>
      Boolean(att && !att.deleted);
    const liveKeys = keys.filter((key) => isLive(itemAttachments.get(key)));
    // The user may have moved it to another reference: that one uploads it, and
    // the next sync deletes this file
    const isElsewhere = keys.some((key) =>
      isLive(Zotero.Items.getByLibraryAndKey(libraryID, key)),
    );
    if (liveKeys.length === 0 && !isElsewhere) {
      log(
        `Mapped local attachment ${keys[0] ?? "(none)"} for ${mapKey}` +
          ` is missing/trashed — clearing stale mapping to re-download`,
      );
      delete fileKeyMap[mapKey];
      continue;
    }
    fileKeyMap[mapKey] = {
      ...withFileEntryKeys(entry, liveKeys.length > 0 ? liveKeys : keys),
      sha256: syncedSha || rf.sha256 || null,
      itemId: misciteItemId,
    };
  }

  // Build local attachment index for dedup — only if there is at least
  // one unmapped remote file (skipping pending local deletes).
  const liveLocalKeys = new Set<string>();
  for (const att of itemAttachments.values()) {
    if (!att.deleted && att.key) liveLocalKeys.add(att.key);
  }
  const localByHash = new Map<string, LocalAttachmentInfo[]>();
  const localByName = new Map<string, LocalAttachmentInfo[]>();
  const localShaByKey = new Map<string, string | null>();
  const outdatedKeys = new Set(
    outdated.flatMap((o) => o.attachments.map((att) => att.key)),
  );
  const hasUnmappedRemote = remoteFiles.some(
    (rf) =>
      !fileKeyMap[`m${rf.id}`] && !pendingFileDeleteKeys?.has(`m${rf.id}`),
  );
  if (hasUnmappedRemote || outdated.length > 0) {
    localAtts ??= await _getLocalAttachments(zoteroItem);
    for (const la of localAtts) {
      // Null: not on this computer. "": there, but blocked by another program
      localShaByKey.set(la.key, la.filePath ? (la.sha256 ?? "") : null);
      if (la.sha256) {
        const list = localByHash.get(la.sha256) ?? [];
        list.push(la);
        localByHash.set(la.sha256, list);
      }
      // An outdated copy has the name of its replacement, but not its content
      if (la.filename && !outdatedKeys.has(la.key)) {
        const list = localByName.get(la.filename) ?? [];
        list.push(la);
        localByName.set(la.filename, list);
      }
    }
  }

  for (const rf of remoteFiles) {
    const mapKey = `m${rf.id}`;
    if (pendingFileDeleteKeys?.has(mapKey)) {
      log(`Skipping pull for pending local file delete ${mapKey}`);
      continue;
    }
    if (fileKeyMap[mapKey]) continue; // Already mapped & verified

    // 1. Dedup by SHA256 — strongest match (bind all identical local copies)
    const hashMatches = rf.sha256 ? localByHash.get(rf.sha256) : undefined;
    if (hashMatches && hashMatches.length > 0) {
      for (const hm of hashMatches) {
        bindLocalKeyToRemoteFile(
          fileKeyMap,
          null,
          mapKey,
          hm.key,
          rf.sha256 || hm.sha256 || null,
          misciteItemId,
          liveLocalKeys,
        );
      }
      log(
        `Re-linked file by SHA256: ${rf.filename}` +
          ` -> ${hashMatches.map((m) => m.key).join(", ")}` +
          ` (${rf.sha256.slice(0, 8)}…)`,
      );
      continue;
    }

    // 2. Dedup by filename — fallback only when hashes are absent or match.
    const safeRemoteName = sanitizeDownloadFilename(rf.filename, rf.id);
    const nameCandidates = [
      ...(localByName.get(rf.filename) ?? []),
      ...(safeRemoteName !== rf.filename
        ? (localByName.get(safeRemoteName) ?? [])
        : []),
    ];
    if (nameCandidates.length > 0) {
      const compatible = nameCandidates.filter(
        (la) => !rf.sha256 || !la.sha256 || rf.sha256 === la.sha256,
      );
      if (compatible.length > 0) {
        for (const nm of compatible) {
          bindLocalKeyToRemoteFile(
            fileKeyMap,
            null,
            mapKey,
            nm.key,
            rf.sha256 || nm.sha256 || null,
            misciteItemId,
            liveLocalKeys,
          );
        }
        log(
          `Re-linked file by name: ${rf.filename}` +
            ` -> ${compatible.map((m) => m.key).join(", ")}`,
        );
        continue;
      }
      const sample = nameCandidates[0];
      log(
        `File ${rf.filename} exists locally but content differs` +
          ` (server=${rf.sha256?.slice(0, 8)}…,` +
          ` local=${sample.sha256?.slice(0, 8)}…) — downloading`,
      );
    }

    // 3. No local match — download
    try {
      const data = await api.downloadFile(rf.id, rf.file_size);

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
        liveLocalKeys.add(attachment.key);
        fileKeyMap[mapKey] = {
          key: attachment.key,
          sha256: rf.sha256 || null,
          itemId: misciteItemId,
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
        if (info.sha256) {
          const list = localByHash.get(info.sha256) ?? [];
          list.push(info);
          localByHash.set(info.sha256, list);
        }
        const byNameList = localByName.get(safeRemoteName) ?? [];
        byNameList.push(info);
        localByName.set(safeRemoteName, byNameList);
      } else {
        log(`Failed to import downloaded file ${rf.id} (${rf.filename})`);
        errors++;
      }
    } catch (err) {
      log(`Failed to download file ${rf.id}: ${err}`);
      errors++;
    }
  }

  // Now the outdated copies can go. One that the user has worked on stays in
  // Zotero, and is not uploaded again: the website no longer wants that file.
  const relinkedKeys = new Set(
    Object.values(fileKeyMap).flatMap((entry) => getFileEntryKeys(entry)),
  );
  for (const { mapKey, entry, attachments } of outdated) {
    if (errors > 0 && !fileKeyMap[mapKey]) {
      fileKeyMap[mapKey] = entry; // Decide at the next sync
      continue;
    }
    for (const att of attachments) {
      if (att.deleted || relinkedKeys.has(att.key)) continue;
      const syncedSha = getFileEntrySha256(entry);
      const localSha = localShaByKey.get(att.key) ?? syncedSha;
      if (hasAnnotations(att) || !syncedSha || localSha !== syncedSha) {
        if (localSha) {
          setSkippedFileHashes({
            ...getSkippedFileHashes(),
            [att.key]: localSha,
          });
        }
        log(`Kept outdated attachment ${att.key}: it has the user's changes`);
        continue;
      }
      setSuppressDeleteNotifier(true);
      try {
        await Zotero.Items.trashTx(att.id);
      } finally {
        setSuppressDeleteNotifier(false);
      }
      log(`Trashed outdated attachment ${att.key} (server file ${mapKey})`);
    }
  }

  saveFileKeyMap(fileKeyMap, initialFileKeyMap);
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
  let uploaded = 0;
  let errors = 0;

  // Skip listing remote files and hashing if every non-deleted attachment is
  // already mapped in fileKeyMap.
  const localAttKeys: string[] = [];
  for (const attId of zoteroItem.getAttachments()) {
    const att = Zotero.Items.get(attId);
    if (att?.isAttachment() && !att.deleted && att.key) {
      localAttKeys.push(att.key);
    }
  }
  if (localAttKeys.length === 0) return { uploaded, errors };
  const liveLocalKeys = new Set<string>(localAttKeys);

  const fileKeyMap = getFileKeyMap();
  const initialFileKeyMap = { ...fileKeyMap };
  const skippedFileHashes = getSkippedFileHashes();
  let skippedChanged = false;

  const mappedKeys = getMappedAttachmentKeys(fileKeyMap, misciteItemId);
  if (localAttKeys.every((k) => mappedKeys.has(k))) {
    return { uploaded, errors };
  }

  // Read & hash syncable local attachments ONCE (pre-checking extension + 50 MiB)
  const localAtts = await _getLocalAttachments(zoteroItem, {
    retainBytes: true,
    enforceUploadPolicy: true,
  });

  // Check whether any unmapped attachment is actually eligible for upload
  const eligibleUnmapped = localAtts.filter((la) => {
    if (mappedKeys.has(la.key)) return false;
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
    return { uploaded, errors };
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
  const remoteByName = new Map<string, MisciteFile[]>();
  for (const rf of remoteFiles) {
    if (rf.sha256) remoteByHash.set(rf.sha256, rf);
    const list = remoteByName.get(rf.filename) ?? [];
    list.push(rf);
    remoteByName.set(rf.filename, list);
  }

  // Re-establish mappings for unlinked remote files.
  // Match by SHA256 first, then filename ONLY when hashes are absent or equal
  // (never silently link a modified local file to a stale remote row!).
  for (const rf of remoteFiles) {
    const mk = `m${rf.id}`;
    if (fileKeyMap[mk]) continue;

    const hashMatches = rf.sha256
      ? localAtts.filter((la) => la.sha256 === rf.sha256)
      : [];
    const nameMatches =
      hashMatches.length > 0
        ? hashMatches
        : localAtts.filter(
            (la) =>
              la.filename === rf.filename &&
              (!rf.sha256 || !la.sha256 || rf.sha256 === la.sha256),
          );
    for (const match of nameMatches) {
      bindLocalKeyToRemoteFile(
        fileKeyMap,
        mappedKeys,
        mk,
        match.key,
        rf.sha256 || match.sha256 || null,
        misciteItemId,
        liveLocalKeys,
      );
      log(
        `Re-linked remote file ${rf.filename} (m${rf.id})` +
          ` -> local ${match.key}`,
      );
    }
  }

  for (const la of eligibleUnmapped) {
    if (mappedKeys.has(la.key)) continue; // Mapped above
    if (!la.filePath || !la.data) continue;

    const skipMarker =
      la.sha256 || (la.fileSize !== null ? `size:${la.fileSize}` : "");

    try {
      // 1. Dedup by SHA256 — skip upload if identical content already on server,
      //    preserving any existing live primary key via extraKeys so duplicate
      //    local copies never overwrite each other in an infinite PUT loop.
      if (la.sha256 && remoteByHash.has(la.sha256)) {
        const existing = remoteByHash.get(la.sha256)!;
        bindLocalKeyToRemoteFile(
          fileKeyMap,
          mappedKeys,
          `m${existing.id}`,
          la.key,
          existing.sha256 || la.sha256,
          misciteItemId,
          liveLocalKeys,
        );
        log(
          `Skipping upload of ${la.filename}` +
            ` — identical content on server (SHA256 match)`,
        );
        continue;
      }

      // 2. Dedup by filename — only skip when hashes are absent or match. A
      //    same-named file with other content stays and gets a neighbour: it
      //    may be one that Zotero never had, because its download failed.
      const compatibleRemote = (remoteByName.get(la.filename) ?? []).find(
        (rf) => !la.sha256 || !rf.sha256 || la.sha256 === rf.sha256,
      );
      if (compatibleRemote) {
        bindLocalKeyToRemoteFile(
          fileKeyMap,
          mappedKeys,
          `m${compatibleRemote.id}`,
          la.key,
          compatibleRemote.sha256 || la.sha256 || null,
          misciteItemId,
          liveLocalKeys,
        );
        log(`Skipping upload of ${la.filename} — already on server`);
        continue;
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
        bindLocalKeyToRemoteFile(
          fileKeyMap,
          mappedKeys,
          `m${response.data.id}`,
          la.key,
          response.data.sha256 || la.sha256 || null,
          misciteItemId,
          liveLocalKeys,
        );
        if (skippedFileHashes[la.key]) {
          delete skippedFileHashes[la.key];
          skippedChanged = true;
        }
        uploaded++;
        log(
          `Uploaded file: ${la.filename}` +
            ` -> miscite file ${response.data.id}`,
        );

        const existingNameList = remoteByName.get(la.filename) ?? [];
        if (!existingNameList.some((rf) => rf.id === response.data.id)) {
          existingNameList.push(response.data);
          remoteByName.set(la.filename, existingNameList);
        }
        if (response.data.sha256) {
          remoteByHash.set(response.data.sha256, response.data);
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

  saveFileKeyMap(fileKeyMap, initialFileKeyMap);
  if (skippedChanged) {
    setSkippedFileHashes(skippedFileHashes);
  }
  return { uploaded, errors };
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
