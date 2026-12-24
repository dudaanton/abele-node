import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect } from 'vitest'
import { processIt as it } from './process-test.js'
import { takeLock } from '../packages/node-daemon/src/index.js'

// A container gives its daemon the same PID as the next one gets, and neither sees the other's
// processes. Here the record is rewritten to what the second container would read.
const daemon = pathToFileURL(resolve('packages/node-daemon/dist/index.js')).href
const holdLock = `
  const { takeLock } = await import(${JSON.stringify(daemon)})
  try { var release = takeLock(process.argv[1]) } catch (e) { console.log(e.message); process.exit(1) }
  process.once('SIGTERM', () => { release(); console.log('released') })
  console.log('ready')
  setInterval(() => {}, 1000)`
// What release 0.4.88 keeps open while it runs. It knows no other lock than the record.
const holdDatabase = `
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(process.argv[1] + '/node.sqlite')
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES(1)')
  console.log('ready')
  setInterval(() => {}, 1000)`

let state: string, lock: string
const children: ChildProcess[] = []
beforeEach(() => {
  state = realpathSync(mkdtempSync(join(tmpdir(), 'daemon-lock-two-')))
  lock = join(state, 'daemon.lock')
})
afterEach(async () => {
  for (const child of children.splice(0)) await kill(child)
  rmSync(state, { recursive: true, force: true })
})
const write = (record: object) => writeFileSync(lock, JSON.stringify(record), { mode: 0o600 })
const said = (child: ChildProcess, line: string) =>
  new Promise<void>((done, failed) => {
    let text = ''
    child.stdout!.on('data', (data) => {
      text += data
      if (text.split('\n').includes(line)) done()
    })
    child.once('exit', () => failed(new Error(`exited: ${text}`)))
  })
async function run(script: string) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, state], {
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  children.push(child)
  await said(child, 'ready')
  return child
}
async function kill(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise((done) => child.once('exit', done))
  child.kill('SIGKILL')
  await exited
}

it('refuses a live daemon in another container with its own PID, and takes over once it is killed', async () => {
  const other = await run(holdLock)
  write({ pid: process.pid, start_identity: 'its start in the other container' })
  const record = readFileSync(lock, 'utf8')
  expect(() => takeLock(state)).toThrow(/^already_running$/)
  expect(readFileSync(lock, 'utf8')).toBe(record)
  await kill(other)
  const release = takeLock(state)
  expect(readFileSync(lock, 'utf8')).not.toBe(record)
  release()
  expect(existsSync(lock)).toBe(false)
})
it('refuses a live daemon whose PID does not exist in this container', async () => {
  await run(holdLock)
  write({ pid: 99999999, start_identity: 'its start in the other container' })
  expect(() => takeLock(state)).toThrow(/^already_running$/)
  expect(existsSync(lock)).toBe(true)
})
it('hands over from a daemon that stops to the one that starts after it', async () => {
  const old = await run(holdLock)
  expect(() => takeLock(state)).toThrow(/^already_running$/)
  const released = said(old, 'released')
  old.kill('SIGTERM')
  await released
  // The old process has let go but still exists, as while an update restarts the service.
  expect(old.exitCode).toBeNull()
  takeLock(state)()
})
for (const [name, pid] of [
  ['the same PID', process.pid],
  ['a PID unknown here', 99999999],
] as const)
  it(`refuses a live daemon of release 0.4.88 in another container with ${name}, and takes over once it is killed`, async () => {
    const old = await run(holdDatabase)
    write({ pid })
    expect(() => takeLock(state)).toThrow(/^already_running$/)
    expect(JSON.parse(readFileSync(lock, 'utf8'))).toEqual({ pid })
    await kill(old)
    takeLock(state)()
  })
