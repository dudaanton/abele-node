import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { ChannelError, type AuthorityContext } from '@abele/channel-protocol'
import {
  recordProcess,
  recordedProcess,
  unchanged,
  type RecordedProcess,
} from '@abele/provider-claude'
import type { ProcessProbe } from '@abele/provider-contract'
import type { RepositoryRevision } from '@abele/node-protocol'
import { canonical } from './canonical.js'
import { stableStamp } from './filesystem-identity.js'
import { targetFingerprint } from './repository-identity.js'
import type { Observation } from './repository-revisions.js'
import {
  hash,
  headCommit,
  metadata,
  parseWorktrees,
  pathIdentity,
  type Target,
} from './repository-worktree.js'
import type { ResourceServices } from './resources.js'

interface DeletionIntent {
  target: Target
  project_fingerprint: string
  common_stamp: string
  phase: 'prepared' | 'armed' | 'settled'
  process: RecordedProcess | null
}
interface DeletionRow {
  principal_id: string
  operation_id: string
  request_hash: string
  body: string | null
}
interface DeletionResult {
  worktree_id: string
  state: 'deleted' | 'not_applied' | 'outcome_unknown'
  reconciliation: 'applied_as_observed' | 'not_applied' | 'unresolved'
  observed_at: string
  reason: string
  reservation_retained: boolean
}
type DeletionReceipt = DeletionResult | { worktree_id: string; state: 'deleted' }
/** What deleting a worktree needs from the service that owns targets, observations and jobs. */
export interface DeletionHost {
  readonly deletionProbe: ProcessProbe
  readonly deleteFault?: () => void
  readonly observations: ReadonlyMap<string, Observation>
  get(id: string): Target
  validate(target: Target): Promise<Target>
  /** The current registration of a project; throws when its folder was replaced. */
  registration(project_id: string): string
  checkPublication(actor: AuthorityContext, p: Record<string, unknown>): void
  observation(
    actor: AuthorityContext,
    target: Target,
    revision: RepositoryRevision
  ): Promise<Observation>
  editIn<T>(worktree: unknown, slot: boolean, work: () => Promise<T>): Promise<T>
  /** Ends every watch of a worktree that is gone. */
  retire(worktree_id: string): void
}
export function registrationIdentity(record: { registered_path: string }) {
  return hash(JSON.stringify([record.registered_path, pathIdentity(record.registered_path)]))
}

/**
 * Deletes external worktrees. A durable intent and a reservation of the target fence the effect:
 * they go only when the target was seen deleted or untouched, by this node or by the next one.
 */
