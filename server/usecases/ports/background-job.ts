import type { BackgroundJob, BackgroundJobProgress, BackgroundJobStatus, BackgroundJobType } from '@shared/types'

export type BackgroundJobMetadata = Record<string, unknown>

export type CreateBackgroundJobInput = {
  orgId: string
  userId: string
  type: BackgroundJobType
  targetFolder?: string | null
  targetPath?: string | null
  metadata?: BackgroundJobMetadata | null
  progress?: Partial<BackgroundJobProgress>
  retryable?: boolean
  cancelable?: boolean
}

export type ListBackgroundJobsOptions = {
  status?: BackgroundJobStatus
  type?: string
  pageSize: number
  after?: { createdAt: Date; id: string }
}

export type UpdateBackgroundJobInput = {
  status?: BackgroundJobStatus
  progress?: Partial<BackgroundJobProgress>
  errorMessage?: string | null
  resultMetadata?: BackgroundJobMetadata | null
  retryable?: boolean
  cancelable?: boolean
  startedAt?: Date | null
  finishedAt?: Date | null
}

export class BackgroundJobError extends Error {
  constructor(
    readonly code: 'not_found' | 'not_cancelable' | 'not_retryable',
    message = code,
  ) {
    super(message)
    this.name = 'BackgroundJobError'
  }
}

export interface BackgroundJobRepo {
  create(input: CreateBackgroundJobInput): Promise<BackgroundJob>
  // One atomic write for all jobs. A job that a unique index on active jobs
  // rejects, because an equal job is already queued or running, is skipped;
  // returns the created jobs in input order.
  createMany(inputs: readonly CreateBackgroundJobInput[]): Promise<BackgroundJob[]>
  // Fails the jobs that are still queued, in one write: their queue messages
  // were never sent, so nothing would ever run or finish them.
  failMany(jobs: ReadonlyArray<{ orgId: string; id: string }>, errorMessage: string): Promise<void>
  list(
    orgId: string,
    opts: ListBackgroundJobsOptions,
  ): Promise<{ items: BackgroundJob[]; nextBoundary: { createdAt: Date; id: string } | null }>
  activeSummary(orgId: string): Promise<{ count: number; fingerprint: string }>
  get(orgId: string, id: string): Promise<BackgroundJob>
  update(orgId: string, id: string, input: UpdateBackgroundJobInput): Promise<BackgroundJob>
  cancel(orgId: string, id: string): Promise<BackgroundJob>
  retry(orgId: string, id: string): Promise<BackgroundJob>
}
