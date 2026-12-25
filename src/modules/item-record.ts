/**
 * What has changed in a linked reference since the last sync, and where. The
 * record of that sync (`ItemSyncSnapshotEntry`) has a fingerprint of every field
 * on miscite and in Zotero, and each side is compared with its own past.
 */
import {
  SYNCED_FIELDS,
  comparableFields,
  detailsFingerprint,
  fieldFingerprints,
  fingerprint,
  hasDetails,
  isSameAuthors,
  repeatsLines,
  type SyncedField,
} from "./field-mapper";
import type { MisciteItem, UpdateItemRequest } from "./miscite-api";
import { UNKNOWN_TEXT, type ItemSyncSnapshotEntry } from "./sync-state";

/**
 * What a PUT has to carry: the fields that the user has changed in Zotero. The
 * website may have changed the others meanwhile.
 */
export function listChanges(
  data: Partial<MisciteItem>,
  snap: ItemSyncSnapshotEntry | undefined,
): UpdateItemRequest {
  const local = comparableFields(data);
  const changes: Record<string, unknown> = {};
  const clearFields: string[] = [];
  for (const field of SYNCED_FIELDS) {
    const now = fingerprint(local[field]);
    if (now === snap?.localFields[field]) continue;
    if (local[field] || (field === "notes" && data.notes === "")) {
      changes[field] = data[field];
    } else if (field !== "title" && snap?.localFields[field]) {
      clearFields.push(field);
    }
  }
  if (clearFields.length > 0) changes.clear_fields = clearFields.sort();
  if (detailsFingerprint(data) !== snap?.sentDetails) {
    // The server keeps the abstract in the payload
    const { abstract: _sentAsField, ...payload } = data.payload ?? {};
    changes.payload = payload;
    changes.work_type = data.work_type;
    if (data.openalex_id) changes.openalex_id = data.openalex_id;
  }
  return changes as UpdateItemRequest;
}

/**
 * The record of an item to whose last write no answer came. What was sent
 * counts, for every field in which miscite has just that.
 */
export function withUnanswered(
  mi: MisciteItem,
  snap: ItemSyncSnapshotEntry | undefined,
  sent: ItemSyncSnapshotEntry,
): ItemSyncSnapshotEntry {
  if (!snap) {
    return {
      ...sent,
      serverUpdatedAt: mi.created_at,
      serverCollectionsUpdatedAt: mi.created_at,
    };
  }
  const stored = fieldFingerprints(mi);
  const arrived = (fields: Record<string, string> = {}) =>
    Object.fromEntries(
      Object.entries(fields).filter(
        ([field]) => stored[field] === sent.serverFields?.[field],
      ),
    );
  return {
    ...snap,
    serverFields: { ...snap.serverFields, ...arrived(sent.serverFields) },
    localFields: { ...snap.localFields, ...arrived(sent.localFields) },
  };
}

/** What the corrected fields of a reference were before. */
const readFormerFields = (mi: MisciteItem): Partial<MisciteItem> =>
  Object.fromEntries(
    Object.entries(mi.corrections ?? {})
      .map(([field, correction]) => [field, correction?.was])
      .filter(([, was]) => was),
  );

/** "Part I", "2019": what tells works apart that are called alike. */
const readNumerals = (title: string): string =>
  (title.match(/\d+|\b[IVX]+\b/g) ?? []).join(" ");

/**
 * A corrected reference as an older copy in Zotero may still have it. With
 * another DOI, first author, or number in the title it was another work.
 */
export function readFormer(mi: MisciteItem): MisciteItem | null {
  const { title, publication_year, source_display_name } = {
    ...mi,
    ...readFormerFields(mi),
  };
  const former = { ...mi, title, publication_year, source_display_name };
  if (hasSameFields(mi, former)) return null;
  return readNumerals(title) === readNumerals(mi.title) ? former : null;
}

/** Miscite notes a corrected abstract without its line breaks. */
const inOneLine = (text: string): string => text.replace(/\s+/g, " ");

/** What a pull does with the fields of an item that is in Zotero already. */
export interface PullPlan {
  /** Fields that get the value from miscite. */
  take: Set<SyncedField>;
  /** Fields that the user has changed, and miscite still has to get. */
  send: Set<SyncedField>;
  /** Both sides have notes of their own, or changed them: all of them stay. */
  keepsNotes: boolean;
  /** An older version sent notes twice that count once: miscite gets them anew. */
  hasNotesTwice: boolean;
  /** The server went back to an older state: it gets the rest again as well. */
  sendsUnedited: boolean;
}

/**
 * Decide which fields of a Zotero item a pull may overwrite. An edit on the
 * website never costs the user an edit of another field in Zotero, and the other
 * way round; only if both sides changed the same field does the newer one win.
 * Of the notes, which nobody could type again, both versions stay.
 */
