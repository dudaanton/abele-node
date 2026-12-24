import type { ClientState, OutboxEntry } from './index.js'

/**
 * THE ORDERING RULE of the outbox: the only place that says what may pass what.
 *
 * The outbox is one queue. An entry leaves once no earlier entry it waits for lacks a receipt:
 *
 * 1. Files, git writes, worktrees and projects wait for every earlier entry.
 * 2. A chat's entries (messages, reviews, settings) wait for every earlier entry but git writes.
 * 3. Controls (Stop, an answer, a cancel) wait for nothing, with one exception: an answer waits for
 *    the settings chosen before it in the same chat. Those then wait only for each other, so the
 *    answer is not held up by anything else.
 * 4. A Stop leaves at once. What the same chat queued earlier leaves just before it on the same
 *    connection, once per Stop and even if its outcome is uncertain: the node acts in that order.
 *    Settings still wait for earlier settings, and an answer for its settings; an answer that
 *    reaches the node after the Stop cannot start anything.
 * 5. A Stop is repeated only when it was accepted itself and something from before it that starts
 *    work was accepted after it. The new Stop leaves ahead of anything written later. The node
 *    refuses a review it was still preparing when the Stop came, so this is left for what it cannot
 *    know: an entry sent again after the Stop, and a slow review on a node up to 0.4.88. A refused
 *    control or a refused message asks for nothing.
 *
 * An uncertain entry keeps its place and ID. Only a new flush, or rule 4, sends it again.
 */
const CONTROLS = new Set([
  'session.interrupt',
  'session.stop',
  'prompt.answer',
  'input.cancel',
  'command.v1.cancel',
  'command.context.v1.cancel',
  'integration.context.v1.cancel',
  'delegation.cancel',
])
const STOPS = new Set(['session.interrupt', 'session.stop', 'input.cancel', 'delegation.cancel'])
/** What the node takes as leave to go on after a Stop. */
const STARTS = new Set([
  'session.send',
  'session.compact',
  'session.owner_restart',
  'delegation.send',
  'review.submit',
])
/** Git at work in a repository, for minutes if need be; deleting a worktree is such a write too. */
export const isGitWrite = (entry: OutboxEntry) =>
  entry.method.startsWith('repository.v1.git.') || entry.method === 'repository.v1.worktree.delete'
const isChat = (entry: OutboxEntry) =>
  /^(session|delegation|prompt|input)\.|^review\.submit$/.test(entry.method)
const isSettings = (entry: OutboxEntry) => entry.method === 'session.configure'
const isAnswer = (entry: OutboxEntry) => entry.method === 'prompt.answer'
const isStop = (entry: OutboxEntry) => STOPS.has(entry.method)

const idsOf = (value: unknown) => {
  const { session_id, delegation_id } = (value ?? {}) as Record<string, unknown>
  return {
    session: typeof session_id === 'string' ? session_id : undefined,
    delegation: typeof delegation_id === 'string' ? delegation_id : undefined,
  }
}
/** Whether two entries are about the same chat. A delegated chat goes by two IDs; what the node
 * answered about it names both. */
const sameChat = (state: ClientState) => {
  const sessions = new Map<string, string>()
  if (state.outbox.some((entry) => idsOf(entry.params).delegation))
    for (const { result } of Object.values(state.results)) {
      const { session, delegation } = idsOf(result)
      if (session && delegation) sessions.set(delegation, session)
    }
  const chatOf = (entry: OutboxEntry) => {
    const { session, delegation } = idsOf(entry.params)
    return session ?? (delegation && (sessions.get(delegation) ?? delegation))
  }
  return (a: OutboxEntry, b: OutboxEntry) => {
    const chat = chatOf(a)
    return chat !== undefined && chat === chatOf(b)
  }
}

