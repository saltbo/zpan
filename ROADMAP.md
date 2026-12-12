# ZPan 2.0 Roadmap

> **The open-source, S3-native file hosting platform.**
> Free to self-host. One-click deploy to Cloudflare. File sharing, image hosting, media and torrents, and sync foundations — all in one.

This roadmap says what each version delivers and which edition it belongs to. How a feature is built is decided when its work starts, and the reasons that last are recorded in [docs/adr/](docs/adr/). What ZPan is for, and what it deliberately does not do, is in [spec/README.md](spec/README.md#positioning). What actually shipped in each release is in [CHANGELOG.md](CHANGELOG.md).

## Release plan

A minor version is released on the 1st of each month with what trunk holds by then, and its fixes ship as weekly patch releases until the next one. The hosted service at drive.zpan.space runs trunk, so this schedule is for self-hosted installs. Only the version in progress has a number, and its issues are in that version's milestone. Below it the plan is a queue in priority order: **Next** is what the coming versions take from, top first, and **Later** has no date. An item gets a version when it is taken into the release in progress. What did not make a release moves to the next one.

| Version | Focus | What it delivers |
|---------|-------|------------------|
| v2.0 · Released | **Foundation** | File management, basic sign-in, Cloudflare Workers and Docker |
| v2.1 · Released | **Auth & Access** | Social login, OIDC, invite codes, registration controls |
| v2.2 · Released | **Teams** | Team workspaces, shared folders, member roles |
| v2.3 · Released | **Sharing** | Share links, direct links, passwords, expiry and download limits |
| v2.4 · Released | **Image Hosting** | Image upload API, PicGo / uPic / ShareX / Flameshot integration, custom domains |
| v2.5 · Released | **Deploy Anywhere** | Seven deployment targets, avatar upload |
| v2.6 · Released | **Pro** | Paid edition, white-label, audit log, quota store, site announcements |
| v2.7 · Released | **WebDAV & File Processing** | WebDAV access, zip compression and extraction, remote downloads through your own downloader |
| v2.8 · Released | **Admin Analytics** | Admin dashboard with usage, traffic, sharing and reliability metrics |
| v2.9 · Released | **External Apps & Agents** | Third-party apps and agents can act on a user's files with delegated, revocable access |
| v2.10 · Released | **Media & Torrents** | Movies and TV Shows from media library folders, in-browser playback with subtitles, Torrents with instant transfer, Stremio playback through StremThru, streaming while downloading, richer Pro white-label, header search |
| v2.11 · In progress | **Fixes & Improvements** | Fixes and refinements to what shipped through v2.10 |
| Next | **Desktop Sync Foundation** | What a desktop sync client needs from the server: devices, a change feed, conflicts and a protocol test suite ([#812](https://github.com/saltbo/zpan/issues/812)) |
| Later | **Storage Placement** | Choose which storage backend receives an upload, per space and file type ([#816](https://github.com/saltbo/zpan/issues/816)) |
| Later | **Shared Storage for Copies** | Copies across spaces on the same storage share one object instead of duplicating bytes ([#811](https://github.com/saltbo/zpan/issues/811)) |
| Later | **Webhooks** | Send ZPan events to outside systems ([#814](https://github.com/saltbo/zpan/issues/814)) |
| Later | **Music Players** | Play music stored in ZPan from Subsonic and Navidrome clients ([#815](https://github.com/saltbo/zpan/issues/815)) |
| Later | **Native Clients** | macOS, Windows, Linux and mobile apps, each in its own repository, built on the sync foundation |
| Later | **Enterprise Identity & Governance** | SAML, LDAP / SCIM, custom roles, retention and admin support mode, if demand proves real ([#813](https://github.com/saltbo/zpan/issues/813)) |

## Deployment targets

The same features run on every target, and you bring any S3-compatible bucket.

- **Cloudflare Workers**: zero-ops, the free tier covers personal use, one-click deploy
- **Docker**: self-hosted, full control
- **AWS Lambda**, **Vercel**, **Netlify**, **Azure Functions** and **Google Cloud Run**

## Editions

One open-source codebase, two editions (Community and Pro) and one cloud service. The rule of thumb: **features that help you *use* ZPan are free; features that help you *operate* ZPan for others start in Pro; selling storage to your users is a ZPan Cloud service on top of Pro.** The in-app comparison is the authority for an installed release.

### Community (free, open source)

Everything an individual, a family or a small team needs to self-host:

- File management, upload, download, browse and search
- Personal account, social login and one OIDC provider
- Share links with password, expiry and download limits
- Image hosting with tool integrations
- WebDAV
- A personal workspace plus one extra team workspace
- Zip compression and extraction
- Remote downloads through one downloader
- Delegated access for external apps and agents
- Every deployment target

### Pro

For running ZPan as a service for others, internally or publicly:

- Open registration with anti-abuse tooling
- White-label branding
- Audit logs
- Higher limits for teams, storage backends, sign-in providers and downloaders
- Image custom domains
- Media libraries with Movies and TV Shows
- Torrents and Stremio playback, on self-hosted instances
- Admin analytics dashboard
- Webhooks, when they ship
- Site announcements
- Multiple SSO providers, LDAP / SCIM and advanced governance, when they ship

### Site store (ZPan Cloud service)

For selling storage to your own users. It is a subscription on your ZPan Cloud account, not an edition: the site needs an active Pro license bound to that account, and the account needs the Site store service.

- Quota store, plans, gift cards and credit-backed traffic billing

Pro can be self-hosted with a license, or run for you as Managed. Contributors and stargazers can also [earn Pro for free](https://zpan.space/docs/reference/earn-pro/).
