import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { generateKeys, sign } from 'paseto-ts/v4'
import { ZPAN_CLOUD_URL_DEFAULT } from '../../shared/constants'
import type { CloudService, LicenseEdition } from '../../shared/types'
import { createApp } from '../app'
import { createAuth } from '../auth'
import { createDeps } from '../composition'
import * as authSchema from '../db/auth-schema'
import * as schema from '../db/schema'
import type { Platform } from '../platform/interface'
import { resetSitePublicOriginCache } from '../usecases/site/public-origin'

const testPasswordProvider = {
  hash: async (password: string) => `test:${password}`,
  verify: async ({ hash, password }: { hash: string; password: string }) => hash === `test:${password}`,
}

const AUTH_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS user (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    email_verified INTEGER NOT NULL DEFAULT 0,
    image TEXT,
    role TEXT,
    banned INTEGER DEFAULT 0,
    ban_reason TEXT,
    ban_expires INTEGER,
    username TEXT UNIQUE,
    display_username TEXT,
    last_active_at INTEGER,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
    updated_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer))
  );
  CREATE INDEX IF NOT EXISTS user_lastActiveAt_idx ON user(last_active_at);
  CREATE TABLE IF NOT EXISTS session (
    id TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    token TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
    updated_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
    ip_address TEXT,
    user_agent TEXT,
    user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    impersonated_by TEXT,
    active_organization_id TEXT
  );
  CREATE INDEX IF NOT EXISTS session_userId_idx ON session(user_id);
  CREATE TABLE IF NOT EXISTS account (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    access_token TEXT,
    refresh_token TEXT,
    id_token TEXT,
    access_token_expires_at INTEGER,
    refresh_token_expires_at INTEGER,
    scope TEXT,
    password TEXT,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
    updated_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer))
  );
  CREATE INDEX IF NOT EXISTS account_userId_idx ON account(user_id);
  CREATE UNIQUE INDEX IF NOT EXISTS account_providerId_accountId_unique ON account(provider_id, account_id);
  CREATE TABLE IF NOT EXISTS verification (
    id TEXT PRIMARY KEY,
    identifier TEXT NOT NULL,
    value TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
    updated_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer))
  );
  CREATE INDEX IF NOT EXISTS verification_identifier_idx ON verification(identifier);
  CREATE TABLE IF NOT EXISTS organization (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    logo TEXT,
    metadata TEXT,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
    updated_at INTEGER DEFAULT (cast(unixepoch('subsecond') * 1000 as integer))
  );
  CREATE TABLE IF NOT EXISTS member (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'member',
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer))
  );
  CREATE INDEX IF NOT EXISTS member_organizationId_idx ON member(organization_id);
  CREATE INDEX IF NOT EXISTS member_userId_idx ON member(user_id);
  CREATE TABLE IF NOT EXISTS invitation (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    role TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    expires_at INTEGER,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
    inviter_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS invitation_organizationId_idx ON invitation(organization_id);
  CREATE INDEX IF NOT EXISTS invitation_email_idx ON invitation(email);
  CREATE TABLE IF NOT EXISTS deviceCode (
    id TEXT PRIMARY KEY,
    device_code TEXT NOT NULL,
    user_code TEXT NOT NULL,
    user_id TEXT,
    client_id TEXT,
    scope TEXT,
    resource TEXT,
    status TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    last_polled_at INTEGER,
    polling_interval INTEGER,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
    updated_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer))
  );
  CREATE INDEX IF NOT EXISTS deviceCode_device_code_idx ON deviceCode(device_code);
  CREATE INDEX IF NOT EXISTS deviceCode_user_code_idx ON deviceCode(user_code);
  CREATE INDEX IF NOT EXISTS deviceCode_status_idx ON deviceCode(status);
  CREATE TABLE IF NOT EXISTS jwks (
    id TEXT PRIMARY KEY,
    public_key TEXT NOT NULL,
    private_key TEXT NOT NULL,
    alg TEXT,
    crv TEXT,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
    expires_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS oauthClient (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL UNIQUE,
    client_secret TEXT,
    client_discovery_id TEXT,
    disabled INTEGER DEFAULT 0,
    skip_consent INTEGER,
    enable_end_session INTEGER,
    subject_type TEXT,
    scopes TEXT,
    client_credentials_scopes TEXT,
    user_id TEXT REFERENCES user(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
    updated_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
    name TEXT,
    uri TEXT,
    icon TEXT,
    contacts TEXT,
    tos TEXT,
    policy TEXT,
    software_id TEXT,
    software_version TEXT,
    software_statement TEXT,
    redirect_uris TEXT NOT NULL,
    post_logout_redirect_uris TEXT,
    backchannel_logout_uri TEXT,
    backchannel_logout_session_required INTEGER,
    token_endpoint_auth_method TEXT,
    application_type TEXT,
    jwks TEXT,
    jwks_uri TEXT,
    grant_types TEXT,
    response_types TEXT,
    public INTEGER,
    type TEXT,
    require_pkce INTEGER,
    dpop_bound_access_tokens INTEGER DEFAULT 0,
    reference_id TEXT,
    metadata TEXT
  );
  CREATE INDEX IF NOT EXISTS oauthClient_client_id_idx ON oauthClient(client_id);
  CREATE INDEX IF NOT EXISTS oauthClient_user_id_idx ON oauthClient(user_id);
  CREATE TABLE IF NOT EXISTS oauthClientRegistration (
    client_id TEXT PRIMARY KEY REFERENCES oauthClient(client_id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
    updated_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer))
  );
  CREATE INDEX IF NOT EXISTS oauthClientRegistration_token_hash_idx ON oauthClientRegistration(token_hash);
  CREATE TABLE IF NOT EXISTS oauthResource (
    id TEXT PRIMARY KEY,
    identifier TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    access_token_ttl INTEGER,
    refresh_token_ttl INTEGER,
    signing_algorithm TEXT,
    signing_key_id TEXT,
    allowed_scopes TEXT,
    custom_claims TEXT,
    dpop_bound_access_tokens_required INTEGER DEFAULT 0,
    disabled INTEGER DEFAULT 0,
    policy_version INTEGER DEFAULT 1,
    metadata TEXT,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
    updated_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer))
  );
  CREATE INDEX IF NOT EXISTS oauthResource_identifier_idx ON oauthResource(identifier);
  CREATE TABLE IF NOT EXISTS oauthClientResource (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauthClient(client_id) ON DELETE CASCADE,
    resource_id TEXT NOT NULL REFERENCES oauthResource(identifier) ON DELETE CASCADE,
    metadata TEXT,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer))
  );
  CREATE INDEX IF NOT EXISTS oauthClientResource_client_id_idx ON oauthClientResource(client_id);
  CREATE INDEX IF NOT EXISTS oauthClientResource_resource_id_idx ON oauthClientResource(resource_id);
  CREATE TABLE IF NOT EXISTS oauthRefreshToken (
    id TEXT PRIMARY KEY,
    token TEXT NOT NULL UNIQUE,
    client_id TEXT NOT NULL REFERENCES oauthClient(client_id) ON DELETE CASCADE,
    session_id TEXT REFERENCES session(id) ON DELETE SET NULL,
    user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    reference_id TEXT,
    authorization_code_id TEXT,
    resources TEXT,
    requested_user_info_claims TEXT,
    authorization_details TEXT,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
    revoked INTEGER,
    rotated_at INTEGER,
    rotation_replay_response TEXT,
    rotation_replay_expires_at INTEGER,
    auth_time INTEGER,
    confirmation TEXT,
    scopes TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS oauthRefreshToken_client_id_idx ON oauthRefreshToken(client_id);
  CREATE INDEX IF NOT EXISTS oauthRefreshToken_session_id_idx ON oauthRefreshToken(session_id);
  CREATE INDEX IF NOT EXISTS oauthRefreshToken_user_id_idx ON oauthRefreshToken(user_id);
  CREATE INDEX IF NOT EXISTS oauthRefreshToken_token_idx ON oauthRefreshToken(token);
  CREATE TABLE IF NOT EXISTS oauthAccessToken (
    id TEXT PRIMARY KEY,
    token TEXT NOT NULL UNIQUE,
    client_id TEXT NOT NULL REFERENCES oauthClient(client_id) ON DELETE CASCADE,
    session_id TEXT REFERENCES session(id) ON DELETE SET NULL,
    user_id TEXT REFERENCES user(id) ON DELETE CASCADE,
    reference_id TEXT,
    authorization_code_id TEXT,
    resources TEXT,
    requested_user_info_claims TEXT,
    authorization_details TEXT,
    refresh_id TEXT REFERENCES oauthRefreshToken(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
    revoked INTEGER,
    confirmation TEXT,
    scopes TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS oauthAccessToken_client_id_idx ON oauthAccessToken(client_id);
  CREATE INDEX IF NOT EXISTS oauthAccessToken_session_id_idx ON oauthAccessToken(session_id);
  CREATE INDEX IF NOT EXISTS oauthAccessToken_user_id_idx ON oauthAccessToken(user_id);
  CREATE INDEX IF NOT EXISTS oauthAccessToken_refresh_id_idx ON oauthAccessToken(refresh_id);
  CREATE INDEX IF NOT EXISTS oauthAccessToken_token_idx ON oauthAccessToken(token);
  CREATE TABLE IF NOT EXISTS oauthConsent (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauthClient(client_id) ON DELETE CASCADE,
    user_id TEXT REFERENCES user(id) ON DELETE CASCADE,
    reference_id TEXT,
    resources TEXT,
    requested_user_info_claims TEXT,
    authorization_details TEXT,
    scopes TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
    last_used_at INTEGER,
    updated_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer))
  );
  CREATE INDEX IF NOT EXISTS oauthConsent_client_id_idx ON oauthConsent(client_id);
  CREATE INDEX IF NOT EXISTS oauthConsent_user_id_idx ON oauthConsent(user_id);
  CREATE TABLE IF NOT EXISTS oauthClientAssertion (
    id TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS oauthPushedAuthorizationRequest (
    id TEXT PRIMARY KEY,
    request_uri TEXT NOT NULL UNIQUE,
    client_id TEXT NOT NULL REFERENCES oauthClient(client_id) ON DELETE CASCADE,
    parameters TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer))
  );
  CREATE INDEX IF NOT EXISTS oauthPushedAuthorizationRequest_client_id_idx ON oauthPushedAuthorizationRequest(client_id);
  CREATE INDEX IF NOT EXISTS oauthPushedAuthorizationRequest_expires_at_idx ON oauthPushedAuthorizationRequest(expires_at);
  CREATE TABLE IF NOT EXISTS oauthJwtRevocation (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer))
  );
  CREATE INDEX IF NOT EXISTS oauthJwtRevocation_expires_at_idx ON oauthJwtRevocation(expires_at);
  CREATE TABLE IF NOT EXISTS downloader_bootstrap_credentials (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    device_code TEXT NOT NULL,
    client_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER,
    created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer))
  );
  CREATE INDEX IF NOT EXISTS downloader_bootstrap_token_hash_idx ON downloader_bootstrap_credentials(token_hash);
  CREATE INDEX IF NOT EXISTS downloader_bootstrap_user_idx ON downloader_bootstrap_credentials(user_id);
  CREATE INDEX IF NOT EXISTS downloader_bootstrap_consumed_idx ON downloader_bootstrap_credentials(consumed_at);
