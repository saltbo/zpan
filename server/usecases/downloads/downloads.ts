import type {
  ActorAttribution,
  CreateDownloaderInput,
  CreateDownloadTaskInput,
  DownloaderHeartbeatInput,
  DownloaderHeartbeatResult,
  DownloadTaskActionInput,
  UpdateDownloaderCreditBillingInput,
  UpdateDownloaderInput,
  UpdateDownloadTaskInput,
} from '@shared/schemas'
import { downloadTaskRuntimeSchema } from '@shared/schemas'
import type {
  Downloader,
  DownloadTask,
  DownloadTaskEvent,
  DownloadTaskListItem,
  DownloadTaskRuntime,
  DownloadTaskTimelineItem,
} from '@shared/types'
import { ZPAN_CLOUD_URL_DEFAULT } from '../../../shared/constants'
import { generateId } from '../../../shared/ids'
import { fallbackActorAttribution } from '../../domain/actor-attribution'
import { parseDownloadTaskEvents } from '../../domain/download-task-events'
import { hasFeature } from '../../domain/licensing'
import { backgroundJobsEnabled, type Platform } from '../../platform/interface'
import { resolveActorAttributions } from '../audit-actors'
import { purgeCanceledTaskFiles } from '../object'
import type {
  ActorIdentity,
  AgentInfoGateway,
  AuditActorDirectory,
  AuditEvent,
  AuditRepo,
  DownloaderBootstrapCredentialRepo,
  DownloaderRecord,
  DownloaderRepo,
  DownloadHubGateway,
  DownloadTaskRecord,
  DownloadTaskRepo,
  DownloadTokenGateway,
  LicenseBindingRepo,
  LicensingCloudGateway,
  ListDownloadTasksFilters,
  MatterRepo,
  RemoteDownloadUsageRepo,
  ShareRepo,
  StorageRepo,
  UpdateDownloadTaskFields,
} from '../ports'
import { AppError, actorIdentityKey, DownloadError, featureBlocked, unauthorized } from '../ports'
import { loadBindingState } from '../site/licensing'
import { completeFillTask } from '../torrents/complete'
import { addDownloadEntry, failWaitingEntries, reopenTaskEntry } from '../torrents/entries'
import {
  isTorrentSource,
  reportTaskTorrentInfo,
  serveTaskFromTorrents,
  settleJoinedTasks,
  submittedInfoHash,
  torrentsEnabled,
} from '../torrents/fill'
import { TORRENT_STREAM_CAPABILITY } from '../torrents/stream'
import type { TorrentVerifyDeps } from '../torrents/verify'
import { ensureDownloadFolderPath } from './download-folders'
import { RemoteDownloadBillingBlockedError, reportRemoteDownloadUnit } from './remote-download-usage'

// Pure orchestration over the downloader / download-task repos: registration,
// the queue assignment + stale-lease recovery loop, the task state machine, and
// remote-download credit billing. Reaches the DB only through the repos; token
// signing and the cloud URL come from the platform (the download-token gateway
// is platform-per-call, mirroring auth.ts).

export type DownloadsDeps = {
  auditActorDirectory: AuditActorDirectory
  agentInfo: AgentInfoGateway
  downloaders: DownloaderRepo
  downloadHub: DownloadHubGateway
  downloaderBootstrapCredentials: DownloaderBootstrapCredentialRepo
  downloadTasks: DownloadTaskRepo
  downloadTokens: DownloadTokenGateway
  licenseBinding: LicenseBindingRepo
  licenseCloudBaseUrl?: string
  licensingCloud: LicensingCloudGateway
  remoteDownloadUsage: RemoteDownloadUsageRepo
  audit: AuditRepo
  matter: MatterRepo
  storages: StorageRepo
  share: ShareRepo
} & Omit<TorrentVerifyDeps, 'downloadTasks' | 'licenseBinding' | 'licenseCloudBaseUrl' | 'matter' | 'storages'>

const DEFAULT_REMOTE_DOWNLOAD_UNIT_BYTES = 100 * 1024 * 1024
const UPLOAD_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60
const DOWNLOADER_HEARTBEAT_LEASE_MS = 90_000
const DOWNLOADER_HEARTBEAT_PERSIST_MS = 60_000
const QUEUE_ASSIGN_BATCH = 20
const CONTROL_TASK_PAGE_SIZE = 100
const DOWNLOADER_ACTIVE_NEXT_POLL_SECONDS = 5
const DOWNLOADER_IDLE_NEXT_POLL_SECONDS = 60
// A downloader that streams torrents must start a new add within seconds: an
// addon gives up on it after about 20 seconds (ADR 0022).
// One with an open wake socket is rung when work arrives and keeps the idle
// pace; one without polls at the active pace even when idle.
const DOWNLOAD_TASK_TARGET_TYPE = 'download_task'
const TASK_EVENT_PAGE_SIZE = 100

const PAUSABLE_TASK_STATUSES = ['queued', 'assigned', 'downloading'] as const
export const CANCELABLE_TASK_STATUSES = [
  'queued',
  'assigned',
  'downloading',
  'suspended',
  'paused',
  'interrupted',
  'uploading',
  'pausing',
] as const
const TERMINAL_TASK_STATUSES = ['completed', 'failed', 'canceled'] as const
const EXECUTABLE_TASK_STATUSES = ['queued', 'assigned', 'downloading', 'uploading'] as const
const RESTARTABLE_TASK_STATUSES = [
  'queued',
  'assigned',
  'paused',
  'interrupted',
  'suspended',
  'failed',
  'canceled',
  'completed',
] as const
const DOWNLOADER_TOKEN_TASK_STATUSES = ['assigned', 'downloading', 'uploading', 'interrupted'] as const
const DELETE_DOWNLOADER_REQUEUE_STATUSES = [
  'queued',
  'assigned',
  'downloading',
  'suspended',
  'pausing',
  'paused',
  'interrupted',
  'uploading',
  'canceling',
]
const STALE_REQUEUE_STATUSES = ['assigned', 'downloading', 'uploading', 'interrupted']
type LifecycleField =
  | 'resolveStartedAt'
  | 'resolveCompletedAt'
  | 'downloadCompletedAt'
  | 'ingestStartedAt'
  | 'ingestCompletedAt'
  | 'seedingStartedAt'
  | 'seedingStoppedAt'
type TaskLifecycleFields = Partial<Pick<UpdateDownloadTaskFields, LifecycleField>>

// ─── Downloader registration / admin CRUD ───────────────────────────────────

export async function createDownloader(
  deps: DownloadsDeps,
  platform: Platform,
  input: CreateDownloaderInput,
  userId: string,
): Promise<{ downloader: Downloader; token: string }> {
  const registration = await prepareDownloaderRegistration(deps, platform, input, userId, new Date())
  await deps.downloaders.insert(registration.record)
  return { downloader: await deps.downloaders.get(registration.record.id), token: registration.token }
}

