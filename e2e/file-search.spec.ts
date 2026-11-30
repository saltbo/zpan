import { expect, test } from '@playwright/test'
import { postJson, signUpAndGoToFiles } from './helpers'

// [spec: file-search/browser]
test.describe('File search @all', () => {
  test('finds a file in a nested folder, shows its folder, and keeps the search on reload', async ({ page }) => {
    await signUpAndGoToFiles(page)
    await postJson(page, '/api/objects', { name: 'Projects', type: 'folder', dirtype: 1, parent: '' })
    await postJson(page, '/api/objects', { name: '2026', type: 'folder', dirtype: 1, parent: 'Projects' })

    await page.goto('/files?path=Projects%2F2026')
    await page
      .locator('input[type="file"]')
      .first()
      .setInputFiles({ name: 'Quarterly-Report.txt', mimeType: 'text/plain', buffer: Buffer.from('q3') })
    await expect(page.getByRole('cell', { name: /Quarterly-Report\.txt/ })).toBeVisible({ timeout: 15_000 })

    await page.goto('/files')
    await expect(page.getByRole('cell', { name: /Projects/ })).toBeVisible()
    const search = page.getByRole('searchbox', { name: 'Search files' })
    await expect(search).toHaveAttribute('placeholder', 'Search all folders')
    await search.fill('quarterly')

    await expect(page).toHaveURL(/[?&]q=quarterly/)
    const result = page.getByRole('cell', { name: /Quarterly-Report\.txt/ })
    await expect(result).toBeVisible()
    await expect(result).toContainText('Projects/2026')
    await expect(page.getByText('1 result in all folders')).toBeVisible()
    await expect(page.getByRole('cell', { name: /^Projects$/ })).toHaveCount(0)

    await page.reload()
    await expect(page.getByRole('searchbox', { name: 'Search files' })).toHaveValue('quarterly')
    await expect(page.getByRole('cell', { name: /Quarterly-Report\.txt/ })).toContainText('Projects/2026')

    await page.getByRole('searchbox', { name: 'Search files' }).fill('no-such-file')
    await expect(page.getByText('No files match “no-such-file”')).toBeVisible()
    await page.getByRole('button', { name: 'Clear search' }).click()
    await expect(page).not.toHaveURL(/[?&]q=/)
    await expect(page.getByRole('cell', { name: /Projects/ })).toBeVisible()

    const hasHScroll = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    )
    expect(hasHScroll).toBe(false)
  })
})
