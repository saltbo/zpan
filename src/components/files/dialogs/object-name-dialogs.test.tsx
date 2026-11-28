import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import i18n, { i18nReady } from '@/i18n'
import { NewFolderDialog } from './new-folder-dialog'
import { RenameDialog } from './rename-dialog'

beforeAll(async () => {
  await i18nReady
})

afterEach(cleanup)

afterAll(async () => {
  await i18n.changeLanguage('en')
})

function nameInput() {
  return screen.getByRole('textbox') as HTMLInputElement
}

describe('folder and file names are one path segment [spec: objects/name-one-segment]', () => {
  it('shows the new-folder error under the field and keeps Create disabled', async () => {
    await i18n.changeLanguage('en')
    const onConfirm = vi.fn()
    render(<NewFolderDialog open onOpenChange={vi.fn()} onConfirm={onConfirm} isPending={false} />)

    fireEvent.change(nameInput(), { target: { value: 'a/b' } })

    expect(screen.getByText('A name cannot contain / or \\')).toBeTruthy()
    expect(nameInput().getAttribute('aria-invalid')).toBe('true')
    const create = screen.getByRole('button', { name: 'Create' }) as HTMLButtonElement
    expect(create.disabled).toBe(true)
    fireEvent.submit(nameInput().form as HTMLFormElement)
    expect(onConfirm).not.toHaveBeenCalled()

    fireEvent.change(nameInput(), { target: { value: '..' } })
    expect(screen.getByText('A name cannot be . or ..')).toBeTruthy()

    fireEvent.change(nameInput(), { target: { value: 'ab' } })
    expect(screen.queryByText('A name cannot be . or ..')).toBeNull()
    expect(create.disabled).toBe(false)
  })

  it('shows the rename error under the field in Chinese and keeps Rename disabled', async () => {
    await i18n.changeLanguage('zh')
    const onConfirm = vi.fn()
    render(<RenameDialog open currentName="q.txt" onOpenChange={vi.fn()} onConfirm={onConfirm} isPending={false} />)

    fireEvent.change(nameInput(), { target: { value: 'p\\q.txt' } })

    expect(screen.getByText('名称不能包含 / 或 \\')).toBeTruthy()
    const rename = screen.getByRole('button', { name: '重命名' }) as HTMLButtonElement
    expect(rename.disabled).toBe(true)
    fireEvent.submit(nameInput().form as HTMLFormElement)
    expect(onConfirm).not.toHaveBeenCalled()

    fireEvent.change(nameInput(), { target: { value: 'p-q.txt' } })
    expect(screen.queryByText('名称不能包含 / 或 \\')).toBeNull()
    fireEvent.submit(nameInput().form as HTMLFormElement)
    expect(onConfirm).toHaveBeenCalledWith('p-q.txt')
  })
})
