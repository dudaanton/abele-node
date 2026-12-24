import { randomUUID } from 'node:crypto'
import { SessionSchema } from '@abele/node-protocol'
import type { ProviderEvent } from '@abele/provider-contract'
import type { ProviderSessions } from './claude.js'
import type { NodeCore } from './index.js'
import { scheduleAnswered, scheduleAsked, scheduleEnded, scheduleFired } from './live-schedules.js'
import type { Effective, Slot } from './live-sessions.js'

type Input = Record<string, string | number | null>
const actor = { kind: 'node' } as const
/** Events that change what another node needs to take a process over. */
const SAVED_ON = new Set([
  'claude.input.delivered',
  'claude.turn.started',
  'claude.turn.completed',
  'claude.tasks',
  'claude.context',
  'claude.status',
  'claude.compact.boundary',
  'claude.tool.call',
])
/** pi and ACP agents report the same lifecycle under their own names; `live.*` is the
 * provider-neutral spelling a new provider uses. */
const LIFECYCLE: Record<string, string> = {
  'live.input.delivered': 'claude.input.delivered',
  'live.input.unsent': 'claude.input.unsent',
  'live.turn.started': 'claude.turn.started',
  'live.turn.completed': 'claude.turn.completed',
  'live.context': 'claude.context',
  'live.status': 'claude.status',
  'live.compact.boundary': 'claude.compact.boundary',
  'pi.input.delivered': 'claude.input.delivered',
  'pi.turn.started': 'claude.turn.started',
  'pi.turn.completed': 'claude.turn.completed',
  'pi.context': 'claude.context',
  'pi.compact.boundary': 'claude.compact.boundary',
  'pi.compact.summary': 'claude.compact.summary',
}
/** What a node needs to take over a process an earlier node left running. */
export type Saved = Pick<
  Slot,
  | 'principal'
  | 'turn'
  | 'tasks'
  | 'crons'
  | 'schedules'
  | 'unscheduling'
  | 'wakeUntil'
  | 'context'
  | 'compacting'
  | 'compaction'
  | 'continueAfterTurn'
  | 'settings'
  | 'asked'
  | 'startedAt'
  | 'cwd'
>

/**
 * Turns what a long-lived process reports into the session's journal, the state of its inputs and
 * its slot, and keeps the part of the slot that another node needs to take the process over.
 */
