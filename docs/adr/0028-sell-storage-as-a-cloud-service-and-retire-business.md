# 28. Sell storage as a Cloud service and retire the Business edition

Status: accepted (2026-12-03). Supersedes the Business part of [ADR 6](0006-bind-paid-editions-to-zpan-cloud.md).

## Decision

ZPan has two editions, Community and Pro. The quota store, which sells storage to a site's own users, is a ZPan Cloud service the account subscribes to (`site_store`), not an edition feature. The site still needs an active, bound Pro license. Site announcements move to Pro.

Cloud reports the account's active services next to the certificate in the refresh response (`services`, each with its `limits`). The instance stores them with the binding and turns the `quota_store` feature on only when the license is active and `site_store` carries `site_store.sites` of at least 1. A cloud that sends no `services` means no services. Certificates that still say `business` count as `pro`.

## Why

- Selling storage runs products, orders and payments in Cloud, so it is priced per account and per store, which an edition cannot express.
- A service can be bought, limited and cancelled on its own without a second license tier.
- The `quota_store` gate and its 402 stay as they are; only how the feature is computed changes.

## Consequences

- Services are read from the last refresh, so a new or cancelled subscription takes effect at the next refresh. Cloud also answers 403 `site_store_required` on store calls when the account has no service.
- Existing Business certificates keep Pro features until they renew; the store needs the service from then on.
- Which feature belongs to which edition remains data in `shared/feature-registry.ts`.
