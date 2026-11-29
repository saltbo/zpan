# 7. Sharing distributes copies, and personal spaces have no per-item permissions

Status: accepted (2026-06-11).

## Decision

Sharing is distribution, not collaboration. A share is a link or a directed share to registered users that publishes what the owner has. The receiver keeps a copy by saving it to their own drive, and the receiver's space pays for that copy. There is no "Shared with me" mount and no live reference to someone else's files.

A personal space has no per-item access control and never will. Ongoing access for fixed people is a shared space: create a team space and move the files in. Any future folder-level permissions apply to team spaces only and extend the existing space roles instead of adding a second permission system.

The traffic of a share download is charged to the share creator's space.

## Why

- Live references earn their cost when many people edit the same document. ZPan stores immutable blobs, so a copy feels the same to the receiver and needs no sync, permission propagation or dangling references.
- Per-item access lets another person write into a folder of my space and spend my quota. It also turns "who can see my files" from a member list into a walk over a graph of grants.
- Identity-based ongoing access already has a home in spaces, and one-off anonymous distribution already has a home in share links.

## Consequences

- A receiver who wants ongoing access asks for a team space, not a grant inside someone's personal space.
- Quota stays attributable to a single owner, which the quota ownership decision relies on.
