import { DEFAULT_SITE_NAME } from '@shared/constants'
import { useTranslation } from 'react-i18next'
import { useBranding } from '@/components/branding/BrandingProvider'
import { useSiteConfig } from '@/hooks/use-site-config'

/** What the auth pages show of the site: its name (the branded wordmark when set), its logo, and one line about it. */
export function useAuthBrand() {
  const { t } = useTranslation()
  const { data: siteConfig } = useSiteConfig()
  const { branding } = useBranding()
  const name = branding.wordmark_text || siteConfig?.site.name || DEFAULT_SITE_NAME
  return {
    name,
    logoUrl: branding.logo_url ?? '/logo.png',
    tagline: siteConfig?.site.description || t('auth.defaultTagline'),
    // "Powered by ZPan" under a site already named ZPan would only repeat its name.
    showPoweredBy: !branding.hide_powered_by && name !== DEFAULT_SITE_NAME,
  }
}
