import { expect, it, vi } from 'vitest'
import {
  processScenarioDeadline,
  waitForProcessCondition,
} from '../scripts/process-test-budget.mjs'
import { VirtualDeadlineTimers } from './deadline-timers.js'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { discoverCodex } from '../packages/provider-codex/src/discovery.js'
import {
  RpcPeer,
  ServerRequestRejected,
  type RpcOptions,
} from '../packages/provider-codex/src/rpc.js'

async function fixture(
  mode: string,
  test: (
    peer: RpcPeer,
    evidence: any[],
    timers: VirtualDeadlineTimers,
    requests: () => any[]
  ) => Promise<void>,
  options: Partial<RpcOptions> = {}
) {
  const dir = mkdtempSync(resolve('.scratch/codex-rpc-'))
  writeFileSync(
    join(dir, 'fixture.json'),
    JSON.stringify({ mode, initialize_delay_ms: 200, track_requests: true })
  )
  const timers = new VirtualDeadlineTimers()
  const requests = () =>
    readFileSync(join(dir, 'request-log.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  let peer: RpcPeer | undefined
  const evidence: any[] = []
  try {
    peer = await RpcPeer.start({
      executable: discoverCodex({ executable: resolve('tests/fixtures/codex.mjs'), fixture: true }),
      cwd: dir,
      home: dir,
      timeoutMs: 100,
      timers,
      processes: (p) => evidence.push(...p),
      ...options,
    })
    await test(peer, evidence, timers, requests)
  } finally {
    await peer?.close()
    if (evidence.length) expect(() => process.kill(evidence[0].pid, 0)).toThrow()
    expect(timers.pending).toBe(0)
    rmSync(dir, { recursive: true, force: true })
  }
}
it(
  'persists process identity before first dispatch and rejects disallowed RPC methods and excessive writes',
  async () => {
    await fixture('normal', async (peer, evidence, timers) => {
      expect(evidence).toHaveLength(1)
      expect(await peer.request('initialize', {})).toMatchObject({ userAgent: 'codex/0.160.1' })
      expect(timers.pending).toBe(0)
      await peer.initialized()
      await expect(peer.request('remoteControl/enable', {})).rejects.toThrow('forbidden')
      await expect(peer.request('config/read', { huge: 'x'.repeat(600 * 1024) })).rejects.toThrow(
        'write_limit'
      )
      expect(await peer.lost).toBe('codex_write_limit')
    })
  },
  processScenarioDeadline(4)
)
it.each(['duplicate-response', 'invalid-utf8', 'truncated', 'duplicate-request'])(
  'stops on protocol loss %s, with confirmed cleanup',
  async (mode) => {
    await fixture(mode, async (peer) => {
      await peer.request('initialize', {})
      await peer.initialized()
      expect(await peer.lost).toBe(
        mode === 'truncated' ? 'codex_truncated_stream' : 'codex_invalid_or_unbounded_stream'
      )
    })
  },
  processScenarioDeadline(4)
)
it.each(['timeout', 'crash'])(
  'marks unresolved requests lost on %s without retry',
  async (mode) => {
    await fixture(mode, async (peer, _evidence, timers, requests) => {
      await peer.request('initialize', {})
      await peer.initialized()
      let settled = false
      const pending = peer.request('config/read', {})
      void pending.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        }
      )
      const code = mode === 'timeout' ? 'codex_rpc_timeout' : 'codex_transport_closed'
      const rejected = expect(pending).rejects.toThrow(code)
      if (mode === 'timeout') {
        // Observe fixture receipt before advancing the request budget. Cold startup,
        // scheduling and transport throughput are not what this assertion measures.
        await waitForProcessCondition(
          () => requests().some((r) => r.method === 'config/read'),
          'unanswered RPC received'
        )
        timers.advance(99)
        expect(settled).toBe(false)
        timers.advance(1)
      }
      await rejected
      expect(await peer.lost).toBe(code)
      expect(requests().filter((r) => r.method === 'config/read')).toHaveLength(1)
    })
  },
  processScenarioDeadline(4)
)

