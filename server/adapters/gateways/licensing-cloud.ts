import { hc } from 'hono/client'
import type { z } from 'zod'
import { type AppType, type CloudClient, createCloudClient } from 'zpan-cloud-sdk'
import {
  type CloudInstanceInfo,
  CloudInvalidResponseError,
  CloudNetworkError,
  CloudUnboundError,
  type EntitlementRefreshResponse,
  type LicensingCloudGateway,
  type PairingPollResponse,
  type PairingResponse,
} from '../../usecases/ports'

const CLOUD_REQUEST_TIMEOUT_MS = 10_000
const JSON_HEADERS = { 'content-type': 'application/json' }

function cloudApiBaseUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/$/, '')}/api`
}

export function createBoundCloudClient(baseUrl: string, refreshToken: string): CloudClient {
  return createCloudClient({ baseUrl: cloudApiBaseUrl(baseUrl), token: refreshToken, headers: JSON_HEADERS })
}

// A bound client for the Cloud avatar service. Avatar uploads stream raw image
// bytes with an image `Content-Type`, so this client must NOT carry JSON_HEADERS.
// It is also built with `hc` directly (not `createCloudClient`) so the bearer
// token stays a PLAIN-OBJECT header: the SDK's `uploadAvatar` sets a per-request
// `Content-Type`, and hono's `hc` drops a client-level `Headers` instance when it
// merges per-request headers (its `deepMerge` spreads a `Headers` instance to
// `{}`), which would strip Authorization. A plain object survives the merge, so
// both the bearer token and the image content-type reach Cloud.
export function createAvatarUploadClient(baseUrl: string, refreshToken: string): CloudClient {
  return hc<AppType>(cloudApiBaseUrl(baseUrl), {
    init: { headers: { authorization: `Bearer ${refreshToken}` } },
  })
}

function createAnonymousCloudClient(baseUrl: string): CloudClient {
  return createCloudClient({ baseUrl: cloudApiBaseUrl(baseUrl), headers: JSON_HEADERS })
}

async function cloudResponse<
  T extends { ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> },
>(response: Promise<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      response,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('cloud_request_timeout')), CLOUD_REQUEST_TIMEOUT_MS)
      }),
    ])
  } catch (err) {
    throw new CloudNetworkError(err)
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

export async function unwrapCloudResponse<T, U = T>(
  response: {
    status: number
    ok: boolean
    json(): Promise<T>
  },
  responseSchema?: z.ZodType<U>,
): Promise<U> {
  if (response.status === 204) return null as U
  const data = await response.json().catch(() => null)
  if (!response.ok) throw new Error(cloudErrorCode(data) ?? `cloud_request_failed_${response.status}`)
  const payload = data && typeof data === 'object' && 'data' in data ? data.data : data
  if (!responseSchema) return payload as U
  const parsed = responseSchema.safeParse(payload)
  if (!parsed.success) throw new Error('invalid_cloud_response')
  return parsed.data
}

export async function requestCloudJson<T, U = T>(
  response: Promise<{
    status: number
    ok: boolean
    json(): Promise<T>
    text(): Promise<string>
  }>,
  responseSchema?: z.ZodType<U>,
): Promise<U> {
  return unwrapCloudResponse(await cloudResponse(response), responseSchema)
}

export async function createPairing(baseUrl: string, instance: CloudInstanceInfo): Promise<PairingResponse> {
  const res = await cloudResponse(
    createAnonymousCloudClient(baseUrl).pairings.$post({
      json: { instance },
    }),
  )

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`Cloud pairing failed: ${res.status} ${text}`)
  }

  return unwrapCloudData<PairingResponse>(await res.json())
}

export async function pollPairing(baseUrl: string, code: string): Promise<PairingPollResponse> {
  const res = await cloudResponse(createAnonymousCloudClient(baseUrl).pairings[':code'].$get({ param: { code } }))

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`Cloud poll failed: ${res.status} ${text}`)
  }

  return unwrapCloudData<PairingPollResponse>(await res.json())
}

// Only an explicit unbind response is authoritative.
// Throws CloudNetworkError on network failure.
export async function refreshEntitlement(
  baseUrl: string,
  refreshToken: string,
  instance?: CloudInstanceInfo,
  cachedCert?: string | null,
): Promise<EntitlementRefreshResponse> {
  // The certificate and token change together on a successful local commit.
  // Across a timeout or restart the same pair reproduces the same retry key.
  const headers: Record<string, string> = { ...JSON_HEADERS }
  if (cachedCert) {
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(JSON.stringify([refreshToken, cachedCert])),
    )
    headers['Idempotency-Key'] = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(
      '',
    )
  }
  const client = createCloudClient({ baseUrl: cloudApiBaseUrl(baseUrl), token: refreshToken, headers })
  const res = await cloudResponse(
    instance ? client.entitlements.$post({ json: { instance } }) : client.entitlements.$post({ json: undefined }),
  )

  if ((res.status as number) === 401) {
    const body = (await res.json().catch(() => null)) as { error?: { code?: string } } | null
    if (body?.error?.code === 'binding_revoked') throw new CloudUnboundError()
    throw new Error('cloud_refresh_unauthorized')
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`Cloud refresh failed: ${res.status} ${text}`)
  }

  const data = unwrapCloudData<EntitlementRefreshResponse>(await res.json())
  if (!data.certificate) throw new CloudInvalidResponseError()
  return data
}

export async function unbindCloudLicense(baseUrl: string, licenseId: string, refreshToken: string): Promise<void> {
  const res = await cloudResponse(
    createBoundCloudClient(baseUrl, refreshToken).licenses[':id'].$delete({ param: { id: licenseId } }),
  )

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`Cloud unbind failed: ${res.status} ${text}`)
  }
}

// Tell the cloud this instance verified + stored the certificate, so the pairing
// page can resolve to success instead of claiming success the moment it approves.
export async function confirmCloudLicense(baseUrl: string, licenseId: string, refreshToken: string): Promise<void> {
  const res = await cloudResponse(
    createBoundCloudClient(baseUrl, refreshToken).licenses[':id'].$patch({
      param: { id: licenseId },
      json: { status: 'confirmed' },
    }),
  )

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`Cloud confirm failed: ${res.status} ${text}`)
  }
}

function unwrapCloudData<T>(data: unknown): T {
  if (data && typeof data === 'object' && 'data' in data) return data.data as T
  return data as T
}

function cloudErrorCode(data: unknown) {
  if (!data || typeof data !== 'object' || !('error' in data)) return null
  const error = data.error
  if (typeof error === 'string') return error
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') return error.code
  return null
}

export function createLicensingCloudGateway(): LicensingCloudGateway {
  return {
    createPairing,
    pollPairing,
    refreshEntitlement,
    unbindCloudLicense,
    confirmCloudLicense,
    createBoundCloudClient,
    createAvatarUploadClient,
    requestCloudJson,
  }
}
