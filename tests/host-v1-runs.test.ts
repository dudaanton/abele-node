import { execFileSync, type ChildProcess } from 'node:child_process'
import { afterEach, expect, it, vi } from 'vitest'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { NodeCore } from '@abele/node-core'
import { processSnapshots } from '@abele/provider-claude'
import {
  commandGroupEnded,
  killCommandGroup,
  trackCommandDescendants,
} from '../packages/node-core/src/host-process.js'
import type { HostRun } from '@abele/node-protocol'

let root: string | undefined
let core: NodeCore | undefined
function fixture() {
  root = mkdtempSync(resolve('.scratch/host-runs-'))
  const node = (core = new NodeCore(join(root, 'state')))
  const actor = node.authority.authenticate(node.createToken('fixture').token)
  const base = { chat_id: 'chat' }
  return {
    cwd: root,
    call: async (method: string, params: object) =>
      node.request(actor, 'host.v1.' + method, { ...base, ...params }) as Promise<HostRun>,
  }
}
afterEach(() => {
  vi.unstubAllEnvs()
  core?.close()
  if (root) rmSync(root, { force: true, recursive: true })
})

it.skipIf(process.platform === 'win32')(
  'returns live output and cancels a process group independently of the launch request',
  async () => {
    const { call, cwd } = fixture()
    const run_id = 'run'
    const first = await call('run', {
      cwd,
      op_id: run_id,
      command: 'sleep 40 & printf "%s %s" "$$" "$!"; wait',
      background: true,
    })
    expect(first).toMatchObject({ run_id, state: 'running' })
    const live = await call('status', { run_id, wait_ms: 5000 })
    expect(live).toMatchObject({ state: 'running', next: 1 })
    expect(live.stdout).toMatch(/^\d+ \d+$/)
    const [leader, descendant] = live.stdout.split(' ').map(Number)
    expect(leader).not.toBe(descendant)
    expect(() => process.kill(descendant!, 0)).not.toThrow()
    const stopped = await call('cancel', { run_id })
    expect(stopped.state).toBe('cancelled')
    await expect.poll(() => commandGroupEnded(leader!), { timeout: 5000 }).toBe(true)
    expect(await call('cancel', { run_id })).toEqual(stopped)
  }
)

it.skipIf(process.platform === 'win32')(
  'reports the leader exit while its process group is still running',
  async () => {
    vi.stubEnv('SHELL', '/bin/bash')
    const { call, cwd } = fixture()
    const run_id = 'leader-exit'
    await call('run', {
      cwd,
      op_id: run_id,
      command: 'sleep 40 </dev/null >/dev/null 2>&1 & exit 7',
      background: true,
    })
    try {
      await expect
        .poll(() => call('status', { run_id }), { timeout: 5000 })
        .toMatchObject({ state: 'running', exit_code: 7 })
    } finally {
      expect(await call('cancel', { run_id })).toMatchObject({ state: 'cancelled', exit_code: 7 })
    }
  }
)

it.skipIf(process.platform === 'win32')(
  'times out a foreground command and preserves stderr',
  async () => {
    const { call, cwd } = fixture()
    const run = await call('run', {
      cwd,
      op_id: 'run',
      command: 'printf error >&2; sleep 40',
      timeout_ms: 100,
    })
    expect(run).toMatchObject({ state: 'timed_out', stderr: 'error' })
  }
)

it.skipIf(process.platform === 'win32')(
  'retains a bounded, UTF-8-safe tail with monotonic cursors',
  async () => {
    const { call, cwd } = fixture()
    const run_id = 'overflow'
    const first = await call('run', {
      cwd,
      op_id: run_id,
      command: 'awk \'BEGIN { for (i=0;i<400000;i++) printf "é界" }\'',
    })
    expect(first).toMatchObject({ state: 'exited', truncated: true })
    expect(first.next).toBeGreaterThan(1)
    let cursor = first.next
    let output = first.stdout
    for (;;) {
      const next = await call('status', { run_id, cursor })
      expect(Buffer.byteLength(next.stdout)).toBeLessThanOrEqual(16384)
      if (next.next === cursor) break
      output += next.stdout
      expect(next.next).toBeGreaterThan(cursor)
      cursor = next.next
    }
    expect(output).not.toContain('�')
    expect(output.endsWith('é界')).toBe(true)
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(1024 * 1024)
  }
)

