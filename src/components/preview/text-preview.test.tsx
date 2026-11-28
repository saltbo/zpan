import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TextPreview } from './text-preview'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function serve(body: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body)),
  )
}

describe('TextPreview markdown [spec: objects/preview-markdown]', () => {
  it('renders the document inside the themed prose container', async () => {
    serve('# Heading 1\n\n- item one\n\n1. first\n\n> a quote\n\n`inline code` and a [link](https://zpan.space)\n')
    render(<TextPreview url="https://s3.example.com/rich.md" filename="rich.md" previewType="markdown" />)

    const heading = await screen.findByRole('heading', { level: 1, name: 'Heading 1' })
    const container = heading.parentElement as HTMLElement
    expect(container.className.split(' ')).toEqual(expect.arrayContaining(['prose', 'prose-sm', 'prose-zpan']))
    expect(container.querySelector('ul li')?.textContent).toBe('item one')
    expect(container.querySelector('ol li')?.textContent).toBe('first')
    expect(container.querySelector('blockquote')?.textContent?.trim()).toBe('a quote')
    expect(container.querySelector('p code')?.textContent).toBe('inline code')
    expect(screen.getByRole('link', { name: 'link' }).getAttribute('href')).toBe('https://zpan.space')
  })

  it('does not turn raw HTML in the file into elements', async () => {
    serve(
      '# Title\n\n<img src="x" onerror="alert(1)">\n\n<script>alert(1)</script>\n\n<a href="javascript:alert(1)">bad</a>\n',
    )
    const { container } = render(
      <TextPreview url="https://s3.example.com/evil.md" filename="evil.md" previewType="markdown" />,
    )

    await screen.findByRole('heading', { level: 1, name: 'Title' })
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull()
  })
})
