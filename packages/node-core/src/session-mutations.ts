import { randomUUID } from 'node:crypto'
import { ChannelError, type AuthorityContext } from '@abele/channel-protocol'
import {
  PromptSchema,
  SessionSchema,
  type ExpectedExecutionTarget,
  type Prompt,
  type SessionSettings,
} from '@abele/node-protocol'
import { canonical } from './canonical.js'
import type { NodeCore } from './index.js'
import { wireManagerPrompt } from './manager.js'

type Row = Record<string, string | number | null>

/**
 * Applies one owner or controller mutation of a session. Runs inside the caller's operation
 * transaction, which also stores the receipt: nothing here may take effect outside SQL directly.
 */
export function mutateSession(
  core: NodeCore,
  actor: AuthorityContext,
  method: string,
  p: Record<string, unknown>,
  ownerInput = false,
  allowProvisioningInput = false
): unknown {
  const installationActor = {
    kind: 'installation',
    installation_id: actor.installation_id,
  } as const
  if (method === 'session.create') return core.acceptSession(actor, p)
  const session = String(p.session_id)
  core.head(session)
  const currentSession = core.session(session)
  if (method === 'session.rename') {
    const updated = SessionSchema.parse({ ...currentSession, title: p.title })
    core.db
      .prepare('UPDATE sessions SET body=? WHERE session_id=?')
      .run(JSON.stringify(updated), session)
    core.append(session, 'session.updated', installationActor, updated)
    core.append('catalog', 'session.updated', installationActor, updated)
    return updated
  }
  if (method === 'session.delete') {
    return core.deleteSession(actor, session)
  }
  if (method === 'session.detach') {
    core.resources.targets.detach(session)
    if (core.delegations.isActive(session)) throw new ChannelError('resource_busy')
    if (
      core.db
        .prepare("SELECT 1 FROM provider_runs WHERE session_id=? AND state='active'")
        .get(session)
    )
      throw new ChannelError('resource_busy')
    if (
      core.db
        .prepare(
          "SELECT 1 FROM inputs WHERE session_id=? AND state IN ('accepted','queued','dispatching','delivered')"
        )
        .get(session)
    )
      throw new ChannelError('resource_busy')
    const row = core.db.prepare('SELECT body FROM sessions WHERE session_id=?').get(session) as Row
    const updated = SessionSchema.parse({ ...JSON.parse(String(row.body)), workspace_id: null })
    core.db.prepare('DELETE FROM workspace_leases WHERE session_id=?').run(session)
    core.db
      .prepare('UPDATE sessions SET body=? WHERE session_id=?')
      .run(JSON.stringify(updated), session)
    core.append(session, 'session.updated', installationActor, updated)
    core.append('catalog', 'session.updated', installationActor, updated)
    return updated
  }
  if (method === 'session.configure') {
    if (
      !core.claude.live.handles(session) &&
      core.db
        .prepare(
          "SELECT 1 FROM inputs WHERE session_id=? AND state IN ('accepted','queued','dispatching','delivered')"
        )
        .get(session)
    )
      throw new ChannelError('resource_busy')
    // Choosing how a session's tools are authorized is execution authority, not display.
    core.authority.check(actor, 'execute', session)
    const settings = p.settings as SessionSettings
    if (
      !core.claude.live.handles(session) &&
      Object.keys(settings).some((key) => key !== 'permission_mode')
    )
      throw new ChannelError('unsupported_method')
    core.claude.live.validate(session, settings)
    const before = core.claude.live.effective(session)
    const updated = SessionSchema.parse({
      ...currentSession,
      settings: { ...(currentSession.settings ?? {}), ...settings },
      tool_permissions: core.claude.permissionPolicy(currentSession.provider, {
        ...(currentSession.settings ?? {}),
        ...settings,
        permission_mode:
          settings.permission_mode ??
          currentSession.settings?.permission_mode ??
          currentSession.tool_permissions?.permission_mode ??
          'manual',
      }),
    })
    core.db
      .prepare('UPDATE sessions SET body=? WHERE session_id=?')
      .run(JSON.stringify(updated), session)
    core.append(session, 'session.updated', installationActor, updated)
    core.append('catalog', 'session.updated', installationActor, updated)
    core.delegations.permissionsChanged(session, updated.tool_permissions!)
    const after = core.claude.live.effective(session)
    queueMicrotask(() => core.claude.live.applied(session, before, after))
    return updated
  }
  if (method === 'session.owner_restart') {
    // Only the authenticated owner request boundary supplies a profile. Internal
    // model bridges admit ordinary inputs, and never export this method.
    if (!actor.profile) throw new ChannelError('unauthorized')
    const current = core.session(session)
    if (!current.owner_stopped || current.stop_generation !== p.stop_generation)
      throw new ChannelError('stale_revision')
    const refusal = core.resources.targets.refusal(
      session,
      p.expected_target as ExpectedExecutionTarget | undefined
    )
    if (refusal) return refusal
    if (core.claude.hasExecution(session) && core.claude.live.state(session).process !== 'idle')
      throw new ChannelError('resource_busy')
    // Use the same atomic owner admission as legacy session.send.
    const { stop_generation: _generation, ...input } = p
    return mutateSession(
      core,
      actor,
      'session.send',
      { ...input, script: [{ kind: 'echo' }] },
      true
    )
  }
  if (method === 'session.stop') {
    recordOwnerStop(core, session, actor)
    core.append(session, 'session.stop_requested', installationActor, { session_id: session })
    return core.claude.live.stopRequested(session)
  }
  if (method === 'session.compact') {
    if (!core.claude.live.handles(session)) throw new ChannelError('unsupported_method')
    const focus = typeof p.focus === 'string' ? p.focus.trim() : ''
    return mutateSession(
      core,
      actor,
      'session.send',
      {
        session_id: session,
        text: focus ? `/compact ${focus}` : '/compact',
        observed_seq: core.head(session),
        script: [{ kind: 'echo' }],
        compact: true,
        ...(typeof p.continue === 'boolean' ? { continue: p.continue } : {}),
      },
      ownerInput
    )
  }
  if (method === 'session.send') {
    const stopped = core.ownerStopRefusal(session)
    // This flag comes only from the validated owner request/operation boundary.
    // Delegations and model tools use acceptInput, even with the same authority.
    if (stopped && !ownerInput) return stopped
    if (core.chatCheckpoints.busy.has(session)) throw new ChannelError('resource_busy')
    const refusal = core.resources.targets.refusal(
      session,
      p.expected_target as ExpectedExecutionTarget | undefined
    )
    if (refusal) return refusal
    const current = core.session(session)
    const workspace = current.workspace_id
      ? core.resources.workspaces.get(current.workspace_id)
      : undefined
    if (
      allowProvisioningInput &&
      workspace?.kind === 'managed' &&
      workspace.state === 'provisioning'
    )
      core.resources.repository.checkWorkspaceIdentity(workspace.project_id)
    else core.resources.targets.checkSession(session)
    if (current.workspace_id) core.resources.workspaces.assertLease(current.workspace_id, session)
    if (current.provider !== 'fake') {
      if (!current.workspace_id && !core.resources.targets.bound(session))
        throw new ChannelError('workspace_required')
      if (!core.claude.isAvailable(current.provider)) throw new ChannelError('provider_unavailable')
      if (canonical(p.script) !== canonical([{ kind: 'echo' }]))
        throw new ChannelError('invalid_params')
    }
    if (Number(p.observed_seq) > core.head(session)) throw new ChannelError('stale_revision')
    if (stopped)
      core.db.prepare('UPDATE session_owner_stops SET stopped=0 WHERE session_id=?').run(session)
    const input_id = randomUUID()
    const event = core.append(session, 'input.accepted', installationActor, {
      input_id,
      text: p.text,
      observed_seq: p.observed_seq,
      ...(p.sender ? { sender: p.sender } : {}),
      // Written by another owner session through the node's own tool, never by a client.
      ...(p.from_session ? { from_session: p.from_session } : {}),
    })
    core.db
      .prepare('INSERT INTO inputs(input_id,session_id,principal_id,state,body) VALUES(?,?,?,?,?)')
      .run(input_id, session, actor.installation_id, 'accepted', JSON.stringify(p))
    const input = core.db.prepare('SELECT * FROM inputs WHERE input_id=?').get(input_id) as Row
    core.transition(input, 'queued')
    if (stopped) {
      core.append(session, 'session.owner_stop', installationActor, {
        session_id: session,
        stop_generation: stopped.stop_generation,
        owner_stopped: false,
        reason: null,
      })
      core.delegations.ownerRestarted(session)
    }
    return { input_id, accepted_seq: event.seq }
  }
  if (method === 'prompt.answer') {
    const row = core.db
      .prepare('SELECT body FROM prompts WHERE prompt_id=? AND session_id=?')
      .get(String(p.prompt_id), session) as Row | undefined
    if (!row) throw new ChannelError('not_found')
    const prompt = PromptSchema.parse(JSON.parse(String(row.body)))
    if (
      prompt.run_id !== p.run_id ||
      prompt.revision !== p.revision ||
      prompt.action_digest !== p.action_digest
    )
      throw new ChannelError('stale_revision')
    if (prompt.state === 'expired' || prompt.state === 'invalidated')
      throw new ChannelError('prompt_expired')
    if (prompt.state === 'resolved') return wireManagerPrompt(prompt)
    if (prompt.expires_at <= Date.now()) throw new ChannelError('prompt_expired')
    if (prompt.kind === 'questionnaire') {
      if (p.value !== undefined || (p.choice === 'deny' && p.answers !== undefined))
        throw new ChannelError('invalid_params')
      const answers = p.answers as Prompt['answers']
      if (p.choice === 'allow') core.obsidianTools.validateQuestionnaireAnswer(prompt, answers)
      return core.resolvePrompt(
        prompt,
        'resolved',
        p.choice as 'allow' | 'deny',
        actor.installation_id,
        undefined,
        answers
      )
    }
    if (p.answers !== undefined) throw new ChannelError('invalid_params')
    if (p.choice === 'allow') {
      if (
        prompt.kind === 'select' &&
        (typeof p.value !== 'string' || !prompt.options?.includes(p.value))
      )
        throw new ChannelError('invalid_params')
      if (prompt.kind === 'input' && typeof p.value !== 'string')
        throw new ChannelError('invalid_params')
      if (prompt.kind !== 'select' && prompt.kind !== 'input' && p.value !== undefined)
        throw new ChannelError('invalid_params')
    }
    return core.resolvePrompt(
      prompt,
      'resolved',
      p.choice as 'allow' | 'deny',
      actor.installation_id,
      p.choice === 'allow' && typeof p.value === 'string' ? p.value : undefined
    )
  }
  if (method === 'input.cancel') {
    const input = core.db
      .prepare('SELECT * FROM inputs WHERE input_id=? AND session_id=?')
      .get(String(p.input_id), session) as Row | undefined
    if (!input) throw new ChannelError('not_found')
    if (!['accepted', 'queued'].includes(String(input.state)))
      throw new ChannelError('resource_busy')
    core.transition(input, 'cancelled')
    recordOwnerStop(core, session, actor)
    core.claude.live.stopRequested(session)
    core.append(session, 'run.interrupted', installationActor, {
      input_id: input.input_id,
      reason: 'stopped_by_owner',
      outcome: 'not_dispatched',
    })
    return { input_id: p.input_id, state: 'cancelled' }
  }
  if (method === 'session.interrupt') {
    // Rollback also removes this intent for an invalid/stale run. No external
    // cleanup is scheduled until the run identity has been checked below.
    recordOwnerStop(core, session, actor, false)
    if (core.claude.live.interruptRequested(session, String(p.run_id))) {
      return { run_id: p.run_id, state: 'interrupting' }
    }
    const input = core.db
      .prepare(
        "SELECT * FROM inputs WHERE session_id=? AND run_id=? AND state IN ('dispatching','delivered')"
      )
      .get(session, String(p.run_id)) as Row | undefined
    if (!input) throw new ChannelError('stale_revision')
    core.debuggerControl.revokeRunInTransaction(String(p.run_id))
    core.transition(
      input,
      core.session(session).provider !== 'fake' ? 'delivery_unknown' : 'interrupted'
    )
    if (core.session(session).provider === 'fake')
      core.resources.targets.settle(session, String(p.run_id))
    core.append(session, 'run.interrupted', installationActor, {
      run_id: p.run_id,
      outcome: 'unknown',
      reason: 'stopped_by_owner',
    })
    for (const prompt of core.pendingPrompts(session, String(p.run_id)))
      if (prompt.state === 'pending' && prompt.run_id === p.run_id)
        core.resolvePrompt(prompt, 'invalidated', 'deny', null)
    return { run_id: p.run_id, state: 'interrupted' }
  }
  throw new ChannelError('unsupported_method')
}
/** Inside the owner mutation transaction; independent of provider cleanup/outcomes. */
function recordOwnerStop(
  core: NodeCore,
  session_id: string,
  authority: AuthorityContext,
  interruptActive = true
) {
  const current = core.session(session_id)
  const stop_generation = (current.stop_generation ?? 0) + 1
  if (!Number.isSafeInteger(stop_generation)) throw new ChannelError('resource_busy')
  core.db
    .prepare(
      'INSERT INTO session_owner_stops VALUES(?,?,1) ON CONFLICT(session_id) DO UPDATE SET generation=excluded.generation,stopped=1'
    )
    .run(session_id, stop_generation)
  const actor = { kind: 'installation' as const, installation_id: authority.installation_id }
  core.append(session_id, 'session.owner_stop', actor, {
    session_id,
    stop_generation,
    owner_stopped: true,
    reason: 'stopped_by_owner',
  })
  for (const input of core.db
    .prepare(
      "SELECT * FROM inputs WHERE session_id=? AND state IN ('accepted','queued','dispatching','delivered')"
    )
    .all(session_id) as Row[]) {
    if (['accepted', 'queued'].includes(String(input.state))) core.transition(input, 'cancelled')
    else if (input.state === 'dispatching' && core.claude.live.handles(session_id))
      // May be awaiting a checkpoint or an acknowledgement. Never replay it
      // when a fresh owner message releases the fence before that await ends.
      core.transition(input, 'delivery_unknown')
    else if (interruptActive && !core.claude.live.handles(session_id)) {
      core.transition(input, current.provider === 'fake' ? 'interrupted' : 'delivery_unknown')
      core.debuggerControl.revokeRunInTransaction(String(input.run_id))
      if (current.provider === 'fake')
        core.resources.targets.settle(session_id, String(input.run_id))
    }
  }
  for (const prompt of core.pendingPrompts(session_id))
    if (prompt.state === 'pending') core.resolvePrompt(prompt, 'invalidated', 'deny', null)
  core.delegations.ownerStopped(session_id, stop_generation)
  core.obsidianTools.cancelRunInTransaction(session_id, authority.installation_id)
}