it.skipIf(process.platform === 'win32')(
  'caches the login environment and refreshes it after exit 127',
  async () => {
    const sandbox = mkdtempSync(resolve('.scratch/host-login-shell-'))
    try {
      const shell = join(sandbox, 'bash')
      const profiles = join(sandbox, 'profile-count')
      writeFileSync(
        shell,
        '#!/bin/sh\nif [ "$1" = -lc ]; then\n  printf x  >> "$TMPDIR/profile-count"\n  export HOST_PROFILE_LOADED=loaded\n  shift\n  set -- -c \"$@\"\nfi\nexec /bin/sh "$@"\n'
      )
      chmodSync(shell, 0o700)
      vi.stubEnv('SHELL', shell)
      vi.stubEnv('TMPDIR', sandbox)
      const { call, cwd } = fixture()
      const command = 'printf %s "$HOST_PROFILE_LOADED"'
      expect(await call('run', { cwd, op_id: 'one', command })).toMatchObject({ stdout: 'loaded' })
      expect(await call('run', { cwd, op_id: 'two', command })).toMatchObject({ stdout: 'loaded' })
      expect(readFileSync(profiles, 'utf8')).toBe('x')
      expect(await call('run', { cwd, op_id: 'missing', command: 'exit 127' })).toMatchObject({
        exit_code: 127,
      })
      expect(await call('run', { cwd, op_id: 'three', command })).toMatchObject({
        stdout: 'loaded',
      })
      expect(readFileSync(profiles, 'utf8')).toBe('xx')
    } finally {
      rmSync(sandbox, { force: true, recursive: true })
    }
  }
)

it.skipIf(process.platform === 'win32')(
  'keeps daemon-only variables out of the command environment',
  async () => {
    vi.stubEnv('ABELE_DAEMON_ONLY_FIXTURE', 'private')
    const { call, cwd } = fixture()
    const run = await call('run', {
      cwd,
      op_id: 'env-fence',
      command: 'printf %s "$ABELE_DAEMON_ONLY_FIXTURE"',
    })
    expect(run.stdout).toBe('')
  }
)

it.skipIf(process.platform === 'win32')(
  'records cancellation when the initiating pairing is revoked',
  async () => {
    const { cwd, call } = fixture()
    const node = core!
    const { installation_id } = node.authority.authenticate(
      node.createToken('paired fixture').token
    )
    const actor = {
      installation_id,
      profile: 'paired-wss-v1',
      device_key: 'fixture-paired-key',
    } as const
    node.db
      .prepare('INSERT INTO paired_devices VALUES(?,?,?,?)')
      .run(installation_id, actor.device_key, 'fixture', 'confirmed')
    const run_id = 'revoked-run'
    await node.request(actor, 'host.v1.run', {
      cwd,
      chat_id: 'chat',
      op_id: run_id,
      background: true,
      command: 'sleep 40 & wait',
    })
    node.revokeToken(installation_id)
    await expect
      .poll(() => call('status', { run_id }))
      .toMatchObject({ state: 'cancelled', reason: 'authority_revoked' })
  }
)

for (const leaderExited of [false, true])
  it.skipIf(process.platform === 'win32')(
    `cancels a detached descendant (leader exited: ${leaderExited})`,
    async ({ skip }) => {
      try {
        execFileSync('/bin/ps', ['-p', String(process.pid)], { stdio: 'ignore' })
      } catch {
        skip()
        return
      }
      const { call, cwd } = fixture()
      const run_id = 'escaped-session'
      const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'"
      const script =
        'const child=require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{detached:true,stdio:"ignore"});console.log(child.pid)' +
        (leaderExited ? ';child.unref();setTimeout(()=>{},1200)' : '')
      await call('run', {
        cwd,
        op_id: run_id,
        background: true,
        command:
          (leaderExited ? 'sleep 40 </dev/null >/dev/null 2>&1 & ' : '') +
          quote(process.execPath) +
          ' -e ' +
          quote(script) +
          (leaderExited ? '; exit 0' : ''),
      })
      const live = await call('status', { run_id, wait_ms: 5000 })
      const pid = Number(live.stdout.trim())
      expect(pid).toBeGreaterThan(1)
      try {
        if (leaderExited)
          await expect
            .poll(() => call('status', { run_id }), { timeout: 5000 })
            .toMatchObject({ state: 'running', exit_code: 0 })
        expect(() => process.kill(pid, 0)).not.toThrow()
        expect(await call('cancel', { run_id })).toMatchObject({ state: 'cancelled' })
        await expect.poll(() => commandGroupEnded(pid), { timeout: 5000 }).toBe(true)
      } finally {
        if (!(await commandGroupEnded(pid))) process.kill(pid, 'SIGKILL')
      }
    }
  )

