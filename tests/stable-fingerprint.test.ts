import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { WorktreeEntrySchema } from '../packages/node-protocol/src/repository.js'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  lstatSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  cpSync,
  rmSync,
  writeFileSync,
  renameSync,
  existsSync,
  symlinkSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { NodeCore } from '../packages/node-core/src/index.js'
import {
  stableFingerprint,
  matchesLegacyFingerprint,
} from '../packages/node-core/src/filesystem-identity.js'

const device = vi.hoisted(() => ({
  offset: 0,
  birthOffset: 0,
  overrides: new Map<string, number>(),
}))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    lstatSync: vi.fn((...args: Parameters<typeof fs.lstatSync>) => {
      const stat = fs.lstatSync(...args)
      if (!stat) return stat
      return Object.assign(stat, {
        birthtimeMs: Number(stat.birthtimeMs) + device.birthOffset,
        dev:
          typeof stat.dev === 'bigint'
            ? 16777230n + BigInt(device.offset)
            : (device.overrides.get(String(args[0])) ?? 16777230) + device.offset,
      })
    }),
  }
})
const dirs: string[] = []
const cores: NodeCore[] = []
const gitPath = existsSync('/Library/Developer/CommandLineTools/usr/bin/git')
  ? '/Library/Developer/CommandLineTools/usr/bin/git'
  : '/usr/bin/git'
