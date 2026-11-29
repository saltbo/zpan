# 11. Deliver realtime updates as one SSE stream over a durable change feed

Status: accepted (2026-07-27). Delivered in #524.

## Decision

The browser opens one `/api/events` `EventSource` per session, and pages subscribe locally by resource type. A mutation inserts a `resource_changes` row in the same transaction as the state change. The row carries a global sequence, the user or organization scope, the resource type and id, the action and the time. The stream sends these facts as `resource-change` events with the sequence as the SSE id. It never sends rendered rows or replacement pages. TanStack Query stays the read authority: the client refetches what a fact points at, or resets the affected collection when it cannot tell. `Last-Event-ID` resumes after a disconnect. Rows are kept seven days. A client older than that gets `resync` and invalidates all active queries. The hourly scheduler purges old rows. The stream polls the indexed feed.

An organization API key with `remoteDownload:read` may open the stream with `downloadTasks=1`. It receives only its organization's download tasks, with job and notification domains suppressed.

## Why

- SSE only delivers. An in-memory broadcaster loses events during a disconnect and cannot coordinate several Workers or Node processes.
- A durable row gives replay, a monotonic order and atomicity with the change on both D1 and SQLite, with no runtime-specific coordinator.
- One connection per session avoids a connection per page or filter.
- Sending facts rather than rows keeps authorization and shape in the ordinary read endpoints.

## Consequences

- Every mutation that should be live must write a change row inside its transaction.
- Wake-up latency is bounded by the poll interval. A Durable Object, Queue or pub/sub service may later cut it, but it would sit on top of `resource_changes`, not replace it.
- Change rows are invalidation data, not audit history.
