import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { siteConfigSavedAt } from './site-config-saved'

async function savedAt(cookie: string, now: number) {
  const app = new Hono().get('/', (c) => c.json({ savedAt: siteConfigSavedAt(c, now) ?? null }))
  const res = await app.request('/', { headers: { Cookie: cookie } })
  return ((await res.json()) as { savedAt: number | null }).savedAt
}

describe('siteConfigSavedAt', () => {
  it('honors a save time inside the save window only', async () => {
    const now = 1_000_000
    expect(await savedAt(`zpan_site_config_saved=${now - 1_000}`, now)).toBe(now - 1_000)
    expect(await savedAt(`zpan_site_config_saved=${now - 121_000}`, now)).toBeNull()
    expect(await savedAt(`zpan_site_config_saved=${now + 60_000}`, now)).toBeNull()
    expect(await savedAt('zpan_site_config_saved=soon', now)).toBeNull()
    expect(await savedAt('other=1', now)).toBeNull()
  })
})
