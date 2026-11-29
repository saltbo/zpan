# 15. Detect media library changes with a periodic fingerprint sweep

Status: accepted (2026-11-09).

## Decision

Scans are not hooked into write paths. One sweep on the existing 10-minute cron computes, for each library, an aggregate over the live matters in its subtree, excluding the index file: count, sum of size, max `updated_at` and sum of `updated_at`. It queues a scan when the aggregate differs from the stored fingerprint and no scan holds the lease. The sweep's database and queue calls do not grow with the number of libraries.

## Why

- Uploads, WebDAV writes, archive extraction and remote downloads all write to a library. One cron covers all of them, and a new write path cannot forget to notify.
- Every write that changes what a scan sees moves one term of the aggregate, so the fingerprint needs no change log.
- A Workers invocation caps its subrequests, and every D1 call and queue send is one. The sweep therefore reads all libraries in one grouped query, decides in a pure function, and deletes and enqueues in batches.
- The fingerprint is taken before listing, so a change that races the scan causes one extra scan and is never lost.
- A lease on queued or running scan jobs keeps a consumer that died mid-scan from freezing a library for good, and keeps a manual rescan from running beside the sweep.

## Consequences

- An index can lag a change by up to ten minutes plus the scan.
- A second edit to a row already changed in the same second as the fingerprint is not seen until the next change. `updated_at` has second precision.
- Any change in the subtree, including a non-video, rewrites the index.
- A failed chunk of enqueues is isolated, so one bad chunk does not fail the shared cron tick.
- A deterministic scan failure stores the attempted fingerprint, so it does not re-enqueue on every sweep. Other failures leave it untouched and retry.
