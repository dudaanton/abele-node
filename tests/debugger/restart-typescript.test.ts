import { createHash } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { ChannelError } from '@abele/channel-protocol'
import { NodeCore, type LaunchProfile } from '../../packages/node-core/src/index.js'
import { DapSession } from '../../packages/node-core/src/debugger/driver.js'
import * as loaded from '../../packages/node-core/src/debugger/loaded-sources.js'
import * as processes from '../../packages/node-core/src/debugger/process.js'
import { wire } from './dap-wire.js'
import { adapter } from '../trace/adapter.js'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')

/** A TypeScript entry that a loader compiles in memory: no source map on disk proves it. */
async function fixture(
  work: (f: {
    request: (method: string, params: any) => Promise<any>
    core: NodeCore
    runs: { session: DapSession; w: ReturnType<typeof wire>; closed: boolean }[]
    runtime: ReturnType<typeof loaded.emptySourceEvidence>
    folder: object
    late: string
  }) => Promise<void>,
  prepare?: (run: number, w: ReturnType<typeof wire>) => void
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'restart-ts-')))
  const late = join(dir, 'late.ts')
  writeFileSync(join(dir, 'server.ts'), 'const n: number = 1\n')
  writeFileSync(late, 'export const late: number = 2\n')
  const runtime = loaded.emptySourceEvidence()
  vi.spyOn(loaded, 'loadedSourceDigests').mockImplementation(async () => runtime)
  vi.spyOn(processes, 'processStartIdentity').mockResolvedValue('fixture-process')
  const runs: { session: DapSession; w: ReturnType<typeof wire>; closed: boolean }[] = []
  const profile = (core: NodeCore): LaunchProfile => ({
    profiles: () => [{ id: 'js-ts-native', version: 'fixture', inspection: 'explicit-only' }],
    async launch(_config, target, sources) {
      const w = wire()
      const fake = adapter(w, () => ({}), dir)
      const session = new DapSession(
        core.debugger,
        core.debugger.create({
          ...target,
          process_evidence: {
            pid: 42,
            ownership_id: 'fixture',
            start_identity: 'fixture-process',
            executable_sha256: 'a'.repeat(64),
          },
        }),
        w.dap,
        sources
      )
      await session.start('attach', { type: 'pwa-node' })
      const run = { session, w, closed: false }
      prepare?.(runs.length, w)
      runs.push(run)
      return {
        root: session,
        inspectorPort: 9229,
        onSession(listener) {
          listener(session)
          return () => {}
        },
        async close() {
          run.closed = true
          fake.stop()
          w.dap.close()
        },
      }
    },
  })
  const core = new NodeCore(join(dir, 'state'), { debuggerEnabled: true, debuggerProfile: profile })
  vi.spyOn(core.resources.git, 'text').mockRejectedValue(new ChannelError('git_failed'))
  const owner = core.authority.authenticate(core.createToken('fixture').token)
  const request = async (method: string, params: any): Promise<any> =>
    core.request(owner, method, params, params.operation_id ?? crypto.randomUUID())
  try {
    const project = await request('project.register', { path: dir, trust: 'trusted' })
    const [workspace] = await request('workspace.list', { project_id: project.project_id })
    const folder = { kind: 'workspace', workspace_id: workspace.workspace_id }
    await request('project.execution', {
      project_id: project.project_id,
      target: folder,
      enabled: true,
    })
    await work({ request, core, runs, runtime, folder, late })
  } finally {
    await core.debuggerLaunches.close()
    await core.resources.stop()
    core.close()
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  }
}

const start = async (f: Parameters<Parameters<typeof fixture>[0]>[0], sources: string[]) => {
  const first = await f.request('debugger.v1.start', {
    operation_id: 'start',
    folder: f.folder,
    program: 'server.ts',
  })
  await f.request('debugger.v1.addSources', {
    operation_id: 'add',
    debug_session_id: first.debug_session_id,
    sources,
  })
  return first.debug_session_id as string
}
const sent = (w: ReturnType<typeof wire>, name: string) =>
  w.messages.filter((m) => m.command === 'setBreakpoints' && m.arguments.source.path.endsWith(name))

