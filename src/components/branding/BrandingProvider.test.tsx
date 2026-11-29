import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrandingProvider, brandingStyleAttributes } from './BrandingProvider'

const siteConfig = vi.hoisted(() => ({ style: null as null | Record<string, string> }))

vi.mock('@/hooks/use-site-config', () => ({
  siteConfigQueryKey: ['site-config'],
  useSiteConfig: () => ({
    isLoading: false,
    data: siteConfig.style
      ? {
          branding: {
            logoUrl: null,
            faviconUrl: null,
            wordmark: null,
            hidePoweredBy: false,
            theme: { mode: 'preset', preset: 'default', custom: null, configured: false, style: siteConfig.style },
          },
        }
      : undefined,
  }),
}))

const html = () => document.documentElement

afterEach(() => {
  cleanup()
  siteConfig.style = null
})

describe('BrandingProvider style levels [spec: branding/style-applied]', () => {
  it('writes the default levels on <html> before the site config loads', () => {
    render(<BrandingProvider>page</BrandingProvider>)

    expect(html().dataset).toMatchObject({
      zpanRadius: 'default',
      zpanButton: 'default',
      zpanDepth: 'default',
      zpanSigninBackground: 'plain',
      zpanWordmark: 'solid',
    })
  })

  it("writes the site's levels on <html> and removes them on unmount", () => {
    siteConfig.style = {
      radius: 'compact',
      button: 'pill',
      depth: 'raised',
      signin_background: 'spotlight',
      wordmark: 'gradient',
    }
    const { unmount } = render(<BrandingProvider>page</BrandingProvider>)

    expect(html().dataset).toMatchObject({
      zpanRadius: 'compact',
      zpanButton: 'pill',
      zpanDepth: 'raised',
      zpanSigninBackground: 'spotlight',
      zpanWordmark: 'gradient',
    })

    unmount()
    expect(html().hasAttribute('data-zpan-radius')).toBe(false)
    expect(html().hasAttribute('data-zpan-button')).toBe(false)
    expect(html().hasAttribute('data-zpan-depth')).toBe(false)
    expect(html().hasAttribute('data-zpan-signin-background')).toBe(false)
    expect(html().hasAttribute('data-zpan-wordmark')).toBe(false)
  })

  it('maps each option to its data attribute', () => {
    expect(
      brandingStyleAttributes({
        radius: 'rounded',
        button: 'default',
        depth: 'flat',
        signin_background: 'grid',
        wordmark: 'gradient',
      }),
    ).toEqual({
      'data-zpan-radius': 'rounded',
      'data-zpan-button': 'default',
      'data-zpan-depth': 'flat',
      'data-zpan-signin-background': 'grid',
      'data-zpan-wordmark': 'gradient',
    })
  })
})
