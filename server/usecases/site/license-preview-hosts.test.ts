// @vitest-environment node
import { generateKeys, sign } from 'paseto-ts/v4'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { trustLicenseKeyForTesting, untrustLicenseKeyForTesting } from '../../domain/license-keys'
import { certificateNeedsPreviewRefresh, type VerifyCertificateOptions, verifyCertificateResult } from './licensing'

const STAGING_CLOUD = 'https://staging-zpan-cloud.saltbo.workers.dev'
const PRODUCTION_CLOUD = 'https://cloud.zpan.space'
const PREVIEW_HOSTS = [
  'feat-a-zpan.saltbo.workers.dev',
  't3-fix-b-zpan.saltbo.workers.dev',
  'pr-12-zpan.saltbo.workers.dev',
]

const staging = generateKeys('public')
const production = generateKeys('public')

beforeAll(() => {
  // Throwaway keys with the builtin staging and production scopes.
  trustLicenseKeyForTesting({
    name: 'test-staging',
    publicKey: staging.publicKey,
    issuer: { kind: 'exact', origin: STAGING_CLOUD },
    hosts: { kind: 'workers-dev-account', account: 'saltbo' },
  })
  trustLicenseKeyForTesting({
    name: 'test-production',
    publicKey: production.publicKey,
    issuer: { kind: 'exact', origin: PRODUCTION_CLOUD },
    hosts: { kind: 'exact' },
  })
})

afterAll(() => {
  untrustLicenseKeyForTesting(staging.publicKey)
  untrustLicenseKeyForTesting(production.publicKey)
})

function signCert(secret: string, issuer: string, authorizedHosts: string[], overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000)
  return sign(secret, {
    type: 'zpan.license',
    issuer,
    subject: 'bind-1',
    accountId: 'acct-1',
    instanceId: 'inst-1',
    edition: 'business',
    authorizedHosts,
    licenseValidUntil: now + 86400,
    issuedAt: now,
    notBefore: now,
    expiresAt: now + 3600,
    ...overrides,
  })
}

const stagingCert = (hosts: string[], overrides?: Record<string, unknown>) =>
  signCert(staging.secretKey, STAGING_CLOUD, hosts, overrides)
const productionCert = (hosts: string[]) => signCert(production.secretKey, PRODUCTION_CLOUD, hosts)

describe('host check for a staging certificate listing preview hosts', () => {
  it.each(PREVIEW_HOSTS)('accepts listed preview host %s', (host) => {
    const result = verifyCertificateResult(stagingCert(PREVIEW_HOSTS), {
      instanceId: 'inst-1',
      currentHost: host,
      cloudBaseUrl: STAGING_CLOUD,
    })
    expect(result.ok).toBe(true)
  })

  it('rejects a preview host the list does not name', () => {
    const result = verifyCertificateResult(stagingCert(PREVIEW_HOSTS), {
      instanceId: 'inst-1',
      currentHost: 'feat-new-zpan.saltbo.workers.dev',
      cloudBaseUrl: STAGING_CLOUD,
    })
    expect(result).toEqual({ ok: false, reason: 'host' })
  })

  it('rejects a list naming a host outside the staging key scope', () => {
    const result = verifyCertificateResult(stagingCert([...PREVIEW_HOSTS, 'drive.example.com']), {
      instanceId: 'inst-1',
      currentHost: PREVIEW_HOSTS[0],
      cloudBaseUrl: STAGING_CLOUD,
    })
    expect(result).toEqual({ ok: false, reason: 'host' })
  })
})

describe('host check for a production certificate', () => {
  it('accepts only its own host', () => {
    const cert = productionCert(['drive.example.com'])
    const options = { instanceId: 'inst-1', cloudBaseUrl: PRODUCTION_CLOUD }
    expect(verifyCertificateResult(cert, { ...options, currentHost: 'drive.example.com' }).ok).toBe(true)
    expect(verifyCertificateResult(cert, { ...options, currentHost: 'other.example.com' })).toEqual({
      ok: false,
      reason: 'host',
    })
    expect(verifyCertificateResult(cert, { ...options, currentHost: PREVIEW_HOSTS[0] })).toEqual({
      ok: false,
      reason: 'host',
    })
  })
})

describe('certificateNeedsPreviewRefresh', () => {
  const NEW_HOST = 'feat-new-zpan.saltbo.workers.dev'
  const awaits = (cert: string, options: Partial<VerifyCertificateOptions>) =>
    certificateNeedsPreviewRefresh(cert, { instanceId: 'inst-1', cloudBaseUrl: STAGING_CLOUD, ...options })

  it('is true for an unlisted preview host the staging key may authorize', () => {
    expect(awaits(stagingCert(PREVIEW_HOSTS), { currentHost: NEW_HOST })).toBe(true)
  })

  it('is false when the certificate already lists the host', () => {
    for (const host of PREVIEW_HOSTS) {
      expect(awaits(stagingCert(PREVIEW_HOSTS), { currentHost: host })).toBe(false)
    }
  })

  it.each([
    'drive.example.com',
    'a.b-zpan.saltbo.workers.dev',
    'feat-new-zpan.other.workers.dev',
    'feat-new-zpan.saltbo.workers.dev:8443',
  ])('is false for %s, which the staging key cannot authorize', (host) => {
    expect(awaits(stagingCert(PREVIEW_HOSTS), { currentHost: host })).toBe(false)
  })

  it('is true for an expired certificate, listed host or not', () => {
    const expired = stagingCert(PREVIEW_HOSTS, { expiresAt: Math.floor(Date.now() / 1000) - 1 })
    expect(awaits(expired, { currentHost: NEW_HOST })).toBe(true)
    expect(awaits(expired, { currentHost: PREVIEW_HOSTS[0] })).toBe(true)
    expect(awaits(expired, { currentHost: 'drive.example.com' })).toBe(false)
  })

  it('is false when another claim fails', () => {
    expect(awaits(stagingCert(PREVIEW_HOSTS), { instanceId: 'other', currentHost: NEW_HOST })).toBe(false)
    expect(awaits(stagingCert(PREVIEW_HOSTS), { cloudBaseUrl: PRODUCTION_CLOUD, currentHost: NEW_HOST })).toBe(false)
  })

  it('is false without a current host', () => {
    expect(awaits(stagingCert(PREVIEW_HOSTS), {})).toBe(false)
  })
})
