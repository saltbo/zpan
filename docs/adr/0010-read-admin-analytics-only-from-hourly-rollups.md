# 10. Serve admin analytics only from hourly rollups

Status: accepted (2026-07-10). Delivered in #505, with #510, #514 and later fixes.

## Decision

The admin dashboard reads only `stats_rollups_hourly`. No dashboard request queries or aggregates operational tables, and the browser renders values the server computed. Buckets start on a UTC hour, and the open hour is never queryable. A ten-minute scheduler finalizes counters for closed hours, repairs a few missing buckets, and captures gauge snapshots into the open hour. Each rebuild deletes and reinserts its scope and completion marker in one transaction, so a retry is idempotent. Readers reject rows of an old version, without valid metadata, or without a compatible marker.

Counters come from immutable facts written in the same transaction as the business change, so deleting a user, share, job or task does not rewrite history. Storage balances come from a signed byte ledger (`storage_usage_ledger`) with an exact opening balance. Responses state their coverage (`complete`, `partial`, `empty`) and `dataThrough`. Facts whose byte size cannot be recovered are marked `quality=lower_bound` and never guessed. Missing history is reported as missing, not invented.

## Why

- Dashboard cost must not grow with users, files or activity, and a heavy request must not touch the tables serving file operations.
- Mutable operational rows cannot reproduce a past hour. Immutable facts and snapshots can.
- Admins need to know when a number is incomplete more than they need it filled in.

## Consequences

- Figures lag by up to an hour, and a new metric needs a declared fact, a rollup and a backfill rule.
- Each environment runs `pnpm stats:backfill -- --apply` after the migration that introduces a metric.
- Snapshot-backed views report partial or empty coverage before rollups began.
- The dashboard is read-only. There is no export.
