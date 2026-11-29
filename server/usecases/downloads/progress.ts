// Live download progress (ADR 0025).
//
// A downloader with a socket to the hub reports each task's progress there every
// few seconds. The hub hands the reports to recordDownloadProgress, which
// returns what the task's viewers should see and writes the task record only
// when the record has to change: once a minute, when the phase changes, and,
// where the downloader bills remote-download credits, as soon as the bytes
// pulled owe another unit. Everything in between lives only in the viewers'
// sockets. Without billing the units a checkpoint passes are settled together.

import type { DownloadProgressReport, DownloadTaskLive, DownloadTaskRuntime } from '@shared/schemas'
import type { DownloadTask } from '@shared/types'
import type { Platform } from '../../platform/interface'
import type { DownloadTaskRecord } from '../ports'
import { billingUnits, type DownloadsDeps, nextTaskRuntime, parseTaskRuntime, updateDownloadTask } from './downloads'

// How stale the stored progress of a running task may get. The task list, the
// HTTP API and runtimes without a hub read the stored progress.
export const PROGRESS_CHECKPOINT_MS = 60_000

// The statuses a report of each kind may update. A report that arrives after
// its task moved on, such as a download report processed after the downloader
// marked the task uploading, would rewind it, so it is dropped.
const REPORTABLE_STATUSES: Record<DownloadProgressReport['kind'], readonly string[]> = {
  download: ['assigned', 'downloading'],
  upload: ['uploading'],
}

const NO_PROGRESS: DownloadTaskLive['progress'] = {
  download: { bytes: 0, totalBytes: null, bytesPerSecond: 0 },
  upload: { bytes: 0, totalBytes: null, bytesPerSecond: 0 },
}

export type LiveTaskProgress = { orgId: string; task: DownloadTaskLive }

export async function recordDownloadProgress(
  deps: DownloadsDeps,
  platform: Platform,
  downloaderId: string,
  reports: readonly DownloadProgressReport[],
  now: Date = new Date(),
): Promise<LiveTaskProgress[]> {
  const latest = new Map<string, DownloadProgressReport>()
  for (const report of reports) latest.set(report.taskId, report)
  if (latest.size === 0) return []

  const records = new Map((await deps.downloadTasks.findRecords([...latest.keys()])).map((row) => [row.id, row]))
  // The billing unit of a downloader that bills, null for one that does not.
  let unitBytes: number | null | undefined
  const live: LiveTaskProgress[] = []
  for (const report of latest.values()) {
    const record = records.get(report.taskId)
    if (!record || record.assignedDownloaderId !== downloaderId) continue
    if (!REPORTABLE_STATUSES[report.kind].includes(record.status)) continue

    const current = parseTaskRuntime(record.runtime)
    const next = nextTaskRuntime(current, report.runtime, report.progress, record.status, now)
    if (report.kind === 'download' && unitBytes === undefined) {
      const downloader = await deps.downloaders.getRecord(downloaderId)
      unitBytes = downloader.remoteDownloadCreditBillingEnabled ? downloader.remoteDownloadCreditUnitBytes : null
    }
    if (!checkpointDue(record, current, next, report.kind === 'download' ? unitBytes : null, now)) {
      live.push({ orgId: record.orgId, task: liveFromRuntime(record, next, now) })
      continue
    }
    try {
      const task = await updateDownloadTask(
        deps,
        platform,
        record.id,
        { progress: report.progress, runtime: report.runtime },
        { downloaderId },
      )
      live.push({ orgId: record.orgId, task: liveFromTask(task) })
    } catch (error) {
      // The task changed under the report, such as a pause that landed first;
      // the next report or the downloader's heartbeat settles it.
      console.warn(
        JSON.stringify({
          message: 'download.progress.checkpoint_failed',
          taskId: record.id,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
    }
  }
  return live
}

function checkpointDue(
  record: DownloadTaskRecord,
  current: DownloadTaskRuntime | null,
  next: DownloadTaskRuntime | null,
  unitBytes: number | null | undefined,
  now: Date,
): boolean {
  if (now.getTime() - record.updatedAt.getTime() >= PROGRESS_CHECKPOINT_MS) return true
  if (current?.phase !== next?.phase) return true
  if (!unitBytes) return false
  const download = next?.progress?.download
  const { targetUnits, currentUnits } = billingUnits({
    unitBytes,
    totalBytes: download?.totalBytes ?? 0,
    downloadedBytes: download?.bytes ?? 0,
    chargedBytes: record.billingChargedBytes,
  })
  return targetUnits > currentUnits
}

function liveFromRuntime(record: DownloadTaskRecord, runtime: DownloadTaskRuntime | null, now: Date): DownloadTaskLive {
  return {
    id: record.id,
    state: record.status as DownloadTaskLive['state'],
    progress: runtime?.progress ?? NO_PROGRESS,
    runtime,
    updatedAt: now.toISOString(),
  }
}

function liveFromTask(task: DownloadTask): DownloadTaskLive {
  return {
    id: task.id,
    state: task.status.state,
    progress: task.status.progress,
    runtime: task.status.runtime,
    updatedAt: task.status.updatedAt,
  }
}
