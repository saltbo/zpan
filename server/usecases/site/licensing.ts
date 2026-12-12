// All licensing application logic in one module: certificate/token verification,
// active-binding state derivation, the cloud refresh cycle, and the license-gated
// policy decisions built on top. Everything reaches the outside world through the
// LicenseBinding / LicensingCloud ports; the verification helpers are pure.

import { FREE_TEAM_LIMIT, SignupMode, ZPAN_CLOUD_URL_DEFAULT } from '@shared/constants'
import type { BindingState, LicenseAssertion, LicenseEdition } from '@shared/types'
import { verify } from 'paseto-ts/v4'
import { z } from 'zod'
import {
  getTrustedLicenseKeys,
  licenseKeyAllowsHost,
  licenseKeyAllowsIssuer,
  type TrustedLicenseKey,
} from '../../domain/license-keys'
import { effectiveFeatures, hasFeature, parseCloudServices } from '../../domain/licensing'
import {
  AppError,
  type CloudInstanceInfo,
  CloudInvalidResponseError,
  CloudUnboundError,
  type ErrorText,
  englishMessage,
  type InstanceRepo,
  type LicenseBindingRepo,
  type LicensingCloudGateway,
  type MemberCountRepo,
  type PairingPollResponse,
  type PairingResponse,
  productMessage,
  type SystemOptionsRepo,
} from '../ports'
import { buildCloudInstanceInfo } from './instance-info'

// ─── Certificate / token verification (pure) ─────────────────────────────────

export interface VerifyCertificateOptions {
  instanceId: string
  currentHost?: string | null
  cloudBaseUrl?: string | null
}

// Why a certificate was rejected. 'signature' means no trusted public key could
// verify the token — i.e. the cloud signed with a key ZPan doesn't trust (the most
// common cause: a rotated/mismatched signing key). The rest mean the signature was
// valid but a claim did not match.
export type CertificateRejectionReason =
  | 'signature'
  | 'type'
  | 'issuer'
  | 'instance'
  | 'edition'
  | 'not_yet_valid'
  | 'expired'
  | 'host'

export type VerifyCertificateResult =
  | { ok: true; assertion: LicenseAssertion }
  | { ok: false; reason: CertificateRejectionReason }

export function trustedIssuerFromCloudUrl(baseUrl: string | null | undefined): string {
  const raw = baseUrl || ZPAN_CLOUD_URL_DEFAULT
  try {
    return new URL(raw).origin
  } catch {
    return new URL(ZPAN_CLOUD_URL_DEFAULT).origin
  }
}

export function normalizeHost(host: string | null | undefined): string | null {
  if (!host) return null
  try {
    return new URL(host.includes('://') ? host : `http://${host}`).host.toLowerCase()
  } catch {
    return null
  }
}

export function verifyCertificate(cert: string, options: VerifyCertificateOptions): LicenseAssertion | null {
  const result = verifyCertificateResult(cert, options)
  return result.ok ? result.assertion : null
}

// Detailed variant: returns the specific rejection reason so callers (e.g. the
// pairing poll handler) can surface why a certificate failed instead of a bare null.
export function verifyCertificateResult(cert: string, options: VerifyCertificateOptions): VerifyCertificateResult {
  let claimReason: CertificateRejectionReason | null = null

  for (const key of getTrustedLicenseKeys()) {
    const outcome = tryVerify(cert, key, options)
    if (outcome.ok) return outcome
    // Signature passed for this key but a claim failed — remember the first such
    // reason. We keep looping in case another key yields a fully valid assertion.
    if (outcome.reason !== 'signature' && claimReason === null) {
      claimReason = outcome.reason
    }
  }

  // A claim reason outranks 'signature': if any key validated the signature, the
  // real problem is the claim, not a key mismatch.
  return { ok: false, reason: claimReason ?? 'signature' }
}

