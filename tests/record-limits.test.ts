import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { FrameCodec, LIMITS } from '@abele/channel-protocol'
import { NodeCore } from '@abele/node-core'
import { codexSessionUpdates, piSessionUpdates } from '@abele/node-protocol'
import { fixture } from './codex-chat-harness.js'

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const ends: (() => void)[] = []
afterEach(() => ends.splice(0).forEach((end) => end()))
function journal() {
  const dir = mkdtempSync(resolve('.scratch/record-limits-')),
    core = new NodeCore(dir)
  ends.push(() => {
    core.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const actor = core.authority.authenticate(core.createToken('owner').token)
  const { session_id } = core.request(actor, 'session.create', { title: 'x' }, 'create') as {
    session_id: string
  }
  const read = (after: number) =>
    core.request(actor, 'stream.read', { stream_id: session_id, after_seq: after, limit: 256 })
  return { core, session_id, read }
}

it('a Codex patch of several large files keeps its session, with a shortened preview', async () => {
  const f = await fixture()
  const chat = await f.chat()
  chat.send('go')
  await f.until(() => chat.states()[0] === 'completed', 'the first message')
  const changes = Array.from({ length: 5 }, (_, i) => ({
    path: `src/file-${i}.ts`,
    kind: { type: 'add' },
    diff: 'x'.repeat(60_000),
  }))
  f.adapter.sink!.event({
    type: 'codex.tool.call',
    data: { item_id: 'patch', tool: 'fileChange', changes },
  })
  const call = f.core
    .read(chat.id, f.core.head(chat.id) - 1)
    .map((e) => (e.data as any).update)
    .at(-1)
  expect(call).toMatchObject({ kind: 'tool_call', tool_call_id: 'patch' })
  expect(call.content).toHaveLength(5)
  expect(call.content.every((c: any) => c.truncated && c.new_text.length > 0)).toBe(true)
  chat.send('on')
  await f.until(() => chat.states()[1] === 'completed', 'the next message')
})

it.each([
  ['non-ASCII text', '\u{4e2d}'.repeat(65536)],
  ['control characters', '\u001b'.repeat(65536)],
  ['a long file', 'x'.repeat(500_000)],
])('every pi and Codex update fits one record: %s', (_, text) => {
  const changes = Array.from({ length: 64 }, (_, i) => ({
    path: `${i}/` + 'd'.repeat(4000),
    kind: { type: i % 2 ? 'add' : 'update' },
    diff: text,
  }))
  const updates = [
    codexSessionUpdates('codex.tool.call', { item_id: 'a', tool: 'fileChange', changes }),
    codexSessionUpdates('codex.tool.proposal', { item_id: 'a', changes }),
    codexSessionUpdates('codex.tool.result', { item_id: 'a', tool: 'fileChange', changes }),
    codexSessionUpdates('codex.message.final', { item_id: 'a', text }),
    codexSessionUpdates('codex.message.delta', { item_id: 'a', delta: text }),
    codexSessionUpdates('codex.plan', { plan: Array(256).fill({ step: text }) }),
    piSessionUpdates('pi.tool.call', {
      tool_use_id: 'a',
      name: 'write',
      input: { path: 'a.md', content: text },
    }),
    piSessionUpdates('pi.tool.call', {
      tool_use_id: 'a',
      name: 'edit',
      input: { path: 'a.md', edits: Array(64).fill({ oldText: text, newText: text }) },
    }),
    piSessionUpdates('pi.tool.result', { tool_use_id: 'a', result: text }),
    piSessionUpdates('pi.message.final', {
      message_id: 'a',
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    }),
  ]
  for (const list of updates) {
    expect(list).toHaveLength(1)
    expect(size(list[0])).toBeLessThan(LIMITS.record_bytes - 4096)
  }
})

it('every event the journal takes can be read back', () => {
  const { core, session_id, read } = journal()
  let refused = 0
  for (let bytes = LIMITS.record_bytes - 1600; bytes < LIMITS.record_bytes; bytes += 40)
    try {
      core.transaction(() =>
        core.append(session_id, 'fake.output', { kind: 'node' }, { text: 'x'.repeat(bytes) })
      )
    } catch {
      refused++
    }
  expect(refused).toBeGreaterThan(0)
  const head = core.head(session_id)
  expect(head).toBeGreaterThan(2)
  for (let at = 0; at < head;) {
    const page = core.read(session_id, at)
    expect(page.length).toBeGreaterThan(0)
    expect(
      FrameCodec.encode({ kind: 'response', request_id: 'r'.repeat(128), result: read(at) })
    ).toBeDefined()
    at = page.at(-1)!.seq
  }
})

it('an event an earlier release stored over the page limit does not stop its stream', () => {
  const { core, session_id, read } = journal()
  const at = core.head(session_id)
  const event = core.append(session_id, 'fake.output', { kind: 'node' }, { text: '' })
  core.append(session_id, 'fake.output', { kind: 'node' }, { text: 'after' })
  const text = 'x'.repeat(LIMITS.record_bytes - 100 - size(event))
  core.db
    .prepare("UPDATE events SET body=json_set(body,'$.data.text',?) WHERE stream_id=? AND seq=?")
    .run(text, session_id, event.seq)
  const page = core.read(session_id, at)
  expect(page.map((e) => e.seq)).toEqual([event.seq])
  expect(FrameCodec.encode(page[0]!).byteLength).toBeLessThanOrEqual(LIMITS.record_bytes)
  expect(core.read(session_id, event.seq)).toHaveLength(1)
  // It fits a record of its own, but not a response: say so instead of an empty page.
  expect(() => read(at)).toThrow('output_limit')
})

it('an event of the largest accepted size can be read by the released node too', () => {
  const { core, session_id } = journal()
  const at = core.head(session_id)
  const page = LIMITS.record_bytes - 1024
  const append = (text: string) =>
    core.transaction(() => core.append(session_id, 'fake.output', { kind: 'node' }, { text }))
  const empty = size(append(''))
  // Up to 0.4.89 a page counts one more byte for every event, the first included.
  const released = (after: number) => {
    let bytes = 0
    return core.db
      .prepare('SELECT body FROM events WHERE stream_id=? AND seq>? ORDER BY seq LIMIT 256')
      .all(session_id, after)
      .map((row) => JSON.parse(String(row.body)))
      .filter((event) => (bytes += size(event) + 1) <= page)
  }
  expect(() => append('x'.repeat(page - empty))).toThrow('record_too_large')
  const largest = append('x'.repeat(page - 1 - empty))
  append('after')
  expect(size(largest)).toBe(page - 1)
  expect(released(at + 1).map((event) => event.seq)).toEqual([largest.seq])
  expect(released(largest.seq)).toHaveLength(1)
})

it('a refused event leaves the stream as it was, outside a transaction too', () => {
  const { core, session_id } = journal()
  const head = core.head(session_id)
  const append = (text: string) =>
    core.append(session_id, 'fake.output', { kind: 'node' }, { text })
  expect(() => append('x'.repeat(LIMITS.record_bytes))).toThrow('record_too_large')
  expect(core.head(session_id)).toBe(head)
  expect(append('next').seq).toBe(head + 1)
  expect(core.read(session_id, head)).toHaveLength(1)
})
