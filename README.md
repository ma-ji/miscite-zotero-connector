# Miscite Connector for Zotero

A Zotero plugin (7, 8, 9 & 10) that provides bidirectional synchronization between [miscite.review](https://miscite.review) and your Zotero library.

## Features

- **Two-way sync** — pull items from miscite into Zotero and push local changes, collection moves, notes, and attachments back
- **File attachments** — download web-uploaded and auto-downloaded PDFs from miscite; upload Zotero attachments (up to 50 MiB across supported document, image, web snapshot, and archive formats) with SHA-256 deduplication
- **Whole-library deduplication** — existing Zotero items matching by DOI, OpenAlex ID, or title + year are linked into `"miscite.review"` instead of duplicated
- **Collection sync** — miscite folders become nested subcollections under a `"miscite.review"` root collection; `Readlist` is user-curatable (default destination for miscite search saves), while `Own publications` and `Unfiled` are server-managed
- **Two-way plain-text notes** — synced cleanly via a tracked child note with HTML ↔ plain-text conversion and explicit clearing support
- **Incremental sync** — keyset cursor pagination and watermarked retries transfer only changes since the last sync
- **Auto-sync** — enabled by default once an API token is configured (5, 15, 30, or 60 minutes) and runs via a window-independent timer
- **Delete propagation** — items, user collections, and files deleted in Zotero propagate to miscite (restoring from Trash before sync cancels the pending delete)
- **Citation metrics & OpenAlex ID** — OpenAlex ID, citation count, and FWCI stored in Zotero's Extra field without overwriting user lines
- **Localization** — English and Chinese (zh-CN)

## Installation

**Requirements:** Zotero 7, 8, 9, or 10 and a [miscite.review](https://miscite.review) account.

1. Download the latest `.xpi` file from [Releases](https://github.com/ma-ji/miscite-zotero-connector/releases)
2. In Zotero, go to **Tools → Add-ons**
3. Click the gear icon → **Install Add-on From File…**
4. Select the downloaded `.xpi` file

Once installed, future updates are delivered automatically via Zotero's built-in add-on updater.

## Setup

1. Go to **Zotero → Settings → miscite Connector** (or **Edit → Settings → miscite Connector** on Windows/Linux)
2. Enter your API token (generate one from **Account → API Tokens** on miscite.review)
3. Click **Test Connection** to verify
4. Auto-sync is enabled by default and starts automatically as soon as your API token is saved (adjust the interval or toggle it off anytime)

The connector syncs with `https://miscite.review`; the server URL is fixed in the extension and is not a user preference.

## Usage

### Syncing

From **Zotero → Settings → miscite Connector**:

- **Sync Now** — runs an incremental two-way mirror sync (only changes since last sync)
- **Full Re-sync** — safely reconciles local pending deletes and edits, then pulls the full miscite library with server tombstones and self-heals any duplicate folders (without wiping local keymaps or discarding local changes; disabled while a sync is running)

All synced items are organized inside subcollections under the **"miscite.review"** collection in your personal Zotero library (without attaching hidden direct `"miscite.review"` root membership to filed items). When pulling from miscite, the connector checks your personal library for an existing matching item (by DOI, OpenAlex ID, or title + year) and links it into `"miscite.review"` to prevent duplicates; unmatched items and collections outside `"miscite.review"` are left untouched. Moving a synced item out of its last `"miscite.review"` subcollection into an outside personal collection removes it from miscite cleanly without recreating it in `Unfiled`, and server deletions detach (rather than trash) items that also belong to outside personal Zotero collections.

### How sync works

1. **Reconcile & push local deletes first** — local item, file, and user-created collection deletes (including Trash, permanent deletes, duplicate merges, Zotero-Synced deletes from another computer, and explicit removals from the `"miscite.review"` subtree) propagate to miscite before pull so deleted items are never resurrected. Restoring an item from Zotero Trash cancels its delete cleanly.
2. **Pull & deduplicate collections** — miscite folder paths sync by durable Zotero collection key (`zotero_collection_key`) and become nested subcollections under `"miscite.review"`. Any duplicate sibling folders or case variants (e.g. `Readlist` vs `readlist`) created across multiple Zotero-Synced computers are automatically merged without losing items. Protected system collections (`Unfiled`, `Readlist`, `Own publications`) always retain their canonical server names; `Readlist` is user-curatable while `Own publications` and `Unfiled` memberships are server-authoritative.
3. **Pull items (3-way mirror)** — new items from miscite are linked by durable `zotero_item_key`, DOI, OpenAlex ID, or title + year without duplication across multiple Zotero-Synced computers. 3-way per-item snapshots ensure server background enrichments (abstracts, authors, auto-PDFs) never revert local Zotero collection moves or edits.
4. **Push local changes atomically** — unmapped items placed in `"miscite.review"`, collection membership moves, edited metadata, explicit field/note clears, nested custom collection paths, and eligible attachments (≤ 50 MiB, supported extensions) are pushed atomically to miscite while honoring server tombstones (`410 Gone`) and key-binding races (`409 Conflict`).

When the same item changes on both sides, 3-way snapshot diffing preserves independent changes (e.g. a server abstract backfill alongside a local folder move) and uses the newer UTC timestamp only on true concurrent edits to the same facet. Explicit clearing of previously populated fields (`doi`, `source_display_name`, `publication_year`, `abstract`, `authors`, `notes`) mirrors cleanly in both directions without letting sparse newly-linked items overwrite OpenAlex-enriched metadata. Server-sourced OpenAlex ID and citation metrics are refreshed in the Extra field.

Sync keymaps, 3-way snapshots, and retry/delete queues are stored atomically in `miscite-connector-state.json` inside your Zotero profile directory (automatically migrated from legacy preferences on first run) to keep Zotero `prefs.js` small and fast.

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
│   ├── field-mapper.ts   # Bidirectional field/type/note mapping
│   ├── file-sync.ts      # File attachment pull/push with size/type guards
│   ├── preferences.ts    # Preferences pane event wiring & live status
│   ├── sync-state.ts     # Preference-backed keymaps, queues & sync status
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

To publish a new release:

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
