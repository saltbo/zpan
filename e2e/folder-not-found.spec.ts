import { expect, test } from '@playwright/test'
import { createFolder, signUpAndGoToFiles } from './helpers'

// [spec: objects/folder-not-found] and [spec: objects/parent-must-exist]
test.describe('Folder that does not exist @all', () => {
  test('says the folder was not found, leads back, and the API refuses writes there', async ({ page }) => {
    await signUpAndGoToFiles(page)
    await createFolder(page, 'Docs')

    await page.goto('/files?path=Docs%2Fghost')
    await expect(page.getByText('This folder does not exist')).toBeVisible()
    await expect(page.getByText(/drop files here/i)).toHaveCount(0)
    await expect(page.getByRole('button', { name: /new folder/i })).toHaveCount(0)

    const refused = await page.request.post('/api/objects', {
      data: { name: 'child', type: 'folder', dirtype: 1, parent: 'Docs/ghost' },
    })
    expect(refused.status()).toBe(409)
    expect((await refused.json()).error.details[0].reason).toBe('PARENT_FOLDER_NOT_FOUND')

    await page.getByRole('button', { name: /back to/i }).click()
    await expect(page).toHaveURL(/\/files$/)
    await expect(page.getByRole('cell', { name: 'Docs', exact: true })).toBeVisible()
  })
})
