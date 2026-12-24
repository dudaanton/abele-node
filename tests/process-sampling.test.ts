import { expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { RpcPeer } from '../packages/provider-codex/src/rpc.js'
import { discoverCodex } from '../packages/provider-codex/src/discovery.js'
import {
  processScenarioDeadline,
  waitForProcessCondition,
} from '../scripts/process-test-budget.mjs'

vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>()
  return { ...real, spawnSync: vi.fn(real.spawnSync), execFile: vi.fn(real.execFile) }
})

it(
  'watches and ends several Codex sessions without a synchronous process, on one shared ps',
  async () => {
    const { execFile } = await import('node:child_process')
    const dirs = [0, 1, 2].map(() => mkdtempSync(resolve('.scratch/process-sampling-')))
    const executable = discoverCodex({
      executable: resolve('tests/fixtures/codex.mjs'),
      fixture: true,
    })
    const peers: RpcPeer[] = []
    const looks = () =>
      vi.mocked(execFile).mock.calls.filter(([, args]) => (args as string[])[0] === '-axo').length
    try {
      for (const dir of dirs) {
        writeFileSync(join(dir, 'fixture.json'), JSON.stringify({ mode: 'normal' }))
        peers.push(await RpcPeer.start({ executable, cwd: dir, home: dir, processes: () => {} }))
      }
      vi.mocked(spawnSync).mockClear()
      const from = looks(),
        began = performance.now()
      await waitForProcessCondition(() => looks() >= from + 2, 'two samples')
      // Three sessions at the old pace would have looked 18 times in the same three seconds.
      const elapsed = performance.now() - began
      expect(looks() - from).toBeLessThanOrEqual(Math.ceil(elapsed / 2000) + 1)
      expect(peers.map((peer) => peer.signal.aborted)).toEqual([false, false, false])
      await Promise.all(peers.map((peer) => peer.close()))
      expect(spawnSync).not.toHaveBeenCalled()
      for (const peer of peers) expect(() => process.kill(peer.child.pid!, 0)).toThrow()
    } finally {
      await Promise.all(peers.map((peer) => peer.close()))
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    }
  },
  processScenarioDeadline(4)
)
