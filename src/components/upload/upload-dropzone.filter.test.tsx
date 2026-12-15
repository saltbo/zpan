import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { UploadDropzone } from './upload-dropzone'
import { UploadQueueProvider } from './upload-queue'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

afterEach(cleanup)

it('uploads accepted files and reports rejected files from a mixed selection', async () => {
  const upload = vi.fn().mockResolvedValue(undefined)
  const onUploadComplete = vi.fn()
  const onDropRejected = vi.fn()
  const image = new File(['image'], 'photo.png', { type: 'image/png' })
  const text = new File(['notes'], 'notes.txt', { type: 'text/plain' })

  const { container } = render(
    <UploadQueueProvider>
      <UploadDropzone
        parent=""
        fileFilter={{ accept: { 'image/png': [] }, onDropRejected }}
        uploadFn={upload}
        onUploadComplete={onUploadComplete}
      >
        <span>Upload target</span>
      </UploadDropzone>
    </UploadQueueProvider>,
  )

  const input = container.querySelector('input[type="file"]') as HTMLInputElement
  fireEvent.change(input, { target: { files: [image, text] } })

  await waitFor(() => expect(onUploadComplete).toHaveBeenCalledOnce())
  expect(onDropRejected.mock.calls[0][0]).toEqual([
    { file: text, errors: [expect.objectContaining({ code: 'file-invalid-type' })] },
  ])
  expect(upload).toHaveBeenCalledExactlyOnceWith(image, expect.anything())
})
