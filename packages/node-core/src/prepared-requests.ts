import { createHash } from 'node:crypto'
import { ChannelError, type AuthorityContext } from '@abele/channel-protocol'
import type { NodeCore } from './index.js'
import { canonical } from './canonical.js'

/** Owner requests that prepare for a while and then admit a message. An owner's message lifts
 * a Stop, but a request must never lift one that was accepted after the request arrived. */
export class PreparedRequests {
  constructor(
    /** Read when a request arrives: a service may be created before its node is assigned. */
    private owner: { readonly core: NodeCore },
    private subject: string
  ) {}
  /** `work` asks `stopped` before its effects, and answers with `refusal` when it is true. */
  async run(
    actor: AuthorityContext,
    session_id: string,
    method: string,
    params: unknown,
    operation: string,
    work: (stopped: () => boolean) => Promise<unknown>
  ) {
    const request_hash = createHash('sha256').update(canonical({ method, params })).digest('hex')
    const known = this.arrived(actor.installation_id, operation, request_hash, session_id)
    return this.answer(await work(() => this.stops(session_id) !== known))
  }
  /** What the request knew of the owner's Stops when it first arrived. Sent again, also after a
   * failure or a restart, it is as old as the first time, so the record is never removed. */
  private arrived(principal: string, operation: string, request_hash: string, session_id: string) {
    const { core } = this.owner
    return core.transaction(() => {
      const first = core.db
        .prepare(
          'SELECT request_hash,stops FROM prepared_requests WHERE principal_id=? AND operation_id=?'
        )
        .get(principal, operation)
      if (first) {
        if (first.request_hash !== request_hash) throw new ChannelError('idempotency_mismatch')
        return String(first.stops)
      }
      const stops = this.stops(session_id)
      core.db
        .prepare('INSERT INTO prepared_requests VALUES(?,?,?,?)')
        .run(principal, operation, request_hash, stops)
      return stops
    })
  }
  /** Changes with every Stop of the chat and every cancellation, also one lifted since. */
  private stops(session_id: string) {
    return JSON.stringify([
      this.owner.core.session(session_id).stop_generation ?? 0,
      this.owner.core.delegations.lastCancellation(session_id),
    ])
  }
  /** Saved as the receipt of the operation, so that a repeat cannot start the work either. */
  refusal(session_id: string) {
    return { code: 'owner_restart_required', session_id }
  }
  /** The refusal is kept as a receipt but reported as an error: released clients do not know it
   * among the results of these requests. */
  answer(result: unknown) {
    const refusal = result as { code?: string } | null
    if (refusal?.code === 'owner_restart_required')
      throw new ChannelError(
        'owner_restart_required',
        `owner_restart_required: the chat was stopped while this ${this.subject} was being prepared.`,
        refusal as Record<string, unknown>
      )
    return result
  }
}
