# 22. Stream a torrent from verified piece chunks while it downloads

Status: accepted (2026-11-28). Delivered in #776, #778 and #793.

## Decision

A downloader that reports the `torrent_stream` capability uploads the pieces players want ahead of the finished files, as chunks stored at `bt/<infoHash>/stream/<first>-<count>`. The server hashes every piece again before it stores a chunk. A stream link, `/stremthru/stream/<token>`, reads the chunks through the server while the torrent is not ready, and the file once it is. StremThru adds run on a BitTorrent client built into the downloader, which can prioritize single pieces. Remote downloads stay on the configured engine and stream from the pieces it already has.

## Why

- Addons wait about 20 seconds for a torrent to be `downloaded` before they play a placeholder. Without streaming, the first viewer of every new title sees only the placeholder.
- The bytes served are verified pieces, so the rule that unverified bytes never reach other workspaces still holds without waiting for the whole torrent.
- qBittorrent's Web API and Aria2 cannot prioritize single pieces, so StremThru adds need an engine that can.
- A link that reads through the server cannot redirect to the bucket. A browser media element refuses ranges of one resource from different origins.

## Consequences

- A streamed piece is uploaded twice, once in a chunk and once in its file. Chunks are deleted when the torrent becomes ready or invalid.
- Streamed bytes pass through the server, and a storage other than R2 charges egress for them.
- The downloader binary grows from about 10 MB to 27 MB, because the built-in engine brings WebRTC with it.
- A remote download streams from qBittorrent's sequential download, so a seek past what it reached waits.
- A finished StremThru add is handed to the configured qBittorrent or Aria2, which seeds it (#788). A downloader with neither does not seed it.
