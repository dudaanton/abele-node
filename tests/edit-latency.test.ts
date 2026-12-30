import { startDaemon, offlineToken } from '../packages/node-daemon/src/index.js'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import {
  CommandContextSchema,
  CommandContextRunSchema,
  ProjectSchema,
  RepositoryMutationResultSchema,
} from '../packages/node-protocol/src/index.js'
import { GitRunner, NodeCore } from '../packages/node-core/src/index.js'
import { RepositoryClient } from '../packages/node-client/src/repository.js'
import { expect, it, vi } from 'vitest'
import { NodeClient, MemoryClientStore } from '../packages/node-client/src/index.js'

it('coalesces concurrent capability requests on the same connection', async () => {
  const request = vi.fn(async () => ({}))
  const client = new NodeClient(
    { url: 'ws://localhost', profile: 'local-token-v1', token: 'fixture' },
    new MemoryClientStore()
  )
  Object.defineProperty(client, 'channel', { value: { request } })
  await Promise.all([client.describe(), client.describe()])
  expect(request).toHaveBeenCalledTimes(1)
})

it('wakes on a retained terminal event and immediately confirms status', async () => {
  const request = vi.fn(async () => ({}))
  const client = new NodeClient(
    { url: 'ws://localhost', profile: 'local-token-v1', token: 'fixture' },
    new MemoryClientStore()
  )
  Object.defineProperty(client, 'channel', { value: { request } })
  await client.request('command.context.v1.enable', {})
  request.mockClear()
  let listener: (event: any) => void = () => {}
  vi.spyOn(client, 'onEvent').mockImplementation((fn) => {
    listener = fn
    return () => true
  })
  vi.spyOn(client, 'subscribe').mockResolvedValue({})
  const binding = { context_id: 'context', parent_chat_id: 'chat', run_id: 'run' }
  const run = {
    context_id: 'context',
    session_id: 'context',
    run_id: 'run',
    prompt_id: 'prompt',
    method: 'command.v1.run',
    permission_mode: 'bypass',
    approval: null,
    stdout: '',
    stderr: '',
    stdout_truncated: false,
    stderr_truncated: false,
  }
  request
    .mockImplementationOnce(async () => {
      queueMicrotask(() =>
        listener({
          stream_id: 'context',
          type: 'command.updated',
          data: { ...run, state: 'exited' },
        })
      )
      return { ...run, state: 'running' }
    })
    .mockResolvedValueOnce({ ...run, state: 'exited' })
  await expect(client.waitForCommand(binding, { pollMs: 60_000 })).resolves.toMatchObject({
    state: 'exited',
  })
  expect(request.mock.calls).toHaveLength(2)
})

