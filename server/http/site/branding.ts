import { z } from '@hono/zod-openapi'
import { AuthorizationScope } from '@shared/authorization'
import {
  BRANDING_STYLE_LEVELS,
  BRANDING_STYLE_OPTIONS,
  type BrandingField,
  type BrandingThemeMode,
  isBrandingStyleLevel,
  isBrandingThemePresetId,
} from '../../../shared/types'
import { requireFeature } from '../../middleware/require-feature'
import {
  AppError,
  badRequest,
  type ErrorMessage,
  msg,
  payloadTooLarge,
  textMessage,
  unsupportedMediaType,
} from '../../usecases/ports'
import { applyBrandingUpdate, resetBranding, type ThemeField, type ThemeUpdate } from '../../usecases/site/branding'
import { authRoute, errorResponse, jsonContent } from '../openapi'
import { createRouter } from '../router'

const brandingThemeValuesSchema = z.object({
  primary_color: z.string(),
  primary_foreground: z.string(),
  canvas_color: z.string(),
  sidebar_accent_color: z.string(),
  ring_color: z.string(),
})

const brandingConfigSchema = z
  .object({
    logo_url: z.string().nullable(),
    favicon_url: z.string().nullable(),
    wordmark_text: z.string().nullable(),
    hide_powered_by: z.boolean(),
    theme: z.object({
      mode: z.string(),
      preset: z.string(),
      custom: brandingThemeValuesSchema.nullable(),
      configured: z.boolean(),
      style: z.object({
        radius: z.enum(BRANDING_STYLE_LEVELS.radius),
        button: z.enum(BRANDING_STYLE_LEVELS.button),
        depth: z.enum(BRANDING_STYLE_LEVELS.depth),
        signin_background: z.enum(BRANDING_STYLE_LEVELS.signin_background),
        wordmark: z.enum(BRANDING_STYLE_LEVELS.wordmark),
      }),
    }),
  })
  .openapi('BrandingConfig')

const VALID_RESET_FIELDS = new Set<BrandingField>([
  'logo',
  'favicon',
  'wordmark_text',
  'hide_powered_by',
  'theme',
  'theme_mode',
  'theme_preset',
  'theme_primary_color',
  'theme_primary_foreground',
  'theme_canvas_color',
  'theme_sidebar_accent_color',
  'theme_ring_color',
])

const CUSTOM_THEME_FIELDS = [
  'theme_primary_color',
  'theme_primary_foreground',
  'theme_canvas_color',
  'theme_sidebar_accent_color',
  'theme_ring_color',
] as const

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/

type ThemeRejection = { ok: false; field: ThemeField; error: ErrorMessage }

function parseThemeUpdate(form: FormData): { ok: true; values: ThemeUpdate } | ThemeRejection {
  const values: ThemeUpdate = {}
  const mode = form.get('theme_mode')
  if (mode !== null) {
    if (mode !== 'preset' && mode !== 'custom')
      return { ok: false, field: 'theme_mode', error: 'Choose a preset or a custom theme' }
    values.theme_mode = mode as BrandingThemeMode
  }

  const preset = form.get('theme_preset')
  if (preset !== null) {
    if (typeof preset !== 'string' || !isBrandingThemePresetId(preset)) {
      return { ok: false, field: 'theme_preset', error: 'Choose one of the theme presets' }
    }
    values.theme_preset = preset
  }

  for (const field of CUSTOM_THEME_FIELDS) {
    const value = form.get(field)
    if (value === null) continue
    if (typeof value !== 'string' || !HEX_COLOR_RE.test(value)) {
      return { ok: false, field, error: 'Enter a hex color, such as #1a73e8' }
    }
    values[field] = value
  }

  for (const option of BRANDING_STYLE_OPTIONS) {
    const field = `theme_${option}` as const
    const value = form.get(field)
    if (value === null) continue
    if (typeof value !== 'string' || !isBrandingStyleLevel(option, value)) {
      return { ok: false, field, error: 'Choose one of the style levels' }
    }
    values[field] = value
  }

  if (values.theme_mode === 'custom') {
    for (const field of CUSTOM_THEME_FIELDS) {
      if (!values[field]) return { ok: false, field, error: 'Enter a color for the custom theme' }
    }
  }

  return { ok: true, values }
}

