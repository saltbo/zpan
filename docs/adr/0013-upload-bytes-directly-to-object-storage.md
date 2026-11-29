# 13. Upload and download file bytes directly against object storage

Status: accepted (2026-07-29). Delivered in #537.

## Decision

ZPan's server is the control plane for files. A client creates an object draft, receives short-lived presigned S3 URLs, PUTs the bytes straight to storage, and then completes the session. Downloads and public share downloads resolve access and quota in ZPan and redirect to a presigned URL. The server proxies bytes only when a feature has a concrete reason to.

Uploads run as a session (`createObject`, `presignObjectUploadParts`, `completeObjectUpload`, `abortObjectUpload`). Multipart parts are 64 MiB and presigned URLs last 15 minutes. A client may re-sign only the part numbers it is missing, which never changes the object, session or storage key. Completion takes explicit part numbers and ETags, rejects missing, duplicate or mismatched ones before activation, and is safe to repeat. Every control-plane call reauthorizes the caller's workspace, and a download task's upload token is rechecked against its task, downloader and target folder.

## Why

- File bandwidth never passes through Workers, so cost and limits do not grow with file size.
- Any S3-compatible store works with no provider SDK.
- Re-signing makes interrupted and resumed uploads cheap, and explicit part records make completion verifiable.

## Consequences

- Quota and conflict checks happen at completion as well as creation. If storage accepts a multipart completion but activation fails, the session remembers it and a retry skips the storage step.
- Aborting a single PUT deletes the object only on a best-effort basis unless `strictStorageCleanup=1` is passed.
- Storage keys stay private to ZPan. Clients only see presigned URLs.
