import { describe, expect, it } from 'vitest'
import type { BindingState, CloudService } from '../../shared/types'
import { effectiveFeatures, hasFeature, hasSiteStoreService, parseCloudServices } from './licensing'

const SITE_STORE: CloudService[] = [{ key: 'site_store', limits: { 'site_store.sites': 1 } }]

describe('hasFeature', () => {
  it('returns false when state is null', () => {
    expect(hasFeature('white_label', null)).toBe(false)
  })

  it('returns false when state is unbound', () => {
    const state: BindingState = { bound: false }
    expect(hasFeature('white_label', state)).toBe(false)
  })

  it('returns false when binding is present but inactive', () => {
    const state: BindingState = { bound: true, active: false, edition: 'pro', services: SITE_STORE }
    expect(hasFeature('white_label', state)).toBe(false)
    expect(hasFeature('quota_store', state)).toBe(false)
  })

  it('grants the Pro gates, including site announcements, but not the store, to Pro without the service', () => {
    const state: BindingState = { bound: true, active: true, edition: 'pro' }
    expect(hasFeature('white_label', state)).toBe(true)
    expect(hasFeature('teams_unlimited', state)).toBe(true)
    expect(hasFeature('storages_unlimited', state)).toBe(true)
    expect(hasFeature('analytics', state)).toBe(true)
    expect(hasFeature('site_announcements', state)).toBe(true)
    expect(hasFeature('quota_store', state)).toBe(false)
  })

  it('grants the quota store to Pro with the site_store service [spec: quota-store/requires-site-store-service]', () => {
    const state: BindingState = { bound: true, active: true, edition: 'pro', services: SITE_STORE }
    expect(hasFeature('quota_store', state)).toBe(true)
    expect(hasFeature('white_label', state)).toBe(true)
  })

  it('does not grant the store without a Pro license, whatever the services say', () => {
    expect(hasFeature('quota_store', { bound: true, active: true, services: SITE_STORE })).toBe(false)
    expect(hasFeature('quota_store', { bound: false, services: SITE_STORE })).toBe(false)
  })
})

describe('effectiveFeatures', () => {
  it('treats the retired business edition exactly as pro', () => {
    expect(effectiveFeatures('business')).toEqual(effectiveFeatures('pro'))
    expect(effectiveFeatures('business')).not.toContain('quota_store')
    expect(effectiveFeatures('business', SITE_STORE)).toContain('quota_store')
  })

  it('grants nothing without an edition', () => {
    expect(effectiveFeatures(undefined, SITE_STORE)).toEqual([])
  })
})

describe('hasSiteStoreService', () => {
  it('needs site_store.sites of at least 1', () => {
    expect(hasSiteStoreService(SITE_STORE)).toBe(true)
    expect(hasSiteStoreService([{ key: 'site_store', limits: { 'site_store.sites': 0 } }])).toBe(false)
    expect(hasSiteStoreService([{ key: 'site_store', limits: {} }])).toBe(false)
    expect(hasSiteStoreService([{ key: 'other', limits: { 'site_store.sites': 5 } }])).toBe(false)
    expect(hasSiteStoreService(undefined)).toBe(false)
  })
})

describe('parseCloudServices', () => {
  it('keeps well-formed services', () => {
    expect(parseCloudServices([{ key: 'site_store', limits: { 'site_store.sites': 2 } }])).toEqual([
      { key: 'site_store', limits: { 'site_store.sites': 2 } },
    ])
  })

  it('treats a missing or malformed field as no services', () => {
    expect(parseCloudServices(undefined)).toEqual([])
    expect(parseCloudServices('site_store')).toEqual([])
    expect(parseCloudServices([null, 3, { limits: {} }, { key: '' }])).toEqual([])
  })

  it('drops non-numeric limits and defaults absent limits', () => {
    expect(parseCloudServices([{ key: 'a', limits: { x: 1, y: 'no', z: Number.NaN } }, { key: 'b' }])).toEqual([
      { key: 'a', limits: { x: 1 } },
      { key: 'b', limits: {} },
    ])
  })
})
