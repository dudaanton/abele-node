import { execFile, spawnSync } from 'node:child_process'
import { expect, it, vi } from 'vitest'
import { plainFingerprint, recordProcess } from '../packages/provider-claude/src/evidence.js'
import {
  cachedProcessRecords,
  fillLegacyFingerprints,
  ProcessSnapshot,
} from '../packages/provider-claude/src/snapshot.js'

vi.mock('node:child_process', () => ({ execFile: vi.fn(), spawnSync: vi.fn() }))

it('preserves verified localized text and retries a missing birth conversion', async () => {
  const start = 'Tue Dec 29 01:45:00 2026'
  const localized = 'mar. déc. 29 01:45:00 2026'
  const known = { pid: 99001, group: 99001, fingerprint: 'utc:' + start }
  const missing = { ...known, pid: 99002, group: 99002 }
  vi.mocked(spawnSync).mockImplementation(
    (_file, _args, options) =>
      ({
        status: 0,
        stdout: '99001 S ' + ('env' in (options ?? {}) ? start : localized),
      }) as never
  )
  expect(recordProcess(known).fingerprint).toBe(localized)
  vi.mocked(execFile).mockImplementation((...args: any[]) => {
    queueMicrotask(() => args.at(-1)(new Error('ps unavailable'), ''))
    return { pid: 99099 } as never
  })
  expect(cachedProcessRecords([known])[0]?.fingerprint).toBe(localized)
  const dead = { ...known, pid: 99004, group: 99004 }
  await fillLegacyFingerprints([known, missing, dead], (pid) => pid !== dead.pid)
  expect(cachedProcessRecords([known, missing, dead]).map((p) => p.fingerprint)).toEqual([
    localized,
    plainFingerprint(missing),
    plainFingerprint(dead),
  ])
  vi.mocked(execFile).mockImplementation((...args: any[]) => {
    const output = args[2].env
      ? '99002 S ' + start + '\n99004 Z ' + start
      : '99002 ' + localized + '\n99004 ' + localized
    queueMicrotask(() => args.at(-1)(null, output))
    return { pid: 99099 } as never
  })
  await fillLegacyFingerprints([known, missing, dead])
  expect(cachedProcessRecords([known, missing, dead]).map((p) => p.fingerprint)).toEqual([
    localized,
    localized,
    plainFingerprint(dead),
  ])
})

it('requires a successful legacy lookup before admitting a process claim', async () => {
  const pid = 99003
  const start = 'Tue Dec 29 01:45:00 2026'
  const view = new ProcessSnapshot(pid + ' 1 ' + pid + ' 1 S ' + start)
  const claim = { pid, group: pid, fingerprint: start }
  vi.mocked(execFile).mockImplementation((...args: any[]) => {
    queueMicrotask(() => args.at(-1)(new Error('ps unavailable'), ''))
    return { pid: 99099 } as never
  })
  await expect(view.recognise([claim], true)).rejects.toThrow('process_inventory_unavailable')
  vi.mocked(execFile).mockImplementation((...args: any[]) => {
    queueMicrotask(() => args.at(-1)(null, pid + ' ' + start))
    return { pid: 99099 } as never
  })
  await view.recognise([claim], true)
  expect(view.compare(claim, view.identity(pid)!)).toBe('same')
})
