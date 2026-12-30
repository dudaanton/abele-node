import { expect, it, vi } from 'vitest'
import { sameGitPath } from '../packages/node-core/src/git-native-path.js'

it('matches native Windows paths against Git slash, drive case and short-name spellings', () => {
  const native = vi.fn((path: string) =>
    path.replace(/^c:/i, 'C:').replace('RUNNER~1', 'Runner Profile')
  )
  expect(
    sameGitPath('c:/Users/RUNNER~1/project', 'C:\\Users\\Runner Profile\\project', 'win32', native)
  ).toBe(true)
  expect(
    sameGitPath('c:/Users/RUNNER~1/other', 'C:\\Users\\Runner Profile\\project', 'win32', native)
  ).toBe(false)
  expect(sameGitPath('C:/Project', 'C:/project', 'win32', native)).toBe(false)
  expect(sameGitPath('/a/Project', '/a/project', 'darwin', native)).toBe(false)
})
