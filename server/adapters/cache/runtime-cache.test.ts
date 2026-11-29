import { describe, expect, it, vi } from 'vitest'
import { cacheInvalidatedAt, runWithCacheEvents } from '../../cache/context'
import type { CachePolicy, DistributedCacheBackend } from '../../usecases/ports'
import { createRuntimeCache, resolveCacheMode } from './runtime-cache'

const stringPolicy: CachePolicy<string | null> = {
  namespace: 'test',
  version: 2,
  ttlMs: 1_000,
  negativeTtlMs: 100,
  maxEntries: 2,
  validate(value): value is string | null {
    return typeof value === 'string' || value === null
  },
}

function fakeBackend() {
  const values = new Map<string, string>()
  const backend: DistributedCacheBackend = {
    get: vi.fn(async (key) => values.get(key) ?? null),
    put: vi.fn(async (key, value) => {
      values.set(key, value)
    }),
    delete: vi.fn(async (key) => {
      values.delete(key)
    }),
  }
  return { backend, values }
}

describe('runtime cache', () => {
  it('bypasses every tier when disabled', async () => {
    const loader = vi.fn(async () => 'source')
    const cache = createRuntimeCache({ mode: 'off' })

    expect(await cache.getOrLoad(stringPolicy, 'a', loader)).toMatchObject({ value: 'source', tier: 'bypass' })
    expect(await cache.getOrLoad(stringPolicy, 'a', loader)).toMatchObject({ value: 'source', tier: 'bypass' })
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it('serves fresh values from memory and reloads expired values', async () => {
    let now = 1_000
    const loader = vi.fn(async () => `value-${loader.mock.calls.length}`)
    const cache = createRuntimeCache({ mode: 'memory', now: () => now })

    expect((await cache.getOrLoad(stringPolicy, 'a', loader)).tier).toBe('source')
    expect(await cache.getOrLoad(stringPolicy, 'a', loader)).toMatchObject({ value: 'value-1', tier: 'memory' })
    now = 2_001
    expect(await cache.getOrLoad(stringPolicy, 'a', loader)).toMatchObject({ value: 'value-2', tier: 'source' })
  })

  it('reads an existing value without loading a missing value', async () => {
    const cache = createRuntimeCache({ mode: 'memory' })

    expect(await cache.get(stringPolicy, 'missing')).toBeUndefined()
    await cache.replace(stringPolicy, 'present', 'value')
    expect(await cache.get(stringPolicy, 'present')).toMatchObject({ value: 'value', tier: 'memory' })
  })

  it('does not reuse a request-bound loader that remains pending', async () => {
    const loader = vi
      .fn()
      .mockImplementationOnce(() => new Promise<string>(() => undefined))
      .mockResolvedValue('recovered')
    const cache = createRuntimeCache({ mode: 'memory' })

    void cache.getOrLoad(stringPolicy, 'a', loader)
    const recovered = cache.getOrLoad(stringPolicy, 'a', loader)

    expect(loader).toHaveBeenCalledTimes(2)
    await expect(recovered).resolves.toMatchObject({ value: 'recovered', tier: 'source' })
  })

  it('uses the shorter negative-cache TTL', async () => {
    let now = 1_000
    const loader = vi.fn(async () => null)
    const cache = createRuntimeCache({ mode: 'memory', now: () => now })

    await cache.getOrLoad(stringPolicy, 'missing', loader)
    now = 1_099
    expect((await cache.getOrLoad(stringPolicy, 'missing', loader)).tier).toBe('memory')
    now = 1_101
    expect((await cache.getOrLoad(stringPolicy, 'missing', loader)).tier).toBe('source')
  })

  it('evicts the least recently used entry at the policy capacity', async () => {
    const cache = createRuntimeCache({ mode: 'memory' })
    await cache.replace(stringPolicy, 'a', 'a')
    await cache.replace(stringPolicy, 'b', 'b')
    await cache.getOrLoad(stringPolicy, 'a', async () => 'unexpected')
    await cache.replace(stringPolicy, 'c', 'c')

    expect((await cache.getOrLoad(stringPolicy, 'a', async () => 'unexpected')).tier).toBe('memory')
    expect((await cache.getOrLoad(stringPolicy, 'b', async () => 'reloaded')).tier).toBe('source')
  })

  it('reads through distributed cache and populates memory', async () => {
    let now = 1_000
    const { backend, values } = fakeBackend()
    values.set('zpan:v2:test:a', JSON.stringify({ freshUntil: 1_500, value: 'kv' }))
    const cache = createRuntimeCache({ mode: 'distributed', distributed: backend, now: () => now })
    const loader = vi.fn(async () => 'source')

    expect(await cache.getOrLoad(stringPolicy, 'a', loader)).toMatchObject({ value: 'kv', tier: 'distributed' })
    now = 1_100
    expect((await cache.getOrLoad(stringPolicy, 'a', loader)).tier).toBe('memory')
    expect(loader).not.toHaveBeenCalled()
  })

  it('keeps memory-only policies out of the distributed backend', async () => {
    const { backend } = fakeBackend()
    const cache = createRuntimeCache({ mode: 'distributed', distributed: backend })
    const memoryOnlyPolicy = { ...stringPolicy, namespace: 'sensitive', distributed: false }

    expect(await cache.getOrLoad(memoryOnlyPolicy, 'a', async () => 'source')).toMatchObject({
      value: 'source',
      tier: 'source',
    })
    expect(await cache.getOrLoad(memoryOnlyPolicy, 'a', async () => 'unexpected')).toMatchObject({
      value: 'source',
      tier: 'memory',
    })
    await cache.replace(memoryOnlyPolicy, 'b', 'replacement')
    await cache.invalidate(memoryOnlyPolicy, 'a')

    expect(backend.get).not.toHaveBeenCalled()
    expect(backend.put).not.toHaveBeenCalled()
    expect(backend.delete).not.toHaveBeenCalled()
  })

  it('rejects expired or invalid distributed envelopes and refreshes them from source', async () => {
    const { backend, values } = fakeBackend()
    values.set('zpan:v2:test:expired', JSON.stringify({ freshUntil: 999, value: 'old' }))
    values.set('zpan:v2:test:invalid', JSON.stringify({ freshUntil: 2_000, value: 123 }))
    const cache = createRuntimeCache({ mode: 'distributed', distributed: backend, now: () => 1_000 })

    expect(await cache.getOrLoad(stringPolicy, 'expired', async () => 'fresh')).toMatchObject({
      value: 'fresh',
      tier: 'source',
    })
    expect(await cache.getOrLoad(stringPolicy, 'invalid', async () => 'valid')).toMatchObject({
      value: 'valid',
      tier: 'source',
    })
  })

  it('falls back to source when distributed reads fail', async () => {
    const backend: DistributedCacheBackend = {
      get: vi.fn(async () => {
        throw new Error('unavailable')
      }),
      put: vi.fn(async () => {
        throw new Error('unavailable')
      }),
      delete: vi.fn(async () => {
        throw new Error('unavailable')
      }),
    }
    const cache = createRuntimeCache({ mode: 'distributed', distributed: backend })

    expect(await cache.getOrLoad(stringPolicy, 'a', async () => 'source')).toMatchObject({
      value: 'source',
      tier: 'source',
    })
    await expect(cache.invalidate(stringPolicy, 'a')).resolves.toBeUndefined()
  })

  it('replace updates both tiers and invalidate removes both tiers', async () => {
    const { backend, values } = fakeBackend()
    const cache = createRuntimeCache({ mode: 'distributed', distributed: backend })

    await cache.replace(stringPolicy, 'a', 'new')
    expect((await cache.getOrLoad(stringPolicy, 'a', async () => 'source')).value).toBe('new')
    expect(values.has('zpan:v2:test:a')).toBe(true)

    await cache.invalidate(stringPolicy, 'a')
    expect(values.has('zpan:v2:test:a')).toBe(false)
    expect(await cache.getOrLoad(stringPolicy, 'a', async () => 'source')).toMatchObject({
      value: 'source',
      tier: 'source',
    })
  })
})

describe('runtime cache notBefore', () => {
  it('skips memory and distributed copies stored before notBefore and writes the reload through', async () => {
    let now = 1_000
    const { backend, values } = fakeBackend()
    const cache = createRuntimeCache({ mode: 'distributed', distributed: backend, now: () => now })
    const other = createRuntimeCache({ mode: 'distributed', distributed: backend, now: () => now })
    await cache.getOrLoad(stringPolicy, 'a', async () => 'old')
    expect((await other.getOrLoad(stringPolicy, 'a', async () => 'unused')).tier).toBe('distributed')

    now = 1_100
    expect(await other.getOrLoad(stringPolicy, 'a', async () => 'new', { notBefore: 1_050 })).toMatchObject({
      value: 'new',
      tier: 'source',
    })
    expect(JSON.parse(values.get('zpan:v2:test:a') ?? '{}')).toMatchObject({ value: 'new', storedAt: 1_100 })
    now = 1_200
    expect(await cache.getOrLoad(stringPolicy, 'a', async () => 'unused', { notBefore: 1_050 })).toMatchObject({
      value: 'new',
      tier: 'distributed',
    })
    expect(await cache.getOrLoad(stringPolicy, 'a', async () => 'unused', { notBefore: 1_050 })).toMatchObject({
      value: 'new',
      tier: 'memory',
    })
  })

  it('dates a loaded value from when its load started', async () => {
    let now = 1_000
    const cache = createRuntimeCache({ mode: 'memory', now: () => now })
    await cache.getOrLoad(stringPolicy, 'a', async () => {
      now = 1_100
      return 'read-before-the-write'
    })

    expect((await cache.getOrLoad(stringPolicy, 'a', async () => 'after', { notBefore: 1_050 })).value).toBe('after')
  })

  it('treats a distributed envelope without a store time as older than any notBefore', async () => {
    const { backend, values } = fakeBackend()
    values.set('zpan:v2:test:a', JSON.stringify({ freshUntil: 2_000, value: 'legacy' }))
    const cache = createRuntimeCache({ mode: 'distributed', distributed: backend, now: () => 1_000 })

    expect((await cache.getOrLoad(stringPolicy, 'a', async () => 'fresh', { notBefore: 500 })).value).toBe('fresh')
  })

  it('records when the current request invalidated a namespace', async () => {
    const cache = createRuntimeCache({ mode: 'memory', now: () => 1_234 })
    const off = createRuntimeCache({ mode: 'off' })

    await runWithCacheEvents(async () => {
      expect(cacheInvalidatedAt('test')).toBeUndefined()
      await off.invalidate(stringPolicy, 'a')
      expect(cacheInvalidatedAt('test')).toBeUndefined()
      await cache.invalidate(stringPolicy, 'a')
      expect(cacheInvalidatedAt('test')).toBe(1_234)
    })
  })
})

describe('resolveCacheMode', () => {
  it('uses the runtime-appropriate default', () => {
    expect(resolveCacheMode(undefined, false)).toBe('memory')
    expect(resolveCacheMode(undefined, true)).toBe('distributed')
  })

  it('validates explicit values and distributed availability', () => {
    expect(resolveCacheMode('off', false)).toBe('off')
    expect(resolveCacheMode('memory', true)).toBe('memory')
    expect(() => resolveCacheMode('invalid', false)).toThrow('Invalid ZPAN_CACHE_MODE')
    expect(() => resolveCacheMode('distributed', false)).toThrow('requires a distributed cache binding')
    expect(() => createRuntimeCache({ mode: 'distributed' })).toThrow('requires a backend')
  })
})
