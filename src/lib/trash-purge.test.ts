import { DirType } from '@shared/constants'
import { describe, expect, it } from 'vitest'
import { outermostTrashEntryIds } from './trash-purge'

const folder = (id: string, name: string, parent = '') => ({ id, name, parent, dirtype: DirType.USER_FOLDER })
const file = (id: string, name: string, parent = '') => ({ id, name, parent, dirtype: DirType.FILE })

describe('outermostTrashEntryIds', () => {
  it('drops entries a listed folder already contains [spec: objects/purge-folder-with-earlier-trashed]', () => {
    expect(
      outermostTrashEntryIds([
        folder('alpha', 'alpha'),
        file('report', 'report.txt', 'alpha'),
        file('deep', 'deep.txt', 'alpha/inner'),
        file('loose', 'loose.txt'),
      ]),
    ).toEqual(['alpha', 'loose'])
  })

  it('keeps an entry whose folder is not in the set', () => {
    expect(outermostTrashEntryIds([file('report', 'report.txt', 'alpha'), folder('alphabet', 'alphabet')])).toEqual([
      'report',
      'alphabet',
    ])
  })
})
