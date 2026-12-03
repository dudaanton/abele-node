import { expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { NodeCore } from '../packages/node-core/src/index.js'
import { stableFingerprint } from '../packages/node-core/src/filesystem-identity.js'

const executable = existsSync('/Library/Developer/CommandLineTools/usr/bin/git')
  ? '/Library/Developer/CommandLineTools/usr/bin/git'
  : '/usr/bin/git'

for (const method of ['repository.v1.worktrees', 'workspace.list'] as const) {
  it(
    `keeps a workspace provisioned during ${method} reconciliation`,
    { timeout: 30000 },
    async () => {
      mkdirSync('.scratch', { recursive: true })
      const dir = mkdtempSync(resolve('.scratch/catalog-race-'))
      const repo = join(dir, 'repo')
      mkdirSync(repo)
      const git = (...args: string[]) => {
        const result = spawnSync(executable, args, { cwd: repo, encoding: 'utf8' })
        if (result.status !== 0) throw new Error(result.stderr)
      }
      let core: NodeCore | undefined
      let release: (() => void) | undefined
      try {
        git('init', '-b', 'main')
        git('config', 'user.name', 'Fixture')
        git('config', 'user.email', 'fixture@example.invalid')
        writeFileSync(join(repo, 'sample.txt'), 'sample\n')
        git('add', '.')
        git('commit', '-m', 'fixture')
        core = new NodeCore(join(dir, 'state'))
        Object.defineProperty(core.resources.git, 'executable', { value: executable })
        const actor = core.authority.authenticate(core.createToken('fixture').token)
        let operation = 0
        const request = (name: string, params: unknown) =>
          core!.request(actor, name, params, `fixture-${++operation}`) as Promise<any>
        const project = await request('project.register', { path: repo, trust: 'trusted' })
        const original = core.resources.git.run.bind(core.resources.git)
        let reached!: () => void
        const paused = new Promise<void>((resolve) => (reached = resolve))
        const gate = new Promise<void>((resolve) => (release = resolve))
        let held = false
        core.resources.git.run = async (path, command, ...rest) => {
          const result = await original(path, command, ...rest)
          if (
            !held &&
            path === repo &&
            command.kind === (method === 'workspace.list' ? 'worktrees' : 'status')
          ) {
            held = true
            reached()
            await gate
          }
          return result
        }
        const scan = request(method, { project_id: project.project_id, limit: 256 })
        await paused
        const job = await request('workspace.create', {
          project_id: project.project_id,
          base_ref: 'HEAD',
        })
        await core.resources.jobs.drain()
        const workspace = core.resources.workspaces.get(job.workspace_id)
        expect(workspace.state).toBe('ready')
        core.resources.workspaces.checkIdentity(workspace)
        release?.()
        await scan
        const target = core.db
          .prepare('SELECT active, fingerprint FROM repository_targets WHERE workspace_id=?')
          .get(job.workspace_id) as { active: number; fingerprint: string }
        expect(target.active).toBe(1)
        expect(target.fingerprint).toBe(
          stableFingerprint([workspace.path, join(workspace.path, '.git')])
        )
        expect(core.resources.workspaces.get(job.workspace_id).state).toBe('ready')
        core.resources.workspaces.checkIdentity(workspace)
        git('worktree', 'remove', workspace.path)
        await request('repository.v1.worktrees', { project_id: project.project_id, limit: 256 })
        expect(core.resources.workspaces.get(job.workspace_id).state).toBe('removed')
        expect(
          (
            core.db
              .prepare('SELECT active FROM repository_targets WHERE workspace_id=?')
              .get(job.workspace_id) as { active: number }
          ).active
        ).toBe(0)
        expect(() => core!.resources.workspaces.checkIdentity(workspace)).toThrow(
          'Folder identity changed'
        )
      } finally {
        release?.()
        if (core) {
          await core.resources.stop()
          core.close()
        }
        rmSync(dir, { recursive: true, force: true })
      }
    }
  )
}
