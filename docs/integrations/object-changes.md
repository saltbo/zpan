# Keep an object index up to date

Use a workspace-bound credential with `objects:read`. Keep one index and cursor
per ZPan server and workspace. The feed follows the same workspace selection as
object reads. A download task's folder-scoped upload token cannot read the
workspace feed.

## Bootstrap and poll

Take the checkpoint **before** listing objects. Walk `GET /api/objects`, following
`nextPageToken` for each directory. Use the folder's workspace-relative path as
`parent` when listing its children. Keep the ID and metadata for each object.

```text
rebuild():
    checkpoint = GET /api/object-changes → nextCheckpoint
    index = walk every page of /api/objects
    atomically replace the local index and save checkpoint

poll():
    token = load saved cursor
    repeat:
        page = GET /api/object-changes?pageSize=50&pageToken=<url-encoded token>
        if response is 410 with error.details[].reason OBJECT_CHANGE_RESET_REQUIRED:
            rebuild()
            return
        require a successful response
        in one local transaction:
            for entry in page.items, in order:
                if entry.object is null: delete index[entry.id]
                else: set index[entry.id] to entry.object and entry.revision
            save page.nextPageToken or page.nextCheckpoint
        if page.nextCheckpoint is present: return
        token = page.nextPageToken
```

A continuation finishes the current window. A checkpoint starts the next poll.
An empty result also returns a checkpoint. If a request fails transiently, retry
the same token. If a client restarts, resume the last cursor saved with its index
updates. Keep the live index intact until a replacement walk has finished.

Each entry gives the current live state of an ID at the page read. The revision
identifies the recorded change, including a content replacement with the same
name and size. A poll can return several entries for an ID. A file's bytes and
other metadata are available through the ordinary object endpoints.

For a fixed subtree, upsert only when `parent` equals the root path or starts with
the root path followed by `/`. Remove the ID on a tombstone or when its parent
leaves the subtree. Folder moves and renames include the live descendants whose
parent paths changed, so a client can apply the same rule to every item. Trashing a
folder invalidates the affected descendants by ID.

The [OpenAPI contract](https://drive.zpan.space/api/openapi.json) defines the
request, response and read scope. The [protocol decision](../adr/0028-deliver-object-changes-through-workspace-checkpoints.md)
explains retention and pagination.