export async function createDownloaderWithBootstrapCredential(
  deps: DownloadsDeps,
  platform: Platform,
  input: CreateDownloaderInput,
  userId: string,
  bootstrapToken: string,
): Promise<{ downloader: Downloader; token: string }> {
  const now = new Date()
  const registration = await prepareDownloaderRegistration(deps, platform, input, userId, now)
  const registered = await deps.downloaderBootstrapCredentials.registerDownloader({
    platform,
    token: bootstrapToken,
    now,
    downloader: registration.record,
  })
  if (!registered) throw unauthorized()
  return { downloader: await deps.downloaders.get(registration.record.id), token: registration.token }
}

async function prepareDownloaderRegistration(
  deps: DownloadsDeps,
  platform: Platform,
  input: CreateDownloaderInput,
  userId: string,
  now: Date,
) {
  const id = generateId()
  const jti = generateId()
  const token = await deps.downloadTokens.signDownloadToken(platform, {
    v: 1,
    typ: 'downloader',
    downloaderId: id,
    jti,
    iat: Math.floor(now.getTime() / 1000),
  })
  return {
    record: {
      id,
      name: input.name,
      tokenHash: await deps.downloadTokens.hashDownloadToken(platform, token),
      tokenJti: jti,
      version: input.heartbeat.version,
      hostname: input.heartbeat.hostname,
      platform: input.heartbeat.platform,
      arch: input.heartbeat.arch,
      engine: input.heartbeat.engine,
      capabilities: input.heartbeat.capabilities,
      maxConcurrentTasks: input.heartbeat.maxConcurrentTasks,
      currentTasks: input.heartbeat.currentTasks,
      downloadBps: input.heartbeat.downloadBps,
      uploadBps: input.heartbeat.uploadBps,
      freeDiskBytes: input.heartbeat.freeDiskBytes,
      remoteDownloadCreditUnitBytes: DEFAULT_REMOTE_DOWNLOAD_UNIT_BYTES,
      createdBy: userId,
      now,
    },
    token,
  }
}

export async function listDownloaders(deps: DownloadsDeps): Promise<Downloader[]> {
  await recoverStaleDownloaderAssignments(deps)
  return deps.downloaders.list()
}

export function getDownloader(deps: DownloadsDeps, id: string): Promise<Downloader> {
  return deps.downloaders.get(id)
}

export async function updateDownloader(
  deps: DownloadsDeps,
  id: string,
  input: UpdateDownloaderInput,
): Promise<Downloader> {
  await deps.downloaders.getRecord(id) // throws not_found
  await deps.downloaders.update(id, input, new Date())
  return deps.downloaders.get(id)
}

export async function updateDownloaderCreditBilling(
  deps: DownloadsDeps,
  id: string,
  input: UpdateDownloaderCreditBillingInput,
): Promise<Downloader> {
  await deps.downloaders.getRecord(id) // throws not_found
  if (input.enabled && !hasFeature('quota_store', await loadBindingState(deps))) {
    throw featureBlocked('Feature not available', {
      metadata: { feature: 'quota_store' },
    })
  }
  await deps.downloaders.update(
    id,
    {
      remoteDownloadCreditBillingEnabled: input.enabled,
      remoteDownloadCreditUnitBytes: input.unitBytes,
      remoteDownloadCreditPerUnit: input.creditsPerUnit,
    },
    new Date(),
  )
  return deps.downloaders.get(id)
}

export async function deleteDownloader(deps: DownloadsDeps, id: string): Promise<{ id: string; deleted: true }> {
  await deps.downloaders.getRecord(id) // throws not_found
  const now = new Date()
  await deps.downloadTasks.requeueAssignedTo(id, DELETE_DOWNLOADER_REQUEUE_STATUSES, now)
  await deps.downloaders.delete(id)
  return { id, deleted: true }
}

export async function recordDownloaderHeartbeat(
  deps: DownloadsDeps,
  platform: Platform,
  downloaderId: string,
  heartbeat: DownloaderHeartbeatInput,
): Promise<DownloaderHeartbeatResult> {
  const downloader = await deps.downloaders.getRecord(downloaderId) // throws not_found
  const now = new Date()
  const persistence = downloaderHeartbeatPersistence(downloader, now)
  if (persistence.required) {
    await deps.downloaders.recordHeartbeat(downloaderId, heartbeat, downloader.enabled, persistence.statusChanged, now)
  }
  await recoverStaleDownloaderAssignments(deps)
  await settleJoinedTasks(deps, now)
  if (downloader.enabled) {
    await claimQueuedTasksForDownloader(deps, {
      id: downloaderId,
      capabilities: heartbeat.capabilities,
      freeSlots: Math.max(0, heartbeat.maxConcurrentTasks - heartbeat.currentTasks),
      now,
    })
  }
  const [updated, assignments, controls, cleanupControls] = await Promise.all([
    deps.downloaders.get(downloaderId),
    listDownloadTasks(deps, platform, {
      downloaderId,
      statuses: ['assigned', 'downloading', 'interrupted', 'uploading'],
      pageSize: Math.max(heartbeat.maxConcurrentTasks, heartbeat.currentTasks, 1),
      includeUploadToken: true,
    }),
    listDownloadTasks(deps, platform, {
      downloaderId,
      statuses: ['pausing', 'canceling', 'suspended'],
      pageSize: CONTROL_TASK_PAGE_SIZE,
      includeUploadToken: true,
    }),
    deps.downloadTasks.listPendingCleanup(downloaderId, CONTROL_TASK_PAGE_SIZE),
  ])
  const hasActiveControls = controls.items.some((task) => task.status.state !== 'suspended')
  return {
    ...updated,
    assignments: assignments.items,
    controls: [...controls.items, ...cleanupControls],
    nextPollAfterSeconds: downloaderNextPollSeconds(heartbeat, {
      assignments: assignments.items.length,
      activeControls: hasActiveControls,
      cleanupControls: cleanupControls.length,
    }),
  }
}

// A downloader with an open socket is rung for everything a heartbeat would
// bring it: new work, pause, cancel, delete and suspension. Its heartbeat then
// only reconciles state, so it keeps the idle pace even while it works. One
// without a socket polls fast while it has work, and while it streams torrents,
// since nothing can ring it when a player waits (ADR 0025).
export function downloaderNextPollSeconds(
  heartbeat: Pick<DownloaderHeartbeatInput, 'capabilities' | 'currentTasks' | 'socketConnected'>,
  pending: { assignments: number; activeControls: boolean; cleanupControls: number },
): number {
  if (heartbeat.socketConnected) return DOWNLOADER_IDLE_NEXT_POLL_SECONDS
  const busy =
    pending.assignments > 0 ||
    pending.activeControls ||
    pending.cleanupControls > 0 ||
    heartbeat.currentTasks > 0 ||
    heartbeat.capabilities.includes(TORRENT_STREAM_CAPABILITY)
  return busy ? DOWNLOADER_ACTIVE_NEXT_POLL_SECONDS : DOWNLOADER_IDLE_NEXT_POLL_SECONDS
}

