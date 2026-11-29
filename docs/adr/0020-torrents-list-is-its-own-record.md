# 20. Keep a workspace's Torrents list as its own record, not download tasks or drive files

Status: accepted (2026-11-27). Delivered in #745.

## Decision

A workspace's Torrents list is the `workspace_torrents` table. It is not the workspace's download tasks and it holds no `matters` rows. An entry means "this workspace holds this torrent", however many download runs that took, including none for an instant transfer. The list shows the torrent's own file tree, never a scraped layout. An entry that failed stores `failed` and a reason. Every other status is derived from the torrent and its tasks and is never stored.

Where a torrent lands depends on who asked for it. A remote download adds a list entry and drive files. A StremThru add adds only a list entry, and drive files appear only when someone chooses Save to drive.

## Why

- A task is one run of a download. A torrent can be held without a run (instant transfer), by many runs (retry), or by a run that was removed.
- Addons that use ZPan as a Debrid service must not fill the user's drive or spend quota.
- A stored status would go stale as the torrent downloads, verifies and is evicted. Deriving it keeps one source of truth.

## Consequences

- A list entry costs no quota. Only drive files do.
- A StremThru entry expires when it has not been played for the retention period. A remote-download entry never expires, because removing it is the user's choice.
- Two requests for one torrent make one entry. A torrent URL entry is matched by its link, or merged once its infoHash is learned.
- Eviction treats the two holders differently. A drive file holds the torrent until it is purged. A list entry holds it until removed or expired.
