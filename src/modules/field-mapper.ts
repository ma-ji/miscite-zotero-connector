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

/**
 * Convert a Zotero HTML child note to clean plain text for miscite's `notes`
 * field (preventing raw `<p>`/`<div>` markup in miscite UI, BibTeX, and RIS).
 */
export function noteHtmlToPlainText(raw: string | null | undefined): string {
  if (!raw) return "";
  let text = raw.replace(/\r\n?/g, "\n");
  // Convert explicit line breaks and block-level closing tags to newlines
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<\/(?:p|div|li|h[1-6]|blockquote|tr|pre)>/gi, "\n");
  // Remove remaining HTML tags
  text = text.replace(/<[^>]+>/g, "");
  // Decode HTML entities
  text = text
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
  // Normalize whitespace per line and collapse excessive blank lines
  text = text
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text;
}

/**
 * Convert plain-text miscite `notes` into safe Zotero child-note HTML so
 * paragraphs and line breaks render faithfully in Zotero.
 */
export function plainTextToNoteHtml(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return "";
  const escapeHtml = (s: string): string =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");

  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br/>")}</p>`);
  return paragraphs.join("");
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
  return (
    WORK_TYPE_TO_ZOTERO[(workType || "").trim().toLowerCase()] ||
    "journalArticle"
  );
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

/**
 * Parse a name string into firstName/lastName.
 * Handles "Last, First" and "First Last" formats.
 */
function parseAuthorName(name: string): {
  firstName: string;
  lastName: string;
} {
  const trimmed = name.trim();
  if (trimmed.includes(",")) {
    const [last, ...rest] = trimmed.split(",");
    return {
      firstName: rest.join(",").trim(),
      lastName: last.trim(),
    };
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length === 1) {
    return { firstName: "", lastName: parts[0] };
  }
  const lastName = parts.pop()!;
  return { firstName: parts.join(" "), lastName };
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

  const creators = (item.authors || []).map((name: string) => {
    const parsed = parseAuthorName(
      typeof name === "string" ? name : String(name),
    );
    return {
      creatorType: "author",
      firstName: parsed.firstName,
      lastName: parsed.lastName,
    };
  });

  const extraLines = buildExtraLines(item);

  const data: Record<string, unknown> = {
    itemType,
    title: item.title || "",
    creators,
    DOI: normalizeDoi(item.doi),
    date: item.publication_year ? String(item.publication_year) : "",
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
   * True when this Zotero item previously had a synced child note tracked in
   * noteKeyMap. If all child notes are now gone/empty, send `notes: ""` to
   * explicitly clear `LibraryItem.notes` on the server; otherwise omit `notes`
   * so sparse Zotero items never accidentally blank server-authored notes.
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

  // Extract authors — prefer "author" creators, fall back to "editor" for
  // edited volumes that have no author creators.
  const creators = zoteroItem.getCreatorsJSON() as Array<{
    creatorType?: string;
    firstName?: string;
    lastName?: string;
    name?: string;
  }>;
  const formatCreators = (list: typeof creators): string[] =>
    list
      .map((c) => {
        if (c.firstName && c.lastName) {
          return `${c.firstName} ${c.lastName}`;
        }
        return c.lastName || c.name || "";
      })
      .filter(Boolean);

  let authors = formatCreators(
    creators.filter((c) => c.creatorType === "author" || !c.creatorType),
  );
  if (authors.length === 0) {
    authors = formatCreators(
      creators.filter((c) => c.creatorType === "editor"),
    );
  }

  const doi = normalizeDoi(zoteroItem.getField("DOI") as string);
  const title = zoteroItem.getField("title") as string;
  const date = zoteroItem.getField("date") as string;
  const publicationYear = extractYear(date);
  const abstractNote = zoteroItem.getField("abstractNote") as string;
  const extra = (zoteroItem.getField("extra") as string) || "";

  // Source display name — try each venue field independently since
  // getField throws for fields not valid on this item type.
  let sourceDisplayName = "";
  const venueFields = [
    "publicationTitle",
    "bookTitle",
    "proceedingsTitle",
    "repository",
    "websiteTitle",
    "university",
    "institution",
    "publisher",
  ];
  for (const f of venueFields) {
    try {
      const val = zoteroItem.getField(f) as string;
      if (val) {
        sourceDisplayName = val;
        break;
      }
    } catch {
      // Field not valid for this item type
    }
  }

  // Parse Extra metadata: extract OpenAlex ID for dedup & enrichment, and keep
  // non-metric lines for zotero_extra. cited_by_count/fwci are server-authored
  // and are never pushed back.
  const extraMeta = parseExtraMetadata(extra);

  // Build full payload preserving Zotero fields
  const payload: Record<string, unknown> = {
    zotero_item_type: itemType,
    abstract: abstractNote || undefined,
    zotero_extra: extraMeta.otherLines.join("\n") || undefined,
  };

  // Add additional Zotero-specific fields to payload
  const zoteroFields = [
    "volume",
    "issue",
    "pages",
    "ISBN",
    "ISSN",
    "url",
    "language",
    "archive",
    "archiveLocation",
    "callNumber",
    "rights",
    "series",
    "seriesTitle",
    "place",
    "edition",
    "numPages",
  ];
  for (const field of zoteroFields) {
    try {
      const val = zoteroItem.getField(field) as string;
      if (val) {
        payload[`zotero_${field}`] = val;
      }
    } catch {
      // Field may not exist for this item type
    }
  }

  // Read non-deleted child notes and convert Zotero HTML to clean plain text.
  const noteTexts: string[] = [];
  if (typeof zoteroItem.getNotes === "function") {
    for (const noteId of zoteroItem.getNotes()) {
      const noteItem = Zotero.Items.get(noteId);
      if (!noteItem || noteItem.deleted) continue;
      const rawHtml =
        typeof noteItem.getNote === "function" ? noteItem.getNote() || "" : "";
      const plain = noteHtmlToPlainText(rawHtml);
      if (plain) {
        noteTexts.push(plain);
      }
    }
  }

  const result: Partial<MisciteItem> = {
    title: title || "Untitled",
    doi: doi || null,
    authors,
    source_display_name: sourceDisplayName || null,
    publication_year: publicationYear,
    work_type: workType,
    abstract: abstractNote || null,
    payload,
  };
  if (extraMeta.openalexId) {
    result.openalex_id = extraMeta.openalexId;
  }
  if (noteTexts.length > 0) {
    result.notes = noteTexts.join("\n\n");
  } else if (options.hadSyncedNote) {
    // Explicit clear: synced note was deleted or emptied in Zotero.
    result.notes = "";
  }
  return result;
}
