import { afterEach, expect, it, vi } from 'vitest'
import { ProcessSnapshot, ProcessSnapshots } from '@abele/provider-claude'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})
const START = 'Thu Oct  8 13:00:00 2026'
const row = (pid: number, parent: number, group: number, state = 'S', start = START) =>
  `${pid} ${parent} ${group} 501 ${state} ${start}\n`
const p = (pid: number, group: number, start = START) => ({
  pid,
  group,
  fingerprint: `utc:${start}`,
})

/** The service over a `ps` that the test ends when it wants. */
function fixture() {
  vi.useFakeTimers()
  const open: ((error: Error | null, output: string) => void)[] = []
  let most = 0,
    started = 0
  const snapshots = new ProcessSnapshots((done) => {
    started++
    open.push(done)
    most = Math.max(most, open.length)
  }, 2000)
  return {
    snapshots,
    started: () => started,
    most: () => most,
    end: (error: Error | null = null, output = row(99999990, 1, 99999990)) =>
      open.shift()!(error, output),
    after: (ms: number) => vi.advanceTimersByTimeAsync(ms),
  }
}
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => 'taken',
    (error: Error) => error.message
  )

it('serves every session with one ps at the shared pace', async () => {
  const f = fixture()
  const sessions = Array.from({ length: 12 }, () => f.snapshots.next())
  expect(f.started()).toBe(1)
  // Asked while it runs: this one may have looked too early for them, so they get the next.
  const later = [f.snapshots.next(), f.snapshots.next()]
  f.end()
  expect(new Set(await Promise.all(sessions.slice(0, 1))).size).toBe(1)
  await f.after(1999)
  expect(f.started()).toBe(1)
  await f.after(1)
  expect(f.started()).toBe(2)
  f.end()
  const seen = await Promise.all([...sessions.slice(1), ...later])
  expect(new Set(seen).size).toBe(1)
  expect([f.started(), f.most()]).toEqual([2, 1])
})

it('takes a fresh look at once, but never beside the one that runs', async () => {
  const f = fixture()
  void f.snapshots.next()
  const watching = f.snapshots.next()
  const acting = f.snapshots.fresh()
  expect(f.started()).toBe(1)
  f.end()
  await f.after(0)
  expect(f.started()).toBe(2)
  f.end()
  expect(await acting).toBe(await watching)
  expect(f.most()).toBe(1)
})

it('slows down while ps fails and returns to its pace afterwards', async () => {
  const f = fixture()
  const starts: number[] = []
  const began = performance.now()
  for (let i = 0; i < 6; i++) {
    const looked = failure(f.snapshots.next())
    while (f.started() === starts.length) await f.after(100)
    starts.push(performance.now() - began)
    f.end(new Error('ps failed'))
    expect(await looked).toBe('process_inventory_unavailable')
  }
  const pauses = starts.slice(1).map((at, i) => Math.round((at - starts[i]!) / 1000))
  expect(pauses).toEqual([4, 8, 16, 30, 30])
  const recovered = f.snapshots.next()
  await f.after(30_000)
  f.end()
  await recovered
  void f.snapshots.next()
  await f.after(2000)
  expect(f.started()).toBe(8)
})

it('answers in time when ps hangs, and starts nothing beside it until it is gone', async () => {
  const f = fixture()
  const first = failure(f.snapshots.fresh())
  await f.after(2250)
  expect(await first).toBe('process_inventory_unavailable')
  const second = failure(f.snapshots.fresh())
  await f.after(1000)
  expect(await second).toBe('process_inventory_unavailable')
  expect(f.started()).toBe(1)
  f.end(new Error('killed'))
  const third = f.snapshots.fresh()
  await f.after(1000)
  expect(f.started()).toBe(2)
  f.end()
  expect(await third).toBeInstanceOf(ProcessSnapshot)
})

it('answers like the system probe: zombies run nothing, absence needs the kernel, groups are fenced', () => {
  const leader = p(99999990, 99999990)
  const snapshot = new ProcessSnapshot(
    row(99999990, 1, 99999990, 'Z') +
      row(99999991, 99999990, 99999990) +
      row(99999992, 99999991, 99999992, '?E') +
      row(99999993, 1, 99999993, 'Q')
  )
  expect(snapshot.identity(99999990)).toBeUndefined()
  expect(snapshot.identity(99999992)).toEqual(p(99999992, 99999992))
  expect(() => snapshot.identity(99999993)).toThrow('process_probe_unavailable')
  expect(snapshot.descendants(99999990)).toEqual([p(99999991, 99999990), p(99999992, 99999992)])
  expect(snapshot.groupMembers(leader)).toEqual([p(99999991, 99999990)])
  expect(() =>
    snapshot.groupMembers({ ...leader, fingerprint: 'utc:Thu Oct  8 13:00:01 2026' })
  ).toThrow('process_identity_changed')
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('gone'), { code: 'ESRCH' })
  })
  expect(snapshot.identity(99999999)).toBeUndefined()
  kill.mockImplementation(() => true)
  expect(() => snapshot.identity(99999999)).toThrow('process_probe_unavailable')
  for (const output of ['', 'ps: illegal option\n'])
    expect(() => new ProcessSnapshot(output)).toThrow('process_inventory_unavailable')
})

it('calls a group ended only when it is seen to hold zombies and nothing else', () => {
  const snapshot = new ProcessSnapshot(
    row(99999980, 1, 99999970, 'Z') +
      row(99999981, 1, 99999970, 'Z+') +
      row(99999982, 1, 99999971, 'Z') +
      row(99999983, 1, 99999971)
  )
  expect(snapshot.onlyZombies(99999970)).toBe(true)
  expect(snapshot.onlyZombies(99999971)).toBe(false)
  // Nothing listed is no proof: the system may hide the processes of another user.
  expect(snapshot.onlyZombies(99999972)).toBe(false)
})

it('does not list its own ps, which would keep the group of its starter alive', async () => {
  // A worker ends its own process group and must then find it empty.
  const seen = await new ProcessSnapshots().fresh()
  expect(seen.descendants(process.pid).map((found) => found.pid)).toEqual([process.pid])
})

it('shares a half-second cadence while any waiting session is active', async () => {
  const f = fixture()
  const first = f.snapshots.next()
  f.end()
  await first
  let busy = false
  const idle = f.snapshots.next()
  const active = f.snapshots.next(() => busy)
  await f.after(250)
  busy = true
  await f.after(250)
  expect(f.started()).toBe(2)
  f.end()
  expect(await active).toBe(await idle)
  expect(f.most()).toBe(1)
})

it('backs off active failures from 500 ms and resets on recovery', async () => {
  const f = fixture()
  let request = f.snapshots.next(() => true)
  for (const [index, delay] of [500, 1000, 2000, 4000, 4000].entries()) {
    const failed = failure(request)
    expect(f.started()).toBe(index + 1)
    f.end(new Error('ps failed'))
    expect(await failed).toBe('process_inventory_unavailable')
    request = f.snapshots.next(() => true)
    await f.after(delay - 1)
    expect(f.started()).toBe(index + 1)
    await f.after(1)
    expect(f.started()).toBe(index + 2)
  }
  f.end()
  await request
  const failed = failure(f.snapshots.next(() => true))
  await f.after(500)
  f.end(new Error('ps failed'))
  await failed
  const recovered = f.snapshots.next(() => true)
  await f.after(500)
  expect(f.started()).toBe(8)
  f.end()
  await recovered
})
