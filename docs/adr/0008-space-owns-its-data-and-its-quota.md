# 8. A space owns its data and its quota, and its owner pays

Status: accepted (2026-06-11).

## Decision

Every space, personal or team, has its own `org_quotas` row and its own quota entitlements. Files belong to the space they live in (`matters.orgId`), not to the member who uploaded them, and usage is charged to that space.

Only a team's owner can buy for it, subscribe for it, or open its billing portal. Members consume capacity and never spend the team's money. On a self-hosted instance the admin grants capacity to a team space directly, and team spaces have their own default quota.

Moving a file between spaces copies it. The target space pays for its copy, and a move is a copy followed by trashing the source. The copy needs read access on the source and editor or higher on the target.

## Why

- Billing follows the asset. A team's files survive a member leaving, and a company's files never sit on an employee's personal card.
- Charging the uploader makes team capacity the unpredictable sum of members' purchases. Charging the owner's personal quota lets teammates spend it silently, and an owner downgrade would put the team over quota. One wallet shared by all spaces ties team continuity to one member's subscription.
- Quota allocation, where an owner hands part of a personal purchase to a team, was built and removed. The store sells only per-workspace subscriptions, so there was nothing to allocate. A cancellation also matches an entitlement by the org it was bought for, so a moved entitlement would keep capacity that nothing could claw back. A team owner who wants capacity subscribes the team directly.
- A move that rewrites `orgId` would have to rewrite shares, trash and quota in step. Copy then trash rides the existing quota and trash paths.

## Consequences

- A file copied into another space counts against both spaces. Each space owns its copy, and the two never sync.
- Allocation could return only with a one-time, distributable storage pack, which carries no cancellation to claw back.
- Letting several spaces share one S3 object by reference counting would lower the admin's physical bill without changing per-space quota. It is not built.
