// One look at every process of the machine, shared by all sessions of a daemon. `ps` can be slow
// or hang on a loaded machine, so the daemon never waits for it on its own thread: there is one
// at a time, its answer serves everybody who asked meanwhile, and a failure slows the next one.
import { execFile } from 'node:child_process'
import { setTimeout as abortableDelay } from 'node:timers/promises'
import type { ProcessIdentity, ProcessProbe } from '@abele/provider-contract'
import {
  cachedInheritedFingerprint,
  plainFingerprint,
  rememberInheritedFingerprint,
  PREFIX,
  PS_ENVIRONMENT,
  sameProcess,
  startFingerprint,
  unchanged,
  type RecordedProcess,
} from './evidence.js'

const LIMIT_MS = 2000
const ACTIVE_MS = 500
const MAX_ACTIVE_BACKOFF_MS = 4000

export const recentProcessActivity = (lastActivity: number) =>
  performance.now() - lastActivity < 60_000
type PsOptions = { env?: NodeJS.ProcessEnv; accept?: number[]; limitMs?: number }
/** `done` is called once, when `ps` is gone; so the output leaves out this `ps` itself. It ran in
 * the group of its starter, and a worker that ends its own group must be able to find it empty. */
function ps(
  args: string[],
  { env, accept = [0], limitMs = LIMIT_MS }: PsOptions,
  done: (error: Error | null, output: string) => void
) {
  try {
    const child = execFile(
      '/bin/ps',
      args,
      {
        encoding: 'utf8',
        timeout: limitMs,
        killSignal: 'SIGKILL',
        maxBuffer: 32 * 1024 * 1024,
        ...(env && { env }),
      },
      (error, output) => {
        const code = error ? (error as { code?: unknown }).code : 0
        done(
          typeof code === 'number' && accept.includes(code) ? null : error,
          output.replace(new RegExp(`^\\s*${child.pid}\\s.*$`, 'm'), '')
        )
      }
    )
  } catch (error) {
    // A host that forbids the spawn itself.
    done(error as Error, '')
  }
}
/** The output of one `ps`, or an error in time even when it cannot be killed. */
export function readPs(args: string[], options: PsOptions = {}) {
  return new Promise<string>((resolve, reject) => {
    const failed = () => reject(new Error('process_inventory_unavailable'))
    const limit = setTimeout(failed, (options.limitMs ?? LIMIT_MS) + 250)
    ps(args, options, (error, output) => {
      clearTimeout(limit)
      if (error) failed()
      else resolve(output)
    })
  })
}

interface Row {
  pid: number
  parent: number
  group: number
  uid: number
  state: string
  start: string
}
/** What one `ps` saw. It answers as the system probe does, without another process. */
export class ProcessSnapshot implements ProcessProbe {
  private rows = new Map<number, Row>()
  private identities = new Map<number, ProcessIdentity>()
  private inherited = new Map<number, string>()
  constructor(output: string) {
    for (const line of output.split('\n')) {
      if (!line.trim()) continue
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)(?:\s+(.*?))?\s*$/.exec(line)
      if (!m) throw new Error('process_inventory_unavailable')
      const pid = Number(m[1])
      this.rows.set(pid, {
        pid,
        parent: Number(m[2]),
        group: Number(m[3]),
        uid: Number(m[4]),
        state: m[5]!,
        start: m[6] ?? '',
      })
    }
    if (!this.rows.size) throw new Error('process_inventory_unavailable')
  }
  private read(row: Row): ProcessIdentity {
    let identity = this.identities.get(row.pid)
    if (!identity) {
      if (!row.start || !/^[RSDTtZXIWU?]/.test(row.state))
        throw new Error('process_probe_unavailable')
      identity = {
        pid: row.pid,
        group: row.group,
        fingerprint: startFingerprint(row.pid, row.start),
      }
      this.identities.set(row.pid, identity)
    }
    return identity
  }
  /** A zombie runs nothing. A process that is not listed is gone only when the kernel says so. */
  identity = (pid: number): ProcessIdentity | undefined => {
    if (!Number.isSafeInteger(pid) || pid < 2) throw new Error('process_probe_unavailable')
    const row = this.rows.get(pid)
    if (row) return row.state.startsWith('Z') ? undefined : this.read(row)
    try {
      process.kill(pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
    }
    throw new Error('process_probe_unavailable')
  }
  private running(filter: (row: Row) => boolean) {
    return [...this.rows.values()]
      .filter((row) => row.pid > 1 && !row.state.startsWith('Z') && filter(row))
      .map((row) => this.read(row))
  }
  lists(pid: number) {
    return this.rows.has(pid)
  }
  groupMembers = (leader: ProcessIdentity): ProcessIdentity[] => {
    // Even a zombie leader fences its group's number by its identity.
    const row = this.rows.get(leader.pid)
    if (row && !unchanged(leader, this.read(row), this.inheritedStart))
      throw new Error('process_identity_changed')
    return this.running((member) => member.group === leader.group)
  }
  /** Whether all that is left of a group is zombies, which the kernel still counts as the group.
   * A group that is not listed proves nothing: its processes may be hidden. */
  onlyZombies(group: number) {
    const members = [...this.rows.values()].filter((row) => row.group === group)
    return members.length > 0 && members.every((row) => row.state.startsWith('Z'))
  }
  descendants(root: number): ProcessIdentity[] {
    const children = new Map<number, number[]>()
    for (const { pid, parent } of this.rows.values())
      children.set(parent, [...(children.get(parent) ?? []), pid])
    const found = new Set([root])
    // A set grows while it is walked: every generation is reached.
    for (const pid of found) for (const child of children.get(pid) ?? []) found.add(child)
    return this.running((row) => found.has(row.pid))
  }
  ownedBy(uid: number) {
    return this.running((row) => row.uid === uid)
  }
  /** Reads the start of processes recorded by an earlier release the way that release did, so
   * that comparing them needs no process of its own. */
  async recognise(recorded: Iterable<ProcessIdentity>, required = false) {
    const pids = [...recorded]
      .filter((p) => !p.fingerprint.startsWith(PREFIX) && this.rows.has(p.pid))
      .map((p) => p.pid)
    if (!pids.length) return
    try {
      const output = await readPs(['-p', pids.join(','), '-o', 'pid=', '-o', 'lstart='], {
        accept: [0, 1],
      })
      for (const line of output.split('\n')) {
        const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line)
        if (m) this.inherited.set(Number(m[1]), m[2]!)
      }
      if (required && pids.some((pid) => !this.inherited.has(pid)))
        throw new Error('process_probe_unavailable')
    } catch (error) {
      if (required) throw error
    }
  }
  private inheritedStart = (pid: number) => this.inherited.get(pid)
  compare = (recorded: ProcessIdentity, actual: ProcessIdentity) =>
    sameProcess(recorded, actual, this.inheritedStart)
}

