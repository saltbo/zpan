// The admin Torrents page (ADR 0020): every torrent on
// the instance with its holders, evicting one by hand, and the eviction policy.
// A torrent whose download was abandoned shows as stopped, by the rule the
// sweep evicts it by (./eviction.ts), and can be evicted like a ready one.

import type { Deps } from '../deps'
import { type AdminTorrentRecord, conflict, type KeysetPage, type KeysetPageOpts, msg, notFound } from '../ports'
import { abandonedFillCutoff, deleteClaimedTorrent } from './eviction'
import { loadTorrentPolicy, TORRENT_OPTION_KEYS } from './policy'

export function listTorrents(
  deps: Pick<Deps, 'torrents'>,
  opts: KeysetPageOpts,
  now = new Date(),
): Promise<KeysetPage<AdminTorrentRecord>> {
  return deps.torrents.listForAdmin(opts, abandonedFillCutoff(now))
}

function heldError(holders: number) {
  return conflict(
    msg(
      '{count} drive files or Torrents list entries still hold this torrent; it can be evicted once they are deleted, including from trash, or removed',
      {
        count: String(holders),
      },
    ),
    'TORRENT_HELD',
  )
}

// Evicts one torrent nobody holds. A held torrent, or one still downloading or
// verifying, is refused; only eviction deletes torrent objects.
export async function evictTorrent(
  deps: Pick<Deps, 'torrents' | 'storages' | 's3' | 'storageUsage'>,
  id: string,
  now = new Date(),
): Promise<void> {
  const stillSince = abandonedFillCutoff(now)
  const torrent = await deps.torrents.getForAdmin(id, stillSince)
  if (!torrent) throw notFound('Torrent not found')
  if (torrent.status === 'downloading' || torrent.status === 'verifying') {
    throw conflict('Torrent is still being downloaded or verified', 'TORRENT_IN_PROGRESS')
  }
  if (torrent.status === 'evicting') throw conflict('Torrent is already being evicted', 'TORRENT_EVICTING')
  const holders = await deps.torrents.countHolders(id)
  if (holders > 0) throw heldError(holders)

  const candidate = {
    id: torrent.id,
    infoHash: torrent.infoHash,
    storageId: torrent.storageId,
    size: torrent.totalSize,
    lastAccessedAt: torrent.lastAccessedAt,
  }
  const claimed =
    torrent.status === 'stopped'
      ? await deps.torrents.claimAbandonedFill({ ...candidate, sourceTaskId: torrent.sourceTaskId }, stillSince)
      : await deps.torrents.claimForEviction(candidate)
  if (!claimed) {
    // An instant transfer, an access or a download taking it over won the
    // race: report what stops it now.
    const holdersNow = await deps.torrents.countHolders(id)
    if (holdersNow > 0) throw heldError(holdersNow)
    throw conflict('Torrent changed while it was being evicted; try again', 'TORRENT_CHANGED')
  }
  await deleteClaimedTorrent(deps, torrent)
  await deps.storageUsage.reconcileStorages([torrent.storageId])
}

export interface TorrentSettings {
  retentionDays: number
  capacityBytes: number | null
}

export function getTorrentSettings(deps: Pick<Deps, 'systemOptions'>): Promise<TorrentSettings> {
  return loadTorrentPolicy(deps)
}

export async function replaceTorrentSettings(
  deps: Pick<Deps, 'systemOptions'>,
  input: TorrentSettings,
): Promise<TorrentSettings> {
  await deps.systemOptions.set(TORRENT_OPTION_KEYS.retentionDays, String(input.retentionDays))
  if (input.capacityBytes === null) await deps.systemOptions.delete(TORRENT_OPTION_KEYS.capacityBytes)
  else await deps.systemOptions.set(TORRENT_OPTION_KEYS.capacityBytes, String(input.capacityBytes))
  return loadTorrentPolicy(deps)
}