function requireWebSocketUpgrade(upgrade: Request): void {
  if (upgrade.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    throw new AppError(426, 'Expected a WebSocket upgrade', { canonicalStatus: 'FAILED_PRECONDITION' })
  }
}

function hubUnavailable(): AppError {
  return new AppError(501, 'Live sockets are not available on this deployment', { canonicalStatus: 'UNIMPLEMENTED' })
}

// The downloader's socket to the hub: the server rings it there when work
// arrives, and the downloader reports progress on it (ADR 0025).
export async function openDownloaderSocket(
  deps: Pick<DownloadsDeps, 'downloadHub'>,
  upgrade: Request,
  downloaderId: string,
): Promise<Response> {
  requireWebSocketUpgrade(upgrade)
  const socket = await deps.downloadHub.connectDownloader(upgrade, downloaderId)
  if (!socket) throw hubUnavailable()
  return socket
}

// A viewer's socket to the hub, on which it receives the live progress of the
// organization's download tasks (ADR 0025).
export async function openDownloadViewerSocket(
  deps: Pick<DownloadsDeps, 'downloadHub'>,
  upgrade: Request,
  orgId: string,
): Promise<Response> {
  requireWebSocketUpgrade(upgrade)
  const socket = await deps.downloadHub.connectViewer(upgrade, orgId)
  if (!socket) throw hubUnavailable()
  return socket
}

export function downloaderHeartbeatPersistence(
  downloader: Pick<DownloaderRecord, 'enabled' | 'status' | 'lastHeartbeatAt'>,
  now: Date,
): { required: boolean; statusChanged: boolean } {
  const expectedStatus = downloader.enabled ? 'online' : 'disabled'
  const statusChanged = downloader.status !== expectedStatus
  const checkpointDue =
    downloader.lastHeartbeatAt === null ||
    now.getTime() - downloader.lastHeartbeatAt.getTime() >= DOWNLOADER_HEARTBEAT_PERSIST_MS
  return { required: statusChanged || checkpointDue, statusChanged }
}

// ─── Download task CRUD ──────────────────────────────────────────────────────

export async function createDownloadTask(
  deps: DownloadsDeps,
  orgId: string,
  userId: string,
  input: CreateDownloadTaskInput,
  requestedBy: ActorIdentity = { type: 'user', ref: userId, issuer: null },
  // The Torrents list entry a StremThru add created: the task downloads the
  // torrent for that entry alone and writes no drive files
  // (ADR 0019). Without one, a magnet or torrent URL task
  // lands in the drive and in the list.
  options: { listEntryId?: string } = {},
): Promise<DownloadTask> {
  const targetFolder = await ensureDownloadFolderPath(deps, {
    orgId,
    folderPath: input.targetFolder,
    createdBy: requestedBy,
  })
  const now = new Date()
  const id = generateId()
  await deps.downloadTasks.insert({
    id,
    orgId,
    createdByUserId: userId,
    requestedByActorType: requestedBy.type,
    requestedByActorRef: requestedBy.ref ?? userId,
    requestedByActorIssuer: requestedBy.issuer,
    sourceType: input.source.type,
    sourceUri: input.source.uri,
    displayName: input.name ?? null,
    targetFolder,
    category: input.category ?? null,
    tags: input.tags ?? [],
    assignedDownloaderId: null,
    status: 'queued',
    assignedAt: null,
    infoHash: submittedInfoHash(input.source),
    listOnly: !!options.listEntryId,
    now,
  })
  // A magnet's infoHash is known now: a torrent on the instance completes the task at
  // once, and one already downloading takes the task along.
  if (isTorrentSource(input.source.type) && (await torrentsEnabled(deps))) {
    const task = await deps.downloadTasks.getRecord(orgId, id)
    if (options.listEntryId) {
      await deps.workspaceTorrents.update(options.listEntryId, { taskId: id, error: null, updatedAt: now })
    } else {
      await addDownloadEntry(deps, task, requestedBy, now)
    }
    await serveTaskFromTorrents(deps, task, now)
  }
  const created = await deps.downloadTasks.get(orgId, id)
  if (created.status.state === 'queued') await deps.downloadHub.wake()
  return decorateDownloadTaskActors(deps, created)
}

export async function listDownloadTasks(
  deps: DownloadsDeps,
  platform: Platform,
  opts: ListDownloadTasksFilters & { includeUploadToken?: boolean },
): Promise<{
  items: DownloadTask[]
  nextBoundary: { createdAt: Date; id: string } | null
}> {
  const { items, rows, nextBoundary } = await deps.downloadTasks.list(opts)
  if (!opts.includeUploadToken) {
    return { items: await decorateDownloadTasksActors(deps, items), nextBoundary }
  }
  const tasksWithUploadTokens = await Promise.all(
    items.map((task, index) => decorateWithUploadToken(deps, platform, task, rows[index])),
  )
  const decorated = await decorateDownloadTasksActors(deps, tasksWithUploadTokens)
  return { items: decorated, nextBoundary }
}

export async function listDownloadTaskItems(
  deps: DownloadsDeps,
  opts: ListDownloadTasksFilters,
): Promise<{
  items: DownloadTaskListItem[]
  nextBoundary: { createdAt: Date; id: string } | null
}> {
  return deps.downloadTasks.listItems(opts)
}

export async function getDownloadTask(deps: DownloadsDeps, orgId: string, id: string): Promise<DownloadTask> {
  return decorateDownloadTaskActors(deps, await deps.downloadTasks.get(orgId, id))
}

async function decorateDownloadTaskActors(deps: DownloadsDeps, task: DownloadTask): Promise<DownloadTask> {
  return (await decorateDownloadTasksActors(deps, [task]))[0]
}

async function decorateDownloadTasksActors(
  deps: DownloadsDeps,
  tasks: readonly DownloadTask[],
): Promise<DownloadTask[]> {
  const identities = tasks
    .flatMap((task) => [
      task.requestedBy && { type: task.requestedBy.type, ref: task.requestedBy.ref, issuer: task.requestedBy.issuer },
      task.status.assignment && { type: 'device' as const, ref: task.status.assignment.downloaderId, issuer: null },
    ])
    .filter((identity): identity is ActorIdentity => identity !== null)
  const actors = await resolveActorAttributions(deps, identities)
  return tasks.map((task) => decorateDownloadTaskActor(task, actors))
}

function decorateDownloadTaskActor(task: DownloadTask, actors: ReadonlyMap<string, ActorAttribution>): DownloadTask {
  const requestedBy = task.requestedBy ? (actors.get(actorIdentityKey(task.requestedBy)) ?? task.requestedBy) : null
  const assignment = task.status.assignment
    ? {
        ...task.status.assignment,
        executor:
          actors.get(actorIdentityKey({ type: 'device', ref: task.status.assignment.downloaderId, issuer: null })) ??
          task.status.assignment.executor,
      }
    : null
  return { ...task, requestedBy, status: { ...task.status, assignment } }
}

