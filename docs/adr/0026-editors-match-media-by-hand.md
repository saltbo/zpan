# 26. Editors match media by hand, and ZPan still never calls TMDB

Status: accepted (2026-11-30). Answers #806. Amends the consequences of [ADR 1](0001-scrape-media-in-the-downloader.md).

## Decision

An editor of the workspace sets, replaces or clears the `media` metadata of a video or a folder from the web UI, through `GET`, `PUT` and `DELETE /api/objects/{id}/metadata/media`. A viewer cannot. The match is what the editor gives:

- **The title.** The editor finds it on themoviedb.org and pastes its link, or its number, and types the title, year and overview. A video takes a movie match, a folder a show match.
- **The artwork.** The poster and fanart are images already in the workspace, picked from the folder the match is on. The server refuses any image field that is not a live image in the same workspace.
- **No sidecars.** A manual match writes only the metadata. ZPan creates no `.nfo` or image file.
- **Whoever wrote it before.** An editor's match replaces any match, the downloader's included. A download task still writes a reused show folder only while it has none, so it never overwrites the editor's.
- **Show folders and their episodes.** Correcting a show folder to another series moves the episodes under it that carried the old series to the new one, keeping their season and episode numbers and dropping the episode titles, overviews and stills of the old series. Clearing the folder clears those episodes. A change to the title or year alone leaves them.

## Why

- ADR 1 keeps TMDB off the server: no stored credential, no Workers subrequests, no job state. A browser search would need a TMDB credential in the browser, which the server would have to hand out or the user would have to paste, so it moves the credential rather than removing it.
- A downloader holds a TMDB token, but asking one to search or fetch for the browser needs a request and reply over the download hub, which exists only on Workers, and an online downloader with scraping on. Most uploads, WebDAV writes and extracted archives have neither. A manual match works on every runtime and edition with no downloader.
- A wrong match and an upload without one are the rare cases, so a manual exit fits them. Pasting a TMDB link is how players such as Jellyfin identify a title by hand too.
- Writing sidecars would create files in the user's folders that the user did not upload, and ADR 16 keeps ZPan from taking over a user's files. `library.json` carries the match's TMDB id, and the next sweep publishes it (ADR 15), so a player that reads the index gets the corrected id. Jellyfin and Kodi that read only sidecars keep their own identify.
- Episodes of a show carry the series id, so a corrected show left them pointing at the wrong series in `library.json`. Their season and episode numbers come from the files and stay true; their titles, overviews and stills belonged to the wrong series.

## Consequences

- ADR 1's "only a download task's upload token writes `media`" now reads: a download task's upload token writes `media` on what its task uploaded, and an editor writes it on anything in the workspace.
- A manual match has no genres, runtime or original title unless the TMDB title stays the same, in which case they are kept.
- Episode titles, overviews and stills of a corrected show stay empty until a downloader scrapes them again. Episodes cannot be matched one by one from the UI; the API takes an episode match from an editor.
- A manual match is not copied to the torrent's cached entry (ADR 19), so a later instant transfer of the same torrent gets the downloader's match.
