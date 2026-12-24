import { expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { LiveSession } from '@abele/provider-contract'
import { RpcPeer, type RpcMessage, type RpcOptions } from '../packages/provider-codex/src/rpc.js'
import { startCodexLiveSession } from '../packages/provider-codex/src/live.js'

vi.mock('../packages/provider-codex/src/thread.js', () => ({
  checkNativeBinding: () => {},
  openCodexThread: async () => ({
    thread_id: 'thread',
    model: 'fixture-small',
    params: {},
    inspect: async () => {},
  }),
}))

type Sent = { id: number; method: string; params: any }
/** The real session over a transport the test answers itself: no OS process, no timing. */
async function scenario(
  work: (s: {
    live: LiveSession
    methods: () => string[]
    sent: (method: string) => Promise<Sent>
    reply: (request: Sent, result?: unknown) => void
    refuse: (request: Sent) => void
    notify: (method: string, params?: Record<string, unknown>) => void
    ask: (msg: RpcMessage) => Promise<unknown>
    inputs: () => unknown[]
    of: (type: string) => any[]
  }) => Promise<void>
) {
  const dir = mkdtempSync(resolve('.scratch/codex-live-stop-'))
  const events: { type: string; data: any }[] = []
  const requests: Sent[] = []
  const taken = new Set<Sent>()
  let options!: RpcOptions
  // What the test calls on the peer; the real method is private to the product.
  const receiver = Object.create(RpcPeer.prototype) as { receive(msg: RpcMessage): void }
  const peer = Object.assign(receiver, {
    pending: new Map(),
    next: 0,
    timers: { setTimeout, clearTimeout },
    signal: new AbortController().signal,
    lost: new Promise(() => {}),
    options: { notification: (msg: RpcMessage) => options.notification?.(msg) },
    async write(msg: Sent) {
      if (msg.method === 'skills/list') receiver.receive({ id: msg.id, result: { data: [] } })
      else requests.push(msg)
    },
    close: async () => {},
  })
  const start = vi.spyOn(RpcPeer, 'start').mockImplementation(async (o) => {
    options = o
    return peer as unknown as RpcPeer
  })
  try {
    const live = await startCodexLiveSession(
      {
        executable: {} as any,
        paths: { home: dir, workspace: dir, sibling: dir, state: dir },
        context: {
          session_id: randomUUID(),
          run_id: randomUUID(),
          cwd: dir,
          settings: {
            model: 'default',
            effort: 'low',
            account: 'default',
            permission_mode: 'manual',
          },
          permission_ttl_ms: 1000,
        },
      },
      {
        event: (e) => events.push(e),
        processes: () => {},
        permission: async () => ({ choice: 'deny', delivered: () => true }),
      }
    )
    const of = (type: string) => events.filter((e) => e.type === type).map((e) => e.data)
    await work({
      live,
      of,
      methods: () => requests.map((r) => r.method),
      sent: (method) =>
        vi.waitFor(() => {
          const found = requests.find((r) => r.method === method && !taken.has(r))
          if (!found) throw new Error(`${method} was not sent`)
          taken.add(found)
          return found
        }),
      reply: (request, result = {}) => peer.receive({ id: request.id, result }),
      refuse: (request) => peer.receive({ id: request.id, error: { code: -32000 } }),
      notify: (method, params) =>
        peer.receive({ method, params: { threadId: 'thread', ...params } }),
      ask: (msg) => options.serverRequest!(msg, new AbortController().signal),
      inputs: () => of('live.turn.completed').map((d) => [d.input_ids, d.outcome]),
    })
  } finally {
    start.mockRestore()
    rmSync(dir, { recursive: true, force: true })
  }
}
const settled = () => new Promise((r) => setTimeout(r, 20))
const ended = (id: string, status: string) => ({ turn: { id, status } })

it('sends a message written after a stop that came before the turn had an id', async () => {
  await scenario(async (s) => {
    s.live.send({ input_id: 'first', content: 'first' })
    const first = await s.sent('turn/start')
    void s.live.interrupt()
    s.live.send({ input_id: 'after', content: 'after' })
    s.reply(first, { turn: { id: 'one' } })
    s.notify('turn/started', { turn: { id: 'one' } })
    await s.sent('turn/interrupt')
    await settled()
    // The stopped turn takes nothing more, and is asked to end once.
    expect(s.methods()).toEqual(['turn/start', 'turn/interrupt'])
    s.notify('turn/completed', ended('one', 'interrupted'))
    const second = await s.sent('turn/start')
    expect(second.params.input[0].text).toBe('after')
    s.reply(second, { turn: { id: 'two' } })
    s.notify('turn/started', { turn: { id: 'two' } })
    s.notify('turn/completed', ended('two', 'completed'))
    expect(s.inputs()).toEqual([
      [['first'], 'interrupted'],
      [['after'], 'success'],
    ])
    expect(s.of('live.input.unsent')).toEqual([])
  })
})

it('keeps what waits when a question, not the owner, ends the turn', async () => {
  await scenario(async (s) => {
    s.live.send({ input_id: 'first', content: 'first' })
    s.reply(await s.sent('turn/start'), { turn: { id: 'one' } })
    s.live.send({ input_id: 'compact', content: '/compact' })
    s.live.send({ input_id: 'behind', content: 'behind' })
    await settled()
    // A form the node cannot show: it is refused and the turn that asked it ends.
    const refused = expect(
      s.ask({
        id: 7,
        method: 'item/tool/requestUserInput',
        params: { threadId: 'thread', turnId: 'one', itemId: 'question', questions: [] },
      })
    ).rejects.toThrow('codex_interaction_cancelled')
    s.reply(await s.sent('turn/interrupt'))
    await refused
    s.notify('turn/completed', ended('one', 'interrupted'))
    s.reply(await s.sent('thread/compact/start'))
    s.notify('turn/started', { turn: { id: 'two' } })
    s.notify('turn/started', { turn: { id: 'two' } })
    s.notify('turn/completed', ended('two', 'completed'))
    s.reply(await s.sent('turn/start'), { turn: { id: 'three' } })
    s.notify('turn/started', { turn: { id: 'three' } })
    s.notify('turn/completed', ended('three', 'completed'))
    expect(s.inputs()).toEqual([
      [['first'], 'interrupted'],
      [['compact'], 'success'],
      [['behind'], 'success'],
    ])
    expect(s.of('live.input.unsent')).toEqual([])
  })
})

it.each(['interrupt', 'stop'] as const)(
  'reports what an owner %s kept from Codex as unsent, not as part of the turn',
  async (how) => {
    await scenario(async (s) => {
      s.live.send({ input_id: 'first', content: 'first' })
      s.reply(await s.sent('turn/start'), { turn: { id: 'one' } })
      s.live.send({ input_id: 'waiting', content: '/compact' })
      await settled()
      if (how === 'interrupt') void s.live.interrupt()
      else void s.live.stop('stopped_by_owner')
      expect(s.of('live.input.unsent')).toEqual([
        expect.objectContaining({ input_ids: ['waiting'] }),
      ])
      if (how === 'stop') return
      s.notify('turn/completed', ended('one', 'interrupted'))
      expect(s.inputs()).toEqual([[['first'], 'interrupted']])
    })
  }
)

it.each([true, false])(
  'lets Codex say whether a message on its way at the stop was taken (taken: %s)',
  async (taken) => {
    await scenario(async (s) => {
      s.live.send({ input_id: 'first', content: 'first' })
      s.reply(await s.sent('turn/start'), { turn: { id: 'one' } })
      s.live.send({ input_id: 'steered', content: 'steered' })
      const steer = await s.sent('turn/steer')
      void s.live.interrupt()
      expect(s.of('live.input.unsent')).toEqual([])
      if (taken) s.reply(steer)
      else s.refuse(steer)
      await settled()
      s.notify('turn/completed', ended('one', 'interrupted'))
      await settled()
      expect(s.inputs()).toEqual([[taken ? ['first', 'steered'] : ['first'], 'interrupted']])
      expect(s.of('live.input.unsent').map((d) => d.input_ids)).toEqual(taken ? [] : [['steered']])
      expect(s.methods().filter((m) => m === 'turn/start')).toHaveLength(1)
    })
  }
)
