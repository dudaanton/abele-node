import { afterEach, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

const mocks = vi.hoisted(() => ({
  identity: vi.fn(),
  descendants: vi.fn(),
  next: vi.fn(),
  fillLegacyFingerprints: vi.fn(),
  cleanup: vi.fn(),
  spawn: vi.fn(),
  createServer: vi.fn(),
}))
vi.mock('../packages/provider-claude/src/supervisor.js', () => ({
  identity: mocks.identity,
  systemProcessProbe: {},
  ProcessSupervisor: { cleanup: mocks.cleanup },
}))
vi.mock('../packages/provider-claude/src/snapshot.js', async (original) => ({
  ...(await original<typeof import('../packages/provider-claude/src/snapshot.js')>()),
  processSnapshots: { next: mocks.next },
  fillLegacyFingerprints: mocks.fillLegacyFingerprints,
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
  mocks.fillLegacyFingerprints.mockResolvedValue(undefined)
  mocks.next.mockImplementation(async () => ({
    identity: mocks.identity,
    descendants: mocks.descendants,
    groupMembers: () => [],
  }))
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

it('keeps streaming for a minute of unavailable inventory and refreshes on recovery', async () => {
  const f = await fixture()
  mocks.descendants.mockReturnValue([{ pid: 199, group: 199, fingerprint: 'previous tool' }])
  await vi.advanceTimersByTimeAsync(500)
  const before = inventories(f)
  expect(before.at(-1)).toEqual([100, 101, 199])
  mocks.descendants.mockImplementation(() => {
    throw new Error('process_inventory_unavailable')
  })
  await vi.advanceTimersByTimeAsync(60_000)
  f.child.stdout.write('still streaming')
  expect(mocks.cleanup).not.toHaveBeenCalled()
  expect(mocks.next.mock.calls.length).toBeLessThan(25)
  expect(inventories(f)).toEqual(before)
  expect(f.socket.write.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual(
    expect.objectContaining({
      kind: 'stdout',
      base64: Buffer.from('still streaming').toString('base64'),
    })
  )
  const tool = { pid: 200, group: 200, fingerprint: 'tool' }
  mocks.descendants.mockReturnValue([tool])
  await vi.advanceTimersByTimeAsync(4500)
  expect(inventories(f).at(-1)).toEqual([100, 101, 200])
})

it('announces a real child close immediately during an inventory outage', async () => {
  const f = await fixture()
  mocks.descendants.mockImplementation(() => {
    throw new Error('process_inventory_unavailable')
  })
  await vi.advanceTimersByTimeAsync(60_000)
  f.child.emit('close', 7, null)
  expect(
    f.socket.write.mock.calls.map(([line]) => JSON.parse(line)).filter((m) => m.kind === 'exit')
  ).toEqual([{ kind: 'exit', code: 7, signal: null, offset: 0 }])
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

it('forwards output while a snapshot is pending and ignores its result after close', async () => {
  const f = await fixture()
  let complete!: (value: unknown) => void
  mocks.next.mockReturnValue(new Promise((resolve) => (complete = resolve)))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(mocks.next).toHaveBeenCalledOnce()
  f.child.stdout.write('output before snapshot')
  expect(f.socket.write.mock.calls.map(([line]) => JSON.parse(line)).at(-1)).toMatchObject({
    kind: 'stdout',
    base64: Buffer.from('output before snapshot').toString('base64'),
  })
  f.child.emit('close', 0, null)
  complete({ identity: mocks.identity, descendants: mocks.descendants })
  await vi.advanceTimersByTimeAsync(4000)
  expect(inventories(f)).toEqual([])
})

it('passes the proven child identity to cleanup when stopped during an outage', async () => {
  const f = await fixture()
  mocks.next.mockRejectedValue(new Error('process_inventory_unavailable'))
  await vi.advanceTimersByTimeAsync(500)
  f.socket.emit('data', Buffer.from('{"kind":"stop"}\n'))
  await vi.advanceTimersByTimeAsync(0)
  expect(mocks.cleanup).toHaveBeenCalledWith(expect.any(Array), 500, expect.any(Object), {
    pid: 101,
    group: 100,
    fingerprint: 'fake-provider',
  })
})

it.each(['input', 'stdout', 'stderr'])(
  'samples actively for 60 seconds after any %s activity',
  async (source) => {
    const f = await fixture()
    await vi.advanceTimersByTimeAsync(500)
    const isActive = mocks.next.mock.calls[0]![0] as () => boolean
    expect(isActive()).toBe(false)
    if (source === 'input')
      f.socket.emit(
        'data',
        Buffer.from(JSON.stringify({ kind: 'write', line: 'plain input' }) + '\n')
      )
    else f.child[source as 'stdout' | 'stderr'].write('unsolicited output')
    await vi.advanceTimersByTimeAsync(59_999)
    expect(isActive()).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(isActive()).toBe(false)
  }
)

it('publishes fresh tool evidence while a legacy conversion is pending', async () => {
  const f = await fixture()
  mocks.fillLegacyFingerprints.mockReturnValue(new Promise(() => {}))
  const tool = { pid: 200, group: 200, fingerprint: 'utc:Thu Oct 8 13:00:00 2026' }
  mocks.descendants.mockReturnValue([tool])
  await vi.advanceTimersByTimeAsync(500)
  expect(inventories(f).at(-1)).toEqual([100, 101, 200])
  const another = { ...tool, pid: 201, group: 201 }
  mocks.descendants.mockReturnValue([tool, another])
  await vi.advanceTimersByTimeAsync(500)
  expect(inventories(f).at(-1)).toEqual([100, 101, 200, 201])
  expect(mocks.fillLegacyFingerprints).toHaveBeenCalledOnce()
  const records = f.socket.write.mock.calls.map(([line]) => JSON.parse(line)).at(-1).evidence
  expect(records.at(-1)).toMatchObject({ pid: another.pid, start: another.fingerprint })
})
