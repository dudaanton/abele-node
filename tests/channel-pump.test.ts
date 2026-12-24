import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { NodeCore } from '@abele/node-core'
import { RecordQueue } from '@abele/channel-client'
import {
  FrameCodec,
  LIMITS,
  type AuthorityContext,
  type JournalEvent,
  type RecordFrame,
} from '@abele/channel-protocol'
import { ACK_STALL_MS, serveChannel } from '../packages/channel-server/src/index.js'

// The channel's own clock: advancing it by nothing runs only what is already due, so an event
// that arrives then did not wait for any timer.
const now = () => vi.advanceTimersByTimeAsync(0)
// The fake clock gives a turn that follows from another one a millisecond of its own.
const turns = (count: number) => vi.advanceTimersByTimeAsync(count)
/** How soon a changed permission closes a connection that has nothing to send. */
const PERMISSION_MS = 10
/** How soon a change nobody announced is noticed. */
const FALLBACK_MS = 1000

const cleanup: (() => unknown)[] = []
let core: NodeCore, dir: string
beforeEach(() => {
  dir = mkdtempSync(resolve('.scratch/channel-pump-'))
  core = new NodeCore(dir)
  vi.useFakeTimers()
})
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
  vi.useRealTimers()
  await core.resources.stop()
  core.close()
  rmSync(dir, { recursive: true, force: true })
})

const install = (label = 'device') => core.authority.authenticate(core.createToken(label).token)
let operation = 0
const stream = (actor: AuthorityContext) =>
  (
    core.request(actor, 'session.create', { title: 'x' }, `create-${++operation}`) as {
      session_id: string
    }
  ).session_id
const append = (stream_id: string, text = 'x') =>
  core.append(stream_id, 'fake.output', { kind: 'node' }, { text })

async function connect(
  actor: AuthorityContext,
  options: { ack?: boolean; send?: (frame: RecordFrame) => Promise<void> | undefined } = {}
) {
  const incoming = new RecordQueue(),
    frames: RecordFrame[] = []
  let reason: string | undefined
  const push = (frame: unknown) => incoming.push(FrameCodec.encode(frame))
  const request = (method: string, params: unknown, request_id = `r-${++operation}`) =>
    push({ kind: 'request', request_id, operation_id: request_id, method, params })
  const served = serveChannel(
    {
      receive: () => incoming,
      close: async (why) => {
        reason ??= why
        incoming.end()
      },
      send: async (bytes) => {
        const frame = FrameCodec.decode(bytes)
        frames.push(frame)
        await options.send?.(frame)
        if (options.ack !== false && frame.kind === 'event')
          request('stream.ack', { stream_id: frame.stream_id, seq: frame.seq })
      },
    },
    core,
    actor
  )
  cleanup.push(async () => {
    incoming.end()
    await served
  })
  push({ kind: 'hello', version: { major: 0, minor: 0 } })
  await now()
  expect(frames.map((f) => f.kind)).toEqual(['welcome'])
  const events = () => frames.filter((f): f is JournalEvent => f.kind === 'event')
  return {
    frames,
    events,
    request,
    subscribe: (stream_id: string, after_seq = core.head(stream_id)) =>
      request('stream.subscribe', { stream_id, after_seq }),
    seqs: (stream_id: string) =>
      events()
        .filter((e) => e.stream_id === stream_id)
        .map((e) => e.seq),
    closed: () => reason,
  }
}
const upTo = (head: number) => Array.from({ length: head }, (_, i) => i + 1)

it('an idle node reads the journal of a followed stream about once a second', async () => {
  const actor = install()
  const streams = Array.from({ length: 10 }, () => stream(actor))
  for (let i = 0; i < 3; i++) {
    const c = await connect(actor)
    for (const s of streams) c.subscribe(s)
  }
  await vi.advanceTimersByTimeAsync(100)
  const reads = vi.spyOn(core, 'read')
  await vi.advanceTimersByTimeAsync(10_000)
  expect(reads.mock.calls.length).toBeLessThanOrEqual(3 * streams.length * 11)
})

