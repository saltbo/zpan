import { recordCacheEvent, recordCacheInvalidation } from '../../cache/context'
import type {
  CacheLoadOptions,
  CacheMode,
  CachePolicy,
  CacheResult,
  CacheService,
  CacheTier,
  DistributedCacheBackend,
} from '../../usecases/ports/cache'

// storedAt is when the loader that produced the value started, so a value read
// from the source before a write never counts as stored after it.
interface CacheEnvelope {
  freshUntil: number
  storedAt?: number
  value: unknown
}

interface MemoryEntry {
  freshUntil: number
  storedAt: number
  value: unknown
}

function storedSince(storedAt: number | undefined, notBefore: number | undefined): boolean {
  return notBefore === undefined || (storedAt !== undefined && storedAt > notBefore)
}

const KV_CACHE_TTL_SECONDS = 60
const KV_EXPIRATION_TTL_SECONDS = 600

export interface RuntimeCacheOptions {
  mode: CacheMode
  distributed?: DistributedCacheBackend
  now?: () => number
}

export function resolveCacheMode(value: string | undefined, distributedAvailable: boolean): CacheMode {
  const mode = value?.trim() || (distributedAvailable ? 'distributed' : 'memory')
  if (mode !== 'off' && mode !== 'memory' && mode !== 'distributed') {
    throw new Error(`Invalid ZPAN_CACHE_MODE: ${mode}`)
  }
  if (mode === 'distributed' && !distributedAvailable) {
    throw new Error('ZPAN_CACHE_MODE=distributed requires a distributed cache binding')
  }
  return mode
}

