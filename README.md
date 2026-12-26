# Miscite Connector for Zotero

A Zotero plugin (7, 8, 9 & 10) that provides bidirectional synchronization between [miscite.review](https://miscite.review) and your Zotero library.

## Features

- **Two-way sync** — pull items from miscite into Zotero and push local changes, collection moves, notes, and attachments back
- **File attachments** — download web-uploaded and auto-downloaded PDFs from miscite; upload Zotero attachments (up to 50 MiB across supported document, image, web snapshot, and archive formats) with SHA-256 deduplication
- **Whole-library deduplication** — a miscite reference that you already have in Zotero is linked into `"miscite.review"` instead of added twice, but only when it is clearly the same work; what you have filled in is kept, except where you have corrected it since on the website or on another computer, and gaps are filled from miscite
- **Collection sync** — miscite folders become nested subcollections under a `"miscite.review"` root collection; `Readlist` is user-curatable (default destination for miscite search saves), while `Own publications` and `Unfiled` are server-managed
- **Two-way notes** — miscite stores notes as plain text (up to 8,000 characters); your formatting and longer notes stay as they are in Zotero. An edit on the website changes only the words you edited there; where the formatting makes that impossible, or when you edited the note in Zotero as well, the website's text is added as another note
- **Incremental sync** — keyset cursor pagination and watermarked retries transfer only changes since the last sync
- **Auto-sync** — enabled by default once an API token is configured (5, 15, 30, or 60 minutes) and runs via a window-independent timer
- **Delete propagation** — items, user collections, and files deleted in Zotero propagate to miscite; large deletes wait for your confirmation (see [What deleting does](#what-deleting-does))
- **Citation metrics & OpenAlex ID** — OpenAlex ID, citation count, and FWCI stored in Zotero's Extra field without overwriting user lines
- **Localization** — English and Chinese (zh-CN)

## Installation

**Requirements:** Zotero 7, 8, 9, or 10 and a [miscite.review](https://miscite.review) account.

1. Download the latest `.xpi` file from [Releases](https://github.com/ma-ji/miscite-zotero-connector/releases) (in Firefox, right-click the link and choose **Save Link As…**)
2. In Zotero, go to **Tools → Plugins**
3. Click the gear icon, choose to install from a file, and select the downloaded `.xpi` file

Once installed, future updates are delivered automatically via Zotero's built-in plugin updater.

## Setup

1. Go to **Zotero → Settings → miscite Connector** (or **Edit → Settings → miscite Connector** on Windows/Linux)
2. Click **Open miscite Account**, create a token under **API Tokens**, and paste it into **API Token**
3. Click **Test Connection** to verify
4. The first sync starts a few seconds later. With many references and PDFs it takes a while: the settings show how far it is, and you can keep working in Zotero
5. After that, the connector syncs every 15 minutes (adjust the interval or turn it off anytime)

To use Zotero on two computers, see [Two computers](#two-computers).

The connector syncs with `https://miscite.review`; the server URL is fixed in the extension and is not a user preference.

## Usage

### Syncing

From **Zotero → Settings → miscite Connector**:

- **Sync Now** — runs an incremental two-way mirror sync (only changes since last sync)
- **Full Re-sync** — safely reconciles local pending deletes and edits, then pulls the full miscite library with server tombstones, self-heals any duplicate folders, and uploads references, edits, and files again that miscite has lost, for example because it had to be restored from a backup (without wiping local keymaps or discarding local changes; disabled while a sync is running)

All synced items are organized inside subcollections under the **"miscite.review"** collection in your personal Zotero library (without attaching hidden direct `"miscite.review"` root membership to filed items). When pulling from miscite, the connector checks your personal library for an existing item of the same work and links it into `"miscite.review"` to prevent duplicates; unmatched items and collections outside `"miscite.review"` are left untouched. Moving a synced item out of its last `"miscite.review"` subcollection into an outside personal collection removes it from miscite cleanly without recreating it in `Unfiled`, and server deletions detach (rather than trash) items that also belong to outside personal Zotero collections.

Two references count as the same work when they share a DOI or OpenAlex ID, or have the same title and nothing else that is known of both differs (such as author, journal, year, volume, pages, or the address of a web page). A short title like "Editorial" needs more in common. A chapter is not taken for its book, nor a preprint for the published article. In doubt, both stay.

If one work is in `"miscite.review"` twice, miscite keeps it once, and the settings name it. Nothing is deleted. If the two really are the same, select both in Zotero, right-click, and choose **Merge Items**: citations in your documents keep working, and no PDF is lost.

A folder with one of miscite's own names (such as `Own publications` or `Reading list`), or with a path of more than 120 characters, stays in Zotero only. References that you add to it are synced all the same; on miscite they are in `Unfiled`, or in the synced folder above it.

On miscite, a comma shows how to read the name of an author that would be misread without it: `García Márquez, Gabriel` has a family name of two words, and `Greenpeace Nordic,` is an organization, which Zotero gets as a single field. If only the way of writing a name differs, both sides keep theirs. Types without authors in Zotero use their main role, such as the inventors of a patent or the programmers of software.

### What deleting does

Deleting on miscite is final, so the connector passes a delete on only when it is clear that you meant it.

| In Zotero you…                                                                                                                          | On miscite                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| move a reference to the Trash, or delete it                                                                                             | It is deleted. Restoring it from the Trash adds it again.                                                                                                                    |
| take a reference out of `"miscite.review"`                                                                                              | It is deleted. The Zotero item stays in your library. Putting it back adds it again.                                                                                         |
| merge two references with **Merge Items**                                                                                               | The one that Zotero discards is deleted. Its PDFs move to the one that stays.                                                                                                |
| delete a folder inside `"miscite.review"`                                                                                               | The folder is deleted. Its references are kept, in `Unfiled`.                                                                                                                |
| delete an attachment                                                                                                                    | The file is deleted.                                                                                                                                                         |
| delete or take out 20 or more references at once (5 or more if that is at least half of the synced ones), or delete as many attachments | Nothing, until you click **Sync Now** and choose between deleting them on miscite and bringing them back in Zotero.                                                          |
| delete the `"miscite.review"` folder                                                                                                    | Nothing. Syncing pauses until you restore the folder. When it is gone for good, **Sync Now** downloads your miscite library again and takes its references out of the Trash. |

While a large delete waits for your answer, deleted folders and attachments wait with it, also if you add or delete other references meanwhile. The connector also asks when synced references are gone although Zotero never reported a delete, for example after Zotero had to restore its database from a backup, and before it deletes a reference to which you have added a note or a PDF on the website that Zotero does not have yet.

If you move a reference into a folder and that folder is gone for good before the next sync, because you delete it and empty the Trash or because Zotero's own sync brings the delete from your other computer, the reference counts as taken out of `"miscite.review"`.

What you delete on miscite goes to the Zotero Trash; a reference that is also in one of your own collections only leaves `"miscite.review"`. If you use Zotero's own sync and it has not run since the delete, the connector waits for it: on your other computer, you may only have moved the reference to another folder. For the same reason, a reference that you take out of `"miscite.review"` is deleted on miscite only once Zotero's own sync has run, or after a day; otherwise it could end up in the Trash. A note that you empty on the website goes to the Trash as well.

An attachment goes to the Trash only if its file was deleted or replaced on miscite. If you have highlighted or changed it, it stays. A file that miscite has lost is uploaded again.

### Two computers

Install the connector on both computers and use a token of the same miscite account. This works with Zotero's own sync, and also if you have never set that up. If you have set it up and then unlinked your Zotero account, the connector still leaves it to Zotero's own sync to bring what the other computer has added: turn it on again.

**With Zotero's own sync**, turn it on on both computers, and let it finish on the second one before you enter the token there. What one computer has synced with miscite, the connector on the other leaves to Zotero's own sync, so that nothing is added twice. The settings say how many references are still missing or out of date for that reason. If one has arrived but is still not the same as on miscite a day after its last change there, the connector stops waiting and brings the two together. If both computers get a new PDF or note from miscite before Zotero's own sync runs, Zotero has it twice; you can delete either copy, and it stays on miscite. If you change a field twice in a short time while the other computer is running as well, the first change may win. After you restore a reference from the Trash, click **Sync Now** before you go on with the other computer; otherwise the connector there may move it to the Trash again.

**Without Zotero's own sync**, miscite carries references, notes, folders, and files from one computer to the other. If both had a reference before you connected them and the two differ, what you have corrected since miscite got it replaces the old value. Otherwise the copy that you edited last counts, the other fills its gaps (also a field that you have emptied), and the notes of both stay. Zotero keeps one date for a whole reference, and a new tag or folder changes it as well, except in the first minute after you added the reference. Later changes to volume, issue, pages, and other details that the website does not show are saved on miscite, but do not reach the other computer. A reference that you restore from the Trash is added to the other computer as a new item; the old one stays in the Trash there.

### Stopping, switching accounts, and problems

- **Stop syncing:** turn off automatic sync or remove the token. Your references stay both in Zotero and on miscite.
- **Another account:** when a token belongs to another miscite account, syncing pauses. **Sync Now** asks before it uploads the references in `"miscite.review"` to that account; the earlier account keeps its library.
- **Offline, or miscite is not available:** the settings show the reason, and the next sync goes on from there.
- **Rejected token:** automatic sync waits until you enter a new token.
- **Errors with single references:** the settings name them, everything else is synced, and the next sync tries them again.

### How sync works

1. **Reconcile & push local deletes first** — local item, file, and user-created collection deletes (including Trash, permanent deletes, duplicate merges, Zotero-Synced deletes from another computer, and explicit removals from the `"miscite.review"` subtree) propagate to miscite before pull so deleted items are never resurrected. Restoring an item from Zotero Trash cancels its delete cleanly. Subfolders and references that you moved out of a folder before you deleted it keep their new place.
2. **Pull & deduplicate collections** — miscite folder paths sync by durable Zotero collection key (`zotero_collection_key`) and become nested subcollections under `"miscite.review"`. Any duplicate sibling folders or case variants (e.g. `Readlist` vs `readlist`) created across multiple Zotero-Synced computers are automatically merged without losing items. If a folder got a new name on both sides, the one on miscite counts, and so does its place if it was moved on both. Protected system collections (`Unfiled`, `Readlist`, `Own publications`) always retain their canonical server names; `Readlist` is user-curatable while `Own publications` and `Unfiled` memberships are server-authoritative.
3. **Pull items (3-way mirror)** — new items from miscite are linked by durable `zotero_item_key`, or to an unlinked item of the same work (by the rule that miscite uses), without duplication across multiple Zotero-Synced computers. An item number that miscite gives to another reference, after a restore from a backup, is not taken for the old one. The record of each reference holds its folders and a fingerprint of every field on miscite and in Zotero at the last sync. Each side is compared with its own past, because Zotero may store a text in another form than it was given (a note without its blank lines, for example); so neither that nor server background enrichments (abstracts, authors, auto-PDFs) ever revert local Zotero collection moves or edits.
4. **Push local changes atomically** — unmapped items placed in `"miscite.review"`, collection membership moves, edited metadata, explicit field/note clears, nested custom collection paths, and eligible attachments (≤ 50 MiB, supported extensions) are pushed atomically to miscite while honoring server tombstones (`410 Gone`) and key-binding races (`409 Conflict`).

When the same item changes on both sides, 3-way snapshot diffing preserves independent changes (e.g. a server abstract backfill alongside a local folder move) and compares the times only if you edited the same field on both: miscite notes when you corrected a field, on the website or in the Zotero of another computer, and what it was before. What miscite has looked up by itself never replaces an edit; notes keep both versions. If miscite has an older version than at the last sync, it was restored from a backup, and Zotero's values are sent again. Explicit clearing of previously populated fields (`doi`, `source_display_name`, `publication_year`, `abstract`, `authors`, `notes`) mirrors cleanly in both directions without letting sparse newly-linked items overwrite OpenAlex-enriched metadata. Server-sourced OpenAlex ID and citation metrics are refreshed in the Extra field.

Sync keymaps, 3-way snapshots, and retry/delete queues are stored atomically in `miscite-connector-state.json` inside your Zotero profile directory (automatically migrated from legacy preferences on first run) to keep Zotero `prefs.js` small and fast. During a sync the file is written at most once a second, and once more at the end.

### Item type mapping

| miscite / OpenAlex type                                         | Zotero type      |
| --------------------------------------------------------------- | ---------------- |
| article, journal-article, review, editorial                     | Journal Article  |
| book, monograph                                                 | Book             |
| book-chapter, book-section, book-part, chapter, reference-entry | Book Section     |
| conference-paper, proceedings-article, paper-conference         | Conference Paper |
| dataset                                                         | Dataset          |
| dissertation, thesis                                            | Thesis           |
| preprint, posted-content                                        | Preprint         |
| report                                                          | Report           |
| letter                                                          | Letter           |
| patent                                                          | Patent           |
| webpage                                                         | Web Page         |
| software                                                        | Computer Program |

### Citation metrics & OpenAlex ID

OpenAlex ID (`OpenAlex: W…`), citation count, and FWCI (Field-Weighted Citation Impact) from miscite are stored in Zotero's **Extra** field. User-added content in the Extra field is preserved during updates.

---

## Development

### Prerequisites

- [Node.js](https://nodejs.org/) >= 22.22.3 (use `nvm use` against `.nvmrc`, or rely on the local build-time `node` devDependency which puts Node 22 on `node_modules/.bin` for `npm run` scripts even when the system `node` is older)
- [Zotero 7, 8, 9, or 10](https://www.zotero.org/)

### Getting started

```bash
git clone https://github.com/ma-ji/miscite-zotero-connector.git
cd miscite-zotero-connector
npm install
cp .env.example .env
# Edit .env with your Zotero binary and profile paths
```

### Commands

```bash
npm start            # Launch Zotero with hot-reload
npm run build        # Build .xpi to .scaffold/build/
npm run test:unit    # Run unit tests
npm run lint:check   # Check formatting and lint rules
npm run lint:fix     # Auto-fix
```

### Project structure

```text
src/
├── index.ts              # Entry point, global setup
├── addon.ts              # Addon class with lifecycle state
├── hooks.ts              # Lifecycle hooks, sync triggers, delete/collection notifier
├── modules/
│   ├── sync-engine.ts    # Core 4-phase sync orchestration
│   ├── miscite-api.ts    # REST API client for miscite
│   ├── library.ts        # Personal library & root collection management
│   ├── item-record.ts    # What changed on which side since the last sync
│   ├── field-mapper.ts   # Bidirectional field/type/note mapping
│   ├── same-work.ts      # Whether two references are the same work (as on miscite)
│   ├── file-sync.ts      # File attachment pull/push with size/type guards
│   ├── preferences.ts    # Preferences pane event wiring & live status
│   ├── sync-messages.ts  # Texts and questions for notifications, status & dialogs
│   ├── sync-state.ts     # State file with keymaps, records & queues; sync status
│   └── utils.ts          # Logging utilities
└── utils/
    ├── ztoolkit.ts       # Minimal toolkit (BasicTool + ProgressWindow) setup
    ├── locale.ts         # Fluent localization helpers
    └── prefs.ts          # Type-safe preference access

addon/
├── bootstrap.js          # Zotero plugin lifecycle entry point
├── manifest.json         # Plugin manifest with placeholders
├── prefs.js              # Default preference values
├── content/
│   ├── preferences.xhtml # Settings UI
│   └── icons/            # Plugin icons (48px, 96px)
└── locale/
    ├── en-US/            # English strings
    └── zh-CN/            # Chinese strings
```

### Releasing

Releases are automated via GitHub Actions. When a `v*` version tag is pushed, the [release workflow](.github/workflows/release.yml) builds the production XPI, refreshes `update.json` / `update-beta.json` on the `release` GitHub Release (for over-the-air updates in Zotero), and creates the versioned GitHub Release with the XPI and update manifests attached.

To publish a new release, first describe it in [CHANGELOG.md](CHANGELOG.md), in a section named after its tag. The [release notes workflow](.github/workflows/release-notes.yml) makes that section the text of the GitHub Release, also when you correct it later. Then:

```bash
npx bumpp
```

This will interactively prompt you to pick a version bump (patch/minor/major), update `package.json`, create a git tag, and push — which triggers the release workflow automatically.

Alternatively, bump `"version"` in `package.json` and `package-lock.json`, commit, then tag and push manually:

```bash
git tag v0.2.0
git push origin main v0.2.0
```

## License

AGPL-3.0-or-later