it('an appended event goes out at once, and only its own stream is read', async () => {
  const actor = install()
  const [quiet, busy] = [stream(actor), stream(actor)]
  const c = await connect(actor)
  c.subscribe(quiet)
  c.subscribe(busy)
  await vi.advanceTimersByTimeAsync(100)
  const reads = vi.spyOn(core, 'read')
  const event = append(busy)
  await now()
  expect(c.events()).toEqual([event])
  expect(new Set(reads.mock.calls.map(([s]) => s))).toEqual(new Set([busy]))
})

it('a new subscription replays its whole history in order without waiting between pages', async () => {
  const actor = install()
  const s = stream(actor)
  core.transaction(() => {
    for (let i = 0; i < LIMITS.page_events * 2 + 10; i++) append(s)
  })
  const c = await connect(actor)
  c.subscribe(s, 0)
  // One turn for each page; no timer in between.
  await turns(3)
  expect(c.seqs(s)).toEqual(upTo(core.head(s)))
  // The reply names the head, so it goes first.
  expect(c.frames[1]).toMatchObject({ kind: 'response', result: { head_seq: core.head(s) } })
})

it('the reply to a request goes before the events that request appended', async () => {
  const actor = install()
  const s = stream(actor)
  const c = await connect(actor)
  c.subscribe(s)
  await vi.advanceTimersByTimeAsync(100)
  const before = c.frames.length
  c.request('session.send', { session_id: s, text: 'hi', observed_seq: core.head(s) }, 'send')
  await now()
  expect(c.frames[before]).toMatchObject({ kind: 'response', request_id: 'send' })
  expect(c.frames[before + 1]).toMatchObject({ kind: 'event', stream_id: s })
})

it('a transaction that failed publishes nothing, and the next event takes its place', async () => {
  const actor = install()
  const s = stream(actor)
  const c = await connect(actor)
  c.subscribe(s)
  await vi.advanceTimersByTimeAsync(100)
  const head = core.head(s)
  // Refused as a request is, so the journal stays usable.
  expect(() =>
    core.transaction(() => {
      append(s, 'lost')
      append('no-such-stream')
    })
  ).toThrow('not_found')
  await now()
  expect(c.events()).toEqual([])
  const event = append(s, 'kept')
  expect(event.seq).toBe(head + 1)
  await now()
  expect(c.events()).toEqual([event])
})

it('an event appended while another is being written follows it', async () => {
  const actor = install()
  const s = stream(actor)
  let release: (() => void) | undefined
  const c = await connect(actor, {
    send: (frame) =>
      frame.kind === 'event' && !release
        ? new Promise<void>((r) => {
            release = r
          })
        : undefined,
  })
  c.subscribe(s)
  await now()
  const first = append(s)
  await now()
  const second = append(s)
  await now()
  expect(c.events()).toEqual([first])
  release!()
  await now()
  expect(c.events()).toEqual([first, second])
})

it('an acknowledgement that makes room lets the rest go at once', async () => {
  const actor = install()
  const s = stream(actor)
  core.transaction(() => {
    for (let i = 0; i < 40; i++) append(s, 'x'.repeat(60_000))
  })
  const c = await connect(actor, { ack: false })
  c.subscribe(s, 0)
  await vi.advanceTimersByTimeAsync(100)
  const sent = c.seqs(s)
  expect(sent.length).toBeLessThan(core.head(s))
  c.request('stream.ack', { stream_id: s, seq: sent.at(-1) })
  await turns(2)
  expect(c.seqs(s)).toEqual(upTo(core.head(s)))
})

it('unsubscribing from a full stream lets the others go on at once', async () => {
  const actor = install()
  const [full, other] = [stream(actor), stream(actor)]
  core.transaction(() => {
    for (let i = 0; i < 40; i++) append(full, 'x'.repeat(60_000))
  })
  const c = await connect(actor, { ack: false })
  c.subscribe(full, 0)
  c.subscribe(other)
  await vi.advanceTimersByTimeAsync(100)
  const event = append(other, 'y'.repeat(60_000))
  await now()
  expect(c.seqs(other)).toEqual([])
  c.request('stream.unsubscribe', { stream_id: full })
  await now()
  expect(c.seqs(other)).toEqual([event.seq])
})