it('keeps file RPC and Git counts constant when nine worktrees are added', async () => {
  const dir = mkdtempSync(resolve('.scratch/exact-file-'))
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  const executable = process.env.ABELE_TEST_GIT_EXECUTABLE ?? '/usr/bin/git'
  const git = (...args: string[]) =>
    execFileSync(executable, args, { cwd: repo, encoding: 'utf8' }).trim()
  const runner = new GitRunner(undefined, undefined, executable)
  const core = new NodeCore(join(dir, 'state'), { git: runner, allowBypass: true })
  try {
    git('init', '-b', 'trunk')
    mkdirSync(join(repo, 'nested'))
    writeFileSync(join(repo, 'nested', 'a[1].txt'), 'before')
    writeFileSync(join(repo, '.gitignore'), 'ignored\n')
    writeFileSync(join(repo, 'ignored'), 'private')
    git('add', '.')
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture', 'commit', '-m', 'fixture')
    const actor = core.authority.authenticate(core.createToken('fixture').token)
    let operation = 0
    const request = vi.fn(async (method: string, params: unknown) =>
      core.request(actor, method, params, 'exact-' + ++operation)
    )
    const client = new RepositoryClient(request)
    const project = ProjectSchema.parse(
      await request('project.register', { path: repo, trust: 'trusted' })
    )
    const worktree_id = (
      await client.worktrees({ project_id: project.project_id, include_dirty: false })
    ).entries[0]!.worktree_id
    const calls = vi.spyOn(runner, 'run')
    const params = { worktree_id, path: 'nested/a[1].txt' }

    for (const count of [1, 10]) {
      if (count === 10)
        for (let i = 1; i < count; i++) git('worktree', 'add', '--detach', join(dir, 'peer-' + i))
      request.mockClear()
      calls.mockClear()
      await expect(
        client.worktree({ project_id: project.project_id, worktree_id })
      ).resolves.toMatchObject({ worktree_id })
      expect(request.mock.calls.map(([method]) => method)).toEqual(['repository.v1.worktree.get'])
      expect(calls.mock.calls.map(([, command]) => command.kind)).toEqual(['exact.identity'])

      request.mockClear()
      calls.mockClear()
      const current = await client.currentFile(params)
      expect(current.base64).toBe(Buffer.from('before').toString('base64'))
      expect(request.mock.calls.map(([method]) => method)).toEqual(['repository.v1.current'])
      expect(calls.mock.calls.map(([, command]) => command.kind)).toEqual([
        'exact.identity',
        'exact.index',
      ])

      request.mockClear()
      calls.mockClear()
      const saved = RepositoryMutationResultSchema.parse(
        await request('repository.v1.write', {
          ...params,
          expected_content_id: current.content_id,
          text: 'after',
        })
      )
      expect(saved.state).toBe('saved')
      expect(request.mock.calls.map(([method]) => method)).toEqual(['repository.v1.write'])
      expect(calls.mock.calls.map(([, command]) => command.kind)).toEqual(['exact.identity'])
      expect(readFileSync(join(repo, params.path), 'utf8')).toBe('after')
      const recovery = await client.readRecovery({
        worktree_id,
        recovery_path: saved.recovery_path!,
      })
      expect(Buffer.from(recovery.base64, 'base64').toString('utf8')).toBe('before')
      writeFileSync(join(repo, params.path), 'before')

      request.mockClear()
      calls.mockClear()
      const parent_chat_id = 'latency-' + count
      const { context_id } = CommandContextSchema.parse(
        await request('command.context.v1.create', {
          parent_chat_id,
          worktree_id,
        })
      )
      const binding = { parent_chat_id, context_id }
      const { run_id } = CommandContextRunSchema.parse(
        await request('command.context.v1.prepare', {
          ...binding,
          permission_mode: 'bypass',
          argv: [process.execPath, '--version'],
        })
      )
      await core.manager.settled()
      await expect(
        request('command.context.v1.status', { ...binding, run_id })
      ).resolves.toMatchObject({
        state: 'exited',
        exit_code: 0,
      })
      expect(request.mock.calls.map(([method]) => method)).toEqual([
        'command.context.v1.create',
        'command.context.v1.prepare',
        'command.context.v1.status',
      ])
      expect(calls.mock.calls.map(([, command]) => command.kind).sort()).toEqual([
        'exact.identity',
        'exact.identity',
        'exact.identity',
        'identity',
        'identity',
        'identity',
      ])
    }
    await request('project.repository_settings', {
      project_id: project.project_id,
      external_read: true,
    })
    const catalogParams = { project_id: project.project_id, include_dirty: false }
    const reconcile = vi.spyOn(core.resources.workspaces, 'reconcile')
    const page = await client.worktrees(catalogParams)
    expect(page.entries).toHaveLength(10)
    const linked = page.entries.find((entry) => entry.path_label === 'peer-1')!
    expect(await client.worktrees(catalogParams)).toEqual(page)
    expect(reconcile).toHaveBeenCalledTimes(1)
    await expect(
      client.currentFile({ ...params, worktree_id: linked.worktree_id })
    ).resolves.toMatchObject({
      base64: Buffer.from('before').toString('base64'),
    })
    await request('repository.v1.editing', { worktree_id: linked.worktree_id, enabled: true })
    const linkedFile = await client.currentFile({ ...params, worktree_id: linked.worktree_id })
    calls.mockClear()
    await expect(
      request('repository.v1.write', {
        ...params,
        worktree_id: linked.worktree_id,
        expected_content_id: linkedFile.content_id,
        text: 'linked',
      })
    ).resolves.toMatchObject({ state: 'saved' })
    expect(calls.mock.calls.map(([, command]) => command.kind)).toEqual(['exact.identity'])
    await expect(client.currentFile({ worktree_id, path: 'ignored' })).rejects.toThrow('not_found')
    await expect(
      client.currentFile({ worktree_id, path: 'ignored', include_ignored: true })
    ).resolves.toMatchObject({
      base64: Buffer.from('private').toString('base64'),
    })
    const untrackedPath = 'nested/untracked'
    writeFileSync(join(repo, untrackedPath), 'untracked predecessor')
    calls.mockClear()
    const untracked = await client.currentFile({ worktree_id, path: untrackedPath })
    await expect(
      request('repository.v1.write', {
        worktree_id,
        path: untrackedPath,
        expected_content_id: untracked.content_id,
        text: 'saved',
      })
    ).resolves.toMatchObject({ state: 'saved' })
    expect(calls.mock.calls.map(([, command]) => command.kind)).toEqual([
      'exact.identity',
      'exact.index',
      'exact.identity',
    ])
    const registeredLinked = ProjectSchema.parse(
      await request('project.register', {
        path: join(dir, 'peer-1'),
        trust: 'trusted',
      })
    )
    await request('project.repository_settings', {
      project_id: registeredLinked.project_id,
      external_read: true,
    })
    const main = (
      await client.worktrees({ project_id: registeredLinked.project_id, include_dirty: false })
    ).entries.find((entry) => entry.path_label === 'repo')!
    const mainParams = { ...params, worktree_id: main.worktree_id }
    const mainFile = await client.currentFile(mainParams)
    expect(mainFile.path).toBe(params.path)
    await request('repository.v1.editing', { worktree_id: main.worktree_id, enabled: true })
    await expect(
      request('repository.v1.write', {
        ...mainParams,
        expected_content_id: mainFile.content_id,
        text: 'saved from linked project',
      })
    ).resolves.toMatchObject({ state: 'saved' })
    writeFileSync(join(repo, params.path), 'before')
    await expect(
      request('command.context.v1.create', {
        parent_chat_id: 'main-from-linked',
        worktree_id: main.worktree_id,
      })
    ).resolves.toMatchObject({ parent_chat_id: 'main-from-linked' })

    const realText = runner.text.bind(runner)
    const identity = vi.spyOn(runner, 'text').mockImplementationOnce(async (...args) => {
      const result = await realText(...args)
      for (const external_read of [false, true])
        await request('project.repository_settings', {
          project_id: project.project_id,
          external_read,
        })
      return result
    })
    await expect(
      client.currentFile({ ...params, worktree_id: linked.worktree_id })
    ).rejects.toThrow('unauthorized')
    identity.mockRestore()

    const logical = join(dir, 'logical-peer')
    symlinkSync(join(dir, 'peer-1'), logical)
    const realList = await runner.run(repo, { kind: 'worktrees' })
    const aliased = Buffer.from(
      realList
        .toString()
        .replace('worktree ' + join(dir, 'peer-1') + '\0', 'worktree ' + logical + '\0')
        .replace('worktree ' + join(dir, 'peer-2') + '\0', 'worktree ' + join(dir, 'peer-1') + '\0')
    )
    expect(aliased.toString()).toContain(logical)
    const realRun = GitRunner.prototype.run.bind(runner)
    calls.mockImplementation((...args) =>
      args[1].kind === 'worktrees' ? Promise.resolve(aliased) : realRun(...args)
    )
    const firstListing = await client.worktrees(catalogParams)
    expect(firstListing.entries.some((entry) => entry.path_label === 'peer-2')).toBe(false)
    unlinkSync(logical)
    symlinkSync(join(dir, 'peer-2'), logical)
    const movedListing = await client.worktrees(catalogParams)
    expect(
      movedListing.entries.map(({ path_label, availability }) => [path_label, availability])
    ).toContainEqual(['peer-2', 'available'])
    calls.mockImplementation(realRun)

    // Replay the cold legacy command sequence. The two channel controls are
    // counted at the transport boundary; the remaining requests use real dispatch.
    request.mockClear()
    calls.mockClear()
    const legacy = vi.fn(async (method: string, params: unknown) => {
      if (method === 'command.context.v1.enable' || method === 'stream.subscribe') return {}
      return request(method, params)
    })
    await legacy('node.describe', {})
    await legacy('node.describe', {})
    await legacy('command.context.v1.enable', {})
    await legacy('project.list', {})
    await legacy('repository.v1.worktrees', { project_id: project.project_id })
    const catalogueGit = calls.mock.calls.length
    const parent_chat_id = 'legacy-command'
    const { context_id } = CommandContextSchema.parse(
      await legacy('command.context.v1.create', {
        parent_chat_id,
        worktree_id,
      })
    )
    const binding = { parent_chat_id, context_id }
    const { run_id } = CommandContextRunSchema.parse(
      await legacy('command.context.v1.prepare', {
        ...binding,
        permission_mode: 'bypass',
        argv: [process.execPath, '--version'],
      })
    )
    await legacy('stream.subscribe', { stream_id: context_id, after_seq: 0 })
    await legacy('node.describe', {})
    await legacy('command.context.v1.enable', {})
    await core.manager.settled()
    await expect(
      legacy('command.context.v1.status', { ...binding, run_id })
    ).resolves.toMatchObject({
      state: 'exited',
      exit_code: 0,
    })
    expect(legacy).toHaveBeenCalledTimes(11)
    expect(catalogueGit).toBe(6)
    expect(calls.mock.calls.length).toBe(catalogueGit + 6)

    // Replay the legacy file RPC sequence against the compatible routes.
    request.mockClear()
    calls.mockClear()
    for (let pass = 0; pass < 2; pass++) {
      await request('project.get', { project_id: project.project_id })
      await client.worktrees({ project_id: project.project_id })
    }
    const { revision } = await client.observe({ worktree_id })
    const blob = await client.blob({ ...params, revision })
    await client.content({ worktree_id, content_id: blob.content_id! })
    expect(request).toHaveBeenCalledTimes(7)
    expect(calls.mock.calls.map(([, command]) => command.kind)).toContain('status')
    expect(calls.mock.calls.length).toBeGreaterThan(2)
    await expect(
      request('repository.v1.write', {
        ...params,
        expected_content_id: blob.content_id,
        text: 'legacy edit',
      })
    ).resolves.toMatchObject({ state: 'saved' })
    expect(request).toHaveBeenCalledTimes(8)

    mkdirSync(join(repo, 'nested', 'foreign'))
    git('-C', 'nested/foreign', 'init')
    writeFileSync(join(repo, 'nested', 'foreign', 'file'), 'foreign')
    await expect(client.currentFile({ worktree_id, path: 'nested/foreign/file' })).rejects.toThrow(
      'unsafe_path'
    )
    const head = git('rev-parse', 'HEAD')
    mkdirSync(join(repo, 'gitlink'))
    writeFileSync(join(repo, 'gitlink', 'file'), 'foreign')
    git('update-index', '--add', '--cacheinfo', '160000,' + head + ',gitlink')
    await expect(client.currentFile({ worktree_id, path: 'gitlink/file' })).rejects.toThrow(
      'unsafe_path'
    )
    await expect(
      request('repository.v1.write', {
        worktree_id,
        path: 'gitlink/file',
        text: 'x',
        expected_content_id: null,
      })
    ).rejects.toThrow('unsafe_path')
    const blobId = git('rev-parse', 'HEAD:' + params.path)
    // Populate index entries only. This exercises a large shared index without
    // building a large checkout or walking it during single-file operations.
    const indexEntries = Array.from(
      { length: 85_000 },
      (_, i) => '100644 ' + blobId + '\tindex-only/' + 'p'.repeat(160) + i + '\n'
    ).join('')
    execFileSync(executable, ['-c', 'index.version=2', 'update-index', '--index-info'], {
      cwd: repo,
      input: indexEntries,
    })
    git('-c', 'index.version=2', 'update-index', '--split-index')
    expect(statSync(resolve(repo, git('rev-parse', '--shared-index-path'))).size).toBeGreaterThan(
      16 * 1024 * 1024
    )
    calls.mockClear()
    const splitFile = await client.currentFile(params)
    await expect(
      request('repository.v1.write', {
        ...params,
        expected_content_id: splitFile.content_id,
        text: 'split save',
      })
    ).resolves.toMatchObject({ state: 'saved' })
    expect(calls.mock.calls.map(([, command]) => command.kind)).toEqual([
      'exact.identity',
      'exact.index',
      'exact.identity',
    ])
    git('update-index', '--no-split-index')
    writeFileSync(join(repo, params.path), 'legacy edit')
    const beforeIndexChange = await client.currentFile(params)
    git('--literal-pathspecs', 'add', '--', params.path)
    calls.mockClear()
    await expect(
      request('repository.v1.write', {
        ...params,
        expected_content_id: beforeIndexChange.content_id,
        text: 'index changed',
      })
    ).resolves.toMatchObject({ state: 'saved' })
    expect(calls.mock.calls.map(([, command]) => command.kind)).toEqual([
      'exact.identity',
      'exact.index',
    ])
    writeFileSync(join(repo, params.path), 'legacy edit')
    git('--literal-pathspecs', 'add', '--', params.path)
    writeFileSync(join(repo, params.path), 'legacy edit after staging')
    const beforeRace = await client.currentFile(params)
    core.resources.mutations.fault = (point) => {
      if (point === 'after_intent') git('--literal-pathspecs', 'add', '--', params.path)
    }
    await expect(
      request('repository.v1.write', {
        ...params,
        expected_content_id: beforeRace.content_id,
        text: 'must not be written',
      })
    ).rejects.toThrow('stale_revision')
    expect(readFileSync(join(repo, params.path), 'utf8')).toBe('legacy edit after staging')
  } finally {
    await core.resources.stop()
    core.close()
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)

it('follows a real command through terminal confirmation and reuses the subscription', async () => {
  const dir = mkdtempSync(resolve('.scratch/command-wait-'))
  const repo = join(dir, 'folder')
  mkdirSync(repo)
  const state = join(dir, 'state')
  const { token } = (await offlineToken(state, { action: 'create', value: 'command-wait' })) as {
    token: string
  }
  const daemon = await startDaemon(state, 0, undefined, { allowBypass: true })
  const store = new MemoryClientStore()
  const client = new NodeClient(
    { url: 'ws://127.0.0.1:' + daemon.port + '/channel', profile: 'local-token-v1', token },
    store
  )
  try {
    await client.connect()
    const { project_id } = await client.registerProject(repo, 'trusted')
    await client.request('command.context.v1.enable', {})
    const parent_chat_id = 'command-wait'
    const { context_id } = CommandContextSchema.parse(
      await client['mutation']('command.context.v1.create', { project_id, parent_chat_id })
    )
    const { run_id } = CommandContextRunSchema.parse(
      await client['mutation']('command.context.v1.prepare', {
        parent_chat_id,
        context_id,
        permission_mode: 'bypass',
        argv: [
          process.execPath,
          '-e',
          "const fs = require('node:fs'); const poll = setInterval(() => { if (fs.existsSync('finish')) { clearInterval(poll); console.log('done') } }, 20)",
        ],
      })
    )
    const request = client.request.bind(client)
    const states: string[] = []
    const calls = vi.spyOn(client, 'request').mockImplementation(async (method, params) => {
      const result = await request(method, params)
      if (method === 'command.context.v1.status') {
        states.push(CommandContextRunSchema.parse(result).state)
        if (states.length === 1) writeFileSync(join(repo, 'finish'), '')
      }
      return result
    })
    const subscribe = vi.spyOn(client, 'subscribe')
    const binding = { parent_chat_id, context_id, run_id }
    const options = { pollMs: 60_000, signal: AbortSignal.timeout(8000) }
    await expect(client.waitForCommand(binding, options)).resolves.toMatchObject({
      state: 'exited',
      exit_code: 0,
      stdout: 'done\n',
    })
    expect(states).toEqual(['running', 'exited'])
    const events = await store.transaction((data) => data.events[context_id])
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'command.updated',
          data: expect.objectContaining({ run_id, state: 'exited' }),
        }),
      ])
    )
    await expect(client.waitForCommand(binding, options)).resolves.toMatchObject({
      state: 'exited',
    })
    expect(subscribe).toHaveBeenCalledTimes(1)
    expect(calls.mock.calls.map(([method]) => method)).toEqual(
      Array(3).fill('command.context.v1.status')
    )
    await client.connect()
    calls.mockClear()
    await expect(client.waitForCommand(binding, options)).resolves.toMatchObject({
      run_id,
      state: 'exited',
    })
    expect(calls.mock.calls.map(([method]) => method)).toEqual([
      'command.context.v1.enable',
      'command.context.v1.status',
    ])
  } finally {
    await client.disconnect()
    await daemon.stop()
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)
