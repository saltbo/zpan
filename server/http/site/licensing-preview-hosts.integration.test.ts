import { generateKeys, sign } from 'paseto-ts/v4'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createInstanceRepo } from '../../adapters/repos/instance.js'
import { createLicenseBindingRepo } from '../../adapters/repos/license-binding.js'
import { licenseBindings } from '../../db/schema.js'
import { trustLicenseKeyForTesting, untrustLicenseKeyForTesting } from '../../domain/license-keys.js'
import { adminHeaders, authedHeaders, createTestApp } from '../../test/setup.js'

// Worker Previews share one staging database and one license binding. Staging
// Cloud signs a certificate listing the preview hosts it has seen recently, and a
// host is added when that preview reports itself on a refresh.

const STAGING_CLOUD = 'https://staging-zpan-cloud.saltbo.workers.dev'
const PREVIEW_A = 'feat-a-zpan.saltbo.workers.dev'
const PREVIEW_B = 'feat-b-zpan.saltbo.workers.dev'
const PREVIEW_C = 'fix-c-zpan.saltbo.workers.dev'

const { secretKey: TEST_SECRET, publicKey: TEST_PUBLIC } = generateKeys('public')
// The same scope as the builtin staging key, with a throwaway signing key.
const STAGING_SCOPED_KEY = {
  name: 'test-staging',
  publicKey: TEST_PUBLIC,
  issuer: { kind: 'exact', origin: STAGING_CLOUD },
  hosts: { kind: 'workers-dev-account', account: 'saltbo' },
} as const

function nowSec(): number {
  return Math.floor(Date.now() / 1000)
}

function signCert(
  instanceId: string,
  authorizedHosts: string[],
  issuer = STAGING_CLOUD,
  expiresAt = nowSec() + 3600,
): string {
  const now = nowSec()
  return sign(TEST_SECRET, {
    type: 'zpan.license',
    issuer,
    subject: 'bind-1',
    accountId: 'acct-1',
    instanceId,
    edition: 'business',
    authorizedHosts,
    licenseValidUntil: now + 365 * 24 * 60 * 60,
    issuedAt: now - 7200,
    notBefore: now - 7200,
    expiresAt,
  })
}

