# 28. Deliver object changes through workspace checkpoints

Status: accepted. See [#913](https://github.com/saltbo/zpan/issues/913).

## Protocol

Google Drive v3 issues a start token before enumeration. `changes.list` returns current
file state or an ID with `removed`. It returns `nextPageToken` while draining and
`newStartPageToken` when caught up. See the [Drive guide][guide],
[`changes.list`][list] and [change resource][resource].

ZPan uses the same walk-and-replay sequence. `GET /api/object-changes` issues a
workspace checkpoint without a token. Pass that checkpoint or a `nextPageToken`
as `pageToken`. Each drain fixes its upper sequence at the first replay read.
The final `nextCheckpoint` starts the next drain. A tombstone carries only the
object ID and revision. Live entries use ZPan's existing workspace-relative
parent paths. Folder moves and renames yield entries for descendants whose path
changed, so readers can reconcile by ID, including when indexing a subtree.

Drive documents non-expiring tokens. ZPan retains seven days of changes and
returns `410` when a cursor expires or its unread history was removed. A durable
workspace watermark survives complete purges. Recovery starts with a fresh
checkpoint before a full walk.

## Storage

[ADR 11](0011-deliver-realtime-changes-through-a-durable-feed.md) delivers SSE
invalidation, including aggregate events for bulk edits. Reusing those records
would leave an indexer without object IDs. The object feed uses a separate
workspace sequence and records IDs with database triggers on live matter writes.
Triggers share the source transaction on D1 and SQLite, including upload
activation, WebDAV writes, and set-based updates. Each recorded row adds fixed
work per changed object, regardless of the entry point. A page reads its bounds,
entries, and live object metadata in one database statement.

The feed exposes the current readable state for each invalidated ID, as of the
page read. A revision identifies the recorded change and increases on same-size
replacements, even within one timestamp tick. Multiple entries for an ID can
resolve to the same state. A bounded poll may observe state from a later change;
that change remains available under its own revision. The feed stores no historic
names, paths, or content keys. The periodic media fingerprint from
[ADR 15](0015-detect-library-changes-with-a-fingerprint-sweep.md) serves aggregate
scan scheduling and has no per-object removal or ordering information.

[guide]: https://developers.google.com/workspace/drive/api/guides/manage-changes
[list]: https://developers.google.com/workspace/drive/api/reference/rest/v3/changes/list
[resource]: https://developers.google.com/workspace/drive/api/reference/rest/v3/changes