export async function getDownloadTaskTimeline(
  deps: DownloadsDeps,
  orgId: string,
  id: string,
): Promise<{ items: DownloadTaskTimelineItem[] }> {
  const task = await deps.downloadTasks.getRecord(orgId, id)
  const activity = await deps.audit.listByTarget({
    orgId,
    targetType: DOWNLOAD_TASK_TARGET_TYPE,
    targetId: id,
    page: 1,
    pageSize: TASK_EVENT_PAGE_SIZE,
  })
  const activityItems = activity.items.map((event) => activityTimelineItem(task.id, event))
  const eventItems = parseDownloadTaskEvents(task.events).map((event) => taskEventTimelineItem(task.id, event))
  const recordedActions = new Set([...activityItems, ...eventItems].map((item) => item.action))
  const lifecycleItems = taskLifecycleTimelineItems(task).filter((item) => !recordedActions.has(item.action))
  return {
    items: [...activityItems, ...eventItems, ...lifecycleItems].sort((a, b) => Date.parse(b.time) - Date.parse(a.time)),
  }
}

export async function updateDownloadTask(
  deps: DownloadsDeps,
  platform: Platform,
  id: string,
  input: UpdateDownloadTaskInput,
  actor: { downloaderId: string },
): Promise<DownloadTask> {
  if (input.cleanupCompleted === true) {
    const task = await deps.downloadTasks.completeCleanup(id, actor.downloaderId, new Date())
    return downloadTaskFromRecord(task)
  }
  const task = await deps.downloadTasks.findRecord(id)
  if (!task) throw new DownloadError('not_found')
  if (task.assignedDownloaderId !== actor.downloaderId) throw new DownloadError('forbidden')

  const now = new Date()
  if (input.torrentInfo !== undefined) {
    // Only before the upload starts: files uploaded earlier are ordinary drive
    // files, so a fill that starts during the upload could never be complete.
    if (!['assigned', 'downloading'].includes(task.status)) {
      throw new DownloadError('invalid_state', `Task is ${task.status}`)
    }
    await reportTaskTorrentInfo(deps, { task, downloaderId: actor.downloaderId, info: input.torrentInfo }, now)
    return deps.downloadTasks.get(task.orgId, id)
  }
  if (task.status === 'pausing' && input.status === 'paused') {
    await deps.downloadTasks.setFields(id, {
      status: 'paused',
      runtime: serializeTaskRuntime(stoppedRuntime(task.runtime)),
      updatedAt: now,
    })
    return deps.downloadTasks.get(task.orgId, id)
  }
  if (task.status === 'canceling' && input.status === 'canceled') {
    const runtime = stoppedRuntime(task.runtime)
    await deps.downloadTasks.setFields(id, {
      status: 'canceled',
      runtime: serializeTaskRuntime(
        input.runtime?.state === undefined ? runtime : { ...runtime, state: input.runtime.state },
      ),
      finishedAt: task.finishedAt ?? now,
      updatedAt: now,
    })
    await purgeCanceledTaskFiles(deps, task.orgId, id)
    if (isTorrentSource(task.sourceType)) await failWaitingEntries(deps, task, null, now)
    return deps.downloadTasks.get(task.orgId, id)
  }
  if (['pausing', 'paused', 'canceling', 'canceled'].includes(task.status)) {
    throw new DownloadError('invalid_state', `Task is ${task.status}`)
  }
  if (isRetainedSeedReport(input) && task.status !== 'completed') {
    return deps.downloadTasks.get(task.orgId, id)
  }

  let status = input.status ?? task.status
  let billingAuthorizedBytes = task.billingAuthorizedBytes
  let billingChargedBytes = task.billingChargedBytes
  let billingChargedCredits = task.billingChargedCredits
  let billingStatus = task.billingStatus
  const currentRuntime = parseTaskRuntime(task.runtime)
  let nextRuntime = nextTaskRuntime(currentRuntime, input.runtime, input.progress, status, now)
  const currentDownloadedBytes = currentRuntime?.progress?.download.bytes ?? 0
  const nextDownloadedBytes = nextRuntime?.progress?.download.bytes ?? currentDownloadedBytes
  const totalBytes = nextRuntime?.progress?.download.totalBytes ?? 0

  // Pre-authorize remote-download credits one unit ahead of the bytes pulled, so
  // the downloader never fetches bytes it hasn't paid for. The first unit is
  // charged on entry into 'downloading' (before any bytes), which gates a
  // no-credit task out of downloading entirely. Capped at the task's total size,
  // so the lifetime charge stays exactly ceil(total / unit) — same as before,
  // only billed earlier.
  if (status === 'downloading' || nextDownloadedBytes > currentDownloadedBytes) {
    const downloader = await deps.downloaders.getRecord(actor.downloaderId)
    const unitBytes = downloader.remoteDownloadCreditUnitBytes
    const { targetUnits, currentUnits } = billingUnits({
      unitBytes,
      totalBytes,
      downloadedBytes: nextDownloadedBytes,
      chargedBytes: task.billingChargedBytes,
    })
    const cloudBaseUrl = platform.getEnv('ZPAN_CLOUD_URL') ?? ZPAN_CLOUD_URL_DEFAULT
    try {
      for (let unit = currentUnits + 1; unit <= targetUnits; unit += 1) {
        await reportRemoteDownloadUnit(deps, {
          cloudBaseUrl,
          orgId: task.orgId,
          downloaderId: actor.downloaderId,
          taskId: task.id,
          unitIndex: unit,
          unitBytes,
          creditsPerUnit: downloader.remoteDownloadCreditPerUnit,
          enabled: downloader.remoteDownloadCreditBillingEnabled,
        })
        billingChargedCredits += downloader.remoteDownloadCreditBillingEnabled
          ? downloader.remoteDownloadCreditPerUnit
          : 0
      }
      if (targetUnits > currentUnits) {
        billingChargedBytes = targetUnits * unitBytes
        billingAuthorizedBytes = billingChargedBytes
        billingStatus = 'ok'
      }
    } catch (error) {
      if (error instanceof RemoteDownloadBillingBlockedError) {
        status = 'suspended'
        billingStatus = 'insufficient_credits'
        nextRuntime = { ...(nextRuntime ?? {}), message: 'Suspended: insufficient remote-download credits' }
      } else {
        throw error
      }
    }
  }

  // A task filling a torrent completes it: check 2 and piece verification.
  if (status === 'completed' && task.status !== 'completed' && task.torrentRole === 'fill') {
    await completeFillTask(deps, { task, backgroundJobs: backgroundJobsEnabled(platform) }, now)
  }

  const nextFinishedAt =
    task.finishedAt ?? (input.status !== undefined && ['completed', 'failed', 'canceled'].includes(status) ? now : null)

  const lifecycleFields = taskLifecycleFields(task, currentRuntime, nextRuntime, status, now)
  const fields = {
    status,
    billingAuthorizedBytes,
    billingChargedBytes,
    billingChargedCredits,
    billingStatus,
    errorMessage: input.errorMessage === undefined ? task.errorMessage : input.errorMessage,
    scrapeSkippedReason: input.scrapeSkippedReason,
    resultObjectId: input.resultObjectId === undefined ? task.resultObjectId : input.resultObjectId,
    runtime: serializeTaskRuntime(nextRuntime),
    startedAt: task.startedAt ?? (status === 'downloading' ? now : null),
    finishedAt: nextFinishedAt,
    updatedAt: now,
    ...lifecycleFields,
  }

  await deps.downloadTasks.setFields(id, fields)
  if (status === 'failed' && task.status !== 'failed' && isTorrentSource(task.sourceType)) {
    await failWaitingEntries(deps, task, fields.errorMessage ?? null, now)
  }
  // The downloader learns of a suspension from its heartbeat's controls; ring
  // it so it stops pulling bytes now rather than at its next idle heartbeat.
  if (status === 'suspended' && task.status !== 'suspended') await deps.downloadHub.wake([actor.downloaderId])

  return deps.downloadTasks.get(task.orgId, id)
}

