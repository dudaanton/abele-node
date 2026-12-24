import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { NodeCore } from '../packages/node-core/src/index.js'

// A git write acts on what the person was shown: whatever changed since stays as it is.
const dirs: string[] = [],
  cores: NodeCore[] = []
const git = (cwd: string, ...args: string[]) => {
  const p = spawnSync('/usr/bin/git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  })
  if (p.status) throw new Error(p.stderr)
  return p.stdout.trim()
}
// Owner git reads the user's global configuration; give these fixtures an empty one.
const home = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }
beforeAll(() => {
  mkdirSync('.scratch', { recursive: true })
  const empty = mkdtempSync(resolve('.scratch/git-seen-home-'))
  dirs.push(empty)
  process.env.HOME = empty
  process.env.XDG_CONFIG_HOME = join(empty, '.config')
})
afterAll(() => {
  process.env.HOME = home.HOME
  if (home.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = home.XDG_CONFIG_HOME
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const c of cores.splice(0)) {
    await c.resources.stop()
    c.close()
  }
})
async function setup() {
  const dir = mkdtempSync(resolve('.scratch/repository-git-seen-'))
  dirs.push(dir)
  const folder = join(dir, 'folder')
  mkdirSync(folder)
  git(folder, 'init', '-q', '-b', 'trunk')
  git(folder, 'config', 'user.name', 'Fixture Owner')
  git(folder, 'config', 'user.email', 'owner@example.invalid')
  const file = (name: string) => join(folder, name)
  const write = (name: string, text: string) => writeFileSync(file(name), text)
  const read = (name: string) => readFileSync(file(name), 'utf8')
  const commit = (name: string, text: string) => {
    write(name, text)
    git(folder, 'add', '-f', name)
    git(folder, 'commit', '-qm', name)
    return git(folder, 'rev-parse', 'HEAD')
  }
  commit('sample', 'one\n')
  const core = new NodeCore(join(dir, 'state'))
  cores.push(core)
  const actor = core.authority.authenticate(core.createToken('fixture').token)
  let op = 0
  const request = async (method: string, params: Record<string, unknown>) =>
    (await core.request(actor, method, params, 'fixture-' + ++op)) as any
  const project = await request('project.register', { path: folder, trust: 'untrusted' })
  const root = (
    await request('repository.v1.worktrees', { project_id: project.project_id })
  ).entries.find((e: any) => e.kind === 'root').worktree_id
  const act = (method: string, params: Record<string, unknown> = {}) =>
    request('repository.v1.git.' + method, { worktree_id: root, ...params })
  const observe = async (params: Record<string, unknown> = {}) =>
    (await request('repository.v1.observe', { worktree_id: root, ...params })).revision
      .observation_id as string
  const discard = (observation: string, paths: string[], include_staged = true) =>
    act('discard', {
      paths,
      expected_observation_id: observation,
      include_staged,
      confirmed: true,
    })
  /** Another git client stages other content and leaves the file on disk alone. */
  const restage = (name: string, text: string, mode = '100644') => {
    const p = spawnSync('/usr/bin/git', ['hash-object', '-w', '--stdin'], {
      cwd: folder,
      input: text,
      encoding: 'utf8',
    })
    git(folder, 'update-index', '--add', '--cacheinfo', `${mode},${p.stdout.trim()},${name}`)
  }
  /** Run `then` right after the node's first git command that starts with `name`. */
  const after = (name: string, then: () => void) => {
    const service = core.resources.repositoryGit
    const run = service.git.bind(service)
    let done = false
    vi.spyOn(service, 'git').mockImplementation(async (target, args, options) => {
      const result = await run(target, args, options)
      if (args[0] === name && !done) {
        done = true
        then()
      }
      return result
    })
  }
  const head = () => git(folder, 'rev-parse', 'HEAD')
  return { folder, file, write, read, commit, git: act, observe, discard, restage, after, head }
}

