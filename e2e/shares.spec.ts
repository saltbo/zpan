import { expect, type Page, test } from '@playwright/test'
import { DirType } from '../shared/constants'
import type { StorageObject } from '../shared/types'
import { signUpAndGoToFiles } from './helpers'

test.describe('My Shares @desktop', () => {
  test('shows an exhausted share as Limit reached and filters it apart from active shares [spec: shares/exhausted-status]', async ({
    page,
  }) => {
    await signUpAndGoToFiles(page)
    const exhaustedFile = await uploadFile(page, 'limited.txt')
    const activeFile = await uploadFile(page, 'open.txt')
    const exhaustedShare = await createShare(page, exhaustedFile.id, 1)
    const activeShare = await createShare(page, activeFile.id, 2)
    await consumeDownload(page, exhaustedShare.token)

    await page.goto('/shares?status=all&box=sent')

    const exhaustedRow = page.getByRole('row').filter({ hasText: 'limited.txt' })
    await expect(exhaustedRow).toBeVisible()
    await expect(exhaustedRow).toContainText('1 / 1')
    await expect(exhaustedRow).toContainText('Limit reached')

    const activeRow = page.getByRole('row').filter({ hasText: 'open.txt' })
    await expect(activeRow).toBeVisible()
    await expect(activeRow).toContainText('0 / 2')
    await expect(activeRow).toContainText('Active')
    expect(activeShare.token).toBeTruthy()

    await page.getByRole('button', { name: 'Status', exact: true }).click()
    await page.getByRole('menuitemcheckbox', { name: 'Active', exact: true }).click()
    await expect(page).toHaveURL(/status=active/)
    await expect(page.getByRole('row').filter({ hasText: 'open.txt' })).toBeVisible()
    await expect(page.getByRole('row').filter({ hasText: 'limited.txt' })).toHaveCount(0)

    await page.getByRole('button', { name: 'Status', exact: true }).click()
    await page.getByRole('menuitemcheckbox', { name: 'Limit reached', exact: true }).click()
    await expect(page).toHaveURL(/status=exhausted/)
    await expect(page.getByRole('row').filter({ hasText: 'limited.txt' })).toBeVisible()
    await expect(page.getByRole('row').filter({ hasText: 'open.txt' })).toHaveCount(0)
  })
})

async function uploadFile(page: Page, name: string): Promise<StorageObject> {
  const body = `fixture:${name}`
  const draftResponse = await page.request.post('/api/objects', {
    data: {
      name,
      type: 'text/plain',
      size: new TextEncoder().encode(body).byteLength,
      parent: '',
      dirtype: DirType.FILE,
    },
  })
  expect(draftResponse.ok()).toBe(true)
  const draft = (await draftResponse.json()) as StorageObject & {
    upload: { sessionId: string; urls: string[] }
  }
  expect(draft.upload.urls).toHaveLength(1)
  const uploadResponse = await page.request.put(draft.upload.urls[0], {
    headers: { 'Content-Type': 'text/plain' },
    data: body,
  })
  expect(uploadResponse.ok()).toBe(true)
  const completeResponse = await page.request.post(
    `/api/objects/${draft.id}/uploads/${draft.upload.sessionId}/completions`,
    { data: { parts: [{ partNumber: 1, etag: uploadResponse.headers().etag }] } },
  )
  expect(completeResponse.ok()).toBe(true)
  return draft
}

async function createShare(page: Page, matterId: string, downloadLimit: number): Promise<{ token: string }> {
  const response = await page.request.post('/api/shares', {
    data: { matterId, kind: 'landing', downloadLimit },
  })
  expect(response.ok()).toBe(true)
  return (await response.json()) as { token: string }
}

async function consumeDownload(page: Page, token: string): Promise<void> {
  const viewResponse = await page.request.get(`/api/shares/${token}`)
  expect(viewResponse.ok()).toBe(true)
  const view = (await viewResponse.json()) as { rootRef: string }
  const downloadResponse = await page.request.get(`/api/shares/${token}/objects/${view.rootRef}?downloadUrl=1`)
  expect(downloadResponse.ok()).toBe(true)
}
