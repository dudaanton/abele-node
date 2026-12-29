import { afterEach, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitRunner, NodeCore, PiProviderAdapter } from '@abele/node-core'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

/** An idle pi chat with one finished message and its checkpoint. No provider is started. */
async function setup() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'chat-restore-stop-')))
  const root = join(dir, 'root')
  const stateDir = join(dir, 'state')
  mkdirSync(root)
  execFileSync('git', ['init', '-q'], { cwd: root })
  writeFileSync(join(root, 'file'), 'before')
  const core = new NodeCore(stateDir, {
    git: new GitRunner(5000, 512 * 1024, 'git'),
    pi: new PiProviderAdapter({ stateDir, profile: 'isolated' }),
  })
  // Replaced by `restart`: the node that has ended has nothing left to stop.
  let running = core
  cleanups.push(async () => {
    await running.execution.stop()
    await running.resources.stop()
    running.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const actor = core.authority.authenticate(core.createToken('test').token)
  const request = async (
    method: string,
    params: unknown,
    id: string = crypto.randomUUID()
  ): Promise<any> => core.request(actor, method, params, id)
  const project = await request('project.register', { path: root, trust: 'trusted' })
  const catalog = await request('repository.v1.worktrees', { project_id: project.project_id })
  const target = { kind: 'worktree', worktree_id: catalog.entries[0].worktree_id }
  await request('project.execution', { project_id: project.project_id, target, enabled: true })
  const session = await request('session.create', { provider: 'pi', title: 'restore', target })
  const session_id: string = session.session_id
  const nativeDir = join(stateDir, 'pi-sessions', session_id)
  mkdirSync(nativeDir, { recursive: true })
  const native_session_file = join(nativeDir, 'original.jsonl')
  const native_session_id = '11111111-1111-4111-8111-111111111111'
  writeFileSync(
    native_session_file,
    JSON.stringify({ type: 'session', id: native_session_id, cwd: root }) + '\n'
  )
  core.db
    .prepare('UPDATE sessions SET body=? WHERE session_id=?')
    .run(JSON.stringify({ ...session, native_session_id, native_session_file }), session_id)
  const finish = () =>
    core.db
      .prepare("UPDATE inputs SET state='completed' WHERE session_id=? AND state='queued'")
      .run(session_id)
  const send = (text: string) =>
    request('session.send', { session_id, text, observed_seq: 0 }) as Promise<{ input_id: string }>
  await core.chatCheckpoints.capture(session_id, (await send('original prompt')).input_id)
  finish()
  writeFileSync(join(root, 'file'), 'after')
  const [checkpoint] = await request('chat.checkpoints', { session_id })
  const at = { session_id, checkpoint_id: checkpoint.checkpoint_id }
  const preview = await request('chat.preview', at)
  const restore_files = { preview_id: preview.preview_id, changes: preview.changes }
  const restore = (id: string, params: object = { action: 'retry' }) => {
    const result = request('chat.restore', { ...at, ...params }, id)
    result.catch(() => {})
    return result
  }
  const events = (type: string) => core.read(session_id, 0).filter((e) => e.type === type)
  return {
    core,
    session_id,
    request,
    restore,
    restore_files,
    events,
    finish,
    send,
    stop: () => request('session.stop', { session_id }),
    queued: () =>
      core.db.prepare("SELECT 1 FROM inputs WHERE session_id=? AND state='queued'").all(session_id)
        .length,
    file: () => readFileSync(join(root, 'file'), 'utf8'),
    logs: () => readdirSync(nativeDir).length,
    native: () => core.session(session_id).native_session_file,
    native_session_file,
    /** Ends the node as a crash would, and opens the same state again. */
    restart() {
      core.close()
      const opened = (running = new NodeCore(stateDir, {
        git: new GitRunner(5000, 512 * 1024, 'git'),
        pi: new PiProviderAdapter({ stateDir, profile: 'isolated' }),
      }))
      return {
        core: opened,
        restore: async (id: string) =>
          opened.request(actor, 'chat.restore', { ...at, action: 'retry' }, id),
      }
    },
    /** Holds the restore where it waits for the process of the chat to end. */
    hold() {
      let go!: () => void
      const held = new Promise<void>((r) => (go = r))
      const spy = vi.spyOn(core.claude.live, 'stop').mockImplementationOnce(() => held)
      return { go, reached: () => vi.waitFor(() => expect(spy).toHaveBeenCalled()) }
    },
  }
}
type Setup = Awaited<ReturnType<typeof setup>>
const nothingRestored = (s: Setup) => {
  expect(s.queued()).toBe(0)
  expect(s.events('chat.restored')).toHaveLength(0)
  expect(s.file()).toBe('after')
  expect(s.native()).toBe(s.native_session_file)
  expect(s.logs()).toBe(1)
}

it.each(['retry', 'edit'])(
  'holds a Stop pressed while %s inventories the files',
  async (action) => {
    const s = await setup()
    const params = { action, ...(action === 'edit' ? { text: 'new' } : {}) }
    const pending = s.restore('slow', params)
    await s.stop()
    await expect(pending).rejects.toThrow('owner_restart_required')
    expect(s.core.session(s.session_id).owner_stopped).toBe(true)
    await expect(s.restore('slow', params)).rejects.toThrow('owner_restart_required')
    nothingRestored(s)
  }
)
it('holds a Stop pressed while the restore waits for the process to end', async () => {
  const s = await setup()
  const held = s.hold()
  const pending = s.restore('slow', { action: 'retry', restore_files: s.restore_files })
  await held.reached()
  await s.stop()
  held.go()
  await expect(pending).rejects.toThrow('owner_restart_required')
  expect(s.core.session(s.session_id).owner_stopped).toBe(true)
  expect(s.events('chat.restore.failed')).toHaveLength(1)
  await s.send('go on')
  s.finish()
  await expect(
    s.restore('slow', { action: 'retry', restore_files: s.restore_files })
  ).rejects.toThrow('owner_restart_required')
  nothingRestored(s)
})
it('refuses a restore from before a Stop even after a later message ran in the chat', async () => {
  const s = await setup()
  const pending = s.restore('slow')
  await s.stop()
  await s.send('go on')
  s.finish()
  await expect(pending).rejects.toThrow('owner_restart_required')
  nothingRestored(s)
})
it('does not start a refused restore when it is repeated after a later message', async () => {
  const s = await setup()
  const pending = s.restore('slow')
  await s.stop()
  await expect(pending).rejects.toThrow('owner_restart_required')
  await s.send('go on')
  s.finish()
  await expect(s.restore('slow')).rejects.toThrow('owner_restart_required')
  nothingRestored(s)
  await expect(s.restart().restore('slow')).rejects.toMatchObject({
    code: 'owner_restart_required',
    details: { code: 'owner_restart_required', session_id: s.session_id },
  })
})
it.each(['retry', 'edit', 'rewind'])(
  'lets the owner %s a chat that is already stopped',
  async (action) => {
    const s = await setup()
    await s.stop()
    const result = await s.restore('fresh', {
      action,
      ...(action === 'edit' ? { text: 'new' } : {}),
    })
    expect(result.session_id).toBe(s.session_id)
    expect(s.queued()).toBe(action === 'rewind' ? 0 : 1)
    expect(s.core.session(s.session_id).owner_stopped).toBe(action === 'rewind')
    expect(s.file()).toBe('after')
  }
)
it('lets the owner branch a chat that is already stopped and leaves it stopped', async () => {
  const s = await setup()
  await s.stop()
  const result = await s.restore('fresh', { action: 'branch' })
  expect(result.session_id).not.toBe(s.session_id)
  expect(s.core.session(s.session_id).owner_stopped).toBe(true)
  nothingRestored(s)
})
it('keeps a restore sent again after a Stop as old as its first request', async () => {
  const s = await setup()
  const held = s.hold()
  const both = [s.restore('slow'), s.restore('slow')]
  await held.reached()
  await s.stop()
  // They take their inventory at once, so either may be the one that goes on and is held.
  const refused = await Promise.race(both.map((sent, i) => sent.catch(() => i)))
  expect([0, 1]).toContain(refused)
  await expect(s.restore('slow')).rejects.toThrow('outcome_unknown')
  held.go()
  await expect(both[1 - refused]).rejects.toThrow('owner_restart_required')
  await expect(s.restore('slow')).rejects.toThrow('owner_restart_required')
  nothingRestored(s)
})
it('remembers the Stop when the restore was refused for another reason', async () => {
  const s = await setup()
  const pending = s.restore('slow')
  await s.stop()
  await s.send('go on')
  await expect(pending).rejects.toThrow('owner_restart_required')
  s.finish()
  await expect(s.restore('slow')).rejects.toThrow('owner_restart_required')
  nothingRestored(s)
})
it('finishes a rollback the Stop came too late for, without sending the message', async () => {
  const s = await setup()
  const commit = s.core.commitOperation.bind(s.core)
  vi.spyOn(s.core, 'commitOperation').mockImplementation((...args) => {
    // The files are written by now and the conversation is not.
    if (args[1] === 'chat.restore' && !s.core.session(s.session_id).owner_stopped) {
      expect(s.file()).toBe('before')
      commit(args[0], 'session.stop', { session_id: s.session_id }, 'late', () =>
        (s.core as any).mutate(args[0], 'session.stop', { session_id: s.session_id })
      )
    }
    return commit(...args)
  })
  const params = { action: 'retry', restore_files: s.restore_files }
  const result = await s.restore('slow', params)
  expect(result).toEqual({ session_id: s.session_id })
  expect(s.events('chat.restored')).toHaveLength(1)
  expect(s.native()).not.toBe(s.native_session_file)
  expect(s.file()).toBe('before')
  expect(s.core.session(s.session_id).owner_stopped).toBe(true)
  expect(await s.restore('slow', params)).toEqual(result)
  expect(s.queued()).toBe(0)
})
it('refuses a restore from before a Stop when it is sent again after a restart', async () => {
  const s = await setup()
  const pending = s.restore('slow')
  await s.stop()
  const next = s.restart()
  await expect(pending).rejects.toThrow()
  await expect(next.restore('slow')).rejects.toThrow('owner_restart_required')
  await expect(next.restore('slow')).rejects.toThrow('owner_restart_required')
  const chat = next.core.session(s.session_id)
  expect(chat.owner_stopped).toBe(true)
  expect(chat.native_session_file).toBe(s.native_session_file)
  expect(next.core.read(s.session_id, 0).some((e) => e.type === 'chat.restored')).toBe(false)
  expect(s.file()).toBe('after')
  expect(s.logs()).toBe(1)
  expect(await next.restore('fresh')).toMatchObject({ session_id: s.session_id })
})
