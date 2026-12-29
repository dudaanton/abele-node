import { it, expect, vi } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { uptime } from 'node:os'
import {
  ProcessSnapshot,
  ProcessSupervisor,
  processSnapshots,
  systemProcessProbe,
} from '@abele/provider-claude'
import { PS_ENVIRONMENT } from '../packages/provider-claude/src/evidence.js'
import { processScenarioDeadline, processStepDeadlineMs } from '../scripts/process-test-budget.mjs'

vi.mock('node:os', async (original) => {
  const os = await original<typeof import('node:os')>()
  return { ...os, uptime: vi.fn(() => 86_400) }
})

it.each(['delayed exit', 'temporary probe failure', 'persistent live', 'persistent probe failure'])(
  'confirms only positive absence after SIGKILL: %s',
  async (mode) => {
    vi.useFakeTimers()
    const leader = { pid: 99999999, group: 99999999, fingerprint: 'owned' }
    let killedAt: number | undefined
    const kill = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 'SIGKILL') killedAt = Date.now()
      return true
    })
    const identity = () => {
      if (killedAt === undefined) return leader
      const elapsed = Date.now() - killedAt
      if (
        mode === 'persistent probe failure' ||
        (mode === 'temporary probe failure' && elapsed < 700)
      )
        throw new Error('process_probe_unavailable')
      return mode === 'persistent live' || elapsed < 700 ? leader : undefined
    }
    try {
      const cleanup = ProcessSupervisor.cleanup([leader], 10, {
        identity,
        groupMembers: () => {
          const member = identity()
          return member ? [member] : []
        },
      })
      const assertion =
        mode === 'persistent live'
          ? expect(cleanup).rejects.toThrow('process_cleanup_unconfirmed')
          : mode === 'persistent probe failure'
            ? expect(cleanup).rejects.toThrow('process_probe_unavailable')
            : expect(cleanup).resolves.toBeUndefined()
      await vi.runAllTimersAsync()
      await assertion
      expect(kill).toHaveBeenCalledWith(-leader.group, 'SIGKILL')
    } finally {
      kill.mockRestore()
      vi.useRealTimers()
    }
  }
)

it.each([false, true])(
  'cleans a zombie group leader without abandoning its live members (member: %s)',
  async (withMember) => {
    const child = spawn(
      process.execPath,
      [
        '-e',
        `const { spawn } = require('node:child_process');
         const member = ${withMember} ? spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }) : undefined;
         process.send({ member: member?.pid });
         setInterval(() => {}, 1000);`,
      ],
      { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }
    )
    const exited = once(child, 'exit')
    let member: number | undefined
    try {
      const [ready] = await once(child, 'message')
      member = ready.member
      const leader = systemProcessProbe.identity(child.pid!)!
      expect(leader.group).toBe(child.pid)
      const memberProof = member ? systemProcessProbe.identity(member) : undefined
      if (member) expect(memberProof?.group).toBe(leader.group)
      child.kill('SIGKILL')
      // Capture the first inventory before libuv can reap the zombie. Once
      // reaped, an unrecorded child alone cannot prove the identity of its group.
      const deadline = Date.now() + processStepDeadlineMs
      let zombie = false
      while (Date.now() < deadline) {
        const result = spawnSync('/bin/ps', ['-p', String(child.pid), '-o', 'stat='], {
          encoding: 'utf8',
        })
        if (result.stdout.trim().startsWith('Z')) {
          zombie = true
          break
        }
      }
      expect(zombie).toBe(true)
      const listing = spawnSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,uid=,stat=,lstart='], {
        encoding: 'utf8',
        env: PS_ENVIRONMENT,
      })
      expect(listing.status).toBe(0)
      const snapshot = new ProcessSnapshot(listing.stdout)
      expect(snapshot.lists(leader.pid)).toBe(true)
      expect(snapshot.identity(leader.pid)).toBeUndefined()
      const fresh = vi.spyOn(processSnapshots, 'fresh').mockResolvedValueOnce(snapshot)
      try {
        await ProcessSupervisor.cleanup([leader], 10)
      } finally {
        fresh.mockRestore()
      }
      expect(systemProcessProbe.identity(child.pid!)).toBeUndefined()
      if (member) expect(systemProcessProbe.identity(member)).toBeUndefined()
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      if (member) {
        try {
          process.kill(member, 'SIGKILL')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
        }
      }
      await exited
    }
  },
  processScenarioDeadline(4)
)

