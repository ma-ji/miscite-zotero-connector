import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { zoteroToMisciteData } from "../src/modules/field-mapper";
import { MockZoteroEnv } from "./helpers/zotero-mock";

describe("zoteroToMisciteData child note handling", () => {
  let env: MockZoteroEnv;

  beforeEach(() => {
    env = new MockZoteroEnv();
    env.installGlobals();
  });

  it("omits `notes` instead of sending null when the Zotero item has no child notes", () => {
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

  it("omits `notes` when child notes are deleted or whitespace-only", () => {
    const deletedNote = env.addItem({
      itemType: "note",
      deleted: true,
      noteText: "Deleted note content",
    });
    const blankNote = env.addItem({
      itemType: "note",
      deleted: false,
      noteText: "   \n  ",
    });
    const item = env.addItem({
      fields: { title: "Paper with ignored notes" },
      notes: [deletedNote.id, blankNote.id],
    });

    const data = zoteroToMisciteData(item as unknown as Zotero.Item);
    assert.equal("notes" in data, false);
  });

  it("joins non-deleted child notes with double newline", () => {
    const note1 = env.addItem({
      itemType: "note",
      noteText: "<p>First note</p>",
    });
    const deletedNote = env.addItem({
      itemType: "note",
      deleted: true,
      noteText: "Should not appear",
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
    assert.equal(data.notes, "<p>First note</p>\n\nSecond note");
  });
});
