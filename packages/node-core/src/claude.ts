import { LspTools } from './lsp/tools.js'
import { randomUUID, createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { ChannelError } from '@abele/channel-protocol'
import {
  PromptSchema,
  ToolPermissionsSchema,
  type SessionSettings,
  SessionSchema,
  type Prompt,
  type ExpectedExecutionTarget,
  providerSessionUpdates,
} from '@abele/node-protocol'
import type {
  ProviderRun,
  DebuggerToolBridge,
  ProcessIdentity,
  PermissionAction,
  ProviderEvent as ClaudeEvent,
  ProviderAction as PiAction,
} from '@abele/provider-contract'
import { recordProcess, recordedProcess } from '@abele/provider-claude'
import type { NodeCore } from './index.js'
import { canonical } from './canonical.js'
import { missingPiDependencies } from './pi-diagnostics.js'
import type { ProviderAdapter } from './providers.js'
import { Shutdown } from './shutdown.js'
import { updateInProgress, tryRunAdmission } from './update-lock.js'
import { DebuggerRunBinding } from './debugger/run.js'
import { RunTargetTools } from './run-target-tools.js'
import {
  CleanupUnconfirmed,
  cleanupFailed,
  cleanupReason,
  newCleanupRetry,
  type CleanupRetry,
} from './cleanup-retry.js'
import { LiveSessions, startedSoon, type LiveOptions } from './live-sessions.js'

type Input = Record<string, string | number | null>
const actor = { kind: 'node' } as const
/** A question goes to every device whole; the owner approves exactly what it shows. */
const PROMPT_BYTES = 128 * 1024
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))
type ActiveRun = {
  run_id: string
  run?: ProviderRun
  starting: boolean
  completion?: Promise<void>
  debugger?: DebuggerToolBridge
  cleaning?: Promise<void>
  terminal?: boolean
  retry?: CleanupRetry
}
/** The durable queue is the only input owner. External process effects are never inside SQL transactions. */
export class ProviderSessions {
  private active = new Map<string, ActiveRun>()
  hasExecution(session_id: string) {
    return (
      this.active.has(session_id) ||
      this.live.hasExecution(session_id) ||
      !!this.core.db
        .prepare("SELECT 1 FROM provider_runs WHERE session_id=? AND state='active'")
        .get(session_id)
    )
  }
  private stopping = false
  private startError?: { error: unknown }
  /** Long-lived processes for owner sessions; delegated work stays one process per message. */
  readonly live: LiveSessions
  constructor(
    private core: NodeCore,
    private adapters: ReadonlyMap<string, ProviderAdapter> = new Map(),
    liveOptions: LiveOptions = {}
  ) {
    this.live = new LiveSessions(core, this, liveOptions)
  }
  adapterFor(provider: string) {
    return this.adapters.get(provider)
  }
  permissionPolicy(provider: string, settings: SessionSettings = {}) {
    const adapter = this.adapterFor(provider)
    const permission_mode =
      settings.permission_mode ?? adapter?.sessionDefaults?.().permission_mode ?? 'manual'
    const per_action_approval = adapter?.configuration.per_action_approval !== false
    const bypassUnavailable =
      permission_mode === 'bypassPermissions' &&
      !adapter?.configuration.permission_modes?.includes(permission_mode)
    return ToolPermissionsSchema.parse({
      permission_mode,
      per_action_approval,
      status:
        !bypassUnavailable && (permission_mode === 'bypassPermissions' || per_action_approval)
          ? 'supported'
          : 'unsupported',
      ...(bypassUnavailable ? { reason: 'bypass_unavailable' } : {}),
      ...(!per_action_approval && permission_mode !== 'bypassPermissions'
        ? { reason: 'interactive_approval_unsupported' }
        : {}),
    })
  }
  assertPermissionPolicy(session_id: string) {
    const session = this.core.session(session_id)
    const current = this.permissionPolicy(session.provider, {
      ...session.settings,
      permission_mode:
        session.settings?.permission_mode ?? session.tool_permissions?.permission_mode ?? 'manual',
    })
    // Check both the persisted admission and the current runner after reconnect/update.
    if (current.status === 'unsupported' || session.tool_permissions?.status === 'unsupported')
      throw new Error(
        current.reason ?? session.tool_permissions?.reason ?? 'interactive_approval_unsupported'
      )
    return current
  }
  isAvailable(provider: string) {
    return this.adapterFor(provider)?.available ?? false
  }
  admissionFailed(
    session_id: string,
    input_id: string,
    run_id: string,
    reason: string,
    outcome = 'not_dispatched'
  ) {
    const text =
      reason === 'interactive_approval_unsupported'
        ? 'This provider cannot run in Ask mode. Select Bypass explicitly to start it.'
        : ['codex_bypass_unavailable', 'bypass_unavailable'].includes(reason)
          ? 'Codex Bypass requires the node owner to enable the explicit Bypass opt-in.'
          : `Run could not start: ${reason}`
    this.core.append(session_id, 'run.failed', actor, { run_id, input_id, reason, outcome })
    this.core.append(session_id, 'session.update', actor, {
      run_id,
      update: {
        kind: 'notice',
        level: 'error',
        code: reason.slice(0, 64),
        text: text.slice(0, 4096),
      },
    })
  }
  get available() {
    return this.isAvailable('claude')
  }
  capabilities(provider = 'claude') {
    return (
      this.adapterFor(provider)?.capabilities() ?? {
        provider,
        available: false,
        diagnostic: 'Provider adapter not configured',
      }
    )
  }
  /** At boot: take over long-lived processes an earlier node left running, clean up the rest.
   * When the node stops and leaves them running (`keepLive`), their records are kept as they are.
   * `quarantine`: a run that cannot be cleaned up keeps its own target busy and is retried by the
   * drain, instead of failing the boot for every other session. `unconfirmed`: such runs are
   * collected there with their records kept, and those already in it are not tried again. */
  async reconcile(
    options: { keepLive?: boolean; quarantine?: boolean; unconfirmed?: Set<string> } = {}
  ) {
    // Older/interrupted settlement can leave an execution fence on a terminal run.
    // Reconfirm OS cleanup before releasing it, just as for an active orphan.
    const rows = this.core.db
      .prepare(
        `SELECT * FROM provider_runs WHERE state='active'
      OR run_id IN (SELECT run_id FROM execution_target_leases)`
      )
      .all() as {
      run_id: string
      session_id: string
      state: string
      processes: string
      ipc_path: string | null
      live: string | null
      live_state: string | null
      stream_offset: number
    }[]
    for (const row of rows) {
      const active = row.state === 'active'
      if (options.unconfirmed?.has(row.run_id)) continue
      if (active && row.live && options.keepLive) continue
      try {
        if (active && this.live.adoptable(row) && !this.stopping && (await this.live.adopt(row)))
          continue
        const adapter = this.adapterFor(this.core.session(row.session_id).provider)
        if (!adapter) throw new Error('provider_reconciliation_required')
        this.core.debuggerControl.settleRun(row.run_id)
        await adapter.reconcile(
          JSON.parse(row.processes).map(recordedProcess),
          row.ipc_path ?? undefined
        )
      } catch (error) {
        if (options.unconfirmed) {
          options.unconfirmed.add(row.run_id)
          continue
        }
        if (!options.quarantine) throw error
        this.quarantine(row, error)
        continue
      }
      this.core.transaction(() => {
        if (active)
          this.core.db
            .prepare("UPDATE provider_runs SET state='unknown' WHERE run_id=?")
            .run(row.run_id)
        this.core.resources.targets.settle(row.session_id, row.run_id)
        // A long-lived process did not survive the node: say so where its chat is read.
        if (active && (row.live || this.live.handles(row.session_id))) this.live.lost(row)
      })
    }
  }
  private quarantine(
    row: Parameters<LiveSessions['quarantine']>[0] & { state: string },
    error: unknown
  ) {
    const { session_id, run_id } = row
    this.core.transaction(() => {
      if (row.live || this.live.handles(session_id)) {
        if (row.state === 'active') this.live.lost(row)
        this.live.quarantine(row)
        this.reportUnconfirmed(session_id, { run_id }, cleanupReason(error))
      } else {
        const slot = { run_id, starting: false, terminal: true, retry: newCleanupRetry() }
        cleanupFailed(slot.retry)
        this.active.set(session_id, slot)
        this.reportUnconfirmed(session_id, slot, cleanupReason(error))
      }
    })
  }
  /** Each reason once: the retries of one cleanup do not fill the chat's journal. */
  private reportUnconfirmed(
    session_id: string,
    slot: Pick<ActiveRun, 'run_id' | 'retry'>,
    reason: string,
    timeout_ms?: number
  ) {
    if (slot.retry?.reported.has(reason)) return
    slot.retry?.reported.add(reason)
    this.core.append(session_id, 'session.error', actor, {
      run_id: slot.run_id,
      code: 'process_cleanup_unconfirmed',
      reason,
      ...(timeout_ms ? { timeout_ms } : {}),
      message: timeout_ms
        ? 'Provider cleanup exceeded the wait limit; this execution target remains busy.'
        : 'Provider cleanup is unconfirmed; this execution target remains busy.',
    })
  }
  /** `keepLive`: long-lived sessions keep running for the next node to adopt (a restart, an update).
   * Every session is ended before a cleanup that stays unconfirmed is reported. */
  async stop({
    shutdown = new Shutdown(),
    ...options
  }: { keepLive?: boolean; shutdown?: Shutdown } = {}) {
    this.stopping = true
    await shutdown.phase('sessions', 0.72, () =>
      options.keepLive ? this.live.detachAll(shutdown) : this.live.stopAll(shutdown)
    )
    const unconfirmed = new Set(this.live.unconfirmed())
    // Not a process that stays but a node that cannot write: reported as what it is.
    let storage: unknown
    const ended = await shutdown.phase('runs', 0.82, async () => {
      await this.endRuns(shutdown, unconfirmed, (error) => (storage ??= error))
      // Durable orphan records are also obligations, never a successful empty-map stop.
      await this.reconcile({ ...options, unconfirmed })
    })
    // Whatever did not answer keeps its record too.
    if (!ended) for (const slot of this.active.values()) unconfirmed.add(slot.run_id)
    if (storage) throw storage
    if (unconfirmed.size) throw new CleanupUnconfirmed([...unconfirmed])
  }
  private async endRuns(
    shutdown: Shutdown,
    unconfirmed: Set<string>,
    unwritable: (error: unknown) => void
  ) {
    while (shutdown.left(0.82)) {
      const left = [...this.active].filter(([, slot]) => !unconfirmed.has(slot.run_id))
      if (!left.length) break
      await Promise.all(
        left
          .filter(([, slot]) => !slot.starting)
          .map(async ([session, slot]) => {
            await slot.cleaning
            if (this.active.get(session) !== slot) return
            await this.retryCleanup(session, slot).catch((error) => {
              if (error instanceof ChannelError && error.code === 'storage_unavailable')
                unwritable(error)
              unconfirmed.add(slot.run_id)
            })
          })
      )
      if (left.some(([, slot]) => slot.starting)) await delay(20)
    }
  }
  private async retryCleanup(session: string, slot: ActiveRun) {
    if (slot.run) {
      await slot.run.interrupt()
      const result = await slot.run.done
      await slot.completion
      if (result.reason === 'process_cleanup_unconfirmed') {
        const row = this.core.db
          .prepare('SELECT processes,ipc_path FROM provider_runs WHERE run_id=?')
          .get(slot.run_id) as { processes: string; ipc_path: string | null }
        const adapter = this.adapterFor(this.core.session(session).provider)
        if (!adapter) throw new Error('provider_reconciliation_required')
        await adapter.reconcile(
          JSON.parse(row.processes).map(recordedProcess),
          row.ipc_path ?? undefined
        )
      }
    } else {
      const row = this.core.db
        .prepare('SELECT processes,ipc_path FROM provider_runs WHERE run_id=?')
        .get(slot.run_id) as { processes: string; ipc_path: string | null } | undefined
      if (row) {
        const adapter = this.adapterFor(this.core.session(session).provider)
        if (!adapter) throw new Error('provider_reconciliation_required')
        await adapter.reconcile(
          JSON.parse(row.processes).map(recordedProcess),
          row.ipc_path ?? undefined
        )
      }
    }
    this.core.transaction(() => {
      const input = this.core.db.prepare('SELECT * FROM inputs WHERE run_id=?').get(slot.run_id) as
        Input | undefined
      if (input && ['dispatching', 'delivered'].includes(String(input.state)))
        this.core.transition(input, 'delivery_unknown')
      this.invalidate(slot.run_id)
      this.core.db
        .prepare("UPDATE provider_runs SET state='settled' WHERE run_id=?")
        .run(slot.run_id)
      this.core.resources.targets.settle(session, slot.run_id)
      this.core.append(session, 'session.update', actor, {
        run_id: slot.run_id,
        update: {
          kind: 'notice',
          level: 'info',
          code: 'process_cleanup_confirmed',
          text: 'Provider cleanup is confirmed. The execution target is available again.',
        },
      })
    })
    if (this.active.get(session) === slot) this.active.delete(session)
  }
  async drain() {
    // Validate queued targets even when their session is quarantined for cleanup.
    // Otherwise a deleted folder can leave a follow-up queued forever.
    for (const input of this.core.db
      .prepare("SELECT * FROM inputs WHERE state IN ('accepted','queued')")
      .all() as Input[]) {
      const session_id = String(input.session_id)
      if (this.core.workspaceProvisioning(session_id)) continue
      // A start under way finds out and reports it itself.
      if (this.active.get(session_id)?.starting) continue
      const path = this.core.resources.targets.pathForSession(session_id)
      if (path && !existsSync(path))
        this.core.transaction(() => {
          this.core.transition(input, 'failed')
          this.admissionFailed(
            session_id,
            String(input.input_id),
            String(input.run_id ?? input.input_id),
            'execution_target_missing'
          )
        })
    }
    for (const [session, active] of this.active) {
      if (active.starting) continue
      const input = this.core.db
        .prepare('SELECT * FROM inputs WHERE run_id=?')
        .get(active.run_id) as Input | undefined
      if (input && ['dispatching', 'delivered'].includes(String(input.state))) {
        try {
          this.core.checkExecution(String(input.principal_id), session)
        } catch {
          this.core.transaction(() => {
            this.core.transition(input, 'delivery_unknown')
            this.invalidate(active.run_id)
            this.core.append(session, 'run.interrupted', actor, {
              run_id: active.run_id,
              reason: 'execution_authority_revoked',
            })
          })
        }
      }
      if (
        !['dispatching', 'delivered'].includes(String(input?.state)) &&
        !active.cleaning &&
        Date.now() >= (active.retry?.until ?? 0)
      ) {
        active.terminal = true
        const retry = (active.retry ??= newCleanupRetry())
        // Cleanup may hang or fail. Keep the target quarantined, but never hold
        // admission for unrelated targets while waiting on a provider process.
        active.cleaning = this.retryCleanup(session, active)
          .catch((error) => {
            cleanupFailed(retry)
            this.reportUnconfirmed(session, active, cleanupReason(error))
          })
          .finally(() => {
            active.cleaning = undefined
          })
      }
    }
    // Admit unrelated work first. Then give ordinary interrupts/revocations a
    // bounded opportunity to finish durable settlement before returning to the
    // caller. A leaked process keeps only its target quarantined after this bound.
    const cleaning = [...this.active].flatMap(([session, slot]) =>
      // Only the first attempt is worth waiting for: a quarantined run holds up nobody's messages.
      slot.cleaning && !slot.retry?.failures ? [{ session, slot, promise: slot.cleaning }] : []
    )
    try {
      await this.dispatchQueued()
    } finally {
      if (cleaning.length) {
        let timeout: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            Promise.all(cleaning.map(({ promise }) => promise)),
            new Promise<void>((resolve) => {
              timeout = setTimeout(resolve, 5000)
            }),
          ])
          for (const { session, slot, promise } of cleaning)
            if (slot.cleaning === promise)
              this.reportUnconfirmed(session, slot, 'cleanup_timeout', 5000)
        } finally {
          clearTimeout(timeout)
        }
      }
    }
  }
  private async dispatchQueued() {
    await this.live.drain(this.stopping)
    if (this.stopping || updateInProgress(this.core.stateDir)) return
    const rows = this.core.db
      .prepare("SELECT * FROM inputs WHERE state IN ('accepted','queued') ORDER BY ordinal")
      .all() as Input[]
    const begun: Promise<void>[] = [],
      admissions: Promise<void>[] = []
    for (const input of rows) {
      if (
        this.stopping ||
        updateInProgress(this.core.stateDir) ||
        [...this.active.values()].filter((slot) => !slot.terminal).length >= 4
      )
        break
      const session = this.core.session(String(input.session_id))
      const adapter = this.adapterFor(session.provider)
      if (
        session.provider === 'fake' ||
        !adapter?.available ||
        this.active.has(session.session_id) ||
        this.live.handles(session.session_id)
      )
        continue
      if (
        (!session.workspace_id && !this.core.resources.targets.bound(session.session_id)) ||
        this.core.workspaceProvisioning(session.session_id)
      )
        continue
      // Reserve worker ownership before any asynchronous validation; no two drain calls can select it.
      const slot: ActiveRun = { run_id: randomUUID(), starting: true }
      this.active.set(session.session_id, slot)
      admissions.push(
        new Promise((admitted) => {
          // Never rejects: an error a start could not record itself fails the next pass instead.
          begun.push(
            this.start(input, session, adapter, slot, admitted)
              .catch((error: unknown) => {
                this.startError ??= { error }
              })
              .finally(admitted)
          )
        })
      )
    }
    // The node's own checks belong to this pass; how long a provider takes to start does not.
    await Promise.all(admissions)
    await startedSoon(begun)
    const failed = this.startError
    this.startError = undefined
    if (failed) throw failed.error
  }
  /** One bounded run, from its admission to a provider that runs it. A slow one goes on by itself:
   * its slot keeps the session, and the messages of every other chat are delivered meanwhile. */
  private async start(
    input: Input,
    session: ReturnType<NodeCore['session']>,
    adapter: ProviderAdapter,
    slot: ActiveRun,
    admitted: () => void
  ) {
    const { run_id } = slot
    try {
      const toolPermissions = this.assertPermissionPolicy(session.session_id)
      const expected = (
        JSON.parse(String(input.body)) as { expected_target?: ExpectedExecutionTarget }
      ).expected_target
      this.core.checkExecution(String(input.principal_id), session.session_id, expected)
      const executionTarget = await this.core.resources.targets.runtime(session.session_id)
      const project = executionTarget.project
      if (!this.core.resources.targets.canLease(executionTarget, session.session_id)) {
        this.active.delete(session.session_id)
        return
      }
      if (project.trust !== 'trusted') throw new ChannelError('project_untrusted')
      const releaseAdmission = tryRunAdmission(this.core.stateDir)
      if (!releaseAdmission) {
        this.active.delete(session.session_id)
        return
      }
      let useRepositoryPermissions = false
      try {
        if (this.stopping || updateInProgress(this.core.stateDir, true)) {
          this.active.delete(session.session_id)
          return
        }
        // Recheck cancellation and principal after async filesystem checks, before durable dispatch.
        const current = this.core.db
          .prepare('SELECT * FROM inputs WHERE input_id=?')
          .get(String(input.input_id)) as Input
        if (!['accepted', 'queued'].includes(String(current.state))) {
          this.active.delete(session.session_id)
          return
        }
        this.core.transaction(() => {
          const currentProject = this.core.resources.projects.get(project.project_id)
          if (currentProject.trust !== 'trusted') throw new ChannelError('project_untrusted')
          useRepositoryPermissions = currentProject.use_repository_claude_permissions
          this.core.checkExecution(String(input.principal_id), session.session_id, expected)
          if (!this.core.resources.targets.lease(executionTarget, session.session_id, run_id))
            throw new ChannelError('resource_busy')
          input.run_id = run_id
          this.core.db
            .prepare('UPDATE inputs SET run_id=? WHERE input_id=?')
            .run(run_id, String(input.input_id))
          this.core.transition(input, 'dispatching')
          this.core.db
            .prepare("INSERT INTO provider_runs(run_id,session_id,state) VALUES(?,?,'active')")
            .run(run_id, session.session_id)
          this.core.append(session.session_id, 'run.started', actor, {
            run_id,
            input_id: input.input_id,
            configuration: adapter.configurationForTurn({
              permission_mode: toolPermissions.permission_mode,
              use_repository_claude_permissions: useRepositoryPermissions,
            }),
            native_session_id: session.native_session_id ?? null,
          })
        })
      } finally {
        releaseAdmission()
      }
      if (
        session.provider === 'codex' &&
        !session.native_session_id &&
        this.core.db
          .prepare(
            // An earlier run may have made a thread nobody recorded. The process folder and the
            // process are recorded before anything is asked of Codex, so a run with neither ended
            // in the node's own checks and made none.
            "SELECT 1 FROM provider_runs WHERE session_id=? AND run_id<>? AND (ipc_path IS NOT NULL OR processes<>'[]')"
          )
          .get(session.session_id, run_id)
      )
        throw new Error('codex_native_binding_missing')
      const body = JSON.parse(String(input.body)) as { text: string }

      if (this.core.debugger.enabled && ['claude', 'pi'].includes(session.provider)) {
        slot.debugger = new DebuggerRunBinding(this.core, {
          authority: this.core.authority.forInstallation(String(input.principal_id)),
          run_id,
          conversation_id: session.session_id,
          workspace_id: session.workspace_id ?? null,
          active: () => {
            const current = this.core.db
              .prepare('SELECT state FROM inputs WHERE input_id=?')
              .get(String(input.input_id))
            return (
              !this.stopping &&
              !!current &&
              ['dispatching', 'delivered'].includes(String(current.state))
            )
          },
        })
      }
      if (this.core.resources.targets.bound(session.session_id)) {
        slot.debugger = new RunTargetTools(
          this.core,
          this.core.authority.forInstallation(String(input.principal_id)),
          session.session_id,
          run_id,
          () => {
            const current = this.core.db
              .prepare('SELECT state FROM inputs WHERE input_id=?')
              .get(String(input.input_id)) as { state: string } | undefined
            return (
              !this.stopping &&
              this.active.get(session.session_id) === slot &&
              !!current &&
              ['dispatching', 'delivered'].includes(current.state)
            )
          },
          slot.debugger
        )
      }
      if (session.provider !== 'claude')
        slot.debugger = new LspTools(
          this.core,
          session.session_id,
          String(input.principal_id),
          () =>
            !this.stopping &&
            !!this.core.db
              .prepare("SELECT 1 FROM provider_runs WHERE run_id=? AND state='active'")
              .get(run_id),
          slot.debugger
        )

      if (this.core.obsidianTools.configured(session.session_id))
        slot.debugger = this.core.obsidianTools.bridge(
          this.core.authority.forInstallation(String(input.principal_id)),
          session.session_id,
          run_id,
          () =>
            !this.stopping &&
            this.active.get(session.session_id) === slot &&
            !!this.core.db
              .prepare(
                "SELECT 1 FROM inputs WHERE input_id=? AND state IN ('dispatching','delivered')"
              )
              .get(String(input.input_id)),
          slot.debugger
        )
      if (session.provider === 'pi' && this.core.delegations.isActive(session.session_id))
        slot.debugger = this.core.delegations
          .reporter(session.session_id, run_id)
          .bridge(slot.debugger)
      const starting = adapter.startTurn(
        {
          session_id: session.session_id,
          run_id,
          cwd: executionTarget.path,
          text: this.core.delegations.turnText(session.session_id, body.text),
          durable_permissions: this.core.delegations.isActive(session.session_id),
          permission_mode: toolPermissions.permission_mode,
          codex_network_enabled: project.codex_network_enabled,
          ...(session.provider === 'codex' ? { effort: session.settings?.effort } : {}),
          native_session_id: session.native_session_id,
          native_session_file: session.native_session_file,
          ...(session.provider === 'codex' && session.native_session_id
            ? { native_binding: this.codexBinding(session.session_id) }
            : {}),
          use_repository_claude_permissions: useRepositoryPermissions,
        },
        {
          ...(slot.debugger ? { debugger: slot.debugger } : {}),
          processes: (evidence) => this.persistProcesses(run_id, evidence),
          reaped: (leader) =>
            this.core.transaction(() => {
              const row = this.core.db
                .prepare('SELECT processes FROM provider_runs WHERE run_id=?')
                .get(run_id) as { processes: string }
              const remaining = (JSON.parse(row.processes) as ProcessIdentity[]).filter(
                (p) => p.group !== leader.group
              )
              this.core.db
                .prepare('UPDATE provider_runs SET processes=? WHERE run_id=?')
                .run(JSON.stringify(remaining), run_id)
              this.core.append(session.session_id, 'pi.process.group_reaped', actor, {
                run_id,
                group: leader.group,
              })
            }),
          ipc: (directory) =>
            this.core.transaction(() =>
              this.core.db
                .prepare('UPDATE provider_runs SET ipc_path=? WHERE run_id=?')
                .run(directory, run_id)
            ),
          event: (event) => this.record(input, event),
          report: (report) =>
            this.core.delegations.reporter(session.session_id, run_id).report(report),
          permission: (action, signal) => this.permission(input, action, signal),
          question: (action, signal) => this.permission(input, action, signal),
        }
      )
      admitted()
      slot.run = await starting
      if (this.stopping || this.core.ownerStopRefusal(session.session_id))
        await slot.run.interrupt()
      slot.completion = slot.run.done
        .then((result) => {
          slot.debugger?.close()
          this.core.debuggerControl.settleRun(run_id)
          this.core.transaction(() => {
            const current = this.core.db
              .prepare('SELECT * FROM inputs WHERE input_id=?')
              .get(String(input.input_id)) as Input
            // An interrupt is already unknown and must never be upgraded by a late terminal record.
            if (['dispatching', 'delivered'].includes(String(current.state))) {
              const success =
                !result.reason &&
                result.result?.subtype === 'success' &&
                result.result?.is_error !== true
              const state = success
                ? 'completed'
                : result.result && !result.reason
                  ? 'failed'
                  : 'delivery_unknown'
              this.core.transition(current, state)
              this.core.append(
                session.session_id,
                success ? 'run.completed' : state === 'failed' ? 'run.failed' : 'run.interrupted',
                actor,
                {
                  run_id,
                  outcome: success ? 'success' : state === 'failed' ? 'failed' : 'unknown',
                  reason:
                    result.reason ??
                    (result.result?.is_error === true
                      ? (result.result.terminal_reason ?? 'provider_error')
                      : success
                        ? null
                        : (result.result?.subtype ?? null)),
                }
              )
            }
            this.core.append(session.session_id, 'input.reply', actor, {
              input_id: String(input.input_id),
              run_id,
              turn_id: run_id,
              outcome:
                current.state === 'completed'
                  ? 'success'
                  : current.state === 'failed'
                    ? 'failed'
                    : 'interrupted',
              final_reply: this.finalReply(session.session_id, run_id),
            })
            void this.core.resources.lsp.afterEdit(session.session_id)
            this.invalidate(run_id)
            if (result.reason === 'process_cleanup_unconfirmed') slot.terminal = true
            else
              this.core.db
                .prepare("UPDATE provider_runs SET state='settled' WHERE run_id=?")
                .run(run_id)
            if (result.reason !== 'process_cleanup_unconfirmed')
              this.core.resources.targets.settle(session.session_id, run_id)
          })
          if (
            result.reason !== 'process_cleanup_unconfirmed' &&
            this.active.get(session.session_id) === slot
          )
            this.active.delete(session.session_id)
        })
        .catch(() => {
          this.stopping = true
        })
    } catch (error) {
      try {
        slot.debugger?.close()
        this.core.debuggerControl.settleRun(run_id)
      } catch {
        this.stopping = true
      }
      let cleaned = false
      try {
        const persisted = this.core.db
          .prepare('SELECT processes,ipc_path FROM provider_runs WHERE run_id=?')
          .get(run_id) as { processes: string; ipc_path: string | null } | undefined
        cleaned = true
        if (persisted) {
          try {
            await adapter.reconcile(
              JSON.parse(persisted.processes).map(recordedProcess),
              persisted.ipc_path ?? undefined
            )
          } catch {
            cleaned = false
            slot.terminal = true
          }
        }
        this.core.transaction(() => {
          const current = this.core.db
            .prepare('SELECT * FROM inputs WHERE input_id=?')
            .get(String(input.input_id)) as Input
          if (['accepted', 'queued', 'dispatching'].includes(String(current.state)))
            this.core.transition(current, current.run_id ? 'delivery_unknown' : 'failed')
          this.admissionFailed(
            session.session_id,
            String(input.input_id),
            run_id,
            error instanceof Error ? error.message : 'provider_failed',
            input.run_id ? 'unknown' : 'not_dispatched'
          )
          this.invalidate(run_id)
          if (persisted && cleaned)
            this.core.db
              .prepare("UPDATE provider_runs SET state='settled' WHERE run_id=?")
              .run(run_id)
          if (cleaned) this.core.resources.targets.settle(session.session_id, run_id)
        })
      } finally {
        if (cleaned && this.active.get(session.session_id) === slot)
          this.active.delete(session.session_id)
      }
    } finally {
      slot.starting = false
    }
  }
  /** Inside a transaction: the exact thread, workspace, policy and model a Codex session runs under. */
  recordCodexBinding(session_id: string, thread_id: string, binding: Record<string, any>) {
    const session = this.core.session(session_id)
    if (
      session.provider !== 'codex' ||
      this.core.resources.targets.pathForSession(session_id) !== binding.workspace_path ||
      !/^[a-f0-9]{64}$/.test(binding.policy_fingerprint) ||
      typeof binding.model !== 'string' ||
      !/^[A-Za-z0-9_.:-]{1,128}$/.test(binding.model) ||
      (this.adapterFor('codex')?.configuration.model &&
        binding.model !== this.adapterFor('codex')?.configuration.model)
    )
      throw new Error('codex_native_binding_mismatch')
    const previous = this.core.db
      .prepare('SELECT * FROM codex_thread_bindings WHERE session_id=?')
      .get(session_id)
    if (
      previous &&
      (previous.thread_id !== thread_id ||
        previous.workspace_path !== binding.workspace_path ||
        // A thread keeps its policy, or the adapter checked exactly this record against it.
        ![binding.policy_fingerprint, binding.resumed_policy_fingerprint].includes(
          previous.policy_fingerprint
        ) ||
        previous.model !== binding.model)
    )
      throw new Error('codex_native_binding_mismatch')
    this.core.db
      .prepare(
        'INSERT INTO codex_thread_bindings(session_id,thread_id,workspace_path,policy_fingerprint,model) VALUES(?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET policy_fingerprint=excluded.policy_fingerprint'
      )
      .run(session_id, thread_id, binding.workspace_path, binding.policy_fingerprint, binding.model)
  }
  codexBinding(session_id: string) {
    const binding = this.core.db
      .prepare(
        'SELECT workspace_path,policy_fingerprint,model FROM codex_thread_bindings WHERE session_id=?'
      )
      .get(session_id) as
      { workspace_path: string; policy_fingerprint: string; model: string } | undefined
    if (!binding) throw new Error('codex_native_binding_missing')
    return binding
  }
  /** `complete`: the evidence is everything that may still run and replaces the record. */
  persistProcesses(run_id: string, evidence: ProcessIdentity[], complete = false) {
    if (
      !evidence.every(
        (p) =>
          Number.isSafeInteger(p.pid) &&
          p.pid > 1 &&
          typeof p.fingerprint === 'string' &&
          p.fingerprint.length < 65536 &&
          Number.isSafeInteger(p.group) &&
          p.group > 1
      )
    )
      throw new Error('invalid_worker_evidence')
    this.core.transaction(() => {
      const row = this.core.db
        .prepare('SELECT processes FROM provider_runs WHERE run_id=?')
        .get(run_id) as { processes: string }
      const map = new Map<number, ProcessIdentity>(
        complete ? [] : (JSON.parse(row.processes) as ProcessIdentity[]).map((p) => [p.pid, p])
      )
      for (const p of evidence) map.set(p.pid, recordProcess(p))
      this.core.db
        .prepare('UPDATE provider_runs SET processes=? WHERE run_id=?')
        .run(JSON.stringify([...map.values()]), run_id)
    })
  }
  private record(input: Input, event: ClaudeEvent) {
    this.core.transaction(() => {
      const session_id = String(input.session_id),
        run_id = String(input.run_id)
      const current = this.core.db
        .prepare('SELECT * FROM inputs WHERE input_id=?')
        .get(String(input.input_id)) as Input
      const late = !['dispatching', 'delivered'].includes(String(current.state))
      if (
        event.type === 'codex.cleanup.failed' &&
        this.core.session(session_id).provider === 'codex'
      )
        this.core.append(session_id, 'session.error', actor, {
          run_id,
          code: 'process_cleanup_unconfirmed',
          attempt: event.data.attempt,
          retrying: event.data.retrying === true,
          ...(event.data.retry_in_ms !== undefined ? { retry_in_ms: event.data.retry_in_ms } : {}),
        })
      if (
        event.type === 'claude.init' ||
        event.type === 'pi.session.bound' ||
        event.type === 'codex.session.bound'
      ) {
        if (event.type === 'codex.session.bound') {
          if (late) throw new Error('codex_late_binding')
          this.core.checkExecution(String(input.principal_id), session_id)
        }
        const init =
          event.type === 'claude.init'
            ? (event.data.configuration as Record<string, unknown>)
            : {
                session_id: event.data.native_session_id,
                native_session_file: event.data.native_session_file,
              }
        const session = this.core.session(session_id)
        const updated = SessionSchema.parse({
          ...session,
          native_session_id: init.session_id,
          ...(event.type === 'pi.session.bound'
            ? { native_session_file: init.native_session_file }
            : {}),
        })
        if (
          !updated.native_session_id ||
          (['claude', 'codex'].includes(session.provider) &&
            session.native_session_id &&
            session.native_session_id !== updated.native_session_id)
        )
          throw new Error('native_session_id_mismatch')
        if (session.provider === 'pi')
          this.core.db
            .prepare(
              "INSERT INTO provider_native_sessions(session_id,provider,native_session_id,session_file) VALUES(?,'pi',?,?) ON CONFLICT(session_id) DO UPDATE SET native_session_id=excluded.native_session_id,session_file=excluded.session_file"
            )
            .run(session_id, updated.native_session_id!, updated.native_session_file!)
        if (event.type === 'codex.session.bound')
          this.recordCodexBinding(session_id, updated.native_session_id!, event.data)
        this.core.db
          .prepare('UPDATE sessions SET body=? WHERE session_id=?')
          .run(JSON.stringify(updated), session_id)
        this.core.append(session_id, 'session.updated', actor, updated)
        this.core.append('catalog', 'session.updated', actor, updated)
      }
      if (
        current.state === 'dispatching' &&
        [
          'claude.block.lifecycle',
          'claude.message.final',
          'pi.input.accepted',
          'codex.input.accepted',
        ].includes(event.type)
      )
        this.core.transition(current, 'delivered')
      if (!late) this.core.delegations.observe(session_id, run_id, event)
      this.appendProviderEvent(session_id, run_id, event, late)
    })
  }
  finalReply(session_id: string, turn_id?: string) {
    if (!turn_id) return null
    const start = this.core.db
      .prepare(
        "SELECT seq FROM events WHERE stream_id=? AND json_extract(body,'$.type') IN ('turn.started','run.started') AND COALESCE(json_extract(body,'$.data.turn_id'),json_extract(body,'$.data.run_id'))=? ORDER BY seq DESC LIMIT 1"
      )
      .get(session_id, turn_id) as { seq: number } | undefined
    if (!start) return null
    const rows = this.core.db
      .prepare(
        "SELECT seq, body FROM events WHERE stream_id=? AND seq>? AND json_extract(body,'$.type')='session.update' AND json_extract(body,'$.data.turn_id')=? AND json_extract(body,'$.data.update.kind')='agent_message' ORDER BY seq"
      )
      .all(session_id, start.seq, turn_id) as { seq: number; body: string }[]
    const messages = rows
      .map((row) => ({ seq: row.seq, update: JSON.parse(row.body).data.update }))
      .filter((row) => !row.update.parent_tool_call_id)
    const message_id = messages.at(-1)?.update.message_id
    if (!message_id) return null
    // Keep the last replacement for each block of the final assistant message.
    const blocks = new Map<number, number>()
    for (const row of messages)
      if (row.update.message_id === message_id) blocks.set(row.update.block ?? 0, row.seq)
    return { message_id, event_seqs: [...blocks].sort((a, b) => a[0] - b[0]).map(([, seq]) => seq) }
  }

  /** Inside a transaction. Large and raw records go to artifacts; the journal keeps a reference. */
  appendProviderEvent(session_id: string, run_id: string, event: ClaudeEvent, late = false) {
    const provider = this.core.session(session_id).provider
    const dependencies = provider === 'pi' && missingPiDependencies(event.type, event.data)
    if (dependencies)
      event = {
        type: 'pi.dependencies.warning',
        data: { ...event.data, diagnostic_id: 'missing_dependencies' },
      }
    // Mapped from the whole record, before a large one is moved to an artifact.
    const turn_id = this.live.state(session_id).turn?.turn_id ?? run_id
    let updates = providerSessionUpdates(provider, event.type, { ...event.data, run_id })
    if (
      dependencies &&
      this.core.db
        .prepare(
          "SELECT 1 FROM events WHERE stream_id=? AND json_extract(body,'$.type')='pi.dependencies.warning' LIMIT 1"
        )
        .get(session_id)
    )
      updates = []
    const rateLimit = provider === 'claude' && event.type === 'claude.rate_limit'
    // Read durable session state, rather than process/turn state. Keep every raw record,
    // including recovery to allowed, so a later warning is a new transition.
    if (rateLimit) {
      const previous = this.core.db
        .prepare(
          "SELECT body FROM events WHERE stream_id=? AND json_extract(body,'$.type')='claude.rate_limit' ORDER BY seq DESC LIMIT 1"
        )
        .get(session_id) as { body: string } | undefined
      const warning = updates.find((u) => u.kind === 'notice' && u.status === 'allowed_warning')
      if (previous && warning?.kind === 'notice') {
        const prior = providerSessionUpdates(provider, event.type, JSON.parse(previous.body).data)
        if (
          prior.some(
            (u) =>
              u.kind === 'notice' &&
              u.status === warning.status &&
              u.resets_at === warning.resets_at
          )
        )
          updates = []
      }
    }
    // Suppressed records must also be marked mapped, or clients replay them as notices.
    const terminalInput =
      provider === 'pi' &&
      event.type === 'pi.extension.warning' &&
      event.data.capability === 'onTerminalInput' &&
      event.data.reason === 'unsupported_extension_ui'
    const mapped =
      updates.length || rateLimit || dependencies || terminalInput ? { mapped: true } : {}
    let data: Record<string, unknown> = {
      ...event.data,
      ...(event.data.run_id !== undefined && event.data.run_id !== run_id
        ? { provider_run_id: event.data.run_id }
        : {}),
      run_id,
      ...(turn_id ? { turn_id } : {}),
      ...(late ? { late: true } : {}),
      ...mapped,
    }
    const bytes = Buffer.from(JSON.stringify(event.data))
    if (event.type === 'claude.raw' || bytes.length > 8192) {
      const artifact_id = randomUUID()
      this.core.db
        .prepare('INSERT INTO artifacts VALUES(?,?,?)')
        .run(artifact_id, session_id, bytes)
      data = {
        run_id,
        artifact_id,
        size: bytes.length,
        ...(late ? { late: true } : {}),
        ...(event.type === 'claude.raw' ? { channel: event.data.channel } : {}),
        ...mapped,
      }
    }
    const author = { kind: 'provider', provider, session_id } as const
    const appended = this.core.append(session_id, event.type, author, data)
    for (const update of updates)
      this.core.append(session_id, 'session.update', author, {
        run_id,
        ...(turn_id ? { turn_id } : {}),
        update,
      })
    return appended
  }
  invalidate(run_id: string) {
    // Called within input transactions. Cancel/settle outside that synchronous
    // commit, before another queued turn can be admitted. Active-run predicates
    // already reject publication once the input is no longer active.
    queueMicrotask(() => {
      try {
        for (const slot of this.active.values()) if (slot.run_id === run_id) slot.debugger?.close()
        this.core.debuggerControl.settleRun(run_id)
      } catch {
        this.stopping = true
      }
    })
    for (const p of this.core.pendingPrompts(undefined, run_id))
      this.core.resolvePrompt(p, 'invalidated', 'deny', null)
  }
  private permission(
    input: Input,
    action: PermissionAction & Partial<PiAction>,
    signal: AbortSignal
  ) {
    const active = () => {
      const current = this.core.db
        .prepare('SELECT state FROM inputs WHERE input_id=?')
        .get(String(input.input_id)) as { state: string }
      return ['dispatching', 'delivered'].includes(current.state)
    }
    return this.ask(
      {
        session_id: String(input.session_id),
        run_id: String(input.run_id),
        principal: String(input.principal_id),
        active,
      },
      action,
      signal
    )
  }
  /** One durable prompt per exact action, answered by the first device; delivery is confirmed once. */
  async ask(
    owner: {
      session_id: string
      run_id: string
      principal: string
      active(): boolean
      /** Replaces the adapter's prompt lifetime (long-lived owner sessions wait minutes). */
      ttl_ms?: number
      evidence?: string
    },
    action: PermissionAction & Partial<PiAction>,
    signal: AbortSignal
  ) {
    const { session_id, run_id } = owner
    const action_digest = createHash('sha256')
      .update(canonical({ run_id, ...action }))
      .digest('hex')
    let prompt!: Prompt
    const reservation_id = randomUUID()
    let reserved = false,
      oversized = false
    this.core.transaction(() => {
      if (!owner.active()) throw new ChannelError('stale_revision')
      this.core.checkExecution(owner.principal, session_id)
      const previous = this.core.db
        .prepare(
          "SELECT body FROM prompts WHERE session_id=? AND run_id=? AND json_extract(body,'$.action_digest')=? ORDER BY rowid DESC"
        )
        .get(session_id, run_id, action_digest) as { body: string } | undefined
      const earlier = previous ? PromptSchema.parse(JSON.parse(previous.body)) : undefined
      // A long-lived process asks again what a node restart invalidated: a new question.
      prompt =
        (earlier &&
        !(owner.evidence === 'stdio_control_response' && earlier.state === 'invalidated')
          ? earlier
          : undefined) ??
        PromptSchema.parse({
          prompt_id: randomUUID(),
          session_id,
          run_id,
          revision: 1,
          action_digest,
          expires_at: this.core.delegations.isActive(session_id)
            ? Number.MAX_SAFE_INTEGER
            : Date.now() +
              (owner.ttl_ms ??
                Math.min(
                  Number(
                    this.adapterFor(this.core.session(session_id).provider)!.configuration
                      .permission_ttl_ms
                  ),
                  action.ttl_ms ?? 3600000
                )),
          state: 'pending',
          choice: null,
          installation_id: null,
          delivered: false,
          ...Object.fromEntries(Object.entries(action).filter(([key]) => key !== 'ttl_ms')),
        })
      const bytes = Buffer.byteLength(JSON.stringify(prompt))
      if (bytes > PROMPT_BYTES) {
        // Kept, unlike the refusal itself: otherwise nobody learns why the agent was denied.
        oversized = true
        const { tool_name, input } = action
        const path = [input.file_path, input.path, input.notebook_path].find(
          (value) => typeof value === 'string'
        ) as string | undefined
        this.core.append(session_id, 'session.update', actor, {
          run_id,
          update: {
            kind: 'notice',
            level: 'warning',
            code: 'approval_too_large',
            text: `${tool_name.slice(0, 128)}${path ? ` of ${path.slice(0, 1024)}` : ''} was denied without asking you: the request takes ${Math.ceil(bytes / 1024)} KB and a question can show at most ${PROMPT_BYTES / 1024} KB. Ask the agent to do it in smaller steps.`,
          },
        })
        return
      }
      if (!this.core.db.prepare('SELECT 1 FROM prompts WHERE prompt_id=?').get(prompt.prompt_id)) {
        this.core.db
          .prepare('INSERT INTO prompts VALUES(?,?,?,?)')
          .run(prompt.prompt_id, session_id, run_id, JSON.stringify(prompt))
        this.core.append(session_id, 'prompt.opened', actor, prompt)
      }
      if (!prompt.delivered)
        reserved =
          this.core.db
            .prepare(
              "INSERT INTO prompt_deliveries(prompt_id,reservation_id,state) VALUES(?,?,'reserved') ON CONFLICT(prompt_id) DO NOTHING"
            )
            .run(prompt.prompt_id, reservation_id).changes === 1
      if (
        reserved &&
        prompt.state === 'pending' &&
        (!action.kind || action.kind === 'permission') &&
        this.live.effective(session_id).permission_mode === 'bypassPermissions'
      )
        prompt = this.core.resolvePrompt(prompt, 'resolved', 'allow', null)
    })
    if (oversized) throw new ChannelError('record_too_large')
    if (!reserved) return { choice: 'deny' as const, delivered: () => false }
    for (;;) {
      prompt = this.core.prompt(prompt.prompt_id)
      if (signal.aborted && prompt.state === 'pending')
        this.core.transaction(() => {
          prompt = this.core.resolvePrompt(prompt, 'invalidated', 'deny', null)
        })
      if (prompt.state !== 'pending') break
      if (Date.now() >= prompt.expires_at)
        this.core.transaction(() => {
          prompt = this.core.resolvePrompt(prompt, 'expired', 'deny', null)
        })
      else await delay(owner.ttl_ms ? 100 : 20)
    }
    const choice =
      !signal.aborted &&
      !prompt.delivered &&
      prompt.state === 'resolved' &&
      prompt.choice === 'allow'
        ? ('allow' as const)
        : ('deny' as const)
    return {
      choice,
      ...(choice === 'allow' && prompt.value !== undefined && prompt.value !== null
        ? { value: prompt.value }
        : {}),
      delivered: () =>
        this.core.transaction(() => {
          if (!owner.active()) return false
          const latest = this.core.prompt(prompt.prompt_id)
          this.core.checkExecution(owner.principal, session_id)
          if (latest.installation_id)
            this.core.authority.check(
              { installation_id: latest.installation_id },
              'approve',
              session_id
            )
          if (latest.delivered) return false
          const consumed =
            this.core.db
              .prepare(
                "UPDATE prompt_deliveries SET state='consumed' WHERE prompt_id=? AND reservation_id=? AND state='reserved'"
              )
              .run(prompt.prompt_id, reservation_id).changes === 1
          if (!consumed) return false
          const updated = PromptSchema.parse({ ...latest, delivered: true })
          this.core.db
            .prepare('UPDATE prompts SET body=? WHERE prompt_id=?')
            .run(JSON.stringify(updated), prompt.prompt_id)
          this.core.append(session_id, 'prompt.delivered', actor, {
            prompt_id: prompt.prompt_id,
            run_id,
            choice,
            evidence:
              owner.evidence ??
              (this.core.session(session_id).provider === 'codex'
                ? 'codex_rpc_dispatch_authorized'
                : this.core.session(session_id).provider === 'pi'
                  ? 'sdk_worker_ipc_ack'
                  : 'bridge_ipc_ack'),
          })
          return true
        }),
    }
  }
}
