import { DirType } from '@shared/constants'

type TrashEntry = { id: string; name: string; parent: string; dirtype: number }

// An item trashed before its folder is listed as its own trash entry, but
// purging the folder already removes it. Purging both would fail on the second,
// so keep only the entries no other folder in the set contains.
export function outermostTrashEntryIds(entries: TrashEntry[]): string[] {
  const folderPaths = entries
    .filter((entry) => entry.dirtype !== DirType.FILE)
    .map((entry) => (entry.parent ? `${entry.parent}/${entry.name}` : entry.name))
  return entries
    .filter((entry) => !folderPaths.some((path) => entry.parent === path || entry.parent.startsWith(`${path}/`)))
    .map((entry) => entry.id)
}
