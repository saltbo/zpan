# 12. Page every unbounded list with signed opaque keyset tokens

Status: accepted (2026-07-27). Delivered in #524.

## Decision

Every unbounded ZPan-owned collection returns `{ items, nextPageToken }` and accepts `pageSize` and `pageToken`. Repositories page by keyset over an explicit total order that ends in the row id, fetch `pageSize + 1` rows, and hand the last visible row back only when another row exists. Only HTTP handlers encode or decode tokens. A token is HMAC-SHA256 signed with the instance secret, expires after 72 hours, and binds the boundary to a fingerprint of the caller's scope, filters, ordering and page size. An invalid, expired, tampered or cross-query token fails with `INVALID_PAGE_TOKEN` and is never read as a first-page request. Offset pagination and page-number controls are not offered. A small collection with a hard product limit may return plain `{ items }`.

## Why

- Offsets drift when rows are added or removed between pages, and they cost a count on every query.
- A signed token keeps storage keys and sort internals out of the API and cannot be replayed against a different query or caller.
- The same contract serves infinite scroll in user lists and previous and next in admin tables.

## Consequences

- Totals shown outside a page come from a dedicated stats endpoint, not from the list query.
- Clients must not decode, store for long, build or compare tokens. Rotating the instance secret invalidates open tokens.
- An admin table keeps visited tokens in memory. Its position cannot be linked to, because a token expires and is bound to its query.
- A new list must define an immutable order before it ships.