/** The wire always carries birth evidence, even before its legacy text can be verified. */
export function cachedProcessRecords(evidence: ProcessIdentity[]): RecordedProcess[] {
  return evidence.map((p) =>
    p.fingerprint.startsWith(PREFIX)
      ? {
          ...p,
          start: p.fingerprint,
          fingerprint: cachedInheritedFingerprint(p) ?? plainFingerprint(p),
        }
      : p
  )
}

export async function fillLegacyFingerprints(
  evidence: ProcessIdentity[],
  isLive: (pid: number) => boolean = () => true
) {
  const missing = evidence.filter(
    (p) => cachedInheritedFingerprint(p) === undefined && isLive(p.pid)
  )
  if (!missing.length) return
  const args = ['-p', missing.map(({ pid }) => pid).join(','), '-o', 'pid=']
  const readStarts = async (env?: NodeJS.ProcessEnv) => {
    const output = await readPs([...args, ...(env ? ['-o', 'stat='] : []), '-o', 'lstart='], {
      accept: [0, 1],
      env,
    })
    const rows = new Map<number, string>()
    for (const line of output.split('\n')) {
      const row = (
        env ? /^\s*(\d+)\s+([RSDTtXIWU?]\S*)\s+(.+?)\s*$/ : /^\s*(\d+)\s+(.+?)\s*$/
      ).exec(line)
      if (row) rows.set(Number(row[1]), row[env ? 3 : 2]!)
    }
    return rows
  }
  try {
    const legacy = await readStarts()
    if (!legacy.size) return
    const canonical = await readStarts(PS_ENVIRONMENT)
    for (const p of missing) {
      const start = canonical.get(p.pid)
      const text = legacy.get(p.pid)
      if (
        start &&
        text &&
        sameProcess(p, { ...p, fingerprint: startFingerprint(p.pid, start) }) === 'same'
      )
        rememberInheritedFingerprint(p, text)
    }
  } catch (error) {
    if (!inventoryUnavailable(error)) throw error
  }
}

