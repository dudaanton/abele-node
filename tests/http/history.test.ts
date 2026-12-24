import { spawnSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { NodeCore } from '../../packages/node-core/src/index.js'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A project whose node can be started again, and a server that answers with what it received. */
async function setup() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'http-history-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  spawnSync('/usr/bin/git', ['init', '-q', '-b', 'main'], { cwd: repo })
  let release: (() => void) | undefined
  const server: Server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      const answer = () => res.end(`${req.method} received:${body}`)
      if (req.url === '/held') release = answer
      else answer()
    })
  })
  cleanups.push(() => new Promise((resolve) => server.close(resolve)))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  let core = new NodeCore(join(dir, 'state'))
  cleanups.push(() => core.close())
  const { token } = core.createToken('test')
  const request = (method: string, params: object) =>
    core.request(core.authority.authenticate(token), method, params, crypto.randomUUID()) as any
  const { project_id } = await request('project.register', { path: repo, trust: 'trusted' })
  const p = { project_id }
  const save = (id: string, from?: string) =>
    request('http.v1.request.save', {
      ...p,
      id,
      ...(from ? { from } : {}),
      request: {
        name: 'Ping',
        method: 'GET',
        url,
        params: [],
        headers: [],
        scripts: {},
        checks: [],
      },
    })
  const send = (over: object = {}) =>
    request('http.v1.send', { ...p, method: 'GET', url, headers: [], secrets: [], ...over })
  const opened = (send_id: string) => ({
    status: request('http.v1.send.status', { ...p, send_id }).outcome.response?.status,
    body: request('http.v1.body', { ...p, send_id }).text,
  })
  return {
    p,
    url,
    save,
    send,
    opened,
    request,
    get core() {
      return core
    },
    release: async () => {
      while (!release) await new Promise((resolve) => setTimeout(resolve, 5))
      release()
    },
    restart() {
      core.close()
      core = new NodeCore(join(dir, 'state'))
    },
  }
}

it('opens the sends of a request that was renamed and moved, after a restart', async () => {
  const s = await setup()
  s.save('Ping.http')
  s.send({ request_id: 'Ping.http' })
  await s.core.http.settled()
  s.save('Pong.http', 'Ping.http')
  s.save('Orders/Pong.http', 'Pong.http')
  // Another request takes the old name and has a history of its own.
  s.save('Ping.http')
  s.send({ request_id: 'Ping.http' })
  await s.core.http.settled()
  s.restart()
  for (const id of ['Orders/Pong.http', 'Ping.http']) {
    const { sends } = s.request('http.v1.history', { ...s.p, id })
    expect(sends).toHaveLength(1)
    expect(s.opened(sends[0].id)).toEqual({ status: 200, body: 'GET received:' })
  }
  expect(() => s.request('http.v1.send.status', { ...s.p, send_id: 's' + '0'.repeat(26) })).toThrow(
    'http_send_not_found'
  )
})

it('keeps a send that was under way in the history of the renamed request', async () => {
  const s = await setup()
  s.save('Ping.http')
  const { send_id } = s.send({ request_id: 'Ping.http', url: `${s.url}/held` })
  s.save('Pong.http', 'Ping.http')
  await s.release()
  await s.core.http.settled()
  s.restart()
  expect(
    s.request('http.v1.history', { ...s.p, id: 'Pong.http' }).sends.map((x: any) => x.id)
  ).toEqual([send_id])
  expect(s.opened(send_id)).toEqual({ status: 200, body: 'GET received:' })
})

it.each(['GET', 'HEAD', 'POST'])(
  'records of a %s with a body what the server received',
  async (method) => {
    const s = await setup()
    const { send_id } = s.send({ method, body: '{"query":"x"}' })
    await s.core.http.settled()
    const record = s.core.http.store(s.p.project_id).record(send_id)
    if (method === 'POST') {
      expect(record.request).toMatchObject({ method, body: '{"query":"x"}' })
      expect(record.request).not.toHaveProperty('note')
      expect(s.opened(send_id).body).toBe('POST received:{"query":"x"}')
    } else {
      expect(record.request).toMatchObject({
        method,
        note: `The body was not sent: a ${method} request goes without one.`,
      })
      expect(record.request).not.toHaveProperty('body')
      expect(s.opened(send_id).body).toBe(method === 'GET' ? 'GET received:' : '')
    }
  }
)