`

const APP_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS matters (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    alias TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    size INTEGER DEFAULT 0,
    dirtype INTEGER DEFAULT 0,
    parent TEXT NOT NULL DEFAULT '',
    object TEXT NOT NULL DEFAULT '',
    storage_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    trashed_at INTEGER,
    purged_at INTEGER,
    created_by_actor_type TEXT,
    created_by_actor_ref TEXT,
    created_by_actor_issuer TEXT,
    created_by_task_id TEXT,
    metadata TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS matters_media_kind_idx
    ON matters(org_id, metadata ->> '$.media.kind', created_at DESC, id DESC)
    WHERE status = 'active' AND trashed_at IS NULL AND purged_at IS NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS matters_active_name_uniq
    ON matters(org_id, parent, LOWER(name))
    WHERE status = 'active' AND trashed_at IS NULL;
  CREATE INDEX IF NOT EXISTS matters_list_page_idx
    ON matters(org_id, parent, status, trashed_at, purged_at, dirtype DESC, created_at, id);
  CREATE INDEX IF NOT EXISTS matters_storage_object_idx ON matters(storage_id, object);
  CREATE TABLE IF NOT EXISTS torrents (
    id TEXT PRIMARY KEY,
    info_hash TEXT NOT NULL UNIQUE,
    storage_id TEXT NOT NULL,
    name TEXT NOT NULL,
    total_size INTEGER NOT NULL,
    file_count INTEGER NOT NULL,
    private INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    verified TEXT,
    source_task_id TEXT,
    source_downloader_id TEXT,
    last_accessed_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS torrents_status_accessed_idx ON torrents(status, last_accessed_at);
  CREATE TABLE IF NOT EXISTS torrent_files (
    id TEXT PRIMARY KEY,
    torrent_id TEXT NOT NULL REFERENCES torrents(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    file_idx INTEGER,
    path TEXT,
    layout_path TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    mime TEXT NOT NULL DEFAULT '',
    storage_id TEXT NOT NULL,
    object_key TEXT,
    media TEXT,
    uploaded_at INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS torrent_files_torrent_idx_uniq ON torrent_files(torrent_id, file_idx);
  CREATE INDEX IF NOT EXISTS torrent_files_torrent_layout_idx ON torrent_files(torrent_id, layout_path);
  CREATE UNIQUE INDEX IF NOT EXISTS torrent_files_storage_object_uniq ON torrent_files(storage_id, object_key);
  CREATE TABLE IF NOT EXISTS workspace_torrents (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
    torrent_id TEXT REFERENCES torrents(id) ON DELETE CASCADE,
    info_hash TEXT,
    source TEXT NOT NULL,
    source_uri TEXT NOT NULL,
    display_name TEXT,
    task_id TEXT,
    status TEXT NOT NULL,
    error TEXT,
    created_by_actor_type TEXT NOT NULL,
    created_by_actor_ref TEXT NOT NULL,
    created_by_actor_issuer TEXT,
    last_played_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS workspace_torrents_org_torrent_uniq ON workspace_torrents(org_id, torrent_id);
  CREATE INDEX IF NOT EXISTS workspace_torrents_org_created_idx ON workspace_torrents(org_id, created_at, id);
  CREATE UNIQUE INDEX IF NOT EXISTS workspace_torrents_org_hash_uniq ON workspace_torrents(org_id, info_hash);
  CREATE INDEX IF NOT EXISTS workspace_torrents_torrent_idx ON workspace_torrents(torrent_id);
  CREATE INDEX IF NOT EXISTS workspace_torrents_task_idx ON workspace_torrents(task_id);
  CREATE INDEX IF NOT EXISTS workspace_torrents_source_played_idx ON workspace_torrents(source, last_played_at);
  CREATE TABLE IF NOT EXISTS stremthru_links (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    org_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
    torrent_file_id TEXT NOT NULL REFERENCES torrent_files(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS stremthru_links_user_org_file_uniq ON stremthru_links(user_id, org_id, torrent_file_id);
  CREATE INDEX IF NOT EXISTS stremthru_links_expires_idx ON stremthru_links(expires_at);
  CREATE TABLE IF NOT EXISTS torrent_stream_chunks (
    id TEXT PRIMARY KEY,
    torrent_id TEXT NOT NULL REFERENCES torrents(id) ON DELETE CASCADE,
    first_piece INTEGER NOT NULL,
    piece_count INTEGER NOT NULL,
    object_key TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS torrent_stream_chunks_torrent_first_uniq ON torrent_stream_chunks(torrent_id, first_piece);
  CREATE TABLE IF NOT EXISTS torrent_stream_wants (
    id TEXT PRIMARY KEY,
    torrent_id TEXT NOT NULL REFERENCES torrents(id) ON DELETE CASCADE,
    piece INTEGER NOT NULL,
    wanted_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS torrent_stream_wants_torrent_piece_uniq ON torrent_stream_wants(torrent_id, piece);
  CREATE TABLE IF NOT EXISTS webdav_dead_properties (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    resource_path TEXT NOT NULL,
    namespace TEXT NOT NULL,
    name TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS webdav_dead_properties_resource_prop_uniq
    ON webdav_dead_properties(org_id, resource_path, namespace, name);
  CREATE INDEX IF NOT EXISTS webdav_dead_properties_resource_idx
    ON webdav_dead_properties(org_id, resource_path);
  CREATE TABLE IF NOT EXISTS webdav_locks (
    id TEXT PRIMARY KEY,
    token TEXT NOT NULL UNIQUE,
    org_id TEXT NOT NULL,
    resource_path TEXT NOT NULL,
    owner TEXT NOT NULL DEFAULT '',
    depth TEXT NOT NULL DEFAULT 'infinity',
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS webdav_locks_resource_idx ON webdav_locks(org_id, resource_path);
  CREATE INDEX IF NOT EXISTS webdav_locks_expires_idx ON webdav_locks(expires_at);
  CREATE TABLE IF NOT EXISTS storages (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL DEFAULT '',
    bucket TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    region TEXT NOT NULL DEFAULT 'auto',
    access_key TEXT NOT NULL,
    secret_key TEXT NOT NULL,
    file_path TEXT NOT NULL DEFAULT '$UID/$RAW_NAME',
    custom_host TEXT DEFAULT '',
    capacity INTEGER NOT NULL DEFAULT 0,
    used INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'unknown',
    status_reason TEXT,
    status_checked_at INTEGER,
    egress_credit_billing_enabled INTEGER NOT NULL DEFAULT 0,
    egress_credit_unit_bytes INTEGER NOT NULL DEFAULT 104857600,
    egress_credit_per_unit INTEGER NOT NULL DEFAULT 1,
    force_path_style INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS org_quotas (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    quota INTEGER NOT NULL DEFAULT 0,
    used INTEGER NOT NULL DEFAULT 0,
    traffic_quota INTEGER NOT NULL DEFAULT 0,
    traffic_used INTEGER NOT NULL DEFAULT 0,
    traffic_period TEXT NOT NULL DEFAULT '1970-01'
  );
  CREATE UNIQUE INDEX IF NOT EXISTS org_quotas_org_uniq ON org_quotas(org_id);
  CREATE TABLE IF NOT EXISTS cloud_traffic_reports (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    period TEXT NOT NULL,
    source TEXT NOT NULL,
    source_id TEXT NOT NULL,
    storage_id TEXT,
    event_id TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    unit_bytes INTEGER,
    credits_per_unit INTEGER,
    status TEXT NOT NULL,
    error TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    next_retry_at INTEGER,
    issued_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS cloud_traffic_reports_event_uniq ON cloud_traffic_reports(event_id);
  CREATE INDEX IF NOT EXISTS cloud_traffic_reports_org_period_idx ON cloud_traffic_reports(org_id, period);
  CREATE INDEX IF NOT EXISTS cloud_traffic_reports_status_idx ON cloud_traffic_reports(status);
  CREATE INDEX IF NOT EXISTS cloud_traffic_reports_retry_idx ON cloud_traffic_reports(status, next_retry_at, created_at);
  CREATE INDEX IF NOT EXISTS cloud_traffic_reports_issued_idx ON cloud_traffic_reports(issued_at);
  CREATE TABLE IF NOT EXISTS org_quota_entitlements (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    entitlement_type TEXT NOT NULL DEFAULT 'grant',
    source TEXT NOT NULL,
    source_id TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    starts_at INTEGER NOT NULL,
    expires_at INTEGER,
    status TEXT NOT NULL,
    metadata TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS org_quota_entitlements_org_resource_idx
    ON org_quota_entitlements(org_id, resource_type, status);
  CREATE INDEX IF NOT EXISTS org_quota_entitlements_org_type_idx
    ON org_quota_entitlements(org_id, resource_type, entitlement_type, status);
  CREATE UNIQUE INDEX IF NOT EXISTS org_quota_entitlements_source_resource_uniq
    ON org_quota_entitlements(source, source_id, resource_type);
  CREATE TABLE IF NOT EXISTS x402_capacity_purchase_intents (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    cloud_order_id TEXT,
    cloud_attempt_id TEXT,
    status TEXT NOT NULL DEFAULT 'created',
    expires_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS x402_capacity_purchase_intents_org_request_uniq
    ON x402_capacity_purchase_intents(org_id, resource_id, request_hash);
  CREATE UNIQUE INDEX IF NOT EXISTS x402_capacity_purchase_intents_org_idempotency_uniq
    ON x402_capacity_purchase_intents(org_id, idempotency_key);
  CREATE INDEX IF NOT EXISTS x402_capacity_purchase_intents_attempt_idx
    ON x402_capacity_purchase_intents(cloud_attempt_id);
  CREATE TABLE IF NOT EXISTS webhook_events (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    event_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    raw_payload TEXT NOT NULL,
    status TEXT NOT NULL,
    error TEXT,
    created_at INTEGER NOT NULL,
    processed_at INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS webhook_events_source_event_uniq ON webhook_events(source, event_id);
  CREATE INDEX IF NOT EXISTS webhook_events_source_created_idx ON webhook_events(source, created_at);
  CREATE INDEX IF NOT EXISTS webhook_events_status_idx ON webhook_events(status);
  CREATE TABLE IF NOT EXISTS system_options (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS invite_codes (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    created_by TEXT NOT NULL,
    used_by TEXT,
    used_at INTEGER,
    expires_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS site_invitations (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    invited_by TEXT NOT NULL,
    accepted_by TEXT,
    accepted_at INTEGER,
    revoked_by TEXT,
    revoked_at INTEGER,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS site_invitations_email_idx ON site_invitations(email);
  CREATE INDEX IF NOT EXISTS site_invitations_created_idx ON site_invitations(created_at);
  CREATE INDEX IF NOT EXISTS site_invitations_expires_idx ON site_invitations(expires_at);
  CREATE TABLE IF NOT EXISTS team_invite_links (
    id TEXT PRIMARY KEY,
    token TEXT NOT NULL UNIQUE,
    organization_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    inviter_id TEXT NOT NULL,
    expires_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS team_invite_links_token_unique ON team_invite_links(token);
	  CREATE TABLE IF NOT EXISTS audit_events (
		    id TEXT PRIMARY KEY,
		    event_key TEXT UNIQUE,
		    org_id TEXT NOT NULL,
		    user_id TEXT,
		    action TEXT NOT NULL,
		    target_type TEXT NOT NULL,
		    target_id TEXT,
		    target_name TEXT NOT NULL,
		    metadata TEXT,
		    created_at INTEGER NOT NULL,
		    actor_type TEXT,
		    actor_ref TEXT,
		    actor_issuer TEXT
		  );
	  CREATE INDEX IF NOT EXISTS audit_events_org_created_idx ON audit_events(org_id, created_at);
	  CREATE INDEX IF NOT EXISTS audit_events_user_created_idx ON audit_events(user_id, created_at);
	  CREATE INDEX IF NOT EXISTS audit_events_action_created_idx ON audit_events(action, created_at);
	  CREATE INDEX IF NOT EXISTS audit_events_target_created_idx ON audit_events(target_type, target_id, created_at);
		  CREATE TABLE IF NOT EXISTS stats_rollups_hourly (
		    id TEXT PRIMARY KEY NOT NULL,
		    bucket_start INTEGER NOT NULL,
	    org_id TEXT NOT NULL DEFAULT '',
	    metric_key TEXT NOT NULL,
	    dimension_key TEXT NOT NULL DEFAULT '',
	    dimension_value TEXT NOT NULL DEFAULT '',
	    count INTEGER NOT NULL DEFAULT 0,
	    bytes INTEGER NOT NULL DEFAULT 0,
	    unique_count INTEGER NOT NULL DEFAULT 0,
	    metadata TEXT,
	    updated_at INTEGER NOT NULL
		  );
		  CREATE UNIQUE INDEX IF NOT EXISTS stats_rollups_hourly_bucket_metric_dim_uniq ON stats_rollups_hourly(bucket_start, org_id, metric_key, dimension_key, dimension_value);
		  CREATE INDEX IF NOT EXISTS stats_rollups_hourly_metric_bucket_idx ON stats_rollups_hourly(metric_key, bucket_start);
		  CREATE INDEX IF NOT EXISTS stats_rollups_hourly_dimension_bucket_idx ON stats_rollups_hourly(metric_key, dimension_key, bucket_start);
	  CREATE TABLE IF NOT EXISTS storage_usage_ledger (
	    id TEXT PRIMARY KEY NOT NULL,
	    event_key TEXT NOT NULL UNIQUE,
	    org_id TEXT NOT NULL,
	    storage_id TEXT NOT NULL,
	    resource_type TEXT NOT NULL,
	    resource_id TEXT NOT NULL,
	    delta_bytes INTEGER NOT NULL,
	    reason TEXT NOT NULL,
	    occurred_at INTEGER NOT NULL,
	    created_at INTEGER NOT NULL
	  );
	  CREATE INDEX IF NOT EXISTS storage_usage_ledger_occurred_idx ON storage_usage_ledger(occurred_at);
	  CREATE INDEX IF NOT EXISTS storage_usage_ledger_org_occurred_idx ON storage_usage_ledger(org_id, occurred_at);
	  CREATE INDEX IF NOT EXISTS storage_usage_ledger_storage_occurred_idx ON storage_usage_ledger(storage_id, occurred_at);
	  CREATE TABLE IF NOT EXISTS storage_usage_breakdowns (
	    org_id TEXT NOT NULL,
	    category TEXT NOT NULL,
	    bytes INTEGER NOT NULL DEFAULT 0,
	    file_count INTEGER NOT NULL DEFAULT 0,
	    updated_at INTEGER NOT NULL
	  );
	  CREATE UNIQUE INDEX IF NOT EXISTS storage_usage_breakdowns_org_category_uniq ON storage_usage_breakdowns(org_id, category);
	  CREATE INDEX IF NOT EXISTS storage_usage_breakdowns_org_idx ON storage_usage_breakdowns(org_id);
	  CREATE TABLE IF NOT EXISTS shares (
    id TEXT PRIMARY KEY,
    token TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    matter_id TEXT NOT NULL,
    org_id TEXT NOT NULL,
    creator_id TEXT NOT NULL,
    password_hash TEXT,
    expires_at INTEGER,
    download_limit INTEGER,
    views INTEGER NOT NULL DEFAULT 0,
    downloads INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    private INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS shares_creator_status_created_idx ON shares(creator_id, status, created_at);
  CREATE INDEX IF NOT EXISTS shares_creator_private_created_idx ON shares(creator_id, private, created_at);
  CREATE TABLE IF NOT EXISTS share_recipients (
    id TEXT PRIMARY KEY,
    share_id TEXT NOT NULL,
    recipient_user_id TEXT,
    recipient_email TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS share_recipients_share_id_idx ON share_recipients(share_id);
  CREATE INDEX IF NOT EXISTS share_recipients_user_id_idx ON share_recipients(recipient_user_id);
  CREATE TABLE IF NOT EXISTS image_hosting_configs (
    org_id TEXT PRIMARY KEY REFERENCES organization(id) ON DELETE CASCADE,
    custom_domain TEXT UNIQUE,
    domain_provider TEXT,
    provider_hostname_id TEXT,
    domain_status TEXT,
    domain_error TEXT,
    verification_token TEXT,
    domain_last_checked_at INTEGER,
    domain_verified_at INTEGER,
    referer_allowlist TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS image_hostings (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
    token TEXT NOT NULL UNIQUE,
    path TEXT NOT NULL,
    storage_id TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    size INTEGER NOT NULL,
    mime TEXT NOT NULL,
    width INTEGER,
    height INTEGER,
    status TEXT NOT NULL DEFAULT 'draft',
    purged_at INTEGER,
    access_count INTEGER NOT NULL DEFAULT 0,
    last_accessed_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS image_hostings_org_path_uniq ON image_hostings(org_id, path) WHERE purged_at IS NULL;
  CREATE INDEX IF NOT EXISTS image_hostings_org_created_idx ON image_hostings(org_id, created_at);
  CREATE INDEX IF NOT EXISTS image_hostings_token_idx ON image_hostings(token);
  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    ref_type TEXT,
    ref_id TEXT,
    metadata TEXT,
    read_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS notifications_user_created_idx ON notifications(user_id, created_at);
  CREATE INDEX IF NOT EXISTS notifications_user_read_idx ON notifications(user_id, read_at);
  CREATE TABLE IF NOT EXISTS background_jobs (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL,
    target_folder TEXT,
    target_path TEXT,
    metadata TEXT,
    input_bytes INTEGER NOT NULL DEFAULT 0,
    output_bytes INTEGER NOT NULL DEFAULT 0,
    processed_bytes INTEGER NOT NULL DEFAULT 0,
    file_count INTEGER NOT NULL DEFAULT 0,
    current_filename TEXT,
    error_message TEXT,
    result_metadata TEXT,
    retryable INTEGER NOT NULL DEFAULT 0,
    cancelable INTEGER NOT NULL DEFAULT 1,
    retried_from_job_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS background_jobs_org_created_idx ON background_jobs(org_id, created_at);
  CREATE INDEX IF NOT EXISTS background_jobs_org_status_idx ON background_jobs(org_id, status);
  CREATE INDEX IF NOT EXISTS background_jobs_org_type_idx ON background_jobs(org_id, type);
  CREATE UNIQUE INDEX IF NOT EXISTS background_jobs_active_media_library_scan_uniq
    ON background_jobs(metadata ->> '$.libraryId')
    WHERE type = 'media_library_scan' AND status IN ('queued', 'running');
  CREATE TABLE IF NOT EXISTS media_libraries (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
    folder_id TEXT NOT NULL,
    fingerprint TEXT,
    last_scanned_at INTEGER,
    index_digest TEXT,
    index_version TEXT,
    created_by_user_id TEXT NOT NULL,
    created_by_actor_type TEXT NOT NULL,
    created_by_actor_ref TEXT,
    created_by_actor_issuer TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS media_libraries_org_folder_uniq ON media_libraries(org_id, folder_id);
  CREATE INDEX IF NOT EXISTS media_libraries_org_page_idx ON media_libraries(org_id, created_at, id);
  CREATE TABLE IF NOT EXISTS downloaders (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    token_jti TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'offline',
    enabled INTEGER NOT NULL DEFAULT 1,
    version TEXT NOT NULL DEFAULT 'unknown',
    hostname TEXT NOT NULL DEFAULT 'unknown',
    platform TEXT NOT NULL DEFAULT 'unknown',
    arch TEXT NOT NULL DEFAULT 'unknown',
    engine TEXT NOT NULL DEFAULT 'http',
    capabilities TEXT NOT NULL DEFAULT '[]',
    max_concurrent_tasks INTEGER NOT NULL DEFAULT 1,
    current_tasks INTEGER NOT NULL DEFAULT 0,
    download_bps INTEGER NOT NULL DEFAULT 0,
    upload_bps INTEGER NOT NULL DEFAULT 0,
    free_disk_bytes INTEGER NOT NULL DEFAULT 0,
    remote_download_credit_billing_enabled INTEGER NOT NULL DEFAULT 0,
    remote_download_credit_unit_bytes INTEGER NOT NULL DEFAULT 104857600,
    remote_download_credit_per_unit INTEGER NOT NULL DEFAULT 1,
    last_heartbeat_at INTEGER,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS downloaders_token_jti_unique ON downloaders(token_jti);
  CREATE INDEX IF NOT EXISTS downloaders_status_idx ON downloaders(status);
  CREATE INDEX IF NOT EXISTS downloaders_enabled_idx ON downloaders(enabled);
  CREATE INDEX IF NOT EXISTS downloaders_created_idx ON downloaders(created_at);
  CREATE TABLE IF NOT EXISTS download_tasks (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    created_by_user_id TEXT NOT NULL,
    requested_by_actor_type TEXT,
    requested_by_actor_ref TEXT,
    requested_by_actor_issuer TEXT,
    source_type TEXT NOT NULL,
    source_uri TEXT NOT NULL,
    display_name TEXT,
    target_folder TEXT NOT NULL DEFAULT '',
    category TEXT,
    tags TEXT NOT NULL DEFAULT '[]',
    assigned_downloader_id TEXT,
    status TEXT NOT NULL,
    attempt INTEGER NOT NULL DEFAULT 1,
    billing_authorized_bytes INTEGER NOT NULL DEFAULT 0,
    billing_charged_bytes INTEGER NOT NULL DEFAULT 0,
    billing_charged_credits INTEGER NOT NULL DEFAULT 0,
    billing_status TEXT NOT NULL DEFAULT 'none',
    error_code TEXT,
    error_message TEXT,
    result_object_id TEXT,
    runtime TEXT,
    events TEXT NOT NULL DEFAULT '[]',
    resolve_started_at INTEGER,
    resolve_completed_at INTEGER,
    download_completed_at INTEGER,
    ingest_started_at INTEGER,
    ingest_completed_at INTEGER,
    seeding_started_at INTEGER,
    seeding_stopped_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    assigned_at INTEGER,
    started_at INTEGER,
    finished_at INTEGER,
    deleted_at INTEGER,
    info_hash TEXT,
    torrent_id TEXT,
    torrent_role TEXT,
    list_only INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS download_tasks_torrent_idx ON download_tasks(torrent_id, status);
  CREATE INDEX IF NOT EXISTS download_tasks_org_created_idx ON download_tasks(org_id, created_at);
  CREATE INDEX IF NOT EXISTS download_tasks_org_status_idx ON download_tasks(org_id, status);
  CREATE INDEX IF NOT EXISTS download_tasks_org_category_idx ON download_tasks(org_id, category);
  CREATE INDEX IF NOT EXISTS download_tasks_org_tags_idx ON download_tasks(org_id, tags);
  CREATE INDEX IF NOT EXISTS download_tasks_downloader_idx ON download_tasks(assigned_downloader_id, status);
  CREATE INDEX IF NOT EXISTS download_tasks_org_deleted_created_idx ON download_tasks(org_id, deleted_at, created_at);
  CREATE INDEX IF NOT EXISTS download_tasks_org_page_idx ON download_tasks(org_id, deleted_at, created_at, id);
  CREATE INDEX IF NOT EXISTS download_tasks_downloader_page_idx
    ON download_tasks(assigned_downloader_id, deleted_at, created_at, id);
  CREATE TABLE IF NOT EXISTS resource_changes (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    scope_type TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    change_type TEXT NOT NULL,
    action TEXT,
    metadata TEXT,
    occurred_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS resource_changes_scope_sequence_idx
    ON resource_changes(scope_type, scope_id, sequence);
  CREATE INDEX IF NOT EXISTS resource_changes_resource_sequence_idx
    ON resource_changes(resource_type, resource_id, sequence);
  CREATE INDEX IF NOT EXISTS resource_changes_occurred_idx ON resource_changes(occurred_at);
  CREATE TABLE IF NOT EXISTS object_upload_sessions (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    storage_id TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    upload_id TEXT,
    part_size INTEGER NOT NULL,
    on_conflict TEXT NOT NULL DEFAULT 'fail',
    status TEXT NOT NULL,
    created_by TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS object_upload_sessions_object_idx ON object_upload_sessions(org_id, object_id);
  CREATE INDEX IF NOT EXISTS object_upload_sessions_expires_idx ON object_upload_sessions(expires_at);
  CREATE TABLE IF NOT EXISTS remote_download_usage_reports (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    downloader_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    unit_index INTEGER NOT NULL,
    unit_bytes INTEGER NOT NULL,
    credits_per_unit INTEGER NOT NULL,
    status TEXT NOT NULL,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS remote_download_usage_reports_event_id_unique
    ON remote_download_usage_reports(event_id);
  CREATE UNIQUE INDEX IF NOT EXISTS remote_download_usage_task_unit_uniq
    ON remote_download_usage_reports(task_id, unit_index);
  CREATE INDEX IF NOT EXISTS remote_download_usage_org_idx ON remote_download_usage_reports(org_id);
  CREATE INDEX IF NOT EXISTS remote_download_usage_status_idx ON remote_download_usage_reports(status);
  CREATE TABLE IF NOT EXISTS announcements (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft',
    priority INTEGER NOT NULL DEFAULT 0,
    published_at INTEGER,
    expires_at INTEGER,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS announcements_status_priority_idx ON announcements(status, priority);
  CREATE INDEX IF NOT EXISTS announcements_published_idx ON announcements(published_at);
  CREATE TABLE IF NOT EXISTS apikey (
    id TEXT PRIMARY KEY,
    config_id TEXT NOT NULL DEFAULT 'default',
    name TEXT,
    start TEXT,
    reference_id TEXT NOT NULL,
    prefix TEXT,
    key TEXT NOT NULL,
    refill_interval INTEGER,
    refill_amount INTEGER,
    last_refill_at INTEGER,
    enabled INTEGER NOT NULL DEFAULT 1,
    rate_limit_enabled INTEGER NOT NULL DEFAULT 1,
    rate_limit_time_window INTEGER,
    rate_limit_max INTEGER,
    request_count INTEGER NOT NULL DEFAULT 0,
    remaining INTEGER,
    last_request INTEGER,
    expires_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    permissions TEXT,
    metadata TEXT
  );
  CREATE INDEX IF NOT EXISTS apikey_config_id_idx ON apikey(config_id);
  CREATE INDEX IF NOT EXISTS apikey_reference_id_idx ON apikey(reference_id);
  CREATE INDEX IF NOT EXISTS apikey_key_idx ON apikey(key);
  CREATE TABLE IF NOT EXISTS license_bindings (
    id TEXT PRIMARY KEY,
    cloud_binding_id TEXT NOT NULL,
    cloud_store_id TEXT,
    instance_id TEXT NOT NULL,
    cloud_account_id TEXT NOT NULL,
    cloud_account_email TEXT,
    status TEXT NOT NULL,
    refresh_token TEXT,
    cached_certificate TEXT,
    cached_certificate_expires_at INTEGER,
    cloud_services TEXT,
    bound_at INTEGER NOT NULL,
    disconnected_at INTEGER,
    last_refresh_at INTEGER,
    last_refresh_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS license_bindings_active_uniq ON license_bindings(status) WHERE status = 'active';
  CREATE INDEX IF NOT EXISTS license_bindings_cloud_binding_idx ON license_bindings(cloud_binding_id);
  CREATE INDEX IF NOT EXISTS license_bindings_instance_idx ON license_bindings(instance_id);
`

