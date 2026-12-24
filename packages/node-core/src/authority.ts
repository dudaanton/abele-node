import type { DatabaseSync } from 'node:sqlite'
import {
  localSelector,
  localBootstrapMac,
  type LocalChallenge,
  ChannelError,
  type AuthorityContext,
} from '@abele/channel-protocol'
import {
  DelegationGrantSchema,
  DelegationAuthoritySchema,
  type DelegationGrant,
} from '@abele/node-protocol'
import { digest } from './canonical.js'

type Row = Record<string, string | number | null>
/** All current local installations own all resources, but every boundary rechecks revocation. */
export class AuthorityService {
  private readonly invalidationListeners = new Set<() => void>()
  subscribeInvalidation(listener: () => void) {
    this.invalidationListeners.add(listener)
    return () => {
      this.invalidationListeners.delete(listener)
    }
  }
  constructor(private db: DatabaseSync) {}
  authenticate(token: string): AuthorityContext {
    if (!/^[a-f0-9]{64}$/.test(token)) throw new ChannelError('unauthorized')
    const row = this.db
      .prepare('SELECT installation_id FROM installations WHERE token_hash=? AND revoked=0')
      .get(digest(token)) as Row | undefined
    if (!row) throw new ChannelError('unauthorized')
    return { installation_id: String(row.installation_id), profile: 'local-token-v1' }
  }
  /** Hashes never leave this boundary; a selector is not accepted as authority. */
  async localChallenge(
    selector: string,
    challenge: Omit<LocalChallenge, 'installation_id' | 'mac' | 'signature'>
  ) {
    const rows = this.db
      .prepare('SELECT installation_id,token_hash FROM installations WHERE revoked=0')
      .all() as Row[]
    for (const row of rows) {
      const hash = String(row.token_hash)
      // Paired-only installations have a non-token sentinel in this column.
      if (!/^[a-f0-9]{64}$/.test(hash)) continue
      if ((await localSelector(hash)) !== selector) continue
      const c: LocalChallenge = {
        ...challenge,
        installation_id: String(row.installation_id),
        signature: '',
        mac: '',
      }
      return {
        challenge: c,
        mac: async (signed: LocalChallenge) => {
          this.check({ installation_id: c.installation_id, profile: 'local-token-v1' }, 'admit')
          return localBootstrapMac(hash, signed)
        },
      }
    }
    throw new ChannelError('unauthorized')
  }
  /** Resolve an installation's current controller authority, retaining the exact paired key. */
  forInstallation(installation_id: string): AuthorityContext {
    const paired = this.db
      .prepare('SELECT public_key FROM paired_devices WHERE installation_id=?')
      .get(installation_id) as Row | undefined
    const actor: AuthorityContext = paired
      ? { installation_id, profile: 'paired-wss-v1', device_key: String(paired.public_key) }
      : { installation_id, profile: 'local-token-v1' }
    this.check(actor, 'retain_authority')
    return actor
  }
  snapshot(actor: AuthorityContext) {
    const explicit = actor.profile ? actor : this.forInstallation(actor.installation_id)
    this.check(explicit, 'retain_authority')
    return DelegationAuthoritySchema.parse(explicit)
  }
  /** Inside device revocation: a later claim of the same key cannot revive
   * grants OR exact approvals that the revoked registration authored. */
  invalidatePairedGrants(installation_id?: string) {
    this.db
      .prepare(
        `UPDATE delegation_grants SET body=json_set(body,'$.revoked',json('true'))
      WHERE (json_extract(body,'$.owner_authority.profile')='paired-wss-v1' AND (? IS NULL OR json_extract(body,'$.approved_by')=?))
         OR (json_extract(body,'$.controller_authority.profile')='paired-wss-v1' AND (? IS NULL OR json_extract(body,'$.installation_id')=?))`
      )
      .run(
        installation_id ?? null,
        installation_id ?? null,
        installation_id ?? null,
        installation_id ?? null
      )
    this.db
      .prepare(
        `UPDATE debug_grants SET body=json_set(body,'$.revoked',json('true'))
      WHERE (json_extract(body,'$.owner_authority.profile')='paired-wss-v1' AND (? IS NULL OR json_extract(body,'$.owner_authority.installation_id')=?))
         OR (json_extract(body,'$.controller_authority.profile')='paired-wss-v1' AND (? IS NULL OR json_extract(body,'$.controller_authority.installation_id')=?))`
      )
      .run(
        installation_id ?? null,
        installation_id ?? null,
        installation_id ?? null,
        installation_id ?? null
      )
    this.db
      .prepare(
        `UPDATE debug_operations SET body=json_set(body,'$.approval_revoked',json('true'))
        WHERE json_extract(body,'$.receipt.outcome')='pending'
          AND json_extract(body,'$.approval_authority.profile')='paired-wss-v1'
          AND (? IS NULL OR json_extract(body,'$.approval_authority.installation_id')=?)`
      )
      .run(installation_id ?? null, installation_id ?? null)
    // Revocation may be inside an outer transaction. Publish only after that
    // synchronous commit boundary, never from an intermediate authority row.
    queueMicrotask(() => {
      for (const listener of this.invalidationListeners) listener()
    })
  }
  checkGrant(grant: DelegationGrant) {
    const retained = (id: string, saved?: AuthorityContext) => {
      if (saved) {
        if (saved.installation_id !== id) throw new ChannelError('unauthorized')
        this.check(saved, 'delegation_authority')
      } else {
        // Legacy grants never recorded a paired key. Do not guess which device approved them,
        // or revive an old approval after re-enrollment; require a new explicit approval.
        if (this.db.prepare('SELECT 1 FROM paired_devices WHERE installation_id=?').get(id))
          throw new ChannelError('unauthorized')
        this.check({ installation_id: id, profile: 'local-token-v1' }, 'delegation_authority')
      }
    }
    if (grant.revoked) throw new ChannelError('unauthorized')
    retained(grant.approved_by, grant.owner_authority)
    retained(grant.installation_id, grant.controller_authority)
  }
  check(actor: AuthorityContext, _action: string, _resource?: string): void {
    if (
      !this.db
        .prepare('SELECT 1 FROM installations WHERE installation_id=? AND revoked=0')
        .get(actor.installation_id)
    )
      throw new ChannelError('unauthorized')
    if (_resource) {
      const mailbox = this.db
        .prepare('SELECT principal_id,grant_id FROM delegations WHERE mailbox_stream_id=?')
        .get(_resource) as Row | undefined
      if (mailbox) {
        const grant = this.db
          .prepare('SELECT body FROM delegation_grants WHERE grant_id=?')
          .get(String(mailbox.grant_id)) as Row
        const body = DelegationGrantSchema.parse(JSON.parse(String(grant.body)))
        if (
          mailbox.principal_id !== actor.installation_id ||
          body.revoked ||
          !body.actions.includes('read')
        )
          throw new ChannelError('unauthorized')
        this.checkGrant(body)
      }
    }
    if (
      actor.profile === 'paired-wss-v1' &&
      (!actor.device_key ||
        !this.db
          .prepare(
            "SELECT 1 FROM paired_devices WHERE installation_id=? AND public_key=? AND state='confirmed'"
          )
          .get(actor.installation_id, actor.device_key))
    )
      throw new ChannelError('unauthorized')
  }
}
