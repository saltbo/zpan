// @vitest-environment node
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { generateKeys, sign } from 'paseto-ts/v4'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLicensingCloudGateway } from '../../adapters/gateways/licensing-cloud'
import { createLicenseBindingRepo } from '../../adapters/repos/license-binding'
import * as authSchema from '../../db/auth-schema'
import * as appSchema from '../../db/schema'
import { trustTestLicenseKey, untrustTestLicenseKey } from '../../test/license-keys'
import {
  CloudUnboundError,
  type CreateLicenseBindingInput,
  type EntitlementRefreshResponse,
  type LicensingCloudGateway,
} from '../ports'
import { loadBindingState, performRefresh, runLicensingRefresh } from './licensing'

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS license_bindings (
    id TEXT PRIMARY KEY,
    cloud_binding_id TEXT NOT NULL,
    cloud_store_id TEXT,
    instance_id TEXT NOT NULL,
    cloud_account_id TEXT NOT NULL,
    cloud_account_email TEXT,
    status TEXT NOT NULL,
    refresh_token TEXT,
    cached_certificate TEXT,
    cached_certificate_expires_at INTEGER,
    cloud_services TEXT,
    bound_at INTEGER NOT NULL,
    disconnected_at INTEGER,
    last_refresh_at INTEGER,
    last_refresh_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS license_bindings_active_uniq ON license_bindings(status) WHERE status = 'active';
  CREATE INDEX IF NOT EXISTS license_bindings_cloud_binding_idx ON license_bindings(cloud_binding_id);
  CREATE INDEX IF NOT EXISTS license_bindings_instance_idx ON license_bindings(instance_id);
`

const { secretKey: TEST_SECRET, publicKey: TEST_PUBLIC } = generateKeys('public')

beforeAll(() => {
  trustTestLicenseKey(TEST_PUBLIC)
})

afterAll(() => {
  untrustTestLicenseKey(TEST_PUBLIC)
})

function makeDb() {
  const sqlite = new Database(':memory:')
  sqlite.exec(SCHEMA_SQL)
  return drizzle(sqlite, { schema: { ...appSchema, ...authSchema } })
}

type DB = ReturnType<typeof makeDb>

function nowSec(): number {
  return Math.floor(Date.now() / 1000)
}

function signAssertion(overrides: Record<string, unknown> = {}): string {
  const now = nowSec()
  return sign(TEST_SECRET, {
    type: 'zpan.license',
    issuer: 'https://cloud.zpan.space',
    subject: 'bind-1',
    accountId: 'acct-1',
    instanceId: 'inst-abc',
    storeId: 'store-1',
    edition: 'pro',
    authorizedHosts: [],
    licenseValidUntil: now + 365 * 24 * 60 * 60,
    issuedAt: now,
    notBefore: now,
    expiresAt: now + 3600,
    ...overrides,
  })
}

async function seedBinding(db: DB, overrides: Partial<CreateLicenseBindingInput> & { lastRefreshError?: string } = {}) {
  const now = nowSec()
  const lastRefreshError = overrides.lastRefreshError
  await createLicenseBindingRepo(db).createLicenseBinding({
    cloudBindingId: 'bind-1',
    cloudStoreId: 'store-old',
    instanceId: 'inst-abc',
    cloudAccountId: 'acct-1',
    refreshToken: 'old-rt',
    cachedCert: signAssertion(),
    cachedExpiresAt: now + 3600,
    lastRefreshAt: now,
    ...overrides,
  })
  if (lastRefreshError) {
    await db.update(appSchema.licenseBindings).set({ lastRefreshError })
  }
}

describe('performRefresh', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('is a no-op when no binding exists', async () => {
    const db = makeDb()
    await expect(
      performRefresh(
        { licensingCloud: createLicensingCloudGateway(), licenseBinding: createLicenseBindingRepo(db) },
        'https://cloud.zpan.space',
      ),
    ).resolves.toEqual({ status: 'unbound' })
  })

  it('rotates refreshToken and stores PASETO certificate from cloud', async () => {
    const db = makeDb()
    await seedBinding(db)

    const cert = signAssertion({ expiresAt: nowSec() + 86400 })

    const cloudPayload = {
      refreshToken: 'new-rt',
      certificate: cert,
      binding: { id: 'bind-1', storeId: 'store-new', instanceId: 'inst-abc', authorizedHosts: [] },
      account: { id: 'acct-1', email: 'acct@example.com' },
    }
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => cloudPayload,
      text: async () => '',
    } as unknown as Response)

    await performRefresh(
      { licensingCloud: createLicensingCloudGateway(), licenseBinding: createLicenseBindingRepo(db) },
      'https://cloud.zpan.space',
    )

    const state = await createLicenseBindingRepo(db).loadLicenseState()
    expect(state.refreshToken).toBe('new-rt')
    expect(state.cloudStoreId).toBe('store-new')
    expect(state.cachedCert).toBe(cert)
    expect(state.lastRefreshAt).toBeTruthy()
    expect(state.lastRefreshError).toBeNull()
  })

  describe('cloud services', () => {
    const SERVICES = [{ key: 'site_store', limits: { 'site_store.sites': 1 } }]

    async function refreshWith(db: DB, extra: Record<string, unknown>) {
      const cloudPayload = {
        refreshToken: 'new-rt',
        certificate: signAssertion({ expiresAt: nowSec() + 86400 }),
        binding: { id: 'bind-1', storeId: 'store-new', instanceId: 'inst-abc', authorizedHosts: [] },
        account: { id: 'acct-1', email: 'acct@example.com' },
        ...extra,
      }
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => cloudPayload,
        text: async () => '',
      } as unknown as Response)
      await performRefresh(
        { licensingCloud: createLicensingCloudGateway(), licenseBinding: createLicenseBindingRepo(db) },
        'https://cloud.zpan.space',
      )
    }

    it('stores the services from the refresh response and enables the quota store', async () => {
      const db = makeDb()
      await seedBinding(db)

      await refreshWith(db, { services: SERVICES })

      const repo = createLicenseBindingRepo(db)
      expect((await repo.loadLicenseState()).cloudServices).toEqual(SERVICES)
      const state = await loadBindingState({ licenseBinding: repo }, { cloudBaseUrl: 'https://cloud.zpan.space' })
      expect(state.services).toEqual(SERVICES)
      expect(state.features).toContain('quota_store')
    })

    it('treats a response without services (older cloud) as no services and drops the store', async () => {
      const db = makeDb()
      await seedBinding(db, { cloudServices: SERVICES })

      await refreshWith(db, {})

      const repo = createLicenseBindingRepo(db)
      expect((await repo.loadLicenseState()).cloudServices).toEqual([])
      const state = await loadBindingState({ licenseBinding: repo }, { cloudBaseUrl: 'https://cloud.zpan.space' })
      expect(state.features).not.toContain('quota_store')
      expect(state.features).toContain('site_announcements')
    })
  })

  it('stores raw PASETO cert and extracts expiresAt metadata', async () => {
    const db = makeDb()
    await seedBinding(db)

    const expiresAt = nowSec() + 3600
    const cert = signAssertion({ expiresAt })

    const cloudPayload = {
      refreshToken: 'new-rt-paseto',
      certificate: cert,
      binding: { id: 'bind-1', storeId: 'store-new', instanceId: 'inst-abc', authorizedHosts: [] },
      account: { id: 'acct-1', email: 'acct@example.com' },
    }
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => cloudPayload,
      text: async () => '',
    } as unknown as Response)

    await performRefresh(
      { licensingCloud: createLicensingCloudGateway(), licenseBinding: createLicenseBindingRepo(db) },
      'https://cloud.zpan.space',
    )

    const state = await createLicenseBindingRepo(db).loadLicenseState()
    expect(state.refreshToken).toBe('new-rt-paseto')
    expect(state.cachedCert).toBe(cert)
    expect(state.cachedExpiresAt).toBe(expiresAt)
  })

  it('clears binding on CloudUnboundError (401)', async () => {
    const db = makeDb()
    await seedBinding(db)

    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({}),
      text: async () => '',
    } as unknown as Response)

    const outcome = await performRefresh(
      { licensingCloud: createLicensingCloudGateway(), licenseBinding: createLicenseBindingRepo(db) },
      'https://cloud.zpan.space',
    )

    expect(outcome).toEqual({ status: 'revoked' })
    const state = await createLicenseBindingRepo(db).loadLicenseState()
    expect(state.refreshToken).toBeNull()
  })

  it('keeps the binding when a concurrent refresh already rotated the token', async () => {
    const db = makeDb()
    await seedBinding(db)
    const repo = createLicenseBindingRepo(db)
    const { id } = await repo.loadLicenseState()

    // Another refresh rotates the token while this one is in flight; Cloud then
    // rejects the old token this request sent.
    vi.mocked(fetch).mockImplementationOnce(async () => {
      await repo.updateLicenseBindingAfterRefresh({
        id,
        refreshToken: 'winner-rt',
        cachedCert: signAssertion(),
        cachedExpiresAt: nowSec() + 3600,
        cloudServices: [],
        lastRefreshAt: nowSec(),
      })
      return { ok: false, status: 401, json: async () => ({}), text: async () => '' } as unknown as Response
    })

    const outcome = await performRefresh(
      { licensingCloud: createLicensingCloudGateway(), licenseBinding: repo },
      'https://cloud.zpan.space',
    )

    expect(outcome).toEqual({ status: 'error', error: 'Refresh token was rotated by a concurrent refresh' })
    const state = await repo.loadLicenseState()
    expect(state.status).toBe('active')
    expect(state.refreshToken).toBe('winner-rt')
  })

  it('records a network error as a product message, keeps binding [spec: error-messages/license-refresh]', async () => {
    const db = makeDb()
    await seedBinding(db)

    vi.mocked(fetch).mockRejectedValueOnce(new Error('Connection timeout'))

    const outcome = await performRefresh(
      { licensingCloud: createLicensingCloudGateway(), licenseBinding: createLicenseBindingRepo(db) },
      'https://cloud.zpan.space',
    )

    expect(outcome).toEqual({ status: 'error', error: 'Connection timeout' })
    const state = await createLicenseBindingRepo(db).loadLicenseState()
    expect(state.refreshToken).toBe('old-rt')
    expect(state.lastRefreshError).toBe('ZPan Cloud could not complete the request. Try again later.')
  })

  it('keeps the previous binding when cloud returns an invalid certificate', async () => {
    const db = makeDb()
    await seedBinding(db, {
      cachedCert: 'old-cert',
      cachedExpiresAt: 1234567890,
    })

    const cert = signAssertion({ instanceId: 'wrong-instance' })

    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        refreshToken: 'new-rt',
        certificate: cert,
        binding: { id: 'bind-1', instanceId: 'wrong-instance', authorizedHosts: [] },
        account: { id: 'acct-1', email: 'acct@example.com' },
      }),
      text: async () => '',
    } as unknown as Response)

    const outcome = await performRefresh(
      { licensingCloud: createLicensingCloudGateway(), licenseBinding: createLicenseBindingRepo(db) },
      'https://cloud.zpan.space',
    )

    expect(outcome).toEqual({ status: 'error', error: 'Invalid certificate from cloud' })
    const state = await createLicenseBindingRepo(db).loadLicenseState()
    expect(state.refreshToken).toBe('old-rt')
    expect(state.cachedCert).toBe('old-cert')
    expect(state.cachedExpiresAt).toBe(1234567890)
    expect(state.lastRefreshError).toBe('ZPan Cloud returned an unexpected response')
  })

  it('keeps the previous binding when cloud omits the store or account', async () => {
    const db = makeDb()
    await seedBinding(db)

    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        refreshToken: 'new-rt',
        certificate: signAssertion(),
        binding: { id: 'bind-1', instanceId: 'inst-abc', authorizedHosts: [] },
      }),
      text: async () => '',
    } as unknown as Response)

    const outcome = await performRefresh(
      { licensingCloud: createLicensingCloudGateway(), licenseBinding: createLicenseBindingRepo(db) },
      'https://cloud.zpan.space',
    )

    expect(outcome).toEqual({ status: 'error', error: 'Invalid entitlement response from cloud' })
    const state = await createLicenseBindingRepo(db).loadLicenseState()
    expect(state.refreshToken).toBe('old-rt')
    expect(state.cloudStoreId).toBe('store-old')
    expect(state.lastRefreshError).toBe('ZPan Cloud returned an unexpected response')
  })

  it('keeps the previous binding when cloud omits certificate', async () => {
    const db = makeDb()
    await seedBinding(db)

    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        refreshToken: 'new-rt',
        binding: { id: 'bind-1', instanceId: 'inst-abc', authorizedHosts: [] },
        account: { id: 'acct-1', email: 'acct@example.com' },
      }),
      text: async () => '',
    } as unknown as Response)

    await performRefresh(
      { licensingCloud: createLicensingCloudGateway(), licenseBinding: createLicenseBindingRepo(db) },
      'https://cloud.zpan.space',
    )

    const state = await createLicenseBindingRepo(db).loadLicenseState()
    expect(state.refreshToken).toBe('old-rt')
    expect(state.lastRefreshError).toBe('ZPan Cloud returned an unexpected response')
  })
})

describe('runLicensingRefresh', () => {
  const CLOUD_URL = 'https://cloud.zpan.space'

  function fakeCloud(refreshEntitlement: LicensingCloudGateway['refreshEntitlement']): LicensingCloudGateway {
    return { refreshEntitlement } as unknown as LicensingCloudGateway
  }

  function successPayload(): EntitlementRefreshResponse {
    return {
      refreshToken: 'new-rt',
      certificate: signAssertion({ expiresAt: nowSec() + 86400 }),
      binding: { id: 'bind-1', instanceId: 'inst-abc', storeId: 'store-new', authorizedHosts: [] },
      account: { id: 'acct-1', email: 'acct@example.com' },
    }
  }

  it('is a no-op (never calls cloud) when no binding exists', async () => {
    const db = makeDb()
    const refresh = vi.fn(async () => successPayload())

    await expect(
      runLicensingRefresh(
        { licenseBinding: createLicenseBindingRepo(db), licensingCloud: fakeCloud(refresh) },
        CLOUD_URL,
      ),
    ).resolves.toBeUndefined()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('skips the refresh when lastRefreshAt is within the 5-minute dedup window', async () => {
    const db = makeDb()
    await seedBinding(db, { lastRefreshAt: nowSec() - 120 })
    const refresh = vi.fn(async () => successPayload())

    await runLicensingRefresh(
      { licenseBinding: createLicenseBindingRepo(db), licensingCloud: fakeCloud(refresh) },
      CLOUD_URL,
    )

    expect(refresh).not.toHaveBeenCalled()
  })

  it('refreshes when lastRefreshAt is older than the dedup window', async () => {
    const db = makeDb()
    await seedBinding(db, { lastRefreshAt: nowSec() - 600 })
    const refresh = vi.fn(async () => successPayload())

    await runLicensingRefresh(
      { licenseBinding: createLicenseBindingRepo(db), licensingCloud: fakeCloud(refresh) },
      CLOUD_URL,
    )

    expect(refresh).toHaveBeenCalledOnce()
  })

  it('refreshes when lastRefreshAt is null', async () => {
    const db = makeDb()
    await seedBinding(db)
    await db.update(appSchema.licenseBindings).set({ lastRefreshAt: null })
    const refresh = vi.fn(async () => successPayload())

    await runLicensingRefresh(
      { licenseBinding: createLicenseBindingRepo(db), licensingCloud: fakeCloud(refresh) },
      CLOUD_URL,
    )

    expect(refresh).toHaveBeenCalledOnce()
  })

  it('logs licensing.refresh.ok with the new certificate expiry on a successful refresh', async () => {
    const db = makeDb()
    await seedBinding(db, { lastRefreshAt: nowSec() - 600 })
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const refresh = vi.fn(async () => successPayload())

    await runLicensingRefresh(
      { licenseBinding: createLicenseBindingRepo(db), licensingCloud: fakeCloud(refresh) },
      CLOUD_URL,
    )

    const state = await createLicenseBindingRepo(db).loadLicenseState()
    expect(consoleSpy).toHaveBeenCalledWith(`licensing.refresh.ok expires_at=${state.cachedExpiresAt}`)
    consoleSpy.mockRestore()
  })

  it('logs licensing.refresh.error (not ok) when the refresh is recorded as a binding error', async () => {
    const db = makeDb()
    await seedBinding(db, { lastRefreshAt: nowSec() - 600 })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const refresh = vi.fn(async () => ({
      ...successPayload(),
      certificate: signAssertion({ instanceId: 'other-instance' }),
    }))

    await runLicensingRefresh(
      { licenseBinding: createLicenseBindingRepo(db), licensingCloud: fakeCloud(refresh) },
      CLOUD_URL,
    )

    expect(errorSpy).toHaveBeenCalledWith('licensing.refresh.error code=Invalid certificate from cloud')
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('licensing.refresh.ok'))
    logSpy.mockRestore()
    errorSpy.mockRestore()
  })

  it('logs licensing.refresh.error when the cloud call fails with an Error', async () => {
    const db = makeDb()
    await seedBinding(db, { lastRefreshAt: nowSec() - 600 })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const refresh = vi.fn(async () => {
      throw new Error('Connection timeout')
    })

    await runLicensingRefresh(
      { licenseBinding: createLicenseBindingRepo(db), licensingCloud: fakeCloud(refresh) },
      CLOUD_URL,
    )

    expect(errorSpy).toHaveBeenCalledWith('licensing.refresh.error code=Connection timeout')
    errorSpy.mockRestore()
  })

  it('logs licensing.refresh.revoked when the cloud reports the binding is gone', async () => {
    const db = makeDb()
    await seedBinding(db, { lastRefreshAt: nowSec() - 600 })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const refresh = vi.fn(async () => {
      throw new CloudUnboundError()
    })

    await runLicensingRefresh(
      { licenseBinding: createLicenseBindingRepo(db), licensingCloud: fakeCloud(refresh) },
      CLOUD_URL,
    )

    expect(warnSpy).toHaveBeenCalledWith('licensing.refresh.revoked')
    warnSpy.mockRestore()
  })

  it('logs nothing when the binding is disconnected before the refresh runs', async () => {
    const db = makeDb()
    await seedBinding(db, { lastRefreshAt: nowSec() - 600 })
    const repo = createLicenseBindingRepo(db)
    // Simulate a concurrent disconnect: the binding disappears right after the
    // first read, so the refresh claim (which needs an active binding) fails.
    const loadLicenseState = repo.loadLicenseState
    let loads = 0
    const racingRepo = {
      ...repo,
      loadLicenseState: async () => {
        const state = await loadLicenseState()
        if (++loads === 1) await repo.clearLicenseBinding('disconnected')
        return state
      },
    }
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const refresh = vi.fn(async () => successPayload())

    await runLicensingRefresh({ licenseBinding: racingRepo, licensingCloud: fakeCloud(refresh) }, CLOUD_URL)

    expect(loads).toBe(1)
    expect(refresh).not.toHaveBeenCalled()
    expect(logSpy).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
    expect(errorSpy).not.toHaveBeenCalled()
    logSpy.mockRestore()
    warnSpy.mockRestore()
    errorSpy.mockRestore()
  })

  it('swallows and logs licensing.refresh.error when the refresh propagates a failure', async () => {
    const db = makeDb()
    await seedBinding(db, { lastRefreshAt: nowSec() - 600 })
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    // A non-Error rejection is the only failure performRefresh re-throws; an Error
    // is swallowed internally as a refresh-error on the binding.
    const refresh = vi.fn(async () => {
      throw 'cloud exploded'
    })

    await expect(
      runLicensingRefresh(
        { licenseBinding: createLicenseBindingRepo(db), licensingCloud: fakeCloud(refresh) },
        CLOUD_URL,
      ),
    ).resolves.toBeUndefined()

    expect(consoleSpy).toHaveBeenCalledWith('licensing.refresh.error code=cloud exploded')
    consoleSpy.mockRestore()
  })
})
