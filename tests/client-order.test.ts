import { expect, it } from 'vitest'
import { MemoryClientStore, NodeClient } from '../packages/node-client/src/index.js'
import {
  FrameCodec,
  LIMITS,
  type AuthenticatedChannel,
  type RecordFrame,
} from '../packages/channel-protocol/src/index.js'

// The ordering rule of packages/node-client/src/outbox.ts as a table: which entry may leave while
// an earlier one has no receipt, and what the node ends up with however that earlier one ends.
const KINDS = [
  'message',
  'review',
  'settings',
  'answer',
  'interrupt',
  'stop',
  'save',
  'push',
] as const
type Kind = (typeof KINDS)[number]
const METHOD: Record<Kind, string> = {
  message: 'session.send',
  review: 'review.submit',
  settings: 'session.configure',
  answer: 'prompt.answer',
  interrupt: 'session.interrupt',
  stop: 'session.stop',
  save: 'workspace.write',
  push: 'repository.v1.git.push',
}
const isStop = (kind: Kind) => kind === 'stop' || kind === 'interrupt'
const isStart = (kind: Kind) => kind === 'message' || kind === 'review'
const kindOf = (method: string) => KINDS.find((kind) => METHOD[kind] === method)!
const params = (kind: Kind, session_id: string, at: number): Record<string, unknown> =>
  ({
    message: { session_id, text: `text ${at}`, observed_seq: 0 },
    review: {
      session_id,
      observed_seq: 0,
      anchors: [
        {
          node_id: 'node',
          workspace_id: 'w',
          diff_id: 'd',
          path: 'a',
          side: 'new',
          start_line: 1,
          end_line: 1,
          context_hash: 'a'.repeat(64),
          comment: 'look',
        },
      ],
    },
    settings: { session_id, settings: { model: `m${at}` } },
    answer: {
      session_id,
      prompt_id: 'p',
      run_id: 'r',
      revision: 1,
      action_digest: 'a'.repeat(64),
      choice: 'allow',
    },
    interrupt: { session_id, run_id: 'r' },
    stop: { session_id },
    save: { workspace_id: 'w', path: `f${at}`, expected_content_id: null, text: 'x' },
    push: { worktree_id: 'w', expected_head: 'a'.repeat(40) },
  })[kind]

type Request = { method: string; params: any; operation_id: string; request_id: string }
type Outcome =
  | 'answered'
  | 'refused'
  | 'lost after it was done'
  | 'uncertain and not done'
  | 'dropped after it was done'
  | 'dropped before it was done'
const OUTCOMES: Outcome[] = [
  'answered',
  'refused',
  'lost after it was done',
  'uncertain and not done',
  'dropped after it was done',
  'dropped before it was done',
]

/** A node that keeps receipts by operation and commits a chat's requests as they arrive; only the
 * reply is held. A review, a save and a push read or run something first: they commit when told. */
