import { beforeEach, describe, expect, it, vi } from 'vitest'
import { syncPendingRemoteDownloadUsageReports } from '../server/usecases/downloads/remote-download-usage'
import { sweepMediaLibraries } from '../server/usecases/media-library-scan'
import { reconcileImageDomains } from '../server/usecases/site/image-domain-provider'
import { INSTANCE_TELEMETRY_CRON, reportInstanceTelemetry } from '../server/usecases/site/instance-telemetry'
import { runLicensingRefresh } from '../server/usecases/site/licensing'
import { syncPendingCloudTrafficReports } from '../server/usecases/store/traffic-metering'
import { evictTorrents } from '../server/usecases/torrents/eviction'
import { handleScheduled } from '../workers/scheduled'

vi.mock('../server/platform/cloudflare', () => ({
  createCloudflarePlatform: (env: Record<string, string | undefined>) => ({
    db: 'db',
    getEnv: (key: string) => env[key],
  }),
}))

const refreshHourlyRollups = vi.fn()
const purgeExpiredLocks = vi.fn()
const reconcileFreePlanBaselines = vi.fn()
const purgeResourceChanges = vi.fn()
const purgeObjectChanges = vi.fn()
const fakeDeps = {
  instance: 'instance',
  systemOptions: 'system-options',
  adminStats: { refreshHourlyRollups },
  webdavState: { purgeExpiredLocks },
  quota: { reconcileFreePlanBaselines },
  resourceChanges: { purgeBefore: purgeResourceChanges },
  objectChanges: { purgeBefore: purgeObjectChanges },
}
vi.mock('../server/composition', () => ({
  createDeps: vi.fn(() => fakeDeps),
}))

vi.mock('../server/usecases/store/traffic-metering', () => ({
  syncPendingCloudTrafficReports: vi.fn(),
}))

const { mockCreateQuotaRepo, mockResetExpiredTrafficQuotas } = vi.hoisted(() => {
  const resetExpiredTrafficQuotas = vi.fn()
  return {
    mockResetExpiredTrafficQuotas: resetExpiredTrafficQuotas,
    mockCreateQuotaRepo: vi.fn(() => ({ resetExpiredTrafficQuotas })),
  }
})

vi.mock('../server/adapters/repos/quota', () => ({
  createQuotaRepo: mockCreateQuotaRepo,
}))

vi.mock('../server/usecases/site/instance-telemetry', () => ({
  INSTANCE_TELEMETRY_CRON: '0 */12 * * *',
  reportInstanceTelemetry: vi.fn(),
}))

vi.mock('../server/usecases/site/licensing', () => ({
  runLicensingRefresh: vi.fn(),
}))

vi.mock('../server/usecases/site/image-domain-provider', () => ({
  reconcileImageDomains: vi.fn(),
}))

vi.mock('../server/usecases/downloads/remote-download-usage', () => ({
  syncPendingRemoteDownloadUsageReports: vi.fn(),
}))

vi.mock('../server/usecases/media-library-scan', () => ({
  sweepMediaLibraries: vi.fn(),
}))

vi.mock('../server/usecases/torrents/eviction', () => ({
  evictTorrents: vi.fn(),
}))

