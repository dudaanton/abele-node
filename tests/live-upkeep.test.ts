import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { LiveSessionContext, LiveSessionSink } from '@abele/provider-contract'
import { NodeCore, GitRunner, type ProviderAdapter } from '../packages/node-core/src/index.js'

// What the node keeps true around a long-lived process, over a scripted provider: no real process.
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
interface Started {
  context: LiveSessionContext
  sink: LiveSessionSink
  /** Everything the node asked of this process, in order. */
  log: string[]
  finish: (reason: string) => void
}
async function fixture(options: { idleMs?: number } = {}) {
  const dir = mkdtempSync(resolve('.scratch/live-upkeep-'))
  const starts: Started[] = []
  const hold = new Map<string, Promise<void>>()
  const refused = new Set<string>()
  const unanswered = new Set<string>()
  const adapter: ProviderAdapter = {
    available: true,
    liveAvailable: true,
    configuration: { permission_modes: ['manual', 'bypassPermissions'] },
    capabilities: () => ({ provider: 'pi', available: true }),
    configurationForTurn: () => ({}),
    validateSettings() {},
    sessionDefaults: () => ({
      model: 'small',
      effort: 'low',
      account: 'default',
      permission_mode: 'manual',
    }),
    reconcile: async () => {},
    startTurn: async () => {
      throw new Error('unexpected bounded turn')
    },
    startSession: async (context, sink) => {
      const log: string[] = []
      let finish!: (result: { reason: string }) => void
      const done = new Promise<{ reason: string }>((r) => (finish = r))
      starts.push({ context, sink, log, finish: (reason) => finish({ reason }) })
      sink.attachment?.({ fixture: true })
      await hold.get(context.session_id)
      return {
        done,
        send: (input) => {
          log.push('send ' + String(input.content))
          sink.event({ type: 'live.input.delivered', data: { input_id: input.input_id } })
          sink.event({ type: 'live.turn.started', data: { trigger: 'input' } })
        },
        interrupt: async () => {
          log.push('interrupt')
        },
        control: async (subtype, params = {}) => {
          log.push(subtype + ' ' + String(params.mode ?? params.model))
          if (refused.has(subtype)) throw new Error('refused')
          if (unanswered.has(subtype)) return done.then(() => Promise.reject(new Error('closed')))
          return {}
        },
        stop: async (reason) => {
          log.push('stop ' + reason)
          finish({ reason: reason ?? 'stopped' })
        },
        detach: async () => finish({ reason: 'detached' }),
      }
    },
  }
  const open = () =>
    new NodeCore(join(dir, 'state'), {
      pi: adapter,
      live: { idleMs: options.idleMs ?? 0 },
      git: new GitRunner(1000, 1024, '/usr/bin/false'),
    })
  let core = open()
  const token = core.createToken('fixture').token
  const request = (method: string, params: unknown): any =>
    core.request(core.authority.authenticate(token), method, params, randomUUID())
  cleanups.push(async () => {
    await core.execution.stop()
    await core.resources.stop()
    core.close()
    rmSync(dir, { recursive: true, force: true })
  })
  let folders = 0
  // One pass at a time, as the daemon runs them.
  let draining: Promise<void> | undefined
  const drain = () =>
    (draining ??= core.execution.drain().finally(() => {
      draining = undefined
    }))
  return {
    starts,
    drain,
    hold,
    refused,
    unanswered,
    request,
    get core() {
      return core
    },
    session: async (settings?: Record<string, unknown>) => {
      const folder = join(dir, 'folder-' + folders++)
      mkdirSync(folder)
      const project = await request('project.register', { path: folder, trust: 'trusted' })
      const [workspace] = await request('workspace.list', { project_id: project.project_id })
      const target = { kind: 'workspace', workspace_id: workspace.workspace_id }
      await request('project.execution', { project_id: project.project_id, target, enabled: true })
      return (
        await request('session.create', {
          title: 'fixture',
          provider: 'pi',
          target,
          ...(settings ? { settings } : {}),
        })
      ).session_id as string
    },
    send: (session_id: string, text: string) =>
      request('session.send', { session_id, text, observed_seq: 0 }).input_id as string,
    configure: (session_id: string, settings: Record<string, unknown>) =>
      request('session.configure', { session_id, settings }),
    state: (session_id: string) => request('session.state', { session_id }),
    input: (input_id: string) =>
      (core.db.prepare('SELECT state FROM inputs WHERE input_id=?').get(input_id) as any).state,
    /** Drains like the daemon does, until the condition holds. */
    until: async (condition: () => unknown) => {
      const end = Date.now() + 10000
      while (!condition()) {
        if (Date.now() > end) throw new Error('condition not reached')
        void drain()
        await new Promise((r) => setTimeout(r, 5))
      }
    },
    /** The node goes away and leaves its processes running; `change` edits what it left. */
    restart: async (change?: (core: NodeCore) => void) => {
      await draining
      await core.execution.stop({ keepLive: true })
      change?.(core)
      await core.resources.stop()
      core.close()
      core = open()
      await core.resources.ready
      await core.execution.reconcile()
    },
  }
}
const finished = (input_ids: string[], outcome = 'success') => ({
  type: 'live.turn.completed',
  data: { input_ids, outcome },
})
const gate = () => {
  let release!: () => void
  const wait = new Promise<void>((r) => (release = r))
  return { wait, release }
}

