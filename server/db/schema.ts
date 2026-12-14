import { sql } from 'drizzle-orm'
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import type { MatterMetadata } from '../../shared/schemas/matter-metadata'
import { organization } from './auth-schema'

export const matters = sqliteTable(
  'matters',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull(),
    alias: text('alias').notNull().unique(),
    name: text('name').notNull(),
    type: text('type').notNull(),
    size: integer('size').default(0),
    dirtype: integer('dirtype').default(0),
    parent: text('parent').notNull().default(''),
    object: text('object').notNull().default(''),
    storageId: text('storage_id').notNull(),
    status: text('status').notNull().default('draft'), // draft, active
    trashedAt: integer('trashed_at'), // null = live, epoch ms = in trash (soft delete)
    purgedAt: integer('purged_at'), // null = retained/billable, epoch ms = content permanently removed
    createdByActorType: text('created_by_actor_type'),
    createdByActorRef: text('created_by_actor_ref'),
    createdByActorIssuer: text('created_by_actor_issuer'),
    // The download task whose upload token created this matter; that token may
    // delete only the files its own task created.
    createdByTaskId: text('created_by_task_id'),
    // File metadata keyed by namespace (shared/schemas/matter-metadata.ts).
    metadata: text('metadata', { mode: 'json' }).$type<MatterMetadata>(),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => [
    // The Movies and TV views list live matters by media kind, newest first.
    index('matters_media_kind_idx')
      .on(t.orgId, sql`${t.metadata} ->> '$.media.kind'`, sql`${t.createdAt} desc`, sql`${t.id} desc`)
      .where(sql`${t.status} = 'active' AND ${t.trashedAt} IS NULL AND ${t.purgedAt} IS NULL`),
    index('matters_status_dir_created_idx').on(t.status, t.dirtype, t.createdAt),
    index('matters_webdav_path_idx').on(t.orgId, t.parent, t.name, t.status, t.trashedAt, t.purgedAt),
    index('matters_webdav_children_idx').on(
      t.orgId,
      t.parent,
      t.status,
      t.trashedAt,
      t.purgedAt,
      sql`${t.dirtype} desc`,
      t.name,
    ),
    index('matters_list_page_idx').on(
      t.orgId,
      t.parent,
      t.status,
      t.trashedAt,
      t.purgedAt,
      sql`${t.dirtype} desc`,
      t.createdAt,
      t.id,
    ),
    index('matters_trash_page_idx').on(t.orgId, t.status, t.purgedAt, t.trashedAt, t.createdAt, t.id),
    // Counts references to a torrent's objects (`bt/…`) without a scan.
    index('matters_storage_object_idx').on(t.storageId, t.object),
  ],
)

export const webdavDeadProperties = sqliteTable(
  'webdav_dead_properties',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull(),
    resourcePath: text('resource_path').notNull(),
    namespace: text('namespace').notNull(),
    name: text('name').notNull(),
    value: text('value').notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    uniqueIndex('webdav_dead_properties_resource_prop_uniq').on(t.orgId, t.resourcePath, t.namespace, t.name),
    index('webdav_dead_properties_resource_idx').on(t.orgId, t.resourcePath),
  ],
)

export const webdavLocks = sqliteTable(
  'webdav_locks',
  {
    id: text('id').primaryKey(),
    token: text('token').notNull().unique(), // WebDAV opaquelocktoken URI value
    orgId: text('org_id').notNull(),
    resourcePath: text('resource_path').notNull(),
    owner: text('owner').notNull().default(''),
    depth: text('depth').notNull().default('infinity'),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    index('webdav_locks_resource_idx').on(t.orgId, t.resourcePath),
    index('webdav_locks_expires_idx').on(t.expiresAt),
  ],
)

