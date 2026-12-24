import { expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { setImmediate } from 'node:timers'
import { NodeCore } from '@abele/node-core'
import { RecordQueue, LocalChannelConnector } from '@abele/channel-client'
import { NodeClient, MemoryClientStore } from '@abele/node-client'
import {
  serveChannel,
  RecordScheduler,
  ACK_STALL_MS,
} from '../packages/channel-server/src/index.js'
import {
  localSelector,
  localTokenHash,
  FrameCodec,
  LIMITS,
  type RecordTransport,
  type RecordFrame,
} from '@abele/channel-protocol'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
// Real crypto is not driven by Vitest's fake clock. Observe the challenge before auth.
async function authenticate(queue: RecordQueue, frames: RecordFrame[], token: string) {
  queue.push(
    FrameCodec.encode({
      kind: 'local.begin',
      profile: 'local-proof-v1',
      client_nonce: '1'.repeat(64),
      selector: await localSelector(await localTokenHash(token)),
    })
  )
  for (let tries = 0; !frames.some((f) => f.kind === 'local.challenge'); tries++) {
    if (tries > 10000) throw new Error('challenge_not_received')
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  const challenge = frames.find((f) => f.kind === 'local.challenge')!
  expect(challenge.kind).toBe('local.challenge')
  // Keep the original assertions about authenticated application traffic unchanged.
  frames.splice(frames.indexOf(challenge), 1)
  queue.push(FrameCodec.encode({ kind: 'auth', profile: 'local-token-v1', token }))
  // The server rechecks its identity asynchronously before admitting the token.
  for (let tries = 0; !frames.some((f) => f.kind === 'authenticated'); tries++) {
    if (tries > 10000) throw new Error('authentication_not_received')
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

it('control replies outrank queued artifact traffic and scheduler memory is bounded', async () => {
  const order: string[] = []
  let unblock: () => void = () => {}
  const transport: RecordTransport = {
    receive: async function* () {},
    close: async () => {},
    send: async (bytes) => {
      const frame = FrameCodec.decode(bytes)
      order.push(frame.kind === 'response' ? frame.request_id : frame.kind)
      if (order.length === 1)
        await new Promise<void>((r) => {
          unblock = r
        })
    },
  }
  const scheduler = new RecordScheduler(transport)
  const first = scheduler.send({ kind: 'response', request_id: 'in-flight', result: {} }, 2)
  await sleep(1)
  const artifact = scheduler.send({ kind: 'response', request_id: 'artifact', result: {} }, 2)
  const control = scheduler.send({ kind: 'response', request_id: 'prompt-answer', result: {} }, 0)
  unblock()
  await Promise.all([first, artifact, control])
  expect(order).toEqual(['in-flight', 'prompt-answer', 'artifact'])
  let release: () => void = () => {}
  const blocked = new RecordScheduler({
    ...transport,
    send: async () =>
      new Promise<void>((r) => {
        release = r
      }),
  })
  const queued = Array.from({ length: 9 }, (_, i) =>
    blocked
      .send({ kind: 'response', request_id: 'big-' + i, result: 'x'.repeat(230000) })
      .catch(() => {})
  )
  await expect(
    blocked.send({ kind: 'response', request_id: 'too-big', result: 'x'.repeat(230000) })
  ).rejects.toThrow('slow_consumer')
  blocked.close()
  release()
  await Promise.all(queued)
})

it('authentication deadline and heartbeat dead-connection timer close idle clients', async () => {
  const dir = mkdtempSync(resolve('.scratch/deadlines-')),
    core = new NodeCore(dir)
  vi.useFakeTimers()
  try {
    const queue = new RecordQueue()
    let closed = false
    const transport: RecordTransport = {
      receive: () => queue,
      send: async () => {},
      close: async () => {
        closed = true
        queue.end()
      },
    }
    const unauthenticated = serveChannel(transport, core)
    await vi.advanceTimersByTimeAsync(LIMITS.auth_ms)
    await unauthenticated
    expect(closed).toBe(true)
    const authenticatedQueue = new RecordQueue(),
      sent: RecordFrame[] = []
    closed = false
    const authenticated = serveChannel(
      {
        receive: () => authenticatedQueue,
        send: async (b) => {
          sent.push(FrameCodec.decode(b))
        },
        close: async () => {
          closed = true
          authenticatedQueue.end()
        },
      },
      core
    )
    const token = core.createToken('heartbeat')
    await authenticate(authenticatedQueue, sent, token.token)
    await vi.advanceTimersByTimeAsync(0)
    authenticatedQueue.push(FrameCodec.encode({ kind: 'hello', version: { major: 0, minor: 0 } }))
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(LIMITS.heartbeat_ms)
    expect(sent.some((f) => f.kind === 'ping')).toBe(true)
    expect(closed).toBe(false)
    await vi.advanceTimersByTimeAsync(LIMITS.dead_ms + LIMITS.heartbeat_ms)
    await authenticated
    expect(closed).toBe(true)
  } finally {
    vi.useRealTimers()
    core.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('post-commit internal failure does not turn an accepted mutation into a terminal client rejection', async () => {
  const dir = mkdtempSync(resolve('.scratch/post-commit-')),
    core = new NodeCore(dir)
  const credential = core.createToken('post-commit'),
    actor = core.authority.authenticate(credential.token)
  const session = core.request(actor, 'session.create', { title: 'post-commit' }, 'session') as {
    session_id: string
  }
  const incoming = new RecordQueue(),
    outgoing = new RecordQueue()
  const close = async () => {
    incoming.end()
    outgoing.end()
  }
  const serverTransport: RecordTransport = {
    receive: () => incoming,
    send: async (b) => outgoing.push(b),
    close,
  }
  const clientTransport: RecordTransport = {
    receive: () => outgoing,
    send: async (b) => incoming.push(b),
    close,
  }
  const server = serveChannel(serverTransport, core)
  const store = new MemoryClientStore(),
    client = new NodeClient(
      { url: 'ws://127.0.0.1:7777/channel', profile: 'local-token-v1', token: credential.token },
      store,
      new LocalChannelConnector(async () => clientTransport)
    )
  try {
    await client.connect()
    core.fault = (point) => {
      if (point === 'after_commit') throw new Error('injected_after_commit_failure')
    }
    await expect(client.send(session.session_id, 'accepted but reply lost', 0)).rejects.toThrow(
      'outcome_unknown'
    )
    const pending = await client.pending()
    expect(pending).toHaveLength(1)
    core.fault = undefined
    const result = core.request(
      actor,
      pending[0]!.method,
      pending[0]!.params,
      pending[0]!.operation_id
    )
    expect(result).toHaveProperty('accepted_seq')
    expect(
      core.read(session.session_id, 0).filter((e) => e.type === 'input.accepted')
    ).toHaveLength(1)
  } finally {
    await client.disconnect()
    await close()
    await server
    core.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('revocation fences queued publication records, not only the start of a replay page', async () => {
  const dir = mkdtempSync(resolve('.scratch/revoke-publication-')),
    core = new NodeCore(dir)
  const token = core.createToken('publication'),
    actor = core.authority.authenticate(token.token)
  const session = core.request(actor, 'session.create', { title: 'publication' }, 'session') as {
    session_id: string
  }
  core.request(
    actor,
    'session.send',
    { session_id: session.session_id, text: 'history', observed_seq: 0 },
    'input'
  )
  core.tick()
  const incoming = new RecordQueue()
  let release: () => void = () => {},
    started: () => void = () => {},
    closed = false
  const firstEvent = new Promise<void>((r) => {
      started = r
    }),
    events: RecordFrame[] = [],
    admission: RecordFrame[] = []
  const transport: RecordTransport = {
    receive: () => incoming,
    close: async () => {
      closed = true
      incoming.end()
    },
    send: async (bytes) => {
      const frame = FrameCodec.decode(bytes)
      if (frame.kind !== 'event') admission.push(frame)
      if (frame.kind === 'event') {
        events.push(frame)
        if (events.length === 1) {
          started()
          await new Promise<void>((r) => {
            release = r
          })
        }
      }
    },
  }
  const server = serveChannel(transport, core)
  try {
    await authenticate(incoming, admission, token.token)
    await sleep(5)
    incoming.push(FrameCodec.encode({ kind: 'hello', version: { major: 0, minor: 0 } }))
    await sleep(5)
    incoming.push(
      FrameCodec.encode({
        kind: 'request',
        request_id: 'subscribe',
        method: 'stream.subscribe',
        params: { stream_id: session.session_id, after_seq: 0 },
      })
    )
    await firstEvent
    core.revokeToken(token.installation_id)
    release()
    await sleep(50)
    expect(closed).toBe(true)
    expect(events).toHaveLength(1)
  } finally {
    release()
    await transport.close('done')
    await server
    core.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('a no-ack slow consumer is bounded across all streams and cannot stall another session', async () => {
  const dir = mkdtempSync(resolve('.scratch/slow-')),
    core = new NodeCore(dir)
  const queue = new RecordQueue(),
    sent: RecordFrame[] = [],
    publishedStreams = new Set<string>()
  let closeReason: string | undefined,
    bytes = 0,
    server: Promise<void> | undefined
  const transport: RecordTransport = {
    receive: () => queue,
    send: async (record) => {
      const frame = FrameCodec.decode(record)
      if (frame.kind === 'event') {
        bytes += record.byteLength
        publishedStreams.add(frame.stream_id)
      } else sent.push(frame)
    },
    close: async (reason) => {
      closeReason = reason
      queue.end()
    },
  }
  const push = (value: unknown) => queue.push(FrameCodec.encode(value))
  try {
    const token = core.createToken('slow'),
      actor = core.authority.authenticate(token.token)
    const streams: string[] = []
    let historyBytes = 0
    for (let s = 0; s < 4; s++) {
      const session = core.request(actor, 'session.create', { title: 'slow' }, 'create-' + s) as {
        session_id: string
      }
      streams.push(session.session_id)
      // Many inline events, not hundreds of durable turns: this tests channel
      // backpressure, not filesystem commit throughput. Stay below the artifact
      // threshold so the actual transmitted records exceed the aggregate cap.
      for (let i = 0; i < 3; i++) {
        core.request(
          actor,
          'session.send',
          {
            session_id: session.session_id,
            text: 'x'.repeat(8000),
            observed_seq: 0,
            script: Array.from({ length: 32 }, () => ({ kind: 'echo' })),
          },
          'send-' + s + '-' + i
        )
        core.tick()
      }
      let cursor = 0,
        streamBytes = 0,
        pages = 0
      while (cursor < core.head(session.session_id)) {
        const page = core.read(session.session_id, cursor)
        expect(page.length).toBeGreaterThan(0)
        streamBytes += page.reduce((sum, event) => sum + FrameCodec.encode(event).byteLength, 0)
        cursor = page.at(-1)!.seq
        pages++
      }
      // A per-stream-only cap must fail this test, as must resetting accounting
      // at a replay-page boundary.
      expect(streamBytes).toBeLessThan(LIMITS.unacked_bytes)
      expect(pages).toBeGreaterThan(1)
      historyBytes += streamBytes
    }
    expect(historyBytes).toBeGreaterThan(LIMITS.unacked_bytes)

    vi.useFakeTimers()
    server = serveChannel(transport, core)
    await authenticate(queue, sent, token.token)
    await vi.advanceTimersByTimeAsync(0)
    expect(sent.map((frame) => frame.kind)).toEqual(['authenticated'])
    push({ kind: 'hello', version: { major: 0, minor: 0 } })
    await vi.advanceTimersByTimeAsync(0)
    expect(sent.map((frame) => frame.kind)).toEqual(['authenticated', 'welcome'])
    for (const [i, stream_id] of streams.entries())
      push({
        kind: 'request',
        request_id: 'subscribe-' + i,
        method: 'stream.subscribe',
        params: { stream_id, after_seq: 0 },
      })
    await vi.advanceTimersByTimeAsync(0)
    const replies = sent.filter((frame) => frame.kind === 'response')
    expect(replies).toHaveLength(streams.length)
    expect(replies.every((frame) => !frame.error)).toBe(true)
    // At the bound the channel waits for acknowledgements: it neither sends more nor hangs up.
    await vi.advanceTimersByTimeAsync(1000)
    expect(closeReason).toBeUndefined()
    expect(bytes).toBeLessThanOrEqual(LIMITS.unacked_bytes)
    const paused = bytes
    // A client that never acknowledges is still let go. Measure channel time, not
    // host scheduling latency. Auth/heartbeat expiry cannot satisfy closure.
    expect(ACK_STALL_MS).toBeLessThan(LIMITS.dead_ms)
    await vi.advanceTimersByTimeAsync(ACK_STALL_MS)
    expect(bytes).toBe(paused)
    expect(closeReason).toBe('publication_failed')
    expect(publishedStreams.size).toBeGreaterThan(1)
    expect(bytes).toBeGreaterThan(0)
    expect(bytes).toBeLessThanOrEqual(LIMITS.unacked_bytes)
    const fast = core.request(actor, 'session.create', { title: 'not stalled' }, 'fast') as {
      session_id: string
    }
    core.request(
      actor,
      'session.send',
      { session_id: fast.session_id, text: 'completed', observed_seq: 0 },
      'fast-send'
    )
    core.tick()
    expect(core.read(fast.session_id, 0).some((e) => e.type === 'input.completed')).toBe(true)
  } finally {
    await transport.close('test_done')
    await server
    vi.useRealTimers()
    core.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('malformed/oversized first records, unknown versions and text-shaped records fail closed', async () => {
  const dir = mkdtempSync(resolve('.scratch/records-')),
    core = new NodeCore(dir)
  const token = core.createToken('records')
  try {
    for (const invalid of [
      new TextEncoder().encode('{'),
      new TextEncoder().encode('{"kind":"unknown"}'),
      new Uint8Array(LIMITS.auth_bytes + 1),
    ]) {
      const queue = new RecordQueue()
      let closed = false
      const transport: RecordTransport = {
        receive: () => queue,
        send: async () => {},
        close: async () => {
          closed = true
          queue.end()
        },
      }
      const server = serveChannel(transport, core)
      queue.push(invalid)
      await server
      expect(closed).toBe(true)
    }
    const queue = new RecordQueue(),
      frames: RecordFrame[] = []
    const transport: RecordTransport = {
      receive: () => queue,
      send: async (b) => {
        frames.push(FrameCodec.decode(b))
      },
      close: async () => queue.end(),
    }
    const server = serveChannel(transport, core)
    await authenticate(queue, frames, token.token)
    await sleep(5)
    queue.push(
      new TextEncoder().encode(JSON.stringify({ kind: 'hello', version: { major: 1, minor: 0 } }))
    )
    await server
    expect(frames.map((f) => f.kind)).toEqual(['authenticated'])
  } finally {
    core.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it.each([
  ['a client that acknowledges late', 200, true],
  ['a client that acknowledges what changes nothing', 200, false],
])('a backlog over the unacknowledged limit and %s', async (_, delay, progress) => {
  const dir = mkdtempSync(resolve('.scratch/backlog-')),
    core = new NodeCore(dir)
  const queue = new RecordQueue(),
    sent: RecordFrame[] = [],
    received: number[] = []
  let closeReason: string | undefined,
    unacked = 0,
    most = 0,
    server: Promise<void> | undefined
  const push = (value: unknown) => queue.push(FrameCodec.encode(value))
  const transport: RecordTransport = {
    receive: () => queue,
    send: async (record) => {
      const frame = FrameCodec.decode(record)
      if (frame.kind !== 'event') return void sent.push(frame)
      received.push(frame.seq)
      most = Math.max(most, (unacked += record.byteLength))
      setTimeout(() => {
        if (closeReason) return
        if (progress) unacked -= record.byteLength
        push({
          kind: 'request',
          request_id: 'ack-' + frame.seq,
          method: 'stream.ack',
          params: { stream_id: frame.stream_id, seq: progress ? frame.seq : 0 },
        })
      }, delay)
    },
    close: async (reason) => {
      closeReason ??= reason
      queue.end()
    },
  }
  try {
    const token = core.createToken('phone'),
      actor = core.authority.authenticate(token.token)
    const { session_id } = core.request(actor, 'session.create', { title: 'long' }, 'create') as {
      session_id: string
    }
    core.transaction(() => {
      for (let i = 0; i < 85; i++)
        core.append(session_id, 'fake.output', { kind: 'node' }, { text: 'x'.repeat(60_000) })
    })
    const head = core.head(session_id)
    vi.useFakeTimers()
    server = serveChannel(transport, core)
    await authenticate(queue, sent, token.token)
    await vi.advanceTimersByTimeAsync(0)
    push({ kind: 'hello', version: { major: 0, minor: 0 } })
    await vi.advanceTimersByTimeAsync(0)
    push({
      kind: 'request',
      request_id: 'subscribe',
      method: 'stream.subscribe',
      params: { stream_id: session_id, after_seq: 0 },
    })
    const reads = vi.spyOn(core, 'read')
    await vi.advanceTimersByTimeAsync(5000)
    expect(closeReason).toBeUndefined()
    expect(most).toBeLessThanOrEqual(LIMITS.unacked_bytes)
    if (progress) expect(received).toEqual(Array.from({ length: head }, (_, i) => i + 1))
    else {
      // Waiting costs no replay of the page that does not fit.
      expect(reads.mock.calls.length).toBeLessThan(50)
      await vi.advanceTimersByTimeAsync(ACK_STALL_MS)
      expect(closeReason).toBe('publication_failed')
    }
  } finally {
    await transport.close('test_done')
    await server
    vi.useRealTimers()
    core.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
