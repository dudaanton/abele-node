import { afterEach, expect, it } from 'vitest'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeCore, ClaudeProviderAdapter } from '@abele/node-core'
import { systemProcessProbe } from '@abele/provider-claude'
import {
  processScenarioDeadline,
  waitForProcessCondition,
} from '../scripts/process-test-budget.mjs'
import { startDaemon } from '../packages/node-daemon/src/index.js'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
const idle = async (): Promise<ChildProcess> => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  })
  const exited = once(child, 'exit')
  cleanups.push(() => (child.kill('SIGKILL'), exited))
  await once(child, 'spawn')
  return child
}
/** What an earlier release wrote in a zone nobody can name now. */
const elsewhere = (fingerprint: string) => {
  const at = new Date(Date.parse(fingerprint.slice(4) + ' UTC') + 5.75 * 3_600_000)
  const [day, date, month, year, time] = at.toUTCString().replace(',', '').split(' ')
  return `${day} ${month} ${date} ${time} ${year}`
}

it.each([false, true])(
  'starts with a run it cannot clean up, holds only that session and settles it later (live: %s)',
  async (live) => {
    const state = mkdtempSync(join(tmpdir(), 'abele-boot-'))
    cleanups.push(() => rmSync(state, { recursive: true, force: true }))
    const core = new NodeCore(state, { claude: new ClaudeProviderAdapter({ profile: 'isolated' }) })
    const actor = core.authority.authenticate(core.createToken('test').token)
    const request = (method: string, params: unknown) =>
      core.request(actor, method, params, crypto.randomUUID()) as Promise<Record<string, string>>
    const repo = join(state, 'repo')
    for (const args of [
      ['init', '-b', 'main', repo],
      ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid'].concat([
        'commit',
        '--allow-empty',
        '-m',
        'fixture',
      ]),
    ])
      expect(spawnSync('/usr/bin/git', args).status).toBe(0)
    const { project_id } = await request('project.register', { path: repo, trust: 'trusted' })
    const { workspace_id } = await request('workspace.create', { project_id })
    await core.resources.jobs.drain()
    const { session_id } = await request('session.create', {
      title: 'Owner',
      provider: 'claude',
      workspace_id,
    })
    const child = await idle()
    const actual = systemProcessProbe.identity(child.pid!)!
    core.db
      .prepare(
        "INSERT INTO provider_runs(run_id,session_id,state,processes,live) VALUES('run',?,'active',?,?)"
      )
      .run(
        session_id!,
        JSON.stringify([{ ...actual, fingerprint: elsewhere(actual.fingerprint) }]),
        live ? '{}' : null
      )
    await core.resources.stop()
    core.close()

    const daemon = await startDaemon(state, 0)
    cleanups.push(() => daemon.stop())
    const db = new DatabaseSync(join(state, 'node.sqlite'), { readOnly: true })
    cleanups.push(() => db.close())
    const run = () => db.prepare('SELECT state FROM provider_runs').get()!.state
    expect(run()).toBe('active')
    expect(systemProcessProbe.identity(child.pid!)).toEqual(actual)
    // Stopped meanwhile: it closes its database, frees the lock and leaves the run to the next one.
    await daemon.stop()
    expect(run()).toBe('active')
    expect(systemProcessProbe.identity(child.pid!)).toEqual(actual)
    const next = await startDaemon(state, 0)
    cleanups.push(() => next.stop())
    expect(run()).toBe('active')
    child.kill('SIGKILL')
    await waitForProcessCondition(() => run() === 'settled', 'quarantined run')
  },
  processScenarioDeadline(3)
)
