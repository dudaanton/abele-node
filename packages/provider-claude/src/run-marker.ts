// A tool can leave its agent entirely: a group of its own and no parent left. What it keeps is the
// environment it was started with, so a run carries a secret marker there and is swept by it.
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { ProcessIdentity, ProcessProbe } from '@abele/provider-contract'
import { sameProcess } from './evidence.js'
import { processSnapshots, readPs, retryInventory } from './snapshot.js'
import { ProcessSupervisor, observe, systemProcessProbe } from './supervisor.js'

export const newRunMarker = () => randomBytes(32).toString('hex')
export const isRunMarker = (marker: unknown): marker is string =>
  typeof marker === 'string' && /^[a-f0-9]{64}$/.test(marker)
/** `environment` as the platform shows it: /proc on Linux, the command line of `ps` on macOS. */
export function carriesMarker(
  environment: Buffer | string,
  variable: string,
  marker: string,
  platform: string
) {
  if (!isRunMarker(marker)) throw new Error('invalid_process_marker')
  const entry = `${variable}=${marker}`
  return platform === 'linux'
    ? environment.toString('utf8').split('\0').includes(entry)
    : new RegExp(`(?:^|\\s)${entry}(?=\\s|$)`).test(environment.toString('utf8'))
}
/** Processes of this user that carry the marker. Environments are neither returned nor journaled. */
export async function markedProcesses(
  variable: string,
  marker: string,
  probe: ProcessProbe = systemProcessProbe
): Promise<ProcessIdentity[]> {
  if (!isRunMarker(marker)) throw new Error('invalid_process_marker')
  const uid = process.getuid?.()
  if (uid === undefined || !['linux', 'darwin'].includes(process.platform))
    throw new Error('process_inventory_unavailable')
  const before = new Map(
    (await processSnapshots.fresh())
      .ownedBy(uid)
      .filter((p) => p.pid !== process.pid)
      .map((p) => [p.pid, p])
  )
  const marked: number[] = []
  if (process.platform === 'linux') {
    for (const pid of before.keys())
      try {
        if (carriesMarker(readFileSync(`/proc/${pid}/environ`), variable, marker, 'linux'))
          marked.push(pid)
      } catch (error) {
        // A process that disappeared or is protected gives no evidence.
        const code = (error as NodeJS.ErrnoException).code ?? ''
        if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(code)) throw error
      }
  } else {
    // One `ps` for everything, as it costs a fraction of asking in parts; but it reads much.
    const output = await readPs(['axeww', '-o', 'pid=', '-o', 'command='], { limitMs: 10_000 })
    for (const line of output.split('\n')) {
      if (!line.trim()) continue
      const m = /^\s*(\d+)(?:\s+(.*))?$/.exec(line)
      if (!m) throw new Error('process_inventory_unavailable')
      if (before.has(Number(m[1])) && carriesMarker(m[2] ?? '', variable, marker, 'darwin'))
        marked.push(Number(m[1]))
    }
  }
  if (!marked.length) return []
  // The environment was read after the list: what is signalled must be what was read.
  const after = await observe(probe)
  return marked.flatMap((pid) => {
    const actual = after.identity(pid)
    if (!actual) return []
    if (sameProcess(before.get(pid)!, actual) !== 'same')
      throw new Error('process_identity_changed')
    return [actual]
  })
}
/** Ends what was recorded of a run and everything that carries its marker, however it detached. */
export async function cleanupMarkedRun(
  evidence: ProcessIdentity[],
  sweep: () => Promise<ProcessIdentity[]>,
  grace: number,
  persist: (evidence: ProcessIdentity[]) => void = () => {}
) {
  let owned = evidence
  const find = async () => {
    const marked = await retryInventory(sweep)
    if (marked.length) {
      owned = [...new Map([...owned, ...marked].map((p) => [p.pid, p])).values()]
      persist(owned)
    }
    return marked.length
  }
  let failure: unknown
  // What is known already ends even when nothing can be swept now.
  await find().catch((error) => (failure = error))
  for (let pass = 0; pass < 3; pass++) {
    await ProcessSupervisor.cleanup(owned, grace)
    if (failure) throw failure
    if (!(await find())) return
  }
  throw new Error('process_cleanup_unconfirmed')
}

/** Where a run's marker is kept, so that the next node can sweep for it too. */
export class RunScopes {
  /** `name` is the directory in the node's state; `code` prefixes the errors. */
  constructor(
    private name: string,
    private code: string
  ) {}
  private unsafe() {
    return new Error(`${this.code}_unsafe_process_scope`)
  }
  private root(state: string) {
    if (!isAbsolute(state) || realpathSync(state) !== state) throw this.unsafe()
    const root = join(state, this.name)
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const stat = lstatSync(root)
    if (
      stat.isSymbolicLink() ||
      !stat.isDirectory() ||
      stat.uid !== process.getuid?.() ||
      realpathSync(root) !== root
    )
      throw this.unsafe()
    chmodSync(root, 0o700)
    return root
  }
  create(state: string, runId: string) {
    const directory = join(this.root(state), createHash('sha256').update(runId).digest('hex'))
    mkdirSync(directory, { mode: 0o700 })
    const marker = newRunMarker()
    writeFileSync(join(directory, 'scope.json'), JSON.stringify({ version: 1, marker }) + '\n', {
      mode: 0o600,
      flag: 'wx',
    })
    return { directory, marker }
  }
  read(state: string, directory: string) {
    const root = this.root(state)
    if (
      dirname(directory) !== root ||
      !/^[a-f0-9]{64}$/.test(basename(directory)) ||
      realpathSync(directory) !== directory
    )
      throw this.unsafe()
    for (const path of [directory, join(directory, 'scope.json')]) {
      const stat = lstatSync(path)
      if (stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
        throw this.unsafe()
    }
    const bytes = readFileSync(join(directory, 'scope.json'))
    if (bytes.length > 1024) throw this.unsafe()
    const value = JSON.parse(bytes.toString())
    if (value.version !== 1 || typeof value.marker !== 'string') throw this.unsafe()
    if (!isRunMarker(value.marker)) throw new Error(`${this.code}_invalid_process_marker`)
    return value.marker
  }
}
