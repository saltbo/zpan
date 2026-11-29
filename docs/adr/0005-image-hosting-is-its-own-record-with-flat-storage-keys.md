# 5. Keep hosted images apart from files, under flat storage keys

Status: accepted (2026-04-22). Delivered with v2.4.0.

## Decision

A hosted image is an `image_hostings` row, not a `matters` row and not a share. The Files view never shows it. Its bytes sit under a flat, id-based key (`ih/<orgId>/<id>.<ext>`), and the path the user sees is a database field that is unique within the workspace. Image hosting is opt-in per workspace and counts against that workspace's quota.

Image URLs never expire. Every read is a non-cached redirect to a fresh presigned URL, resolved by token on the default domain or by path on a workspace's custom domain. Delete is immediate and permanent, with no trash.

## Why

- Rename and reorganize become one database update, with no S3 copy and no egress.
- A stable URL contract cannot depend on a file tree that users move around, or on a trash that may restore a URL.
- Image-bed tools (PicGo, uPic, ShareX) expect one POST that returns one URL. A separate record type lets that flow skip folders, drafts and shares.
- A custom domain serves one workspace, so path URLs cannot collide. The shared default domain would collide, so it uses tokens.

## Consequences

- Browsing the bucket shows opaque keys. A lost database leaves unlabelled objects.
- Image reads are redirects, so ZPan counts a read when it signs the URL and cannot see partial or repeated transfers.
- Rename and move of hosted paths, with redirects from old paths, are not built.
- Uploading the same bytes twice makes a new image and a new URL.