it('puts a mode chosen while the process was starting in force before the first message', async () => {
  const f = await fixture()
  const id = await f.session({ permission_mode: 'bypassPermissions' })
  const { wait, release } = gate()
  f.hold.set(id, wait)
  f.send(id, 'work')
  const drain = f.drain()
  await vi.waitFor(() => expect(f.starts).toHaveLength(1))
  f.configure(id, { permission_mode: 'manual', model: 'large', effort: 'high' })
  release()
  await drain
  await f.until(() => f.starts[0]!.log.includes('send work'))
  expect(f.starts[0]!.context.settings.permission_mode).toBe('bypassPermissions')
  expect(f.starts[0]!.log).toEqual(['set_model large', 'set_permission_mode manual', 'send work'])
  expect(f.state(id)).toMatchObject({
    process_settings: { model: 'large', permission_mode: 'manual' },
    restart_pending: true,
  })
})

it('starts again in the chosen mode when the starting process does not take it', async () => {
  const f = await fixture()
  const id = await f.session({ permission_mode: 'bypassPermissions' })
  const { wait, release } = gate()
  f.hold.set(id, wait)
  f.refused.add('set_permission_mode')
  const input = f.send(id, 'work')
  const drain = f.drain()
  await vi.waitFor(() => expect(f.starts).toHaveLength(1))
  f.configure(id, { permission_mode: 'manual' })
  release()
  await drain
  await f.until(() => f.starts[1]?.log.includes('send work'))
  expect(f.starts[0]!.log).not.toContain('send work')
  expect(f.starts[1]!.context.settings.permission_mode).toBe('manual')
  expect(f.input(input)).toBe('delivered')
})

it('delivers other chats while one agent start hangs, and Stop aborts that start', async () => {
  const f = await fixture()
  const slow = await f.session(),
    other = await f.session()
  const { wait, release } = gate()
  f.hold.set(slow, wait)
  try {
    const stuck = f.send(slow, 'stuck')
    void f.drain()
    await vi.waitFor(() => expect(f.starts).toHaveLength(1))
    f.send(other, 'first')
    f.send(other, 'second')
    await f.until(() => f.starts[1]?.log.length === 2)
    expect(f.starts[1]!.log).toEqual(['send first', 'send second'])
    expect(f.starts[0]!.context.signal?.aborted).toBe(false)
    f.request('session.stop', { session_id: slow })
    await Promise.resolve()
    expect(f.starts[0]!.context.signal?.aborted).toBe(true)
    expect(f.input(stuck)).toBe('cancelled')
  } finally {
    release()
  }
  await f.until(() => f.state(slow).process === 'none')
  expect(f.starts[0]!.log).toEqual(['stop stopped_by_owner'])
})

it('keeps a waiting message when its start was aborted for another reason than the owner', async () => {
  const f = await fixture()
  const id = await f.session()
  const { wait, release } = gate()
  f.hold.set(
    id,
    wait.then(() => Promise.reject(new Error('acp_start_aborted')))
  )
  const input = f.send(id, 'wait for it')
  void f.drain()
  await vi.waitFor(() => expect(f.starts).toHaveLength(1))
  void f.core.claude.live.stop(id, 'chat_restore')
  f.hold.delete(id)
  release()
  await f.until(() => f.starts[1]?.log.includes('send wait for it'))
  expect(f.input(input)).toBe('delivered')
  expect(f.core.read(id, 0).some((e) => e.type === 'run.failed')).toBe(false)
})

it('idles out after a compaction that produced nothing', async () => {
  const f = await fixture({ idleMs: 1 })
  const id = await f.session()
  const { input_id } = f.request('session.compact', { session_id: id })
  await f.until(() => f.starts[0]?.log.includes('send /compact'))
  const { sink, log } = f.starts[0]!
  sink.event({ type: 'live.status', data: { status: 'compacting' } })
  sink.event(finished([input_id], 'failed'))
  expect(f.state(id)).toMatchObject({ process: 'idle', compacting: false })
  expect(f.core.read(id, 0).find((e) => e.type === 'compaction.completed')?.data).toMatchObject({
    result: 'failed',
  })
  await f.until(() => log.some((line) => line.startsWith('stop')))
  expect(log.at(-1)).toBe('stop idle')
  expect(f.core.read(id, 0).filter((e) => e.type === 'input.accepted')).toHaveLength(1)
})

