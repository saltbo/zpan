import { expect, type Page, test } from '@playwright/test'
import { DirType } from '../shared/constants'
import type { StorageObject } from '../shared/types'
import { signUpAndGoToFiles } from './helpers'

const FILE_TEXT = 'Release notes for the limited share.'

test.describe('Share download limit @desktop', () => {
  test('opening and reloading a share page keeps its only download [spec: shares/page-open-keeps-downloads]', async ({
    page,
    browser,
  }) => {
    await signUpAndGoToFiles(page)
    const file = await uploadTextFile(page, 'notes.txt', FILE_TEXT)
    const created = await page.request.post('/api/shares', {
      data: { matterId: file.id, kind: 'landing', downloadLimit: 1 },
    })
    expect(created.ok()).toBe(true)
    const { token } = (await created.json()) as { token: string }

    const visitor = await browser.newContext()
    const recipient = await visitor.newPage()
    await recipient.goto(`/s/${token}`)
    await expect(recipient.getByText(FILE_TEXT)).toBeVisible()
    await recipient.reload()
    await expect(recipient.getByText(FILE_TEXT)).toBeVisible()
    await expect.poll(() => shareCounts(recipient, token)).toEqual({ downloads: 0, exhausted: false })

    const download = recipient.waitForEvent('download')
    await recipient.getByRole('link', { name: 'Download file' }).click()
    expect((await download).suggestedFilename()).toBe('notes.txt')
    await expect.poll(() => shareCounts(recipient, token)).toEqual({ downloads: 1, exhausted: true })

    await recipient.reload()
    await expect(recipient.getByText('Download Limit Reached')).toBeVisible()
    await visitor.close()
  })
})

async function shareCounts(page: Page, token: string) {
  const res = await page.request.get(`/api/shares/${token}`)
  const body = (await res.json()) as { downloads: number; exhausted: boolean }
  return { downloads: body.downloads, exhausted: body.exhausted }
}

async function uploadTextFile(page: Page, name: string, text: string): Promise<StorageObject> {
  const body = Buffer.from(text)
  const draftResponse = await page.request.post('/api/objects', {
    data: { name, type: 'text/plain', size: body.byteLength, parent: '', dirtype: DirType.FILE },
  })
  expect(draftResponse.ok()).toBe(true)
  const draft = (await draftResponse.json()) as StorageObject & { upload: { sessionId: string; urls: string[] } }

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