for (const [name, restaged] of [
  ['content', ['staged by someone else\n']],
  ['mode', ['staged\n', '100755']],
] as [string, [string, string?]][])
  it(`refuses to discard a file whose staged ${name} was replaced since it was shown`, async () => {
    const s = await setup()
    for (const file of ['fresh', 'sample']) {
      s.write(file, 'staged\n')
      git(s.folder, 'add', file)
      s.write(file, 'edited later\n')
    }
    s.write('other', 'untracked\n')
    const seen = await s.observe()
    const before = git(s.folder, 'status', '--porcelain')
    for (const file of ['fresh', 'sample']) s.restage(file, ...restaged)
    // The status letters and the files on disk are the ones that were shown.
    expect(git(s.folder, 'status', '--porcelain')).toBe(before)
    const staged = git(s.folder, 'ls-files', '--stage')
    for (const file of ['fresh', 'sample'])
      for (const include of [true, false])
        if (file === 'sample' || include)
          await expect(s.discard(seen, ['other', file], include)).rejects.toThrow('stale_revision')
    expect(git(s.folder, 'ls-files', '--stage')).toBe(staged)
    for (const file of ['fresh', 'sample']) expect(s.read(file)).toBe('edited later\n')
    expect(existsSync(s.file('other'))).toBe(true)
    // Another path is still what it was, and a new look shows the new staged version.
    expect(await s.discard(seen, ['other'])).toMatchObject({ state: 'applied' })
    expect(await s.discard(await s.observe(), ['fresh', 'sample'])).toMatchObject({
      state: 'applied',
    })
    expect(git(s.folder, 'status', '--porcelain')).toBe('')
  })

it('discards a staged file beyond the part of a large index an observation lists', async () => {
  const s = await setup()
  // Enough long names before it that the listing stops early.
  const long = 'a'.repeat(200)
  for (let i = 0; i < 1500; i++) s.write(`${long}${i}`, '')
  git(s.folder, 'add', '.')
  git(s.folder, 'commit', '-qm', 'many')
  s.write('zfresh', 'staged\n')
  git(s.folder, 'add', 'zfresh')
  s.write('zfresh', 'edited later\n')
  const seen = await s.observe({ include_ignored: true })
  expect(await s.discard(seen, ['zfresh'])).toMatchObject({ state: 'applied' })
  s.write('zfresh', 'staged\n')
  git(s.folder, 'add', 'zfresh')
  s.write('zfresh', 'edited later\n')
  const again = await s.observe({ include_ignored: true })
  s.restage('zfresh', 'staged by someone else\n')
  await expect(s.discard(again, ['zfresh'])).rejects.toThrow('stale_revision')
})

it('keeps a file that changes while the same discard is restoring others', async () => {
  const s = await setup()
  const prepare = () => {
    s.write('sample', 'edited\n')
    s.write('loose', 'untracked\n')
    s.write('fresh', 'staged\n')
    git(s.folder, 'add', 'fresh')
  }
  prepare()
  s.after('restore', () => s.write('loose', 'written meanwhile\n'))
  expect(await s.discard(await s.observe(), ['sample', 'loose', 'fresh'])).toMatchObject({
    state: 'failed',
    code: 'git_failed',
    message: expect.stringContaining('loose'),
  })
  expect(s.read('loose')).toBe('written meanwhile\n')
  expect(git(s.folder, 'show', ':fresh')).toBe('staged')
  vi.restoreAllMocks()
  prepare()
  s.after('restore', () => s.restage('fresh', 'staged meanwhile\n'))
  expect(await s.discard(await s.observe(), ['sample', 'fresh'])).toMatchObject({
    state: 'failed',
    code: 'git_failed',
    message: expect.stringContaining('fresh'),
  })
  expect(git(s.folder, 'show', ':fresh')).toBe('staged meanwhile')
  expect(existsSync(s.file('fresh'))).toBe(true)
})