export class LiveJournal {
  constructor(
    private core: NodeCore,
    private owner: ProviderSessions,
    private host: {
      effective(session_id: string): Effective
      /** A turn went well: earlier failed starts no longer delay the next one. */
      turnSucceeded(session_id: string): void
    }
  ) {}
  /** Keep what another node needs to take this process over. Inside a transaction. */
  save(slot: Slot) {
    const saved: Saved = {
      principal: slot.principal,
      turn: slot.turn,
      tasks: slot.tasks,
      crons: slot.crons,
      schedules: slot.schedules,
      unscheduling: slot.unscheduling,
      wakeUntil: slot.wakeUntil,
      context: slot.context,
      compacting: slot.compacting,
      compaction: slot.compaction,
      continueAfterTurn: slot.continueAfterTurn,
      settings: slot.settings,
      asked: slot.asked,
      startedAt: slot.startedAt,
      cwd: slot.cwd,
    }
    this.core.db
      .prepare('UPDATE provider_runs SET live_state=? WHERE run_id=?')
      .run(JSON.stringify(saved), slot.run_id)
  }
  /** The provider still held these when the owner stopped it: the agent never saw them. The stop
   * itself could only mark them unknown. Every client knows `cancelled` and keeps the text. */
  unsent(slot: Slot, input_ids: string[]) {
    const { session_id, run_id } = slot
    let count = 0
    for (const input_id of input_ids) {
      const input = this.core.db
        .prepare(
          "SELECT * FROM inputs WHERE input_id=? AND run_id=? AND state IN ('dispatching','delivery_unknown')"
        )
        .get(input_id, run_id) as Input | undefined
      if (!input) continue
      count++
      this.core.transition(input, 'cancelled')
      this.core.append(session_id, 'run.interrupted', actor, {
        input_id,
        reason: 'stopped_by_owner',
        outcome: 'not_dispatched',
      })
    }
    if (count)
      this.core.append(session_id, 'session.update', actor, {
        run_id,
        update: {
          kind: 'notice',
          level: 'warning',
          code: 'input_not_sent',
          text:
            count === 1
              ? 'Not sent: a message was still waiting when you stopped the agent. Send it again if you need it.'
              : `Not sent: ${count} messages were still waiting when you stopped the agent. Send them again if you need them.`,
        },
      })
  }
  record(slot: Slot, event: ProviderEvent) {
    this.core.transaction(() => {
      this.apply(slot, event)
      if (SAVED_ON.has(LIFECYCLE[event.type] ?? event.type)) this.save(slot)
    })
  }
  private apply(slot: Slot, event: ProviderEvent) {
    const { session_id, run_id } = slot
    const d = event.data
    switch (LIFECYCLE[event.type] ?? event.type) {
      case 'pi.session.bound': {
        const native = d.native_session_id,
          file = d.native_session_file
        const session = this.core.session(session_id)
        if (typeof native !== 'string' || typeof file !== 'string')
          throw new Error('invalid_pi_session_mapping')
        if (native === session.native_session_id && file === session.native_session_file) break
        const updated = SessionSchema.parse({
          ...session,
          native_session_id: native,
          native_session_file: file,
        })
        this.core.db
          .prepare(
            "INSERT INTO provider_native_sessions(session_id,provider,native_session_id,session_file) VALUES(?,'pi',?,?) ON CONFLICT(session_id) DO UPDATE SET native_session_id=excluded.native_session_id,session_file=excluded.session_file"
          )
          .run(session_id, native, file)
        this.core.db
          .prepare('UPDATE sessions SET body=? WHERE session_id=?')
          .run(JSON.stringify(updated), session_id)
        this.core.append(session_id, 'session.updated', actor, updated)
        this.core.append('catalog', 'session.updated', actor, updated)
        break
      }
      case 'codex.session.bound': {
        const session = this.core.session(session_id)
        const thread = String(d.native_session_id)
        this.owner.recordCodexBinding(session_id, thread, d)
        if (session.native_session_id && session.native_session_id !== thread)
          throw new Error('native_session_id_mismatch')
        if (session.native_session_id === thread) break
        const updated = SessionSchema.parse({ ...session, native_session_id: thread })
        this.core.db
          .prepare('UPDATE sessions SET body=? WHERE session_id=?')
          .run(JSON.stringify(updated), session_id)
        this.core.append(session_id, 'session.updated', actor, updated)
        this.core.append('catalog', 'session.updated', actor, updated)
        break
      }
      case 'pi.compact.started': {
        if (!slot.compacting) {
          slot.compacting = true
          this.core.append(session_id, 'compaction.started', actor, { run_id })
        }
        return
      }
      case 'pi.compact.failed': {
        slot.compacting = false
        slot.compaction = undefined
        this.core.append(session_id, 'compaction.completed', actor, {
          run_id,
          result: 'failed',
          trigger: (d.trigger as string | null) ?? null,
          pre_tokens: null,
          post_tokens: null,
          duration_ms: null,
          error: typeof d.error === 'string' ? d.error.slice(0, 256) : null,
        })
        return
      }
      case 'live.native':
      case 'claude.init': {
        const native =
          event.type === 'live.native'
            ? d.native_session_id
            : (d.configuration as Record<string, unknown>)?.session_id
        const session = this.core.session(session_id)
        if (typeof native === 'string' && native !== session.native_session_id) {
          const updated = SessionSchema.parse({ ...session, native_session_id: native })
          this.core.db
            .prepare('UPDATE sessions SET body=? WHERE session_id=?')
            .run(JSON.stringify(updated), session_id)
          this.core.append(session_id, 'session.updated', actor, updated)
          this.core.append('catalog', 'session.updated', actor, updated)
        }
        if (event.type === 'live.native') return
        break
      }
      case 'claude.input.delivered': {
        const input = this.core.db
          .prepare("SELECT * FROM inputs WHERE input_id=? AND run_id=? AND state='dispatching'")
          .get(String(d.input_id), run_id) as Input | undefined
        if (!input) return
        this.core.transition(input, 'delivered')
        const body = JSON.parse(String(input.body)) as {
          text: string
          compact?: boolean
          continue?: boolean
        }
        if (body.compact || /^\/compact(\s|$)/.test(body.text))
          slot.compaction = {
            principal: String(input.principal_id),
            continue: body.continue ?? this.host.effective(session_id).continue_after_compaction,
          }
        return
      }
      case 'claude.input.unsent': {
        this.unsent(slot, (Array.isArray(d.input_ids) ? d.input_ids : []).map(String))
        return
      }
      case 'claude.turn.started': {
        if (this.core.ownerStopRefusal(session_id))
          queueMicrotask(() => {
            if (this.core.ownerStopRefusal(session_id)) void slot.live?.interrupt().catch(() => {})
          })
        slot.turn = {
          turn_id: randomUUID(),
          trigger: String(d.trigger ?? 'unknown').slice(0, 32),
          started_at: new Date().toISOString(),
        }
        slot.state = slot.state === 'stopping' ? 'stopping' : 'running'
        scheduleFired(slot)
        this.core.append(session_id, 'turn.started', actor, {
          run_id,
          turn_id: slot.turn.turn_id,
          trigger: slot.turn.trigger,
        })
        return
      }
      case 'claude.turn.completed': {
        void this.core.resources.lsp.afterEdit(session_id)
        const ids = (Array.isArray(d.input_ids) ? d.input_ids : []).map(String)
        const turn_id = slot.turn?.turn_id ?? randomUUID()
        const outcome = String(d.outcome) as 'success' | 'failed' | 'interrupted'
        for (const id of ids) {
          const input = this.core.db
            .prepare(
              "SELECT * FROM inputs WHERE input_id=? AND run_id=? AND state IN ('dispatching','delivered')"
            )
            .get(id, run_id) as Input | undefined
          if (input)
            this.core.transition(
              input,
              outcome === 'success' ? 'completed' : outcome === 'failed' ? 'failed' : 'interrupted'
            )
        }
        this.core.append(session_id, 'turn.completed', actor, {
          run_id,
          turn_id,
          outcome,
          input_ids: ids,
          subtype: (d.subtype as string | null) ?? null,
          num_turns: (d.num_turns as number | null) ?? null,
          duration_ms: (d.duration_ms as number | null) ?? null,
          total_cost_usd: (d.total_cost_usd as number | null) ?? null,
          terminal_reason: (d.terminal_reason as string | null) ?? null,
        })
        const final_reply = this.owner.finalReply(session_id, turn_id)
        for (const input_id of ids)
          this.core.append(session_id, 'input.reply', actor, {
            input_id,
            run_id,
            turn_id,
            outcome,
            final_reply,
          })
        for (const prompt of this.core.pendingPrompts(session_id, run_id))
          if (prompt.state === 'pending' && prompt.run_id === run_id)
            this.core.resolvePrompt(prompt, 'invalidated', 'deny', null)
        slot.turn = undefined
        // The turn is over: a compaction that did not report by now has nothing more to say.
        slot.compaction = undefined
        if (slot.compacting) {
          slot.compacting = false
          this.core.append(session_id, 'compaction.completed', actor, {
            run_id,
            result: 'failed',
            trigger: null,
            pre_tokens: null,
            post_tokens: null,
            duration_ms: null,
            error: null,
          })
        }
        scheduleEnded(slot)
        if (slot.state === 'running') slot.state = 'idle'
        slot.idleSince = Date.now()
        if (outcome === 'success') this.host.turnSucceeded(session_id)
        const next = slot.continueAfterTurn
        slot.continueAfterTurn = undefined
        if (next && slot.state === 'idle') this.continuation(session_id, next)
        return
      }
      case 'claude.tasks': {
        slot.tasks = (Array.isArray(d.tasks) ? d.tasks : []).slice(0, 256).map((t: any) => ({
          task_id: String(t?.task_id ?? '').slice(0, 256),
          task_type: typeof t?.task_type === 'string' ? t.task_type.slice(0, 128) : null,
          description: typeof t?.description === 'string' ? t.description.slice(0, 4096) : null,
        }))
        this.core.append(session_id, 'session.tasks', actor, { run_id, tasks: slot.tasks })
        return
      }
      case 'claude.context': {
        const { categories, ...numbers } = d as Record<string, any>
        slot.context = {
          ...(numbers as Omit<NonNullable<Slot['context']>, 'categories'>),
          categories: Array.isArray(categories) ? categories : [],
        }
        this.core.append(session_id, 'session.context', actor, { run_id, ...slot.context })
        return
      }
      case 'claude.status': {
        if (typeof d.permission_mode === 'string')
          slot.settings = { ...slot.settings, permission_mode: d.permission_mode }
        if (d.status === 'compacting' && !slot.compacting) {
          slot.compacting = true
          this.core.append(session_id, 'compaction.started', actor, { run_id })
        } else if (slot.compacting && d.status !== 'compacting' && d.compact_result) {
          slot.compacting = false
          if (d.compact_result !== 'success')
            this.core.append(session_id, 'compaction.completed', actor, {
              run_id,
              result: 'failed',
              trigger: null,
              pre_tokens: null,
              post_tokens: null,
              duration_ms: null,
              error: typeof d.compact_error === 'string' ? d.compact_error.slice(0, 256) : null,
            })
        }
        break
      }
      case 'claude.compact.boundary': {
        slot.compacting = false
        this.core.append(session_id, 'compaction.completed', actor, {
          run_id,
          result: 'success',
          trigger: (d.trigger as string | null) ?? null,
          pre_tokens: (d.pre_tokens as number | null) ?? null,
          post_tokens: (d.post_tokens as number | null) ?? null,
          duration_ms: (d.duration_ms as number | null) ?? null,
          error: null,
        })
        // Only a compaction someone asked for continues; an automatic one is mid-turn anyway.
        if (slot.compaction && d.trigger !== 'auto') {
          if (slot.compaction.continue)
            slot.continueAfterTurn = {
              principal: slot.compaction.principal,
              text: this.host.effective(session_id).continuation_text,
            }
          slot.compaction = undefined
        }
        return
      }
      case 'claude.compact.summary': {
        this.owner.appendProviderEvent(session_id, run_id, {
          type: 'compaction.summary',
          data: { text: d.text },
        })
        return
      }
      case 'claude.tool.call': {
        scheduleAsked(slot, d)
        if (d.name === 'ScheduleWakeup') {
          const seconds = Number((d.input as Record<string, unknown>)?.delaySeconds)
          if (Number.isFinite(seconds) && seconds > 0)
            slot.wakeUntil = Math.max(slot.wakeUntil, Date.now() + (seconds + 60) * 1000)
        }
        break
      }
      case 'claude.tool.result': {
        if (scheduleAnswered(slot, d)) this.save(slot)
        break
      }
    }
    this.owner.appendProviderEvent(session_id, run_id, event)
  }
  /** After a requested compaction the session goes on by itself, as the owner's own input. */
  private continuation(session_id: string, next: { principal: string; text: string }) {
    if (this.core.ownerStopRefusal(session_id)) return
    const input_id = randomUUID()
    const body = {
      session_id,
      text: next.text,
      observed_seq: this.core.head(session_id),
      script: [{ kind: 'echo' }],
    }
    this.core.append(session_id, 'input.accepted', actor, {
      input_id,
      text: next.text,
      observed_seq: body.observed_seq,
      continuation: true,
    })
    this.core.db
      .prepare('INSERT INTO inputs(input_id,session_id,principal_id,state,body) VALUES(?,?,?,?,?)')
      .run(input_id, session_id, next.principal, 'accepted', JSON.stringify(body))
    const input = this.core.db
      .prepare('SELECT * FROM inputs WHERE input_id=?')
      .get(input_id) as Input
    this.core.transition(input, 'queued')
  }
}
