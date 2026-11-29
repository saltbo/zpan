import type { Context } from 'hono'
import { parse } from 'hono/utils/cookie'
import { cacheInvalidatedAt } from '../cache/context'
import { SITE_CONFIG_CACHE_POLICY, SITE_CONFIG_SAVE_WINDOW_MS } from '../usecases/site/config-cache'

// A response that changed the site config tells the saver's browser when, so
// the browser's next configz reads skip copies cached earlier: the Worker's
// response cache, other isolates' memory, and KV.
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
export function siteConfigSavedAt(cookieHeader: string | null | undefined, now = Date.now()): number | undefined {
  const value = cookieHeader ? parse(cookieHeader, COOKIE)[COOKIE] : undefined
  if (!value || !/^\d+$/.test(value)) return undefined
  const savedAt = Number(value)
  if (savedAt > now + CLOCK_SKEW_MS || savedAt < now - SITE_CONFIG_SAVE_WINDOW_MS) return undefined
  return savedAt
}
