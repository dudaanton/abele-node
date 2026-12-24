import { afterEach, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  symlinkSync,
  rmSync,
  renameSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { NodeCore } from '../packages/node-core/src/index.js'
import { FrameCodec, ChannelError } from '@abele/channel-protocol'
import { RelativePathSchema, type DiffSnapshot } from '../packages/node-protocol/src/files.js'

const roots: string[] = [],
  cores: NodeCore[] = []
function git(cwd: string, ...args: string[]) {
  return fixtureGit(cwd, args)
}
function fixtureGit(
  cwd: string,
  args: string[],
  input?: string,
  executable = '/usr/bin/git',
  timeoutMs = 5000
): Promise<string> {
  // A synchronous child blocks Vitest's watchdog as well as the test. Keep its
  // pipes asynchronous (including large hash-object input), kill on deadline,
  // and reject spawn errors/signals as well as nonzero exit codes.
  return new Promise((resolve, reject) => {
    const child = execFile(
      executable,
      [
        '--no-pager',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'init.templateDir=',
        ...args,
      ],
      {
        cwd,
        encoding: 'utf8',
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
          ),
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
        },
      },
      (error, stdout, stderr) => {
        if (error) {
          const reason =
            error.killed && error.signal === 'SIGKILL'
              ? `deadline (${timeoutMs}ms), signal SIGKILL`
              : `failed (code ${error.code}, signal ${error.signal})`
          reject(new Error(`fixture Git ${args[0]} ${reason}: ${stderr}`, { cause: error }))
        } else resolve(stdout.trim())
      }
    )
    child.stdin!.on('error', () => {}) // Early child exit is reported by execFile.
    child.stdin!.end(input)
  })
}
async function setup(managed = false) {
  mkdirSync('.scratch', { recursive: true })
  const dir = mkdtempSync(resolve('.scratch/files-'))
  roots.push(dir)
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  await git(repo, 'init', '-b', 'main')
  await git(repo, 'config', 'user.name', 'Fixture')
  await git(repo, 'config', 'user.email', 'fixture@example.invalid')
  writeFileSync(join(repo, 'sample.txt'), 'one\ntwo\nthree\n')
  writeFileSync(join(repo, '.gitignore'), 'ignored\n')
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-m', 'fixture')
  const core = new NodeCore(join(dir, 'state'))
  cores.push(core)
  const actor = core.authority.authenticate(core.createToken('fixture').token)
  let op = 0
  const request = async (method: string, params: unknown = {}, id = 'op-' + ++op) =>
    Promise.resolve(core.request(actor, method, params, id))
  const project = (await request('project.register', { path: repo, trust: 'untrusted' })) as {
    project_id: string
  }
  let w = (
    (await request('workspace.list', { project_id: project.project_id })) as {
      workspace_id: string
      path: string
    }[]
  )[0]!
  if (managed) {
    const job = (await request('workspace.create', { project_id: project.project_id })) as {
      workspace_id: string
    }
    await core.resources.jobs.drain()
    w = (await request('workspace.get', { workspace_id: job.workspace_id })) as typeof w
  }
  return { core, request, dir, repo: w.path, workspace_id: w.workspace_id, actor }
}
afterEach(async () => {
  for (const c of cores.splice(0)) {
    await c.resources.stop()
    c.close()
  }
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true })
})
it('bounds a stalled fixture Git command and reports the command and termination signal', async () => {
  const dir = mkdtempSync(resolve('.scratch/fixture-git-'))
  roots.push(dir)
  const executable = join(dir, 'git.mjs')
  writeFileSync(executable, `#!${process.execPath}\nsetTimeout(() => process.exit(0), 1000)\n`)
  chmodSync(executable, 0o700)
  await expect(fixtureGit(dir, ['init'], undefined, executable, 100)).rejects.toThrow(
    /fixture Git init.*deadline.*SIGKILL/
  )
  await expect(fixtureGit(dir, ['status'], undefined, join(dir, 'missing-git'))).rejects.toThrow(
    /fixture Git status.*ENOENT/
  )
})
it('accepts saved review context when the current patch exceeds the capture limit', async () => {
  const s = await setup(true)
  const session = (await s.request('session.create', {
    title: 'Saved review',
    workspace_id: s.workspace_id,
  })) as { session_id: string }
  writeFileSync(join(s.repo, 'sample.txt'), 'one\nnew\nthree\n')
  const snap = (await s.request('workspace.diff.capture', {
    workspace_id: s.workspace_id,
    mode: 'head',
  })) as DiffSnapshot
  writeFileSync(join(s.repo, 'sample.txt'), 'x'.repeat(9 * 1024 * 1024))
  await expect(
    s.request('workspace.diff.capture', { workspace_id: s.workspace_id, mode: 'head' })
  ).rejects.toThrow('output_limit')
  const params = {
    session_id: session.session_id,
    observed_seq: s.core.head(session.session_id),
    anchors: [
      {
        node_id: s.core.node_id,
        workspace_id: s.workspace_id,
        diff_id: snap.diff_id,
        path: 'sample.txt',
        side: 'new',
        start_line: 2,
        end_line: 2,
        context_hash: createHash('sha256').update('new').digest('hex'),
        comment: 'Keep the saved context',
      },
    ],
  }
  const receipt = await s.request('review.submit', params, 'saved-review')
  expect(receipt).toMatchObject({ stale: [true] })
  expect(await s.request('review.submit', params, 'saved-review')).toEqual(receipt)
  expect(
    s.core.read(session.session_id, 0).filter((e) => e.type === 'input.accepted')
  ).toHaveLength(1)
  await expect(
    s.request('review.submit', {
      ...params,
      anchors: [{ ...params.anchors[0], context_hash: '0'.repeat(64) }],
    })
  ).rejects.toThrow('invalid_anchor')
  for (const code of ['unauthorized', 'storage_unavailable']) {
    vi.spyOn(s.core.resources.views, 'capture').mockRejectedValueOnce(new ChannelError(code))
    await expect(s.request('review.submit', params, 'guard-' + code)).rejects.toThrow(code)
  }
  expect(
    s.core.read(session.session_id, 0).filter((e) => e.type === 'input.accepted')
  ).toHaveLength(1)
})
it('refuses a review turn with a stale displayed target before recording review events', async () => {
  const s = await setup(true)
  const session = (await s.request('session.create', { workspace_id: s.workspace_id })) as {
    session_id: string
  }
  const state = (await s.request('session.worktree.get', {
    session_id: session.session_id,
    include_incarnation: true,
  })) as any
  writeFileSync(join(s.repo, 'sample.txt'), 'one\nnew\nthree\n')
  const snap = (await s.request('workspace.diff.capture', {
    workspace_id: s.workspace_id,
    mode: 'head',
  })) as DiffSnapshot
  const params = {
    session_id: session.session_id,
    observed_seq: 0,
    expected_target: { target: state.target, incarnation: 'stale' },
    anchors: [
      {
        node_id: s.core.node_id,
        workspace_id: s.workspace_id,
        diff_id: snap.diff_id,
        path: 'sample.txt',
        side: 'new',
        start_line: 2,
        end_line: 2,
        context_hash: createHash('sha256').update('new').digest('hex'),
        comment: 'Check this',
      },
    ],
  }
  const receipt = await s.request('review.submit', params, 'guarded-review')
  expect(receipt).toEqual({
    code: 'target_changed',
    current_target: { target: state.target, incarnation: state.incarnation },
  })
  const capture = s.core.resources.views.capture.bind(s.core.resources.views)
  vi.spyOn(s.core.resources.views, 'capture').mockImplementationOnce(async (...args) => {
    await s.request('session.detach', { session_id: session.session_id })
    return capture(...args)
  })
  const matching = {
    ...params,
    expected_target: { target: state.target, incarnation: state.incarnation },
  }
  expect(await s.request('review.submit', matching, 'racing-review')).toEqual({
    code: 'target_changed',
    current_target: null,
  })
  expect(await s.request('review.submit', matching, 'detached-review')).toEqual({
    code: 'target_changed',
    current_target: null,
  })
  expect(
    s.core
      .read(session.session_id, 0)
      .some((e) => ['input.accepted', 'review.submitted'].includes(e.type))
  ).toBe(false)
})
/** Moves the fixture to the workspace of a delegation that still runs. */
async function delegate(s: Awaited<ReturnType<typeof setup>>) {
  const { project_id } = (await s.request('workspace.get', { workspace_id: s.workspace_id })) as {
    project_id: string
  }
  const grant = (await s.request('delegation.grant.create', {
    parent_id: 'parent',
    project_ids: [project_id],
    allow_fake: true,
  })) as { grant_id: string }
  const child = (await s.request('delegation.create', {
    grant_id: grant.grant_id,
    delegation_key: 'task',
    title: 'Child',
    provider: 'fake',
    text: 'work',
    project_id,
    base_ref: 'main',
  })) as { session_id: string; delegation_id: string; workspace_id: string }
  await s.core.resources.jobs.drain()
  s.workspace_id = child.workspace_id
  s.repo = (
    (await s.request('workspace.get', { workspace_id: child.workspace_id })) as { path: string }
  ).path
  return child
}
/** A chat, and a review of one changed line in it whose snapshot is held until `go` is called. */
async function slowReview(delegated = false) {
  const s = await setup(!delegated)
  const { session_id, delegation_id } = delegated
    ? await delegate(s)
    : ((await s.request('session.create', { workspace_id: s.workspace_id })) as {
        session_id: string
        delegation_id?: string
      })
  writeFileSync(join(s.repo, 'sample.txt'), 'one\nnew\nthree\n')
  const snap = (await s.request('workspace.diff.capture', {
    workspace_id: s.workspace_id,
    mode: 'head',
  })) as DiffSnapshot
  const params = {
    session_id,
    observed_seq: 0,
    anchors: [
      {
        node_id: s.core.node_id,
        workspace_id: s.workspace_id,
        diff_id: snap.diff_id,
        path: 'sample.txt',
        side: 'new',
        start_line: 2,
        end_line: 2,
        context_hash: createHash('sha256').update('new').digest('hex'),
        comment: 'Check this',
      },
    ],
  }
  let go!: () => void
  const held = new Promise<void>((r) => (go = r))
  const capture = s.core.resources.views.capture.bind(s.core.resources.views)
  const spy = vi
    .spyOn(s.core.resources.views, 'capture')
    .mockImplementationOnce(async (...args) => {
      await held
      return capture(...args)
    })
  const review = (id: string) => {
    const result = s.request('review.submit', params, id)
    result.catch(() => {})
    return result
  }
  const events = (type: string) => s.core.read(session_id, 0).filter((e) => e.type === type)
  return {
    ...s,
    session_id,
    delegation_id,
    params,
    review,
    go,
    events,
    capturing: () => vi.waitFor(() => expect(spy).toHaveBeenCalled()),
  }
}
/** The node ends while a request is still prepared; the next one opens the same state. */
async function restart(s: { core: NodeCore; dir: string }) {
  await s.core.resources.stop()
  s.core.close()
  cores.splice(cores.indexOf(s.core), 1)
  const core = new NodeCore(join(s.dir, 'state'))
  cores.push(core)
  return core
}
it('refuses a review that was still being prepared when the owner stopped the chat', async () => {
  const s = await slowReview()
  const pending = s.review('slow')
  await s.capturing()
  await s.request('session.stop', { session_id: s.session_id })
  s.go()
  await expect(pending).rejects.toThrow('owner_restart_required')
  expect(s.events('input.accepted')).toHaveLength(0)
  expect(s.core.session(s.session_id).owner_stopped).toBe(true)
  // The refusal is the receipt: asking again after a lost reply must not start it either.
  await expect(s.review('slow')).rejects.toThrow('owner_restart_required')
  expect(s.events('review.submitted')).toHaveLength(0)
  // A review written after the Stop is the owner's leave to go on, as before.
  expect(await s.review('fresh')).toMatchObject({ stale: [false] })
  expect(s.core.session(s.session_id).owner_stopped).toBe(false)
})
it('refuses a review from before a Stop even after a later message started the chat again', async () => {
  const s = await slowReview()
  const pending = s.review('slow')
  await s.capturing()
  await s.request('session.stop', { session_id: s.session_id })
  await s.request('session.send', { session_id: s.session_id, text: 'go on', observed_seq: 0 })
  s.go()
  await expect(pending).rejects.toThrow('owner_restart_required')
  expect(s.events('input.accepted')).toHaveLength(1)
})
it('refuses a review sent again after a Stop while its first request is still prepared', async () => {
  const s = await slowReview()
  const first = s.review('slow')
  await s.capturing()
  await s.request('session.stop', { session_id: s.session_id })
  await expect(s.review('slow')).rejects.toThrow('owner_restart_required')
  s.go()
  await expect(first).rejects.toThrow('owner_restart_required')
  expect(s.events('input.accepted')).toHaveLength(0)
})
it.each([false, true])(
  'refuses a review from before a Stop after a restart (chat started again: %s)',
  async (again) => {
    const s = await slowReview()
    const pending = s.review('slow')
    await s.capturing()
    await s.request('session.stop', { session_id: s.session_id })
    if (again)
      await s.request('session.send', { session_id: s.session_id, text: 'go on', observed_seq: 0 })
    const core = await restart(s)
    s.go()
    await expect(pending).rejects.toThrow()
    const review = async (id: string, params: object = s.params) =>
      core.request(s.actor, 'review.submit', params, id)
    await expect(review('slow', { ...s.params, observed_seq: 1 })).rejects.toThrow(
      'idempotency_mismatch'
    )
    await expect(review('slow')).rejects.toThrow('owner_restart_required')
    await expect(review('slow')).rejects.toThrow('owner_restart_required')
    expect(core.session(s.session_id).owner_stopped).toBe(!again)
    const types = core.read(s.session_id, 0).map((e) => e.type)
    expect(types.filter((t) => t === 'input.accepted')).toHaveLength(again ? 1 : 0)
    expect(await review('fresh')).toMatchObject({ stale: [false] })
  }
)
it('admits a review sent again after a restart when no Stop came', async () => {
  const s = await slowReview()
  const pending = s.review('slow')
  await s.capturing()
  const core = await restart(s)
  s.go()
  await expect(pending).rejects.toThrow()
  expect(await core.request(s.actor, 'review.submit', s.params, 'slow')).toMatchObject({
    stale: [false],
  })
})
it.each([false, true])(
  'refuses a review of a delegated chat that was cancelled while it was prepared (reopened: %s)',
  async (reopened) => {
    const s = await slowReview(true)
    const { delegation_id } = s
    const pending = s.review('slow')
    await s.capturing()
    await s.request('delegation.cancel', { delegation_id })
    if (reopened)
      await s.request('delegation.send', { delegation_id, text: 'go on', observed_seq: 0 })
    const inputs = s.events('input.accepted').length
    s.go()
    await expect(pending).rejects.toThrow('owner_restart_required')
    expect(s.events('input.accepted')).toHaveLength(inputs)
    expect(await s.review('fresh')).toMatchObject({ stale: [false] })
    expect(s.events('review.submitted')).toHaveLength(1)
  }
)
it('admits a slow review when the interrupt that came meanwhile was refused', async () => {
  const s = await slowReview()
  const pending = s.review('slow')
  await s.capturing()
  await expect(
    s.request('session.interrupt', { session_id: s.session_id, run_id: 'gone' })
  ).rejects.toThrow('stale_revision')
  s.go()
  expect(await pending).toMatchObject({ stale: [false] })
  expect(s.events('input.accepted')).toHaveLength(1)
})
it.each([1536, 2048])(
  'pages Git history by serialized bytes, including JSON escaping (%i repetitions)',
  async (repetitions) => {
    const s = await setup(),
      tree = await git(s.repo, 'rev-parse', 'HEAD^{tree}')
    let parent = await git(s.repo, 'rev-parse', 'HEAD')
    const subject = '"\\\\'.repeat(repetitions)
    for (let i = 0; i < 100; i++) {
      const object = `tree ${tree}\nparent ${parent}\nauthor Fixture <fixture@example.invalid> 1700000000 +0000\ncommitter Fixture <fixture@example.invalid> 1700000000 +0000\n\n${i} ${subject}\n`
      parent = await fixtureGit(s.repo, ['hash-object', '-t', 'commit', '-w', '--stdin'], object)
    }
    await git(s.repo, 'update-ref', 'refs/heads/main', parent)
    let offset = 0
    const ids: string[] = []
    while (true) {
      const page = (await s.request('workspace.log', {
        workspace_id: s.workspace_id,
        offset,
        limit: 100,
      })) as { commit: string; subject: string }[]
      expect(() =>
        FrameCodec.encode({ kind: 'response', request_id: 'history-page', result: page })
      ).not.toThrow()
      if (offset === 0) {
        expect(page.length).toBeGreaterThan(0)
        expect(page.length).toBeLessThan(100)
      }
      if (!page.length) break
      expect(
        ids.length + page.length,
        'Git history pagination must make bounded progress'
      ).toBeLessThanOrEqual(101)
      ids.push(...page.map((row) => row.commit))
      offset += page.length
    }
    expect(ids).toHaveLength(101)
    expect(new Set(ids).size).toBe(101)
  }
)
it('pages past an oversized subject with an explicit truncated preview', async () => {
  const s = await setup(),
    tree = await git(s.repo, 'rev-parse', 'HEAD^{tree}')
  let parent = await git(s.repo, 'rev-parse', 'HEAD')
  for (const subject of ['x'.repeat(600000), 'Small newest commit']) {
    const object = `tree ${tree}\nparent ${parent}\nauthor Fixture <fixture@example.invalid> 1700000000 +0000\ncommitter Fixture <fixture@example.invalid> 1700000000 +0000\n\n${subject}\n`
    parent = await fixtureGit(s.repo, ['hash-object', '-t', 'commit', '-w', '--stdin'], object)
  }
  await git(s.repo, 'update-ref', 'refs/heads/main', parent)
  const page = (await s.request('workspace.log', {
    workspace_id: s.workspace_id,
    limit: 100,
  })) as { commit: string; subject: string }[]
  expect(page).toHaveLength(3)
  expect(page[0]).toEqual({ commit: parent, subject: 'Small newest commit' })
  expect(page[1]!.subject).toContain('[subject truncated]')
  expect(Buffer.byteLength(page[1]!.subject)).toBeLessThan(17000)
  expect(page[2]!.subject).toBe('fixture')
  expect(
    await s.request('workspace.log', {
      workspace_id: s.workspace_id,
      offset: 1,
      limit: 1,
    })
  ).toEqual([page[1]])
  expect(() =>
    FrameCodec.encode({
      kind: 'response',
      request_id: 'oversized-history',
      result: page,
    })
  ).not.toThrow()
})
it('lists, reads and reviews literal backslash names without admitting slash traversal', async () => {
  const s = await setup(true),
    path = 'report\\old.txt'
  writeFileSync(join(s.repo, path), 'before\n')
  await git(s.repo, 'add', '--', path)
  await git(s.repo, 'commit', '-m', 'native name')
  writeFileSync(join(s.repo, path), 'after\n')
  expect(await s.request('workspace.files', { workspace_id: s.workspace_id })).toMatchObject({
    entries: expect.arrayContaining([expect.objectContaining({ name: path, path })]),
  })
  expect(await s.request('workspace.read', { workspace_id: s.workspace_id, path })).toMatchObject({
    path,
    size: 6,
  })
  const snap = (await s.request('workspace.diff.capture', {
    workspace_id: s.workspace_id,
    mode: 'head',
  })) as DiffSnapshot
  const session = (await s.request('session.create', {
    title: 'Native name',
    workspace_id: s.workspace_id,
  })) as { session_id: string }
  expect(
    await s.request('review.submit', {
      session_id: session.session_id,
      observed_seq: 0,
      anchors: [
        {
          node_id: s.core.node_id,
          workspace_id: s.workspace_id,
          diff_id: snap.diff_id,
          path,
          side: 'new',
          start_line: 1,
          end_line: 1,
          context_hash: createHash('sha256').update('after').digest('hex'),
          comment: 'Review native name',
        },
      ],
    })
  ).toMatchObject({ stale: [false] })
  for (const hostile of ['../secret', 'a/../../secret', '/absolute', 'a/../report\\old.txt'])
    expect(RelativePathSchema.safeParse(hostile).success).toBe(false)
})
it('pages native names including ignored, untracked and dotfiles; never follows symlinks', async () => {
  const s = await setup()
  writeFileSync(join(s.repo, 'ignored'), 'hidden')
  writeFileSync(join(s.repo, '.dot'), 'dot')
  writeFileSync(join(s.repo, 'loose'), 'untracked')
  symlinkSync(s.dir, join(s.repo, 'escape'))
  let after: string | undefined,
    names: string[] = []
  const cursors = new Set<string>()
  do {
    const p = (await s.request('workspace.files', {
      workspace_id: s.workspace_id,
      path: '',
      limit: 2,
      ...(after ? { after } : {}),
    })) as { entries: { name: string; kind: string }[]; next: string | null }
    if (p.next !== null) {
      expect(p.entries.length, 'A continuing file page must not be empty').toBeGreaterThan(0)
      expect(cursors.has(p.next), 'File pagination must not repeat a cursor').toBe(false)
      cursors.add(p.next)
    }
    names.push(...p.entries.map((e) => e.name))
    after = p.next ?? undefined
    expect(p.entries.length).toBeLessThanOrEqual(2)
  } while (after)
  expect(names).toEqual([...names].sort())
  expect(names).toEqual(expect.arrayContaining(['ignored', '.dot', 'loose', 'escape']))
  expect(
    await s.request('workspace.stat', { workspace_id: s.workspace_id, path: 'escape' })
  ).toMatchObject({ kind: 'symlink' })
  for (const path of [
    '/etc/passwd',
    '../secret',
    'a/../../secret',
    'escape/repo/sample.txt',
    'escape',
    'sample.txt/..',
  ])
    await expect(
      s.request('workspace.read', { workspace_id: s.workspace_id, path })
    ).rejects.toThrow()
})
it('retains content identity with binary/large metadata and bounded artifact reads', async () => {
  const s = await setup()
  writeFileSync(join(s.repo, 'binary'), Buffer.from([0, 255, 1]))
  writeFileSync(join(s.repo, 'large'), 'x'.repeat(300000))
  const small = (await s.request('workspace.read', {
    workspace_id: s.workspace_id,
    path: 'sample.txt',
  })) as { content_id: string }
  writeFileSync(join(s.repo, 'sample.txt'), 'changed')
  const old = (await s.request('workspace.content', {
    workspace_id: s.workspace_id,
    content_id: small.content_id,
    offset: 0,
    length: 16,
  })) as { base64: string }
  expect(Buffer.from(old.base64, 'base64').toString()).toBe('one\ntwo\nthree\n')
  expect(
    await s.request('workspace.read', { workspace_id: s.workspace_id, path: 'binary' })
  ).toMatchObject({ binary: true, size: 3 })
  const large = (await s.request('workspace.read', {
    workspace_id: s.workspace_id,
    path: 'large',
  })) as { large: boolean; content_id: string }
  expect(large.large).toBe(true)
  expect(
    JSON.stringify(
      await s.request('workspace.content', {
        workspace_id: s.workspace_id,
        content_id: large.content_id,
        offset: 0,
        length: 131072,
      })
    ).length
  ).toBeLessThan(262144)
})
it('rejects a symlink replacement at the open boundary', async () => {
  const s = await setup()
  const file = join(s.repo, 'sample.txt')
  s.core.resources.files.beforeOpen = () => {
    renameSync(file, file + '.old')
    symlinkSync(join(s.repo, '.gitignore'), file)
  }
  await expect(
    s.request('workspace.read', { workspace_id: s.workspace_id, path: 'sample.txt' })
  ).rejects.toThrow('unsafe_path')
})
it('captures every diff mode, merge-base semantics, log/show and immutable review with stale detection and receipts', async () => {
  const s = await setup(true)
  const session = (await s.request('session.create', {
    title: 'Review',
    workspace_id: s.workspace_id,
  })) as { session_id: string }
  writeFileSync(join(s.repo, 'sample.txt'), 'one\nstaged\nthree\n')
  await git(s.repo, 'add', 'sample.txt')
  writeFileSync(join(s.repo, 'sample.txt'), 'one\nnew\nthree\n')
  let headSnapshot: { diff_id: string } | undefined
  for (const mode of ['staged', 'unstaged', 'head', 'base']) {
    const snap = (await s.request('workspace.diff.capture', {
      workspace_id: s.workspace_id,
      mode,
    })) as { diff_id: string; merge_base: string | null }
    const p = (await s.request('workspace.diff.read', {
      workspace_id: s.workspace_id,
      diff_id: snap.diff_id,
    })) as { base64: string }
    if (mode === 'base') expect(Buffer.from(p.base64, 'base64').toString()).toBe('')
    else
      expect(Buffer.from(p.base64, 'base64').toString()).toContain(
        mode === 'staged' ? '+staged' : '+new'
      )
    if (mode === 'base') expect(snap.merge_base).toMatch(/^[a-f0-9]{40}$/)
    if (mode === 'head') headSnapshot = snap
  }
  const log = (await s.request('workspace.log', { workspace_id: s.workspace_id })) as {
    commit: string
  }[]
  expect(log.length).toBeGreaterThan(0)
  expect(
    await s.request('workspace.show', {
      workspace_id: s.workspace_id,
      commit: log[0]!.commit,
      path: 'sample.txt',
    })
  ).toMatchObject({ binary: false })
  writeFileSync(join(s.repo, 'sample.txt'), 'later\n')
  const anchor = {
    node_id: s.core.node_id,
    workspace_id: s.workspace_id,
    diff_id: headSnapshot!.diff_id,
    path: 'sample.txt',
    side: 'new',
    start_line: 2,
    end_line: 2,
    context_hash: createHash('sha256').update('new').digest('hex'),
    comment: 'Please explain this line',
  }
  const batch = {
    session_id: session.session_id,
    observed_seq: s.core.head(session.session_id),
    anchors: [anchor],
  }
  const receipt = (await s.request('review.submit', batch, 'review')) as {
    input_id: string
    stale: boolean[]
  }
  expect(receipt.stale).toEqual([true])
  expect(await s.request('review.submit', batch, 'review')).toEqual(receipt)
  expect(
    s.core.read(session.session_id, 0).filter((e) => e.type === 'input.accepted')
  ).toHaveLength(1)
  expect(
    await s.request('workspace.diff.get', {
      workspace_id: s.workspace_id,
      diff_id: headSnapshot!.diff_id,
    })
  ).toMatchObject(headSnapshot!)
  await expect(
    s.request('review.submit', { ...batch, anchors: [{ ...anchor, context_hash: '0'.repeat(64) }] })
  ).rejects.toThrow('invalid_anchor')
  await expect(
    s.request(
      'review.submit',
      { ...batch, anchors: [{ ...anchor, comment: 'different' }] },
      'review'
    )
  ).rejects.toThrow('idempotency_mismatch')
  await git(s.repo, 'add', 'sample.txt')
  await git(s.repo, 'commit', '-m', 'branch change')
  const commit = await git(s.repo, 'rev-parse', 'HEAD')
  for (const mode of ['base', 'commit']) {
    const snap = (await s.request('workspace.diff.capture', {
      workspace_id: s.workspace_id,
      mode,
      ...(mode === 'commit' ? { commit } : {}),
    })) as { diff_id: string }
    const patch = (await s.request('workspace.diff.read', {
      workspace_id: s.workspace_id,
      diff_id: snap.diff_id,
    })) as { base64: string }
    expect(Buffer.from(patch.base64, 'base64').toString()).toContain('+later')
  }
})
