import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeCore, SHUTDOWN_MS } from '@abele/node-core'
import { control, readRuntime, startDaemon } from '../packages/node-daemon/src/index.js'
import { MemoryClientStore, NodeClient } from '../packages/node-client/src/index.js'
import { processScenarioDeadline } from '../scripts/process-test-budget.mjs'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
})
/** A daemon and the node inside it, which it does not hand out. */
async function start(state: string) {
  let core: any
  const { tick } = NodeCore.prototype
  const spy = vi.spyOn(NodeCore.prototype, 'tick').mockImplementation(function (this: NodeCore) {
    core = this
    return tick.call(this)
  })
  const daemon = await startDaemon(state, 0)
  cleanups.push(() => daemon.stop(1000))
  await vi.waitFor(() => expect(core).toBeDefined())
  spy.mockRestore()
  return { daemon, core }
}
const never = () => new Promise<never>(() => {})
type Daemon = Awaited<ReturnType<typeof start>> & { state: string }
const stuck = (object: (core: any) => any, method: string) => (d: Daemon) => {
  object(d.core)[method] = never
}
/** Every phase of a shutdown and how it can fail to answer. */
const phases: [string, (d: Daemon) => unknown][] = [
  [
    'requests',
    async ({ core, daemon, state }) => {
      const { token } = (await control(state, { action: 'create', value: 'test' })) as {
        token: string
      }
      const client = new NodeClient(
        {
          url: `ws://127.0.0.1:${daemon.port}/channel`,
          token,
          profile: 'local-token-v1',
          expected_node_id: daemon.node_id,
        },
        new MemoryClientStore()
      )
      await client.connect()
      const asked = new Promise<void>((resolve) => {
        core.request = () => (resolve(), never())
      })
      void client.listSessions().catch(() => {})
      await asked
      cleanups.push(() => client.disconnect())
    },
  ],
  ['debugged programs', stuck((core) => core.debuggerLaunches, 'close')],
  ['trace recordings', stuck((core) => core.trace, 'stop')],
  ['sessions', stuck((core) => core.execution.live, 'detachAll')],
  ['runs', stuck((core) => core.execution, 'reconcile')],
  [
    'queue',
    async ({ core }) => {
      const asked = new Promise<void>((resolve) => {
        core.execution.drain = () => (resolve(), never())
      })
      await asked
    },
  ],
  ['commands', stuck((core) => core.manager, 'stop')],
  ['language servers', stuck((core) => core.resources.lsp, 'stop')],
  ['worktree deletions', ({ core }) => Object.assign(core.resources, { ready: never() })],
  ['search', stuck((core) => core.resources.search, 'stop')],
  ['repositories', stuck((core) => core.resources.repository, 'stop')],
  ['watchers', stuck((core) => core.resources.watchers, 'stop')],
  ['checkouts', stuck((core) => core.resources.jobs, 'stop')],
  [
    'control socket',
    async ({ state }) => {
      // A command that is still being written.
      const socket = createConnection(readRuntime(state)!.control_socket!)
      cleanups.push(() => socket.destroy())
      socket.on('error', () => {})
      await once(socket, 'connect')
      socket.write('{')
    },
  ],
]

it('leaves the service managers time to spare', () => {
  // launchd, systemd and Compose kill the node after 45 s.
  expect(SHUTDOWN_MS).toBeLessThanOrEqual(42_000)
})

it.each(phases)(
  'ends in time, and ends everything else, when this never answers: %s',
  { timeout: processScenarioDeadline(3) },
  async (name, block) => {
    const state = realpathSync(mkdtempSync(join(tmpdir(), 'abele-stop-')))
    cleanups.push(() => rmSync(state, { recursive: true, force: true }))
    const { daemon, core } = await start(state)
    await block({ daemon, core, state })
    const { live } = core.execution
    const { lsp, search, repository, watchers, jobs } = core.resources
    const others = [
      ['sessions', live, 'detachAll'],
      ['runs', core.execution, 'reconcile'],
      ['commands', core.manager, 'stop'],
      ['language servers', lsp, 'stop'],
      ['search', search, 'stop'],
      ['repositories', repository, 'stop'],
      ['watchers', watchers, 'stop'],
      ['checkouts', jobs, 'stop'],
    ].map(([phase, object, method]) => ({ phase, spy: vi.spyOn(object, method) }))
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    const limit = 2500
    const began = performance.now()
    await daemon.stop(limit)
    expect(performance.now() - began).toBeLessThan(limit + 1000)
    expect(said.mock.calls.flat().join('\n')).toContain(name)
    for (const { phase, spy } of others) expect(spy, phase).toHaveBeenCalled()
    // Nothing is held any more: the next node starts in the same folder.
    expect(core.db.isOpen).toBe(false)
    const next = await startDaemon(state, 0)
    await next.stop()
  }
)
