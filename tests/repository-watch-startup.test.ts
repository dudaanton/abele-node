import { afterEach, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { NodeCore } from '../packages/node-core/src/index.js'
import { WatchService } from '../packages/node-core/src/watch-service.js'

const fixtures: { dir: string; core: NodeCore }[] = []
afterEach(async () => {
  for (const { dir, core } of fixtures.splice(0)) {
    await core.resources.stop()
    core.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  'validates observations captured before watcher readiness (include_ignored=%s, changed=%s)',
  async (include_ignored, changed) => {
    const dir = mkdtempSync(resolve('.scratch/watch-startup-'))
    const repo = join(dir, 'repo')
    mkdirSync(repo)
    const executable = existsSync('/Library/Developer/CommandLineTools/usr/bin/git')
      ? '/Library/Developer/CommandLineTools/usr/bin/git'
      : '/usr/bin/git'
    const git = (...args: string[]) => {
      const result = spawnSync(executable, args, { cwd: repo, encoding: 'utf8' })
      if (result.status !== 0) throw new Error(result.stderr)
    }
    git('init', '-b', 'trunk')
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    writeFileSync(join(repo, 'file'), 'before')
    mkdirSync(join(repo, 'nested'))
    writeFileSync(join(repo, 'nested/file'), 'before')
    git('add', '.')
    git('commit', '-m', 'fixture')
    const core = new NodeCore(join(dir, 'state'))
    fixtures.push({ dir, core })
    const handles: EventEmitter[] = []
    Object.defineProperty(core.resources, 'watchers', {
      value: new WatchService({
        platform: 'linux',
        native: () => {
          const handle = new EventEmitter()
          handles.push(handle)
          return Object.assign(handle, {
            ready: false,
            close() {
              handle.removeAllListeners()
            },
          })
        },
      }),
    })
    Object.defineProperty(core.resources.git, 'executable', { value: executable })
    const actor = core.authority.authenticate(core.createToken('fixture').token)
    let op = 0
    const request = async (method: string, params: unknown) =>
      (await core.request(actor, 'repository.v1.' + method, params, `startup-${++op}`)) as any
    const project = (await core.request(
      actor,
      'project.register',
      { path: repo, trust: 'untrusted' },
      'register'
    )) as any
    const worktree_id = (await request('worktrees', { project_id: project.project_id })).entries[0]
      .worktree_id
    const first = await request('observe', { worktree_id, include_ignored })
    expect(handles.length).toBeGreaterThan(0)
    // The root page cannot detect this edit through its own entries' metadata:
    // editing an existing child leaves the nested directory's timestamps alone.
    if (changed) writeFileSync(join(repo, 'nested/file'), 'changed without a hint during startup')
    // Complete asynchronous startup without delivering any change hints.
    for (const handle of handles) handle.emit('ready')
    if (changed) {
      await expect(request('tree', { worktree_id, revision: first.revision })).rejects.toThrow(
        'stale_revision'
      )
      return
    }
    expect(
      (await request('tree', { worktree_id, revision: first.revision })).entries
    ).toContainEqual(expect.objectContaining({ path: 'file' }))

    // Re-armed snapshots must still reject a real edit with no delivered hint.
    writeFileSync(join(repo, 'file'), 'after')
    await expect(
      request('blob', { worktree_id, revision: first.revision, path: 'file' })
    ).rejects.toThrow('stale_revision')
  }
)
