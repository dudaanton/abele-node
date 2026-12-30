import type { DatabaseSync } from 'node:sqlite'
export { resourceDiagnostics } from './resource-diagnostics.js'
import { tailNodeLog, checkLogOwner } from './node-log.js'
import { ChatCheckpoints } from './chat-checkpoints.js'
import { ObsidianTools } from './obsidian-tools.js'
import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  ChannelError,
  LIMITS,
  type JournalEvent,
  type AuthorityContext,
} from '@abele/channel-protocol'
import {
  validateParams,
  PairingMethodSchemas,
  NodeEventSchema,
  SessionCommandsSchema,
  MUTATIONS,
  type Method,
  SessionSchema,
  PromptSchema,
  InputStateSchema,
  type Prompt,
  type ExpectedExecutionTarget,
  type TurnAdmissionResult,
  type SessionSettings,
} from '@abele/node-protocol'

import { DebuggerService } from './debugger/index.js'
import { DebuggerCoordinator } from './debugger/coordinator.js'
import { DebuggerLaunches, type LaunchProfile } from './debugger/launch.js'
import { JsDebugProfile as NativeJsProfile } from './debugger/js-profile.js'
import { TraceService } from './trace/service.js'
import { HttpService } from './http/service.js'
export { DebuggerCoordinator } from './debugger/coordinator.js'
export { DebuggerAgentBinding, debuggerToolDefinitions } from './debugger/agent.js'
export { DebuggerRunBinding } from './debugger/run.js'
export type { DebuggerRunContext } from './debugger/run.js'
export { DapDebuggerBackend } from './debugger/dap-backend.js'
export { TraceService } from './trace/service.js'
export { HttpService } from './http/service.js'
export { HttpStore } from './http/store.js'
export { TraceStore } from './trace/store.js'
export { TracePoints, TraceRecorder } from './trace/recorder.js'
export type {
  DebuggerPrincipal,
  DebuggerBackend,
  DebuggerDispatchGuard,
} from './debugger/coordinator.js'
export { DebuggerService, DebuggerStateError, reduceDebugger } from './debugger/index.js'
export type { DebuggerObservation, DebuggerAdapterSink } from './debugger/index.js'
export { installJsAdapter, JS_DEBUG_AUDIT, JS_DEBUG_PIN } from './debugger/js-install.js'
export { JsDebugProfile } from './debugger/js-profile.js'
export { DebuggerLaunches, type LaunchProfile, type LaunchedRun } from './debugger/launch.js'
export type { JsLaunch, JsAttach } from './debugger/js-profile.js'
import { canonicalStateDir } from './state.js'
import { openDatabase } from './database.js'
import { mutateSession } from './session-mutations.js'
import { nodeCapabilities } from './capabilities.js'
import { FakeProvider, runFakeInput } from './fake-provider.js'
export { FakeProvider } from './fake-provider.js'
import { canonical, digest } from './canonical.js'
export { canonical } from './canonical.js'
import { HostService } from './host-service.js'
import { AuthorityService } from './authority.js'
export { AuthorityService } from './authority.js'
export { canonicalStateDir } from './state.js'
export * from './platform.js'
export { CleanupUnconfirmed } from './cleanup-retry.js'
export { SHUTDOWN_MS, CHECKOUT_GRACE_MS, Shutdown } from './shutdown.js'
export { LiveSessions, DEFAULT_CONTINUATION, type LiveOptions } from './live-sessions.js'
export { acquireUpdateLock } from './update-lock.js'
export { processStart, processReplaced } from './process-identity.js'
import { ResourceServices } from './resources.js'
import type { GitRunner } from './git.js'
import { ManagerService, wireManagerPrompt } from './manager.js'
import type { ResolvedExecutionTarget } from './execution-targets.js'
import { DelegationService } from './delegation.js'
export { DelegationService, DelegationMailbox, WorkerReporter } from './delegation.js'
import { PairingService } from './pairing.js'
export { PairingService, IdentityStore } from './pairing.js'
import { ProviderSessions } from './claude.js'
import type { LiveOptions } from './live-sessions.js'
import type { ProviderAdapter } from './providers.js'
export type { ProviderAdapter } from './providers.js'
export { CodexProviderAdapter } from '@abele/provider-codex'
export { PiProviderAdapter } from '@abele/provider-pi'
export { ClaudeProviderAdapter } from '@abele/provider-claude'
export { AcpProviderAdapter } from '@abele/provider-acp'
export {
  ResourceServices,
  ProjectService,
  WorkspaceService,
  JobService,
  JobReconciler,
  type WorkspaceLease,
} from './resources.js'
export { GitRunner, type GitCommand } from './git.js'
export { FileMutationCoordinator } from './mutations.js'
export {
  WorkspaceFileService,
  GitViewService,
  DiffSnapshotStore,
  ReviewBatchService,
} from './files.js'

import { nodeReleaseVersion } from './release.js'
const NODE_RELEASE_VERSION = nodeReleaseVersion()

type Row = Record<string, string | number | null>
/** What one page of journal events may take: it must fit a response record too. */
const PAGE_BYTES = LIMITS.record_bytes - 1024
/** What one event may take. Releases up to 0.4.89 count a separator for the first event of a page
 * too; an event that fills the page would stop its stream after a downgrade. */
