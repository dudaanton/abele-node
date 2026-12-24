import { afterEach, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

const mocks = vi.hoisted(() => ({
  identity: vi.fn(),
  descendants: vi.fn(),
  cleanup: vi.fn(),
  spawn: vi.fn(),
  createServer: vi.fn(),
}))
vi.mock('../packages/provider-claude/src/supervisor.js', () => ({
  identity: mocks.identity,
  descendants: mocks.descendants,
  ProcessSupervisor: { cleanup: mocks.cleanup },
}))
vi.mock('../packages/provider-claude/src/ipc.js', () => ({
  HOST_PROTOCOL: 1,
  cleanupRunIpc: vi.fn(),
}))
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }))
vi.mock('node:net', () => ({ createServer: mocks.createServer }))
vi.mock('node:fs', () => ({ chmodSync: vi.fn() }))

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

async function fixture() {
  vi.resetModules()
  vi.useFakeTimers()
  const self = { pid: 100, group: 100, fingerprint: 'host' }
  const provider = { pid: 101, group: 100, fingerprint: 'fake-provider' }
  mocks.identity.mockImplementation((pid) => (pid === 100 ? self : provider))
  mocks.descendants.mockReturnValue([provider])
  const child = Object.assign(new EventEmitter(), {
    pid: 101,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  })
  mocks.spawn.mockReturnValue(child)
  mocks.cleanup.mockImplementation(async () => {
    child.emit('close', null, 'SIGTERM')
  })
  const socket = Object.assign(new EventEmitter(), {
    destroyed: false,
    write: vi.fn(),
    destroy: vi.fn(),
  })
  type FakeSocket = typeof socket
  let accept!: (socket: FakeSocket) => void
  mocks.createServer.mockImplementation((callback) => {
    accept = callback
    return Object.assign(new EventEmitter(), {
      listen: (_path: string, ready: () => void) => ready(),
    })
  })
  const stdin = Object.assign(new EventEmitter(), { setEncoding: vi.fn() })
  const exit = vi.fn()
  const fakeProcess = Object.create(process)
  Object.defineProperties(fakeProcess, {
    pid: { value: 100 },
    stdin: { value: stdin },
    stdout: { value: new PassThrough() },
    on: { value: vi.fn() },
    exit: { value: exit },
  })
  vi.stubGlobal('process', fakeProcess)
  await import('../packages/provider-claude/src/session-host.js')
  stdin.emit(
    'data',
    JSON.stringify({
      executable: 'fake',
      cwd: '.',
      args: [],
      socket: 'socket',
      token: 'token',
      ipc: 'ipc',
      detachedMs: 600_000,
      bufferBytes: 1024 * 1024,
    })
  )
  stdin.emit('end')
  child.emit('spawn')
  accept(socket)
  socket.emit(
    'data',
    Buffer.from(JSON.stringify({ kind: 'attach', version: 1, token: 'token', offset: 0 }) + '\n')
  )
  return { child, socket, exit, accept: () => accept(socket) }
}

it.each(['process_probe_unavailable', 'process_inventory_unavailable'])(
  'keeps an idle fake provider alive through %s and accepts its next input',
  async (reason) => {
    const f = await fixture()
    mocks.descendants.mockImplementationOnce(() => {
      throw new Error(reason)
    })
    await vi.advanceTimersByTimeAsync(500)
    expect(mocks.cleanup).not.toHaveBeenCalled()
    let input = ''
    f.child.stdin.on('data', (data) => {
      input += data
    })
    f.socket.emit('data', Buffer.from(JSON.stringify({ kind: 'write', line: 'next input' }) + '\n'))
    await vi.advanceTimersByTimeAsync(500)
    expect(input).toBe('next input\n')
    expect(mocks.cleanup).not.toHaveBeenCalled()
    expect(f.exit).not.toHaveBeenCalled()
  }
)

it('reports the inventory failure and child signal when probes remain unavailable', async () => {
  const f = await fixture()
  mocks.descendants.mockImplementation(() => {
    throw new Error('process_inventory_unavailable')
  })
  await vi.advanceTimersByTimeAsync(4000)
  expect(mocks.cleanup).toHaveBeenCalled()
  const messages = f.socket.write.mock.calls.map(([line]) => JSON.parse(line))
  expect(messages.find((m) => m.kind === 'exit')).toMatchObject({
    reason: 'process_inventory_unavailable',
    code: null,
    signal: 'SIGTERM',
  })
})

it('stops immediately on a changed process identity', async () => {
  const f = await fixture()
  mocks.identity.mockReturnValue({ pid: 101, group: 100, fingerprint: 'reused-pid' })
  await vi.advanceTimersByTimeAsync(500)
  expect(mocks.cleanup).toHaveBeenCalled()
  const messages = f.socket.write.mock.calls.map(([line]) => JSON.parse(line))
  expect(messages.find((m) => m.kind === 'exit')).toMatchObject({
    reason: 'process_identity_changed',
    signal: 'SIGTERM',
  })
})

const inventories = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.socket.write.mock.calls
    .map(([line]) => JSON.parse(line))
    .filter((m) => m.kind === 'inventory')
    .map((m) => m.evidence.map((p: { pid: number }) => p.pid))

it('drops tools that ended and says nothing while nothing changes', async () => {
  const f = await fixture()
  const known = new Map<number, { pid: number; group: number; fingerprint: string }>(
    [100, 101].map((pid) => [pid, { pid, group: 100, fingerprint: 'p' + pid }])
  )
  // The host itself and the provider were recorded by the fixture's own names.
  known.get(100)!.fingerprint = 'host'
  known.get(101)!.fingerprint = 'fake-provider'
  mocks.identity.mockImplementation((pid) => known.get(pid))
  mocks.descendants.mockImplementation(() => [...known.values()].filter((p) => p.pid !== 100))
  for (let pid = 200; pid < 300; pid++) {
    known.set(pid, { pid, group: 100, fingerprint: 'tool' })
    await vi.advanceTimersByTimeAsync(500)
    known.delete(pid)
  }
  await vi.advanceTimersByTimeAsync(500)
  expect(inventories(f).at(-1)).toEqual([100, 101])
  const sent = inventories(f).length
  await vi.advanceTimersByTimeAsync(60_000)
  expect(inventories(f)).toHaveLength(sent)
  expect(f.exit).not.toHaveBeenCalled()
})

it('asks again with the exact text when a question was cut inside a character', async () => {
  const f = await fixture()
  const question = JSON.stringify({
    type: 'control_request',
    request_id: 'ask',
    request: { subtype: 'can_use_tool', tool_name: 'Write', input: { content: 'Привет, мир' } },
  })
  const bytes = Buffer.from(question + '\n')
  const inside = bytes.indexOf(Buffer.from('в')) + 1
  f.child.stdout.emit('data', bytes.subarray(0, inside))
  f.child.stdout.emit('data', bytes.subarray(inside))
  f.socket.removeAllListeners()
  f.accept()
  f.socket.emit(
    'data',
    Buffer.from(JSON.stringify({ kind: 'attach', version: 1, token: 'token', offset: 0 }) + '\n')
  )
  const attached = f.socket.write.mock.calls
    .map(([line]) => JSON.parse(line))
    .filter((m) => m.kind === 'attached')
  expect(attached.at(-1).pending).toEqual([question])
})
