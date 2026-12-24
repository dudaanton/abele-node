import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { processIt as it } from './process-test.js'
import { control, readRuntime, startDaemon, takeLock } from '../packages/node-daemon/src/index.js'

const fault = vi.hoisted(() => ({
  /** The disk is full for a write of such text: the file is created or emptied, then it fails. */
  full: undefined as ((text: string) => boolean) | undefined,
  beforeUnlink: undefined as (() => void) | undefined,
}))
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>()
  const writeFileSync = (file: any, data: any, options: any) => {
    if (!fault.full?.(String(data))) return real.writeFileSync(file, data, options)
    real.writeFileSync(file, '', options)
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
  }
  const unlinkSync = (file: any) => {
    const hook = fault.beforeUnlink
    fault.beforeUnlink = undefined
    hook?.()
    return real.unlinkSync(file)
  }
  const mocked = { ...real, writeFileSync, unlinkSync }
  return { ...mocked, default: mocked }
})

let state: string, lock: string
beforeEach(() => {
  state = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'daemon-lock-fault-')))
  lock = join(state, 'daemon.lock')
})
afterEach(() => {
  fault.full = fault.beforeUnlink = undefined
  fs.rmSync(state, { recursive: true, force: true })
})

it('lets only one of two simultaneous starts reclaim a dead lock', () => {
  fs.writeFileSync(lock, JSON.stringify({ pid: 99999999 }), { mode: 0o600 })
  const daemon = pathToFileURL(resolve('packages/node-daemon/dist/index.js')).href
  let other = ''
  // The other process runs its whole start after this one has judged the lock dead.
  fault.beforeUnlink = () => {
    other = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { takeLock } = await import(${JSON.stringify(daemon)})
         try { takeLock(process.argv[1]); console.log('taken') } catch (e) { console.log(e.message) }`,
        state,
      ],
      { encoding: 'utf8', timeout: 30000 }
    ).stdout.trim()
  }
  const release = takeLock(state)
  expect(other).toBe('already_running')
  expect(readRuntime(state)?.pid).toBe(process.pid)
  release()
})
it('leaves no lock behind when the disk is full, so the next start works', () => {
  fault.full = (text) => text.includes('"pid"')
  expect(() => takeLock(state)).toThrow('ENOSPC')
  expect(fs.existsSync(lock)).toBe(false)
  fault.full = undefined
  takeLock(state)()
})
it('starts again after a start that could not publish its endpoint on a full disk', async () => {
  fault.full = (text) => text.includes('"control_socket"')
  await expect(startDaemon(state, 0)).rejects.toThrow('ENOSPC')
  expect(fs.readdirSync(state).filter((name) => name.startsWith('daemon.lock'))).toEqual([])
  fault.full = undefined
  await (await startDaemon(state, 0)).stop()
})
it('keeps the published lock when a later update of it meets a full disk', async () => {
  const daemon = await startDaemon(state, 0)
  try {
    const published = fs.readFileSync(lock, 'utf8')
    fault.full = (text) => text.includes('"control_socket"')
    await expect(control(state, { action: 'codex.preflight' })).rejects.toThrow()
    expect(fs.readFileSync(lock, 'utf8')).toBe(published)
    fault.full = undefined
    await control(state, { action: 'codex.preflight' })
    expect(readRuntime(state)?.control_socket).toBe(JSON.parse(published).control_socket)
    expect(fs.statSync(lock).mode & 0o777).toBe(0o600)
  } finally {
    await daemon.stop()
  }
})
