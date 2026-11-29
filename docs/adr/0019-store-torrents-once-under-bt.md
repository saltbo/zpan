# 19. Store each torrent once under `bt/<infoHash>/`, referenced by drive files

Status: accepted (2026-11-27). Delivered in #684, #687, #706, #715 and reworked in #737, #738 and #745.

## Decision

A torrent is identified by its BitTorrent v1 infoHash alone, across all storages. Everything a torrent download uploads, the files and the scraper's sidecars, is stored once under the reserved object-key prefix `bt/<infoHash>/`. A drive file may reference an object there. Changing such a file writes a new object the file owns and points the file at it, and deleting it removes only the file. An object under `bt/` is never overwritten, and only eviction deletes it. The S3 gateway refuses any other deletion there. Ordinary uploads are never deduplicated.

## Why

- Many workspaces want the same torrent. One copy lets the second request finish by writing rows instead of downloading and copying bytes (instant transfer).
- The infoHash is the only identity both the user and the swarm already agree on. Hashing every upload would cost reads on every storage and would not help files that are not torrents.
- A reference that is never overwritten and never deleted by its holders cannot corrupt another holder's file, so no reference counting runs on the hot path. Eviction counts holders once, in the same batch that deletes.
- `bt/` cannot collide with drive keys (`<orgId>/...`) or image-hosting keys (`ih/...`), so one prefix test tells every code path to leave the object alone.

## Consequences

- Storage usage counts a torrent once, however many workspaces hold it. Quota counts drive files by their full size.
- A reference cannot leave its storage, so moving such a file to another storage is rejected.
- Copy and WebDAV `COPY` write another reference. Overwrite writes an owned object. Both need the release path to skip `bt/` keys.
- A torrent downloaded by a downloader that never reports an info dictionary is uploaded as ordinary drive files and stays off the instance.
- Only v1 and hybrid torrents are kept. v2 per-file hashing is not used.