export const storages = sqliteTable('storages', {
  id: text('id').primaryKey(),
  provider: text('provider').notNull().default(''),
  bucket: text('bucket').notNull(),
  endpoint: text('endpoint').notNull(),
  region: text('region').notNull().default('auto'),
  accessKey: text('access_key').notNull(),
  secretKey: text('secret_key').notNull(),
  filePath: text('file_path').notNull().default(''),
  // Legacy v1 public-bucket setting. Kept physically for downgrade safety;
  // it is intentionally absent from the storage API and runtime S3 gateway.
  customHost: text('custom_host').default(''),
  capacity: integer('capacity').notNull().default(0),
  egressCreditBillingEnabled: integer('egress_credit_billing_enabled', { mode: 'boolean' }).notNull().default(false),
  egressCreditUnitBytes: integer('egress_credit_unit_bytes').notNull().default(104857600),
  egressCreditPerUnit: integer('egress_credit_per_unit').notNull().default(1),
  forcePathStyle: integer('force_path_style', { mode: 'boolean' }).notNull().default(true),
  used: integer('used').notNull().default(0),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  status: text('status').notNull().default('unknown'),
  statusReason: text('status_reason'),
  statusCheckedAt: integer('status_checked_at', { mode: 'timestamp_ms' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
})

export const orgQuotas = sqliteTable(
  'org_quotas',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull(),
    quota: integer('quota').notNull().default(0),
    used: integer('used').notNull().default(0),
    trafficQuota: integer('traffic_quota').notNull().default(0),
    trafficUsed: integer('traffic_used').notNull().default(0),
    trafficPeriod: text('traffic_period').notNull().default('1970-01'),
  },
  (t) => [uniqueIndex('org_quotas_org_uniq').on(t.orgId)],
)

export const storageUsageBreakdowns = sqliteTable(
  'storage_usage_breakdowns',
  {
    orgId: text('org_id').notNull(),
    category: text('category').notNull(),
    bytes: integer('bytes').notNull().default(0),
    fileCount: integer('file_count').notNull().default(0),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    uniqueIndex('storage_usage_breakdowns_org_category_uniq').on(t.orgId, t.category),
    index('storage_usage_breakdowns_org_idx').on(t.orgId),
  ],
)

export const cloudTrafficReports = sqliteTable(
  'cloud_traffic_reports',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull(),
    period: text('period').notNull(),
    source: text('source').notNull(),
    sourceId: text('source_id').notNull(),
    eventId: text('event_id').notNull(),
    bytes: integer('bytes').notNull(),
    storageId: text('storage_id'),
    unitBytes: integer('unit_bytes'),
    creditsPerUnit: integer('credits_per_unit'),
    status: text('status').notNull(),
    error: text('error'),
    attemptCount: integer('attempt_count').notNull().default(0),
    nextRetryAt: integer('next_retry_at', { mode: 'timestamp_ms' }),
    issuedAt: integer('issued_at', { mode: 'timestamp_ms' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    uniqueIndex('cloud_traffic_reports_event_uniq').on(t.eventId),
    index('cloud_traffic_reports_org_period_idx').on(t.orgId, t.period),
    index('cloud_traffic_reports_status_idx').on(t.status),
    index('cloud_traffic_reports_retry_idx').on(t.status, t.nextRetryAt, t.createdAt),
    index('cloud_traffic_reports_issued_idx').on(t.issuedAt),
    index('cloud_traffic_reports_updated_idx').on(t.updatedAt),
  ],
)

export const orgQuotaEntitlements = sqliteTable(
  'org_quota_entitlements',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull(),
    resourceType: text('resource_type').notNull(),
    entitlementType: text('entitlement_type').notNull().default('grant'),
    source: text('source').notNull(),
    sourceId: text('source_id').notNull(),
    bytes: integer('bytes').notNull(),
    startsAt: integer('starts_at', { mode: 'timestamp_ms' }).notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }),
    status: text('status').notNull(),
    metadata: text('metadata'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    index('org_quota_entitlements_org_resource_idx').on(t.orgId, t.resourceType, t.status),
    index('org_quota_entitlements_org_type_idx').on(t.orgId, t.resourceType, t.entitlementType, t.status),
    uniqueIndex('org_quota_entitlements_source_resource_uniq').on(t.source, t.sourceId, t.resourceType),
  ],
)

export const webhookEvents = sqliteTable(
  'webhook_events',
  {
    id: text('id').primaryKey(),
    source: text('source').notNull().default('cloud'),
    eventId: text('event_id').notNull(),
    eventType: text('event_type').notNull().default('order.quota_changed'),
    payloadHash: text('payload_hash').notNull(),
    rawPayload: text('raw_payload').notNull(),
    status: text('status').notNull(),
    error: text('error'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    processedAt: integer('processed_at', { mode: 'timestamp_ms' }),
  },
  (t) => [
    uniqueIndex('webhook_events_source_event_uniq').on(t.source, t.eventId),
    index('webhook_events_source_created_idx').on(t.source, t.createdAt),
    index('webhook_events_status_idx').on(t.status),
    index('webhook_events_processed_idx').on(t.processedAt),
  ],
)

export const x402CapacityPurchaseIntents = sqliteTable(
  'x402_capacity_purchase_intents',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull(),
    resourceId: text('resource_id').notNull(),
    requestHash: text('request_hash').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    cloudOrderId: text('cloud_order_id'),
    cloudAttemptId: text('cloud_attempt_id'),
    status: text('status').notNull().default('created'),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    uniqueIndex('x402_capacity_purchase_intents_org_request_uniq').on(t.orgId, t.resourceId, t.requestHash),
    uniqueIndex('x402_capacity_purchase_intents_org_idempotency_uniq').on(t.orgId, t.idempotencyKey),
    index('x402_capacity_purchase_intents_attempt_idx').on(t.cloudAttemptId),
  ],
)