export async function createTestApp(
  envOverrides: Record<string, string> = {},
  bindingOverrides: Record<string, unknown> = {},
  backgroundTaskHandler?: (promise: Promise<unknown>) => void,
) {
  // Each test app is a brand-new site; drop origin state cached by a previous
  // app in the same test file.
  resetSitePublicOriginCache()

  const sqlite = new Database(':memory:')
  sqlite.exec(AUTH_SCHEMA_SQL)
  sqlite.exec(APP_SCHEMA_SQL)

  const db = drizzle(sqlite, { schema: { ...schema, ...authSchema } })
  const platform: Platform = {
    db,
    getEnv: (key: string) => envOverrides[key] ?? (key === 'BETTER_AUTH_SECRET' ? 'test-secret' : undefined),
    getBinding: <T = unknown>(key: string) => bindingOverrides[key] as T | undefined,
  }
  // Auth integration tests exercise the HTTP/database contract. The production
  // scrypt implementation has its own focused tests and would otherwise add a
  // deliberately expensive hash to every signup performed by this shared fixture.
  const auth = await createAuth(
    platform,
    'test-secret',
    'http://localhost:3000',
    undefined,
    backgroundTaskHandler,
    testPasswordProvider,
  )
  const deps = createDeps(platform)
  const app = createApp(platform, auth, deps)

  return { app, db, auth, platform, deps }
}

