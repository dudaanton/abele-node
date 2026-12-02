import { it, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { NodeCore, resourceDiagnostics } from '../packages/node-core/src/index.js'

it('reports resources from the daemon process without starting providers', async () => {
  const root = mkdtempSync(resolve('.scratch/resource-doctor-'))
  const core = new NodeCore(root)
  try {
    const report = await resourceDiagnostics(core)
    expect(report.pid).toBe(process.pid)
    expect(report.memory.rss).toBeGreaterThan(0)
    expect(report.memory.heapUsed).toBeGreaterThan(0)
    expect(report.sqlite.bytes).toBeGreaterThan(0)
    expect(report.lsp.servers).toEqual([])
    expect(report.repository.objects).toEqual({ entries: 0, bytes: 0 })
    expect(report.commands).toMatchObject({ active: 0, children: [] })
    expect(report.watchers).toMatchObject({ entries: 0, leases: 0 })
    expect(report.cpu_microseconds.user).toBeGreaterThan(0)
    expect(JSON.stringify(report)).not.toContain(root)
    const repository = core.resources.repository as any
    for (let i = 0; i < 1000; i++) {
      repository.watchProbes.set(String(i), { recent: new Set(['a.ts']) })
      repository.dropMonitor(String(i))
    }
    expect(core.resources.repository.resourceStats().watch_probes).toBe(0)
  } finally {
    await core.manager.stop()
    await core.resources.stop()
    core.close()
    rmSync(root, { recursive: true, force: true })
  }
})
