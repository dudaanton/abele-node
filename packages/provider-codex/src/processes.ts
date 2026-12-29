import {
  ProcessSnapshot,
  ProcessSupervisor,
  carriesMarker,
  compareIn,
  groupGone,
  markedProcesses as sweepMarked,
  newRunMarker,
  observe,
  retryInventory,
  sameProcess,
  systemProcessProbe,
} from '@abele/provider-claude'
import type { ProcessIdentity, ProcessProbe } from '@abele/provider-contract'

export const CODEX_PROCESS_MARKER = 'ABELE_CODEX_RUN_MARKER'
export const newProcessMarker = newRunMarker
export function validateProcessMarker(marker: string) {
  if (!/^[a-f0-9]{64}$/.test(marker)) throw new Error('codex_invalid_process_marker')
}
export const markerInEnvironment = (value: Buffer | string, marker: string, platform: string) =>
  carriesMarker(value, CODEX_PROCESS_MARKER, marker, platform)
export const markedProcesses = (marker: string, probe?: ProcessProbe) =>
  sweepMarked(CODEX_PROCESS_MARKER, marker, probe)

/** Same sampled descendant ownership as the shared supervisor, plus a marker sweep. */
export class CodexProcessInventory {
  private evidence = new Map<number, ProcessIdentity>()
  constructor(
    readonly marker: string,
    private persist: (p: ProcessIdentity[]) => void,
    private probe: ProcessProbe = systemProcessProbe,
    private sweep: (
      marker: string,
      probe: ProcessProbe
    ) => ProcessIdentity[] | Promise<ProcessIdentity[]> = markedProcesses
  ) {
    validateProcessMarker(marker)
  }
  hasDescendants(root: ProcessIdentity) {
    return [...this.evidence.keys()].some((pid) => pid !== root.pid)
  }
  add(fresh: ProcessIdentity[]) {
    let changed = false
    for (const identity of fresh) {
      const previous = this.evidence.get(identity.pid)
      if (previous && sameProcess(previous, identity) !== 'same')
        throw new Error('process_identity_changed')
      if (!previous || previous.group !== identity.group) changed = true
      this.evidence.set(identity.pid, identity)
    }
    if (changed) this.persist([...this.evidence.values()])
  }
  /** Drops what is proven gone. A PID that belongs to somebody else now proves that too, except for
   * the root of a live session. In a cleanup (no root) a process that cannot be told apart stays:
   * the supervisor ends the rest first and then reports it. */
  refresh(root?: ProcessIdentity, view: ProcessProbe = this.probe) {
    const compare = compareIn(view)
    const refreshed = new Map(this.evidence)
    let changed = false
    for (const expected of this.evidence.values()) {
      const actual = view.identity(expected.pid)
      const verdict = actual && compare(expected, actual)
      // A tool's leader can be gone while its group runs, and a member born between two samples
      // may keep no marker: then the leader is all that leads to it.
      if (!actual && expected.pid === expected.group && !groupGone(expected, view)) continue
      if (!actual || (verdict === 'replaced' && expected.pid !== root?.pid)) {
        refreshed.delete(expected.pid)
        changed = true
        continue
      }
      if (verdict !== 'same') {
        if (root) throw new Error('process_identity_changed')
        continue
      }
      // A same-birth process can change its group by detaching; retain its new group.
      if (actual.group !== expected.group) {
        refreshed.set(actual.pid, actual)
        changed = true
      }
    }
    // A failed probe cannot commit a partially refreshed inventory.
    if (changed) {
      this.persist([...refreshed.values()])
      this.evidence = refreshed
    }
  }
  sample(root: ProcessIdentity, view: ProcessProbe = this.probe) {
    const actual = view.identity(root.pid)
    if (actual) {
      if (compareIn(view)(root, actual) !== 'same') throw new Error('process_identity_changed')
      this.add([actual])
    }
    // Discard old child births before admitting freshly observed descendants at
    // the same PID. A replacement is never adopted solely because its PID matches.
    this.refresh(root, view)
    if (actual && view instanceof ProcessSnapshot) this.add(view.descendants(root.pid))
  }
  /** The marker proves ownership by itself, whatever was recorded at the same PID before. */
  private async mark() {
    const marked = await retryInventory(() => this.sweep(this.marker, this.probe))
    let changed = false
    for (const identity of marked) {
      const known = this.evidence.get(identity.pid)
      changed ||= known?.fingerprint !== identity.fingerprint || known.group !== identity.group
      this.evidence.set(identity.pid, identity)
    }
    if (changed) this.persist([...this.evidence.values()])
    return marked.length
  }
  async cleanup() {
    for (let pass = 0; pass < 3; pass++) {
      await this.mark()
      await retryInventory(async () =>
        this.refresh(undefined, await observe(this.probe, this.evidence.values()))
      )
      await ProcessSupervisor.cleanup([...this.evidence.values()], 100, this.probe)
      if (!(await this.mark())) return
    }
    throw new Error('process_cleanup_unconfirmed')
  }
}
