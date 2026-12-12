# 6. Bind paid editions to ZPan Cloud with locally verified certificates

Status: accepted (2026-05-10). Delivered with v2.6.0. The Business edition and the quota store as an edition feature are superseded by [ADR 28](0028-sell-storage-as-a-cloud-service-and-retire-business.md).

## Decision

Pro and Business are bought and managed on ZPan Cloud, never inside an instance. An admin binds the instance to a Cloud account with a device-code pairing: the instance shows a short code, the admin approves it on cloud.zpan.space, and the instance polls until Cloud answers. Cloud then issues signed entitlement certificates. The instance verifies each certificate locally against public keys built into the release, refreshes it in the background, and stores it in `license_bindings`. There is no license token to paste.

Feature gates read only the verified certificate. When the certificate expires and Cloud cannot be reached, the instance falls back to Community. Unbinding on either side takes effect at the next refresh.

Cloud stays the merchant of record. The quota store sells storage to an instance's own users through Cloud checkout, and Cloud delivers the result to the instance as signed quota-change events. A missing or zero storage entitlement never means unlimited.

## Why

- Instances sit on home labs, internal networks and NAT. A device code needs no public callback URL, which an OAuth redirect would.
- Local verification keeps feature checks free of per-request network calls and keeps working through a short Cloud outage.
- Short-lived certificates make a revocation list unnecessary.
- Payments, invoices, refunds and subscriptions are Cloud's job. An instance that took payments would need its own billing engine and compliance burden for every self-hoster.
- Buyers of extra storage need no Cloud account, so the operator's users never leave their instance's flow except for checkout.

## Consequences

- One paid subscription binds one instance. A second instance needs an unbind first.
- The trusted keys are hardcoded in the build, so a certificate from an unknown issuer or host never unlocks a feature (see [ADR 17](0017-license-keys-are-hardcoded-with-fixed-scopes.md)).
- An instance that stays offline longer than the certificate lifetime loses paid features until it refreshes.
- Which feature belongs to which edition is data in `shared/feature-registry.ts`, not part of this decision.
