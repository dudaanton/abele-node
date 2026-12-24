import { expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { NodeCore, type ProviderAdapter } from '@abele/node-core'
import type { LiveSessionSink } from '@abele/provider-contract'

it.each([
  ['ASCII', 'x'.repeat(130 * 1024)],
  ['Cyrillic', 'я'.repeat(66_000)],
])('says in the chat that a request too large to show was denied: %s', async (_, content) => {
  const dir = mkdtempSync(resolve('.scratch/oversized-approval-')),
    repo = join(dir, 'repo')
  mkdirSync(repo)
  const git = (...args: string[]) =>
    expect(spawnSync('/usr/bin/git', args, { cwd: repo }).status).toBe(0)
  git('init', '-b', 'main')
  writeFileSync(join(repo, 'file'), 'fixture')
  git('add', '.')
  git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'f')
  let sink: LiveSessionSink | undefined
  const claude: ProviderAdapter = {
    available: true,
    liveAvailable: true,
    configuration: { permission_ttl_ms: 1000 },
    configurationForTurn: () => ({}),
    reconcile: async () => {},
    capabilities: () => ({ provider: 'claude', available: true }),
    startTurn: () => Promise.reject(new Error('owner chats are live')),
    startSession: async (_context, reported) => {
      sink = reported
      let end!: (result: object) => void
      const done = new Promise<object>((settle) => (end = settle))
      return {
        done,
        send: () => {},
        interrupt: async () => {},
        control: async () => ({}),
        stop: async () => end({}),
      }
    },
  }
  const core = new NodeCore(join(dir, 'state'), { claude })
  try {
    const actor = core.authority.authenticate(core.createToken('owner').token)
    const request = (method: string, params: unknown) =>
      core.request(actor, method, params, randomUUID()) as any
    const project = await request('project.register', { path: repo, trust: 'trusted' })
    const job = await request('workspace.create', { project_id: project.project_id })
    await core.resources.jobs.drain()
    const { session_id } = request('session.create', {
      title: 'chat',
      provider: 'claude',
      workspace_id: job.workspace_id,
    })
    request('session.send', { session_id, text: 'write it', observed_seq: 0 })
    await core.execution.drain()
    await expect.poll(() => !!sink, { timeout: 5000 }).toBe(true)
    await expect(
      sink!.permission(
        {
          tool_use_id: 'large',
          tool_name: 'Write',
          input: { file_path: '/project/large.md', content },
        },
        new AbortController().signal
      )
    ).rejects.toThrow('record_too_large')
    expect(core.prompts(session_id)).toEqual([])
    const notices = core
      .read(session_id, 0)
      .map((e) => (e.data as any).update)
      .filter((u) => u?.kind === 'notice')
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ level: 'warning', code: 'approval_too_large' })
    expect(notices[0].text).toContain('Write')
    expect(notices[0].text).toContain('/project/large.md')
    expect(notices[0].text).toMatch(/\b1[23]\d KB\b/)
  } finally {
    await core.execution.stop()
    await core.resources.stop()
    core.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