function tryVerify(cert: string, key: TrustedLicenseKey, options: VerifyCertificateOptions): VerifyCertificateResult {
  let payload: Omit<LicenseAssertion, 'edition'> & { edition: string }
  try {
    ;({ payload } = verify<typeof payload>(key.publicKey, cert, { validatePayload: false }))
  } catch {
    return { ok: false, reason: 'signature' }
  }

  const now = Math.floor(Date.now() / 1000)
  const currentHost = normalizeHost(options.currentHost)
  const rawHosts: unknown[] = Array.isArray(payload.authorizedHosts) ? payload.authorizedHosts : []
  const authorizedHosts = rawHosts
    .map((host) => (typeof host === 'string' ? normalizeHost(host) : null))
    .filter((host): host is string => Boolean(host))

  if (payload.type !== 'zpan.license') {
    return { ok: false, reason: 'type' }
  }
  // The issuer must match both the key that signed the certificate and the cloud
  // this instance is configured to trust.
  if (
    !licenseKeyAllowsIssuer(key, payload.issuer) ||
    payload.issuer !== trustedIssuerFromCloudUrl(options.cloudBaseUrl)
  ) {
    return { ok: false, reason: 'issuer' }
  }
  if (payload.instanceId !== options.instanceId) {
    return { ok: false, reason: 'instance' }
  }
  if (payload.edition !== 'pro' && payload.edition !== 'business') {
    return { ok: false, reason: 'edition' }
  }
  if (payload.notBefore > now) {
    return { ok: false, reason: 'not_yet_valid' }
  }
  if (payload.expiresAt <= now) {
    return { ok: false, reason: 'expired' }
  }
  // Hosts are matched exactly, and every host the certificate names must also lie
  // inside the signing key's host scope.
  if (authorizedHosts.length !== rawHosts.length || !authorizedHosts.every((host) => licenseKeyAllowsHost(key, host))) {
    return { ok: false, reason: 'host' }
  }
  if (options.currentHost && !currentHost) return { ok: false, reason: 'host' }
  if (currentHost && (!authorizedHosts.includes(currentHost) || !licenseKeyAllowsHost(key, currentHost))) {
    return { ok: false, reason: 'host' }
  }

  // 'business' is a retired edition; certificates that still say it count as Pro.
  return { ok: true, assertion: { ...payload, edition: 'pro', authorizedHosts } }
}

const CLOUD_EVENT_TOKEN_MAX_TTL_SECONDS = 5 * 60

const cloudEventTokenSchema = z.object({
  type: z.literal('commerce.fulfillment.token'),
  purpose: z.literal('store.delivery'),
  issuer: z.string().min(1),
  audience: z.string().min(1),
  boundLicenseId: z.string().min(1),
  eventId: z.string().min(1),
  payloadHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/i)
    .optional(),
  issuedAt: z.number().int(),
  notBefore: z.number().int().optional(),
  expiresAt: z.number().int(),
})

export type CloudEventToken = z.infer<typeof cloudEventTokenSchema>

export interface VerifyCloudEventTokenOptions {
  cloudBaseUrl: string
  instanceId: string
  boundLicenseId: string
  payloadHash: string
}

export function verifyCloudEventToken(token: string, options: VerifyCloudEventTokenOptions): CloudEventToken | null {
  for (const key of getTrustedLicenseKeys()) {
    const event = tryVerifyCloudEventToken(token, key, options)
    if (event) return event
  }
  return null
}

function tryVerifyCloudEventToken(
  token: string,
  key: TrustedLicenseKey,
  options: VerifyCloudEventTokenOptions,
): CloudEventToken | null {
  try {
    const { payload } = verify<Record<string, unknown>>(key.publicKey, token, { validatePayload: false })
    const parsed = cloudEventTokenSchema.safeParse(payload)
    if (!parsed.success) return null

    const event = parsed.data
    const now = Math.floor(Date.now() / 1000)
    if (!licenseKeyAllowsIssuer(key, event.issuer)) return null
    if (event.issuer !== trustedIssuerFromCloudUrl(options.cloudBaseUrl)) return null
    if (event.audience !== options.instanceId && event.audience !== options.boundLicenseId) return null
    if (event.boundLicenseId !== options.boundLicenseId) return null
    if (event.payloadHash && event.payloadHash !== options.payloadHash) return null
    if (event.issuedAt > now) return null
    if (event.notBefore && event.notBefore > now) return null
    if (event.expiresAt <= now) return null
    if (event.expiresAt - event.issuedAt > CLOUD_EVENT_TOKEN_MAX_TTL_SECONDS) return null

    return event
  } catch {
    return null
  }
}

