import { type SiteConfig, siteConfigSchema } from '@shared/schemas'
import type { CachePolicy, CacheService } from '../ports'

export const SITE_CONFIG_CACHE_KEY = 'site'

export const SITE_CONFIG_CACHE_POLICY: CachePolicy<SiteConfig> = {
  namespace: 'site-config',
  version: 1,
  ttlMs: 60_000,
  maxEntries: 1,
  validate(value): value is SiteConfig {
    return siteConfigSchema.safeParse(value).success
  },
}

// After a save, other Worker isolates and KV's edge cache can serve the
// previous copy until its TTL runs out, so every visitor sees a save within
// about one TTL. The saving admin's reads skip copies stored before the save
// for twice that long, which outlasts every copy stored before it.
export const SITE_CONFIG_SAVE_WINDOW_MS = 2 * SITE_CONFIG_CACHE_POLICY.ttlMs

export async function invalidateSiteConfig(deps: { cache?: CacheService }): Promise<void> {
  await deps.cache?.invalidate(SITE_CONFIG_CACHE_POLICY, SITE_CONFIG_CACHE_KEY)
}

export function siteConfigCacheControl(deps: { cache?: CacheService }): string {
  return deps.cache?.mode === 'off' ? 'no-store' : 'public, max-age=0, s-maxage=60, must-revalidate'
}
