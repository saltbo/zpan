# ZPan

ZPan v2 is an open-source, self-hostable file hosting platform on S3-compatible storage, written in TypeScript. Clients move file bytes directly to and from the bucket through presigned URLs; the server is only the control plane. The Go v1 lives on the `v1` branch.

## How the repository is laid out

One package holds the Hono API in `server/`, the React SPA in `src/`, and the types and schemas both use in `shared/`. The downloader agent and CLI are a separate Go module in `cmd/`. The Workers entry is `workers/bootstrap.ts` (D1), and the Node entry is `server/entry-node.ts` (SQLite or Turso). Tests sit beside the code: `*.test.ts` runs on Node, and `*.cf-test.ts` runs in the Workers runtime.

## Where records live

- [CONTRIBUTING.md](CONTRIBUTING.md): setup, commands, the quality gate, migrations, local runtime and database selection, deployment
- [spec/README.md](spec/README.md#positioning): what ZPan is for and deliberately does not do; `spec/*.feature` holds its behavior
- [UX.md](UX.md) and [DESIGN.md](DESIGN.md): interaction rules and the visual system
- [docs/adr/](docs/adr/): why ZPan is built the way it is
- [ROADMAP.md](ROADMAP.md): what is planned next, each item linked to its issue
- [docs/previews.md](docs/previews.md): how branch previews and the shared staging database work
- User, administrator and deployment guides are on the docs site, in the `saltbo/zpan.space` repository at https://zpan.space/docs/

## Handbook

Types: cf-workers, docker-service
Stage: live
Facts: production https://drive.zpan.space; D1 database zpan-db (staging zpan-db-preview, shared by every preview); downloader agent and CLI in `cmd/`, shipped only as the `-cli` Docker image; no standalone CLI release, since the downloader is to be retired into Airtrove's downloader
Preview: each PR gets https://<branch>-zpan.saltbo.workers.dev, posted on the PR by Cloudflare Workers Builds
Exceptions: none