function cloudRefreshResponse(instanceId: string, authorizedHosts: string[], refreshToken = 'rotated-token'): Response {
  const body = {
    refreshToken,
    certificate: signCert(instanceId, authorizedHosts),
    binding: { id: 'bind-1', storeId: 'store-1', instanceId, authorizedHosts },
    account: { id: 'acct-1', email: 'staging@example.com' },
  }
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

type TestApp = Awaited<ReturnType<typeof createTestApp>>

async function seedBinding(
  db: TestApp['db'],
  authorizedHosts: string[],
  lastRefreshAt = nowSec() - 3600,
  expiresAt = nowSec() + 3600,
) {
  const instanceId = await createInstanceRepo(db).getOrCreateInstanceId()
  await createLicenseBindingRepo(db).createLicenseBinding({
    cloudBindingId: 'bind-1',
    instanceId,
    cloudAccountId: 'acct-1',
    cloudStoreId: 'store-1',
    refreshToken: 'stored-token',
    cachedCert: signCert(instanceId, authorizedHosts, STAGING_CLOUD, expiresAt),
    cachedExpiresAt: expiresAt,
    lastRefreshAt,
  })
  return instanceId
}

async function previewApp() {
  return createTestApp({ ZPAN_PREVIEW: 'true', ZPAN_CLOUD_URL: STAGING_CLOUD })
}

async function entitlements(app: TestApp['app'], host: string, headers: Record<string, string>) {
  const res = await app.request(`https://${host}/api/site/licensing/entitlements`, { headers })
  expect(res.status).toBe(200)
  return (await res.json()) as { active: boolean; features: string[] }
}

function refreshCalls() {
  return vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/api/entitlements'))
}

describe('Licensing on Worker Previews', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
    trustLicenseKeyForTesting(STAGING_SCOPED_KEY)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    untrustLicenseKeyForTesting(TEST_PUBLIC)
  })

  it('unlocks a new preview by reporting its host to Cloud [spec: licensing/preview-new-host]', async () => {
    const { app, db } = await previewApp()
    const headers = await authedHeaders(app)
    const instanceId = await seedBinding(db, [PREVIEW_A])
    vi.mocked(fetch).mockResolvedValueOnce(cloudRefreshResponse(instanceId, [PREVIEW_B, PREVIEW_A]))

    const body = await entitlements(app, PREVIEW_B, headers)

    expect(body.active).toBe(true)
    expect(body.features).toContain('white_label')
    const calls = refreshCalls()
    expect(calls).toHaveLength(1)
    const [url, init] = calls[0] as [string, RequestInit]
    expect(new URL(url).origin).toBe(STAGING_CLOUD)
    expect(JSON.parse(String(init.body)).instance.url).toBe(`https://${PREVIEW_B}`)
    const state = await createLicenseBindingRepo(db).loadLicenseState()
    expect(state.refreshToken).toBe('rotated-token')
  })

  it('keeps every preview the certificate lists unlocked [spec: licensing/preview-listed-hosts]', async () => {
    const { app, db } = await previewApp()
    const headers = await authedHeaders(app)
    await seedBinding(db, [PREVIEW_C, PREVIEW_B, PREVIEW_A])

    for (const host of [PREVIEW_A, PREVIEW_B, PREVIEW_C]) {
      expect(await entitlements(app, host, headers)).toMatchObject({ active: true })
    }
    expect(refreshCalls()).toHaveLength(0)
  })

  it('keeps the previous preview unlocked after a new one refreshes [spec: licensing/preview-new-host]', async () => {
    const { app, db } = await previewApp()
    const headers = await authedHeaders(app)
    const instanceId = await seedBinding(db, [PREVIEW_A])
    vi.mocked(fetch).mockResolvedValueOnce(cloudRefreshResponse(instanceId, [PREVIEW_B, PREVIEW_A]))

    await entitlements(app, PREVIEW_B, headers)

    expect(await entitlements(app, PREVIEW_A, headers)).toMatchObject({ active: true })
    expect(refreshCalls()).toHaveLength(1)
  })

  it('unlocks Pro-gated settings on a new preview [spec: licensing/preview-new-host]', async () => {
    const { app, db } = await previewApp()
    const headers = await adminHeaders(app)
    const instanceId = await seedBinding(db, [PREVIEW_A])
    vi.mocked(fetch).mockResolvedValueOnce(cloudRefreshResponse(instanceId, [PREVIEW_B, PREVIEW_A]))

    const res = await app.request(`https://${PREVIEW_B}/api/site/licensing/binding`, { headers })

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ bound: true, active: true, edition: 'business' })
  })

  it('reports an unlisted preview to Cloud at most once a minute [spec: licensing/preview-refresh-throttled]', async () => {
    const { app, db } = await previewApp()
    const headers = await authedHeaders(app)
    const instanceId = await seedBinding(db, [PREVIEW_A])
    // Cloud answers without the host, so every request would ask again.
    vi.mocked(fetch).mockImplementation(async () => cloudRefreshResponse(instanceId, [PREVIEW_A]))

    const results = await Promise.all([1, 2, 3].map(() => entitlements(app, PREVIEW_B, headers)))
    await entitlements(app, PREVIEW_B, headers)

    expect(results.every((body) => body.active === false)).toBe(true)
    expect(refreshCalls()).toHaveLength(1)
  })

  it('does not report a host until the last refresh is a minute old [spec: licensing/preview-refresh-throttled]', async () => {
    const { app, db } = await previewApp()
    const headers = await authedHeaders(app)
    await seedBinding(db, [PREVIEW_A], nowSec() - 10)

    expect(await entitlements(app, PREVIEW_B, headers)).toMatchObject({ active: false })
    expect(refreshCalls()).toHaveLength(0)
  })

  it('renews an expired certificate on a listed preview [spec: licensing/preview-expired]', async () => {
    const { app, db } = await previewApp()
    const headers = await authedHeaders(app)
    const instanceId = await seedBinding(db, [PREVIEW_A, PREVIEW_B], nowSec() - 86400, nowSec() - 60)
    vi.mocked(fetch).mockResolvedValueOnce(cloudRefreshResponse(instanceId, [PREVIEW_A, PREVIEW_B]))

    expect(await entitlements(app, PREVIEW_A, headers)).toMatchObject({ active: true })
    expect(refreshCalls()).toHaveLength(1)
  })

  it('sends one refresh when a manual refresh races a preview refresh [spec: licensing/preview-refresh-throttled]', async () => {
    const { app, db } = await previewApp()
    const headers = await adminHeaders(app)
    const instanceId = await seedBinding(db, [PREVIEW_A])
    // Cloud answers the first refresh slowly and rejects a second use of the same token.
    const used = new Set<string>()
    vi.mocked(fetch).mockImplementation(async (_url, init) => {
      const token = new Headers((init as RequestInit).headers).get('Authorization') ?? ''
      if (used.has(token)) return new Response('{}', { status: 401 })
      used.add(token)
      await new Promise((resolve) => setTimeout(resolve, 50))
      return cloudRefreshResponse(instanceId, [PREVIEW_B, PREVIEW_A])
    })

    const [auto, manual] = await Promise.all([
      entitlements(app, PREVIEW_B, headers),
      app.request(`https://${PREVIEW_B}/api/site/licensing/refresh-runs`, { method: 'POST', headers }),
    ])

    expect(manual.status).toBe(200)
    expect(refreshCalls()).toHaveLength(1)
    const state = await createLicenseBindingRepo(db).loadLicenseState()
    expect(state.status).toBe('active')
    expect(state.refreshToken).toBe('rotated-token')
    expect(auto.active || (await entitlements(app, PREVIEW_B, headers)).active).toBe(true)
  })

  it('does not report a host the signing key cannot authorize [spec: licensing/preview-new-host]', async () => {
    const { app, db } = await previewApp()
    const headers = await authedHeaders(app)
    await seedBinding(db, [PREVIEW_A])

    expect(await entitlements(app, 'zpan.example.com', headers)).toMatchObject({ active: false })
    expect(await entitlements(app, 'a.b-zpan.saltbo.workers.dev', headers)).toMatchObject({ active: false })
    expect(refreshCalls()).toHaveLength(0)
  })

  it('does not refresh a certificate that fails for another reason [spec: licensing/preview-new-host]', async () => {
    const { app, db } = await previewApp()
    const headers = await authedHeaders(app)
    await seedBinding(db, [PREVIEW_A])
    await db.update(licenseBindings).set({ instanceId: 'another-instance' })

    expect(await entitlements(app, PREVIEW_B, headers)).toMatchObject({ active: false })
    expect(refreshCalls()).toHaveLength(0)
  })
})

