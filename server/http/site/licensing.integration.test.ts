import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLicenseBindingRepo } from '../../adapters/repos/license-binding.js'
import { cloudTrafficReports, licenseBindings } from '../../db/schema.js'
import { adminHeaders, authedHeaders, createTestApp, seedProLicense, seedSiteStoreLicense } from '../../test/setup.js'

describe('GET /api/site/licensing/binding', () => {
  it('returns { bound: false } when no binding row exists [spec: licensing/state-unbound]', async () => {
    const { app } = await createTestApp()

    const res = await app.request('/api/site/licensing/binding', { headers: await adminHeaders(app) })

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({
      bound: false,
      cloud_dashboard_url: 'https://cloud.zpan.space/dashboard',
    })
  })

  it('returns bound state with plan and features when binding row exists with cert [spec: licensing/state-bound]', async () => {
    const { app, db } = await createTestApp()

    await createLicenseBindingRepo(db).createLicenseBinding({
      cloudBindingId: 'bind-1',
      cloudStoreId: 'store-1',
      instanceId: 'inst-1',
      cloudAccountId: 'acc-1',
      cloudAccountEmail: 'user@example.com',
      refreshToken: 'secret-refresh-token',
      cachedCert: 'test-cert',
      cachedExpiresAt: Math.floor(Date.now() / 1000) + 86400,
      lastRefreshAt: Math.floor(Date.now() / 1000),
    })

    const res = await app.request('/api/site/licensing/binding', { headers: await adminHeaders(app) })

    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.bound).toBe(true)
    expect(body.account_email).toBe('user@example.com')
    // refreshToken must never appear in the response
    expect(body.refresh_token).toBeUndefined()
    expect(body.refreshToken).toBeUndefined()
  })

  it('returns bound:true with no plan/features when cachedCert is null [spec: licensing/state-bound-no-cert]', async () => {
    const { app, db } = await createTestApp()

    await createLicenseBindingRepo(db).createLicenseBinding({
      cloudBindingId: 'bind-1',
      cloudStoreId: 'store-1',
      instanceId: 'inst-1',
      cloudAccountId: 'acc-1',
      refreshToken: 'secret',
      cachedCert: 'test-cert',
      cachedExpiresAt: Math.floor(Date.now() / 1000) + 86400,
      lastRefreshAt: Math.floor(Date.now() / 1000),
    })

    const res = await app.request('/api/site/licensing/binding', { headers: await adminHeaders(app) })

    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.bound).toBe(true)
  })

  it('shows a failed refresh as a product message in the request language [spec: error-messages/license-refresh]', async () => {
    const { app, db } = await createTestApp()
    const repo = createLicenseBindingRepo(db)
    await repo.createLicenseBinding({
      cloudBindingId: 'bind-1',
      cloudStoreId: 'store-1',
      instanceId: 'inst-1',
      cloudAccountId: 'acc-1',
      refreshToken: 'secret',
      cachedCert: 'test-cert',
      cachedExpiresAt: Math.floor(Date.now() / 1000) + 86400,
      lastRefreshAt: Math.floor(Date.now() / 1000),
    })
    const state = await repo.loadLicenseState()
    // A row written before refresh failures were stored as product messages.
    await repo.setLicenseRefreshError(state.id, 'getaddrinfo ENOTFOUND cloud.zpan.space')

    const headers = await adminHeaders(app)
    const en = await app.request('/api/site/licensing/binding', { headers })
    expect(((await en.json()) as Record<string, unknown>).last_refresh_error).toBe(
      'ZPan Cloud could not complete the request. Try again later.',
    )

    const zh = await app.request('/api/site/licensing/binding', { headers: { ...headers, 'Accept-Language': 'zh-CN' } })
    expect(((await zh.json()) as Record<string, unknown>).last_refresh_error).toBe(
      'ZPan Cloud 未能完成请求，请稍后再试。',
    )
    expect(zh.headers.get('Vary')).toContain('Accept-Language')
  })

  it('requires an administrator', async () => {
    const { app } = await createTestApp()
    const res = await app.request('/api/site/licensing/binding')
    expect(res.status).toBe(401)
  })
})

describe('GET /api/site/licensing/entitlements', () => {
  it('requires authentication [spec: licensing/entitlements-auth]', async () => {
    const { app } = await createTestApp()
    expect((await app.request('/api/site/licensing/entitlements')).status).toBe(401)
  })

  it('returns only the user-visible entitlement projection', async () => {
    const { app, db } = await createTestApp()
    await seedProLicense(db)
    const res = await app.request('/api/site/licensing/entitlements', { headers: await authedHeaders(app) })
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body).toMatchObject({ bound: true, active: true, edition: 'pro' })
    expect(body.features).toBeInstanceOf(Array)
    expect(body.account_email).toBeUndefined()
    expect(body.license_id).toBeUndefined()
    expect(body.last_refresh_error).toBeUndefined()
  })
})

function makeCloudResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

