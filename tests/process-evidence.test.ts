import { it, expect, vi, afterEach } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  ProcessSupervisor,
  processSnapshots,
  recordProcess,
  recordedProcess,
  sameProcess,
  stillOwned,
  systemProcessProbe,
} from '@abele/provider-claude'
import { ProcessSupervisor as EarlierSupervisor } from './fixtures/supervisor-0.4.88.js'

const zones = ['Asia/Tokyo', 'America/St_Johns', 'UTC']
const before = { TZ: process.env.TZ, LC_ALL: process.env.LC_ALL }
const restore = () => {
  for (const [name, value] of Object.entries(before))
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
}
afterEach(() => {
  restore()
  vi.restoreAllMocks()
})
/** What releases before the versioned fingerprint recorded. */
const recorded = (pid: number, zone: string) => ({
  pid,
  group: Number(
    spawnSync('/bin/ps', ['-p', String(pid), '-o', 'pgid='], { encoding: 'utf8' }).stdout
  ),
  fingerprint: spawnSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8',
    env: { ...process.env, TZ: zone },
  }).stdout.trim(),
})

it('reads the same start for the same process in every time zone and language', () => {
  const seen = zones.flatMap((zone) =>
    ['C', 'ru_RU.UTF-8'].map((language) => {
      process.env.TZ = zone
      process.env.LC_ALL = language
      return systemProcessProbe.identity(process.pid)
    })
  )
  expect(new Set(seen.map((p) => p!.fingerprint)).size).toBe(1)
})

it('recognises a process recorded by an earlier release, and never guesses across zones', () => {
  process.env.TZ = 'Asia/Tokyo'
  const actual = systemProcessProbe.identity(process.pid)!
  const here = recorded(process.pid, 'Asia/Tokyo')
  expect(here.fingerprint).not.toBe(actual.fingerprint)
  expect(sameProcess(here, actual)).toBe('same')
  // The same moment written in another zone: neither ours to signal nor proof that it is gone.
  expect(sameProcess(recorded(process.pid, 'America/St_Johns'), actual)).toBe('unknown')
  expect(sameProcess({ ...here, fingerprint: 'Thu Oct  8 13:00:00 2015' }, actual)).toBe('replaced')
})

it('compares Linux starts by boot and ticks, so a stepped clock changes nothing', () => {
  const p = (fingerprint: string) => ({ pid: 9, group: 9, fingerprint })
  const start = p('utc:Thu Oct  8 13:00:00 2026 linux:boot-a:500')
  expect(sameProcess(start, p('utc:Thu Oct  8 13:07:41 2026 linux:boot-a:500'))).toBe('same')
  expect(sameProcess(start, p('utc:Thu Oct  8 13:00:00 2026 linux:boot-b:500'))).toBe('replaced')
  expect(sameProcess(start, p('utc:Thu Oct  8 13:00:00 2026 linux:boot-a:501'))).toBe('replaced')
})

it('cleans up a process recorded by an earlier release', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  })
  const exited = once(child, 'exit')
  try {
    await once(child, 'spawn')
    process.env.TZ = 'Asia/Tokyo'
    await ProcessSupervisor.cleanup([recorded(child.pid!, 'Asia/Tokyo')], 10)
    expect(systemProcessProbe.identity(child.pid!)).toBeUndefined()
  } finally {
    child.kill('SIGKILL')
    await exited
  }
})

it('keeps only what may still run, and a dead leader for as long as its group lives', () => {
  const p = (pid: number, group = 10, fingerprint = 'p' + pid) => ({ pid, group, fingerprint })
  const running = new Map([p(10), p(11), p(30, 20), p(41, 40, 'stranger')].map((x) => [x.pid, x]))
  const probe = {
    identity: (pid: number) => running.get(pid),
    groupMembers: (of: { group: number }) =>
      [...running.values()].filter((member) => member.group === of.group),
  }
  const short = Array.from({ length: 100 }, (_, i) => p(100 + i))
  expect(stillOwned([p(10), ...short, p(20, 20), p(41), p(50, 50)], [p(10), p(11)], probe)).toEqual(
    [p(10), p(20, 20), p(11)]
  )
})

it('records a start that release 0.4.88 reads the same, in every time zone and language', async () => {
  for (const zone of zones)
    for (const language of ['C', 'ru_RU.UTF-8']) {
      process.env.TZ = zone
      process.env.LC_ALL = language
      const snapshot = await processSnapshots.fresh()
      // This one, its parents and what else the user runs: starts of different days and months.
      for (const actual of snapshot.ownedBy(process.getuid!()).slice(0, 5)) {
        const record = recordProcess(actual)
        const earlier = spawnSync('/bin/ps', ['-p', String(actual.pid), '-o', 'lstart='], {
          encoding: 'utf8',
        }).stdout.trim()
        // Some end meanwhile.
        if (earlier) expect(record.fingerprint).toBe(earlier)
        expect(recordedProcess(JSON.parse(JSON.stringify(record)))).toEqual(actual)
      }
      expect(recordProcess(systemProcessProbe.identity(process.pid)!).fingerprint).toBe(
        recorded(process.pid, zone).fingerprint
      )
    }
})

it('lets release 0.4.88 end a process this one recorded', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  })
  const exited = once(child, 'exit')
  try {
    await once(child, 'spawn')
    const record = recordProcess(systemProcessProbe.identity(child.pid!)!)
    await EarlierSupervisor.cleanup([record], 10)
    expect(systemProcessProbe.identity(child.pid!)).toBeUndefined()
  } finally {
    child.kill('SIGKILL')
    await exited
  }
})

it('leaves records of earlier releases as they are', () => {
  const earlier = { pid: 9, group: 9, fingerprint: 'Thu Oct  8 13:00:00 2015' }
  expect(recordProcess(earlier)).toEqual(earlier)
  expect(recordedProcess(earlier)).toEqual(earlier)
})
