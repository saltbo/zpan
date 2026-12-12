import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, type Page, test } from '@playwright/test'
import { signUpAndGoToFiles } from './helpers'

const FAKE_S3 = 'https://fake-s3.e2e.local'
const fixturesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures')

function fakeFile(name: string, type: string, size: number) {
  const id = `mock-${name.replace(/\W/g, '-')}`
  return {
    id,
    orgId: 'org',
    alias: '',
    name,
    type,
    size,
    dirtype: 0, // FILE
    parent: '',
    object: `mock/${name}`,
    storageId: 'storage',
    status: 'active',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
}

/** Set up route mocks so clicking a file triggers preview with fixture data. */
async function setupPreviewMocks(page: Page, file: { name: string; type: string; size: number; fixture: string }) {
  const mock = fakeFile(file.name, file.type, file.size)
  const downloadUrl = `${FAKE_S3}/${file.name}`

  // Mock file list to include our fake file
  await page.route('**/api/objects?*', async (route) => {
    const resp = await route.fetch()
    await expect(resp).toBeOK()
    const body = await resp.json()
    body.items = [mock, ...(body.items ?? [])]
    body.total = body.items.length
    return route.fulfill({ json: body })
  })

  // Mock getObject → return file with downloadUrl
  await page.route(`**/api/objects/${mock.id}`, (route) => {
    if (route.request().method() !== 'GET') return route.continue()
    return route.fulfill({ json: { ...mock, downloadUrl } })
  })

  // Mock S3 download → serve fixture
  await page.route(`${FAKE_S3}/**`, (route) =>
    route.fulfill({ path: path.join(fixturesDir, file.fixture), contentType: file.type }),
  )

  return mock
}

// ---------------------------------------------------------------------------
// Preview per file type: mobile drawer vs desktop dialog
// ---------------------------------------------------------------------------
test.describe('Preview with mocked files', () => {
  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: 'wait' })
  })

  test('mobile: text file renders in full-screen drawer @mobile', async ({ page }) => {
    await signUpAndGoToFiles(page)

    await setupPreviewMocks(page, { name: 'readme.txt', type: 'text/plain', size: 50, fixture: 'sample.txt' })

    // Reload to get mocked file list
    await page.reload()
    await expect(page.getByText('readme.txt')).toBeVisible({ timeout: 10000 })

    // Click file name to open preview
    await page.getByRole('button', { name: 'readme.txt' }).click()

    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible({ timeout: 10000 })

    // Header shows file name
    await expect(dialog.locator('p', { hasText: 'readme.txt' })).toBeVisible()

    // Content is rendered
    await expect(dialog.getByText('Hello, this is a plain text file')).toBeVisible({ timeout: 10000 })

    // Drawer is full-screen on mobile
    const bounds = await dialog.boundingBox()
    if (bounds) {
      const viewport = page.viewportSize()!
      expect(bounds.height).toBeGreaterThan(viewport.height * 0.9)
      expect(bounds.width).toBeGreaterThanOrEqual(viewport.width - 2)
    }
  })

  test('mobile: markdown file renders in drawer @mobile', async ({ page }) => {
    await signUpAndGoToFiles(page)

    await setupPreviewMocks(page, { name: 'docs.md', type: 'text/markdown', size: 44, fixture: 'sample.md' })
    await page.reload()
    await expect(page.getByText('docs.md')).toBeVisible({ timeout: 10000 })

    await page.getByRole('button', { name: 'docs.md' }).click()

    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible({ timeout: 10000 })
    await expect(dialog.locator('p', { hasText: 'docs.md' })).toBeVisible()
  })

  test('mobile: code file renders in drawer @mobile', async ({ page }) => {
    await signUpAndGoToFiles(page)

    await setupPreviewMocks(page, { name: 'config.json', type: 'application/json', size: 19, fixture: 'sample.json' })
    await page.reload()
    await expect(page.getByText('config.json')).toBeVisible({ timeout: 10000 })

    await page.getByRole('button', { name: 'config.json' }).click()

    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible({ timeout: 10000 })
    await expect(dialog.locator('p', { hasText: 'config.json' })).toBeVisible()
  })

  for (const colorScheme of ['light', 'dark'] as const) {
    test(`desktop: markdown renders as a document in ${colorScheme} theme @desktop [spec: objects/preview-markdown]`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme })
      await signUpAndGoToFiles(page)

      await setupPreviewMocks(page, { name: 'rich.md', type: 'text/markdown', size: 140, fixture: 'rich.md' })
      await page.reload()
      await page.getByRole('button', { name: 'rich.md' }).click()

      const dialog = page.getByRole('dialog')
      await expect(dialog.getByRole('heading', { level: 1, name: 'Heading 1' })).toBeVisible({ timeout: 10000 })

      // The rendered document, apart from the dialog's own title.
      const doc = dialog.locator('.prose')
      const style = (selector: string, prop: string) =>
        doc
          .locator(selector)
          .first()
          .evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop)
      const px = async (selector: string, prop: string) => Number.parseFloat(await style(selector, prop))

      const body = await px(':scope > p', 'font-size')
      expect(await px('h1', 'font-size')).toBeGreaterThan(body)
      expect(await px('h2', 'font-size')).toBeGreaterThan(body)
      expect(Number(await style('h1', 'font-weight'))).toBeGreaterThanOrEqual(600)
      expect(await style('ul', 'list-style-type')).toBe('disc')
      expect(await style('ol', 'list-style-type')).toBe('decimal')
      expect(await px('blockquote', 'border-left-width')).toBeGreaterThan(0)
      const box = async (selector: string) => (await doc.locator(selector).first().boundingBox())!
      const [h1, h2, ul, ol] = await Promise.all(['h1', 'h2', 'ul', 'ol'].map(box))
      expect(h2.y - (h1.y + h1.height)).toBeGreaterThan(8)
      expect(ol.y - (ul.y + ul.height)).toBeGreaterThan(8)
      expect(await style('pre', 'background-color')).not.toBe('rgba(0, 0, 0, 0)')
      expect(await style('p code', 'background-color')).not.toBe('rgba(0, 0, 0, 0)')

      // Colours come from the theme: text is the foreground token, the link is primary.
      const tokens = await page.evaluate(() => {
        const probe = document.createElement('span')
        document.body.append(probe)
        probe.className = 'text-foreground'
        const foreground = getComputedStyle(probe).color
        probe.className = 'text-primary'
        const primary = getComputedStyle(probe).color
        probe.remove()
        return { foreground, primary }
      })
      expect(await style(':scope > p', 'color')).toBe(tokens.foreground)
      expect(await style('a', 'color')).toBe(tokens.primary)
      await expect(dialog.getByRole('link', { name: 'link' })).toHaveAttribute('href', 'https://zpan.space')
      if (colorScheme === 'dark') await expect(page.locator('html')).toHaveClass(/\bdark\b/)
      else await expect(page.locator('html')).not.toHaveClass(/\bdark\b/)
    })
  }

  test('desktop: text file renders in centered dialog @desktop', async ({ page }) => {
    await signUpAndGoToFiles(page)

    await setupPreviewMocks(page, { name: 'notes.txt', type: 'text/plain', size: 50, fixture: 'sample.txt' })
    await page.reload()
    await expect(page.getByRole('button', { name: 'notes.txt' })).toBeVisible({ timeout: 10000 })

    await page.getByRole('button', { name: 'notes.txt' }).click()

    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible({ timeout: 10000 })
    await expect(dialog.locator('p', { hasText: 'notes.txt' })).toBeVisible()
    await expect(dialog.getByText('Hello, this is a plain text file')).toBeVisible({ timeout: 10000 })

    // Desktop: dialog should NOT be full screen
    const bounds = await dialog.boundingBox()
    if (bounds) {
      const viewport = page.viewportSize()!
      expect(bounds.width).toBeLessThan(viewport.width * 0.95)
    }
  })

  test('desktop: one Esc closes the preview @desktop [spec: objects/preview-close-esc]', async ({ page }) => {
    await signUpAndGoToFiles(page)

    await setupPreviewMocks(page, { name: 'notes.txt', type: 'text/plain', size: 50, fixture: 'sample.txt' })
    await page.reload()
    await page.getByRole('button', { name: 'notes.txt' }).click()

    const dialog = page.getByRole('dialog')
    await expect(dialog.getByText('Hello, this is a plain text file')).toBeVisible({ timeout: 10000 })
    await expect(page.getByRole('tooltip')).toHaveCount(0)

    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
  })
})

// ---------------------------------------------------------------------------
// No overflow
// ---------------------------------------------------------------------------
test.describe('Preview no overflow', () => {
  test('mobile: page has no horizontal overflow @mobile', async ({ page }) => {
    await signUpAndGoToFiles(page)

    const hasHScroll = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    )
    expect(hasHScroll).toBe(false)
  })
})
