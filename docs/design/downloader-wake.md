# Downloader wake sockets

A downloader learns about work only from its heartbeat. Polling fast makes new
work start quickly but costs a Worker request and several D1 queries per poll;
polling slowly makes a StremThru add miss the ~20 seconds an addon waits
([torrents §14](torrents.md#14-streaming-while-downloading)). A wake socket
removes the trade-off: the downloader polls at the idle pace, and the server
rings it when there is something to fetch.

## Pacing

The heartbeat answer's `nextPollAfterSeconds` is 5 while the downloader has
work, assignments or pending controls, and 60 otherwise. A downloader that
reports `torrent_stream` stays at 5 while idle unless its heartbeat says
`wakeConnected: true`. The 60-second idle pace is bounded by the 90-second
heartbeat lease, after which the server marks the downloader offline and
requeues its tasks.

## Socket

`GET /api/downloads/downloaders/me/wake-socket` upgrades to a WebSocket. It is
an ordinary operation in the API contract, authorized like the heartbeat by the
downloader's bearer token. The handler hands the upgrade to one
`DownloaderWake` Durable Object for the instance,
which tags each socket with its downloader id and closes an older socket when
the same downloader reconnects. Downloaders are few, so one object reaches all
of them without a lookup of who is online.

The object uses the Hibernation API. The downloader sends `ping` every 30
seconds and the runtime answers `pong` through the auto-response, without
waking the object; a hibernated socket costs no duration and outgoing messages
are free. A ring is one Worker-to-object call that sends `wake` to each targeted
socket.

The only message the server sends is `wake`, which means "heartbeat now". All
state still travels through the heartbeat, so a lost ring costs at most one idle
interval.

## Rings

| Event | Rung |
| --- | --- |
| A task is created and stays `queued`, or is resumed, retried or restarted | every downloader, since any may claim it |
| A task becomes `pausing` or `canceling`, or a task with a downloader is deleted | the downloader it is assigned to |

A ring never fails the request that caused it. Requeues that happen inside a
heartbeat, such as stale-assignment recovery, are not rung; the next idle poll
picks them up.

## Downloader

The downloader keeps the socket open in the background, reconnecting with
backoff from one second to five minutes. On connect and on disconnect it
heartbeats at once, so the server learns the socket state immediately. A server
that answers 404, 405, 426 or 501 has no wake sockets: Node and the other
non-Workers runtimes, or an older server. The downloader then retries every 30
minutes and relies on polling.
