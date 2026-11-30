# 16. Publish a media library as a `library.json` file in the folder

Status: accepted (2026-11-09).

## Decision

A folder marked as a media library gets a generated index at `<folder>/library.json`, a full snapshot in JSON Feed 1.1. Players fetch it over plain WebDAV with `If-None-Match`, and an unchanged index answers `304` without touching storage. The index file is also the library's on switch. Creating a library writes it, removing the library deletes it, and a library whose index is gone is off and is deleted by the next sweep or scan, never recreated. A folder that already holds an entry named `library.json` cannot become a library. Libraries never nest. The media type is inferred per file, so a folder may mix movies and shows. The index stays one file however many videos it holds, and a scan streams it one listing page at a time.

Each video's item lists the video as its first attachment, then the subtitles beside it. A subtitle is a file in the video's folder named `<video name without extension>.<ext>` or `<video name without extension>.<language>.<ext>`, where the extension is srt, ass, ssa, vtt or sub and the language is a BCP 47-shaped tag such as `en`, `chs` or `zh-CN`. Each subtitle attachment carries its MIME type and size, and `_language` when the name has a tag. A name that repeats a video's whole stem belongs to that video, so `Movie.en.srt` beside both `Movie.mkv` and `Movie.en.mkv` belongs to `Movie.en.mkv`. The scan finds subtitles with one extra query per listing page, a range probe on each video's stem, so the change needs no new fingerprint rule.

## Why

- Players that walk every folder and re-scrape every file are slow on a large drive. ZPan already knows the tree and can publish it once.
- Players find subtitles from the index without walking the folders. The naming is the one Kodi, Plex and Jellyfin already read, and `_language` keeps the tag as written because JSON Feed attachments have no language field.
- A file in the folder needs no client protocol beyond WebDAV GET, and it carries its own on switch, so no second setting can disagree with it.
- Refusing to take over a `library.json` the user put there means ZPan never overwrites a user's file.
- One file is what clients can diff by item `id`. Bounding the scan's memory to one page and one multipart part keeps it inside the 128 MB Workers isolate at any library size.

## Consequences

- The index uses the workspace's quota, and a scan that does not fit fails as a quota failure.
- A very large library makes a very large index (about 350 MB of JSON for a million videos). Players download and parse the whole file when it changes.
- Items carry only the filename-derived `_media`, the video's TMDB id and its subtitles. Players read titles and artwork from the sidecars.
- Every change in a library's subtree already moves the fingerprint, so adding, renaming or removing a subtitle rewrites the index at the next sweep, and other non-video changes still leave it untouched.
- A subtitle whose more exact video falls on another listing page, which takes two videos named `X` and `X.<language>` in one folder, is also attached to `X`.
- Overlap that a move, a restore or a race still allows is made harmless at scan time: the older library scans and the newer one fails, which shows in the task list.
