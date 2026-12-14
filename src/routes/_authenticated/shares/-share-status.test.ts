import type { ShareListItem } from '@shared/types'
import { describe, expect, it } from 'vitest'
import { computeDisplayStatus } from './-share-status'

const now = new Date('2026-12-14T12:00:00.000Z')

function share(overrides: Partial<ShareListItem> = {}): ShareListItem {
  return {
    id: 'share-1',
    token: 'sShareTok001',
    kind: 'landing',
    matterId: 'matter-1',
    orgId: 'org-1',
    creatorId: 'user-1',
    expiresAt: null,
    downloadLimit: null,
    views: 0,
    downloads: 0,
    status: 'active',
    private: false,
    createdAt: '2026-07-23T00:00:00.000Z',
    matter: { name: 'file.pdf', type: 'application/pdf', dirtype: 0 },
    recipientCount: 0,
    ...overrides,
  }
}

describe('computeDisplayStatus', () => {
  it('keeps a share without a download limit active', () => {
    expect(computeDisplayStatus(share({ downloadLimit: null, downloads: 25 }), now)).toBe('active')
  })

  it('keeps a share under its download limit active', () => {
    expect(computeDisplayStatus(share({ downloadLimit: 2, downloads: 1 }), now)).toBe('active')
  })

  it('marks a share exhausted when downloads equal the limit [spec: shares/exhausted-status]', () => {
    expect(computeDisplayStatus(share({ downloadLimit: 1, downloads: 1 }), now)).toBe('exhausted')
  })

  it('marks a share exhausted when downloads exceed the limit', () => {
    expect(computeDisplayStatus(share({ downloadLimit: 1, downloads: 2 }), now)).toBe('exhausted')
  })

  it('treats a zero download limit as exhausted', () => {
    expect(computeDisplayStatus(share({ downloadLimit: 0, downloads: 0 }), now)).toBe('exhausted')
  })

  it('keeps revoked ahead of expiry and exhaustion [spec: shares/status-precedence]', () => {
    expect(
      computeDisplayStatus(
        share({
          status: 'revoked',
          expiresAt: '2026-12-01T00:00:00.000Z',
          downloadLimit: 1,
          downloads: 1,
        }),
        now,
      ),
    ).toBe('revoked')
  })

  it('keeps expired ahead of exhaustion [spec: shares/status-precedence]', () => {
    expect(
      computeDisplayStatus(
        share({
          expiresAt: '2026-12-01T00:00:00.000Z',
          downloadLimit: 1,
          downloads: 1,
        }),
        now,
      ),
    ).toBe('expired')
  })
})
