import { createFileRoute, useNavigate, useSearch } from '@tanstack/react-router'
import { z } from 'zod'
import { FileManager } from '@/components/files/file-manager'
import { textParam } from '@/lib/list-search'

export const filesSearchSchema = z.object({
  path: textParam,
  type: textParam,
  q: textParam,
})

export const Route = createFileRoute('/_authenticated/files/')({
  validateSearch: filesSearchSchema,
  component: FilesPage,
})

export function FilesPage() {
  const { path, type, q } = useSearch({ from: '/_authenticated/files/' })
  const navigate = useNavigate({ from: '/files/' })
  return (
    <FileManager
      initialPath={path}
      filterType={type}
      search={q}
      onSearchChange={(value) => navigate({ search: (prev) => ({ ...prev, q: value || undefined }), replace: true })}
    />
  )
}
