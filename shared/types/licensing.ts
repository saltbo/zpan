import type { LicenseFeature } from '../feature-registry'

export type { LicenseFeature, ProFeature } from '../feature-registry'

export type LicenseEdition = 'pro'

// A cloud service the bound account subscribes to, as reported by the license
// refresh. Services are not editions: they are priced and entitled separately.
export interface CloudService {
  key: string
  limits: Record<string, number>
}

export interface LicenseAssertion {
  type: 'zpan.license'
  issuer: string
  subject: string
  accountId: string
  instanceId: string
  // Certificates issued before the Business edition was retired may still say
  // 'business'; verification maps it to 'pro', so consumers only see 'pro'.
  edition: LicenseEdition
  licenseId?: string
  authorizedHosts: string[]
  licenseValidUntil: number
  issuedAt: number
  notBefore: number
  expiresAt: number
}

export interface BindingState {
  bound: boolean
  active?: boolean
  account_email?: string
  edition?: LicenseEdition
  features?: LicenseFeature[]
  services?: CloudService[]
  license_id?: string
  license_valid_until?: number
  certificate_expires_at?: number
  last_refresh_at?: number
  last_refresh_error?: string
  cloud_dashboard_url?: string
}

export interface LicenseEntitlements {
  bound: boolean
  active: boolean
  edition: LicenseEdition | null
  features: LicenseFeature[]
  services: CloudService[]
  cloud_dashboard_url?: string
}
