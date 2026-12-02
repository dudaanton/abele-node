import { it, expect, vi } from 'vitest'
import { NodeLsp } from '../packages/node-core/src/lsp/node.js'
import { LspService } from '../packages/node-core/src/lsp/service.js'
import { LspConnection } from '../packages/node-core/src/lsp/connection.js'
import { resolve } from 'node:path'

it('reclaims timed out requests without replacing or leaking the server', async () => {
  const c = new LspConnection(
    process.execPath,
    [resolve('tests/fixtures/fake-lsp.mjs'), 'slow'],
    process.cwd()
  )
  const pid = c.child.pid
  try {
    await c.request('initialize', {})
    await expect(c.request('wait', {})).rejects.toThrow('lsp_timeout')
    expect(c.resourceStats()).toEqual({ pending: 0, timeouts: 1 })
    expect(c.child.pid).toBe(pid)
    expect(await c.request('echo', { alive: true })).toEqual({ alive: true })
  } finally {
    await c.stop()
  }
})

it('backs off diagnostic pulls after a timeout across documents', async () => {
  let requests = 0
  const service = new LspService('.', { trusted: () => true, check: (_root, path) => path })
  const slot = {
    root: '.',
    language: 'bash',
    docs: new Map(),
    connection: {
      request: async () => {
        requests++
        throw new Error('lsp_timeout')
      },
    },
    diagnosticProvider: {},
  }
  ;(service as any).slots.set('.\0bash', slot)
  const doc = { path: 'a.sh' }
  ;(service as any).pullDiagnostics(slot, doc)
  await new Promise((resolve) => setImmediate(resolve))
  for (let i = 0; i < 100; i++) (service as any).pullDiagnostics(slot, { path: `${i}.sh` })
  await new Promise((resolve) => setImmediate(resolve))
  expect(requests).toBe(1)
  ;(slot as any).diagnosticRetryAt = Date.now() - 1
  ;(service as any).pullDiagnostics(slot, doc)
  await new Promise((resolve) => setImmediate(resolve))
  expect(requests).toBe(2)
})

it('retries queued and newly opened documents when diagnostic cooldown ends', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const seen: string[] = []
  const service = new LspService('.', { trusted: () => true, check: (_root, path) => path })
  const a = { path: 'a.sh' }
  const b = { path: 'b.sh' }
  const slot = {
    root: '.',
    language: 'bash',
    docs: new Map([[a.path, a]]),
    connection: {
      request: async (_method: string, params: any) => {
        const path = params.textDocument.uri.endsWith('/a.sh') ? 'a.sh' : 'b.sh'
        seen.push(path)
        if (seen.length === 1) throw new Error('lsp_timeout')
        return { kind: 'full', items: [] }
      },
      stop: async () => {},
    },
    diagnosticProvider: {},
  }
  ;(service as any).slots.set('.\0bash', slot)
  try {
    ;(service as any).pullDiagnostics(slot, a)
    ;(service as any).pullDiagnostics(slot, a)
    await Promise.resolve()
    await Promise.resolve()
    slot.docs.set(b.path, b)
    ;(service as any).pullDiagnostics(slot, b)
    expect(seen).toEqual(['a.sh'])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(seen).toContain('b.sh')
    expect(seen.filter((path) => path === 'a.sh')).toHaveLength(2)
  } finally {
    await service.stop()
    vi.useRealTimers()
  }
})

it('releases edited paths even when sessions lose their execution root', async () => {
  const lsp = new NodeLsp({
    core: {
      stateDir: '.',
      session: () => {
        throw new Error('gone')
      },
    },
    targets: { bound: () => null },
  } as any)
  try {
    for (let i = 0; i < 1000; i++) {
      lsp.observe(String(i), 'tool', { name: 'write', input: { path: 'a.ts' } })
      await lsp.afterEdit(String(i))
    }
    expect((lsp as any).edited.size).toBe(0)
  } finally {
    await lsp.stop()
  }
})