function world() {
  const wire: Request[] = []
  const committed: string[] = []
  const receipts = new Set<string>()
  /** Set for what the test decides by hand; everything else is answered at once. */
  const held = new Set<string>()
  const fates = new Map<string, Outcome>()
  const waiting: { request: Request; reply: (error?: string) => void }[] = []
  let everythingFails = false
  let drop = () => {}
  const commit = (operation: string) => {
    if (receipts.has(operation)) return
    receipts.add(operation)
    committed.push(operation)
  }
  const settle = (request: Request, reply: (error?: string) => void) => {
    const id = request.operation_id
    const fate = fates.get(id) ?? 'answered'
    fates.delete(id)
    if (everythingFails) return reply('storage_unavailable')
    if (fate === 'refused') return reply('resource_busy')
    if (fate === 'uncertain and not done') return reply('storage_unavailable')
    if (fate === 'dropped before it was done') return drop()
    commit(id)
    if (fate === 'dropped after it was done') return drop()
    reply(fate === 'lost after it was done' ? 'outcome_unknown' : undefined)
  }
  const channel = (): AuthenticatedChannel => {
    const queue: Uint8Array[] = []
    let wake: (() => void) | undefined
    let ended = false
    const end = () => {
      ended = true
      wake?.()
    }
    drop = end
    return {
      transport: {
        send: async (bytes) => {
          const frame = FrameCodec.decode(bytes) as unknown as Request & { kind: string }
          if (frame.kind !== 'request' || ended) return
          wire.push(frame)
          // A client that resends forever has to fail the test, not hang it.
          if (wire.length > 200) return
          const reply = (error?: string) => {
            queue.push(
              FrameCodec.encode({
                kind: 'response',
                request_id: frame.request_id,
                ...(error
                  ? { error: { code: error, message: error, details: {} } }
                  : { result: {} }),
              } as RecordFrame)
            )
            wake?.()
          }
          if (held.has(frame.operation_id)) {
            const fate = fates.get(frame.operation_id) ?? 'answered'
            const atOnce = !['review', 'save', 'push'].includes(kindOf(frame.method))
            if (
              atOnce &&
              ['answered', 'lost after it was done', 'dropped after it was done'].includes(fate)
            )
              commit(frame.operation_id)
            waiting.push({ request: frame, reply })
          } else settle(frame, reply)
        },
        close: async () => end(),
        receive: async function* () {
          while (!ended) {
            while (queue.length && !ended) yield queue.shift()!
            if (!ended) await new Promise<void>((r) => (wake = r))
          }
        },
      },
      authority: { installation_id: 'i' },
      welcome: {
        kind: 'welcome',
        node_id: 'node',
        installation_id: 'i',
        version: { major: 0, minor: 0 },
        instance_id: 'test',
        methods: [],
        limits: LIMITS,
        capabilities: {},
      },
    }
  }
  return {
    channel,
    wire,
    committed,
    held,
    fates,
    release(operation?: string) {
      for (const one of waiting.splice(0)) {
        if (operation !== undefined && one.request.operation_id !== operation) {
          waiting.push(one)
          continue
        }
        held.delete(one.request.operation_id)
        settle(one.request, one.reply)
      }
    },
    failEverything: (on: boolean) => (everythingFails = on),
  }
}
const quiet = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r))
}
async function setup() {
  const store = new MemoryClientStore()
  await store.transaction((s) => {
    s.node_id = 'node'
  })
  const node = world()
  const client = new NodeClient(
    { url: 'ws://127.0.0.1:7777/channel', profile: 'local-token-v1', token: 'a'.repeat(64) },
    store,
    { connect: async () => node.channel() }
  )
  await client.connect()
  let count = 0
  /** Queues entries the way a host does and lets the client send what may leave. */
  const write = async (kind: Kind, session = 's') => {
    const operation_id = `${kind}-${count++}`
    await store.transaction((s) => {
      s.outbox.push({ operation_id, method: METHOD[kind], params: params(kind, session, count) })
    })
    client.flush(operation_id).catch(() => {})
    await quiet()
    return operation_id
  }
  const sent = (operation: string) => node.wire.filter((r) => r.operation_id === operation).length
  /** Reconnects and retries as a host does, until nothing is queued. */
  const recover = async () => {
    for (let i = 0; i < 6 && (await client.pending()).length; i++) {
      node.release()
      await quiet()
      // Not awaited: what the test still holds back would hold this up too.
      ;(client.connected ? client.flush() : client.connect()).catch(() => {})
      await quiet()
    }
  }
  return { client, store, node, write, sent, recover }
}

// Rows: the earlier entry, still without a receipt. Columns: the later one, in the order of KINDS.
// x = it leaves, . = it waits.
const PASSES: Record<Kind, string> = {
  message: ' . . . x x x . . ',
  review: '  . . . x x x . . ',
  settings: '. . . . x x . . ',
  answer: '  . . . x x x . . ',
  interrupt: '. . . x x x . . ',
  stop: '    . . . x x x . . ',
  save: '    . . . x x x . . ',
  push: '    x x x x x x . . ',
}
for (const earlier of KINDS)
  it(`lets the right entries of the same chat pass an unanswered ${earlier}`, async () => {
    const actual: string[] = []
    for (const later of KINDS) {
      const f = await setup()
      const first = `${earlier}-0`
      f.node.held.add(first)
      await f.write(earlier)
      expect(f.sent(first)).toBe(1)
      actual.push(f.sent(await f.write(later)) ? 'x' : '.')
      await f.client.disconnect()
    }
    expect(actual.join(' ')).toBe(PASSES[earlier].trim())
  })

