import type { ShareListItem } from '@shared/types'

export type ShareDisplayStatus = 'active' | 'revoked' | 'expired' | 'exhausted'

export function computeDisplayStatus(share: ShareListItem, now: Date = new Date()): ShareDisplayStatus {
  if (share.status === 'revoked') return 'revoked'
  if (share.expiresAt && new Date(share.expiresAt) < now) return 'expired'
  if (share.downloadLimit != null && share.downloads >= share.downloadLimit) return 'exhausted'
  return 'active'
}