export function planPull(
  mi: MisciteItem,
  data: Partial<MisciteItem>,
  snap: ItemSyncSnapshotEntry | undefined,
  when: {
    serverMetaChanged: boolean;
    localMetaChanged: boolean;
    /** Whether an edit on miscite is later than the last one in Zotero. */
    isLater: (at: string) => boolean;
    isServerSetBack: boolean;
    /** Two records of one work that are linked for the first time. */
    isNewPair: boolean;
  },
): PullPlan {
  const server = comparableFields(mi);
  const local = comparableFields(data);
  const former = comparableFields(readFormerFields(mi));
  /** Whether Zotero has what the user has corrected since. */
  const isAsBefore = (field: SyncedField): boolean =>
    Boolean(former[field]) &&
    (field === "authors"
      ? isSameAuthors(former.authors, local.authors)
      : inOneLine(former[field]) === inOneLine(local[field]));
  /** What no user edited, miscite has from a search, a file, or OpenAlex. */
  const isLaterThere = (field: SyncedField): boolean => {
    const editedAt = mi.corrections?.[field]?.at;
    return Boolean(editedAt && when.isLater(editedAt));
  };
  const take = new Set<SyncedField>();
  const send = new Set<SyncedField>();
  let keepsNotes = false;
  const hasNotesTwice =
    snap?.serverFields?.notes === undefined &&
    repeatsLines(server.notes, local.notes);

  for (const field of SYNCED_FIELDS) {
    if (server[field] === local[field]) continue;
    // Without a record (a new pair, or synced by version 0.3.3) any change of
    // the item may be one of this field
    const base = snap?.serverFields?.[field];
    const wasFilled = Boolean(snap?.localFields[field]);
    const isEditedHere =
      when.localMetaChanged &&
      fingerprint(local[field]) !== snap?.localFields[field];
    const isEditedThere =
      base === undefined
        ? when.serverMetaChanged
        : fingerprint(server[field]) !== base;
    const isFilled = Boolean(server[field] && local[field]);
    // "World Bank" there and {World}{Bank} here is no difference, unless the
    // user has just changed the one to the other
    if (
      field === "authors" &&
      (!isEditedHere || base === undefined) &&
      isSameAuthors(server.authors, local.authors)
    ) {
      continue;
    }
    // Version 0.3.3 sent the publisher of a dictionary instead of its title
    const isOldVenue =
      field === "source_display_name" &&
      base === undefined &&
      server[field] === data.payload?.zotero_publisher;
    const isOldNotes = field === "notes" && hasNotesTwice;
    let takeServer: boolean;
    if (when.isServerSetBack || isOldVenue || isOldNotes) {
      takeServer = false;
    } else if (
      field === "notes" &&
      local.notes &&
      ((isEditedHere && isEditedThere) ||
        (server.notes && (!snap || when.isNewPair)))
    ) {
      takeServer = true;
      send.add(field);
      keepsNotes = true;
    } else if (base === undefined && isAsBefore(field)) {
      takeServer = true;
    } else if (base === undefined && !isFilled) {
      // Fill what Zotero does not have, unless the user has just emptied it
      takeServer =
        Boolean(server[field]) && !(when.localMetaChanged && wasFilled);
    } else if (when.isNewPair) {
      takeServer = isLaterThere(field);
    } else {
      // A field that one side emptied and the other changed keeps its text
      takeServer =
        isEditedThere &&
        (!isEditedHere ||
          (Boolean(server[field]) && (!local[field] || isLaterThere(field))));
    }
    if (takeServer) take.add(field);
    else if (local[field] || wasFilled) send.add(field);
  }
  return {
    take,
    send,
    keepsNotes,
    hasNotesTwice,
    sendsUnedited: when.isServerSetBack,
  };
}

/** Whether miscite and Zotero have the same in every field of a reference. */
export function hasSameFields(
  mi: MisciteItem,
  data: Partial<MisciteItem>,
): boolean {
  const server = comparableFields(mi);
  const local = comparableFields(data);
  return (
    SYNCED_FIELDS.every(
      (field) => field === "authors" || server[field] === local[field],
    ) &&
    isSameAuthors(server.authors, local.authors) &&
    hasDetails(mi, data)
  );
}

/**
 * `localFields` for the record of a pull: what Zotero had before it, and has now
 * of the fields that were taken over. A field that miscite still has to get
 * keeps its old value, and so goes on looking edited.
 */
export function pulledLocalFields(
  mi: MisciteItem,
  before: Partial<MisciteItem>,
  after: Partial<MisciteItem>,
  snap: ItemSyncSnapshotEntry | undefined,
  { take, send, sendsUnedited }: PullPlan,
): Record<string, string> {
  const fields: Record<string, string> = fieldFingerprints(before);
  const taken: Record<string, string> = fieldFingerprints(after);
  for (const field of take) fields[field] = taken[field];
  for (const field of send) {
    fields[field] = sendsUnedited
      ? UNKNOWN_TEXT
      : (snap?.localFields[field] ?? "");
  }
  // The form on the website cuts long lists off: the next edit brings the rest
  const [onMiscite, inZotero] = [mi, after].map(
    (item) => comparableFields(item).authors,
  );
  if (take.has("authors") && !isSameAuthors(onMiscite, inZotero)) {
    fields.authors = UNKNOWN_TEXT;
  }
  return fields;
}