it('a client that acknowledges nothing is let go when its time is up, not later', async () => {
  const actor = install()
  const s = stream(actor)
  core.transaction(() => {
    for (let i = 0; i < 40; i++) append(s, 'x'.repeat(60_000))
  })
  const c = await connect(actor, { ack: false })
  c.subscribe(s, 0)
  await vi.advanceTimersByTimeAsync(ACK_STALL_MS - 100)
  expect(c.closed()).toBeUndefined()
  await vi.advanceTimersByTimeAsync(120)
  expect(c.closed()).toBe('publication_failed')
})

it.each([
  ['a revoked token', (id: string) => core.revokeToken(id)],
  ['a revoked paired device', (id: string) => core.pairing.revoke(id)],
  ['a rotated node identity', () => void core.pairing.identity.rotate()],
])('%s closes a connection with nothing to send', async (_, revoke) => {
  const local = install()
  const paired: AuthorityContext = {
    installation_id: local.installation_id,
    profile: 'paired-wss-v1',
    device_key: 'fixture-public-key',
  }
  core.db
    .prepare('INSERT INTO paired_devices VALUES(?,?,?,?)')
    .run(local.installation_id, 'fixture-public-key', 'fixture-fingerprint', 'confirmed')
  const c = await connect(paired)
  c.subscribe('catalog')
  await vi.advanceTimersByTimeAsync(105)
  expect(c.closed()).toBeUndefined()
  revoke(local.installation_id)
  await vi.advanceTimersByTimeAsync(PERMISSION_MS)
  expect(c.closed()).toBe('publication_failed')
})

it('a revoked grant closes the connection that follows its mailbox', async () => {
  const owner = install('owner'),
    controller = install('controller')
  const grant = core.request(
    owner,
    'delegation.grant.create',
    {
      installation_id: controller.installation_id,
      parent_id: 'parent',
      project_ids: [],
      allow_fake: true,
    },
    'grant'
  ) as { grant_id: string }
  const child = (await core.request(
    controller,
    'delegation.create',
    {
      grant_id: grant.grant_id,
      delegation_key: 'key',
      title: 'child',
      provider: 'fake',
      text: 'done',
    },
    'child'
  )) as { mailbox_stream_id: string }
  // Settled, so revoking appends nothing to the mailbox and only the permission changes.
  for (let i = 0; i < 5; i++) core.tick()
  const c = await connect(controller)
  c.subscribe(child.mailbox_stream_id)
  await vi.advanceTimersByTimeAsync(105)
  const head = core.head(child.mailbox_stream_id)
  core.request(owner, 'delegation.grant.revoke', { grant_id: grant.grant_id }, 'revoke')
  expect(core.head(child.mailbox_stream_id)).toBe(head)
  await vi.advanceTimersByTimeAsync(PERMISSION_MS)
  expect(c.closed()).toBe('publication_failed')
})

it('a device that disconnects itself still gets its reply over a slow socket', async () => {
  const actor = install()
  const c = await connect(actor, {
    send: (frame) =>
      frame.kind === 'response' && frame.request_id === 'bye'
        ? new Promise((r) => setTimeout(r, PERMISSION_MS / 2))
        : undefined,
  })
  c.subscribe('catalog')
  await vi.advanceTimersByTimeAsync(100)
  c.request('node.disconnect', {}, 'bye')
  await now()
  // An event in the same moment must not close the channel ahead of the reply either.
  append('catalog')
  await vi.advanceTimersByTimeAsync(PERMISSION_MS)
  expect(c.closed()).toBe('device_disconnected')
  expect(c.events()).toEqual([])
})