/** A branch `base` that tracks `env`, which here is an ignored file with content of its own. */
async function ignored() {
  const s = await setup()
  const initial = s.head()
  git(s.folder, 'switch', '-qc', 'base')
  const base = s.commit('env', 'theirs\n')
  git(s.folder, 'switch', '-q', 'trunk')
  writeFileSync(join(s.folder, '.git', 'info', 'exclude'), 'env\n')
  return { ...s, initial, base }
}
it('refuses to switch to a new branch over an ignored file', async () => {
  const s = await ignored()
  s.write('env', 'mine\n')
  expect(
    await s.git('create_branch', {
      name: 'topic',
      start_point: s.base,
      switch: true,
      expected_head: s.initial,
    })
  ).toMatchObject({ state: 'failed', code: 'switch_failed' })
  expect(s.read('env')).toBe('mine\n')
  expect(git(s.folder, 'branch', '--list', 'topic')).toBe('')
})
it('refuses to update from a base that would replace an ignored file', async () => {
  const s = await ignored()
  const update = (expected_head: string | null) =>
    s.git('update', { expected_head, base_ref: 'refs/heads/base' })
  const refused = {
    state: 'failed',
    code: 'update_failed',
    message: expect.stringContaining('env'),
  }
  const ours = s.commit('ours', 'ours\n')
  s.write('env', 'mine\n')
  expect(await update(ours)).toMatchObject(refused)
  expect(s.read('env')).toBe('mine\n')
  expect(s.head()).toBe(ours)
  // An ignored folder under the name of a file the base has.
  rmSync(s.file('env'))
  mkdirSync(s.file('env'))
  s.write('env/key', 'mine\n')
  expect(await update(ours)).toMatchObject(refused)
  expect(s.read('env/key')).toBe('mine\n')
  // An unborn branch is fast-forwarded; it is refused the same way.
  rmSync(s.file('env'), { recursive: true })
  git(s.folder, 'switch', '-q', '--orphan', 'unborn')
  s.write('env', 'mine\n')
  expect(await update(null)).toMatchObject(refused)
  expect(s.read('env')).toBe('mine\n')
  // Without the file in the way both work.
  rmSync(s.file('env'))
  expect(await update(null)).toMatchObject({ state: 'updated', strategy: 'fast-forward' })
  git(s.folder, 'switch', '-q', 'trunk')
  expect(await update(ours)).toMatchObject({ state: 'updated', strategy: 'rebase' })
  expect(s.read('env')).toBe('theirs\n')
})
it('refuses to replay a commit that would replace an ignored file on the way', async () => {
  const s = await setup()
  git(s.folder, 'switch', '-qc', 'base')
  s.commit('base', 'base\n')
  git(s.folder, 'switch', '-q', 'trunk')
  s.commit('env', 'committed once\n')
  git(s.folder, 'rm', '-q', 'env')
  git(s.folder, 'commit', '-qm', 'untrack')
  writeFileSync(join(s.folder, '.git', 'info', 'exclude'), 'env\n')
  s.write('env', 'mine\n')
  const ours = s.head()
  expect(await s.git('update', { expected_head: ours, base_ref: 'refs/heads/base' })).toMatchObject(
    {
      state: 'failed',
      code: 'update_failed',
      message: expect.stringContaining('env'),
    }
  )
  expect(s.read('env')).toBe('mine\n')
  expect(s.head()).toBe(ours)
})
it('does not rebase another branch that was checked out during the fetch', async () => {
  const s = await setup()
  const initial = s.head()
  git(s.folder, 'switch', '-qc', 'base')
  s.commit('base', 'base\n')
  git(s.folder, 'switch', '-qc', 'theirs', initial)
  const theirs = s.commit('theirs', 'theirs\n')
  git(s.folder, 'switch', '-q', 'trunk')
  const ours = s.commit('ours', 'ours\n')
  git(s.folder, 'remote', 'add', 'origin', s.folder)
  s.after('fetch', () => git(s.folder, 'switch', '-q', 'theirs'))
  expect(
    await s.git('update', { expected_head: ours, base_ref: 'refs/remotes/origin/base' })
  ).toMatchObject({ state: 'failed', code: 'update_failed' })
  expect(git(s.folder, 'rev-parse', 'theirs')).toBe(theirs)
  expect(git(s.folder, 'rev-parse', 'trunk')).toBe(ours)
})

it('unstages and commits only the staged version of the observation it is given', async () => {
  const s = await setup()
  mkdirSync(s.file('folder'))
  for (const file of ['sample', 'folder/fresh']) {
    s.write(file, 'staged\n')
    git(s.folder, 'add', file)
  }
  const expected_head = s.head()
  const seen = await s.observe()
  const unstage = (observation: string, params: Record<string, unknown>) =>
    s.git('unstage', { expected_head, expected_observation_id: observation, ...params })
  const commit = (observation: string) =>
    s.git('commit', { expected_head, expected_observation_id: observation, message: 'work' })
  s.restage('folder/fresh', 'staged by someone else\n')
  const staged = git(s.folder, 'ls-files', '--stage')
  for (const params of [{ all: true }, { paths: ['folder/fresh'] }, { paths: ['folder'] }])
    await expect(unstage(seen, params)).rejects.toThrow('stale_revision')
  await expect(commit(seen)).rejects.toThrow('stale_revision')
  await expect(commit('not-an-observation')).rejects.toThrow('stale_revision')
  expect(git(s.folder, 'ls-files', '--stage')).toBe(staged)
  expect(s.head()).toBe(expected_head)
  // Another path is still the one that was shown.
  expect(await unstage(seen, { paths: ['sample'] })).toMatchObject({ state: 'applied' })
  // Something staged since is not part of what was shown either.
  const again = await s.observe()
  git(s.folder, 'add', 'sample')
  await expect(commit(again)).rejects.toThrow('stale_revision')
  // Edits that are not staged do not matter, and without an observation nothing changes.
  const last = await s.observe()
  s.write('folder/fresh', 'edited later\n')
  expect(await commit(last)).toMatchObject({ state: 'committed', parent: expected_head })
  expect(git(s.folder, 'show', 'HEAD:folder/fresh')).toBe('staged by someone else')
  git(s.folder, 'add', 'folder/fresh')
  expect(await s.git('unstage', { expected_head: s.head(), all: true })).toMatchObject({
    state: 'applied',
  })
})

