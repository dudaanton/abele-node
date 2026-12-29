import { spawnSync } from 'node:child_process'

import type { ProcessIdentity, ProcessProbe } from '@abele/provider-contract'
import { beforeBoot, processState, sameProcess, unchanged } from './evidence.js'
import { ProcessSnapshot, processSnapshots, retryInventory } from './snapshot.js'
export type { ProcessIdentity, ProcessProbe } from '@abele/provider-contract'
export function identity(pid: number): ProcessIdentity | undefined {
  const observed = processState(pid)
  // A zombie cannot execute/fork and needs its parent's waitpid, not a signal.
  // Darwin kill(-pgid) returns EPERM for a zombie-only group even for our UID.
  return observed?.zombie ? undefined : observed?.identity
}
function inventory(format: string): number[][] {
  const r = spawnSync('/bin/ps', ['-axo', format], {
    encoding: 'utf8',
    timeout: 2000,
    maxBuffer: 1024 * 1024,
  })
  if (r.error || r.signal || r.status !== 0 || !r.stdout?.trim())
    throw new Error('process_inventory_unavailable')
  const rows = r.stdout
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
  if (rows.some((row) => row.length !== 2 || row.some((n) => !Number.isSafeInteger(n) || n < 0)))
    throw new Error('process_inventory_unavailable')
  return rows
}
export function descendants(root: number): ProcessIdentity[] {
  const rows = inventory('pid=,ppid='),
    found = new Set([root])
  for (let pass = 0; pass < rows.length; pass++) {
    const before = found.size
    for (const [pid, parent] of rows) if (pid && parent && found.has(parent)) found.add(pid)
    if (before === found.size) break
  }
  return [...found].map(identity).filter((p): p is ProcessIdentity => !!p)
}
export function groupMembers(leader: ProcessIdentity): ProcessIdentity[] {
  // Even a zombie leader must fence group reuse by its immutable identity.
  // Ignore its non-executing state only when listing members, not this check.
  const actual = processState(leader.pid)?.identity
  if (actual && !unchanged(leader, actual)) throw new Error('process_identity_changed')
  return inventory('pid=,pgid=')
    .filter(([, group]) => group === leader.group)
    .map(([pid]) => identity(pid!))
    .filter((p): p is ProcessIdentity => !!p)
}
export const systemProcessProbe: ProcessProbe = { identity, groupMembers }
/** What runs now, to be asked about many processes at once. The system is read by one shared,
 * asynchronous `ps`; an injected probe answers for itself. */