it.each([true, false])(
  'reprobes an EPERM when the target exits between identity and signal (group: %s)',
  async (group) => {
    const target = { pid: 99999999, group: group ? 99999999 : 99999998, fingerprint: 'owned' }
    let gone = false
    const members = vi.fn(() => (gone ? [] : [target]))
    const identity = vi.fn(() => (gone ? undefined : target))
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      gone = true
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
    })
    try {
      await expect(
        ProcessSupervisor.cleanup([target], 0, { identity, groupMembers: members })
      ).resolves.toBeUndefined()
      expect(kill).toHaveBeenCalledExactlyOnceWith(group ? -target.group : target.pid, 'SIGTERM')
      if (group) expect(members.mock.results[1]?.value).toEqual([])
      else {
        // The group-move scan adds an earlier identity read. Check the first read after EPERM.
        const afterSignal = identity.mock.invocationCallOrder.findIndex(
          (order) => order > kill.mock.invocationCallOrder[0]!
        )
        expect(afterSignal).toBeGreaterThanOrEqual(0)
        expect(identity.mock.results[afterSignal]?.value).toBeUndefined()
      }
    } finally {
      kill.mockRestore()
    }
  }
)

it.each(['live', 'process_inventory_unavailable', 'process_identity_changed'])(
  'never confirms cleanup after EPERM when the fresh group probe is %s',
  async (mode) => {
    const leader = { pid: 99999999, group: 99999999, fingerprint: 'owned' }
    let attempted = false
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      attempted = true
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
    })
    try {
      const cleanup = ProcessSupervisor.cleanup([leader], 0, {
        identity: () => leader,
        groupMembers: () => {
          if (attempted && mode !== 'live') throw new Error(mode)
          return [leader]
        },
      })
      if (mode === 'live') await expect(cleanup).rejects.toMatchObject({ code: 'EPERM' })
      else await expect(cleanup).rejects.toThrow(mode)
      expect(kill).toHaveBeenCalledExactlyOnceWith(-leader.group, 'SIGTERM')
    } finally {
      kill.mockRestore()
    }
  }
)

it('leaves a reused PID alone and still ends everything that is ours', async () => {
  const p = (pid: number, group: number, fingerprint: string) => ({ pid, group, fingerprint })
  const reusedLeader = p(99999990, 99999990, 'old-leader'),
    reusedTool = p(99999991, 99999999, 'old-tool'),
    moved = p(99999992, 99999999, 'moved'),
    leader = p(99999999, 99999999, 'owned')
  const movedMember = p(99999993, moved.pid, 'moved-member')
  const running = new Map(
    [
      movedMember,
      p(reusedLeader.pid, reusedLeader.pid, 'stranger'),
      p(reusedTool.pid, 99999980, 'stranger'),
      { ...moved, group: moved.pid }, // the tool made a group of its own after it was recorded
      leader,
    ].map((process) => [process.pid, process])
  )
  vi.mocked(uptime).mockReturnValue(31_536_000)
  const kill = vi.spyOn(process, 'kill').mockImplementation((pid) => {
    for (const member of [...running.values()])
      if (pid === member.pid || pid === -member.group) running.delete(member.pid)
    return true
  })
  try {
    await ProcessSupervisor.cleanup([leader, reusedLeader, reusedTool, moved], 0, {
      identity: (pid) => running.get(pid),
      groupMembers: (of) => {
        const actual = running.get(of.pid)
        if (actual && actual.fingerprint !== of.fingerprint)
          throw new Error('process_identity_changed')
        return [...running.values()].filter((member) => member.group === of.group)
      },
    })
    expect([...running.values()].map((member) => member.fingerprint)).toEqual([
      'stranger',
      'stranger',
    ])
    // The moved tool is the proven leader of a live group, including an unsampled member.
    expect(kill.mock.calls.map(([pid]) => pid).sort()).toEqual([-leader.pid, -moved.pid].sort())
  } finally {
    kill.mockRestore()
    vi.mocked(uptime).mockReset()
  }
})

it('never signals a group that took the number of one recorded before the machine started', async () => {
  const recorded = { pid: 99999990, group: 99999990, fingerprint: 'utc:Thu Jan  1 10:00:00 2015' }
  const stranger = { pid: 99999993, group: 99999990, fingerprint: 'stranger' }
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
  try {
    await ProcessSupervisor.cleanup([recorded], 0, {
      identity: (pid) => (pid === stranger.pid ? stranger : undefined),
      groupMembers: () => [stranger],
    })
    expect(kill).not.toHaveBeenCalled()
  } finally {
    kill.mockRestore()
  }
})

