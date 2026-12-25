/**
 * Bidirectional field mapping between miscite items and Zotero items.
 */
import type { MisciteItem } from "./miscite-api";

/**
 * Normalize a DOI to its bare, lowercase identifier form (e.g. "10.1234/foo").
 * Strips common URL/scheme prefixes like "https://doi.org/", "http://dx.doi.org/",
 * and "doi:". DOIs are case-insensitive by ISO 26324.
 */
export function normalizeDoi(doi: string | null | undefined): string {
  if (!doi) return "";
  return doi
    .trim()
    .replace(/^doi:\s*/i, "")
    .replace(/^https?:\/\/(dx\.)?doi\.org\//i, "")
    .trim()
    .toLowerCase();
}

/**
 * Extract the short OpenAlex work identifier (e.g. "W2741809807") from a bare
 * ID or full URL. Returns "" if no recognizable OpenAlex work ID is found.
 */
export function shortOpenAlexId(raw: string | null | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  const match = trimmed.match(
    /^(?:https?:\/\/(?:api\.)?openalex\.org\/(?:works\/)?)?(W\d+)(?:\/.*)?$/i,
  );
  if (match) {
    return match[1].toUpperCase();
  }
  return "";
}

/**
 * Canonicalize an OpenAlex ID to "https://openalex.org/W..." form (or keep a
 * non-W trimmed value if already an OpenAlex URL). Returns "" if empty.
 */
export function normalizeOpenAlexId(raw: string | null | undefined): string {
  if (!raw) return "";
  const shortId = shortOpenAlexId(raw);
  if (shortId) {
    return `https://openalex.org/${shortId}`;
  }
  return raw.trim();
}

/**
 * Extract a 4-digit publication year (1000-2199) from a free-form Zotero date
 * string (e.g. "2024", "2024-05-15", "May 2024", "05/2024", "15 March 2023").
 * Returns null for missing or unparseable dates (e.g. "n.d.", "forthcoming").
 */
export function extractYear(dateStr: string | null | undefined): number | null {
  if (!dateStr) return null;
  const trimmed = dateStr.trim();
  if (!trimmed) return null;

  try {
    if (
      typeof Zotero !== "undefined" &&
      typeof Zotero.Date?.strToDate === "function"
    ) {
      const parsed = Zotero.Date.strToDate(trimmed);
      if (parsed?.year && /^\d{4}$/.test(String(parsed.year))) {
        const y = parseInt(String(parsed.year), 10);
        if (y >= 1000 && y <= 2199) return y;
      }
    }
  } catch {
    // Fall back to regex extraction
  }

  const match = trimmed.match(/\b(1\d{3}|20\d{2}|21\d{2})\b/);
  if (!match) return null;
  const year = parseInt(match[1], 10);
  return isNaN(year) ? null : year;
}

/** Title that miscite gets for a reference without one; it accepts no blank. */
export const UNTITLED = "Untitled";

/**
 * Read a field by its general name. A court case keeps its title as `caseName`,
 * a thesis its publisher as `university`, and reads as empty under `title` or
 * `publisher` unless Zotero is asked to map the name.
 */
export function readField(zItem: Zotero.Item, field: string): string {
  try {
    return String(zItem.getField(field, false, true) || "").trim();
  } catch {
    return ""; // This version of Zotero does not know the field
  }
}

/** Where a reference appeared: its journal, book or website, or its publisher. */
export const VENUE_FIELDS = ["publicationTitle", "publisher"] as const;

export function readVenue(zItem: Zotero.Item): string {
  return (
    VENUE_FIELDS.map((field) => readField(zItem, field)).find(Boolean) || ""
  );
}

/** Write the venue where the reference has it now, or where its type can. */
export function writeVenue(zItem: Zotero.Item, venue: string): void {
  const inUse = VENUE_FIELDS.find((field) => readField(zItem, field));
  for (const field of inUse ? [inUse] : VENUE_FIELDS) {
    try {
      zItem.setField(field, venue);
      return;
    } catch {
      // Field not valid for this item type
    }
  }
}

/** Tags that end a line: explicit breaks and closing block-level tags. */
const NOTE_LINE_END = /<br\s*\/?>|<\/(?:p|div|li|h[1-6]|blockquote|tr|pre)>/gi;

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = parseInt(hex, 16);
      return isNaN(code) ? "" : String.fromCodePoint(code);
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = parseInt(dec, 10);
      return isNaN(code) ? "" : String.fromCodePoint(code);
    })
    .replace(/&amp;/gi, "&");
}

/** The text of a note in Zotero, the notes that have it, or a part of it. */
export interface NoteText {
  text: string;
  notes: Zotero.Item[];
  parts: Zotero.Item[];
}

/**
 * The texts of an item's notes. Two computers may both add what is new on the
 * website before Zotero Sync brings them together, the one as a single note and
 * the other as several. So notes with the same text count as one, and a note
 * that is a part of another one does not count.
 */
export function readNotes(zItem: Zotero.Item): NoteText[] {
  const found = new Map<string, NoteText>();
  const ids = typeof zItem.getNotes === "function" ? zItem.getNotes() : [];
  for (const id of ids) {
    const note = Zotero.Items.get(id);
    if (!note || note.deleted) continue;
    const text = noteHtmlToPlainText(note.getNote());
    const lines = toLineBlock(text);
    if (!lines.trim()) continue;
    const same = found.get(lines);
    if (same) same.notes.push(note);
    else found.set(lines, { text, notes: [note], parts: [] });
  }
  const longestFirst = [...found].sort(([a], [b]) => b.length - a.length);
  const whole: typeof longestFirst = [];
  for (const [lines, note] of longestFirst) {
    const outer = whole.find(([allLines]) => allLines.includes(lines));
    if (outer) {
      outer[1].parts.push(...note.notes);
      found.delete(lines);
    } else {
      whole.push([lines, note]);
    }
  }
  return Array.from(found.values());
}