// ─── Active-binding state ────────────────────────────────────────────────────

export interface BindingStateOptions {
  currentHost?: string | null
  cloudBaseUrl?: string | null
}

// Reads the active license binding and derives the runtime BindingState by
// verifying the cached certificate. Orchestration: repo read + pure verify.
export async function loadBindingState(
  deps: { licenseBinding: LicenseBindingRepo; licenseCloudBaseUrl?: string },
  options: BindingStateOptions = {},
): Promise<BindingState> {
  const state = await deps.licenseBinding.loadLicenseState()
  if (!state.refreshToken) return { bound: false }

  const result: BindingState = {
    bound: true,
    active: false,
    account_email: state.cloudAccountEmail ?? undefined,
    last_refresh_at: state.lastRefreshAt ?? undefined,
    last_refresh_error: state.lastRefreshError ? refreshErrorMessage(state.lastRefreshError) : undefined,
  }

  if (state.cachedCert && state.instanceId) {
    const assertion = verifyCertificate(state.cachedCert, {
      instanceId: state.instanceId,
      currentHost: options.currentHost,
      cloudBaseUrl: options.cloudBaseUrl ?? deps.licenseCloudBaseUrl,
    })
    if (assertion) {
      result.active = true
      result.edition = assertion.edition
      result.services = state.cloudServices
      result.features = effectiveFeatures(assertion.edition, state.cloudServices)
      result.license_id = assertion.licenseId
      result.license_valid_until = assertion.licenseValidUntil
      result.certificate_expires_at = assertion.expiresAt
    }
  }

  return result
}

// ─── Cloud refresh cycle ─────────────────────────────────────────────────────

const INVALID_CERTIFICATE_ERROR = 'Invalid certificate from cloud'
const INVALID_ENTITLEMENT_RESPONSE_ERROR = 'Invalid entitlement response from cloud'
const INVALID_RESPONSE_MESSAGE: ErrorText = 'ZPan Cloud returned an unexpected response'
const REFRESH_FAILED_MESSAGE: ErrorText = 'ZPan Cloud could not complete the request. Try again later.'
const SUPERSEDED_REFRESH_ERROR = 'Refresh token was rotated by a concurrent refresh'
const DEDUP_WINDOW_SEC = 5 * 60
// A manual refresh within this many seconds of another refresh, or of one still in
// flight, does not call Cloud: both would send the same refresh token, and Cloud
// rejects the second as already rotated.
const MANUAL_REFRESH_WINDOW_SEC = 10

// Every refresh path claims the binding first. The claim is atomic, so two
// refreshes never send the same refresh token to Cloud at once.
async function claimRefresh(licenseBinding: LicenseBindingRepo, id: string, windowSec: number): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000)
  return licenseBinding.claimLicenseRefresh(id, now, now - windowSec + 1)
}

// The product message for a refresh failure. The binding stores this, never the
// failure's own text, which only the refresh log carries. A row stored before that
// rule holds raw text, which maps to the generic message.
function refreshErrorMessage(text: string): string {
  return englishMessage(productMessage(text, REFRESH_FAILED_MESSAGE))
}

function normaliseCert(
  raw: string,
  options: { instanceId: string; cloudBaseUrl: string },
): { cert: string; certificateExpiresAt: number | null } {
  const assertion = verifyCertificate(raw, { instanceId: options.instanceId, cloudBaseUrl: options.cloudBaseUrl })
  return { cert: raw, certificateExpiresAt: assertion?.expiresAt ?? null }
}

// What a refresh cycle did. Recoverable failures are persisted on the binding
// (last_refresh_error) and reported here so callers can log them instead of
// mistaking a swallowed failure for success.
export type RefreshOutcome =
  | { status: 'unbound' }
  | { status: 'ok'; certificateExpiresAt: number }
  | { status: 'revoked' }
  | { status: 'error'; error: string }

