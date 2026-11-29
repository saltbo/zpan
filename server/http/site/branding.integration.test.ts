import { describe, expect, it } from 'vitest'
import type { SiteConfig } from '../../../shared/schemas'
import type { BrandingConfig } from '../../../shared/types'
import { adminHeaders, authedHeaders, createTestApp, seedProLicense as seedProLicenseRow } from '../../test/setup.js'

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function seedProLicense(db: Awaited<ReturnType<typeof createTestApp>>['db']) {
  await seedProLicenseRow(db)
}

async function seedBrandingOption(db: Awaited<ReturnType<typeof createTestApp>>['db'], key: string, value: string) {
  const { systemOptions } = await import('../../db/schema.js')
  await db.insert(systemOptions).values({ key, value })
}

async function getPublicBranding(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
): Promise<SiteConfig['branding']> {
  const response = await app.request('/api/configz')
  expect(response.status).toBe(200)
  return ((await response.json()) as SiteConfig).branding
}

// ─── Branding in GET /api/configz ───────────────────────────────────────────

describe('branding in GET /api/configz', () => {
  it('returns defaults when no branding configured [spec: branding/defaults]', async () => {
    const { app } = await createTestApp()
    const body = await getPublicBranding(app)
    expect(body).toMatchObject({
      logoUrl: null,
      faviconUrl: null,
      wordmark: null,
      hidePoweredBy: false,
      theme: {
        mode: 'preset',
        preset: 'default',
        custom: null,
        configured: false,
      },
    })
  })

  it('is accessible without authentication [spec: branding/public]', async () => {
    const { app } = await createTestApp()
    const res = await app.request('/api/configz')
    expect(res.status).toBe(200)
  })

  it('returns stored branding values when set [spec: branding/stored-values]', async () => {
    const { app, db } = await createTestApp()
    await seedBrandingOption(db, 'branding_wordmark_text', 'MyCloud')
    await seedBrandingOption(db, 'branding_hide_powered_by', 'true')

    const body = await getPublicBranding(app)
    expect(body.wordmark).toBe('MyCloud')
    expect(body.hidePoweredBy).toBe(true)
  })

  it('still returns a legacy absolute-URL logo/favicon unchanged [spec: branding/legacy-url-compat]', async () => {
    const { app, db } = await createTestApp()
    await seedBrandingOption(db, 'branding_logo_url', 'https://cdn.example.com/_system/branding/logo.svg')
    await seedBrandingOption(db, 'branding_favicon_url', 'https://cdn.example.com/_system/branding/favicon.png')

    const body = await getPublicBranding(app)
    expect(body.logoUrl).toBe('https://cdn.example.com/_system/branding/logo.svg')
    expect(body.faviconUrl).toBe('https://cdn.example.com/_system/branding/favicon.png')
  })

  it('returns stored built-in theme values when set', async () => {
    const { app, db } = await createTestApp()
    await seedBrandingOption(db, 'branding_theme_mode', 'preset')
    await seedBrandingOption(db, 'branding_theme_preset', 'forest')

    const body = await getPublicBranding(app)
    expect(body.theme).toMatchObject({
      mode: 'preset',
      preset: 'forest',
      custom: null,
      configured: true,
    })
  })

  it('returns stored custom theme values when set [spec: branding/custom-theme]', async () => {
    const { app, db } = await createTestApp()
    await seedBrandingOption(db, 'branding_theme_mode', 'custom')
    await seedBrandingOption(db, 'branding_theme_primary_color', '#123456')
    await seedBrandingOption(db, 'branding_theme_primary_foreground', '#fff')
    await seedBrandingOption(db, 'branding_theme_canvas_color', '#f1f5f9')
    await seedBrandingOption(db, 'branding_theme_sidebar_accent_color', '#dbeafe')
    await seedBrandingOption(db, 'branding_theme_ring_color', '#0f172a')

    const body = await getPublicBranding(app)
    expect(body.theme).toMatchObject({
      mode: 'custom',
      configured: true,
      custom: {
        primaryColor: '#123456',
        primaryForeground: '#fff',
        canvasColor: '#f1f5f9',
        sidebarAccentColor: '#dbeafe',
        ringColor: '#0f172a',
      },
    })
  })
})