/** What must hold once everything written has its receipt. */
async function check(
  f: Awaited<ReturnType<typeof setup>>,
  written: string[],
  refused?: string
): Promise<void> {
  const { committed, wire } = f.node
  expect(await f.client.pending()).toEqual([])
  // Nothing lost, nothing done twice.
  for (const id of written)
    expect(committed.filter((c) => c === id)).toHaveLength(id === refused ? 0 : 1)
  // No resend loop: an outcome costs a few attempts, whatever else is queued.
  for (const id of new Set(wire.map((r) => r.operation_id))) expect(f.sent(id)).toBeLessThan(5)
  const kind = (id: string) => kindOf(wire.find((r) => r.operation_id === id)!.method)
  const at = (id: string) => committed.indexOf(id)
  written.forEach((later, i) => {
    if (later === refused) return
    for (const earlier of written.slice(0, i)) {
      if (earlier === refused) continue
      // The last thing the node did for the chat after a message from before a Stop is a Stop,
      // and nothing written after that Stop is caught by it.
      if (isStop(kind(later)) && isStart(kind(earlier))) {
        const next = committed.slice(at(earlier) + 1).find((id) => isStop(kind(id)))
        expect(next, `${earlier} runs after ${later}`).toBeDefined()
      }
      const stoppedAgain = written.slice(i + 1).some((id) => id !== refused && isStop(kind(id)))
      if (isStop(kind(earlier)) && isStart(kind(later)) && !stoppedAgain) {
        const stops = committed.filter((id) => isStop(kind(id)) && !written.slice(i).includes(id))
        for (const stop of stops) expect(at(stop)).toBeLessThan(at(later))
      }
      if (kind(earlier) === 'settings' && ['settings', 'answer'].includes(kind(later)))
        expect(at(earlier), `${later} came before ${earlier}`).toBeLessThan(at(later))
    }
  })
}
async function play(kinds: Kind[], which: number, outcome: Outcome, slow: boolean) {
  const f = await setup()
  const written: string[] = []
  if (slow) {
    f.node.held.add('save-0')
    written.push(await f.write('save'))
  }
  const ids = kinds.map((kind, i) => `${kind}-${i + written.length}`)
  f.node.held.add(ids[which]!)
  f.node.fates.set(ids[which]!, outcome)
  for (const kind of kinds) {
    if (!f.client.connected) f.client.connect().catch(() => {})
    await quiet()
    written.push(await f.write(kind))
  }
  f.node.release(ids[which])
  await quiet()
  await f.recover()
  await check(f, written, outcome === 'refused' ? ids[which] : undefined)
  await f.client.disconnect()
}
for (const outcome of OUTCOMES)
  it.each(KINDS.map((kind) => [kind]))(
    `keeps the rule for every pair with a %s that is ${outcome}`,
    async (kind) => {
      for (const other of KINDS)
        for (const slow of [false, true]) {
          await play([kind, other], 0, outcome, slow)
          await play([other, kind], 1, outcome, slow)
        }
    }
  )

const CHAINS: Kind[][] = [
  ['message', 'stop', 'stop'],
  ['message', 'interrupt', 'stop'],
  ['review', 'stop', 'stop'],
  ['review', 'interrupt', 'stop'],
  ['review', 'review', 'stop'],
  ['review', 'stop', 'message', 'stop'],
  ['message', 'stop', 'message'],
  ['review', 'stop', 'message'],
  ['settings', 'answer', 'stop'],
  ['settings', 'settings', 'answer'],
  ['settings', 'message', 'answer', 'stop', 'stop'],
  ['push', 'settings', 'answer', 'message'],
  ['push', 'save', 'message', 'stop', 'stop', 'message'],
]
for (const chain of CHAINS)
  it.each(OUTCOMES)(`keeps the rule for ${chain.join(', ')} when one is %s`, async (outcome) => {
    for (let which = 0; which < chain.length; which++)
      for (const slow of [false, true]) await play(chain, which, outcome, slow)
  })

