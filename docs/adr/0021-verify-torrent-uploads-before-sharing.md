# 21. Verify a downloader's torrent upload against the infoHash before others get it

Status: accepted (2026-11-27). Delivered in #684 and #687.

## Decision

A torrent's bytes reach other workspaces only after they match the infoHash. Three checks run: the SHA-1 of the reported info dictionary equals the infoHash, the uploaded files match the dictionary's structure, and every piece's SHA-1 matches. The piece check reads the bytes back from storage as a background job. On R2 it covers the whole torrent. On storages that charge egress it covers a random sample of 32 pieces. A failure marks the torrent `invalid` and records the downloader that filled it. The workspace that ran the download keeps access while the check runs. Streaming a torrent before it is ready follows the same rule one piece at a time.

## Why

- Downloaders are user-run, so their uploads are not trusted. A forged upload under a popular infoHash would poison every later holder.
- The dictionary check comes first because a forged dictionary could carry forged piece hashes.
- Reading R2 from Workers has no egress fee, so a full check is free there. Elsewhere a full read costs as much as serving the torrent once, and a sample of 32 pieces catches a substituted file with near certainty.
- The check runs in follow-up messages over piece ranges, so no invocation reaches Workers CPU or subrequest limits.

## Consequences

- Each torrent records whether it was verified `full` or `sampled`.
- Sidecars and metadata have no hash. They are the first downloader's scrape, shared as it is. A holder corrects a wrong match by editing their own drive files.
- Where background jobs are off, such as branch previews, the sample runs inside the completion request.
