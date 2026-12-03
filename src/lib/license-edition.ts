import type { LicenseEdition } from '@shared/types'

export type EditionKey = 'community' | 'pro'

// Solid badge colors mirroring the ZPan Cloud license certificate palette:
// Pro = gold. Free = neutral gray.
export const EDITION_COLORS: Record<EditionKey, string> = {
  community: '#64748B',
  pro: '#D8AB44',
}

export function editionKey(bound: boolean, _edition: LicenseEdition | null): EditionKey {
  return bound ? 'pro' : 'community'
}
