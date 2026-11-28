import { DirType } from '@shared/constants'
import { ErrorReason } from '@shared/schemas'
import type { Deps } from './deps'
import { AppError } from './ports'

// Listing matches `parent` exactly, so an object is only reachable when a live
// folder sits at exactly that path. A write anywhere else would be stored but
// never listed (issue #784).
export async function findMissingParentFolder(
  deps: Pick<Deps, 'matter'>,
  params: { orgId: string; parent: string },
): Promise<AppError | null> {
  if (!params.parent) return null
  const slash = params.parent.lastIndexOf('/')
  const grandparent = slash === -1 ? '' : params.parent.slice(0, slash)
  const name = params.parent.slice(slash + 1)
  const folder = await deps.matter.findActiveConflict(params.orgId, grandparent, name)
  if (folder && folder.dirtype !== DirType.FILE && folder.name === name) return null
  return new AppError(409, 'The destination folder does not exist', {
    reason: ErrorReason.PARENT_FOLDER_NOT_FOUND,
    metadata: { parent: params.parent },
  })
}
