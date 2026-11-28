import { expect, test } from '@playwright/test'
import { createFolder, signUpAndGoToFiles } from './helpers'

// [spec: objects/name-one-segment]
test.describe('A name is one path segment @all', () => {
  test('the new-folder and rename dialogs refuse a slash inline, and so does the API', async ({ page }) => {
    await signUpAndGoToFiles(page)

    await page.getByRole('button', { name: /new folder|folder/i }).click()
    const newFolder = page.getByRole('dialog')
    await newFolder.getByRole('textbox').fill('a/b')
    await expect(newFolder.getByText('A name cannot contain / or \\')).toBeVisible()
    await expect(newFolder.getByRole('button', { name: /create/i })).toBeDisabled()
    await newFolder.getByRole('button', { name: /cancel/i }).click()

    await createFolder(page, 'rename-me')
    const row = page.getByRole('row', { name: /rename-me/i })
    await row.getByRole('button').last().click()
    await page.getByRole('menuitem', { name: /rename/i }).click()
    const rename = page.getByRole('dialog')
    await rename.getByRole('textbox').fill('p/q')
    await expect(rename.getByText('A name cannot contain / or \\')).toBeVisible()
    await expect(rename.getByRole('button', { name: /rename/i })).toBeDisabled()

    const refused = await page.request.post('/api/objects', {
      data: { name: 'x/y', type: 'folder', dirtype: 1, parent: '' },
    })
    expect(refused.status()).toBe(400)
    expect((await refused.json()).error.message).toBe('A name cannot contain / or \\')
  })
})