export function createRuntimeCache(options: RuntimeCacheOptions): CacheService {
  if (options.mode === 'distributed' && !options.distributed) {
    throw new Error('Distributed cache mode requires a backend')
  }

  const stores = new Map<string, Map<string, MemoryEntry>>()
  const now = options.now ?? Date.now

  function memoryStore(namespace: string): Map<string, MemoryEntry> {
    let store = stores.get(namespace)
    if (!store) {
      store = new Map()
      stores.set(namespace, store)
    }
    return store
  }

  function memoryGet<T>(policy: CachePolicy<T>, key: string, notBefore?: number): T | undefined {
    const store = memoryStore(policy.namespace)
    const entry = store.get(key)
    if (!entry) return undefined
    if (entry.freshUntil <= now() || !storedSince(entry.storedAt, notBefore) || !policy.validate(entry.value)) {
      store.delete(key)
      return undefined
    }
    store.delete(key)
    store.set(key, entry)
    return entry.value
  }

  function ttlFor<T>(policy: CachePolicy<T>, value: T): number {
    return value === null ? (policy.negativeTtlMs ?? policy.ttlMs) : policy.ttlMs
  }

  function memoryPut<T>(policy: CachePolicy<T>, key: string, value: T, freshUntil: number, storedAt: number) {
    const store = memoryStore(policy.namespace)
    store.delete(key)
    store.set(key, { freshUntil, storedAt, value })
    while (store.size > policy.maxEntries) {
      const oldest = store.keys().next().value
      if (oldest === undefined) break
      store.delete(oldest)
    }
  }

  function cacheKey<T>(policy: CachePolicy<T>, key: string): string {
    return `zpan:v${policy.version}:${policy.namespace}:${key}`
  }

  function usesDistributed<T>(policy: CachePolicy<T>): boolean {
    return options.mode === 'distributed' && policy.distributed !== false
  }

  async function distributedGet<T>(policy: CachePolicy<T>, key: string, notBefore?: number): Promise<T | undefined> {
    if (!options.distributed) return undefined
    try {
      const raw = await options.distributed.get(cacheKey(policy, key), KV_CACHE_TTL_SECONDS)
      if (!raw) return undefined
      const envelope = JSON.parse(raw) as CacheEnvelope
      if (
        typeof envelope !== 'object' ||
        envelope === null ||
        typeof envelope.freshUntil !== 'number' ||
        envelope.freshUntil <= now() ||
        !storedSince(envelope.storedAt, notBefore) ||
        !policy.validate(envelope.value)
      ) {
        return undefined
      }
      memoryPut(policy, key, envelope.value, envelope.freshUntil, envelope.storedAt ?? 0)
      return envelope.value
    } catch (error) {
      console.error(
        JSON.stringify({
          message: 'cache.distributed.get.error',
          namespace: policy.namespace,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
      return undefined
    }
  }

  async function distributedPut<T>(
    policy: CachePolicy<T>,
    key: string,
    value: T,
    freshUntil: number,
    storedAt: number,
  ): Promise<void> {
    if (!options.distributed) return
    const envelope: CacheEnvelope = { freshUntil, storedAt, value }
    try {
      await options.distributed.put(cacheKey(policy, key), JSON.stringify(envelope), KV_EXPIRATION_TTL_SECONDS)
    } catch (error) {
      console.error(
        JSON.stringify({
          message: 'cache.distributed.put.error',
          namespace: policy.namespace,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
    }
  }

  function observed<T>(namespace: string, tier: CacheTier, startedAt: number, value: T): CacheResult<T> {
    recordCacheEvent({ namespace, tier, durationMs: performance.now() - startedAt })
    return { value, tier }
  }

  return {
    mode: options.mode,

    async get<T>(policy: CachePolicy<T>, key: string): Promise<CacheResult<T> | undefined> {
      if (options.mode === 'off') return undefined
      const startedAt = performance.now()
      const inMemory = memoryGet(policy, key)
      if (inMemory !== undefined) return observed(policy.namespace, 'memory', startedAt, inMemory)
      if (!usesDistributed(policy)) return undefined
      const distributed = await distributedGet(policy, key)
      return distributed === undefined ? undefined : observed(policy.namespace, 'distributed', startedAt, distributed)
    },

    async getOrLoad<T>(
      policy: CachePolicy<T>,
      key: string,
      loader: () => Promise<T>,
      loadOptions: CacheLoadOptions = {},
    ): Promise<CacheResult<T>> {
      const startedAt = performance.now()
      if (options.mode === 'off') return observed(policy.namespace, 'bypass', startedAt, await loader())
      const { notBefore } = loadOptions

      const inMemory = memoryGet(policy, key, notBefore)
      if (inMemory !== undefined) return observed(policy.namespace, 'memory', startedAt, inMemory)

      if (usesDistributed(policy)) {
        const distributed = await distributedGet(policy, key, notBefore)
        if (distributed !== undefined) return observed(policy.namespace, 'distributed', startedAt, distributed)
      }

      // Loaders may perform request-bound I/O. Do not share their pending
      // promises across Worker requests; only the resolved value is cacheable.
      const storedAt = now()
      const value = await loader()
      const freshUntil = now() + ttlFor(policy, value)
      memoryPut(policy, key, value, freshUntil, storedAt)
      if (usesDistributed(policy)) await distributedPut(policy, key, value, freshUntil, storedAt)
      return observed(policy.namespace, 'source', startedAt, value)
    },

    async replace<T>(policy: CachePolicy<T>, key: string, value: T): Promise<void> {
      if (options.mode === 'off') return
      const storedAt = now()
      const freshUntil = storedAt + ttlFor(policy, value)
      memoryPut(policy, key, value, freshUntil, storedAt)
      if (usesDistributed(policy)) await distributedPut(policy, key, value, freshUntil, storedAt)
    },

    async invalidate<T>(policy: CachePolicy<T>, key: string): Promise<void> {
      memoryStore(policy.namespace).delete(key)
      if (options.mode !== 'off') recordCacheInvalidation(policy.namespace, now())
      if (!usesDistributed(policy) || !options.distributed) return
      try {
        await options.distributed.delete(cacheKey(policy, key))
      } catch (error) {
        console.error(
          JSON.stringify({
            message: 'cache.distributed.delete.error',
            namespace: policy.namespace,
            error: error instanceof Error ? error.message : String(error),
          }),
        )
      }
    },
  }
}
