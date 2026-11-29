import { AsyncLocalStorage } from 'node:async_hooks'
import type { CacheTier } from '../usecases/ports/cache'

export interface CacheEvent {
  namespace: string
  tier: CacheTier
  durationMs: number
}

interface CacheRequestState {
  events: CacheEvent[]
  invalidatedAt: Map<string, number>
}

const cacheState = new AsyncLocalStorage<CacheRequestState>()

export function runWithCacheEvents<T>(callback: () => T): T {
  return cacheState.run({ events: [], invalidatedAt: new Map() }, callback)
}

export function recordCacheEvent(event: CacheEvent): void {
  cacheState.getStore()?.events.push(event)
}

export function currentCacheEvents(): readonly CacheEvent[] {
  return cacheState.getStore()?.events ?? []
}

export function recordCacheInvalidation(namespace: string, at: number): void {
  cacheState.getStore()?.invalidatedAt.set(namespace, at)
}

/** When the current request last invalidated a namespace, if it did. */
export function cacheInvalidatedAt(namespace: string): number | undefined {
  return cacheState.getStore()?.invalidatedAt.get(namespace)
}

export function cacheServerTiming(): string | null {
  const events = currentCacheEvents()
  if (events.length === 0) return null
  return events
    .map(({ namespace, tier, durationMs }) => `zpan-cache;dur=${durationMs.toFixed(1)};desc="${namespace}:${tier}"`)
    .join(', ')
}

export function cacheLogSummary(): string {
  const events = currentCacheEvents()
  if (events.length === 0) return '-'
  return events.map(({ namespace, tier }) => `${namespace}:${tier}`).join(',')
}
