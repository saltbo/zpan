/** Above this many sign-in providers, the email form starts collapsed behind a "Sign in with email" button. */
export const MAX_PROVIDERS_WITH_OPEN_EMAIL_FORM = 3

/**
 * Whether the sign-in email form is collapsed. It is derived on every render, not
 * frozen at mount, because the providers arrive with the site config after the
 * page first renders.
 */
export function isEmailFormCollapsed(providerCount: number, expandedByUser: boolean): boolean {
  return providerCount > MAX_PROVIDERS_WITH_OPEN_EMAIL_FORM && !expandedByUser
}
