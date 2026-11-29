# 3. Ring downloaders over a Durable Object wake socket

Status: superseded by [ADR 25](0025-carry-download-progress-over-the-download-hub.md) (2026-11-29). Delivered in #779.

## Decision

A downloader learns about work from its heartbeat. On Workers it also holds a WebSocket to one `DownloaderWake` Durable Object for the instance, and the server rings it there when work for it arrives. The ring only means "heartbeat now". A downloader with an open socket idles at the slow heartbeat pace. Runtimes without the object have no ring, and a downloader there polls fast where it needs quick starts.

## Why

- A StremThru add must start within the ~20 seconds an addon waits. Fast idle polling met that at 17,280 heartbeats a day per downloader, each running several D1 queries.
- Hibernated sockets cost no duration, keepalives are answered by the runtime's auto-response, and outgoing messages are free. A ring costs one call to the object.
- Long polling or server-sent events would still need something to wake the held request, which on Workers is a Durable Object anyway. Queues cannot push to an outside client.
- One object for the instance reaches every downloader without looking up who is online. An instance has few downloaders.

## Consequences

- All state still travels in the heartbeat, so a lost ring costs at most one idle interval.
- Requeues made inside a heartbeat, such as stale-assignment recovery, are not rung.
- Node and the other runtimes answer 501 on the wake socket and keep polling. Giving them a ring needs an in-process socket of their own.
- A downloader gains the slow idle pace only after it upgrades to a version that holds the socket.