// ─── PUT /api/site/settings/branding ──────────────────────────────────────────────────

describe('PUT /api/site/settings/branding', () => {
  it('returns 401 without auth', async () => {
    const { app } = await createTestApp()
    const res = await app.request('/api/site/settings/branding', { method: 'PUT' })
    expect(res.status).toBe(401)
  })

  it('returns 403 for non-admin [spec: branding/admin-only]', async () => {
    const { app } = await createTestApp()
    // First user is auto-promoted to admin — create them first, then the non-admin
    await adminHeaders(app)
    const headers = await authedHeaders(app, 'user@example.com')
    const res = await app.request('/api/site/settings/branding', { method: 'PUT', headers })
    expect(res.status).toBe(403)
  })

  it('returns 402 when white_label feature is not available (no Pro) [spec: branding/white-label-gated]', async () => {
    const { app } = await createTestApp()
    const headers = await adminHeaders(app)
    const res = await app.request('/api/site/settings/branding', { method: 'PUT', headers })
    expect(res.status).toBe(402)
    const body = (await res.json()) as { error: { details: { reason: string; metadata?: { feature?: string } }[] } }
    expect(body.error.details[0]?.reason).toBe('FEATURE_NOT_AVAILABLE')
    expect(body.error.details[0]?.metadata?.feature).toBe('white_label')
  })

  it('returns 415 when body is not multipart [spec: branding/multipart-required]', async () => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)
    const res = await app.request('/api/site/settings/branding', {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(415)
  })

  it('returns 422 when wordmark_text exceeds 24 chars [spec: branding/wordmark-length]', async () => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)

    const form = new FormData()
    form.set('wordmark_text', 'x'.repeat(25))
    const res = await app.request('/api/site/settings/branding', { method: 'PUT', headers, body: form })
    expect(res.status).toBe(422)
  })

  it('saves wordmark_text and hide_powered_by without file upload [spec: branding/save-text]', async () => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)

    const form = new FormData()
    form.set('wordmark_text', 'MyCloud')
    form.set('hide_powered_by', 'true')

    const res = await app.request('/api/site/settings/branding', { method: 'PUT', headers, body: form })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { wordmark_text: string; hide_powered_by: boolean }
    expect(body.wordmark_text).toBe('MyCloud')
    expect(body.hide_powered_by).toBe(true)

    const publicBranding = await getPublicBranding(app)
    expect(publicBranding.wordmark).toBe('MyCloud')
    expect(publicBranding.hidePoweredBy).toBe(true)
  })

  it('saves a built-in theme selection [spec: branding/builtin-theme]', async () => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)

    const form = new FormData()
    form.set('theme_mode', 'preset')
    form.set('theme_preset', 'ocean')

    const res = await app.request('/api/site/settings/branding', { method: 'PUT', headers, body: form })
    expect(res.status).toBe(200)
    const body = (await res.json()) as BrandingConfig
    expect(body.theme).toMatchObject({ mode: 'preset', preset: 'ocean', configured: true })

    expect((await getPublicBranding(app)).theme).toMatchObject({
      mode: 'preset',
      preset: 'ocean',
      configured: true,
    })
  })

  it('saves custom theme colors when valid [spec: branding/save-custom-theme]', async () => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)

    const form = new FormData()
    form.set('theme_mode', 'custom')
    form.set('theme_primary_color', '#123')
    form.set('theme_primary_foreground', '#ffffff')
    form.set('theme_canvas_color', '#f8fafc')
    form.set('theme_sidebar_accent_color', '#dbeafe')
    form.set('theme_ring_color', '#0f172a')

    const res = await app.request('/api/site/settings/branding', { method: 'PUT', headers, body: form })
    expect(res.status).toBe(200)
    const body = (await res.json()) as BrandingConfig
    expect(body.theme.custom).toMatchObject({
      primary_color: '#123',
      primary_foreground: '#ffffff',
      canvas_color: '#f8fafc',
      sidebar_accent_color: '#dbeafe',
      ring_color: '#0f172a',
    })
  })

  it('returns 422 for invalid custom colors without changing stored theme [spec: branding/invalid-colors]', async () => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)
    await seedBrandingOption(db, 'branding_theme_mode', 'preset')
    await seedBrandingOption(db, 'branding_theme_preset', 'forest')

    const form = new FormData()
    form.set('theme_mode', 'custom')
    form.set('theme_primary_color', 'blue')
    form.set('theme_primary_foreground', '#ffffff')
    form.set('theme_canvas_color', '#f8fafc')
    form.set('theme_sidebar_accent_color', '#dbeafe')
    form.set('theme_ring_color', '#0f172a')

    const res = await app.request('/api/site/settings/branding', { method: 'PUT', headers, body: form })
    expect(res.status).toBe(422)

    expect((await getPublicBranding(app)).theme).toMatchObject({
      mode: 'preset',
      preset: 'forest',
      configured: true,
    })
  })

  it('returns 422 for inherited object property theme presets', async () => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)

    const form = new FormData()
    form.set('theme_mode', 'preset')
    form.set('theme_preset', 'toString')

    const res = await app.request('/api/site/settings/branding', { method: 'PUT', headers, body: form })
    expect(res.status).toBe(422)
  })

  it('stores an uploaded logo as a data URI — no public storage required [spec: branding/logo-upload]', async () => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)
    // Intentionally no storage seeded — branding must not depend on mode='public' storage.

    const svg = '<svg></svg>'
    const logoFile = new File([svg], 'logo.svg', { type: 'image/svg+xml' })
    const form = new FormData()
    form.set('logo', logoFile)

    const res = await app.request('/api/site/settings/branding', { method: 'PUT', headers, body: form })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { logo_url: string }
    const expected = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`
    expect(body.logo_url).toBe(expected)

    expect((await getPublicBranding(app)).logoUrl).toBe(expected)
  })

  it('stores an uploaded favicon as a data URI [spec: branding/favicon-upload]', async () => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)

    const bytes = new Uint8Array([1, 2, 3, 4, 5])
    const faviconFile = new File([bytes], 'favicon.ico', { type: 'image/x-icon' })
    const form = new FormData()
    form.set('favicon', faviconFile)

    const res = await app.request('/api/site/settings/branding', { method: 'PUT', headers, body: form })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { favicon_url: string }
    const expected = `data:image/x-icon;base64,${Buffer.from(bytes).toString('base64')}`
    expect(body.favicon_url).toBe(expected)
  })

  it('returns 400 for invalid logo MIME type [spec: branding/logo-mime]', async () => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)

    const badFile = new File(['data'], 'malware.exe', { type: 'application/octet-stream' })
    const form = new FormData()
    form.set('logo', badFile)

    const res = await app.request('/api/site/settings/branding', { method: 'PUT', headers, body: form })
    expect(res.status).toBe(400)
  })

  it('returns 413 for a logo exceeding 256 KB [spec: branding/logo-size]', async () => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)

    const bigFile = new File([new Uint8Array(256 * 1024 + 1)], 'big.png', { type: 'image/png' })
    const form = new FormData()
    form.set('logo', bigFile)

    const res = await app.request('/api/site/settings/branding', { method: 'PUT', headers, body: form })
    expect(res.status).toBe(413)
  })

  it('returns 413 for a favicon exceeding 64 KB [spec: branding/favicon-size]', async () => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)

    // Under the 256 KB logo cap, but over the 64 KB favicon cap — proves per-field limits.
    const bigFile = new File([new Uint8Array(64 * 1024 + 1)], 'big.png', { type: 'image/png' })
    const form = new FormData()
    form.set('favicon', bigFile)

    const res = await app.request('/api/site/settings/branding', { method: 'PUT', headers, body: form })
    expect(res.status).toBe(413)
  })
})

// ─── DELETE /api/site/settings/branding/:field ────────────────────────────────────────

describe('DELETE /api/site/settings/branding/:field', () => {
  it('returns 401 without auth', async () => {
    const { app } = await createTestApp()
    const res = await app.request('/api/site/settings/branding/logo', { method: 'DELETE' })
    expect(res.status).toBe(401)
  })

  it('returns 402 without Pro feature', async () => {
    const { app } = await createTestApp()
    const headers = await adminHeaders(app)
    const res = await app.request('/api/site/settings/branding/logo', { method: 'DELETE', headers })
    expect(res.status).toBe(402)
  })

  it('resets a text field [spec: branding/reset-field]', async () => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)
    await seedBrandingOption(db, 'branding_wordmark_text', 'MyCloud')

    const res = await app.request('/api/site/settings/branding/wordmark_text', { method: 'DELETE', headers })
    expect(res.status).toBe(204)

    // Verify removed from DB
    const { systemOptions } = await import('../../db/schema.js')
    const { eq } = await import('drizzle-orm')
    const rows = await db.select().from(systemOptions).where(eq(systemOptions.key, 'branding_wordmark_text'))
    expect(rows.length).toBe(0)
  })

  it('resets theme fields', async () => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)
    await seedBrandingOption(db, 'branding_theme_mode', 'preset')
    await seedBrandingOption(db, 'branding_theme_preset', 'rose')

    const res = await app.request('/api/site/settings/branding/theme', { method: 'DELETE', headers })
    expect(res.status).toBe(204)
    const body = await getPublicBranding(app)
    expect(body.theme).toMatchObject({
      mode: 'preset',
      preset: 'default',
      custom: null,
      configured: false,
    })
  })

  it('resets all theme settings from an individual theme field reset', async () => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)
    await seedBrandingOption(db, 'branding_theme_mode', 'preset')
    await seedBrandingOption(db, 'branding_theme_preset', 'rose')

    const res = await app.request('/api/site/settings/branding/theme_preset', { method: 'DELETE', headers })
    expect(res.status).toBe(204)
    const body = await getPublicBranding(app)
    expect(body.theme.configured).toBe(false)
  })

  it('returns 400 for invalid field name', async () => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)

    const res = await app.request('/api/site/settings/branding/invalid_field', { method: 'DELETE', headers })
    expect(res.status).toBe(400)
  })
})

describe('PUT /api/site/settings/branding rejection field [spec: branding/rejection-field]', () => {
  const colors = {
    theme_primary_color: '#2563eb',
    theme_primary_foreground: '#ffffff',
    theme_canvas_color: '#f8fafc',
    theme_sidebar_accent_color: '#dbeafe',
    theme_ring_color: '#0f172a',
  }
  const cases: { name: string; status: number; field: string; message?: string; fill: (form: FormData) => void }[] = [
    {
      name: 'an invalid theme_mode',
      status: 422,
      field: 'theme_mode',
      message: 'Choose a preset or a custom theme',
      fill: (f) => f.set('theme_mode', 'dark'),
    },
    {
      name: 'an invalid theme_preset',
      status: 422,
      field: 'theme_preset',
      message: 'Choose one of the theme presets',
      fill: (f) => f.set('theme_preset', 'nope'),
    },
    {
      name: 'an invalid custom color',
      status: 422,
      field: 'theme_canvas_color',
      message: 'Enter a hex color, such as #1a73e8',
      fill: (f) => {
        f.set('theme_mode', 'custom')
        for (const [k, v] of Object.entries(colors)) f.set(k, v)
        f.set('theme_canvas_color', 'blue')
      },
    },
    {
      name: 'a custom theme missing a color',
      status: 422,
      field: 'theme_ring_color',
      message: 'Enter a color for the custom theme',
      fill: (f) => {
        f.set('theme_mode', 'custom')
        for (const [k, v] of Object.entries(colors)) if (k !== 'theme_ring_color') f.set(k, v)
      },
    },
    {
      name: 'a wordmark over 24 chars',
      status: 422,
      field: 'wordmark_text',
      message: 'Keep the wordmark to 24 characters or fewer',
      fill: (f) => f.set('wordmark_text', 'x'.repeat(25)),
    },
    {
      name: 'a logo of the wrong type',
      status: 400,
      field: 'logo',
      fill: (f) => f.set('logo', new File(['data'], 'a.exe', { type: 'application/octet-stream' })),
    },
    {
      name: 'a logo that is too large',
      status: 413,
      field: 'logo',
      fill: (f) => f.set('logo', new File([new Uint8Array(256 * 1024 + 1)], 'big.png', { type: 'image/png' })),
    },
    {
      name: 'a favicon of the wrong type',
      status: 400,
      field: 'favicon',
      fill: (f) => f.set('favicon', new File(['data'], 'a.jpg', { type: 'image/jpeg' })),
    },
    {
      name: 'a favicon that is too large',
      status: 413,
      field: 'favicon',
      fill: (f) => f.set('favicon', new File([new Uint8Array(64 * 1024 + 1)], 'big.png', { type: 'image/png' })),
    },
  ]

  for (const c of cases) {
    it(`names ${c.field} for ${c.name}`, async () => {
      const { app, db } = await createTestApp()
      const headers = await adminHeaders(app)
      await seedProLicense(db)

      const form = new FormData()
      c.fill(form)
      const res = await app.request('/api/site/settings/branding', { method: 'PUT', headers, body: form })
      expect(res.status).toBe(c.status)
      const body = (await res.json()) as {
        error: { message: string; details: { metadata?: { field?: string } }[] }
      }
      expect(body.error.details[0]?.metadata?.field).toBe(c.field)
      if (c.message) expect(body.error.message).toBe(c.message)
    })
  }

  it('words a theme rejection in the request language without the field name [spec: form-errors/branding]', async () => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)

    const form = new FormData()
    form.set('theme_canvas_color', 'blue')
    const res = await app.request('/api/site/settings/branding', {
      method: 'PUT',
      headers: { ...headers, 'Accept-Language': 'zh-CN' },
      body: form,
    })
    expect(res.status).toBe(422)
    const body = (await res.json()) as { error: { message: string } }
    expect(body.error.message).toBe('请输入十六进制颜色，例如 #1a73e8')
  })
})

// ─── Style options ───────────────────────────────────────────────────────────

describe('branding style options', () => {
  async function putBranding(
    app: Awaited<ReturnType<typeof createTestApp>>['app'],
    headers: HeadersInit,
    form: FormData,
  ) {
    return app.request('/api/site/settings/branding', { method: 'PUT', headers, body: form })
  }

  it('serves the default level of every option when none is stored [spec: branding/style-default]', async () => {
    const { app } = await createTestApp()
    const { theme } = await getPublicBranding(app)
    expect(theme.style).toEqual({
      radius: 'default',
      button: 'default',
      depth: 'default',
      signin_background: 'plain',
      wordmark: 'solid',
    })
    expect(theme.configured).toBe(false)
  })

  it('falls back to the default level for a stored level it no longer knows', async () => {
    const { app, db } = await createTestApp()
    await seedBrandingOption(db, 'branding_theme_radius', 'huge')
    await seedBrandingOption(db, 'branding_theme_depth', 'raised')
    expect((await getPublicBranding(app)).theme.style).toEqual({
      radius: 'default',
      button: 'default',
      depth: 'raised',
      signin_background: 'plain',
      wordmark: 'solid',
    })
  })

  it('saves and serves style levels without touching the colors [spec: branding/save-style]', async () => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)

    const form = new FormData()
    form.set('theme_radius', 'rounded')
    form.set('theme_button', 'pill')
    form.set('theme_depth', 'flat')
    const res = await putBranding(app, headers, form)
    expect(res.status).toBe(200)
    const body = (await res.json()) as BrandingConfig
    expect(body.theme.style).toEqual({
      radius: 'rounded',
      button: 'pill',
      depth: 'flat',
      signin_background: 'plain',
      wordmark: 'solid',
    })
    expect(body.theme.configured).toBe(false)

    const { theme } = await getPublicBranding(app)
    expect(theme.style).toEqual({
      radius: 'rounded',
      button: 'pill',
      depth: 'flat',
      signin_background: 'plain',
      wordmark: 'solid',
    })
    expect(theme).toMatchObject({ mode: 'preset', preset: 'default', custom: null, configured: false })
  })

  it('saves and serves the sign-in background and wordmark levels [spec: branding/save-style]', async () => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)

    const form = new FormData()
    form.set('theme_signin_background', 'spotlight')
    form.set('theme_wordmark', 'gradient')
    const res = await putBranding(app, headers, form)
    expect(res.status).toBe(200)

    const { theme } = await getPublicBranding(app)
    expect(theme.style).toMatchObject({ signin_background: 'spotlight', wordmark: 'gradient' })
    expect(theme.configured).toBe(false)
  })

  it.each([
    ['theme_radius', 'huge'],
    ['theme_button', 'round'],
    ['theme_depth', 'toString'],
    ['theme_signin_background', 'video'],
    ['theme_wordmark', 'rainbow'],
  ])('rejects %s=%s with 422 naming the option and keeps the stored levels [spec: branding/invalid-style]', async (field, value) => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)
    await seedBrandingOption(db, 'branding_theme_radius', 'compact')

    const form = new FormData()
    form.set('theme_depth', 'raised')
    form.set(field, value)
    const res = await putBranding(app, headers, form)
    expect(res.status).toBe(422)
    const error = (await res.json()) as { error: { details: { metadata?: { field?: string } }[] } }
    expect(error.error.details.some((detail) => detail.metadata?.field === field)).toBe(true)

    expect((await getPublicBranding(app)).theme.style).toEqual({
      radius: 'compact',
      button: 'default',
      depth: 'default',
      signin_background: 'plain',
      wordmark: 'solid',
    })
  })

  it('rejects a style write with 402 without white_label and stores nothing [spec: branding/style-gated]', async () => {
    const { app } = await createTestApp()
    const headers = await adminHeaders(app)

    const form = new FormData()
    form.set('theme_radius', 'rounded')
    form.set('theme_button', 'pill')
    form.set('theme_depth', 'raised')
    form.set('theme_signin_background', 'spotlight')
    form.set('theme_wordmark', 'gradient')
    const res = await putBranding(app, headers, form)
    expect(res.status).toBe(402)

    expect((await getPublicBranding(app)).theme.style).toEqual({
      radius: 'default',
      button: 'default',
      depth: 'default',
      signin_background: 'plain',
      wordmark: 'solid',
    })
  })

  it('returns every option to its default level when the theme is reset [spec: branding/style-reset]', async () => {
    const { app, db } = await createTestApp()
    const headers = await adminHeaders(app)
    await seedProLicense(db)
    await seedBrandingOption(db, 'branding_theme_radius', 'compact')
    await seedBrandingOption(db, 'branding_theme_button', 'pill')
    await seedBrandingOption(db, 'branding_theme_depth', 'raised')

    const res = await app.request('/api/site/settings/branding/theme', { method: 'DELETE', headers })
    expect(res.status).toBe(204)

    expect((await getPublicBranding(app)).theme.style).toEqual({
      radius: 'default',
      button: 'default',
      depth: 'default',
      signin_background: 'plain',
      wordmark: 'solid',
    })
  })
})
