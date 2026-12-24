import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { NodeCore } from '@abele/node-core'
import { startDaemon } from '../packages/node-daemon/src/index.js'
import { waitForProcessCondition } from '../scripts/process-test-budget.mjs'

// A git write that runs when the node stops never goes on behind the back of the next node.
const cleanups: (() => unknown)[] = []
const home = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }
let empty: string
beforeAll(() => {
  empty = mkdtempSync(resolve('.scratch/git-shutdown-home-'))
  process.env.HOME = empty
  process.env.XDG_CONFIG_HOME = join(empty, '.config')
})
afterAll(() => {
  process.env.HOME = home.HOME
  if (home.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = home.XDG_CONFIG_HOME
  rmSync(empty, { recursive: true, force: true })
})
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
})
const git = (cwd: string, ...args: string[]) => {
  const p = spawnSync('/usr/bin/git', args, { cwd, encoding: 'utf8' })
  if (p.status) throw new Error(p.stderr)
  return p.stdout.trim()
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
/** A daemon and the node inside it, which it does not hand out. */
async function start(state: string) {
  let core: NodeCore | undefined
  const { tick } = NodeCore.prototype
  const spy = vi.spyOn(NodeCore.prototype, 'tick').mockImplementation(function (this: NodeCore) {
    core = this
    return tick.call(this)
  })
  const daemon = await startDaemon(state, 0)
  cleanups.push(() => daemon.stop(1000))
  await vi.waitFor(() => expect(core).toBeDefined(), 5000)
  spy.mockRestore()
  return { daemon, core: core! }
}
/** A staged change, and a pre-commit hook that says when it runs. */
async function setup(hook: string) {
  const dir = mkdtempSync(resolve('.scratch/repository-git-shutdown-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const folder = join(dir, 'folder'),
    state = join(dir, 'state')
  mkdirSync(folder)
  git(folder, 'init', '-q', '-b', 'trunk')
  git(folder, 'config', 'user.name', 'Fixture Owner')
  git(folder, 'config', 'user.email', 'owner@example.invalid')
  writeFileSync(join(folder, 'sample'), 'one\n')
  git(folder, 'add', '.')
  git(folder, 'commit', '-qm', 'initial')
  writeFileSync(join(folder, 'sample'), 'two\n')
  git(folder, 'add', '.')
  const at = (name: string) => join(dir, name)
  const pids = () => readFileSync(at('running'), 'utf8').trim().split('\n').map(Number)
  writeFileSync(join(folder, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\ncd '${dir}'\n${hook}\n`, {
    mode: 0o700,
  })
  const { daemon, core } = await start(state)
  const actor = core.authority.authenticate(core.createToken('fixture').token)
  const request = (method: string, params: unknown, operation: string, node = core) =>
    node.request(actor, method, params, operation) as Promise<any>
  const project = await request(
    'project.register',
    { path: folder, trust: 'untrusted' },
    'register'
  )
  const worktree_id = (
    await request('repository.v1.worktrees', { project_id: project.project_id }, 'list')
  ).entries.find((e: any) => e.kind === 'root').worktree_id
  const head = git(folder, 'rev-parse', 'HEAD')
  const commit = { worktree_id, expected_head: head, message: 'work' }
  /** Resolves when the hook runs; `outcome` is filled in when the commit is answered. */
  const running = async () => {
    const answer: { outcome?: any } = {}
    void request('repository.v1.git.commit', commit, 'commit').then(
      (outcome) => (answer.outcome = outcome),
      (error) => (answer.outcome = error)
    )
    await waitForProcessCondition(() => existsSync(at('running')), 'pre-commit hook')
    return answer
  }
  return { folder, state, daemon, core, request, commit, head, at, pids, running, worktree_id }
}

it('ends a commit that outlasts the shutdown, with everything it started, and records it as unknown', async () => {
  // The hook and its helper ignore the request to stop, and only git itself holds the pipes.
  const s = await setup(`
trap '' TERM
(sleep 60; touch late) >/dev/null 2>&1 &
echo "$!" > starting
echo "$$" >> starting
mv starting running
exec >/dev/null 2>&1
sleep 60
sleep 60`)
  const answer = await s.running()
  cleanups.push(() =>
    s
      .pids()
      .filter(alive)
      .forEach((pid) => process.kill(pid, 'SIGKILL'))
  )
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const began = performance.now()
  await s.daemon.stop(5000)
  expect(performance.now() - began).toBeLessThan(6000)
  expect(s.pids().filter(alive)).toEqual([])
  expect(answer.outcome).toEqual({ state: 'outcome_unknown' })
  expect(git(s.folder, 'rev-parse', 'HEAD')).toBe(s.head)
  // The next node knows the outcome and does not repeat the commit.
  const next = await start(s.state)
  expect(await s.request('repository.v1.git.commit', s.commit, 'commit', next.core)).toEqual({
    state: 'outcome_unknown',
  })
  expect(git(s.folder, 'rev-parse', 'HEAD')).toBe(s.head)
}, 60000)

it('lets a commit end within the shutdown, records it, and starts nothing that waited behind it', async () => {
  const s = await setup(`
echo "$$" > running
while [ ! -e go ]; do sleep 0.1; done`)
  const answer = await s.running()
  cleanups.push(() => writeFileSync(s.at('go'), ''))
  const stage = {
    worktree_id: s.worktree_id,
    expected_head: s.head,
    paths: ['fresh'],
  }
  writeFileSync(join(s.folder, 'fresh'), 'fresh\n')
  let waited: any
  void s.request('repository.v1.git.stage', stage, 'stage').catch((e) => (waited = e))
  const go = setTimeout(() => writeFileSync(s.at('go'), ''), 1000)
  cleanups.push(() => clearTimeout(go))
  await s.daemon.stop(20000)
  const head = git(s.folder, 'rev-parse', 'HEAD')
  expect(head).not.toBe(s.head)
  expect(answer.outcome).toMatchObject({ state: 'committed', commit: head, parent: s.head })
  await vi.waitFor(() => expect(waited?.message).toBe('resource_busy'), 5000)
  expect(git(s.folder, 'status', '--porcelain')).toBe('?? fresh')
  // Nothing is on record for what never started: the same request can be made again.
  const next = await start(s.state)
  expect(
    await s
      .request('repository.v1.git.stage', { ...stage, expected_head: s.head }, 'stage', next.core)
      .catch((e) => e.message)
  ).toBe('stale_revision')
  expect(await s.request('repository.v1.git.commit', s.commit, 'commit', next.core)).toEqual(
    answer.outcome
  )
}, 60000)

it('starts no git write once the node is stopping', async () => {
  const s = await setup('exit 0')
  void s.core.resources.repositoryGit.stop()
  await expect(s.request('repository.v1.git.commit', s.commit, 'commit')).rejects.toThrow(
    'resource_busy'
  )
  expect(git(s.folder, 'rev-parse', 'HEAD')).toBe(s.head)
  expect(s.core.db.prepare('SELECT count(*) AS n FROM repository_git_effects').get()).toEqual({
    n: 0,
  })
}, 60000)