const EVENT_BYTES = PAGE_BYTES - 1
const nodeActor = { kind: 'node' } as const
export interface PublicationListener {
  appended(stream: string): void
  permissions(): void
}
export interface JournalStore {
  read(stream: string, after: number, limit?: number): JournalEvent[]
}
export interface OperationStore {
  request(actor: AuthorityContext, method: string, params: unknown, operation?: string): unknown
}
export interface SessionQueue {
  tick(now?: number): void
}
export interface PromptService {
  prompts(session: string): Prompt[]
}
export class NodeCore implements JournalStore, OperationStore, SessionQueue, PromptService {
  readonly obsidianTools: ObsidianTools
  private checkpoints?: ChatCheckpoints
  get chatCheckpoints() {
    return (this.checkpoints ??= new ChatCheckpoints(this))
  }
  readonly db: DatabaseSync
  readonly stateDir: string
  readonly host: HostService
  readonly authority: AuthorityService
  readonly pairing: PairingService
  readonly debugger: DebuggerService
  readonly debuggerControl: DebuggerCoordinator
  /** Programs the owner started under the debugger. */
  readonly debuggerLaunches: DebuggerLaunches
  readonly trace: TraceService
  /** The project's saved requests and sending them. */
  readonly http: HttpService
  readonly manager: ManagerService
  readonly node_id: string
  readonly provider = new FakeProvider()
  readonly resources: ResourceServices
  readonly delegations: DelegationService
  readonly execution: ProviderSessions
  /** Compatibility alias; both providers share this dispatcher. */
  readonly claude: ProviderSessions
  fault?: (point: 'before_commit' | 'after_commit') => void
  private closed = false
  private storageFailed = false
  constructor(
    stateDir: string,
    options: {
      worktreeRoot?: string
      /** Node-wide opt-in for command-context bypass; absent means owner approval. */
      allowBypass?: boolean
      /** Optional Git executor; omitted uses the product's bounded defaults. */
      git?: GitRunner
      /** Authorized control infrastructure, off by default. Native profiles
       * require a separate explicit switch and an audited adapter installation. */
      debuggerEnabled?: boolean
      /** Trusted seam for tests: what starts a program under the debugger. The native JS profile,
       * still refusing until an audited adapter is installed, otherwise. */
      debuggerProfile?: (core: NodeCore) => LaunchProfile
      claude?: ProviderAdapter
      pi?: ProviderAdapter
      codex?: ProviderAdapter
      /** Agents that speak ACP. */
      acp?: ProviderAdapter
      /** Policy for long-lived owner sessions. */
      live?: LiveOptions
    } = {}
  ) {
    stateDir = this.stateDir = canonicalStateDir(stateDir)
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    chmodSync(stateDir, 0o700)
    this.db = openDatabase(stateDir)
    const identity = this.db.prepare("SELECT value FROM meta WHERE key='node_id'").get() as
      Row | undefined
    this.node_id = identity ? String(identity.value) : randomUUID()
    if (!identity) this.db.prepare("INSERT INTO meta VALUES('node_id',?)").run(this.node_id)
    this.authority = new AuthorityService(this.db)
    this.pairing = new PairingService(this)
    this.delegations = new DelegationService(this)
    let resources: ResourceServices | undefined
    try {
      this.debugger = new DebuggerService(this, options.debuggerEnabled)
      this.debuggerControl = new DebuggerCoordinator(this)
      this.trace = new TraceService(this)
      this.http = new HttpService(this)
      this.authority.subscribeInvalidation(() => {
        if (!this.closed) {
          this.debuggerControl.notifyPermissions()
          this.host.runs.revokeInvalidRuns()
        }
        this.permissionsChanged()
      })
      this.resources = resources = new ResourceServices(this, options.worktreeRoot, options.git)
      this.host = new HostService(this)
      this.manager = new ManagerService(this, options.allowBypass === true)
      this.obsidianTools = new ObsidianTools(this)
      this.resources.mutations.recover()
      this.debuggerLaunches = new DebuggerLaunches(
        this,
        options.debuggerProfile?.(this) ??
          new NativeJsProfile(this.debugger, {
            stateDirectory: stateDir,
            enabled: !!options.debuggerEnabled,
          })
      )
    } catch (error) {
      resources?.mutations.close()
      this.db.close()
      throw error
    }
    this.transaction(() => {
      this.delegations.repairLeases()
      // A long-lived process the last node left running keeps its inputs; adoption decides.
      const active = this.db
        .prepare(
          "SELECT * FROM inputs WHERE state IN ('dispatching','delivered') AND (run_id IS NULL OR run_id NOT IN (SELECT run_id FROM provider_runs WHERE state='active' AND live IS NOT NULL))"
        )
        .all() as Row[]
      for (const input of active) {
        this.transition(input, 'delivery_unknown')
        this.append(String(input.session_id), 'run.interrupted', nodeActor, {
          run_id: input.run_id,
          reason: 'daemon_restart',
        })
      }
      for (const prompt of this.pendingPrompts()) {
        if (prompt.run_id.startsWith('obsidian:')) continue
        this.resolvePrompt(prompt, 'invalidated', 'deny', null)
      }
    })
    this.execution = new ProviderSessions(
      this,
      new Map(
        Object.entries({
          claude: options.claude,
          pi: options.pi,
          codex: options.codex,
          acp: options.acp,
        }).filter((entry): entry is [string, ProviderAdapter] => entry[1] !== undefined)
      ),
      options.live
    )
    this.claude = this.execution
    this.protectFiles()
  }
  private watchers = new Map<string, number>()
  private unwatched = new Map<string, number>()
  /** A client follows this stream live. Long-lived sessions stay up while someone watches. */
  watch(stream: string) {
    this.watchers.set(stream, (this.watchers.get(stream) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const left = (this.watchers.get(stream) ?? 1) - 1
      if (left > 0) this.watchers.set(stream, left)
      else {
        this.watchers.delete(stream)
        this.unwatched.set(stream, Date.now())
      }
    }
  }
  watching(stream: string) {
    return this.watchers.get(stream) ?? 0
  }
  unwatchedAt(stream: string) {
    return this.unwatched.get(stream) ?? 0
  }
  private publications = new Set<PublicationListener>()
  /**
   * Tells when there may be something to publish, so a connection need not keep asking the journal.
   * Only a hint, given inside the transaction that appends: look at the journal in a later turn,
   * when that transaction has been committed or rolled back, and check authority there as ever.
   */
  subscribePublications(listener: PublicationListener) {
    this.publications.add(listener)
    return () => {
      this.publications.delete(listener)
    }
  }
  /** What an open connection may see could have become less; it must check again. */
  permissionsChanged() {
    for (const listener of this.publications) listener.permissions()
  }
  protectFiles() {
    for (const file of readdirSync(this.stateDir))
      if (file.startsWith('node.sqlite')) chmodSync(join(this.stateDir, file), 0o600)
  }
  close() {
    if (!this.closed) {
      this.resources?.mutations.close()
      this.obsidianTools.close()
      void this.resources?.lsp.stop()
      void this.resources?.watchers.stop()
      this.trace.close()
      this.http.close()
      this.host.runs.close()
      this.manager.close()
      void this.debuggerLaunches
        ?.close()
        .catch((error) => console.debug('[debugger] Closing started programs failed', error))
      this.debuggerControl.close()
      this.protectFiles()
      this.db.close()
      this.closed = true
      // Nothing more can be published: connections still open find that out now.
      this.permissionsChanged()
    }
  }
  createToken(label: string) {
    if (!label || label.length > 128) throw new Error('invalid_label')
    const token = randomBytes(32).toString('hex'),
      installation_id = randomUUID()
    this.db
      .prepare('INSERT INTO installations(installation_id,label,token_hash) VALUES(?,?,?)')
      .run(installation_id, label, digest(token))
    this.protectFiles()
    return { installation_id, token }
  }
  listTokens() {
    return this.db.prepare('SELECT installation_id,label,revoked FROM installations').all()
  }
  revokeToken(id: string) {
    this.transaction(() => {
      this.db.prepare('UPDATE installations SET revoked=1 WHERE installation_id=?').run(id)
      this.db.prepare("UPDATE paired_devices SET state='revoked' WHERE installation_id=?").run(id)
      this.authority.invalidatePairedGrants(id)
    })
    this.debuggerControl.notifyPermissions()
    this.resources.repository.revoked(id)
    this.manager.notifyPermissions()
  }
  /** Fence external effects after any audit transaction failure, across sessions. */
  assertAuditStorageAvailable() {
    if (this.storageFailed) throw new ChannelError('storage_unavailable')
  }
  /** Synchronous state/receipt/event commit only; Git effects must stay outside. */
  transaction<T>(work: () => T, inject = false): T {
    this.assertAuditStorageAvailable()
    this.db.exec('BEGIN IMMEDIATE')
    let result: T
    try {
      result = work()
      if (inject) this.fault?.('before_commit')
      this.db.exec('COMMIT')
    } catch (error) {
      if (!(error instanceof ChannelError)) this.storageFailed = true
      // SQLITE_FULL/IOERR can automatically roll back. Preserve the original cause
      // and fence execution even when there is no transaction left to roll back.
      try {
        this.db.exec('ROLLBACK')
      } catch {
        this.storageFailed = true
      }
      throw error
    }
    this.protectFiles()
    if (inject) this.fault?.('after_commit')
    return result
  }
  append(stream: string, type: string, actor: JournalEvent['actor'], data: unknown) {
    if (type.startsWith('prompt.') || type === 'command.bypass')
      data = wireManagerPrompt(data as Prompt)
    // The node's own inputs (a continuation after compaction) stay derived on replay, like its
    // other events: the journal's session updates come from people and providers only.
    const input =
      type === 'input.accepted' && actor.kind !== 'node'
        ? (data as { input_id?: string; text?: string })
        : undefined
    const userUpdate =
      input && typeof input.input_id === 'string' && typeof input.text === 'string'
        ? {
            kind: 'user_message',
            message_id: input.input_id,
            text: input.text.slice(0, 65536),
            ...(input.text.length > 65536 ? { truncated: true } : {}),
          }
        : undefined
    if (userUpdate) data = { ...input, mapped: true }
    const seq = this.head(stream) + 1
    const event = NodeEventSchema.parse({
      kind: 'event',
      node_id: this.node_id,
      stream_id: stream,
      seq,
      type,
      actor,
      at: new Date().toISOString(),
      data,
    })
    if (Buffer.byteLength(JSON.stringify(event)) > EVENT_BYTES)
      throw new ChannelError('record_too_large')
    // Counted only once it is accepted: a number without an event is a gap no client gets past.
    this.db.prepare('UPDATE streams SET head_seq=? WHERE stream_id=?').run(seq, stream)
    this.db
      .prepare('INSERT INTO events VALUES(?,?,?)')
      .run(stream, event.seq, JSON.stringify(event))
    if (type === 'session.update') {
      const update = (event.data as { update: { kind: string; commands?: unknown } }).update
      if (update.kind === 'available_commands_update')
        this.db
          .prepare(
            'INSERT INTO session_commands VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET seq=excluded.seq, body=excluded.body'
          )
          .run(stream, event.seq, JSON.stringify(update.commands))
    }
    this.resources?.lsp.observe(stream, type, data)
    if (type === 'run.started') this.delegations?.runStarted(stream)
    if (type === 'prompt.opened') this.delegations?.promptOpened(stream, data as Prompt)
    if (userUpdate) this.append(stream, 'session.update', actor, { update: userUpdate })
    for (const listener of this.publications) listener.appended(stream)
    return event
  }
  head(stream: string): number {
    const row = this.db.prepare('SELECT head_seq FROM streams WHERE stream_id=?').get(stream) as
      Row | undefined
    if (!row) throw new ChannelError('not_found')
    return Number(row.head_seq)
  }
  read(stream: string, after: number, limit: number = LIMITS.page_events): JournalEvent[] {
    if (!Number.isSafeInteger(after) || after < 0 || limit < 1 || limit > 256)
      throw new ChannelError('invalid_params')
    if (after > this.head(stream)) throw new ChannelError('resync_required')
    const rows = this.db
      .prepare('SELECT body FROM events WHERE stream_id=? AND seq>? ORDER BY seq LIMIT ?')
      .all(stream, after, limit) as Row[]
    let bytes = 0
    return rows
      .map((r) => {
        const event = NodeEventSchema.parse(JSON.parse(String(r.body)))
        if (event.type.startsWith('prompt.') || event.type === 'command.bypass')
          event.data = wireManagerPrompt(event.data as Prompt)
        return event
      })
      .filter((e, i) => {
        // The first one always: releases up to 0.4.89 stored events a little over the limit, and
        // an empty page would stop the stream there.
        bytes += Buffer.byteLength(JSON.stringify(e)) + (i ? 1 : 0)
        return !i || bytes <= PAGE_BYTES
      })
  }
  discovery() {
    return {
      node_version: NODE_RELEASE_VERSION,
      supported_capabilities: Object.entries(this.capabilities().capabilities)
        .filter(([, capability]) => capability.status === 'supported')
        .map(([name]) => name),
    }
  }
  capabilities() {
    return nodeCapabilities(this)
  }
  prompt(id: string): Prompt {
    const row = this.db.prepare('SELECT body FROM prompts WHERE prompt_id=?').get(id) as
      Row | undefined
    if (!row) throw new ChannelError('not_found')
    return wireManagerPrompt(PromptSchema.parse(JSON.parse(String(row.body))))
  }
  /** Bounded historical page; internal recovery uses pendingPrompts instead. */
  prompts(
    session: string,
    options: { state?: string; after_id?: string; limit?: number } = {}
  ): Prompt[] {
    this.head(session)
    const limit = options.limit ?? 100
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new ChannelError('invalid_params')
    const rows = this.db
      .prepare(
        `SELECT body FROM prompts WHERE session_id=? AND prompt_id>?${options.state ? " AND json_extract(body,'$.state')=?" : ''} ORDER BY prompt_id LIMIT ?`
      )
      .all(session, options.after_id ?? '', ...(options.state ? [options.state] : []), limit)
    return rows.map((r) => wireManagerPrompt(PromptSchema.parse(JSON.parse(String(r.body)))))
  }
  pendingPromptCount(session: string) {
    return Number(
      this.db
        .prepare(
          "SELECT count(*) AS n FROM prompts WHERE session_id=? AND json_extract(body,'$.state')='pending'"
        )
        .get(session)!.n
    )
  }
  hasPendingPrompt(session: string) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM prompts WHERE session_id=? AND json_extract(body,'$.state')='pending' LIMIT 1"
      )
      .get(session)
  }
  /** Keyset batches allow callers to resolve every pending prompt without loading history. */
  *pendingPrompts(session?: string, run?: string): Generator<Prompt> {
    let after = ''
    for (;;) {
      const rows = this.db
        .prepare(
          `SELECT body,prompt_id FROM prompts WHERE ${session ? 'session_id=? AND ' : ''}json_extract(body,'$.state')='pending' AND prompt_id>?${run ? ' AND run_id=?' : ''} ORDER BY prompt_id LIMIT 100`
        )
        .all(...(session ? [session] : []), after, ...(run ? [run] : []))
      if (!rows.length) return
      for (const row of rows) {
        after = String(row.prompt_id)
        yield PromptSchema.parse(JSON.parse(String(row.body)))
      }
    }
  }
  request(
    actor: AuthorityContext,
    method: string,
    raw: unknown,
    operation?: string,
    signal?: AbortSignal
  ): unknown {
    this.authority.check(actor, 'request')
    if (method.startsWith('host.v1.')) return this.host.request(actor, method, raw, signal)
    if (method.startsWith('obsidian.tools.v1.'))
      return this.obsidianTools.request(actor, method, raw, signal)
    if (method.startsWith('chat.'))
      return this.chatCheckpoints.request(actor, method, raw, operation)
    if (method.startsWith('lsp.v1.')) {
      if (process.platform === 'win32') throw new ChannelError('lsp_unavailable_on_windows')
      return this.resources.lsp.request(actor, method, raw, signal)
    }
    if (method.startsWith('debugger.v1.'))
      return this.debuggerControl.request(actor, method, raw, operation, signal)
    if (method.startsWith('trace.v1.')) return this.trace.request(actor, method, raw)
    if (method.startsWith('http.v1.')) return this.http.request(actor, method, raw)
    if (method === 'pairing.list' || method === 'pairing.confirm') {
      if (actor.profile !== 'local-token-v1') throw new ChannelError('local_owner_required')
      const parsed = PairingMethodSchemas[method].safeParse(raw)
      if (!parsed.success) throw new ChannelError('invalid_params')
      if (method === 'pairing.list') return this.pairing.list()
      const p = parsed.data as { installation_id: string; device_fingerprint: string }
      return this.pairing.confirm(p.installation_id, p.device_fingerprint)
    }
    let params: Record<string, unknown>
    try {
      params = validateParams(method, raw) as Record<string, unknown>
    } catch (error) {
      if (
        (method.startsWith('command.context.v1.') ||
          method.startsWith('integration.context.v1.')) &&
        error &&
        typeof error === 'object' &&
        'issues' in error
      ) {
        const fields = (
          error as {
            issues: {
              path: (string | number)[]
              message: string
              code: string
              keys?: string[]
              expected?: string
            }[]
          }
        ).issues.map((issue) => {
          if (issue.path.length) return issue.path.join('.')
          // These messages are exposed as command-context error fields. Keep
          // their existing wire spelling across the Zod major-version change.
          if (issue.code === 'unrecognized_keys')
            return `Unrecognized key(s) in object: ${issue.keys!.map((key) => `'${key}'`).join(', ')}`
          if (issue.code === 'invalid_type') {
            const received = raw === null ? 'null' : Array.isArray(raw) ? 'array' : typeof raw
            return received === 'undefined'
              ? 'Required'
              : `Expected ${issue.expected}, received ${received}`
          }
          return issue.message
        })
        throw new ChannelError(
          'invalid_params',
          'Invalid command context parameters: ' + fields.join(', '),
          { method, fields }
        )
      }
      if (error instanceof Error && 'issues' in error && Array.isArray(error.issues)) {
        const paths = error.issues.flatMap((issue) =>
          issue.code === 'unrecognized_keys' ? issue.keys : [issue.path.join('.') || '<root>']
        )
        throw new ChannelError('invalid_params', 'Invalid parameters for ' + method, {
          method,
          paths,
        })
      }
      throw new ChannelError(
        error instanceof Error && error.message === 'unsupported_method'
          ? 'unsupported_method'
          : 'invalid_params'
      )
    }
    if (
      [
        'project.trust',
        'project.execution',
        'session.worktree.get',
        'session.worktree.set',
      ].includes(method) ||
      (method === 'session.create' && params.target)
    )
      return this.resources.targets.request(actor, method, params, operation)
    if (method.startsWith('delegation.'))
      return this.delegations.request(actor, method, params, operation)
    if (method.startsWith('command.context.v1.') || method.startsWith('integration.context.v1.'))
      return this.manager.requestContext(actor, method, params, operation)
    if (method.startsWith('command.v1.') || method === 'git.v1.integrate')
      return this.manager.request(actor, method, params, operation)
    if (/^(project|workspace|job|review|repository|filesystem)\./.test(method))
      return this.resources.request(actor, method, params, operation)
    if (!MUTATIONS.has(method as Method)) return this.query(actor, method, params)
    const result = this.commitOperation(actor, method, params, operation, () =>
      this.mutate(actor, method, params, method === 'session.send' || method === 'session.compact')
    )
    if (method === 'prompt.answer') this.manager.answered(result as Prompt, actor)
    if (method === 'session.interrupt') this.debuggerControl.interruptedRun(String(params.run_id))
    return result
  }
  /** Invalidations are hints, not evidence that obsolete external authority can be replayed. */
  canPublishEvent(actor: AuthorityContext, event: JournalEvent) {
    this.authority.check(actor, 'publish', event.stream_id)
    return (
      !['repository.invalidated', 'repository.changed'].includes(event.type) ||
      this.resources.repository.canPublishInvalidation(event.data)
    )
  }
  /** Recheck the exact resource of a successful response at the actual transport boundary. */
  checkPublication(actor: AuthorityContext, method: string, raw: unknown, result?: unknown) {
    // The sole response allowed after self-revocation contains no protected data.
    if (
      method === 'node.disconnect' &&
      (result as { disconnected?: unknown } | undefined)?.disconnected === true
    )
      return
    this.authority.check(actor, 'publish')
    if (method.startsWith('host.v1.')) return this.host.checkOwner(actor)
    if (method === 'node.log.v1.tail') return checkLogOwner(this, actor)
    if (method.startsWith('debugger.v1.'))
      return this.debuggerControl.checkRpcPublication(actor, method, raw, result)
    // Owner-only views of the owner's own runs folder: nothing scoped beyond the installation.
    if (method.startsWith('trace.v1.')) return
    // Owner-only, the owner's own project files and sends.
    if (method.startsWith('http.v1.')) return
    if (Object.hasOwn(PairingMethodSchemas, method)) return
    const p = validateParams(method, raw) as Record<string, unknown>
    if (method.startsWith('command.context.v1.') || method.startsWith('integration.context.v1.'))
      return this.manager.checkContextPublication(actor, p)
    if (method.startsWith('command.v1.') || method === 'git.v1.integrate')
      return this.manager.checkPublication(actor, p)
    this.authority.check(
      actor,
      'publish',
      String(
        p.stream_id ??
          p.session_id ??
          p.workspace_id ??
          p.worktree_id ??
          p.project_id ??
          p.job_id ??
          ''
      )
    )
    this.delegations.checkPublication(actor, method, p)
    if (method === 'repository.v1.worktree.delete')
      return this.resources.repository.checkDeletionPublication(actor, p)
    if (method.startsWith('repository.v1.')) {
      this.resources.repository.checkPublication(actor, p, result)
      this.resources.repository.mutationPublication(actor, method, p)
    }
  }
  operationReceipt(
    actor: AuthorityContext,
    method: string,
    params: unknown,
    operation?: string
  ): { result: unknown } | undefined {
    this.authority.check(actor, 'mutate')
    if (!operation || operation.length > 128) throw new ChannelError('operation_id_required')
    const previous = this.storedOperationReceipt(
      actor.installation_id,
      operation,
      digest(canonical({ method, params }))
    )
    if (
      previous &&
      ['prompt.answer', 'command.context.v1.execute', 'integration.context.v1.execute'].includes(
        method
      )
    )
      previous.result = wireManagerPrompt(previous.result as Prompt)
    if (
      previous &&
      (method.startsWith('command.context.v1.') || method.startsWith('integration.context.v1.'))
    ) {
      const view = previous.result as { approval?: Prompt }
      if (view?.approval) previous.result = { ...view, approval: wireManagerPrompt(view.approval) }
    }
    return previous
  }
  private pendingOperations(principal: string, operation: string): Row[] {
    return this.db
      .prepare(
        `SELECT request_hash FROM file_mutations WHERE principal_id=?1 AND operation_id=?2
      UNION ALL SELECT request_hash FROM node_path_effects WHERE principal_id=?1 AND operation_id=?2
      UNION ALL SELECT request_hash FROM repository_deletions WHERE principal_id=?1 AND operation_id=?2
      UNION ALL SELECT request_hash FROM repository_git_effects WHERE principal_id=?1 AND operation_id=?2
      UNION ALL SELECT request_hash FROM chat_restore_attempts WHERE principal_id=?1 AND operation_id=?2`
      )
      .all(principal, operation) as Row[]
  }
  /** Trusted receipt/recovery boundary; callers keep the identity check and insertion in one transaction. */
  storedOperationReceipt(
    principal: string,
    operation: string,
    requestHash: string
  ): { result: unknown } | undefined {
    const previous = this.db
      .prepare(
        'SELECT request_hash,receipt FROM operations WHERE principal_id=? AND operation_id=?'
      )
      .get(principal, operation) as Row | undefined
    if (
      (previous && previous.request_hash !== requestHash) ||
      this.pendingOperations(principal, operation).some((row) => row.request_hash !== requestHash)
    )
      throw new ChannelError('idempotency_mismatch')
    return previous ? { result: JSON.parse(String(previous.receipt)) as unknown } : undefined
  }
  /** Atomically claim the global operation namespace with the durable effect intent. No effects inside SQL. */
  reserveOperation(
    actor: AuthorityContext,
    method: string,
    params: unknown,
    operation: string,
    insertIntent: () => void
  ) {
    return this.transaction(() => {
      const previous = this.operationReceipt(actor, method, params, operation)
      if (previous) return previous
      if (this.pendingOperations(actor.installation_id, operation).length)
        throw new ChannelError('outcome_unknown')
      insertIntent()
      return undefined
    })
  }
  commitOperation(
    actor: AuthorityContext,
    method: string,
    params: unknown,
    operation: string | undefined,
    work: () => unknown
  ): unknown {
    return this.transaction(() => {
      const previous = this.operationReceipt(actor, method, params, operation)
      if (previous) return previous.result
      const result = work()
      this.db
        .prepare('INSERT INTO operations VALUES(?,?,?,?)')
        .run(
          actor.installation_id,
          operation!,
          digest(canonical({ method, params })),
          JSON.stringify(result)
        )
      return result
    }, true)
  }
  /** Called inside the owning mutation transaction, including delegation deletion. */
  deleteSession(actor: AuthorityContext, session: string) {
    this.authority.check(actor, 'request', session)
    this.session(session)
    const installationActor = {
      kind: 'installation',
      installation_id: actor.installation_id,
    } as const
    // Preserve audit streams, provider-native history and receipts. Only remove
    // the catalog entry and its idle bindings; never stop a turn as a side effect.
    if (this.delegations.isActive(session)) throw new ChannelError('resource_busy')
    this.obsidianTools.cancelRunInTransaction(session, actor.installation_id)
    this.resources.targets.detach(session)
    this.db.prepare('DELETE FROM workspace_leases WHERE session_id=?').run(session)
    const deleted = { session_id: session, deleted: true }
    this.append(session, 'session.deleted', installationActor, deleted)
    this.append('catalog', 'session.deleted', installationActor, deleted)
    // Tombstone keeps historical foreign keys (inputs, artifacts, native bindings)
    // valid without making the chat available for new work.
    this.db.prepare('INSERT INTO deleted_sessions VALUES(?)').run(session)
    return deleted
  }
  private query(actor: AuthorityContext, method: string, p: Record<string, unknown>): unknown {
    if (method === 'node.log.v1.tail') return tailNodeLog(this, actor, p)
    this.authority.check(actor, 'discover', String(p.session_id ?? p.stream_id ?? ''))
    switch (method) {
      case 'node.disconnect':
        this.revokeToken(actor.installation_id)
        return { disconnected: true }
      case 'node.describe':
        return {
          node_id: this.node_id,
          ...this.discovery(),
          capabilities: this.capabilities(),
          providers: [
            this.provider.capabilities(),
            this.claude.capabilities(),
            this.claude.capabilities('pi'),
            this.claude.capabilities('acp'),
            this.claude.capabilities('codex'),
          ],
        }
      case 'session.list':
        return (
          this.db
            .prepare(
              'SELECT body FROM sessions WHERE session_id>? AND session_id NOT IN (SELECT session_id FROM deleted_sessions) ORDER BY session_id LIMIT ?'
            )
            .all(String(p.after_id ?? ''), Number(p.limit)) as Row[]
        ).map((r) => this.session(String(JSON.parse(String(r.body)).session_id)))
      case 'session.get':
        return this.session(String(p.session_id))
      case 'session.commands': {
        const session_id = this.session(String(p.session_id)).session_id
        const row = this.db
          .prepare('SELECT seq, body FROM session_commands WHERE session_id=?')
          .get(session_id) as Row | undefined
        return SessionCommandsSchema.parse({
          session_id,
          commands: row ? JSON.parse(String(row.body)) : [],
          seq: row ? Number(row.seq) : 0,
        })
      }
      case 'session.state':
        return this.claude.live.state(this.session(String(p.session_id)).session_id)
      case 'prompt.list': {
        this.head(String(p.session_id))
        const rows = this.db
          .prepare(
            `SELECT body FROM prompts WHERE session_id=? AND prompt_id>?${p.state ? " AND json_extract(body,'$.state')=?" : ''} ORDER BY prompt_id LIMIT ?`
          )
          .all(
            String(p.session_id),
            String(p.after_id ?? ''),
            ...(p.state ? [String(p.state)] : []),
            Number(p.limit)
          ) as Row[]
        const page: Prompt[] = []
        let bytes = 2
        for (const row of rows) {
          const prompt = wireManagerPrompt(PromptSchema.parse(JSON.parse(String(row.body))))
          const size = Buffer.byteLength(JSON.stringify(prompt)) + 1
          if (bytes + size > LIMITS.record_bytes - 1024) break
          bytes += size
          page.push(prompt)
        }
        if (rows.length && !page.length) throw new ChannelError('output_limit')
        return page
      }
      case 'stream.read': {
        const page = this.read(String(p.stream_id), Number(p.after_seq), Number(p.limit))
        if (Buffer.byteLength(JSON.stringify(page)) > PAGE_BYTES + 2)
          throw new ChannelError('output_limit')
        return page
      }
      case 'stream.head':
        return { head_seq: this.head(String(p.stream_id)) }
      case 'artifact.read': {
        const row = this.db
          .prepare('SELECT content FROM artifacts WHERE artifact_id=? AND session_id=?')
          .get(String(p.artifact_id), String(p.session_id)) as { content: Uint8Array } | undefined
        if (!row) throw new ChannelError('not_found')
        const offset = Number(p.offset),
          end = Math.min(offset + Number(p.length), row.content.byteLength)
        return {
          offset,
          total: row.content.byteLength,
          base64: Buffer.from(row.content.subarray(offset, end)).toString('base64'),
        }
      }
      default:
        throw new ChannelError('unsupported_method')
    }
  }
  acceptInput(actor: AuthorityContext, p: Record<string, unknown>): TurnAdmissionResult {
    return this.mutate(actor, 'session.send', p, false, true) as TurnAdmissionResult
  }
  /** Trusted owner request services only, inside their validated operation transaction.
   * Model/controller adapters must use acceptInput, regardless of installation identity. */
  acceptOwnerInput(actor: AuthorityContext, p: Record<string, unknown>): TurnAdmissionResult {
    this.authority.check(actor, 'execute', String(p.session_id))
    return this.mutate(actor, 'session.send', p, true) as TurnAdmissionResult
  }
  acceptSession(
    actor: AuthorityContext,
    p: Record<string, unknown>,
    provisioning = false,
    executionTarget?: ResolvedExecutionTarget
  ) {
    if (p.provider !== 'fake') {
      if (!executionTarget) {
        if (!p.workspace_id) throw new ChannelError('workspace_required')
        const workspace = this.resources.workspaces.get(String(p.workspace_id))
        if (this.resources.projects.get(workspace.project_id).trust !== 'trusted')
          throw new ChannelError('project_untrusted')
      } else this.resources.targets.check(executionTarget)
      if (!this.claude.isAvailable(String(p.provider)))
        throw new ChannelError('provider_unavailable')
      const hosts = this.claude.adapterFor(String(p.provider))?.agentAvailable
      if (hosts && !this.claude.adapterFor(String(p.provider))!.agentAvailable!(String(p.agent)))
        throw new ChannelError('provider_unavailable')
    }
    const liveAdapter = this.claude.adapterFor(String(p.provider))
    if (p.settings)
      try {
        if (
          !liveAdapter?.liveAvailable &&
          Object.keys(p.settings).some((key) => key !== 'permission_mode')
        )
          throw new Error('bounded_settings_unsupported')
        liveAdapter?.validateSettings?.(p.settings as SessionSettings)
        const mode = (p.settings as SessionSettings).permission_mode
        if (
          mode === 'bypassPermissions' &&
          !liveAdapter?.configuration.permission_modes?.includes(mode)
        )
          throw new Error('bypass_unavailable')
      } catch {
        throw new ChannelError('invalid_params')
      }
    const session = SessionSchema.parse({
      session_id: randomUUID(),
      title: p.title,
      provider: p.provider,
      created_at: new Date().toISOString(),
      ...(p.workspace_id ? { workspace_id: p.workspace_id } : {}),
      ...(p.settings ? { settings: p.settings } : {}),
      tool_permissions: this.claude.permissionPolicy(
        String(p.provider),
        p.settings as SessionSettings | undefined
      ),
      ...(p.agent ? { agent: p.agent } : {}),
    })
    this.db.prepare('INSERT INTO streams(stream_id) VALUES(?)').run(session.session_id)
    this.db
      .prepare('INSERT INTO sessions VALUES(?,?)')
      .run(session.session_id, JSON.stringify(session))
    if (p.workspace_id)
      this.resources.workspaces.lease(String(p.workspace_id), session.session_id, provisioning)
    const installationActor = {
      kind: 'installation',
      installation_id: actor.installation_id,
    } as const
    this.append(session.session_id, 'session.created', installationActor, session)
    this.append('catalog', 'session.created', installationActor, session)
    return session
  }
  private mutate(
    actor: AuthorityContext,
    method: string,
    p: Record<string, unknown>,
    ownerInput = false,
    allowProvisioningInput = false
  ): unknown {
    return mutateSession(this, actor, method, p, ownerInput, allowProvisioningInput)
  }
  session(id: string) {
    return this.readSession(id, false)
  }
  /** Retained audit views may read tombstoned chats; catalog and execution use session(). */
  retainedSession(id: string) {
    return this.readSession(id, true)
  }
  private readSession(id: string, retained: boolean) {
    const row = this.db
      .prepare(
        `SELECT body FROM sessions WHERE session_id=?${retained ? '' : ' AND session_id NOT IN (SELECT session_id FROM deleted_sessions)'}`
      )
      .get(id) as Row | undefined
    if (!row) throw new ChannelError('not_found')
    const stop = this.db
      .prepare('SELECT generation,stopped FROM session_owner_stops WHERE session_id=?')
      .get(id)
    const stored = SessionSchema.parse(JSON.parse(String(row.body)))
    const policy = this.execution?.permissionPolicy(stored.provider, {
      ...stored.settings,
      permission_mode:
        stored.settings?.permission_mode ?? stored.tool_permissions?.permission_mode ?? 'manual',
    })
    return SessionSchema.parse({
      ...stored,
      ...(policy ? { tool_permissions: policy } : {}),
      ...(stop
        ? {
            stop_generation: Number(stop.generation),
            owner_stopped: !!stop.stopped,
            stop_reason: stop.stopped ? 'stopped_by_owner' : null,
          }
        : {}),
    })
  }
  ownerStopRefusal(session_id: string) {
    const session = this.session(session_id)
    return session.owner_stopped
      ? {
          code: 'owner_restart_required' as const,
          session_id,
          reason: 'stopped_by_owner' as const,
          stop_generation: session.stop_generation!,
        }
      : null
  }
  transition(input: Row, state: string) {
    InputStateSchema.parse(state)
    this.db.prepare('UPDATE inputs SET state=? WHERE input_id=?').run(state, String(input.input_id))
    this.append(String(input.session_id), 'input.' + state, nodeActor, {
      input_id: input.input_id,
      run_id: input.run_id ?? null,
      state,
    })
    input.state = state
  }
  resolvePrompt(
    prompt: Prompt,
    state: Prompt['state'],
    choice: 'allow' | 'deny',
    installation: string | null,
    value?: string,
    answers?: Prompt['answers']
  ): Prompt {
    const result = PromptSchema.parse({
      ...prompt,
      state,
      choice,
      installation_id: installation,
      ...(value !== undefined ? { value } : {}),
      ...(answers !== undefined ? { answers } : {}),
    })
    this.db
      .prepare('UPDATE prompts SET body=? WHERE prompt_id=?')
      .run(JSON.stringify(result), prompt.prompt_id)
    this.append(
      prompt.session_id,
      'prompt.' + state,
      installation ? { kind: 'installation', installation_id: installation } : nodeActor,
      result
    )
    if (result.kind === 'questionnaire') {
      this.obsidianTools.questionnaireAnsweredInTransaction(result)
      return this.prompt(result.prompt_id)
    }
    return wireManagerPrompt(result)
  }
  workspaceProvisioning(session_id: string) {
    const session = this.session(session_id)
    return (
      !!session.workspace_id &&
      this.resources.workspaces.get(session.workspace_id).state === 'provisioning'
    )
  }
  checkExecution(
    installation_id: string,
    session_id: string,
    expected_target?: ExpectedExecutionTarget
  ) {
    this.authority.check({ installation_id }, 'execute', session_id)
    if (this.ownerStopRefusal(session_id)) throw new ChannelError('owner_restart_required')
    this.checkOwnerExecution(installation_id, session_id, expected_target)
  }
  /** For a direct owner request, which may go on in a chat stopped before it was asked. The caller
   * itself must refuse a Stop that came later (PreparedRequests). */
  checkOwnerExecution(
    installation_id: string,
    session_id: string,
    expected_target?: ExpectedExecutionTarget
  ) {
    this.authority.check({ installation_id }, 'execute', session_id)
    if (this.resources.targets.refusal(session_id, expected_target))
      throw new ChannelError('target_changed')
    const session = this.session(session_id)
    if (session.workspace_id) {
      this.resources.workspaces.assertLease(session.workspace_id, session_id)
      if (this.resources.workspaces.get(session.workspace_id).state !== 'ready')
        throw new ChannelError('resource_busy')
    }
    this.resources.targets.checkSession(session_id)
    this.delegations.checkExecution(session_id)
  }
  /** One durable worker per session; at most four sessions execute per tick. No socket participates. */
  tick(now = Date.now()) {
    this.resources.mutations.sweepRecoveryFiles()
    this.transaction(() => {
      this.delegations.settle()
      for (const prompt of this.pendingPrompts()) {
        if (prompt.expires_at <= now) this.resolvePrompt(prompt, 'expired', 'deny', null)
      }
      const sessions = this.db
        .prepare(
          "SELECT session_id, MIN(ordinal) AS first FROM inputs WHERE state IN ('accepted','queued','dispatching','delivered') GROUP BY session_id ORDER BY first LIMIT 4"
        )
        .all() as Row[]
      for (const s of sessions) runFakeInput(this, String(s.session_id), now)
      this.delegations.settle()
    })
  }
}

export { install as installLsp, status as lspStatus, popular as popularLsp } from './lsp/servers.js'
