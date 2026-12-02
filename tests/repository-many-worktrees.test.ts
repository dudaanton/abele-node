import { it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { NodeCore } from '../packages/node-core/src/index.js'
import { WatchService } from '../packages/node-core/src/watch-service.js'
import { WorktreeMonitor } from '../packages/node-core/src/worktree-monitor.js'

it('releases a native watch handle after a watch error', () => {
  const handle = new EventEmitter() as EventEmitter & { ready: boolean; close: () => void }
  let closed = 0
  handle.ready = true
  handle.close = () => {
    closed++
  }
  const monitor = new WorktreeMonitor('/fixture', '/fixture', '/fixture', () => handle)
  handle.emit('error', new Error('EMFILE'))
  expect(closed).toBe(1)
  monitor.close()
})

it('retries a watch rejected during backoff without evicting the monitor', async () => {
  let attempts = 0
  let closed = 0
  const monitor = new WorktreeMonitor(
    '/fixture',
    '/fixture',
    '/fixture',
    () => {
      attempts++
      if (attempts === 1) throw new Error('watch_resource_backoff')
      return Object.assign(new EventEmitter(), { ready: true, close: () => closed++ })
    },
    10
  )
  try {
    expect(monitor.reliable).toBe(false)
    const deadline = Date.now() + 1000
    while (!monitor.reliable && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 5))
    expect(monitor.reliable).toBe(true)
    expect(attempts).toBe(2)
    expect(monitor.generation).toBeGreaterThan(0)
  } finally {
    monitor.close()
  }
  expect(closed).toBe(1)
})

const gitBin = existsSync('/Library/Developer/CommandLineTools/usr/bin/git')
  ? '/Library/Developer/CommandLineTools/usr/bin/git'
  : '/usr/bin/git'

it(
  'reuses monitors while an editor cycles through twelve linked worktrees',
  { timeout: 60000 },
  async () => {
    const root = mkdtempSync(resolve('.scratch/many-worktrees-'))
    const repo = join(root, 'repo')
    mkdirSync(repo)
    const git = (...args: string[]) => {
      const result = spawnSync(gitBin, args, { cwd: repo, encoding: 'utf8' })
      if (result.status !== 0) throw new Error(result.stderr)
    }
    let core: NodeCore | undefined
    try {
      git('init', '-b', 'main')
      git('config', 'user.name', 'Fixture')
      git('config', 'user.email', 'fixture@example.invalid')
      writeFileSync(join(repo, 'a.txt'), 'a')
      git('add', '.')
      git('commit', '-m', 'fixture')
      for (let i = 0; i < 11; i++)
        git('worktree', 'add', '-b', `linked-${i}`, join(root, `tree-${i}`))
      core = new NodeCore(join(root, 'state'))
      Object.defineProperty(core.resources.git, 'executable', { value: gitBin })
      let opens = 0
      Object.defineProperty(core.resources, 'watchers', {
        value: new WatchService({
          platform: 'linux',
          native: () => {
            opens++
            const handle = new EventEmitter()
            return Object.assign(handle, {
              ready: true,
              close() {
                handle.removeAllListeners()
              },
            })
          },
        }),
      })
      const actor = core.authority.authenticate(core.createToken('fixture').token)
      let op = 0
      const request = (method: string, params: unknown) =>
        core!.request(actor, method, params, `op-${++op}`) as Promise<any>
      const project = await request('project.register', { path: repo, trust: 'untrusted' })
      await request('project.repository_settings', {
        project_id: project.project_id,
        external_read: true,
      })
      const catalog = await request('repository.v1.worktrees', { project_id: project.project_id })
      const ids = catalog.entries.map((entry: any) => entry.worktree_id)
      expect(ids).toHaveLength(12)
      for (const id of ids) await request('repository.v1.observe', { worktree_id: id })
      const first = opens
      for (const id of ids) await request('repository.v1.observe', { worktree_id: id })
      expect(opens).toBe(first)
      expect(core.resources.repository.resourceStats()).toMatchObject({
        monitors: 12,
        monitor_starts: 12,
        monitor_evictions: 0,
      })
    } finally {
      if (core) {
        await core.manager.stop()
        await core.resources.stop()
        core.close()
      }
      rmSync(root, { recursive: true, force: true })
    }
  }
)
