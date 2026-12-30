import {
  ChannelError,
  FrameCodec,
  type NodeConnection,
  type AuthenticatedChannel,
  type ChannelConnector,
  type JournalEvent,
} from '@abele/channel-protocol'
import { LocalChannelConnector, RequestChannel, reconnect } from '@abele/channel-client'
import { DebuggerClient } from './debugger.js'
import { LspClient } from './lsp.js'
import { ChatClient } from './chat.js'
import { FollowedStreams, markUsed } from './streams.js'
export { ChatClient } from './chat.js'
export { LspClient, type LspRoot } from './lsp.js'
export { DebuggerClient, parseDebuggerVariables } from './debugger.js'
export { TraceClient } from './trace.js'
import { TraceClient } from './trace.js'
export type { DebuggerObservationState } from './debugger.js'
import {
  CommandContextMethodSchemas,
  CommandContextRunSchema,
  SessionSchema,
  SessionDeletedSchema,
  MethodSchemas,
  DelegationSchema,
  DelegationStatusSchema,
  DelegationSendResultSchema,
  DelegationGrantSchema,
  DelegationGrantRequestSchema,
  type DelegationGrant,
  type Delegation,
  type DelegationCreateRequest,
  type DelegationGrantRequest,
  type DelegationStatus,
  type DelegationSendResult,
  PromptSchema,
  NodeEventSchema,
  validateParams,
  type Prompt,
  type QuestionnaireAnswer,
  type FakeStep,
  type SessionOwnerRestartRequest,
  ProjectSchema,
  WorkspaceSchema,
  JobSchema,
  WorkspaceJobResultSchema,
  WorkspaceStatusSchema,
  WorkspaceDiffSchema,
  FilePageSchema,
  FileEntrySchema,
  FileContentSchema,
  ContentChunkSchema,
  DiffSnapshotSchema,
  ReviewResultSchema,
  FileMutationResultSchema,
  RepositorySettingsSchema,
  type FileWrite,
  type FileRestore,
  type ReviewBatch,
  type DiffMode,
  type ExpectedExecutionTarget,
  type TurnAdmissionResult,
  TurnAdmissionResultSchema,
  LiveSessionStateSchema,
  type SessionSettings,
  SessionCommandsSchema,
  commandText,
} from '@abele/node-protocol'
import { HostClient, negotiatedHost, type HostDescription } from './host.js'
export * from './host.js'
import { NodePathClient } from './node-path.js'
export * from './node-path.js'
import { RepositoryClient } from './repository.js'
export * from './repository.js'
import { isGitWrite, markSent, planOutbox, settleEntry, type OutboxPlan } from './outbox.js'
export { LocalChannelConnector, reconnect }
export { PairedWssConnector, type DeviceKeyStore, type PairedDevice } from './paired.js'
export {
  PairingSession,
  type PairingAdapters,
  type PairingDetails,
  type PairingState,
} from './pairing-session.js'
export {
  LocalDiscovery,
  type DesktopRuntime,
  type LocalNode,
  type LocalRegistration,
} from './local-discovery.js'
export type { PairingInvite } from '@abele/node-protocol'
export type {
  SessionUpdate,
  SessionUpdateOf,
  SessionUpdateKind,
  SessionCommand,
  SessionCommands,
  ToolContent,
  PlanEntry,
} from '@abele/node-protocol'
export { sessionUpdatesOf, isKnownSessionUpdate, commandText } from '@abele/node-protocol'
export type { NodeConnection, ChannelConnector, RecordTransport } from '@abele/channel-protocol'
export type {
  Prompt,
  QuestionnaireAnswer,
  FakeStep,
  Project,
  Workspace,
  Job,
  ReviewAnchor,
  ReviewBatch,
  DiffSnapshot,
  DiffMode,
  FileWrite,
  FileRestore,
  FileMutationResult,
  Delegation,
  DelegationStatus,
  DelegationSendResult,
  DelegationGrant,
  DelegationCreateRequest,
  DelegationGrantRequest,
  WorkerReport,
  ExecutionTarget,
  ExpectedExecutionTarget,
  TargetChangedRefusal,
  TurnAdmissionResult,
  SessionSendRequest,
  ReviewResult,
} from '@abele/node-protocol'
export {
  ExecutionTargetSchema,
  ExpectedExecutionTargetSchema,
  TargetChangedRefusalSchema,
  TurnAdmissionResultSchema,
} from '@abele/node-protocol'
export interface OutboxEntry {
  operation_id: string
  method: string
  params: unknown
  /** A Stop written later was accepted while this had no receipt. */
  stopped?: boolean
  /** How often a Stop, or something that starts work, was sent. */
  attempts?: number
  /** A Stop without its receipt, and something from before it that may have started after it. */
  overtaken?: boolean
}
const normalizedRequest = (method: string, params: unknown) =>
  JSON.stringify([method, validateParams(method, params)], (_key, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      : value
  )
export interface ClientState {
  operationRequests?: Record<string, { method: string; params: unknown }>
  node_id?: string
  installation_id?: string
  cursors: Record<string, number>
  events: Record<string, JournalEvent[]>
  outbox: OutboxEntry[]
  results: Record<
    string,
    {
      result?: unknown
      error?: string
      details?: Record<string, unknown>
      request?: { method: string; params: unknown }
    }
  >
}
/** Each transaction must isolate, atomically commit and roll back on rejection. Namespace by installation. */
export interface ClientStore {
  transaction<T>(work: (state: ClientState) => T | Promise<T>): Promise<T>
}
export class MemoryClientStore implements ClientStore {
  private state: ClientState = { cursors: {}, events: {}, outbox: [], results: {} }
  private serial: Promise<unknown> = Promise.resolve()
  fault?: () => void
  transaction<T>(work: (state: ClientState) => T | Promise<T>): Promise<T> {
    const task = this.serial.then(async () => {
      const next = structuredClone(this.state)
      const result = await work(next)
      this.fault?.()
      this.state = next
      return structuredClone(result)
    })
    this.serial = task.catch(() => {})
    return task
  }
}
/** The node's own answer, unlike a request whose outcome nobody knows. */
const isRefusal = (error: unknown) =>
  error instanceof ChannelError && !['disconnected', 'outcome_unknown'].includes(error.code)
export class NodeClient {
  readonly lsp = new LspClient((method, params) => this.request(method, params))
  readonly chat = new ChatClient((method, params, operation) => {
    if (!this.channel) return Promise.reject(new ChannelError('disconnected'))
    return this.channel.request(method, params, operation)
  })
  private negotiatedHostDescription?: HostDescription
  /** Last negotiated description, including while temporarily disconnected. */
  get hostDescription() {
    return this.negotiatedHostDescription
  }
  readonly host = new HostClient((method, params) => {
    if (!this.channel) return Promise.reject(new ChannelError('disconnected'))
    if (!this.hostDescription)
      return Promise.reject(new ChannelError('unsupported_method', 'Update the node'))
    return this.request(method, params)
  })
  readonly nodePath = new NodePathClient(
    (method, params) => this.request(method, params),
    (method, params, operation) => this.mutation(method, params, operation)
  )
  readonly debugger = new DebuggerClient((method, params) => this.request(method, params))
  readonly trace = new TraceClient((method, params) => this.request(method, params))
  readonly repository = new RepositoryClient((method, params) => this.request(method, params), {
    mutation: (method, params, operation) => this.mutation(method, params, operation),
    save: async (method, params, operation) => {
      const operation_id = await this.enqueue(method, params, operation)
      if (this.connected) await this.settle(operation_id).catch(() => {})
      return { operation_id }
    },
    result: (operation) => this.operationResult(operation),
  })
  private channel?: RequestChannel
  private negotiated = new Map<string, Promise<unknown>>()

  /** Call after a policy change that affects the advertised capabilities. */
  invalidateDescription() {
    this.negotiated.delete('node.describe')
  }

  /** Entries on the wire, by operation. Settles, never rejects, once the outcome is kept. */
  private sending = new Map<string, Promise<void>>()
  /** Entries whose outcome stayed unknown. They keep their place and ID until a flush retries. */
  private uncertain = new Map<string, { error: unknown }>()
  /** What failed during each running drain: another flush may clear `uncertain` before it looks. */
  private draining = new Set<Map<string, { error: unknown }>>()
  /** Pumps run one at a time, so what one decided to send is still unsent when it sends it. */
  private pumping: Promise<unknown> = Promise.resolve()
  /** The operation settle() asks for, while a host's own flush calls ours without passing it. */
  private settling?: string
  private listeners = new Set<(event: JournalEvent) => void>()
  private streams = new FollowedStreams()
  /** The current attempt for each stream, separate from its slot reservation. */
  private subscriptions = new Map<string, { channel: RequestChannel }>()
  constructor(
    readonly target: NodeConnection,
    readonly store: ClientStore,
    private connector: ChannelConnector = new LocalChannelConnector()
  ) {}
  get connected() {
    return !!this.channel
  }
  async connect() {
    await this.disconnect()
    const stored = await this.store.transaction((s) => s.node_id)
    if (stored && this.target.expected_node_id && stored !== this.target.expected_node_id)
      throw new ChannelError('node_identity_mismatch')
    const channel = await this.connector.connect({
      ...this.target,
      ...(stored ? { expected_node_id: stored } : {}),
    })
    try {
      await this.store.transaction((s) => {
        if (s.node_id && s.node_id !== channel.welcome.node_id)
          throw new ChannelError('node_identity_mismatch')
        if (s.installation_id && s.installation_id !== channel.authority.installation_id)
          throw new ChannelError('installation_identity_mismatch')
        s.node_id = channel.welcome.node_id
        s.installation_id = channel.authority.installation_id
      })
    } catch (error) {
      await channel.transport.close('identity_mismatch')
      throw error
    }
    this.attach(channel)
    this.channel!.start()
    this.debugger.reconnected()
    await this.resume()
    // A git write may take minutes; the connection is of use before it, and what waits for it, ends.
    await this.drain((entry, blockers) => !isGitWrite(entry) && !blockers.some(isGitWrite))
  }
  /** Follows saved streams again, as many as the node takes; the rest wait to be opened. */
  private async resume() {
    const channel = this.channel
    const saved = await this.store.transaction((s) => Object.keys(s.cursors))
    let followed = 0
    for (const stream of this.streams.order(saved)) {
      if (this.streams.full && !this.streams.hasSlot(stream)) continue
      const after_seq = await this.cursor(stream)
      if (this.channel !== channel) throw new ChannelError('disconnected')
      // The host may have opened it, or others, meanwhile: never at the cost of those.
      if (this.streams.has(stream) || this.subscriptions.has(stream)) continue
      if (this.streams.full && !this.streams.hasSlot(stream)) continue
      try {
        await this.follow(stream, after_seq)
        followed++
      } catch (error) {
        const reason = error instanceof ChannelError ? error.code : ''
        // One stream the node lost, or has less of than this device (a restored node), says
        // nothing about the others. Its cursor stays, and whoever opens it is told.
        if (!['not_found', 'resync_required', 'subscription_limit'].includes(reason)) throw error
        RequestChannel.debug('[Abele node] saved stream not followed', { reason })
        if (reason === 'subscription_limit') break
      }
    }
    if (followed < saved.length)
      RequestChannel.debug('[Abele node] saved streams', { saved: saved.length, followed })
  }
  /** No await before the requests are sent: the order here is the order on the wire. */
  private async follow(stream: string, after_seq: number): Promise<unknown> {
    const { channel, streams } = this
    if (!channel) throw new ChannelError('disconnected')
    const attempt = { channel }
    const current = () =>
      this.channel === attempt.channel && this.subscriptions.get(stream) === attempt
    this.subscriptions.set(stream, attempt)
    for (const eviction of streams.reserve(stream)) {
      this.subscriptions.delete(eviction.stream)
      channel
        .request('stream.unsubscribe', { stream_id: eviction.stream })
        .catch((error: unknown) => {
          const reason = error instanceof ChannelError ? error.code : 'failed'
          RequestChannel.debug('[Abele node] stream not left', { reason })
          if (this.channel === channel && isRefusal(error)) streams.restore(eviction)
        })
    }
    const subscribe = (cursor: number) =>
      channel.request('stream.subscribe', { stream_id: stream, after_seq: cursor })
    try {
      let result: unknown
      try {
        result = await subscribe(after_seq)
      } catch (error) {
        if (!(error instanceof ChannelError) || error.code !== 'outcome_unknown' || !current())
          throw error
        const cursor = await this.cursor(stream)
        if (!current()) throw error
        result = await subscribe(cursor)
      }
      if (current()) streams.acknowledge(stream)
      return result
    } catch (error) {
      if (current() && !streams.has(stream) && isRefusal(error)) {
        streams.remove(stream)
        // A node that follows no more has no place for another one either.
        if (error instanceof ChannelError && error.code === 'subscription_limit') throw error
        this.refill(channel).catch((failure: unknown) => {
          const reason = failure instanceof ChannelError ? failure.code : 'failed'
          RequestChannel.debug('[Abele node] stream not taken back', { reason })
        })
      }
      throw error
    } finally {
      if (current()) this.subscriptions.delete(stream)
    }
  }
  /** Takes back what made room for a stream the node then refused, from its own cursor. */
  private async refill(channel: RequestChannel) {
    const { streams } = this
    for (;;) {
      const stream = streams.next()
      if (stream === undefined) return
      const after_seq = await this.cursor(stream)
      if (this.channel !== channel || streams.full) return
      // Whoever opened it meanwhile follows it already.
      if (!streams.hasSlot(stream)) await this.follow(stream, after_seq)
    }
  }
  /** For injected transport tests/adapters; connect() is the usual API. */
  attach(channel: AuthenticatedChannel) {
    if (this.target.expected_node_id && this.target.expected_node_id !== channel.welcome.node_id)
      throw new ChannelError('node_identity_mismatch')
    this.target.expected_node_id = channel.welcome.node_id
    const requests = new RequestChannel(channel)
    this.negotiatedHostDescription = negotiatedHost(channel.welcome)
    this.negotiated.clear()
    this.channel = requests
    this.streams.reset()
    this.subscriptions.clear()
    requests.onEvent = (event) => this.receive(event)
    requests.onClose = () => {
      if (this.channel === requests) {
        this.debugger.disconnected()
        this.channel = undefined
        this.subscriptions.clear()
      }
    }
  }
  async disconnect() {
    this.debugger.disconnected()
    const channel = this.channel
    this.channel = undefined
    this.negotiated.clear()
    this.subscriptions.clear()
    await channel?.close()
  }
  onEvent(listener: (event: JournalEvent) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  /** Events received but not yet kept, each with who waits for it. */
  private ingestQueue: { raw: unknown; resolve: () => void; reject: (error: unknown) => void }[] =
    []
  private ingesting = false
  /**
   * Keeps a received event. Events that arrive while earlier ones are being written are kept
   * together in the next store transaction, with one cumulative ack per stream: a slow store (a
   * phone's IndexedDB) spent a transaction, and a round trip of acks, on every event of a streamed
   * answer. Resolves once this event is kept (or found duplicate, or a gap asked again).
   */
  ingest(raw: unknown): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.ingestQueue.push({ raw, resolve, reject })
      if (!this.ingesting) void this.drainIngest()
    })
  }
  /** The receive loop's hand-off: it goes on reading while the store writes, up to a bound. */
  private receive(raw: unknown): Promise<void> {
    const kept = this.ingest(raw)
    kept.catch(() => {})
    return this.ingestQueue.length >= 512 ? kept : Promise.resolve()
  }
  private async drainIngest() {
    this.ingesting = true
    try {
      while (this.ingestQueue.length) await this.ingestBatch(this.ingestQueue.splice(0))
    } finally {
      this.ingesting = false
    }
  }
  private async ingestBatch(
    batch: { raw: unknown; resolve: () => void; reject: (error: unknown) => void }[]
  ) {
    const parsed: { event: JournalEvent; entry: (typeof batch)[number] }[] = []
    for (const entry of batch) {
      try {
        parsed.push({ event: NodeEventSchema.parse(entry.raw), entry })
      } catch (error) {
        entry.reject(error)
      }
    }
    if (!parsed.length) return
    let result: { outcomes: ('gap' | 'duplicate' | 'stored')[]; cursors: Record<string, number> }
    try {
      result = await this.store.transaction((s) => {
        const outcomes = parsed.map(({ event }) => {
          if (s.node_id !== event.node_id) throw new ChannelError('node_identity_mismatch')
          const cursor = s.cursors[event.stream_id] ?? 0
          if (event.seq <= cursor) return 'duplicate' as const
          if (event.seq !== cursor + 1) return 'gap' as const
          ;(s.events[event.stream_id] ??= []).push(event)
          s.cursors[event.stream_id] = event.seq
          return 'stored' as const
        })
        for (const stream of new Set(
          parsed.filter((_, i) => outcomes[i] === 'stored').map((p) => p.event.stream_id)
        ))
          markUsed(s.cursors, stream)
        const cursors: Record<string, number> = {}
        for (const { event } of parsed) cursors[event.stream_id] = s.cursors[event.stream_id] ?? 0
        return { outcomes, cursors }
      })
    } catch (error) {
      await this.channel?.channel.transport.close('cursor_storage_failure')
      for (const { entry } of parsed) entry.reject(error)
      return
    }
    // Kept events are never sent again, so they are shown before anything the connection can fail.
    parsed.forEach(({ event }, i) => {
      if (result.outcomes[i] === 'stored')
        for (const listener of this.listeners) {
          try {
            listener(event)
          } catch {
            /* presentation cannot undo durable cursor */
          }
        }
    })
    // One answer per stream: ask again from the cursor after a gap, else ack what is kept.
    const gaps = new Set(
      parsed.filter((_, i) => result.outcomes[i] === 'gap').map((p) => p.event.stream_id)
    )
    try {
      for (const [stream, seq] of Object.entries(result.cursors)) {
        // Left to make room for another: the node wants no ack, and opening it asks again.
        if (this.streams.hasLeft(stream)) continue
        await this.channel?.channel.transport.send(
          FrameCodec.encode({
            kind: 'request',
            request_id: crypto.randomUUID(),
            method: gaps.has(stream) ? 'stream.subscribe' : 'stream.ack',
            params: gaps.has(stream)
              ? { stream_id: stream, after_seq: seq }
              : { stream_id: stream, seq },
          })
        )
      }
    } catch (error) {
      // The connection is gone; the next one subscribes from the stored cursors.
      RequestChannel.debug('[Abele node] stream ack not sent', {
        reason: error instanceof ChannelError ? error.code : 'send_failed',
      })
    }
    for (const { entry } of parsed) entry.resolve()
  }
  cursor(stream: string) {
    return this.store.transaction((s) => s.cursors[stream] ?? 0)
  }
  history(stream: string) {
    return this.store.transaction((s) => s.events[stream] ?? [])
  }
  pending() {
    return this.store.transaction((s) => s.outbox)
  }
  operationResult(operation: string) {
    return this.store.transaction((s) => s.results[operation])
  }
  /** Where a stream's journal ends now, without replaying it. */
  async head(stream: string): Promise<number> {
    const result = (await this.request('stream.head', { stream_id: stream })) as {
      head_seq?: unknown
    }
    if (!Number.isSafeInteger(result?.head_seq)) throw new ChannelError('invalid_result')
    return result.head_seq as number
  }
  /**
   * Follows a stream live from its saved cursor, now and after each reconnect. The node follows a
   * limited number at once: beyond it, this takes the place of the one opened longest ago.
   */
  async subscribe(stream: string) {
    this.streams.open(stream)
    await this.store.transaction((s) => markUsed(s.cursors, stream))
    return this.follow(stream, await this.cursor(stream))
  }
  request(method: string, params: unknown): Promise<unknown> {
    if (!this.channel) return Promise.reject(new ChannelError('disconnected'))
    if (
      [
        'node.describe',
        'command.context.v1.enable',
        'integration.context.v1.enable',
        'execution.policy.v1.enable',
      ].includes(method) &&
      params &&
      typeof params === 'object' &&
      !Array.isArray(params) &&
      !Object.keys(params).length
    ) {
      let pending = this.negotiated.get(method)
      if (!pending) {
        pending = this.channel.request(method, params).catch((error: unknown) => {
          if (this.negotiated.get(method) === pending) this.negotiated.delete(method)
          throw error
        })
        this.negotiated.set(method, pending)
      }
      return pending
    }
    return this.channel.request(method, params)
  }
  /** Wait for a retained run. Journal events wake status checks, including during the first check. */
  async waitForCommand(
    params: {
      context_id: string
      parent_chat_id: string
      run_id: string
    },
    { signal, pollMs = 1000 }: { signal?: AbortSignal; pollMs?: number } = {}
  ) {
    const binding = CommandContextMethodSchemas['command.context.v1.status'].parse(params)
    const active = (state: string) => state === 'running' || state === 'pending_approval'
    let negotiatedChannel: RequestChannel | undefined
    let notified = false
    let wake: (() => void) | undefined
    const unsubscribe = this.onEvent((event) => {
      if (event.stream_id !== binding.context_id || event.type !== 'command.updated') return
      const data = event.data as { run_id?: unknown; state?: unknown } | null
      if (data?.run_id !== binding.run_id || typeof data.state !== 'string' || active(data.state))
        return
      notified = true
      wake?.()
    })
    try {
      signal?.throwIfAborted()
      if (!this.streams.has(binding.context_id))
        await this.subscribe(binding.context_id).catch((error: unknown) => {
          if (!(error instanceof ChannelError)) throw error
        })
      for (;;) {
        signal?.throwIfAborted()
        try {
          const channel = this.channel
          if (channel && channel !== negotiatedChannel) {
            const method = 'command.context.v1.enable'
            await (this.negotiated.get(method) ?? this.request(method, {}))
            if (channel !== this.channel) throw new ChannelError('disconnected')
            negotiatedChannel = channel
          }
          const run = CommandContextRunSchema.parse(
            await this.request('command.context.v1.status', binding)
          )
          signal?.throwIfAborted()
          if (!active(run.state)) return run
        } catch (error) {
          if (
            !(error instanceof ChannelError) ||
            !['disconnected', 'outcome_unknown'].includes(error.code)
          )
            throw error
        }
        if (!notified)
          await new Promise<void>((done) => {
            const finish = () => {
              clearTimeout(timer)
              signal?.removeEventListener('abort', finish)
              wake = undefined
              done()
            }
            const timer = setTimeout(finish, pollMs)
            wake = finish
            signal?.addEventListener('abort', finish, { once: true })
            if (signal?.aborted) finish()
          })
        notified = false
      }
    } finally {
      unsubscribe()
    }
  }
  async listSessions(after_id?: string) {
    const result = await this.request('session.list', { ...(after_id ? { after_id } : {}) })
    if (!Array.isArray(result)) throw new ChannelError('invalid_result')
    return result.map((r) => SessionSchema.parse(r))
  }
  private async mutation(method: string, params: unknown, operation?: string) {
    if (!this.connected) throw new ChannelError('disconnected')
    const operation_id = await this.enqueue(method, params, operation)
    await this.settle(operation_id)
    const receipt = await this.operationResult(operation_id)
    if (!receipt) throw new ChannelError('outcome_unknown')
    if (receipt.error) throw new ChannelError(receipt.error, receipt.error, receipt.details)
    return receipt.result
  }
  async createSession(
    title: string,
    workspace_id?: string,
    provider: 'fake' | 'claude' | 'pi' = 'fake',
    settings?: SessionSettings
  ) {
    return SessionSchema.parse(
      await this.mutation('session.create', {
        title,
        provider,
        ...(workspace_id ? { workspace_id } : {}),
        ...(settings ? { settings } : {}),
      })
    )
  }
  /** Model and permission mode switch the running process; effort and account restart it when idle. */
  async configureSession(session_id: string, settings: SessionSettings, operation?: string) {
    return SessionSchema.parse(
      await this.mutation(
        'session.configure',
        MethodSchemas['session.configure'].parse({ session_id, settings }),
        operation
      )
    )
  }
  /** Queued like a message; the session continues afterwards unless continue is false. */
  async compactSession(
    session_id: string,
    options: { focus?: string; continue?: boolean } = {},
    operation?: string
  ) {
    return TurnAdmissionResultSchema.parse(
      await this.mutation(
        'session.compact',
        MethodSchemas['session.compact'].parse({ session_id, ...options }),
        operation
      )
    )
  }
  /** Ends the session's process and everything it started; queued messages are cancelled. */
  stopSession(session_id: string, operation?: string) {
    return this.mutation('session.stop', { session_id }, operation)
  }
  /** Fresh child-chat owner gesture only. Never expose through model/controller adapters. */
  async restartSessionByOwner(params: SessionOwnerRestartRequest, operation?: string) {
    return TurnAdmissionResultSchema.parse(
      await this.mutation('session.owner_restart', params, operation)
    )
  }
  /** The agent's "/" commands as it last reported them; render each update with sessionUpdatesOf. */
  async sessionCommands(session_id: string) {
    return SessionCommandsSchema.parse(await this.request('session.commands', { session_id }))
  }
  /** A command runs as an ordinary message, queued and delivered like any other. */
  runCommand(
    session_id: string,
    name: string,
    input: string,
    observed_seq: number,
    expected_target?: ExpectedExecutionTarget,
    retainedOperationId?: string
  ) {
    return this.send(
      session_id,
      commandText(name, input),
      observed_seq,
      undefined,
      expected_target,
      retainedOperationId
    )
  }
  async sessionState(session_id: string) {
    return LiveSessionStateSchema.parse(await this.request('session.state', { session_id }))
  }
  /** Rename a chat's display title without altering provider-native identity. */
  async renameSession(session_id: string, title: string, operation?: string) {
    return SessionSchema.parse(
      await this.mutation(
        'session.rename',
        MethodSchemas['session.rename'].parse({ session_id, title }),
        operation
      )
    )
  }
  /** Delete only an idle chat. The node retains its audit journal and receipt. */
  async deleteSession(session_id: string, operation?: string) {
    return SessionDeletedSchema.parse(
      await this.mutation(
        'session.delete',
        MethodSchemas['session.delete'].parse({ session_id }),
        operation
      )
    )
  }
  describe() {
    return this.request('node.describe', {})
  }
  /** Human/owner approval surface only. Never register this method as a model tool. */
  async approveDelegationGrant(params: DelegationGrantRequest): Promise<DelegationGrant> {
    return DelegationGrantSchema.parse(
      await this.mutation('delegation.grant.create', DelegationGrantRequestSchema.parse(params))
    )
  }
  async revokeDelegationGrant(grant_id: string): Promise<DelegationGrant> {
    return DelegationGrantSchema.parse(await this.mutation('delegation.grant.revoke', { grant_id }))
  }
  /** A stable delegation_key survives retries. With delegation_without_grant, supply parent_id instead of grant_id. */
  async createDelegation(params: DelegationCreateRequest): Promise<Delegation> {
    return DelegationSchema.parse(await this.mutation('delegation.create', params))
  }
  async delegationStatus(delegation_id: string): Promise<DelegationStatus> {
    return DelegationStatusSchema.parse(await this.request('delegation.status', { delegation_id }))
  }
  async sendDelegation(
    delegation_id: string,
    text: string,
    observed_seq: number,
    expected_target?: ExpectedExecutionTarget,
    retainedOperationId?: string
  ): Promise<DelegationSendResult> {
    return DelegationSendResultSchema.parse(
      await this.mutation(
        'delegation.send',
        { delegation_id, text, observed_seq, ...(expected_target ? { expected_target } : {}) },
        retainedOperationId
      )
    )
  }
  async deleteDelegation(delegation_id: string) {
    return this.mutation('delegation.delete', { delegation_id })
  }
  async cancelDelegation(delegation_id: string): Promise<Delegation> {
    return DelegationSchema.parse(await this.mutation('delegation.cancel', { delegation_id }))
  }
  /** Uses the existing atomic event/cursor storage and reconnect replay, independent of child history. */
  subscribeDelegation(delegation: Pick<Delegation, 'mailbox_stream_id'>) {
    return this.subscribe(delegation.mailbox_stream_id)
  }
  async getSession(session_id: string) {
    return SessionSchema.parse(await this.request('session.get', { session_id }))
  }
  interrupt(session_id: string, run_id: string) {
    return this.mutation('session.interrupt', { session_id, run_id })
  }
  cancelInput(session_id: string, input_id: string) {
    return this.mutation('input.cancel', { session_id, input_id })
  }
  async detachSession(session_id: string) {
    return SessionSchema.parse(await this.mutation('session.detach', { session_id }))
  }
  async registerProject(path: string, trust: 'untrusted' | 'trusted', exact_root?: boolean) {
    return ProjectSchema.parse(
      await this.mutation('project.register', {
        path,
        trust,
        ...(exact_root === undefined ? {} : { exact_root }),
      })
    )
  }
  async setProjectClaudePermissions(project_id: string, use_repository_permissions: boolean) {
    return ProjectSchema.parse(
      await this.mutation('project.claude_permissions', { project_id, use_repository_permissions })
    )
  }
  async setProjectCodexPermissions(project_id: string, network_enabled: boolean) {
    return ProjectSchema.parse(
      await this.mutation('project.codex_permissions', { project_id, network_enabled })
    )
  }
  async listProjects(after_id?: string) {
    const result = await this.request('project.list', { ...(after_id ? { after_id } : {}) })
    if (!Array.isArray(result)) throw new ChannelError('invalid_result')
    return result.map((r) => ProjectSchema.parse(r))
  }
  async listFiles(workspace_id: string, path = '', after?: string, limit = 256) {
    return FilePageSchema.parse(
      await this.request('workspace.files', {
        workspace_id,
        path,
        limit,
        ...(after !== undefined ? { after } : {}),
      })
    )
  }
  async statFile(workspace_id: string, path: string) {
    return FileEntrySchema.parse(await this.request('workspace.stat', { workspace_id, path }))
  }
  /** Persist the exact version/body/operation before sending, even offline. Never allocate a second save on timeout. */
  async writeFile(params: FileWrite, retainedOperationId?: string) {
    const operation_id = await this.enqueue('workspace.write', params, retainedOperationId)
    if (this.connected) await this.settle(operation_id).catch(() => {})
    return { operation_id }
  }
  async restoreFile(params: FileRestore, retainedOperationId?: string) {
    const operation_id = await this.enqueue('workspace.restore', params, retainedOperationId)
    if (this.connected) await this.settle(operation_id).catch(() => {})
    return { operation_id }
  }
  async readRecovery(workspace_id: string, recovery_path: string, offset = 0, length = 131072) {
    return ContentChunkSchema.parse(
      await this.request('workspace.recovery.read', { workspace_id, recovery_path, offset, length })
    )
  }
  async fileMutationResult(operation_id: string) {
    const receipt = await this.operationResult(operation_id)
    if (receipt?.error) throw new ChannelError(receipt.error, receipt.error, receipt.details)
    return receipt ? FileMutationResultSchema.parse(receipt.result) : undefined
  }
  async readFile(workspace_id: string, path: string) {
    return FileContentSchema.parse(await this.request('workspace.read', { workspace_id, path }))
  }
  async readContent(workspace_id: string, content_id: string, offset = 0, length = 131072) {
    return ContentChunkSchema.parse(
      await this.request('workspace.content', { workspace_id, content_id, offset, length })
    )
  }
  async captureDiff(workspace_id: string, mode: DiffMode = 'head', commit?: string) {
    return DiffSnapshotSchema.parse(
      await this.request('workspace.diff.capture', {
        workspace_id,
        mode,
        ...(commit ? { commit } : {}),
      })
    )
  }
  async getDiff(workspace_id: string, diff_id: string) {
    return DiffSnapshotSchema.parse(
      await this.request('workspace.diff.get', { workspace_id, diff_id })
    )
  }
  async readDiff(workspace_id: string, diff_id: string, offset = 0, length = 131072) {
    return ContentChunkSchema.parse(
      await this.request('workspace.diff.read', { workspace_id, diff_id, offset, length })
    )
  }
  async showFile(workspace_id: string, commit: string, path: string) {
    return FileContentSchema.parse(
      await this.request('workspace.show', { workspace_id, commit, path })
    )
  }
  async gitLog(
    workspace_id: string,
    offset = 0,
    limit = 50
  ): Promise<{ commit: string; subject: string }[]> {
    const rows = await this.request('workspace.log', { workspace_id, offset, limit })
    if (
      !Array.isArray(rows) ||
      rows.some(
        (r) =>
          !r ||
          typeof r.subject !== 'string' ||
          typeof r.commit !== 'string' ||
          !/^[a-f0-9]{40,64}$/.test(r.commit)
      )
    )
      throw new ChannelError('invalid_result')
    return rows as { commit: string; subject: string }[]
  }
  /** Offline review uses the same durable outbox as ordinary inputs. */
  async submitReview(batch: ReviewBatch) {
    const operation_id = await this.enqueue('review.submit', batch)
    // Admission already committed. Never hide its identity on response/store/transport loss;
    // callers inspect reviewResult or reconnect the same outbox entry, not submit a new batch.
    if (this.connected) await this.settle(operation_id).catch(() => {})
    return { operation_id }
  }
  async reviewResult(operation_id: string) {
    const receipt = await this.operationResult(operation_id)
    if (receipt?.error) throw new ChannelError(receipt.error, receipt.error, receipt.details)
    return receipt ? ReviewResultSchema.parse(receipt.result) : undefined
  }
  /** Owner-only project browsing opt-in; never expose this mutation as a model tool. */
  async setRepositorySettings(
    params: import('@abele/node-protocol').RepositoryParams<'project.repository_settings'>
  ) {
    return RepositorySettingsSchema.parse(
      await this.mutation('project.repository_settings', params)
    )
  }
  /** The project's browsing opt-in as it stands; a node older than this answers unsupported_method. */
  async getRepositorySettings(project_id: string) {
    return RepositorySettingsSchema.parse(
      await this.request('project.repository_settings.get', { project_id })
    )
  }
  async getProject(project_id: string) {
    return ProjectSchema.parse(await this.request('project.get', { project_id }))
  }
  async removeProject(project_id: string) {
    const result = await this.mutation('project.remove', { project_id })
    if (
      !result ||
      typeof result !== 'object' ||
      !('removed' in result) ||
      result.removed !== true ||
      !('project_id' in result) ||
      result.project_id !== project_id
    )
      throw new ChannelError('invalid_result')
    return { project_id, removed: true as const }
  }
  async createWorkspace(project_id: string, base_ref = 'HEAD', branch?: string) {
    return WorkspaceJobResultSchema.parse(
      await this.mutation('workspace.create', {
        project_id,
        base_ref,
        ...(branch === undefined ? {} : { branch }),
      })
    )
  }
  async listWorkspaces(project_id: string, after_id?: string) {
    const result = await this.request('workspace.list', {
      project_id,
      ...(after_id ? { after_id } : {}),
    })
    if (!Array.isArray(result)) throw new ChannelError('invalid_result')
    return result.map((r) => WorkspaceSchema.parse(r))
  }
  async getWorkspace(workspace_id: string) {
    return WorkspaceSchema.parse(await this.request('workspace.get', { workspace_id }))
  }
  async removeWorkspace(workspace_id: string) {
    return WorkspaceJobResultSchema.parse(await this.mutation('workspace.remove', { workspace_id }))
  }
  /** Retire a failed create record without changing the worktree or its files. */
  async retireWorkspace(workspace_id: string) {
    return WorkspaceSchema.parse(await this.mutation('workspace.retire', { workspace_id }))
  }
  async workspaceStatus(workspace_id: string, offset = 0, limit = 256) {
    return WorkspaceStatusSchema.parse(
      await this.request('workspace.status', { workspace_id, offset, limit })
    )
  }
  async workspaceDiff(workspace_id: string) {
    return WorkspaceDiffSchema.parse(await this.request('workspace.diff', { workspace_id }))
  }
  async getJob(job_id: string) {
    return JobSchema.parse(await this.request('job.get', { job_id }))
  }
  async listJobs(project_id?: string, after_id?: string) {
    const result = await this.request('job.list', {
      ...(project_id ? { project_id } : {}),
      ...(after_id ? { after_id } : {}),
    })
    if (!Array.isArray(result)) throw new ChannelError('invalid_result')
    return result.map((r) => JobSchema.parse(r))
  }
  async send(
    session_id: string,
    text: string,
    observed_seq: number,
    script?: FakeStep[],
    expected_target?: ExpectedExecutionTarget,
    retainedOperationId?: string,
    sender?: { id: string; title: string }
  ) {
    const operation_id = await this.enqueue(
      'session.send',
      {
        session_id,
        text,
        observed_seq,
        ...(script ? { script } : {}),
        ...(expected_target ? { expected_target } : {}),
        ...(sender ? { sender } : {}),
      },
      retainedOperationId
    )
    if (this.connected) await this.settle(operation_id)
    return { operation_id }
  }
  /** Refusals are durable receipts too; reconnect/retry never substitutes a new target. */
  async sendResult(operation_id: string): Promise<TurnAdmissionResult | undefined> {
    const receipt = await this.operationResult(operation_id)
    if (receipt?.error) throw new ChannelError(receipt.error, receipt.error, receipt.details)
    return receipt ? TurnAdmissionResultSchema.parse(receipt.result) : undefined
  }
  async prompts(session_id: string, after_id?: string, state?: Prompt['state']) {
    const result = await this.request('prompt.list', {
      session_id,
      ...(after_id ? { after_id } : {}),
      ...(state ? { state } : {}),
    })
    if (!Array.isArray(result)) throw new ChannelError('invalid_result')
    return result.map((r) => PromptSchema.parse(r))
  }
  /** Reconnect scan for pending questionnaires across this vault's node sessions. */
  async pendingQuestionnaires(vault_id: string, after_id?: string) {
    const result = await this.request('obsidian.tools.v1.questions.pending', {
      vault_id,
      ...(after_id ? { after_id } : {}),
    })
    if (!Array.isArray(result)) throw new ChannelError('invalid_result')
    return result.map((raw) => {
      const prompt = PromptSchema.parse(raw)
      if (prompt.kind !== 'questionnaire') throw new ChannelError('invalid_result')
      return prompt
    })
  }
  /** Answers (or cancels with null) the entire invocation-bound questionnaire once. */
  async answerQuestionnaire(prompt: Prompt, answers: QuestionnaireAnswer[] | null) {
    if (prompt.kind !== 'questionnaire') throw new ChannelError('invalid_params')
    return this.answerPrompt(
      prompt,
      answers === null ? 'deny' : 'allow',
      undefined,
      answers ?? undefined
    )
  }
  async answerPrompt(
    prompt: Prompt,
    choice: 'allow' | 'deny',
    value?: string,
    answers?: QuestionnaireAnswer[]
  ) {
    if (!this.connected) throw new ChannelError('disconnected')
    const { session_id, prompt_id, run_id, revision, action_digest } = prompt
    const id = await this.enqueue('prompt.answer', {
      session_id,
      prompt_id,
      run_id,
      revision,
      action_digest,
      choice,
      ...(value !== undefined ? { value } : {}),
      ...(answers !== undefined ? { answers } : {}),
    })
    await this.settle(id)
    const receipt = await this.operationResult(id)
    if (!receipt) throw new ChannelError('outcome_unknown')
    if (receipt.error) throw new ChannelError(receipt.error, receipt.error, receipt.details)
    return PromptSchema.parse(receipt.result)
  }
  private async enqueue(method: string, params: unknown, retainedOperationId?: string) {
    if (method.startsWith('debugger.v1.')) throw new ChannelError('debugger_online_only')
    params = validateParams(method, params)
    const operation_id = retainedOperationId ?? crypto.randomUUID()
    if (!operation_id || operation_id.length > 128) throw new ChannelError('invalid_params')
    // Enforce byte limits before durable admission, including UTF-8 expansion.
    FrameCodec.encode({ kind: 'request', request_id: 'validation', operation_id, method, params })
    await this.store.transaction((s) => {
      if (!s.node_id) throw new ChannelError('connect_before_queueing')
      const previous =
        s.operationRequests?.[operation_id] ??
        s.outbox.find((e) => e.operation_id === operation_id) ??
        s.results[operation_id]?.request
      if (
        (!previous && s.results[operation_id]) ||
        (previous &&
          (previous.method !== method ||
            normalizedRequest(previous.method, previous.params) !==
              normalizedRequest(method, params)))
      )
        throw new ChannelError('idempotency_mismatch')
      s.operationRequests ??= {}
      s.operationRequests[operation_id] = { method, params }
      if (!s.results[operation_id] && !s.outbox.some((e) => e.operation_id === operation_id))
        s.outbox.push({ operation_id, method, params })
    })
    return operation_id
  }
  /** Sends what is queued. With an operation, settles as soon as that one has its receipt. Without
   * one, when nothing is left but git writes and what waits for them; the newest entry, which the
   * caller may just have queued itself, is waited for all the same. Rejects when an outcome is
   * unknown: the entry stays queued. */
  async flush(operation: string | undefined = this.settling): Promise<void> {
    if (operation !== undefined) return this.drain((entry) => entry.operation_id === operation)
    const newest = await this.store.transaction((s) => s.outbox.at(-1)?.operation_id)
    return this.drain(
      (entry, blockers) =>
        !isGitWrite(entry) && (entry.operation_id === newest || !blockers.some(isGitWrite))
    )
  }
  /** Waits for this one entry even where a host put its own flush in place that takes no operation
   * and so waits for everything, or for less. */
  private settle(operation: string): Promise<void> {
    if (!Object.hasOwn(this, 'flush') || !this.channel) return this.flush(operation)
    const own = this.drain((entry) => entry.operation_id === operation)
    this.settling = operation
    try {
      return Promise.race([this.flush(operation).then(() => own), own])
    } finally {
      this.settling = undefined
    }
  }
  private async drain(wanted: (entry: OutboxEntry, blockers: OutboxEntry[]) => boolean) {
    this.uncertain.clear()
    const failed = new Map<string, { error: unknown }>()
    this.draining.add(failed)
    try {
      while (true) {
        const { outbox, blockers } = await this.pump()
        const left = outbox
          .map((entry) => ({ entry, behind: blockers(entry) }))
          .filter(({ entry, behind }) => wanted(entry, behind))
        if (!left.length) return
        if (!this.channel) {
          // Nothing more leaves. What was on the wire still settles, a moment after the connection
          // is gone: until then nobody can say that it was only queued.
          const ids = left.flatMap(({ entry, behind }) =>
            [entry, ...behind].map((e) => e.operation_id)
          )
          const ending = ids.flatMap((id) => this.sending.get(id) ?? [])
          if (ending.length) {
            await Promise.race(ending)
            continue
          }
          const failure = ids.map((id) => this.uncertain.get(id) ?? failed.get(id)).find((f) => f)
          if (failure) throw failure.error
          return
        }
        const failures = left.map(({ entry, behind }) =>
          // On the wire: what it passed says nothing about how it ends.
          this.sending.has(entry.operation_id)
            ? undefined
            : [entry, ...behind]
                .map((e) => this.uncertain.get(e.operation_id))
                .find((failure) => failure)
        )
        if (failures.every((f) => f)) throw failures[0]!.error
        if (this.sending.size) await Promise.race(this.sending.values())
      }
    } finally {
      this.draining.delete(failed)
    }
  }
  private pump(): Promise<{ outbox: OutboxEntry[]; blockers: OutboxPlan['blockers'] }> {
    const turn = this.pumping.then(() => this.sendReady())
    this.pumping = turn.catch(() => {})
    return turn
  }
  /** Puts on the wire what the ordering rule lets go; returns what is queued. */
  private async sendReady() {
    let plan!: OutboxPlan
    const outbox = await this.store.transaction((s) => {
      plan = planOutbox(s, {
        sending: (entry) => this.sending.has(entry.operation_id),
        uncertain: (entry) => this.uncertain.has(entry.operation_id),
      })
      if (this.channel)
        for (const entry of s.outbox) if (plan.send.has(entry.operation_id)) markSent(entry)
      return s.outbox
    })
    const { blockers } = plan
    const channel = this.channel
    if (!channel) return { outbox, blockers }
    // No await in this loop: the order here is the order on the wire.
    for (const entry of outbox) {
      const id = entry.operation_id
      if (!plan.send.has(id)) continue
      this.uncertain.delete(id)
      this.sending.set(
        id,
        this.deliver(channel, entry)
          .then(
            () => true,
            (error: unknown) => {
              this.uncertain.set(id, { error })
              for (const failed of this.draining) failed.set(id, { error })
              return false
            }
          )
          .then((kept) => {
            this.sending.delete(id)
            // Whatever waited for this one goes on without a caller of its own.
            if (kept)
              void this.pump().catch((error: unknown) =>
                RequestChannel.debug('[Abele node] outbox not read', {
                  reason: error instanceof Error ? error.message : 'storage_failed',
                })
              )
          })
      )
    }
    return { outbox, blockers }
  }
  /** One entry and its receipt. Rejects when the outcome is unknown or could not be kept. */
  private async deliver(channel: RequestChannel, entry: OutboxEntry) {
    let result: unknown,
      error: string | undefined,
      details: Record<string, unknown> | undefined,
      params = entry.params
    try {
      // Debugger intent cannot be blindly replayed, even if an old/custom
      // client store contains an unsent entry. Reconcile receipts online.
      if (entry.method.startsWith('debugger.v1.')) throw new ChannelError('debugger_online_only')
      params = validateParams(entry.method, entry.params)
      result = await channel.request(entry.method, params, entry.operation_id)
    } catch (e) {
      if (
        !(e instanceof ChannelError) ||
        ['disconnected', 'outcome_unknown', 'storage_unavailable'].includes(e.code)
      )
        throw e
      error = e.code
      details = e.details
    }
    // Failure here intentionally retains the same operation ID for reconnect/retry.
    await this.store.transaction((s) => {
      if (entry.method.startsWith('debugger.v1.')) {
        // Rejected legacy entries never enter the mutation namespace or reach the wire.
        s.results[entry.operation_id] = { error: 'debugger_online_only' }
      } else {
        const request = { method: entry.method, params }
        s.operationRequests ??= {}
        s.operationRequests[entry.operation_id] = request
        s.results[entry.operation_id] = { ...(error ? { error, details } : { result }), request }
      }
      settleEntry(s, entry.operation_id, s.results[entry.operation_id]!, (e) =>
        this.sending.has(e.operation_id)
      )
    })
  }
}

export { windowsDiscovery } from './windows-discovery.js'
