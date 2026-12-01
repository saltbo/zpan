import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Dialog, DialogContent, DialogTitle } from './dialog'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './tooltip'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= TestResizeObserver as unknown as typeof ResizeObserver

afterEach(cleanup)

function DialogWithTooltip({ onOpenChange }: { onOpenChange: (open: boolean) => void }) {
  return (
    <TooltipProvider>
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent showCloseButton={false} aria-describedby={undefined}>
          <DialogTitle>Dialog</DialogTitle>
          <Tooltip>
            <TooltipTrigger asChild>
              <button type="button">Fullscreen</button>
            </TooltipTrigger>
            <TooltipContent>Fullscreen tip</TooltipContent>
          </Tooltip>
          <button type="button">Close</button>
        </DialogContent>
      </Dialog>
    </TooltipProvider>
  )
}

describe('TooltipTrigger', () => {
  it('does not open its tooltip when a dialog focuses it on open, so one Esc closes the dialog [spec: objects/preview-close-esc]', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    render(<DialogWithTooltip onOpenChange={onOpenChange} />)

    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Fullscreen' }))

    await user.keyboard('{Escape}')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('opens its tooltip when the user tabs to it, and Esc then closes only the tooltip', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    render(<DialogWithTooltip onOpenChange={onOpenChange} />)

    await user.tab()
    await user.tab({ shift: true })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Fullscreen' }))
    expect(screen.getByRole('tooltip').textContent).toBe('Fullscreen tip')

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('opens its tooltip on hover, and Esc then closes only the tooltip', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    render(<DialogWithTooltip onOpenChange={onOpenChange} />)

    await user.hover(screen.getByRole('button', { name: 'Close' }))
    await user.hover(screen.getByRole('button', { name: 'Fullscreen' }))
    expect(screen.getByRole('tooltip').textContent).toBe('Fullscreen tip')

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(onOpenChange).not.toHaveBeenCalled()
  })
})
