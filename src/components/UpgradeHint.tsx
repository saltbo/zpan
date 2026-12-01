import type { ProFeature } from '@shared/types'
import { useTranslation } from 'react-i18next'
import { useSession } from '@/lib/auth-client'
import { ProUpgradePrompt } from './ProUpgradePrompt'

export interface UpgradeHintProps {
  feature: ProFeature
  title?: string
  description?: string
  actionLabel?: string
}

// Default copy lives in the locale files: admin.upgrade.* and
// admin.upgrade.feature.<gateKey>, so callers that pass no props render in the
// active language. Licensing is part of the admin console (UX.md, Paid
// features), so only an admin inside the console is sent there; everywhere
// else the hint says to ask the site's administrator to enable the feature.
export function UpgradeHint({ feature, title, description, actionLabel }: UpgradeHintProps) {
  const { t } = useTranslation()
  const { data: session } = useSession()
  const inAdminConsole = window.location.pathname.startsWith('/admin')
  const isAdmin = (session?.user as { role?: string } | undefined)?.role === 'admin'
  const featureLabel = t(`admin.upgrade.feature.${feature}`)

  return (
    <div data-slot="upgrade-hint">
      {isAdmin && inAdminConsole ? (
        <ProUpgradePrompt
          title={title ?? t('admin.upgrade.title')}
          description={description ?? t('admin.upgrade.description', { feature: featureLabel })}
          action={{ label: actionLabel ?? t('admin.upgrade.action'), href: '/admin/licensing' }}
        />
      ) : (
        <ProUpgradePrompt
          title={title ?? t('admin.upgrade.memberTitle')}
          description={description ?? t('admin.upgrade.memberDescription', { feature: featureLabel })}
          note={t('admin.upgrade.askAdmin')}
        />
      )}
    </div>
  )
}
