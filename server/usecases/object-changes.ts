import { ErrorReason } from '@shared/schemas'
import type { Deps } from './deps'
import { expired, type ObjectChangeCursor } from './ports'

export function objectChangeResetRequired(): never {
  throw expired(
    'Object change cursor expired. Take a new checkpoint and rescan the workspace.',
    ErrorReason.OBJECT_CHANGE_RESET_REQUIRED,
  )
}

export async function listObjectChanges(
  { objectChanges }: Pick<Deps, 'objectChanges'>,
  orgId: string,
  cursor: ObjectChangeCursor | null,
  pageSize: number,
) {
  if (!cursor) return { items: [], next: { after: await objectChanges.checkpoint(orgId), through: null } }
  return (await objectChanges.list(orgId, cursor, pageSize)) ?? objectChangeResetRequired()
}
