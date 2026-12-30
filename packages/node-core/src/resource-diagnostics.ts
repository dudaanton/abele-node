import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import type { NodeCore } from './index.js'

/** Local owner control only. Git timings include the repository path. */
export async function resourceDiagnostics(core: NodeCore) {
  const lsp = core.resources.lsp.resourceStats()
  const watchers = core.resources.watchers.resourceStats()
  const commands = core.manager.resourceStats()
  const providerPids = new Map<number, string>()
  const runs = core.db
    .prepare(
      "SELECT processes, sessions.body FROM provider_runs JOIN sessions USING(session_id) WHERE provider_runs.state='active'"
    )
    .all() as { processes: string; body: string }[]
  for (const run of runs) {
    try {
      const provider = JSON.parse(run.body).provider
      const kind = ['claude', 'codex', 'pi', 'acp'].includes(provider)
        ? 'provider:' + provider
        : 'provider'
      for (const evidence of JSON.parse(run.processes))
        if (Number.isSafeInteger(evidence.pid)) providerPids.set(evidence.pid, kind)
    } catch {
      /* Older or incomplete process evidence is optional. */
    }
  }
  const inventory = await new Promise<{
    children: { pid: number; parent: number; rss_bytes: number; kind: string }[]
    error?: string
  }>((resolve) => {
    try {
      const inventory = execFile(
        'ps',
        ['-axo', 'pid=,ppid=,rss='],
        { timeout: 1000, maxBuffer: 2 * 1024 * 1024 },
        (error, stdout) => {
          if (error) return resolve({ children: [], error: 'process_inventory_unavailable' })
          const rows = stdout
            .trim()
            .split('\n')
            .map((line) => line.trim().split(/\s+/).map(Number))
          const pids = new Set([process.pid])
          for (let i = 0; i < rows.length; i++) {
            const before = pids.size
            for (const [pid, parent] of rows) if (pids.has(parent!)) pids.add(pid!)
            if (before === pids.size) break
          }
          const kinds = new Map<number, string>(
            lsp.servers.filter((s) => s.pid !== undefined).map((s) => [s.pid!, s.kind])
          )
          for (const [pid, kind] of providerPids) kinds.set(pid, kind)
          for (const pid of watchers.pids) kinds.set(pid, 'watcher')
          for (const child of commands.children) kinds.set(child.pid, 'command')
          for (let i = 0; i < rows.length; i++) {
            let changed = false
            for (const [pid, parent] of rows)
              if (!kinds.has(pid!) && kinds.has(parent!)) {
                kinds.set(pid!, kinds.get(parent!)!)
                changed = true
              }
            if (!changed) break
          }
          resolve({
            children: rows
              .filter(
                ([pid]) =>
                  pid !== process.pid &&
                  pid !== inventory.pid &&
                  (pids.has(pid!) || providerPids.has(pid!))
              )
              .map(([pid, parent, rss]) => ({
                pid: pid!,
                parent: parent!,
                rss_bytes: rss! * 1024,
                kind: kinds.get(pid!) ?? 'other',
              })),
          })
        }
      )
    } catch {
      resolve({ children: [], error: 'process_inventory_unavailable' })
    }
  })
  const fileSize = (name: string) => {
    try {
      return statSync(join(core.stateDir, name)).size
    } catch {
      return null
    }
  }
  return {
    pid: process.pid,
    uptime_seconds: process.uptime(),
    memory: process.memoryUsage(),
    cpu_microseconds: process.cpuUsage(),
    active_resources: process
      .getActiveResourcesInfo()
      .reduce<Record<string, number>>((counts, kind) => {
        counts[kind] = (counts[kind] ?? 0) + 1
        return counts
      }, {}),
    ...inventory,
    lsp,
    watchers,
    commands,
    repository: core.resources.repository.resourceStats(),
    slow_git_reads: core.resources.git.slowReads(),
    sqlite: { bytes: fileSize('node.sqlite'), wal_bytes: fileSize('node.sqlite-wal') },
  }
}
