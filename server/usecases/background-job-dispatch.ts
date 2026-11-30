// Sends a stored job's queue message. A job whose message was never sent would
// stay queued forever, counted as active, since nothing runs or finishes it, so
// a failed send fails the job before the error reaches the caller.

import type { BackgroundJobMessage, BackgroundJobQueue, BackgroundJobRepo } from './ports'

export const UNSENT_JOB_MESSAGE = 'The job could not be queued'

export async function dispatchBackgroundJob(
  deps: { backgroundJobs: BackgroundJobRepo; jobQueue: BackgroundJobQueue },
  message: BackgroundJobMessage,
): Promise<void> {
  try {
    await deps.jobQueue.dispatch(message)
  } catch (error) {
    await deps.backgroundJobs.failMany([{ orgId: message.orgId, id: message.jobId }], UNSENT_JOB_MESSAGE)
    throw error
  }
}