export async function performRefresh(
  deps: { licensingCloud: LicensingCloudGateway; licenseBinding: LicenseBindingRepo },
  baseUrl: string,
  instance?: CloudInstanceInfo,
): Promise<RefreshOutcome> {
  const state = await deps.licenseBinding.loadLicenseState()
  if (!state.refreshToken || !state.instanceId) return { status: 'unbound' }

  try {
    const data = await deps.licensingCloud.refreshEntitlement(baseUrl, state.refreshToken, instance)
    const { cert, certificateExpiresAt } = normaliseCert(data.certificate, {
      instanceId: state.instanceId,
      cloudBaseUrl: baseUrl,
    })
    if (!certificateExpiresAt) {
      await deps.licenseBinding.setLicenseRefreshError(state.id, INVALID_RESPONSE_MESSAGE)
      return { status: 'error', error: INVALID_CERTIFICATE_ERROR }
    }
    if (!data.binding?.storeId || !data.account) {
      await deps.licenseBinding.setLicenseRefreshError(state.id, INVALID_RESPONSE_MESSAGE)
      return { status: 'error', error: INVALID_ENTITLEMENT_RESPONSE_ERROR }
    }

    await deps.licenseBinding.updateLicenseBindingAfterRefresh({
      id: state.id,
      refreshToken: data.refreshToken,
      cloudStoreId: data.binding.storeId,
      cachedCert: cert,
      cachedExpiresAt: certificateExpiresAt,
      cloudAccountEmail: data.account.email,
      cloudServices: parseCloudServices(data.services),
      lastRefreshAt: Math.floor(Date.now() / 1000),
    })
    return { status: 'ok', certificateExpiresAt }
  } catch (err) {
    if (err instanceof CloudUnboundError) {
      // Cloud rejects a refresh token that another refresh already rotated. When
      // the stored token changed while this request was in flight, that refresh
      // won the race and the binding is still good, so keep it.
      const current = await deps.licenseBinding.loadLicenseState()
      if (current.refreshToken && current.refreshToken !== state.refreshToken) {
        return { status: 'error', error: SUPERSEDED_REFRESH_ERROR }
      }
      await deps.licenseBinding.clearLicenseBinding('revoked')
      return { status: 'revoked' }
    }

    if (err instanceof CloudInvalidResponseError) {
      await deps.licenseBinding.setLicenseRefreshError(state.id, INVALID_RESPONSE_MESSAGE)
      return { status: 'error', error: err.message }
    }
    if (err instanceof Error) {
      await deps.licenseBinding.setLicenseRefreshError(state.id, refreshErrorMessage(err.message))
      return { status: 'error', error: err.message }
    }

    throw err
  }
}

export type LicensingRefreshDeps = { licenseBinding: LicenseBindingRepo; licensingCloud: LicensingCloudGateway }

// Cron/route-safe entry over performRefresh: skips when unbound or refreshed
// within the dedup window, and swallows every error (the scheduler must never
// see a rejection). performRefresh itself owns the network/cert handling; this
// logs its outcome so failures it records on the binding are visible in logs.
export async function runLicensingRefresh(
  deps: LicensingRefreshDeps,
  cloudBaseUrl: string,
  instance?: CloudInstanceInfo,
): Promise<void> {
  const state = await deps.licenseBinding.loadLicenseState()
  if (!state.refreshToken) return // unbound — no-op

  if (!(await claimRefresh(deps.licenseBinding, state.id, DEDUP_WINDOW_SEC))) return

  try {
    const outcome = instance
      ? await performRefresh(deps, cloudBaseUrl, instance)
      : await performRefresh(deps, cloudBaseUrl)
    logRefreshOutcome(outcome)
  } catch (err) {
    const code = err instanceof Error ? err.message : String(err)
    console.error(`licensing.refresh.error code=${code}`)
  }
}

function logRefreshOutcome(outcome: RefreshOutcome): void {
  switch (outcome.status) {
    case 'ok':
      console.log(`licensing.refresh.ok expires_at=${outcome.certificateExpiresAt}`)
      return
    case 'revoked':
      console.warn('licensing.refresh.revoked')
      return
    case 'error':
      console.error(`licensing.refresh.error code=${outcome.error}`)
      return
    case 'unbound':
      return
  }
}

// ─── License-gated policy ────────────────────────────────────────────────────

export type TeamCountDeps = {
  memberCount: MemberCountRepo
  licenseBinding: LicenseBindingRepo
  licenseCloudBaseUrl?: string
}

