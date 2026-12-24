import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { ChannelError } from '@abele/channel-protocol'
import { NodeCore } from '@abele/node-core'
import { serveChannel } from '../packages/channel-server/src/index.js'
import { RecordQueue } from '../packages/channel-client/src/index.js'
import { MemoryClientStore, NodeClient } from '../packages/node-client/src/index.js'
import {
  FrameCodec,
  LIMITS,
  type AuthenticatedChannel,
  type RecordTransport,
} from '../packages/channel-protocol/src/index.js'

// A device keeps a cursor for every chat and mailbox it ever followed, and a node takes 256
// subscriptions on a connection. The node here is the real channel server and journal.
const SERVER_LIMIT = 256
const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
})

type Sent = { method: string; params: { stream_id: string; after_seq?: number } }
async function setup() {
  const dir = mkdtempSync(resolve('.scratch/many-streams-'))
  const core = new NodeCore(resolve(dir, 'state'))
  cleanup.push(async () => {
    await core.resources.stop()
    core.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const actor = core.authority.authenticate(core.createToken('fixture').token)
  const store = new MemoryClientStore()
  let sent: Sent[] = []
  const connector = {
    connect: async (): Promise<AuthenticatedChannel> => {
      sent = []
      const up = new RecordQueue()
      const down = new RecordQueue()
      const end = async () => {
        up.end()
        down.end()
      }
      const served = serveChannel(
        { send: async (b) => down.push(b), receive: () => up, close: end },
        core,
        actor
      )
      cleanup.push(async () => {
        await end()
        await served
      })
      const frames = down[Symbol.asyncIterator]()
      up.push(FrameCodec.encode({ kind: 'hello', version: { major: 0, minor: 0 } }))
      const welcome = FrameCodec.decode((await frames.next()).value)
      if (welcome.kind !== 'welcome') throw new Error('welcome_expected')
      const transport: RecordTransport = {
        send: async (bytes) => {
          const frame = FrameCodec.decode(bytes)
          if (frame.kind === 'request') sent.push(frame as unknown as Sent)
          up.push(bytes)
        },
        receive: () => ({ [Symbol.asyncIterator]: () => frames }),
        close: end,
      }
      return { transport, authority: { installation_id: actor.installation_id }, welcome }
    },
  }
  const open = () => {
    const client = new NodeClient(
      { url: 'ws://127.0.0.1:7777/channel', profile: 'local-token-v1', token: 'a'.repeat(64) },
      store,
      connector
    )
    cleanup.push(() => client.disconnect())
    return client
  }
  const stream = (id: string) =>
    core.db.prepare('INSERT OR IGNORE INTO streams(stream_id) VALUES(?)').run(id)
  const append = (id: string, text: string) =>
    core.append(id, 'unknown.optional' as never, { kind: 'node' }, { text } as never)
  const save = (cursors: Record<string, number>) =>
    store.transaction((s) => {
      Object.assign(s.cursors, cursors)
    })
  const chats = async (count: number) => {
    const ids = Array.from({ length: count }, (_, i) => `chat-${i}`)
    ids.forEach(stream)
    await save(Object.fromEntries(ids.map((id) => [id, 0])))
    return ids
  }
  /** What the node follows for this connection, as its own rules leave it. */
  const followed = () => {
    const now = new Set<string>()
    for (const { method, params } of sent) {
      if (method === 'stream.subscribe') now.add(params.stream_id)
      if (method === 'stream.unsubscribe') now.delete(params.stream_id)
    }
    return now
  }
  const texts = async (client: NodeClient, id: string) =>
    (await client.history(id)).map((e) => (e.data as { text: string }).text)
  return { core, store, open, stream, append, save, chats, followed, texts, sent: () => sent }
}

it('connects with more saved streams than the node follows, and forgets none', async () => {
  const s = await setup()
  await s.save({ catalog: 0 })
  s.stream('delegation/old')
  await s.save({ 'delegation/old': 0 })
  const ids = await s.chats(300)
  const client = s.open()
  await client.connect()
  expect(client.connected).toBe(true)
  const followed = s.followed()
  expect(followed.size).toBe(SERVER_LIMIT)
  // The catalogue and a mailbox, though saved first, then the chats used last.
  expect(followed).toEqual(new Set(['catalog', 'delegation/old', ...ids.slice(-254)]))
  expect(await s.store.transaction((x) => Object.keys(x.cursors).length)).toBe(302)
})

it('catches up a chat it did not follow when it is opened: nothing skipped or shown twice', async () => {
  const s = await setup()
  const ids = await s.chats(300)
  const first = s.open()
  await first.connect()
  await first.subscribe('chat-0')
  s.append('chat-0', 'one')
  await vi.waitFor(async () => expect(await s.texts(first, 'chat-0')).toEqual(['one']))
  await first.disconnect()
  // Everything else is used after it, so the next start leaves it out.
  await s.store.transaction((x) => {
    for (const id of ids.slice(1)) {
      delete x.cursors[id]
      x.cursors[id] = 0
    }
  })
  s.append('chat-0', 'two')
  s.append('chat-0', 'three')
  const client = s.open()
  const shown: string[] = []
  client.onEvent((e) => shown.push((e.data as { text: string }).text))
  await client.connect()
  expect(s.followed().has('chat-0')).toBe(false)
  expect(await client.subscribe('chat-0')).toEqual({ head_seq: 3 })
  expect(s.sent().at(-1)?.params).toEqual({ stream_id: 'chat-0', after_seq: 1 })
  s.append('chat-0', 'four')
  await vi.waitFor(() => expect(shown).toContain('four'))
  expect(shown).toEqual(['two', 'three', 'four'])
  expect(await s.texts(client, 'chat-0')).toEqual(['one', 'two', 'three', 'four'])
  // Room was made by the chat used longest ago, whose own events wait on the node.
  expect(s.followed().size).toBe(SERVER_LIMIT)
  const left = s.sent().filter((r) => r.method === 'stream.unsubscribe')
  expect(left.map((r) => r.params.stream_id)).toEqual(['chat-44'])
  s.append('chat-44', 'later')
  await client.subscribe('chat-44')
  await vi.waitFor(async () => expect(await s.texts(client, 'chat-44')).toEqual(['later']))
})

it('opens more chats at once than the node follows, keeping the catalogue and the latest', async () => {
  const s = await setup()
  await s.save({ catalog: 0 })
  const client = s.open()
  await client.connect()
  const ids = Array.from({ length: 300 }, (_, i) => `chat-${i}`)
  ids.forEach(s.stream)
  // Below the node's own limit of requests in progress.
  for (let i = 0; i < ids.length; i += 50)
    await Promise.all(ids.slice(i, i + 50).map((id) => client.subscribe(id)))
  expect(s.followed()).toEqual(new Set(['catalog', ...ids.slice(-255)]))
})

it('follows after a reconnect what was opened, however long ago it was saved', async () => {
  const s = await setup()
  await s.chats(300)
  const client = s.open()
  await client.connect()
  await client.subscribe('chat-3')
  // A store that ignores the order of keys, as the order alone is no change to it.
  await s.store.transaction((x) => {
    x.cursors = Object.fromEntries(
      Object.entries(x.cursors).sort(
        ([a], [b]) => Number(a.replace(/\D/g, '')) - Number(b.replace(/\D/g, ''))
      )
    )
  })
  await client.connect()
  expect(s.followed().has('chat-3')).toBe(true)
  expect(s.followed().size).toBe(SERVER_LIMIT)
})

it('counts a chat with new events as used, across restarts', async () => {
  const s = await setup()
  await s.chats(256)
  const first = s.open()
  await first.connect()
  s.append('chat-0', 'new')
  await vi.waitFor(async () => expect(await s.texts(first, 'chat-0')).toEqual(['new']))
  await first.disconnect()
  s.stream('newer')
  await s.save({ newer: 0 })
  await s.open().connect()
  expect(s.followed().has('chat-0')).toBe(true)
  expect(s.followed().has('chat-1')).toBe(false)
})

it('connects past a saved stream the node no longer has or that ends before the cursor', async () => {
  const s = await setup()
  s.stream('restored')
  s.stream('chat')
  await s.save({ chat: 0, gone: 4, restored: 9 })
  s.append('chat', 'kept')
  const client = s.open()
  await client.connect()
  await vi.waitFor(async () => expect(await s.texts(client, 'chat')).toEqual(['kept']))
  expect(await s.store.transaction((x) => x.cursors)).toEqual({ gone: 4, restored: 9, chat: 1 })
  // Whoever opens such a chat is still told.
  await expect(client.subscribe('gone')).rejects.toThrow('not_found')
  await expect(client.subscribe('restored')).rejects.toThrow('resync_required')
})

it('still reports a saved stream it may no longer read', async () => {
  const s = await setup()
  s.stream('denied')
  await s.save({ denied: 0 })
  const check = s.core.authority.check.bind(s.core.authority)
  vi.spyOn(s.core.authority, 'check').mockImplementation((actor, action, resource) => {
    if (resource === 'denied') throw new ChannelError('unauthorized')
    return check(actor, action, resource)
  })
  const client = s.open()
  await expect(client.connect()).rejects.toThrow('unauthorized')
  expect(client.connected).toBe(true)
})

it('replays a very old cursor whole', async () => {
  const s = await setup()
  s.stream('long')
  for (let i = 0; i < 600; i++) s.append('long', String(i))
  await s.save({ long: 0 })
  const client = s.open()
  await client.connect()
  await vi.waitFor(async () => expect(await client.cursor('long')).toBe(600), { timeout: 15000 })
  expect(await s.texts(client, 'long')).toEqual(Array.from({ length: 600 }, (_, i) => String(i)))
  expect(LIMITS.page_events).toBeLessThan(600)
})

it('goes on following a chat when the one that took its place is refused', async () => {
  const s = await setup()
  await s.chats(SERVER_LIMIT)
  const client = s.open()
  await client.connect()
  await expect(client.subscribe('gone')).rejects.toThrow('not_found')
  s.append('chat-0', 'while away')
  await vi.waitFor(async () => expect(await s.texts(client, 'chat-0')).toEqual(['while away']))
  s.append('chat-0', 'live')
  await vi.waitFor(async () =>
    expect(await s.texts(client, 'chat-0')).toEqual(['while away', 'live'])
  )
})

it('takes back every chat whose place was refused, and only as many as there is room for', async () => {
  const s = await setup()
  await s.chats(SERVER_LIMIT)
  s.stream('new')
  const client = s.open()
  await client.connect()
  const opened = await Promise.allSettled(
    ['lost-1', 'new', 'lost-2', 'lost-3'].map((id) => client.subscribe(id))
  )
  expect(opened.map((r) => r.status)).toEqual(['rejected', 'fulfilled', 'rejected', 'rejected'])
  await vi.waitFor(() => {
    const now = s.followed()
    for (const id of ['lost-1', 'lost-2', 'lost-3']) now.delete(id)
    expect(now.size).toBe(SERVER_LIMIT)
    // Only the chat used longest ago gave its place up for good.
    expect(now.has('chat-0')).toBe(false)
    expect(now.has('new')).toBe(true)
  })
})
