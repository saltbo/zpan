import type { Context } from 'hono'
import { getCookie } from 'hono/cookie'
import { cacheInvalidatedAt } from '../cache/context'
import { SITE_CONFIG_CACHE_POLICY, SITE_CONFIG_SAVE_WINDOW_MS } from '../usecases/site/config-cache'

// A response that changed the site config tells the saver's browser when, so
// the browser's next configz reads skip copies other isolates cached earlier.
const COOKIE = 'zpan_site_config_saved'
const CLOCK_SKEW_MS = 5_000

export function setSiteConfigSavedCookie(c: Context): void {
  const savedAt = cacheInvalidatedAt(SITE_CONFIG_CACHE_POLICY.namespace)
  if (savedAt === undefined) return
  const secure = new URL(c.req.url).protocol === 'https:' ? '; Secure' : ''
  const maxAge = SITE_CONFIG_SAVE_WINDOW_MS / 1000
  c.res.headers.append(
    'Set-Cookie',
    `${COOKIE}=${savedAt}; Path=/api/configz; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`,
  )
}

/** The save time the caller's browser carries, while it is still within the save window. */
export function siteConfigSavedAt(c: Context, now = Date.now()): number | undefined {
  const value = getCookie(c, COOKIE)
  if (!value || !/^\d+$/.test(value)) return undefined
  const savedAt = Number(value)
  if (savedAt > now + CLOCK_SKEW_MS || savedAt < now - SITE_CONFIG_SAVE_WINDOW_MS) return undefined
  return savedAt
}