it.each([true, false])(
  'counts diagnostics and server requests over a bounded run, not over a session (session: %s)',
  async (session) => {
    let done!: () => void
    const lived = new Promise<void>((resolve) => (done = resolve))
    await fixture(
      'long-life',
      async (peer) => {
        await peer.request('initialize', {})
        await peer.initialized()
        if (session) {
          await Promise.race([
            lived,
            peer.lost.then((reason) => {
              throw new Error(reason)
            }),
          ])
          expect(peer.signal.aborted).toBe(false)
        } else expect(await peer.lost).toBe('codex_diagnostic_limit')
      },
      {
        notification: (msg) => msg.method === 'life/done' && done(),
        ...(session ? { streamLimit: Number.POSITIVE_INFINITY } : {}),
      }
    )
  },
  processScenarioDeadline(4)
)

it(
  'never takes the id of a request that is still open for a new one, however many came between',
  async () => {
    let held = 0,
      done!: () => void
    const lived = new Promise<string>((resolve) => (done = () => resolve('taken')))
    await fixture(
      'long-life-held',
      async (peer) => {
        await peer.request('initialize', {})
        await peer.initialized()
        expect(await Promise.race([peer.lost, lived])).toBe('codex_invalid_or_unbounded_stream')
        expect(held).toBe(1)
      },
      {
        streamLimit: Number.POSITIVE_INFINITY,
        notification: (msg) => msg.method === 'life/done' && done(),
        serverRequest: (msg, signal) => {
          if (msg.method !== 'held') return Promise.reject(new ServerRequestRejected(-32601, 'no'))
          held++
          return new Promise((_, reject) =>
            signal.addEventListener('abort', () => reject(new ServerRequestRejected(-32000, 'end')))
          )
        },
      }
    )
  },
  processScenarioDeadline(4)
)

it('keeps serving requests through a minute of unavailable process probes', async () => {
  const { CodexProcessInventory } = await import('../packages/provider-codex/src/processes.js')
  let unavailable = false
  let childPid: number | undefined
  const identity = vi.fn((pid: number) => {
    if (unavailable) throw new Error('process_probe_unavailable')
    childPid ??= pid
    return { pid, group: pid, fingerprint: 'fixture' }
  })
  const cleanup = vi
    .spyOn(CodexProcessInventory.prototype, 'cleanup')
    .mockImplementation(async () => {
      if (childPid) process.kill(childPid, 'SIGKILL')
    })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  try {
    await fixture(
      'normal',
      async (peer) => {
        await peer.request('initialize', {})
        unavailable = true
        try {
          await vi.advanceTimersByTimeAsync(60_000)
          expect(peer.signal.aborted).toBe(false)
          expect(identity.mock.calls.length).toBeLessThan(25)
          await peer.request('config/read', {})
        } finally {
          unavailable = false
        }
        const before = identity.mock.calls.length
        await vi.advanceTimersByTimeAsync(4500)
        expect(identity.mock.calls.length).toBeGreaterThan(before)
      },
      { probe: { identity, groupMembers: () => [] } }
    )
  } finally {
    cleanup.mockRestore()
    vi.useRealTimers()
  }
})

it('does not adopt a PID seen only after the startup identity probe failed', async () => {
  const { CodexProcessInventory } = await import('../packages/provider-codex/src/processes.js')
  const dir = mkdtempSync(resolve('.scratch/codex-rpc-'))
  let pid: number | undefined
  const identity = vi.fn((observed: number) => {
    if (!pid) {
      pid = observed
      throw new Error('process_probe_unavailable')
    }
    return { pid: observed, group: observed, fingerprint: 'unproven birth' }
  })
  const cleanup = vi.spyOn(CodexProcessInventory.prototype, 'cleanup').mockResolvedValue()
  const processes = vi.fn()
  try {
    await expect(
      RpcPeer.start({
        executable: discoverCodex({
          executable: resolve('tests/fixtures/codex.mjs'),
          fixture: true,
        }),
        cwd: dir,
        home: dir,
        processes,
        probe: { identity, groupMembers: () => [] },
      })
    ).rejects.toThrow('process_cleanup_unconfirmed')
    expect(identity).toHaveBeenCalledOnce()
    expect(processes).not.toHaveBeenCalled()
  } finally {
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
    }
    cleanup.mockRestore()
    rmSync(dir, { recursive: true, force: true })
  }
})
