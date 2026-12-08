import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  extractYear,
  misciteToZoteroData,
  normalizeDoi,
  normalizeOpenAlexId,
  noteHtmlToPlainText,
  plainTextToNoteHtml,
  shortOpenAlexId,
  zoteroToMisciteData,
} from "../src/modules/field-mapper";
import type { MisciteItem } from "../src/modules/miscite-api";
import { MockZoteroEnv } from "./helpers/zotero-mock";

function makeItem(overrides: Partial<MisciteItem> = {}): MisciteItem {
  return {
    id: 1,
    openalex_id: null,
    doi: null,
    title: "Test Work",
    authors: ["Ada Lovelace"],
    source_display_name: null,
    publication_year: 2025,
    work_type: "article",
    notes: null,
    abstract: null,
    cited_by_count: null,
    fwci: null,
    payload: {},
    collection_ids: [],
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("field-mapper notes, dates, venues, OpenAlex ID, DOI, and work_type", () => {
  let env: MockZoteroEnv;

  beforeEach(() => {
    env = new MockZoteroEnv();
    env.installGlobals();
  });

  it("omits `notes` instead of sending null when the Zotero item has no child notes and had no synced note", () => {
    const item = env.addItem({
      fields: {
        title: "Paper without notes",
        DOI: "10.1234/no-notes",
        date: "2025",
      },
      creators: [
        { creatorType: "author", firstName: "Ada", lastName: "Lovelace" },
      ],
    });

    const data = zoteroToMisciteData(item as unknown as Zotero.Item);
    assert.equal(data.title, "Paper without notes");
    assert.equal("notes" in data, false);
  });

  it("sends explicit `notes: ''` when hadSyncedNote is true and all child notes were removed or emptied", () => {
    const deletedNote = env.addItem({
      itemType: "note",
      deleted: true,
      noteText: "<p>Previously synced</p>",
    });
    const item = env.addItem({
      fields: { title: "Paper with cleared note" },
      notes: [deletedNote.id],
    });

    const data = zoteroToMisciteData(item as unknown as Zotero.Item, {
      hadSyncedNote: true,
    });
    assert.equal(data.notes, "");
  });

  it("omits `notes` when child notes are deleted or whitespace-only and hadSyncedNote is false", () => {
    const deletedNote = env.addItem({
      itemType: "note",
      deleted: true,
      noteText: "Deleted note content",
    });
    const blankNote = env.addItem({
      itemType: "note",
      deleted: false,
      noteText: "<p>   <br/>  </p>",
    });
    const item = env.addItem({
      fields: { title: "Paper with ignored notes" },
      notes: [deletedNote.id, blankNote.id],
    });

    const data = zoteroToMisciteData(item as unknown as Zotero.Item);
    assert.equal("notes" in data, false);
  });

  it("converts Zotero HTML child notes cleanly to plain text and round-trips plainTextToNoteHtml", () => {
    const note1 = env.addItem({
      itemType: "note",
      noteText:
        '<div data-schema-version="9"><p>First note &amp; <b>bold</b></p><p>Line 2<br/>Line 3 &lt;x&gt;</p></div>',
    });
    const deletedNote = env.addItem({
      itemType: "note",
      deleted: true,
      noteText: "<p>Should not appear</p>",
    });
    const note2 = env.addItem({
      itemType: "note",
      noteText: "  Second note  ",
    });
    const item = env.addItem({
      fields: { title: "Paper with notes" },
      notes: [note1.id, deletedNote.id, note2.id],
    });

    const data = zoteroToMisciteData(item as unknown as Zotero.Item);
    assert.equal(
      data.notes,
      "First note & bold\nLine 2\nLine 3 <x>\n\nSecond note",
    );

    const html = plainTextToNoteHtml("Para 1\nLine 2 & <test>\n\nPara 2");
    assert.equal(
      html,
      "<p>Para 1<br/>Line 2 &amp; &lt;test&gt;</p><p>Para 2</p>",
    );
    assert.equal(noteHtmlToPlainText(html), "Para 1\nLine 2 & <test>\nPara 2");
  });

  it("extracts 4-digit publication years safely from free-form Zotero dates", () => {
    assert.equal(extractYear("2024"), 2024);
    assert.equal(extractYear("2024-05-15"), 2024);
    assert.equal(extractYear("May 2024"), 2024);
    assert.equal(extractYear("05/2024"), 2024);
    assert.equal(extractYear("15 March 2023"), 2023);
    assert.equal(extractYear("Spring 1998"), 1998);
    assert.equal(extractYear("n.d."), null);
    assert.equal(extractYear(""), null);

    const item = env.addItem({
      fields: { title: "Date Test", date: "05/2024" },
    });
    const pushed = zoteroToMisciteData(item as unknown as Zotero.Item);
    assert.equal(pushed.publication_year, 2024);
  });

  it("maps bookSection -> bookTitle and preprint -> repository in both directions", () => {
    const chapter = misciteToZoteroData(
      makeItem({
        work_type: "book-chapter",
        source_display_name: "Handbook of Citation Analysis",
      }),
    );
    assert.equal(chapter.itemType, "bookSection");
    assert.equal(chapter.bookTitle, "Handbook of Citation Analysis");
    assert.equal(chapter.proceedingsTitle, undefined);

    const preprint = misciteToZoteroData(
      makeItem({
        work_type: "posted-content",
        source_display_name: "arXiv",
      }),
    );
    assert.equal(preprint.itemType, "preprint");
    assert.equal(preprint.repository, "arXiv");
    assert.equal(preprint.publicationTitle, undefined);

    const zChapter = env.addItem({
      itemType: "bookSection",
      fields: { title: "Ch 1", bookTitle: "Big Book" },
    });
    assert.equal(
      zoteroToMisciteData(zChapter as unknown as Zotero.Item)
        .source_display_name,
      "Big Book",
    );

    const zPreprint = env.addItem({
      itemType: "preprint",
      fields: { title: "Pre 1", repository: "bioRxiv" },
    });
    assert.equal(
      zoteroToMisciteData(zPreprint as unknown as Zotero.Item)
        .source_display_name,
      "bioRxiv",
    );
  });

  it("normalizes DOIs to lowercase and round-trips OpenAlex ID in Extra while preserving user lines", () => {
    assert.equal(
      normalizeDoi("https://dx.doi.org/10.1093/mind/LIX.236.433"),
      "10.1093/mind/lix.236.433",
    );
    assert.equal(normalizeDoi("doi: 10.1000/ABC"), "10.1000/abc");
    assert.equal(
      shortOpenAlexId("https://openalex.org/w2741809807"),
      "W2741809807",
    );
    assert.equal(
      normalizeOpenAlexId("w2741809807"),
      "https://openalex.org/W2741809807",
    );

    const zData = misciteToZoteroData(
      makeItem({
        openalex_id: "https://openalex.org/W2741809807",
        cited_by_count: 15,
        fwci: 2.5,
      }),
    );
    assert.ok(String(zData.extra).includes("OpenAlex: W2741809807"));

    const zItem = env.addItem({
      fields: {
        title: "OA Paper",
        extra:
          "OpenAlex: W2741809807\n15 citations (OpenAlex/DOI) [2026-06-01]\nCustom: keep me",
      },
    });
    const pushed = zoteroToMisciteData(zItem as unknown as Zotero.Item);
    assert.equal(pushed.openalex_id, "https://openalex.org/W2741809807");
    assert.equal(pushed.payload?.zotero_extra, "Custom: keep me");
  });

  it("preserves canonical OpenAlex work_type subtype when Zotero itemType is equivalent", () => {
    const zItem = env.addItem({
      itemType: "journalArticle",
      fields: { title: "Review Paper" },
    });
    const pushed = zoteroToMisciteData(zItem as unknown as Zotero.Item, {
      existingWorkType: "journal-article",
    });
    assert.equal(pushed.work_type, "journal-article");

    const pushedReview = zoteroToMisciteData(zItem as unknown as Zotero.Item, {
      existingWorkType: "review",
    });
    assert.equal(pushedReview.work_type, "review");
  });
});
