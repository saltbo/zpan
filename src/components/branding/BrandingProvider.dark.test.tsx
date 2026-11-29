import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { BRANDING_THEME_PRESETS, type BrandingThemeValues, DEFAULT_BRANDING_STYLE } from '@shared/types'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrandingProvider } from './BrandingProvider'

const siteConfig = vi.hoisted(() => ({ theme: null as null | Record<string, unknown> }))

vi.mock('@/hooks/use-site-config', () => ({
  siteConfigQueryKey: ['site-config'],
  useSiteConfig: () => ({
    isLoading: false,
    data: siteConfig.theme
      ? {
          branding: {
            logoUrl: null,
            faviconUrl: null,
            wordmark: null,
            hidePoweredBy: false,
            theme: siteConfig.theme,
          },
        }
      : undefined,
  }),
}))

const html = () => document.documentElement
const themeVar = (name: string) => html().style.getPropertyValue(name)

// The dark surfaces primary text sits on, as `.dark` in globals.css declares them.
const DARK_CARD = 'oklch(0.27 0.003 250)'
const DARK_BACKGROUND = 'oklch(0.22 0 0)'
const DARK_SURFACES = { card: '#252728', background: '#1b1b1b' }

function luminance(hex: string) {
  const channels = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
  const [r, g, b] = channels.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a: string, b: string) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

function hexColor(value: string) {
  expect(value).toMatch(/^#[0-9a-f]{6}$/i)
  return value
}

function customTheme(primary: string): BrandingThemeValues {
  return {
    primary_color: primary,
    primary_foreground: '#ffffff',
    canvas_color: '#f8fafc',
    sidebar_accent_color: '#dbeafe',
    ring_color: primary,
  }
}

function camel(values: BrandingThemeValues) {
  return {
    primaryColor: values.primary_color,
    primaryForeground: values.primary_foreground,
    canvasColor: values.canvas_color,
    sidebarAccentColor: values.sidebar_accent_color,
    ringColor: values.ring_color,
  }
}

function brand(theme: { preset: string } | { custom: BrandingThemeValues }) {
  siteConfig.theme =
    'preset' in theme
      ? { mode: 'preset', preset: theme.preset, custom: null, configured: true, style: DEFAULT_BRANDING_STYLE }
      : {
          mode: 'custom',
          preset: 'default',
          custom: camel(theme.custom),
          configured: true,
          style: DEFAULT_BRANDING_STYLE,
        }
}

afterEach(() => {
  cleanup()
  html().classList.remove('dark')
  siteConfig.theme = null
})

const cases: [string, { preset: string } | { custom: BrandingThemeValues }][] = [
  ...Object.keys(BRANDING_THEME_PRESETS).map(
    (preset) => [`preset ${preset}`, { preset }] as [string, { preset: string }],
  ),
  ['custom very dark', { custom: customTheme('#050510') }],
  ['custom black', { custom: customTheme('#000000') }],
  ['custom very light', { custom: customTheme('#f4f4f0') }],
  ['custom saturated red', { custom: customTheme('#ff0000') }],
  ['custom saturated blue', { custom: customTheme('#0000ff') }],
  ['custom saturated yellow', { custom: customTheme('#ffff00') }],
  ['custom mid violet', { custom: customTheme('#7c3aed') }],
]

describe('Branded colours in dark mode [spec: branding/dark-contrast]', () => {
  it('declares the dark surfaces the contrast is measured against', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/styles/globals.css'), 'utf8')
    const dark = css.slice(css.indexOf('.dark {'))
    expect(dark).toContain(`--color-card: ${DARK_CARD};`)
    expect(dark).toContain(`--color-background: ${DARK_BACKGROUND};`)
  })

  it.each(cases)('%s: primary text and buttons reach 4.5:1 on the dark surfaces', (_, theme) => {
    brand(theme)
    html().classList.add('dark')
    render(<BrandingProvider>page</BrandingProvider>)

    const primary = hexColor(themeVar('--zpan-theme-primary'))
    const foreground = hexColor(themeVar('--zpan-theme-primary-foreground'))
    const ring = hexColor(themeVar('--zpan-theme-ring'))
    for (const surface of Object.values(DARK_SURFACES)) {
      expect(contrast(primary, surface)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(ring, surface)).toBeGreaterThanOrEqual(3)
    }
    expect(contrast(foreground, primary)).toBeGreaterThanOrEqual(4.5)
  })

  it.each(cases)('%s: light mode keeps the stored colours', (_, theme) => {
    brand(theme)
    render(<BrandingProvider>page</BrandingProvider>)

    const values = 'preset' in theme ? BRANDING_THEME_PRESETS[theme.preset as 'default'] : theme.custom
    expect(themeVar('--zpan-theme-primary')).toBe(values.primary_color)
    expect(themeVar('--zpan-theme-primary-foreground')).toBe(values.primary_foreground)
    expect(themeVar('--zpan-theme-ring')).toBe(values.ring_color)
    expect(themeVar('--zpan-theme-canvas')).toBe(values.canvas_color)
    expect(themeVar('--zpan-theme-sidebar-accent')).toBe(values.sidebar_accent_color)
  })

  it('switches between the light and dark colours when the theme changes', async () => {
    brand({ preset: 'forest' })
    render(<BrandingProvider>page</BrandingProvider>)
    expect(themeVar('--zpan-theme-primary')).toBe(BRANDING_THEME_PRESETS.forest.primary_color)

    await act(async () => html().classList.add('dark'))
    expect(themeVar('--zpan-theme-primary')).not.toBe(BRANDING_THEME_PRESETS.forest.primary_color)
    expect(contrast(hexColor(themeVar('--zpan-theme-primary')), DARK_SURFACES.card)).toBeGreaterThanOrEqual(4.5)

    await act(async () => html().classList.remove('dark'))
    expect(themeVar('--zpan-theme-primary')).toBe(BRANDING_THEME_PRESETS.forest.primary_color)
  })

  it('leaves an unbranded site on the stock theme in both modes', async () => {
    render(<BrandingProvider>page</BrandingProvider>)
    expect(themeVar('--zpan-theme-primary')).toBe('')
    await act(async () => html().classList.add('dark'))
    expect(themeVar('--zpan-theme-primary')).toBe('')
    expect(themeVar('--zpan-theme-primary-foreground')).toBe('')
  })
})
