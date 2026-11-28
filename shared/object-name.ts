// A folder or file name is one path segment. The listing addresses an object by
// `parent/name` and WebDAV refuses these segments (server/adapters/repos/webdav-path.ts),
// so a name holding a separator, or a dot segment, leads to a folder that does not
// exist (issue #783).
export type ObjectNameProblem = 'separator' | 'dot-segment'

export function objectNameProblem(name: string): ObjectNameProblem | null {
  if (name.includes('/') || name.includes('\\')) return 'separator'
  if (name === '.' || name === '..') return 'dot-segment'
  return null
}
