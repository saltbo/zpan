import { describe, expect, it } from 'vitest'
import type { SiteConfig } from '../../../shared/schemas'
import { createCloudflareKvBackend } from '../../adapters/cache/cloudflare-kv.js'
import { createRuntimeCache } from '../../adapters/cache/runtime-cache.js'
import { createApp } from '../../app.js'
import { createDeps } from '../../composition.js'
import { adminHeaders, createTestApp, seedProLicense } from '../../test/setup.js'

// KV as Workers sees it: a read with cacheTtl keeps serving the copy this
// location cached, even after the key was replaced or deleted elsewhere.
function edgeCachedKv() {
  const stored = new Map<string, string>()
  const edge = new Map<string, string | null>()
  return {
    async get(key: string) {
      if (!edge.has(key)) edge.set(key, stored.get(key) ?? null)
      return edge.get(key) ?? null
    },
    async put(key: string, value: string) {
      stored.set(key, value)
    },
    async delete(key: string) {
      stored.delete(key)
    },
  }
}

// Two Worker isolates of one deployment: one database and one KV namespace,
// each with its own in-memory cache tier.
async function twoIsolates() {
  const kv = createCloudflareKvBackend(edgeCachedKv())
  let now = Date.now()
  const { platform, auth, db } = await createTestApp()
  const isolate = () =>
    createApp(
      platform,
      auth,
      createDeps(platform, { cache: createRuntimeCache({ mode: 'distributed', distributed: kv, now: () => now }) }),
    )
  return {
    a: isolate(),
    b: isolate(),
    db,
    advance(ms: number) {
      now += ms
    },
  }
}

type App = ReturnType<typeof createApp>

async function configz(app: App, cookie?: string): Promise<SiteConfig> {
  const res = await app.request('/api/configz', { headers: cookie ? { Cookie: cookie } : {} })
  expect(res.status).toBe(200)
  return (await res.json()) as SiteConfig
}

function withSetCookies(cookie: string, res: Response): string {
  const added = res.headers.getSetCookie().map((value) => value.split(';')[0])
  return [cookie, ...added].join('; ')
}

describe('site config after a save on Workers', () => {
  it('reaches the saving admin at once and other visitors within the cache window [spec: branding/fresh-after-save]', async () => {
    const { a, b, db, advance } = await twoIsolates()
    const admin = await adminHeaders(a)
    await seedProLicense(db)
    expect((await configz(b)).branding.theme.style.radius).toBe('default')
    expect((await configz(a)).branding.theme.style.radius).toBe('default')

    advance(1_000)
    const form = new FormData()
    form.set('theme_radius', 'rounded')
    const save = await a.request('/api/site/settings/branding', { method: 'PUT', headers: admin, body: form })
    expect(save.status).toBe(200)
    expect(save.headers.getSetCookie()).toContainEqual(
      expect.stringMatching(/^zpan_site_config_saved=\d+; Path=\/api\/configz; Max-Age=120; HttpOnly; SameSite=Lax/),
    )
    const adminCookie = withSetCookies(admin.Cookie, save)

    advance(1_000)
    expect((await configz(b, adminCookie)).branding.theme.style.radius).toBe('rounded')
    expect((await configz(a, adminCookie)).branding.theme.style.radius).toBe('rounded')

    advance(60_000)
    expect((await configz(b)).branding.theme.style.radius).toBe('rounded')
  })

  it('applies to every site setting that goes through the site config cache [spec: branding/fresh-after-save]', async () => {
    const { a, b, db, advance } = await twoIsolates()
    const admin = await adminHeaders(a)
    await seedProLicense(db)
    expect((await configz(b)).site.name).toBe('ZPan')

    advance(1_000)
    const save = await a.request('/api/site/settings/identity', {
      method: 'PUT',
      headers: { ...admin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Acme Drive', description: '', publicUrl: 'https://pan.example.com' }),
    })
    expect(save.status).toBe(200)

    advance(1_000)
    expect((await configz(b, withSetCookies(admin.Cookie, save))).site.name).toBe('Acme Drive')
  })
})
