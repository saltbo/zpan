import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { createCloudflarePlatform } from '../../platform/cloudflare'
import { createLicenseBindingRepo } from './license-binding'

describe('license binding repo on D1', () => {
  it('lets one caller claim a stale binding refresh', async () => {
    const repo = createLicenseBindingRepo(createCloudflarePlatform(env).db)
    const now = Math.floor(Date.now() / 1000)
    await repo.createLicenseBinding({
      cloudBindingId: 'bind-d1',
      instanceId: 'inst-d1',
      cloudAccountId: 'acct-d1',
      refreshToken: 'rt-d1',
      cachedCert: 'cert',
      cachedExpiresAt: now + 3600,
      lastRefreshAt: now - 3600,
    })
    const { id } = await repo.loadLicenseState()

    const claims = await Promise.all([1, 2, 3].map(() => repo.claimLicenseRefresh(id, now, now - 60)))

    expect(claims.filter(Boolean)).toHaveLength(1)
    expect((await repo.loadLicenseState()).lastRefreshAt).toBe(now)
    expect(await repo.claimLicenseRefresh(id, now + 30, now - 30)).toBe(false)
    await repo.clearLicenseBinding()
  })
})