it('a closed core closes its connections', async () => {
  const c = await connect(install())
  await vi.advanceTimersByTimeAsync(105)
  const other = new NodeCore(join(dir, 'other'))
  const mine = core
  core = other
  await mine.resources.stop()
  mine.close()
  await vi.advanceTimersByTimeAsync(PERMISSION_MS)
  expect(c.closed()).toBe('publication_failed')
})

it('an event written past this core is still delivered', async () => {
  const actor = install()
  const s = stream(actor)
  const template = append(s)
  const c = await connect(actor)
  c.subscribe(s)
  await vi.advanceTimersByTimeAsync(100)
  const seq = template.seq + 1
  const event = { ...template, seq }
  const db = new DatabaseSync(join(dir, 'node.sqlite'))
  try {
    db.exec('PRAGMA busy_timeout=3000; BEGIN IMMEDIATE')
    db.prepare('UPDATE streams SET head_seq=? WHERE stream_id=?').run(seq, s)
    db.prepare('INSERT INTO events VALUES(?,?,?)').run(s, seq, JSON.stringify(event))
    db.exec('COMMIT')
  } finally {
    db.close()
  }
  await vi.advanceTimersByTimeAsync(FALLBACK_MS)
  expect(c.events()).toEqual([event])
})

it('a stream left and followed again while an event is written sends nothing twice', async () => {
  const actor = install()
  const s = stream(actor)
  while (core.head(s) < 3) append(s)
  let release: (() => void) | undefined
  const c = await connect(actor, {
    ack: false,
    send: (frame) =>
      frame.kind === 'event' && !release
        ? new Promise<void>((r) => {
            release = r
          })
        : undefined,
  })
  c.subscribe(s, 0)
  await now()
  expect(c.seqs(s)).toEqual([1])
  c.request('stream.unsubscribe', { stream_id: s })
  c.subscribe(s, 1)
  await now()
  release!()
  await vi.advanceTimersByTimeAsync(100)
  expect(c.seqs(s)).toEqual(upTo(core.head(s)))
})

it('a head with no event behind it is looked at once a second, not in every turn', async () => {
  const actor = install()
  const s = stream(actor)
  const c = await connect(actor)
  c.subscribe(s)
  await vi.advanceTimersByTimeAsync(100)
  // As a release that counted an event before it refused it left the journal.
  core.db.prepare('UPDATE streams SET head_seq=head_seq+1 WHERE stream_id=?').run(s)
  const reads = vi.spyOn(core, 'read')
  await vi.advanceTimersByTimeAsync(5 * FALLBACK_MS)
  expect(reads.mock.calls.length).toBeGreaterThan(0)
  expect(reads.mock.calls.length).toBeLessThanOrEqual(6)
  const event = append(s)
  await now()
  expect(c.events()).toEqual([event])
})

it.each(['nothing else', 'an acknowledgement', 'an event being written'])(
  'a device that disconnects itself gets its reply however slow the socket is: %s',
  async (meanwhile) => {
    const actor = install()
    const s = stream(actor)
    const other = stream(actor)
    let release: (() => void) | undefined
    const c = await connect(actor, {
      ack: false,
      send: (frame) =>
        frame.kind === 'response' && frame.request_id === 'bye'
          ? new Promise((r) => setTimeout(r, PERMISSION_MS * 5))
          : frame.kind === 'event' && meanwhile === 'an event being written'
            ? new Promise<void>((r) => {
                release = r
              })
            : undefined,
    })
    c.subscribe(s)
    c.subscribe(other)
    await vi.advanceTimersByTimeAsync(100)
    const event = append(s)
    append(other)
    await now()
    c.request('node.disconnect', {}, 'bye')
    await now()
    release?.()
    if (meanwhile === 'an acknowledgement')
      c.request('stream.ack', { stream_id: s, seq: event.seq })
    await vi.advanceTimersByTimeAsync(PERMISSION_MS * 4)
    expect(c.closed()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(PERMISSION_MS * 2)
    expect(c.closed()).toBe('device_disconnected')
  }
)
