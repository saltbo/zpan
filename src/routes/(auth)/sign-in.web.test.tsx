import type { SiteConfig } from '@shared/schemas'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Branding = { logo_url: string | null; wordmark_text: string | null; hide_powered_by: boolean }

const state = vi.hoisted(() => ({
  config: undefined as SiteConfig | undefined,
  branding: { logo_url: null, wordmark_text: null, hide_powered_by: false } as Branding,
}))

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: { component: () => ReactNode }) => options,
  Link: ({ to, children, search: _search, ...props }: { to: string; children: ReactNode; search?: unknown }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { name?: string }) => (options?.name ? `${key}(${options.name})` : key),
  }),
  Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
}))

vi.mock('@/hooks/use-site-config', () => ({
  useSiteConfig: () => ({ data: state.config, isLoading: !state.config }),
}))

vi.mock('@/components/branding/BrandingProvider', () => ({
  useBranding: () => ({ branding: state.branding, isLoading: false }),
}))

vi.mock('@/lib/auth-client', () => ({
  authClient: { getLastUsedLoginMethod: () => null, signIn: { social: vi.fn() } },
  signIn: { email: vi.fn(), username: vi.fn() },
}))

vi.mock('@/components/layout/preference-controls', () => ({ PreferenceControls: () => null }))

vi.mock('@/components/captcha/provider-captcha', () => ({ ProviderCaptcha: () => null }))

const { Route } = await import('./sign-in')
const { AuthLayout } = await import('@/components/auth/auth-layout')
const SignIn = (Route as unknown as { component: () => ReactNode }).component

function siteConfig(overrides: { providers?: number; signupMode?: 'open' | 'invite_only' | 'closed' } = {}) {
  return {
    site: { name: 'ZPan', description: '', publicUrl: 'http://localhost' },
    branding: {},
    auth: {
      signupMode: overrides.signupMode ?? 'open',
      captcha: { enabled: false },
      providers: Array.from({ length: overrides.providers ?? 0 }, (_, i) => ({
        id: `p${i}`,
        type: 'oidc' as const,
        name: `Provider ${i}`,
        icon: 'github',
      })),
    },
    services: { webdav: { enabled: false, url: '' } },
  } as unknown as SiteConfig
}

beforeEach(() => {
  state.config = siteConfig()
  state.branding = { logo_url: null, wordmark_text: null, hide_powered_by: false }
})

afterEach(cleanup)

describe('sign-in branding [spec: branding/auth-pages]', () => {
  it('shows the default logo inside the card and the site name once, in the title', () => {
    const { container } = render(<SignIn />)
    expect(container.querySelector('img')?.getAttribute('src')).toBe('/logo.png')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('auth.signInTitle(ZPan)')
    expect(container.textContent?.match(/ZPan/g)).toHaveLength(1)
  })

  it('uses the branded logo and wordmark', () => {
    state.branding = { logo_url: '/api/site/branding/logo', wordmark_text: 'Acme Drive', hide_powered_by: false }
    const { container } = render(<SignIn />)
    expect(container.querySelector('img')?.getAttribute('src')).toBe('/api/site/branding/logo')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('auth.signInTitle(Acme Drive)')
    expect(container.textContent?.match(/Acme Drive/g)).toHaveLength(1)
  })
})

describe('auth layout attribution [spec: branding/auth-pages]', () => {
  it('credits ZPan, which is the product, not the site name', () => {
    render(<AuthLayout>content</AuthLayout>)
    expect(screen.getByText('common.poweredBy')).toBeTruthy()
  })

  it('hides the credit when branding hides it', () => {
    state.branding = { logo_url: null, wordmark_text: 'Acme Drive', hide_powered_by: true }
    render(<AuthLayout>content</AuthLayout>)
    expect(screen.queryByText('common.poweredBy')).toBeNull()
  })
})

describe('sign-in backdrop and wordmark hooks [spec: branding/signin-style]', () => {
  it('sets the site name in the title as the wordmark that branding styles', () => {
    state.branding = { logo_url: null, wordmark_text: 'Acme Drive', hide_powered_by: false }
    render(<SignIn />)
    const heading = screen.getByRole('heading', { level: 1 })
    expect(heading.querySelector('.zpan-wordmark')?.textContent).toBe('Acme Drive')
    expect(heading.textContent).toBe('auth.signInTitle(Acme Drive)')
  })

  it('gives the signed-out canvas the backdrop that branding draws on', () => {
    const { container } = render(<AuthLayout>content</AuthLayout>)
    expect(container.firstElementChild?.classList.contains('zpan-auth-backdrop')).toBe(true)
  })
})

describe('sign-in email form [spec: auth-providers/email-collapsed]', () => {
  it('keeps the email form open with three providers or fewer', () => {
    state.config = siteConfig({ providers: 3 })
    render(<SignIn />)
    expect(screen.getByLabelText('auth.emailOrUsername')).toBeTruthy()
  })

  it('folds the email form when more than three providers arrive after the first render', () => {
    state.config = undefined
    const view = render(<SignIn />)
    expect(screen.getByLabelText('auth.emailOrUsername')).toBeTruthy()

    state.config = siteConfig({ providers: 4 })
    view.rerender(<SignIn />)
    expect(screen.queryByLabelText('auth.emailOrUsername')).toBeNull()

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: /auth\.signInWithEmail/ }))
    })
    expect(screen.getByLabelText('auth.emailOrUsername')).toBeTruthy()
  })
})

describe('sign-in sign-up link', () => {
  it('offers sign-up while registration is open', () => {
    render(<SignIn />)
    expect(screen.getByRole('link', { name: 'auth.signUp' })).toBeTruthy()
  })

  it('hides sign-up when registration is closed', () => {
    state.config = siteConfig({ signupMode: 'closed' })
    render(<SignIn />)
    expect(screen.queryByRole('link', { name: 'auth.signUp' })).toBeNull()
  })
})