export interface OutboxPlan {
  /** Entries to put on the wire now, in this order. */
  send: Set<string>
  /** Every earlier entry this one waits for, directly or through another. */
  blockers: (entry: OutboxEntry) => OutboxEntry[]
}
/** Applies rules 1 to 4 to what is queued. */
export function planOutbox(
  state: ClientState,
  is: { sending: (entry: OutboxEntry) => boolean; uncertain: (entry: OutboxEntry) => boolean }
): OutboxPlan {
  const same = sameChat(state)
  const outbox = [...state.outbox]
  /** Sent ahead of their turn (rules 3 and 4), and which of them even while uncertain. */
  const early = new Set<OutboxEntry>()
  const again = new Set<OutboxEntry>()
  outbox.forEach((entry, at) => {
    // One attempt per Stop: once it is on the wire or uncertain itself, it asks for nothing more.
    const leaving = isStop(entry) && !is.sending(entry) && !is.uncertain(entry)
    if (!leaving && !isAnswer(entry)) return
    for (const earlier of outbox.slice(0, at)) {
      if (!isChat(earlier) || !same(earlier, entry)) continue
      if (leaving) again.add(earlier)
      if (leaving || isSettings(earlier)) early.add(earlier)
    }
  })
  const waitsFor = (entry: OutboxEntry, earlier: OutboxEntry) => {
    if (isSettings(earlier) && (isSettings(entry) || isAnswer(entry)) && same(entry, earlier))
      return true
    if (CONTROLS.has(entry.method) || early.has(entry)) return false
    return !(isGitWrite(earlier) && isChat(entry))
  }
  const send = outbox.filter(
    (entry, at) =>
      !is.sending(entry) &&
      (again.has(entry) || !is.uncertain(entry)) &&
      !outbox.slice(0, at).some((earlier) => waitsFor(entry, earlier))
  )
  return {
    send: new Set(send.map((entry) => entry.operation_id)),
    blockers: (entry) => {
      const at = outbox.findIndex((e) => e.operation_id === entry.operation_id)
      const waiting = [outbox[at]!]
      for (const earlier of outbox.slice(0, at).reverse())
        if (waiting.some((e) => waitsFor(e, earlier))) waiting.push(earlier)
      return waiting.slice(1)
    },
  }
}
/** Counts attempts, because only the first keeps the order of rule 4: a Stop sent again may be
 * answered from its receipt and stop nothing, and a message sent again may arrive after the Stop. */
export function markSent(entry: OutboxEntry) {
  if (isStop(entry) || STARTS.has(entry.method)) entry.attempts = (entry.attempts ?? 0) + 1
}
const repeated = (entry: OutboxEntry): OutboxEntry => {
  const { session, delegation } = idsOf(entry.params)
  return {
    operation_id: crypto.randomUUID(),
    ...(session
      ? { method: 'session.stop', params: { session_id: session } }
      : { method: 'delegation.cancel', params: { delegation_id: delegation } }),
  }
}
/** Takes an entry that has its receipt out of the outbox; rule 5 may put a Stop in its place. */
export function settleEntry(
  state: ClientState,
  operation_id: string,
  outcome: { result?: unknown; error?: string },
  sending: (entry: OutboxEntry) => boolean
) {
  const at = state.outbox.findIndex((e) => e.operation_id === operation_id)
  if (at < 0) return
  const entry = state.outbox[at]!
  // A refusal can also be a result: it names a code instead of the input it accepted.
  const accepted =
    outcome.error === undefined && !(outcome.result as { code?: unknown } | null)?.code
  let again = false
  if (accepted && isStop(entry)) {
    const same = sameChat(state)
    for (const earlier of state.outbox.slice(0, at))
      if (STARTS.has(earlier.method) && same(earlier, entry)) earlier.stopped = true
    again = entry.overtaken === true
  } else if (accepted && STARTS.has(entry.method)) {
    again =
      entry.stopped === true && (entry.method === 'review.submit' || (entry.attempts ?? 0) > 1)
    const same = sameChat(state)
    // On its first way to the node a Stop answers in order: it came after what was just accepted.
    for (const stop of state.outbox.slice(at + 1))
      if (isStop(stop) && same(stop, entry) && (stop.attempts ?? 0) > (sending(stop) ? 1 : 0))
        stop.overtaken = true
  }
  state.outbox.splice(at, 1, ...(again ? [repeated(entry)] : []))
}
