import { expect, type Locator, type Page, test } from '@playwright/test'
import { pairAndApprove, signInAsAdmin, unbindCurrentCloudBinding } from './helpers'

// [spec: branding/style-applied] [spec: branding/style-admin] [spec: branding/signin-style] [spec: branding/fresh-after-save]
test.describe('Branding style levels', () => {
  test.afterAll(async () => {
    await unbindCurrentCloudBinding()
  })

  test.afterEach(async ({ page }) => {
    await page.request.delete('/api/site/settings/branding/theme')
  })

  async function computed(page: Page, target: string | Locator, property: 'borderRadius' | 'boxShadow') {
    const locator = typeof target === 'string' ? page.locator(target) : target
    return locator.first().evaluate((el, prop) => getComputedStyle(el)[prop], property)
  }

  const uploadButton = (page: Page) =>
    page.getByTestId('page-header').getByRole('button', { name: 'Upload', exact: true })

  const levelsOf = (page: Page) => page.locator('html').evaluate((el) => ({ ...el.dataset }))

  // The saving admin's next page load already carries the saved levels.
  async function openWithLevels(page: Page, path: string, levels: Record<string, string>) {
    await page.goto(path)
    await expect.poll(() => levelsOf(page), { timeout: 10_000 }).toMatchObject(levels)
  }

  // Another visitor is served a save within the site config cache window of two
  // minutes [spec: branding/fresh-after-save], so its reloads wait out that window.
  async function openAsVisitorWithLevels(page: Page, path: string, levels: Record<string, string>) {
    await expect
      .poll(
        async () => {
          await page.goto(path)
          return levelsOf(page)
        },
        { timeout: 135_000, intervals: [1_000, 5_000] },
      )
      .toMatchObject(levels)
  }

  async function chooseLevel(page: Page, option: string, level: RegExp) {
    await page.locator(`#branding-style-${option}`).click()
    await page.getByRole('option', { name: level }).click()
  }

  test('@desktop @critical an admin picks levels and every page follows them', async ({ page }) => {
    test.setTimeout(90_000)
    await signInAsAdmin(page)
    await pairAndApprove(page)

    await page.goto('/admin/settings')
    const brandingRow = page.locator('[data-settings-row]').filter({ hasText: 'Upload the assets users will see' })
    await brandingRow.getByRole('button', { name: 'Edit' }).click()
    await expect(page.getByRole('heading', { name: 'Style' })).toBeVisible()

    await chooseLevel(page, 'radius', /^Rounded$/)
    await chooseLevel(page, 'button', /^Pill$/)
    await chooseLevel(page, 'depth', /^Flat$/)
    const sample = page.getByTestId('branding-style-sample')
    await expect(sample).toHaveAttribute('data-zpan-radius', 'rounded')
    await expect
      .poll(() =>
        computed(page, '[data-testid="branding-style-sample"] [data-slot="button"][data-size="sm"]', 'borderRadius'),
      )
      .toBe('9999px')

    const saved = page.waitForResponse(
      (r) => r.url().includes('/api/site/settings/branding') && r.request().method() === 'PUT',
    )
    await page.getByRole('button', { name: 'Save branding' }).click()
    expect((await saved).status()).toBe(200)

    await openWithLevels(page, '/files', { zpanRadius: 'rounded', zpanButton: 'pill', zpanDepth: 'flat' })
    const upload = uploadButton(page)
    await expect(upload).toBeVisible()
    await expect.poll(() => computed(page, upload, 'borderRadius')).toBe('9999px')
    // Icon-only buttons keep the control radius, scaled by the radius level (6px × 1.6).
    // (The view toggle is joined to its neighbour, so only its outer corners are rounded.)
    await expect.poll(() => computed(page, '[aria-label="List view"]', 'borderRadius')).toMatch(/^9\.6px/)
    // Flat depth: no shadow on an outlined control.
    await expect
      .poll(() => computed(page, '[data-slot="button"][data-variant="outline"]', 'boxShadow'))
      .not.toMatch(/rgba\(0, 0, 0, 0\.05\)/)
  })

  test('@desktop @critical compact corners and raised depth reach a signed-in page', async ({ page }) => {
    test.setTimeout(90_000)
    await signInAsAdmin(page)
    await pairAndApprove(page)
    const form = { theme_radius: 'compact', theme_depth: 'raised' }
    const res = await page.request.put('/api/site/settings/branding', { multipart: form })
    expect(res.status(), await res.text()).toBe(200)

    await openWithLevels(page, '/files', { zpanRadius: 'compact', zpanButton: 'default', zpanDepth: 'raised' })
    const upload = uploadButton(page)
    await expect(upload).toBeVisible()
    await expect.poll(() => computed(page, upload, 'borderRadius')).toBe('3px')
    await expect
      .poll(() => computed(page, '[data-slot="button"][data-variant="outline"]', 'boxShadow'))
      .toMatch(/0px 2px 6px -1px/)
  })
  test('@desktop @critical the sign-in page carries the backdrop and wordmark levels', async ({ page, browser }) => {
    test.setTimeout(330_000)
    await signInAsAdmin(page)
    await pairAndApprove(page)
    const visitor = await browser.newPage()
    const backdrop = () =>
      visitor.locator('.zpan-auth-backdrop').evaluate((el) => getComputedStyle(el, '::before').backgroundImage)

    const grid = await page.request.put('/api/site/settings/branding', {
      multipart: { theme_signin_background: 'grid', theme_wordmark: 'gradient' },
    })
    expect(grid.status(), await grid.text()).toBe(200)
    await openAsVisitorWithLevels(visitor, '/sign-in', { zpanSigninBackground: 'grid', zpanWordmark: 'gradient' })
    expect(await backdrop()).toMatch(/^linear-gradient/)
    const wordmark = await visitor
      .getByRole('heading', { level: 1 })
      .locator('.zpan-wordmark')
      .evaluate((el) => ({ clip: getComputedStyle(el).backgroundClip, color: getComputedStyle(el).color }))
    expect(wordmark).toEqual({ clip: 'text', color: 'rgba(0, 0, 0, 0)' })

    const spotlight = await page.request.put('/api/site/settings/branding', {
      multipart: { theme_signin_background: 'spotlight', theme_wordmark: 'solid' },
    })
    expect(spotlight.status(), await spotlight.text()).toBe(200)
    await openAsVisitorWithLevels(visitor, '/sign-in', { zpanSigninBackground: 'spotlight', zpanWordmark: 'solid' })
    expect(await backdrop()).toMatch(/^radial-gradient/)
    expect(
      await visitor
        .getByRole('heading', { level: 1 })
        .locator('.zpan-wordmark')
        .evaluate((el) => getComputedStyle(el).backgroundClip),
    ).not.toBe('text')
    await visitor.close()
  })
})
