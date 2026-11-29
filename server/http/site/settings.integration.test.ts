import { SignupMode } from '@shared/constants'
import { describe, expect, it, vi } from 'vitest'
import { adminHeaders, createTestApp } from '../../test/setup.js'

async function put(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  path: string,
  headers: Record<string, string>,
  body: unknown,
) {
  return app.request(`/api/site/settings/${path}`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('Site configuration API', () => {
  it('keeps Preview public links on each request origin without changing shared settings', async () => {
    const { app, deps } = await createTestApp({ ZPAN_PREVIEW: 'true' })
    await deps.systemOptions.set('site_public_origin', 'https://old-staging.example.com')
    for (const origin of ['https://branch.example.com', 'https://deployment.example.com']) {
      const response = await app.request(`${origin}/api/configz`)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        site: { publicUrl: origin },
        services: { webdav: { url: `${origin}/dav/` } },
      })
    }
    expect(await deps.systemOptions.getValue('site_public_origin')).toBe('https://old-staging.example.com')
  })

  it('serves one structured public config document [spec: system/public-config]', async () => {
    const { app } = await createTestApp()
    const res = await app.request('https://pan.example.com/api/configz')

    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body).toMatchObject({
      site: { name: 'ZPan', description: '', publicUrl: 'https://pan.example.com' },
      auth: { captcha: { enabled: false }, providers: [] },
      services: { webdav: { enabled: true, url: 'https://pan.example.com/dav/' } },
    })
    expect(body).toHaveProperty('branding')
  })

  it('caches configz in memory and supports conditional requests', async () => {
    const { app } = await createTestApp()
    const first = await app.request('https://pan.example.com/api/configz')
    const etag = first.headers.get('etag')

    expect(first.headers.get('x-zpan-cache')).toBe('source')
    expect(first.headers.get('cache-control')).toContain('s-maxage=60')
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/)

    const second = await app.request('https://pan.example.com/api/configz')
    expect(second.headers.get('x-zpan-cache')).toBe('memory')

    const conditional = await app.request('https://pan.example.com/api/configz', {
      headers: { 'If-None-Match': etag ?? '' },
    })
    expect(conditional.status).toBe(304)
    expect(await conditional.text()).toBe('')
  })

  it('disables configz caching in off mode', async () => {
    const { app } = await createTestApp({ ZPAN_CACHE_MODE: 'off' })
    const first = await app.request('https://pan.example.com/api/configz')
    const second = await app.request('https://pan.example.com/api/configz')

    expect(first.headers.get('cache-control')).toBe('no-store')
    expect(first.headers.get('x-zpan-cache')).toBe('bypass')
    expect(second.headers.get('x-zpan-cache')).toBe('bypass')
  })

  it('requires admin for structured settings and removes generic Options [spec: system/settings-admin-only]', async () => {
    const { app } = await createTestApp()
    expect((await app.request('/api/site/settings')).status).toBe(401)
    expect((await app.request('/api/site/options')).status).toBe(404)
    expect((await app.request('/api/site/options/site_name')).status).toBe(404)

    const res = await app.request('/api/site/settings', { headers: await adminHeaders(app) })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      identity: { name: 'ZPan', description: '' },
      registration: { configuredMode: SignupMode.OPEN, effectiveMode: SignupMode.OPEN },
      captcha: { enabled: false, secretConfigured: false },
      webdav: {
        enabled: true,
        domain: '',
        pathUrl: expect.stringContaining('/dav/'),
        candidateUrl: expect.stringContaining('dav.'),
        status: 'unverified',
      },
    })
  })

  it('publishes the derived WebDAV domain only after verification [spec: system/webdav-url]', async () => {
    const { app } = await createTestApp()
    const admin = await adminHeaders(app)

    const update = await put(app, 'identity', admin, {
      name: 'ZPan',
      description: '',
      publicUrl: 'https://files.example.com/',
    })
    expect(update.status).toBe(200)
    await expect(update.json()).resolves.toEqual({
      name: 'ZPan',
      description: '',
      publicUrl: 'https://files.example.com',
    })

    const config = (await (await app.request('https://request.example.com/api/configz')).json()) as {
      site: { publicUrl: string }
      services: { webdav: { url: string } }
    }
    expect(config.site.publicUrl).toBe('https://files.example.com')
    expect(config.services.webdav.url).toBe('https://files.example.com/dav/')

    const probe = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('Unauthorized', {
        status: 401,
        headers: { 'WWW-Authenticate': 'Basic realm="ZPan WebDAV"' },
      }),
    )
    const verification = await app.request('/api/site/settings/webdav/verifications', {
      method: 'POST',
      headers: admin,
    })
    probe.mockRestore()
    expect(verification.status).toBe(200)
    await expect(verification.json()).resolves.toMatchObject({ status: 'ready' })

    const verifiedConfig = (await (await app.request('https://request.example.com/api/configz')).json()) as {
      services: { webdav: { url: string } }
    }
    expect(verifiedConfig.services.webdav.url).toBe('https://dav.files.example.com/')
  })

  it('clears the public URL when it is saved empty, so the request origin is used again [spec: system/public-url-cleared]', async () => {
    const { app, deps } = await createTestApp()
    const admin = await adminHeaders(app)
    await deps.systemOptions.set('site_public_origin', 'https://files.example.com')

    const update = await app.request('https://request.example.com/api/site/settings/identity', {
      method: 'PUT',
      headers: { ...admin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ZPan', description: '', publicUrl: '' }),
    })
    expect(update.status).toBe(200)
    await expect(update.json()).resolves.toEqual({
      name: 'ZPan',
      description: '',
      publicUrl: 'https://request.example.com',
    })
    expect(await deps.systemOptions.getValue('site_public_origin')).toBe('')

    const config = (await (await app.request('https://request.example.com/api/configz')).json()) as {
      site: { publicUrl: string }
    }
    expect(config.site.publicUrl).toBe('https://request.example.com')
    const settings = await app.request('https://request.example.com/api/site/settings', { headers: admin })
    await expect(settings.json()).resolves.toMatchObject({ identity: { publicUrl: 'https://request.example.com' } })
  })

  it('rejects an invalid public URL as a field error naming publicUrl [spec: system/public-url-invalid]', async () => {
    const { app } = await createTestApp()
    const admin = await adminHeaders(app)

    for (const publicUrl of ['not a url', 'ftp://files.example.com', 'https://files.example.com/drive']) {
      const update = await put(app, 'identity', admin, { name: 'ZPan', description: '', publicUrl })
      expect(update.status, publicUrl).toBe(400)
      await expect(update.json()).resolves.toMatchObject({
        error: { details: expect.arrayContaining([expect.objectContaining({ metadata: { field: 'publicUrl' } })]) },
      })
    }
  })

  it('uses the configured WebDAV domain and blocks requests when disabled', async () => {
    const { app } = await createTestApp()
    await app.request('https://pan.example.com/api/configz')
    const admin = await adminHeaders(app)
    const update = await put(app, 'webdav', admin, { enabled: false, domain: 'webdisk.example.net' })
    expect(update.status).toBe(200)

    const settings = await app.request('https://pan.example.com/api/site/settings', {
      headers: admin,
    })

    expect(settings.status).toBe(200)
    await expect(settings.json()).resolves.toMatchObject({
      webdav: {
        enabled: false,
        domain: 'webdisk.example.net',
        pathUrl: 'https://pan.example.com/dav/',
        candidateUrl: 'https://webdisk.example.net/',
        status: 'disabled',
      },
    })
    expect((await app.request('https://pan.example.com/dav/')).status).toBe(404)
  })

  it('requires admin for WebDAV verification', async () => {
    const { app } = await createTestApp()
    const response = await app.request('/api/site/settings/webdav/verifications', { method: 'POST' })
    expect(response.status).toBe(401)
  })

  it('updates captcha as a group without returning its secret [spec: system/captcha-secret-private]', async () => {
    const { app } = await createTestApp()
    const admin = await adminHeaders(app)
    const update = await put(app, 'captcha', admin, {
      enabled: true,
      provider: 'hcaptcha',
      siteKey: 'site-key',
      secretKey: 'secret-key',
      minScore: 0.7,
    })

    expect(update.status).toBe(200)
    const adminView = await update.json()
    expect(adminView).toEqual({
      enabled: true,
      provider: 'hcaptcha',
      siteKey: 'site-key',
      secretConfigured: true,
      minScore: 0.7,
    })

    const publicView = await (await app.request('/api/configz')).json()
    expect(publicView).toMatchObject({
      auth: { captcha: { enabled: true, provider: 'hcaptcha', siteKey: 'site-key' } },
    })
    expect(JSON.stringify(adminView)).not.toContain('secret-key')
    expect(JSON.stringify(publicView)).not.toContain('secret-key')
  })

  it('validates grouped quota and captcha requests [spec: system/settings-validation]', async () => {
    const { app } = await createTestApp()
    const admin = await adminHeaders(app)

    expect(
      (
        await put(app, 'quotas', admin, {
          defaultOrgBytes: 0,
          defaultTeamBytes: 1024,
          defaultMonthlyTrafficBytes: 0,
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await put(app, 'captcha', admin, {
          enabled: true,
          provider: 'hcaptcha',
          siteKey: '',
          secretKey: null,
          minScore: null,
        })
      ).status,
    ).toBe(400)
  })

  it('updates registration through its dedicated endpoint', async () => {
    const { app } = await createTestApp()
    const response = await put(app, 'registration', await adminHeaders(app), { mode: SignupMode.CLOSED })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      configuredMode: SignupMode.CLOSED,
      effectiveMode: SignupMode.CLOSED,
    })
  })

  it('publishes only minimal enabled OAuth provider metadata through configz', async () => {
    const { app } = await createTestApp()
    const admin = await adminHeaders(app)
    const created = await app.request('/api/site/auth-providers/github', {
      method: 'PUT',
      headers: { ...admin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'builtin',
        clientId: 'client-id',
        clientSecret: 'client-secret',
        enabled: true,
      }),
    })
    expect(created.status).toBe(200)
    expect((await app.request('/api/site/auth-providers')).status).toBe(401)

    const config = await (await app.request('/api/configz')).json()
    expect(config).toMatchObject({
      auth: { providers: [{ id: 'github', type: 'builtin', name: 'GitHub', icon: 'github' }] },
    })
    expect(JSON.stringify(config)).not.toContain('client-id')
    expect(JSON.stringify(config)).not.toContain('client-secret')
  })
})
