import type { BindingState } from '@shared/types'
import type { Context } from 'hono'
import { runtimeInfo } from '../usecases/site/instance-info'
import { loadBindingState, normalizeHost, reportPreviewHost } from '../usecases/site/licensing'
import { getSitePublicOrigin } from '../usecases/site/public-origin'
import type { Env } from './platform'

function isWorkerPreview(c: Context<Env>): boolean {
  return c.get('platform').getEnv('ZPAN_PREVIEW') === 'true'
}

export async function licenseRequestHost(c: Context<Env>): Promise<string> {
  if (isWorkerPreview(c)) return new URL(c.req.url).host
  const configured = await getSitePublicOrigin(c.get('deps'))
  if (configured) return new URL(configured).host
  return normalizeHost(c.req.header('host')) ?? new URL(c.req.url).host
}

// The license state for this request's host. On a Worker Preview whose shared
// certificate does not list this preview yet, the preview reports its host to
// Cloud first (see reportPreviewHost). Outside a preview it only reads the state.
export async function loadRequestBindingState(c: Context<Env>, cloudBaseUrl: string): Promise<BindingState> {
  const deps = c.get('deps')
  const currentHost = await licenseRequestHost(c)
  if (isWorkerPreview(c)) {
    await reportPreviewHost(deps, {
      baseUrl: cloudBaseUrl,
      instanceUrl: new URL(c.req.url).origin,
      runtime: runtimeInfo(c.get('platform')),
      currentHost,
    })
  }
  return loadBindingState(deps, { currentHost, cloudBaseUrl })
}
