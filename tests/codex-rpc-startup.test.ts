import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { ProcessSnapshot, processSnapshots } from '@abele/provider-claude'
import { RpcPeer } from '../packages/provider-codex/src/rpc.js'
import { CodexProcessInventory } from '../packages/provider-codex/src/processes.js'

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }))
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn,
}))

it('discards a startup snapshot received after close and leaves no inventory sampler', async () => {
  vi.useFakeTimers()
  const dir = mkdtempSync(resolve('.scratch/codex-rpc-startup-'))
  const pid = 99001
  const child = Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
  })
  spawn.mockReturnValue(child)
  let complete!: (snapshot: ProcessSnapshot) => void
  const pending = new Promise<ProcessSnapshot>((resolve) => (complete = resolve))
  const fresh = vi.spyOn(processSnapshots, 'fresh').mockReturnValue(pending)
  const snapshot = new ProcessSnapshot('99001 1 99001 1 S Tue Dec 29 01:45:00 2026')
  const next = vi.spyOn(processSnapshots, 'next').mockResolvedValue(snapshot)
  const cleanup = vi.spyOn(CodexProcessInventory.prototype, 'cleanup').mockResolvedValue()
  const processes = vi.fn()
  try {
    const started = RpcPeer.start({
      executable: {
        executable: 'fixture',
        interpreter: undefined,
        sha256: '',
        version: '',
        recheck() {},
      },
      cwd: dir,
      home: dir,
      processes,
    })
    const outcome = started.catch((error: unknown) => error)
    child.emit('exit', 0, null)
    child.emit('close', 0, null)
    complete(snapshot)
    const error = await outcome
    await vi.advanceTimersByTimeAsync(60_000)
    expect(next).not.toHaveBeenCalled()
    expect(processes).not.toHaveBeenCalled()
    expect(error).toMatchObject({ message: 'process_cleanup_unconfirmed' })
  } finally {
    cleanup.mockRestore()
    next.mockRestore()
    fresh.mockRestore()
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})