// ─── Task action state machine ───────────────────────────────────────────────

// The action determines the response shape: `delete` removes the task and returns
// a tombstone, every other action returns the task's new state. Overloads make
// that precise so callers don't have to narrow a union.
export function performDownloadTaskAction(
  deps: DownloadsDeps,
  orgId: string,
  id: string,
  action: 'delete',
): Promise<{ id: string; deleted: true }>
export function performDownloadTaskAction(
  deps: DownloadsDeps,
  orgId: string,
  id: string,
  action: Exclude<DownloadTaskActionInput['action'], 'delete'>,
): Promise<DownloadTask>
export async function performDownloadTaskAction(
  deps: DownloadsDeps,
  orgId: string,
  id: string,
  action: DownloadTaskActionInput['action'],
): Promise<DownloadTask | { id: string; deleted: true }> {
  const task = await deps.downloadTasks.getRecord(orgId, id)
  const now = new Date()

  if (action === 'delete') {
    if (!TERMINAL_TASK_STATUSES.includes(task.status as (typeof TERMINAL_TASK_STATUSES)[number])) {
      throw new DownloadError('invalid_state', 'Only completed, failed, or canceled tasks can be deleted')
    }
    await deps.downloadTasks.delete(id, now)
    await wakeAssignedDownloader(deps, task)
    return { id, deleted: true }
  }

  if (action === 'pause') {
    if (task.status === 'paused') return deps.downloadTasks.get(orgId, id)
    if (!PAUSABLE_TASK_STATUSES.includes(task.status as (typeof PAUSABLE_TASK_STATUSES)[number])) {
      throw new DownloadError('invalid_state', 'Only queued, assigned, or downloading tasks can be paused')
    }
    const status = task.status === 'downloading' ? 'pausing' : 'paused'
    await deps.downloadTasks.setFields(id, {
      status,
      runtime: serializeTaskRuntime(stoppedRuntime(task.runtime)),
      updatedAt: now,
    })
    if (status === 'pausing') await wakeAssignedDownloader(deps, task)
    return deps.downloadTasks.get(orgId, id)
  }

  if (action === 'resume') {
    if (!['paused', 'suspended'].includes(task.status)) {
      throw new DownloadError('invalid_state', 'Only paused or suspended tasks can be resumed')
    }
    const targetFolder = await ensureTaskTargetFolder(deps, task)
    await deps.downloadTasks.setFields(id, {
      targetFolder,
      status: 'queued',
      assignedDownloaderId: null,
      assignedAt: null,
      runtime: clearTaskRuntimeMessageJson(task.runtime),
      updatedAt: now,
    })
    await deps.downloadHub.wake()
    return deps.downloadTasks.get(orgId, id)
  }

  if (action === 'cancel') {
    if (task.status === 'canceled') return deps.downloadTasks.get(orgId, id)
    if (!CANCELABLE_TASK_STATUSES.includes(task.status as (typeof CANCELABLE_TASK_STATUSES)[number])) {
      throw new DownloadError('invalid_state', 'Only active, interrupted, suspended, or paused tasks can be canceled')
    }
    const status =
      task.assignedDownloaderId &&
      ['assigned', 'downloading', 'uploading', 'pausing', 'interrupted'].includes(task.status)
        ? 'canceling'
        : 'canceled'
    await deps.downloadTasks.setFields(id, {
      status,
      runtime: serializeTaskRuntime(stoppedRuntime(task.runtime)),
      finishedAt: status === 'canceled' ? (task.finishedAt ?? now) : task.finishedAt,
      updatedAt: now,
    })
    if (status === 'canceled') {
      await purgeCanceledTaskFiles(deps, orgId, id)
      if (isTorrentSource(task.sourceType)) await failWaitingEntries(deps, task, null, now)
    } else {
      await wakeAssignedDownloader(deps, task)
    }
    return deps.downloadTasks.get(orgId, id)
  }

  if (action === 'retry') {
    if (task.status !== 'failed') {
      throw new DownloadError('invalid_state', 'Only failed tasks can be retried')
    }
    const targetFolder = await ensureTaskTargetFolder(deps, task)
    await deps.downloadTasks.setFields(id, {
      targetFolder,
      status: 'queued',
      assignedDownloaderId: null,
      errorCode: null,
      errorMessage: null,
      resultObjectId: null,
      torrentId: null,
      torrentRole: null,
      runtime: clearTaskRuntimeMessageJson(task.runtime),
      assignedAt: null,
      startedAt: null,
      finishedAt: null,
      updatedAt: now,
    })
    await reopenTaskEntry(deps, id, now)
    await deps.downloadHub.wake()
    return deps.downloadTasks.get(orgId, id)
  }

  if (action === 'restart') {
    if (!RESTARTABLE_TASK_STATUSES.includes(task.status as (typeof RESTARTABLE_TASK_STATUSES)[number])) {
      throw new DownloadError('invalid_state', 'Only inactive tasks can be restarted')
    }
    const targetFolder = await ensureTaskTargetFolder(deps, task)
    await deps.downloadTasks.setFields(id, {
      targetFolder,
      status: 'queued',
      assignedDownloaderId: null,
      attempt: task.attempt + 1,
      billingAuthorizedBytes: 0,
      billingChargedBytes: 0,
      billingChargedCredits: 0,
      billingStatus: 'none',
      errorCode: null,
      errorMessage: null,
      resultObjectId: null,
      torrentId: null,
      torrentRole: null,
      runtime: null,
      assignedAt: null,
      startedAt: null,
      finishedAt: null,
      updatedAt: now,
    })
    await reopenTaskEntry(deps, id, now)
    await deps.downloadHub.wake()
    return deps.downloadTasks.get(orgId, id)
  }

  throw new DownloadError('invalid_state')
}

// A pause, cancel or cleanup reaches the downloader through its heartbeat's
// controls; ringing it delivers the command now.
async function wakeAssignedDownloader(
  deps: Pick<DownloadsDeps, 'downloadHub'>,
  task: Pick<DownloadTaskRecord, 'assignedDownloaderId'>,
): Promise<void> {
  if (task.assignedDownloaderId) await deps.downloadHub.wake([task.assignedDownloaderId])
}