it('sends the second of two reviews and still ends stopped when the first commits last', async () => {
  const f = await setup()
  f.node.held.add('save-0').add('review-1').add('review-2')
  const written = [
    await f.write('save'),
    await f.write('review'),
    await f.write('review'),
    await f.write('stop'),
  ]
  f.node.release('review-2')
  await quiet()
  f.node.release('review-1')
  await quiet()
  await f.recover()
  await check(f, written)
  await f.client.disconnect()
})

for (const kinds of [...KINDS.map((kind): Kind[] => [kind, 'stop']), ...CHAINS])
  it(`settles instead of sending forever while the node keeps failing: ${kinds.join(', ')}`, async () => {
    const f = await setup()
    await f.client.disconnect()
    for (const kind of kinds) await f.write(kind)
    f.node.failEverything(true)
    let settled = false
    const connecting = f.client.connect().then(
      () => (settled = true),
      () => (settled = true)
    )
    for (let i = 0; i < 10; i++) await quiet()
    const attempts = f.node.wire.length
    expect(settled).toBe(true)
    for (const { operation_id } of f.node.wire) expect(f.sent(operation_id)).toBeLessThan(4)
    await quiet()
    expect(f.node.wire).toHaveLength(attempts)
    await connecting
    f.node.failEverything(false)
    await f.recover()
    expect(await f.client.pending()).toEqual([])
    await f.client.disconnect()
  })

it('does not repeat an earlier Stop into another chat', async () => {
  const f = await setup()
  f.node.held.add('review-0')
  await f.write('review')
  await f.write('stop')
  const other = await f.write('message', 'elsewhere')
  f.node.release()
  await quiet()
  await f.recover()
  expect(f.sent(other)).toBe(1)
  expect(
    f.node.wire.filter((r) => r.method === 'session.stop').map((r) => r.params.session_id)
  ).toEqual(['s', 's'])
  await f.client.disconnect()
})

it('ends a flush without an operation while a push runs, but not before a save behind it', async () => {
  const f = await setup()
  f.node.held.add('push-0')
  await f.write('push')
  const queue = async (kind: Kind) => {
    const operation_id = `by-hand-${kind}`
    await f.store.transaction((s) => {
      s.outbox.push({ operation_id, method: METHOD[kind], params: params(kind, 's', 9) })
    })
    const state = { done: false }
    void f.client.flush().then(() => (state.done = true))
    await quiet()
    return state
  }
  const message = await queue('message')
  expect(message.done).toBe(true)
  expect(await f.client.operationResult('by-hand-message')).toBeTruthy()
  const save = await queue('save')
  expect(save.done).toBe(false)
  f.node.release()
  await quiet()
  expect(save.done).toBe(true)
  expect(await f.client.operationResult('by-hand-save')).toBeTruthy()
  await f.client.disconnect()
})

it('waits for a push where a host put its own flush in place, whatever that flush says', async () => {
  const f = await setup()
  const flush = f.client.flush.bind(f.client)
  f.client.flush = () => flush()
  const pushing = f.client.repository.git.push({ worktree_id: 'w', expected_head: 'a'.repeat(40) })
  let settled = false
  void pushing.catch(() => {}).then(() => (settled = true))
  // The world answers at once unless told otherwise, so hold it before it leaves.
  const [entry] = await f.client.pending()
  if (entry) f.node.held.add(entry.operation_id)
  await quiet()
  expect(settled).toBe(false)
  f.node.release()
  await quiet()
  expect(settled).toBe(true)
  expect(await f.client.pending()).toEqual([])
  await f.client.disconnect()
})
