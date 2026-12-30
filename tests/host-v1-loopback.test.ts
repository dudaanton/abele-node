import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { WebSocketServer } from 'ws'
import { NodeCore } from '@abele/node-core'
import { NodeClient, MemoryClientStore } from '@abele/node-client'
import { FrameCodec, type RecordTransport } from '@abele/channel-protocol'
import { RecordQueue } from '@abele/channel-client'
import { serveChannel } from '@abele/channel-server'

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function loopback() {
  const cwd = mkdtempSync(resolve('.scratch/host-loopback-'))
  cleanup.push(() => rmSync(cwd, { force: true, recursive: true }))
  const core = new NodeCore(join(cwd, 'state'))
  cleanup.push(async () => {
    await core.host.runs.stop()
    core.close()
  })
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  const connections = new Set<Promise<void>>()
  let dropNextResponse = false
  cleanup.push(async () => {
    for (const peer of server.clients) peer.terminate()
    await Promise.allSettled(connections)
    await new Promise<void>((done) => server.close(() => done()))
  })
  server.on('connection', (socket) => {
    const queue = new RecordQueue()
    socket.on('message', (data) => queue.push(Buffer.from(data as Buffer)))
    socket.on('close', () => queue.end())
    const transport: RecordTransport = {
      receive: () => queue,
      close: async () => {
        socket.close()
      },
      send: async (bytes) => {
        if (dropNextResponse && FrameCodec.decode(bytes).kind === 'response') {
          dropNextResponse = false
          socket.close()
          return
        }
        await new Promise<void>((done, fail) =>
          socket.send(bytes, (error) => (error ? fail(error) : done()))
        )
      },
    }
    const task = serveChannel(transport, core)
    connections.add(task)
    void task.then(
      () => connections.delete(task),
      () => connections.delete(task)
    )
  })
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected an ephemeral TCP port')
  const connect = async () => {
    const client = new NodeClient(
      {
        url: 'ws://127.0.0.1:' + address.port + '/channel',
        token: core.createToken('loopback fixture').token,
        profile: 'local-token-v1',
      },
      new MemoryClientStore()
    )
    cleanup.push(() => client.disconnect())
    await client.connect()
    return client
  }
  return {
    core,
    cwd,
    connect,
    dropReply: () => {
      dropNextResponse = true
    },
  }
}

it.skipIf(process.platform === 'win32')(
  'recovers a dropped edit reply from a different owner over authenticated loopback',
  async () => {
    const f = await loopback()
    const client = await f.connect()
    expect(client.hostDescription).toMatchObject({ os: process.platform })
    const rpc = vi.spyOn(f.core, 'request')
    const git = vi.spyOn(f.core.resources.repositoryGit.owner, 'run')
    const path = join(f.cwd, 'text')
    writeFileSync(path, 'before\n')
    const op_id = randomUUID()
    const chat_id = 'loopback-chat'
    f.dropReply()
    await expect(
      client.host.edit({ cwd: f.cwd, chat_id, op_id, path, old_text: 'before', new_text: 'after' })
    ).rejects.toMatchObject({ code: expect.stringMatching(/disconnected|outcome_unknown/) })
    const other = await f.connect()
    expect(await other.host.result({ chat_id, op_id })).toMatchObject({
      state: 'done',
      value: { path },
    })
    expect(readFileSync(path, 'utf8')).toBe('after\n')
    expect(
      rpc.mock.calls.map((call) => call[1]).filter((method) => method.startsWith('host.'))
    ).toEqual(['host.v1.edit', 'host.v1.result'])
    expect(git).not.toHaveBeenCalled()
  }
)

it.skipIf(process.platform === 'win32' || process.env.ABELE_HOST_BENCHMARK !== '1')(
  'measures connected edit and true latency on loopback',
  async () => {
    const f = await loopback()
    const client = await f.connect()
    const path = join(f.cwd, 'text')
    writeFileSync(path, 'a\n')
    let value = 'a'
    const edit = async () => {
      const replacement = value === 'a' ? 'b' : 'a'
      await client.host.edit({
        cwd: f.cwd,
        chat_id: 'bench',
        op_id: randomUUID(),
        path,
        old_text: value,
        new_text: replacement,
      })
      value = replacement
    }
    const run = async () => {
      const result = await client.host.run({
        cwd: f.cwd,
        chat_id: 'bench',
        op_id: randomUUID(),
        command: 'true',
      })
      if (result.exit_code !== 0) throw new Error('true failed')
    }
    const exec = promisify(execFile)
    const shell = client.hostDescription!.shell
    const timings = async (action: () => Promise<unknown>) => {
      for (let n = 0; n < 5; n++) await action()
      const all = []
      for (let n = 0; n < 50; n++) {
        const start = performance.now()
        await action()
        all.push(performance.now() - start)
      }
      return all.sort((a, b) => a - b)[47]!.toFixed(2)
    }
    console.info('Host loopback p95 in ms', {
      edit: await timings(edit),
      true: await timings(run),
      shellStart: await timings(() => exec(shell, ['-c', 'true'])),
    })
  },
  60000
)