async function ensureTaskTargetFolder(deps: DownloadsDeps, task: DownloadTaskRecord): Promise<string> {
  return ensureDownloadFolderPath(deps, {
    orgId: task.orgId,
    folderPath: task.targetFolder,
  })
}

// ─── Assignment / recovery ───────────────────────────────────────────────────

async function claimQueuedTasksForDownloader(
  deps: DownloadsDeps,
  params: { id: string; capabilities: string[]; freeSlots: number; now: Date },
): Promise<void> {
  if (params.freeSlots <= 0) return
  const tasks = await deps.downloadTasks.listQueued(QUEUE_ASSIGN_BATCH)
  let remaining = params.freeSlots
  let cacheEnabled: boolean | undefined
  for (const task of tasks) {
    if (remaining <= 0) break
    if (!canDownloaderRunSource(params.capabilities, task.sourceType)) continue
    if (isTorrentSource(task.sourceType)) {
      cacheEnabled ??= await torrentsEnabled(deps)
      // The torrent may have reached the instance, or started downloading, since submit.
      if (cacheEnabled && (await serveTaskFromTorrents(deps, task, params.now)) !== 'miss') continue
    }
    // A task fills a torrent only once its downloader reports the info
    // dictionary (ADR 0019); a fresh assignment starts without
    // a role, and a downloader that never reports one uploads into the drive.
    const options = task.torrentRole ? { torrentRole: null } : undefined
    if (await deps.downloadTasks.claimQueued(task.id, params.id, params.now, options)) {
      remaining -= 1
    }
  }
}

function canDownloaderRunSource(capabilities: string[], sourceType: string): boolean {
  const needed = sourceType === 'http' ? ['http'] : ['magnet', 'torrent']
  return needed.some((capability) => capabilities.includes(capability))
}

async function recoverStaleDownloaderAssignments(deps: DownloadsDeps): Promise<void> {
  const now = new Date()
  const leaseCutoff = new Date(now.getTime() - DOWNLOADER_HEARTBEAT_LEASE_MS)
  // Settle canceling/pausing tasks for any unreachable downloader — including ones
  // a prior sweep already marked offline — since their owner will never ack the
  // transition. Idempotent, so it runs every sweep regardless of new staleness.
  // Stale 'seeding' can also linger on a completed task whose downloader was
  // deleted — its id is gone from the table, so it never shows up in any stale
  // list. Clear by the live-downloader set instead, every sweep (idempotent).
  await deps.downloadTasks.clearStaleSeedingRuntime(leaseCutoff, now)
  const unreachableIds = await deps.downloaders.listUnreachableIds(leaseCutoff)
  if (unreachableIds.length > 0) {
    const canceled = await deps.downloadTasks.resolveControlAssignedToMany(unreachableIds, now)
    for (const task of canceled) await purgeCanceledTaskFiles(deps, task.orgId, task.id)
  }
  // Requeue in-flight work and flip status to offline only on the online→offline
  // transition, so already-handled tasks are not re-queued repeatedly.
  const staleIds = await deps.downloaders.listStaleIds(leaseCutoff)
  if (staleIds.length === 0) return
  await deps.downloadTasks.requeueAssignedToMany(staleIds, STALE_REQUEUE_STATUSES, now)
  await deps.downloaders.markStaleOffline(staleIds, now)
}

// ─── Upload-token minting ────────────────────────────────────────────────────

async function decorateWithUploadToken(
  deps: DownloadsDeps,
  platform: Platform,
  task: DownloadTask,
  row: DownloadTaskRecord,
): Promise<DownloadTask> {
  const include = DOWNLOADER_TOKEN_TASK_STATUSES.includes(row.status as (typeof DOWNLOADER_TOKEN_TASK_STATUSES)[number])
  if (!include || !task.status.assignment || !row.assignedAt) return task
  task.status.assignment.uploadToken = await createTaskUploadToken(deps, platform, {
    taskId: row.id,
    downloaderId: task.status.assignment.downloaderId,
    orgId: row.orgId,
    targetFolder: row.targetFolder,
    createdByUserId: row.createdByUserId,
    assignedAt: row.assignedAt,
  })
  return task
}

function createTaskUploadToken(
  deps: DownloadsDeps,
  platform: Platform,
  params: {
    taskId: string
    downloaderId: string
    orgId: string
    targetFolder: string
    createdByUserId: string
    assignedAt: Date
  },
): Promise<string> {
  const issuedAt = Math.floor(params.assignedAt.getTime() / 1000)
  const exp = issuedAt + UPLOAD_TOKEN_TTL_SECONDS
  return deps.downloadTokens.signDownloadToken(platform, {
    v: 1,
    typ: 'download-task-upload',
    taskId: params.taskId,
    downloaderId: params.downloaderId,
    orgId: params.orgId,
    targetFolder: params.targetFolder,
    createdByUserId: params.createdByUserId,
    scopes: ['objects:read', 'objects:create', 'objects:upload', 'objects:confirm', 'objects:delete'],
    jti: `${params.taskId}:${params.downloaderId}:${params.assignedAt.getTime()}`,
    iat: issuedAt,
    exp,
  })
}

// Remote-download credits are authorized one unit ahead of the bytes pulled and
// capped at the task's total size: a report owes units while targetUnits is
// above currentUnits.
export function billingUnits(input: {
  unitBytes: number
  totalBytes: number
  downloadedBytes: number
  chargedBytes: number
}): { targetUnits: number; currentUnits: number } {
  const { unitBytes } = input
  const totalUnits = input.totalBytes > 0 ? Math.ceil(input.totalBytes / unitBytes) : Number.POSITIVE_INFINITY
  return {
    targetUnits: Math.min(Math.ceil(input.downloadedBytes / unitBytes) + 1, totalUnits),
    currentUnits: Math.ceil(input.chargedBytes / unitBytes),
  }
}

// ─── Runtime merge helpers ───────────────────────────────────────────────────

function isRetainedSeedReport(input: UpdateDownloadTaskInput): boolean {
  return input.status === undefined && input.runtime?.phase === 'seeding'
}

export function nextTaskRuntime(
  current: DownloadTaskRuntime | null,
  input: UpdateDownloadTaskInput['runtime'],
  progress: UpdateDownloadTaskInput['progress'],
  status: string,
  now: Date,
): DownloadTaskRuntime | null {
  let runtime = input === undefined ? current : input
  // Transfer progress is cumulative, not a per-report snapshot: a runtime report
  // that omits it (e.g. a seeding-stopped report carrying only phase) must not
  // erase the download/upload totals already recorded. Carry the current
  // progress forward; mergeTaskRuntime still applies any progress patch on top.
  if (input && !input.progress && current?.progress) {
    runtime = { ...input, progress: current.progress }
  }
  const merged = mergeTaskRuntime(runtime, progress, now)
  if (!EXECUTABLE_TASK_STATUSES.includes(status as (typeof EXECUTABLE_TASK_STATUSES)[number])) {
    return merged
  }
  return clearTaskRuntimeMessage(merged)
}

