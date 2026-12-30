import { expect, it } from 'vitest'
import { hostShellArgs } from '../packages/node-core/src/host-shell.js'

it('passes Windows shell text as a single UTF-16LE PowerShell argument', () => {
  const command =
    "Write-Output \"C:\\Program Files\\résumé (1).txt\"; Write-Output 'a & b | c'\nWrite-Output '🚀'"
  const args = hostShellArgs(command, 'win32')
  expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand'])
  expect(args).toHaveLength(4)
  expect(Buffer.from(args[3]!, 'base64').toString('utf16le')).toBe(command)
  expect(hostShellArgs(command, 'linux')).toEqual(['-c', command])
})