/** The lines of a note, with a line end on both sides to find them by. */
const toLineBlock = (text: string): string =>
  `\n${noteLines(text).join("\n")}\n`;

/** Whether a note has the lines of this text, one after the other. */
export const isPartOfNote = (text: string, note: string): boolean =>
  toLineBlock(note).includes(toLineBlock(text));

/** The one `notes` text that miscite has for all notes of an item. */
export function joinNotes(notes: Array<Pick<NoteText, "text">>): string {
  return notes.map(({ text }) => text).join("\n\n");
}

/** Normalize whitespace per line and collapse excessive blank lines. */
function cleanLines(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Convert a Zotero HTML child note to clean plain text for miscite's `notes`
 * field (preventing raw `<p>`/`<div>` markup in miscite UI, BibTeX, and RIS).
 */
export function noteHtmlToPlainText(raw: string | null | undefined): string {
  if (!raw) return "";
  const text = raw
    .replace(/\r\n?/g, "\n")
    .replace(NOTE_LINE_END, "\n")
    .replace(/<[^>]+>/g, "");
  return cleanLines(decodeEntities(text));
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Convert plain-text miscite `notes` into safe Zotero child-note HTML so
 * paragraphs and line breaks render faithfully in Zotero.
 */
export function plainTextToNoteHtml(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return "";
  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br/>")}</p>`);
  return paragraphs.join("");
}

/** One character of a note's plain text, and where its HTML has it. */
interface NoteChar {
  char: string;
  start: number;
  end: number;
  /** False for a line end that a tag makes. */
  isText: boolean;
}

/** What `noteHtmlToPlainText` returns, character by character. */
function readNoteChars(html: string): NoteChar[] {
  const chars: NoteChar[] = [];
  const add = (char: NoteChar): void => {
    if (char.char === "\n") {
      while (/^[ \t]$/.test(chars[chars.length - 1]?.char ?? "")) chars.pop();
      if (
        chars[chars.length - 1]?.char === "\n" &&
        chars[chars.length - 2]?.char === "\n"
      ) {
        return;
      }
    }
    chars.push(char);
  };
  for (const match of html.matchAll(
    /<[^>]+>|&(?:[a-z]+|#\d+|#x[0-9a-f]+);|[\s\S]/gi,
  )) {
    const [source] = match;
    const start = match.index;
    const end = start + source.length;
    if (source.length > 1 && source.startsWith("<")) {
      if (source.replace(NOTE_LINE_END, "") === "") {
        add({ char: "\n", start, end, isText: false });
      }
    } else {
      const text = source.length > 1 ? decodeEntities(source) : source;
      for (const char of text.split("")) {
        add({ char, start, end, isText: true });
      }
    }
  }
  const isBlank = (entry?: NoteChar): boolean =>
    entry !== undefined && !entry.char.trim();
  while (isBlank(chars[chars.length - 1])) chars.pop();
  while (isBlank(chars[0])) chars.shift();
  return chars;
}

/**
 * Whether a note holds more than lines of text: bold print, headings, lists,
 * links, highlights and citations that open the PDF. Plain text from the
 * website cannot replace it without losing that.
 */
export function isFormattedNote(html: string): boolean {
  return /<(?!\/?(?:p|br|div)\b)[a-z]|<[^>]+\sstyle\s*=/i.test(html);
}

/** The lines of a text that are not blank, and where each begins. */
function splitLines(text: string): Array<{ line: string; start: number }> {
  return Array.from(text.matchAll(/^.*\S.*$/gm), (match) => ({
    line: match[0],
    start: match.index,
  }));
}

/**
 * Carry an edit of a note's plain text over into its HTML and leave the rest
 * of the HTML as it is. Works for changes inside a run of text and for lines
 * added at the end; null when the edit reaches across formatting.
 */
export function patchNoteHtml(html: string, edited: string): string | null {
  const chars = readNoteChars(html);
  const oldText = chars.map(({ char }) => char).join("");
  const newText = cleanLines(edited);
  if (oldText !== noteHtmlToPlainText(html)) return null;

  let patched = html;
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const lastKept = newLines[oldLines.length - 1];
  if (oldLines.length === newLines.length) {
    // From the last line to the first, so that earlier positions stay valid
    for (let i = oldLines.length - 1; i >= 0; i--) {
      const { line: oldLine, start: lineStart } = oldLines[i];
      const { line: newLine } = newLines[i];
      const lineEnd = lineStart + oldLine.length;
      if (oldLine !== newLine) {
        const shorter = Math.min(oldLine.length, newLine.length);
        let before = 0;
        while (before < shorter && oldLine[before] === newLine[before]) {
          before++;
        }
        let after = 0;
        while (
          after < shorter - before &&
          oldLine[oldLine.length - 1 - after] ===
            newLine[newLine.length - 1 - after]
        ) {
          after++;
        }
        const replaced = chars.slice(lineStart + before, lineEnd - after);
        let range: { from: number; to: number };
        if (replaced.length > 0) {
          const isOneRun = replaced.every(
            ({ isText, start }, n) =>
              isText && (n === 0 || start === replaced[n - 1].end),
          );
          if (!isOneRun) return null;
          range = {
            from: replaced[0].start,
            to: replaced[replaced.length - 1].end,
          };
        } else if (before > 0) {
          const { end } = chars[lineStart + before - 1];
          range = { from: end, to: end };
        } else {
          const { start } = chars[lineStart];
          range = { from: start, to: start };
        }
        patched =
          patched.slice(0, range.from) +
          escapeHtml(newLine.slice(before, newLine.length - after)) +
          patched.slice(range.to);
      }
    }
  } else if (
    lastKept &&
    oldLines.every(({ line }, i) => line === newLines[i].line)
  ) {
    const addedFrom = lastKept.start + lastKept.line.length;
    const added = plainTextToNoteHtml(newText.slice(addedFrom));
    // Zotero wraps a note in one <div>
    const wrapperEnd = /^\s*<div\b/i.test(html)
      ? html.search(/<\/div>\s*$/i)
      : -1;
    const at = wrapperEnd >= 0 ? wrapperEnd : html.length;
    patched = html.slice(0, at) + added + html.slice(at);
  } else {
    return null;
  }

  // Blank lines between paragraphs do not survive the way through HTML
  const lines = (text: string): string => text.replace(/\n+/g, "\n");
  return lines(noteHtmlToPlainText(patched)) === lines(newText)
    ? patched
    : null;
}

/** Fields that sync in both directions and are compared one by one. */
export const SYNCED_FIELDS = [
  "title",
  "doi",
  "authors",
  "source_display_name",
  "publication_year",
  "abstract",
  "notes",
] as const;

export type SyncedField = (typeof SYNCED_FIELDS)[number];

/** Longest `notes` the server stores; the rest is cut off. */
export const MAX_NOTES_LENGTH = 8_000;

/** Trim and cut a text the way the server does when it stores it. */
function cutText(value: string | null | undefined, max: number): string {
  const trimmed = (value || "").trim();
  if (trimmed.length <= max) return trimmed;
  return Array.from(trimmed).slice(0, max).join("").trim();
}

/** The same in the Unicode form that Zotero gives every field it stores. */
function storedText(value: string | null | undefined, max: number): string {
  return cutText(value, max).normalize();
}

/**
 * The lines of a note by which two texts are compared: Zotero returns a note
 * without the blank lines and control characters that it was given.
 */
function noteLines(text: string): string[] {
  return text
    .normalize()
    .split(/\r\n?|[\n\u2028\u2029]/)
    .map((line) =>
      line
        .replace(/\s+/g, " ")
        .replace(/\p{Cc}/gu, "")
        .trim(),
    )
    .filter(Boolean);
}

/**
 * Title without the markup Zotero allows in it (`<i>`, `<sub>` ...), or "" for
 * the placeholder.
 */
export function storedTitle(title: string | null | undefined): string {
  const plain = (title || "")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(
      /<\/?[a-z][a-z0-9:-]*(\s+[\w:.-]+\s*=\s*("[^"]*"|'[^']*'))*\s*\/?>/gi,
      "",
    )
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ");
  const stored = storedText(plain, 1_000);
  return stored === UNTITLED ? "" : stored;
}

/**
 * Bring a server item, or a Zotero item mapped by `zoteroToMisciteData`, into
 * the form the server stores. Whatever is equal here is no edit: Zotero just
 * holds a richer version of it (markup, a longer note, a full date).
 */
export function comparableFields(
  item: Partial<MisciteItem>,
): Record<SyncedField, string> {
  const names = new Map<string, string>();
  for (const raw of item.authors || []) {
    const name = String(raw).replace(/\s+/g, " ").trim();
    const key = name.toLowerCase();
    if (name && !names.has(key)) names.set(key, name);
  }
  return {
    title: storedTitle(item.title),
    doi: normalizeDoi(item.doi),
    authors: Array.from(names.values()).join("\n"),
    source_display_name: storedText(item.source_display_name, 500),
    publication_year: item.publication_year
      ? String(item.publication_year)
      : "",
    abstract: storedText(item.abstract, 20_000),
    notes: noteLines(cutText(item.notes, MAX_NOTES_LENGTH)).join("\n"),
  };
}

/** Short hash (cyrb53), enough to notice that a text changed. */
export function fingerprint(text: string): string {
  if (!text) return "";
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** What `ItemSyncSnapshotEntry.serverFields` keeps of a server item. */
export function fieldFingerprints(
  item: Partial<MisciteItem>,
): Record<string, string> {
  const fields = comparableFields(item);
  return Object.fromEntries(
    SYNCED_FIELDS.map((field) => [field, fingerprint(fields[field])]),
  );
}

/** With more notes than this, there are too many orders to try. */
const MAX_NOTES_TO_ORDER = 5;

/**
 * The notes of which miscite had the text at the last sync, one or several
 * joined, in the order it had them. Zotero sorts them by their first line, so
 * an edit may have moved one since, and the user may have added others.
 */
export function findSyncedNotes<T extends Pick<NoteText, "text">>(
  notes: T[],
  lastNotes: string | undefined,
): T[] {
  const isLast = (chosen: T[]): boolean =>
    fingerprint(comparableFields({ notes: joinNotes(chosen) }).notes) ===
    lastNotes;
  const search = (chosen: T[]): T[] | undefined => {
    if (chosen.length > 0 && isLast(chosen)) return chosen;
    for (const note of notes) {
      const found = !chosen.includes(note) && search([...chosen, note]);
      if (found) return found;
    }
    return undefined;
  };
  if (!lastNotes) return [];
  const found =
    notes.length > MAX_NOTES_TO_ORDER
      ? [...notes.map((note) => [note]), notes].find(isLast)
      : search([]);
  return found ?? [];
}

/**
 * miscite has one `notes` text per item: all child notes joined by a blank
 * line. Find the Zotero notes that an edit on the website falls into and their
 * new texts ("" for a note that was taken out). The end of a long text, which
 * the server never had or cut off to make room for the edit, is kept.
 */
export function locateNoteEdit(
  noteTexts: string[],
  edited: string,
): Array<{ index: number; text: string }> {
  const joined = noteTexts.join("\n\n");
  let cutAt = cutText(joined, MAX_NOTES_LENGTH).length;
  if (cutAt < joined.length && edited.length > MAX_NOTES_LENGTH - 20) {
    const end = edited.slice(-200);
    const found = joined.lastIndexOf(end, cutAt - end.length);
    if (found >= 0) cutAt = found + end.length;
  }
  const full = edited + joined.slice(cutAt);
  const found = splitLines(full).filter(({ line }) => noteLines(line).length);
  const newLines = found.map(({ line }) => noteLines(line)[0]);
  const oldLines = noteTexts.map(noteLines);
  const all = oldLines.flat();
  const shorter = Math.min(all.length, newLines.length);
  let head = 0;
  while (head < shorter && all[head] === newLines[head]) head++;
  let tail = 0;
  while (
    tail < shorter - head &&
    all[all.length - 1 - tail] === newLines[newLines.length - 1 - tail]
  ) {
    tail++;
  }
  const growth = newLines.length - all.length;
  if (head + tail === all.length && growth === 0) return [];

  const textOf = (from: number, to: number): string =>
    from < to
      ? full.slice(
          found[from].start,
          found[to - 1].start + found[to - 1].line.length,
        )
      : "";
  const starts = oldLines.map((_, i) => oldLines.slice(0, i).flat().length);
  const isInOneNote = (start: number, i: number): boolean =>
    start <= head && all.length - tail <= start + oldLines[i].length;
  const only = starts.findIndex(isInOneNote);
  if (only >= 0) {
    const end = starts[only] + oldLines[only].length + growth;
    return [{ index: only, text: textOf(starts[only], end) }];
  }
  // Several notes were changed. If lines only moved, it is the notes that did
  if (growth === 0 && containsLines(full, all.join("\n"))) return [];
  // The first line of a note tells where it begins now. If that was changed too,
  // a note begins where it did; unless there are more lines now, or fewer: then
  // its text goes to the note before it.
  const changedEnd = newLines.length - tail;
  const changedLines = newLines.slice(0, changedEnd);
  let next = head;
  const begins = starts.map((start) => {
    let begin = changedLines.indexOf(all[start], next);
    if (start <= head) begin = start;
    else if (start >= all.length - tail) begin = start + growth;
    else if (begin < 0) begin = growth || start < next ? changedEnd : start;
    if (newLines[begin] === all[start]) next = Math.max(next, begin + 1);
    return begin;
  });
  begins.push(newLines.length);
  for (let i = starts.length - 1; i > 0; i--) {
    begins[i] = Math.min(begins[i], begins[i + 1]);
  }
  return oldLines.flatMap((lines, index) => {
    const [from, to] = begins.slice(index);
    const isSame =
      to - from === lines.length &&
      lines.every((line, i) => line === newLines[from + i]);
    return isSame ? [] : [{ index, text: textOf(from, to) }];
  });
}

/** Whether `text` has all lines of `part`, in whatever order. */
export function containsLines(text: string, part: string): boolean {
  const lines = noteLines(text);
  return noteLines(part).every((line) => {
    const found = lines.indexOf(line);
    if (found >= 0) lines.splice(found, 1);
    return found >= 0;
  });
}

/** Whether `text` is `part` with some lines twice. The last one may be cut off. */
export function repeatsLines(text: string, part: string): boolean {
  const known = noteLines(part);
  const lines = noteLines(text);
  const last = lines.pop() ?? "";
  return (
    lines.length >= known.length &&
    containsLines(text, part) &&
    lines.every((line) => known.includes(line)) &&
    known.some((line) => line.startsWith(last))
  );
}

/**
 * `edited` with the blank lines that `previous` has at the same places. Zotero
 * does not return them, and an edit there should not take them away on miscite.
 */
export function keepBlankLines(edited: string, previous: string): string {
  const blocks = previous
    .replace(/\r\n?/g, "\n")
    .split(/\n\s*\n/)
    .map(noteLines)
    .filter((lines) => lines.length > 0);
  const beforeGap = new Set(blocks.slice(0, -1).map((b) => b[b.length - 1]));
  const afterGap = new Set(blocks.slice(1).map((block) => block[0]));
  const rows = edited.split("\n");
  return rows
    .map((row, i) => {
      const [line] = noteLines(row);
      const [next] = noteLines(rows[i + 1] ?? "");
      const isGap = line && next && (beforeGap.has(line) || afterGap.has(next));
      return isGap ? `${row}\n` : row;
    })
    .join("\n");
}

// miscite / OpenAlex work_type -> Zotero itemType
const WORK_TYPE_TO_ZOTERO: Record<string, string> = {
  article: "journalArticle",
  "journal-article": "journalArticle",
  review: "journalArticle",
  editorial: "journalArticle",
  book: "book",
  monograph: "book",
  "book-chapter": "bookSection",
  "book-section": "bookSection",
  "book-part": "bookSection",
  chapter: "bookSection",
  "reference-entry": "bookSection",
  "conference-paper": "conferencePaper",
  "proceedings-article": "conferencePaper",
  "paper-conference": "conferencePaper",
  dataset: "dataset",
  dissertation: "thesis",
  thesis: "thesis",
  preprint: "preprint",
  "posted-content": "preprint",
  report: "report",
  letter: "letter",
  patent: "patent",
  webpage: "webpage",
  software: "computerProgram",
};

// Reverse mapping (first key wins per Zotero itemType)
const ZOTERO_TO_WORK_TYPE: Record<string, string> = {};
for (const [k, v] of Object.entries(WORK_TYPE_TO_ZOTERO)) {
  if (!ZOTERO_TO_WORK_TYPE[v]) {
    ZOTERO_TO_WORK_TYPE[v] = k;
  }
}

export function workTypeToZoteroType(
  workType: string | null | undefined,
): string {
  return knownZoteroType(workType) || "journalArticle";
}

/**
 * The Zotero type of a work type, or "" if there is none. What miscite has no
 * name for (a court case, a statute, an e-mail) goes there under Zotero's own.
 */
function knownZoteroType(workType: string | null | undefined): string {
  const type = (workType || "").trim();
  const mapped = WORK_TYPE_TO_ZOTERO[type.toLowerCase()];
  if (mapped || !type) return mapped || "";
  const isReference =
    !["note", "attachment", "annotation"].includes(type) &&
    Boolean(Zotero.ItemTypes.getID(type));
  return isReference ? type : "";
}

export function workTypeMatchesZoteroType(
  workType: string | null | undefined,
  zoteroItemType: string,
): boolean {
  if (!workType) return false;
  const mapped = WORK_TYPE_TO_ZOTERO[workType.trim().toLowerCase()];
  if (mapped) return mapped === zoteroItemType;
  return workType.trim().toLowerCase() === zoteroItemType.trim().toLowerCase();
}

export interface ZoteroCreator {
  creatorType?: string;
  firstName?: string;
  lastName?: string;
  name?: string;
}

/**
 * Words that no personal name contains, copied from the server (`names.py`):
 * "The" is a family name, "the" is not, and people are called Bureau or Company
 * too.
 */
const ORGANISATION_NAME = /\b(?:and|of|for|the)\b|&/;
const ORGANISATION_WORD = new RegExp(
  "\\b(?:academy|administration|agency|alliance|association|authority" +
    "|cent(?:er|re)|collaboration|collaborators|commission|committee" +
    "|consortium|corporation|council|department|dept|directorate|federation" +
    "|foundation|gmbh|government|group|initiative|in?stitut\\w*|international" +
    "|investigators|laborator\\w*|llc|ltd|minist(?:er\\w+|[eè]re|ry)|museum" +
    "|national|network|office|organi[sz]ation|program(?:me)?|project|research" +
    "|secretariat|services|society|statistics|survey|team|universi\\w+" +
    "|(?:central|development|investment|reserve|world) bank|census bureau" +
    "|european (?:parliament|union)|human rights|red cross|reserve board" +
    "|supreme court|united nations)\\b",
  "i",
);
const NAME_SUFFIX = /^(?:jr|sr|ii|iii|iv)\.?$/i;

/**
 * True for "Jr" after "Martin Luther King,", but not for the initials that Web
 * of Science writes without dots: "Smith, JR" and "Ivanov, II" (`_is_suffix`).
 */
function isSuffix(part: string, name: string): boolean {
  if (!NAME_SUFFIX.test(part)) return false;
  const isWholeName = name.includes(" ") && !/^\p{Ll}/u.test(name);
  if (part === "JR" || part === "SR") {
    const isInCapitals =
      name === name.toUpperCase() && name !== name.toLowerCase();
    return isWholeName && isInCapitals;
  }
  return isWholeName || (part !== "II" && part !== "IV");
}

/** The name of an organisation, or one that cannot be split, is all `family`. */
interface PersonName {
  family: string;
  given: string;
  suffix: string;
}

export const tidyName = (name = ""): string => name.replace(/\s+/g, " ").trim();

/**
 * Read "Robert D. Putnam", "García Márquez, Gabriel", "King, Martin Luther, Jr."
 * or "Greenpeace Nordic," the way the server does (`split_name`).
 */
export function splitName(raw: string): PersonName {
  const written = tidyName(raw);
  const name = written.replace(/^[ ,]+|[ ,]+$/g, "");
  const parts = name
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const [family = "", given = "", suffix = ""] = parts;
  // "Council, James R." is a person: one word before a comma is a family name
  const telling = family.includes(" ") ? name : parts.slice(1).join(" ");
  if (
    parts.length > 3 ||
    (parts.length === 1 && written.endsWith(",")) ||
    ORGANISATION_NAME.test(telling) ||
    ORGANISATION_WORD.test(telling)
  ) {
    return { family: name, given: "", suffix: "" };
  }
  if (parts.length === 3) {
    // BibTeX writes "King, Jr., Martin Luther"
    const isBibtex =
      isSuffix(given, family) ||
      (NAME_SUFFIX.test(given) && !NAME_SUFFIX.test(suffix));
    return isBibtex
      ? { family, given: suffix, suffix: given }
      : { family, given, suffix };
  }
  if (parts.length === 2 && !isSuffix(given, family)) {
    // Version 0.3.3 sent {Henry Louis, Jr.}{Gates} so. "Sr. Ana" is a nun.
    const [, misread, last] = given.match(/^((?:jr|iii?|iv)\.?) (.+)$/i) ?? [];
    return last
      ? { family: last, given: family, suffix: misread }
      : { family, given, suffix };
  }

  const words = family.split(" ");
  const last =
    !given && words.length > 2 && NAME_SUFFIX.test(words[words.length - 1])
      ? words.pop()!
      : given;
  const particle = words.findIndex(
    (word, i) => i > 0 && i < words.length - 1 && /^\p{Ll}\p{L}+$/u.test(word),
  );
  const start = particle > 0 ? particle : words.length - 1;
  return {
    family: words.slice(start).join(" "),
    given: words.slice(0, start).join(" "),
    suffix: last,
  };
}

/**
 * "Martin Luther King, Jr.", or "Martin Luther, Jr. King": so version 0.3.3
 * wrote {Martin Luther, Jr.}{King}, as Zotero has this name.
 */
const SUFFIX_FORM = /^([^,]+), ?((?:jr|sr|ii|iii|iv)\.?)( [^,]+)?$/i;

/** A name in that form as "Martin Luther King Jr.", and any other as it is. */
function withoutComma(name: string): string {
  const [, given, suffix, family = ""] = name.match(SUFFIX_FORM) ?? [];
  return given && (family || isSuffix(suffix, given))
    ? `${given}${family} ${suffix}`
    : name;
}

/** A name from miscite as Zotero has it. The suffix goes with the given name. */
function readName(raw: string): ZoteroCreator {
  const { family, given, suffix } = splitName(raw);
  const withSuffix = (name: string): string =>
    suffix ? `${name}, ${suffix}` : name;
  return given
    ? { firstName: withSuffix(given), lastName: family }
    : { name: withSuffix(family) };
}

/**
 * The name as miscite writes it: "Jane Smith", but "García Márquez, Gabriel",
 * "Council, James R." and "Greenpeace Nordic," where that would be misread.
 */
function creatorName(c: ZoteroCreator): string {
  const firstName = tidyName(c.firstName);
  const family = tidyName(c.lastName);
  if (!firstName || !family) {
    const name = family || tidyName(c.name) || firstName;
    return name.includes(",") || !splitName(name).given ? name : `${name},`;
  }
  const [given, suffix = ""] = firstName.split(
    /, ?(?=(?:jr|sr|ii|iii|iv)\.?$)/i,
  );
  const plain = [given, family, suffix].filter(Boolean).join(" ");
  const read = splitName(plain);
  // A family name of one word stays plain: many have {Jan van der}{Berg}
  const isClear =
    !plain.includes(",") &&
    (read.given === given || Boolean(read.given && !family.includes(" ")));
  const listed = `${family}, ${firstName}`;
  return isClear || !splitName(listed).given ? plain : listed;
}

/** A name in reading order: "Gabriel García Márquez". */
function displayName(name: string): string {
  const { family, given, suffix } = splitName(name);
  return [given, family, suffix].filter(Boolean).join(" ");
}

/**
 * A name from miscite and a creator in Zotero are the same if they share a key.
 * "Kim Lee" does not tell which word is the family name, or whether it has one,
 * so it fits every creator with this text (the keys with a line end); "Lee, Kim"
 * and "Kim Lee," do tell.
 */
const keysOfName = (name: string): string[] => [
  name,
  creatorName(readName(name)),
  `\n${withoutComma(name)}`,
];
const keysOfCreator = (own: string): string[] => [own, `\n${displayName(own)}`];

/** Whether two lists, as `comparableFields` joins them, name the same authors. */
export function isSameAuthors(onMiscite: string, inZotero: string): boolean {
  if (onMiscite === inZotero) return true;
  const names = onMiscite.split("\n").map(keysOfName);
  const own = inZotero.split("\n").map(keysOfCreator);
  return (
    names.length === own.length &&
    names.every((keys, i) => keys.some((key) => own[i].includes(key)))
  );
}

/** The main role of a Zotero item type: a patent has inventors, no authors. */
function mainCreatorType(itemType: string): string {
  const { CreatorTypes, ItemTypes } = Zotero;
  const role = CreatorTypes.getPrimaryIDForType(
    Number(ItemTypes.getID(itemType)),
  );
  return (role && CreatorTypes.getName(role)) || "author";
}

/** The creators miscite gets: the authors, or the editors if there are none. */
function syncedCreators(
  creators: ZoteroCreator[],
  itemType: string,
): { type: string; synced: ZoteroCreator[] } {
  const ofType = (type: string): ZoteroCreator[] =>
    creators.filter((c) => c.creatorType === type && creatorName(c));
  const type = mainCreatorType(itemType);
  const [authors, editors] = [ofType(type), ofType("editor")];
  return authors.length > 0 || editors.length === 0
    ? { type, synced: authors }
    : { type: "editor", synced: editors };
}

/** The form on the website cuts longer lists of authors off. */
const MAX_WEB_AUTHORS = 100;

/**
 * Put author names from the server into a Zotero creator list. The server has
 * plain names only, each of them once, so reuse the creators a name came from
 * ("van der Berg", an institution, two people called "Wei Zhang") and keep the
 * roles it does not know (editors, translators).
 */
export function mergeAuthorNames(
  existing: ZoteroCreator[],
  names: string[],
  itemType: string,
): ZoteroCreator[] {
  const { type, synced } = syncedCreators(existing, itemType);
  const known = new Map<string, ZoteroCreator[]>();
  for (const c of synced) {
    for (const key of keysOfCreator(creatorName(c))) {
      known.set(key, [...(known.get(key) ?? []), c]);
    }
  }
  const find = (name: string): ZoteroCreator[] | undefined =>
    keysOfName(name)
      .map((key) => known.get(key))
      .find(Boolean);
  const authors = new Set(
    names
      .map((name) => tidyName(name))
      .filter((name) => displayName(name))
      .flatMap(
        (name) => find(name) ?? [{ creatorType: type, ...readName(name) }],
      ),
  );
  if (names.length === MAX_WEB_AUTHORS && synced.length > MAX_WEB_AUTHORS) {
    const lastKept = Math.max(...Array.from(authors, (c) => synced.indexOf(c)));
    if (lastKept >= 0)
      synced.slice(lastKept + 1).forEach((c) => authors.add(c));
  }
  return [...authors, ...existing.filter((c) => c.creatorType !== type)];
}

/**
 * Zotero fields that miscite stores with a reference but neither shows nor
 * changes. They fill the gaps when the reference is added to Zotero again.
 */
const DETAIL_FIELDS = [
  "volume",
  "issue",
  "pages",
  "publisher",
  "ISBN",
  "ISSN",
  "url",
  "language",
  "archive",
  "archiveLocation",
  "callNumber",
  "rights",
  "series",
  "seriesNumber",
  "seriesTitle",
  "place",
  "edition",
  "number",
  "numPages",
];

/** `DETAIL_FIELDS` of a miscite item; those it lacks are left out. */
export function readDetails(
  item: Partial<MisciteItem>,
): Record<string, string> {
  const payload = item.payload || {};
  const text = (value: unknown): string =>
    typeof value === "string" || typeof value === "number"
      ? String(value).trim()
      : "";
  // From OpenAlex or an imported file, for what never came from Zotero
  const biblio = (payload.biblio || {}) as Record<string, unknown>;
  const firstPage = text(biblio.first_page);
  const lastPage = firstPage && text(biblio.last_page);
  const details: Record<string, string> = {
    volume: text(biblio.volume),
    issue: text(biblio.issue),
    pages:
      lastPage && lastPage !== firstPage
        ? `${firstPage}-${lastPage}`
        : firstPage,
  };
  for (const field of DETAIL_FIELDS) {
    details[field] = text(payload[`zotero_${field}`]) || details[field];
  }
  return Object.fromEntries(
    Object.entries(details).filter(([, value]) => value),
  );
}

/**
 * What a push carries besides the fields that are compared one by one, as one
 * fingerprint. miscite gets it whenever it changes.
 */
export function detailsFingerprint(data: Partial<MisciteItem>): string {
  const { abstract: _shown, ...payload } = data.payload || {};
  return fingerprint(JSON.stringify([data.openalex_id, payload]));
}

/** Whether miscite has the details of `data` already. */
export function hasDetails(
  item: Partial<MisciteItem>,
  data: Partial<MisciteItem>,
): boolean {
  const { abstract: _shown, ...payload } = data.payload || {};
  const text = (value: unknown): string => JSON.stringify(value ?? []);
  // An item from the website holds these under its own names only
  const implied: Record<string, unknown> = {
    zotero_item_type: workTypeToZoteroType(item.work_type),
    zotero_date: item.publication_year && String(item.publication_year),
  };
  return (
    (!data.openalex_id ||
      shortOpenAlexId(item.openalex_id) ===
        shortOpenAlexId(data.openalex_id)) &&
    Object.entries(payload).every(
      ([name, value]) =>
        value === undefined ||
        text(value) === text(item.payload?.[name] ?? implied[name]),
    )
  );
}

/**
 * Build managed Extra field lines for OpenAlex ID and citation metrics.
 */
function buildExtraLines(item: MisciteItem): string[] {
  const lines: string[] = [];
  const oaShort = shortOpenAlexId(item.openalex_id);
  if (oaShort) {
    lines.push(`OpenAlex: ${oaShort}`);
  } else if (item.openalex_id && item.openalex_id.trim()) {
    lines.push(`OpenAlex: ${item.openalex_id.trim()}`);
  }

  const dateStr = new Date().toISOString().split("T")[0];
  if (item.cited_by_count != null) {
    lines.push(
      `${item.cited_by_count} citations` + ` (OpenAlex/DOI) [${dateStr}]`,
    );
  }
  if (item.fwci != null) {
    lines.push(
      `FWCI: ${item.fwci.toFixed(2)}` + ` (OpenAlex/DOI) [${dateStr}]`,
    );
  }
  return lines;
}

/**
 * Parse OpenAlex ID, citation count, and FWCI from Zotero Extra field.
 */
export function parseExtraMetadata(extra: string): {
  openalexId: string | null;
  citedByCount: number | null;
  fwci: number | null;
  otherLines: string[];
} {
  let openalexId: string | null = null;
  let citedByCount: number | null = null;
  let fwci: number | null = null;
  const otherLines: string[] = [];

  for (const line of extra.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const oaMatch = trimmed.match(/^OpenAlex(?:\s+ID)?:\s*(.+)$/i);
    if (oaMatch) {
      const normalized = normalizeOpenAlexId(oaMatch[1]);
      if (normalized) {
        openalexId = normalized;
      }
      continue;
    }

    const citMatch = trimmed.match(/^(\d+)\s+citations\s+\(OpenAlex/i);
    if (citMatch) {
      citedByCount = parseInt(citMatch[1], 10);
      continue;
    }

    const fwciMatch = trimmed.match(/^FWCI:\s*([\d.]+)/i);
    if (fwciMatch) {
      fwci = parseFloat(fwciMatch[1]);
      continue;
    }

    otherLines.push(trimmed);
  }
  return { openalexId, citedByCount, fwci, otherLines };
}

/**
 * Convert a miscite item to Zotero item data for creation/update.
 */
export function misciteToZoteroData(
  item: MisciteItem,
): Record<string, unknown> {
  const itemType = workTypeToZoteroType(item.work_type);

  // The names as Zotero had them, with the roles that miscite does not know,
  // and the full date, of which miscite shows the year
  const { zotero_creators: known, zotero_date: fullDate } = item.payload || {};
  const creators = mergeAuthorNames(
    Array.isArray(known) ? (known as ZoteroCreator[]) : [],
    (item.authors || []).map(String),
    itemType,
  );
  const year = item.publication_year ? String(item.publication_year) : "";
  const isDateOfYear =
    typeof fullDate === "string" &&
    extractYear(fullDate) === (item.publication_year || null);

  const extraLines = buildExtraLines(item);

  const data: Record<string, unknown> = {
    itemType,
    title: item.title === UNTITLED ? "" : item.title || "",
    creators,
    DOI: normalizeDoi(item.doi),
    date: isDateOfYear ? fullDate : year,
    abstractNote: item.abstract || "",
  };

  // Map source_display_name to the Zotero 7–10 field valid for each itemType
  const venue = item.source_display_name || "";
  if (itemType === "journalArticle") {
    data.publicationTitle = venue;
  } else if (itemType === "preprint") {
    data.repository = venue;
  } else if (itemType === "bookSection") {
    data.bookTitle = venue;
  } else if (itemType === "conferencePaper") {
    data.proceedingsTitle = venue;
  } else if (itemType === "book") {
    data.publisher = venue;
  } else if (itemType === "thesis") {
    data.university = venue;
  } else if (itemType === "report") {
    data.institution = venue;
  } else if (itemType === "webpage") {
    data.websiteTitle = venue;
  }

  if (extraLines.length > 0) {
    data.extra = extraLines.join("\n");
  }

  return data;
}

export interface ZoteroToMisciteOptions {
  /**
   * True when this Zotero item had notes at the last sync. If all child notes
   * are now gone/empty, send `notes: ""` to explicitly clear
   * `LibraryItem.notes` on the server; otherwise omit `notes` so sparse Zotero
   * items never accidentally blank server-authored notes.
   */
  hadSyncedNote?: boolean;
  /**
   * Last known server work_type for this item (if any). Preserves finer
   * OpenAlex subtypes (e.g. "journal-article", "review", "editorial") when
   * Zotero's itemType is equivalent, avoiding push-churn loops.
   */
  existingWorkType?: string | null;
}

/**
 * Convert a Zotero item to miscite API fields for creation/update.
 */
export function zoteroToMisciteData(
  zoteroItem: Zotero.Item,
  options: ZoteroToMisciteOptions = {},
): Partial<MisciteItem> {
  const itemType = zoteroItem.itemTypeID
    ? Zotero.ItemTypes.getName(zoteroItem.itemTypeID)
    : "journalArticle";
  const workType =
    options.existingWorkType &&
    workTypeMatchesZoteroType(options.existingWorkType, itemType)
      ? options.existingWorkType
      : ZOTERO_TO_WORK_TYPE[itemType] || itemType;

  const creators = zoteroItem.getCreatorsJSON() as ZoteroCreator[];
  const authors = syncedCreators(creators, itemType).synced.map(creatorName);

  const doi = normalizeDoi(readField(zoteroItem, "DOI"));
  const date = readField(zoteroItem, "date");
  const abstractNote = readField(zoteroItem, "abstractNote");
  const extra = readField(zoteroItem, "extra");

  // Parse Extra metadata: extract OpenAlex ID for dedup & enrichment, and keep
  // non-metric lines for zotero_extra. cited_by_count/fwci are server-authored
  // and are never pushed back.
  const extraMeta = parseExtraMetadata(extra);

  // Build full payload preserving Zotero fields
  const payload: Record<string, unknown> = {
    zotero_item_type: itemType,
    abstract: abstractNote || undefined,
    zotero_date: date || undefined,
    zotero_extra: extraMeta.otherLines.join("\n") || undefined,
  };
  // miscite has the authors as plain names, and no other roles. An empty list
  // replaces an older one.
  const mainType = mainCreatorType(itemType);
  const isPlainAuthor = (creator: ZoteroCreator): boolean => {
    const { firstName = "", lastName, name } = readName(creatorName(creator));
    return (
      creator.creatorType === mainType &&
      (creator.firstName || "") === firstName &&
      (creator.lastName || creator.name) === (lastName || name)
    );
  };
  payload.zotero_creators = creators.every(isPlainAuthor) ? [] : creators;
  for (const field of DETAIL_FIELDS) {
    const value = readField(zoteroItem, field);
    if (value) payload[`zotero_${field}`] = value;
  }

  const notes = joinNotes(readNotes(zoteroItem));

  const result: Partial<MisciteItem> = {
    title: readField(zoteroItem, "title"),
    doi: doi || null,
    authors,
    source_display_name: readVenue(zoteroItem) || null,
    publication_year: extractYear(date),
    work_type: workType,
    abstract: abstractNote || null,
    payload,
  };
  if (extraMeta.openalexId) {
    result.openalex_id = extraMeta.openalexId;
  }
  if (notes) {
    result.notes = notes;
  } else if (options.hadSyncedNote) {
    // Explicit clear: synced note was deleted or emptied in Zotero.
    result.notes = "";
  }
  return result;
}
