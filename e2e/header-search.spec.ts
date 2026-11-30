import { expect, type Page, test } from '@playwright/test'
import { createFolder, signUpAndGoToFiles } from './helpers'

// [spec: header-search/browser] A user finds a file in a nested folder from the
// header search and lands in its folder with it selected and previewed.

async function uploadFile(page: Page, name: string) {
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from('header search fixture') })
  await expect(page.getByRole('row', { name: new RegExp(name) })).toBeVisible({ timeout: 10_000 })
}

async function openSearch(page: Page, how: 'bar' | 'keyboard') {
  // The shortcut is listened for once the signed-in header has rendered.
  await expect(page.getByTestId('global-search')).toBeVisible()
  if (how === 'bar') await page.getByTestId('global-search').click()
  else await page.keyboard.press('ControlOrMeta+K')
  const dialog = page.getByRole('dialog', { name: 'Search' })
  await expect(dialog).toBeVisible()
  return dialog
}

test.describe('Header search @all', () => {
  test('finds a file in a nested folder and opens it where it lives', async ({ page }) => {
    await signUpAndGoToFiles(page)
    await createFolder(page, 'projects')
    await page.goto('/files?path=projects')
    await createFolder(page, 'launch')
    await page.goto('/files?path=projects%2Flaunch')
    await uploadFile(page, 'quarterly-report.txt')
    await page.goto('/files')
    await expect(page.getByRole('row', { name: /projects/ })).toBeVisible()

    // A file: its folder opens with the file selected, and the preview opens.
    let dialog = await openSearch(page, 'keyboard')
    await dialog.getByRole('combobox').fill('QUARTERLY')
    const result = dialog.getByRole('option', { name: /quarterly-report\.txt/ })
    await expect(result).toBeVisible()
    await expect(result).toContainText('Files / projects / launch')
    const overflows = await dialog.evaluate((el) => {
      const rect = el.getBoundingClientRect()
      return rect.right > window.innerWidth || rect.left < 0
    })
    expect(overflows).toBe(false)
    await page.keyboard.press('Enter')

    await expect(page).toHaveURL(/path=projects%2Flaunch/)
    await expect(page).not.toHaveURL(/select=/)
    const preview = page.getByRole('dialog').filter({ hasText: 'quarterly-report.txt' })
    await expect(preview).toBeVisible()
    await preview.getByRole('button', { name: 'Close' }).click()
    await expect(preview).toHaveCount(0)
    await expect(page.locator('[data-object-id][data-state="selected"]')).toContainText('quarterly-report.txt')

    // A folder: its parent opens with the folder selected.
    dialog = await openSearch(page, 'bar')
    await dialog.getByRole('combobox').fill('laun')
    await dialog.getByRole('option', { name: /launch/ }).click()
    await expect(page).toHaveURL(/path=projects(?!%2F)/)
    await expect(page.locator('[data-object-id][data-state="selected"]')).toContainText('launch')

    // Esc closes the search, and a name that matches nothing says so.
    dialog = await openSearch(page, 'keyboard')
    await dialog.getByRole('combobox').fill('no-such-name')
    await expect(dialog.getByText('No results for “no-such-name”')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
  })
})
