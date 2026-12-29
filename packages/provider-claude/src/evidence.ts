// One reading and one comparison of a process start for every provider. A PID alone proves
// nothing; the start time does, but only when the same process always reads the same way.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { uptime } from 'node:os'
import type { ProcessIdentity, ProcessProbe } from '@abele/provider-contract'

/** `ps` prints start times in the zone and language of its environment: pin both. */
export const PS_ENVIRONMENT = { LC_ALL: 'C', TZ: 'UTC0' }
export const PREFIX = 'utc:'
let bootId: string | undefined
const currentBoot = () =>
  (bootId ??= readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim())
/** Linux derives `lstart` from the wall clock, which can be stepped; boot and ticks cannot. */
function kernelStart(pid: number): string {
  if (process.platform !== 'linux') return ''
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
    return ticks && /^\d+$/.test(ticks) ? ` linux:${currentBoot()}:${ticks}` : ''
  } catch {
    return ''
  }
}
/** The recorded form of a start time printed by `ps` under PS_ENVIRONMENT. */
export const startFingerprint = (pid: number, lstart: string) =>
  PREFIX + lstart.trim() + kernelStart(pid)

/** `inherited` reads as releases before the versioned fingerprint did, only to compare. */
export function processState(
  pid: number,
  inherited = false
): { identity: ProcessIdentity; zombie: boolean } | undefined {
  if (!Number.isSafeInteger(pid) || pid < 2) throw new Error('process_probe_unavailable')
  const r = spawnSync(
    '/bin/ps',
    ['-p', String(pid), '-o', 'pgid=', '-o', 'stat=', '-o', 'lstart='],
    {
      encoding: 'utf8',
      timeout: 2000,
      maxBuffer: 65536,
      ...(inherited ? {} : { env: PS_ENVIRONMENT }),
    }
  )
  if (r.error || r.signal) throw new Error('process_probe_unavailable')
  // macOS prints `?E` for a process that is exiting; it still exists until reaped.
  const match = r.stdout?.trim().match(/^(\d+)\s+([RSDTtZXIWU?]\S*)\s+(.+)$/)
  if (r.status === 0 && match)
    return {
      identity: {
        pid,
        group: Number(match[1]),
        fingerprint: inherited ? match[3]! : startFingerprint(pid, match[3]!),
      },
      zombie: match[2]!.startsWith('Z'),
    }
  // Darwin can exit 0 with no row when a process disappears during ps.
  // Empty output alone is ambiguous: only kernel ESRCH confirms absence.
  if ((r.status === 0 || r.status === 1) && !r.stdout?.trim()) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
    }
  }
  throw new Error('process_probe_unavailable')
}

/** Can an unversioned start, printed in an unknown zone and language, be this one? Zones differ
 * by whole quarters of an hour, so the minutes and seconds within a quarter must agree. */
function couldBe(recorded: string, actual: string) {
  const second = (text: string) => {
    const m = /\d{1,2}:(\d{2}):(\d{2})/.exec(text)
    return m ? (Number(m[1]) * 60 + Number(m[2])) % 900 : undefined
  }
  const a = second(recorded),
    b = second(actual)
  if (a === undefined || b === undefined) return true
  const apart = Math.abs(a - b)
  if (Math.min(apart, 900 - apart) > 2) return false
  const days = Math.abs(Date.parse(recorded + ' UTC') - Date.parse(actual + ' UTC')) / 86_400_000
  return !(days > 1)
}
type InheritedStart = (pid: number) => string | undefined
/** Is the process observed at this PID the recorded one? `unknown` is neither: it is not
 * signalled, and it is not proof that the recorded process is gone. `inheritedStart` reads a
 * process as releases before the versioned fingerprint did; the default starts a `ps`. */
export function sameProcess(
  recorded: ProcessIdentity,
  actual: ProcessIdentity,
  inheritedStart: InheritedStart = (pid) => processState(pid, true)?.identity.fingerprint
): 'same' | 'replaced' | 'unknown' {
  if (recorded.fingerprint === actual.fingerprint) return 'same'
  const versioned = [recorded, actual].filter((p) => p.fingerprint.startsWith(PREFIX))
  if (versioned.length === 2) {
    const [a, b] = versioned.map((p) => p.fingerprint.slice(PREFIX.length).split(' linux:'))
    return a![1] && b![1]
      ? a![1] === b![1]
        ? 'same'
        : 'replaced'
      : a![0] === b![0]
        ? 'same'
        : 'replaced'
  }
  if (versioned.length === 0) return 'replaced'
  // A record of an earlier release: read this process the way that release did.
  const legacy = recorded === versioned[0] ? actual : recorded
  if (inheritedStart(actual.pid) === legacy.fingerprint) return 'same'
  const start = versioned[0]!.fingerprint.slice(PREFIX.length).split(' linux:')[0]!
  return couldBe(legacy.fingerprint, start) ? 'unknown' : 'replaced'
}
/** The recorded process, still in its recorded group. */
export const unchanged = (
  recorded: ProcessIdentity,
  actual: ProcessIdentity,
  inheritedStart?: InheritedStart
) => sameProcess(recorded, actual, inheritedStart) === 'same' && recorded.group === actual.group

const environment = () =>
  [process.env.TZ, process.env.LC_ALL, process.env.LC_TIME, process.env.LANG].join('\n')
