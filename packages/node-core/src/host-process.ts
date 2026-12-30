import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isWindows, signalProcessTree, windowsSystem } from './platform.js'
import type { ChildProcess } from 'node:child_process'
import { processSnapshots } from '@abele/provider-claude'

/** Detached commands have a group independent of the daemon and its connection. */
export function commandGroupAlive(pid: number) {
  try {
    process.kill(isWindows ? pid : -pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

type WindowsProcess = { ProcessId: number; ParentProcessId: number; Start: string }
const execute = promisify(execFile)

async function windowsInventory(): Promise<WindowsProcess[]> {
  const { stdout } = await execute(
    windowsSystem('WindowsPowerShell/v1.0/powershell.exe'),
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-OutputFormat',
      'Text',
      '-Command',
      "$ProgressPreference = 'SilentlyContinue'; " +
        'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,@{n="Start";e={$_.CreationDate.ToUniversalTime().Ticks.ToString()}} | ConvertTo-Json -Compress',
    ],
    { windowsHide: true, timeout: 20000, maxBuffer: 1024 * 1024 }
  )
  const rows = JSON.parse(stdout) as WindowsProcess | WindowsProcess[]
  return Array.isArray(rows) ? rows : [rows]
}

const windowsStarted = new WeakMap<ChildProcess, bigint>()
const windowsExited = new WeakMap<ChildProcess, bigint>()
const windowsRemembered = new WeakMap<ChildProcess, Map<number, WindowsProcess>>()
export function windowsTicks() {
  return BigInt(Date.now()) * 10000n + 621355968000000000n
}

function windowsTree(rows: WindowsProcess[], pid: number, lower: bigint, upper?: bigint) {
  const members: WindowsProcess[] = []
  const parents = [{ pid, since: lower, before: upper }]
  const seen = new Set([pid])
  for (const parent of parents) {
    for (const row of rows) {
      if (row.ParentProcessId !== parent.pid || seen.has(row.ProcessId) || !/^\d+$/.test(row.Start))
        continue
      const start = BigInt(row.Start)
      if (start < parent.since || (parent.before !== undefined && start >= parent.before)) continue
      seen.add(row.ProcessId)
      members.push(row)
      parents.push({ pid: row.ProcessId, since: start, before: undefined })
    }
  }
  return members
}

async function windowsMembers(child: ChildProcess) {
  const pid = child.pid
  if (!pid) return []
  const lower = windowsStarted.get(child)
  if (lower === undefined) return []
  const rows = await windowsInventory()
  const leader = rows.find((row) => row.ProcessId === pid && /^\d+$/.test(row.Start))
  const remembered = windowsRemembered.get(child)!
  const exited = windowsExited.get(child)
  const upper = exited && leader && BigInt(leader.Start) < exited ? BigInt(leader.Start) : exited
  for (const row of windowsTree(rows, pid, lower, upper)) remembered.set(row.ProcessId, row)
  const current = new Map(rows.map((row) => [row.ProcessId, row.Start]))
  for (const member of [...remembered.values()]) {
    if (current.get(member.ProcessId) !== member.Start) continue
    for (const row of windowsTree(rows, member.ProcessId, BigInt(member.Start)))
      remembered.set(row.ProcessId, row)
  }
  return [...remembered.values()].filter((row) => current.get(row.ProcessId) === row.Start)
}

async function killWindowsGroup(child: ChildProcess) {
  const tree = await windowsMembers(child).catch(() => [])
  signalCommandGroup(child)
  if (!tree.length) return
  const current = new Map(
    (await windowsInventory().catch(() => [])).map((row) => [row.ProcessId, row.Start])
  )
  for (const row of tree)
    if (current.get(row.ProcessId) === row.Start) signalProcessTree(row.ProcessId, 'SIGKILL')
}

type CommandDescendant = ReturnType<
  Awaited<ReturnType<typeof processSnapshots.fresh>>['descendants']
>[number]

export function trackCommandDescendants(child: ChildProcess, launchTicks = windowsTicks()) {
  const members = new Map<number, CommandDescendant>()
  const alive = () => child.exitCode === null && child.signalCode === null
  if (isWindows) {
    windowsStarted.set(child, launchTicks)
    windowsRemembered.set(child, new Map())
    child.once('exit', () => windowsExited.set(child, windowsTicks()))
  } else
    void (async () => {
      while (alive()) {
        try {
          const snapshot = await processSnapshots.next(alive)
          if (!alive() || !child.pid) break
          for (const member of snapshot.descendants(child.pid))
            if (member.group !== child.pid) members.set(member.pid, member)
        } catch {
          break
        }
      }
    })()
  return members
}

export async function killCommandGroup(
  child: ChildProcess,
  remembered: ReadonlyMap<number, CommandDescendant> = new Map()
) {
  if (!child.pid) return
  const pid = child.pid
  if (isWindows) return killWindowsGroup(child)
  const escaped = new Map(remembered)
  if (process.platform !== 'win32' && child.exitCode === null && child.signalCode === null) {
    try {
      const snapshot = await processSnapshots.fresh()
      if (child.exitCode === null && child.signalCode === null)
        for (const member of snapshot.descendants(pid))
          if (member.group !== pid) escaped.set(member.pid, member)
    } catch {
      // The process group can still be signalled when the inventory is unavailable.
    }
  }
  signalCommandGroup(child)
  if (escaped.size) {
    try {
      const current = await processSnapshots.fresh()
      for (const member of escaped.values()) {
        try {
          if (current.identity(member.pid)?.fingerprint === member.fingerprint)
            process.kill(member.pid, 'SIGKILL')
        } catch {
          // A descendant can exit between taking the inventory and sending the signal.
        }
      }
    } catch {
      // Without a fresh identity, a PID cannot safely be signalled.
    }
  }
}

function signalCommandGroup(child: ChildProcess) {
  if (!child.pid) return
  const exited = child.exitCode !== null || child.signalCode !== null
  if (exited) {
    // After libuv reaps the leader, a new process with that PID is unrelated.
    try {
      process.kill(child.pid, 0)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return
    }
  }
  try {
    if (isWindows) {
      if (!exited && !signalProcessTree(child.pid, 'SIGKILL')) child.kill('SIGKILL')
    } else process.kill(-child.pid, 'SIGKILL')
  } catch {
    if (!exited) child.kill('SIGKILL')
  }
}

/** A child may exit while its descendants still hold pipes or do work. */
export async function commandGroupEnded(pid: number, child?: ChildProcess) {
  if (isWindows) return !child || (await windowsMembers(child).catch(() => null))?.length === 0
  if (!commandGroupAlive(pid)) return true
  try {
    return (await processSnapshots.next()).onlyZombies(pid)
  } catch {
    return false
  }
}