export const inviteCodes = sqliteTable('invite_codes', {
  id: text('id').primaryKey(),
  code: text('code').notNull().unique(),
  createdBy: text('created_by').notNull(),
  usedBy: text('used_by'),
  usedAt: integer('used_at', { mode: 'timestamp' }),
  expiresAt: integer('expires_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
})

export const siteInvitations = sqliteTable(
  'site_invitations',
  {
    id: text('id').primaryKey(),
    email: text('email').notNull(),
    token: text('token').notNull().unique(),
    invitedBy: text('invited_by').notNull(),
    acceptedBy: text('accepted_by'),
    acceptedAt: integer('accepted_at', { mode: 'timestamp' }),
    revokedBy: text('revoked_by'),
    revokedAt: integer('revoked_at', { mode: 'timestamp' }),
    expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => [
    index('site_invitations_email_idx').on(t.email),
    index('site_invitations_created_idx').on(t.createdAt),
    index('site_invitations_expires_idx').on(t.expiresAt),
  ],
)

export const systemOptions = sqliteTable('system_options', {
  key: text('key').primaryKey(),
  value: text('value').notNull().default(''),
})

export const licenseBindings = sqliteTable(
  'license_bindings',
  {
    id: text('id').primaryKey(),
    cloudBindingId: text('cloud_binding_id').notNull(),
    cloudStoreId: text('cloud_store_id'),
    instanceId: text('instance_id').notNull(),
    cloudAccountId: text('cloud_account_id').notNull(),
    cloudAccountEmail: text('cloud_account_email'),
    status: text('status').notNull(),
    refreshToken: text('refresh_token'),
    cachedCertificate: text('cached_certificate'),
    cachedCertificateExpiresAt: integer('cached_certificate_expires_at'),
    boundAt: integer('bound_at').notNull(),
    disconnectedAt: integer('disconnected_at'),
    lastRefreshAt: integer('last_refresh_at'),
    lastRefreshError: text('last_refresh_error'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('license_bindings_active_uniq').on(t.status).where(sql`status = 'active'`),
    index('license_bindings_cloud_binding_idx').on(t.cloudBindingId),
    index('license_bindings_instance_idx').on(t.instanceId),
  ],
)

export const teamInviteLinks = sqliteTable('team_invite_links', {
  id: text('id').primaryKey(),
  token: text('token').notNull().unique(),
  organizationId: text('organization_id').notNull(),
  role: text('role').notNull().default('member'),
  inviterId: text('inviter_id').notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' }),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
})

export const notifications = sqliteTable(
  'notifications',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    type: text('type').notNull(), // e.g. 'share_received'
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    refType: text('ref_type'), // e.g. 'share'
    refId: text('ref_id'),
    metadata: text('metadata'), // JSON string for extra context
    readAt: integer('read_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => [
    index('notifications_user_created_idx').on(t.userId, t.createdAt),
    index('notifications_user_read_idx').on(t.userId, t.readAt),
    index('notifications_user_page_idx').on(t.userId, t.readAt, t.createdAt, t.id),
  ],
)

export const backgroundJobs = sqliteTable(
  'background_jobs',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull(),
    userId: text('user_id').notNull(),
    type: text('type').notNull(),
    status: text('status').notNull(),
    targetFolder: text('target_folder'),
    targetPath: text('target_path'),
    metadata: text('metadata'),
    inputBytes: integer('input_bytes').notNull().default(0),
    outputBytes: integer('output_bytes').notNull().default(0),
    processedBytes: integer('processed_bytes').notNull().default(0),
    fileCount: integer('file_count').notNull().default(0),
    currentFilename: text('current_filename'),
    errorMessage: text('error_message'),
    resultMetadata: text('result_metadata'),
    retryable: integer('retryable', { mode: 'boolean' }).notNull().default(false),
    cancelable: integer('cancelable', { mode: 'boolean' }).notNull().default(true),
    retriedFromJobId: text('retried_from_job_id'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
    startedAt: integer('started_at', { mode: 'timestamp_ms' }),
    finishedAt: integer('finished_at', { mode: 'timestamp_ms' }),
  },
  (t) => [
    index('background_jobs_org_created_idx').on(t.orgId, t.createdAt),
    index('background_jobs_org_status_idx').on(t.orgId, t.status),
    index('background_jobs_org_type_idx').on(t.orgId, t.type),
    index('background_jobs_created_idx').on(t.createdAt),
    index('background_jobs_org_page_idx').on(t.orgId, t.createdAt, t.id),
    // One active scan per media library: a second enqueue loses the insert
    // instead of starting a scan whose index the first one orphans. Also
    // serves the scan lease lookup and its expiry.
    uniqueIndex('background_jobs_active_media_library_scan_uniq')
      .on(sql`${t.metadata} ->> '$.libraryId'`)
      .where(sql`${t.type} = 'media_library_scan' AND ${t.status} IN ('queued', 'running')`),
  ],
)

// A folder whose subtree ZPan indexes into <folder>/library.json. Keyed by
// the folder's matter id so renames and moves keep the library attached.
export const mediaLibraries = sqliteTable(
  'media_libraries',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    folderId: text('folder_id').notNull(),
    // Feed format and subtree fingerprint of the last scan attempt
    // (mediaLibraryScanFingerprint); the sweep rescans when it differs.
    fingerprint: text('fingerprint'),
    lastScannedAt: integer('last_scanned_at', { mode: 'timestamp_ms' }),
    // Digest of the feed the last scan wrote, without its generatedAt, and the
    // version of the index that write left (object, size, updated_at). A scan
    // whose feed hashes the same skips the write unless the index changed
    // since, as by a hand edit.
    indexDigest: text('index_digest'),
    indexVersion: text('index_version'),
    createdByUserId: text('created_by_user_id').notNull(),
    createdByActorType: text('created_by_actor_type').notNull(),
    createdByActorRef: text('created_by_actor_ref'),
    createdByActorIssuer: text('created_by_actor_issuer'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    uniqueIndex('media_libraries_org_folder_uniq').on(t.orgId, t.folderId),
    index('media_libraries_org_page_idx').on(t.orgId, t.createdAt, t.id),
  ],
)

export const downloaders = sqliteTable(
  'downloaders',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull(),
    tokenJti: text('token_jti').notNull().unique(),
    status: text('status').notNull().default('offline'),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    version: text('version').notNull().default('unknown'),
    hostname: text('hostname').notNull().default('unknown'),
    platform: text('platform').notNull().default('unknown'),
    arch: text('arch').notNull().default('unknown'),
    engine: text('engine').notNull().default('http'),
    capabilities: text('capabilities').notNull().default('[]'),
    maxConcurrentTasks: integer('max_concurrent_tasks').notNull().default(1),
    currentTasks: integer('current_tasks').notNull().default(0),
    downloadBps: integer('download_bps').notNull().default(0),
    uploadBps: integer('upload_bps').notNull().default(0),
    freeDiskBytes: integer('free_disk_bytes').notNull().default(0),
    remoteDownloadCreditBillingEnabled: integer('remote_download_credit_billing_enabled', {
      mode: 'boolean',
    })
      .notNull()
      .default(false),
    remoteDownloadCreditUnitBytes: integer('remote_download_credit_unit_bytes').notNull().default(104857600),
    remoteDownloadCreditPerUnit: integer('remote_download_credit_per_unit').notNull().default(1),
    lastHeartbeatAt: integer('last_heartbeat_at', { mode: 'timestamp_ms' }),
    createdBy: text('created_by').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    index('downloaders_status_idx').on(t.status),
    index('downloaders_enabled_idx').on(t.enabled),
    index('downloaders_created_idx').on(t.createdAt),
  ],
)

export const downloadTasks = sqliteTable(
  'download_tasks',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull(),
    createdByUserId: text('created_by_user_id').notNull(),
    requestedByActorType: text('requested_by_actor_type'),
    requestedByActorRef: text('requested_by_actor_ref'),
    requestedByActorIssuer: text('requested_by_actor_issuer'),
    sourceType: text('source_type').notNull(),
    sourceUri: text('source_uri').notNull(),
    displayName: text('display_name'),
    targetFolder: text('target_folder').notNull().default(''),
    category: text('category'),
    tags: text('tags').notNull().default('[]'),
    assignedDownloaderId: text('assigned_downloader_id'),
    status: text('status').notNull(),
    attempt: integer('attempt').notNull().default(1),
    billingAuthorizedBytes: integer('billing_authorized_bytes').notNull().default(0),
    billingChargedBytes: integer('billing_charged_bytes').notNull().default(0),
    billingChargedCredits: integer('billing_charged_credits').notNull().default(0),
    billingStatus: text('billing_status').notNull().default('none'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    resultObjectId: text('result_object_id'),
    runtime: text('runtime'),
    events: text('events').notNull().default('[]'),
    resolveStartedAt: integer('resolve_started_at', { mode: 'timestamp_ms' }),
    resolveCompletedAt: integer('resolve_completed_at', { mode: 'timestamp_ms' }),
    downloadCompletedAt: integer('download_completed_at', { mode: 'timestamp_ms' }),
    ingestStartedAt: integer('ingest_started_at', { mode: 'timestamp_ms' }),
    ingestCompletedAt: integer('ingest_completed_at', { mode: 'timestamp_ms' }),
    seedingStartedAt: integer('seeding_started_at', { mode: 'timestamp_ms' }),
    seedingStoppedAt: integer('seeding_stopped_at', { mode: 'timestamp_ms' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
    assignedAt: integer('assigned_at', { mode: 'timestamp_ms' }),
    startedAt: integer('started_at', { mode: 'timestamp_ms' }),
    finishedAt: integer('finished_at', { mode: 'timestamp_ms' }),
    deletedAt: integer('deleted_at', { mode: 'timestamp_ms' }),
    // Torrents (ADR 0019): the v1 infoHash once known, the
    // torrent this task fills or waits for, and its role: 'fill' for the task
    // whose download is the torrent's first, 'join' while it waits for another
    // task's download. A StremThru add's task is list-only: it downloads the
    // torrent for Torrents lists alone and writes no drive rows.
    infoHash: text('info_hash'),
    torrentId: text('torrent_id'),
    torrentRole: text('torrent_role'),
    listOnly: integer('list_only', { mode: 'boolean' }).notNull().default(false),
  },
  (t) => [
    index('download_tasks_torrent_idx').on(t.torrentId, t.status),
    index('download_tasks_org_created_idx').on(t.orgId, t.createdAt),
    index('download_tasks_org_status_idx').on(t.orgId, t.status),
    index('download_tasks_org_category_idx').on(t.orgId, t.category),
    index('download_tasks_org_tags_idx').on(t.orgId, t.tags),
    index('download_tasks_downloader_idx').on(t.assignedDownloaderId, t.status),
    index('download_tasks_created_idx').on(t.createdAt),
    index('download_tasks_finished_idx').on(t.finishedAt),
    index('download_tasks_org_deleted_created_idx').on(t.orgId, t.deletedAt, t.createdAt),
    index('download_tasks_org_page_idx').on(t.orgId, t.deletedAt, t.createdAt, t.id),
    index('download_tasks_downloader_page_idx').on(t.assignedDownloaderId, t.deletedAt, t.createdAt, t.id),
  ],
)

export const objectUploadSessions = sqliteTable(
  'object_upload_sessions',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull(),
    objectId: text('object_id').notNull(),
    storageId: text('storage_id').notNull(),
    storageKey: text('storage_key').notNull(),
    uploadId: text('upload_id'), // null for a single-PutObject (≤5 GiB) session; set for multipart
    partSize: integer('part_size').notNull(),
    onConflict: text('on_conflict').notNull().default('fail'), // strategy captured at create, applied at completion
    status: text('status').notNull(),
    createdBy: text('created_by').notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    index('object_upload_sessions_object_idx').on(t.orgId, t.objectId),
    index('object_upload_sessions_expires_idx').on(t.expiresAt),
  ],
)

export const remoteDownloadUsageReports = sqliteTable(
  'remote_download_usage_reports',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull(),
    downloaderId: text('downloader_id').notNull(),
    taskId: text('task_id').notNull(),
    eventId: text('event_id').notNull().unique(),
    unitIndex: integer('unit_index').notNull(),
    unitBytes: integer('unit_bytes').notNull(),
    creditsPerUnit: integer('credits_per_unit').notNull(),
    status: text('status').notNull(),
    error: text('error'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    uniqueIndex('remote_download_usage_task_unit_uniq').on(t.taskId, t.unitIndex),
    index('remote_download_usage_org_idx').on(t.orgId),
    index('remote_download_usage_status_idx').on(t.status),
    index('remote_download_usage_created_idx').on(t.createdAt),
  ],
)

export const announcements = sqliteTable(
  'announcements',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    status: text('status').notNull().default('draft'),
    priority: integer('priority').notNull().default(0),
    publishedAt: integer('published_at', { mode: 'timestamp' }),
    expiresAt: integer('expires_at', { mode: 'timestamp' }),
    createdBy: text('created_by').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => [
    index('announcements_status_priority_idx').on(t.status, t.priority),
    index('announcements_published_idx').on(t.publishedAt),
  ],
)

export const auditEvents = sqliteTable(
  'audit_events',
  {
    id: text('id').primaryKey(),
    eventKey: text('event_key').unique(),
    orgId: text('org_id').notNull(),
    userId: text('user_id'),
    action: text('action').notNull(), // 'upload', 'create', 'delete', 'rename', 'move', 'restore'
    targetType: text('target_type').notNull(), // 'file', 'folder'
    targetId: text('target_id'),
    targetName: text('target_name').notNull(),
    metadata: text('metadata'), // JSON
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
    actorType: text('actor_type'),
    actorRef: text('actor_ref'),
    actorIssuer: text('actor_issuer'),
  },
  (t) => [
    index('audit_events_org_created_idx').on(t.orgId, t.createdAt),
    index('audit_events_user_created_idx').on(t.userId, t.createdAt),
    index('audit_events_action_created_idx').on(t.action, t.createdAt),
    index('audit_events_target_created_idx').on(t.targetType, t.targetId, t.createdAt),
    index('audit_events_created_idx').on(t.createdAt),
  ],
)

export const resourceChanges = sqliteTable(
  'resource_changes',
  {
    sequence: integer('sequence').primaryKey({ autoIncrement: true }),
    scopeType: text('scope_type').notNull(),
    scopeId: text('scope_id').notNull(),
    resourceType: text('resource_type').notNull(),
    resourceId: text('resource_id').notNull(),
    changeType: text('change_type').notNull(),
    action: text('action'),
    metadata: text('metadata'),
    occurredAt: integer('occurred_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    index('resource_changes_scope_sequence_idx').on(t.scopeType, t.scopeId, t.sequence),
    index('resource_changes_resource_sequence_idx').on(t.resourceType, t.resourceId, t.sequence),
    index('resource_changes_occurred_idx').on(t.occurredAt),
  ],
)

export const objectChangePositions = sqliteTable('object_change_positions', {
  orgId: text('org_id').primaryKey(),
  head: integer('head').notNull(),
  floor: integer('floor').notNull().default(0),
})

export const objectChanges = sqliteTable(
  'object_changes',
  {
    orgId: text('org_id').notNull(),
    sequence: integer('sequence').notNull(),
    objectId: text('object_id').notNull(),
    occurredAt: integer('occurred_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.sequence] }), index('object_changes_occurred_idx').on(t.occurredAt)],
)

export const statsRollupsHourly = sqliteTable(
  'stats_rollups_hourly',
  {
    id: text('id').primaryKey(),
    bucketStart: integer('bucket_start', { mode: 'timestamp_ms' }).notNull(),
    orgId: text('org_id').notNull().default(''),
    metricKey: text('metric_key').notNull(),
    dimensionKey: text('dimension_key').notNull().default(''),
    dimensionValue: text('dimension_value').notNull().default(''),
    count: integer('count').notNull().default(0),
    bytes: integer('bytes').notNull().default(0),
    uniqueCount: integer('unique_count').notNull().default(0),
    metadata: text('metadata'),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    uniqueIndex('stats_rollups_hourly_bucket_metric_dim_uniq').on(
      t.bucketStart,
      t.orgId,
      t.metricKey,
      t.dimensionKey,
      t.dimensionValue,
    ),
    index('stats_rollups_hourly_metric_bucket_idx').on(t.metricKey, t.bucketStart),
    index('stats_rollups_hourly_dimension_bucket_idx').on(t.metricKey, t.dimensionKey, t.bucketStart),
  ],
)

export const storageUsageLedger = sqliteTable(
  'storage_usage_ledger',
  {
    id: text('id').primaryKey(),
    eventKey: text('event_key').notNull().unique(),
    orgId: text('org_id').notNull(),
    storageId: text('storage_id').notNull(),
    resourceType: text('resource_type').notNull(),
    resourceId: text('resource_id').notNull(),
    deltaBytes: integer('delta_bytes').notNull(),
    reason: text('reason').notNull(),
    occurredAt: integer('occurred_at', { mode: 'timestamp_ms' }).notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    index('storage_usage_ledger_occurred_idx').on(t.occurredAt),
    index('storage_usage_ledger_org_occurred_idx').on(t.orgId, t.occurredAt),
    index('storage_usage_ledger_storage_occurred_idx').on(t.storageId, t.occurredAt),
  ],
)

export const shares = sqliteTable(
  'shares',
  {
    id: text('id').primaryKey(),
    token: text('token').notNull().unique(),
    kind: text('kind').notNull(), // 'landing' | 'direct'
    matterId: text('matter_id').notNull(),
    orgId: text('org_id').notNull(),
    creatorId: text('creator_id').notNull(),
    passwordHash: text('password_hash'),
    expiresAt: integer('expires_at', { mode: 'timestamp' }),
    downloadLimit: integer('download_limit'),
    views: integer('views').notNull().default(0),
    downloads: integer('downloads').notNull().default(0),
    // Inline previews served from the landing page; bounded per allowed download.
    previews: integer('previews').notNull().default(0),
    status: text('status').notNull().default('active'), // 'active' | 'revoked'
    private: integer('private', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => [
    index('shares_creator_status_created_idx').on(t.creatorId, t.status, t.createdAt, t.id),
    index('shares_creator_private_created_idx').on(t.creatorId, t.private, t.createdAt),
    index('shares_created_idx').on(t.createdAt),
  ],
)

export const shareRecipients = sqliteTable(
  'share_recipients',
  {
    id: text('id').primaryKey(),
    shareId: text('share_id').notNull(),
    recipientUserId: text('recipient_user_id'),
    recipientEmail: text('recipient_email'),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => [
    index('share_recipients_share_id_idx').on(t.shareId),
    index('share_recipients_user_id_idx').on(t.recipientUserId),
    index('share_recipients_email_idx').on(t.recipientEmail),
  ],
)

// image_hosting_configs — per-org singleton; row exists => feature enabled
export const imageHostingConfigs = sqliteTable('image_hosting_configs', {
  orgId: text('org_id')
    .primaryKey()
    .references(() => organization.id, { onDelete: 'cascade' }),
  customDomain: text('custom_domain').unique(),
  domainProvider: text('domain_provider'),
  providerHostnameId: text('provider_hostname_id'),
  domainStatus: text('domain_status'),
  domainError: text('domain_error'),
  verificationToken: text('verification_token'),
  domainLastCheckedAt: integer('domain_last_checked_at', { mode: 'timestamp_ms' }),
  domainVerifiedAt: integer('domain_verified_at', { mode: 'timestamp_ms' }),
  refererAllowlist: text('referer_allowlist'), // JSON array of strings; null/empty => allow all
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
})

// image_hostings — one row per hosted image
export const imageHostings = sqliteTable(
  'image_hostings',
  {
    id: text('id').primaryKey(), // 13-character Base62 ID
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    token: text('token').notNull().unique(), // i + 11 random Base62 characters
    path: text('path').notNull(), // virtual path e.g. "blog/2026/04/shot.png"
    storageId: text('storage_id')
      .notNull()
      .references(() => storages.id),
    storageKey: text('storage_key').notNull(), // "ih/<orgId>/<id>.<ext>"
    size: integer('size').notNull(),
    mime: text('mime').notNull(),
    width: integer('width'),
    height: integer('height'),
    status: text('status').notNull().default('draft'), // 'draft' | 'active'
    purgedAt: integer('purged_at'),
    accessCount: integer('access_count').notNull().default(0),
    lastAccessedAt: integer('last_accessed_at', { mode: 'timestamp_ms' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    uniqueIndex('image_hostings_org_path_uniq').on(t.orgId, t.path).where(sql`${t.purgedAt} IS NULL`),
    index('image_hostings_org_created_idx').on(t.orgId, t.createdAt),
    index('image_hostings_page_idx').on(t.orgId, t.status, t.purgedAt, t.createdAt, t.id),
    index('image_hostings_token_idx').on(t.token),
  ],
)

// torrents — one row per torrent on the instance (ADR 0019)
export const torrents = sqliteTable(
  'torrents',
  {
    id: text('id').primaryKey(),
    infoHash: text('info_hash').notNull().unique(), // lowercase hex v1 infoHash
    storageId: text('storage_id')
      .notNull()
      .references(() => storages.id),
    name: text('name').notNull(),
    totalSize: integer('total_size').notNull(),
    fileCount: integer('file_count').notNull(),
    private: integer('private', { mode: 'boolean' }).notNull().default(false),
    status: text('status').notNull(), // downloading | verifying | ready | invalid | evicting
    verified: text('verified'), // full | sampled, set when verification passes
    sourceTaskId: text('source_task_id'),
    sourceDownloaderId: text('source_downloader_id'),
    lastAccessedAt: integer('last_accessed_at', { mode: 'timestamp_ms' }).notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    index('torrents_status_accessed_idx').on(t.status, t.lastAccessedAt),
    index('torrents_storage_idx').on(t.storageId),
  ],
)

// torrent_files — one row per entry of a torrent as its first download uploaded
// it (ADR 0019): its files, the scraper's sidecars, and the
// folders the scraper placed files in. Padding files get none.
export const torrentFiles = sqliteTable(
  'torrent_files',
  {
    id: text('id').primaryKey(),
    torrentId: text('torrent_id')
      .notNull()
      .references(() => torrents.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(), // file | sidecar | folder
    fileIdx: integer('file_idx'), // file: position in the info dictionary
    path: text('path'), // file: path inside the torrent
    layoutPath: text('layout_path').notNull(), // where the first download put it, relative to the task folder
    size: integer('size').notNull().default(0),
    mime: text('mime').notNull().default(''),
    storageId: text('storage_id').notNull(),
    objectKey: text('object_key'), // bt/<infoHash>/<id>; null for folders
    media: text('media', { mode: 'json' }).$type<Record<string, unknown>>(), // the file metadata `media` object, sidecars named by torrent_files ids
    uploadedAt: integer('uploaded_at', { mode: 'timestamp_ms' }), // set when the download completes the object
  },
  (t) => [
    uniqueIndex('torrent_files_torrent_idx_uniq').on(t.torrentId, t.fileIdx),
    index('torrent_files_torrent_layout_idx').on(t.torrentId, t.layoutPath),
    uniqueIndex('torrent_files_storage_object_uniq').on(t.storageId, t.objectKey),
  ],
)

// torrent_stream_chunks — whole pieces of a downloading torrent that its filling
// downloader uploaded ahead of the files, verified against the info dictionary,
// so players stream it before it is ready (ADR 0022). Each
// object holds the torrent's concatenated bytes of pieces
// [first_piece, first_piece + piece_count).
export const torrentStreamChunks = sqliteTable(
  'torrent_stream_chunks',
  {
    id: text('id').primaryKey(),
    torrentId: text('torrent_id')
      .notNull()
      .references(() => torrents.id, { onDelete: 'cascade' }),
    firstPiece: integer('first_piece').notNull(),
    pieceCount: integer('piece_count').notNull(),
    objectKey: text('object_key').notNull(), // bt/<infoHash>/stream/<first_piece>-<piece_count>
    size: integer('size').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [uniqueIndex('torrent_stream_chunks_torrent_first_uniq').on(t.torrentId, t.firstPiece)],
)

// torrent_stream_wants — the pieces players are waiting for or reading from, so
// the filling downloader uploads the pieces from there on first (§14). A want
// older than a couple of minutes is stale.
export const torrentStreamWants = sqliteTable(
  'torrent_stream_wants',
  {
    id: text('id').primaryKey(),
    torrentId: text('torrent_id')
      .notNull()
      .references(() => torrents.id, { onDelete: 'cascade' }),
    piece: integer('piece').notNull(),
    wantedAt: integer('wanted_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [uniqueIndex('torrent_stream_wants_torrent_piece_uniq').on(t.torrentId, t.piece)],
)

// workspace_torrents — one row per torrent a workspace holds, which is its
// Torrents list (ADR 0020). `status` and `error` record only
// whether the entry itself failed; the status the list shows is derived from
// the torrent and the tasks.
export const workspaceTorrents = sqliteTable(
  'workspace_torrents',
  {
    id: text('id').primaryKey(), // also the item id StremThru clients see
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    torrentId: text('torrent_id').references(() => torrents.id, { onDelete: 'cascade' }),
    infoHash: text('info_hash'), // known at submit for a magnet, once metadata is reported for a torrent URL
    source: text('source').notNull(), // download | stremthru
    sourceUri: text('source_uri').notNull(),
    displayName: text('display_name'), // shown before metadata, such as a magnet's dn
    taskId: text('task_id'), // the download task the entry started; null when the torrent was on the instance
    status: text('status').notNull(), // active | failed
    error: text('error'),
    createdByActorType: text('created_by_actor_type').notNull(),
    createdByActorRef: text('created_by_actor_ref').notNull(),
    createdByActorIssuer: text('created_by_actor_issuer'),
    lastPlayedAt: integer('last_played_at', { mode: 'timestamp_ms' }), // drives expiry of stremthru entries
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    uniqueIndex('workspace_torrents_org_torrent_uniq').on(t.orgId, t.torrentId),
    index('workspace_torrents_org_created_idx').on(t.orgId, t.createdAt, t.id),
    // One entry per torrent in a workspace, also before the torrent reaches the
    // instance (entries without an infoHash yet are not constrained).
    uniqueIndex('workspace_torrents_org_hash_uniq').on(t.orgId, t.infoHash),
    index('workspace_torrents_torrent_idx').on(t.torrentId),
    index('workspace_torrents_task_idx').on(t.taskId),
    index('workspace_torrents_source_played_idx').on(t.source, t.lastPlayedAt),
  ],
)

// stremthru_links — the playback link last issued to a user for a torrent file in
// a workspace, so a regenerated link is the same one (and charged once to that
// workspace) while it has time left
export const stremthruLinks = sqliteTable(
  'stremthru_links',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    torrentFileId: text('torrent_file_id')
      .notNull()
      .references(() => torrentFiles.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    uniqueIndex('stremthru_links_user_org_file_uniq').on(t.userId, t.orgId, t.torrentFileId),
    index('stremthru_links_expires_idx').on(t.expiresAt),
  ],
)
