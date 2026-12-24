import { afterEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { ProcessSupervisor } from '../packages/provider-claude/src/supervisor.js'

vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>()
  return {
    ...real,
    readFileSync: vi.fn((...args: Parameters<typeof real.readFileSync>) =>
      args[0] === '/proc/sys/kernel/random/boot_id' ? 'this-boot\n' : real.readFileSync(...args)
    ),
  }
})
afterEach(() => vi.restoreAllMocks())

// The first look of a new daemon: it has read no live process, so nothing has loaded the boot id.
it('knows a record from before a restart of the machine without having read another process', async () => {
  const recorded = {
    pid: 99999990,
    group: 99999990,
    fingerprint: 'utc:Thu Oct  8 13:00:00 2026 linux:earlier-boot:500',
  }
  const stranger = { pid: 99999993, group: 99999990, fingerprint: 'stranger' }
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
  await ProcessSupervisor.cleanup([recorded], 0, {
    identity: (pid) => (pid === stranger.pid ? stranger : undefined),
    groupMembers: () => [stranger],
  })
  expect(kill).not.toHaveBeenCalled()
  expect(readFileSync).toHaveBeenCalledWith('/proc/sys/kernel/random/boot_id', 'utf8')
})
