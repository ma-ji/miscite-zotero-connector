/**
 * One person with two computers and the website. Each test plays a story, lets
 * everything sync until nothing is left to do, and looks at all three.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { MisciteItem } from "../src/modules/miscite-api";
import { READLIST_ID, UNFILED_ID, httpError } from "./helpers/fake-server";
import { TwoComputers } from "./helpers/two-computers";
import { formatSqlUtc, type MockZoteroItem } from "./helpers/zotero-mock";

const start = (zoteroSync: "Zotero Sync" | "no Zotero Sync") =>
  new TwoComputers(zoteroSync === "Zotero Sync").start();
const PAPER = "Voters and rivers";
const mora = [{ creatorType: "author", firstName: "Ana", lastName: "Mora" }];
/** The same reference as the website has it. */
const onWebsite = (
  fields: Partial<MisciteItem> = {},
): Partial<MisciteItem> => ({
  title: PAPER,
  authors: ["Mora, Ana"],
  publication_year: 2019,
  collection_ids: [READLIST_ID],
  ...fields,
});

beforeEach(() => {
  mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-06-01T10:00:00Z"),
  });
});
afterEach(() => mock.timers.reset());

describe("Two computers without Zotero Sync", () => {
  it("keeps one reference when the user corrects it on the first computer", async () => {
    const corrections: Array<Record<string, string>> = [
      { title: "Voters and their rivers" },
      { date: "2020" },
      { volume: "12", pages: "33-44" },
      { DOI: "10.1000/right" },
    ];
    for (const correction of corrections) {
      const pair = await start("no Zotero Sync");
      const { a, b, server } = pair;
      const title = correction.title ?? PAPER;
      await a.addReference(PAPER, { creators: mora, DOI: "10.1000/wrong" });
      await a.syncMiscite();
      await b.syncMiscite();

      await a.edit(PAPER, correction);
      await pair.settle();

      pair.everywhere((library) => library.titles(), [title]);
      const { doi, publication_year: year } = server.byTitle(title)!;
      const expected = [correction.DOI ?? "10.1000/wrong", correction.date];
      assert.deepEqual(
        [doi, String(year)],
        [expected[0], expected[1] ?? "2019"],
      );
      assert.equal(b.item(title).getField("DOI"), doi);
    }
  });

  it("replaces a note that the user changes on one computer", async () => {
    const pair = await start("no Zotero Sync");
    const { a, b } = pair;
    await a.addReference(PAPER, { creators: mora });
    await a.addNote(PAPER, "<p>first</p>");
    await a.syncMiscite();
    await b.syncMiscite();

    await a.editNote(PAPER, "first", "second");
    await pair.settle();
    pair.everywhere((library) => library.notes(PAPER), ["second"]);

    await b.editNote(PAPER, "second", "third");
    await pair.settle();
    pair.everywhere((library) => library.notes(PAPER), ["third"]);
  });

  it("brings together what the user edits on both before either syncs", async () => {
    const pair = await start("no Zotero Sync");
    const { a, b } = pair;
    await a.addReference(PAPER, { creators: mora });
    await a.syncMiscite();
    await b.syncMiscite();

    await a.edit(PAPER, { publicationTitle: "River Studies" });
    await b.edit(PAPER, { abstractNote: "On rivers." });
    await pair.settle();

    const both: [string, string] = ["On rivers.", "River Studies"];
    pair.everywhere((library) => library.fields(PAPER), both);
  });

  it("does not send an old volume back with another edit", async () => {
    const pair = await start("no Zotero Sync");
    const { a, b, server } = pair;
    await a.addReference(PAPER, { creators: mora, volume: "11" });
    await a.syncMiscite();
    await b.syncMiscite();

    await a.edit(PAPER, { volume: "12" });
    await a.syncMiscite();
    await b.edit(PAPER, { abstractNote: "On rivers." });
    await pair.settle();

    assert.equal(server.byTitle(PAPER)!.payload.zotero_volume, "12");
    assert.equal(server.byTitle(PAPER)!.abstract, "On rivers.");
  });

  it("makes one of a reference that the user adds on both computers", async () => {
    const pair = await start("no Zotero Sync");
    const { a, b } = pair;
    await a.addReference(PAPER, { creators: mora, abstractNote: "On rivers." });
    await b.addReference(PAPER, { creators: mora, publicationTitle: "Rivers" });
    await a.addNote(PAPER, "<p>first</p>");
    await b.addNote(PAPER, "<p>second</p>");
    await pair.settle();

    pair.everywhere((library) => library.titles(), [PAPER]);
    pair.everywhere(
      (library) => library.fields(PAPER),
      ["On rivers.", "Rivers"],
    );
    pair.everywhere(
      (library) => library.notes(PAPER).sort(),
      ["first", "second"],
    );
  });

  it("keeps what the user has corrected on the first computer when the second comes with old copies", async () => {
    const pair = await start("no Zotero Sync");
    const { a, b } = pair;
    const old = "Voters and rivrs";
    const fields = { publicationTitle: "J Politcs", abstractNote: "Old." };
    for (const computer of [b, a]) {
      await computer.addReference(old, { creators: mora, ...fields });
    }
    await a.syncMiscite();
    await a.edit(old, { title: PAPER });
    await a.syncMiscite();
    await a.edit(PAPER, { publicationTitle: "Rivers", abstractNote: "New." });
    await a.syncMiscite();

    await pair.settle();
    pair.everywhere((library) => library.titles(), [PAPER]);
    pair.everywhere((library) => library.fields(PAPER), ["New.", "Rivers"]);
  });

  const copy = { DOI: "10.1000/paper", publicationTitle: "J Politcs" };
  for (const isNewerFirst of [true, false]) {
    const order = isNewerFirst ? "first" : "last";
    for (const hasOneKey of [false, true]) {
      it(`goes by the copy that the user edited last when it is sent ${order}${hasOneKey ? ", also in a copied data folder" : ""}`, async () => {
        const pair = await start("no Zotero Sync");
        const { a, b } = pair;
        for (const computer of [a, b]) await computer.addReference(PAPER, copy);
        if (hasOneKey) b.item(PAPER).key = a.item(PAPER).key;
        await b.edit(PAPER, { publicationTitle: "Voters" });
        await a.edit(PAPER, { publicationTitle: "Rivers", volume: "12" });
        for (const computer of isNewerFirst ? [a, b] : [b, a]) {
          await computer.syncMiscite();
        }
        await pair.settle();
        pair.everywhere((library) => library.titles(), [PAPER]);
        pair.everywhere((library) => library.fields(PAPER), ["", "Rivers"]);
        // The website does not show it, so it comes only with the first link
        const volume = isNewerFirst ? "12" : "";
        assert.equal(b.item(PAPER).getField("volume"), volume);
      });
    }

    it(`keeps what the user has edited when another copy was only saved later, and is sent ${order}`, async () => {
      const pair = await start("no Zotero Sync");
      const { a, b } = pair;
      await a.addReference(PAPER, copy);
      await a.edit(PAPER, { publicationTitle: "Rivers" });
      await b.addReference(PAPER, copy);
      mock.timers.tick(20_000); // for a tag, still in the browser
      b.item(PAPER).dateModified = formatSqlUtc(new Date());
      for (const computer of isNewerFirst ? [b, a] : [a, b]) {
        await computer.syncMiscite();
      }
      await pair.settle();
      pair.everywhere((library) => library.fields(PAPER), ["", "Rivers"]);
    });
  }

  const DAY = 86_400_000;
  for (const lead of [2 * DAY, -2 * DAY]) {
    for (const isWrongLast of [true, false]) {
      it(`goes by the copy that the user edited last when the computer with the ${isWrongLast ? "newer" : "older"} one has a clock two days ${lead > 0 ? "fast" : "slow"}`, async () => {
        const pair = await start("no Zotero Sync");
        const { a, b, server } = pair;
        /** A day later on this computer. The clock of the first one is wrong. */
        const goTo = (computer: typeof a): void => {
          const now = server.clock() + DAY;
          const ahead = computer === a ? lead : 0;
          mock.timers.setTime(now + ahead);
          server.clock = () => Date.now() - ahead;
        };
        const [older, newer] = isWrongLast ? [b, a] : [a, b];
        for (const computer of [older, newer]) {
          goTo(computer);
          await computer.addReference(PAPER, copy);
        }
        goTo(older);
        await older.edit(PAPER, { publicationTitle: "Voters" });
        goTo(newer);
        await newer.edit(PAPER, { publicationTitle: "Rivers" });
        for (const computer of [older, newer, older]) {
          goTo(computer);
          await computer.syncMiscite();
        }
        pair.everywhere((library) => library.fields(PAPER), ["", "Rivers"]);
      });
    }
  }

  it("goes by the time of an edit, not of the sync that sends it", async () => {
    const pair = await start("no Zotero Sync");
    const { a, b } = pair;
    await a.addReference(PAPER, copy);
    await pair.settle();
    await a.edit(PAPER, { publicationTitle: "Voters" });
    await b.edit(PAPER, { publicationTitle: "Rivers" });
    await a.syncMiscite();
    await pair.settle();
    pair.everywhere((library) => library.fields(PAPER), ["", "Rivers"]);
  });

  it("goes by the later edit also in the first minute of a reference", async () => {
    const pair = await start("no Zotero Sync");
    const { a, server } = pair;
    await a.addReference(PAPER, copy);
    await pair.settle();
    a.item(PAPER).dateAdded = formatSqlUtc(new Date());
    mock.timers.tick(10_000);
    server.edit(server.byTitle(PAPER)!.id, { source_display_name: "Voters" });
    mock.timers.tick(10_000);
    a.item(PAPER).setField("publicationTitle", "Rivers");
    await a.item(PAPER).saveTx();
    await pair.settle();
    pair.everywhere((library) => library.fields(PAPER), ["", "Rivers"]);
  });

  it("has all references of the website, also when a copied data folder has another one with that key", async () => {
    const pair = await start("no Zotero Sync");
    const { a, b, server } = pair;
    for (const computer of [a, b]) await computer.addReference(PAPER, copy);
    b.item(PAPER).key = a.item(PAPER).key;
    await a.edit(PAPER, { DOI: "10.1000/other" });
    server.addItem(onWebsite({ doi: copy.DOI }));
    await pair.settle();
    pair.everywhere((library) => library.titles(), [PAPER, PAPER]);
  });

  it("keeps a new website reference that both computers link at the same time", async () => {
    const pair = await start("no Zotero Sync");
    const { a, b, server } = pair;
    const { id } = server.addItem(onWebsite());
    // The other computer is a moment faster
    server.failure = (call) => {
      if (call.startsWith("updateItem")) {
        server.items.get(id)!.zotero_item_key ??= "THEOTHER";
      }
      return undefined;
    };
    await a.syncMiscite();
    assert.deepEqual(a.titles(), [PAPER]);
    server.failure = () => undefined;

    await a.edit(PAPER, { abstractNote: "On rivers." });
    await b.syncMiscite();
    await b.edit(PAPER, { publicationTitle: "Rivers" });
    await pair.settle();
    pair.everywhere((library) => library.titles(), [PAPER]);
    pair.everywhere(
      (library) => library.fields(PAPER),
      ["On rivers.", "Rivers"],
    );
  });

  it("takes the edit of a reference that the other computer has taken back out of the Trash", async () => {
    const pair = await start("no Zotero Sync");
    const { a, b } = pair;
    await a.addReference(PAPER, { abstractNote: "On rivers." });
    await a.syncMiscite();
    await b.syncMiscite();
    await pair.deleteOnWebsite(PAPER);
    await a.syncMiscite();
    await a.restore(PAPER);
    await a.edit(PAPER, { abstractNote: "On voters.", publicationTitle: "" });
    await pair.settle();

    pair.everywhere((library) => library.titles(), [PAPER]);
    pair.everywhere((library) => library.fields(PAPER), ["On voters.", ""]);
  });

  it("leaves the key of a reference alone, whichever computer sends something", async () => {
    const pair = await start("no Zotero Sync");
    const { a, b, server } = pair;
    await a.addReference(PAPER);
    await a.syncMiscite();
    await b.syncMiscite();
    const { zotero_item_key: key } = server.byTitle(PAPER)!;

    server.calls.length = 0;
    let year = 2020;
    for (const computer of [a, a, b, a]) {
      await computer.edit(PAPER, { date: String(++year) });
      await computer.syncMiscite();
      await computer.addPdf(PAPER, String(year));
      await computer.syncMiscite();
    }
    const item = server.byTitle(PAPER)!;
    assert.deepEqual(
      [item.publication_year, item.zotero_item_key],
      [2024, key],
    );
    // One for each edit, and one for the first computer to learn the key
    const sent = server.calls.filter((call) => call.startsWith("updateItem"));
    assert.equal(sent.length, 5);
  });

  it("passes the new name of a folder on from either computer", async () => {
    const pair = await start("no Zotero Sync");
    const { a, b } = pair;
    await a.addFolder("Methods");
    await a.addReference(PAPER, { folder: "Methods" });
    await pair.settle();

    await b.renameFolder("Methods", "Tools");
    await pair.settle();
    pair.everywhere((library) => library.folderPaths(), ["Tools"]);

    await a.renameFolder("Tools", "Skills");
    await pair.settle();
    pair.everywhere((library) => library.folderPaths(), ["Skills"]);
    pair.everywhere((library) => library.folders(PAPER), ["Skills"]);
  });
});

