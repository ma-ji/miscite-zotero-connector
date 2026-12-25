/**
 * What must never happen to a researcher's references, notes and folders.
 * Every test plays one user story against an in-memory miscite server.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { noteHtmlToPlainText } from "../src/modules/field-mapper";
import {
  SyncEngine,
  getEffectiveModifiedDate,
  type SyncOptions,
  type SyncPrompts,
} from "../src/modules/sync-engine";
import {
  LEGACY_SYNC_STATE_PREF_KEYS,
  flushSyncState,
  getFileEntryItemId,
  getFileEntryKeys,
  getFileKeyMap,
  getItemSyncSnapshot,
  getKeyMap,
  getRemovedItemKeys,
  getRestoredCollectionKeys,
  getRestoredItemKeys,
  getSyncStateFilePath,
  handleDeleteNotification,
  resetSyncStateStore,
  setFileKeyMap,
  setItemSyncSnapshot,
  setRemovedItemKeys,
} from "../src/modules/sync-state";
import {
  FakeServer,
  READLIST_ID,
  UNFILED_ID,
  httpError,
} from "./helpers/fake-server";
import {
  MockZoteroCollection,
  MockZoteroEnv,
  MockZoteroItem,
  formatSqlUtc,
} from "./helpers/zotero-mock";

describe("Keeping the user's references safe", () => {
  let env: MockZoteroEnv;
  let root: MockZoteroCollection;
  let server: FakeServer;

  beforeEach(() => {
    mock.timers.enable({
      apis: ["Date"],
      now: Date.parse("2026-06-01T10:00:00Z"),
    });
    env = new MockZoteroEnv();
    env.installGlobals();
    root = env.addCollection({ name: "miscite.review" });
    env.setPref("rootCollectionId", root.id);
    server = new FakeServer();
  });

  afterEach(() => mock.timers.reset());

  const later = (): void => mock.timers.tick(60_000);
  const sync = async (options?: SyncOptions) => {
    later();
    const result = await new SyncEngine().sync(server.api(), options);
    // Nothing is left over from references that are no longer linked
    const linked = getKeyMap("itemKeyMap");
    const files = Object.values(getFileKeyMap()).map(getFileEntryItemId);
    for (const mapKey of [
      ...files.filter(Boolean).map((id) => `m${id}`),
      ...Object.keys(getItemSyncSnapshot()),
    ]) {
      assert.ok(linked[mapKey], `${mapKey} is not linked`);
    }
    return result;
  };
  const restartZotero = async (): Promise<void> => {
    await flushSyncState();
    resetSyncStateStore();
  };
  const failingDownloads = (call: string): Error | undefined =>
    call.startsWith("downloadFile") ? httpError(500) : undefined;
  /** Something happens in the middle of a sync, once: just before this call. */
  const during = (call: string, action: () => void): void => {
    server.failure = (entry) => {
      if (entry.startsWith(call)) {
        server.failure = () => undefined;
        action();
      }
      return undefined;
    };
  };
  const answering = (answers: Partial<SyncPrompts>): SyncOptions => ({
    prompts: {
      confirmDeletes: async () => "later",
      confirmAccountChange: async () => false,
      ...answers,
    },
  });

  const folder = (name: string): MockZoteroCollection =>
    Array.from(env.collections.values()).find(
      (c) => c.name === name && !c.deleted,
    )!;
  const references = (): MockZoteroItem[] =>
    Array.from(env.items.values()).filter((i) => i.isRegularItem());
  const reference = (title: string): MockZoteroItem =>
    references().find((i) => i.getField("title") === title)!;
  const live = (): string[] =>
    references()
      .filter((i) => !i.deleted)
      .map((i) => i.getField("title"))
      .sort();

  // What Zotero does, and what it reports, when the user acts.
  const subtree = (col: MockZoteroCollection): MockZoteroCollection[] => [
    col,
    ...col.getDescendents().map((d) => env.collections.get(d.id)!),
  ];
  const trashFolder = (col: MockZoteroCollection): void => {
    for (const c of subtree(col)) c.deleted = true;
    handleDeleteNotification("trash", "collection", [col.id], {});
  };
  const eraseFolder = async (col: MockZoteroCollection): Promise<void> => {
    // Zotero does not report the subfolders if they were in the Trash before.
    const reported = col.deleted ? [col] : subtree(col);
    const ids = reported.map((c) => c.id);
    const keys = reported.map((c) => [c.id, { key: c.key }]);
    await col.eraseTx();
    const extraData = Object.fromEntries(keys);
    handleDeleteNotification("delete", "collection", ids, extraData);
  };
  const restoreFolder = (col: MockZoteroCollection): void => {
    col.deleted = false;
    handleDeleteNotification("modify", "collection", [col.id], {});
  };
  const trashItem = (item: MockZoteroItem): void => {
    item.deleted = true;
    handleDeleteNotification("trash", "item", [item.id], {});
  };
  const eraseItem = async (item: MockZoteroItem): Promise<void> => {
    // Zotero erases the attachments one by one and reports each of them.
    const children = item.getAttachments().map((id) => env.items.get(id)!);
    for (const { id, key } of [...children, item]) {
      await env.items.get(id)!.eraseTx();
      handleDeleteNotification("delete", "item", [id], { [id]: { key } });
    }
  };
  const restoreItem = (item: MockZoteroItem): void => {
    item.deleted = false;
    handleDeleteNotification("modify", "item", [item.id], {});
  };
  const takeOut = (item: MockZoteroItem, col: MockZoteroCollection): void => {
    item.removeFromCollection(col.id);
    const ids = [`${col.id}-${item.id}`];
    handleDeleteNotification("remove", "collection-item", ids, {});
  };
  const putIn = (item: MockZoteroItem, col: MockZoteroCollection): void => {
    item.addToCollection(col.id);
    const ids = [`${col.id}-${item.id}`];
    handleDeleteNotification("add", "collection-item", ids, {});
  };
  /** "Merge Items": `item` gets the notes, files and folders of `other`. */
  const mergeItems = (item: MockZoteroItem, other: MockZoteroItem): void => {
    for (const id of other.attachments.splice(0)) {
      item.attachments.push(id);
      env.items.get(id)!.parentKey = item.key;
    }
    item.notes.push(...other.notes.splice(0));
    for (const id of other.getCollections()) item.addToCollection(id);
    item.replaces.push(other.key);
    item.dateModified = formatSqlUtc(new Date());
    trashItem(other);
  };
  const folderNames = (): string[] =>
    Array.from(server.collections.values(), (c) => c.name).sort();
  const fileCount = (): number =>
    references()
      .filter((i) => !i.deleted)
      .reduce((count, i) => count + i.getAttachments().length, 0);
  /** Zotero Sync is set up here and has finished after Zotero was started. */
  const zoteroSyncFinishes = (): void => {
    env.zoteroSyncUserID = 7;
    env.zoteroSyncCredentials = true;
    env.zoteroLastSync = new Date(Date.now() + 3_600_000);
  };
  const addPapers = (count: number, collectionId = UNFILED_ID): void => {
    for (let i = 1; i <= count; i++) {
      server.addItem({
        title: `Paper ${String(i).padStart(2, "0")}`,
        collection_ids: [collectionId],
      });
    }
  };

  const addLocally = (
    fields: Record<string, string>,
    more: { itemType?: string; creators?: MockZoteroItem["creators"] } = {},
  ): MockZoteroItem => {
    const dateModified = formatSqlUtc(new Date());
    const item = env.addItem({ fields, dateModified, ...more });
    item.addToCollection(root.id);
    return item;
  };
  const addNote = (item: MockZoteroItem, noteText: string): MockZoteroItem => {
    later();
    const note = env.addItem({
      itemType: "note",
      parentKey: item.key,
      noteText,
      dateModified: formatSqlUtc(new Date()),
    });
    item.notes.push(note.id);
    return note;
  };
  const addPdf = (item: MockZoteroItem, name: string, text: string) => {
    later();
    const filePath = `/zotero/${item.key}/${name}`;
    env.files.set(filePath, new TextEncoder().encode(text));
    const pdf = env.addItem({
      itemType: "attachment",
      parentKey: item.key,
      filePath,
      attachmentFilename: name,
      dateModified: formatSqlUtc(new Date()),
    });
    item.attachments.push(pdf.id);
    return pdf;
  };
  /** What the PDFs of a reference in Zotero say. */
  const contents = (item: MockZoteroItem): string[] =>
    item
      .getAttachments()
      .map((id) => env.files.get(env.items.get(id)!.filePath!)!)
      .map((bytes) => new TextDecoder().decode(bytes))
      .sort();
  const touch = (item: MockZoteroItem): void => {
    item.dateModified = formatSqlUtc(new Date());
  };
  const editLocally = (
    item: MockZoteroItem,
    fields: Record<string, string>,
  ): void => {
    later();
    Object.assign(item.fields, fields);
    touch(item);
  };
  const editOnWebsite = (
    title: string,
    fields: Parameters<FakeServer["edit"]>[1],
  ): void => {
    later();
    server.edit(server.byTitle(title)!.id, fields);
  };
  const deleteOnWebsite = async (title: string): Promise<void> => {
    later();
    await server.api().deleteItem(server.byTitle(title)!.id);
  };
  const move = (
    item: MockZoteroItem,
    from: MockZoteroCollection,
    to: MockZoteroCollection,
  ): void => {
    putIn(item, to);
    takeOut(item, from);
  };

  /** Zotero starts with the state file that version 0.3.3 would have. */
  const startWithOldState = async (): Promise<void> => {
    await flushSyncState();
    const path = getSyncStateFilePath()!;
    const state = JSON.parse(new TextDecoder().decode(env.files.get(path)));
    const old = Object.fromEntries(
      LEGACY_SYNC_STATE_PREF_KEYS.map((field) => [field, state[field]]),
    );
    old.noteKeyMap = {};
    for (const [mapKey, entry] of Object.entries<any>(old.itemSyncSnapshot)) {
      const item = references().find((i) => i.key === old.itemKeyMap[mapKey])!;
      const [note] = item.getNotes();
      if (note) old.noteKeyMap[mapKey] = env.items.get(note)!.key;
      old.itemSyncSnapshot[mapKey] = {
        serverUpdatedAt: entry.serverUpdatedAt,
        serverCollectionsUpdatedAt: entry.serverCollectionsUpdatedAt,
        collectionIds: entry.collectionIds,
        localModifiedMs: getEffectiveModifiedDate(item as never).getTime(),
        populatedFields: Object.keys(entry.localFields).filter(
          (field) =>
            !["title", "notes"].includes(field) && entry.localFields[field],
        ),
        inRoot: entry.inRoot,
        inMisciteSubtree: entry.inMisciteSubtree,
        isOwnPublication: entry.isOwnPublication,
      };
    }
    const json = JSON.stringify({ version: 1, ...old });
    env.files.set(path, new TextEncoder().encode(json));
    resetSyncStateStore();
  };

  /** Then nothing is known of what each field was at the last sync. */
  const loseRecord = async (): Promise<void> => {
    await flushSyncState();
    env.files.delete(getSyncStateFilePath()!);
    resetSyncStateStore();
  };
  const recordLosses: Array<[what: string, happens: () => Promise<void>]> = [
    ["an upgrade from an older version", startWithOldState],
    ["the loss of the state file", loseRecord],
  ];

  describe("deletes", () => {
    it("passes deliberate deletes on, in both directions", async () => {
      addPapers(12);
      await sync();
      trashItem(reference("Paper 01"));
      trashItem(reference("Paper 02"));
      const res = await sync();
      assert.equal(res.deleted, 2);
      assert.equal(server.items.size, 10);

      later();
      await server.api().deleteItem(server.byTitle("Paper 03")!.id);
      await sync();
      assert.equal(reference("Paper 03").deleted, true);
      assert.equal(live().length, 9);
    });

    it("leaves an item in My Library when the user takes it out of miscite.review", async () => {
      addPapers(2);
      await sync();
      const item = reference("Paper 01");
      takeOut(item, folder("Unfiled"));

      const res = await sync();

      assert.equal(server.byTitle("Paper 01"), undefined);
      assert.equal(item.deleted, false);
      assert.equal(res.deleted, 1);
    });

    it("leaves an item in My Library that the user takes out while a sync runs", async () => {
      addPapers(2);
      await sync();
      const item = reference("Paper 01");
      const unfiled = folder("Unfiled");
      later();
      await server.api().deleteItem(server.byTitle("Paper 01")!.id);
      server.failure = (call) => {
        if (call.startsWith("listItems")) takeOut(item, unfiled);
        return undefined;
      };

      await sync();

      assert.equal(item.deleted, false);
      assert.equal(unfiled.itemIds.size, 1);
    });

    it("keeps the items of a folder that the user deletes, and files them in Unfiled", async () => {
      const topic = server.addCollection({ name: "Topic" });
      addPapers(3, topic.id);
      await sync();
      assert.equal(folder("Topic").itemIds.size, 3);

      trashFolder(folder("Topic"));
      const res = await sync();

      assert.equal(res.errors, 0);
      assert.equal(server.items.size, 3);
      assert.equal(server.collections.has(topic.id), false);
      assert.equal(live().length, 3);
      assert.equal(folder("Unfiled").itemIds.size, 3);
      await sync();
      assert.equal(server.items.size, 3);
    });

    /** Two folders in "Old", each with a paper, and a third one next to it. */
    const addFolders = async (): Promise<MockZoteroCollection> => {
      for (const name of ["Old", "Old / Methods", "Topic"]) {
        const { id } = server.addCollection({ name });
        server.addItem({ title: `On ${name}`, collection_ids: [id] });
      }
      await sync();
      return folder("Old");
    };
    const folderOf = (title: string): string[] => {
      const { collection_ids: ids } = server.byTitle(title)!;
      const here = reference(title).getCollections();
      return [
        ...ids.map((id) => server.collections.get(id)!.name),
        ...here.map((id) => env.collections.get(id)!.name),
      ];
    };

    for (const problem of ["", ", also if miscite takes only the first step"]) {
      it(`passes on that the user has swapped the names of two folders${problem}`, async () => {
        await addFolders();
        const [old, topic] = [folder("Old"), folder("Topic")];
        [old.name, topic.name] = [topic.name, old.name];
        let sent = 0;
        server.failure = (call) =>
          problem && call.startsWith("updateCollection") && ++sent === 2
            ? httpError(500)
            : undefined;
        for (let i = 0; i < 2; i++) await sync();

        assert.equal((await sync()).errors, 0);
        assert.deepEqual([old.name, topic.name], ["Topic", "Old"]);
        assert.deepEqual(folderOf("On Old"), ["Topic", "Topic"]);
        assert.deepEqual(folderOf("On Topic"), ["Old", "Old"]);
        const names = ["Old", "Readlist", "Topic", "Topic / Methods"];
        assert.deepEqual(folderNames(), [...names, "Unfiled"]);
      });
    }

    it("does not file a reference in the folder above when miscite cannot add its folder", async () => {
      const old = await addFolders();
      const sub = env.addCollection({ name: "New", parentKey: old.key });
      const item = addLocally({ title: "Paper" });
      item.collections = [];
      item.addToCollection(sub.id);
      server.failure = (call) =>
        call.startsWith("createCollection") ? httpError(500) : undefined;
      assert.equal((await sync()).errors, 1);
      server.failure = () => undefined;
      await sync();
      assert.deepEqual(folderOf("Paper"), ["Old / New", "New"]);
    });

    for (const isErased of [false, true]) {
      const deletes = isErased ? "erases" : "trashes";
      it(`keeps what the user moves out of a folder before the user ${deletes} it`, async () => {
        const old = await addFolders();
        const methods = folder("Methods");
        methods.parentKey = root.key;
        move(reference("On Old"), old, folder("Topic"));
        if (isErased) await eraseFolder(old);
        else trashFolder(old);
        for (let i = 0; i < 2; i++) assert.equal((await sync()).errors, 0);

        const system = ["Readlist", "Unfiled"];
        assert.deepEqual(folderNames(), ["Methods", "Topic", ...system].sort());
        assert.equal(folder("Methods"), methods);
        assert.deepEqual(folderOf("On Old / Methods"), ["Methods", "Methods"]);
        assert.deepEqual(folderOf("On Old"), ["Topic", "Topic"]);
      });
    }

    for (const which of [
      "another folder",
      "a new folder",
      "a folder in a new one",
    ]) {
      it(`keeps a reference that the user moves to ${which} before the user deletes that`, async () => {
        const old = await addFolders();
        const added = env.addCollection({ name: "New", parentKey: root.key });
        const inner = env.addCollection({ name: "Sub", parentKey: added.key });
        const [to, deleted] = {
          "another folder": [old, old],
          "a new folder": [added, added],
          "a folder in a new one": [inner, added],
        }[which]!;
        const paper = reference("On Topic");
        move(paper, folder("Topic"), to);
        trashFolder(deleted);
        for (let i = 0; i < 2; i++) assert.equal((await sync()).errors, 0);
        assert.deepEqual(folderOf("On Topic"), ["Unfiled", "Unfiled"]);

        // The folder is in the Trash still, but that is not what counts now
        takeOut(paper, folder("Unfiled"));
        await sync();
        assert.equal(server.byTitle("On Topic"), undefined);
        assert.equal(paper.deleted, false);
      });
    }

    it("keeps a reference that the user moves to a folder and deletes that while the connector is off", async () => {
      addPapers(1);
      const old = await addFolders();
      const paper = reference("Paper 01");
      paper.removeFromCollection(folder("Unfiled").id);
      paper.addToCollection(old.id);
      for (const col of subtree(old)) col.deleted = true;
      for (let i = 0; i < 2; i++) assert.equal((await sync()).errors, 0);
      assert.deepEqual(folderOf("Paper 01"), ["Unfiled", "Unfiled"]);
    });

    it("leaves a reference in a folder that the website adds while a sync runs", async () => {
      await addFolders();
      editLocally(reference("On Topic"), { volume: "2" });
      during("listItems", () => {
        const { id } = server.addCollection({ name: "New" });
        const paper = server.byTitle("On Topic")!;
        void server.api().updateItem(paper.id, { collection_ids: [id] });
      });
      await sync();
      assert.equal(server.byTitle("On Topic")!.payload.zotero_volume, "2");
      await sync();
      assert.deepEqual(folderOf("On Topic"), ["New", "New"]);
    });

    it("leaves a reference in its other folder when the website deletes one of two", async () => {
      await addFolders();
      putIn(reference("On Topic"), folder("Old"));
      await sync();
      later();
      await server.api().deleteCollection(folderId("Old"));
      for (let i = 0; i < 2; i++) await sync();
      assert.deepEqual(folderOf("On Topic"), ["Topic", "Topic"]);
    });

    it("keeps a folder that stands for two on miscite when the website deletes one", async () => {
      await addFolders();
      const { id } = server.addCollection({ name: "TOPIC" });
      for (let i = 0; i < 2; i++) await sync();
      assert.equal(foldersHere().length, folderNames().length - 1);
      later();
      await server.api().deleteCollection(id);
      for (let i = 0; i < 2; i++) await sync();
      const names = folderOf("On Topic").map((name) => name.toLowerCase());
      assert.deepEqual(names, ["topic", "topic"]);
    });

    it("keeps a folder that the user has put into another one before the website deletes that", async () => {
      const old = await addFolders();
      const [oldId] = server.byTitle("On Old")!.collection_ids;
      folder("Topic").parentKey = old.key;
      later();
      await server.api().deleteCollection(oldId);
      for (let i = 0; i < 2; i++) await sync();
      assert.deepEqual(folderNames(), ["Readlist", "Topic", "Unfiled"]);
      assert.equal(folder("Topic").parentKey, root.key);
      assert.deepEqual(folderOf("On Topic"), ["Topic", "Topic"]);
      assert.deepEqual(folderOf("On Old"), ["Unfiled", "Unfiled"]);
    });

    it("deletes a folder although the website has just deleted the one that the user took out of it", async () => {
      const old = await addFolders();
      folder("Methods").parentKey = root.key;
      trashFolder(old);
      during("updateCollection", () => {
        void server.api().deleteCollection(folderId("Old / Methods"));
      });
      for (let i = 0; i < 2; i++) assert.equal((await sync()).errors, 0);
      assert.deepEqual(folderNames(), ["Readlist", "Topic", "Unfiled"]);
      for (const title of ["On Old", "On Old / Methods"]) {
        assert.deepEqual(folderOf(title), ["Unfiled", "Unfiled"]);
      }
    });

    for (const where of ["on the website", "in Zotero"]) {
      it(`keeps a reference where the user has moved it before its folder is deleted ${where}`, async () => {
        const old = await addFolders();
        const [oldId] = server.byTitle("On Old")!.collection_ids;
        later();
        move(reference("On Old"), old, folder("Topic"));
        later();
        if (where === "in Zotero") trashFolder(old);
        else await server.api().deleteCollection(oldId);
        // miscite takes the move at the second try
        server.failure = (call) =>
          call.startsWith("updateItem") ? httpError(500) : undefined;
        await sync();
        server.failure = () => undefined;
        await sync();
        assert.deepEqual(folderOf("On Old"), ["Topic", "Topic"]);
      });
    }

    for (const lastCall of ["deleteCollection", "listCollections"]) {
      it(`keeps the references of a deleted folder when the connection breaks off after ${lastCall}`, async () => {
        const old = await addFolders();
        const titles = live();
        trashFolder(old);
        let isDeleted = false;
        let isCut = false;
        server.failure = (call) => {
          if (isCut) return httpError(503);
          isDeleted ||= call.startsWith("deleteCollection");
          isCut = isDeleted && call.startsWith(lastCall);
          return undefined;
        };
        await assert.rejects(sync());
        assert.ok(isCut);
        server.failure = () => undefined;
        await sync();
        assert.deepEqual(live(), titles);
        for (const title of ["On Old", "On Old / Methods"]) {
          assert.deepEqual(folderOf(title), ["Unfiled", "Unfiled"]);
        }
      });
    }

    for (const isKept of [true, false]) {
      const then = isKept ? "" : ", and then deletes the folder that it was in";
      it(`makes one folder of two when the user puts one next to another of its name${then}`, async () => {
        const old = await addFolders();
        folder("Topic").name = "Methods";
        await sync();
        const [methods] = env.collections
          .values()
          .filter((col) => col.parentKey === old.key);
        methods.parentKey = root.key;
        if (!isKept) trashFolder(old);
        for (let i = 0; i < 3; i++) assert.equal((await sync()).errors, 0);

        const expected = ["Methods", "Readlist", "Unfiled"];
        if (isKept) expected.splice(1, 0, "Old");
        assert.deepEqual(folderNames(), expected);
        for (const title of ["On Old / Methods", "On Topic"]) {
          assert.deepEqual(folderOf(title), ["Methods", "Methods"]);
        }
      });

      it(`makes one folder of two when the website has just added one where the user puts another${then}`, async () => {
        const old = await addFolders();
        folder("Methods").parentKey = root.key;
        if (!isKept) trashFolder(old);
        later();
        const { id } = server.addCollection({ name: "Methods" });
        server.addItem({ title: "New", collection_ids: [id] });
        for (let i = 0; i < 3; i++) assert.equal((await sync()).errors, 0);

        const expected = ["Methods", "Readlist", "Topic", "Unfiled"];
        if (isKept) expected.splice(1, 0, "Old");
        assert.deepEqual(folderNames(), expected);
        for (const title of ["On Old / Methods", "New"]) {
          assert.deepEqual(folderOf(title), ["Methods", "Methods"]);
        }
      });
    }

    it("goes on with the folder that miscite has when the user puts it next to a fuller one of its name", async () => {
      await addFolders();
      const id = folderId("Old / Methods");
      const added = env.addCollection({ name: "Methods", parentKey: root.key });
      const [methods] = env.collections.values().filter((col) => {
        return col.name === "Methods" && col !== added;
      });
      for (const title of ["New 1", "New 2"]) {
        move(addLocally({ title }), root, added);
      }
      methods.parentKey = root.key;
      for (let i = 0; i < 2; i++) assert.equal((await sync()).errors, 0);
      assert.equal(folderId("Methods"), id);
      for (const title of ["New 1", "New 2", "On Old / Methods"]) {
        assert.deepEqual(folderOf(title), ["Methods", "Methods"]);
      }
    });

    const folderId = (name: string): number =>
      Array.from(server.collections.values()).find((c) => c.name === name)!.id;
    const foldersHere = (outer = root, path = ""): string[] =>
      Array.from(env.collections.values())
        .filter((col) => col.parentKey === outer.key && !col.deleted)
        .flatMap((col) => [
          path + col.name,
          ...foldersHere(col, `${path}${col.name} / `),
        ])
        .sort();

    const parallelEdits = [
      {
        what: "renames a folder that the user moves",
        onWebsite: { Topic: "Topics" },
        inZotero: () => (folder("Topic").parentKey = folder("Old").key),
        all: ["Old", "Old / Methods", "Old / Topics"],
      },
      {
        what: "moves a folder that the user renames",
        onWebsite: { Topic: "Old / Topic" },
        inZotero: () => (folder("Topic").name = "Topics"),
        all: ["Old", "Old / Methods", "Old / Topics"],
      },
      {
        what: "renames a folder that the user takes another one out of",
        onWebsite: { Old: "Older" },
        inZotero: () => (folder("Methods").parentKey = root.key),
        all: ["Methods", "Older", "Topic"],
      },
      {
        what: "puts a folder into one that the user puts into that",
        onWebsite: { Topic: "Old / Topic" },
        inZotero: () => (folder("Old").parentKey = folder("Topic").key),
        all: ["Topic", "Topic / Old", "Topic / Old / Methods"],
      },
    ];
    for (const { what, onWebsite, inZotero, all } of parallelEdits) {
      it(`does what both sides want when the website ${what}`, async () => {
        await addFolders();
        later();
        for (const [was, is] of Object.entries(onWebsite)) {
          server.renameFolder(folderId(was), is);
        }
        inZotero();
        for (let i = 0; i < 2; i++) assert.equal((await sync()).errors, 0);

        const expected = [...all, "Readlist", "Unfiled"].sort();
        assert.deepEqual(folderNames(), expected);
        assert.deepEqual(foldersHere(), expected);
      });
    }

    it("makes one folder of two when the user puts one into a new one of its name", async () => {
      await addFolders();
      const outer = env.addCollection({ name: "Topic", parentKey: root.key });
      folder("Topic").parentKey = outer.key;
      for (let i = 0; i < 2; i++) assert.equal((await sync()).errors, 0);
      const all = ["Old", "Old / Methods", "Readlist", "Topic", "Unfiled"];
      assert.deepEqual(foldersHere(), all);
      assert.deepEqual(folderNames(), all);
      assert.deepEqual(folderOf("On Topic"), ["Topic", "Topic"]);
    });

    it("does not undo the new name of a folder on the website that Zotero could not save", async () => {
      await addFolders();
      const topic = folder("Topic");
      later();
      server.renameFolder(folderId("Topic"), "Topics");
      const { saveTx } = topic;
      topic.saveTx = async () => {
        topic.name = "Topic"; // Zotero goes back to what it has stored
        throw new Error("Zotero is busy");
      };
      assert.equal((await sync()).errors, 1);
      topic.saveTx = saveTx;
      assert.equal((await sync()).errors, 0);
      assert.equal(topic.name, "Topics");
      assert.ok(folderNames().includes("Topics"));
    });

    it("follows the website when a folder goes into another one of the same name", async () => {
      const old = await addFolders();
      later();
      server.renameFolder(folderId("Old"), "Older");
      server.addCollection({ name: "Old" });
      server.renameFolder(folderId("Older / Methods"), "Old / Methods");
      for (let i = 0; i < 2; i++) assert.equal((await sync()).errors, 0);

      const all = ["Old", "Old / Methods", "Older", "Readlist", "Topic"];
      assert.deepEqual(folderNames(), [...all, "Unfiled"]);
      assert.deepEqual(foldersHere(), [...all, "Unfiled"]);
      assert.equal(old.name, "Older");
    });

    it("keeps a folder that the website has moved apart from a new one in its old place", async () => {
      await addFolders();
      const topic = folder("Topic");
      const [oldId] = server.byTitle("On Topic")!.collection_ids;
      server.renameFolder(oldId, "Old / Topic");
      const { id } = server.addCollection({ name: "Topic" });
      server.addItem({ title: "New", collection_ids: [id] });
      for (let i = 0; i < 2; i++) await sync();
      assert.deepEqual(folderOf("On Topic"), ["Old / Topic", "Topic"]);
      assert.deepEqual(folderOf("New"), ["Topic", "Topic"]);
      assert.deepEqual(reference("On Topic").getCollections(), [topic.id]);
      assert.equal(topic.parentKey, folder("Old").key);
      assert.notDeepEqual(reference("New").getCollections(), [topic.id]);
    });

    it("recreates a folder that the user takes back out of the Trash after a sync", async () => {
      server.clock = () => Date.now() + 3_600_000;
      const topic = server.addCollection({ name: "Topic" });
      const other = server.addCollection({ name: "Other" });
      addPapers(3, topic.id);
      await sync();
      const col = folder("Topic");
      trashFolder(col);
      await sync();

      later();
      restoreFolder(col);
      later();
      await server.api().deleteCollection(other.id);
      await sync();

      assert.equal(env.collections.has(col.id), true);
      assert.equal(col.itemIds.size, 3);
      const again = Array.from(server.collections.values()).find(
        (c) => c.name === "Topic",
      )!;
      for (const item of server.items.values()) {
        assert.deepEqual(item.collection_ids, [again.id]);
      }
      assert.deepEqual(getRestoredCollectionKeys(), []);
    });

    it("keeps a folder that the other computer took back out of the Trash", async () => {
      const topic = server.addCollection({ name: "Topic" });
      addPapers(3, topic.id);
      await sync();
      const col = folder("Topic");
      later();
      const otherComputer = server.api();
      await otherComputer.deleteCollection(topic.id);
      const { data: again } = await otherComputer.createCollection(
        "Topic",
        undefined,
        { zotero_collection_key: col.key, allow_resurrect: true },
      );
      for (const { id } of server.items.values()) {
        await otherComputer.updateItem(id, { collection_ids: [again.id] });
      }

      await sync();

      assert.equal(folder("Topic"), col);
      assert.equal(col.itemIds.size, 3);
      for (const item of server.items.values()) {
        assert.deepEqual(item.collection_ids, [again.id]);
      }
    });

    it("does not delete a folder that the database has lost when the user deletes a new one", async () => {
      await addFolders();
      await folder("Topic").eraseTx(); // which Zotero does not report
      trashFolder(env.addCollection({ name: "New", parentKey: root.key }));
      for (let i = 0; i < 2; i++) assert.equal((await sync()).errors, 0);
      assert.deepEqual(folderOf("On Topic"), ["Topic", "Topic"]);
    });

    it("tells miscite which folder is which, if need be at the second try", async () => {
      env.addCollection({ name: "Mine", parentKey: root.key });
      const added = ["Mine", "Theirs"].map((name) =>
        server.addCollection({ name }),
      );
      const keys = (): unknown[] => added.map((c) => c.zotero_collection_key);
      server.failure = (call) =>
        call === `updateCollection ${added[1].id}` ? httpError(500) : undefined;
      await sync();
      assert.deepEqual(keys(), [folder("Mine").key, undefined]);
      server.failure = () => undefined;
      await sync();
      assert.deepEqual(keys(), [folder("Mine").key, folder("Theirs").key]);
    });

    it("puts a system folder back, with its items, when the user deletes it", async () => {
      addPapers(3, READLIST_ID);
      await sync();
      trashFolder(folder("Readlist"));
      await sync();
      assert.equal(server.items.size, 3);
      assert.equal(folder("Readlist").itemIds.size, 3);

      // The same after the Trash was emptied: the folder is gone for good.
      await eraseFolder(folder("Readlist"));
      await sync();
      assert.equal(server.items.size, 3);
      assert.equal(folder("Readlist").itemIds.size, 3);
      for (const item of server.items.values()) {
        assert.deepEqual(item.collection_ids, [READLIST_ID]);
      }
    });

    for (const fullResync of [false, true]) {
      const next = fullResync ? "a Full Re-sync" : "the next sync";
      it(`uploads an item again with ${next} when the user puts it back or restores it`, async () => {
        addPapers(12);
        await sync();
        const unfiled = folder("Unfiled");
        takeOut(reference("Paper 01"), unfiled);
        trashItem(reference("Paper 02"));
        await sync();
        assert.equal(server.items.size, 10);

        later();
        putIn(reference("Paper 01"), unfiled);
        restoreItem(reference("Paper 02"));
        const res = await sync({ fullResync });

        assert.equal(res.errors, 0);
        assert.equal(res.created, 2);
        assert.equal(live().length, 12);
        assert.equal(server.items.size, 12);
        assert.deepEqual(getRestoredItemKeys(), []);
        assert.deepEqual(getRemovedItemKeys(), []);
      });

      it(`sends a reference again with ${next} that was put back after an older version had removed it`, async () => {
        addPapers(2);
        await sync();
        const item = reference("Paper 01");
        const unfiled = folder("Unfiled");
        takeOut(item, unfiled);
        await sync();
        setRemovedItemKeys([]); // older versions did not note it
        later();
        item.addToCollection(unfiled.id); // on a phone

        await sync({ fullResync });

        assert.equal(item.deleted, false);
        assert.ok(server.byTitle("Paper 01"));
        assert.equal(server.items.size, 2);
      });
    }

    for (const where of ["in Zotero", "on the website"]) {
      it(`sends a reference again that was deleted ${where} and put back after a sync that broke off`, async () => {
        addPapers(2);
        await sync();
        const item = reference("Paper 01");
        if (where === "in Zotero") trashItem(item);
        else await deleteOnWebsite("Paper 01");
        const { id } = server.addItem({ title: "New" });
        server.addFile(id, "paper.pdf", "PDF");
        server.failure = failingDownloads;
        assert.equal((await sync()).errors, 1);
        assert.equal(item.deleted, true);
        assert.equal(server.byTitle("Paper 01"), undefined);

        server.failure = () => undefined;
        later();
        item.deleted = false; // on a phone
        for (let i = 0; i < 2; i++) await sync();
        assert.equal(item.deleted, false);
        assert.ok(server.byTitle("Paper 01"));
      });
    }

    for (const [which, call] of [
      ["a reference", "updateItem"],
      ["a reference with a new note", "getItem"],
      ["a reference not yet linked", "createItem"],
    ] as const) {
      it(`follows a delete of ${which} that the list had just missed`, async () => {
        const isLinked = call !== "createItem";
        if (isLinked) server.addItem({ title: "Paper" });
        await sync();
        const item = isLinked
          ? reference("Paper")
          : addLocally({ title: "Paper" });
        if (call === "getItem") addNote(item, "<p>Mine</p>");
        else editLocally(item, { volume: "1" });
        later();
        // The request was made before the pull, but saved a moment later.
        const deleted_at = new Date().toISOString();
        during(call, () => {
          const id = server.byTitle("Paper")?.id ?? 1;
          server.items.delete(id);
          const { key: zotero_item_key } = item;
          server.deletedItems.push({ id, zotero_item_key, deleted_at });
        });

        assert.equal((await sync()).errors, 0);
        assert.equal((await sync()).deleted, 1);
        assert.equal(item.deleted, true);
        assert.equal(server.items.size, 0);
      });
    }

    it("sends a reference again that was put back on a phone, which only Zotero Sync reports", async () => {
      addPapers(2);
      await sync();
      const item = reference("Paper 01");
      const unfiled = folder("Unfiled");
      takeOut(item, unfiled);
      await sync();
      assert.equal(server.items.size, 1);

      later();
      item.addToCollection(unfiled.id);
      const ids = [`${unfiled.id}-${item.id}`];
      const fromSync = { skipAutoSync: true };
      handleDeleteNotification("add", "collection-item", ids, fromSync);
      await sync();

      assert.equal(item.deleted, false);
      assert.ok(server.byTitle("Paper 01"));
    });

    it("keeps a reference that the user takes out of the Trash after the other computer deleted it", async () => {
      addPapers(2);
      await sync();
      const item = reference("Paper 01");
      const topic = env.addCollection({ name: "Topic", parentKey: root.key });
      move(item, folder("Unfiled"), topic);
      await deleteOnWebsite("Paper 01"); // by the connector there
      item.deleted = true;
      const fromSync = { skipAutoSync: true };
      handleDeleteNotification("trash", "item", [item.id], fromSync);
      zoteroSyncFinishes();
      later();
      restoreItem(item);

      for (let i = 0; i < 2; i++) assert.equal((await sync()).deleted, 0);
      assert.equal(item.deleted, false);
      assert.ok(server.byTitle("Paper 01"));

      // That was then: another delete on the website is followed again.
      await deleteOnWebsite("Paper 01");
      await sync();
      assert.equal(item.deleted, true);
      assert.equal(server.items.size, 1);
    });

    it("waits for Zotero Sync before it moves anything to the Trash", async () => {
      addPapers(3);
      await sync();
      env.zoteroSyncCredentials = true;
      env.zoteroLastSync = new Date();
      const [taken, deleted] = ["Paper 01", "Paper 02"].map(reference);
      for (const title of ["Paper 01", "Paper 02"]) {
        await deleteOnWebsite(title);
      }
      editLocally(deleted, { volume: "1" });

      server.calls = [];
      for (let i = 0; i < 2; i++) {
        const res = await sync();
        assert.equal(res.awaitedDeletes, 2);
        assert.equal(live().length, 3);
        assert.equal(server.items.size, 1);
      }
      assert.ok(!server.calls.some((call) => call.startsWith("updateItem")));

      // On the other computer, the first one was only taken out of the folder.
      taken.removeFromCollection(folder("Unfiled").id);
      zoteroSyncFinishes();
      const res = await sync();
      assert.equal(res.awaitedDeletes, 0);
      assert.equal(taken.deleted, false);
      assert.equal(deleted.deleted, true);
      assert.equal(server.items.size, 1);
    });

    describe("of references that the user takes out of the folder while Zotero Sync is set up", () => {
      const takeOutPapers = (from: number, to: number): void => {
        later();
        for (let i = from; i <= to; i++) {
          const item = reference(`Paper ${String(i).padStart(2, "0")}`);
          takeOut(item, folder("Unfiled"));
        }
      };
      const zoteroSyncRuns = (): void => {
        later();
        env.zoteroSyncCredentials = true;
        env.zoteroLastSync = new Date();
      };

      it("wait until it has run, or for a day", async () => {
        addPapers(6);
        await sync();
        zoteroSyncRuns();
        takeOutPapers(1, 2);
        trashItem(reference("Paper 02"));
        for (let i = 0; i < 2; i++) {
          assert.equal((await sync()).awaitedDeletes, 1);
          assert.equal(server.items.size, 5);
        }
        zoteroSyncRuns();
        assert.equal((await sync()).awaitedDeletes, 0);
        assert.equal(server.items.size, 4);

        takeOutPapers(3, 3);
        assert.equal((await sync()).awaitedDeletes, 1);
        mock.timers.tick(24 * 3_600_000);
        assert.equal((await sync()).awaitedDeletes, 0);
        assert.equal(server.items.size, 3);
        assert.equal(live().length, 5);
      });

      it("wait together if they are many, for one question", async () => {
        addPapers(50);
        await sync();
        takeOutPapers(1, 15);
        zoteroSyncRuns();
        takeOutPapers(16, 30);
        const asked: number[] = [];
        const options = answering({
          confirmDeletes: async (count) => {
            asked.push(count);
            return "delete";
          },
        });
        assert.equal((await sync(options)).awaitedDeletes, 30);
        assert.deepEqual(asked, []);
        zoteroSyncRuns();
        assert.equal((await sync(options)).deleted, 30);
        assert.deepEqual(asked, [30]);
      });

      it("leave them as they are, whatever the website does meanwhile", async () => {
        addPapers(6);
        await sync();
        zoteroSyncRuns();
        takeOutPapers(1, 2);
        editOnWebsite("Paper 01", { notes: "Typed meanwhile" });
        await deleteOnWebsite("Paper 02");
        const options = answering({
          confirmDeletes: async () => assert.fail("not yet"),
        });
        for (let i = 0; i < 2; i++) await sync(options);
        assert.equal(live().length, 6);
        assert.deepEqual(reference("Paper 01").getCollections(), []);

        putIn(reference("Paper 01"), folder("Unfiled"));
        await sync();
        const [note] = reference("Paper 01").getNotes();
        assert.equal(env.items.get(note)!.getNote(), "<p>Typed meanwhile</p>");
        assert.equal(server.items.size, 5);
      });
    });

    for (const isFast of [false, true]) {
      const how = isFast
        ? "seems to be over because the computer's clock is fast"
        : "has never finished here";
      it(`waits for a Zotero Sync that ${how}`, async () => {
        if (isFast) server.clock = () => Date.now() - 3_600_000;
        addPapers(2);
        await sync();
        env.zoteroSyncCredentials = true;
        env.zoteroLastSync = isFast && new Date();
        await deleteOnWebsite("Paper 01");
        assert.equal((await sync()).awaitedDeletes, 1);
        assert.equal(live().length, 2);
      });
    }

    it("passes the delete on of a reference that arrives here in the Trash already", async () => {
      await sync();
      env.zoteroSyncCredentials = true;
      env.zoteroLastSync = new Date();
      // Added and trashed on the other computer, whose connector is not running
      server.addItem({ title: "Paper", zotero_item_key: "OTHERPC1" });
      assert.equal((await sync()).awaitedItems, 1);
      env.addItem({
        key: "OTHERPC1",
        fields: { title: "Paper" },
        deleted: true,
      });
      zoteroSyncFinishes();
      for (const awaited of [0, 0]) {
        assert.equal((await sync()).awaitedItems, awaited);
      }
      assert.equal(server.items.size, 0);
      assert.equal(references().length, 1);
    });

    it("does not delete on miscite what the other computer has just taken out of the Trash", async () => {
      addPapers(2);
      await sync();
      const item = reference("Paper 01");
      const { id, zotero_item_key } = server.byTitle("Paper 01")!;
      item.deleted = true; // on the other computer, and Zotero Sync brought it
      await sync();
      assert.equal(server.items.has(id), false);
      env.zoteroSyncCredentials = true;
      env.zoteroLastSync = new Date();

      later();
      const otherComputer = server.api();
      await otherComputer.createItem({
        title: "Paper 01",
        zotero_item_key,
        allow_resurrect: true,
      });
      for (let i = 0; i < 3; i++) assert.equal((await sync()).awaitedItems, 1);
      assert.ok(server.byTitle("Paper 01"));

      item.deleted = false;
      zoteroSyncFinishes();
      await sync();
      await sync();
      assert.equal(item.deleted, false);
      assert.equal(server.items.size, 2);
      assert.equal(references().length, 2);
    });

    it("leaves alone what was deleted on miscite and is outside of the folder", async () => {
      const item = env.addItem({
        key: "OUTSIDE1",
        fields: { title: "Taken out on the other computer" },
      });
      server.deletedItems.push({
        id: 1,
        zotero_item_key: "OUTSIDE1",
        deleted_at: server.now(),
      });
      assert.equal((await sync()).deleted, 0);
      assert.equal(item.deleted, false);
    });

    it("does not bring back what was deleted because a lagging Zotero Sync delivers it", async () => {
      await sync();
      server.deletedCollections.push({
        id: 2,
        zotero_collection_key: "LAGGING2",
        deleted_at: server.now(),
      });
      const topic = env.addCollection({
        key: "LAGGING2",
        name: "Topic",
        parentKey: root.key,
      });
      server.deletedItems.push({
        id: 1,
        zotero_item_key: "LAGGING1",
        deleted_at: server.now(),
      });
      later();
      const item = env.addItem({
        key: "LAGGING1",
        fields: { title: "Deleted on the other computer" },
      });
      const unfiled = folder("Unfiled");
      item.addToCollection(unfiled.id);
      const fromSync = { skipAutoSync: true };
      const ids = [`${unfiled.id}-${item.id}`];
      handleDeleteNotification("add", "collection-item", ids, fromSync);
      handleDeleteNotification("modify", "item", [item.id], fromSync);
      handleDeleteNotification("modify", "collection", [topic.id], fromSync);

      await sync();

      assert.equal(server.items.size, 0);
      assert.equal(item.deleted, true);
      assert.deepEqual(folderNames(), ["Readlist", "Unfiled"]);
      assert.equal(env.collections.has(topic.id), false);
    });
  });

  describe("large or accidental deletes", () => {
    const deleteThirty = async (): Promise<void> => {
      addPapers(80);
      await sync();
      for (let i = 1; i <= 30; i++) {
        trashItem(reference(`Paper ${String(i).padStart(2, "0")}`));
      }
    };

    it("holds them back in the background and still syncs everything else", async () => {
      await deleteThirty();
      server.addItem({ title: "New on the website" });

      const res = await sync();

      assert.equal(res.heldDeletes, 30);
      assert.equal(res.deleted, 0);
      assert.equal(server.items.size, 81);
      assert.ok(live().includes("New on the website"));
      assert.equal((await sync()).heldDeletes, 30);
    });

    it("asks from 20 references on, and warns if one has a note that only the website has", async () => {
      addPapers(80);
      await sync();
      const trash = (from: number, to: number): void => {
        for (let i = from; i <= to; i++) {
          trashItem(reference(`Paper ${String(i).padStart(2, "0")}`));
        }
      };
      trash(1, 19);
      assert.equal((await sync()).deleted, 19);

      trash(20, 39);
      editOnWebsite("Paper 30", { notes: "A thought" });
      const asked: unknown[] = [];
      const confirmDeletes: SyncPrompts["confirmDeletes"] = async (
        ...about
      ) => {
        asked.push(about);
        return "later";
      };
      assert.equal((await sync(answering({ confirmDeletes }))).deleted, 0);
      assert.deepEqual(asked, [[20, "item", true]]);
    });

    it("asks sooner in a small library, once half of it is gone", async () => {
      const trash = async (count: number, all: number) => {
        for (let i = live().length; i < all; i++) {
          addLocally({ title: `Paper ${i}, one of ${all}` });
        }
        await sync();
        const alive = references().filter((item) => !item.deleted);
        alive.slice(0, count).forEach(trashItem);
        return sync();
      };
      assert.equal((await trash(4, 8)).deleted, 4);
      assert.equal((await trash(5, 11)).deleted, 5);
      assert.equal((await trash(5, 10)).heldDeletes, 5);
      assert.equal(server.items.size, 10);
    });

    for (const what of ["PDF", "note"]) {
      const when =
        what === "PDF"
          ? "while a sync was sending"
          : "while it waited for the answer";
      it(`warns before it deletes many references, if miscite got a ${what} ${when}`, async () => {
        addPapers(6);
        await sync();
        const { id } = server.byTitle("Paper 01")!;
        if (what === "PDF") {
          editLocally(reference("Paper 01"), { volume: "1" });
          during("updateItem", () => server.addFile(id, "paper.pdf", "PDF"));
          await sync();
        }
        references().forEach(trashItem);
        if (what === "note") {
          editOnWebsite("Paper 01", { notes: "A thought" });
          assert.equal((await sync()).heldDeletes, 6);
        }

        const asked: unknown[] = [];
        const confirmDeletes: SyncPrompts["confirmDeletes"] = async (
          ...about
        ) => {
          asked.push(about);
          return "later";
        };
        await sync(answering({ confirmDeletes }));
        assert.deepEqual(asked, [[6, "item", true]]);
      });
    }

    it("gets what the website changed meanwhile once the user takes one out of the Trash", async () => {
      await deleteThirty();
      editOnWebsite("Paper 01", { abstract: "Typed meanwhile" });
      server.calls = [];
      for (let i = 0; i < 2; i++) await sync();
      assert.equal(server.calls.join().includes("getItem"), false);

      restoreItem(reference("Paper 01"));
      assert.equal((await sync()).heldDeletes, 29);
      const { fields } = reference("Paper 01");
      assert.equal(fields.abstractNote, "Typed meanwhile");
    });

    it("deletes them once the user confirms", async () => {
      await deleteThirty();
      const asked: number[] = [];
      const res = await sync(
        answering({
          confirmDeletes: async (count) => {
            asked.push(count);
            return "delete";
          },
        }),
      );
      assert.deepEqual(asked, [30]);
      assert.equal(res.heldDeletes, 0);
      assert.equal(server.items.size, 50);
    });

    it("brings them back when the user wants to keep them", async () => {
      await deleteThirty();
      // Purged ones as well, on a computer where Zotero Sync would normally
      // deliver the missing items.
      env.zoteroSyncUserID = 7;
      await reference("Paper 01").eraseTx();

      const res = await sync(answering({ confirmDeletes: async () => "keep" }));

      assert.equal(res.errors, 0);
      assert.equal(res.heldDeletes, 0);
      assert.equal(live().length, 80);
      assert.equal(server.items.size, 80);
      assert.equal(folder("Unfiled").itemIds.size, 80);
      assert.equal((await sync()).heldDeletes, 0);
      assert.equal(server.items.size, 80);
    });

    it("keeps waiting for an answer although more references have been added", async () => {
      addPapers(10);
      await sync();
      for (let i = 1; i <= 5; i++) trashItem(reference(`Paper 0${i}`));
      assert.equal((await sync()).heldDeletes, 5);

      addLocally({ title: "One more" }); // five are less than half then
      for (let i = 0; i < 2; i++) {
        const res = await sync();
        assert.equal(res.deleted, 0);
        assert.equal(res.heldDeletes, 5);
      }
      assert.equal(server.items.size, 11);
    });

    it("brings back all others when one reference cannot be saved, and that one later", async () => {
      await deleteThirty();
      const stuck = reference("Paper 05");
      stuck.saveTxError = new Error("Zotero is busy");
      const res = await sync(answering({ confirmDeletes: async () => "keep" }));
      assert.equal(res.errors, 1);
      assert.equal(live().length, 79);

      await sync(); // nobody has to answer again
      assert.equal(server.items.size, 80);
      stuck.saveTxError = undefined;
      assert.equal((await sync()).errors, 0);
      assert.equal(live().length, 80);
      assert.equal(server.items.size, 80);
    });

    it("still brings back what miscite has lost while it waited for the answer", async () => {
      const setBack = server.backup();
      await deleteThirty();
      assert.equal((await sync()).heldDeletes, 30);
      setBack();
      server.nextId = 5000;
      assert.equal((await sync({ fullResync: true })).heldDeletes, 30);

      await sync(answering({ confirmDeletes: async () => "keep" }));
      assert.equal(live().length, 80);
      assert.equal(server.items.size, 80);
    });

    it("downloads PDFs again that were deleted for good, if the user wants to keep them", async () => {
      addPapers(6);
      for (const { id } of server.items.values()) {
        server.addFile(id, "paper.pdf", `PDF ${id}`);
      }
      await sync();
      for (const item of references()) {
        const { id, key } = env.items.get(item.attachments.pop()!)!;
        await env.items.get(id)!.eraseTx();
        handleDeleteNotification("delete", "item", [id], { [id]: { key } });
      }
      assert.equal((await sync()).heldDeletes, 6);

      await sync(answering({ confirmDeletes: async () => "keep" }));
      assert.equal(fileCount(), 6);
      assert.equal(server.files.size, 6);
    });

    it("asks before it deletes many PDFs whose references stay", async () => {
      addPapers(40);
      for (const { id } of server.items.values()) {
        server.addFile(id, "paper.pdf", `PDF ${id}`);
      }
      await sync();
      for (const item of references()) {
        trashItem(env.items.get(item.getAttachments()[0])!);
      }
      await sync();
      assert.equal(server.files.size, 40);

      const asked: unknown[] = [];
      const confirmDeletes: SyncPrompts["confirmDeletes"] = async (
        ...about
      ) => {
        asked.push(about);
        return asked.length === 1 ? "keep" : "delete";
      };
      await sync(answering({ confirmDeletes }));
      assert.equal(fileCount(), 40);
      assert.equal(server.files.size, 40);

      for (const item of references()) {
        trashItem(env.items.get(item.getAttachments()[0])!);
      }
      await sync(answering({ confirmDeletes }));
      assert.deepEqual(asked, [
        [40, "file", false],
        [40, "file", false],
      ]);
      assert.equal(server.files.size, 0);
      assert.equal(server.items.size, 40);
    });

    for (const what of ["note", "PDF"]) {
      it(`asks before it deletes a reference with a ${what} that only the website has`, async () => {
        addPapers(4);
        await sync();
        const item = reference("Paper 01");
        for (const i of [1, 2, 3]) trashItem(reference(`Paper 0${i}`));
        const [noted, plain] = [1, 2].map(
          (i) => server.byTitle(`Paper 0${i}`)!,
        );
        editOnWebsite(plain.title, { abstract: "Found by miscite" });
        const found = server.addFile(plain.id, "auto.pdf", "Found by miscite");
        server.files.get(found.id)!.file.source = "auto_download";
        if (what === "PDF") server.addFile(noted.id, "paper.pdf", "PDF");
        else editOnWebsite(noted.title, { notes: "A thought" });

        const res = await sync();
        assert.equal(res.deleted, 2);
        assert.equal(res.heldDeletes, 1);
        assert.ok(server.items.has(noted.id));

        const asked: unknown[] = [];
        const confirmDeletes: SyncPrompts["confirmDeletes"] = async (
          ...about
        ) => {
          asked.push(about);
          return "keep";
        };
        await sync(answering({ confirmDeletes }));
        assert.deepEqual(asked, [[1, "item", true]]);
        assert.equal(item.deleted, false);
        assert.equal(item.getNotes().length, what === "note" ? 1 : 0);
        assert.deepEqual(contents(item), what === "note" ? [] : ["PDF"]);

        trashItem(item);
        assert.equal((await sync()).deleted, 1);
        assert.deepEqual(live(), ["Paper 04"]);
      });
    }

    it("deletes a reference later that miscite cannot show, and syncs all others", async () => {
      addPapers(4);
      await sync();
      const { id } = server.byTitle("Paper 01")!;
      for (const i of [1, 2]) trashItem(reference(`Paper 0${i}`));
      server.addItem({ title: "New on the website" });
      server.failure = (call) =>
        call === `getItem ${id}` ? httpError(500) : undefined;

      const res = await sync();
      assert.deepEqual([res.deleted, res.errors, res.heldDeletes], [1, 1, 0]);
      assert.ok(server.items.has(id));
      assert.deepEqual(live(), ["New on the website", "Paper 03", "Paper 04"]);

      server.failure = () => undefined;
      assert.equal((await sync()).deleted, 1);
      assert.equal(server.items.has(id), false);
    });

    it("brings a reference that is gone for good back as it was", async () => {
      const creators = [
        { creatorType: "author", firstName: "Ann", lastName: "Adams" },
        { creatorType: "editor", firstName: "Eve", lastName: "Editor" },
      ];
      const fields = {
        title: "Trust and power",
        bookTitle: "Handbook of Trust",
        date: "2019-05-01",
        volume: "3",
        pages: "10-20",
        publisher: "A Press",
        extra: "My own line",
      };
      const item = addLocally(fields, { itemType: "bookSection", creators });
      addNote(item, "<p>My note</p>");
      addPdf(item, "chapter.pdf", "PDF");
      addPapers(5);
      await sync();
      for (const ref of references()) await eraseItem(ref);
      assert.equal((await sync()).heldDeletes, 6);

      await sync(answering({ confirmDeletes: async () => "keep" }));

      const back = reference("Trust and power");
      assert.notEqual(back, item);
      assert.equal(back.itemType, "bookSection");
      assert.deepEqual(back.fields, fields);
      assert.deepEqual(back.creators, creators);
      assert.deepEqual(contents(back), ["PDF"]);
      assert.equal(env.items.get(back.notes[0])!.getNote(), "<p>My note</p>");
    });

    const thirtyInFolders = async (): Promise<void> => {
      const topic = server.addCollection({ name: "Topic" });
      const sub = server.addCollection({ name: "Topic / Sub" });
      addPapers(15, topic.id);
      addPapers(15, sub.id);
      for (const { id } of server.items.values()) {
        server.addFile(id, "paper.pdf", `PDF ${id}`);
      }
      await sync();
      assert.equal(fileCount(), 30);
    };
    const removals: Record<string, () => Promise<void>> = {
      'with "Delete Collection and Items"': async () => {
        for (const item of references()) trashItem(item);
        trashFolder(folder("Topic"));
      },
      "and then the Trash emptied": async () => {
        const topic = folder("Topic");
        trashFolder(topic);
        await eraseFolder(topic);
        for (const item of references()) await eraseItem(item);
      },
    };
    for (const [how, remove] of Object.entries(removals)) {
      it(`holds back the folders and PDFs of references deleted ${how}`, async () => {
        await thirtyInFolders();
        const files = getFileKeyMap();
        zoteroSyncFinishes();
        await remove();
        for (let i = 0; i < 2; i++) {
          assert.equal((await sync()).heldDeletes, 30);
          assert.equal(server.items.size, 30);
          assert.equal(server.files.size, 30);
          assert.ok(folderNames().includes("Topic / Sub"));
          assert.deepEqual(getFileKeyMap(), files);
        }

        const keep = answering({ confirmDeletes: async () => "keep" });
        assert.equal((await sync(keep)).errors, 0);
        await sync();

        assert.equal(live().length, 30);
        assert.equal(fileCount(), 30);
        assert.equal(folder("Topic").itemIds.size, 15);
        assert.equal(folder("Sub").itemIds.size, 15);
        assert.equal(folder("Sub").parentKey, folder("Topic").key);
        for (const { name, ...stored } of server.collections.values()) {
          const { key } = folder(name.split(" / ").pop()!);
          assert.equal(stored.zotero_collection_key, key);
        }
        assert.equal(server.items.size, 30);
        assert.equal(server.files.size, 30);
        assert.deepEqual(folderNames(), [
          "Readlist",
          "Topic",
          "Topic / Sub",
          "Unfiled",
        ]);
      });
    }

    it("deletes the folders as well once the user confirms", async () => {
      await thirtyInFolders();
      await removals["and then the Trash emptied"]();
      await sync(); // held
      await sync(answering({ confirmDeletes: async () => "delete" }));
      assert.equal(server.items.size, 0);
      assert.deepEqual(folderNames(), ["Readlist", "Unfiled"]);
    });

    it("leaves items alone that were taken out of the folder until the user decides", async () => {
      addPapers(80);
      await sync();
      const unfiled = folder("Unfiled");
      for (let i = 11; i <= 40; i++) takeOut(reference(`Paper ${i}`), unfiled);

      assert.equal((await sync()).heldDeletes, 30);
      assert.equal(server.items.size, 80);
      assert.equal(unfiled.itemIds.size, 50);
    });

    it("does not ask on the second computer about what the first one deleted", async () => {
      await deleteThirty();
      later();
      for (let i = 1; i <= 30; i++) {
        const title = `Paper ${String(i).padStart(2, "0")}`;
        await server.api().deleteItem(server.byTitle(title)!.id);
      }
      const res = await sync();
      assert.equal(res.heldDeletes, 0);
      assert.equal(res.errors, 0);
      assert.equal(Object.keys(getKeyMap("itemKeyMap")).length, 50);
    });

    it("does not count items as deleted while Zotero Sync is still downloading them", async () => {
      addPapers(12);
      await sync();
      env.items.clear(); // a new database that Zotero Sync has begun to fill
      env.zoteroSyncInProgress = true;

      const res = await sync();

      assert.equal(res.heldDeletes, 0);
      assert.equal(server.items.size, 12);
      // The download stopped half-way: too much is missing to believe it.
      env.zoteroSyncInProgress = false;
      assert.equal((await sync()).heldDeletes, 12);
      assert.equal(server.items.size, 12);
    });
  });

  describe("a database restored from a backup", () => {
    it("uploads again what the miscite server has lost", async () => {
      addPapers(2);
      server.addFile(server.byTitle("Paper 01")!.id, "paper.pdf", "PDF");
      await sync();
      const topic = server.addCollection({ name: "Added today" });
      for (let i = 1; i <= 3; i++) {
        const collection_ids = [topic.id];
        const { id } = server.addItem({ title: `New ${i}`, collection_ids });
        server.addFile(id, "paper.pdf", `PDF ${i}`);
      }
      await sync();
      server.collections.delete(topic.id);
      server.files.clear();
      for (const i of [1, 2, 3]) {
        server.items.delete(server.byTitle(`New ${i}`)!.id);
      }

      assert.equal((await sync()).errors, 0);

      assert.equal(live().length, 5);
      assert.equal(folder("Added today").itemIds.size, 3);
      assert.equal(server.items.size, 5);
      assert.equal(server.files.size, 3);
      assert.ok(folderNames().includes("Added today"));

      // Where nothing else has changed, a Full Re-sync notices it.
      const { id } = server.byTitle("Paper 01")!;
      server.items.delete(id);
      assert.equal((await sync({ fullResync: true })).errors, 0);
      assert.equal(live().length, 5);
      assert.equal(server.items.size, 5);
      assert.ok(server.byTitle("Paper 01"));
      assert.equal(server.files.size, 4);
    });

    it("keeps the PDFs and edits that a server set back to a backup does not have", async () => {
      const topic = server.addCollection({ name: "Topic" });
      server.addItem({ title: "Teh Paper", abstract: "Old" });
      await sync();
      const setBack = server.backup();
      const item = reference("Teh Paper");
      const pdf = addPdf(item, "paper.pdf", "PDF");
      move(item, folder("Unfiled"), folder("Topic"));
      editLocally(item, { title: "The Paper", volume: "3" });
      editOnWebsite("Teh Paper", { abstract: "New" });
      await sync();
      assert.deepEqual(server.fileTexts(), ["PDF"]);

      setBack();
      for (let i = 0; i < 2; i++) await sync({ fullResync: true });

      assert.equal(pdf.deleted, false);
      assert.equal(item.getField("title"), "The Paper");
      assert.equal(item.getField("abstractNote"), "New");
      const stored = server.byTitle("The Paper")!;
      assert.equal(stored.abstract, "New");
      assert.equal(stored.payload.zotero_volume, "3");
      assert.deepEqual(server.fileTexts(stored.id), ["PDF"]);
      assert.equal(server.items.size, 1);
      assert.deepEqual(item.getCollections(), [folder("Topic").id]);
      assert.deepEqual(stored.collection_ids, [topic.id]);
    });

    for (const isOld of [false, true]) {
      const which = isOld ? "an older server" : "the server";
      it(`takes a new reference for what it is, although it has the number of a lost one, with ${which}`, async () => {
        server.isOld = isOld;
        await sync();
        const setBack = server.backup();
        const mine = addLocally({ title: "Newer than the backup" });
        const pdf = addPdf(mine, "paper.pdf", "PDF");
        await sync();
        const { id } = server.byTitle("Newer than the backup")!;
        const [fileId] = server.files.keys();

        setBack();
        later();
        assert.equal(server.addItem({ title: "Another paper" }).id, id);
        // The same file, under its old number, but of yet another reference
        const third = server.addItem({ title: "Third paper" });
        server.nextId = fileId;
        assert.equal(server.addFile(third.id, "3.pdf", "PDF").id, fileId);
        server.nextId = 5000;
        for (let i = 0; i < 3; i++) await sync();

        assert.equal(mine.getField("title"), "Newer than the backup");
        assert.equal(pdf.deleted, false);
        assert.deepEqual(live(), [
          "Another paper",
          "Newer than the backup",
          "Third paper",
        ]);
        assert.deepEqual(contents(mine), ["PDF"]);
        assert.deepEqual(contents(reference("Another paper")), []);
        assert.deepEqual(contents(reference("Third paper")), ["PDF"]);
        assert.equal(server.items.size, 3);
        const again = server.byTitle("Newer than the backup")!;
        assert.deepEqual(server.fileTexts(again.id), ["PDF"]);
        assert.deepEqual(server.fileTexts(third.id), ["PDF"]);
      });
    }

    it("asks before it deletes another reference that has the number of a lost one", async () => {
      addPapers(3);
      await sync();
      const mine = reference("Paper 01");
      const { id } = server.byTitle("Paper 01")!;
      server.items.delete(id);
      later();
      server.addItem({ id, title: "Another paper" });
      trashItem(mine);

      assert.equal((await sync()).heldDeletes, 1);
      assert.ok(server.byTitle("Another paper"));

      await sync(answering({ confirmDeletes: async () => "keep" }));
      await sync();
      assert.deepEqual(live(), [
        "Another paper",
        "Paper 01",
        "Paper 02",
        "Paper 03",
      ]);
      assert.equal(server.items.size, 4);
    });

    it("does not write into another reference that gets the number while a sync is sending", async () => {
      addPapers(1);
      await sync();
      const mine = reference("Paper 01");
      editLocally(mine, { volume: "3" });
      during("updateItem", () => {
        const { id } = server.byTitle("Paper 01")!;
        server.items.delete(id);
        const zotero_item_key = "OTHERPC1";
        server.addItem({ id, title: "Another paper", zotero_item_key });
      });
      for (let i = 0; i < 2; i++) assert.equal((await sync()).errors, 0);
      assert.deepEqual(live(), ["Another paper", "Paper 01"]);
      assert.equal(server.items.size, 2);
      assert.deepEqual(server.byTitle("Another paper")!.payload, {});
      assert.equal(server.byTitle("Paper 01")!.payload.zotero_volume, "3");
    });

    it("keeps an edit of a reference that miscite had to enter anew with its Zotero key", async () => {
      addPapers(1);
      await sync();
      const item = reference("Paper 01");
      editLocally(item, { title: "Renamed" });
      editOnWebsite("Paper 01", { abstract: "New", created_at: server.now() });
      await sync();
      assert.equal(item.getField("title"), "Renamed");
      assert.equal(item.getField("abstractNote"), "New");
      assert.equal(server.byTitle("Renamed")!.abstract, "New");
      assert.equal(server.items.size, 1);
    });

    it("recognizes a reference that was linked before snapshots existed, and no other one", async () => {
      const mine = ["One", "Two"].map((title) =>
        addLocally({ title, DOI: `10.1/${title.toLowerCase()}` }),
      );
      await sync();
      setItemSyncSnapshot({}); // the first versions had none, and no keys
      for (const item of server.items.values()) item.zotero_item_key = null;
      editOnWebsite("One", { doi: "10.1/corrected" });
      editOnWebsite("Two", { doi: "10.2/other", title: "Another paper" });
      for (let i = 0; i < 2; i++) await sync();

      assert.equal(mine[0].getField("DOI"), "10.1/corrected");
      assert.equal(mine[1].getField("title"), "Two");
      assert.equal(mine[1].getField("DOI"), "10.1/two");
      assert.deepEqual(live(), ["Another paper", "One", "Two"]);
      assert.equal(server.items.size, 3);
    });

    it("notices a lost state file without sending every reference again", async () => {
      addPapers(3);
      const mine = addLocally(
        { title: "Mine", volume: "3", date: "2019-05-01" },
        { creators: [{ creatorType: "editor", name: "WHO" }] },
      );
      addNote(mine, "<p>A <b>note</b></p>");
      addPdf(mine, "paper.pdf", "PDF");
      await sync();
      await flushSyncState();
      env.files.delete(getSyncStateFilePath()!);
      resetSyncStateStore();
      server.calls = [];

      const res = await sync();

      assert.equal(res.errors, 0);
      assert.deepEqual(
        server.calls.filter((call) => /^(create|update|upload)/.test(call)),
        [],
      );
      assert.equal(live().length, 4);
      assert.equal(server.items.size, 4);
      assert.equal(mine.getNotes().length, 1);
      assert.equal(mine.getAttachments().length, 1);
    });

    /** Zotero does this by itself when it finds its database damaged. */
    const restoreYesterday = async (): Promise<void> => {
      addPapers(40);
      await sync();
      const { id } = server.addCollection({ name: "Added today" });
      for (let i = 1; i <= 8; i++) {
        const collection_ids = [i === 1 ? UNFILED_ID : id];
        server.addItem({ title: `New ${i}`, collection_ids });
      }
      await sync();
      assert.equal(live().length, 48);
      for (let i = 1; i <= 8; i++) {
        const item = reference(`New ${i}`);
        folder("Unfiled").itemIds.delete(item.id);
        env.items.delete(item.id);
      }
      env.collections.delete(folder("Added today").id);
    };

    it("does not delete on miscite what the backup does not have yet", async () => {
      await restoreYesterday();
      const res = await sync();
      assert.equal(res.heldDeletes, 8);
      assert.equal(res.deleted, 0);
      assert.equal(server.items.size, 48);
      assert.ok(folderNames().includes("Added today"));

      await sync(answering({ confirmDeletes: async () => "keep" }));
      assert.equal(live().length, 48);
      assert.equal(folder("Added today").itemIds.size, 7);
      assert.equal(server.items.size, 48);
    });

    it("lets Zotero Sync bring it back first, and then asks about the rest", async () => {
      await restoreYesterday();
      zoteroSyncFinishes();
      env.zoteroLastSync = false;
      assert.equal((await sync()).heldDeletes, 0);
      assert.equal(server.items.size, 48);
      assert.equal(live().length, 40);

      const delivered = env.addItem({
        key: server.byTitle("New 1")!.zotero_item_key!,
        fields: { title: "New 1" },
      });
      delivered.addToCollection(folder("Unfiled").id);
      zoteroSyncFinishes();
      const res = await sync(
        answering({
          confirmDeletes: async (count) => (count === 7 ? "keep" : "later"),
        }),
      );
      assert.equal(res.errors, 0);
      assert.equal(live().length, 48);
      assert.equal(server.items.size, 48);
      assert.equal(folder("Added today").itemIds.size, 7);
    });
  });

  describe("a missing folder or another account", () => {
    it("pauses while the miscite.review folder is in the Trash, and goes on when it is back", async () => {
      server.addCollection({ name: "Topic" });
      addPapers(3);
      await sync();
      trashFolder(root);

      await assert.rejects(sync(), { reason: "root-trashed" });
      await assert.rejects(sync(answering({})), { reason: "root-trashed" });
      assert.equal(server.items.size, 3);
      assert.equal(live().length, 3);

      for (const col of env.collections.values()) col.deleted = false;
      const res = await sync();
      assert.equal(res.deleted, 0);
      assert.equal(server.items.size, 3);
      assert.equal(
        Array.from(server.collections.values()).some((c) => c.name === "Topic"),
        true,
      );
    });

    it("downloads the library again into an empty Zotero database, but only when asked", async () => {
      const topic = server.addCollection({ name: "Topic" });
      addPapers(12, topic.id);
      await sync();
      env.items.clear();
      env.collections.clear();
      // The old folder ID now belongs to something else.
      const mine = env.addCollection({
        id: root.id,
        key: "MYFOLDER",
        name: "My own folder",
      });

      await assert.rejects(sync(), { reason: "root-missing" });
      assert.equal(server.items.size, 12);

      const res = await sync(answering({}));
      assert.equal(res.errors, 0);
      assert.equal(res.created, 12);
      assert.equal(server.items.size, 12);
      assert.equal(folder("Topic").itemIds.size, 12);
      assert.equal(mine.getDescendents().length, 0);
    });

    it("brings everything back after the folder was erased, also with Zotero Sync", async () => {
      const topic = server.addCollection({ name: "Topic" });
      addPapers(12, topic.id);
      await sync();
      zoteroSyncFinishes();
      await eraseItem(reference("Paper 01"));
      await eraseFolder(root);

      await assert.rejects(sync(), { reason: "root-missing" });
      const res = await sync(answering({}));

      assert.equal(res.errors, 0);
      assert.equal(live().length, 12);
      assert.equal(folder("Topic").itemIds.size, 12);
      assert.equal(server.items.size, 12);
      await sync();
      assert.deepEqual(folderNames(), ["Readlist", "Topic", "Unfiled"]);
    });

    for (const isInterrupted of [false, true]) {
      const how = isInterrupted ? "even if the connection breaks" : "with PDFs";
      it(`takes the references out of the Trash that went there with the folder, ${how}`, async () => {
        addPapers(4); // so few that nobody would ask before deleting them
        for (const { id } of server.items.values()) {
          server.addFile(id, "paper.pdf", `PDF ${id}`);
        }
        await sync();
        const before = references();
        for (const item of before) trashItem(item);
        trashFolder(root);
        await assert.rejects(sync(), { reason: "root-trashed" });
        await eraseFolder(root);
        await assert.rejects(sync(), { reason: "root-missing" });

        if (isInterrupted) {
          const offline = httpError(0);
          server.pageSize = 2;
          let pages = 0;
          server.failure = (call) =>
            call.startsWith("listItems") && ++pages > 1 ? offline : undefined;
          await assert.rejects(sync(answering({})), offline);
          assert.equal(live().length, 2);
          server.failure = () => undefined;
        } else {
          assert.equal((await sync(answering({}))).errors, 0);
        }
        for (let i = 0; i < 2; i++) await sync();

        assert.equal(live().length, 4);
        assert.deepEqual(references(), before);
        assert.equal(fileCount(), 4);
        assert.equal(folder("Unfiled").itemIds.size, 4);
        assert.equal(server.items.size, 4);
        assert.equal(server.files.size, 4);
        assert.deepEqual(getRestoredItemKeys(), []);
      });
    }

    it("leaves what miscite has lost in the Trash after the folder was erased", async () => {
      addPapers(2);
      await sync();
      const [kept, lost] = references();
      for (const item of [kept, lost]) trashItem(item);
      trashFolder(root);
      await eraseFolder(root);
      server.items.delete(server.byTitle("Paper 02")!.id);
      await sync(answering({}));
      assert.equal(kept.deleted, false);
      assert.equal(lost.deleted, true);
      assert.deepEqual(getRestoredItemKeys(), []);
    });

    it("deletes on miscite what the user trashed before the first sync had ended", async () => {
      addPapers(3);
      const offline = httpError(0);
      server.failure = () => (server.calls.length > 9 ? offline : undefined);
      await assert.rejects(sync(), offline);
      server.failure = () => undefined;
      const [item] = references();
      const title = item.getField("title");
      trashItem(item);
      for (let i = 0; i < 2; i++) await sync();
      assert.equal(item.deleted, true);
      assert.equal(server.byTitle(title), undefined);
      assert.equal(live().length, 2);
    });

    it("waits for Zotero Sync to fill an empty database", async () => {
      addPapers(12);
      await sync();
      env.items.clear();
      env.collections.clear();
      env.zoteroSyncCredentials = true;
      const reason = "zotero-sync-first";
      await assert.rejects(sync(), { reason });
      await assert.rejects(sync(answering({})), { reason });
      assert.equal(live().length, 0);

      zoteroSyncFinishes(); // but brought nothing
      assert.equal((await sync(answering({}))).created, 12);
      assert.equal(server.items.size, 12);
    });

    it("keeps the folders on miscite when another computer has made a new miscite.review folder", async () => {
      const topic = server.addCollection({ name: "Topic" });
      addPapers(3, topic.id);
      await sync();
      env.zoteroSyncUserID = 7;
      await eraseFolder(root);
      await restartZotero();
      const fresh = env.addCollection({ name: "miscite.review" });
      const again = env.addCollection({ name: "Topic", parentKey: fresh.key });
      for (const item of references()) item.addToCollection(again.id);

      const res = await sync();

      assert.equal(res.errors, 0);
      assert.equal(res.deleted, 0);
      assert.ok(server.collections.has(topic.id));
      assert.equal(server.items.size, 3);
      assert.equal(again.itemIds.size, 3);
      assert.equal(getKeyMap("collectionKeyMap")[`m${topic.id}`], again.key);
    });

    it("waits for Zotero Sync on a new computer instead of adding everything twice", async () => {
      addPapers(3);
      for (const item of server.items.values()) {
        item.zotero_item_key = `OTHERPC${item.id % 10}`;
      }
      env.zoteroSyncCredentials = true; // set up, but it has never run here
      const res = await sync();
      assert.equal(res.created, 0);
      assert.equal(res.awaitedItems, 3);
      assert.equal(references().length, 0);
    });

    it("keeps syncing with a folder that the user renamed", async () => {
      addPapers(1);
      await sync();
      root.name = "Imported from miscite";
      addPapers(2);
      const res = await sync();
      assert.equal(res.created, 2);
      assert.equal(folder("Unfiled").parentKey, root.key);
    });

    it("stops when the token belongs to another account", async () => {
      const topic = server.addCollection({ name: "Topic" });
      addPapers(3, topic.id);
      await sync();
      await restartZotero();
      const other = new FakeServer();
      other.userId = "u2";
      server = other;

      await assert.rejects(sync(), { reason: "account-changed" });
      const emails: string[] = [];
      const answer = async (email: string) => {
        emails.push(email);
        return emails.length > 1;
      };
      const options = answering({ confirmAccountChange: answer });
      await assert.rejects(sync(options), { reason: "account-changed" });
      assert.deepEqual(emails, ["u2@example.com"]);
      assert.equal(live().length, 3);
      assert.ok(folder("Topic"));

      const res = await sync(options);
      assert.equal(res.errors, 0);
      assert.equal(live().length, 3);
      assert.equal(other.items.size, 3);
      assert.equal(folder("Topic").itemIds.size, 3);
      await sync(); // the new account is now the known one
    });
  });

  describe("a folder that miscite does not take", () => {
    for (const [why, name] of [
      ["its name is reserved", "Reading list"],
      ["its name is reserved for verified papers", "Own publications"],
      ["its name is too long", "A".repeat(121)],
      ["miscite rejects it", "Trust"],
    ]) {
      it(`still sends the references in it: ${why}`, async () => {
        await sync();
        const own = env.addCollection({ name, parentKey: root.key });
        const item = addLocally({ title: "Paper" });
        item.collections = [own.id];
        server.failure = (call) =>
          call.startsWith("createCollection") ? httpError(422) : undefined;
        await sync();
        const stored = server.byTitle("Paper")!;
        assert.deepEqual(stored.collection_ids, [UNFILED_ID]);
        assert.ok(item.getCollections().includes(own.id));

        const { updated_at } = stored;
        await sync();
        assert.equal(server.byTitle("Paper")!.updated_at, updated_at);

        server.failure = () => undefined;
        own.name = "My list";
        await sync();
        const [folderId] = server.byTitle("Paper")!.collection_ids;
        assert.equal(server.collections.get(folderId)!.name, "My list");
        assert.deepEqual(item.getCollections(), [own.id]);
      });
    }

    it("leaves a reference that is moved there where it was on miscite", async () => {
      const topic = server.addCollection({ name: "Topic" });
      addPapers(1, topic.id);
      await sync();
      const own = env.addCollection({
        name: "Reading list",
        parentKey: root.key,
      });
      move(reference("Paper 01"), folder("Topic"), own);
      for (let i = 0; i < 2; i++) await sync();
      assert.deepEqual(server.byTitle("Paper 01")!.collection_ids, [topic.id]);
      assert.deepEqual(reference("Paper 01").getCollections(), [own.id]);
    });
  });

  describe("edits on both sides", () => {
    for (const last of ["Zotero", "the website"]) {
      it(`keeps edits of different fields on both sides (${last} edited last)`, async () => {
        server.addItem({ title: "Teh Paper", abstract: "Old", doi: "10.1/a" });
        await sync();
        const item = reference("Teh Paper");
        const steps = [
          () => editOnWebsite("Teh Paper", { abstract: "New abstract" }),
          () => editLocally(item, { title: "The Paper", DOI: "" }),
        ];
        for (const step of last === "Zotero" ? steps : steps.reverse()) step();

        await sync();

        assert.equal(item.getField("title"), "The Paper");
        assert.equal(item.getField("abstractNote"), "New abstract");
        const stored = server.byTitle("The Paper")!;
        assert.equal(stored.abstract, "New abstract");
        assert.equal(stored.doi, null);
      });
    }

    it("sends an edit of the volume or pages although the website changed something else", async () => {
      server.addItem({ title: "Paper", abstract: "Old" });
      await sync();
      editLocally(reference("Paper"), { volume: "12" });
      editOnWebsite("Paper", { abstract: "New" });

      await sync();

      assert.equal(reference("Paper").getField("abstractNote"), "New");
      assert.equal(server.byTitle("Paper")!.payload.zotero_volume, "12");
    });

    for (const [clock, hours] of [
      ["right", 0],
      ["five hours fast", 5],
      ["five hours slow", -5],
    ] as const) {
      it(`lets the newer edit win when both sides changed the same field, with a clock that is ${clock}`, async () => {
        mock.timers.tick(5 * 3_600_000);
        server.clock = () => Date.now() - hours * 3_600_000;
        server.addItem({ title: "A", abstract: "Old" });
        server.addItem({ title: "B", abstract: "Old" });
        await sync();
        const readlist = folder("Readlist");
        const topic = server.addCollection({ name: "Topic" });
        const moveOnWebsite = (title: string): void =>
          editOnWebsite(title, {
            collection_ids: [topic.id],
            collections_updated_at: server.now(),
          });
        editLocally(reference("A"), { abstractNote: "From Zotero" });
        move(reference("A"), folder("Unfiled"), readlist);
        editOnWebsite("A", { abstract: "From the website" });
        moveOnWebsite("A");
        editOnWebsite("B", { abstract: "From the website" });
        moveOnWebsite("B");
        editLocally(reference("B"), { abstractNote: "From Zotero" });
        move(reference("B"), folder("Unfiled"), readlist);
        later();
        server.addFile(server.byTitle("B")!.id, "b.pdf", "is no edit of B");

        await sync();

        const [a, b] = ["A", "B"].map((title) => server.byTitle(title)!);
        assert.equal(a.abstract, "From the website");
        assert.deepEqual(a.collection_ids, [topic.id]);
        assert.equal(b.abstract, "From Zotero");
        assert.deepEqual(b.collection_ids, [READLIST_ID]);
        for (const { title, abstract } of [a, b]) {
          assert.equal(reference(title).getField("abstractNote"), abstract);
        }
      });
    }

    it("keeps what the user typed when miscite has looked up the same field since", async () => {
      server.addItem({ title: "Paper" });
      await sync();
      editLocally(reference("Paper"), { abstractNote: "Typed" });
      later();
      Object.assign(server.byTitle("Paper")!, {
        abstract: "Found",
        updated_at: server.now(),
      });

      await sync();

      assert.equal(reference("Paper").getField("abstractNote"), "Typed");
      assert.equal(server.byTitle("Paper")!.abstract, "Typed");
    });

    for (const [event, happens] of recordLosses) {
      it(`keeps a correction on the website when another field was edited in Zotero later, after ${event}`, async () => {
        server.addItem({ title: "Teh Paper", abstract: "Old", doi: "10.1/a" });
        await sync();
        editOnWebsite("Teh Paper", { title: "The Paper" });
        await happens();
        const item = reference("Teh Paper");
        editLocally(item, { abstractNote: "From Zotero" });

        await sync();

        assert.equal(item.getField("title"), "The Paper");
        assert.equal(item.getField("abstractNote"), "From Zotero");
        assert.equal(server.byTitle("The Paper")!.abstract, "From Zotero");
      });
    }

    it("keeps the text of a field that one side emptied while the other one changed it", async () => {
      server.addItem({ title: "A", abstract: "Old" });
      server.addItem({ title: "B", abstract: "Old" });
      await sync();
      editOnWebsite("A", { abstract: "From the website" });
      editLocally(reference("A"), { abstractNote: "" });
      editLocally(reference("B"), { abstractNote: "From Zotero" });
      editOnWebsite("B", { abstract: null });

      await sync();

      assert.equal(reference("A").getField("abstractNote"), "From the website");
      assert.equal(server.byTitle("A")!.abstract, "From the website");
      assert.equal(reference("B").getField("abstractNote"), "From Zotero");
      assert.equal(server.byTitle("B")!.abstract, "From Zotero");
    });

    it("does not fill in again what the user has removed", async () => {
      server.addItem({ title: "Paper", payload: { biblio: { volume: "7" } } });
      await sync();
      const item = reference("Paper");
      assert.equal(item.getField("volume"), "7");
      editLocally(item, { volume: "" });
      await sync();
      editOnWebsite("Paper", { abstract: "Edited" });
      await sync();
      assert.equal(item.getField("abstractNote"), "Edited");
      assert.equal(item.getField("volume"), "");
    });

    it("leaves a field on miscite that this type of reference does not have in Zotero", async () => {
      server.addItem({
        title: "Teh Letter",
        work_type: "letter",
        source_display_name: "The Lancet",
      });
      await sync();
      editLocally(reference("Teh Letter"), { title: "The Letter" });
      await sync();
      const { source_display_name } = server.byTitle("The Letter")!;
      assert.equal(source_display_name, "The Lancet");
    });

    it("keeps an edit made in Zotero while a file download is being retried", async () => {
      const paper = server.addItem({ title: "Teh Paper" });
      server.addFile(paper.id, "paper.pdf", "%PDF");
      server.failure = failingDownloads;
      assert.equal((await sync()).errors, 1);
      server.failure = () => undefined;
      const item = reference("Teh Paper");
      editLocally(item, { title: "The Paper" });

      await sync();

      assert.equal(item.getField("title"), "The Paper");
      assert.equal(server.byTitle("The Paper")?.id, paper.id);
      assert.equal(item.getAttachments().length, 1);
    });

    it("gets an edit that is made on the website while a sync is sending", async () => {
      addPapers(2);
      await sync();
      editLocally(reference("Paper 01"), { volume: "1" });
      during("updateItem", () =>
        editOnWebsite("Paper 02", { abstract: "Typed meanwhile" }),
      );

      await sync();
      await sync();

      const other = reference("Paper 02");
      assert.equal(other.getField("abstractNote"), "Typed meanwhile");
      assert.equal(server.byTitle("Paper 01")!.payload.zotero_volume, "1");
    });

    it("gets what the website changes in the very reference that a sync is sending", async () => {
      server.addItem({ title: "Paper", abstract: "Old" });
      await sync();
      editLocally(reference("Paper"), { volume: "1" });
      during("updateItem", () =>
        editOnWebsite("Paper", { abstract: "Typed meanwhile" }),
      );
      for (let i = 0; i < 2; i++) await sync();
      assert.equal(
        reference("Paper").getField("abstractNote"),
        "Typed meanwhile",
      );
    });

    for (const call of ["updateItem", "createItem"]) {
      it(`downloads a PDF that miscite gets while a sync waits for ${call}`, async () => {
        const work = { title: "Paper", doi: "10.1/a" };
        const item = addLocally({ title: work.title, DOI: work.doi });
        if (call === "updateItem") {
          await sync();
          editLocally(item, { volume: "1" });
        }
        during(call, () => {
          const { id } = server.byTitle(work.title) ?? server.addItem(work);
          server.addFile(id, "paper.pdf", "PDF");
        });
        for (let i = 0; i < 2; i++) await sync();
        assert.deepEqual(contents(item), ["PDF"]);

        server.calls = [];
        await sync();
        assert.equal(server.calls.join().includes("listItemFiles"), false);
      });
    }

    it("keeps a reference in the folder to which the user moves it while it is sent", async () => {
      const topic = server.addCollection({ name: "Topic" });
      addPapers(1);
      await sync();
      const item = reference("Paper 01");
      editLocally(item, { volume: "1" });
      during("updateItem", () =>
        move(item, folder("Unfiled"), folder("Topic")),
      );
      for (let i = 0; i < 2; i++) await sync();
      assert.deepEqual(item.getCollections(), [folder("Topic").id]);
      assert.deepEqual(server.byTitle("Paper 01")!.collection_ids, [topic.id]);
    });

    for (const [call, isNew] of [
      ["uploadFile", false],
      ["downloadFile", true],
      ["updateItem", false],
      ["updateItem", true], // tells miscite the key of the new item
    ] as const) {
      const which = isNew ? "a new" : "a known";
      it(`sends what the user types in ${which} reference while a sync waits for ${call}`, async () => {
        const { id } = server.addItem({ title: "Paper" });
        if (isNew) server.addFile(id, "paper.pdf", "PDF");
        else await sync();
        if (call === "uploadFile") addPdf(reference("Paper"), "a.pdf", "PDF");
        else if (!isNew) editLocally(reference("Paper"), { volume: "1" });
        // Dates in Zotero have whole seconds: this is the one of the last edit,
        // or the first one after a new reference has appeared.
        during(call, () => {
          if (isNew) mock.timers.tick(1_000);
          const item = reference("Paper");
          item.fields.abstractNote = "Typed meanwhile";
          item.fields.volume = "2";
          touch(item);
          mock.timers.tick(1_000);
        });

        await sync();
        await sync();
        assert.equal(server.byTitle("Paper")!.abstract, "Typed meanwhile");
        assert.equal(server.byTitle("Paper")!.payload.zotero_volume, "2");

        editOnWebsite("Paper", { publication_year: 2020 });
        await sync();
        const item = reference("Paper");
        assert.equal(item.getField("abstractNote"), "Typed meanwhile");
        assert.equal(item.getField("date"), "2020");
      });
    }

    it("sends what the user types in the same second as a sync", async () => {
      const item = addLocally({ title: "Paper", volume: "1" });
      await new SyncEngine().sync(server.api());
      item.fields.volume = "12";
      touch(item);
      await sync();
      assert.equal(server.byTitle("Paper")!.payload.zotero_volume, "12");
    });

    it("sends what the user types in the same second as a sync that changes the reference", async () => {
      server.addItem({ title: "Paper" });
      await sync();
      editOnWebsite("Paper", { abstract: "Theirs" });
      const item = reference("Paper");
      touch(item);
      await new SyncEngine().sync(server.api());
      assert.equal(item.getField("abstractNote"), "Theirs");
      item.fields.volume = "2";
      touch(item);
      await sync();
      assert.equal(server.byTitle("Paper")!.payload.zotero_volume, "2");
    });

    it("sends what the user types while a sync writes into the same reference", async () => {
      server.addItem({ title: "Paper" });
      await sync();
      const item = reference("Paper");
      const { saveTx } = item;
      item.saveTx = async (options) => {
        item.saveTx = saveTx;
        editLocally(item, { publicationTitle: "Mine", volume: "2" });
        return item.saveTx(options);
      };
      editOnWebsite("Paper", { abstract: "Theirs" });
      for (let i = 0; i < 2; i++) await sync();
      const { abstract, payload, ...stored } = server.byTitle("Paper")!;
      assert.equal(item.getField("abstractNote"), "Theirs");
      assert.equal(abstract, "Theirs");
      assert.equal(stored.source_display_name, "Mine");
      assert.equal(payload.zotero_volume, "2");
    });

    it("sends what is edited after a wrong clock was corrected", async () => {
      server.addItem({ title: "Paper" });
      await sync();
      const item = reference("Paper");
      const now = Date.now();
      server.clock = () => Date.now() - 3 * 3_600_000;
      mock.timers.setTime(now + 3 * 3_600_000);
      editLocally(item, { volume: "1" });
      await sync();
      server.clock = () => Date.now();
      mock.timers.setTime(now + 300_000);

      editLocally(item, { abstractNote: "Edited at the right time" });
      await sync();

      const { abstract } = server.byTitle("Paper")!;
      assert.equal(abstract, "Edited at the right time");
    });

    it("keeps both of two parallel edits after an upgrade from an older version", async () => {
      server.addItem({ title: "Teh Paper", abstract: "Old", doi: "10.1/a" });
      await sync();
      await startWithOldState();
      server.calls = [];
      await sync(); // the first one after the upgrade
      assert.ok(server.calls.includes("listItems")); // all of them
      assert.equal(server.calls.join().includes("listItemFiles"), false);

      editOnWebsite("Teh Paper", { abstract: "New", source_display_name: "J" });
      const item = reference("Teh Paper");
      editLocally(item, { title: "The Paper", volume: "3" });
      await sync();

      assert.equal(item.getField("title"), "The Paper");
      assert.equal(item.getField("abstractNote"), "New");
      assert.equal(item.getField("publicationTitle"), "J");
      const stored = server.byTitle("The Paper")!;
      assert.equal(stored.abstract, "New");
      assert.equal(stored.source_display_name, "J");
      assert.equal(stored.payload.zotero_volume, "3");
    });

    it("passes on what the user emptied before the first sync after an upgrade", async () => {
      server.addItem({ title: "Paper", abstract: "Old" });
      await sync();
      await startWithOldState();
      editLocally(reference("Paper"), { abstractNote: "" });
      await sync();
      assert.equal(reference("Paper").getField("abstractNote"), "");
      assert.equal(server.byTitle("Paper")!.abstract, null);
    });

    it("clears a note on miscite that the user trashed before the first sync after an upgrade", async () => {
      server.addItem({ title: "Paper", notes: "On the web" });
      await sync();
      await startWithOldState();
      later();
      env.items.get(reference("Paper").getNotes()[0])!.deleted = true;
      await sync();
      assert.equal(server.byTitle("Paper")!.notes, null);
    });

    it("keeps the title of a dictionary, for which an older version sent the publisher", async () => {
      const item = addLocally(
        {
          title: "Trust",
          dictionaryTitle: "Dictionary of Sociology",
          publisher: "Oxford University Press",
        },
        { itemType: "dictionaryEntry" },
      );
      await sync();
      await startWithOldState();
      editOnWebsite("Trust", {
        source_display_name: "Oxford University Press",
        abstract: "From the website",
      });
      await sync();
      assert.equal(item.getField("dictionaryTitle"), "Dictionary of Sociology");
      assert.equal(item.getField("abstractNote"), "From the website");

      editLocally(item, { volume: "3" });
      await sync();
      const stored = server.byTitle("Trust")!;
      assert.equal(stored.source_display_name, "Dictionary of Sociology");

      // From now on it is an edit
      editOnWebsite("Trust", {
        source_display_name: "Oxford University Press",
      });
      await sync();
      assert.equal(item.getField("dictionaryTitle"), "Oxford University Press");
    });

    it("sends the editors that an older version did not send with the next edit", async () => {
      const item = addLocally(
        { title: "Teh Book" },
        { creators: [{ creatorType: "editor", name: "WHO" }] },
      );
      await sync();
      await startWithOldState();
      server.byTitle("Teh Book")!.payload = {};
      await sync();
      // A file that miscite does not take is no such edit
      addPdf(item, "large.pdf", "PDF");
      server.failure = (call) =>
        call.startsWith("uploadFile") ? httpError(413) : undefined;
      await sync();
      assert.deepEqual(server.byTitle("Teh Book")!.payload, {});

      editLocally(item, { title: "The Book" });
      await sync();
      const { zotero_creators } = server.byTitle("The Book")!.payload;
      assert.deepEqual(zotero_creators, item.creators);
    });

    it("fills the gaps of a sparse Zotero item instead of clearing them on the website", async () => {
      const paper = server.addItem({
        title: "A paper",
        doi: "10.1/sparse",
        abstract: "An abstract",
        authors: ["Ada Lovelace"],
        source_display_name: "A Journal",
        publication_year: 2020,
        notes: "From the website",
      });
      later();
      const item = addLocally({ title: "A Paper", DOI: "10.1/sparse" });
      addNote(item, "<p>Mine</p>");

      await sync();

      assert.equal(item.getField("abstractNote"), "An abstract");
      assert.equal(item.getField("publicationTitle"), "A Journal");
      assert.equal(item.getField("date"), "2020");
      assert.equal(item.creators[0].lastName, "Lovelace");
      const stored = server.items.get(paper.id)!;
      assert.equal(stored.title, "A Paper"); // the newer spelling
      assert.equal(stored.abstract, "An abstract");
      assert.deepEqual(stored.authors, ["Ada Lovelace"]);
      assert.equal(stored.notes, "Mine\n\nFrom the website");
    });

    it("brings the notes of both sides together when it links an item", async () => {
      server.addItem({ title: "Paper", doi: "10.1/a", notes: "On the web" });
      const item = addLocally({ title: "Paper", DOI: "10.1/a" });
      addNote(item, "<p>Mine</p>");

      await sync();

      assert.equal(item.getNotes().length, 2);
      assert.equal(server.byTitle("Paper")!.notes, "Mine\n\nOn the web");
    });

    it("adds no note when it links an item that has them all", async () => {
      server.addItem({ title: "Paper", doi: "10.1/a", notes: "One" });
      const item = addLocally({ title: "Paper", DOI: "10.1/a" });
      for (const text of ["One", "Two"]) addNote(item, `<p>${text}</p>`);
      for (let i = 0; i < 2; i++) await sync();
      assert.deepEqual(noteTexts("Paper"), ["One", "Two"]);
      assert.equal(server.byTitle("Paper")!.notes, "One\n\nTwo");
    });

    it("keeps all of a note that is longer than the website stores", async () => {
      const text = "0123456789 ".repeat(1200).trim();
      const item = addLocally({ title: "Long" });
      const note = addNote(item, `<p>${text}</p>`);
      await sync();
      assert.equal(server.byTitle("Long")!.notes!.length, 8000);

      editOnWebsite("Long", { abstract: "Edited" });
      await sync();
      assert.equal(note.getNote(), `<p>${text}</p>`);

      const stored = server.byTitle("Long")!.notes!;
      editOnWebsite("Long", { notes: `Checked. ${stored}` });
      await sync();
      assert.equal(note.getNote(), `<p>Checked. ${text}</p>`);

      editOnWebsite("Long", { notes: null }); // who has seen only the beginning
      await sync();
      assert.equal(note.deleted, false);
    });

    it("keeps separate notes and their formatting, and edits only the one the website changed", async () => {
      const item = addLocally({ title: "Noted" });
      const first = addNote(item, "<p>First <b>bold</b></p>");
      const second = addNote(item, "<h1>Second</h1><p>plain</p>");
      await sync();
      assert.equal(
        server.byTitle("Noted")!.notes,
        "First bold\n\nSecond\nplain",
      );

      editOnWebsite("Noted", { abstract: "Edited" });
      await sync();
      editOnWebsite("Noted", {
        notes: "First bold\n\nSecond\nplain and simple",
      });
      await sync();

      const edited = "<h1>Second</h1><p>plain and simple</p>";
      assert.equal(first.getNote(), "<p>First <b>bold</b></p>");
      assert.equal(second.getNote(), edited);
      assert.equal(item.getNotes().length, 2);
      assert.equal(
        server.byTitle("Noted")!.notes,
        "First bold\n\nSecond\nplain and simple",
      );

      // Nobody can tell which note this belongs to, so it becomes another one.
      editOnWebsite("Noted", { notes: "All of it rewritten" });
      await sync();
      assert.equal(first.getNote(), "<p>First <b>bold</b></p>");
      assert.equal(second.getNote(), edited);
      const third = env.items.get(item.getNotes()[2])!;
      assert.equal(third.getNote(), "<p>All of it rewritten</p>");

      editOnWebsite("Noted", { notes: "All of it rewritten again" });
      await sync();
      assert.equal(third.getNote(), "<p>All of it rewritten again</p>");
      assert.equal(item.getNotes().length, 3);
    });

    it("corrects one letter of a formatted note without touching the rest", async () => {
      const html =
        "<div><h2>Trsut</h2><p>The <b>main</b> argumnt, see" +
        ' <a href="https://doi.org/10.1/a">Adams</a></p></div>';
      const note = addNote(addLocally({ title: "Noted" }), html);
      await sync();
      const { notes } = server.byTitle("Noted")!;
      editOnWebsite("Noted", { notes: notes!.replace("argumnt", "argument") });
      await sync();
      assert.equal(note.getNote(), html.replace("argumnt", "argument"));

      const twice = html.replace("argumnt", "argument").replace("Tr", "Mist");
      editOnWebsite("Noted", { notes: notes!.replace("argumnt", "argument") });
      editOnWebsite("Noted", {
        notes: server.byTitle("Noted")!.notes!.replace("Tr", "Mist"),
      });
      await sync();
      assert.equal(note.getNote(), twice);
    });

    it("keeps a formatted note when the website rewrites its text", async () => {
      const html = "<p>The <b>main</b> argument</p>";
      const item = addLocally({ title: "Noted" });
      const note = addNote(item, html);
      await sync();
      editOnWebsite("Noted", { notes: "A minor point" });
      await sync();
      assert.equal(note.getNote(), html);
      const other = env.items.get(item.getNotes()[1])!;
      assert.equal(other.getNote(), "<p>A minor point</p>");
    });

    const noteTexts = (title: string): string[] =>
      reference(title)
        .getNotes()
        .map((id) => noteHtmlToPlainText(env.items.get(id)!.getNote()));

    it("replaces a note that the website changes after the state file was lost", async () => {
      server.addItem({ title: "Noted", notes: "first" });
      await sync();
      env.files.delete(getSyncStateFilePath()!);
      resetSyncStateStore();
      await sync();
      editOnWebsite("Noted", { notes: "second" });
      for (let i = 0; i < 2; i++) await sync();
      assert.deepEqual(noteTexts("Noted"), ["second"]);
      assert.equal(server.byTitle("Noted")!.notes, "second");
    });

    for (const [what, website, more] of [
      ["one of two notes", "First\n\ntwo", ["First", "two"]],
      ["both notes", "First\n\nSecond", ["one", "two", "First\nSecond"]],
    ] as const) {
      it(`loses nothing when the website changes ${what} before the first sync after an upgrade`, async () => {
        const item = addLocally({ title: "Noted" });
        for (const text of ["one", "two"]) addNote(item, `<p>${text}</p>`);
        await sync();
        await startWithOldState();
        editOnWebsite("Noted", { notes: website });
        for (let i = 0; i < 2; i++) await sync();
        assert.deepEqual(noteTexts("Noted"), more);
      });
    }

    for (const [event, happens] of recordLosses) {
      it(`leaves notes alone that an older version sent twice, after ${event}`, async () => {
        const long = `one\n${"x".repeat(4_990)}`; // The website cut the second off
        for (const notes of [
          ["one\ntwo", "one\ntwo", "one"],
          [long, long],
        ]) {
          const title = `${notes.length} notes`;
          const item = addLocally({ title });
          for (const text of notes) {
            addNote(item, `<p>${text.replace("\n", "<br/>")}</p>`);
          }
          await sync();
          server.byTitle(title)!.notes = notes.join("\n\n").slice(0, 8_000);
          await happens();
          editOnWebsite(title, { abstract: "From the website" });
          for (let i = 0; i < 2; i++) await sync();
          assert.deepEqual(noteTexts(title), notes);
          assert.equal(server.byTitle(title)!.notes, notes[0]);
        }
      });
    }

    it("takes what the website did with a note for an edit, also if lines come twice", async () => {
      const note = "one\ntwo\nthree";
      const edits: Array<[text: string, happens?: () => Promise<void>]> = [
        [`${note}\n\nnew\n\n${note}`, startWithOldState],
        ["one\ntwo\n\none\ntwo", startWithOldState],
        ["three\none\ntwo", startWithOldState],
        [`${note}\n\none`],
      ];
      for (const [text, happens] of edits) {
        const title = `Noted: ${text}`;
        const item = addLocally({ title });
        addNote(item, `<p>${note.split("\n").join("<br/>")}</p>`);
        await sync();
        await happens?.();
        editOnWebsite(title, { notes: text });
        for (let i = 0; i < 2; i++) await sync();
        assert.equal(server.byTitle(title)!.notes, text);
        assert.deepEqual(noteTexts(title), [text.replace(/\n+/g, "\n")]);
      }
    });

    it("leaves the blank lines of a website note as they are", async () => {
      server.addItem({ title: "Noted", notes: "first\n\nsecond\n\n\nthird" });
      await sync();
      editLocally(reference("Noted"), { abstractNote: "Mine" });
      editOnWebsite("Noted", { notes: "first\n\n2nd\n\n\nthird" });
      for (let i = 0; i < 2; i++) await sync();
      assert.equal(server.byTitle("Noted")!.abstract, "Mine");
      const { notes } = server.byTitle("Noted")!;
      assert.equal(notes, "first\n\n2nd\n\n\nthird");
      assert.deepEqual(noteTexts("Noted"), ["first\n2nd\nthird"]);

      // Zotero does not have them, and sends the note without
      const note = env.items.get(reference("Noted").getNotes()[0])!;
      later();
      note.setNote(
        note.getNote().replace("first", "1st").replace("third", "3"),
      );
      touch(note);
      await sync();
      assert.equal(server.byTitle("Noted")!.notes, "1st\n\n2nd\n\n3");
    });

    for (const [how, website, zotero] of [
      ["corrects two", "One.\n\ntwo\n\nThree.", ["One.", "two", "Three."]],
      ["takes one out", "one\n\nthree", ["one", "three"]],
      ["moves one", "three\n\none\n\ntwo", ["one", "two", "three"]],
      [
        "corrects one and adds to another",
        "One.\n\ntwo\n\nthree\nfour",
        ["One.", "two", "three\nfour"],
      ],
      ["rewrites them all", "new", ["new"]],
      ["empties them", null, []],
    ] as const) {
      it(`does the same with three notes in Zotero when the website ${how}`, async () => {
        const item = addLocally({ title: "Noted" });
        for (const text of ["one", "two", "three"]) {
          addNote(item, `<p>${text}</p>`);
        }
        await sync();
        addNote(item, "<p>one</p>"); // a copy, which miscite does not get
        await sync();
        editOnWebsite("Noted", { notes: website });
        for (let i = 0; i < 2; i++) await sync();

        const alive = item
          .getNotes()
          .map((id) => env.items.get(id)!)
          .filter((note) => !note.deleted)
          .map((note) => noteHtmlToPlainText(note.getNote()));
        const copy = zotero.slice(0, 1); // of the first note
        assert.deepEqual(alive.sort(), [...zotero, ...copy].sort());
        assert.equal(server.byTitle("Noted")!.notes, website);
      });
    }

    for (const isOnWebsite of [true, false]) {
      const which = isOnWebsite ? "of many" : "if miscite had one of many";
      it(`corrects the right notes ${which}`, async () => {
        const stored = server.addItem({ title: "Noted", notes: "note" });
        await sync();
        const item = reference("Noted");
        const more = ["1", "2", "3", "4", "5", "6"];
        for (const text of more) addNote(item, `<p>${text}</p>`);
        if (isOnWebsite) await sync();
        const notes = stored.notes!.replace("note", "New").replace("6", "six");
        editOnWebsite("Noted", { notes });
        for (let i = 0; i < 2; i++) await sync();
        if (isOnWebsite) more[5] = "six";
        assert.deepEqual(noteTexts("Noted"), ["New", ...more]);
      });
    }

    it("empties all notes with the website, also one that repeats the others", async () => {
      const item = addLocally({ title: "Noted" });
      const notes = ["<p>one</p>", "<p>two</p>", "<p>one</p><p>two</p>"];
      const added = notes.map((text) => addNote(item, text));
      await sync();
      editOnWebsite("Noted", { notes: null });
      await sync();
      assert.deepEqual(
        added.map((note) => note.deleted),
        [true, true, true],
      );
      assert.equal(server.byTitle("Noted")!.notes, null);
    });

    it("moves a formatted note to the Trash that the website takes out", async () => {
      const item = addLocally({ title: "Noted" });
      const notes = ["<p>one</p>", "<p>The <b>second</b> thought</p>"];
      const [first, second] = notes.map((text) => addNote(item, text));
      await sync();
      editOnWebsite("Noted", { notes: "one" });
      for (let i = 0; i < 2; i++) await sync();
      assert.deepEqual([first.deleted, second.deleted], [false, true]);
      assert.equal(server.byTitle("Noted")!.notes, "one");
    });

    for (const picture of ["", '<img data-attachment-key="ABCD2345"/>']) {
      const which = picture ? "has a picture" : "Zotero Sync does not know";
      it(`goes on with a note that ${which} if the website corrects it and takes another out`, async () => {
        env.zoteroSyncCredentials = Boolean(picture);
        const item = addLocally({ title: "Noted" });
        const notes = [`<p>The first thougt ${picture}</p>`, "<p>two</p>"];
        const [first, second] = notes.map((text) => addNote(item, text));
        await sync();
        editOnWebsite("Noted", { notes: "The first thought" });
        for (let i = 0; i < 2; i++) await sync();
        assert.equal(first.getNote(), `<p>The first thought ${picture}</p>`);
        assert.deepEqual([first.deleted, second.deleted], [false, true]);
      });
    }

    it("keeps several notes when the website rewrites them and one is formatted", async () => {
      const item = addLocally({ title: "Noted" });
      const notes = ["<p>one</p>", "<p>The <b>second</b> thought</p>"];
      for (const text of notes) addNote(item, text);
      await sync();
      editOnWebsite("Noted", { notes: "new" });
      for (let i = 0; i < 2; i++) await sync();

      const texts = item
        .getNotes()
        .map((id) => env.items.get(id)!)
        .filter((note) => !note.deleted)
        .map((note) => note.getNote());
      assert.deepEqual(texts, [...notes, "<p>new</p>"]);
    });

    for (const when of ["before a sync", "while a sync sends another"]) {
      it(`keeps both versions of a note that the website changes ${when}`, async () => {
        const item = addLocally({ title: "Noted" });
        const note = addNote(item, "<p>One thought</p>");
        await sync();
        const editThere = (): void =>
          editOnWebsite("Noted", { notes: "One thought, from the website" });
        if (when === "before a sync") {
          editThere();
        } else {
          addLocally({ title: "Another" });
          during("createItem", editThere);
        }
        later();
        note.setNote("<p>One thought, from Zotero</p>");
        touch(note);

        for (let i = 0; i < 3; i++) await sync();

        const texts = item.getNotes().map((id) => env.items.get(id)!.getNote());
        assert.deepEqual(texts, [
          "<p>One thought, from Zotero</p>",
          "<p>One thought, from the website</p>",
        ]);
        assert.equal(
          server.byTitle("Noted")!.notes,
          "One thought, from Zotero\n\nOne thought, from the website",
        );
      });
    }

    it("keeps editors, structured names and title markup when the website changes something else", async () => {
      const creators = [
        { creatorType: "author", firstName: "Jan", lastName: "van der Berg" },
        { creatorType: "author", name: "World Health Organization" },
        { creatorType: "editor", firstName: "Eve", lastName: "Editor" },
        { creatorType: "translator", firstName: "Tom", lastName: "Trans" },
      ];
      const item = addLocally(
        { title: "On <i>E. coli</i>", DOI: "10.1/AbC" },
        { creators },
      );
      await sync();
      editOnWebsite("On E. coli", { abstract: "Edited" });
      await sync();
      assert.deepEqual(item.creators, creators);
      assert.equal(item.getField("title"), "On <i>E. coli</i>");
      assert.equal(item.getField("DOI"), "10.1/AbC");
      assert.equal(item.getField("abstractNote"), "Edited");

      editOnWebsite("On E. coli", {
        authors: ["Jan van der Berg", "World Health Organization", "New Name"],
      });
      await sync();
      assert.deepEqual(item.creators, [
        creators[0],
        creators[1],
        { creatorType: "author", firstName: "New", lastName: "Name" },
        creators[2],
        creators[3],
      ]);
    });
  });

  describe("names of authors", () => {
    type Creator = MockZoteroItem["creators"][number];
    const author = (creator: Creator): Creator => ({
      creatorType: "author",
      ...creator,
    });
    const person = (firstName: string, lastName: string): Creator =>
      author({ firstName, lastName });
    const writes = (): string[] =>
      server.calls.filter((call) => /^(create|update)Item/.test(call));

    it("gives each name back as it was, after a round trip to the website", async () => {
      const creators = [
        author({ name: "Greenpeace Nordic" }),
        author({ name: "World Bank" }),
        author({ name: "UNICEF" }),
        person("Jean-Christophe", "Bureau"),
        person("James R.", "Council"),
        person("Gabriel", "García Márquez"),
        person("Martin Luther, Jr.", "King"),
        person("JR", "Smith"),
        person("JR", "Garcia Marquez"),
      ];
      const item = addLocally({ title: "Paper" }, { creators });
      await sync();
      const { authors, payload } = server.byTitle("Paper")!;
      assert.deepEqual(authors, [
        "Greenpeace Nordic,",
        "World Bank",
        "UNICEF",
        "Jean-Christophe Bureau",
        "Council, James R.",
        "García Márquez, Gabriel",
        "Martin Luther King Jr.",
        "JR Smith",
        "Garcia Marquez, JR",
      ]);
      assert.deepEqual(payload.zotero_creators, []); // the names say it all

      later();
      server.addItem({ title: "Same authors", authors });
      editOnWebsite("Paper", { authors: [...authors, "Ann Adams"] });
      await sync();
      assert.deepEqual(reference("Same authors").creators, creators);
      assert.deepEqual(item.creators, [...creators, person("Ann", "Adams")]);
    });

    // A library as version 0.3.3 left it: the website had the names without
    // commas, and an organisation from there had two names in Zotero
    const oldNames = [
      "Greenpeace Nordic",
      "World Bank",
      "UNICEF",
      "Gabriel García Márquez",
      "James R. Council",
      "Henry Louis, Jr. Gates",
    ];
    const oldCreators = [
      author({ name: "Greenpeace Nordic" }),
      person("World", "Bank"),
      person("", "UNICEF"),
      person("Gabriel", "García Márquez"),
      person("James R.", "Council"),
      person("Henry Louis, Jr.", "Gates"),
    ];
    for (const [event, happens] of recordLosses) {
      it(`leaves names alone that are written in another way on miscite, after ${event}`, async () => {
        server.addItem({ title: "Teh Paper", authors: [...oldNames] });
        await sync();
        const item = reference("Teh Paper");
        item.creators = oldCreators;
        await happens();
        server.calls = [];
        await sync();
        await happens();
        editOnWebsite("Teh Paper", { abstract: "From the website" });
        await sync();
        await sync();
        assert.deepEqual(writes(), []);
        assert.deepEqual(item.creators, oldCreators);
        assert.equal(item.getField("abstractNote"), "From the website");

        editOnWebsite("Teh Paper", { authors: [...oldNames, "Ann Adams"] });
        editLocally(item, { title: "The Paper" });
        await sync();
        editLocally(item, { volume: "3" });
        await sync();
        await sync();
        assert.equal(writes().length, 2);
        const stored = server.byTitle("The Paper")!;
        assert.equal(stored.payload.zotero_volume, "3");
        assert.deepEqual(stored.authors, [...oldNames, "Ann Adams"]);
        const all = [...oldCreators, person("Ann", "Adams")];
        assert.deepEqual(item.creators, all);

        // Once the user has touched the names, miscite gets them all
        item.creators = all.slice(1);
        touch(item);
        await sync();
        assert.deepEqual(server.byTitle("The Paper")!.authors, [
          "Bank, World",
          "UNICEF",
          "García Márquez, Gabriel",
          "Council, James R.",
          "Henry Louis Gates Jr.",
          "Ann Adams",
        ]);
        assert.deepEqual(item.creators, all.slice(1));
      });
    }

    const changes: Array<
      [what: string, name: string, own: Creator, name2: string, own2: Creator]
    > = [
      [
        "a person is an organisation",
        "Greenpeace Nordic",
        person("Greenpeace", "Nordic"),
        "Greenpeace Nordic,",
        author({ name: "Greenpeace Nordic" }),
      ],
      [
        "an organisation is a person",
        "James R. Council",
        author({ name: "James R. Council" }),
        "Council, James R.",
        person("James R.", "Council"),
      ],
      [
        "a name begins with capitals",
        "ada lovelace",
        person("ada", "lovelace"),
        "Ada Lovelace",
        person("Ada", "Lovelace"),
      ],
    ];
    for (const [what, name, own, newName, newOwn] of changes) {
      it(`passes on that ${what}, in both directions`, async () => {
        for (const title of ["Here", "There"]) {
          server.addItem({ title, authors: [name] });
        }
        await sync();
        for (const title of ["Here", "There"]) {
          assert.deepEqual(reference(title).creators, [own]);
        }

        later();
        reference("Here").creators = [newOwn];
        touch(reference("Here"));
        editOnWebsite("Here", { abstract: "From the website" });
        editOnWebsite("There", { authors: [newName] });
        editLocally(reference("There"), { abstractNote: "From Zotero" });
        await sync();
        await sync();

        for (const title of ["Here", "There"]) {
          assert.deepEqual(reference(title).creators, [newOwn]);
          assert.deepEqual(server.byTitle(title)!.authors, [newName]);
        }
        const { abstract } = server.byTitle("There")!;
        assert.equal(abstract, "From Zotero");
      });
    }

    it("gets new authors from the website after the user has sent others", async () => {
      server.addItem({ title: "Teh Paper", authors: ["Ann Adams"] });
      await sync();
      const item = reference("Teh Paper");
      later();
      item.creators = [person("Bo", "Berg")];
      touch(item);
      await sync();
      assert.deepEqual(server.byTitle("Teh Paper")!.authors, ["Bo Berg"]);

      editOnWebsite("Teh Paper", { authors: ["Bo Berg", "Cy Clark"] });
      editLocally(item, { title: "The Paper" });
      await sync();
      assert.equal(server.byTitle("The Paper")!.authors.length, 2);
      const all = [person("Bo", "Berg"), person("Cy", "Clark")];
      assert.deepEqual(item.creators, all);
    });

    it("sends a corrected name again after the first try has failed", async () => {
      server.addItem({ title: "Paper", authors: ["Greenpeace Nordic"] });
      await sync();
      const item = reference("Paper");
      later();
      item.creators = [author({ name: "Greenpeace Nordic" })];
      touch(item);
      for (const abstract of ["One", "Two"]) {
        editOnWebsite("Paper", { abstract });
        server.failure = (call) =>
          call.startsWith("updateItem") ? httpError(400) : undefined;
        assert.equal((await sync()).errors, 1);
      }
      server.failure = () => undefined;
      await sync();
      const { authors } = server.byTitle("Paper")!;
      assert.deepEqual(authors, ["Greenpeace Nordic,"]);
      assert.equal(item.getField("abstractNote"), "Two");
    });

    it("sends the names again that a server set back to a backup has lost", async () => {
      server.addItem({ title: "Paper", authors: ["World Bank"] });
      await sync();
      const restoreBackup = server.backup();
      editOnWebsite("Paper", { authors: ["World Bank", "Ann Adams"] });
      await sync();
      restoreBackup();
      await sync({ fullResync: true });
      const { authors } = server.byTitle("Paper")!;
      assert.deepEqual(authors, ["World Bank", "Ann Adams"]);
      assert.equal(reference("Paper").creators.length, 2);
    });

    it("goes back to the old names when the user does so after a sync that got no answer", async () => {
      server.addItem({ title: "Paper", authors: ["World Bank"] });
      await sync();
      const item = reference("Paper");
      const { creators } = item;
      later();
      item.creators = [...creators, person("Ann", "Adams")];
      touch(item);
      server.failure = (call) => {
        if (!call.startsWith("updateItem")) return undefined;
        const authors = ["World Bank", "Ann Adams"]; // stored all the same
        server.edit(server.byTitle("Paper")!.id, { authors });
        return new Error("Connection lost");
      };
      assert.equal((await sync()).errors, 1);
      server.failure = () => undefined;
      later();
      item.creators = creators;
      touch(item);
      await sync();
      assert.deepEqual(server.byTitle("Paper")!.authors, ["World Bank"]);
      assert.deepEqual(item.creators, creators);
    });

    it("has no programmer of a software twice after the website corrects one", async () => {
      server.addItem({
        title: "Software",
        work_type: "software",
        authors: ["Ada Lovelace", "Bo Berk"],
      });
      await sync();
      const item = reference("Software");
      editOnWebsite("Software", { authors: ["Ada Lovelace", "Bo Berg"] });
      await sync();
      const programmer = { creatorType: "programmer" };
      assert.deepEqual(item.creators, [
        { ...person("Ada", "Lovelace"), ...programmer },
        { ...person("Bo", "Berg"), ...programmer },
      ]);

      later();
      item.creators = item.creators.slice(1);
      touch(item);
      await sync();
      const { authors, payload } = server.byTitle("Software")!;
      assert.deepEqual(authors, ["Bo Berg"]);
      assert.equal(payload.zotero_creators, undefined); // the type says it
    });

    it("keeps the authors that the form on the website cuts off, and sends them again", async () => {
      const authors = Array.from({ length: 150 }, (_, i) => `Ann No${i}`);
      server.addItem({ title: "Teh Paper", authors });
      await sync();
      const item = reference("Teh Paper");
      const abstract = "From the website";
      editOnWebsite("Teh Paper", { abstract, authors: authors.slice(0, 100) });
      await sync();
      assert.equal(item.getField("abstractNote"), abstract);
      assert.equal(item.creators.length, 150);

      editLocally(item, { title: "The Paper" });
      await sync();
      assert.deepEqual(server.byTitle("The Paper")!.authors, authors);
    });
  });

  describe("attachments", () => {
    const paperWithFile = async () => {
      const paper = server.addItem({ title: "Paper" });
      const file = server.addFile(paper.id, "paper.pdf", "first version");
      await sync();
      const item = reference("Paper");
      const copy = env.items.get(item.getAttachments()[0])!;
      later();
      return { file, item, copy };
    };
    it("keeps the old file until its replacement has been downloaded", async () => {
      const { file, item, copy } = await paperWithFile();
      server.replaceFile(file.id, "second version");
      server.failure = failingDownloads;
      assert.equal((await sync()).errors, 1);
      assert.deepEqual(contents(item), ["first version"]);

      server.failure = () => undefined;
      await sync();
      assert.deepEqual(contents(item), ["second version"]);
      assert.equal(copy.deleted, true);
      assert.equal(server.files.size, 1);
    });

    for (const isUpgrade of [false, true]) {
      const since = isUpgrade ? " in files synced by an older version" : "";
      it(`keeps the PDF of a duplicate that the user merges${since}`, async () => {
        const kept = addLocally({ title: "Trust in teams", DOI: "10.1/a" });
        const other = addLocally({ title: "Trust in teams: a study" });
        addPdf(other, "paper.pdf", "PDF");
        await sync();
        assert.equal(server.items.size, 2);
        if (isUpgrade) {
          const files = getFileKeyMap();
          for (const entry of Object.values(files)) {
            if (typeof entry === "object") delete entry.itemId;
          }
          setFileKeyMap(files);
        }

        mergeItems(kept, other);
        for (let i = 0; i < 2; i++) await sync();
        const { id } = server.byTitle("Trust in teams")!;
        assert.deepEqual(server.fileTexts(id), ["PDF"]);
        editOnWebsite("Trust in teams", { abstract: "Edited" });
        await sync({ fullResync: true });

        assert.deepEqual(contents(kept), ["PDF"]);
        assert.equal(server.items.size, 1);
        assert.deepEqual(server.fileTexts(id), ["PDF"]);
      });
    }

    it("keeps that PDF as well while miscite cannot say to which of the two it belongs", async () => {
      const kept = addLocally({ title: "Trust in teams" });
      const other = addLocally({ title: "Trust in teams: a study" });
      addPdf(other, "paper.pdf", "PDF");
      await sync();
      const files = getFileKeyMap(); // as an older version saved it
      for (const [id, entry] of Object.entries(files)) {
        files[id] = getFileEntryKeys(entry)[0];
      }
      setFileKeyMap(files);
      mergeItems(kept, other);
      server.failure = (call) => {
        if (!call.startsWith("listItemFiles")) return undefined;
        server.failure = () => undefined;
        return httpError(500);
      };
      await sync({ fullResync: true });
      assert.deepEqual(contents(kept), ["PDF"]);
      await sync();
      assert.deepEqual(contents(kept), ["PDF"]);
      assert.deepEqual(server.fileTexts(), ["PDF"]);
    });

    for (const isNew of [false, true]) {
      const which = isNew ? "a new one" : "another reference";
      it(`moves a PDF on miscite as well when the user drags it to ${which}`, async () => {
        const from = addLocally({ title: "From" });
        const pdf = addPdf(from, "paper.pdf", "PDF");
        if (isNew) await sync();
        const to = addLocally({ title: "To" });
        if (!isNew) await sync();
        from.attachments = [];
        to.attachments.push(pdf.id);
        pdf.parentKey = to.key;

        for (let i = 0; i < 2; i++) await sync();
        for (const title of ["From", "To"]) {
          editOnWebsite(title, { abstract: "Edited" });
        }
        await sync();

        assert.deepEqual(contents(from), []);
        assert.deepEqual(contents(to), ["PDF"]);
        assert.deepEqual(server.fileTexts(server.byTitle("From")!.id), []);
        assert.deepEqual(server.fileTexts(server.byTitle("To")!.id), ["PDF"]);
      });
    }

    it("leaves a PDF on miscite that it could not download, although Zotero got one of that name", async () => {
      const { id } = server.addItem({ title: "Paper" });
      server.addFile(id, "paper.pdf", "with my comments");
      server.failure = failingDownloads;
      assert.equal((await sync()).errors, 1);
      const item = reference("Paper");
      addPdf(item, "paper.pdf", "my scan");
      await sync(); // still no download
      server.failure = () => undefined;
      await sync();

      const both = ["my scan", "with my comments"];
      assert.deepEqual(server.fileTexts(), both);
      assert.deepEqual(contents(item), both);
    });

    const changes: Record<string, (copy: MockZoteroItem) => void> = {
      "highlighted in Zotero": (copy) => copy.annotations.push(1),
      "changed in another PDF reader": (copy) =>
        env.files.set(
          copy.filePath!,
          new TextEncoder().encode("first version, with comments"),
        ),
    };
    for (const [how, change] of Object.entries(changes)) {
      for (const isReplaced of [true, false]) {
        const action = isReplaced ? "replaces" : "removes";
        it(`keeps a PDF that the user ${how} when the website ${action} it`, async () => {
          const { file, item, copy } = await paperWithFile();
          change(copy);
          const mine = contents(item)[0];
          if (isReplaced) {
            server.replaceFile(file.id, "second version");
          } else {
            server.removeFile(file.id);
          }
          const expected = isReplaced
            ? [mine, "second version"].sort()
            : [mine];
          await sync();
          assert.deepEqual(contents(item), expected);

          // The website no longer wants that file, so it does not go back up.
          later();
          item.fields.title = "Renamed";
          item.dateModified = formatSqlUtc(new Date());
          await sync();
          assert.ok(server.byTitle("Renamed"));
          assert.equal(server.files.size, isReplaced ? 1 : 0);
          assert.deepEqual(contents(item), expected);
        });
      }
    }

    it("keeps a PDF that the website replaces, if nobody knows what it was", async () => {
      const { file, item, copy } = await paperWithFile();
      setFileKeyMap({ [`m${file.id}`]: copy.key }); // version 0.1 saved no more
      server.replaceFile(file.id, "second version");
      await sync();
      assert.deepEqual(contents(item), ["first version", "second version"]);
    });

    it("keeps a PDF that the website replaces, if another program blocks it", async () => {
      const { file, item, copy } = await paperWithFile();
      const { read } = IOUtils;
      IOUtils.read = async (path, ...options) => {
        if (path === copy.filePath) throw new Error("NS_ERROR_FILE_IS_LOCKED");
        return read(path, ...options);
      };
      server.replaceFile(file.id, "second version");
      await sync();
      assert.deepEqual(contents(item), ["first version", "second version"]);
    });

    it("keeps a PDF that an older server does not list, as it cannot say why", async () => {
      const { file, item } = await paperWithFile();
      server.isOld = true;
      server.removeFile(file.id);
      for (let i = 0; i < 2; i++) assert.equal((await sync()).errors, 0);
      assert.deepEqual(contents(item), ["first version"]);
    });

    it("downloads the replacement of a file that is not on this computer", async () => {
      const { file, item, copy } = await paperWithFile();
      env.files.delete(copy.filePath!); // Zotero can download files "as needed"
      server.replaceFile(file.id, "second version");
      await sync();
      assert.deepEqual(contents(item), ["second version"]);
    });

    it("keeps the copy in Zotero when the website uploads the same file again", async () => {
      const { file, item, copy } = await paperWithFile();
      server.replaceFile(file.id, "first version");
      await sync();
      assert.equal(copy.deleted, false);
      assert.deepEqual(contents(item), ["first version"]);
      assert.equal(server.files.size, 1);
    });
  });

  describe("long and interrupted syncs", () => {
    it("reports a lost connection as such, and completes the next time", async () => {
      addPapers(30);
      const offline = httpError(0);
      server.failure = () => (server.calls.length > 20 ? offline : undefined);
      await assert.rejects(sync(), offline);
      assert.ok(live().length > 0);

      server.failure = () => undefined;
      const res = await sync();
      assert.equal(res.errors, 0);
      assert.equal(live().length, 30);
      assert.equal(server.items.size, 30);
    });

    it("downloads a PDF the next time although the sync broke off after it had failed", async () => {
      const { id } = server.addItem({ title: "Paper" });
      server.addFile(id, "paper.pdf", "PDF");
      server.addItem({ title: "On the next page" });
      server.pageSize = 1;
      let isOffline = false;
      server.failure = (call) => {
        isOffline ||= call.startsWith("downloadFile");
        return isOffline ? httpError(0) : undefined;
      };
      await assert.rejects(sync());

      server.failure = () => undefined;
      await sync();
      assert.deepEqual(contents(reference("Paper")), ["PDF"]);
    });

    for (const [call, hasZoteroSync] of [
      ["createItem", false],
      ["createItem", true],
      ["updateItem", false],
    ] as const) {
      const how = hasZoteroSync ? ", with Zotero Sync" : "";
      it(`keeps what the user corrects after a sync that got no answer to ${call}${how}`, async () => {
        if (hasZoteroSync) zoteroSyncFinishes();
        const item = addLocally({ title: "Paper", publicationTitle: "J" });
        const isNew = call === "createItem";
        if (!isNew) await sync();
        editLocally(item, { title: "Teh Paper", publicationTitle: "Jorunal" });
        const api = server.api();
        const send = api[call] as (...args: unknown[]) => Promise<unknown>;
        const lost = async (...args: unknown[]): Promise<never> => {
          await send(...args);
          throw httpError(0);
        };
        const { api: online } = server;
        server.api = () => Object.assign(api, { [call]: lost });
        assert.equal((await sync()).errors, 1);
        server.api = online;

        editLocally(item, { title: "The Paper", publicationTitle: "" });
        editOnWebsite("Teh Paper", { abstract: "From the website" });
        for (let i = 0; i < 2; i++) await sync();

        const stored = server.byTitle("The Paper")!;
        assert.equal(stored.source_display_name, null);
        assert.equal(stored.abstract, "From the website");
        assert.equal(item.getField("title"), "The Paper");
        assert.equal(item.getField("publicationTitle"), "");
        assert.equal(item.getField("abstractNote"), "From the website");
        assert.equal(server.items.size, 1);
      });
    }

    it("sends an edit again that miscite did not take, although the website has changed something else", async () => {
      addPapers(1);
      await sync();
      const item = reference("Paper 01");
      editLocally(item, { title: "Corrected" });
      server.failure = (call) =>
        call.startsWith("updateItem") ? httpError(500) : undefined;
      assert.equal((await sync()).errors, 1);
      server.failure = () => undefined;
      editOnWebsite("Paper 01", { abstract: "From the website" });
      for (let i = 0; i < 2; i++) await sync();
      assert.equal(item.getField("title"), "Corrected");
      assert.equal(server.byTitle("Corrected")!.abstract, "From the website");
    });

    it("leaves a reference in the Trash although the sync that sent it got no answer", async () => {
      const item = addLocally({ title: "Paper" });
      handleDeleteNotification("add", "collection-item", [
        `${root.id}-${item.id}`,
      ]);
      const api = server.api();
      const { createItem } = api;
      const { api: online } = server;
      server.api = () => api;
      api.createItem = async (sent) => {
        await createItem(sent);
        throw httpError(0);
      };
      assert.equal((await sync()).errors, 1);
      server.api = online;

      trashItem(item);
      for (let i = 0; i < 2; i++) await sync();
      assert.equal(item.deleted, true);
      assert.equal(server.items.size, 0);
    });

    it("keeps what the user corrects after closing Zotero during a long upload", async () => {
      const path = getSyncStateFilePath()!;
      const papers = Array.from({ length: 25 }, (_, i) =>
        addLocally({ title: `Paper ${i}` }),
      );
      const api = server.api();
      const { createItem } = api;
      let isClosed = false;
      let saved: Uint8Array | undefined;
      server.failure = () => (isClosed ? httpError(0) : undefined);
      const { api: online } = server;
      server.api = () => api;
      api.createItem = async (item) => {
        if (server.items.size === 24) {
          await flushSyncState();
          saved = env.files.get(path);
          isClosed = true;
        }
        return createItem(item);
      };
      await assert.rejects(sync());
      env.files.set(path, saved!);
      resetSyncStateStore();
      isClosed = false;
      server.api = online;

      editLocally(papers[0], { title: "Corrected" });
      editOnWebsite("Paper 0", { abstract: "From the website" });
      for (let i = 0; i < 2; i++) await sync();

      assert.equal(papers[0].getField("title"), "Corrected");
      assert.equal(server.byTitle("Corrected")!.abstract, "From the website");
      assert.equal(server.items.size, 25);
      assert.equal(live().length, 25);
    });

    it("keeps what the user corrects in the first minute of a reference, although Zotero was closed before it had noted the sync", async () => {
      server.addItem({ title: "Paper" });
      editOnWebsite("Paper", { title: "Teh Paper" });
      await sync();
      await loseRecord();
      const item = reference("Teh Paper");
      mock.timers.tick(20_000);
      item.setField("title", "The Paper");
      touch(item);
      await sync();
      assert.equal(item.getField("title"), "The Paper");
      assert.ok(server.byTitle("The Paper"));
    });

    it("remembers what it has taken from the website although the list of PDFs fails", async () => {
      server.addItem({ title: "Paper", source_display_name: "Journal" });
      server.failure = (call) =>
        call.startsWith("listItemFiles") ? httpError(500) : undefined;
      await sync();
      server.failure = () => undefined;
      editOnWebsite("Paper", { source_display_name: null });
      await sync();
      assert.equal(reference("Paper").getField("publicationTitle"), "");
      assert.equal(server.byTitle("Paper")!.source_display_name, null);
    });

    it("does not take references for lost if the list of them does not go on", async () => {
      addPapers(3);
      await sync();
      const api = server.api();
      const { listItems } = api;
      server.pageSize = 1;
      api.listItems = (since, _cursor, all) => listItems(since, undefined, all);
      server.api = () => api;
      server.calls = [];
      server.failure = () =>
        server.calls.length > 50 ? httpError(0) : undefined;
      assert.equal((await sync({ fullResync: true })).errors, 1);
      const isSent = (call: string): boolean => /^(create|update)/.test(call);
      assert.deepEqual(server.calls.filter(isSent), []);
    });

    it("names the references that have a problem and syncs the others", async () => {
      addPapers(3);
      const { id } = server.byTitle("Paper 02")!;
      server.failure = (call) =>
        call === `listItemFiles ${id}` ? httpError(500) : undefined;
      const res = await sync();
      assert.equal(res.errors, 1);
      assert.deepEqual(res.failedTitles, ["Paper 02"]);
      assert.equal(live().length, 3);
    });

    it("counts the references while it works", async () => {
      addPapers(3);
      for (const title of ["Mine 1", "Mine 2"]) {
        env.addItem({ fields: { title } }).addToCollection(root.id);
      }
      const counts: number[] = [];
      await sync({ onProgress: (count) => counts.push(count) });
      assert.deepEqual(counts, [1, 2, 3, 4, 5]);
    });
  });

  describe("similar and duplicate works", () => {
    it("keeps court cases, laws and e-mails apart, whose title has another name", async () => {
      const mine = [
        addLocally(
          { caseName: "Brown v. Board", dateDecided: "1954-05-17" },
          { itemType: "case" },
        ),
        addLocally(
          { caseName: "Miranda v. Arizona", dateDecided: "1966" },
          { itemType: "case" },
        ),
        addLocally(
          { nameOfAct: "Civil Rights Act", dateEnacted: "1964" },
          { itemType: "statute" },
        ),
        addLocally({ subject: "Data access" }, { itemType: "email" }),
      ];
      const before = mine.map(({ fields }) => ({ ...fields }));
      for (let i = 0; i < 2; i++) assert.equal((await sync()).errors, 0);

      assert.ok(mine.every((item) => !item.deleted));
      assert.deepEqual(
        mine.map(({ fields }) => fields),
        before,
      );
      assert.deepEqual(
        Array.from(server.items.values(), (i) => [i.title, i.publication_year]),
        [
          ["Brown v. Board", 1954],
          ["Miranda v. Arizona", 1966],
          ["Civil Rights Act", 1964],
          ["Data access", null],
        ],
      );

      editOnWebsite("Brown v. Board", { title: "Brown v. Board of Education" });
      await sync();
      assert.deepEqual(mine[0].fields, {
        caseName: "Brown v. Board of Education",
        dateDecided: "1954-05-17",
      });
    });

    for (const isOld of [false, true]) {
      const which = isOld ? "an older server, which takes one" : "the server";
      it(`keeps references without a title, and never gives them one, with ${which}`, async () => {
        server.isOld = isOld;
        const mine = ["Nature", "Science"].map((publicationTitle) =>
          addLocally({ publicationTitle, date: "2021" }),
        );
        for (let i = 0; i < 2; i++) {
          assert.equal((await sync()).errors, isOld ? 1 : 0);
        }
        assert.equal(server.items.size, isOld ? 1 : 2);

        editOnWebsite("Untitled", { abstract: "Edited" });
        await sync();
        assert.deepEqual(
          mine.map(({ fields }) => fields),
          [
            {
              publicationTitle: "Nature",
              date: "2021",
              abstractNote: "Edited",
            },
            { publicationTitle: "Science", date: "2021" },
          ],
        );
        assert.equal(live().length, 2);
      });

      it(`keeps the chapters of a book that carry the DOI of the book, with ${which}`, async () => {
        server.isOld = isOld;
        const chapters = ["Trust and power", "Trust and markets"].map((title) =>
          addLocally(
            { title, DOI: "10.1/handbook", bookTitle: "Handbook of Trust" },
            { itemType: "bookSection" },
          ),
        );
        const results = [await sync(), await sync()];

        assert.ok(chapters.every((item) => !item.deleted));
        assert.equal(chapters[0].getField("title"), "Trust and power");
        assert.equal(chapters[1].getField("title"), "Trust and markets");
        assert.equal(server.byTitle("Trust and power") !== undefined, true);
        assert.equal(server.items.size, isOld ? 1 : 2);
        for (const { failedTitles, duplicateTitles } of results) {
          assert.deepEqual(failedTitles, isOld ? ["Trust and markets"] : []);
          assert.deepEqual(duplicateTitles, []);
        }
      });
    }

    it("lets what Zotero has win when it links a website reference to it, and fills the gaps", async () => {
      const mine = env.addItem({
        fields: {
          title: "Trust in public institutions",
          date: "2019-05-01",
          publicationTitle: "Journal of My Field",
          volume: "3",
          DOI: "10.1/a",
        },
        creators: [
          { creatorType: "author", firstName: "Ann", lastName: "Adams" },
        ],
      });
      const { id } = server.addItem({
        title: "Trust in Public Institutions",
        doi: "10.1/a",
        publication_year: 2018,
        source_display_name: "J. My Field",
        abstract: "From the website",
        authors: ["A. Adams", "B. Berg"],
        payload: {
          biblio: {
            volume: "9",
            issue: "2",
            first_page: "11",
            last_page: "19",
          },
        },
      });

      for (let i = 0; i < 2; i++) await sync();

      assert.deepEqual(references(), [mine]);
      assert.deepEqual(
        { ...mine.fields, extra: undefined },
        {
          title: "Trust in public institutions",
          date: "2019-05-01",
          publicationTitle: "Journal of My Field",
          volume: "3",
          issue: "2",
          pages: "11-19",
          DOI: "10.1/a",
          abstractNote: "From the website",
          extra: undefined,
        },
      );
      assert.equal(mine.creators.length, 1);
      const stored = server.items.get(id)!;
      assert.equal(stored.title, "Trust in public institutions");
      assert.equal(stored.publication_year, 2019);
      assert.equal(stored.source_display_name, "Journal of My Field");
      assert.equal(stored.abstract, "From the website");
      assert.equal(stored.payload.zotero_volume, "3");
      assert.deepEqual(stored.authors, ["Ann Adams"]);
    });

    /** Zotero has the paper as the website had it before the user edited it. */
    const addCorrected = (DOI: string, mine: Record<string, string> = {}) => {
      const fields = {
        title: "Trust in goverment",
        date: "2018",
        publicationTitle: "Journal of My Field",
        ...(DOI && { DOI }),
        ...mine,
      };
      const ann = { firstName: "Ann", lastName: "Adams" };
      const creators = [{ creatorType: "author", ...ann }];
      const { id } = server.addItem({
        title: "Trust in goverment",
        doi: DOI,
        publication_year: 2018,
        source_display_name: "J. My Field",
        authors: ["Adams, Ann"],
      });
      server.edit(id, {
        title: "Trust in government",
        publication_year: 2021,
        authors: ["Ann Adams", "Bo Berg"],
      });
      return { mine: env.addItem({ fields, creators }), id };
    };

    for (const DOI of ["10.1/a", ""]) {
      it(`keeps what was corrected on the website when Zotero has an older copy, ${DOI ? "with" : "without"} a DOI`, async () => {
        const { mine, id } = addCorrected(DOI);
        for (let i = 0; i < 2; i++) await sync();
        assert.deepEqual(references(), [mine]);
        assert.equal(mine.getField("title"), "Trust in government");
        assert.equal(mine.getField("date"), "2021");
        const stored = server.items.get(id)!;
        assert.equal(stored.title, "Trust in government");
        assert.equal(stored.publication_year, 2021);
        assert.deepEqual(stored.authors, ["Ann Adams", "Bo Berg"]);
        assert.equal(mine.creators.length, 2);
        assert.equal(stored.source_display_name, "Journal of My Field");
      });
    }

    it("lets what Zotero has win where it was edited after the correction on the website", async () => {
      const { mine, id } = addCorrected("10.1/a");
      editLocally(mine, { title: "Trust in governments" });
      later();
      server.edit(id, { notes: "Read." }); // no other correction
      for (let i = 0; i < 2; i++) await sync();
      assert.equal(mine.getField("title"), "Trust in governments");
      // The others were still as before in Zotero
      assert.equal(mine.getField("date"), "2021");
      assert.equal(mine.creators.length, 2);
      const stored = server.items.get(id)!;
      assert.equal(stored.title, "Trust in governments");
      assert.equal(stored.publication_year, 2021);
      assert.deepEqual(stored.authors, ["Ann Adams", "Bo Berg"]);
    });

    it("lets a correction on the website win where Zotero had something else before", async () => {
      const { mine, id } = addCorrected("10.1/a", { date: "2017" });
      for (let i = 0; i < 2; i++) await sync();
      assert.equal(mine.getField("date"), "2021");
      assert.equal(server.items.get(id)!.publication_year, 2021);
    });

    it("removes from an older copy what was removed on the website, but nothing else", async () => {
      const papers = ["Wrong.", "From another source."].map((abstract, i) => {
        const [title, doi] = [`Paper ${i}`, `10.1/${i}`];
        const { id } = server.addItem({ title, doi, abstract: "Wrong." });
        server.edit(id, { abstract: null });
        const fields = { title, DOI: doi, abstractNote: abstract };
        return { mine: env.addItem({ fields }), id };
      });
      for (let i = 0; i < 2; i++) await sync();
      assert.deepEqual(
        papers.map(({ mine }) => mine.getField("abstractNote")),
        ["", "From another source."],
      );
      assert.deepEqual(
        papers.map(({ id }) => server.items.get(id)!.abstract),
        [null, "From another source."],
      );
    });

    it("leaves the paragraphs of an abstract that the website has in one line", async () => {
      const abstractNote = "One.\n\nTwo.";
      const [title, DOI] = ["Paper", "10.1/a"];
      server.addItem({ title, doi: DOI, abstract: "One. Two." });
      const mine = env.addItem({ fields: { title, DOI, abstractNote } });
      for (let i = 0; i < 2; i++) await sync();
      assert.equal(mine.getField("abstractNote"), abstractNote);
    });

    it("recognizes an older copy by the journal and the paragraphs that it had", async () => {
      const [before, after] = ["First parragraph.", "First paragraph."].map(
        (start) => `${start}\n\nSecond one.`,
      );
      const { id } = server.addItem({
        title: "Trust",
        source_display_name: "J. My Feild",
        abstract: before,
      });
      server.edit(id, {
        title: "On trust",
        source_display_name: "Journal of My Field",
        abstract: after,
      });
      const mine = addLocally({
        title: "Trust",
        publicationTitle: "J. My Feild",
        abstractNote: before,
      });
      editLocally(mine, { volume: "3" });
      for (let i = 0; i < 2; i++) await sync();
      assert.deepEqual(references(), [mine]);
      assert.equal(mine.getField("title"), "On trust");
      assert.equal(mine.getField("publicationTitle"), "Journal of My Field");
      assert.equal(mine.getField("abstractNote"), after);
      assert.equal(server.items.get(id)!.abstract, after);
    });

    it("does not take another work for an older copy of a corrected one", async () => {
      const { mine, id } = addCorrected("");
      server.items.get(id)!.authors = ["Carl Cole"];
      for (let i = 0; i < 2; i++) await sync();
      assert.equal(references().length, 2);
      assert.equal(mine.getField("title"), "Trust in goverment");
    });

    it("does not make Part II of the Part I in Zotero because the user did so on the website", async () => {
      const [title, next] = ["Trust in government: Part I", "Trust: Part II"];
      const { id } = server.addItem({ title, authors: ["Ann Adams"] });
      server.edit(id, { title: next });
      const ann = { firstName: "Ann", lastName: "Adams" };
      const creators = [{ creatorType: "author", ...ann }];
      env.addItem({ fields: { title }, creators });
      for (let i = 0; i < 2; i++) await sync();
      const titles = references().map((item) => item.getField("title"));
      assert.deepEqual(titles.sort(), [next, title].sort());
    });

    it("does not take another edition in Zotero for a reference that got its year on the website", async () => {
      const title = "Trust in government";
      const { id } = server.addItem({ title, authors: ["Ann Adams"] });
      server.edit(id, { publication_year: 2019 });
      const ann = { firstName: "Ann", lastName: "Adams" };
      const creators = [{ creatorType: "author", ...ann }];
      env.addItem({ fields: { title, date: "2003" }, creators });
      for (let i = 0; i < 2; i++) await sync();
      const years = references().map((item) => item.getField("date"));
      assert.deepEqual(years.sort(), ["2003", "2019"]);
    });

    it("lets what Zotero has win as well when the website adds a work that miscite did not take before", async () => {
      const mine = addLocally({
        title: "Trust",
        DOI: "10.1/a",
        publicationTitle: "Journal of My Field",
      });
      server.failure = (call) =>
        call.startsWith("createItem") ? httpError(500) : undefined;
      assert.equal((await sync()).errors, 1);
      server.failure = () => undefined;
      server.addItem({
        title: "Trust",
        doi: "10.1/a",
        source_display_name: "J. My Field",
      });
      for (let i = 0; i < 2; i++) await sync();
      assert.equal(mine.getField("publicationTitle"), "Journal of My Field");
      const { source_display_name: journal } = server.byTitle("Trust")!;
      assert.equal(journal, "Journal of My Field");
      assert.equal(server.items.size, 1);
    });

    it("lets what Zotero has win as well when miscite gets the same work while a sync is sending it", async () => {
      const mine = addLocally({
        title: "Trust",
        DOI: "10.1/a",
        publicationTitle: "Journal of My Field",
      });
      during("createItem", () =>
        server.addItem({
          title: "Trust",
          doi: "10.1/a",
          source_display_name: "J. My Field",
          abstract: "From the website",
          payload: { biblio: { volume: "3" } },
          zotero_item_key: "ERASED01", // of a Zotero that is no longer in use
        }),
      );
      for (let i = 0; i < 2; i++) assert.equal((await sync()).errors, 0);

      assert.equal(mine.getField("publicationTitle"), "Journal of My Field");
      assert.equal(mine.getField("abstractNote"), "From the website");
      assert.equal(mine.getField("volume"), "3");
      assert.deepEqual(references(), [mine]);
      assert.equal(server.items.size, 1);
      const stored = server.byTitle("Trust")!;
      assert.equal(stored.source_display_name, "Journal of My Field");
      assert.equal(stored.abstract, "From the website");
    });

    it("gets an edit that the website dated before a sync read the list, and saved after", async () => {
      addPapers(1);
      await sync();
      let updated_at = "";
      during("listItems", () => (updated_at = server.now()));
      await sync();
      Object.assign(server.byTitle("Paper 01")!, {
        abstract: "Long",
        updated_at,
      });
      await sync();
      assert.equal(reference("Paper 01").getField("abstractNote"), "Long");
    });

    it("fills the gaps of a reference that the website deletes and adds anew", async () => {
      const fields = { title: "Paper", doi: "10.1/a" };
      server.addItem({ ...fields, abstract: "Long" });
      await sync();
      const item = reference("Paper");
      await deleteOnWebsite("Paper");
      server.addItem(fields);
      for (let i = 0; i < 2; i++) await sync();
      assert.deepEqual(references(), [item]);
      assert.equal(item.deleted, false);
      assert.equal(item.getField("abstractNote"), "Long");
      assert.equal(server.byTitle("Paper")!.abstract, "Long");
    });

    it("sends an edit although miscite goes by a copy that is in the Trash here", async () => {
      addPapers(1);
      await sync();
      const item = reference("Paper 01");
      const stored = server.byTitle("Paper 01")!;
      stored.zotero_item_key = "OTHERPC1";
      editOnWebsite("Paper 01", { abstract: "From the other computer" });
      await sync();
      const fields = { title: "Paper 01" };
      env.addItem({ key: "TRASHED1", fields, deleted: true });
      stored.zotero_item_key = "TRASHED1";
      editLocally(item, { volume: "2" });
      assert.equal((await sync()).errors, 0);
      assert.equal(stored.payload.zotero_volume, "2");
      assert.equal(stored.zotero_item_key, item.key);
    });

    it("keeps the notes of a second copy that the other computer sends at the same time", async () => {
      const [, second] = [0, 1].map(() =>
        addLocally({ title: "Twice", DOI: "10.1/twice" }),
      );
      addNote(second, "<p>Mine</p>");
      during("createItem", () =>
        server.addItem({
          title: "Twice",
          doi: "10.1/twice",
          notes: "On the web",
          zotero_item_key: second.key,
        }),
      );
      for (let i = 0; i < 2; i++) {
        assert.deepEqual((await sync()).duplicateTitles, ["Twice"]);
      }
      const texts = second.getNotes().map((id) => env.items.get(id)!.getNote());
      assert.deepEqual(texts, ["<p>Mine</p>", "<p>On the web</p>"]);
      assert.equal(server.byTitle("Twice")!.notes, "Mine\n\nOn the web");
      assert.equal(server.items.size, 1);
    });

    it("writes the source where this type of reference has it", async () => {
      server.addItem({
        title: "Survey data",
        work_type: "dataset",
        source_display_name: "Zenodo",
      });
      await sync();
      assert.equal(reference("Survey data").fields.repository, "Zenodo");
    });

    it("does not link a website reference to another work with its title and year", async () => {
      const author = (lastName: string) => ({
        creatorType: "author",
        lastName,
      });
      const mine = env.addItem({
        fields: { title: "Introduction", date: "2019", volume: "3" },
        creators: [author("Adams")],
      });
      server.addItem({
        title: "Introduction",
        publication_year: 2019,
        authors: ["Bo Berg"],
        source_display_name: "Urban Governance",
      });
      await sync();
      assert.equal(live().length, 2);
      assert.deepEqual(mine.fields, {
        title: "Introduction",
        date: "2019",
        volume: "3",
      });
      assert.deepEqual(mine.getCollections(), []);
    });

    it("does not merge a website item into another paper with the same title and year", async () => {
      const mine = env.addItem({
        fields: { title: "Editorial", date: "2021", DOI: "10.1/mine" },
      });
      server.addItem({
        title: "Editorial",
        publication_year: 2021,
        doi: "10.2/other",
      });
      await sync();
      assert.equal(mine.getField("DOI"), "10.1/mine");
      assert.equal(live().length, 2);
    });

    it("keeps both of two papers that share their title and year, and reports the one an older server cannot add", async () => {
      server.isOld = true;
      for (const doi of ["10.1/one", "10.2/two"]) {
        const item = env.addItem({
          fields: { title: "Editorial", date: "2021", DOI: doi },
        });
        item.addToCollection(root.id);
      }
      const res = await sync();
      assert.equal(res.created, 1);
      assert.equal(res.errors, 1);
      assert.deepEqual(res.failedTitles, ["Editorial"]);
      assert.equal(live().length, 2);
    });

    it("leaves a second copy of a reference alone and names it, until the user merges the two", async () => {
      const copies = [0, 1].map(() => {
        const copy = env.addItem({
          fields: { title: "Twice", DOI: "10.1/twice" },
        });
        copy.addToCollection(root.id);
        return copy;
      });
      for (let i = 0; i < 2; i++) {
        const res = await sync();
        assert.equal(res.errors, 0);
        assert.deepEqual(res.duplicateTitles, ["Twice"]);
        assert.deepEqual(live(), ["Twice", "Twice"]);
        assert.equal(server.items.size, 1);
      }
      assert.ok(copies.every((copy) => copy.getCollections().length > 0));

      mergeItems(copies[0], copies[1]);
      assert.deepEqual((await sync()).duplicateTitles, []);
      assert.deepEqual(live(), ["Twice"]);
      assert.equal(server.items.size, 1);
    });

    it("sends the second copy once the user has made another work of it", async () => {
      const copies = [0, 1].map(() =>
        addLocally({ title: "Part one", DOI: "10.1/one" }),
      );
      assert.deepEqual((await sync()).duplicateTitles, ["Part one"]);
      editLocally(copies[1], { title: "Part two", DOI: "10.1/two" });
      assert.deepEqual((await sync()).duplicateTitles, []);
      assert.equal(server.byTitle("Part two")!.doi, "10.1/two");
      assert.equal(server.items.size, 2);
    });
  });
});
