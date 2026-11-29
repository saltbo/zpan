import type {
  AdminAuditRoute,
  AdminInviteCodesRoute,
  AdminOverviewRoute,
  AdminQuotasRoute,
  AdminSiteInvitationsRoute,
  AdminStatsRoute,
  AdminTeamsRoute,
  AdminTorrentSettingsRoute,
  AdminTorrentsRoute,
  AnnouncementsRoute,
  AuthedSharesRoute,
  AuthProvidersRoute,
  BackgroundJobsRoute,
  BrandingAdminRoute,
  CloudStoreRoute,
  ConfigzRoute,
  DownloaderSelfRoute,
  DownloadersRoute,
  DownloadTasksLiveRoute,
  DownloadTasksRoute,
  EmailConfigRoute,
  EventsRoute,
  IhostConfigRoute,
  IhostRoute,
  ImageDomainProviderRoute,
  LicensingAdminRoute,
  LicensingRoute,
  MediaLibrariesRoute,
  MediaRoute,
  NotificationsRoute,
  OAuthGrantsRoute,
  ObjectsRoute,
  PublicSharesRoute,
  PublicSiteInvitationsRoute,
  PublicTeamsRoute,
  SiteSettingsRoute,
  StoragesRoute,
  StorageUsageRoute,
  SystemRoute,
  TeamsRoute,
  TrashRoute,
  UserQuotasRoute,
  UsersRoute,
  WorkspaceTorrentsRoute,
} from '@server/app'
import { hc } from 'hono/client'
import { requestLanguageHeaders } from './request-language'

// Every request names the UI language, so API error messages come back in it.
const opts = { init: { credentials: 'include' as RequestCredentials }, headers: requestLanguageHeaders }
const absoluteUrlBase = (path: string) => {
  const origin = typeof window === 'undefined' ? 'http://localhost' : window.location.origin
  return new URL(path, origin).toString()
}

export const objects = hc<ObjectsRoute>('/api/objects', opts)
export const downloadTasksApi = hc<DownloadTasksRoute>('/api/downloads/tasks', opts)
export const downloaderSelfApi = hc<DownloaderSelfRoute>('/api/downloads/downloaders', opts)
export const trash = hc<TrashRoute>('/api/trash', opts)
export const oauthGrantsApi = hc<OAuthGrantsRoute>('/api', opts)
export const storages = hc<StoragesRoute>('/api/site/storages', opts)
export const storageUsageApi = hc<StorageUsageRoute>('/api/storage', opts)
export const adminDownloadersApi = hc<DownloadersRoute>('/api/downloads/downloaders', opts)
// One users resource: self (/me/avatar), public profile (/:username), and admin management.
export const users = hc<UsersRoute>('/api/users', opts)
export const adminQuotas = hc<AdminQuotasRoute>('/api/quotas', opts)
export const adminTeams = hc<AdminTeamsRoute>('/api/teams', opts)
export const userQuotas = hc<UserQuotasRoute>('/api/quotas', opts)
export const cloudStoreApi = hc<CloudStoreRoute>('/api/store', opts)
export const system = hc<SystemRoute>('/api/site', opts)
export const configzApi = hc<ConfigzRoute>('/api/configz', opts)
export const siteSettingsApi = hc<SiteSettingsRoute>('/api/site/settings', opts)
// Admin auth-provider management; public provider summaries come from configz.
export const authProviders = hc<AuthProvidersRoute>('/api/site/auth-providers', opts)
export const inviteCodes = hc<AdminInviteCodesRoute>('/api/site/invite-codes', opts)
export const adminSiteInvitations = hc<AdminSiteInvitationsRoute>('/api/site/invitations', opts)
export const emailConfig = hc<EmailConfigRoute>('/api/site/settings/email', opts)
export const imageDomainProviderApi = hc<ImageDomainProviderRoute>('/api/site/settings/image-domains', opts)
export const teamsApi = hc<TeamsRoute>('/api/teams', opts)
export const publicTeamsApi = hc<PublicTeamsRoute>('/api/teams', { headers: requestLanguageHeaders })
export const notificationsApi = hc<NotificationsRoute>('/api/notifications', opts)
// One announcements resource (user feed + admin management, gated per-route).
export const announcementsApi = hc<AnnouncementsRoute>('/api/site/announcements', opts)
export const backgroundJobsApi = hc<BackgroundJobsRoute>('/api/background-jobs', opts)
export const mediaLibrariesApi = hc<MediaLibrariesRoute>('/api/media-libraries', opts)
export const mediaApi = hc<MediaRoute>('/api/media', opts)
export const downloadTasksLiveApi = hc<DownloadTasksLiveRoute>(absoluteUrlBase('/api/downloads/progress-socket'), opts)
export const eventsUrlApi = hc<EventsRoute>(absoluteUrlBase('/api/events'), opts)

// Shares are a single resource; separate clients only because Hono RPC types
// are split across two sub-apps (public vs. authed) mounted at the same path.
export const publicSharesApi = hc<PublicSharesRoute>('/api/shares', opts)
export const authedSharesApi = hc<AuthedSharesRoute>('/api/shares', opts)

export const ihostConfigApi = hc<IhostConfigRoute>('/api/image-hosting/config', opts)
export const ihostApi = hc<IhostRoute>('/api/image-hosting', opts)
export const licensingApi = hc<LicensingRoute>('/api/site/licensing', opts)
export const licensingAdminApi = hc<LicensingAdminRoute>('/api/site/licensing', opts)
export const brandingAdminApi = hc<BrandingAdminRoute>('/api/site/settings/branding', opts)
export const adminAuditApi = hc<AdminAuditRoute>('/api/site/audit-events', opts)
export const adminTorrentsApi = hc<AdminTorrentsRoute>('/api/site/torrents', opts)
export const workspaceTorrentsApi = hc<WorkspaceTorrentsRoute>('/api/torrents', opts)
export const adminTorrentSettingsApi = hc<AdminTorrentSettingsRoute>('/api/site/settings/torrents', opts)
export const adminOverviewApi = hc<AdminOverviewRoute>('/api/site/analytics', opts)
export const siteStatsApi = hc<AdminStatsRoute>('/api/site/analytics', opts)
export const publicSiteInvitations = hc<PublicSiteInvitationsRoute>('/api/site/invitations', opts)
