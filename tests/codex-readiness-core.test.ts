import { expect, it } from 'vitest'
import { fixture, ready } from './codex-chat-harness.js'

it('fails one message when the check times out and runs the next without doctor', async () => {
  const f = await fixture()
  const chat = await f.chat()
  f.adapter.next = async () => ({ ...ready, available: false, diagnostic: 'codex_rpc_timeout' })
  chat.send('after sleep')
  await f.until(() => chat.states()[0] === 'failed', 'the message fails')
  expect(chat.events()).toContain('codex_rpc_timeout')
  f.adapter.next = async () => ready
  chat.send('again')
  await f.until(() => chat.states()[1] === 'completed', 'the next message completes')
})

it('accepts messages to a Codex chat while another one is being checked', async () => {
  const f = await fixture()
  const a = await f.chat(),
    b = await f.chat()
  let release!: () => void
  const held = new Promise<void>((done) => (release = done))
  let checking = false
  f.adapter.next = async () => {
    checking = true
    await held
    return ready
  }
  a.send('first')
  await f.until(() => checking, 'the check of the first chat')
  try {
    expect(f.adapter.available).toBe(true)
    f.adapter.next = async () => ready
    b.send('second')
    await f.until(() => b.states()[0] === 'completed', 'the second chat answers')
    expect(a.states()).toEqual(['queued'])
  } finally {
    release()
  }
  await f.until(() => a.states()[0] === 'completed', 'the first chat answers')
})

it('runs the next delegated message after a check that failed before Codex was launched', async () => {
  const f = await fixture()
  const { project_id } = f.project
  const child = await f.request('delegation.create', {
    parent_id: 'parent',
    project_id,
    delegation_key: 'child',
    provider: 'codex',
    title: 'child',
    text: 'first',
    permission_mode: 'bypassPermissions',
  })
  await f.core.resources.jobs.drain()
  const states = () =>
    f.core.db
      .prepare('SELECT state FROM inputs WHERE session_id=? ORDER BY ordinal')
      .all(child.session_id)
      .map((r) => r.state)
  const send = (text: string) =>
    f.request('delegation.send', {
      delegation_id: child.delegation_id,
      text,
      observed_seq: f.core.head(child.session_id),
    })
  f.adapter.next = async () => ({ ...ready, available: false, diagnostic: 'codex_rpc_timeout' })
  await f.until(() => states()[0] === 'delivery_unknown', 'the first message fails')
  expect(JSON.stringify(f.core.read(child.session_id, 0))).toContain('codex_rpc_timeout')
  f.adapter.next = async () => ready
  send('second')
  await f.until(() => states()[1] === 'completed', 'the second message completes')
  expect(JSON.stringify(f.core.read(child.session_id, 0))).not.toContain(
    'codex_native_binding_missing'
  )
})
