import type { CloudService } from '@shared/types'

export type LicenseBindingStatus = 'active' | 'disconnected' | 'revoked'

export interface LicenseState {
  id: string
  cloudBindingId: string
  cloudStoreId: string | null
  instanceId: string
  cloudAccountId: string
  cloudAccountEmail: string | null
  status: LicenseBindingStatus
  refreshToken: string | null
  cachedCert: string | null
  cachedExpiresAt: number | null
  cloudServices: CloudService[]
  boundAt: number
  disconnectedAt: number | null
  lastRefreshAt: number | null
  lastRefreshError: string | null
}

export interface CreateLicenseBindingInput {
  cloudBindingId: string
  cloudStoreId?: string | null
  instanceId: string
  cloudAccountId: string
  cloudAccountEmail?: string | null
  refreshToken: string
  cachedCert: string
  cachedExpiresAt: number
  cloudServices?: CloudService[]
  lastRefreshAt: number
}

export interface UpdateLicenseBindingInput {
  id: string
  refreshToken: string
  cloudStoreId?: string | null
  cachedCert: string
  cachedExpiresAt: number
  cloudAccountEmail?: string | null
  cloudServices: CloudService[]
  lastRefreshAt: number
}

export interface LicenseBindingRepo {
  loadLicenseState(): Promise<LicenseState>
  loadActiveLicenseBinding(): Promise<LicenseState | null>
  createLicenseBinding(input: CreateLicenseBindingInput): Promise<void>
  updateLicenseBindingAfterRefresh(input: UpdateLicenseBindingInput): Promise<void>
  setLicenseRefreshError(id: string, error: string): Promise<void>
  // Atomically marks the binding as refreshing now when its last refresh is older
  // than `staleBefore` (or absent). Returns whether this caller won the claim.
  claimLicenseRefresh(id: string, now: number, staleBefore: number): Promise<boolean>
  clearLicenseBinding(status?: LicenseBindingStatus): Promise<void>
}

export interface InstanceRepo {
  getOrCreateInstanceId(): Promise<string>
  getInstanceDisplayName(): Promise<string>
}