it('ends the rest before it reports a process it cannot tell apart', async () => {
  const start = () =>
    spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      stdio: 'ignore',
    })
  const children = [start(), start()]
  const exited = children.map((child) => once(child, 'exit'))
  try {
    await Promise.all(children.map((child) => once(child, 'spawn')))
    const [owned, other] = children.map((child) => systemProcessProbe.identity(child.pid!)!)
    // The same moment as an earlier release would have written it in Nepal.
    const at = new Date(Date.parse(other!.fingerprint.slice(4) + ' UTC') + 5.75 * 3_600_000)
    const [day, date, month, year, time] = at.toUTCString().replace(',', '').split(' ')
    const uncertain = { ...other!, fingerprint: `${day} ${month} ${date} ${time} ${year}` }
    await expect(ProcessSupervisor.cleanup([owned!, uncertain], 10)).rejects.toThrow(
      'process_identity_changed'
    )
    expect(systemProcessProbe.identity(owned!.pid)).toBeUndefined()
    expect(systemProcessProbe.identity(other!.pid)).toEqual(other)
  } finally {
    for (const child of children) child.kill('SIGKILL')
    await Promise.all(exited)
  }
})

it.each([false, true])(
  'retries stop-time discovery, including a detached tool (persistent outage: %s)',
  async (persistent) => {
    vi.useFakeTimers()
    vi.mocked(uptime).mockReturnValue(31_536_000)
    const rootPid = 99999990
    const toolPid = 99999991
    const start = 'Mon Dec 28 10:00:00 2026'
    const rootRow = `${rootPid} 1 1 1 S ${start}`
    const toolRow = `${toolPid} ${rootPid} ${toolPid} 1 S ${start}`
    const root = new ProcessSnapshot(rootRow).identity(rootPid)!
    const live = new Map([
      [rootPid, rootRow],
      [toolPid, toolRow],
    ])
    const signals: number[] = []
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0) throw Object.assign(new Error('gone'), { code: 'ESRCH' })
      signals.push(pid)
      live.delete(Math.abs(pid))
      return true
    })
    const began = Date.now()
    const fresh = vi.spyOn(processSnapshots, 'fresh').mockImplementation(async () => {
      if (persistent || Date.now() - began < 500) throw new Error('process_inventory_unavailable')
      return new ProcessSnapshot(['1 0 1 0 S ' + start, ...live.values()].join('\n'))
    })
    try {
      const cleanup = ProcessSupervisor.cleanup([root], 10, systemProcessProbe, root)
      const result = persistent
        ? expect(cleanup).rejects.toThrow('process_inventory_unavailable')
        : expect(cleanup).resolves.toBeUndefined()
      await vi.advanceTimersByTimeAsync(499)
      expect(signals).toEqual([])
      await vi.runAllTimersAsync()
      await result
      expect(fresh.mock.calls.length).toBeGreaterThan(1)
      expect(signals).toEqual(persistent ? [] : [-toolPid, rootPid])
    } finally {
      fresh.mockRestore()
      vi.mocked(uptime).mockReset()
      kill.mockRestore()
      vi.useRealTimers()
    }
  }
)

it.each([false, true])(
  'leaves unproven members of an unlisted leader alone (known member: %s)',
  async (known) => {
    const leader = { pid: 93001, group: 93001, fingerprint: 'leader' }
    const member = { pid: 93002, group: 93001, fingerprint: 'member' }
    vi.mocked(uptime).mockReturnValue(31_536_000)
    let live = true
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      live = false
      return true
    })
    try {
      const cleanup = ProcessSupervisor.cleanup(known ? [leader, member] : [leader], 0, {
        identity: (pid) => (pid === member.pid && live ? member : undefined),
        groupMembers: () => (live ? [member] : []),
      })
      if (known) {
        await cleanup
        expect(kill).toHaveBeenCalledExactlyOnceWith(member.pid, 'SIGTERM')
      } else {
        await expect(cleanup).rejects.toThrow('process_cleanup_unconfirmed')
        expect(kill).not.toHaveBeenCalled()
      }
    } finally {
      kill.mockRestore()
      vi.mocked(uptime).mockReset()
    }
  }
)

it('uses a verified listed zombie even when its wall-clock start appears to precede boot', async () => {
  const pid = 93001
  const member = 93002
  const start = 'Thu Jan 1 10:00:00 2015'
  const leader = { pid, group: pid, fingerprint: 'utc:' + start }
  const zombie = pid + ' 1 ' + pid + ' 1 Z ' + start
  const liveMember = member + ' 1 ' + pid + ' 1 S ' + start
  vi.mocked(uptime).mockReturnValue(3600)
  let live = true
  const kill = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if (signal === 0) throw Object.assign(new Error('gone'), { code: 'ESRCH' })
    if (target === -pid) live = false
    return true
  })
  const fresh = vi
    .spyOn(processSnapshots, 'fresh')
    .mockImplementation(
      async () => new ProcessSnapshot([zombie, ...(live ? [liveMember] : [])].join('\n'))
    )
  try {
    await ProcessSupervisor.cleanup([leader], 0)
    expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([[-pid, 'SIGTERM']])
    expect(live).toBe(false)
  } finally {
    fresh.mockRestore()
    kill.mockRestore()
    vi.mocked(uptime).mockReset()
  }
})
