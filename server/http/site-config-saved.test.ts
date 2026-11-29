import { describe, expect, it } from 'vitest'
import { siteConfigSavedAt } from './site-config-saved'

const savedAt = (cookie: string | undefined, now: number) => siteConfigSavedAt(cookie, now) ?? null

describe('siteConfigSavedAt', () => {
  it('honors a save time inside the save window only', () => {
    const now = 1_000_000
    expect(savedAt(`zpan_site_config_saved=${now - 1_000}`, now)).toBe(now - 1_000)
    expect(savedAt(`zpan_site_config_saved=${now - 121_000}`, now)).toBeNull()
    expect(savedAt(`zpan_site_config_saved=${now + 60_000}`, now)).toBeNull()
    expect(savedAt('zpan_site_config_saved=soon', now)).toBeNull()
    expect(savedAt('other=1', now)).toBeNull()
    expect(savedAt(undefined, now)).toBeNull()
  })
})