describe("Two computers with Zotero Sync", () => {
  it("takes a changed website note over once, whichever computer is first", async () => {
    const pair = await start("Zotero Sync");
    const { a, b, server } = pair;
    server.addItem(onWebsite({ notes: "first" }));
    await pair.settle();

    for (const [computer, note] of [
      [b, "second"],
      [a, "third"],
    ] as const) {
      pair.editOnWebsite(PAPER, { notes: note });
      await computer.syncMiscite();
      await pair.settle();
      pair.everywhere((library) => library.notes(PAPER), [note]);
    }
  });

  // One computer has "first" and "second" as two notes, the other one as one
  const noteEdits = [
    {
      what: "changes one of them",
      second: "<p>second</p>",
      notes: "first\n\nthird",
      onWebsite: ["first", "third"],
      inZotero: ["first", "first", "third"],
    },
    {
      what: "changes one that has a format in Zotero",
      second: "<p><strong>second</strong></p>",
      notes: "first\n\nthird",
      onWebsite: ["first", "second", "third"],
      inZotero: ["first", "first", "second", "second", "third"],
    },
    {
      what: "removes them",
      second: "<p>second</p>",
      notes: null,
      onWebsite: [],
      inZotero: [],
    },
  ];
  for (const { what, second, notes, onWebsite, inZotero } of noteEdits) {
    it(`does not repeat notes that the other computer has taken as one, also when the website ${what}`, async () => {
      const { pair, a, b, server } = await linkedOnFirst();
      await pair.settle();
      pair.editOnWebsite(PAPER, { notes: "first" });
      await a.addNote(PAPER, second);
      await a.syncMiscite();
      await b.syncMiscite();
      await pair.settle();
      assert.deepEqual(pair.website.notes(PAPER).sort(), ["first", "second"]);
      for (const computer of [a, b]) {
        const lines = ["first", "first", "second", "second"];
        assert.deepEqual(computer.notes(PAPER).sort(), lines);
      }

      server.calls.length = 0;
      await pair.settle();
      assert.deepEqual(
        server.calls.filter((call) => call.startsWith("updateItem")),
        [],
      );

      pair.editOnWebsite(PAPER, { notes });
      await pair.settle();
      assert.deepEqual(pair.website.notes(PAPER).sort(), onWebsite);
      for (const computer of [a, b]) {
        assert.deepEqual(computer.notes(PAPER).sort(), inZotero);
      }
    });
  }

  it("keeps the one note that the user makes of two, whichever it is", async () => {
    for (const [kept, other] of [
      ["first", "second"],
      ["second", "first"],
    ]) {
      const pair = await start("Zotero Sync");
      const { a, b } = pair;
      await a.addReference(PAPER);
      await a.addNote(PAPER, "<p>first</p>");
      await a.addNote(PAPER, "<p>second</p>");
      await pair.settle();

      await a.trashNote(PAPER, other);
      await a.editNote(PAPER, kept, "both");
      await a.syncMiscite();
      await b.syncMiscite();
      await pair.settle();
      pair.everywhere((library) => library.notes(PAPER), ["both"]);
    }
  });

  it("leaves a website note with blank lines alone", async () => {
    const pair = await start("Zotero Sync");
    const { a, b, server } = pair;
    const notes = "first\n\nsecond\n\n\nthird";
    server.addItem(onWebsite({ notes }));
    await pair.settle();
    await a.edit(PAPER, { abstractNote: "On rivers." });
    await pair.settle();
    await b.edit(PAPER, { publicationTitle: "River Studies" });
    await pair.settle();

    assert.equal(server.byTitle(PAPER)!.notes, notes);
    pair.everywhere(
      (library) => library.notes(PAPER),
      ["first", "second", "third"],
    );
  });

  it("files a reference in a website folder that Zotero Sync has yet to bring", async () => {
    const pair = await start("Zotero Sync");
    const { a, b, server } = pair;
    const { id } = server.addCollection({ name: "Methods" });
    await a.syncMiscite();
    server.addItem(onWebsite({ collection_ids: [id] }));
    await b.syncMiscite();
    await b.syncZotero();
    await pair.settle();

    pair.everywhere((library) => library.folders(PAPER), ["Methods"]);
  });

  it("keeps an edit made on the second computer before miscite has the reference", async () => {
    const pair = await start("Zotero Sync");
    const { a, b } = pair;
    await a.addReference(PAPER, {
      creators: mora,
      publicationTitle: "Rivvers",
    });
    await a.syncZotero();
    await b.syncZotero();
    await b.edit(PAPER, { publicationTitle: "Rivers" });
    await a.syncMiscite();
    await b.syncMiscite();
    await pair.settle();

    pair.everywhere((library) => library.fields(PAPER), ["", "Rivers"]);
  });

  it("sends an edit that Zotero Sync has merged with a newer one", async () => {
    const pair = await start("Zotero Sync");
    const { a, b } = pair;
    await a.addReference(PAPER);
    await a.syncZotero();
    await b.syncZotero();
    await b.edit(PAPER, { publicationTitle: "Rivers" });
    await a.edit(PAPER, { abstractNote: "On rivers." });
    await a.syncMiscite();
    await pair.settle();

    pair.everywhere(
      (library) => library.fields(PAPER),
      ["On rivers.", "Rivers"],
    );
  });

  for (const isEdited of [false, true]) {
    const then = isEdited ? ", unless the user goes on with it here" : "";
    it(`does not bring back what the website deleted after the other computer had sent it${then}`, async () => {
      const pair = await start("Zotero Sync");
      const { a, b } = pair;
      await a.addReference(PAPER);
      await a.syncZotero();
      await b.syncZotero();
      await b.syncMiscite();
      await pair.deleteOnWebsite(PAPER);
      if (isEdited) await a.edit(PAPER, { abstractNote: "On rivers." });
      await a.syncMiscite();
      await pair.settle();

      pair.everywhere((library) => library.titles(), isEdited ? [PAPER] : []);
    });
  }

  /** Linked on the first computer; the second has it from Zotero Sync only. */
  const linkedOnFirst = async () => {
    const pair = await start("Zotero Sync");
    const { a, b, server } = pair;
    await a.addFolder("Methods");
    await a.addReference(PAPER, { publicationTitle: "Rivvers" });
    await a.syncMiscite();
    await a.syncZotero();
    await b.syncZotero();
    const { id } = server.byTitle(PAPER)!;
    return { pair, a, b, server, id };
  };

  it("does not overwrite a website edit with what Zotero Sync brought before", async () => {
    const { pair, b } = await linkedOnFirst();
    pair.editOnWebsite(PAPER, { source_display_name: "Rivers" });
    await b.edit(PAPER, { abstractNote: "On rivers." });
    await b.syncMiscite();
    await pair.settle();

    pair.everywhere(
      (library) => library.fields(PAPER),
      ["On rivers.", "Rivers"],
    );
  });

  it("does not fetch a website PDF that the other computer has fetched", async () => {
    const { pair, a, b, server, id } = await linkedOnFirst();
    server.addFile(id, "paper.pdf", "paper");
    await a.syncMiscite();
    await b.syncMiscite();
    await pair.settle();

    pair.everywhere((library) => library.pdfs(PAPER), ["paper"]);
  });

  it("does not undo the new name of a folder that it meets for the first time", async () => {
    const { pair, b, server } = await linkedOnFirst();
    const folders = Array.from(server.collections.values());
    server.renameFolder(folders.find((f) => f.name === "Methods")!.id, "Tools");
    await b.syncMiscite();
    assert.deepEqual(pair.website.folderPaths(), ["Tools"]);
    await pair.settle();
    pair.everywhere((library) => library.folderPaths(), ["Tools"]);
  });

  it("does not undo the new name of a folder that Zotero Sync has brought", async () => {
    const { pair, a, b, server } = await linkedOnFirst();
    const folders = Array.from(server.collections.values());
    server.renameFolder(folders.find((f) => f.name === "Methods")!.id, "Tools");
    await a.syncMiscite();
    await a.renameFolder("Tools", "Skills");
    await a.syncZotero();
    await b.syncZotero();
    await b.syncMiscite();
    await b.syncZotero();
    await pair.settle();

    pair.everywhere((library) => library.folderPaths(), ["Skills"]);
  });

  it("does not send a folder again that the website deleted before this computer had sent it", async () => {
    const { pair, a, b, server } = await linkedOnFirst();
    await a.addFolder("Topic");
    await a.renameFolder("Topic", "Trust");
    await a.move(PAPER, "Readlist", "Trust");
    await a.syncZotero();
    await b.syncZotero();
    await b.syncMiscite();
    const folders = Array.from(server.collections.values());
    mock.timers.tick(60_000);
    const { id } = folders.find((f) => f.name === "Trust")!;
    await server.api().deleteCollection(id);
    await pair.settle();

    pair.everywhere((library) => library.folderPaths(), ["Methods"]);
    pair.everywhere((library) => library.folders(PAPER), ["Unfiled"]);
  });

  it("leaves a reference in both libraries that was taken out, if Zotero Sync is late", async () => {
    const { pair, a, b } = await linkedOnFirst();
    await pair.settle();
    await a.takeOut(PAPER, "Readlist");
    await a.syncMiscite();
    await b.syncZotero();
    await b.syncMiscite();
    await pair.settle();

    assert.deepEqual(pair.website.titles(), []);
    for (const computer of [a, b]) {
      assert.deepEqual(computer.folders(PAPER), []);
    }
  });

  it("does not trash what the user has taken out of the Trash on the other computer", async () => {
    const { pair, a, b } = await linkedOnFirst();
    await a.trash(PAPER);
    await a.syncMiscite();
    await a.restore(PAPER);
    await b.syncZotero();
    await b.syncMiscite();
    await b.syncZotero();
    await pair.settle();

    pair.everywhere((library) => library.titles(), [PAPER]);
  });

  it("keeps an edit of a reference that the other computer has deleted and restored", async () => {
    const { pair, a, b } = await linkedOnFirst();
    await pair.settle();
    await b.edit(PAPER, { publicationTitle: "Rivers" });
    await a.trash(PAPER);
    await a.syncMiscite();
    await a.restore(PAPER);
    await a.edit(PAPER, { abstractNote: "On rivers." });
    await a.syncMiscite();
    await b.syncMiscite();
    await pair.settle();

    pair.everywhere(
      (library) => library.fields(PAPER),
      ["On rivers.", "Rivers"],
    );
  });

  it("does not make a folder twice because the website puts another one into it", async () => {
    const pair = await start("Zotero Sync");
    const { a, b, server } = pair;
    server.addCollection({ name: "Methods" });
    await b.syncMiscite();
    server.addCollection({ name: "Methods / Surveys" });
    await a.syncMiscite();
    assert.deepEqual(a.folderPaths(), []);

    await pair.settle();
    const paths = ["Methods", "Methods / Surveys"];
    pair.everywhere((library) => library.folderPaths(), paths);
  });

  it("does not make a folder that another computer was faster to make for the one in it", async () => {
    const pair = await start("Zotero Sync");
    const { b, server } = pair;
    const folder = server.addCollection({ name: "Methods" });
    server.addCollection({ name: "Methods / Surveys" });
    server.failure = (call) => {
      if (call === `updateCollection ${folder.id}`) {
        folder.zotero_collection_key ??= "THEOTHER";
      }
      return undefined;
    };
    await b.syncMiscite();
    assert.deepEqual(b.folderPaths(), []);
  });

  it("keeps the user's own copy of a reference that another computer was faster to link", async () => {
    const pair = await start("Zotero Sync");
    const { b, server } = pair;
    await b.addReference(PAPER, { creators: mora });
    const item = server.addItem(onWebsite());
    server.failure = (call) => {
      if (call.startsWith("updateItem")) item.zotero_item_key ??= "THEOTHER";
      return undefined;
    };
    await b.syncMiscite();
    assert.deepEqual(b.titles(), [PAPER]);
  });

  it("does not file a reference again that the user took out before the first sync", async () => {
    const pair = await start("Zotero Sync");
    const { a, b } = pair;
    await a.addReference(PAPER, { folder: "Unfiled" });
    await a.syncMiscite();
    await a.syncZotero();
    await b.syncZotero();
    await b.takeOut(PAPER, "Unfiled");
    await b.syncMiscite();
    await pair.settle();

    assert.deepEqual(pair.website.titles(), []);
    for (const computer of [a, b]) {
      assert.deepEqual(computer.folders(PAPER), []);
    }
  });

  it("does not send a reference again that Zotero Sync brings after its delete", async () => {
    const pair = await start("Zotero Sync");
    const { a, b } = pair;
    await a.addReference(PAPER);
    await a.syncMiscite();
    await a.syncZotero();
    await pair.deleteOnWebsite(PAPER);
    await b.syncMiscite();
    await b.syncZotero();
    await b.syncMiscite();
    assert.deepEqual(pair.website.titles(), []);
    await pair.settle();
    pair.everywhere((library) => library.titles(), []);
  });

  it("keeps the PDF that both computers have fetched when the user trashes one copy", async () => {
    for (const copy of [0, 1]) {
      const { pair, a, b, server, id } = await linkedOnFirst();
      await pair.settle();
      server.addFile(id, "paper.pdf", "paper");
      await a.syncMiscite();
      await b.syncMiscite();
      await pair.settle();
      assert.deepEqual(pair.website.pdfs(PAPER), ["paper"]);
      assert.deepEqual(b.pdfs(PAPER), ["paper", "paper"]);

      await b.trashPdf(PAPER, copy);
      await pair.settle();
      pair.everywhere((library) => library.pdfs(PAPER), ["paper"]);
    }
  });

  for (const what of [
    "the authors differ",
    "the volumes differ",
    "two PDFs of one name differ",
    "Zotero has a PDF of its own",
  ]) {
    it(`waits for the other computer while ${what}`, async () => {
      const { b, server, id } = await linkedOnFirst();
      if (what.includes("PDF")) await b.addPdf(PAPER, "paper");
      if (what.includes("PDFs")) server.addFile(id, "paper.pdf", "another");
      if (what.includes("authors")) b.item(PAPER).setCreators(mora);
      if (what.includes("volumes")) await b.edit(PAPER, { volume: "2" });
      await b.syncMiscite();
      assert.deepEqual(Object.keys(await b.awaited()), [`m${id}`]);
    });
  }

  it("does not wait because of a video that miscite does not store", async () => {
    const { b } = await linkedOnFirst();
    await b.addPdf(PAPER, "talk", "talk.mp4");
    await b.syncMiscite();
    assert.deepEqual(await b.awaited(), {});
  });

  it("decides without the other computer after a day", async () => {
    const { pair, b, server, id } = await linkedOnFirst();
    pair.editOnWebsite(PAPER, { abstract: "On rivers." });
    await b.edit(PAPER, { publicationTitle: "Rivers" });
    await b.syncMiscite();
    assert.deepEqual(Object.keys(await b.awaited()), [`m${id}`]);
    assert.deepEqual(b.fields(PAPER), ["", "Rivers"]);

    mock.timers.tick(24 * 60 * 60 * 1000);
    await b.syncMiscite();
    assert.deepEqual(await b.awaited(), {});
    assert.deepEqual(b.fields(PAPER), ["On rivers.", "Rivers"]);
    assert.equal(server.byTitle(PAPER)!.source_display_name, "Rivers");
  });

  it("downloads a website PDF without the other computer after a day", async () => {
    const { b, server, id } = await linkedOnFirst();
    server.addFile(id, "paper.pdf", "paper");
    await b.syncMiscite();
    assert.deepEqual(Object.keys(await b.awaited()), [`m${id}`]);

    mock.timers.tick(24 * 60 * 60 * 1000);
    await b.syncMiscite();
    assert.deepEqual(b.pdfs(PAPER), ["paper"]);
  });

  for (const event of ["a full re-sync", "the loss of its record"]) {
    it(`takes a website edit without the other computer after ${event}`, async () => {
      const { pair, b } = await linkedOnFirst();
      pair.editOnWebsite(PAPER, { source_display_name: "Rivers" });
      const fullResync = event === "a full re-sync";
      if (!fullResync) await b.loseRecord();
      await b.syncMiscite({ fullResync });
      assert.deepEqual(await b.awaited(), {});
      assert.deepEqual(b.fields(PAPER), ["", "Rivers"]);
    });
  }

  /** Both have the reference, and the website has a folder that only A has. */
  const withNewFolder = async () => {
    const { pair, a, b, server, id } = await linkedOnFirst();
    await pair.settle();
    const folder = server.addCollection({ name: "Tools" });
    await a.syncMiscite();
    const fileOnWebsite = (...ids: number[]): void => {
      const collections_updated_at = server.now();
      server.edit(id, { collection_ids: ids, collections_updated_at });
    };
    return { pair, a, b, server, folder, fileOnWebsite };
  };

  it("leaves a reference in its folder until the new folder has come", async () => {
    const { pair, b, folder, fileOnWebsite } = await withNewFolder();
    fileOnWebsite(folder.id);
    await b.syncMiscite();
    assert.deepEqual(b.folders(PAPER), ["Readlist"]);

    await b.syncZotero();
    await pair.settle();
    pair.everywhere((library) => library.folders(PAPER), ["Tools"]);
  });

  it("files a reference in a folder that has come before a sync that failed", async () => {
    const { pair, a, b, server, folder, fileOnWebsite } = await withNewFolder();
    fileOnWebsite(READLIST_ID, folder.id);
    await b.syncMiscite();
    await a.syncZotero();
    await b.syncZotero();
    server.failure = (call) =>
      call.startsWith("getItem") ? httpError(500) : undefined;
    assert.equal((await b.syncMiscite()).errors, 1);
    server.failure = () => undefined;
    await b.syncMiscite();
    await pair.settle();

    const both = ["Readlist", "Tools"];
    pair.everywhere((library) => library.folders(PAPER), both);
  });

  it("follows the website to the next folder before the last one has come", async () => {
    const { pair, b, folder, fileOnWebsite } = await withNewFolder();
    fileOnWebsite(READLIST_ID, folder.id);
    await b.syncMiscite();
    fileOnWebsite(UNFILED_ID);
    await b.edit(PAPER, { publicationTitle: "Rivvers " }); // no real change
    await b.syncMiscite();
    for (const library of [pair.website, b]) {
      assert.deepEqual(library.folders(PAPER), ["Unfiled"]);
    }

    await pair.settle();
    pair.everywhere((library) => library.folders(PAPER), ["Unfiled"]);
  });

  it("waits for a reference that the other computer sent after this one had failed to", async () => {
    const pair = await start("Zotero Sync");
    const { a, b, server } = pair;
    await b.addReference(PAPER);
    server.failure = (call) =>
      call.startsWith("createItem") ? httpError(0) : undefined;
    await b.syncMiscite();
    server.failure = () => undefined;
    await b.syncZotero();
    await a.syncZotero();
    await a.addNote(PAPER, "<p>first</p>");
    await a.syncMiscite();
    await b.syncMiscite();
    await pair.settle();

    pair.everywhere((library) => library.notes(PAPER), ["first"]);
  });

  it("goes on by itself with what it was doing when Zotero was closed", async () => {
    const pair = await start("Zotero Sync");
    const { b, server } = pair;
    server.addItem(onWebsite());
    await b.closeAfter("updateItem");

    pair.editOnWebsite(PAPER, { abstract: "On rivers." });
    await b.syncMiscite();
    assert.deepEqual(b.fields(PAPER), ["On rivers.", ""]);
  });

  it("goes on waiting for the other computer after Zotero was closed", async () => {
    const { pair, b, server, id } = await linkedOnFirst();
    pair.editOnWebsite(PAPER, { source_display_name: "Rivers" });
    await b.edit(PAPER, { abstractNote: "On rivers." });
    await b.syncMiscite();
    server.addItem(onWebsite({ title: "Another paper" }));
    await b.closeAfter("updateItem");
    await b.syncMiscite();
    assert.deepEqual(Object.keys(await b.awaited()), [`m${id}`]);

    await pair.settle();
    pair.everywhere(
      (library) => library.fields(PAPER),
      ["On rivers.", "Rivers"],
    );
  });

  for (const which of ["a", "b"] as const) {
    for (const copy of [0, 1]) {
      it(`keeps the reference when Zotero Sync, set up later, has brought a second copy and the user trashes copy ${copy + 1} on computer ${which}`, async () => {
        const pair = await start("no Zotero Sync");
        const { a, b, server } = pair;
        await a.addReference(PAPER);
        await a.syncMiscite();
        await b.syncMiscite();
        await a.syncMiscite();
        for (const computer of [a, b, a]) {
          computer.setUpZoteroSync();
          await computer.syncZotero();
        }
        await pair[which].trash(PAPER, copy);
        server.failure = (call) =>
          call.startsWith("getItem") ? httpError(500) : undefined;
        await pair[which].syncMiscite();
        assert.deepEqual(pair.website.titles(), [PAPER]);
        server.failure = () => undefined;
        await pair.settle();
        pair.everywhere((library) => library.titles(), [PAPER]);
      });
    }
  }

  it("keeps a folder when Zotero Sync, set up later, has brought a second one", async () => {
    for (const isSwapped of [false, true]) {
      const pair = await start("no Zotero Sync");
      const { a, b, server } = pair;
      await a.addFolder("Methods");
      await a.syncMiscite();
      await b.syncMiscite();
      const ids = Array.from(server.collections.keys());
      for (const computer of [a, b]) computer.setUpZoteroSync();

      const [first, second] = isSwapped ? [b, a] : [a, b];
      await first.syncZotero();
      await second.syncZotero();
      await second.syncMiscite(); // makes one of the two
      await second.syncZotero();
      await first.syncZotero();
      await first.syncMiscite();
      await pair.settle();
      pair.everywhere((library) => library.folderPaths(), ["Methods"]);
      assert.deepEqual(Array.from(server.collections.keys()), ids);
    }
  });

  it("has everything in the copy that it goes by after Zotero Sync was set up later", async () => {
    const pair = await start("no Zotero Sync");
    const { a, b, server } = pair;
    await a.addReference(PAPER, { abstractNote: "On rivvers." });
    await a.syncMiscite();
    await b.syncMiscite(); // miscite goes by the copy here since
    await a.addPdf(PAPER, "scan");
    pair.editOnWebsite(PAPER, { abstract: "On rivers." });
    await a.syncMiscite();
    for (const computer of [a, b, a]) {
      computer.setUpZoteroSync();
      await computer.syncZotero();
    }
    server.calls.length = 0;
    await a.syncMiscite();
    const asked = server.calls.filter((call) => call.startsWith("getItem"));
    assert.deepEqual(asked, []); // a sync before has told

    await a.trash(PAPER);
    assert.deepEqual(a.pdfs(PAPER), ["scan"]);
    await pair.settle();
    pair.everywhere((library) => library.titles(), [PAPER]);
    pair.everywhere((library) => library.fields(PAPER), ["On rivers.", ""]);
    pair.everywhere((library) => library.pdfs(PAPER), ["scan"]);
  });

  it("goes by one of two copies when Zotero Sync is set up later", async () => {
    const pair = await start("no Zotero Sync");
    const { a, b, server } = pair;
    await a.addReference(PAPER, { abstractNote: "On rivvers." });
    await a.syncMiscite();
    await b.syncMiscite();
    await pair.settle();
    for (const computer of [a, b, a]) {
      computer.setUpZoteroSync();
      await computer.syncZotero();
    }
    pair.editOnWebsite(PAPER, { abstract: "On rivers." });
    server.calls.length = 0;
    await pair.settle();

    // Only one computer has to ask what its new copy is
    const asked = server.calls.filter((call) => call.startsWith("createItem"));
    assert.equal(asked.length, 1);
    assert.deepEqual(pair.website.titles(), [PAPER]);
    assert.deepEqual(pair.website.fields(PAPER), ["On rivers.", ""]);
    for (const computer of [a, b]) {
      assert.deepEqual(computer.titles(), [PAPER, PAPER]);
      const { duplicateTitles } = await computer.syncMiscite();
      assert.deepEqual(duplicateTitles, [PAPER]);
    }
    const linked = server.byTitle(PAPER)!.zotero_item_key;
    const isEdited = (item: MockZoteroItem) =>
      item.getField("abstractNote") === "On rivers.";
    for (const { env } of [a, b]) {
      const copies = Array.from(env.items.values()).filter(isEdited);
      assert.deepEqual(
        copies.map(({ key }) => key),
        [linked],
      );
    }
  });
});