const ALL = ['-axo', 'pid=,ppid=,pgid=,uid=,stat=,lstart=']
type Request = {
  promise: Promise<ProcessSnapshot>
  resolve(snapshot: ProcessSnapshot): void
  reject(error: Error): void
  urgent: boolean
  active: Set<() => boolean>
}
export class ProcessSnapshots {
  private waiting?: Request
  private running = false
  /** The running `ps` outlived its limit. Nothing is started beside it. */
  private stuck = false
  private timer?: ReturnType<typeof setTimeout>
  private startedAt = Number.NEGATIVE_INFINITY
  private failedAt = 0
  private failures = 0
  constructor(
    private read: (done: (error: Error | null, output: string) => void) => void = (done) =>
      ps(ALL, { env: PS_ENVIRONMENT }, done),
    private everyMs = 2000,
    private maxBackoffMs = 30_000
  ) {}
  /** For watching: the next snapshot of a steady, shared pace. */
  next(active?: () => boolean) {
    return this.ask(false, active)
  }
  /** For acting on what it shows: taken after this call, as soon as possible. */
  fresh() {
    return this.ask(true)
  }
  private ask(urgent: boolean, active?: () => boolean) {
    if (!this.waiting) {
      let resolve!: Request['resolve'], reject!: Request['reject']
      const promise = new Promise<ProcessSnapshot>((yes, no) => {
        resolve = yes
        reject = no
      })
      this.waiting = { promise, resolve, reject, urgent, active: new Set() }
    }
    const { promise } = this.waiting
    this.waiting.urgent ||= urgent
    if (active) this.waiting.active.add(active)
    this.schedule()
    return promise
  }
  private schedule() {
    clearTimeout(this.timer)
    if (!this.waiting || (this.running && !this.stuck)) return
    const { urgent, active } = this.waiting
    const busy = [...active].some((isActive) => isActive())
    const pause = urgent
      ? this.failures && Math.min(250 * 2 ** (this.failures - 1), 1000)
      : busy
        ? Math.min(ACTIVE_MS * 2 ** Math.max(0, this.failures - 1), MAX_ACTIVE_BACKOFF_MS)
        : Math.min(this.everyMs * 2 ** this.failures, this.maxBackoffMs)
    const since = this.failures ? this.failedAt : urgent ? Number.NEGATIVE_INFINITY : this.startedAt
    const wait = since + pause - performance.now()
    if (wait <= 0) return this.start()
    // Input or output can reactivate an idle request, even during backoff.
    this.timer =
      active.size && !urgent
        ? setTimeout(() => this.schedule(), Math.min(wait, ACTIVE_MS))
        : setTimeout(() => this.start(), wait)
    if (!urgent) this.timer.unref()
  }
  private start() {
    const request = this.waiting!
    this.waiting = undefined
    let open = true
    const settle = (error: Error | null, output = '') => {
      if (!open) return
      open = false
      try {
        if (error) throw error
        const snapshot = new ProcessSnapshot(output)
        this.failures = 0
        request.resolve(snapshot)
      } catch {
        this.failures++
        this.failedAt = performance.now()
        request.reject(new Error('process_inventory_unavailable'))
      }
    }
    if (this.running) return settle(new Error('process_inventory_unavailable'))
    this.running = true
    this.startedAt = performance.now()
    const limit = setTimeout(() => {
      this.stuck = true
      settle(new Error('process_inventory_unavailable'))
      this.schedule()
    }, LIMIT_MS + 250)
    this.read((error, output) => {
      clearTimeout(limit)
      this.running = this.stuck = false
      settle(error, output)
      this.schedule()
    })
  }
}
export const processSnapshots = new ProcessSnapshots(undefined, 2000, 4000)

export function inventoryUnavailable(error: unknown) {
  return (
    error instanceof Error &&
    [
      'process_probe_unavailable',
      'process_inventory_unavailable',
      'codex_process_inventory_unavailable',
    ].includes(error.message)
  )
}

/** Cleanup needs a fresh result and must report when it cannot get one. */
export async function retryInventory<T>(
  read: () => T | Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  const deadline = Date.now() + 3000
  let backoff = 25
  for (;;) {
    signal?.throwIfAborted()
    try {
      return await read()
    } catch (error) {
      if (!inventoryUnavailable(error) || (!signal && Date.now() >= deadline)) throw error
      if (signal) await abortableDelay(backoff, undefined, { signal })
      else await new Promise((resolve) => setTimeout(resolve, backoff))
      backoff = Math.min(backoff * 2, signal ? 4000 : 250)
    }
  }
}

/** Observe serially, retaining evidence through outages. Cancel also fences a pending read. */
export function watchProcesses<T>(
  read: () => T | Promise<T>,
  update: (view: T) => void | Promise<void>,
  fail: (error: unknown) => void,
  pacedRead = false
) {
  let stopped = false
  let backoff = ACTIVE_MS
  const sample = async () => {
    let delay = ACTIVE_MS
    let readSucceeded = false
    try {
      const view = await read()
      readSucceeded = true
      if (stopped) return
      await update(view)
      backoff = ACTIVE_MS
    } catch (error) {
      if (stopped) return
      if (!inventoryUnavailable(error)) return fail(error)
      // A shared read already has a backoff measured from the time it failed.
      if (!pacedRead || readSucceeded) {
        delay = backoff
        backoff = Math.min(backoff * 2, MAX_ACTIVE_BACKOFF_MS)
      }
    }
    if (!stopped) timer = setTimeout(sample, delay)
  }
  let timer = setTimeout(sample, ACTIVE_MS)
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
