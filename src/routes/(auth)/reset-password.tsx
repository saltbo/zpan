import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AuthCard, AuthFormError } from '@/components/auth/auth-layout'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { resetPassword } from '@/lib/auth-client'

export const Route = createFileRoute('/(auth)/reset-password')({
  component: ResetPassword,
})

function ResetPassword() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const token = new URLSearchParams(window.location.search).get('token')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    if (!token) {
      setError(t('auth.resetTokenMissing'))
      return
    }
    if (password !== confirm) {
      setError(t('auth.passwordsDoNotMatch'))
      return
    }
    setLoading(true)
    try {
      const result = await resetPassword({ newPassword: password, token })
      if (result.error) {
        setError(result.error.message ?? t('auth.resetFailed'))
        return
      }
      navigate({ to: '/sign-in' })
    } finally {
      setLoading(false)
    }
  }

  return (
    <AuthCard
      title={t('auth.resetPasswordTitle')}
      subtitle={
        token ? (
          t('auth.resetPasswordSubtitle')
        ) : (
          <span role="alert" className="text-destructive">
            {t('auth.resetTokenMissing')}
          </span>
        )
      }
      footer={
        <Link to="/sign-in" className="font-medium text-primary hover:underline">
          {t('auth.backToSignIn')}
        </Link>
      }
    >
      {token && (
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="new-password">{t('auth.newPassword')}</Label>
            <Input
              id="new-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
              required
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="confirm-password">{t('auth.confirmPassword')}</Label>
            <Input
              id="confirm-password"
              type="password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              autoComplete="new-password"
              required
            />
          </div>
          <AuthFormError message={error} />
          <Button type="submit" className="w-full" disabled={loading}>
            {loading ? t('auth.resetting') : t('auth.resetPassword')}
          </Button>
        </form>
      )}
    </AuthCard>
  )
}
