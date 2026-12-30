import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { debuglog } from 'node:util'
import { ChannelError, type AuthorityContext } from '@abele/channel-protocol'
import type { ChangeBaseline, ChangeStreams, TrackedFileChange } from './repository-changes.js'
import { checkedPath, type Target } from './repository-worktree.js'
import type { ResourceServices } from './resources.js'
import type { WatchHandle } from './watch-service.js'
import { pathMetadata, type WorktreeMonitor } from './worktree-monitor.js'

const watchDebug = debuglog('abele-repository-watch')

interface Subscription {
  explicitRenewal: boolean
  owner: AuthorityContext
  target: Target
  fingerprint: string
  /** What a reader sees: announced only when this moves, never on a hint alone. */
  visible: string
  expires: number
  watchers: WatchHandle[]
  timer?: NodeJS.Timeout
  pending?: NodeJS.Timeout
  burstStarted?: number
  checking: boolean
  dirty?: 'filesystem' | 'reconciliation' | 'overflow'
  /** A change-stream watcher: gets numbered batches instead of invalidations. */
  changes: boolean
  monitor?: WorktreeMonitor
  detach?: () => void
  run?: (reason: 'filesystem' | 'reconciliation' | 'overflow') => void
  schedule?: () => void
}
/** What a watch needs from the service that observes worktrees and shares out the jobs. */
export interface WatchHost {
  stopped(): boolean
  validate(target: Target): Promise<Target>
  checkRead(target: Target): void
  checkPublication(actor: AuthorityContext, p: Record<string, unknown>): void
  config(project_id: string): { external_read: number }
  monitor(target: Target): Promise<WorktreeMonitor>
  watchFingerprint(target: Target, changes: boolean): Promise<{ cheap: string; refs: string[] }>
  watchVisible(target: Target, watched: { cheap: string; refs: string[] }): Promise<string>
  watchNeedsReconcile(target: Target): boolean
  changeBaseline(target: Target): Promise<ChangeBaseline>
  trackedFileChanges(
    target: Target,
    baseline: ChangeBaseline
  ): Promise<TrackedFileChange[] | undefined>
  /** The working files last read from a worktree, checked ahead of a whole scan. */
  recentlyRead(worktree_id: string): ReadonlySet<string>
  /** Takes one of the shared jobs for a check nobody waits for; false when none may be taken. */
  startBackground(): boolean
  endBackground(): void
}

/**
 * Leases of clients that watch a worktree: native hints and a periodic check lead to one
 * reconciliation at a time, which publishes an invalidation or the next numbered change batch.
 */
