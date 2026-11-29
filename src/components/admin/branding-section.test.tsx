import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { BrandingSection } from './branding-section'

class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const entitlement = vi.hoisted(() => ({ whiteLabel: true }))

vi.mock('@/hooks/useEntitlement', () => ({
  useEntitlement: () => ({ hasFeature: () => entitlement.whiteLabel, isLoading: false }),
}))

vi.mock('@/components/auth/auth-brand', () => ({
  useAuthBrand: () => ({ name: 'Acme Drive', logoUrl: '/logo.png', tagline: '', showPoweredBy: true }),
}))

vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({ data: { user: { role: 'admin' } } }),
}))

vi.mock('@/lib/api', async (importOriginal) => ({
  ApiError: (await importOriginal<typeof import('@/lib/api')>()).ApiError,
  saveBranding: vi.fn(),
  resetBrandingField: vi.fn(),
}))

import { toast } from 'sonner'
import { ApiError, saveBranding } from '@/lib/api'

function rejection(status: number, message: string, field: string) {
  return new ApiError(status, {
    error: {
      code: status,
      message,
      status: 'INVALID_ARGUMENT',
      details: [{ reason: 'INVALID_ARGUMENT', domain: 'zpan.dev', metadata: { field } }],
    },
  })
}

async function saveRejectedWith(error: Error) {
  vi.mocked(saveBranding).mockRejectedValue(error)
  renderSection()
  fireEvent.click(screen.getByRole('button', { name: 'common.edit' }))
  fireEvent.click(await screen.findByRole('button', { name: 'admin.settings.branding.save' }))
}

function renderSection() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <BrandingSection />
      </TooltipProvider>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  entitlement.whiteLabel = true
  vi.stubGlobal('ResizeObserver', TestResizeObserver)
  Element.prototype.scrollIntoView = vi.fn()
  HTMLElement.prototype.hasPointerCapture = vi.fn(() => false)
  HTMLElement.prototype.setPointerCapture = vi.fn()
  HTMLElement.prototype.releasePointerCapture = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('BrandingSection', () => {
  it('shows a rejected save above the save button and keeps the drawer open [spec: form-errors/admin-drawer]', async () => {
    vi.mocked(saveBranding).mockRejectedValue(new Error('Logo must be 2 MB or smaller'))
    renderSection()

    fireEvent.click(screen.getByRole('button', { name: 'common.edit' }))
    fireEvent.click(await screen.findByRole('button', { name: 'admin.settings.branding.save' }))

    expect((await screen.findByRole('alert')).textContent).toBe('Logo must be 2 MB or smaller')
    expect(screen.getByRole('button', { name: 'admin.settings.branding.save' })).toBeTruthy()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it.each([
    ['logo', 'logo-upload', 413, 'Logo too large. Max 256 KB.'],
    ['favicon', 'favicon-upload', 400, 'Invalid file type for favicon'],
    ['theme_canvas_color', 'theme-canvas', 422, 'Enter a hex color, such as #1a73e8'],
    ['theme_mode', 'theme-mode', 422, 'Choose a preset or a custom theme'],
  ])('shows a rejection naming %s under that field [spec: form-errors/branding]', async (field, id, status, message) => {
    await saveRejectedWith(rejection(status, message, field))

    const control = await screen.findByText(message)
    expect(control.id).toBe(`${id}-error`)
    expect(document.getElementById(id)?.getAttribute('aria-invalid')).toBe('true')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: 'admin.settings.branding.save' })).toBeTruthy()
  })

  it('keeps a rejection naming a field the drawer does not show above the save button [spec: form-errors/branding]', async () => {
    await saveRejectedWith(rejection(422, 'Keep the wordmark to 24 characters or fewer', 'wordmark_text'))

    expect((await screen.findByRole('alert')).textContent).toBe('Keep the wordmark to 24 characters or fewer')
  })
})

describe('BrandingSection style options [spec: branding/style-admin]', () => {
  async function openDrawer() {
    renderSection()
    fireEvent.click(screen.getByRole('button', { name: 'common.edit' }))
    return screen.findByRole('heading', { name: 'admin.settings.branding.styleTitle' })
  }

  it('updates the live sample as each level is chosen and saves the chosen levels', async () => {
    vi.mocked(saveBranding).mockImplementation(async () => {
      throw new Error('stop')
    })
    const user = userEvent.setup()
    await openDrawer()

    const sample = screen.getByTestId('branding-style-sample')
    expect(sample.dataset).toMatchObject({ zpanRadius: 'default', zpanButton: 'default', zpanDepth: 'default' })

    await user.click(document.getElementById('branding-style-radius') as HTMLElement)
    await user.click(await screen.findByRole('option', { name: 'admin.settings.branding.styleLevels.radius.rounded' }))
    await user.click(document.getElementById('branding-style-button') as HTMLElement)
    await user.click(await screen.findByRole('option', { name: 'admin.settings.branding.styleLevels.button.pill' }))
    await user.click(document.getElementById('branding-style-depth') as HTMLElement)
    await user.click(await screen.findByRole('option', { name: 'admin.settings.branding.styleLevels.depth.flat' }))
    await user.click(document.getElementById('branding-style-signin_background') as HTMLElement)
    await user.click(
      await screen.findByRole('option', { name: 'admin.settings.branding.styleLevels.signin_background.spotlight' }),
    )
    await user.click(document.getElementById('branding-style-wordmark') as HTMLElement)
    await user.click(
      await screen.findByRole('option', { name: 'admin.settings.branding.styleLevels.wordmark.gradient' }),
    )

    expect(sample.dataset).toMatchObject({
      zpanRadius: 'rounded',
      zpanButton: 'pill',
      zpanDepth: 'flat',
      zpanSigninBackground: 'spotlight',
      zpanWordmark: 'gradient',
    })

    await user.click(screen.getByRole('button', { name: 'admin.settings.branding.save' }))
    await waitFor(() => expect(saveBranding).toHaveBeenCalled())
    expect(vi.mocked(saveBranding).mock.calls[0]?.[0].theme_style).toEqual({
      radius: 'rounded',
      button: 'pill',
      depth: 'flat',
      signin_background: 'spotlight',
      wordmark: 'gradient',
    })
  }, 20_000)

  it('shows a rejected level under its option', async () => {
    await saveRejectedWith(rejection(422, 'Choose one of the style levels', 'theme_depth'))

    const message = await screen.findByText('Choose one of the style levels')
    expect(message.id).toBe('branding-style-depth-error')
  })

  it('shows the Pro badge and an upgrade hint instead of the controls without white_label', async () => {
    entitlement.whiteLabel = false
    const heading = await openDrawer()

    const section = heading.closest('section') as HTMLElement
    expect(section.querySelector('[data-slot="upgrade-hint"]')).not.toBeNull()
    expect(section.querySelector('[data-slot="pro-badge"]')).not.toBeNull()
    expect(document.getElementById('branding-style-radius')).toBeNull()
    expect(screen.queryByTestId('branding-style-sample')).toBeNull()
  })
})
