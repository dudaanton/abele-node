import { expect, it } from 'vitest'
import { hostShellArgs, windowsHostEnvironment } from '../packages/node-core/src/host-shell.js'

it('passes Windows shell text as a single UTF-16LE PowerShell argument', () => {
  const command =
    "Write-Output \"C:\\Program Files\\résumé (1).txt\"; Write-Output 'a & b | c'\nWrite-Output '🚀'"
  const args = hostShellArgs(command, 'win32')
  expect(args.slice(0, -1)).toEqual([
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-OutputFormat',
    'Text',
    '-EncodedCommand',
  ])
  expect(Buffer.from(args.at(-1)!, 'base64').toString('utf16le')).toBe(
    "$ProgressPreference = 'SilentlyContinue'; " + command
  )
  expect(hostShellArgs(command, 'linux')).toEqual(['-c', command])
})

it('passes the user PATH and Windows runtime variables without daemon secrets', () => {
  expect(
    windowsHostEnvironment({
      Path: 'user-path',
      SystemRoot: 'windows',
      TEMP: 'temp',
      LANG: 'en',
      ABELE_TOKEN: 'secret',
      OPENAI_API_KEY: 'secret',
      NODE_OPTIONS: 'injection',
    })
  ).toEqual({ PATH: 'user-path', SYSTEMROOT: 'windows', TEMP: 'temp', LANG: 'en' })
})
