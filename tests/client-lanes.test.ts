import { afterEach, expect, it, vi } from 'vitest'
import { MemoryClientStore, NodeClient } from '../packages/node-client/src/index.js'
import { RequestChannel } from '../packages/channel-client/src/index.js'
import {
  FrameCodec,
  LIMITS,
  type AuthenticatedChannel,
  type RecordFrame,
} from '../packages/channel-protocol/src/index.js'

// One slow or uncertain request must not hold up the owner's Stop, answers and messages, and
// nothing written before a Stop may reach the node after it.
afterEach(() => {
  vi.useRealTimers()
})
type Request = { method: string; params: any; operation_id?: string; request_id: string }
function node() {
  const wire: Request[] = []
  const queue: Uint8Array[] = []
  let wake: (() => void) | undefined
  let ended = false
  const channel: AuthenticatedChannel = {
    transport: {
      send: async (bytes) => {
        const frame = FrameCodec.decode(bytes)
        if (frame.kind === 'request') wire.push(frame as unknown as Request)
      },
      close: async () => {
        ended = true
        wake?.()
      },
      receive: async function* () {
        while (!ended) {
          while (queue.length) yield queue.shift()!
          await new Promise<void>((r) => (wake = r))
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
  const reply = (
    request: Request,
    body: { result?: unknown; error?: { code: string; details?: Record<string, unknown> } }
  ) => {
    queue.push(
      FrameCodec.encode({
        kind: 'response',
        request_id: request.request_id,
        ...(body.error
          ? {
              error: {
                code: body.error.code,
                message: body.error.code,
                details: body.error.details ?? {},
              },
            }
          : { result: body.result }),
      } as RecordFrame)
    )
    wake?.()
  }
  return {
    channel,
    wire,
    methods: () => wire.map((r) => r.method),
    /** Answers the last request with this method. */
    answer: (method: string, result: unknown = {}) =>
      reply(wire.filter((r) => r.method === method).at(-1)!, { result }),
    lose: (method: string) =>
      reply(wire.filter((r) => r.method === method).at(-1)!, {
        error: { code: 'outcome_unknown' },
      }),
    refuse: (method: string, code: string, details?: Record<string, unknown>) =>
      reply(wire.filter((r) => r.method === method).at(-1)!, { error: { code, details } }),
  }
}
const target = () => ({
  url: 'ws://127.0.0.1:7777/channel',
  profile: 'local-token-v1' as const,
  token: 'a'.repeat(64),
})
async function setup() {
  const store = new MemoryClientStore()
  await store.transaction((s) => {
    s.node_id = 'node'
  })
  const current = { node: node() }
  const client = new NodeClient(target(), store, {
    connect: async () => current.node.channel,
  })
  await client.connect()
  return { client, current, store }
}
const push = { worktree_id: 'w', expected_head: 'a'.repeat(40) }
const file = { workspace_id: 'w', path: 'a', expected_content_id: null, text: 'x' }
const review = {
  session_id: 's',
  observed_seq: 0,
  anchors: [
    {
      node_id: 'node',
      workspace_id: 'w',
      diff_id: 'd',
      path: 'a',
      side: 'new' as const,
      start_line: 1,
      end_line: 1,
      context_hash: 'a'.repeat(64),
      comment: 'look',
    },
  ],
}
const reached = (f: Awaited<ReturnType<typeof setup>>, ...methods: string[]) =>
  vi.waitFor(() => expect(f.current.node.methods()).toEqual(methods), { timeout: 2000 })
const PUSH = 'repository.v1.git.push'
const DELETE = 'repository.v1.worktree.delete'

it('preserves refusal details when a repository save receipt is read from the client store', async () => {
  const f = await setup()
  const method = 'repository.v1.write'
  const details = { reason: 'folder_identity_changed', worktree_id: 'w' }
  try {
    const saved = f.client.repository.write({
      worktree_id: 'w',
      path: 'a',
      expected_content_id: 'a'.repeat(64),
      text: 'x',
    })
    await reached(f, method)
    f.current.node.refuse(method, 'stale_resource', details)
    const { operation_id } = await saved
    await f.client.disconnect()
    const reopened = new NodeClient(target(), f.store)
    await expect(reopened.repository.mutationResult(operation_id)).rejects.toMatchObject({
      code: 'stale_resource',
      message: 'stale_resource',
      details,
    })
  } finally {
    await f.client.disconnect()
  }
})

it('sends Stop, an answer and a message while a push has not been answered', async () => {
  const f = await setup()
  const pushed = f.client.repository.git.push(push)
  await reached(f, PUSH)
  const stopped = f.client.stopSession('s')
  await reached(f, PUSH, 'session.stop')
  f.current.node.answer('session.stop', { session_id: 's', state: 'stopping' })
  expect(await stopped).toEqual({ session_id: 's', state: 'stopping' })
  const sent = f.client.send('s', 'next', 0)
  await reached(f, PUSH, 'session.stop', 'session.send')
  f.current.node.answer('session.send', { input_id: 'i1', accepted_seq: 1 })
  expect(await f.client.sendResult((await sent).operation_id)).toMatchObject({ input_id: 'i1' })
  // The push keeps its place and its one request until the node answers it.
  expect((await f.client.pending()).map((e) => e.method)).toEqual([PUSH])
  f.current.node.answer(PUSH, { state: 'failed', code: 'git_failed', message: 'm', output: '' })
  await pushed.catch(() => {})
  expect(await f.client.pending()).toEqual([])
  await f.client.disconnect()
})

it('sends controls past an entry whose reply was lost, and keeps that entry with its ID', async () => {
  const f = await setup()
  const created = f.client.createWorkspace('p')
  created.catch(() => {})
  await reached(f, 'workspace.create')
  f.current.node.lose('workspace.create')
  await expect(created).rejects.toThrow('outcome_unknown')
  const [kept] = await f.client.pending()
  for (const [method, run] of [
    ['session.interrupt', () => f.client.interrupt('s', 'r')],
    ['input.cancel', () => f.client.cancelInput('s', 'i')],
    ['delegation.cancel', () => f.client.cancelDelegation('d')],
  ] as const) {
    const done = run()
    done.catch(() => {})
    await vi.waitFor(() => expect(f.current.node.methods()).toContain(method))
    f.current.node.answer(method, {})
    await done.catch(() => {})
  }
  const pending = await f.client.pending()
  expect(pending).toEqual([kept])
  // Every retry repeated the same operation, never a new one.
  const ids = f.current.node.wire
    .filter((r) => r.method === 'workspace.create')
    .map((r) => r.operation_id)
  expect(new Set(ids)).toEqual(new Set([kept!.operation_id]))
  await f.client.disconnect()
})

it('puts messages of the stopped chat before the Stop and later ones after it', async () => {
  const f = await setup()
  f.client.createWorkspace('p').catch(() => {})
  await reached(f, 'workspace.create')
  // Both wait for the unanswered request; only the stopped chat's message has to go now.
  f.client.send('s', 'before', 0).catch(() => {})
  f.client.send('elsewhere', 'other', 0).catch(() => {})
  await vi.waitFor(async () => expect(await f.client.pending()).toHaveLength(3))
  const stopped = f.client.stopSession('s')
  await reached(f, 'workspace.create', 'session.send', 'session.stop')
  expect(f.current.node.wire[1]!.params.text).toBe('before')
  f.client.send('s', 'after', 0).catch(() => {})
  await vi.waitFor(async () => expect(await f.client.pending()).toHaveLength(5))
  f.current.node.answer('session.stop', {})
  await stopped
  f.current.node.answer('session.send', {})
  f.current.node.answer('workspace.create', {})
  await vi.waitFor(() => expect(f.current.node.wire).toHaveLength(4))
  f.current.node.answer('session.send', {})
  await vi.waitFor(() => expect(f.current.node.wire).toHaveLength(5))
  expect(f.current.node.wire.slice(3).map((r) => r.params.text)).toEqual(['other', 'after'])
  await f.client.disconnect()
})

it('keeps a message behind a Stop whose reply was lost', async () => {
  const f = await setup()
  const stopped = f.client.stopSession('s')
  stopped.catch(() => {})
  await reached(f, 'session.stop')
  f.current.node.lose('session.stop')
  await expect(stopped).rejects.toThrow('outcome_unknown')
  f.client.send('s', 'after', 0).catch(() => {})
  await reached(f, 'session.stop', 'session.stop')
  expect(f.current.node.wire[1]!.operation_id).toBe(f.current.node.wire[0]!.operation_id)
  f.current.node.answer('session.stop', {})
  await reached(f, 'session.stop', 'session.stop', 'session.send')
  await f.client.disconnect()
})

it('repeats a Stop after a review it may have overtaken, before anything written later', async () => {
  const f = await setup()
  void f.client.submitReview(review)
  await reached(f, 'review.submit')
  const stopped = f.client.stopSession('s')
  await reached(f, 'review.submit', 'session.stop')
  f.current.node.answer('session.stop', {})
  await stopped
  f.client.send('s', 'after', 0).catch(() => {})
  await new Promise((r) => setTimeout(r, 20))
  expect(f.current.node.methods()).toEqual(['review.submit', 'session.stop'])
  f.current.node.answer('review.submit', {})
  await reached(f, 'review.submit', 'session.stop', 'session.stop')
  const [, one, two] = f.current.node.wire
  expect(two!.operation_id).not.toBe(one!.operation_id)
  f.current.node.answer('session.stop', {})
  await reached(f, 'review.submit', 'session.stop', 'session.stop', 'session.send')
  await f.client.disconnect()
})

it.each([
  ['session.interrupt', 'stale_revision', (c: NodeClient) => c.interrupt('s', 'obsolete')],
  ['input.cancel', 'resource_busy', (c: NodeClient) => c.cancelInput('s', 'gone')],
] as const)('never turns a refused %s into a Stop after a review', async (method, code, run) => {
  const f = await setup()
  void f.client.submitReview(review)
  await reached(f, 'review.submit')
  const control = run(f.client)
  control.catch(() => {})
  await reached(f, 'review.submit', method)
  f.current.node.refuse(method, code)
  await expect(control).rejects.toThrow(code)
  f.client.send('s', 'after', 0).catch(() => {})
  f.current.node.answer('review.submit', { input_id: 'i1' })
  await reached(f, 'review.submit', method, 'session.send')
  f.current.node.answer('session.send', { input_id: 'i2' })
  await vi.waitFor(async () => expect(await f.client.pending()).toEqual([]))
  expect(f.current.node.methods()).not.toContain('session.stop')
  await f.client.disconnect()
})

it.each(['error', 'result'])(
  'does not repeat a Stop after a review the node refused with an %s',
  async (form) => {
    const f = await setup()
    const submitted = f.client.submitReview(review)
    await reached(f, 'review.submit')
    const stopped = f.client.stopSession('s')
    await reached(f, 'review.submit', 'session.stop')
    f.current.node.answer('session.stop', {})
    await stopped
    f.client.send('s', 'after', 0).catch(() => {})
    if (form === 'error') f.current.node.refuse('review.submit', 'owner_restart_required')
    else f.current.node.answer('review.submit', { code: 'target_changed', current_target: null })
    await submitted
    await reached(f, 'review.submit', 'session.stop', 'session.send')
    await f.client.disconnect()
  }
)

it('repeats a Stop whose reply was lost once a review was accepted, before later messages', async () => {
  const f = await setup()
  void f.client.submitReview(review)
  await reached(f, 'review.submit')
  f.client.stopSession('s').catch(() => {})
  await reached(f, 'review.submit', 'session.stop')
  await f.client.disconnect()
  f.client.send('s', 'after', 0).catch(() => {})
  await vi.waitFor(async () => expect(await f.client.pending()).toHaveLength(3))
  f.current.node = node()
  f.client.connect().catch(() => {})
  await reached(f, 'review.submit', 'session.stop')
  // The node answers the second Stop from its receipt: the review may have started after it.
  f.current.node.answer('review.submit', { input_id: 'i1' })
  await new Promise((r) => setTimeout(r, 20))
  f.current.node.answer('session.stop', {})
  await reached(f, 'review.submit', 'session.stop', 'session.stop')
  const [, one, two] = f.current.node.wire
  expect(two!.operation_id).not.toBe(one!.operation_id)
  f.current.node.answer('session.stop', {})
  await reached(f, 'review.submit', 'session.stop', 'session.stop', 'session.send')
  await f.client.disconnect()
})

it('repeats a Stop after a message that had to be sent again, and only if it was accepted', async () => {
  for (const accepted of [true, false]) {
    const f = await setup()
    f.client.send('s', 'before', 0).catch(() => {})
    await reached(f, 'session.send')
    const stopped = f.client.stopSession('s')
    await reached(f, 'session.send', 'session.stop')
    f.current.node.lose('session.send')
    f.current.node.answer('session.stop', {})
    await stopped
    f.client.flush().catch(() => {})
    await reached(f, 'session.send', 'session.stop', 'session.send')
    if (accepted) f.current.node.answer('session.send', { input_id: 'i1' })
    else f.current.node.refuse('session.send', 'resource_busy')
    if (accepted) {
      await reached(f, 'session.send', 'session.stop', 'session.send', 'session.stop')
      f.current.node.answer('session.stop', {})
    }
    await vi.waitFor(async () => expect(await f.client.pending()).toEqual([]))
    expect(f.current.node.wire).toHaveLength(accepted ? 4 : 3)
    await f.client.disconnect()
  }
})

it('sends one Stop when a review was accepted before it', async () => {
  const f = await setup()
  void f.client.submitReview(review)
  await reached(f, 'review.submit')
  const stopped = f.client.stopSession('s')
  await reached(f, 'review.submit', 'session.stop')
  f.current.node.answer('review.submit', { input_id: 'i1' })
  await vi.waitFor(async () => expect(await f.client.pending()).toHaveLength(1))
  f.current.node.answer('session.stop', {})
  await stopped
  expect(await f.client.pending()).toEqual([])
  expect(f.current.node.methods()).toEqual(['review.submit', 'session.stop'])
  await f.client.disconnect()
})

it('stops a delegated chat by either of its IDs without letting its message pass', async () => {
  const f = await setup()
  await f.store.transaction((s) => {
    s.results.create = { result: { delegation_id: 'd', session_id: 'child' } }
    s.outbox.push(
      { operation_id: 'slow', method: 'workspace.create', params: { project_id: 'p' } },
      {
        operation_id: 'more',
        method: 'delegation.send',
        params: { delegation_id: 'd', text: 'more', observed_seq: 0 },
      }
    )
  })
  f.client.stopSession('child').catch(() => {})
  await reached(f, 'workspace.create', 'delegation.send', 'session.stop')
  await f.client.disconnect()
})

it('keeps saves and git writes in the order they were made', async () => {
  const f = await setup()
  void f.client.writeFile(file)
  f.client.repository.git.push(push).catch(() => {})
  await reached(f, 'workspace.write')
  void f.client.writeFile({ ...file, path: 'b' })
  await new Promise((r) => setTimeout(r, 20))
  await reached(f, 'workspace.write')
  f.current.node.answer('workspace.write', {})
  await reached(f, 'workspace.write', PUSH)
  await new Promise((r) => setTimeout(r, 20))
  await reached(f, 'workspace.write', PUSH)
  f.current.node.answer(PUSH, {})
  await reached(f, 'workspace.write', PUSH, 'workspace.write')
  await f.client.disconnect()
})

it('connects while a push from before is still running, and sends it again with its ID', async () => {
  const f = await setup()
  f.client.repository.git.push(push).catch(() => {})
  await reached(f, PUSH)
  const before = f.current.node.wire[0]!.operation_id
  await f.client.disconnect()
  f.client.send('s', 'offline', 0).catch(() => {})
  await vi.waitFor(async () => expect(await f.client.pending()).toHaveLength(2))
  f.current.node = node()
  const connected = f.client.connect()
  await reached(f, PUSH, 'session.send')
  f.current.node.answer('session.send', {})
  await connected
  expect(f.current.node.wire[0]!.operation_id).toBe(before)
  await f.client.disconnect()
})

it('lets chats pass the deletion of a worktree, also when its reply was lost, but not saves', async () => {
  const f = await setup()
  const params = {
    worktree_id: 'w',
    expected_head: 'a'.repeat(40),
    expected_observation_id: 'o',
  }
  const deleted = f.client.nodePath.deleteWorktree(params)
  deleted.catch(() => {})
  await reached(f, DELETE)
  f.client.send('s', 'one', 0).catch(() => {})
  await reached(f, DELETE, 'session.send')
  f.current.node.answer('session.send', { input_id: 'i1' })
  f.current.node.lose(DELETE)
  await expect(deleted).rejects.toThrow('outcome_unknown')
  f.client.send('s', 'two', 0).catch(() => {})
  await vi.waitFor(() =>
    expect(f.current.node.wire.filter((r) => r.method === 'session.send')).toHaveLength(2)
  )
  void f.client.writeFile(file)
  await new Promise((r) => setTimeout(r, 20))
  expect(f.current.node.methods()).not.toContain('workspace.write')
  await f.client.disconnect()
})

it('waits for the deletion of a worktree longer than the node lets it run', async () => {
  vi.useFakeTimers()
  const { channel } = node()
  let settled = false
  new RequestChannel(channel).request(DELETE, {}).catch(() => (settled = true))
  // Waiting for its turn, ten minutes of git, stopping it and looking at what is left.
  await vi.advanceTimersByTimeAsync(10 * 60_000 + 35_000)
  expect(settled).toBe(false)
  await vi.advanceTimersByTimeAsync(2 * 60_000)
  expect(settled).toBe(true)
})

it('waits for a git write longer than the node lets it run, and not for other requests', async () => {
  vi.useFakeTimers()
  const { channel } = node()
  const requests = new RequestChannel(channel)
  const settled: string[] = []
  for (const method of [PUSH, 'repository.v1.git.info', 'session.list'])
    requests.request(method, {}).catch(() => settled.push(method))
  await vi.advanceTimersByTimeAsync(5 * 60_000)
  expect(settled.sort()).toEqual(['repository.v1.git.info', 'session.list'])
  await vi.advanceTimersByTimeAsync(2 * 60_000)
  expect(settled).toContain(PUSH)
})

/** Lets exactly this many promise steps pass, to try every point at which a connection can drop. */
const steps = async (count: number) => {
  for (let i = 0; i < count; i++) await Promise.resolve()
}
const DROPS = Array.from({ length: 60 }, (_, count) => count)

it('never calls a sent message settled when the connection drops, whatever the moment', async () => {
  for (const at of DROPS) {
    const f = await setup()
    const first = f.current.node
    const send = first.channel.transport.send
    first.channel.transport.send = (bytes) => {
      const written = send(bytes)
      const drop = () => void first.channel.transport.close('lost')
      if (at) void steps(at).then(drop)
      else drop()
      return written
    }
    await expect(f.client.send('s', 'once', 0), `dropped after ${at} steps`).rejects.toThrow(
      'outcome_unknown'
    )
    expect(first.methods()).toEqual(['session.send'])
    const operation_id = first.wire[0]!.operation_id
    expect(await f.client.pending()).toMatchObject([{ operation_id, method: 'session.send' }])
    // The next connection asks for the receipt of the same operation, and only once.
    f.current.node = node()
    const connected = f.client.connect()
    await reached(f, 'session.send')
    expect(f.current.node.wire[0]!.operation_id).toBe(operation_id)
    f.current.node.answer('session.send', { input_id: 'i1', accepted_seq: 1 })
    await connected
    expect(await f.client.pending()).toEqual([])
    expect(f.current.node.methods()).toEqual(['session.send'])
    await f.client.disconnect()
  }
})

it('tells the sender of a lost reply even when another flush starts before it looks', async () => {
  for (const at of DROPS) {
    const f = await setup()
    const sent = f.client.send('s', 'once', 0)
    const outcome = sent.then(
      () => 'settled',
      (error: Error) => error.message
    )
    await reached(f, 'session.send')
    await f.current.node.channel.transport.close('lost')
    await steps(at)
    await f.client.flush().catch(() => {})
    expect(await outcome, `flushed after ${at} steps`).toBe('outcome_unknown')
    expect(await f.client.pending()).toHaveLength(1)
  }
})
