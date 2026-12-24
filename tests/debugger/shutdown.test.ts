import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ChannelError } from '@abele/channel-protocol'
import { NodeCore } from '@abele/node-core'
import { startDaemon } from '../../packages/node-daemon/src/index.js'
import { DapSession } from '../../packages/node-core/src/debugger/driver.js'
import { OwnedDebugProcess } from '../../packages/node-core/src/debugger/process.js'
import { processScenarioDeadline } from '../../scripts/process-test-budget.mjs'
import { wire } from './dap-wire.js'
import { adapter } from '../trace/adapter.js'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
})
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
/** A daemon whose debugger starts real, quiet programs behind a scripted adapter. */
async function setup(entered: () => Promise<void> = async () => {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'debug-shutdown-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'app.js'), 'setInterval(() => {}, 1000)\n')
  let core: any
  const { tick } = NodeCore.prototype
  const spy = vi.spyOn(NodeCore.prototype, 'tick').mockImplementation(function (this: NodeCore) {
    core = this
    return tick.call(this)
  })
  const daemon = await startDaemon(
    join(dir, 'state'),
    0,
    undefined,
    {},
    undefined,
    undefined,
    {},
    {},
    {
      enabled: true,
    }
  )
  cleanups.push(() => daemon.stop(1000))
  await vi.waitFor(() => expect(core).toBeDefined(), 5000)
  spy.mockRestore()
  vi.spyOn(core.resources.git, 'text').mockRejectedValue(new ChannelError('git_failed'))
  const programs: OwnedDebugProcess[] = []
  cleanups.push(() => {
    for (const program of programs) if (program.alive) process.kill(program.pid, 'SIGKILL')
  })
  core.debuggerLaunches.profile = {
    profiles: () => [{ id: 'js-ts-native', version: 'fixture', inspection: 'explicit-only' }],
    async launch(config: any, target: any, sources: any) {
      const program = await OwnedDebugProcess.spawn(process.execPath, [config.program], {})
      programs.push(program)
      await entered()
      const w = wire()
      const fake = adapter(w, () => ({}), dir)
      const root = new DapSession(core.debugger, core.debugger.create(target), w.dap, sources)
      return {
        root,
        onSession: (listener: (session: DapSession) => void) => (listener(root), () => {}),
        async close() {
          fake.stop()
          w.dap.close()
          await program.terminate()
        },
      }
    },
  }
  const owner = core.authority.authenticate(core.createToken('fixture').token)
  const request = async (method: string, params: any): Promise<any> =>
    core.request(owner, method, params, params.operation_id ?? crypto.randomUUID())
  const project = await request('project.register', {
    path: dir,
    trust: 'trusted',
    exact_root: true,
  })
  const [workspace] = await request('workspace.list', { project_id: project.project_id })
  const folder = { kind: 'workspace', workspace_id: workspace.workspace_id }
  await request('project.execution', {
    project_id: project.project_id,
    target: folder,
    enabled: true,
  })
  const start = () =>
    request('debugger.v1.start', { operation_id: 'start', folder, program: 'app.js' })
  return { daemon, core, programs, start }
}

it(
  'ends the programs it debugs before the node is stopped',
  { timeout: processScenarioDeadline(2) },
  async () => {
    const { daemon, programs, start } = await setup()
    await start()
    expect(alive(programs[0]!.pid)).toBe(true)
    await daemon.stop()
    // The command line exits the process at this point: nothing later may be counted on.
    expect(alive(programs[0]!.pid)).toBe(false)
  }
)

it(
  'ends a program that was being started when the node was asked to stop',
  { timeout: processScenarioDeadline(2) },
  async () => {
    let entered!: () => void, go!: () => void
    const starting = new Promise<void>((resolve) => (entered = resolve))
    const held = new Promise<void>((resolve) => (go = resolve))
    const { daemon, programs, start } = await setup(() => (entered(), held))
    const started = start().then(
      () => 'started',
      (error) => error.message
    )
    await starting
    const stopped = daemon.stop()
    await new Promise((resolve) => setTimeout(resolve, 50))
    go()
    await stopped
    expect(alive(programs[0]!.pid)).toBe(false)
    expect(await started).toBe('debugger_stopping')
  }
)
