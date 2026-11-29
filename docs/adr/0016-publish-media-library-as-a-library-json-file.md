# 16. Publish a media library as a `library.json` file in the folder

Status: accepted (2026-11-09).

## Decision

A folder marked as a media library gets a generated index at `<folder>/library.json`, a full snapshot in JSON Feed 1.1. Players fetch it over plain WebDAV with `If-None-Match`, and an unchanged index answers `304` without touching storage. The index file is also the library's on switch. Creating a library writes it, removing the library deletes it, and a library whose index is gone is off and is deleted by the next sweep or scan, never recreated. A folder that already holds an entry named `library.json` cannot become a library. Libraries never nest. The media type is inferred per file, so a folder may mix movies and shows. The index stays one file however many videos it holds, and a scan streams it one listing page at a time.

## Why

- Players that walk every folder and re-scrape every file are slow on a large drive. ZPan already knows the tree and can publish it once.
- A file in the folder needs no client protocol beyond WebDAV GET, and it carries its own on switch, so no second setting can disagree with it.
- Refusing to take over a `library.json` the user put there means ZPan never overwrites a user's file.
- One file is what clients can diff by item `id`. Bounding the scan's memory to one page and one multipart part keeps it inside the 128 MB Workers isolate at any library size.

## Consequences

- The index uses the workspace's quota, and a scan that does not fit fails as a quota failure.
- A very large library makes a very large index (about 350 MB of JSON for a million videos). Players download and parse the whole file when it changes.
- Items carry only the filename-derived `_media` and the video's TMDB id. Players read titles and artwork from the sidecars.
- Overlap that a move, a restore or a race still allows is made harmless at scan time: the older library scans and the newer one fails, which shows in the task list.