describe('Licensing outside a Worker Preview', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
    trustLicenseKeyForTesting({ ...STAGING_SCOPED_KEY, issuer: { kind: 'exact', origin: 'https://cloud.zpan.space' } })
    trustLicenseKeyForTesting({
      name: 'test-production',
      publicKey: TEST_PUBLIC,
      issuer: { kind: 'exact', origin: 'https://cloud.zpan.space' },
      hosts: { kind: 'exact' },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    untrustLicenseKeyForTesting(TEST_PUBLIC)
  })

  async function seedProduction(db: TestApp['db'], host: string) {
    const instanceId = await createInstanceRepo(db).getOrCreateInstanceId()
    await createLicenseBindingRepo(db).createLicenseBinding({
      cloudBindingId: 'bind-1',
      instanceId,
      cloudAccountId: 'acct-1',
      cloudStoreId: 'store-1',
      refreshToken: 'stored-token',
      cachedCert: signCert(instanceId, [host], 'https://cloud.zpan.space'),
      cachedExpiresAt: nowSec() + 3600,
      lastRefreshAt: nowSec() - 3600,
    })
  }

  it('binds a production certificate to its own host only [spec: licensing/production-exact-host]', async () => {
    const { app, db, deps } = await createTestApp()
    await deps.systemOptions.set('site_public_origin', 'https://drive.example.com')
    const headers = await authedHeaders(app)
    await seedProduction(db, 'drive.example.com')

    expect(await entitlements(app, 'drive.example.com', headers)).toMatchObject({ active: true })
    expect(refreshCalls()).toHaveLength(0)
  })

  it('never reports another host to Cloud outside a preview [spec: licensing/production-exact-host]', async () => {
    const { app, db, deps } = await createTestApp()
    await deps.systemOptions.set('site_public_origin', 'https://drive.example.com')
    const headers = await authedHeaders(app)
    await seedProduction(db, 'old-drive.example.com')

    expect(await entitlements(app, 'drive.example.com', headers)).toMatchObject({ active: false })
    expect(await entitlements(app, PREVIEW_B, headers)).toMatchObject({ active: false })
    expect(refreshCalls()).toHaveLength(0)
  })
})