export async function checkTeamLimit(
  deps: TeamCountDeps,
  userId: string,
): Promise<{ allowed: boolean; count: number; limit: number }> {
  const [count, state] = await Promise.all([deps.memberCount.countUserOrgs(userId), loadBindingState(deps)])
  const unlimited = hasFeature('teams_unlimited', state)
  return { allowed: unlimited || count < FREE_TEAM_LIMIT, count, limit: FREE_TEAM_LIMIT }
}

export type SignupModeDeps = {
  systemOptions: SystemOptionsRepo
  licenseBinding: LicenseBindingRepo
  licenseCloudBaseUrl?: string
}

export async function resolveEffectiveSignupMode(
  deps: Pick<SignupModeDeps, 'licenseBinding' | 'licenseCloudBaseUrl'>,
  raw: string | null | undefined,
): Promise<SignupMode> {
  if (raw === SignupMode.INVITE_ONLY || raw === SignupMode.CLOSED) return raw
  if (raw !== SignupMode.OPEN) return SignupMode.OPEN

  const state = await loadBindingState(deps)
  return hasFeature('open_registration', state) ? SignupMode.OPEN : SignupMode.INVITE_ONLY
}

/**
 * Returns the effective signup mode.
 *
 * Rule: `open` requires the `open_registration` Pro feature. Without it the
 * effective mode falls back to `invite-only`. All other stored values
 * (invite_only, closed) are returned unchanged. Unknown/empty values retain
 * the existing default-to-open behaviour and are not subject to the Pro check.
 */
export async function getEffectiveSignupMode(deps: SignupModeDeps): Promise<SignupMode> {
  const raw = await deps.systemOptions.getValue('auth_signup_mode')
  return resolveEffectiveSignupMode(deps, raw)
}

// ─── Admin operations (/api/site/licensing admin routes) ──────────────────────────
// The pairing handshake, manual refresh, and unbind that the admin UI drives.
// All cloud-gateway + binding-repo orchestration lives here; the http handlers
// only resolve request-derived inputs (cloud base url, instance origin/host,
// actor ids) and map these outcomes to HTTP status codes. Cloud-gateway errors
// thrown for the pair/poll initiation surface unchanged — the handler maps them
// the same way the public route does — while expected, recoverable outcomes
// (invalid certificate, best-effort cloud unbind) are returned as data.

type RuntimeInfo = NonNullable<Parameters<typeof buildCloudInstanceInfo>[1]['runtime']>

// Best-effort release of a cloud binding ZPan couldn't accept. Returns the
// failure message (surfaced for diagnostics) or null. Leaving the cloud binding
// orphaned is the safe direction — ZPan stays unbound either way — so a failure
// here does not change the user-facing outcome.
async function rollbackCloudBinding(
  licensingCloud: LicensingCloudGateway,
  baseUrl: string,
  result: PairingPollResponse,
): Promise<string | null> {
  if (!result.refreshToken || !result.binding?.id) return null
  try {
    await licensingCloud.unbindCloudLicense(baseUrl, result.binding.id, result.refreshToken)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : 'Cloud unbind failed'
  }
}

export type PairingDeps = { instance: InstanceRepo; licensingCloud: LicensingCloudGateway }

export interface InitiatePairingParams {
  baseUrl: string
  instanceUrl: string
  runtime: RuntimeInfo
}

// Starts a pairing handshake with the cloud. The cloud gateway may throw
// (network/invalid response) — those propagate to the handler unchanged.
export async function initiatePairing(deps: PairingDeps, params: InitiatePairingParams): Promise<PairingResponse> {
  const instance = await buildCloudInstanceInfo(deps, { url: params.instanceUrl, runtime: params.runtime })
  return deps.licensingCloud.createPairing(params.baseUrl, instance)
}

export type PollPairingDeps = {
  instance: InstanceRepo
  licensingCloud: LicensingCloudGateway
  licenseBinding: LicenseBindingRepo
}

export interface PollPairingParams {
  baseUrl: string
  code: string
  currentHost: string
}

export type PollPairingOutcome =
  | { ok: true; status: 'approved'; edition: LicenseEdition; cloudStoreId: string }
  | { ok: true; status: 'pending' | 'denied' | 'expired' }
  | { ok: false; error: AppError }