export async function adminHeaders(app: ReturnType<typeof createApp>) {
  // Sign up first user (gets promoted to admin via hook)
  await authedHeaders(app, 'admin@example.com', 'password123456')
  // Sign in again to get a session that reflects the admin role
  const signInRes = await app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password123456' }),
  })
  return { Cookie: signInRes.headers.getSetCookie().join('; '), Origin: 'http://localhost:3000' }
}

export async function authedHeaders(
  app: ReturnType<typeof createApp>,
  email = 'test@example.com',
  password = 'password123456',
) {
  const signUpRes = await app.request('/api/auth/sign-up/email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Test User', email, password }),
  })
  const cookies = signUpRes.headers.getSetCookie()
  // Origin matches the test app's baseURL: cookie-bearing requests to
  // better-auth endpoints fail the origin check without it, like in a browser
  return { Cookie: cookies.join('; '), Origin: 'http://localhost:3000' }
}

// One throwaway signing key per issuer, trusted through the test-only key hook
// with that issuer and exact host matching.
const testLicenseSecrets = new Map<string, string>()

async function testLicenseSecretFor(issuer: string): Promise<string> {
  const existing = testLicenseSecrets.get(issuer)
  if (existing) return existing
  const { secretKey, publicKey } = generateKeys('public')
  const { trustLicenseKeyForTesting } = await import('../domain/license-keys.js')
  trustLicenseKeyForTesting({
    name: 'test',
    publicKey,
    issuer: { kind: 'exact', origin: issuer },
    hosts: { kind: 'exact' },
  })
  testLicenseSecrets.set(issuer, secretKey)
  return secretKey
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000)
}