function mergeTaskRuntime(
  runtime: DownloadTaskRuntime | null | undefined,
  progress: UpdateDownloadTaskInput['progress'],
  now: Date,
): DownloadTaskRuntime | null {
  const next = runtime ? { ...runtime } : null
  if (!progress) return next
  const base = next ?? {}
  return {
    ...base,
    updatedAt: now.toISOString(),
    progress: mergeTaskProgress(base.progress, progress),
  }
}

function mergeTaskProgress(
  current: DownloadTaskRuntime['progress'] | undefined,
  patch: UpdateDownloadTaskInput['progress'] | DownloadTaskRuntime['progress'] | undefined,
): NonNullable<DownloadTaskRuntime['progress']> {
  return {
    download: {
      bytes: Math.max(patch?.download?.bytes ?? 0, current?.download.bytes ?? 0),
      totalBytes: patch?.download?.totalBytes ?? current?.download.totalBytes ?? null,
      bytesPerSecond: patch?.download?.bytesPerSecond ?? current?.download.bytesPerSecond ?? 0,
    },
    upload: {
      bytes: Math.max(patch?.upload?.bytes ?? 0, current?.upload.bytes ?? 0),
      totalBytes: patch?.upload?.totalBytes ?? current?.upload.totalBytes ?? null,
      bytesPerSecond: patch?.upload?.bytesPerSecond ?? current?.upload.bytesPerSecond ?? 0,
    },
  }
}

function stoppedRuntime(value: string | null): DownloadTaskRuntime | null {
  const runtime = parseTaskRuntime(value)
  if (!runtime?.progress) return runtime
  return {
    ...runtime,
    progress: {
      download: { ...runtime.progress.download, bytesPerSecond: 0 },
      upload: { ...runtime.progress.upload, bytesPerSecond: 0 },
    },
    seeding: runtime.seeding ? { ...runtime.seeding, uploadBytesPerSecond: 0 } : runtime.seeding,
  }
}

function clearTaskRuntimeMessageJson(value: string | null): string | null {
  return serializeTaskRuntime(clearTaskRuntimeMessage(parseTaskRuntime(value)))
}

function clearTaskRuntimeMessage(runtime: DownloadTaskRuntime | null): DownloadTaskRuntime | null {
  if (!runtime?.message) return runtime
  const { message: _message, ...rest } = runtime
  return Object.keys(rest).length > 0 ? rest : null
}

function taskLifecycleFields(
  task: DownloadTaskRecord,
  current: DownloadTaskRuntime | null,
  next: DownloadTaskRuntime | null,
  status: string,
  now: Date,
): TaskLifecycleFields {
  const fields: TaskLifecycleFields = {}
  const currentPhase = current?.phase
  const nextPhase = next?.phase

  if (!task.resolveStartedAt && nextPhase === 'metadata') fields.resolveStartedAt = now
  if (!task.resolveCompletedAt && currentPhase === 'metadata' && nextPhase && nextPhase !== 'metadata') {
    fields.resolveCompletedAt = now
  }
  if (!task.downloadCompletedAt && (status === 'uploading' || status === 'completed' || nextPhase === 'uploading')) {
    fields.downloadCompletedAt = now
  }
  if (!task.ingestStartedAt && (status === 'uploading' || nextPhase === 'uploading')) fields.ingestStartedAt = now
  if (!task.ingestCompletedAt && status === 'completed') fields.ingestCompletedAt = now
  if (!task.seedingStartedAt && nextPhase === 'seeding') fields.seedingStartedAt = now
  if (!task.seedingStoppedAt && currentPhase === 'seeding' && nextPhase && nextPhase !== 'seeding') {
    fields.seedingStoppedAt = now
  }
  return fields
}

function statusAction(status: string): string {
  if (status === 'downloading') return 'download_task_started'
  if (status === 'uploading') return 'download_task_ingesting'
  if (status === 'completed') return 'download_task_completed'
  if (status === 'failed') return 'download_task_failed'
  if (status === 'canceled') return 'download_task_canceled'
  if (status === 'suspended') return 'download_task_suspended'
  if (status === 'paused') return 'download_task_paused'
  if (status === 'pausing') return 'download_task_pause_requested'
  if (status === 'canceling') return 'download_task_cancel_requested'
  if (status === 'queued') return 'download_task_queued'
  if (status === 'assigned') return 'download_task_assigned'
  return `download_task_${status}`
}

function taskLifecycleTimelineItems(task: DownloadTaskRecord): DownloadTaskTimelineItem[] {
  const items = [
    lifecycleTimelineItem(task, 'download_task_created', task.createdAt),
    task.assignedAt && lifecycleTimelineItem(task, 'download_task_assigned', task.assignedAt),
    task.startedAt && lifecycleTimelineItem(task, 'download_task_started', task.startedAt),
    task.resolveStartedAt && lifecycleTimelineItem(task, 'download_resolve_started', task.resolveStartedAt),
    task.resolveCompletedAt && lifecycleTimelineItem(task, 'download_resolve_completed', task.resolveCompletedAt),
    task.downloadCompletedAt && lifecycleTimelineItem(task, 'download_completed', task.downloadCompletedAt),
    task.ingestStartedAt && lifecycleTimelineItem(task, 'download_ingest_started', task.ingestStartedAt),
    task.ingestCompletedAt && lifecycleTimelineItem(task, 'download_ingest_completed', task.ingestCompletedAt),
    task.seedingStartedAt && lifecycleTimelineItem(task, 'download_seeding_started', task.seedingStartedAt),
    task.seedingStoppedAt && lifecycleTimelineItem(task, 'download_seeding_stopped', task.seedingStoppedAt),
    task.finishedAt && lifecycleTimelineItem(task, statusAction(task.status), task.finishedAt),
  ].filter(Boolean) as DownloadTaskTimelineItem[]
  return items
}

function lifecycleTimelineItem(task: DownloadTaskRecord, action: string, time: Date): DownloadTaskTimelineItem {
  return {
    id: `task:${action}:${time.getTime()}`,
    taskId: task.id,
    time: time.toISOString(),
    source: 'task',
    action,
    title: actionTitle(action),
    detail: null,
    severity: actionSeverity(action),
    metadata: null,
  }
}

function taskEventTimelineItem(taskId: string, event: DownloadTaskEvent): DownloadTaskTimelineItem {
  const action =
    event.type === 'status_changed' && event.to
      ? statusAction(event.to)
      : event.type === 'cleanup_requested'
        ? 'download_task_cleanup_requested'
        : event.type === 'cleanup_completed'
          ? 'download_task_cleanup_completed'
          : event.type === 'scrape_skipped'
            ? 'download_task_scrape_skipped'
            : event.type === 'cache_hit'
              ? 'download_task_cache_hit'
              : event.type === 'cache_joined'
                ? 'download_task_cache_joined'
                : 'download_task_error'
  const metadata = {
    attempt: event.attempt,
    from: event.from,
    to: event.to,
    reason: event.reason,
    category: event.category,
    downloaderId: event.downloaderId,
    transferredBytes: event.transferredBytes,
    billedBytes: event.billedBytes,
    errorCode: event.errorCode,
    errorMessage: event.errorMessage,
  }
  return {
    id: event.id,
    taskId,
    time: new Date(event.occurredAt).toISOString(),
    source: 'task',
    action,
    title: actionTitle(action),
    detail: event.errorMessage ?? event.reason ?? null,
    severity: actionSeverity(action),
    metadata,
  }
}

