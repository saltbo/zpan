import { objectNameProblem } from '@shared/object-name'
import type { TFunction } from 'i18next'

// The inline error for a folder or file name the server would refuse.
export function objectNameError(t: TFunction, name: string): string | null {
  const problem = objectNameProblem(name.trim())
  if (problem === 'separator') return t('files.nameHasSeparator')
  if (problem === 'dot-segment') return t('files.nameIsDotSegment')
  return null
}
