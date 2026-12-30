import { isWindows, validNativeRelativePath } from './platform.js'
import { createHash, randomUUID } from 'node:crypto'
import {
  constants,
  openSync,
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  realpathSync,
  readdirSync,
  mkdirSync,
  type Stats,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { ChannelError, type AuthorityContext } from '@abele/channel-protocol'
import {
  NodePathMethodSchemas,
  NODE_PATH_MUTATIONS,
  ProjectSchema,
  FileOperationMethodSchemas,
  type FileOperationMethod,
} from '@abele/node-protocol'
import type { ResourceServices } from './resources.js'
import { canonical } from './canonical.js'
import type { ChangeBaseline } from './repository-changes.js'
import type { WatchHandle } from './watch-service.js'
const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex')
const identity = (path: string) => {
  const s = lstatSync(path)
  if (s.isSymbolicLink() || !s.isDirectory() || realpathSync(path) !== path)
    throw new ChannelError('unsafe_path')
  return `${s.dev}:${s.ino}`
}
interface Directory {
  owner: string
  path: string
  identity: string
  expires: number
  entries: { name: string; path: string }[]
  omissions: string[]
}
interface Cursor {
  directory: string
  offset: number
}
interface Lease {
  owner: AuthorityContext
  workspace: string
  root: string
  identity: string
  fingerprint: string
  expires: number
  timer: NodeJS.Timeout
  watcher?: WatchHandle
  pending?: NodeJS.Timeout
  /** A change-stream watcher: gets numbered `workspace.files_changed` batches instead of hints. */
  changes: boolean
}
/** Plain folders share the repository's numbered streams under their own keys. */
const streamKey = (workspace: string) => 'workspace:' + workspace
/** Owner picker handles are not agent filesystem authority. Effects never replay unknown intents. */
export class NodePathService {
  fault?: () => void
  private directories = new Map<string, Directory>()
  private cursors = new Map<string, Cursor>()
  private leases = new Map<string, Lease>()
  private stopped = false
  constructor(private r: ResourceServices) {
    r.core.db.exec(
      `CREATE TABLE IF NOT EXISTS node_path_effects(principal_id TEXT NOT NULL, operation_id TEXT NOT NULL, request_hash TEXT NOT NULL, PRIMARY KEY(principal_id,operation_id));`
    )
  }
  handles(method: string) {
    return (
      Object.hasOwn(NodePathMethodSchemas, method) &&
      ![
        'repository.v1.divergence',
        'project.trust',
        'project.execution',
        'session.worktree.get',
        'session.worktree.set',
      ].includes(method)
    )
  }
  private prune() {
    for (const [id, d] of this.directories) if (d.expires < Date.now()) this.directories.delete(id)
    for (const [id, c] of this.cursors)
      if (!this.directories.has(c.directory)) this.cursors.delete(id)
  }
  private directory(actor: AuthorityContext, id: string) {
    this.prune()
    const d = this.directories.get(id)
    if (!d) throw new ChannelError('stale_resource')
    if (d.owner !== actor.installation_id) throw new ChannelError('unauthorized')
    try {
      if (identity(d.path) !== d.identity) throw new Error()
    } catch {
      throw new ChannelError('stale_resource')
    }
    return d
  }
  private browse(actor: AuthorityContext, p: Record<string, unknown>) {
    this.prune()
    let id: string,
      offset = 0,
      d: Directory
    if (p.cursor) {
      const c = this.cursors.get(String(p.cursor))
      if (!c) throw new ChannelError('stale_cursor')
      id = c.directory
      offset = c.offset
      d = this.directory(actor, id)
      if (p.path !== undefined) {
        try {
          if (realpathSync(String(p.path)) !== d.path) throw new Error()
        } catch {
          throw new ChannelError('stale_cursor')
        }
      }
    } else {
      if (this.directories.size >= 64) throw new ChannelError('resource_busy')
      let path: string
      try {
        path = realpathSync(String(p.path ?? homedir()))
      } catch {
        throw new ChannelError('repository_unavailable')
      }
      const pin = identity(path),
        entries: Directory['entries'] = [],
        omissions: string[] = []
      const names = readdirSync(path, { encoding: 'utf8' }).sort()
      if (names.length > 10000) throw new ChannelError('scan_limit')
      for (const name of names) {
        try {
          const full = join(path, name),
            s = lstatSync(full)
          if (!name.includes('\ufffd')) {
            const resolved = s.isSymbolicLink() ? realpathSync(full) : full
            if (lstatSync(resolved).isDirectory()) entries.push({ name, path: resolved })
          }
        } catch {
          omissions.push('inaccessible entry')
        }
      }
      if (identity(path) !== pin) throw new ChannelError('stale_resource')
      id = randomUUID()
      d = {
        owner: actor.installation_id,
        path,
        identity: pin,
        expires: Date.now() + 60000,
        entries,
        omissions,
      }
      this.directories.set(id, d)
    }
    const entries: Directory['entries'] = []
    let bytes = 1024
    for (const entry of d.entries.slice(offset, offset + Number(p.limit))) {
      bytes += Buffer.byteLength(JSON.stringify(entry))
      if (bytes > 32768) break
      entries.push(entry)
    }
    offset += entries.length
    let cursor: string | null = null
    if (offset < d.entries.length) {
      if (this.cursors.size >= 256) throw new ChannelError('resource_busy')
      cursor = randomUUID()
      this.cursors.set(cursor, { directory: id, offset })
    }
    return {
      directory_id: id,
      path: d.path,
      parent_path: dirname(d.path) === d.path ? null : dirname(d.path),
      entries,
      cursor,
      incomplete: d.omissions.length > 0,
      omissions: d.omissions,
    }
  }
  private effectIntent(
    actor: AuthorityContext,
    method: string,
    p: Record<string, unknown>,
    operation: string
  ) {
    const request_hash = hash({ method, params: p })
    return this.r.core.reserveOperation(actor, method, p, operation, () => {
      this.r.core.db
        .prepare('INSERT INTO node_path_effects VALUES(?,?,?)')
        .run(actor.installation_id, operation, request_hash)
    })
  }
  private receipt(
    actor: AuthorityContext,
    method: string,
    p: Record<string, unknown>,
    operation: string,
    result: unknown
  ) {
    return this.r.core.commitOperation(actor, method, p, operation, () => {
      this.r.core.db
        .prepare('DELETE FROM node_path_effects WHERE principal_id=? AND operation_id=?')
        .run(actor.installation_id, operation)
      return result
    })
  }
  /**
   * Everything under a folder about to be deleted, however large it is: the watch limit would
   * make big worktrees undeletable. Yields, so other requests are served meanwhile.
   */
  async snapshot(root: string, limit = 250000) {
    const digest = createHash('sha256')
    let count = 0,
      slice = performance.now()
    const walk = async (path: string, depth: number): Promise<void> => {
      if (depth > 256) throw new ChannelError('scan_limit')
      for (const name of readdirSync(path).sort()) {
        if (name.toLowerCase() === '.git') continue
        const full = join(path, name),
          s = lstatSync(full)
        digest.update(
          JSON.stringify([full, s.dev, s.ino, s.mode, s.size, s.mtimeMs, s.ctimeMs]) + '\n'
        )
        if (++count > limit)
          throw new ChannelError(
            'scan_limit',
            `More than ${limit} files to check before deleting. Delete this worktree in a terminal.`
          )
        if (performance.now() - slice > 10) {
          await new Promise((resolve) => setImmediate(resolve))
          slice = performance.now()
        }
        if (s.isDirectory()) await walk(full, depth + 1)
      }
    }
    try {
      await walk(root, 0)
    } catch (error) {
      // Something left while it was read, so this is no longer what the owner confirmed.
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
        throw new ChannelError('stale_revision')
      throw error
    }
    return digest.digest('hex')
  }
  private fingerprint(root: string) {
    const records: unknown[] = [],
      walk = (path: string, depth: number) => {
        if (depth > 32 || records.length >= 10000) throw new ChannelError('scan_limit')
        for (const name of readdirSync(path).sort()) {
          if (name.toLowerCase() === '.git') continue
          const full = join(path, name),
            s = lstatSync(full)
          records.push([full, s.dev, s.ino, s.mode, s.size, s.mtimeMs, s.ctimeMs])
          if (s.isDirectory() && !s.isSymbolicLink()) walk(full, depth + 1)
          if (records.length >= 10000) throw new ChannelError('scan_limit')
        }
      }
    walk(root, 0)
    return hash(records)
  }
  /** The folder as a change stream describes it: rows, with an inode to recognise renames. */
  private baseline(root: string, pin: string): ChangeBaseline {
    // Rows are sent to the client, so the walk stays inside the pinned folder: a folder swapped
    // for a link while it is read makes the batch unavailable rather than describing elsewhere.
    if (identity(root) !== pin) throw new ChannelError('stale_resource')
    const entries: ChangeBaseline['entries'] = new Map(),
      walk = (path: string, prefix: string, depth: number, before?: Stats) => {
        if (depth > 32 || entries.size >= 10000) throw new ChannelError('scan_limit')
        const names = readdirSync(path).sort()
        if (before) {
          const after = lstatSync(path)
          if (!after.isDirectory() || after.dev !== before.dev || after.ino !== before.ino)
            throw new ChannelError('unsafe_path')
        }
        for (const name of names) {
          if (name.toLowerCase() === '.git') continue
          const full = join(path, name),
            s = lstatSync(full),
            relative = prefix ? prefix + '/' + name : name
          const kind = s.isSymbolicLink() ? 'symlink' : s.isDirectory() ? 'directory' : 'file'
          entries.set(relative, {
            entry: { path: relative, name, kind, oid: null, size: kind === 'file' ? s.size : null },
            identity: `${s.dev}:${s.ino}`,
            // A folder's own timestamps move with every child; only its children describe it.
            signature:
              kind === 'directory'
                ? 'directory'
                : JSON.stringify([s.mode, s.size, s.mtimeMs, s.ctimeMs]),
          })
          if (kind === 'directory') walk(full, relative, depth + 1, s)
          if (entries.size >= 10000) throw new ChannelError('scan_limit')
        }
      }
    walk(root, '', 0)
    if (identity(root) !== pin) throw new ChannelError('stale_resource')
    return { entries, status: new Map(), head: null, branch: null, detached: false }
  }
  /** The next batch of a plain folder, sent once to every change watcher of it. */
  private async publish(
    workspace: string,
    root: string,
    pin: string,
    reason: 'change' | 'overflow' | 'unavailable'
  ) {
    const streams = this.r.repository.changes,
      key = streamKey(workspace)
    const compute = async () => this.baseline(root, pin)
    // A folder that could not be walked is announced, so no client keeps a stale tree.
    const batch = await streams
      .advance(key, compute, reason)
      .catch(() => streams.advance(key, compute, 'unavailable'))
    if (!batch) return
    const body = batch.body.complete
      ? { complete: true as const, entries: batch.body.entries }
      : batch.body
    for (const [id, l] of this.leases) {
      if (!l.changes || l.workspace !== workspace) continue
      try {
        this.r.core.authority.check(l.owner, 'publish', workspace)
        this.r.core.append(
          'catalog',
          'workspace.files_changed',
          { kind: 'installation', installation_id: l.owner.installation_id },
          { workspace_id: workspace, stream_id: batch.stream_id, revision: batch.revision, ...body }
        )
        streams.sent(key, l.owner.installation_id, batch.revision)
      } catch {
        this.unwatch(id)
      }
    }
  }
  private unwatch(id: string) {
    const l = this.leases.get(id)
    if (!l) return
    clearInterval(l.timer)
    if (l.pending) clearTimeout(l.pending)
    l.watcher?.close()
    this.leases.delete(id)
    if (
      l.changes &&
      ![...this.leases.values()].some((other) => other.changes && other.workspace === l.workspace)
    )
      this.r.repository.changes.idle(streamKey(l.workspace))
  }
  private notify(l: Lease, reason: 'filesystem' | 'reconciliation' | 'reconnect' | 'overflow') {
    this.r.core.authority.check(l.owner, 'publish', l.workspace)
    const w = this.r.workspaces.get(l.workspace)
    this.r.projects.get(w.project_id)
    this.r.core.append(
      'catalog',
      'workspace.invalidated',
      { kind: 'installation', installation_id: l.owner.installation_id },
      { workspace_id: l.workspace, reason, generation: randomUUID() }
    )
  }
  private async subscribe(
    actor: AuthorityContext,
    workspace: string,
    cursor?: { stream_id: string; revision: number } | null
  ) {
    const changes = cursor !== undefined,
      streams = this.r.repository.changes
    const renewed = (l: Lease) =>
        l.owner.installation_id === actor.installation_id && l.workspace === workspace,
      replace = () => {
        for (const [other, l] of this.leases) if (renewed(l)) this.unwatch(other)
      }
    for (const [id, l] of this.leases) if (l.expires < Date.now()) this.unwatch(id)
    // The lease being renewed keeps publishing until this one takes over, so a batch made
    // while the stream opens still reaches this client.
    if ([...this.leases.values()].filter((l) => !renewed(l)).length >= 16)
      throw new ChannelError('resource_busy')
    let w: ReturnType<typeof this.r.workspaces.get>, id: string, pin: string, fingerprint: string
    try {
      w = this.r.workspaces.get(workspace)
      const project = this.r.projects.get(w.project_id)
      if (project.repository_path || w.kind !== 'root') throw new ChannelError('invalid_params')
      if (w.state !== 'ready') throw new ChannelError('resource_busy')
      id = randomUUID()
      pin = identity(w.path)
      fingerprint = this.fingerprint(w.path)
      if (changes) {
        const path = w.path
        await streams.open(streamKey(workspace), async () => this.baseline(path, pin))
        // Opening yields; a lease of this client may have been taken meanwhile.
        if (this.stopped) throw new ChannelError('resource_busy')
      }
    } catch (error) {
      // A failed renewal ends the lease it was renewing, as it always has.
      replace()
      throw error
    }
    replace()
    if (this.leases.size >= 16) throw new ChannelError('resource_busy')
    const hint = (l: Lease, reason: 'filesystem' | 'reconciliation' | 'overflow') => {
      if (!l.changes) return this.notify(l, reason)
      void this.publish(
        workspace,
        l.root,
        l.identity,
        reason === 'overflow' ? 'overflow' : 'change'
      ).catch(() => {})
    }
    const check = (reason: 'filesystem' | 'reconciliation' | 'overflow') => {
      const l = this.leases.get(id)
      if (!l) return
      if (l.expires < Date.now()) {
        this.unwatch(id)
        return
      }
      try {
        this.r.core.authority.check(actor, 'resource', workspace)
        if (identity(l.root) !== l.identity) {
          hint(l, 'overflow')
          this.unwatch(id)
          return
        }
        const current = this.fingerprint(l.root)
        if (current !== l.fingerprint || reason !== 'reconciliation') {
          l.fingerprint = current
          hint(l, reason)
        }
      } catch {
        try {
          if (l.changes)
            void this.publish(workspace, l.root, l.identity, 'unavailable').catch(() => {})
          else this.notify(l, 'overflow')
        } catch {
          /* revoked */
        }
        this.unwatch(id)
      }
    }
    const l: Lease = {
      owner: actor,
      workspace,
      root: w.path,
      identity: pin,
      fingerprint,
      expires: Date.now() + 60000,
      timer: setInterval(() => check('reconciliation'), 2000),
      changes,
    }
    this.leases.set(id, l)
    // Decided as the lease takes over, so no batch falls between the answer and it.
    const follows = changes
      ? streams.follow(streamKey(workspace), actor.installation_id, cursor ?? null)
      : false
    const position = changes ? streams.position(streamKey(workspace)) : undefined
    if (changes) streams.watched(streamKey(workspace))
    try {
      l.watcher = this.r.watchers.watch(w.path, false, () => {
        if (!l.pending)
          l.pending = setTimeout(() => {
            l.pending = undefined
            check('filesystem')
          }, 100)
      })
      l.watcher.on('error', () => check('overflow'))
    } catch {
      /* bounded reconciliation remains authoritative */
    }
    if (!position) {
      this.notify(l, 'reconnect')
      return {
        subscription_id: id,
        expires_at: new Date(l.expires).toISOString(),
        refresh_required: true,
      }
    }
    // Describe anything that happened while nobody watched.
    l.pending = setTimeout(() => {
      l.pending = undefined
      check('filesystem')
    }, 100)
    return {
      subscription_id: id,
      expires_at: new Date(l.expires).toISOString(),
      refresh_required: !follows,
      changes: position,
    }
  }
  async request(
    actor: AuthorityContext,
    method: string,
    p: Record<string, unknown>,
    operation?: string
  ): Promise<unknown> {
    if (this.stopped) throw new ChannelError('resource_busy')
    this.r.core.authority.check(actor, 'resource', String(p.project_id ?? p.workspace_id ?? ''))
    // Deletion owns receipt/pending-intent reconciliation under its repository lock.
    if (method === 'repository.v1.worktree.delete')
      return this.r.repository.deleteWorktree(actor, p, operation)
    if ((NODE_PATH_MUTATIONS as readonly string[]).includes(method)) {
      const previous = this.r.core.operationReceipt(actor, method, p, operation)
      if (previous) return previous.result
      const pending = this.r.core.db
        .prepare(
          'SELECT request_hash FROM node_path_effects WHERE principal_id=? AND operation_id=?'
        )
        .get(actor.installation_id, operation!) as { request_hash: string } | undefined
      if (pending)
        throw new ChannelError(
          pending.request_hash === hash({ method, params: p })
            ? 'outcome_unknown'
            : 'idempotency_mismatch'
        )
    }
    if (Object.hasOwn(FileOperationMethodSchemas, method))
      return this.r.mutations.fileOperation(actor, method as FileOperationMethod, p, operation)
    switch (method) {
      case 'workspace.file.directory':
      case 'repository.v1.file.directory': {
        const id = String(p.worktree_id ?? p.workspace_id)
        this.r.core.authority.check(actor, 'resource', id)
        if (p.worktree_id) await this.r.repository.readableTarget(actor, id)
        return this.r.mutations.directory(id, String(p.path), !!p.worktree_id)
      }
      case 'filesystem.v1.directories':
        return this.browse(actor, p)
      case 'filesystem.v1.mkdir': {
        if (!validNativeRelativePath(String(p.name))) throw new ChannelError('unsupported_name')
        const d = this.directory(actor, String(p.directory_id)),
          fd = isWindows ? undefined : openSync(d.path, constants.O_RDONLY | constants.O_NOFOLLOW)
        try {
          const s = fd === undefined ? lstatSync(d.path) : fstatSync(fd)
          if (`${s.dev}:${s.ino}` !== d.identity) throw new ChannelError('stale_resource')
          const path = join(d.path, String(p.name))
          try {
            lstatSync(path)
            throw new ChannelError('stale_resource')
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
          }
          const previous = this.effectIntent(actor, method, p, operation!)
          if (previous) return previous.result
          this.directory(actor, String(p.directory_id))
          // On Linux anchor the child lookup to the inspected descriptor, not a replaceable path.
          mkdirSync(process.platform === 'linux' ? `/proc/self/fd/${fd}/${String(p.name)}` : path, {
            mode: 0o700,
          })
          if (fd !== undefined) fsyncSync(fd)
          this.fault?.()
          if (identity(d.path) !== d.identity) throw new ChannelError('outcome_unknown')
          return this.receipt(actor, method, p, operation!, { path })
        } finally {
          if (fd !== undefined) closeSync(fd)
        }
      }
      case 'project.git_init': {
        const project = this.r.projects.get(String(p.project_id))
        return this.r.git.serialize(project.root_path, async () => {
          const previous = this.r.core.operationReceipt(actor, method, p, operation)
          if (previous) return previous.result
          const registration = this.r.repository.checkWorkspaceIdentity(project.project_id)
          const pin = identity(project.root_path)
          const checkRegistration = () => {
            const current = this.r.projects.get(project.project_id)
            if (
              current.root_path !== project.root_path ||
              this.r.repository.checkWorkspaceIdentity(project.project_id) !== registration ||
              identity(project.root_path) !== pin
            )
              throw new ChannelError('stale_resource')
          }
          const checkLifecycle = () => {
            checkRegistration()
            const current = this.r.projects.get(project.project_id)
            if (this.r.targets.projectBusy(current.project_id))
              throw new ChannelError('resource_busy')
            if (current.repository_path || current.git_common_dir)
              throw new ChannelError('git_required')
            return current
          }
          checkLifecycle()
          await this.r.projects.available(project)
          checkLifecycle()
          try {
            await this.r.git.text(project.root_path, { kind: 'root' })
            throw new ChannelError('git_required')
          } catch (e) {
            if (!(e instanceof ChannelError) || e.code !== 'git_failed') throw e
          }
          checkLifecycle()
          const reserved = this.effectIntent(actor, method, p, operation!)
          if (reserved) return reserved.result
          await this.r.git.run(
            project.root_path,
            { kind: 'init', branch: String(p.initial_branch) },
            () => {
              this.r.core.authority.check(actor, 'mutate', project.project_id)
              checkLifecycle()
            }
          )
          this.fault?.()
          const beforeInspection = checkLifecycle()
          const inspected = await this.r.projects.inspect(
            project.root_path,
            beforeInspection.trust,
            true
          )
          return this.r.core.commitOperation(actor, method, p, operation, () => {
            const current = checkLifecycle()
            if (
              inspected.root_path !== current.root_path ||
              inspected.repository_path !== current.root_path ||
              !inspected.git_common_dir
            )
              throw new ChannelError('repository_unavailable')
            const updated = ProjectSchema.parse({
              ...current,
              repository_path: inspected.repository_path,
              git_common_dir: inspected.git_common_dir,
            })
            this.r.core.db
              .prepare('UPDATE projects SET body=? WHERE project_id=?')
              .run(JSON.stringify(updated), project.project_id)
            this.r.repository.registered(updated)
            this.r.repository.pinRootWorkspace(updated)
            this.r.core.db
              .prepare('DELETE FROM node_path_effects WHERE principal_id=? AND operation_id=?')
              .run(actor.installation_id, operation!)
            this.r.core.append(
              'catalog',
              'project.registered',
              { kind: 'installation', installation_id: actor.installation_id },
              updated
            )
            return updated
          })
        })
      }
      case 'project.worktree_selection':
        return this.r.repository.select(actor, p, operation)
      case 'workspace.search':
        return this.r.search.request(actor, p)
      case 'workspace.watch':
        return this.subscribe(
          actor,
          String(p.workspace_id),
          p.changes as { stream_id: string; revision: number } | null | undefined
        )
      case 'workspace.unwatch': {
        const l = this.leases.get(String(p.subscription_id))
        if (
          l &&
          (l.owner.installation_id !== actor.installation_id || l.workspace !== p.workspace_id)
        )
          throw new ChannelError('unauthorized')
        this.unwatch(String(p.subscription_id))
        return { removed: true }
      }
      default:
        throw new ChannelError('unsupported_method')
    }
  }
  stop() {
    this.stopped = true
    for (const id of this.leases.keys()) this.unwatch(id)
    this.directories.clear()
    this.cursors.clear()
  }
}