function activityTimelineItem(taskId: string, event: AuditEvent): DownloadTaskTimelineItem {
  const metadata = parseActivityMetadata(event.metadata)
  return {
    id: event.id,
    taskId,
    time: event.createdAt.toISOString(),
    source: 'activity',
    action: event.action,
    title: actionTitle(event.action),
    detail: actionDetail(metadata),
    severity: actionSeverity(event.action),
    metadata,
  }
}

function parseActivityMetadata(value: string | null): Record<string, unknown> | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function actionTitle(action: string): string {
  const titles: Record<string, string> = {
    download_task_created: 'Task created',
    download_task_assigned: 'Assigned to downloader',
    download_task_queued: 'Queued',
    download_task_started: 'Download started',
    download_task_ingesting: 'Ingesting',
    download_task_completed: 'Task completed',
    download_task_failed: 'Task failed',
    download_task_canceled: 'Task canceled',
    download_task_suspended: 'Task suspended',
    download_task_paused: 'Task paused',
    download_task_pause_requested: 'Pause requested',
    download_task_resume_requested: 'Resume requested',
    download_task_cancel_requested: 'Cancel requested',
    download_task_retry_requested: 'Retry requested',
    download_task_restart_requested: 'Restart requested',
    download_task_deleted: 'Task deleted',
    download_task_error: 'Error reported',
    download_task_scrape_skipped: 'Uploaded without media scraping',
    download_task_cache_hit: 'Completed by instant transfer',
    download_task_cache_joined: 'Joined a download already in progress',
    download_task_cleanup_requested: 'Downloader cleanup requested',
    download_task_cleanup_completed: 'Downloader cleanup completed',
    download_resolve_started: 'Resolving source',
    download_resolve_completed: 'Source resolved',
    download_completed: 'Download completed',
    download_ingest_started: 'Ingest started',
    download_ingest_completed: 'Ingest completed',
    download_seeding_started: 'Seeding started',
    download_seeding_stopped: 'Seeding stopped',
  }
  return titles[action] ?? action.replace(/_/g, ' ')
}

function actionDetail(metadata: Record<string, unknown> | null): string | null {
  if (!metadata) return null
  if (typeof metadata.message === 'string') return metadata.message
  if (typeof metadata.reason === 'string') return metadata.reason
  const parts = [
    typeof metadata.engine === 'string' ? metadata.engine : null,
    typeof metadata.phase === 'string' ? metadata.phase : null,
    typeof metadata.infoHash === 'string' ? `infoHash ${metadata.infoHash}` : null,
    typeof metadata.trackerCount === 'number' ? `${metadata.trackerCount} trackers` : null,
    typeof metadata.seeders === 'number' ? `${metadata.seeders} seeders` : null,
    typeof metadata.peers === 'number' ? `${metadata.peers} peers` : null,
  ].filter(Boolean)
  if (parts.length > 0) return parts.join(' · ')
  if (typeof metadata.from === 'string' && typeof metadata.to === 'string') return `${metadata.from} -> ${metadata.to}`
  return null
}

function actionSeverity(action: string): DownloadTaskTimelineItem['severity'] {
  if (action.includes('failed') || action.includes('error')) return 'error'
  if (action.includes('suspended') || action.includes('offline') || action.includes('skipped')) return 'warning'
  if (action.includes('completed') || action === 'download_task_cache_hit') return 'success'
  return 'info'
}

function downloadTaskFromRecord(row: DownloadTaskRecord): DownloadTask {
  const runtime = parseTaskRuntime(row.runtime)
  const requestedBy =
    row.requestedByActorType && row.requestedByActorRef
      ? fallbackActorAttribution({
          type: row.requestedByActorType,
          ref: row.requestedByActorRef,
          issuer: row.requestedByActorIssuer ?? null,
        })
      : null
  return {
    id: row.id,
    orgId: row.orgId,
    createdBy: row.createdByUserId,
    requestedBy,
    spec: {
      source: {
        type: row.sourceType as DownloadTask['spec']['source']['type'],
        uri: row.sourceUri,
      },
      destination: {
        folder: row.targetFolder,
        name: row.displayName,
        listOnly: row.listOnly,
      },
      labels: {
        category: row.category,
        tags: parseStringArray(row.tags),
      },
    },
    status: {
      state: row.status as DownloadTask['status']['state'],
      attempt: row.attempt,
      assignment: row.assignedDownloaderId
        ? {
            downloaderId: row.assignedDownloaderId,
            assignedAt: row.assignedAt?.toISOString() ?? null,
            executor: fallbackActorAttribution({ type: 'device', ref: row.assignedDownloaderId, issuer: null }),
          }
        : null,
      progress: runtime?.progress ?? {
        download: { bytes: 0, totalBytes: null, bytesPerSecond: 0 },
        upload: { bytes: 0, totalBytes: null, bytesPerSecond: 0 },
      },
      billing: {
        state: row.billingStatus as DownloadTask['status']['billing']['state'],
        authorizedBytes: row.billingAuthorizedBytes,
        chargedBytes: row.billingChargedBytes,
        chargedCredits: row.billingChargedCredits,
      },
      output: row.resultObjectId ? { objectId: row.resultObjectId } : null,
      runtime,
      error: row.errorMessage ? { code: row.errorCode, message: row.errorMessage } : null,
      resolveStartedAt: row.resolveStartedAt?.toISOString() ?? null,
      resolveCompletedAt: row.resolveCompletedAt?.toISOString() ?? null,
      downloadCompletedAt: row.downloadCompletedAt?.toISOString() ?? null,
      ingestStartedAt: row.ingestStartedAt?.toISOString() ?? null,
      ingestCompletedAt: row.ingestCompletedAt?.toISOString() ?? null,
      seedingStartedAt: row.seedingStartedAt?.toISOString() ?? null,
      seedingStoppedAt: row.seedingStoppedAt?.toISOString() ?? null,
      startedAt: row.startedAt?.toISOString() ?? null,
      finishedAt: row.finishedAt?.toISOString() ?? null,
      updatedAt: row.updatedAt.toISOString(),
    },
    createdAt: row.createdAt.toISOString(),
  }
}

function parseStringArray(value: string): string[] {
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

export function parseTaskRuntime(value: string | null): DownloadTaskRuntime | null {
  if (!value) return null
  return downloadTaskRuntimeSchema.parse(JSON.parse(value))
}

function serializeTaskRuntime(runtime: DownloadTaskRuntime | null | undefined): string | null {
  return runtime && Object.keys(runtime).length > 0 ? JSON.stringify(runtime) : null
}
