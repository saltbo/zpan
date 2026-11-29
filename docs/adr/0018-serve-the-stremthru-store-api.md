# 18. Serve the StremThru Store API instead of a Debrid API of our own

Status: accepted (2026-11-27). Delivered in #707 and extended in #745 and #776.

## Decision

ZPan implements the StremThru Store API under `/stremthru`, on both the `torz` and the older `magnets` paths. Community Stremio addons such as MediaFusion and Comet search for torrents themselves, ask the store which infoHashes are cached, and ask it for playback links. ZPan does not search for torrents and does not ship an addon of its own. A key template bound to one workspace authorizes the API and grants only torrent operations and playback of torrent files.

## Why

- Addons already search indexers and already speak this API. Implementing it makes ZPan a private Debrid service for a family without building search.
- Compatibility is pinned by replaying requests recorded from MediaFusion and Comet in tests, so the addons' own releases do not break it silently.
- A key that only plays torrents is safe to store in an addon provider's configuration, and it is revocable and rotatable.
- Errors use StremThru's envelope and codes, because addons turn codes such as `UNAUTHORIZED` and `PAYMENT_REQUIRED` into messages for the viewer.

## Consequences

- Only addons that let the user set a StremThru base URL can use ZPan. Torrentio and AIOStreams fix their endpoints, so they cannot.
- ZPan's torrent status maps onto torz statuses. A paused download is `failed`, because an addon should stop waiting for something that needs a manual resume.
- Metering charges a playback link once per user, workspace and file while the link has over an hour left, so players that reconnect and seek are not charged again.
- Usenet (StremThru's Newz API) would need a different key and is not covered.
