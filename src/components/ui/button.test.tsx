import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { Button } from './button'

afterEach(cleanup)

const BUTTON_RADIUS = 'rounded-[var(--zpan-button-radius)]'

describe('Button corner radius', () => {
  it.each(['default', 'xs', 'sm', 'lg'] as const)('takes the button radius for the %s size', (size) => {
    render(<Button size={size}>Save</Button>)

    const button = screen.getByRole('button', { name: 'Save' })
    expect(button.className).toContain(BUTTON_RADIUS)
    expect(button.className).not.toContain('rounded-md')
  })

  it.each(['icon', 'icon-xs', 'icon-sm', 'icon-lg'] as const)('keeps the control radius for the %s size', (size) => {
    render(<Button size={size} aria-label="More" />)

    const button = screen.getByRole('button', { name: 'More' })
    expect(button.className).toContain('rounded-md')
    expect(button.className).not.toContain(BUTTON_RADIUS)
  })

  it('lets a caller override the radius', () => {
    render(<Button className="rounded-full">Save</Button>)

    const button = screen.getByRole('button', { name: 'Save' })
    expect(button.className).toContain('rounded-full')
    expect(button.className).not.toContain(BUTTON_RADIUS)
  })
})