// A rejected pairing certificate always renders 502 INVALID_CERTIFICATE; the
// rejection code rides along as metadata; a best-effort cloud-unbind failure goes
// only to the server log.
function invalidCertificate(
  certificateReason: CertificateRejectionReason | 'incomplete_response' | 'no_certificate',
  cloudUnbindError: string | null,
): AppError {
  return new AppError(502, 'Invalid certificate', {
    reason: 'INVALID_CERTIFICATE',
    metadata: { certificateReason },
    ...(cloudUnbindError ? { diagnostics: { reason: 'EXTERNAL_ERROR', message: cloudUnbindError } } : {}),
  })
}

// Polls a pairing code. On approval it verifies the returned certificate, and on
// success persists the binding and best-effort confirms with the cloud. If the
// certificate can't be accepted (untrusted key, claim
// mismatch, missing/incomplete fields) it best-effort rolls back the orphaned
// cloud binding and reports the rejection — ZPan stores nothing.
export async function pollPairing(deps: PollPairingDeps, params: PollPairingParams): Promise<PollPairingOutcome> {
  const { baseUrl, code } = params
  const result = await deps.licensingCloud.pollPairing(baseUrl, code)

  if (result.status !== 'approved') {
    return { ok: true, status: result.status }
  }

  const instanceId = await deps.instance.getOrCreateInstanceId()
  const verification = result.certificate
    ? verifyCertificateResult(result.certificate, {
        instanceId,
        currentHost: params.currentHost,
        cloudBaseUrl: baseUrl,
      })
    : null

  if (!verification?.ok || !result.refreshToken || !result.binding?.storeId || !result.account) {
    const cloudUnbindError = await rollbackCloudBinding(deps.licensingCloud, baseUrl, result)
    const reason = verification ? (verification.ok ? 'incomplete_response' : verification.reason) : 'no_certificate'
    return { ok: false, error: invalidCertificate(reason, cloudUnbindError) }
  }

  const assertion = verification.assertion
  await deps.licenseBinding.createLicenseBinding({
    cloudBindingId: result.binding.id,
    cloudStoreId: result.binding.storeId,
    instanceId,
    cloudAccountId: result.account.id,
    cloudAccountEmail: result.account.email,
    refreshToken: result.refreshToken,
    cachedCert: result.certificate!,
    cachedExpiresAt: assertion.expiresAt,
    cloudServices: parseCloudServices(result.services),
    lastRefreshAt: Math.floor(Date.now() / 1000),
  })

  // Report back that we verified + stored the certificate, so the cloud pairing
  // page resolves to success instead of claiming it at approval time.
  // Best-effort: the binding is already active locally, so a failed confirm only
  // leaves the cloud page waiting — it does not break licensing here.
  try {
    await deps.licensingCloud.confirmCloudLicense(baseUrl, result.binding.id, result.refreshToken)
  } catch {
    // ignore — binding works regardless; cloud page falls back to its timeout state
  }

  return { ok: true, status: 'approved', edition: assertion.edition, cloudStoreId: result.binding.storeId }
}

export type TriggerRefreshDeps = {
  instance: InstanceRepo
  licensingCloud: LicensingCloudGateway
  licenseBinding: LicenseBindingRepo
}

export interface TriggerRefreshParams {
  baseUrl: string
  instanceUrl: string
  runtime: RuntimeInfo
}

// Manual (admin-triggered) refresh: runs the cloud refresh cycle and returns the
// resulting last-refresh timestamp. performRefresh
// owns the network/cert handling and never throws for the unbound case, so this
// always resolves.
export async function triggerRefresh(
  deps: TriggerRefreshDeps,
  params: TriggerRefreshParams,
): Promise<{ lastRefreshAt: number | null }> {
  const current = await deps.licenseBinding.loadLicenseState()
  if (current.refreshToken && (await claimRefresh(deps.licenseBinding, current.id, MANUAL_REFRESH_WINDOW_SEC))) {
    const instance = await buildCloudInstanceInfo(deps, { url: params.instanceUrl, runtime: params.runtime })
    logRefreshOutcome(await performRefresh(deps, params.baseUrl, instance))
  }

  const state = await deps.licenseBinding.loadLicenseState()

  return { lastRefreshAt: state.lastRefreshAt }
}