export async function observe(
  probe: ProcessProbe,
  recorded: Iterable<ProcessIdentity> = []
): Promise<ProcessProbe | ProcessSnapshot> {
  if (probe !== systemProcessProbe) return probe
  const snapshot = await processSnapshots.fresh()
  await snapshot.recognise(recorded)
  return snapshot
}
/** Compares without starting a process when the view can. */
export const compareIn = (view: ProcessProbe) =>
  view instanceof ProcessSnapshot ? view.compare : sameProcess
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))
export class ProcessSupervisor {
  /** Immutable start/group evidence fences signals; failed probes never prove cleanup. A PID that
   * now belongs to another process proves the recorded one is gone: it is left alone. */
  static async cleanup(
    evidence: ProcessIdentity[],
    grace = 500,
    probe: ProcessProbe = systemProcessProbe,
    root?: ProcessIdentity
  ): Promise<void> {
    const collected = new Map(evidence.map((p) => [p.pid, p])),
      uncertain = new Set<number>()
    const leaders = () => [...collected.values()].filter((p) => p.pid === p.group)
    // One look serves a whole round of signals, which follows it without a pause.
    let view: ProcessProbe | undefined
    // Retry unavailable probes, never changed identities or signal failures.
    const retryProbe = <T>(read: (view: ProcessProbe) => T) =>
      retryInventory(async () => {
        try {
          view ??= await observe(probe, collected.values())
          return read(view)
        } catch (error) {
          view = undefined
          throw error
        }
      })
    /** The recorded process as it runs now, or nothing to signal. */
    const confirm = async (recorded: ProcessIdentity) => {
      const { actual, verdict, listed } = await retryProbe((view) => {
        const actual = view.identity(recorded.pid)
        return {
          actual,
          verdict: actual && compareIn(view)(recorded, actual),
          listed: view instanceof ProcessSnapshot && view.lists(recorded.pid),
        }
      })
      if (!actual) {
        // Its group number may belong to somebody else since the machine started again.
        if (recorded.pid === recorded.group && !listed && beforeBoot(recorded))
          collected.delete(recorded.pid)
        return
      }
      if (verdict === 'same') {
        // A process of ours can move to a group of its own after it was recorded.
        collected.set(actual.pid, actual)
        return actual
      }
      // Neither ours to signal nor proven gone: end the rest first, then report it.
      if (verdict === 'unknown') uncertain.add(recorded.pid)
      collected.delete(recorded.pid)
    }
    const leaderListed = (view: ProcessProbe, leader: ProcessIdentity) => {
      if (view instanceof ProcessSnapshot) return view.lists(leader.pid)
      const actual = view.identity(leader.pid)
      return !!actual && actual.group === leader.group && compareIn(view)(leader, actual) === 'same'
    }
    const fencedViews = new Map<number, ProcessProbe>()
    const collectGroup = (view: ProcessProbe, leader: ProcessIdentity) => {
      const members = view.groupMembers(leader)
      if (!leaderListed(view, leader)) {
        fencedViews.delete(leader.pid)
        return members.some((member) => {
          const known = collected.get(member.pid)
          return !known || compareIn(view)(known, member) !== 'same'
        })
      }
      fencedViews.set(leader.pid, view)
      for (const member of members) collected.set(member.pid, member)
      return false
    }
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      view = undefined
      fencedViews.clear()
      if (root) {
        const descendants = await retryProbe((view) => {
          if (!(view instanceof ProcessSnapshot)) return []
          const actual = view.identity(root.pid)
          return actual && view.compare(root, actual) === 'same' ? view.descendants(root.pid) : []
        })
        for (const p of descendants) collected.set(p.pid, p)
      }
      // Refresh group moves before listing groups, including a member that became a leader.
      for (const recorded of [...collected.values()]) await confirm(recorded)
      for (const leader of leaders()) await retryProbe((view) => collectGroup(view, leader))
      const signalledGroups = new Set<number>()
      for (const expected of [...collected.values()].reverse()) {
        if (expected.pid === process.pid) continue
        const actual = await confirm(expected)
        if (!actual) continue
        const group = leaders().find((p) => p.pid === actual.group && p.pid !== process.pid)
        const leader = group && view && fencedViews.get(group.pid) === view ? group : undefined
        try {
          if (leader) {
            if (!signalledGroups.has(actual.group)) {
              process.kill(-actual.group, signal)
              signalledGroups.add(actual.group)
            }
          } else process.kill(actual.pid, signal)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'ESRCH') continue
          // A live target can become a zombie after the pre-signal snapshot.
          // EPERM alone proves nothing: recheck the entire fenced group (or
          // individual PID). Live members, changed identities and failed probes
          // must still fail cleanup; final verification below remains required.
          view = undefined
          if (
            code === 'EPERM' &&
            (await retryProbe((view) =>
              leader ? view.groupMembers(leader).length === 0 : !view.identity(actual.pid)
            ))
          )
            continue
          throw error
        }
      }
      await delay(grace)
    }
    // SIGKILL delivery is asynchronous: positively confirm the entire fenced group.
    const deadline = Date.now() + 5000
    let backoff = 25
    for (;;) {
      view = undefined
      const live = await retryProbe((view) => {
        let unproven = false
        for (const leader of leaders()) unproven = collectGroup(view, leader) || unproven
        const recordedLive = [...collected.values()].some((expected) => {
          if (expected.pid === process.pid) return false
          const actual = view.identity(expected.pid)
          return actual && compareIn(view)(expected, actual) !== 'replaced'
        })
        if (!recordedLive && unproven) throw new Error('process_cleanup_unconfirmed')
        return recordedLive
      })
      if (!live) {
        if (uncertain.size) throw new Error('process_identity_changed')
        return
      }
      if (Date.now() >= deadline) throw new Error('process_cleanup_unconfirmed')
      await delay(backoff)
      backoff = Math.min(backoff * 2, 250)
    }
  }
}
