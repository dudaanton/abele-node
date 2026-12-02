// node --expose-gc --import tsx scripts/soak-repository-resources.ts
// Logical watcher leases are faked; no native FSEvents or provider is started.
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { NodeCore } from '../packages/node-core/src/index.js'
import { WatchService } from '../packages/node-core/src/watch-service.js'

const root = mkdtempSync(resolve('.scratch/repository-soak-'))
const git = existsSync('/Library/Developer/CommandLineTools/usr/bin/git')
  ? '/Library/Developer/CommandLineTools/usr/bin/git'
  : '/usr/bin/git'
let core: NodeCore | undefined
let leases = 0
try {
  const repo = join(root, 'repo')
  mkdirSync(repo)
  for (const args of [
    ['init', '-b', 'main'],
    ['config', 'user.name', 'Fixture'],
    ['config', 'user.email', 'fixture@example.invalid'],
  ]) {
    const result = spawnSync(git, args, { cwd: repo, encoding: 'utf8' })
    if (result.status !== 0) throw new Error(result.stderr)
  }
  writeFileSync(join(repo, 'a.txt'), 'fixture')
  for (const args of [
    ['add', '.'],
    ['commit', '-m', 'fixture'],
  ]) {
    const result = spawnSync(git, args, { cwd: repo, encoding: 'utf8' })
    if (result.status !== 0) throw new Error(result.stderr)
  }
  core = new NodeCore(join(root, 'state'))
  Object.defineProperty(core.resources.git, 'executable', { value: git })
  Object.defineProperty(core.resources, 'watchers', {
    value: new WatchService({
      platform: 'linux',
      native: () => {
        leases++
        const emitter = new EventEmitter()
        let closed = false
        return Object.assign(emitter, {
          ready: true,
          close() {
            if (!closed) leases--
            closed = true
            emitter.removeAllListeners()
          },
        })
      },
    }),
  })
  const actor = core.authority.authenticate(core.createToken('soak').token)
  let op = 0
  const request = async (method: string, params: unknown) =>
    core!.request(actor, method, params, `soak-${++op}`) as Promise<any>
  const project = await request('project.register', { path: repo, trust: 'untrusted' })
  const catalog = await request('repository.v1.worktrees', { project_id: project.project_id })
  const worktree_id = catalog.entries.find((e: any) => e.kind === 'root').worktree_id
  const sample = (stage: string) => {
    global.gc?.()
    console.log(
      JSON.stringify({
        stage,
        memory: process.memoryUsage(),
        active_resources: process.getActiveResourcesInfo(),
        leases,
        repository: core!.resources.repository.resourceStats(),
      })
    )
  }
  sample('before')
  for (let batch = 0; batch < 3; batch++) {
    for (let i = 0; i < 50; i++) {
      const { revision } = await request('repository.v1.observe', { worktree_id })
      await request('repository.v1.tree', { worktree_id, revision })
      const watch = await request('repository.v1.watch', { worktree_id, explicit_renewal: true })
      await request('repository.v1.unwatch', {
        worktree_id,
        subscription_id: watch.subscription_id,
      })
      core.resources.repository.releaseWatchers(repo)
    }
    sample(`batch-${batch + 1}`)
  }
} finally {
  if (core) {
    await core.manager.stop()
    await core.resources.stop()
    core.close()
    console.log(
      JSON.stringify({
        stage: 'stopped',
        leases,
        repository: core.resources.repository.resourceStats(),
        active_resources: process.getActiveResourcesInfo(),
      })
    )
  }
  rmSync(root, { recursive: true, force: true })
}