describe('handleScheduled', () => {
  beforeEach(() => {
    vi.mocked(syncPendingCloudTrafficReports).mockReset()
    vi.mocked(syncPendingRemoteDownloadUsageReports).mockReset()
    vi.mocked(sweepMediaLibraries).mockReset()
    vi.mocked(evictTorrents).mockReset()
    vi.mocked(reportInstanceTelemetry).mockReset()
    vi.mocked(runLicensingRefresh).mockReset()
    vi.mocked(reconcileImageDomains).mockReset()
    mockResetExpiredTrafficQuotas.mockReset()
    refreshHourlyRollups.mockReset()
    purgeExpiredLocks.mockReset()
    reconcileFreePlanBaselines.mockReset()
    purgeResourceChanges.mockReset()
    purgeObjectChanges.mockReset()
  })

  it('syncs usage reports on the traffic cron only', async () => {
    await handleScheduled({ cron: '*/10 * * * *' }, { DB: {} as D1Database, ZPAN_CLOUD_URL: 'https://cloud.example' })

    expect(syncPendingCloudTrafficReports).toHaveBeenCalledWith(fakeDeps, { cloudBaseUrl: 'https://cloud.example' })
    expect(syncPendingRemoteDownloadUsageReports).toHaveBeenCalledWith(fakeDeps, {
      cloudBaseUrl: 'https://cloud.example',
    })
    expect(sweepMediaLibraries).toHaveBeenCalledWith(fakeDeps, { cloudBaseUrl: 'https://cloud.example' })
    expect(evictTorrents).toHaveBeenCalledWith(fakeDeps)
    expect(refreshHourlyRollups).not.toHaveBeenCalled()
    expect(reconcileFreePlanBaselines).toHaveBeenCalledOnce()
    expect(runLicensingRefresh).not.toHaveBeenCalled()
    expect(reportInstanceTelemetry).not.toHaveBeenCalled()
  })

  it('skips the media library sweep where background jobs are disabled', async () => {
    await handleScheduled({ cron: '*/10 * * * *' }, { DB: {} as D1Database, ZPAN_ARCHIVE_JOBS_ENABLED: 'false' })

    expect(syncPendingCloudTrafficReports).toHaveBeenCalledOnce()
    expect(sweepMediaLibraries).not.toHaveBeenCalled()
  })

  it('refreshes hourly rollups on the dedicated stats cron only', async () => {
    await handleScheduled({ cron: '10 * * * *' }, { DB: {} as D1Database })

    expect(refreshHourlyRollups).toHaveBeenCalledOnce()
    expect(sweepMediaLibraries).not.toHaveBeenCalled()
    expect(evictTorrents).not.toHaveBeenCalled()
    expect(purgeExpiredLocks).toHaveBeenCalledOnce()
    expect(purgeResourceChanges).toHaveBeenCalledOnce()
    expect(purgeObjectChanges).toHaveBeenCalledWith(purgeResourceChanges.mock.calls[0]?.[0])
    expect(reconcileImageDomains).toHaveBeenCalledWith(fakeDeps)
    expect(reconcileFreePlanBaselines).not.toHaveBeenCalled()
    expect(syncPendingCloudTrafficReports).not.toHaveBeenCalled()
    expect(syncPendingRemoteDownloadUsageReports).not.toHaveBeenCalled()
    expect(runLicensingRefresh).not.toHaveBeenCalled()
  })

  it('refreshes licensing on the licensing cron only', async () => {
    await handleScheduled({ cron: '0 */6 * * *' }, { DB: {} as D1Database, ZPAN_CLOUD_URL: 'https://cloud.example' })

    expect(runLicensingRefresh).toHaveBeenCalledWith(fakeDeps, 'https://cloud.example')
    expect(syncPendingCloudTrafficReports).not.toHaveBeenCalled()
    expect(syncPendingRemoteDownloadUsageReports).not.toHaveBeenCalled()
    expect(reportInstanceTelemetry).not.toHaveBeenCalled()
  })

  it('resets expired traffic quotas on the monthly reset cron only', async () => {
    await handleScheduled({ cron: '0 0 1 * *' }, { DB: {} as D1Database, ZPAN_CLOUD_URL: 'https://cloud.example' })

    expect(mockResetExpiredTrafficQuotas).toHaveBeenCalled()
    expect(mockCreateQuotaRepo).toHaveBeenCalledWith('db')
    expect(runLicensingRefresh).not.toHaveBeenCalled()
    expect(syncPendingCloudTrafficReports).not.toHaveBeenCalled()
    expect(syncPendingRemoteDownloadUsageReports).not.toHaveBeenCalled()
    expect(reportInstanceTelemetry).not.toHaveBeenCalled()
  })

  it('reports instance telemetry on the 12-hour telemetry cron only', async () => {
    await handleScheduled(
      { cron: INSTANCE_TELEMETRY_CRON },
      {
        DB: {} as D1Database,
        ZPAN_CLOUD_URL: 'https://cloud.example',
      },
    )

    expect(reportInstanceTelemetry).toHaveBeenCalledTimes(1)
    expect(reportInstanceTelemetry).toHaveBeenCalledWith(fakeDeps, {
      config: {
        allowIp: true,
      },
      cron: '0 */12 * * *',
      trigger: 'scheduled',
      runtime: {
        runtime: 'workerd',
        platform: 'cloudflare-workers',
      },
    })
    expect(runLicensingRefresh).not.toHaveBeenCalled()
    expect(syncPendingCloudTrafficReports).not.toHaveBeenCalled()
    expect(syncPendingRemoteDownloadUsageReports).not.toHaveBeenCalled()
  })
})
