import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  comparableFields,
  extractYear,
  isSameAuthors,
  locateNoteEdit,
  mergeAuthorNames,
  misciteToZoteroData,
  normalizeDoi,
  normalizeOpenAlexId,
  noteHtmlToPlainText,
  patchNoteHtml,
  plainTextToNoteHtml,
  readDetails,
  shortOpenAlexId,
  zoteroToMisciteData,
  type ZoteroCreator,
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

  it("leaves out a note whose lines are, one after the other, in another one", () => {
    const texts = ["b\nc", "a\nb\nc", "a\nc", "c d", "B"];
    const notes = texts.map((text) =>
      env.addItem({ itemType: "note", noteText: plainTextToNoteHtml(text) }),
    );
    const item = env.addItem({
      fields: { title: "Paper with notes" },
      notes: notes.map(({ id }) => id),
    });

    const data = zoteroToMisciteData(item as unknown as Zotero.Item);
    assert.equal(data.notes, texts.slice(1).join("\n\n"));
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

  it("does not give a reference the name that miscite has for no title", () => {
    const { title } = misciteToZoteroData(makeItem({ title: "Untitled" }));
    assert.equal(title, "");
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

  it("sees no edit where the server only has a simpler form of what Zotero has", () => {
    const item = env.addItem({
      fields: {
        title: "Growth of <i>E. coli</i> in H<sub>2</sub>O &amp;  salt",
        DOI: "https://doi.org/10.1/AbC",
        date: "2025-05-01",
        abstractNote: `${"x".repeat(20_001)} `,
      },
      creators: [
        { creatorType: "author", firstName: "Ada", lastName: "Lovelace" },
        { creatorType: "author", firstName: "ada", lastName: "lovelace" },
      ],
    });
    const stored = makeItem({
      title: "Growth of E. coli in H2O & salt",
      doi: "10.1/abc",
      abstract: "x".repeat(20_000),
    });
    const local = zoteroToMisciteData(item as unknown as Zotero.Item);
    assert.deepEqual(comparableFields(local), comparableFields(stored));
  });

  it("reuses name parts and keeps the roles that the server does not know", () => {
    const editor = {
      creatorType: "editor",
      firstName: "Jan",
      lastName: "van der Berg",
    };
    const translator = {
      creatorType: "translator",
      firstName: "Tom",
      lastName: "Trans",
    };
    // An edited volume: the server lists its editors as authors.
    assert.deepEqual(
      mergeAuthorNames(
        [editor, translator],
        ["Jan van der Berg", "New Name"],
        "book",
      ),
      [
        editor,
        { creatorType: "editor", firstName: "New", lastName: "Name" },
        translator,
      ],
    );
  });

  it("keeps two authors of the same name, which the server lists once", () => {
    const author = (firstName: string, lastName: string) => ({
      creatorType: "author",
      firstName,
      lastName,
    });
    const [one, other] = [author("Wei", "Zhang"), author("Wei", "Zhang")];
    const merge = (creators: ZoteroCreator[], ...names: string[]) =>
      mergeAuthorNames(creators, names, "journalArticle");
    const merged = merge([one, other], "Wei Zhang", "Ann Adams");
    assert.deepEqual(merged, [one, other, author("Ann", "Adams")]);
    assert.equal(merge(merged, "Ann Adams").length, 1);
  });

  it("keeps the authors that the form on the website cuts off", () => {
    const names = Array.from({ length: 150 }, (_, i) => `Ann No${i}`);
    const authors = mergeAuthorNames([], names, "report");
    const merge = (creators: ZoteroCreator[], edited: string[]): string[] =>
      mergeAuthorNames(creators, edited, "report").map(
        ({ firstName, lastName }) => `${firstName} ${lastName}`,
      );
    // The user has replaced two names, and the form kept 100
    const edited = ["New Name", ...names.slice(2)];
    assert.deepEqual(merge(authors, edited.slice(0, 100)), edited);
    // Here the user has removed or replaced the others
    assert.deepEqual(merge(authors, names.slice(0, 99)), names.slice(0, 99));
    const hundred = [...names.slice(0, 99), "New Name"];
    assert.deepEqual(merge(authors.slice(0, 100), hundred), hundred);
  });

  /** What miscite gets for a creator, and what Zotero gets for a name. */
  const send = (creator: ZoteroCreator): string => {
    const item = env.addItem({
      creators: [{ creatorType: "author", ...creator }],
    });
    const { authors } = zoteroToMisciteData(item as unknown as Zotero.Item);
    assert.equal(authors!.length, 1);
    return authors![0];
  };
  const read = (...names: string[]): ZoteroCreator[] =>
    mergeAuthorNames([], names, "journalArticle").map(
      ({ creatorType: _author, ...parts }) => parts,
    );

  // The cases of the server (`test_names.py`)
  const names: Array<[creator: ZoteroCreator, sent: string]> = [
    [{ firstName: "Robert D.", lastName: "Putnam" }, "Robert D. Putnam"],
    [{ firstName: "Jan", lastName: "van der Berg" }, "Jan van der Berg"],
    [
      { firstName: "Martin Luther, Jr.", lastName: "King" },
      "Martin Luther King Jr.",
    ],
    [{ name: "Plato" }, "Plato"],
    [{ name: "王伟" }, "王伟"],
    // Without the comma, the last word alone would count as the family name
    [
      { firstName: "Gabriel", lastName: "García Márquez" },
      "García Márquez, Gabriel",
    ],
    [{ firstName: "David M.", lastName: "Van Slyke" }, "Van Slyke, David M."],
    [
      { firstName: "José", lastName: "Ortega y Gasset" },
      "Ortega y Gasset, José",
    ],
    [
      { firstName: "Julian, Jr.", lastName: "Le Grand" },
      "Le Grand, Julian, Jr.",
    ],
    // Web of Science writes initials without dots
    [{ firstName: "JR", lastName: "Smith" }, "JR Smith"],
    [{ firstName: "JR", lastName: "Garcia Marquez" }, "Garcia Marquez, JR"],
    [{ firstName: "JR, Jr.", lastName: "Smith" }, "JR Smith Jr."],
    [
      { name: "Ministry of Health, Labour and Welfare" },
      "Ministry of Health, Labour and Welfare",
    ],
    [{ name: "World Bank" }, "World Bank"],
    [{ name: "UNICEF" }, "UNICEF"],
    [{ firstName: "Siauw Giap", lastName: "The" }, "Siauw Giap The"],
    [{ name: "Harvard University" }, "Harvard University"],
    // Nothing in these says that they are organisations, so the comma does
    [{ name: "Greenpeace Nordic" }, "Greenpeace Nordic,"],
    [{ name: "Pew Charitable Trusts" }, "Pew Charitable Trusts,"],
    // And these are people, although an organisation could be called so
    [{ firstName: "James R.", lastName: "Council" }, "Council, James R."],
    [
      { firstName: "Jean-Christophe", lastName: "Bureau" },
      "Jean-Christophe Bureau",
    ],
  ];
  for (const [creator, sent] of names) {
    it(`sends "${sent}", and gets the same creator back`, () => {
      assert.equal(send(creator), sent);
      assert.deepEqual(read(sent), [creator]);
    });
  }

  // As other programs, and older versions of this one, fill in the two fields
  const splitNames: Array<[firstName: string, lastName: string, sent: string]> =
    [
      ["", "Plato", "Plato"],
      ["Jan van der", "Berg", "Jan van der Berg"],
      ["Martin Luther", "King Jr.", "Martin Luther King Jr."],
      ["Martin Luther King", "Jr.", "Martin Luther King Jr."],
      ["John, PhD", "Smith", "Smith, John, PhD"],
      ["Department of", "Health", "Department of Health"],
      ["World", "Bank", "Bank, World"],
    ];
  for (const [firstName, lastName, sent] of splitNames) {
    it(`sends "${sent}" for {${firstName}}{${lastName}}, and leaves it as it is`, () => {
      assert.equal(send({ firstName, lastName }), sent);
      const creator = { creatorType: "author", firstName, lastName };
      const [merged] = mergeAuthorNames([creator], [sent], "journalArticle");
      assert.equal(merged, creator);
    });
  }

  const readings: Array<[written: string, ...creators: ZoteroCreator[]]> = [
    ["Putnam, Robert D.", { firstName: "Robert D.", lastName: "Putnam" }],
    ["  Putnam ,Robert   D. ", { firstName: "Robert D.", lastName: "Putnam" }],
    ["Putnam,, Robert,", { firstName: "Robert", lastName: "Putnam" }],
    ["Ludwig von Mises", { firstName: "Ludwig", lastName: "von Mises" }],
    [
      "King, Jr., Martin Luther",
      { firstName: "Martin Luther, Jr.", lastName: "King" },
    ],
    [
      "Martin Luther King, Jr.",
      { firstName: "Martin Luther, Jr.", lastName: "King" },
    ],
    [
      "Martin Luther, Jr. King", // From version 0.3.3
      { firstName: "Martin Luther, Jr.", lastName: "King" },
    ],
    [
      "Henry Louis, Jr. Gates",
      { firstName: "Henry Louis, Jr.", lastName: "Gates" },
    ],
    [
      "Marcus, III Van Slyke",
      { firstName: "Marcus, III", lastName: "Van Slyke" },
    ],
    ["Santos, Sr. Ana", { firstName: "Sr. Ana", lastName: "Santos" }],
    [
      "MARTIN LUTHER KING, JR",
      { firstName: "MARTIN LUTHER, JR", lastName: "KING" },
    ],
    ["John Smith, II", { firstName: "John, II", lastName: "Smith" }],
    ["Smith, II, John", { firstName: "John, II", lastName: "Smith" }],
    ["Smith, JR", { firstName: "JR", lastName: "Smith" }],
    ["SMITH, JR", { firstName: "JR", lastName: "SMITH" }],
    ["Smith, JR, Jr.", { firstName: "JR, Jr.", lastName: "Smith" }],
    ["Smith, Jr., JR", { firstName: "JR, Jr.", lastName: "Smith" }],
    ["Ivanov, II", { firstName: "II", lastName: "Ivanov" }],
    ["Garcia Marquez, SR", { firstName: "SR", lastName: "Garcia Marquez" }],
    ["van der Berg, IV", { firstName: "IV", lastName: "van der Berg" }],
    ["Smith, John, MD", { firstName: "John, MD", lastName: "Smith" }],
    ["Ivanov, Ivan", { firstName: "Ivan", lastName: "Ivanov" }],
    ["Naomasa Ii", { firstName: "Naomasa", lastName: "Ii" }],
    ["World War, II Research Group", { name: "World War, II Research Group" }],
    ["danah m. boyd", { firstName: "danah m.", lastName: "boyd" }],
    ["The, Siauw Giap", { firstName: "Siauw Giap", lastName: "The" }],
    ["Putnam,", { name: "Putnam" }],
    ["Greenpeace Nordic", { firstName: "Greenpeace", lastName: "Nordic" }],
    ["Statistics Canada", { name: "Statistics Canada" }],
    [
      "Department of Health, Education, and Welfare",
      { name: "Department of Health, Education, and Welfare" },
    ],
    ["Berlin, Department of Health", { name: "Berlin, Department of Health" }],
    ["Lima, Peru, 2019, May", { name: "Lima, Peru, 2019, May" }],
    [","],
  ];
  for (const [written, ...creators] of readings) {
    it(`reads "${written}"`, () => {
      assert.deepEqual(read(written), creators);
    });
  }

  const comparisons: Array<
    [onMiscite: string, creator: ZoteroCreator, isSame: boolean]
  > = [
    // Without a comma, miscite does not say which word is the family name
    ["Greenpeace Nordic", { name: "Greenpeace Nordic" }, true],
    [
      "Greenpeace Nordic",
      { firstName: "Greenpeace", lastName: "Nordic" },
      true,
    ],
    ["World Bank", { firstName: "World", lastName: "Bank" }, true],
    ["James R. Council", { firstName: "James R.", lastName: "Council" }, true],
    [
      "Gabriel García Márquez",
      { firstName: "Gabriel", lastName: "García Márquez" },
      true,
    ],
    [
      "Martin Luther, Jr. King",
      { firstName: "Martin Luther, Jr.", lastName: "King" },
      true,
    ],
    [
      "John Henry, Sr. Le Grand",
      { firstName: "John Henry, Sr.", lastName: "Le Grand" },
      true,
    ],
    [
      "Gabriel García Márquez, Jr.",
      { firstName: "Gabriel", lastName: "García Márquez, Jr." },
      true,
    ],
    ["Greenpeace Nordic,", { name: "Greenpeace Nordic" }, true],
    [
      "Nordic, Greenpeace",
      { firstName: "Greenpeace", lastName: "Nordic" },
      true,
    ],
    ["UNICEF,", { firstName: "", lastName: "UNICEF" }, true],
    ["Smith, John", { name: "Smith, John" }, true],
    ["Smith, JR", { firstName: "JR", lastName: "Smith" }, true],
    [
      "JR Garcia Marquez",
      { firstName: "JR", lastName: "Garcia Marquez" },
      true,
    ],
    // These have been changed on purpose
    [
      "Greenpeace Nordic,",
      { firstName: "Greenpeace", lastName: "Nordic" },
      false,
    ],
    ["Nordic, Greenpeace", { name: "Greenpeace Nordic" }, false],
    ["Smith, JR", { firstName: "Smith", lastName: "JR" }, false],
    ["James R. Council", { firstName: "James R.", lastName: "COUNCIL" }, false],
  ];
  for (const [onMiscite, creator, isSame] of comparisons) {
    it(`takes "${onMiscite}" for ${isSame ? "the same as" : "a change of"} ${JSON.stringify(creator)}`, () => {
      assert.equal(isSameAuthors(onMiscite, send(creator)), isSame);
      const own = { creatorType: "author", ...creator };
      const merged = mergeAuthorNames([own], [onMiscite], "journalArticle");
      assert.equal(merged.length, 1);
      assert.equal(merged[0] === own, isSame);
    });
  }

  const edits: Array<
    [what: string, html: string, edited: string, to: unknown]
  > = [
    [
      "a word next to characters that HTML writes differently",
      "<p>Smith &amp; Jones said: a &lt; b</p>",
      "Smith & Jones wrote: a < b",
      "<p>Smith &amp; Jones wrote: a &lt; b</p>",
    ],
    [
      "text that looks like HTML",
      "<h1>Plan</h1><p>Use it</p>",
      "Plan\nUse <b> & it",
      "<h1>Plan</h1><p>Use &lt;b&gt; &amp; it</p>",
    ],
    [
      "a word in bold print",
      "<p>The <b>main</b> point</p>",
      "The central point",
      "<p>The <b>central</b> point</p>",
    ],
    [
      "several lines at once",
      "<ul><li>One</li><li>Two <i>and</i> a half</li></ul>",
      "One!\nTwo and a quarter",
      "<ul><li>One!</li><li>Two <i>and</i> a quarter</li></ul>",
    ],
    [
      "lines added at the end",
      '<div class="zotero-note"><p><b>One</b></p></div>',
      "One\nTwo\n\nThree",
      '<div class="zotero-note"><p><b>One</b></p><p>Two</p><p>Three</p></div>',
    ],
    [
      "nothing where the edit reaches across formatting",
      "<p>The <b>main</b> point</p>",
      "The point",
      null,
    ],
    [
      "nothing where a line is gone",
      "<p>One</p><p><b>Two</b></p>",
      "One",
      null,
    ],
  ];
  for (const [what, html, edited, to] of edits) {
    it(`changes ${what} in a formatted note`, () => {
      assert.equal(patchNoteHtml(html, edited), to);
    });
  }
});

describe("locateNoteEdit", () => {
  const cases: Array<
    [what: string, before: string[], edited: string, after: string[]]
  > = [
    ["a line of one", ["a\nb", "c"], "a\nB\n\nc", ["a\nB", "c"]],
    [
      "lines of two, and adds one",
      ["a\nb\nc", "d\ne\nf"],
      "a\nB\nc\n\nd\ne\nX\nf",
      ["a\nB\nc", "d\ne\nX\nf"],
    ],
    [
      "all but the first lines, which are the same",
      ["Page 1\na", "Page 1\nb"],
      "Page 1\na2\nx\n\nPage 1\nb2",
      ["Page 1\na2\nx", "Page 1\nb2"],
    ],
    [
      "two, and takes the one between them out",
      ["one", "two", "three"],
      "x\n\nthree\ny\nz",
      ["x", "", "three\ny\nz"],
    ],
    [
      "the beginning, and nobody can tell where the second starts",
      ["a", "b", "c"],
      "x\ny\n\nb2\n\nC",
      ["x\ny\n\nb2\n\nC", "", ""],
    ],
    ["everything", ["a\nb", "c"], "new", ["new", ""]],
  ];
  for (const [what, before, edited, after] of cases) {
    it(`finds the notes when the website changes ${what}`, () => {
      const notes = [...before];
      for (const { index, text } of locateNoteEdit(before, edited)) {
        notes[index] = text;
      }
      assert.deepEqual(notes, after);
    });
  }
});

describe("readDetails", () => {
  const found = {
    biblio: { volume: "3", issue: 2, first_page: "12", last_page: "20" },
  };

  it("reads volume, issue and pages as OpenAlex names them", () => {
    assert.deepEqual(readDetails({ payload: found }), {
      volume: "3",
      issue: "2",
      pages: "12-20",
    });
    const onOnePage = { first_page: "e12", last_page: "e12" };
    assert.deepEqual(readDetails({ payload: { biblio: onOnePage } }), {
      pages: "e12",
    });
  });

  it("does not take a last page for the first one", () => {
    const biblio = { volume: "3", first_page: null, last_page: "20" };
    assert.deepEqual(readDetails({ payload: { biblio } }), { volume: "3" });
  });

  it("prefers what the reference had in Zotero", () => {
    const payload = { ...found, zotero_volume: "4", zotero_pages: "1-9" };
    assert.deepEqual(readDetails({ payload }), {
      volume: "4",
      issue: "2",
      pages: "1-9",
    });
  });
});
