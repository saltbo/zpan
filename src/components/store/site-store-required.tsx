import { useTranslation } from 'react-i18next'
import { useEntitlement } from '@/hooks/useEntitlement'

const DEFAULT_CLOUD_URL = 'https://cloud.zpan.space'

// The quota store is a ZPan Cloud service, not part of the Pro license: this
// says so and links to the cloud's store page where the plan is bought.
export function SiteStoreRequiredNote({ message }: { message: string }) {
  const { t } = useTranslation()
  const { cloudDashboardUrl } = useEntitlement()
  const cloudBase = cloudDashboardUrl?.replace(/\/dashboard\/?$/, '') ?? DEFAULT_CLOUD_URL
  return (
    <>
      {message}{' '}
      <a
        href={`${cloudBase}/store?kind=plan`}
        target="_blank"
        rel="noopener noreferrer"
        className="font-medium text-primary underline-offset-4 hover:underline"
      >
        {t('admin.siteStore.getPlan')}
      </a>
    </>
  )
}
