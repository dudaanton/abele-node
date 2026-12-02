// node --expose-gc --import tsx scripts/soak-owner-workload.ts
// Uses only temporary repositories, a fake command child, and a fake ESLint server.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { NodeCore } from '../packages/node-core/src/index.js'
import { LspService } from '../packages/node-core/src/lsp/service.js'

const root = mkdtempSync(resolve('.scratch/owner-soak-'))
const gitBin = existsSync('/Library/Developer/CommandLineTools/usr/bin/git')
  ? '/Library/Developer/CommandLineTools/usr/bin/git'
  : '/usr/bin/git'
const repos: { root: string; trees: string[]; project: string; targets: string[] }[] = []
let core: NodeCore | undefined
let lsp: LspService | undefined
let seq = 0
let stale = 0
const methodTimings = new Map<string, { calls: number; milliseconds: number }>()
const shellGit = (cwd: string, ...args: string[]) => {
  const result = spawnSync(gitBin, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  })
  if (result.status !== 0) throw new Error(result.stderr)
}
const sample = (stage: string) => {
  global.gc?.()
  const fileSize = (name: string) => {
    try {
      return statSync(join(root, 'state', name)).size
    } catch {
      return null
    }
  }
  const resources = core
    ? {
        repository: core.resources.repository.resourceStats(),
        watchers: core.resources.watchers.resourceStats(),
        manager: core.manager.resourceStats(),
        lsp: lsp?.resourceStats(),
      }
    : null
  console.log(
    JSON.stringify({
      stage,
      seconds: performance.now() / 1000,
      memory: process.memoryUsage(),
      active_resources: process.getActiveResourcesInfo(),
      cpu: process.cpuUsage(),
      stale,
      sqlite_bytes: fileSize('node.sqlite'),
      wal_bytes: fileSize('node.sqlite-wal'),
      resources,
    })
  )
}
try {
  for (let r = 0; r < 3; r++) {
    const repo = join(root, `repo-${r}`)
    mkdirSync(repo)
    shellGit(repo, 'init', '-b', 'main')
    shellGit(repo, 'config', 'user.name', 'Fixture')
    shellGit(repo, 'config', 'user.email', 'fixture@example.invalid')
    writeFileSync(join(repo, 'main.ts'), 'export const n = 0\n')
    shellGit(repo, 'add', '.')
    shellGit(repo, 'commit', '-m', 'fixture')
    const trees = [repo]
    for (let w = 0; w < 4; w++) {
      const path = join(root, `repo-${r}-tree-${w}`)
      shellGit(repo, 'worktree', 'add', '-b', `branch-${w}`, path)
      trees.push(path)
    }
    repos.push({ root: repo, trees, project: '', targets: [] })
  }
  core = new NodeCore(join(root, 'state'))
  Object.defineProperty(core.resources.git, 'executable', { value: gitBin })
  const actor = core.authority.authenticate(core.createToken('owner-soak').token)
  const approver = core.authority.authenticate(core.createToken('owner-soak-approver').token)
  const request = async (method: string, params: unknown) => {
    const started = performance.now()
    try {
      return (await core!.request(actor, method, params, `soak-${++seq}`)) as any
    } finally {
      const row = methodTimings.get(method) ?? { calls: 0, milliseconds: 0 }
      row.calls++
      row.milliseconds += performance.now() - started
      methodTimings.set(method, row)
    }
  }
  for (const repo of repos) {
    const project = await request('project.register', { path: repo.root, trust: 'trusted' })
    repo.project = project.project_id
    await request('project.repository_settings', { project_id: repo.project, external_read: true })
    const catalog = await request('repository.v1.worktrees', { project_id: repo.project })
    repo.targets = catalog.entries.map((entry: any) => entry.worktree_id)
  }
  const session = await request('session.create', { provider: 'fake', title: 'owner soak' })
  const runCommand = async (kind: 'short' | 'output' | 'timeout' | 'cancel') => {
    const code =
      kind === 'short'
        ? 'process.stdout.write("ok")'
        : kind === 'output'
          ? 'process.stdout.write("x".repeat(40000))'
          : 'process.stdout.write("ready"); setInterval(() => {}, 1000)'
    const run = await request('command.v1.run', {
      session_id: session.session_id,
      worktree_id: repos[0]!.targets[0],
      argv: [process.execPath, '-e', code],
      output_bytes: 1024,
      ...(kind === 'timeout' ? { timeout_ms: 100 } : {}),
    })
    const prompt = core!.prompt(run.prompt_id)
    await core!.request(
      approver,
      'prompt.answer',
      {
        session_id: session.session_id,
        prompt_id: prompt.prompt_id,
        run_id: prompt.run_id,
        revision: prompt.revision,
        action_digest: prompt.action_digest,
        choice: 'allow',
      },
      `approve-${++seq}`
    )
    if (kind === 'cancel') {
      // Wait for output from the long-running child, then cancel its process group.
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const status = await request('command.v1.status', {
          session_id: session.session_id,
          run_id: run.run_id,
        })
        if (status.stdout.includes('ready')) break
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      await request('command.v1.cancel', { session_id: session.session_id, run_id: run.run_id })
    }
    await core!.manager.settled()
    return request('command.v1.status', { session_id: session.session_id, run_id: run.run_id })
  }
  const eslintRoot = repos[0]!.trees[0]!
  mkdirSync(join(eslintRoot, 'node_modules/eslint'), { recursive: true })
  writeFileSync(join(eslintRoot, 'node_modules/eslint/package.json'), '{}')
  lsp = new LspService(root, {
    trusted: () => true,
    check: (folder, path) => join(folder, path),
    command: (language) =>
      language === 'eslint'
        ? {
            command: process.execPath,
            args: [resolve('tests/fixtures/fake-lsp.mjs'), 'pull', '', '', '16000'],
          }
        : null,
  })
  sample('before')
  for (let round = 0; round < Number(process.env.ABELE_SOAK_ROUNDS ?? '8'); round++) {
    const started = performance.now()
    for (const repo of repos) {
      for (let w = 0; w < repo.trees.length; w++) {
        const path = repo.trees[w]!
        writeFileSync(join(path, 'main.ts'), `export const n = ${round * 100 + w}\n`)
        const id = repo.targets[w]!
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const observed = await request('repository.v1.observe', { worktree_id: id })
            await request('repository.v1.tree', { worktree_id: id, revision: observed.revision })
            await request('repository.v1.status', { worktree_id: id, revision: observed.revision })
            const base = await request('repository.v1.resolve', { worktree_id: id, ref: 'HEAD' })
            const comparison = await request('repository.v1.compare', {
              worktree_id: id,
              base,
              head: observed.revision,
            })
            if (comparison.entries[0])
              await request('repository.v1.patch', {
                worktree_id: id,
                comparison_id: comparison.comparison_id,
                path: comparison.entries[0].path,
              })
            break
          } catch (error) {
            if (!(error instanceof Error) || error.message !== 'stale_revision') throw error
            stale++
          }
        }
        const watch = await request('repository.v1.watch', {
          worktree_id: id,
          explicit_renewal: true,
        })
        await request('repository.v1.unwatch', {
          worktree_id: id,
          subscription_id: watch.subscription_id,
        })
      }
    }
    await runCommand(['short', 'output', 'timeout', 'cancel'][round % 4] as any)
    if (round === 0) await lsp.open(eslintRoot, 'main.ts')
    else await lsp.refresh(eslintRoot)
    // Let the first fake diagnostic request exceed its real 15-second deadline.
    if (round === 1) await new Promise((resolve) => setTimeout(resolve, 16000))
    sample(`round-${round + 1}; elapsed-ms=${Math.round(performance.now() - started)}`)
  }
  for (let i = 0; i < Number(process.env.ABELE_SOAK_COMMANDS ?? '24'); i++) {
    await runCommand(['short', 'output', 'timeout', 'cancel'][i % 4] as any)
    if ((i + 1) % 8 === 0) sample(`command-${i + 1}`)
  }
  console.log(
    JSON.stringify({ stage: 'method-timings', timings: Object.fromEntries(methodTimings) })
  )
} finally {
  if (lsp) await lsp.stop()
  if (core) {
    await core.manager.stop()
    await core.resources.stop()
    core.close()
  }
  sample('stopped')
  rmSync(root, { recursive: true, force: true })
}
