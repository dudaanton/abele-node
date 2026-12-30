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

async function killWindowsGroup(child: ChildProcess, pid: number) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const rows = await windowsInventory().catch(() => [])
  if (child.exitCode !== null || child.signalCode !== null) return
  const tree = rows.filter((row) => row.ProcessId === pid)
  const seen = new Set([pid])
  for (const parent of tree) {
    for (const row of rows) {
      if (
        row.ParentProcessId !== parent.ProcessId ||
        seen.has(row.ProcessId) ||
        !row.Start ||
        !parent.Start ||
        row.Start < parent.Start
      )
        continue
      seen.add(row.ProcessId)
      tree.push(row)
    }
  }
  signalCommandGroup(child)
  if (tree.length <= 1) return
  const current = new Map(
    (await windowsInventory().catch(() => [])).map((row) => [row.ProcessId, row.Start])
  )
  for (const row of tree.slice(1))
    if (current.get(row.ProcessId) === row.Start) signalProcessTree(row.ProcessId, 'SIGKILL')
}

export async function killCommandGroup(child: ChildProcess) {
  if (!child.pid) return
  const pid = child.pid
  if (isWindows) return killWindowsGroup(child, pid)
  let escaped: ReturnType<Awaited<ReturnType<typeof processSnapshots.fresh>>['descendants']> = []
  if (process.platform !== 'win32' && child.exitCode === null && child.signalCode === null) {
    try {
      escaped = (await processSnapshots.fresh())
        .descendants(pid)
        .filter((process) => process.group !== pid)
    } catch {
      // The process group can still be signalled when the inventory is unavailable.
    }
  }
  signalCommandGroup(child)
  if (escaped.length) {
    try {
      const current = await processSnapshots.fresh()
      for (const member of escaped) {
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
export async function commandGroupEnded(pid: number) {
  if (process.platform === 'win32' || !commandGroupAlive(pid)) return true
  try {
    return (await processSnapshots.next()).onlyZombies(pid)
  } catch {
    return false
  }
}