const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync(gitPath, args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr)
}
afterEach(async () => {
  for (const core of cores.splice(0)) {
    await core.resources.stop()
    core.close()
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  device.offset = 0
  device.birthOffset = 0
  device.overrides.clear()
  vi.clearAllMocks()
})
for (const legacy of [false, true])
  it(`preserves linked repository access after a compatible upgrade/reboot (legacy=${legacy})`, async () => {
    const dir = mkdtempSync(resolve('.scratch/stable-'))
    dirs.push(dir)
    const repo = join(dir, 'repo'),
      linked = join(dir, 'linked')
    mkdirSync(repo)
    git(repo, 'init', '-b', 'main')
    git(repo, 'config', 'user.name', 'Fixture')
    git(repo, 'config', 'user.email', 'fixture@example.invalid')
    writeFileSync(join(repo, 'sample.txt'), 'hello')
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', 'fixture')
    git(repo, 'worktree', 'add', '-b', 'side', linked)
    let generation = 0
    const open = () => {
      const core = new NodeCore(join(dir, 'state'))
      cores.push(core)
      Object.defineProperty(core.resources.git, 'executable', { value: gitPath })
      const actor = core.authority.authenticate(core.createToken('fixture').token)
      const prefix = ++generation
      let op = 0
      const request = async (method: string, params: unknown = {}) =>
        (await core.request(actor, method, params, `op-${prefix}-${++op}`)) as any
      return { core, actor, request }
    }
    const first = open()
    const project = await first.request('project.register', { path: repo, trust: 'untrusted' })
    await first.request('project.repository_settings', {
      project_id: project.project_id,
      external_read: true,
    })
    const params = {
      project_id: project.project_id,
      include_selection: true,
      include_identity: true,
    }
    const before = await first.request('repository.v1.worktrees', params)
    const workspaces = await first.request('workspace.list', { project_id: project.project_id })
    if (legacy) {
      const stamp = (path: string) => {
        const s = lstatSync(path)
        return `${s.dev}:${s.ino}`
      }
      const pin = (path: string) =>
        createHash('sha256')
          .update(JSON.stringify([stamp(path), stamp(join(path, '.git'))]))
          .digest('hex')
      first.core.db
        .prepare('UPDATE repository_projects SET fingerprint=? WHERE project_id=?')
        .run(pin(repo), project.project_id)
      for (const entry of before.entries)
        first.core.db
          .prepare('UPDATE repository_targets SET fingerprint=? WHERE worktree_id=?')
          .run(pin(entry.identity.canonical_path), entry.worktree_id)
    }
    const root = before.entries.find((entry: any) => entry.kind === 'root')
    const fingerprint = (
      first.core.db
        .prepare('SELECT fingerprint FROM repository_targets WHERE worktree_id=?')
        .get(root.worktree_id) as { fingerprint: string }
    ).fingerprint
    const canonical_key = legacy
      ? createHash('sha256')
          .update(`${lstatSync(repo).dev}:${lstatSync(repo).ino}`)
          .digest('hex')
      : stableFingerprint([repo])
    const binding = {
      project_id: project.project_id,
      target: { kind: 'worktree', worktree_id: root.worktree_id },
      path: repo,
      fingerprint,
      canonical_key,
      generation: 'preserved',
    }
    first.core.db
      .prepare('INSERT INTO session_execution_targets VALUES(?,?,?)')
      .run('fixture-session', project.project_id, JSON.stringify(binding))
    await first.core.resources.stop()
    first.core.close()
    cores.pop()
    device.offset = legacy ? 0 : 7
    const second = open()
    const restored = second.core.resources.targets.bound('fixture-session')!
    expect(restored.generation).toBe('preserved')
    expect(second.core.resources.targets.check(restored, false).project_id).toBe(project.project_id)
    const after = await second.request('repository.v1.worktrees', params)
    expect(await second.request('workspace.list', { project_id: project.project_id })).toEqual(
      workspaces
    )
    expect(after.entries.map((e: any) => e.worktree_id)).toEqual(
      before.entries.map((e: any) => e.worktree_id)
    )
    for (const entry of after.entries) {
      expect(entry.availability).toBe('available')
      expect(
        await second.core.resources.repository.executionTarget(entry.worktree_id)
      ).toMatchObject({ path: entry.identity.canonical_path })
      const observation = await second.request('repository.v1.observe', {
        worktree_id: entry.worktree_id,
      })
      expect(
        (
          await second.request('repository.v1.tree', {
            worktree_id: entry.worktree_id,
            revision: observation.revision,
            path: '',
          })
        ).entries
      ).toContainEqual(expect.objectContaining({ path: 'sample.txt' }))
    }
    expect(
      (await second.request('project.register', { path: repo, trust: 'untrusted' })).project_id
    ).toBe(project.project_id)
    renameSync(join(repo, '.git'), join(repo, '.git-original'))
    git(repo, 'init', '-b', 'main')
    await expect(
      second.request('project.register', { path: repo, trust: 'untrusted' })
    ).rejects.toMatchObject({ code: 'stale_resource' })
    await expect(
      second.core.resources.repository.executionTarget(root.worktree_id)
    ).rejects.toMatchObject({ code: 'stale_resource' })
    rmSync(join(repo, '.git'), { recursive: true })
    renameSync(join(repo, '.git-original'), join(repo, '.git'))
    renameSync(repo, repo + '-original')
    mkdirSync(repo)
    git(repo, 'init', '-b', 'main')
    await expect(
      second.request('project.register', { path: repo, trust: 'untrusted' })
    ).rejects.toMatchObject({ code: 'stale_resource' })
    rmSync(repo, { recursive: true })
    renameSync(repo + '-original', repo)
    await second.request('project.remove', { project_id: project.project_id })
  })

it('refuses legacy hashes with a different device number', () => {
  const dir = mkdtempSync(resolve('.scratch/legacy-pin-'))
  dirs.push(dir)
  const pin = createHash('sha256')
    .update(JSON.stringify([`305419896:${lstatSync(dir).ino}`, null]))
    .digest('hex')
  expect(matchesLegacyFingerprint(pin, [dir, null])).toBe(false)
})

const legacyPin = (paths: (string | null)[]) =>
  createHash('sha256')
    .update(
      JSON.stringify(
        paths.map((path) => {
          if (path === null) return null
          const stat = lstatSync(path)
          return `${stat.dev}:${stat.ino}`
        })
      )
    )
    .digest('hex')

// Freeze the identity constraint shipped in 0.4.83, independently of today's schema.
const releasedEntry = WorktreeEntrySchema.extend({
  identity: z
    .object({
      canonical_path: z.string().max(4096),
      fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict()
    .optional(),
})

it('serves released fingerprints and accepts echoed pins without accepting another folder', async () => {
  const s = await reviewFixture()
  await s.stop(s.first.core)
  const { core, request } = s.open()
  const page = await request('repository.v1.worktrees', s.params)
  for (const entry of page.entries) releasedEntry.parse(entry)
  const root = page.entries.find((entry: any) => entry.kind === 'root')
  const session = await request('session.create', { provider: 'fake', title: 'wire pin' })
  core.db
    .prepare("UPDATE sessions SET body=json_set(body,'$.workspace_id',?) WHERE session_id=?")
    .run(root.workspace_id, session.session_id)
  const displayed = await request('session.worktree.get', {
    session_id: session.session_id,
    include_incarnation: true,
  })
  expect(displayed.incarnation).toMatch(/^[a-f0-9]{64}$/)
  const expected = { target: displayed.target, incarnation: root.identity.fingerprint }
  expect(core.resources.targets.refusal(session.session_id, expected)).toBeUndefined()
  expect(
    core.resources.targets.refusal(session.session_id, {
      ...expected,
      incarnation: 'v2:' + expected.incarnation,
    })
  ).toBeUndefined()
  const other = page.entries.find((entry: any) => entry.kind === 'external')
  expect(
    core.resources.targets.refusal(session.session_id, {
      ...expected,
      incarnation: other.identity.fingerprint,
    })
  ).toMatchObject({ code: 'target_changed' })
  expect(
    core.resources.targets.refusal(session.session_id, {
      ...expected,
      incarnation: legacyPin([s.repo, join(s.repo, '.git')]),
    })
  ).toMatchObject({ code: 'target_changed' })
  expect(
    core.db
      .prepare('SELECT fingerprint FROM repository_targets WHERE worktree_id=?')
      .get(root.worktree_id)
  ).toMatchObject({ fingerprint: 'v2:' + expected.incarnation })
})

it('round trips a plain-folder fingerprint and preserves replacement refusals', async () => {
  const dir = mkdtempSync(resolve('.scratch/plain-wire-'))
  dirs.push(dir)
  const folder = join(dir, 'folder')
  mkdirSync(folder)
  const core = new NodeCore(join(dir, 'state'))
  cores.push(core)
  const actor = core.authority.authenticate(core.createToken('owner').token)
  const project = (await core.request(
    actor,
    'project.register',
    {
      path: folder,
      trust: 'untrusted',
      exact_root: true,
    },
    'register'
  )) as any
  const workspace = (await core.request(actor, 'workspace.list', {
    project_id: project.project_id,
  })) as any[]
  const session = (await core.request(
    actor,
    'session.create',
    {
      provider: 'fake',
      title: 'plain wire',
    },
    'session'
  )) as any
  core.db
    .prepare("UPDATE sessions SET body=json_set(body,'$.workspace_id',?) WHERE session_id=?")
    .run(workspace[0].workspace_id, session.session_id)
  core.db
    .prepare('INSERT INTO workspace_leases VALUES(?,?)')
    .run(workspace[0].workspace_id, session.session_id)
  const expected = core.resources.targets.currentTarget(session.session_id)!
  expect(expected.incarnation).toMatch(/^[a-f0-9]{64}$/)
  expect(core.resources.targets.refusal(session.session_id, expected)).toBeUndefined()
  expect(
    core.resources.targets.refusal(session.session_id, {
      ...expected,
      incarnation: 'v2:' + expected.incarnation,
    })
  ).toBeUndefined()
  renameSync(folder, folder + '-old')
  mkdirSync(folder)
  expect(core.resources.targets.refusal(session.session_id, expected)).toMatchObject({
    code: 'target_changed',
  })
  expect(() => core.checkExecution(actor.installation_id, session.session_id)).toThrowError(
    expect.objectContaining({ code: 'stale_resource' })
  )
})

async function reviewFixture(symlinkGit = false) {
  const dir = mkdtempSync(resolve('.scratch/review-identity-'))
  dirs.push(dir)
  const repo = join(dir, 'repo'),
    linked = join(dir, 'linked')
  mkdirSync(repo)
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Fixture')
  git(repo, 'config', 'user.email', 'fixture@example.invalid')
  writeFileSync(join(repo, 'sample.txt'), 'hello')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'fixture')
  git(repo, 'worktree', 'add', '-b', 'side', linked)
  if (symlinkGit) {
    renameSync(join(linked, '.git'), join(linked, '.git-pointer'))
    symlinkSync(join(linked, '.git-pointer'), join(linked, '.git'))
    device.overrides.set(join(repo, '.git'), 45678)
  }
  let generation = 0
  const open = () => {
    const core = new NodeCore(join(dir, 'state'))
    cores.push(core)
    Object.defineProperty(core.resources.git, 'executable', { value: gitPath })
    const actor = core.authority.authenticate(core.createToken('owner').token)
    const prefix = ++generation
    let op = 0
    const request = async (method: string, params: unknown = {}) =>
      (await core.request(actor, method, params, `review-${prefix}-${++op}`)) as any
    return { core, request }
  }
  const stop = async (core: NodeCore) => {
    await core.resources.stop()
    core.close()
    cores.splice(cores.indexOf(core), 1)
  }
  const first = open()
  const project = await first.request('project.register', {
    path: symlinkGit ? linked : repo,
    trust: 'trusted',
  })
  await first.request('project.repository_settings', {
    project_id: project.project_id,
    external_read: true,
  })
  const params = { project_id: project.project_id, include_identity: true, include_selection: true }
  const before = await first.request('repository.v1.worktrees', params)
  first.core.db
    .prepare('UPDATE repository_projects SET fingerprint=? WHERE project_id=?')
    .run(legacyPin([project.root_path, project.git_common_dir]), project.project_id)
  for (const entry of before.entries)
    first.core.db
      .prepare('UPDATE repository_targets SET fingerprint=? WHERE worktree_id=?')
      .run(
        legacyPin([entry.identity.canonical_path, join(entry.identity.canonical_path, '.git')]),
        entry.worktree_id
      )
  return {
    dir,
    repo: project.root_path,
    linked: symlinkGit ? repo : linked,
    first,
    open,
    stop,
    project,
    params,
    before,
  }
}

it('pins a linked root workspace before discovery and refuses a replaced .git entry', async () => {
  const dir = mkdtempSync(resolve('.scratch/root-before-discovery-'))
  dirs.push(dir)
  const repo = join(dir, 'repo'),
    linked = join(dir, 'linked')
  mkdirSync(repo)
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Fixture')
  git(repo, 'config', 'user.email', 'fixture@example.invalid')
  writeFileSync(join(repo, 'sample.txt'), 'hello')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'fixture')
  git(repo, 'worktree', 'add', '-b', 'side', linked)
  const core = new NodeCore(join(dir, 'state'))
  cores.push(core)
  Object.defineProperty(core.resources.git, 'executable', { value: gitPath })
  const actor = core.authority.authenticate(core.createToken('owner').token)
  let op = 0
  const request = async (method: string, params: unknown = {}) =>
    (await core.request(actor, method, params, `root-${++op}`)) as any
  const project = await request('project.register', { path: linked, trust: 'trusted' })
  const root = (await request('workspace.list', { project_id: project.project_id }))[0]
  expect(
    core.db
      .prepare('SELECT fingerprint FROM repository_targets WHERE workspace_id=? AND active=1')
      .get(root.workspace_id)
  ).toMatchObject({
    fingerprint: stableFingerprint([linked, join(linked, '.git')]),
  })
  const session = await request('session.create', { provider: 'fake', title: 'linked root' })
  core.db
    .prepare("UPDATE sessions SET body=json_set(body,'$.workspace_id',?) WHERE session_id=?")
    .run(root.workspace_id, session.session_id)
  core.db
    .prepare('INSERT INTO workspace_leases VALUES(?,?)')
    .run(root.workspace_id, session.session_id)
  const gitEntry = join(linked, '.git')
  const pointer = readFileSync(gitEntry)
  renameSync(gitEntry, gitEntry + '-old')
  writeFileSync(gitEntry, pointer)
  expect(() => core.checkExecution(actor.installation_id, session.session_id)).toThrowError(
    expect.objectContaining({
      code: 'stale_resource',
      details: expect.objectContaining({ reason: 'folder_identity_changed' }),
    })
  )
  await expect(core.resources.targets.runtime(session.session_id)).rejects.toMatchObject({
    code: 'stale_resource',
    details: { reason: 'folder_identity_changed' },
  })
  const page = await request('repository.v1.worktrees', {
    project_id: project.project_id,
    include_identity: true,
  })
  expect(page.entries.find((entry: any) => entry.workspace_id === root.workspace_id)).toMatchObject(
    {
      availability: 'unavailable',
    }
  )
  expect(() => core.checkExecution(actor.installation_id, session.session_id)).toThrowError(
    expect.objectContaining({ code: 'stale_resource' })
  )
})

it('inspects an older root workspace before restoring a missing target pin', async () => {
  const s = await reviewFixture()
  const root = s.before.entries.find((entry: any) => entry.kind === 'root')
  s.first.core.db
    .prepare('UPDATE repository_projects SET fingerprint=? WHERE project_id=?')
    .run(stableFingerprint([s.repo, s.project.git_common_dir]), s.project.project_id)
  s.first.core.db
    .prepare('DELETE FROM repository_targets WHERE workspace_id=?')
    .run(root.workspace_id)
  const workspace = await s.first.request('workspace.get', { workspace_id: root.workspace_id })
  expect(() => s.first.core.resources.workspaces.checkIdentity(workspace)).toThrowError(
    expect.objectContaining({
      code: 'stale_resource',
      details: expect.objectContaining({ reason: 'folder_identity_changed' }),
    })
  )
  await s.first.request('repository.v1.worktrees', s.params)
  expect(
    s.first.core.db
      .prepare('SELECT fingerprint FROM repository_targets WHERE workspace_id=?')
      .get(root.workspace_id)
  ).toMatchObject({
    fingerprint: stableFingerprint([s.repo, join(s.repo, '.git')]),
  })
  s.first.core.db
    .prepare('DELETE FROM repository_targets WHERE workspace_id=?')
    .run(root.workspace_id)
  renameSync(join(s.repo, '.git'), join(s.repo, '.git-hidden'))
  await expect(s.first.core.resources.workspaces.bound(workspace)).rejects.toBeDefined()
  expect(
    s.first.core.db
      .prepare('SELECT 1 FROM repository_targets WHERE workspace_id=?')
      .get(root.workspace_id)
  ).toBeUndefined()
})

it('does not migrate a replacement volume with the same inode and another device/birth time', () => {
  const dir = mkdtempSync(resolve('.scratch/volume-replacement-'))
  dirs.push(dir)
  const old = legacyPin([dir, null])
  device.offset = 7
  device.birthOffset = 10000
  expect(matchesLegacyFingerprint(old, [dir, null])).toBe(false)
})

it('migrates each current device independently and preserves symlinked .git target IDs', async () => {
  const s = await reviewFixture(true)
  await s.stop(s.first.core)
  const second = s.open()
  const after = await second.request('repository.v1.worktrees', s.params)
  expect(after.entries.map((entry: any) => entry.worktree_id)).toEqual(
    s.before.entries.map((entry: any) => entry.worktree_id)
  )
  expect(after.entries.every((entry: any) => entry.availability === 'available')).toBe(true)
})

it('marks failed migration attempts and refuses them without filesystem retries on later startups', async () => {
  const s = await reviewFixture()
  await s.stop(s.first.core)
  device.offset = 7
  const second = s.open()
  expect(
    second.core.db
      .prepare('SELECT count(*) AS n FROM repository_identity_attempts WHERE migrated=0')
      .get()
  ).toMatchObject({ n: 2 })
  await s.stop(second.core)
  device.offset = 0 // A failed migration is final even if the old device number returns.
  vi.mocked(lstatSync).mockClear()
  s.open()
  expect(
    vi
      .mocked(lstatSync)
      .mock.calls.filter(([path]) =>
        [s.repo, s.linked, join(s.repo, '.git'), join(s.linked, '.git')].includes(String(path))
      )
  ).toEqual([])
})

for (const changedDevice of [false, true])
  it(`requires confirmation to repin and revokes old access (changedDevice=${changedDevice})`, async () => {
    const s = await reviewFixture()
    const root = s.before.entries.find((entry: any) => entry.kind === 'root')
    const session = await s.first.request('session.create', {
      provider: 'fake',
      title: 'old owner session',
    })
    s.first.core.db
      .prepare("UPDATE sessions SET body=json_set(body,'$.workspace_id',?) WHERE session_id=?")
      .run(root.workspace_id, session.session_id)
    s.first.core.db
      .prepare('INSERT INTO workspace_leases VALUES(?,?)')
      .run(root.workspace_id, session.session_id)
    const binding = {
      project_id: s.project.project_id,
      target: { kind: 'worktree', worktree_id: root.worktree_id },
      path: s.repo,
      fingerprint: legacyPin([s.repo, join(s.repo, '.git')]),
      canonical_key: createHash('sha256')
        .update(`${lstatSync(s.repo).dev}:${lstatSync(s.repo).ino}`)
        .digest('hex'),
      generation: 'old',
    }
    s.first.core.db
      .prepare('INSERT INTO session_execution_targets VALUES(?,?,?)')
      .run(session.session_id, s.project.project_id, JSON.stringify(binding))
    s.first.core.db
      .prepare('INSERT INTO execution_target_grants VALUES(?,?,?,1)')
      .run(s.project.project_id, 'worktree:' + root.worktree_id, JSON.stringify(binding))
    await s.stop(s.first.core)
    if (changedDevice) device.offset = 7
    else {
      renameSync(s.repo, s.repo + '-old')
      mkdirSync(s.repo)
      git(s.repo, 'init', '-b', 'main')
    }
    const second = s.open()
    const refusal = {
      code: 'stale_resource',
      details: {
        reason: 'folder_identity_changed',
        project_id: s.project.project_id,
        path: s.repo,
        recovery: 'confirm_re_registration',
      },
    }
    await expect(second.request('repository.v1.worktrees', s.params)).rejects.toMatchObject(refusal)
    await expect(
      second.request('workspace.list', { project_id: s.project.project_id })
    ).rejects.toMatchObject(refusal)
    await expect(
      second.request('project.register', { path: s.repo, trust: 'trusted' })
    ).rejects.toMatchObject(refusal)
    second.core.db
      .prepare('INSERT INTO execution_target_leases VALUES(?,?,?,?,?)')
      .run('active-lease', session.session_id, 'active-run', s.project.project_id, s.repo)
    await expect(
      second.request('project.register', {
        path: s.repo,
        trust: 'untrusted',
        confirm_identity_change: true,
      })
    ).rejects.toMatchObject({ code: 'resource_busy' })
    second.core.db
      .prepare('DELETE FROM execution_target_leases WHERE canonical_key=?')
      .run('active-lease')
    const replacement = await second.request('project.register', {
      path: s.repo,
      trust: 'untrusted',
      confirm_identity_change: true,
    })
    expect(replacement.project_id).not.toBe(s.project.project_id)
    expect(replacement.trust).toBe('untrusted')
    expect(second.core.resources.targets.bound(session.session_id)).toBeUndefined()
    expect(second.core.session(session.session_id).workspace_id).toBeNull()
    expect(
      second.core.db
        .prepare('SELECT 1 FROM workspace_leases WHERE session_id=?')
        .get(session.session_id)
    ).toBeUndefined()
    expect(
      second.core.db
        .prepare('SELECT 1 FROM execution_target_grants WHERE project_id=?')
        .get(s.project.project_id)
    ).toBeUndefined()
    await expect(second.request('repository.v1.worktrees', s.params)).rejects.toMatchObject({
      code: 'not_found',
    })
    expect(
      (
        await second.request('repository.v1.worktrees', { project_id: replacement.project_id })
      ).entries.every((entry: any) => entry.availability === 'available')
    ).toBe(true)
  })

it('unregisters a stale project with managed worktrees while preserving their files', async () => {
  const s = await reviewFixture()
  const row = s.first.core.db
    .prepare('SELECT body FROM workspaces WHERE project_id=?')
    .get(s.project.project_id) as { body: string }
  const managed = {
    ...JSON.parse(row.body),
    workspace_id: 'managed-review',
    kind: 'managed',
    path: s.linked,
  }
  s.first.core.db
    .prepare('INSERT INTO workspaces VALUES(?,?,?,?)')
    .run(managed.workspace_id, s.project.project_id, 'ready', JSON.stringify(managed))
  const session = await s.first.request('session.create', {
    provider: 'fake',
    title: 'idle attached session',
  })
  s.first.core.db
    .prepare("UPDATE sessions SET body=json_set(body,'$.workspace_id',?) WHERE session_id=?")
    .run(managed.workspace_id, session.session_id)
  s.first.core.db
    .prepare('INSERT INTO workspace_leases VALUES(?,?)')
    .run(managed.workspace_id, session.session_id)
  const legacy = legacyPin([s.repo, s.project.git_common_dir])
  s.first.core.db
    .prepare('UPDATE repository_projects SET fingerprint=? WHERE project_id=?')
    .run(stableFingerprint([s.repo, s.project.git_common_dir]), s.project.project_id)
  await expect(
    s.first.request('project.remove', { project_id: s.project.project_id })
  ).rejects.toMatchObject({ code: 'resource_busy' })
  s.first.core.db
    .prepare('UPDATE repository_projects SET fingerprint=? WHERE project_id=?')
    .run(legacy, s.project.project_id)
  await s.stop(s.first.core)
  device.offset = 7
  const second = s.open()
  await expect(
    second.request('project.remove', { project_id: s.project.project_id })
  ).resolves.toMatchObject({ removed: true })
  expect(existsSync(join(s.linked, 'sample.txt'))).toBe(true)
  expect(second.core.session(session.session_id).workspace_id).toBeNull()
  const replacement = await second.request('project.register', { path: s.repo, trust: 'untrusted' })
  expect(replacement.project_id).not.toBe(s.project.project_id)
})

for (const recovery of ['confirm', 'remove'])
  it(`keeps an unmigrated target refused until owner recovery (${recovery})`, async () => {
    const s = await reviewFixture()
    const external = s.before.entries.find((entry: any) => entry.kind === 'external')
    await s.stop(s.first.core)
    device.overrides.set(s.linked, 54321)
    device.overrides.set(join(s.linked, '.git'), 54321)
    const second = s.open()
    const page = await second.request('repository.v1.worktrees', s.params)
    expect(
      page.entries.find((entry: any) => entry.worktree_id === external.worktree_id)
    ).toMatchObject({ availability: 'unavailable' })
    await expect(
      second.core.resources.repository.executionTarget(external.worktree_id)
    ).rejects.toMatchObject({
      code: 'stale_resource',
      details: { reason: 'folder_identity_changed' },
    })
    await expect(
      second.request('project.register', { path: s.repo, trust: 'untrusted' })
    ).rejects.toMatchObject({
      code: 'stale_resource',
      details: { reason: 'folder_identity_changed' },
    })
    if (recovery === 'remove') {
      const row = second.core.db
        .prepare('SELECT body FROM workspaces WHERE project_id=?')
        .get(s.project.project_id) as { body: string }
      const managed = {
        ...JSON.parse(row.body),
        workspace_id: 'target-review',
        kind: 'managed',
        path: s.linked,
      }
      second.core.db
        .prepare('INSERT INTO workspaces VALUES(?,?,?,?)')
        .run(managed.workspace_id, s.project.project_id, 'ready', JSON.stringify(managed))
      await expect(
        second.request('project.remove', { project_id: s.project.project_id })
      ).resolves.toMatchObject({ removed: true })
      expect(existsSync(join(s.linked, 'sample.txt'))).toBe(true)
      return
    }
    const replacement = await second.request('project.register', {
      path: s.repo,
      trust: 'untrusted',
      confirm_identity_change: true,
    })
    expect(replacement.project_id).not.toBe(s.project.project_id)
  })

it('refuses workspace-bound execution after a legacy project pin fails migration', async () => {
  const s = await reviewFixture()
  const root = s.before.entries.find((entry: any) => entry.kind === 'root')
  const session = await s.first.request('session.create', { provider: 'fake', title: 'bound' })
  s.first.core.db
    .prepare("UPDATE sessions SET body=json_set(body,'$.workspace_id',?) WHERE session_id=?")
    .run(root.workspace_id, session.session_id)
  s.first.core.db
    .prepare('INSERT INTO workspace_leases VALUES(?,?)')
    .run(root.workspace_id, session.session_id)
  await s.stop(s.first.core)
  device.offset = 7
  const second = s.open()
  const principal = second.core.authority.authenticate(second.core.createToken('owner').token)
  const refusal = {
    code: 'stale_resource',
    details: { reason: 'folder_identity_changed', project_id: s.project.project_id },
  }
  expect(() =>
    second.core.checkExecution(principal.installation_id, session.session_id)
  ).toThrowError(
    expect.objectContaining({ ...refusal, details: expect.objectContaining(refusal.details) })
  )
  await expect(second.core.resources.targets.runtime(session.session_id)).rejects.toMatchObject(
    refusal
  )
})

for (const failure of ['project', 'target'])
  it(`refuses a managed workspace session with a stale ${failure} pin`, async () => {
    const s = await reviewFixture()
    const workspaceId = randomUUID()
    const path = join(s.first.core.resources.worktreeRoot, s.project.project_id, workspaceId)
    mkdirSync(join(s.first.core.resources.worktreeRoot, s.project.project_id), { recursive: true })
    git(s.repo, 'worktree', 'add', '-b', 'managed-review', path)
    const root = s.first.core.db
      .prepare('SELECT body FROM workspaces WHERE project_id=?')
      .get(s.project.project_id) as { body: string }
    const managed = {
      ...JSON.parse(root.body),
      workspace_id: workspaceId,
      kind: 'managed',
      state: 'ready',
      branch: 'managed-review',
      path,
    }
    s.first.core.db
      .prepare('INSERT INTO workspaces VALUES(?,?,?,?)')
      .run(workspaceId, s.project.project_id, 'ready', JSON.stringify(managed))
    s.first.core.db
      .prepare('UPDATE repository_projects SET fingerprint=? WHERE project_id=?')
      .run(stableFingerprint([s.repo, s.project.git_common_dir]), s.project.project_id)
    await s.first.request('repository.v1.worktrees', s.params)
    if (failure === 'project')
      s.first.core.db
        .prepare('UPDATE repository_projects SET fingerprint=? WHERE project_id=?')
        .run(legacyPin([s.repo, s.project.git_common_dir]), s.project.project_id)
    else
      s.first.core.db
        .prepare('UPDATE repository_targets SET fingerprint=? WHERE workspace_id=?')
        .run(legacyPin([path, join(path, '.git')]), workspaceId)
    const session = await s.first.request('session.create', { provider: 'fake', title: 'managed' })
    s.first.core.db
      .prepare("UPDATE sessions SET body=json_set(body,'$.workspace_id',?) WHERE session_id=?")
      .run(workspaceId, session.session_id)
    s.first.core.db
      .prepare('INSERT INTO workspace_leases VALUES(?,?)')
      .run(workspaceId, session.session_id)
    await s.stop(s.first.core)
    if (failure === 'project') device.offset = 7
    else {
      device.overrides.set(path, 16777237)
      device.overrides.set(join(path, '.git'), 16777237)
    }
    const second = s.open()
    const principal = second.core.authority.authenticate(second.core.createToken('owner').token)
    expect(() =>
      second.core.checkExecution(principal.installation_id, session.session_id)
    ).toThrowError(
      expect.objectContaining({
        code: 'stale_resource',
        details: expect.objectContaining({ reason: 'folder_identity_changed' }),
      })
    )
    await expect(second.core.resources.targets.runtime(session.session_id)).rejects.toMatchObject({
      code: 'stale_resource',
      details: { reason: 'folder_identity_changed' },
    })
  })

for (const state of ['queued', 'running'] as const)
  for (const kind of ['workspace.create', 'workspace.remove'] as const)
    it(`fences ${state} ${kind} during identity recovery and stale removal`, async () => {
      const s = await reviewFixture()
      const root = s.before.entries.find((entry: any) => entry.kind === 'root')
      const job = {
        job_id: randomUUID(),
        project_id: s.project.project_id,
        workspace_id: root.workspace_id,
        kind,
        state,
        phase: 'planned',
        installation_id: randomUUID(),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        error: null,
      }
      s.first.core.db
        .prepare('INSERT INTO jobs VALUES(?,?,?,?,?)')
        .run(job.job_id, job.project_id, job.workspace_id, job.state, JSON.stringify(job))
      await s.stop(s.first.core)
      device.offset = 7
      const second = s.open()
      const busy = {
        code: 'resource_busy',
        details: { holder: 'workspace_job', job_id: job.job_id, kind, state },
      }
      await expect(
        second.request('project.register', {
          path: s.repo,
          trust: 'trusted',
          confirm_identity_change: true,
        })
      ).rejects.toMatchObject(busy)
      await expect(
        second.request('project.remove', { project_id: s.project.project_id })
      ).rejects.toMatchObject(busy)
    })

it('settles a queued job whose project was already retired', async () => {
  const s = await reviewFixture()
  const root = s.before.entries.find((entry: any) => entry.kind === 'root')
  const job = {
    job_id: randomUUID(),
    project_id: s.project.project_id,
    workspace_id: root.workspace_id,
    kind: 'workspace.create',
    state: 'queued',
    phase: 'planned',
    installation_id: randomUUID(),
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    error: null,
  }
  s.first.core.db
    .prepare('INSERT INTO jobs VALUES(?,?,?,?,?)')
    .run(job.job_id, job.project_id, job.workspace_id, job.state, JSON.stringify(job))
  s.first.core.db.prepare('UPDATE projects SET registered=0 WHERE project_id=?').run(job.project_id)
  await expect(s.first.core.resources.jobs.drain()).resolves.toBeUndefined()
  expect(s.first.core.resources.jobs.get(job.job_id)).toMatchObject({
    state: 'needs_attention',
    error: 'not_found',
  })
})

async function provisionManaged(s: Awaited<ReturnType<typeof reviewFixture>>) {
  s.first.core.db
    .prepare('UPDATE repository_projects SET fingerprint=? WHERE project_id=?')
    .run(stableFingerprint([s.repo, s.project.git_common_dir]), s.project.project_id)
  const created = await s.first.request('workspace.create', {
    project_id: s.project.project_id,
    branch: 'managed-review',
  })
  await s.first.core.resources.jobs.drain()
  expect(s.first.core.resources.jobs.get(created.job_id).state).toBe('succeeded')
  const workspace = await s.first.request('workspace.get', { workspace_id: created.workspace_id })
  const page = await s.first.request('repository.v1.worktrees', s.params)
  const target = page.entries.find((entry: any) => entry.workspace_id === workspace.workspace_id)
  expect(target).toBeDefined()
  return { workspace, target }
}

it('pins a managed worktree before discovery and refuses its replacement for old sessions', async () => {
  const s = await reviewFixture()
  s.first.core.db
    .prepare('UPDATE repository_projects SET fingerprint=? WHERE project_id=?')
    .run(stableFingerprint([s.repo, s.project.git_common_dir]), s.project.project_id)
  const created = await s.first.request('workspace.create', {
    project_id: s.project.project_id,
    branch: 'before-discovery',
  })
  await s.first.core.resources.jobs.drain()
  const workspace = await s.first.request('workspace.get', { workspace_id: created.workspace_id })
  expect(s.first.core.resources.jobs.get(created.job_id).state).toBe('succeeded')
  const pin = s.first.core.db
    .prepare('SELECT fingerprint FROM repository_targets WHERE workspace_id=? AND active=1')
    .get(workspace.workspace_id) as { fingerprint: string } | undefined
  expect(pin?.fingerprint).toBe(stableFingerprint([workspace.path, join(workspace.path, '.git')]))
  const session = await s.first.request('session.create', {
    provider: 'fake',
    title: 'old managed',
  })
  s.first.core.db
    .prepare("UPDATE sessions SET body=json_set(body,'$.workspace_id',?) WHERE session_id=?")
    .run(workspace.workspace_id, session.session_id)
  s.first.core.db
    .prepare('INSERT INTO workspace_leases VALUES(?,?)')
    .run(workspace.workspace_id, session.session_id)
  git(s.repo, 'worktree', 'remove', '--force', workspace.path)
  git(s.repo, 'worktree', 'add', workspace.path, workspace.branch)
  const principal = s.first.core.authority.authenticate(s.first.core.createToken('owner').token)
  expect(() =>
    s.first.core.checkExecution(principal.installation_id, session.session_id)
  ).toThrowError(
    expect.objectContaining({
      code: 'stale_resource',
      details: expect.objectContaining({ reason: 'folder_identity_changed' }),
    })
  )
  await expect(s.first.core.resources.targets.runtime(session.session_id)).rejects.toMatchObject({
    code: 'stale_resource',
    details: { reason: 'folder_identity_changed' },
  })
})

it('inspects a legacy managed worktree before restoring its missing pin', async () => {
  const s = await reviewFixture()
  const { workspace } = await provisionManaged(s)
  s.first.core.db
    .prepare('DELETE FROM repository_targets WHERE workspace_id=?')
    .run(workspace.workspace_id)
  expect(() => s.first.core.resources.workspaces.checkIdentity(workspace)).toThrowError(
    expect.objectContaining({
      code: 'stale_resource',
      details: expect.objectContaining({ reason: 'folder_identity_changed' }),
    })
  )
  await s.first.request('repository.v1.worktrees', s.params)
  expect(
    s.first.core.db
      .prepare('SELECT fingerprint FROM repository_targets WHERE workspace_id=?')
      .get(workspace.workspace_id)
  ).toMatchObject({
    fingerprint: stableFingerprint([workspace.path, join(workspace.path, '.git')]),
  })
  s.first.core.db
    .prepare('DELETE FROM repository_targets WHERE workspace_id=?')
    .run(workspace.workspace_id)
  git(s.repo, 'worktree', 'remove', '--force', workspace.path)
  git(s.repo, 'worktree', 'add', '-b', 'wrong-managed', workspace.path)
  await s.first.request('repository.v1.worktrees', s.params)
  expect(() => s.first.core.resources.workspaces.checkIdentity(workspace)).toThrowError(
    expect.objectContaining({
      code: 'stale_resource',
      details: expect.objectContaining({ reason: 'folder_identity_changed' }),
    })
  )
  await expect(s.first.core.resources.workspaces.bound(workspace)).rejects.toBeDefined()
  expect(
    s.first.core.db
      .prepare('SELECT fingerprint FROM repository_targets WHERE workspace_id=?')
      .get(workspace.workspace_id)
  ).toMatchObject({ fingerprint: '' })
})

it('keeps a replaced managed target refused through discovery until owner confirmation', async () => {
  const s = await reviewFixture()
  const { workspace, target } = await provisionManaged(s)
  const session = await s.first.request('session.create', {
    provider: 'fake',
    title: 'old managed',
  })
  s.first.core.db
    .prepare("UPDATE sessions SET body=json_set(body,'$.workspace_id',?) WHERE session_id=?")
    .run(workspace.workspace_id, session.session_id)
  s.first.core.db
    .prepare('INSERT INTO workspace_leases VALUES(?,?)')
    .run(workspace.workspace_id, session.session_id)
  const principal = s.first.core.authority.authenticate(s.first.core.createToken('owner').token)
  s.first.core.checkExecution(principal.installation_id, session.session_id)
  git(s.repo, 'worktree', 'remove', '--force', workspace.path)
  git(s.repo, 'worktree', 'add', workspace.path, workspace.branch)
  const refusal = {
    code: 'stale_resource',
    details: { reason: 'folder_identity_changed', project_id: s.project.project_id },
  }
  expect(() =>
    s.first.core.checkExecution(principal.installation_id, session.session_id)
  ).toThrowError(
    expect.objectContaining({ ...refusal, details: expect.objectContaining(refusal.details) })
  )
  const page = await s.first.request('repository.v1.worktrees', s.params)
  expect(
    page.entries.find((entry: any) => entry.workspace_id === workspace.workspace_id)
  ).toMatchObject({
    worktree_id: target.worktree_id,
    availability: 'unavailable',
  })
  expect(() =>
    s.first.core.resources.repository.worktreeForWorkspace(workspace.workspace_id)
  ).toThrowError(
    expect.objectContaining({ ...refusal, details: expect.objectContaining(refusal.details) })
  )
  expect(() =>
    s.first.core.checkExecution(principal.installation_id, session.session_id)
  ).toThrowError(
    expect.objectContaining({ ...refusal, details: expect.objectContaining(refusal.details) })
  )
  expect(s.first.core.session(session.session_id).workspace_id).toBe(workspace.workspace_id)
  const replacement = await s.first.request('project.register', {
    path: s.repo,
    trust: 'untrusted',
    confirm_identity_change: true,
  })
  expect(replacement.project_id).not.toBe(s.project.project_id)
  expect(s.first.core.session(session.session_id).workspace_id).toBeNull()
})

it('removes a discovered managed workspace while its job is in removing state', async () => {
  const s = await reviewFixture()
  const { workspace } = await provisionManaged(s)
  const removed = await s.first.request('workspace.remove', {
    workspace_id: workspace.workspace_id,
  })
  await s.first.core.resources.jobs.drain()
  expect(s.first.core.resources.jobs.get(removed.job_id)).toMatchObject({ state: 'succeeded' })
  expect(
    await s.first.request('workspace.get', { workspace_id: workspace.workspace_id })
  ).toMatchObject({
    state: 'removed',
  })
  expect(existsSync(workspace.path)).toBe(false)
})

it('refuses a queued workspace creation after its registered Git directory was replaced', async () => {
  const s = await reviewFixture()
  s.first.core.db
    .prepare('UPDATE repository_projects SET fingerprint=? WHERE project_id=?')
    .run(stableFingerprint([s.repo, s.project.git_common_dir]), s.project.project_id)
  const created = await s.first.request('workspace.create', {
    project_id: s.project.project_id,
    branch: 'queued-before-replacement',
  })
  const workspace = await s.first.request('workspace.get', { workspace_id: created.workspace_id })
  await s.stop(s.first.core)
  renameSync(join(s.repo, '.git'), join(s.repo, '.git-old'))
  cpSync(join(s.repo, '.git-old'), join(s.repo, '.git'), { recursive: true })
  const second = s.open()
  await second.core.resources.jobs.drain()
  expect(second.core.resources.jobs.get(created.job_id)).toMatchObject({
    state: 'needs_attention',
    error: 'stale_resource',
  })
  expect(existsSync(workspace.path)).toBe(false)
  expect(
    spawnSync(gitPath, ['show-ref', '--verify', 'refs/heads/queued-before-replacement'], {
      cwd: s.repo,
    }).status
  ).not.toBe(0)
})

it('fills an unknown worktree pin after the original missing path returns', async () => {
  const s = await reviewFixture()
  s.first.core.db
    .prepare('UPDATE repository_projects SET fingerprint=? WHERE project_id=?')
    .run(stableFingerprint([s.repo, s.project.git_common_dir]), s.project.project_id)
  const other = join(s.dir, 'other')
  git(s.repo, 'worktree', 'add', '-b', 'other', other)
  renameSync(other, other + '-hidden')
  const first = await s.first.request('repository.v1.worktrees', s.params)
  const missing = first.entries.find((entry: any) => entry.path_label === 'other')
  expect(missing).toMatchObject({ availability: 'missing' })
  expect(
    s.first.core.db
      .prepare('SELECT fingerprint FROM repository_targets WHERE worktree_id=?')
      .get(missing.worktree_id)
  ).toMatchObject({ fingerprint: '' })
  renameSync(other + '-hidden', other)
  const second = await s.first.request('repository.v1.worktrees', s.params)
  expect(
    second.entries.find((entry: any) => entry.worktree_id === missing.worktree_id)
  ).toMatchObject({
    availability: 'available',
    identity: {
      canonical_path: other,
      // Catalogue identities use the released 64-hex wire representation.
      fingerprint: stableFingerprint([other, join(other, '.git')]).slice(3),
    },
  })
  expect(
    await s.first.core.resources.repository.executionTarget(missing.worktree_id)
  ).toMatchObject({
    path: other,
  })
})
