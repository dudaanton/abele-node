import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { readRuntime, takeLock } from '../packages/node-daemon/src/index.js'
import { processStart } from '../packages/node-core/src/process-identity.js'

let state: string, lock: string, other: ChildProcess
beforeEach(async () => {
  state = realpathSync(mkdtempSync(join(tmpdir(), 'daemon-lock-')))
  lock = join(state, 'daemon.lock')
  other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  await new Promise((resolve) => other.once('spawn', resolve))
})
afterEach(() => {
  other.kill('SIGKILL')
  rmSync(state, { recursive: true, force: true })
})
const write = (record: object) => writeFileSync(lock, JSON.stringify(record), { mode: 0o600 })

it.each([
  ['with another start', { start_identity: 'an earlier start' }],
  ['of a release that kept no start', {}],
])('reclaims a crashed lock that holds its own PID %s', (_name, extra) => {
  write({ pid: process.pid, ...extra })
  const release = takeLock(state)
  expect(JSON.parse(readFileSync(lock, 'utf8'))).toEqual({
    pid: process.pid,
    start_identity: processStart(process.pid),
  })
  expect(() => takeLock(state)).toThrow('already_running')
  release()
  expect(existsSync(lock)).toBe(false)
})
it('reclaims a lock whose PID another process has now, and leaves that process alone', () => {
  write({ pid: other.pid, start_identity: 'an earlier start' })
  expect(readRuntime(state)).toBeUndefined()
  takeLock(state)()
  expect(other.exitCode).toBeNull()
  expect(other.signalCode).toBeNull()
})
it('refuses a live owner, with a matching start or a record without one', () => {
  for (const extra of [{ start_identity: processStart(other.pid!) }, {}]) {
    write({ pid: other.pid, ...extra })
    expect(readRuntime(state)?.pid).toBe(other.pid)
    expect(() => takeLock(state)).toThrow('already_running')
    expect(existsSync(lock)).toBe(true)
  }
})
it('reads the same start in any time zone', () => {
  const zone = process.env.TZ
  const before = processStart(process.pid)
  try {
    process.env.TZ = 'Pacific/Kiritimati'
    expect(processStart(process.pid)).toBe(before)
  } finally {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  }
  expect(before).toBeTruthy()
})
