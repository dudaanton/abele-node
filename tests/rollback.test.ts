import { afterEach, describe, expect } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { processIt as it } from './process-test.js'
import { waitForProcessCondition } from '../scripts/process-test-budget.mjs'

// The owner goes back to an earlier release while sessions run. Needs a built checkout of that
// release: ABELE_PREVIOUS_RELEASE=<its root> npx vitest run tests/rollback.test.ts
const previous = process.env.ABELE_PREVIOUS_RELEASE
const current = resolve('.')
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
const directory = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'abele-back-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function node(root: string, dir: string, provider: string) {
  const child: ChildProcess = spawn(
    process.execPath,
    [resolve('tests/fixtures/rollback-node.mjs'), root, dir, provider],
    { stdio: ['pipe', 'pipe', 'inherit'] }
  )
  const exited = once(child, 'exit')
  const waiting: ((answer: any) => void)[] = []
  createInterface({ input: child.stdout! }).on('line', (line) => {
    if (line.startsWith('{"answer"')) waiting.shift()?.(JSON.parse(line).answer)
  })
  void exited.then(() => waiting.splice(0).forEach((f) => f({ error: 'node exited' })))
  const ask = async (command: string, params: object = {}) => {
    const answer = new Promise<any>((r) => waiting.push(r))
    child.stdin!.write(JSON.stringify({ command, ...params }) + '\n')
    const { error, result } = await answer
    if (error) throw new Error(`${command}: ${error}`)
    return result
  }
  const crash = async () => {
    child.kill('SIGKILL')
    await exited
  }
  cleanups.push(crash)
  return { ask, crash }
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
/** A session with one finished message, and the processes recorded for it. */
async function started(provider: string) {
  const dir = directory()
  const from = node(current, dir, provider)
  await from.ask('boot')
  const session_id = await from.ask('session')
  expect(await from.ask('send', { session_id, text: 'hello' })).toBe('completed')
  const [run] = await from.ask('runs')
  const pids = JSON.parse(run.processes).map((p: any) => p.pid) as number[]
  expect(pids.length).toBeGreaterThan(0)
  cleanups.push(() => pids.filter(alive).forEach((pid) => process.kill(pid, 'SIGKILL')))
  return { dir, from, session_id, run, pids }
}

describe.skipIf(!previous)('back to an earlier release with sessions running', () => {
  for (const provider of ['claude', 'pi'])
    it(`keeps a ${provider} session going`, async () => {
      const { dir, from, session_id, run } = await started(provider)
      await from.ask('stop', { keepLive: true })
      const back = node(previous!, dir, provider)
      await back.ask('boot')
      expect(await back.ask('state', { session_id })).toMatchObject({ run_id: run.run_id })
      expect(await back.ask('send', { session_id, text: 'again' })).toBe('completed')
      // A command group the worker of this release claims from the earlier one.
      if (provider === 'pi')
        expect(await back.ask('send', { session_id, text: 'shell' })).toBe('completed')
      // Forward again: what the earlier release recorded is taken over in turn.
      await back.ask('stop', { keepLive: true })
      const forward = node(current, dir, provider)
      await forward.ask('boot')
      expect(await forward.ask('state', { session_id })).toMatchObject({ run_id: run.run_id })
      await forward.ask('stop', { keepLive: false })
    })
  for (const provider of ['claude', 'pi', 'codex', 'acp'])
    it(`starts and ends what a crashed node left of a ${provider} session`, async () => {
      const { dir, from, session_id, run, pids } = await started(provider)
      if (provider === 'claude' || provider === 'pi') {
        // Nothing to attach to any more.
        rmSync(join(run.ipc_path, 'h.sock'))
      } else {
        // The agent ends with the node; a tool of its does not.
        const known = pids.length
        expect(await from.ask('send', { session_id, text: 'detach' })).toBe('completed')
        await waitForProcessCondition(async () => {
          const [{ processes }] = await from.ask('runs')
          for (const { pid } of JSON.parse(processes)) if (!pids.includes(pid)) pids.push(pid)
          return pids.length > known
        }, 'recorded tool')
      }
      await from.crash()
      const back = node(previous!, dir, provider)
      await back.ask('boot')
      expect(pids.filter(alive)).toEqual([])
      expect(await back.ask('state', { session_id })).toMatchObject({ process: 'none' })
      expect(await back.ask('send', { session_id, text: 'again' })).toBe('completed')
      await back.ask('stop', { keepLive: false })
    })
})
