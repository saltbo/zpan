# 25. Carry download progress over the download hub

Status: accepted (2026-11-29). Delivered in #826 and #834. Supersedes [ADR 3](0003-ring-downloaders-over-a-durable-object.md).

## Decision

On Workers, one Durable Object for the instance, `DownloadHub`, is the download hub. Every downloader keeps a WebSocket to it at `/api/downloads/downloaders/me/socket`, and every browser viewing a workspace's downloads keeps one at `/api/downloads/progress-socket`.

- **Hub to downloader.** The hub sends the bare text `wake` to ring, and `stream` when a player waits for a piece of the torrent the downloader fills.
- **Downloader to hub.** The downloader sends the latest progress of all its running tasks in one `progress` message every two seconds.
- **Relay and saving.** The hub relays each report to the viewers of the task's organization. It saves the task only when the record must change: once a minute, when the phase changes, and, for a downloader that bills credits, when the bytes owe another unit.
- **Pacing.** A downloader with an open socket is rung for new work, pause, cancel, delete and suspension, so its heartbeat keeps the idle pace even while it works. Its torrent streamer reads the wanted pieces only when rung, or once a minute.
- **HTTP.** Status changes, uploads, stream chunks and seed reports stay on HTTP.
- **Without a hub.** Where the socket is refused, on another runtime or on a server released before the hub, the downloader reports each task's progress over HTTP at most every ten seconds.

## Why

- A report over HTTP once a second cost a Worker request, two D1 writes (the task and its `resource_changes` row), and a refetch on every open Downloads page. Messages to a Durable Object are billed at a twentieth of a request, and messages it sends are free.
- Progress between checkpoints is telemetry. Losing it costs nothing, so it does not need the durable change feed of [ADR 11](0011-deliver-realtime-changes-through-a-durable-feed.md). That feed still carries every status change, and the browser still reads tasks from the task endpoints.
- A download's billing authorizes one unit ahead of the bytes pulled. A billing downloader therefore saves at each unit, so a lack of credits suspends it as soon as it did before. Without billing, the units a checkpoint passes are settled together.
- Downloaders are instance-wide and few, so one object holds them and every viewer, and it relays without asking another object which organizations are watched.

## Consequences

- The hub holds nothing but open sockets, so its class can be deleted and recreated, as migration `v2` did to the `DownloaderWake` of ADR 3.
- The task endpoints show progress saved up to a minute ago while a task runs on Workers. Only the progress socket is live.
- A billing downloader still saves once per unit. At 100 MB/s with 100 MiB units that is about once a second; authorizing several units at a time would change when credits are charged.
- The hub runs the server's usecases itself. Reports every two seconds keep it from hibernating, so the object is billed for duration while any task downloads.
- Released downloaders (v2.9.0 and older) never open the socket and keep reporting over HTTP once a second. The server still takes those reports.
