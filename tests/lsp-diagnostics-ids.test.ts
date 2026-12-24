import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { NodeCore } from '../packages/node-core/src/index.js'

it('publishes diagnostics under every id a folder was opened by', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lsp-ids-')))
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  const git = (...args: string[]) => {
    const result = spawnSync('/usr/bin/git', args, { cwd: repo, encoding: 'utf8' })
    if (result.status !== 0) throw new Error(result.stderr)
  }
  git('init', '-b', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  writeFileSync(join(repo, 'a.ts'), 'let a = 1')
  git('add', '.')
  git('commit', '-m', 'fixture')
  const core = new NodeCore(join(dir, 'state'))
  try {
    const actor = core.authority.authenticate(core.createToken('fixture').token)
    const rpc = async (method: string, params: unknown) =>
      (await core.request(actor, method, params, crypto.randomUUID())) as any
    const { project_id } = await rpc('project.register', { path: repo, trust: 'trusted' })
    const [{ workspace_id }] = await rpc('workspace.list', { project_id })
    const [{ worktree_id }] = (await rpc('repository.v1.worktrees', { project_id })).entries
    const { lsp } = core.resources
    // An editor by the worktree, then an agent's turn by the workspace, twice.
    lsp.root(worktree_id, true)
    lsp.root(workspace_id)
    lsp.root(workspace_id)
    const { options } = lsp.service as any
    options.diagnostics(repo, 'a.ts', [])
    options.error(repo, 'stopped')
    const events = core.read('catalog', 0).filter((e) => e.type.startsWith('lsp.'))
    for (const type of ['lsp.diagnostics', 'lsp.status'])
      expect(
        events
          .filter((e) => e.type === type)
          .map(({ data }: any) => [data.workspace_id, data.worktree_id])
      ).toEqual([
        [undefined, worktree_id],
        [workspace_id, undefined],
      ])
  } finally {
    await core.resources.stop()
    core.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