// ─── Worker Preview hosts ────────────────────────────────────────────────────
//
// Worker Previews share one staging database and so one license binding. Staging
// Cloud signs that binding a certificate listing the preview hosts it has seen
// recently, and it sees a host only when that preview reports itself on a refresh
// (zpan-cloud docs/license-preview-hosts.md). Previews run no cron, so a preview
// refreshes the certificate itself when it does not list the preview's host or
// has expired.

const PREVIEW_REFRESH_INTERVAL_SEC = 60

// True when the certificate is valid for this instance in every claim except that
// it does not list `currentHost` or has expired, and the key that signed it may
// authorize that host.
export function certificateNeedsPreviewRefresh(cert: string, options: VerifyCertificateOptions): boolean {
  const host = normalizeHost(options.currentHost)
  if (!host) return false
  for (const key of getTrustedLicenseKeys()) {
    const outcome = tryVerify(cert, key, { instanceId: options.instanceId, cloudBaseUrl: options.cloudBaseUrl })
    const refreshable = outcome.ok ? !outcome.assertion.authorizedHosts.includes(host) : outcome.reason === 'expired'
    if (outcome.ok && !refreshable) return false
    if (refreshable && licenseKeyAllowsHost(key, host)) return true
  }
  return false
}

export interface ReportPreviewHostParams extends TriggerRefreshParams {
  currentHost: string
}

// Refreshes the certificate, reporting this preview's origin, when the stored
// certificate does not list the preview's host or has expired. At most one such
// refresh runs per minute across every preview sharing the binding, and a refresh
// that just ran (from any path) also holds the claim. Returns whether a refresh
// ran and succeeded.
export async function reportPreviewHost(deps: TriggerRefreshDeps, params: ReportPreviewHostParams): Promise<boolean> {
  const state = await deps.licenseBinding.loadLicenseState()
  if (!state.refreshToken || !state.cachedCert || !state.instanceId) return false
  const needsRefresh = certificateNeedsPreviewRefresh(state.cachedCert, {
    instanceId: state.instanceId,
    currentHost: params.currentHost,
    cloudBaseUrl: params.baseUrl,
  })
  if (!needsRefresh) return false
  if (!(await claimRefresh(deps.licenseBinding, state.id, PREVIEW_REFRESH_INTERVAL_SEC))) return false

  const instance = await buildCloudInstanceInfo(deps, { url: params.instanceUrl, runtime: params.runtime })
  const outcome = await performRefresh(deps, params.baseUrl, instance)
  logRefreshOutcome(outcome)
  return outcome.status === 'ok'
}

export type UnbindLicenseDeps = {
  licensingCloud: LicensingCloudGateway
  licenseBinding: LicenseBindingRepo
}

export interface UnbindLicenseParams {
  baseUrl: string
}

// Disconnects the license: best-effort releases the cloud binding (capturing any
// failure for diagnostics), then always clears the local binding. Clearing
// locally regardless keeps ZPan unbound even if the cloud
// call fails.
export async function unbindLicense(
  deps: UnbindLicenseDeps,
  params: UnbindLicenseParams,
): Promise<{ ok: true } | { ok: false; error: AppError }> {
  const state = await deps.licenseBinding.loadLicenseState()
  let cloudUnbindError: string | null = null

  if (state.refreshToken) {
    try {
      await deps.licensingCloud.unbindCloudLicense(params.baseUrl, state.cloudBindingId, state.refreshToken)
    } catch (error) {
      cloudUnbindError = error instanceof Error ? error.message : 'Cloud unbind failed'
    }
  }

  // The local binding is always cleared — the resource is gone regardless of
  // whether the cloud could be notified.
  await deps.licenseBinding.clearLicenseBinding()

  // A best-effort cloud unbind that failed is still a partial failure: surface it
  // as a 502 (local binding gone, cloud left dangling) rather than swallowing it.
  if (cloudUnbindError) {
    return {
      ok: false,
      error: new AppError(502, 'License unbound locally, but cloud unbind failed', {
        reason: 'CLOUD_UNBIND_FAILED',
        diagnostics: { reason: 'EXTERNAL_ERROR', message: cloudUnbindError },
      }),
    }
  }

  return { ok: true }
}
