# Changelog

Each section is also the text of its [release](https://github.com/ma-ji/miscite-zotero-connector/releases) on GitHub.

## v0.4.0

For Zotero 7, 8, 9, and 10. If you already have the connector, Zotero updates it by itself. Otherwise, see [Installation](https://github.com/ma-ji/miscite-zotero-connector#installation).

- **What you typed stays.** The connector now knows which side changed a field since the last sync. What miscite looks up by itself never replaces your corrections.
- **Large deletes wait for your answer.** The connector asks before it deletes many references on miscite. It also asks when references have disappeared without a delete in Zotero, for example after a restored backup, and before it deletes a reference that has notes or files only on the website.
- **Two computers** no longer undo each other's edits, moves, and deletes.
- **Notes keep their formatting** in Zotero when you edit them on the website.
- **The settings show how far a sync is** and name the references that could not be synced.

[All changes since v0.3.3](https://github.com/ma-ji/miscite-zotero-connector/compare/v0.3.3...v0.4.0)