it('keeps an untracked file that another client stages while the same discard restores others', async () => {
  const s = await setup()
  s.write('sample', 'edited\n')
  s.write('loose', 'untracked\n')
  const seen = await s.observe()
  // Staging leaves the file on disk, and its metadata, as they were.
  s.after('restore', () => git(s.folder, 'add', 'loose'))
  expect(await s.discard(seen, ['sample', 'loose'])).toMatchObject({
    state: 'failed',
    code: 'git_failed',
    message: expect.stringContaining('loose'),
  })
  expect(s.read('loose')).toBe('untracked\n')
  expect(git(s.folder, 'status', '--porcelain')).toBe('A  loose')
})

it('refuses to unstage a folder that a file was moved out of since it was shown', async () => {
  const s = await setup()
  for (const folder of ['from', 'to']) mkdirSync(s.file(folder))
  s.commit('from/moved', 'moved\n')
  s.write('from/fresh', 'staged\n')
  git(s.folder, 'add', 'from/fresh')
  const unstage = async (observation: string) =>
    s.git('unstage', {
      expected_head: s.head(),
      expected_observation_id: observation,
      paths: ['from'],
    })
  const seen = await s.observe()
  git(s.folder, 'mv', 'from/moved', 'to/moved')
  const staged = git(s.folder, 'status', '--porcelain')
  expect(staged).toContain('R  from/moved -> to/moved')
  await expect(unstage(seen)).rejects.toThrow('stale_revision')
  expect(git(s.folder, 'status', '--porcelain')).toBe(staged)
  // Once the move is part of what was shown, the folder can be unstaged.
  expect(await unstage(await s.observe())).toMatchObject({ state: 'applied' })
})

it('updates a branch that is already on its base, whatever its own commits added on the way', async () => {
  const s = await setup()
  git(s.folder, 'branch', 'base')
  s.commit('env', 'committed once\n')
  git(s.folder, 'rm', '-q', 'env')
  git(s.folder, 'commit', '-qm', 'untrack')
  writeFileSync(join(s.folder, '.git', 'info', 'exclude'), 'env\n')
  s.write('env', 'mine\n')
  const ours = s.head()
  const update = (expected_head: string) =>
    s.git('update', { expected_head, base_ref: 'refs/heads/base' })
  expect(await update(ours)).toMatchObject({
    state: 'updated',
    strategy: 'rebase',
    head: ours,
    changed: false,
  })
  expect(s.read('env')).toBe('mine\n')
  // A merge on the way is replayed as single commits even on the same base, so it still counts.
  git(s.folder, 'switch', '-qc', 'side')
  s.commit('side', 'side\n')
  git(s.folder, 'switch', '-q', 'trunk')
  git(s.folder, 'merge', '-q', '--no-ff', '-m', 'merge', 'side')
  const merged = s.head()
  expect(await update(merged)).toMatchObject({ state: 'failed', code: 'update_failed' })
  expect(s.read('env')).toBe('mine\n')
  expect(s.head()).toBe(merged)
})

it('still replays from the fork point when the base is an ancestor of the branch', async () => {
  const s = await setup()
  const initial = s.head()
  // The remote branch was rewound: the branch was made from a commit it no longer has.
  git(s.folder, 'branch', 'base')
  git(s.folder, 'remote', 'add', 'origin', s.folder)
  git(s.folder, 'switch', '-q', 'base')
  s.commit('dropped', 'dropped\n')
  git(s.folder, 'fetch', '-q', 'origin')
  git(s.folder, 'switch', '-qC', 'trunk')
  const ours = s.commit('ours', 'ours\n')
  git(s.folder, 'branch', '-f', 'base', initial)
  const updated = await s.git('update', {
    expected_head: ours,
    base_ref: 'refs/remotes/origin/base',
  })
  expect(updated).toMatchObject({ state: 'updated', base_commit: initial, changed: true })
  expect(git(s.folder, 'log', '--format=%s', `${initial}..HEAD`)).toBe('ours')
})
