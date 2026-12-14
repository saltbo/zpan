import type { ShareView } from '@shared/types'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ApiError, resolveSharePreviewUrl } from '@/lib/api'
import { FilePreview } from './file-preview'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  resolveSharePreviewUrl: vi.fn(),
}))

const share: ShareView = {
  token: 'sShareTok001',
  kind: 'landing',
  status: 'active',
  expiresAt: null,
  downloadLimit: 1,
  matter: { name: 'photo.png', type: 'image/png', size: 1024, isFolder: false },
  creatorName: 'Alice',
  creatorUsername: 'alice',
  requiresPassword: false,
  expired: false,
  exhausted: false,
  accessibleByUser: false,
  downloads: 0,
  views: 1,
  rootRef: 'root-ref',
}

function renderPreview(view: ShareView = share) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <FilePreview token={view.token} share={view} />
      </TooltipProvider>
    </QueryClientProvider>,
  )
}

describe('share FilePreview', () => {
  beforeEach(() => {
    vi.mocked(resolveSharePreviewUrl).mockReset()
  })
  afterEach(cleanup)

  it('shows the file through a preview grant, never the counted download link', async () => {
    vi.mocked(resolveSharePreviewUrl).mockResolvedValue('https://bucket.example/photo.png?sig=1')
    renderPreview()

    const image = await screen.findByRole('img', { name: 'photo.png' })
    expect(image.getAttribute('src')).toBe('https://bucket.example/photo.png?sig=1')
    expect(resolveSharePreviewUrl).toHaveBeenCalledWith('sShareTok001', 'root-ref')
  })

  it('says why when the share refuses a preview [spec: shares/preview-refused-explained]', async () => {
    vi.mocked(resolveSharePreviewUrl).mockRejectedValue(
      new ApiError(429, {
        error: {
          code: 429,
          message: 'Preview limit reached. Download the file to view it.',
          status: 'RESOURCE_EXHAUSTED',
        },
      }),
    )
    renderPreview()

    expect(await screen.findByText('Preview limit reached. Download the file to view it.')).toBeTruthy()
    expect(screen.queryByRole('img')).toBeNull()
  })

  it('asks for no preview grant when the file type cannot be previewed', () => {
    renderPreview({ ...share, matter: { ...share.matter, name: 'archive.bin', type: 'application/octet-stream' } })

    expect(resolveSharePreviewUrl).not.toHaveBeenCalled()
    expect(screen.getByText('preview.unsupported')).toBeTruthy()
  })
})
