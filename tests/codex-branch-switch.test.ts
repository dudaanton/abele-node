import { expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildConfig } from '../packages/provider-codex/src/policy.js'
import { fixture } from './codex-chat-harness.js'

type Fixture = Awaited<ReturnType<typeof fixture>>
type Chat = Awaited<ReturnType<Fixture['chat']>>
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('/usr/bin/git', args, { cwd, encoding: 'utf8' })
  expect(r.status, r.stderr).toBe(0)
  return r.stdout.trim()
}
const say = async (f: Fixture, chat: Chat, text: string) => {
  const n = chat.states().length
  chat.send(text)
  await f.until(
    () => !['accepted', 'queued', 'dispatching', 'delivered'].includes(chat.states()[n]),
    text
  )
  return chat.states()[n]
}
const end = (f: Fixture, chat: Chat) => f.core.execution.live.stop(chat.id, 'idle')
const stored = (f: Fixture, chat: Chat) =>
  f.core.db
    .prepare('SELECT policy_fingerprint FROM codex_thread_bindings WHERE session_id=?')
    .get(chat.id)!.policy_fingerprint
/** The branch files the process that was launched last may write. */
const writable = (f: Fixture) => {
  const { config } = JSON.parse(readFileSync(join(f.home, 'launch.json'), 'utf8'))
  return Object.entries(config.permissions.abele.filesystem)
    .filter(([path, mode]) => /\/\.git\/refs\/heads\//.test(path) && mode === 'write')
    .map(([path]) => path.replace(/^.*\/refs\/heads\//, ''))
}
const threads = (f: Fixture) =>
  new Set(
    readFileSync(join(f.home, 'turn-log.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).threadId)
  )
/** Releases up to 0.4.89 hashed the checked-out branch with the rest of the policy. */
const legacy = (f: Fixture) =>
  createHash('sha256')
    .update(buildConfig(f.adapter.paths(f.repo)))
    .digest('hex')

it('resumes the thread after a branch switch and on a detached HEAD, with rights for that branch only', async () => {
  const f = await fixture()
  const chat = await f.chat({ checkout: true })
  git(f.repo, 'switch', '-c', 'a')
  expect(await say(f, chat, 'on a')).toBe('completed')
  expect(writable(f)).toEqual(['a', 'a.lock'])
  await end(f, chat)
  git(f.repo, 'switch', '-c', 'b')
  expect(await say(f, chat, 'on b')).toBe('completed')
  expect(writable(f)).toEqual(['b', 'b.lock'])
  await end(f, chat)
  git(f.repo, 'switch', '--detach')
  expect(await say(f, chat, 'resolve the conflicts')).toBe('completed')
  expect(writable(f)).toEqual([])
  expect(threads(f).size).toBe(1)
})

it('resumes a thread an older release bound to a branch, and keeps it from then on', async () => {
  const f = await fixture()
  const chat = await f.chat({ checkout: true })
  git(f.repo, 'switch', '-c', 'a')
  expect(await say(f, chat, 'on a')).toBe('completed')
  const old = legacy(f)
  await end(f, chat)
  f.core.db.prepare('UPDATE codex_thread_bindings SET policy_fingerprint=?').run(old)
  // The branch it was bound on is gone; only this folder's history still names it.
  git(f.repo, 'switch', '-c', 'b')
  git(f.repo, 'branch', '-D', 'a')
  expect(await say(f, chat, 'on b')).toBe('completed')
  expect(stored(f, chat)).not.toBe(old)
  await end(f, chat)
  git(f.repo, 'switch', '-c', 'c')
  expect(await say(f, chat, 'on c')).toBe('completed')
  expect(threads(f).size).toBe(1)
})

it.each(['new', 'old'])(
  'still refuses a %s binding under another network permission',
  async (kind) => {
    const f = await fixture()
    const chat = await f.chat({ checkout: true })
    git(f.repo, 'switch', '-c', 'a')
    expect(await say(f, chat, 'on a')).toBe('completed')
    if (kind === 'old')
      f.core.db.prepare('UPDATE codex_thread_bindings SET policy_fingerprint=?').run(legacy(f))
    const before = stored(f, chat)
    await end(f, chat)
    f.adapter.network = true
    expect(await say(f, chat, 'with network')).toBe('failed')
    expect(chat.events()).toContain('codex_native_binding_mismatch')
    expect(stored(f, chat)).toBe(before)
  }
)

it('keeps the record a downgraded node compares, for a new thread and for a resumed one', async () => {
  const f = await fixture()
  const chat = await f.chat({ checkout: true })
  git(f.repo, 'switch', '-c', 'a')
  expect(await say(f, chat, 'new')).toBe('completed')
  // 0.4.89 resumes only what equals the hash of the policy with the branch checked out now.
  expect(stored(f, chat)).toBe(legacy(f))
  await end(f, chat)
  expect(await say(f, chat, 'resumed')).toBe('completed')
  expect(stored(f, chat)).toBe(legacy(f))
  await end(f, chat)
  git(f.repo, 'switch', '-c', 'b')
  expect(await say(f, chat, 'on b')).toBe('completed')
  expect(stored(f, chat)).toBe(legacy(f))
  expect(threads(f).size).toBe(1)
})
