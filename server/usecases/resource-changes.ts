import type { Deps } from './deps'

export const RESOURCE_CHANGE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

export async function purgeExpiredResourceChanges(
  deps: Pick<Deps, 'resourceChanges' | 'objectChanges'>,
  now = new Date(),
): Promise<void> {
  const cutoff = new Date(now.getTime() - RESOURCE_CHANGE_RETENTION_MS)
  await Promise.all([deps.resourceChanges.purgeBefore(cutoff), deps.objectChanges.purgeBefore(cutoff)])
}
