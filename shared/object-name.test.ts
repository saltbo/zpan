import { describe, expect, it } from 'vitest'
import { objectNameProblem } from './object-name'

describe('objectNameProblem', () => {
  it('accepts an ordinary name', () => {
    expect(objectNameProblem('notes.txt')).toBeNull()
    expect(objectNameProblem('...')).toBeNull()
    expect(objectNameProblem('.env')).toBeNull()
  })

  it('refuses a name holding a path separator', () => {
    expect(objectNameProblem('a/b')).toBe('separator')
    expect(objectNameProblem('a\\b')).toBe('separator')
  })

  it('refuses a dot segment', () => {
    expect(objectNameProblem('.')).toBe('dot-segment')
    expect(objectNameProblem('..')).toBe('dot-segment')
  })
})