export class RepositoryDeletions {
  constructor(
    private r: ResourceServices,
    private host: DeletionHost
  ) {}
  async deletionRegistration(target: Target) {
    const project = this.r.projects.get(target.project_id)
    const matches = parseWorktrees(
      await this.r.git.run(project.root_path, { kind: 'worktrees' })
    ).filter((record) => record.path === target.path && !record.bare)
    if (matches.length !== 1) throw new ChannelError('stale_revision')
    return matches[0]!
  }
  private deletionSettled(intent: DeletionIntent | undefined): boolean {
    if (intent?.phase === 'prepared' || intent?.phase === 'settled') return true
    if (intent?.process) {
      const p = recordedProcess(intent.process),
        actual = this.host.deletionProbe.identity(p.pid)
      if (actual && !unchanged(p, actual)) throw new Error('process_identity_changed')
      return !actual && this.host.deletionProbe.groupMembers(p).length === 0
    }
    // Legacy intents predate the gated process evidence. The old daemon cannot
    // launch another effect after ownership recovery; conservatively require no
    // removal command in a successful system inventory before observing its result.
    const inventory = spawnSync('/bin/ps', ['-axo', 'args='], {
      encoding: 'utf8',
      timeout: 2000,
      maxBuffer: 1024 * 1024,
    })
    if (inventory.error || inventory.signal || inventory.status !== 0 || !inventory.stdout.trim())
      throw new Error('process_inventory_unavailable')
    return !inventory.stdout.split('\n').some((line) => /\bworktree\s+remove\b/.test(line))
  }
  private async reconcileDeletion(
    row: DeletionRow,
    legacySuccess = false
  ): Promise<DeletionReceipt> {
    const core = this.r.core
    const reservation = core.db
      .prepare(
        'SELECT * FROM execution_target_reservations WHERE principal_id=? AND operation_id=?'
      )
      .get(row.principal_id, row.operation_id) as
      { worktree_id: string; project_id: string; path: string } | undefined
    let intent: DeletionIntent | undefined, target: Target | undefined
    let reason = 'target_unconfirmed',
      state: DeletionResult['state'] = 'outcome_unknown'
    try {
      intent = row.body ? (JSON.parse(row.body) as DeletionIntent) : undefined
      target = intent?.target ?? (reservation ? this.host.get(reservation.worktree_id) : undefined)
      if (
        !target ||
        target.kind !== 'external' ||
        (reservation &&
          (target.project_id !== reservation.project_id || target.path !== reservation.path))
      )
        throw new Error('target_unconfirmed')
      reason = 'git_process_unconfirmed'
      if (!this.deletionSettled(intent)) reason = 'git_process_live'
      else {
        reason = 'target_unconfirmed'
        const project = this.r.projects.get(target.project_id),
          registration = this.host.registration(project.project_id)
        if (
          intent &&
          (registration !== intent.project_fingerprint ||
            stableStamp(project.git_common_dir!) !== intent.common_stamp)
        )
          throw new Error('target_unconfirmed')
        await this.r.projects.available(project)
        const records = parseWorktrees(
          await this.r.git.run(project.root_path, { kind: 'worktrees' })
        )
        const listed = records.find((w) => w.path === target!.path)
        let present = true
        try {
          lstatSync(target.path)
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
          present = false
        }
        if (!listed && !present) state = 'deleted'
        else if (
          listed &&
          !listed.bare &&
          present &&
          targetFingerprint(target.path) === target.fingerprint
        ) {
          // Recovery is an owner/state inspection, not a browsing/edit grant. Do
          // not let revoked external-read epochs prevent releasing a settled fence.
          if (
            realpathSync(target.path) !== target.path ||
            lstatSync(target.path).isSymbolicLink() ||
            realpathSync(await this.r.git.text(target.path, { kind: 'root' })) !== target.path ||
            realpathSync(await this.r.git.text(target.path, { kind: 'common' })) !==
              project.git_common_dir
          )
            throw new Error('target_unconfirmed')
          state = 'not_applied'
        }
        if (state !== 'outcome_unknown') reason = 'observed'
      }
    } catch {
      /* Missing identity, failed probes or incomplete Git state retain the fence. */
    }
    const result: DeletionResult = {
      worktree_id: target?.worktree_id ?? reservation?.worktree_id ?? 'unknown',
      state,
      reconciliation:
        state === 'deleted'
          ? 'applied_as_observed'
          : state === 'not_applied'
            ? 'not_applied'
            : 'unresolved',
      observed_at: new Date().toISOString(),
      reason,
      reservation_retained: false,
    }
    return core.transaction(() => {
      const previous = core.storedOperationReceipt(
        row.principal_id,
        row.operation_id,
        row.request_hash
      )
      if (previous && (previous.result as { state?: string }).state !== 'outcome_unknown')
        return previous.result as DeletionReceipt
      result.reservation_retained =
        state === 'outcome_unknown' &&
        !!core.db
          .prepare(
            'SELECT 1 FROM execution_target_reservations WHERE principal_id=? AND operation_id=?'
          )
          .get(row.principal_id, row.operation_id)
      core.db
        .prepare(
          'INSERT INTO repository_deletion_outcomes VALUES(?,?,?) ON CONFLICT(principal_id,operation_id) DO UPDATE SET body=excluded.body'
        )
        .run(row.principal_id, row.operation_id, JSON.stringify(result))
      if (state === 'outcome_unknown') return result
      // This is an observed terminal outcome, not an execution/replay of removal.
      // Normal successful calls retain the established response/receipt shape.
      const receipt: DeletionReceipt =
        legacySuccess && state === 'deleted'
          ? { worktree_id: result.worktree_id, state: 'deleted' }
          : result
      core.db
        .prepare(
          'INSERT INTO operations VALUES(?,?,?,?) ON CONFLICT(principal_id,operation_id) DO UPDATE SET receipt=excluded.receipt'
        )
        .run(row.principal_id, row.operation_id, row.request_hash, JSON.stringify(receipt))
      if (state === 'deleted') {
        core.db
          .prepare('UPDATE repository_targets SET active=0 WHERE worktree_id=?')
          .run(result.worktree_id)
        core.db
          .prepare('DELETE FROM repository_edit_permissions WHERE worktree_id=?')
          .run(result.worktree_id)
        this.host.retire(result.worktree_id)
        core.append(
          'catalog',
          'project.worktree.deleted',
          { kind: 'node' },
          { project_id: target!.project_id, worktree_id: result.worktree_id }
        )
      }
      core.db
        .prepare('DELETE FROM repository_deletions WHERE principal_id=? AND operation_id=?')
        .run(row.principal_id, row.operation_id)
      core.db
        .prepare(
          'DELETE FROM execution_target_reservations WHERE principal_id=? AND operation_id=?'
        )
        .run(row.principal_id, row.operation_id)
      core.append('catalog', 'project.worktree.deletion.reconciled', { kind: 'node' }, result)
      return receipt
    })
  }
  /** Startup and protected owner CLI inspection. Never starts or repeats a removal. */
  async recoverDeletions(operation?: string, installation?: string) {
    const rows = this.r.core.db
      .prepare(
        'SELECT * FROM repository_deletions WHERE (? IS NULL OR operation_id=?) AND (? IS NULL OR principal_id=?)'
      )
      .all(
        operation ?? null,
        operation ?? null,
        installation ?? null,
        installation ?? null
      ) as unknown as DeletionRow[]
    for (const row of rows) {
      const reservation = this.r.core.db
        .prepare(
          'SELECT project_id FROM execution_target_reservations WHERE principal_id=? AND operation_id=?'
        )
        .get(row.principal_id, row.operation_id) as { project_id: string } | undefined
      let key = row.principal_id + ':' + row.operation_id
      try {
        key =
          this.r.projects.get(
            reservation?.project_id ?? (JSON.parse(row.body!) as DeletionIntent).target.project_id
          ).git_common_dir ?? key
      } catch {
        /* preserve incomplete evidence */
      }
      await this.r.git.serialize(key, async () => {
        const current = this.r.core.db
          .prepare('SELECT * FROM repository_deletions WHERE principal_id=? AND operation_id=?')
          .get(row.principal_id, row.operation_id) as DeletionRow | undefined
        if (current) await this.r.git.bounded(15000, () => this.reconcileDeletion(current))
      })
    }
    return (
      this.r.core.db
        .prepare(
          'SELECT * FROM repository_deletion_outcomes WHERE (? IS NULL OR operation_id=?) AND (? IS NULL OR principal_id=?) ORDER BY rowid'
        )
        .all(operation ?? null, operation ?? null, installation ?? null, installation ?? null) as {
        principal_id: string
        operation_id: string
        body: string
      }[]
    ).map((row) => ({
      installation_id: row.principal_id,
      operation_id: row.operation_id,
      ...(JSON.parse(row.body) as DeletionResult),
    }))
  }
  deleteWorktree(actor: AuthorityContext, p: Record<string, unknown>, operation?: string) {
    // It may wait for a checkout and then run for minutes, so it never takes one of the slots
    // that reads of every repository share.
    return this.host.editIn(p.worktree_id, false, async () => {
      const method = 'repository.v1.worktree.delete',
        core = this.r.core
      const previous = core.operationReceipt(actor, method, p, operation)
      if (
        previous &&
        ((previous.result as { state?: string }).state !== 'outcome_unknown' ||
          !core.db
            .prepare('SELECT 1 FROM repository_deletions WHERE principal_id=? AND operation_id=?')
            .get(actor.installation_id, operation!))
      )
        return previous.result
      const request_hash = hash(canonical({ method, params: p }))
      const target = this.host.get(String(p.worktree_id))
      if (target.kind !== 'external') throw new ChannelError('unmanaged_workspace')
      const project = this.r.projects.get(target.project_id)
      return this.r.git.serialize(project.git_common_dir!, async () => {
        const previous = core.operationReceipt(actor, method, p, operation)
        // An in-flight effect owns this same common-directory lock. Only a surviving
        // intent after it releases the lock is uncertain; concurrent retries wait for its receipt.
        const pending = core.db
          .prepare('SELECT * FROM repository_deletions WHERE principal_id=? AND operation_id=?')
          .get(actor.installation_id, operation!) as DeletionRow | undefined
        if (
          previous &&
          ((previous.result as { state?: string }).state !== 'outcome_unknown' || !pending)
        )
          return previous.result
        if (pending) {
          if (pending.request_hash !== request_hash) throw new ChannelError('idempotency_mismatch')
          return this.reconcileDeletion(pending)
        }
        this.host.checkPublication(actor, p)
        await this.r.releaseWorktree(actor, target.path)
        const releaseReservation = this.r.targets.reserveDeletion(
          actor,
          target.project_id,
          target.path,
          target.worktree_id,
          operation!
        )
        try {
          await this.host.validate(target)
          const observed = this.host.observations.get(String(p.expected_observation_id))
          if (
            !observed ||
            observed.owner !== actor.installation_id ||
            observed.target !== target.worktree_id ||
            observed.revision.head !== p.expected_head
          )
            throw new ChannelError('stale_revision')
          await this.host.observation(actor, target, observed.revision)
          const records = parseWorktrees(
            await this.r.git.run(project.root_path, { kind: 'worktrees' })
          )
          const record = records.find((w) => w.path === target.path)
          if (!record || record.bare || record.prunable)
            throw new ChannelError('unmanaged_workspace')
          if (registrationIdentity(record) !== observed.registration)
            throw new ChannelError('stale_revision')
          if (record.locked)
            throw new ChannelError('resource_busy', 'resource_busy: Git worktree lock', {
              holder: 'git_lock',
              reason: 'git_worktree_locked',
              holders: [{ worktree_id: target.worktree_id, path: target.path }],
            })
          this.r.assertPathIdle(target.path)
          if (target.workspace_id && this.r.workspaces.leased(target.workspace_id))
            throw this.r.workspaces.busy(
              this.r.workspaces.get(target.workspace_id),
              'workspace_leased'
            )
          const gitDir = await this.r.git.text(target.path, { kind: 'directory' })
          const gitDirIdentity = pathIdentity(gitDir)
          const backlink = join(gitDir, 'gitdir')
          const registeredIdentity = registrationIdentity(record)
          const checkPaths = () => {
            try {
              if (
                registrationIdentity(record) !== registeredIdentity ||
                realpathSync(gitDir) !== gitDir ||
                pathIdentity(gitDir) !== gitDirIdentity ||
                realpathSync(target.path) !== target.path ||
                targetFingerprint(target.path) !== target.fingerprint
              )
                throw new Error()
            } catch {
              throw new ChannelError('stale_revision')
            }
          }
          const checkBacklink = (path: string) => {
            checkPaths()
            try {
              if (
                !lstatSync(backlink).isFile() ||
                realpathSync(backlink) !== backlink ||
                readFileSync(backlink, 'utf8') !== join(path, '.git') + '\n'
              )
                throw new Error()
            } catch {
              throw new ChannelError('stale_revision')
            }
          }
          // Git remove can use its backlink rather than the canonical argv path.
          // Repair metadata first; never let destructive Git follow the logical alias.
          if (record.registered_path !== target.path) {
            await this.r.git.run(
              project.root_path,
              { kind: 'worktree.repair', path: target.path },
              () => {
                checkBacklink(record.registered_path)
                core.authority.check(actor, 'mutate', target.worktree_id)
                this.r.targets.checkDeletionReservation(actor, target.path, operation!)
              }
            )
            checkPaths()
            const repaired = await this.deletionRegistration(target)
            if (repaired.registered_path !== target.path) throw new ChannelError('stale_revision')
            await this.host.validate(target)
          }
          const checkRegistration = () => {
            checkBacklink(target.path)
          }
          checkRegistration()
          const effectFingerprint = async () =>
            hash(
              JSON.stringify([
                registrationIdentity(record),
                pathIdentity(target.path),
                pathIdentity(gitDir),
                readFileSync(backlink, 'utf8'),
                await this.r.nodePath.snapshot(target.path),
                await this.r.nodePath.snapshot(join(project.git_common_dir!, 'refs')),
                ...[
                  join(target.path, '.git'),
                  join(gitDir, 'HEAD'),
                  join(gitDir, 'locked'),
                  join(gitDir, 'gitdir'),
                  join(project.git_common_dir!, 'packed-refs'),
                ].map((path) => {
                  try {
                    return metadata(path)
                  } catch {
                    return null
                  }
                }),
              ])
            )
          const inspected = await effectFingerprint()
          if ((await headCommit(this.r.git, target)) !== p.expected_head)
            throw new ChannelError('stale_revision')
          if (
            (await this.r.git.run(target.path, { kind: 'status' })).length ||
            (await this.r.git.run(target.path, { kind: 'untracked' })).length
          )
            throw new ChannelError('workspace_dirty')
          if ((await effectFingerprint()) !== inspected) throw new ChannelError('stale_revision')
          core.authority.check(actor, 'mutate', target.worktree_id)
          this.host.checkPublication(actor, p)
          const intent: DeletionIntent = {
            target,
            project_fingerprint: this.host.registration(project.project_id),
            common_stamp: stableStamp(project.git_common_dir!),
            phase: 'prepared',
            process: null,
          }
          const saveIntent = () =>
            core.transaction(() =>
              core.db
                .prepare(
                  'UPDATE repository_deletions SET body=? WHERE principal_id=? AND operation_id=?'
                )
                .run(JSON.stringify(intent), actor.installation_id, operation!)
            )
          const reserved = core.reserveOperation(actor, method, p, operation!, () => {
            core.db
              .prepare(
                'INSERT INTO repository_deletions(principal_id,operation_id,request_hash,body) VALUES(?,?,?,?)'
              )
              .run(actor.installation_id, operation!, request_hash, JSON.stringify(intent))
          })
          if (reserved) return reserved.result
          let refusedBeforeEffect = false
          try {
            await this.r.git.run(
              project.root_path,
              { kind: 'worktree.remove', path: target.path },
              async () => {
                try {
                  checkRegistration()
                  if ((await effectFingerprint()) !== inspected)
                    throw new ChannelError('stale_revision')
                  // Last, with nothing awaited after them: these may change while the files are read.
                  checkRegistration()
                  core.authority.check(actor, 'mutate', target.worktree_id)
                  this.host.checkPublication(actor, p)
                  this.r.targets.checkDeletionReservation(actor, target.path, operation!)
                } catch (error) {
                  refusedBeforeEffect = true
                  throw error
                }
              },
              undefined,
              {
                started: (evidence) => {
                  intent.phase = 'armed'
                  intent.process = recordProcess(evidence)
                  saveIntent()
                },
                settled: () => {
                  intent.phase = 'settled'
                  saveIntent()
                },
              }
            )
          } catch (e) {
            // The IPC gate never sent "start". A settled refusal, whatever its reason, is not an
            // uncertain deletion and must not leave the target permanently fenced.
            if (
              refusedBeforeEffect &&
              !(e instanceof ChannelError && e.code === 'git_process_unconfirmed')
            ) {
              core.db
                .prepare('DELETE FROM repository_deletions WHERE principal_id=? AND operation_id=?')
                .run(actor.installation_id, operation!)
              throw e
            }
            if (
              !(e instanceof ChannelError) ||
              ![
                'git_process_unconfirmed',
                'git_timeout',
                'git_interrupted',
                'git_failed',
                'repository_unavailable',
                'output_limit',
              ].includes(e.code)
            )
              throw e
            const row = core.db
              .prepare('SELECT * FROM repository_deletions WHERE principal_id=? AND operation_id=?')
              .get(actor.installation_id, operation!) as unknown as DeletionRow
            // Git may have run for minutes before it failed: this inspection, too, gets a budget
            // of its own, or the worktree would stay fenced for no reason.
            return await this.r.git.detached(15000, () => this.reconcileDeletion(row))
          }
          this.host.deleteFault?.()
          const row = core.db
            .prepare('SELECT * FROM repository_deletions WHERE principal_id=? AND operation_id=?')
            .get(actor.installation_id, operation!) as unknown as DeletionRow
          // Deleting a large worktree may outlast this request's budget; reading that it is gone
          // gets one of its own.
          return await this.r.git.detached(15000, () => this.reconcileDeletion(row, true))
        } finally {
          // Settlement of Git is only process evidence. A surviving durable
          // intent must remain fenced until target inspection commits a terminal
          // observation. Preflight failures without an intent can release safely.
          if (
            !core.db
              .prepare('SELECT 1 FROM repository_deletions WHERE principal_id=? AND operation_id=?')
              .get(actor.installation_id, operation!)
          )
            releaseReservation()
        }
      })
    })
  }
}
