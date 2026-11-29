import { SignupMode } from '@shared/constants'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAuthBrand } from '@/components/auth/auth-brand'
import { AuthCard, AuthDivider, AuthEmailToggle, AuthFormError } from '@/components/auth/auth-layout'
import { ProviderCaptcha } from '@/components/captcha/provider-captcha'
import { OAuthButtons, useOAuthProviders } from '@/components/oauth-buttons'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useSiteConfig } from '@/hooks/use-site-config'
import { absoluteAuthCallbackURL } from '@/lib/auth-callback'
import { authClient, signIn } from '@/lib/auth-client'
import { isCredentialLoginMethod } from '@/lib/last-login-method'
import { isEmailFormCollapsed } from '@/lib/sign-in-email-form'
import { clearSignInRedirect, loadSignInRedirect } from '@/lib/sign-in-redirect'

export const Route = createFileRoute('/(auth)/sign-in')({
  component: SignIn,
})

function SignIn() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [redirectTo] = useState(() =>
    loadSignInRedirect(window.location.search, window.location.origin, window.sessionStorage),
  )
  const callbackURL = absoluteAuthCallbackURL(redirectTo ?? '/files', window.location.origin)
  const emailCallbackURL = redirectTo ?? '/files'
  const { data: siteConfig } = useSiteConfig()
  const authSignupMode = siteConfig?.auth.signupMode
  const captcha = siteConfig?.auth.captcha
  const { name, tagline } = useAuthBrand()
  const { providers } = useOAuthProviders()
  const [identity, setIdentity] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [formExpanded, setFormExpanded] = useState(false)
  const [captchaToken, setCaptchaToken] = useState('')
  const usedCredentialsLast = isCredentialLoginMethod(authClient.getLastUsedLoginMethod())

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    setLoading(true)
    try {
      const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(identity)
      const fetchOptions = captcha?.enabled ? { headers: { 'x-captcha-response': captchaToken } } : undefined
      const result = isEmail
        ? await signIn.email({ email: identity, password, callbackURL: emailCallbackURL, fetchOptions })
        : await signIn.username({ username: identity, password, callbackURL: emailCallbackURL, fetchOptions })

      if (result.error) {
        setError(
          result.error.code === 'EMAIL_NOT_VERIFIED'
            ? t('auth.emailNotVerified')
            : (result.error.message ?? t('auth.signInFailed')),
        )
        return
      }
      if (redirectTo) {
        clearSignInRedirect(window.sessionStorage)
        window.location.href = redirectTo
      } else {
        navigate({ to: '/files' })
      }
    } finally {
      setLoading(false)
    }
  }

  const signUpLink = authSignupMode !== undefined && authSignupMode !== SignupMode.CLOSED && (
    <p>
      {t('auth.noAccount')}{' '}
      <Link to="/sign-up" search={{ invite: undefined }} className="font-medium text-primary hover:underline">
        {t('auth.signUp')}
      </Link>
    </p>
  )

  return (
    <AuthCard title={t('auth.signInTitle', { name })} subtitle={tagline} footer={signUpLink}>
      <OAuthButtons
        showLastUsed
        callbackURL={callbackURL}
        onSignIn={() => clearSignInRedirect(window.sessionStorage)}
      />
      {providers.length > 0 && <AuthDivider label={t('auth.orDivider')} />}
      {isEmailFormCollapsed(providers.length, formExpanded) ? (
        <AuthEmailToggle
          label={t('auth.signInWithEmail')}
          lastUsedLabel={usedCredentialsLast ? t('auth.lastUsed') : undefined}
          onExpand={() => setFormExpanded(true)}
        />
      ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="identity">{t('auth.emailOrUsername')}</Label>
            <Input
              id="identity"
              value={identity}
              onChange={(e) => setIdentity(e.target.value)}
              placeholder={t('auth.emailOrUsernamePlaceholder')}
              autoComplete="username"
              required
            />
          </div>
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label htmlFor="password">{t('auth.password')}</Label>
              <Link
                to="/forgot-password"
                className="text-xs text-muted-foreground hover:text-foreground hover:underline"
              >
                {t('auth.forgotPassword')}
              </Link>
            </div>
            <Input
              id="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              required
            />
          </div>
          {captcha?.enabled && (
            <div className="flex justify-center">
              <ProviderCaptcha provider={captcha.provider} siteKey={captcha.siteKey} onToken={setCaptchaToken} />
            </div>
          )}
          <AuthFormError message={error} />
          <Button type="submit" className="relative w-full" disabled={loading || (captcha?.enabled && !captchaToken)}>
            {loading ? t('auth.signingIn') : t('auth.signIn')}
            {usedCredentialsLast && (
              <span className="absolute right-3 text-xs font-normal text-primary-foreground/70">
                {t('auth.lastUsed')}
              </span>
            )}
          </Button>
        </form>
      )}
    </AuthCard>
  )
}