let reading: { environment: string; plain: boolean } | undefined
const readAsBefore = new Map<number, { fingerprint: string; text: string }>()
export const plainFingerprint = ({ fingerprint }: ProcessIdentity) => {
  const start = fingerprint.slice(PREFIX.length).split(' linux:')[0]!
  const at = new Date(start + ' UTC')
  if (Number.isNaN(at.getTime())) return start
  const [day, month, , year, time] = at.toString().split(' ')
  return `${day} ${month} ${String(at.getDate()).padStart(2)} ${time} ${year}`
}
export const hasPlainFingerprint = () => reading?.environment === environment() && reading.plain
export function cachedInheritedFingerprint(p: ProcessIdentity) {
  if (!p.fingerprint.startsWith(PREFIX)) return p.fingerprint
  if (hasPlainFingerprint()) return plainFingerprint(p)
  if (reading?.environment !== environment()) return
  const known = readAsBefore.get(p.pid)
  return known?.fingerprint === p.fingerprint ? known.text : undefined
}

export function rememberInheritedFingerprint(p: ProcessIdentity, text: string) {
  if (reading?.environment !== environment()) {
    reading = { environment: environment(), plain: false }
    readAsBefore.clear()
  }
  if (readAsBefore.size >= 4096) readAsBefore.clear()
  readAsBefore.set(p.pid, { fingerprint: p.fingerprint, text })
}
/** The start of a process as releases up to 0.4.88 read it: `ps` in the zone and language of this
 * process. Written without another `ps`, once one has shown that the result is the same. */
export function inheritedFingerprint(p: ProcessIdentity): string {
  if (!p.fingerprint.startsWith(PREFIX)) return p.fingerprint
  try {
    const now = environment()
    if (reading?.environment !== now) {
      const self = processState(process.pid)!.identity
      const before = processState(process.pid, true)!.identity.fingerprint
      reading = { environment: now, plain: plainFingerprint(self) === before }
      readAsBefore.clear()
    }
    const known = cachedInheritedFingerprint(p)
    if (known !== undefined) return known
    const text = processState(p.pid, true)?.identity.fingerprint
    const actual = text && processState(p.pid)?.identity
    if (!text || !actual || sameProcess(p, actual) !== 'same') return plainFingerprint(p)
    rememberInheritedFingerprint(p, text)
    return text
  } catch {
    return plainFingerprint(p)
  }
}
/** What is written where another release may read it: the database, and what a process that
 * outlives the node says to it. The owner can go back to 0.4.88, which compares `fingerprint` as
 * text with its own reading and refuses to start when they differ; `start` is ours. */
export type RecordedProcess = ProcessIdentity & { start?: string }
export const recordProcess = (p: ProcessIdentity): RecordedProcess =>
  p.fingerprint.startsWith(PREFIX)
    ? { pid: p.pid, group: p.group, fingerprint: inheritedFingerprint(p), start: p.fingerprint }
    : p
export function recordedProcess(record: RecordedProcess): ProcessIdentity {
  const { start, ...p } = record
  return typeof start === 'string' && start.startsWith(PREFIX) ? { ...p, fingerprint: start } : p
}

/** Recorded before the machine last started. The zone of an unversioned record is unknown. */
export function beforeBoot(recorded: ProcessIdentity) {
  const versioned = recorded.fingerprint.startsWith(PREFIX)
  const [start, kernel] = recorded.fingerprint.slice(versioned ? PREFIX.length : 0).split(' linux:')
  if (kernel)
    try {
      return !kernel.startsWith(currentBoot() + ':')
    } catch {
      return false
    }
  const margin = (versioned ? 1 : 15 * 60) * 60_000
  return Date.parse(start + ' UTC') < Date.now() - uptime() * 1000 - margin
}
/** Nothing of the recorded leader's group runs any more. While a member does, the kernel does not
 * give the leader's PID to anybody else, so another process at that PID is proof of its end. */
export function groupGone(leader: ProcessIdentity, probe: ProcessProbe) {
  const actual = probe.identity(leader.pid)
  if (actual ? sameProcess(leader, actual) === 'replaced' : beforeBoot(leader)) return true
  return probe.groupMembers(leader).length === 0
}
/** Evidence for what may still run: `fresh` as just observed, and from the earlier record only
 * what is not proven gone. An exited leader stays while its group has members. */
export function stillOwned(
  evidence: ProcessIdentity[],
  fresh: ProcessIdentity[],
  probe: ProcessProbe
): ProcessIdentity[] {
  const observed = new Map(fresh.map((p) => [p.pid, p]))
  const kept = new Map<number, ProcessIdentity>()
  for (const recorded of evidence) {
    const actual = observed.get(recorded.pid) ?? probe.identity(recorded.pid)
    if (observed.has(recorded.pid)) kept.set(recorded.pid, actual!)
    else if (actual) {
      const verdict = sameProcess(recorded, actual)
      if (verdict !== 'replaced') kept.set(recorded.pid, verdict === 'same' ? actual : recorded)
    } else if (recorded.pid === recorded.group && !groupGone(recorded, probe))
      kept.set(recorded.pid, recorded)
  }
  for (const p of fresh) kept.set(p.pid, p)
  return [...kept.values()]
}
