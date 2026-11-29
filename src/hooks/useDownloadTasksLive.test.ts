import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDownloadTasksLive } from './useDownloadTasksLive'

const mocks = vi.hoisted(() => ({
  queryClient: { id: 'query-client' },
  apply: vi.fn(),
}))

vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => mocks.queryClient,
}))

vi.mock('@/lib/api', () => ({
  downloadTasksLiveUrl: () => new URL('ws://localhost/api/downloads/progress-socket'),
}))

vi.mock('@/lib/download-task-cache', () => ({
  applyLiveDownloadTasks: mocks.apply,
}))

class WebSocketStub {
  static readonly OPEN = 1
  static instances: WebSocketStub[] = []

  readyState = 0
  readonly listeners = new Map<string, (event: unknown) => void>()
  readonly send = vi.fn()
  readonly close = vi.fn(() => {
    this.readyState = 3
  })

  constructor(readonly url: URL) {
    WebSocketStub.instances.push(this)
  }

  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, listener)
  }

  emit(type: string, event: unknown = {}) {
    if (type === 'open') this.readyState = WebSocketStub.OPEN
    this.listeners.get(type)?.(event)
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  WebSocketStub.instances = []
  mocks.apply.mockReset()
  vi.stubGlobal('WebSocket', WebSocketStub)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('useDownloadTasksLive [spec: download-tasks/live-progress-page]', () => {
  it('applies live progress to the caches and keeps the socket alive', () => {
    const { unmount } = renderHook(() => useDownloadTasksLive())
    const socket = WebSocketStub.instances[0]
    expect(socket?.url.pathname).toBe('/api/downloads/progress-socket')
    socket?.emit('open')

    const tasks = [{ id: 'task-1' }]
    socket?.emit('message', { data: JSON.stringify({ type: 'progress', tasks }) })
    socket?.emit('message', { data: 'pong' })
    socket?.emit('message', { data: 'not json' })
    socket?.emit('message', { data: JSON.stringify({ type: 'other' }) })
    socket?.emit('message', { data: new ArrayBuffer(1) })
    expect(mocks.apply).toHaveBeenCalledExactlyOnceWith(mocks.queryClient, tasks)

    vi.advanceTimersByTime(30_000)
    expect(socket?.send).toHaveBeenCalledWith('ping')

    unmount()
    expect(socket?.close).toHaveBeenCalled()
    socket?.emit('close')
    vi.advanceTimersByTime(10 * 60_000)
    expect(WebSocketStub.instances).toHaveLength(1)
  })

  it('reconnects with backoff when the socket closes or is refused', () => {
    renderHook(() => useDownloadTasksLive())
    WebSocketStub.instances[0]?.emit('close')
    vi.advanceTimersByTime(999)
    expect(WebSocketStub.instances).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(WebSocketStub.instances).toHaveLength(2)

    WebSocketStub.instances[1]?.emit('close')
    vi.advanceTimersByTime(1999)
    expect(WebSocketStub.instances).toHaveLength(2)
    vi.advanceTimersByTime(1)
    expect(WebSocketStub.instances).toHaveLength(3)

    // An open socket resets the backoff.
    WebSocketStub.instances[2]?.emit('open')
    WebSocketStub.instances[2]?.emit('close')
    vi.advanceTimersByTime(1000)
    expect(WebSocketStub.instances).toHaveLength(4)
  })

  it('opens nothing while disabled', () => {
    renderHook(() => useDownloadTasksLive(false))
    expect(WebSocketStub.instances).toHaveLength(0)
  })
})
