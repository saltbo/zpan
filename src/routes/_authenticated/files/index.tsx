import { createFileRoute, useNavigate, useSearch } from '@tanstack/react-router'
import { useCallback } from 'react'
import { FileManager } from '@/components/files/file-manager'

interface FilesSearch {
  path?: string
  type?: string
  select?: string
}

export const Route = createFileRoute('/_authenticated/files/')({
  validateSearch: (search: Record<string, unknown>): FilesSearch => ({
    path: (search.path as string) || undefined,
    type: (search.type as string) || undefined,
    select: search.select ? String(search.select) : undefined,
  }),
  component: FilesPage,
})

function FilesPage() {
  const { path, type, select } = useSearch({ from: '/_authenticated/files/' })
  const navigate = useNavigate({ from: '/files/' })
  // `select` is a one-time request from the header search: once the item is
  // revealed it leaves the URL, so choosing the same result again reveals it again.
  const handleRevealed = useCallback(() => {
    void navigate({ search: (prev) => ({ ...prev, select: undefined }), replace: true })
  }, [navigate])
  return <FileManager initialPath={path} filterType={type} revealId={select} onRevealed={handleRevealed} />
}