it('restarts a TypeScript program and restores the breakpoint in its entry', () =>
  fixture(async (f) => {
    const id = await start(f, ['server.ts'])
    await f.runs[0]!.session.patchBreakpoints(
      0,
      [{ breakpoint_id: 'entry', source_id: 's1', line: 1 }],
      []
    )
    f.runs[0]!.w.dap.close()
    const restarted = await f.request('debugger.v1.restart', {
      operation_id: 'restart',
      debug_session_id: id,
    })
    expect(f.runs[1]!.closed).toBe(false)
    expect(f.core.debugger.snapshot(restarted.debug_session_id).snapshot).toMatchObject({
      target: { build_identity: 'matched' },
      breakpoints: [{ breakpoint_id: 'entry', source_id: 's1', status: 'verified' }],
    })
    expect(sent(f.runs[1]!.w, 'server.ts').at(-1).arguments.breakpoints).toEqual([{ line: 1 }])
  }))

it('keeps the breakpoints of a source loaded later until that source is proven', () =>
  fixture(async (f) => {
    const text = 'export const late: number = 2\n'
    f.runtime.mapped.add(f.late)
    f.runtime.set(f.late, digest(text))
    const id = await start(f, ['server.ts', 'late.ts'])
    await f.runs[0]!.session.patchBreakpoints(
      0,
      [{ breakpoint_id: 'late', source_id: 's2', line: 1, condition: 'late > 1' }],
      []
    )
    f.runs[0]!.w.dap.close()
    // The new program has not loaded it yet.
    f.runtime.mapped.clear()
    f.runtime.clear()
    const restarted = await f.request('debugger.v1.restart', {
      operation_id: 'restart',
      debug_session_id: id,
    })
    expect(restarted.sources).toContainEqual({ source_id: 's2', path: 'late.ts' })
    const breakpoint = () =>
      f.core.debugger.snapshot(restarted.debug_session_id).snapshot.breakpoints[0]
    expect(breakpoint()).toMatchObject({ status: 'pending', message: 'debugger_source_pending' })
    expect(sent(f.runs[1]!.w, 'late.ts')).toEqual([])
    f.runtime.mapped.add(f.late)
    f.runtime.set(f.late, digest(text))
    await f.request('debugger.v1.addSources', {
      operation_id: 'loaded',
      debug_session_id: restarted.debug_session_id,
      sources: ['late.ts'],
    })
    await vi.waitFor(() => expect(breakpoint()).toMatchObject({ status: 'verified' }))
    expect(sent(f.runs[1]!.w, 'late.ts').at(-1).arguments.breakpoints).toEqual([
      { line: 1, condition: 'late > 1' },
    ])
  }))

it('leaves no program running when a restart cannot restore the breakpoints', () =>
  fixture(
    async (f) => {
      const id = await start(f, ['server.ts'])
      await f.runs[0]!.session.patchBreakpoints(
        0,
        [{ breakpoint_id: 'entry', source_id: 's1', line: 1 }],
        []
      )
      f.runs[0]!.w.dap.close()
      await expect(
        f.request('debugger.v1.restart', { operation_id: 'restart', debug_session_id: id })
      ).rejects.toThrow('adapter refused')
      expect(f.runs).toHaveLength(2)
      expect(f.runs[1]!.closed).toBe(true)
    },
    (run, w) => {
      if (run === 1)
        vi.spyOn(w.dap, 'requestWhenAvailable').mockRejectedValue(new Error('adapter refused'))
    }
  ))

it('refuses a restart that would lose a breakpoint, and leaves no program running', () =>
  fixture(async (f) => {
    const text = 'export const late: number = 2\n'
    f.runtime.mapped.add(f.late)
    f.runtime.set(f.late, digest(text))
    const id = await start(f, ['server.ts', 'late.ts'])
    await f.runs[0]!.session.patchBreakpoints(
      0,
      [
        { breakpoint_id: 'entry', source_id: 's1', line: 1 },
        { breakpoint_id: 'late', source_id: 's2', line: 1 },
      ],
      []
    )
    f.runs[0]!.w.dap.close()
    f.runtime.mapped.clear()
    f.runtime.clear()
    rmSync(f.late)
    const restart = (operation_id: string) =>
      f.request('debugger.v1.restart', { operation_id, debug_session_id: id })
    await expect(restart('lost')).rejects.toMatchObject({
      code: 'debugger_source_unavailable',
      message: expect.stringContaining('late.ts'),
    })
    expect(f.runs).toHaveLength(2)
    expect(f.runs[1]!.closed).toBe(true)
    // Nothing was lost: the same session restarts once its source is back.
    writeFileSync(f.late, text)
    const restarted = await restart('back')
    expect(
      f.core.debugger
        .snapshot(restarted.debug_session_id)
        .snapshot.breakpoints.map((b) => b.breakpoint_id)
        .sort()
    ).toEqual(['entry', 'late'])
  }))
