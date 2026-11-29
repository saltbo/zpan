import { siteConfigSchema } from '@shared/schemas'
import { currentCacheEvents } from '../cache/context'
import { backgroundJobsEnabled } from '../platform/interface'
import { siteConfigCacheControl } from '../usecases/site/config-cache'
import { getSiteConfig } from '../usecases/site/configz'
import { authRoute, jsonContent } from './openapi'
import { createRouter } from './router'
import { siteConfigSavedAt } from './site-config-saved'

const getRoute = authRoute(
  { public: true },
  {
    operationId: 'getSiteConfig',
    summary: 'Get public site configuration',
    tags: ['Site Config'],
    method: 'get',
    path: '/',
    responses: {
      200: jsonContent(siteConfigSchema, 'Public site configuration'),
      304: { description: 'Not modified' },
    },
  },
)

const encoder = new TextEncoder()

async function responseEtag(body: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(body))
  return `"${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}"`
}

export const configz = createRouter().openapi(getRoute, async (c) => {
  const storedConfig = await getSiteConfig(c.get('deps'), c.req.url, {
    notBefore: siteConfigSavedAt(c.req.header('Cookie')),
  })
  const previewOrigin = c.get('platform').getEnv('ZPAN_PREVIEW') === 'true' ? new URL(c.req.url).origin : undefined
  const config = {
    ...storedConfig,
    site: { ...storedConfig.site, ...(previewOrigin ? { publicUrl: previewOrigin } : {}) },
    services: {
      ...storedConfig.services,
      webdav: {
        ...storedConfig.services.webdav,
        ...(previewOrigin ? { url: `${previewOrigin}/dav/` } : {}),
      },
      archive: { enabled: backgroundJobsEnabled(c.get('platform')) },
    },
  }
  const body = JSON.stringify(config)
  const etag = await responseEtag(body)
  const cacheControl = siteConfigCacheControl(c.get('deps'))
  const headers = { 'Cache-Control': cacheControl, ETag: etag }
  const cacheTier =
    [...currentCacheEvents()].reverse().find((event) => event.namespace === 'site-config')?.tier ?? 'source'
  const responseHeaders = { ...headers, 'X-ZPan-Cache': cacheTier }
  if (c.req.header('If-None-Match') === etag) return c.body(null, 304, responseHeaders)
  return c.json(config, 200, responseHeaders)
})