it('releases a process an earlier node left waiting for a compaction that never came', async () => {
  const f = await fixture({ idleMs: 1 })
  const id = await f.session()
  const input = f.send(id, 'work')
  await f.until(() => f.starts[0]?.log.includes('send work'))
  f.starts[0]!.sink.event(finished([input]))
  await f.restart((core) => {
    const row = core.db.prepare('SELECT live_state FROM provider_runs').get() as any
    core.db.prepare('UPDATE provider_runs SET live_state=?').run(
      JSON.stringify({
        ...JSON.parse(row.live_state),
        compaction: { principal: 'someone', continue: true },
      })
    )
  })
  await f.until(() => f.starts[1]?.log.length)
  expect(f.starts[1]!.log).toEqual(['stop idle'])
})

it('releases a process an earlier node left compacting after its turn had ended', async () => {
  const f = await fixture({ idleMs: 1 })
  const id = await f.session()
  const input = f.send(id, 'work')
  await f.until(() => f.starts[0]?.log.includes('send work'))
  f.starts[0]!.sink.event({ type: 'live.status', data: { status: 'compacting' } })
  f.starts[0]!.sink.event(finished([input]))
  await f.restart((core) => {
    const row = core.db.prepare('SELECT live_state FROM provider_runs').get() as any
    core.db
      .prepare('UPDATE provider_runs SET live_state=?')
      .run(JSON.stringify({ ...JSON.parse(row.live_state), compacting: true }))
  })
  await f.until(() => f.starts[1]?.log.length)
  expect(f.starts[1]!.log).toEqual(['stop idle'])
  expect(f.state(id).compacting).toBe(false)
})

it.each(['written by this release', 'written by an earlier release'])(
  'keeps a settings change pending over a node restart, record %s',
  async (written) => {
    const f = await fixture()
    const id = await f.session()
    f.send(id, 'long work')
    await f.until(() => f.starts[0]?.log.includes('send long work'))
    f.configure(id, { effort: 'high', account: 'second' })
    await Promise.resolve()
    expect(f.state(id).restart_pending).toBe(true)
    await f.restart((core) => {
      if (written === 'written by this release') return
      const row = core.db.prepare('SELECT live_state FROM provider_runs').get() as any
      const { asked: _asked, ...earlier } = JSON.parse(row.live_state)
      core.db.prepare('UPDATE provider_runs SET live_state=?').run(JSON.stringify(earlier))
    })
    expect(f.starts[1]!.context.adopt).toBeTruthy()
    expect(f.state(id)).toMatchObject({
      restart_pending: true,
      settings: { effort: 'high', account: 'second' },
      process_settings: { effort: 'low', account: 'default' },
    })
    expect(f.starts[1]!.log).toEqual([])
  }
)

it('puts a mode the earlier node had no time to pass on in force after a restart', async () => {
  const f = await fixture()
  const id = await f.session({ permission_mode: 'bypassPermissions' })
  f.send(id, 'long work')
  await f.until(() => f.starts[0]?.log.includes('send long work'))
  await f.restart((core) => {
    const row = core.db.prepare('SELECT body FROM sessions WHERE session_id=?').get(id) as any
    const body = JSON.parse(row.body)
    body.settings.permission_mode = 'manual'
    core.db.prepare('UPDATE sessions SET body=? WHERE session_id=?').run(JSON.stringify(body), id)
  })
  await vi.waitFor(() => expect(f.starts[1]!.log).toEqual(['set_permission_mode manual']))
})

it('leaves a process that has not answered for its settings yet, and the next node sends what waits', async () => {
  const f = await fixture()
  const id = await f.session({ permission_mode: 'bypassPermissions' })
  const { wait, release } = gate()
  f.hold.set(id, wait)
  f.unanswered.add('set_permission_mode')
  const input = f.send(id, 'work')
  void f.drain()
  await vi.waitFor(() => expect(f.starts).toHaveLength(1))
  f.configure(id, { permission_mode: 'manual' })
  release()
  await vi.waitFor(() => expect(f.starts[0]!.log).toEqual(['set_permission_mode manual']))
  f.unanswered.clear()
  await f.restart()
  // Neither stopped nor given the message by a node that had left it.
  expect(f.starts[0]!.log).toEqual(['set_permission_mode manual'])
  expect(f.starts[1]!.context.adopt).toBeTruthy()
  await f.until(() => f.input(input) === 'delivered')
  expect(f.starts[1]!.log).toEqual(['set_permission_mode manual', 'send work'])
})

