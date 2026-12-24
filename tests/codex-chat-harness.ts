// Owner Codex chats on a real node, with the real launch check in front of the fake app-server.
import { afterEach, expect } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { NodeCore, CodexProviderAdapter } from '@abele/node-core'
import type {
  LiveSessionContext,
  LiveSessionSink,
  ProviderEventSink,
  TurnContext,
} from '@abele/provider-contract'
import { discoverCodex } from '../packages/provider-codex/src/discovery.js'
import type { CodexDoctorReport } from '../packages/provider-codex/src/doctor.js'
import { startCodexLiveSession } from '../packages/provider-codex/src/live.js'
import { startCodexTurn } from '../packages/provider-codex/src/worker.js'
import { prepareDeveloperEnvironment } from '../packages/provider-codex/src/developer-environment.js'
import type { PolicyPaths } from '../packages/provider-codex/src/policy.js'
import { waitForProcessCondition } from '../scripts/process-test-budget.mjs'

const executable = discoverCodex({
  executable: resolve('tests/fixtures/codex.mjs'),
  fixture: true,
})
export const ready: CodexDoctorReport = { provider: 'codex', available: true, diagnostic: 'ready' }
/** The real readiness and launch check in front of the fake app-server. */
class Adapter extends CodexProviderAdapter {
  network = false
  /** Where the last launched process reports its records. */
  sink?: LiveSessionSink
  next: () => Promise<CodexDoctorReport> = async () => ready
  constructor(
    private state: string,
    private home: string
  ) {
    super({ stateDir: state, allowBypass: true, executable: '/fixture/codex' })
  }
  protected inspect() {
    return this.next()
  }
  async startSession(context: LiveSessionContext, sink: LiveSessionSink) {
    await this.launchCheck()
    this.sink = sink
    return startCodexLiveSession({ executable, paths: this.paths(context.cwd), context }, sink)
  }
  async startTurn(turn: TurnContext, sink: ProviderEventSink) {
    await this.launchCheck()
    return startCodexTurn(
      { executable, paths: this.paths(turn.cwd), deadlineMs: 15000, turn },
      sink
    )
  }
  /** What a launch in this folder is bound to now, as the adapter itself puts it together. */
  paths(workspace: string): PolicyPaths {
    const [repository, gitdir] = spawnSync(
      '/usr/bin/git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir', '--absolute-git-dir'],
      { cwd: workspace, encoding: 'utf8' }
    )
      .stdout.trim()
      .split('\n')
    const developer = prepareDeveloperEnvironment(this.state, workspace, this.network)
    // The fake app-server asks for the marker of the other, workspace-local, temporary folder.
    writeFileSync(join(developer.root, 'tmp', '.gitignore'), '*')
    return {
      home: this.home,
      state: this.state,
      workspace,
      sibling: dirname(workspace),
      repository: realpathSync(repository!),
      gitdir: realpathSync(gitdir!),
      developer,
    }
  }
}
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const end of cleanup.splice(0)) await end()
})
export async function fixture() {
  const dir = mkdtempSync(resolve('.scratch/codex-readiness-')),
    home = join(dir, 'home'),
    repo = join(dir, 'repo'),
    state = join(dir, 'state')
  mkdirSync(home)
  mkdirSync(repo)
  writeFileSync(join(home, 'fixture.json'), JSON.stringify({ mode: 'live' }))
  const git = (...args: string[]) =>
    expect(spawnSync('/usr/bin/git', args, { cwd: repo }).status).toBe(0)
  git('init', '-b', 'main')
  git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '--allow-empty', '-mf')
  const adapter = new Adapter(state, home)
  await adapter.prepare()
  const core = new NodeCore(state, { codex: adapter, live: { retryMs: 1 } })
  cleanup.push(async () => {
    await core.execution.stop()
    await core.resources.stop()
    core.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const actor = core.authority.authenticate(core.createToken('owner').token)
  const request = (method: string, params: unknown) =>
    core.request(actor, method, params, randomUUID()) as any
  const project = await request('project.register', { path: repo, trust: 'trusted' })
  /** `checkout`: in the owner's own folder, where the branch may change, not in a worktree. */
  const chat = async ({ checkout = false } = {}) => {
    const where = async () => {
      if (checkout) {
        const { entries } = await request('repository.v1.worktrees', {
          project_id: project.project_id,
        })
        const target = { kind: 'worktree', worktree_id: entries[0].worktree_id }
        await request('project.execution', {
          project_id: project.project_id,
          target,
          enabled: true,
        })
        return { target }
      }
      const job = await request('workspace.create', { project_id: project.project_id })
      await core.resources.jobs.drain()
      return { workspace_id: job.workspace_id }
    }
    const session = await request('session.create', {
      title: 'codex',
      provider: 'codex',
      settings: { permission_mode: 'bypassPermissions' },
      ...(await where()),
    })
    const id: string = session.session_id
    return {
      id,
      send: (text: string) =>
        request('session.send', { session_id: id, text, observed_seq: core.head(id) }),
      states: () =>
        core.db
          .prepare('SELECT state FROM inputs WHERE session_id=? ORDER BY ordinal')
          .all(id)
          .map((r: any) => r.state),
      events: () => JSON.stringify(core.read(id, 0)),
    }
  }
  const until = (done: () => boolean, what: string) =>
    waitForProcessCondition(() => {
      void core.execution.drain()
      return done()
    }, what)
  return { core, home, repo, adapter, project, request, chat, until }
}
