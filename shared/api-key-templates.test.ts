import { describe, expect, it } from 'vitest'
import { canonicalizeApiKeyPermissions, serializeApiKeyPermissions } from './api-key-templates'

describe('api key permissions', () => {
  it('upgrades legacy resource actions and ignores malformed entries', () => {
    const input = {
      ihost: ['upload'],
      objects: ['read', 7, 'read'],
      broken: 'read',
    } as unknown as Parameters<typeof canonicalizeApiKeyPermissions>[0]

    expect(canonicalizeApiKeyPermissions(input)).toEqual({ images: ['upload'], objects: ['read'] })
  })

  it('serializes permissions in a stable order and keeps non-array values as they are', () => {
    const input = {
      objects: ['write', 'read', 'read', 3],
      flag: true,
    } as unknown as Parameters<typeof serializeApiKeyPermissions>[0]

    expect(JSON.parse(serializeApiKeyPermissions(input))).toEqual({ flag: true, objects: ['read', 'write'] })
    expect(Object.keys(JSON.parse(serializeApiKeyPermissions(input)))).toEqual(['flag', 'objects'])
  })
})
