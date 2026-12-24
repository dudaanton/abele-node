import { expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { NodeCore, type ProviderAdapter } from '@abele/node-core'
import type { ProviderRun } from '@abele/provider-contract'

/** Delegated work goes to a provider whose start takes as long as the test wants; the owner's
 * chat has a live process that takes messages at once. */
async function fixture() {
  const dir = mkdtempSync(resolve('.scratch/slow-start-')),
    repo = join(dir, 'repo')
  mkdirSync(repo)
  const git = (...args: string[]) =>
    expect(spawnSync('/usr/bin/git', args, { cwd: repo }).status).toBe(0)
  git('init', '-b', 'main')
  writeFileSync(join(repo, 'file'), 'fixture')
  git('add', '.')
  git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'f')
  const common = {
    available: true,
    configuration: { permission_ttl_ms: 1000 },
    configurationForTurn: () => ({}),
    reconcile: async () => {},
  }
  const starts: { resolve(run: ProviderRun): void; reject(error: Error): void }[] = []
  const pi: ProviderAdapter = {
    ...common,
    capabilities: () => ({ provider: 'pi', available: true }),
    startTurn: () => new Promise((resolve, reject) => starts.push({ resolve, reject })),
  }
  const sent: string[] = []
  const claude: ProviderAdapter = {
    ...common,
    liveAvailable: true,
    capabilities: () => ({ provider: 'claude', available: true }),
    startTurn: () => Promise.reject(new Error('owner chats are live')),
    startSession: async () => {
      let end!: (result: object) => void
      const done = new Promise<object>((settle) => (end = settle))
      return {
        done,
        send: (input) => void sent.push(input.input_id),
        interrupt: async () => {},
        control: async () => ({}),
        stop: async () => end({}),
      }
    },
  }
  const core = new NodeCore(join(dir, 'state'), { pi, claude })
  const actor = core.authority.authenticate(core.createToken('owner').token)
  const request = (method: string, params: unknown) =>
    core.request(actor, method, params, randomUUID()) as any
  const project = await request('project.register', { path: repo, trust: 'trusted' })
  const delegate = async () => {
    const child = await request('delegation.create', {
      parent_id: 'parent',
      project_id: project.project_id,
      delegation_key: randomUUID(),
      provider: 'pi',
      title: 'child',
      text: 'work',
    })
    await core.resources.jobs.drain()
    core.tick()
    return child.session_id as string
  }
  const job = await request('workspace.create', { project_id: project.project_id })
  await core.resources.jobs.drain()
  const { session_id } = request('session.create', {
    title: 'chat',
    provider: 'claude',
    workspace_id: job.workspace_id,
  })
  const state = (id: string) =>
    core.db.prepare('SELECT state FROM inputs WHERE session_id=?').get(id)?.state
  return {
    core,
    sent,
    starts,
    delegate,
    state,
    send: () => request('session.send', { session_id, text: 'hi', observed_seq: 0 }),
    close: async () => {
      await core.execution.stop()
      await core.resources.stop()
      core.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
const within = <T>(work: Promise<T>, ms = 5000) =>
  Promise.race([
    work,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('still waiting for the slow start')), ms)
    ),
  ])

it('delivers messages to other chats while a delegated start goes on', async () => {
  const f = await fixture()
  const child = await f.delegate()
  try {
    await within(f.core.execution.drain())
    await expect.poll(() => f.starts.length, { timeout: 5000 }).toBe(1)
    f.send()
    await within(f.core.execution.drain())
    await expect.poll(() => f.sent.length, { timeout: 5000 }).toBe(1)
    await within(f.core.execution.drain())
    // The start under way is neither repeated nor taken for an abandoned run.
    expect(f.starts).toHaveLength(1)
    expect(f.state(child)).toBe('dispatching')
  } finally {
    f.starts[0]?.resolve({
      done: Promise.resolve({ result: { subtype: 'success', is_error: false } }),
      interrupt: async () => {},
    })
  }
  await expect.poll(() => f.state(child)).toBe('completed')
  await f.close()
})

it('records a delegated start that fails after the pass went on', async () => {
  const f = await fixture()
  const child = await f.delegate()
  await within(f.core.execution.drain())
  await expect.poll(() => f.starts.length, { timeout: 5000 }).toBe(1)
  f.starts[0]!.reject(new Error('codex_rpc_timeout'))
  await expect.poll(() => f.state(child)).toBe('delivery_unknown')
  expect(JSON.stringify(f.core.read(child, 0))).toContain('codex_rpc_timeout')
  await within(f.core.execution.drain())
  expect(f.core.execution.hasExecution(child)).toBe(false)
  await f.close()
})
