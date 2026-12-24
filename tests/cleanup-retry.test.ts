import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ChannelError } from '@abele/channel-protocol'
import { CleanupUnconfirmed, NodeCore, GitRunner, type ProviderAdapter } from '@abele/node-core'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0)) await cleanup()
})
/** A node whose provider cannot confirm the cleanup of the runs named in `stuck`. */
async function fixture(live: boolean) {
  const dir = mkdtempSync(resolve('.scratch/cleanup-retry-'))
  const stuck = new Map<string, string>()
  const storage = new Set<string>()
  const attempts: string[] = []
  const stopped: string[] = []
  const adapter: ProviderAdapter = {
    available: true,
    liveAvailable: live,
    configuration: {},
    capabilities: () => ({ provider: 'codex', available: true }),
    configurationForTurn: () => ({}),
    validateSettings() {},
    sessionDefaults: () => ({
      model: 'default',
      effort: 'low',
      account: 'default',
      permission_mode: 'manual',
    }),
    // The fixture records the run itself where a real provider records its directory.
    reconcile: async (_evidence, run) => {
      attempts.push(run!)
      if (storage.has(run!)) throw new ChannelError('storage_unavailable')
      if (stuck.has(run!)) throw new Error(stuck.get(run!))
    },
    startTurn: async () => {
      throw new Error('unexpected bounded turn')
    },
    startSession: async (context) => {
      let finish!: (result: { reason?: string }) => void
      const done = new Promise<{ reason?: string }>((r) => (finish = r))
      return {
        done,
        send: () => {},
        interrupt: async () => {},
        control: async () => ({}),
        stop: async (reason) => {
          await new Promise((r) => setTimeout(r, 50))
          stopped.push(context.session_id)
          finish({ reason })
        },
      }
    },
  }
  const core = new NodeCore(join(dir, 'state'), {
    codex: adapter,
    git: new GitRunner(1000, 1024, '/usr/bin/false'),
  })
  cleanups.push(async () => {
    stuck.clear()
    await core.execution.stop()
    await core.resources.stop()
    core.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const actor = core.authority.authenticate(core.createToken('fixture').token)
  const request = (method: string, params: unknown): any =>
    core.request(actor, method, params, randomUUID())
  let folders = 0
  const session = async () => {
    const folder = join(dir, 'folder-' + folders++)
    mkdirSync(folder)
    const project = await request('project.register', { path: folder, trust: 'trusted' })
    const [workspace] = await request('workspace.list', { project_id: project.project_id })
    const target = { kind: 'workspace', workspace_id: workspace.workspace_id }
    await request('project.execution', { project_id: project.project_id, target, enabled: true })
    return (await request('session.create', { title: 'fixture', provider: 'codex', target }))
      .session_id as string
  }
  /** What a node that crashed left behind. */
  const orphan = (session_id: string, run_id: string) =>
    core.db
      .prepare(
        "INSERT INTO provider_runs(run_id,session_id,state,processes,ipc_path) VALUES(?,?,'active','[]',?)"
      )
      .run(run_id, session_id, run_id)
  const errors = (session_id: string) =>
    core
      .read(session_id, 0)
      .filter((e) => e.type === 'session.error')
      .map((e) => (e.data as { reason?: string }).reason)
  const state = (run_id: string) =>
    core.db.prepare('SELECT state FROM provider_runs WHERE run_id=?').get(run_id)!.state
  return { core, request, session, orphan, errors, state, stuck, storage, attempts, stopped }
}

it.each([true, false])(
  'looks for an unconfirmed run less and less often and journals each reason once (live: %s)',
  async (live) => {
    const f = await fixture(live)
    const id = await f.session()
    f.orphan(id, 'run')
    f.stuck.set('run', 'process_identity_changed')
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    await f.core.execution.reconcile({ quarantine: true })
    const tries: number[] = []
    const began = now
    // Four minutes of the daemon's drain, a quarter of a second at a time.
    for (; now < began + 240_000; now += 250) {
      const before = f.attempts.length
      await f.core.execution.drain()
      await Promise.resolve()
      if (f.attempts.length > before) tries.push(now)
    }
    const pauses = [began, ...tries].slice(1).map((at, i) => at - [began, ...tries][i]!)
    expect(pauses).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000])
    expect(f.errors(id)).toEqual(['process_identity_changed'])
    if (!live) {
      f.stuck.set('run', 'process_cleanup_unconfirmed')
      now += 60_000
      await f.core.execution.drain()
      await vi.waitFor(() =>
        expect(f.errors(id)).toEqual(['process_identity_changed', 'process_cleanup_unconfirmed'])
      )
    }
    f.stuck.clear()
    now += 60_000
    await f.core.execution.drain()
    await vi.waitFor(() => expect(f.state('run')).toBe('settled'))
  }
)

it.each([true, false])(
  'ends every other session before it reports the one it cannot confirm (keep live: %s)',
  async (keepLive) => {
    const f = await fixture(true)
    const [first, second] = [await f.session(), await f.session()]
    f.orphan(first, 'run')
    f.stuck.set('run', 'process_identity_changed')
    await f.core.execution.reconcile({ quarantine: true })
    f.request('session.send', { session_id: second, text: 'work', observed_seq: 0 })
    await f.core.execution.drain()
    const other = f.request('session.state', { session_id: second }).run_id
    const before = f.attempts.length
    const failure = await f.core.execution.stop({ keepLive }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(CleanupUnconfirmed)
    expect((failure as CleanupUnconfirmed).runs).toEqual(['run'])
    expect(f.stopped).toEqual([second])
    expect(f.state(other)).toBe('settled')
    // Tried once more, and left recorded for the next start.
    expect(f.attempts.slice(before)).toEqual(['run'])
    expect(f.state('run')).toBe('active')
  }
)

it('reports a storage failure as itself, after every other session has ended', async () => {
  const f = await fixture(false)
  const [first, second] = [await f.session(), await f.session()]
  f.orphan(first, 'broken')
  f.orphan(second, 'other')
  f.stuck.set('broken', 'process_identity_changed')
  f.stuck.set('other', 'process_identity_changed')
  await f.core.execution.reconcile({ quarantine: true })
  f.stuck.clear()
  f.storage.add('broken')
  await expect(f.core.execution.stop()).rejects.toThrow(/storage_unavailable/)
  expect([f.state('broken'), f.state('other')]).toEqual(['active', 'settled'])
  f.storage.clear()
})
