import { randomUUID } from 'node:crypto'
import {
  validateParams,
  FakeStepSchema,
  FAKE_CAPABILITIES,
  InputStateSchema,
  PromptSchema,
  type ExpectedExecutionTarget,
  type FakeStep,
} from '@abele/node-protocol'
import { canonical, digest } from './canonical.js'
import type { NodeCore } from './index.js'

type Row = Record<string, string | number | null>
const nodeActor = { kind: 'node' } as const
export class FakeProvider {
  capabilities() {
    return FAKE_CAPABILITIES
  }
  validate(script: unknown): FakeStep[] {
    if (!Array.isArray(script)) throw new Error('invalid_script')
    return script.map((s) => FakeStepSchema.parse(s))
  }
}
/** Inside the tick's transaction: goes on with the session's oldest input as far as its script allows. */
export function runFakeInput(core: NodeCore, session_id: string, now: number) {
  const input = core.db
    .prepare(
      "SELECT * FROM inputs WHERE session_id=? AND state IN ('accepted','queued','dispatching','delivered') ORDER BY ordinal LIMIT 1"
    )
    .get(session_id) as Row
  InputStateSchema.parse(input.state)
  if (
    core.session(String(input.session_id)).provider !== 'fake' ||
    core.workspaceProvisioning(String(input.session_id))
  )
    return
  const body = validateParams('session.send', JSON.parse(String(input.body))) as {
    text: string
    script: FakeStep[]
    expected_target?: ExpectedExecutionTarget
  }
  if (input.state === 'queued' || input.state === 'accepted') {
    try {
      core.checkExecution(
        String(input.principal_id),
        String(input.session_id),
        body.expected_target
      )
    } catch {
      core.transition(input, 'cancelled')
      return
    }
    const binding = core.resources.targets.bound(String(input.session_id))
    if (binding && !core.resources.targets.canLease(binding, String(input.session_id))) return
    input.run_id = randomUUID()
    if (
      binding &&
      !core.resources.targets.lease(binding, String(input.session_id), String(input.run_id))
    )
      return
    core.db
      .prepare('UPDATE inputs SET run_id=? WHERE input_id=?')
      .run(String(input.run_id), String(input.input_id))
    core.transition(input, 'dispatching')
    core.append(String(input.session_id), 'run.started', nodeActor, {
      run_id: input.run_id,
      input_id: input.input_id,
    })
    // FakeProvider evidence is deterministic and has no external side effects.
    core.transition(input, 'delivered')
  }
  const actor = {
    kind: 'provider',
    provider: 'fake',
    session_id: String(input.session_id),
  } as const
  const script = core.provider.validate(body.script)
  let blocked = false,
    failed = false
  for (let step = Number(input.step); step < script.length; step++) {
    const action = script[step]!
    if (action.kind === 'hang') {
      blocked = true
      break
    }
    if (action.kind === 'fail') {
      failed = true
      break
    }
    if (action.kind === 'permission') {
      const action_digest = digest(canonical({ run: input.run_id, step, action }))
      const row = core.db
        .prepare(
          "SELECT body FROM prompts WHERE run_id=? AND json_extract(body,'$.action_digest')=? LIMIT 1"
        )
        .get(input.run_id!, action_digest)
      let prompt = row ? PromptSchema.parse(JSON.parse(String(row.body))) : undefined
      if (!prompt) {
        prompt = PromptSchema.parse({
          prompt_id: randomUUID(),
          session_id: input.session_id,
          run_id: input.run_id,
          revision: 1,
          action_digest,
          expires_at: core.delegations.isActive(String(input.session_id))
            ? Number.MAX_SAFE_INTEGER
            : now + action.ttl_ms,
          state: 'pending',
          choice: null,
          installation_id: null,
          delivered: false,
        })
        core.db
          .prepare('INSERT INTO prompts VALUES(?,?,?,?)')
          .run(prompt.prompt_id, prompt.session_id, prompt.run_id, JSON.stringify(prompt))
        core.append(prompt.session_id, 'prompt.opened', actor, prompt)
      }
      if (prompt.state === 'pending') {
        blocked = true
        break
      }
      prompt.delivered = true
      core.db
        .prepare('UPDATE prompts SET body=? WHERE prompt_id=?')
        .run(JSON.stringify(prompt), prompt.prompt_id)
      core.append(prompt.session_id, 'prompt.delivered', nodeActor, {
        prompt_id: prompt.prompt_id,
        run_id: prompt.run_id,
        choice: prompt.choice,
      })
      if (prompt.choice !== 'allow') {
        failed = true
        break
      }
    } else {
      const text = action.kind === 'echo' ? body.text : action.text
      if (Buffer.byteLength(text) > 8192) {
        const artifact_id = randomUUID()
        core.db
          .prepare('INSERT INTO artifacts VALUES(?,?,?)')
          .run(artifact_id, String(input.session_id), Buffer.from(text))
        core.append(String(input.session_id), 'content.delta', actor, {
          run_id: input.run_id,
          artifact_id,
          size: Buffer.byteLength(text),
        })
      } else
        core.append(String(input.session_id), 'content.delta', actor, {
          run_id: input.run_id,
          text,
        })
    }
    core.db
      .prepare('UPDATE inputs SET step=? WHERE input_id=?')
      .run(step + 1, String(input.input_id))
  }
  if (!blocked) {
    core.transition(input, failed ? 'failed' : 'completed')
    core.resources.targets.settle(String(input.session_id), String(input.run_id))
    core.append(String(input.session_id), failed ? 'run.failed' : 'run.completed', actor, {
      run_id: input.run_id,
    })
    const reply = core.db
      .prepare(
        "SELECT seq FROM events WHERE stream_id=? AND json_extract(body,'$.type')='content.delta' AND json_extract(body,'$.data.run_id')=? ORDER BY seq DESC LIMIT 1"
      )
      .get(String(input.session_id), String(input.run_id)) as { seq: number } | undefined
    core.append(String(input.session_id), 'input.reply', nodeActor, {
      input_id: String(input.input_id),
      run_id: String(input.run_id),
      turn_id: String(input.run_id),
      outcome: failed ? 'failed' : 'success',
      final_reply: reply ? { message_id: String(input.input_id), event_seqs: [reply.seq] } : null,
    })
  }
}