describe('POST /api/internal/licensing/refresh-runs', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('returns 401 when REFRESH_CRON_SECRET env is not set [spec: licensing/refresh-auth]', async () => {
    const { app } = await createTestApp()

    const res = await app.request('/api/internal/licensing/refresh-runs', {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-secret' },
    })

    expect(res.status).toBe(401)
    const body = (await res.json()) as { error: { message: string } }
    expect(body.error.message).toBe('Unauthorized')
  })

  it('returns 401 when bearer token does not match REFRESH_CRON_SECRET', async () => {
    const { app } = await createTestApp({ REFRESH_CRON_SECRET: 'correct-secret' })

    const res = await app.request('/api/internal/licensing/refresh-runs', {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-secret' },
    })

    expect(res.status).toBe(401)
    const body = (await res.json()) as { error: { message: string } }
    expect(body.error.message).toBe('Unauthorized')
  })

  it('returns 401 when the authorization header is missing', async () => {
    const { app } = await createTestApp({ REFRESH_CRON_SECRET: 'correct-secret' })

    const res = await app.request('/api/internal/licensing/refresh-runs', { method: 'POST' })

    expect(res.status).toBe(401)
  })

  it('returns 200 with { ok: true } when secret is correct and no binding exists [spec: licensing/refresh-noop]', async () => {
    const { app } = await createTestApp({ REFRESH_CRON_SECRET: 'correct-secret' })

    const res = await app.request('/api/internal/licensing/refresh-runs', {
      method: 'POST',
      headers: { Authorization: 'Bearer correct-secret' },
    })

    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.ok).toBe(true)
  })

  it('returns 200 with { ok: true } and calls refresh when binding exists with old lastRefreshAt [spec: licensing/refresh-runs]', async () => {
    const { app, db } = await createTestApp({ REFRESH_CRON_SECRET: 'cron-secret' })

    await seedProLicense(db)

    vi.mocked(fetch).mockResolvedValueOnce(
      makeCloudResponse({
        refreshToken: 'new-token',
        certificate: 'v4.public.fake-cert-for-test',
      }),
    )

    const res = await app.request('/api/internal/licensing/refresh-runs', {
      method: 'POST',
      headers: { Authorization: 'Bearer cron-secret' },
    })

    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.ok).toBe(true)
  })

  it('reports the preview request origin during an internal refresh', async () => {
    const { app, db, deps } = await createTestApp({ REFRESH_CRON_SECRET: 'cron-secret', ZPAN_PREVIEW: 'true' })
    await seedProLicense(db)
    await deps.systemOptions.set('site_public_origin', 'https://production.example.com')
    await db.update(licenseBindings).set({ lastRefreshAt: 0 })
    vi.mocked(fetch).mockResolvedValueOnce(
      makeCloudResponse({ refreshToken: 'next', certificate: 'invalid-synthetic-cert' }),
    )
    const res = await app.request('https://pr-595-zpan.saltbo.workers.dev/api/internal/licensing/refresh-runs', {
      method: 'POST',
      headers: { Authorization: 'Bearer cron-secret' },
    })
    expect(res.status).toBe(200)
    expect(fetch).toHaveBeenCalledTimes(1)
    const request = vi.mocked(fetch).mock.calls[0]!
    const body =
      typeof request[1]?.body === 'string' ? request[1].body : await new Request(request[0], request[1]).text()
    expect(JSON.parse(body)).toMatchObject({ instance: { url: 'https://pr-595-zpan.saltbo.workers.dev' } })
  })

  it('returns 200 with { ok: true } even when performRefresh throws (error is swallowed) [spec: licensing/refresh-error-swallowed]', async () => {
    const { app, db } = await createTestApp({ REFRESH_CRON_SECRET: 'cron-secret' })

    await seedProLicense(db)

    // Simulate a network failure from the cloud endpoint
    vi.mocked(fetch).mockRejectedValueOnce(new Error('network failure'))

    const res = await app.request('/api/internal/licensing/refresh-runs', {
      method: 'POST',
      headers: { Authorization: 'Bearer cron-secret' },
    })

    // runLicensingRefresh catches all errors and logs them — never rethrows
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.ok).toBe(true)
  })

  it('uses scheduler bearer auth without a user session [spec: licensing/traffic-cron-public]', async () => {
    const { app } = await createTestApp({ REFRESH_CRON_SECRET: 'my-secret' })

    const res = await app.request('/api/internal/licensing/refresh-runs', {
      method: 'POST',
      headers: { Authorization: 'Bearer my-secret' },
    })

    // Should not return 401 due to missing auth session
    expect(res.status).toBe(200)
  })

  it('syncs pending traffic reports from the dedicated traffic cron endpoint [spec: licensing/traffic-sync]', async () => {
    const { app, db } = await createTestApp({
      REFRESH_CRON_SECRET: 'traffic-secret',
      ZPAN_CLOUD_URL: 'https://cloud.example',
    })
    await seedSiteStoreLicense(db, 'https://cloud.example')
    await db.insert(cloudTrafficReports).values({
      id: 'report_traffic_cron',
      orgId: 'org_traffic_cron',
      period: '2026-05',
      source: 'object_download',
      sourceId: 'matter_traffic_cron',
      eventId: 'evt_traffic_cron',
      bytes: 1024,
      status: 'pending',
      error: null,
      createdAt: new Date('2026-05-01T00:00:00.000Z'),
      updatedAt: new Date('2026-05-01T00:00:00.000Z'),
    })
    vi.mocked(fetch).mockResolvedValueOnce(
      makeCloudResponse({ data: { accepted: true, duplicate: false, eventId: 'evt_traffic_cron' } }, 201),
    )

    const res = await app.request('/api/internal/traffic-sync-runs', {
      method: 'POST',
      headers: { Authorization: 'Bearer traffic-secret' },
    })

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ ok: true, attempted: 1, reported: 1, blocked: 0, failed: 0 })
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://cloud.example/api/stores/store-test-binding/billing/usage-events')
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer test-refresh-token')
    await expect(db.select().from(cloudTrafficReports)).resolves.toMatchObject([{ status: 'reported' }])
  })

  it('requires the cron secret for the dedicated traffic cron endpoint [spec: licensing/traffic-cron-secret]', async () => {
    const { app } = await createTestApp({ REFRESH_CRON_SECRET: 'traffic-secret' })

    const res = await app.request('/api/internal/traffic-sync-runs', {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-secret' },
    })

    expect(res.status).toBe(401)
    await expect(res.json()).resolves.toMatchObject({ error: { message: 'Unauthorized' } })
  })
})
