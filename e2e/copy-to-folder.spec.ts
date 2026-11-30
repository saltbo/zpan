import { expect, type Page, test } from '@playwright/test'
import { createFolder, signUpAndGoToFiles } from './helpers'

// [spec: objects/copy-to-folder] Copy asks for a destination folder, from a row's
// menu and from the selection toolbar, and keeps the name-conflict choice.

async function uploadFile(page: Page, name: string) {
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from('copy fixture') })
  await expect(page.getByRole('row', { name: new RegExp(name) })).toBeVisible({ timeout: 10_000 })
}

async function copyHere(page: Page, folder?: string) {
  const dialog = page.getByRole('dialog').filter({ hasText: 'Copy to' })
  await expect(dialog).toBeVisible()
  const overflows = await dialog.evaluate((el) => {
    const rect = el.getBoundingClientRect()
    return rect.right > window.innerWidth || rect.left < 0
  })
  expect(overflows).toBe(false)
  if (folder) await dialog.getByRole('button', { name: folder, exact: true }).click()
  await dialog.getByRole('button', { name: 'Copy Here' }).click()
}

test.describe('Copy to folder @all', () => {
  test('copies from the row menu and the selection toolbar into a picked folder', async ({ page }) => {
    await signUpAndGoToFiles(page)
    await createFolder(page, 'dest')
    await uploadFile(page, 'report.txt')

    // Row menu: Copy opens the folder picker and copies into the picked folder.
    const row = page.getByRole('row', { name: /report\.txt/ })
    await row.getByRole('button').last().click()
    await page.getByRole('menuitem', { name: 'Copy', exact: true }).click()
    const copied = page.waitForResponse((r) => /\/api\/objects\/[^/]+\/copies/.test(r.url()))
    await copyHere(page, 'dest')
    expect((await copied).ok()).toBe(true)
    await expect(page.getByRole('dialog').filter({ hasText: 'Copy to' })).toHaveCount(0)
    // The original stays where it was, and no duplicate appears beside it.
    await expect(page.getByRole('cell', { name: 'report (1).txt', exact: true })).toHaveCount(0)

    await page.goto('/files?path=dest')
    await expect(page.getByRole('cell', { name: 'report.txt', exact: true })).toBeVisible()

    // Selection toolbar: Copy into the same folder offers Keep both / Replace.
    const copyRow = page.getByRole('row', { name: /report\.txt/ })
    await copyRow.getByRole('checkbox').click()
    await page.getByTestId('files-toolbar-selection').getByTitle('Copy').click()
    const picker = page.getByRole('dialog').filter({ hasText: 'Copy to' })
    await picker.getByRole('button', { name: 'dest', exact: true }).dblclick()
    await copyHere(page)

    const conflict = page.getByRole('dialog').filter({ hasText: /already/i })
    await expect(conflict).toBeVisible()
    await expect(conflict.getByRole('button', { name: /^replace$/i })).toBeVisible()
    await conflict.getByRole('button', { name: /keep both/i }).click()

    await expect(page.getByRole('cell', { name: 'report (1).txt', exact: true })).toBeVisible()
    await expect(page.getByRole('cell', { name: 'report.txt', exact: true })).toBeVisible()
  })
})
