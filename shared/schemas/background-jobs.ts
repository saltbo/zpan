import { z } from 'zod'
import { opaqueIdSchema } from './id'
import { refineObjectName } from './object-name'
import { torrentVerifyJobRequestSchema } from './torrents'

export const backgroundJobStatusSchema = z.enum(['queued', 'running', 'completed', 'failed', 'canceled'])
export type BackgroundJobStatusInput = z.infer<typeof backgroundJobStatusSchema>

export const backgroundJobTypeSchema = z.string().min(1).max(80)
export type BackgroundJobTypeInput = z.infer<typeof backgroundJobTypeSchema>

const matterIdSchema = opaqueIdSchema

export const archiveCompressJobRequestSchema = z.object({
  type: z.literal('archive_compress'),
  matterIds: z.array(matterIdSchema).min(1).max(200),
  targetFolder: z.string().optional(),
  outputName: z.string().min(1).max(255).superRefine(refineObjectName).optional(),
})

export const archiveExtractJobRequestSchema = z.object({
  type: z.literal('archive_extract'),
  matterId: matterIdSchema,
  targetFolder: z.string().optional(),
})

export const mediaLibraryScanJobRequestSchema = z.object({
  type: z.literal('media_library_scan'),
  libraryId: opaqueIdSchema,
})

// The job types a client may create through POST /api/background-jobs.
export const createBackgroundJobRequestSchema = z.discriminatedUnion('type', [
  archiveCompressJobRequestSchema,
  archiveExtractJobRequestSchema,
])

// Every request a queued job can carry. Media library scans are created through
// /api/media-libraries and the sweep, never through the generic jobs endpoint.
export const backgroundJobRequestSchema = z.discriminatedUnion('type', [
  archiveCompressJobRequestSchema,
  archiveExtractJobRequestSchema,
  mediaLibraryScanJobRequestSchema,
  torrentVerifyJobRequestSchema,
])

export type ArchiveCompressJobRequest = z.infer<typeof archiveCompressJobRequestSchema>
export type ArchiveExtractJobRequest = z.infer<typeof archiveExtractJobRequestSchema>
export type CreateBackgroundJobRequest = z.infer<typeof createBackgroundJobRequestSchema>
export type MediaLibraryScanJobRequest = z.infer<typeof mediaLibraryScanJobRequestSchema>
export type BackgroundJobRequest = z.infer<typeof backgroundJobRequestSchema>

export const listBackgroundJobsQuerySchema = z.object({
  status: backgroundJobStatusSchema.optional(),
  type: backgroundJobTypeSchema.optional(),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  pageToken: z.string().min(1).optional(),
})

export type ListBackgroundJobsQuery = z.infer<typeof listBackgroundJobsQuerySchema>