/**
 * Insert a Pro license binding row so that non-commercial Pro feature gates resolve as enabled.
 */
export async function seedProLicense(db: Awaited<ReturnType<typeof createTestApp>>['db']) {
  return seedLicense(db, { edition: 'pro' })
}

/**
 * Insert a Pro license binding whose account also subscribes to the cloud's
 * site_store service, so the quota store gates resolve as enabled.
 */
export async function seedSiteStoreLicense(
  db: Awaited<ReturnType<typeof createTestApp>>['db'],
  issuer = ZPAN_CLOUD_URL_DEFAULT,
) {
  return seedLicense(db, {
    edition: 'pro',
    issuer,
    services: [{ key: 'site_store', limits: { 'site_store.sites': 1 } }],
  })
}

async function seedLicense(
  db: Awaited<ReturnType<typeof createTestApp>>['db'],
  input: {
    edition: LicenseEdition | 'business'
    issuer?: string
    services?: CloudService[]
  },
) {
  const issuer = input.issuer ?? ZPAN_CLOUD_URL_DEFAULT
  const secretKey = await testLicenseSecretFor(issuer)

  const { createLicenseBindingRepo } = await import('../adapters/repos/license-binding.js')
  const issuedAt = nowSec()
  const expiresAt = issuedAt + 3600
  const cachedCert = sign(secretKey, {
    type: 'zpan.license',
    issuer,
    subject: 'test-binding',
    accountId: 'test-account',
    instanceId: 'test-instance',
    storeId: 'store-test-binding',
    edition: input.edition,
    licenseId: 'test-license-unit',
    authorizedHosts: ['localhost', 'zpan.example', 'auth.example.com', 'files.example.com'],
    licenseValidUntil: issuedAt + 365 * 24 * 60 * 60,
    issuedAt,
    notBefore: issuedAt,
    expiresAt,
  })

  await createLicenseBindingRepo(db).createLicenseBinding({
    cloudBindingId: 'test-binding',
    cloudStoreId: 'store-test-binding',
    instanceId: 'test-instance',
    cloudAccountId: 'test-account',
    refreshToken: 'test-refresh-token',
    cachedCert,
    cachedExpiresAt: expiresAt,
    cloudServices: input.services ?? [],
    lastRefreshAt: issuedAt,
  })
}