it('leaves a mode the agent switched to by itself alone after a restart', async () => {
  const f = await fixture()
  const id = await f.session({ permission_mode: 'plan' })
  f.send(id, 'long work')
  await f.until(() => f.starts[0]?.log.includes('send long work'))
  f.starts[0]!.sink.event({ type: 'live.status', data: { permission_mode: 'acceptEdits' } })
  await f.restart()
  await new Promise((r) => setTimeout(r, 20))
  expect(f.starts[1]!.log).toEqual([])
  expect(f.state(id).process_settings.permission_mode).toBe('acceptEdits')
})

const tool = (name: string, tool_use_id: string, input: Record<string, unknown>) => ({
  type: 'claude.tool.call',
  data: { name, tool_use_id, input },
})
const toolResult = (tool_use_id: string, content: string, is_error = false) => ({
  type: 'claude.tool.result',
  data: { tool_use_id, content, is_error },
})
const scheduled = async () => {
  const f = await fixture({ idleMs: 1 })
  const id = await f.session()
  const input = f.send(id, 'schedule')
  await f.until(() => f.starts[0]?.log.includes('send schedule'))
  const { sink, log } = f.starts[0]!
  const now = vi.spyOn(Date, 'now')
  const passes = (ms: number) => now.mockReturnValue(Date.now() + ms)
  /** Whether the process is still kept once nothing but schedules can keep it. */
  const kept = async () => {
    passes(120_000)
    await f.drain()
    return !log.some((line) => line.startsWith('stop'))
  }
  return { f, id, input, sink, passes, kept }
}
/** A one-shot expression for the local minute `minutes` from now. */
const once = (minutes: number) => {
  const at = new Date(Date.now() + minutes * 60_000)
  return `${at.getMinutes()} ${at.getHours()} ${at.getDate()} ${at.getMonth() + 1} *`
}

it('does not keep a process for a schedule the agent was refused', async () => {
  const s = await scheduled()
  s.sink.event(tool('CronCreate', 'c1', { cron: '0 9 * * *', prompt: 'x' }))
  s.sink.event(toolResult('c1', 'Denied by the owner', true))
  s.sink.event(finished([s.input]))
  expect(await s.kept()).toBe(false)
})

it('keeps a process whose schedule was not deleted after all', async () => {
  const s = await scheduled()
  s.sink.event(tool('CronCreate', 'c1', { cron: '0 9 * * *', prompt: 'x' }))
  s.sink.event(toolResult('c1', 'Scheduled recurring job aaaaaaaa'))
  s.sink.event(tool('CronDelete', 'd1', { id: 'bbbbbbbb' }))
  s.sink.event(toolResult('d1', 'No such job', true))
  s.sink.event(finished([s.input]))
  expect(await s.kept()).toBe(true)
})

it('releases a process once its one-shot schedule has fired, not before', async () => {
  const s = await scheduled()
  s.sink.event(tool('CronCreate', 'c1', { cron: once(30), prompt: 'x', recurring: false }))
  s.sink.event(toolResult('c1', 'Scheduled one-shot task aaaaaaaa'))
  s.sink.event(finished([s.input]))
  // A turn the process starts by itself before the time is something else.
  s.sink.event({ type: 'live.turn.started', data: { trigger: 'command' } })
  s.sink.event(finished([]))
  expect(await s.kept()).toBe(true)
  // Past its time without a turn: the machine may have slept, it can still fire.
  s.passes(60 * 60_000)
  expect(await s.kept()).toBe(true)
  s.sink.event({ type: 'live.turn.started', data: { trigger: 'command' } })
  s.passes(10 * 60_000)
  s.sink.event(finished([]))
  s.passes(30_000)
  await s.f.drain()
  expect(s.f.state(s.id).process).toBe('idle')
  expect(await s.kept()).toBe(false)
})

it('keeps a recurring schedule and one it cannot read after a turn of their own', async () => {
  for (const input of [
    { cron: once(1), prompt: 'x' },
    { cron: 'whenever', prompt: 'x', recurring: false },
  ]) {
    const s = await scheduled()
    s.sink.event(tool('CronCreate', 'c1', input))
    s.sink.event(toolResult('c1', 'Scheduled aaaaaaaa'))
    s.sink.event(finished([s.input]))
    s.passes(10 * 60_000)
    s.sink.event({ type: 'live.turn.started', data: { trigger: 'command' } })
    s.sink.event(finished([]))
    expect(await s.kept()).toBe(true)
    vi.restoreAllMocks()
  }
})
