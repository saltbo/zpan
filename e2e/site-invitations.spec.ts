import { expect, test } from '@playwright/test'
import { expandSignUpForm, signInAsAdmin } from './helpers'

async function saveEmailConfig(page: import('@playwright/test').Page) {
  const emailUrl = `http://127.0.0.1:${process.env.E2E_CLOUD_FAKE_PORT}/_test/emails`
  const result = await page.evaluate(async (url) => {
    const res = await fetch('/api/site/settings/email', {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        requireEmailVerification: false,
        provider: 'http',
        from: 'no-reply@example.com',
        http: {
          url,
          apiKey: 'e2e-test-key',
        },
      }),
    })
    return { ok: res.ok, status: res.status, body: await res.text() }
  }, emailUrl)

  expect(result.ok, result.body).toBe(true)
}

async function openInvitationsTab(page: import('@playwright/test').Page) {
  await page.goto('/admin/users')
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/site/invitations') && r.request().method() === 'GET'),
    page.getByRole('tab', { name: 'Invitations' }).click(),
  ])
  await expect(page).toHaveURL(/tab=invitations/)
}

test.describe('Site invitation signup flow', () => {
  test('admin invites a user from the drawer and the invited user registers with the token @desktop', async ({
    page,
  }) => {
    const invitationEmail = `invited-${Date.now()}@example.com`

    await signInAsAdmin(page)
    await saveEmailConfig(page)
    await openInvitationsTab(page)

    await page.getByRole('button', { name: 'Invite User' }).click()
    const drawer = page.getByRole('dialog')
    await expect(drawer.getByRole('heading', { name: 'Invite User' })).toBeVisible()
    await expect(drawer.locator('table')).toHaveCount(0)

    await drawer.getByLabel('Invite email').fill(invitationEmail)
    const [createResp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/site/invitations') && r.request().method() === 'POST'),
      drawer.getByRole('button', { name: 'Send Invite', exact: true }).click(),
    ])
    expect(createResp.status(), await createResp.text()).toBe(201)
    const invitation = (await createResp.json()) as { email: string; token: string }
    await expect(drawer).toBeHidden()

    const invitationRow = page.locator('tr', { hasText: invitation.email })
    await expect(invitationRow.getByText('Pending', { exact: true })).toBeVisible()

    await page.context().clearCookies()
    await page.goto(`/sign-up?invite=${encodeURIComponent(invitation.token)}`)

    const emailInput = page.getByLabel('Email')
    await expect(emailInput).toHaveValue(invitationEmail)
    await expect(emailInput).toHaveAttribute('readonly')

    await expandSignUpForm(page)
    const username = `invitee${Date.now()}`
    await page.getByLabel('Username').fill(username)
    await page.getByLabel('Password').fill('password123456')

    const [signUpResp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/auth/sign-up')),
      page.getByRole('button', { name: 'Sign up' }).click(),
    ])
    const signUpBody = await signUpResp.text()
    expect(signUpResp.status(), signUpBody).toBe(200)
    await expect(page).toHaveURL(/files/, { timeout: 10000 })

    await page.context().clearCookies()
    await signInAsAdmin(page)
    await openInvitationsTab(page)
    const acceptedRow = page.locator('tr', { hasText: invitation.email })
    await expect(acceptedRow.getByText('Accepted', { exact: true })).toBeVisible()
  })
})