export class RepositoryWatches {
  readonly subscriptions = new Map<string, Subscription>()
  readonly reconciliations = new Set<Promise<void>>()
  private explicitRenewalInstallations = new Set<string>()
  constructor(
    private r: ResourceServices,
    private changes: ChangeStreams,
    private host: WatchHost
  ) {}
  unwatch(id: string) {
    const s = this.subscriptions.get(id)
    if (!s) return
    if (s.timer) clearInterval(s.timer)
    if (s.pending) clearTimeout(s.pending)
    if (
      ![...this.subscriptions].some(([key, other]) => key !== id && other.watchers === s.watchers)
    )
      for (const w of s.watchers) w.close()
    s.detach?.()
    this.subscriptions.delete(id)
    if (
      s.changes &&
      ![...this.subscriptions.values()].some(
        (other) => other.changes && other.target.worktree_id === s.target.worktree_id
      )
    )
      this.changes.idle(s.target.worktree_id)
  }
  async subscribe(
    actor: AuthorityContext,
    target: Target,
    cursor?: { stream_id: string; revision: number } | null,
    subscriptionId?: string,
    explicitRenewal = false
  ) {
    const changes = cursor !== undefined
    for (const [key, s] of this.subscriptions) if (s.expires < Date.now()) this.unwatch(key)
    const prior = subscriptionId === undefined ? undefined : this.subscriptions.get(subscriptionId)
    if (
      subscriptionId !== undefined &&
      (!prior ||
        prior.owner.installation_id !== actor.installation_id ||
        prior.target.worktree_id !== target.worktree_id)
    )
      throw new ChannelError('unauthorized')
    if (explicitRenewal || subscriptionId !== undefined) {
      this.explicitRenewalInstallations.add(actor.installation_id)
      if (prior) prior.explicitRenewal = true
    }
    const legacy = !this.explicitRenewalInstallations.has(actor.installation_id)
    const renewed = (other: Subscription) =>
      other === prior ||
      (legacy &&
        !this.explicitRenewalInstallations.has(actor.installation_id) &&
        !other.explicitRenewal &&
        other.owner.installation_id === actor.installation_id &&
        other.target.worktree_id === target.worktree_id)
    // The lease being renewed keeps publishing until this one takes over: dropped now, a batch
    // made while the new one is observed would reach nobody and force the client to reread.
    if ([...this.subscriptions.values()].filter((other) => !renewed(other)).length >= 16)
      throw new ChannelError('resource_busy')
    let stream: { stream_id: string; revision: number } | undefined, id: string, s: Subscription
    let captured = false
    try {
      const watched = await this.host.watchFingerprint(target, changes)
      id = randomUUID()
      s = {
        explicitRenewal: !legacy,
        owner: actor,
        target,
        fingerprint: watched.cheap,
        visible: changes ? '' : await this.host.watchVisible(target, watched),
        expires: Date.now() + 60000,
        watchers: [],
        checking: false,
        changes,
      }
      stream = changes
        ? await this.changes.open(target.worktree_id, async () => {
            const baseline = await this.host.changeBaseline(target)
            captured = true
            return baseline
          })
        : undefined
      // Initial fingerprinting yields to token revocation, opt-out and shutdown.
      // Recheck before allocating timers/handles, not just when publishing the first hint.
      if (this.host.stopped()) throw new ChannelError('resource_busy')
      if (
        prior &&
        (prior.expires < Date.now() || this.subscriptions.get(subscriptionId!) !== prior)
      )
        throw new ChannelError('unauthorized')
      this.host.checkRead(target)
      this.host.checkPublication(actor, { worktree_id: target.worktree_id })
    } catch (error) {
      // A failed renewal ends the lease it was renewing, as it always has.
      for (const [key, current] of this.subscriptions) if (renewed(current)) this.unwatch(key)
      throw error
    }
    if ([...this.subscriptions.values()].filter((other) => !renewed(other)).length >= 16)
      throw new ChannelError('resource_busy')
    // Transfer native handles before retiring the old lease. Repeatedly stopping and
    // starting FSEvents for the same paths is expensive, even with shared reconciliation.
    if (changes) {
      const existing = [...this.subscriptions.values()].find(
        (other) => other.changes && other.target.worktree_id === target.worktree_id
      )
      if (existing) s.watchers = existing.watchers
    }
    const interrupted = prior && (prior.checking || prior.pending || prior.dirty)
    s.explicitRenewal = this.explicitRenewalInstallations.has(actor.installation_id)
    this.subscriptions.set(id, s)
    for (const [key, current] of this.subscriptions)
      if (key !== id && renewed(current)) this.unwatch(key)
    // Decided as the subscription takes over, so no batch falls between the answer and it.
    const follows = changes
      ? this.changes.follow(target.worktree_id, actor.installation_id, cursor ?? null)
      : false
    const position = changes ? this.changes.position(target.worktree_id) : undefined
    if (changes) this.changes.watched(target.worktree_id)
    const notify = (reason: 'filesystem' | 'reconciliation' | 'reconnect' | 'overflow') => {
      this.r.core.authority.check(actor, 'publish', target.worktree_id)
      this.host.config(target.project_id)
      if (target.kind === 'external' && !this.host.config(target.project_id).external_read)
        throw new ChannelError('unauthorized')
      this.r.core.append(
        'catalog',
        'repository.invalidated',
        { kind: 'installation', installation_id: actor.installation_id },
        {
          project_id: target.project_id,
          worktree_id: target.worktree_id,
          reason,
          generation: randomUUID(),
        }
      )
    }
    const publish = async (reason: 'change' | 'overflow' | 'unavailable') => {
      const batch = await this.changes.advance(
        target.worktree_id,
        () => this.host.changeBaseline(target),
        reason,
        reason === 'change'
          ? (baseline) => this.host.trackedFileChanges(target, baseline)
          : undefined
      )
      deliver(batch, reason)
    }
    const deliver = (batch: Awaited<ReturnType<ChangeStreams['advance']>>, reason: string) => {
      if (!batch) return
      watchDebug(
        'batch worktree=%s revision=%d reason=%s',
        target.worktree_id,
        batch.revision,
        reason
      )
      const sent = new Set<string>()
      // One revision, sent to every change watcher of this worktree.
      for (const [key, other] of this.subscriptions) {
        if (!other.changes || other.target.worktree_id !== target.worktree_id) continue
        try {
          this.r.core.authority.check(other.owner, 'publish', target.worktree_id)
          if (target.kind === 'external' && !this.host.config(target.project_id).external_read)
            throw new ChannelError('unauthorized')
          if (sent.has(other.owner.installation_id)) continue
          this.r.core.append(
            'catalog',
            'repository.changed',
            { kind: 'installation', installation_id: other.owner.installation_id },
            {
              project_id: target.project_id,
              worktree_id: target.worktree_id,
              stream_id: batch.stream_id,
              revision: batch.revision,
              ...batch.body,
            }
          )
          this.changes.sent(target.worktree_id, other.owner.installation_id, batch.revision)
          watchDebug(
            'sent worktree=%s revision=%d installation=%s',
            target.worktree_id,
            batch.revision,
            other.owner.installation_id
          )
          sent.add(other.owner.installation_id)
        } catch {
          this.unwatch(key)
        }
      }
    }
    const attach = async () => {
      const monitor = await this.host.monitor(target)
      if (s.monitor === monitor || !this.subscriptions.has(id)) return
      s.detach?.()
      s.monitor = monitor
      s.detach = monitor.listen((overflow) => (overflow ? run('overflow') : schedule()))
    }
    const reconcile = async (reason: 'filesystem' | 'reconciliation' | 'overflow') => {
      const started = performance.now()
      if (this.host.stopped() || !this.subscriptions.has(id)) return
      if (s.expires < Date.now()) {
        this.unwatch(id)
        return
      }
      // Whoever still waits while a slot is free waits for its repository, not for this check.
      if (s.checking || !this.host.startBackground()) {
        // Never lose overflow or a change hint while another read owns the job budget.
        if (reason === 'overflow' || s.dirty !== 'overflow') s.dirty = reason
        return
      }
      reason = reason === 'overflow' || s.dirty === 'overflow' ? 'overflow' : (s.dirty ?? reason)
      s.dirty = undefined
      s.checking = true
      let lost = false
      try {
        if (s.expires < Date.now()) {
          this.unwatch(id)
          return
        }
        this.r.core.authority.check(actor, 'resource', target.worktree_id)
        await this.host.validate(target)
        if (changes) await attach()
        if (changes && reason !== 'overflow') {
          const recent = this.host.recentlyRead(target.worktree_id)
          const batch = await this.changes.refreshFiles(target.worktree_id, recent, (path) => {
            try {
              const full = checkedPath(target, path)
              const info = lstatSync(full)
              const stamp = pathMetadata(full)
              return info.isFile() && stamp ? { stamp, size: info.size } : null
            } catch {
              return null
            }
          })
          deliver(batch, 'open-file')
        }
        const watched = await this.host.watchFingerprint(target, changes)
        if (this.host.stopped() || !this.subscriptions.has(id)) return
        if (s.expires < Date.now()) {
          this.unwatch(id)
          return
        }
        if (changes) {
          // FSEvents may delay or lose hints, including after acquisition/renewal.
          // The cheap signature does not stat visible files: an in-place edit can leave it
          // unchanged forever. workingState validates their metadata even on a cache hit,
          // so reconcile after either a native hint or a changed bounded metadata probe.
          s.fingerprint = watched.cheap
          await publish(reason === 'overflow' ? 'overflow' : 'change')
        } else if (watched.cheap !== s.fingerprint || reason === 'overflow') {
          s.fingerprint = watched.cheap
          const visible = await this.host.watchVisible(target, watched)
          if (this.host.stopped() || !this.subscriptions.has(id)) return
          if (visible !== s.visible || reason === 'overflow') {
            s.visible = visible
            notify(reason)
          }
        }
      } catch (error) {
        // Files kept changing during the scan and its retries. Nothing was published, so the
        // baseline still holds and the next attempt describes everything since it.
        if (error instanceof ChannelError && error.code === 'stale_revision') {
          if (reason === 'overflow' || s.dirty !== 'overflow') s.dirty = reason
          lost = true
          return
        }
        // A moved/missing directory is itself an invalidation. Do not silently abandon the UI.
        // notify still rechecks owner/project authority; revocation/removal publishes nothing.
        if (
          error instanceof ChannelError &&
          ['repository_unavailable', 'stale_resource', 'git_timeout', 'output_limit'].includes(
            error.code
          )
        ) {
          try {
            if (changes) await publish('unavailable')
            else notify(reason)
          } catch {
            /* authorization may have disappeared too */
          }
        }
        this.unwatch(id)
      } finally {
        watchDebug(
          'reconcile worktree=%s reason=%s elapsed_ms=%d',
          target.worktree_id,
          reason,
          performance.now() - started
        )
        s.checking = false
        this.host.endBackground()
        if (s.dirty && this.subscriptions.has(id) && !this.host.stopped()) {
          // A hint heard during the scan must not cut the pause after a lost race short.
          if (lost) {
            clearTimeout(s.pending)
            s.pending = undefined
            s.burstStarted = undefined
          }
          s.pending ??= setTimeout(
            () => {
              s.pending = undefined
              run(s.dirty ?? 'reconciliation')
            },
            lost ? 1000 : 100
          )
        }
      }
    }
    const run = (reason: 'filesystem' | 'reconciliation' | 'overflow') => {
      if (this.host.stopped() || !this.subscriptions.has(id)) return
      if (s.expires < Date.now()) {
        this.unwatch(id)
        return
      }
      // Only advance the polling cursor when no reconciliation owns this lease.
      if (reason === 'reconciliation' && (s.pending || s.checking)) return
      if (changes) {
        // All leases receive the shared stream. Only its current first lease does the work;
        // renewal/unwatch transfers this role without resetting the polling cursor.
        const leader = [...this.subscriptions].find(
          ([, other]) => other.changes && other.target.worktree_id === target.worktree_id
        )
        if (leader?.[0] !== id) {
          if (reason !== 'reconciliation') leader?.[1].run?.(reason)
          return
        }
        if (reason === 'reconciliation' && !s.dirty) {
          const started = performance.now()
          const needed = this.host.watchNeedsReconcile(target)
          watchDebug(
            'probe worktree=%s elapsed_ms=%d needed=%s',
            target.worktree_id,
            performance.now() - started,
            needed
          )
          if (!needed) return
        }
      }
      const task = this.r.git.detached(15000, () => reconcile(reason))
      this.reconciliations.add(task)
      void task.finally(() => this.reconciliations.delete(task)).catch(() => {})
    }
    s.run = run
    const schedule = () => {
      if (s.checking) {
        if (s.dirty !== 'overflow') s.dirty = 'filesystem'
        return
      }
      // Respect the retry pause after a lost scan. Cap the trailing debounce so a
      // continuous stream of writes still publishes.
      if (s.pending && s.burstStarted === undefined) return
      const now = performance.now()
      s.burstStarted ??= now
      clearTimeout(s.pending)
      s.pending = setTimeout(
        () => {
          s.pending = undefined
          s.burstStarted = undefined
          run('filesystem')
        },
        Math.min(100, Math.max(0, s.burstStarted + 200 - now))
      )
    }
    s.schedule = schedule
    const project = this.r.projects.get(target.project_id)
    // Fixed watcher budget. Nonrecursive platforms rely on reconciliation for nested changes.
    if (!changes || !s.watchers.length)
      for (const path of [
        ...new Set([target.path, project.git_common_dir!, join(target.path, '.git')]),
      ]) {
        try {
          // Native callbacks outlive the lease that created them; select the current owner.
          const leader = () =>
            [...this.subscriptions.values()].find(
              (other) => other.changes && other.target.worktree_id === target.worktree_id
            )
          const recursive = process.platform === 'win32' && path === target.path
          const w = this.r.watchers.watch(path, recursive, () =>
            changes ? leader()?.schedule?.() : schedule()
          )
          w.on('error', () => {
            const index = s.watchers.indexOf(w)
            if (index >= 0) s.watchers.splice(index, 1)
            w.close()
            if (changes) leader()?.run?.('overflow')
            else run('overflow')
          })
          s.watchers.push(w)
        } catch {
          /* reconciliation is authoritative */
        }
      }
    s.timer = setInterval(
      () => {
        run('reconciliation')
      },
      changes ? 200 : 2000
    )
    if (!stream) {
      notify('reconnect')
      return {
        subscription_id: id,
        expires_at: new Date(s.expires).toISOString(),
        refresh_required: true,
      }
    }
    // Hear nested edits at once, and describe anything that happened while nobody watched.
    await attach()
    // A continuous lease already has a baseline and keeps its metadata polling cursor.
    if (!captured && (!prior || !follows || interrupted || prior.monitor !== s.monitor)) schedule()
    return {
      subscription_id: id,
      expires_at: new Date(s.expires).toISOString(),
      refresh_required: !follows,
      changes: position ?? stream,
    }
  }
  revoked(installation: string) {
    this.explicitRenewalInstallations.delete(installation)
    for (const [id, s] of this.subscriptions)
      if (s.owner.installation_id === installation) this.unwatch(id)
  }
  close() {
    this.explicitRenewalInstallations.clear()
    for (const id of this.subscriptions.keys()) this.unwatch(id)
  }
}
