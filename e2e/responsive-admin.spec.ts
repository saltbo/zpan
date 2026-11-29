import { expect, type Page, test } from '@playwright/test'
import { pairAndApprove, signInAsAdmin, unbindCurrentCloudBinding } from './helpers'

// ---------------------------------------------------------------------------
// Admin sidebar
// ---------------------------------------------------------------------------
test.describe('Admin sidebar responsive', () => {
  test('desktop: admin sidebar is visible @desktop', async ({ page }) => {
    await signInAsAdmin(page)

    const sidebar = page.locator('[data-slot="sidebar"]')
    await expect(sidebar).toBeVisible()

    const navLinks = await sidebar.locator('a').evaluateAll((links) => links.map((link) => link.getAttribute('href')))
    expect(navLinks.indexOf('/admin/analytics')).toBe(navLinks.indexOf('/admin/audit') + 1)
  })

  test('mobile: admin sidebar opens via trigger @mobile', async ({ page }) => {
    await signInAsAdmin(page)

    const sidebar = page.locator('[data-slot="sidebar"]')
    await expect(sidebar).not.toBeInViewport()

    const trigger = page.locator('button[data-sidebar="trigger"]')
    await expect(trigger).toBeVisible()
    await trigger.click()
    await expect(sidebar).toBeVisible()
  })
})

// ---------------------------------------------------------------------------
// Admin overview dashboard
// ---------------------------------------------------------------------------
test.describe('Admin overview dashboard responsive', () => {
  test('dashboard widgets stay inside the viewport @all', async ({ page }) => {
    await signInAsAdmin(page)
    await page.goto('/admin')
    await page.waitForURL(/\/admin\/dashboard\/?$/, { timeout: 10000 })

    const cards = page.locator('[data-slot="card"]')
    await expect(cards).toHaveCount(12)

    const hasHScroll = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    )
    expect(hasHScroll).toBe(false)

    const viewport = page.viewportSize()
    expect(viewport).not.toBeNull()
    for (const card of await cards.all()) {
      const box = await card.boundingBox()
      expect(box).not.toBeNull()
      expect(box?.x).toBeGreaterThanOrEqual(0)
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual((viewport?.width ?? 0) + 1)
    }
  })
})

// ---------------------------------------------------------------------------
// Admin storages page
// ---------------------------------------------------------------------------
test.describe('Admin storages page responsive', () => {
  test('storages page has no horizontal overflow @all', async ({ page }) => {
    await signInAsAdmin(page)

    const hasHScroll = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    )
    expect(hasHScroll).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Admin users page
// ---------------------------------------------------------------------------
test.describe('Admin users page responsive', () => {
  test('mobile: users page has no horizontal overflow @mobile', async ({ page }) => {
    await signInAsAdmin(page)
    await page.goto('/admin/users')
    await page.waitForURL(/admin\/users/, { timeout: 10000 })

    const hasHScroll = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    )
    expect(hasHScroll).toBe(false)
  })

  test('mobile: secondary user columns are hidden @mobile', async ({ page }) => {
    await signInAsAdmin(page)
    await page.goto('/admin/users')
    await page.waitForURL(/admin\/users/, { timeout: 10000 })

    const table = page.locator('table')
    await expect(table.locator('th', { hasText: /email/i })).not.toBeVisible()
    await expect(table.locator('th', { hasText: /quota/i })).not.toBeVisible()
    await expect(table.locator('th', { hasText: /created/i })).not.toBeVisible()
  })
})

// ---------------------------------------------------------------------------
// Admin form drawers
// ---------------------------------------------------------------------------
// Everything a drawer shows sits inside it, and no footer label is clipped.
async function expectDrawerFits(page: Page) {
  const drawer = page.locator('[data-slot="sheet-content"]')
  await expect(drawer).toBeVisible()
  // Wait for the slide-in to finish before measuring.
  await expect.poll(() => drawer.evaluate((el) => el.getAnimations().length)).toBe(0)
  const overflow = await drawer.evaluate((el) => {
    const edge = el.getBoundingClientRect()
    const out: string[] = []
    for (const node of el.querySelectorAll<HTMLElement>('*')) {
      const box = node.getBoundingClientRect()
      // Radix form controls add an aria-hidden, transparent input beside the control; nobody sees it.
      if (box.width === 0 || node.closest('.sr-only') || node.matches('input[aria-hidden="true"]')) continue
      if (box.left < edge.left - 1 || box.right > edge.right + 1) {
        out.push(`${node.tagName.toLowerCase()} "${node.textContent?.trim().slice(0, 30)}" ${box.left}-${box.right}`)
      }
    }
    for (const button of el.querySelectorAll<HTMLElement>('[data-slot="sheet-footer"] button')) {
      if (button.scrollWidth > button.clientWidth + 1) out.push(`clipped "${button.textContent?.trim()}"`)
    }
    return { edge: `${edge.left}-${edge.right}`, out }
  })
  expect(overflow.out, `drawer ${overflow.edge}`).toEqual([])
}

test.describe('Admin form drawers on a phone', () => {
  test.afterAll(async () => {
    await unbindCurrentCloudBinding()
  })

  for (const width of [375, 390]) {
    test(`mobile: the branding drawer fits ${width} px [spec: branding/drawer-small-screen] @mobile`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 812 })
      await signInAsAdmin(page)
      await pairAndApprove(page)
      await page.goto('/admin/settings')
      const brandingRow = page.locator('[data-settings-row]').filter({ hasText: 'Upload the assets users will see' })
      await brandingRow.getByRole('button', { name: 'Edit' }).click()
      await expect(page.getByRole('heading', { name: 'Style' })).toBeVisible()
      await expectDrawerFits(page)
    })

    test(`mobile: the image custom-domain provider drawer fits ${width} px [spec: image-hosting-config/drawer-small-screen] @mobile`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 812 })
      await signInAsAdmin(page)
      await pairAndApprove(page)
      await page.goto('/admin/settings')
      const providerRow = page.locator('[data-settings-row]', {
        has: page.getByText('Image custom-domain provider', { exact: true }),
      })
      await providerRow.getByRole('button', { name: 'Edit' }).click()
      // Cloudflare for SaaS is the provider an unconfigured drawer opens with.
      await expect(page.getByRole('link', { name: /Create preconfigured Cloudflare token/ })).toBeVisible()
      await expectDrawerFits(page)
    })
  }
})
