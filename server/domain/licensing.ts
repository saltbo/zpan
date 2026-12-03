import { SITE_STORE_SERVICE_KEY, SITE_STORE_SITES_LIMIT } from '@shared/constants'
import { PRO_GATE_KEYS } from '@shared/feature-registry'
import type { BindingState, CloudService, LicenseFeature } from '@shared/types'

// Features that Pro does not include by itself: they need a cloud service the
// account subscribes to. The feature key stays the gate the code checks.
const SERVICE_FEATURES: Record<string, (services: readonly CloudService[]) => boolean> = {
  quota_store: hasSiteStoreService,
}

export function hasSiteStoreService(services: readonly CloudService[] | undefined): boolean {
  const limit = services?.find((service) => service.key === SITE_STORE_SERVICE_KEY)?.limits[SITE_STORE_SITES_LIMIT]
  return typeof limit === 'number' && limit >= 1
}

// 'business' is a retired edition: certificates issued before it was retired map
// to Pro.
export function effectiveFeatures(
  edition: BindingState['edition'] | 'business',
  services: readonly CloudService[] = [],
): LicenseFeature[] {
  if (edition !== 'pro' && edition !== 'business') return []
  return PRO_GATE_KEYS.filter((feature) => !(feature in SERVICE_FEATURES) || SERVICE_FEATURES[feature](services))
}

export function hasFeature(feature: LicenseFeature, state: BindingState | null): boolean {
  return Boolean(
    feature && state?.bound && state.active && effectiveFeatures(state.edition, state.services).includes(feature),
  )
}

// The cloud's `services` field, read defensively: a missing field (older cloud)
// or a malformed entry means no service rather than a failed refresh.
export function parseCloudServices(value: unknown): CloudService[] {
  if (!Array.isArray(value)) return []
  const services: CloudService[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const { key, limits } = item as { key?: unknown; limits?: unknown }
    if (typeof key !== 'string' || !key) continue
    const parsed: Record<string, number> = {}
    if (limits && typeof limits === 'object') {
      for (const [name, n] of Object.entries(limits)) {
        if (typeof n === 'number' && Number.isFinite(n)) parsed[name] = n
      }
    }
    services.push({ key, limits: parsed })
  }
  return services
}
