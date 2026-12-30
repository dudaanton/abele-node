import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { processStart } from '../packages/node-core/src/process-identity.js'
import { expect, it } from 'vitest'
import {
  commandShell,
  processTreeCommand,
  windowsArgument,
  syncDirectory,
  validNativeRelativePath,
} from '../packages/node-core/src/platform.js'

it('passes shell text as one PowerShell argument and keeps POSIX shell semantics', () => {
  expect(commandShell('echo a & echo b', 'win32', '')).toEqual([
    'powershell.exe',
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-OutputFormat',
    'Text',
    '-Command',
    "$ProgressPreference = 'SilentlyContinue'; echo a & echo b",
  ])
  expect(commandShell('echo a & echo b', 'linux')).toEqual(['/bin/sh', '-c', 'echo a & echo b'])
})

it('targets a Windows process tree by its positive PID', () => {
  expect(processTreeCommand(123, '')).toEqual(['taskkill.exe', '/PID', '123', '/T', '/F'])
  expect(() => processTreeCommand(-123)).toThrow()
})

it('quotes Windows task arguments containing spaces, quotes, and trailing backslashes', () => {
  expect(windowsArgument('')).toBe('""')
  expect(windowsArgument('a b\\')).toBe('"a b\\\\"')
  expect(windowsArgument('a"b')).toBe('"a\\"b"')
})

it('rejects Windows devices, alternate streams, and ambiguous path components', () => {
  for (const path of ['C:foo', 'a\\b', 'notes/NUL.txt', 'COM¹', 'x.txt:stream', 'a./b'])
    expect(validNativeRelativePath(path, 'win32'), path).toBe(false)
  expect(validNativeRelativePath('some notes/file.txt', 'win32')).toBe(true)
  expect(validNativeRelativePath('notes/NUL.txt', 'darwin')).toBe(true)
})

const psDenied =
  process.platform === 'darwin' &&
  (spawnSync('/bin/ps', ['-p', String(process.pid)]).error as NodeJS.ErrnoException | undefined)
    ?.code === 'EPERM'
it.skipIf(psDenied)('identifies this process consistently', () => {
  const identity = processStart(process.pid)
  expect(identity).toMatch(new RegExp('^' + process.platform + ':'))
  expect(processStart(process.pid)).toBe(identity)
})

it('syncs a native directory where Node supports flushing it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'abele-platform-'))
  try {
    expect(() => syncDirectory(dir)).not.toThrow()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