const updateRoute = authRoute(
  { scopes: [AuthorizationScope.BRANDING_UPDATE], siteRole: 'admin' },
  {
    operationId: 'updateBranding',
    summary: 'Update branding',
    tags: ['Branding'],
    method: 'put',
    path: '/',
    middleware: [requireFeature('white_label')] as const,
    // Body is multipart/form-data (logo/favicon files + theme fields); parsed
    // directly in the handler rather than via a request schema (the form validator
    // conflicts with formData()).
    responses: {
      200: jsonContent(brandingConfigSchema, 'Updated branding'),
      400: errorResponse('Invalid upload'),
      413: errorResponse('File too large'),
      415: errorResponse('Expected multipart/form-data'),
      422: errorResponse('Invalid theme or wordmark'),
    },
  },
)

const resetRoute = authRoute(
  { scopes: [AuthorizationScope.BRANDING_UPDATE], siteRole: 'admin' },
  {
    operationId: 'resetBrandingField',
    summary: 'Reset a branding field',
    tags: ['Branding'],
    method: 'delete',
    path: '/{field}',
    middleware: [requireFeature('white_label')] as const,
    request: { params: z.object({ field: z.string() }) },
    responses: {
      204: { description: 'Reset field' },
      400: errorResponse('Invalid field'),
    },
  },
)

// Admin — requires auth + admin role + white_label feature.
export const brandingAdmin = createRouter()
  .openapi(updateRoute, async (c) => {
    if (!c.req.header('content-type')?.includes('multipart/form-data')) {
      throw unsupportedMediaType('Expected multipart/form-data')
    }
    const form = await c.req.formData()

    const themeUpdate = parseThemeUpdate(form)
    if (!themeUpdate.ok) throw new AppError(422, themeUpdate.error, { metadata: { field: themeUpdate.field } })

    const wordmarkRaw = form.get('wordmark_text')
    if (typeof wordmarkRaw === 'string' && wordmarkRaw.length > 24) {
      throw new AppError(422, 'Keep the wordmark to 24 characters or fewer', { metadata: { field: 'wordmark_text' } })
    }

    const hidePoweredByRaw = form.get('hide_powered_by')
    const logoFile = form.get('logo')
    const faviconFile = form.get('favicon')

    const result = await applyBrandingUpdate(c.get('deps'), {
      logoFile: logoFile instanceof File && logoFile.size > 0 ? logoFile : null,
      faviconFile: faviconFile instanceof File && faviconFile.size > 0 ? faviconFile : null,
      wordmarkText: typeof wordmarkRaw === 'string' ? wordmarkRaw : null,
      hidePoweredBy: hidePoweredByRaw !== null ? hidePoweredByRaw === 'true' || hidePoweredByRaw === '1' : null,
      theme: themeUpdate.values,
    })
    if (!result.ok) {
      const base =
        result.status === 413 ? payloadTooLarge(textMessage(result.error)) : badRequest(textMessage(result.error))
      throw new AppError(base.httpStatus, base.text, { ...base.meta, metadata: { field: result.field } })
    }
    return c.json(result.config, 200)
  })
  .openapi(resetRoute, async (c) => {
    const rawField = c.req.valid('param').field
    if (!VALID_RESET_FIELDS.has(rawField as BrandingField)) {
      throw badRequest(msg('Invalid field. Valid fields: {fields}', { fields: [...VALID_RESET_FIELDS].join(', ') }))
    }
    await resetBranding(c.get('deps'), {
      field: rawField as BrandingField,
    })
    return c.body(null, 204)
  })