it.skipIf(process.platform === 'win32')(
  'signals only remembered detached identities after leader exit',
  async () => {
    const leader = { pid: 987001, exitCode: null as number | null, signalCode: null }
    const escaped = { pid: 987002, group: 987002, fingerprint: 'first' }
    const reused = { pid: 987003, group: 987003, fingerprint: 'second' }
    type Snapshot = Awaited<ReturnType<typeof processSnapshots.next>>
    let stopped!: (view: Snapshot) => void
    const pending = new Promise<Snapshot>((resolve) => {
      stopped = resolve
    })
    const before = { descendants: () => [escaped, reused] } as unknown as Snapshot
    const after = {
      identity: (pid: number) =>
        pid === escaped.pid ? escaped : { ...reused, fingerprint: 'reused' },
    } as unknown as Snapshot
    const next = vi
      .spyOn(processSnapshots, 'next')
      .mockResolvedValueOnce(before)
      .mockReturnValueOnce(pending)
    const fresh = vi.spyOn(processSnapshots, 'fresh').mockResolvedValue(after)
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === leader.pid && signal === 0)
        throw Object.assign(new Error('reaped'), { code: 'ESRCH' })
      return true
    })
    try {
      const child = leader as unknown as ChildProcess
      const remembered = trackCommandDescendants(child)
      await Promise.resolve()
      leader.exitCode = 0
      stopped(after)
      await killCommandGroup(child, remembered)
      expect(kill).toHaveBeenCalledWith(-leader.pid, 'SIGKILL')
      expect(kill).toHaveBeenCalledWith(escaped.pid, 'SIGKILL')
      expect(kill).not.toHaveBeenCalledWith(reused.pid, 'SIGKILL')
    } finally {
      kill.mockRestore()
      fresh.mockRestore()
      next.mockRestore()
    }
  }
)

it.skipIf(process.platform === 'win32')(
  'preserves stream order when a run is read from a later cursor',
  async () => {
    const { call, cwd } = fixture()
    const run_id = 'ordered-output'
    const run = await call('run', {
      cwd,
      op_id: run_id,
      command: 'printf A; sleep 0.1; printf B >&2; sleep 0.1; printf C',
    })
    expect(run).toMatchObject({
      stdout: 'AC',
      stderr: 'B',
      chunks: [
        { stream: 'stdout', text: 'A' },
        { stream: 'stderr', text: 'B' },
        { stream: 'stdout', text: 'C' },
      ],
      next: 3,
    })
    expect(await call('status', { run_id, cursor: 1 })).toMatchObject({
      stdout: 'C',
      stderr: 'B',
      chunks: [
        { stream: 'stderr', text: 'B' },
        { stream: 'stdout', text: 'C' },
      ],
      next: 3,
    })
  }
)

it.skipIf(process.platform === 'win32')(
  'warns once when login capture falls back to the minimal environment',
  async () => {
    const sandbox = mkdtempSync(resolve('.scratch/host-fallback-shell-'))
    const shell = join(sandbox, 'bash')
    writeFileSync(shell, '#!/bin/sh\nif [ "$1" = -lc ]; then exit 1; fi\nexec /bin/sh "$@"\n', {
      mode: 0o700,
    })
    vi.stubEnv('SHELL', shell)
    vi.stubEnv('ABELE_DAEMON_ONLY_FIXTURE', 'private')
    try {
      const isolated = fixture()
      const command = 'printf "%s" "$ABELE_DAEMON_ONLY_FIXTURE"'
      const first = await isolated.call('run', {
        cwd: isolated.cwd,
        op_id: 'fallback-one',
        command,
      })
      const second = await isolated.call('run', {
        cwd: isolated.cwd,
        op_id: 'fallback-two',
        command,
      })
      expect(first).toMatchObject({
        state: 'exited',
        stdout: '',
        stderr: expect.stringContaining('using the minimal shell environment'),
      })
      expect(second).toMatchObject({ state: 'exited', stdout: '', stderr: '' })
    } finally {
      rmSync(sandbox, { force: true, recursive: true })
    }
  }
)
