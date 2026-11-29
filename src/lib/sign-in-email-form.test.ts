import { describe, expect, it } from 'vitest'
import { isEmailFormCollapsed } from './sign-in-email-form'

describe('isEmailFormCollapsed', () => {
  it('keeps the form open with three providers or fewer', () => {
    expect(isEmailFormCollapsed(0, false)).toBe(false)
    expect(isEmailFormCollapsed(3, false)).toBe(false)
  })

  it('collapses the form above three providers', () => {
    expect(isEmailFormCollapsed(4, false)).toBe(true)
  })

  it('collapses once providers arrive after a first render with none', () => {
    // The site config loads after mount: the first render sees no providers.
    expect(isEmailFormCollapsed(0, false)).toBe(false)
    expect(isEmailFormCollapsed(5, false)).toBe(true)
  })

  it('stays open after the visitor expands it', () => {
    expect(isEmailFormCollapsed(5, true)).toBe(false)
  })
})
