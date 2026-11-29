import type { DownloadViewerMessage } from '@shared/schemas'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { downloadTasksLiveUrl } from '@/lib/api'
import { applyLiveDownloadTasks } from '@/lib/download-task-cache'

const PING_INTERVAL_MS = 30_000
const MIN_RETRY_MS = 1000
const MAX_RETRY_MS = 5 * 60_000

// Keeps the workspace's live download progress socket open while mounted and
// applies what it carries to the download task caches (ADR 0025). Deployments
// without the socket refuse it; the page then shows the progress its queries
// fetch, and the socket is retried with backoff.
export function useDownloadTasksLive(enabled = true) {
  const queryClient = useQueryClient()

  useEffect(() => {
    if (!enabled) return
    let socket: WebSocket | null = null
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let pingTimer: ReturnType<typeof setInterval> | undefined
    let failures = 0
    let stopped = false

    function connect() {
      const current = new WebSocket(downloadTasksLiveUrl())
      socket = current
      current.addEventListener('open', () => {
        failures = 0
        pingTimer = setInterval(() => {
          if (current.readyState === WebSocket.OPEN) current.send('ping')
        }, PING_INTERVAL_MS)
      })
      current.addEventListener('message', (event) => {
        if (typeof event.data !== 'string' || event.data === 'pong') return
        let message: DownloadViewerMessage
        try {
          message = JSON.parse(event.data) as DownloadViewerMessage
        } catch {
          return
        }
        if (message.type === 'progress') applyLiveDownloadTasks(queryClient, message.tasks)
      })
      current.addEventListener('close', () => {
        clearInterval(pingTimer)
        if (stopped) return
        const delay = Math.min(MIN_RETRY_MS * 2 ** failures, MAX_RETRY_MS)
        failures += 1
        retryTimer = setTimeout(connect, delay)
      })
    }

    connect()
    return () => {
      stopped = true
      clearTimeout(retryTimer)
      clearInterval(pingTimer)
      socket?.close()
    }
  }, [enabled, queryClient])
}
