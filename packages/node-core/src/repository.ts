import { canonicalGitPath, sameGitPath } from './git-native-path.js'
import { createHash, randomUUID } from 'node:crypto'
import { systemProcessProbe } from '@abele/provider-claude'
import type { ProcessProbe } from '@abele/provider-contract'
import {
  lstatSync,
  realpathSync,
  readdirSync,
  readFileSync,
  openSync,
  closeSync,
  fstatSync,
  readSync,
  constants,
} from 'node:fs'
import { join, basename, dirname, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { ChannelError, type AuthorityContext } from '@abele/channel-protocol'
import {
  WorkspaceSchema,
  WorktreePageSchema,
  RepositoryRefsPageSchema,
  type RepositoryRevision,
  type WorktreeEntry,
  type Project,
  type RepositoryWrite,
  type RepositoryRestore,
} from '@abele/node-protocol'
import type { ResourceServices } from './resources.js'
import { RepositoryObjects } from './repository-objects.js'
import { WorktreeMonitor, pathMetadata, sourceMetadata, statMetadata } from './worktree-monitor.js'
import {
  ChangeStreams,
  baselineOf,
  type ChangeBaseline,
  type TrackedFileChange,
} from './repository-changes.js'
import { decodeGit, parseWorktrees as parseGitWorktrees, type GitWorktree } from './git.js'
import {
  checkedPath,
  checkedWorkingPath,
  checkIndexedSubmodules,
  checkWorkingBoundary,
  existingEntry,
  hash,
  headCommit,
  indexEntries,
  metadata,
  parseStatus,
  parseWorktrees,
  readWorktreeFile,
  safePath,
  type Status,
  type Target,
  type TreeEntry,
} from './repository-worktree.js'
import {
  RepositoryRevisions,
  queryKey,
  ttl,
  type Continuation,
  type Observation,
  type RepositoryReads,
} from './repository-revisions.js'
import { RepositoryDeletions, registrationIdentity } from './repository-deletions.js'
import { RepositoryWatches } from './repository-watches.js'
import { RepositorySearch } from './repository-search.js'
export { searchWorker } from './repository-search.js'
import { checkObservedPath, scanWorktree, type WorkingSnapshot } from './repository-scan.js'
import { stableFingerprint, wireFingerprint } from './filesystem-identity.js'
import {
  RepositoryIdentity,
  identityRefusal,
  projectFingerprint,
  targetFingerprint,
} from './repository-identity.js'

export type RepositoryTarget = Target

interface Waiting {
  edit: string | undefined
  slot: boolean
  grant: () => void
  cancel: () => void
}
interface WatchedStatus {
  snapshot?: WorkingSnapshot
  fingerprint: string
  generation: number
  dependencies: string
  stamps: Map<string, string>
  probedPath?: string
}
/** Repository targets deliberately do not enter the managed-workspace/provider tables. */
export class RepositoryService {
  private monitorStarts = 0
  private monitorEvictions = 0
  resourceStats() {
    return {
      monitors: this.monitors.size,
      monitor_starts: this.monitorStarts,
      monitor_evictions: this.monitorEvictions,
      snapshots: this.snapshots.size,
      observations: this.observations.size,
      cursors: this.cursors.size,
      comparisons: this.revisions.comparisons.size,
      subscriptions: this.subscriptions.size,
      watch_probes: this.watchProbes.size,
      workers: this.search.running,
      queued_readers: this.readers.length,
      objects: this.objects.resourceStats(),
    }
  }
  private readonly objects: RepositoryObjects
  private readonly revisions: RepositoryRevisions
  private readonly search: RepositorySearch
  private readonly deletions: RepositoryDeletions
  private readonly watches: RepositoryWatches
  private get subscriptions() {
    return this.watches.subscriptions
  }
  private get reconciliations() {
    return this.watches.reconciliations
  }
  deleteFault?: () => void
  deletionProbe: ProcessProbe = systemProcessProbe
  private readGenerations = new Map<string, number>()
  private readonly identity: RepositoryIdentity
  readonly migratedFingerprints: ReadonlyMap<string, string>
  private invalidateReads(project: string) {
    this.readGenerations.set(project, (this.readGenerations.get(project) ?? 0) + 1)
  }
  private checkRead(target: Target) {
    const config = this.config(target.project_id)
    if (
      target.kind === 'external' &&
      (!config.external_read ||
        (target.readGeneration !== undefined &&
          target.readGeneration !== (this.readGenerations.get(target.project_id) ?? 0)))
    )
      throw new ChannelError('unauthorized')
  }
  private monitors = new Map<string, WorktreeMonitor>()
  private snapshots = new Map<string, WorkingSnapshot>()
  private retainedSizes = new WeakMap<object, number>()
  private rowSnapshots = new WeakMap<object, WorkingSnapshot>()
  private directTreeStamps = new WeakMap<object, string | null>()
  private directTreeParents = new WeakMap<object, { path: string; stamp: string | null }>()
  private observations = new Map<string, Observation>()
  private cursors = new Map<string, Continuation>()
  private watchProbes = new Map<
    string,
    {
      recent: Set<string>
      stamps?: Map<string, string | null>
      scan?: Iterator<[string, string | null]>
      status?: WatchedStatus
    }
  >()
  readonly changes = new ChangeStreams(() => randomUUID())
  private active = 0
  /** Repositories with an edit in progress: one at a time in each, never one for all. */
  private edits = new Set<string>()
  private readers: Waiting[] = []
  private stopped = false
  constructor(private r: ResourceServices) {
    this.objects = new RepositoryObjects(
      r,
      (target) => this.checkRead(target),
      (project_id) => this.config(project_id).fingerprint
    )
    const reads: RepositoryReads = {
      observations: this.observations,
      cursors: this.cursors,
      defaultBranch: (project_id) => this.config(project_id).default_branch,
      prune: () => this.prune(),
      page: (...args) => this.page(...args),
      continuation: (...args) => this.continuation(...args),
      observation: (...args) => this.observation(...args),
    }
    this.revisions = new RepositoryRevisions(r, this.objects, reads)
    this.search = new RepositorySearch(r, this.objects, this.revisions, reads)
    const service = this
    this.deletions = new RepositoryDeletions(r, {
      get deletionProbe() {
        return service.deletionProbe
      },
      get deleteFault() {
        return service.deleteFault
      },
      observations: this.observations,
      get: (id) => this.get(id),
      validate: (target) => this.validate(target),
      registration: (project_id) => this.config(project_id).fingerprint,
      checkPublication: (actor, p) => this.checkPublication(actor, p),
      observation: (actor, target, revision) => this.observation(actor, target, revision),
      editIn: (worktree, slot, work) => this.editIn(worktree, slot, work),
      retire: (worktree_id) => this.retire(worktree_id),
    })
    this.watches = new RepositoryWatches(r, this.changes, {
      stopped: () => this.stopped,
      validate: (target) => this.validate(target),
      checkRead: (target) => this.checkRead(target),
      checkPublication: (actor, p) => this.checkPublication(actor, p),
      config: (project_id) => this.config(project_id),
      monitor: (target) => this.monitor(target),
      watchFingerprint: (target, changes) => this.watchFingerprint(target, changes),
      watchVisible: (target, watched) => this.watchVisible(target, watched),
      watchNeedsReconcile: (target) => this.watchNeedsReconcile(target),
      changeBaseline: (target) => this.changeBaseline(target),
      trackedFileChanges: (target, baseline) => this.trackedFileChanges(target, baseline),
      recentlyRead: (worktree_id) => this.watchProbe(worktree_id).recent,
      startBackground: () => this.startBackground(),
      endBackground: () => this.endBackground(),
    })
    this.identity = new RepositoryIdentity(r)
    this.migratedFingerprints = this.identity.migrated
    const version = r.core.db
      .prepare("SELECT value FROM meta WHERE key='repository_schema_version'")
      .get() as { value: string } | undefined
    if (version && !['1', '2'].includes(version.value))
      throw new Error('unsupported_repository_database_version')
    r.core.db.exec(`BEGIN IMMEDIATE;
      CREATE INDEX IF NOT EXISTS repository_workspace_path ON workspaces(project_id,json_extract(body,'$.path')) WHERE state!='removed';
      CREATE TABLE IF NOT EXISTS repository_projects(project_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, external_read INTEGER NOT NULL DEFAULT 0, default_branch TEXT);
      CREATE TABLE IF NOT EXISTS repository_identity_migrations(old_pin TEXT PRIMARY KEY, new_pin TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS repository_identity_attempts(pin_key TEXT PRIMARY KEY, migrated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS repository_targets(worktree_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, path TEXT NOT NULL, kind TEXT NOT NULL, workspace_id TEXT, fingerprint TEXT NOT NULL, active INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS repository_contents(worktree_id TEXT NOT NULL, content_id TEXT NOT NULL, content BLOB NOT NULL, touched INTEGER NOT NULL, PRIMARY KEY(worktree_id,content_id));
      CREATE TABLE IF NOT EXISTS repository_deletions(principal_id TEXT NOT NULL, operation_id TEXT NOT NULL, request_hash TEXT NOT NULL, body TEXT, PRIMARY KEY(principal_id,operation_id));
      CREATE TABLE IF NOT EXISTS repository_deletion_outcomes(principal_id TEXT NOT NULL, operation_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(principal_id,operation_id));
      CREATE TABLE IF NOT EXISTS repository_change_stamps(worktree_id TEXT NOT NULL, path TEXT NOT NULL, fingerprint TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(worktree_id,path));
      CREATE TABLE IF NOT EXISTS repository_selections(installation_id TEXT NOT NULL, project_id TEXT NOT NULL, worktree_id TEXT NOT NULL, listed INTEGER NOT NULL, PRIMARY KEY(installation_id,project_id,worktree_id));
      CREATE TABLE IF NOT EXISTS repository_edit_permissions(worktree_id TEXT PRIMARY KEY REFERENCES repository_targets(worktree_id), enabled INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS repository_recovery_copies(ordinal INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL REFERENCES repository_targets(worktree_id), path TEXT UNIQUE NOT NULL, file_path TEXT NOT NULL, content_id TEXT NOT NULL, size INTEGER NOT NULL);
      INSERT INTO meta VALUES('repository_schema_version','2') ON CONFLICT(key) DO UPDATE SET value='2';
      COMMIT;
    `)
    if (
      !(
        r.core.db.prepare('PRAGMA table_info(repository_deletions)').all() as { name: string }[]
      ).some((c) => c.name === 'body')
    )
      r.core.db.exec('ALTER TABLE repository_deletions ADD COLUMN body TEXT')
    r.core.db.exec('BEGIN IMMEDIATE')
    try {
      this.identity.migratePins()
      r.core.db.exec('COMMIT')
    } catch (error) {
      r.core.db.exec('ROLLBACK')
      throw error
    }
  }
  matchesLegacyPin(pin: string, paths: (string | null)[], scalar = false) {
    return this.identity.matchesLegacyPin(pin, paths, scalar)
  }
  matchesLegacyStamp(pin: string, path: string) {
    return this.identity.matchesLegacyStamp(pin, path)
  }
  identityChanged(p: Project) {
    return this.identity.identityChanged(p)
  }
  identityRefusal(p: Project) {
    return identityRefusal(p)
  }
  sameRegistration(p: Project, inspected: Pick<Project, 'repository_path' | 'git_common_dir'>) {
    return this.identity.sameRegistration(p, inspected)
  }
  /** Called only after registration, provisioning or a workspace Git inspection. */
  pinInspectedWorkspace(workspace: Parameters<RepositoryIdentity['pinInspectedWorkspace']>[0]) {
    return this.identity.pinInspectedWorkspace(workspace)
  }
  pinRootWorkspace(project: Project) {
    return this.identity.pinRootWorkspace(project)
  }
  /** Resolve a managed workspace to the same catalogue identity command/integrate accept. */
  worktreeForWorkspace(id: string): string | null {
    return this.identity.worktreeForWorkspace(id)
  }
  registered(p: Project, restore = false) {
    const fingerprint = projectFingerprint(p)
    const old = this.r.core.db
      .prepare('SELECT fingerprint FROM repository_projects WHERE project_id=?')
      .get(p.project_id) as { fingerprint: string } | undefined
    if (old && old.fingerprint !== fingerprint) {
      // Only an explicit folder -> Git upgrade may change a pin in place.
      // A repository/common-directory replacement must never inherit sessions
      // or execution grants, even if the linked root and its .git file survived.
      const folderFingerprint = stableFingerprint([p.root_path, null])
      if (!p.git_common_dir || old.fingerprint !== folderFingerprint) throw identityRefusal(p)
      this.removed(p.project_id)
    }
    this.r.core.db
      .prepare(
        'INSERT INTO repository_projects(project_id,fingerprint) VALUES(?,?) ON CONFLICT(project_id) DO UPDATE SET fingerprint=excluded.fingerprint'
      )
      .run(p.project_id, fingerprint)
    if (restore) {
      const targets = this.r.core.db
        .prepare('SELECT * FROM repository_targets WHERE project_id=? ORDER BY rowid DESC')
        .all(p.project_id) as unknown as Target[]
      const seen = new Set<string>()
      for (const target of targets) {
        if (seen.has(target.path)) continue
        seen.add(target.path)
        try {
          if (
            realpathSync(target.path) === target.path &&
            targetFingerprint(target.path) === target.fingerprint
          )
            this.r.core.db
              .prepare('UPDATE repository_targets SET active=1 WHERE worktree_id=?')
              .run(target.worktree_id)
        } catch {
          // Missing/replaced targets stay retired, even when the project returns.
        }
      }
    }
  }
  removed(id: string) {
    this.invalidateReads(id)
    this.objects.clear()
    for (const row of this.r.core.db
      .prepare('SELECT worktree_id FROM repository_targets WHERE project_id=?')
      .all(id) as { worktree_id: string }[]) {
      this.dropMonitor(row.worktree_id)
      this.changes.drop(row.worktree_id)
    }
    // Keep the identity pin for safe re-registration, but revoke browsing settings.
    this.r.core.db
      .prepare(
        'UPDATE repository_projects SET external_read=0,default_branch=NULL WHERE project_id=?'
      )
      .run(id)
    this.r.core.db.prepare('UPDATE repository_targets SET active=0 WHERE project_id=?').run(id)
    this.r.core.db
      .prepare(
        'DELETE FROM repository_edit_permissions WHERE worktree_id IN (SELECT worktree_id FROM repository_targets WHERE project_id=?)'
      )
      .run(id)
    for (const [key, s] of this.subscriptions)
      if (s.target.project_id === id) this.watches.unwatch(key)
  }
  settings(actor: AuthorityContext, p: Record<string, unknown>, operation?: string) {
    const core = this.r.core
    return core.commitOperation(actor, 'project.repository_settings', p, operation, () => {
      const project = this.r.projects.get(String(p.project_id))
      if (
        !p.external_read &&
        this.r.core.db
          .prepare(
            "SELECT 1 FROM execution_target_leases l JOIN repository_targets t ON t.path=l.path WHERE t.project_id=? AND t.kind='external'"
          )
          .get(project.project_id)
      )
        throw new ChannelError('resource_busy')
      this.objects.clear()
      this.registered(project)
      if (!p.external_read) this.invalidateReads(project.project_id)
      core.db
        .prepare(
          'UPDATE repository_projects SET external_read=?,default_branch=CASE WHEN ? THEN ? ELSE default_branch END WHERE project_id=?'
        )
        .run(
          p.external_read ? 1 : 0,
          Object.hasOwn(p, 'default_branch') ? 1 : 0,
          p.default_branch === null || p.default_branch === undefined
            ? null
            : String(p.default_branch),
          project.project_id
        )
      if (!p.external_read) {
        const targets = new Set(
          (
            core.db
              .prepare(
                "SELECT worktree_id FROM repository_targets WHERE project_id=? AND kind='external'"
              )
              .all(project.project_id) as { worktree_id: string }[]
          ).map((t) => t.worktree_id)
        )
        for (const [id, o] of this.observations)
          if (targets.has(o.target)) this.observations.delete(id)
        for (const [id, c] of this.cursors)
          if (targets.has(c.target) || c.target === project.project_id) this.cursors.delete(id)
        for (const [id, c] of this.revisions.comparisons)
          if (targets.has(c.target)) this.revisions.comparisons.delete(id)
        for (const id of targets) {
          this.dropMonitor(id)
          this.changes.drop(id)
          core.db.prepare('DELETE FROM repository_contents WHERE worktree_id=?').run(id)
          core.db.prepare('DELETE FROM repository_edit_permissions WHERE worktree_id=?').run(id)
        }
      }
      if (!p.external_read)
        for (const [key, s] of this.subscriptions)
          if (s.target.project_id === project.project_id && s.target.kind === 'external')
            this.watches.unwatch(key)
      core.append(
        'catalog',
        'project.repository_settings.changed',
        { kind: 'installation', installation_id: actor.installation_id },
        {
          project_id: project.project_id,
          external_read: p.external_read,
          default_branch: p.default_branch ?? null,
        }
      )
      return {
        project_id: project.project_id,
        external_read: p.external_read,
        default_branch: this.config(project.project_id).default_branch,
      }
    })
  }
  /** Whether the project's other worktrees are open to browsing, and its default branch. */
  settingsOf(id: string) {
    const config = this.config(id)
    return {
      project_id: id,
      external_read: Boolean(config.external_read),
      default_branch: config.default_branch,
    }
  }
  private config(id: string): {
    fingerprint: string
    external_read: number
    default_branch: string | null
  } {
    const p = this.r.projects.get(id)
    const row = this.r.core.db
      .prepare('SELECT * FROM repository_projects WHERE project_id=?')
      .get(id) as
      { fingerprint: string; external_read: number; default_branch: string | null } | undefined
    if (!row) {
      this.registered(p)
      return this.config(id)
    }
    try {
      if (row.fingerprint !== projectFingerprint(p)) throw new Error()
    } catch {
      throw identityRefusal(p)
    }
    return row
  }
  checkWorkspaceIdentity(project: string) {
    return this.config(project).fingerprint
  }
  executionIdentity(id: string, allowRemoving = false) {
    const target = this.get(id)
    this.checkRead(target)
    if (!target.active) throw new ChannelError('stale_resource')
    if (targetFingerprint(target.path) !== target.fingerprint)
      throw identityRefusal(this.r.projects.get(target.project_id))
    if (target.workspace_id) {
      const workspace = this.r.workspaces.get(target.workspace_id)
      if (workspace.state !== 'ready' && !(allowRemoving && workspace.state === 'removing'))
        throw new ChannelError(
          'resource_busy',
          `This folder's workspace record is not ready: ${workspace.state}`,
          { workspace_id: workspace.workspace_id, state: workspace.state }
        )
    }
    return { project_id: target.project_id, path: target.path, fingerprint: target.fingerprint }
  }
  private readonly checkedFileIndexes = new Map<string, string>()

  private sharedIndexDigest(path: string | null) {
    if (!path) return ''
    // Git freshens shared index timestamps even on read-only commands.
    // Compare the contents in fixed-size chunks so index size does not dictate memory use.
    let fd: number | undefined
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const before = fstatSync(fd)
      if (!before.isFile()) return null
      const bytes = Buffer.alloc(128 * 1024)
      const digest = createHash('sha256')
      let offset = 0
      while (offset < before.size) {
        const count = readSync(fd, bytes, 0, Math.min(bytes.length, before.size - offset), offset)
        if (!count) return null
        digest.update(bytes.subarray(0, count))
        offset += count
      }
      if (statMetadata(before) !== pathMetadata(path)) return null
      return digest.digest('hex')
    } catch {
      return null
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }

  private async currentFile(
    target: Target,
    gitdir: string,
    path: string,
    includeIgnored: boolean,
    sharedIndex: string | null
  ) {
    if (process.platform === 'win32' && path.includes('\\')) throw new ChannelError('unsafe_path')
    const index = sourceMetadata(join(gitdir, 'index'))
    const shared = this.sharedIndexDigest(sharedIndex)
    const checkPath = () => existingEntry(path, () => checkedWorkingPath(target, path))
    if (!checkPath()) throw new ChannelError('not_found')
    const parts = path.split('/')
    const paths = parts.map((_, i) => parts.slice(0, i + 1).join('/'))
    let visible = includeIgnored
    await this.r.git.records(
      target.path,
      { kind: 'exact.index', paths, visible: !includeIgnored },
      (row) => {
        // The tagged form distinguishes untracked paths from staged records, even
        // when a filename contains a tab or begins with an index mode.
        if (!includeIgnored && row.startsWith('? ')) {
          if (row.slice(2) === path) visible = true
          return
        }
        const entry = includeIgnored ? row : row.slice(2)
        const match = entry.match(/^(\d+) [a-f0-9]+ \d\t([\s\S]*)$/)
        if (match?.[1] === '160000' && paths.includes(match[2]!))
          throw new ChannelError('unsafe_path')
        if (match?.[2] === path) visible = true
      }
    )
    if (!visible) throw new ChannelError('not_found')
    if (!checkPath()) throw new ChannelError('stale_revision')
    const { size, bytes } = this.r.files.load(target.worktree_id, path, true, 2 * 1024 * 1024)
    if (!checkPath() || sourceMetadata(join(gitdir, 'index')) !== index)
      throw new ChannelError('stale_revision')
    if (shared !== null && shared !== this.sharedIndexDigest(sharedIndex))
      throw new ChannelError('stale_revision')
    if (bytes && index && shared !== null) {
      // Only remember the index boundary check. A save still checks the live file and worktree.
      const key = JSON.stringify([target.worktree_id, gitdir, path])
      this.checkedFileIndexes.delete(key)
      this.checkedFileIndexes.set(key, JSON.stringify([index, sharedIndex, shared]))
      if (this.checkedFileIndexes.size > 128)
        this.checkedFileIndexes.delete(this.checkedFileIndexes.keys().next().value!)
    }
    return {
      path,
      size,
      content_id: bytes ? hash(bytes) : null,
      base64: bytes?.toString('base64') ?? null,
    }
  }

  async executionTarget(id: string) {
    await this.exactTarget(this.get(id))
    return this.executionIdentity(id)
  }
  private async exactTarget(target: Target, index = false) {
    const project = this.r.projects.get(target.project_id)
    this.readRoot(target.worktree_id)
    const [root, common, directory, sharedIndex, ...rest] = (
      await this.r.git.text(target.path, { kind: 'exact.identity', index })
    ).split(process.platform === 'win32' ? /\r?\n/ : '\n')
    if (
      !root ||
      !common ||
      !directory ||
      rest.length ||
      !project.git_common_dir ||
      !sameGitPath(root, target.path) ||
      !sameGitPath(canonicalGitPath(common), project.git_common_dir)
    )
      throw new ChannelError('repository_unavailable')
    const gitdir = canonicalGitPath(directory)
    const dotGit = join(target.path, '.git')
    if (!sameGitPath(gitdir, project.git_common_dir)) {
      if (
        !sameGitPath(dirname(gitdir), join(project.git_common_dir, 'worktrees')) ||
        (process.platform === 'win32' && lstatSync(dotGit).isSymbolicLink()) ||
        !sameGitPath(
          canonicalGitPath(
            resolve(gitdir, readFileSync(join(gitdir, 'gitdir'), 'utf8').replace(/\r?\n$/, ''))
          ),
          dotGit
        )
      )
        throw new ChannelError('repository_unavailable')
    } else if (
      (!project.repository_path || !sameGitPath(target.path, project.repository_path)) &&
      !sameGitPath(canonicalGitPath(dotGit), gitdir) &&
      !parseWorktrees(await this.r.git.run(target.path, { kind: 'worktrees' })).some(
        (record) => !record.bare && sameGitPath(record.path, target.path)
      )
    ) {
      throw new ChannelError('repository_unavailable')
    }
    this.checkRead(target)
    this.readRoot(target.worktree_id)
    const indexPath = sharedIndex ? resolve(target.path, sharedIndex) : null
    // Canonicalize the directory only. The index reader still checks the final entry
    // without following symlinks, and can report a missing or replaced index.
    const nativeIndex =
      indexPath && process.platform === 'win32'
        ? join(canonicalGitPath(dirname(indexPath)), basename(indexPath))
        : indexPath
    return { gitdir, sharedIndex: nativeIndex }
  }

  private async validate(target: Target) {
    if (!target.active) throw new ChannelError('stale_resource')
    const project = this.r.projects.get(target.project_id)
    this.checkRead(target)
    // Every read pays for these checks twice, so their Git processes run side by side.
    const available = this.r.projects.available(project)
    const checks = (async () => {
      if (/^[a-f0-9]{64}$/.test(target.fingerprint)) throw identityRefusal(project)
      if (realpathSync(target.path) !== target.path || lstatSync(target.path).isSymbolicLink())
        throw new Error()
      if (targetFingerprint(target.path) !== target.fingerprint) throw identityRefusal(project)
      const [identity, worktrees] = await Promise.all([
        target.path === project.root_path && target.path === project.repository_path
          ? available.then(() => undefined)
          : this.r.git.identity(target.path),
        this.r.git.run(project.root_path, { kind: 'worktrees' }),
      ])
      if (
        identity &&
        (!sameGitPath(canonicalGitPath(identity.root), target.path) ||
          !project.git_common_dir ||
          !sameGitPath(canonicalGitPath(identity.common), project.git_common_dir))
      )
        throw new Error()
      const records = parseWorktrees(worktrees)
      if (!records.some((w) => !w.bare && sameGitPath(w.path, target.path))) throw new Error()
    })().catch((error: unknown) => {
      if (error instanceof ChannelError && error.details.reason === 'folder_identity_changed')
        throw error
      throw new ChannelError('repository_unavailable')
    })
    await Promise.all([available, checks])
    this.checkRead(target)
    return target
  }
  checkPublication(actor: AuthorityContext, p: Record<string, unknown>, result?: unknown) {
    this.r.core.authority.check(actor, 'publish', String(p.worktree_id ?? p.project_id))
    if (p.worktree_id) {
      const target = this.get(String(p.worktree_id)),
        config = this.config(target.project_id)
      if (!target.active) throw new ChannelError('stale_resource')
      if (target.kind === 'external' && !config.external_read)
        throw new ChannelError('unauthorized')
      let matches = false
      try {
        matches = targetFingerprint(target.path) === target.fingerprint
      } catch {
        /* Missing targets cannot satisfy their stored identity. */
      }
      if (!matches) throw identityRefusal(this.r.projects.get(target.project_id))
    } else {
      const config = this.config(String(p.project_id))
      if (
        !config.external_read &&
        result !== undefined &&
        WorktreePageSchema.parse(result).entries.some((entry) => entry.kind === 'external')
      )
        throw new ChannelError('unauthorized')
    }
  }
  /** Synchronous boundary for the existing pinned-descriptor editor, after async Git validation. */
  fileRoot(id: string) {
    const target = this.get(id)
    this.checkEdit(target)
    return this.checkedFileRoot(target)
  }
  /** Read-only consumers use catalogue read permission, never repository edit approval. */
  readRoot(id: string) {
    const target = this.get(id)
    if (!target.active) throw new ChannelError('stale_resource')
    this.checkRead(target)
    return this.checkedFileRoot(target)
  }
  private checkedFileRoot(target: Target) {
    try {
      if (realpathSync(target.path) !== target.path) throw new Error()
    } catch {
      throw new ChannelError('stale_resource')
    }
    let matches = false
    try {
      matches = targetFingerprint(target.path) === target.fingerprint
    } catch {
      /* Missing Git metadata cannot satisfy the stored identity. */
    }
    if (!matches) throw identityRefusal(this.r.projects.get(target.project_id))
    if (target.workspace_id) {
      const w = this.r.workspaces.get(target.workspace_id)
      if (w.state !== 'ready')
        throw new ChannelError(
          'resource_busy',
          `This folder's workspace record is not ready: ${w.state}`
        )
      if (w.path !== target.path) throw new ChannelError('resource_busy')
    }
    return target.path
  }
  /** Git writes need what saving a file there needs, after full Git validation. */
  async writableTarget(actor: AuthorityContext, id: string) {
    this.r.core.authority.check(actor, 'mutate', id)
    const target = await this.validate(this.get(id))
    this.fileRoot(id)
    return target
  }
  async readableTarget(actor: AuthorityContext, id: string) {
    this.r.core.authority.check(actor, 'resource', id)
    return this.validate(this.get(id))
  }
  /** Rechecked immediately before a git effect and before its result is published. */
  checkWritable(actor: AuthorityContext, id: string) {
    this.r.core.authority.check(actor, 'mutate', id)
    this.checkPublication(actor, { worktree_id: id })
    this.fileRoot(id)
  }
  headOf(target: RepositoryTarget) {
    return headCommit(this.r.git, target)
  }
  indexEntries(target: RepositoryTarget, paths: string[]) {
    return indexEntries(this.r.git, target, paths)
  }
  async defaultBranchOf(actor: AuthorityContext, target: RepositoryTarget) {
    return RepositoryRefsPageSchema.parse(
      await this.revisions.refs(actor, target, 'repository.v1.refs', {
        worktree_id: target.worktree_id,
        limit: 256,
      })
    ).default_branch
  }
  /**
   * The status rows of `paths` as the caller's observation showed them, provided each path, its
   * index entry (object and mode) and HEAD are unchanged since. Other paths may change freely. A
   * path removed only from the index has two rows: the removal and the untracked file.
   */
  async observedChanges(
    actor: AuthorityContext,
    target: RepositoryTarget,
    observation: string,
    paths: string[]
  ) {
    this.prune()
    const o = this.observations.get(observation)
    if (!o || o.owner !== actor.installation_id || o.target !== target.worktree_id)
      throw new ChannelError('stale_revision')
    if ((await headCommit(this.r.git, target)) !== o.revision.head)
      throw new ChannelError('stale_revision')
    const current = parseStatus(await this.r.git.run(target.path, { kind: 'status' }))
    // The letters stay the same when another client stages other content, so the objects count.
    const entries = await indexEntries(this.r.git, target, paths)
    // From here on nothing is awaited: the caller acts on what these checks saw.
    const rows = paths.flatMap((path) => {
      const seen = o.status.filter((row) => row.path === path),
        now = current.filter((row) => row.path === path)
      if (
        !seen.length ||
        now.length !== seen.length ||
        now.some(
          (row, i) =>
            row.index !== seen[i]!.index ||
            row.worktree !== seen[i]!.worktree ||
            row.original_path !== seen[i]!.original_path
        ) ||
        JSON.stringify(entries.get(path)) !== JSON.stringify(o.snapshot.tracked.get(path) ?? [])
      )
        throw new ChannelError('stale_revision')
      checkObservedPath(target, o.snapshot, path)
      return now.map(({ index, worktree, original_path }) => ({
        path,
        index,
        worktree,
        original_path,
      }))
    })
    return { head: o.revision.head, rows, entries }
  }
  /**
   * Refuses unless what is staged now (under `paths`, or anywhere) is what the caller's
   * observation showed staged: the same changes with the same objects and modes.
   */
  async checkObservedStaged(
    actor: AuthorityContext,
    target: RepositoryTarget,
    observation: string,
    paths?: string[]
  ) {
    this.prune()
    const o = this.observations.get(observation)
    if (!o || o.owner !== actor.installation_id || o.target !== target.worktree_id)
      throw new ChannelError('stale_revision')
    if ((await headCommit(this.r.git, target)) !== o.revision.head)
      throw new ChannelError('stale_revision')
    const within = (name: string) =>
      !paths || paths.some((path) => name === path || name.startsWith(path + '/'))
    // A rename also takes its old path out of the index, wherever the new one is.
    const staged = (rows: Status[]) =>
      rows.filter(
        (row) =>
          !' ?!'.includes(row.index) &&
          (within(row.path) ||
            (row.index === 'R' && !!row.original_path && within(row.original_path)))
      )
    const now = staged(parseStatus(await this.r.git.run(target.path, { kind: 'status' })))
    const entries = await indexEntries(
      this.r.git,
      target,
      now.map((row) => row.path)
    )
    const describe = (rows: Status[], of: Map<string, string[]>) =>
      JSON.stringify(
        rows.map((row) => [row.index, row.path, row.original_path, of.get(row.path) ?? []])
      )
    if (describe(now, entries) !== describe(staged(o.status), o.snapshot.tracked))
      throw new ChannelError('stale_revision')
  }
  /** Tell every reader of this worktree to refresh after a git write. */
  gitChanged(actor: AuthorityContext, target: RepositoryTarget) {
    this.r.core.append(
      'catalog',
      'repository.invalidated',
      { kind: 'installation', installation_id: actor.installation_id },
      {
        project_id: target.project_id,
        worktree_id: target.worktree_id,
        reason: 'reconciliation',
        generation: randomUUID(),
      }
    )
  }
  private checkEdit(target: Target) {
    if (!target.active) throw new ChannelError('stale_resource')
    const config = this.config(target.project_id)
    if (target.kind === 'external') {
      const approval = this.r.core.db
        .prepare('SELECT enabled FROM repository_edit_permissions WHERE worktree_id=?')
        .get(target.worktree_id) as { enabled: number } | undefined
      if (!config.external_read || !approval?.enabled) throw new ChannelError('unauthorized')
    }
  }
  /** `edit` names the repository an edit changes; `slot` is one of the four shared jobs. */
  private acquireRead(timeoutMs = this.r.git.timeoutMs, edit?: string, slot = true): Promise<void> {
    if (this.stopped) return Promise.reject(new ChannelError('resource_busy'))
    return new Promise((resolve, reject) => {
      const remove = () => {
        clearTimeout(timer)
        const index = this.readers.indexOf(reader)
        if (index >= 0) this.readers.splice(index, 1)
      }
      const reader: Waiting = {
        edit,
        slot,
        grant: () => {
          remove()
          if (slot) this.active++
          if (edit !== undefined) this.edits.add(edit)
          resolve()
        },
        cancel: () => {
          remove()
          reject(new ChannelError('resource_busy'))
        },
      }
      const timer = setTimeout(() => {
        remove()
        reject(new ChannelError('git_timeout'))
        this.drainJobs()
      }, timeoutMs)
      this.readers.push(reader)
      this.drainJobs()
    })
  }
  private releaseJob(edit?: string, slot = true) {
    if (slot) this.active--
    if (edit !== undefined) this.edits.delete(edit)
    this.drainJobs()
  }
  // One background lane. Start it only when foreground work has spare capacity.
  // Foreground jobs can use all four slots even during a watcher reconciliation.
  private backgroundActive = 0
  private startBackground() {
    if (this.active >= 4 || this.backgroundActive >= 1) return false
    this.backgroundActive++
    return true
  }
  private endBackground() {
    this.backgroundActive--
  }
  /**
   * Start whatever can run, in arrival order. An edit waiting for its own repository holds back
   * only later edits there: reads and other repositories pass it.
   */
  private drainJobs() {
    if (this.stopped) return
    const waiting = new Set<string>()
    for (const next of [...this.readers]) {
      const { edit } = next
      const free = edit === undefined || (!this.edits.has(edit) && !waiting.has(edit))
      if (free && (!next.slot || this.active < 4)) next.grant()
      else if (edit !== undefined) waiting.add(edit)
    }
  }
  /** The repository a worktree belongs to, for ordering only: it grants and refuses nothing. */
  repositoryKey(id: string) {
    try {
      const target = this.get(id)
      return this.r.projects.get(target.project_id).git_common_dir ?? target.project_id
    } catch {
      return id
    }
  }
  private async editJob<T>(work: () => Promise<T>, repository = '', slot = true) {
    const deadline = Date.now() + 15000
    await this.acquireRead(15000, repository, slot)
    try {
      if (this.stopped) throw new ChannelError('resource_busy')
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new ChannelError('git_timeout')
      return await this.r.git.bounded(remaining, work)
    } finally {
      this.releaseJob(repository, slot)
    }
  }
  /** An edit of the repository `worktree` belongs to, waiting only for earlier edits there. */
  private editIn<T>(worktree: unknown, slot: boolean, work: () => Promise<T>) {
    return this.editJob(work, this.repositoryKey(String(worktree)), slot)
  }
  async prepareEdit(actor: AuthorityContext, id: string, path: string) {
    return this.editIn(id, true, async () => {
      this.r.core.authority.check(actor, 'mutate', id)
      const target = this.get(id)
      const { gitdir, sharedIndex } = await this.exactTarget(target, true)
      this.fileRoot(id)
      if (!path || !safePath(path) || (process.platform === 'win32' && path.includes('\\')))
        throw new ChannelError('unsafe_path')
      const parts = path.split('/')
      const parent = parts.slice(0, -1).join('/')
      const checkParent = () => {
        if (!parent) return
        const directory = existingEntry(parent, () => checkedWorkingPath(target, parent))
        if (directory && pathMetadata(join(directory, '.git')) !== null)
          throw new ChannelError('unsafe_path')
      }
      checkParent()
      const index = sourceMetadata(join(gitdir, 'index'))
      const key = JSON.stringify([id, gitdir, path])
      const checked = this.checkedFileIndexes.get(key)
      this.checkedFileIndexes.delete(key)
      const shared = checked ? this.sharedIndexDigest(sharedIndex) : null
      if (!index || shared === null || checked !== JSON.stringify([index, sharedIndex, shared]))
        await checkIndexedSubmodules(
          this.r.git,
          target,
          parts.map((_, i) => parts.slice(0, i + 1).join('/'))
        )
      const sharedStamp = sharedIndex ? sourceMetadata(sharedIndex) : null
      const checkBoundary = () => {
        if (
          sourceMetadata(join(gitdir, 'index')) !== index ||
          (sharedIndex && sourceMetadata(sharedIndex) !== sharedStamp)
        )
          throw new ChannelError('stale_revision')
        checkParent()
      }
      checkBoundary()
      this.r.core.authority.check(actor, 'mutate', id)
      this.fileRoot(id)
      return checkBoundary
    })
  }
  editing(actor: AuthorityContext, p: Record<string, unknown>, operation?: string) {
    return this.editIn(p.worktree_id, true, async () => {
      const target = await this.validate(this.get(String(p.worktree_id)))
      if (target.kind !== 'external') throw new ChannelError('invalid_params')
      return this.r.core.commitOperation(actor, 'repository.v1.editing', p, operation, () => {
        this.checkPublication(actor, p)
        this.r.core.db
          .prepare(
            'INSERT INTO repository_edit_permissions VALUES(?,?) ON CONFLICT(worktree_id) DO UPDATE SET enabled=excluded.enabled'
          )
          .run(target.worktree_id, p.enabled ? 1 : 0)
        this.r.core.append(
          'catalog',
          'repository.invalidated',
          { kind: 'installation', installation_id: actor.installation_id },
          {
            project_id: target.project_id,
            worktree_id: target.worktree_id,
            reason: 'reconciliation',
            generation: randomUUID(),
          }
        )
        return { worktree_id: target.worktree_id, enabled: Boolean(p.enabled) }
      })
    })
  }
  async mutation(
    actor: AuthorityContext,
    method: string,
    p: Record<string, unknown>,
    operation?: string
  ) {
    if (this.stopped) throw new ChannelError('resource_busy')
    if (method === 'repository.v1.editing') return this.editing(actor, p, operation)
    let result: unknown
    if (method === 'repository.v1.write')
      result = await this.r.mutations.writeRepository(
        actor,
        p as unknown as RepositoryWrite,
        operation
      )
    else if (method === 'repository.v1.restore')
      result = await this.r.mutations.restoreRepository(
        actor,
        p as unknown as RepositoryRestore,
        operation
      )
    else
      result = await this.editIn(p.worktree_id, true, async () => {
        await this.exactTarget(this.get(String(p.worktree_id)))
        this.fileRoot(String(p.worktree_id))
        return this.r.mutations.readRecovery(
          String(p.worktree_id),
          String(p.recovery_path),
          Number(p.offset),
          Number(p.length),
          true
        )
      })
    this.checkPublication(actor, p)
    this.fileRoot(String(p.worktree_id))
    return result
  }
  canPublishInvalidation(data: unknown) {
    try {
      const target = this.get(String((data as { worktree_id: string }).worktree_id))
      const config = this.config(target.project_id)
      return Boolean(target.active && (target.kind !== 'external' || config.external_read))
    } catch {
      return false
    }
  }
  mutationPublication(actor: AuthorityContext, method: string, p: Record<string, unknown>) {
    if (
      ['repository.v1.write', 'repository.v1.restore', 'repository.v1.recovery.read'].includes(
        method
      ) ||
      method.startsWith('repository.v1.file.') ||
      (method.startsWith('repository.v1.git.') && method !== 'repository.v1.git.info')
    ) {
      this.checkPublication(actor, p)
      this.fileRoot(String(p.worktree_id))
    }
  }
  retainEdited(id: string, bytes: Uint8Array) {
    return this.objects.retain(this.get(id), Buffer.from(bytes))
  }
  editedBytes(id: string, content: string) {
    return this.objects.content(this.get(id), content)
  }
  private get(id: string) {
    const row = this.r.core.db
      .prepare('SELECT * FROM repository_targets WHERE worktree_id=?')
      .get(id) as unknown as Target | undefined
    if (!row) throw new ChannelError('not_found')
    return { ...row, readGeneration: this.readGenerations.get(row.project_id) ?? 0 }
  }
  private dropMonitor(id: string) {
    if (this.monitors.has(id)) this.monitorEvictions++
    this.watchProbes.delete(id)
    this.monitors.get(id)?.close()
    this.monitors.delete(id)
    for (const key of this.snapshots.keys())
      if (key.startsWith(id + ':')) this.snapshots.delete(key)
  }
  releaseWatchers(path: string) {
    const rows = this.r.core.db
      .prepare('SELECT worktree_id FROM repository_targets WHERE path=?')
      .all(path) as { worktree_id: string }[]
    for (const { worktree_id } of rows) {
      this.retire(worktree_id)
    }
  }
  private retire(worktree_id: string) {
    for (const [id, subscription] of this.subscriptions)
      if (subscription.target.worktree_id === worktree_id) this.watches.unwatch(id)
    this.dropMonitor(worktree_id)
  }
  private leaseSize(value: object): number {
    // Index-owned arrays are charged once to the separate working-index budget.
    if (this.rowSnapshots.has(value)) return 0
    const known = this.retainedSizes.get(value)
    if (known !== undefined) return known
    const bytes = Buffer.byteLength(
      JSON.stringify(value, (key, v: unknown) =>
        ['snapshot', 'rows', 'files', 'scan'].includes(key)
          ? undefined
          : v instanceof Map
            ? [...v]
            : v instanceof Set
              ? [...v]
              : v
      )
    )
    const shared = value as { rows?: unknown[]; files?: TreeEntry[]; scan?: object }
    const total =
      bytes +
      (shared.rows ? this.leaseSize(shared.rows) : 0) +
      (shared.files ? this.leaseSize(shared.files) : 0) +
      (shared.scan ? this.leaseSize(shared.scan) : 0)
    this.retainedSizes.set(value, total)
    return total
  }
  private restoreBaseline(monitor: WorktreeMonitor, preferred?: WorkingSnapshot) {
    const retained =
      preferred ??
      [
        ...this.snapshots.values(),
        ...[...this.observations.values()].map((o) => o.snapshot),
        ...[...this.cursors.values()].flatMap((c) => [
          this.rowSnapshots.get(c.rows),
          c.scan && this.rowSnapshots.get(c.scan.files),
        ]),
      ].find((s) => s?.monitor === monitor)
    if (retained)
      monitor.capture(retained.stamps, retained.started, retained.boundaries, retained.ignoreStamps)
    else monitor.releaseBaseline()
  }
  private evictSnapshot(snapshot: WorkingSnapshot) {
    for (const probe of this.watchProbes.values()) {
      if (probe.status?.snapshot === snapshot) {
        probe.status.snapshot = undefined
        probe.status.stamps.clear()
        probe.status.probedPath = undefined
      }
      if (probe.stamps === snapshot.stamps) {
        probe.stamps = undefined
        probe.scan = undefined
      }
    }
    for (const [key, state] of this.snapshots) if (state === snapshot) this.snapshots.delete(key)
    for (const [id, observation] of this.observations)
      if (observation.snapshot === snapshot) this.observations.delete(id)
    for (const [id, cursor] of this.cursors)
      if (
        this.rowSnapshots.get(cursor.rows) === snapshot ||
        (cursor.scan && this.rowSnapshots.get(cursor.scan.files) === snapshot)
      )
        this.cursors.delete(id)
    if (snapshot.monitor.ownsBaseline(snapshot.stamps)) this.restoreBaseline(snapshot.monitor)
  }
  private pruneIndexes(keep?: WorkingSnapshot) {
    // Count even old indexes retained only by a lease, once per shared snapshot.
    const cached = new Set(this.snapshots.values())
    const states = new Set(cached)
    for (const observation of this.observations.values()) states.add(observation.snapshot)
    for (const cursor of this.cursors.values()) {
      const state = this.rowSnapshots.get(cursor.rows)
      const scan = cursor.scan && this.rowSnapshots.get(cursor.scan.files)
      if (state) states.add(state)
      if (scan) states.add(scan)
    }
    let bytes = [...states].reduce((sum, state) => sum + this.retainedSizes.get(state)!, 0)
    const oldest = [...states]
      .filter((state) => state !== keep)
      .sort((a, b) => Number(cached.has(a)) - Number(cached.has(b)))
    for (const state of oldest) {
      if (bytes <= 32 * 1024 * 1024) break
      this.evictSnapshot(state)
      bytes -= this.retainedSizes.get(state)!
    }
  }
  private hasActiveWatch(worktree: string) {
    return [...this.subscriptions.values()].some(
      (lease) => lease.target.worktree_id === worktree && lease.expires >= Date.now()
    )
  }
  private prune(keep?: WorkingSnapshot) {
    for (const [id, monitor] of this.monitors)
      if (monitor.touched + ttl < Date.now() && !this.hasActiveWatch(id)) this.dropMonitor(id)
    for (const map of [this.observations, this.cursors, this.revisions.comparisons]) {
      for (const [key, value] of map) if (value.expires < Date.now()) map.delete(key)
      let bytes = [...map.values()].reduce((sum, value) => sum + this.leaseSize(value), 0)
      while (map.size >= 128 || bytes > 8 * 1024 * 1024) {
        const key = map.keys().next().value!
        bytes -= this.leaseSize(map.get(key)!)
        map.delete(key)
      }
    }
    this.pruneIndexes(keep)
  }
  private page(
    actor: AuthorityContext,
    method: string,
    p: Record<string, unknown>,
    rows: unknown[],
    extra: Record<string, unknown> = {},
    omissions: string[] = [],
    scan?: Continuation['scan']
  ) {
    this.prune()
    const target = String(p.worktree_id ?? p.project_id),
      key = queryKey(method, p)
    let offset = 0
    if (p.cursor) {
      const saved = this.cursors.get(String(p.cursor))
      if (
        !saved ||
        saved.owner !== actor.installation_id ||
        saved.target !== target ||
        saved.key !== key
      )
        throw new ChannelError('stale_cursor')
      rows = saved.rows
      offset = saved.offset
      extra = saved.extra
      omissions = saved.omissions
      scan = saved.scan
    }
    const entries: unknown[] = []
    let bytes = Buffer.byteLength(JSON.stringify(extra)) + 1024
    for (const row of rows.slice(offset, offset + Number(p.limit ?? p.count ?? 256))) {
      const size = Buffer.byteLength(JSON.stringify(row)) + 1
      if (bytes + size > 32768) {
        if (!entries.length) throw new ChannelError('output_limit')
        break
      }
      entries.push(row)
      bytes += size
    }
    offset += entries.length
    let cursor: string | null = null
    if (offset < rows.length || scan) {
      cursor = randomUUID()
      const continuation = {
        owner: actor.installation_id,
        target,
        key,
        rows,
        offset,
        expires: Date.now() + ttl,
        extra,
        omissions,
        scan,
      }
      if (this.leaseSize(continuation) > 8 * 1024 * 1024) throw new ChannelError('output_limit')
      this.cursors.set(cursor, continuation)
      this.prune()
    }
    const result = { ...extra, entries, cursor, incomplete: omissions.length > 0, omissions }
    const parent = this.directTreeParents.get(rows)
    if (parent) this.directTreeParents.set(result, parent)
    return result
  }
  private continuation(actor: AuthorityContext, method: string, p: Record<string, unknown>) {
    if (!p.cursor) return undefined
    return this.page(actor, method, p, [])
  }
  private readonly catalogRecords = new Map<
    string,
    {
      bytes: Buffer
      records: GitWorktree[]
      page?: { key: string; entries: WorktreeEntry[] }
    }
  >()

  private catalogKey(actor: AuthorityContext, p: Record<string, unknown>, records: GitWorktree[]) {
    const project = String(p.project_id)
    const db = this.r.core.db
    return hash(
      JSON.stringify([
        Boolean(p.include_identity),
        this.config(project).external_read,
        db.prepare('SELECT body FROM workspaces WHERE project_id=? ORDER BY rowid').all(project),
        db
          .prepare(
            'SELECT * FROM repository_targets WHERE project_id=? AND active=1 ORDER BY rowid'
          )
          .all(project),
        p.include_selection
          ? db
              .prepare(
                'SELECT worktree_id,listed FROM repository_selections WHERE project_id=? AND installation_id=? ORDER BY worktree_id'
              )
              .all(project, actor.installation_id)
          : null,
        records.map((record) => {
          try {
            return targetFingerprint(record.path)
          } catch {
            return null
          }
        }),
      ])
    )
  }

  private async catalog(actor: AuthorityContext, method: string, p: Record<string, unknown>) {
    const project = this.r.projects.get(String(p.project_id)),
      config = this.config(project.project_id),
      readGeneration = this.readGenerations.get(project.project_id) ?? 0
    await this.r.projects.available(project)
    if (!project.git_common_dir) throw new ChannelError('git_required')
    const known = this.r.core.db.prepare(
      "SELECT body FROM workspaces WHERE project_id=? AND json_extract(body,'$.path')=? AND state!='removed' ORDER BY (state='ready') DESC, rowid ASC LIMIT 1"
    )
    // Only records already present before this Git scan may be retired by its snapshot.
    const workspaceCandidates = this.r.workspaces.reconciliationCandidates(project.project_id)
    const targetCandidates = new Set(
      (
        this.r.core.db
          .prepare('SELECT worktree_id FROM repository_targets WHERE project_id=? AND active=1')
          .all(project.project_id) as { worktree_id: string }[]
      ).map((row) => row.worktree_id)
    )
    const bytes = await this.r.git.run(project.root_path, { kind: 'worktrees' })
    let snapshot = this.catalogRecords.get(project.project_id)
    if (!snapshot?.bytes.equals(bytes)) {
      const records = parseGitWorktrees(bytes)
      if (records.length > 1024) throw new ChannelError('scan_limit')
      snapshot = { bytes, records }
      this.catalogRecords.set(project.project_id, snapshot)
      if (this.catalogRecords.size > 32)
        this.catalogRecords.delete(this.catalogRecords.keys().next().value!)
    }
    // Porcelain retains logical paths when an ancestor symlink is redirected.
    const records = snapshot.records.map((record) => {
      try {
        return { ...record, path: canonicalGitPath(record.path) }
      } catch {
        return record
      }
    })
    const lazy = p.include_dirty === false
    if (lazy && snapshot.page?.key === this.catalogKey(actor, p, records))
      return this.catalogPage(actor, method, p, snapshot.page.entries, readGeneration)

    this.r.workspaces.reconcile(
      project.project_id,
      new Set(records.map((r) => r.path)),
      workspaceCandidates
    )
    const entries: WorktreeEntry[] = []
    let dirtyChecks = 0
    let boundWorkspace = false
    const seen = new Set<string>()
    for (const record of records) {
      if (seen.has(record.path)) continue
      seen.add(record.path)
      const row = known.get(project.project_id, record.path) as { body: string } | undefined
      const w = row ? WorkspaceSchema.parse(JSON.parse(row.body)) : undefined
      const kind = w?.kind ?? 'external'
      let availability: WorktreeEntry['availability'] = record.bare ? 'bare' : 'available',
        fingerprint = ''
      try {
        fingerprint = targetFingerprint(record.path)
        if (realpathSync(record.path) !== record.path || lstatSync(record.path).isSymbolicLink())
          availability = 'unavailable'
      } catch {
        availability = record.bare ? 'bare' : 'missing'
      }
      let target = this.r.core.db
        .prepare(
          'SELECT * FROM repository_targets WHERE project_id=? AND path=? AND active=1 ORDER BY rowid DESC LIMIT 1'
        )
        .get(project.project_id, record.path) as unknown as Target | undefined
      let inspectedWorkspace = false
      if (
        (w?.kind === 'managed' || w?.kind === 'root') &&
        (!target || !target.fingerprint) &&
        availability === 'available'
      ) {
        try {
          boundWorkspace = true
          await this.r.workspaces.bound(w)
          inspectedWorkspace = true
          target = this.r.core.db
            .prepare(
              'SELECT * FROM repository_targets WHERE workspace_id=? AND active=1 ORDER BY rowid DESC LIMIT 1'
            )
            .get(w.workspace_id) as unknown as Target | undefined
        } catch {
          availability = 'unavailable'
        }
      }
      if (
        target &&
        !target.fingerprint &&
        fingerprint &&
        availability === 'available' &&
        ((kind !== 'managed' && kind !== 'root') || inspectedWorkspace)
      ) {
        this.r.core.db
          .prepare('UPDATE repository_targets SET fingerprint=? WHERE worktree_id=?')
          .run(fingerprint, target.worktree_id)
        target.fingerprint = fingerprint
      }
      if (target && fingerprint && target.fingerprint !== fingerprint) {
        if (kind === 'external' && target.fingerprint.startsWith('v2:')) {
          // A replacement at the same path must receive a fresh authority ID.
          this.r.core.db
            .prepare('UPDATE repository_targets SET active=0 WHERE worktree_id=?')
            .run(target.worktree_id)
          target = undefined
        } else availability = 'unavailable'
      }
      if (!target) {
        if (kind === 'external' && !config.external_read) continue
        // An uninspected workspace has an unknown pin, never a trusted new identity.
        if ((kind === 'managed' || kind === 'root') && !inspectedWorkspace) fingerprint = ''
        target = {
          worktree_id: randomUUID(),
          project_id: project.project_id,
          path: record.path,
          kind,
          workspace_id: w?.workspace_id ?? null,
          fingerprint,
          active: 1,
        }
        this.r.core.db
          .prepare('INSERT INTO repository_targets VALUES(?,?,?,?,?,?,?)')
          .run(
            target.worktree_id,
            target.project_id,
            target.path,
            target.kind,
            target.workspace_id,
            target.fingerprint,
            1
          )
      } else if (target.workspace_id !== (w?.workspace_id ?? null) || target.kind !== kind) {
        // Workspace state can change without changing the directory's fingerprint.
        // Repair old links too, including catalogues created before duplicate creates were fenced.
        target.workspace_id = w?.workspace_id ?? null
        target.kind = kind
        this.r.core.db
          .prepare('UPDATE repository_targets SET workspace_id=?,kind=? WHERE worktree_id=?')
          .run(target.workspace_id, target.kind, target.worktree_id)
      }
      if (kind === 'external' && !config.external_read) continue
      const listed =
        kind === 'root' ||
        Boolean(
          (
            this.r.core.db
              .prepare(
                'SELECT listed FROM repository_selections WHERE installation_id=? AND project_id=? AND worktree_id=?'
              )
              .get(actor.installation_id, project.project_id, target.worktree_id) as
              { listed: number } | undefined
          )?.listed ?? (kind === 'managed' ? 1 : 0)
        )
      let dirty: boolean | null = null
      if (
        p.include_dirty !== false &&
        listed &&
        availability === 'available' &&
        dirtyChecks++ < 64
      ) {
        try {
          await this.validate(target)
          dirty =
            (await this.r.git.run(target.path, { kind: 'status', untracked: 'normal' })).length > 0
        } catch (error) {
          if (error instanceof ChannelError && ['git_timeout', 'output_limit'].includes(error.code))
            dirtyChecks = 64
          else availability = 'unavailable'
        }
      }
      entries.push({
        worktree_id: target.worktree_id,
        project_id: project.project_id,
        workspace_id: target.workspace_id,
        kind,
        path_label: basename(record.path),
        ...(p.include_identity && availability === 'available'
          ? {
              identity: {
                canonical_path: target.path,
                fingerprint: wireFingerprint(target.fingerprint),
              },
            }
          : {}),
        branch: record.branch,
        detached: record.detached,
        head: record.head && !/^0+$/.test(record.head) ? record.head : null,
        availability,
        locked: record.locked,
        prunable: record.prunable,
        dirty,
        ...(p.include_selection ? { listed } : {}),
      })
    }
    // Removed records cannot retain read authority even if a directory remains at the old path.
    const old = this.r.core.db
      .prepare('SELECT * FROM repository_targets WHERE project_id=? AND active=1')
      .all(project.project_id) as unknown as Target[]
    for (const t of old)
      if (targetCandidates.has(t.worktree_id) && !seen.has(t.path))
        this.r.core.db
          .prepare('UPDATE repository_targets SET active=0 WHERE worktree_id=?')
          .run(t.worktree_id)
    entries.sort((a, b) => (a.kind === 'root' ? 0 : 1) - (b.kind === 'root' ? 0 : 1))
    const page = this.catalogPage(actor, method, p, entries, readGeneration)
    if (
      lazy &&
      !boundWorkspace &&
      !old.some((target) => !seen.has(target.path) && !targetCandidates.has(target.worktree_id)) &&
      [...this.r.workspaces.reconciliationCandidates(project.project_id)].every((id) =>
        workspaceCandidates.has(id)
      )
    )
      snapshot.page = { key: this.catalogKey(actor, p, records), entries }
    return page
  }
  private catalogPage(
    actor: AuthorityContext,
    method: string,
    p: Record<string, unknown>,
    entries: WorktreeEntry[],
    readGeneration: number
  ) {
    const project = String(p.project_id)
    // Refuse stale external visibility before returning or retaining any page.
    if (
      entries.some((entry) => entry.kind === 'external') &&
      (!this.config(project).external_read ||
        readGeneration !== (this.readGenerations.get(project) ?? 0))
    )
      throw new ChannelError('unauthorized')
    const resumed = this.continuation(actor, method, p)
    // Pages retain a catalogue snapshot. Volatile metadata must not invalidate it;
    // only membership or ordering changes do. Authority is checked independently.
    if (resumed) {
      const saved = this.cursors.get(String(p.cursor))!
      const ids = (rows: unknown[]) => rows.map((row) => (row as WorktreeEntry).worktree_id)
      if (JSON.stringify(ids(saved.rows)) !== JSON.stringify(ids(entries)))
        throw new ChannelError('stale_cursor')
      return resumed
    }
    return this.page(actor, method, p, entries)
  }
  /** Startup and protected owner CLI inspection. Never starts or repeats a removal. */
  recoverDeletions(operation?: string, installation?: string) {
    return this.deletions.recoverDeletions(operation, installation)
  }
  deleteWorktree(actor: AuthorityContext, p: Record<string, unknown>, operation?: string) {
    return this.deletions.deleteWorktree(actor, p, operation)
  }
  checkDeletionPublication(actor: AuthorityContext, p: Record<string, unknown>) {
    const target = this.get(String(p.worktree_id))
    this.r.core.authority.check(actor, 'publish', target.worktree_id)
    this.checkRead(target)
  }
  async select(actor: AuthorityContext, p: Record<string, unknown>, operation?: string) {
    const target = await this.validate(this.get(String(p.worktree_id)))
    if (target.project_id !== p.project_id || (target.kind === 'root' && !p.listed))
      throw new ChannelError('invalid_params')
    return this.r.core.commitOperation(actor, 'project.worktree_selection', p, operation, () => {
      this.checkPublication(actor, { worktree_id: target.worktree_id })
      this.r.core.db
        .prepare(
          'INSERT INTO repository_selections VALUES(?,?,?,?) ON CONFLICT(installation_id,project_id,worktree_id) DO UPDATE SET listed=excluded.listed'
        )
        .run(actor.installation_id, target.project_id, target.worktree_id, p.listed ? 1 : 0)
      const result = {
        project_id: target.project_id,
        worktree_id: target.worktree_id,
        listed: Boolean(p.listed),
      }
      this.r.core.append(
        'catalog',
        'project.worktree_selection.changed',
        { kind: 'installation', installation_id: actor.installation_id },
        result
      )
      return result
    })
  }
  private async monitor(target: Target) {
    let monitor = this.monitors.get(target.worktree_id)
    if (!monitor) {
      const gitdir = await this.r.git.text(target.path, { kind: 'directory' })
      monitor = this.monitors.get(target.worktree_id)
      if (!monitor) {
        // A workspace with several repositories and linked worktrees should not
        // reopen native watches and rescan indexes on every panel refresh.
        while (this.monitors.size >= 32) {
          // There are at most 16 active watch leases, so a cache victim is available.
          const id = [...this.monitors.keys()].find((key) => !this.hasActiveWatch(key))!
          this.dropMonitor(id)
        }
        if (this.stopped) throw new ChannelError('resource_busy')
        this.checkRead(target)
        monitor = new WorktreeMonitor(
          target.path,
          gitdir,
          this.r.projects.get(target.project_id).git_common_dir!,
          this.r.watchers.watch
        )
        this.monitors.set(target.worktree_id, monitor)
        this.monitorStarts++
      }
    }
    monitor.retryWatches()
    monitor.touched = Date.now()
    this.monitors.delete(target.worktree_id)
    this.monitors.set(target.worktree_id, monitor)
    return monitor
  }
  private async configureMonitor(target: Target, monitor: WorktreeMonitor) {
    if (!monitor.needsConfiguration()) return
    for (let attempt = 0; attempt < 3; attempt++) {
      const sources = await this.r.git.excludeSources(target.path)
      monitor.configure(sources)
      const confirmed = await this.r.git.excludeSources(target.path)
      if (!monitor.needsConfiguration() && JSON.stringify(sources) === JSON.stringify(confirmed))
        return
      monitor.configurationStale()
    }
    throw new ChannelError('stale_revision')
  }
  private async workingState(
    target: Target,
    includeIgnored = false,
    retries = 2,
    scope = ''
  ): Promise<WorkingSnapshot> {
    const monitor = await this.monitor(target)
    await this.configureMonitor(target, monitor)
    const signature = monitor.signature(includeIgnored)
    const started = Date.now()
    const key = target.worktree_id + ':' + includeIgnored + (scope ? ':' + scope : '')
    const cached = this.snapshots.get(key)
    if (monitor.reliable && cached?.signature === signature) {
      // Explicitly creating a fresh repository observation reconciles its known
      // metadata, including same-turn tracked edits before filesystem delivery.
      // Item/page reads never enter this route or enumerate the shared index.
      let membershipUnchanged = true
      let checked = 0
      for (const [path, stamp] of cached.stamps) {
        if (++checked % 512 === 0) await setImmediate()
        if (pathMetadata(join(target.path, path)) !== stamp) {
          membershipUnchanged = false
          break
        }
      }
      const ignoresUnchanged = [...cached.ignoreStamps].every(
        ([path, stamp]) => sourceMetadata(path) === stamp
      )
      if (
        membershipUnchanged &&
        ignoresUnchanged &&
        monitor.signature(includeIgnored) === signature
      )
        return cached
      monitor.generation++
      return this.workingState(target, includeIgnored, retries, scope)
    }
    const scan = await scanWorktree(this.r.git, target, includeIgnored, scope)
    if (!scan) {
      if (retries) return this.workingState(target, includeIgnored, retries - 1, scope)
      throw new ChannelError('stale_revision')
    }
    const { files, children, stamps, ignoreStamps } = scan
    for (const rows of children.values())
      this.retainedSizes.set(rows, Buffer.byteLength(JSON.stringify(rows)))
    this.retainedSizes.set(files, Buffer.byteLength(JSON.stringify(files)))
    const boundaries = files
      .filter((file) => file.kind === 'submodule' || file.kind === 'symlink')
      .map((file) => file.path)
    monitor.capture(stamps, started, boundaries, ignoreStamps)
    if (monitor.reliable && monitor.signature(includeIgnored) !== signature) {
      if (retries) {
        try {
          return await this.workingState(target, includeIgnored, retries - 1, scope)
        } catch (error) {
          this.restoreBaseline(monitor)
          throw error
        }
      }
      this.restoreBaseline(monitor)
      throw new ChannelError('stale_revision')
    }
    const snapshot: WorkingSnapshot = {
      ...scan,
      scope,
      signature,
      reliableAtCapture: monitor.reliable,
      monitor,
      started,
      boundaries,
      // A hint invalidates the fast cache, but is not itself a filesystem change.
      // Unreliable watchers must compare the rescan's metadata, not its hint counter.
      fingerprint: hash(
        JSON.stringify([
          scan.head,
          scan.status,
          [...stamps],
          [...ignoreStamps],
          JSON.parse(signature).slice(1),
        ])
      ),
    }
    const footprint =
      this.retainedSizes.get(files)! +
      Buffer.byteLength(JSON.stringify([...stamps])) +
      Buffer.byteLength(JSON.stringify([...scan.tracked])) +
      Buffer.byteLength(JSON.stringify([...ignoreStamps])) +
      Buffer.byteLength(JSON.stringify(scan.status))
    if (footprint > 32 * 1024 * 1024) {
      this.restoreBaseline(monitor)
      throw new ChannelError('scan_limit')
    }
    if (cached?.fingerprint === snapshot.fingerprint && cached.monitor === monitor) {
      // The fingerprint leaves out the hint counter, so the rescan that proved nothing visible
      // changed also re-arms the reused snapshot: its signature and capture time are this scan's.
      cached.signature = snapshot.signature
      cached.reliableAtCapture = snapshot.reliableAtCapture
      cached.started = snapshot.started
      this.restoreBaseline(monitor, cached)
      return cached
    }
    this.retainedSizes.set(snapshot, footprint)
    this.rowSnapshots.set(files, snapshot)
    for (const rows of children.values()) this.rowSnapshots.set(rows, snapshot)
    this.snapshots.set(key, snapshot)
    this.pruneIndexes(snapshot)
    return snapshot
  }
  private async changeDetails(target: Target, rows: Status[], tracked: Map<string, string[]>) {
    let bytes = 0
    const detailed: Status[] = []
    for (const row of rows) {
      const conflict = ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(row.index + row.worktree)
      const untracked = row.index === '?'
      const staged = !untracked && row.index !== ' '
      const unstaged = untracked || row.worktree !== ' '
      const kind = conflict
        ? 'conflict'
        : untracked
          ? 'A'
          : /R/.test(row.index + row.worktree)
            ? 'R'
            : /D/.test(row.index + row.worktree)
              ? 'D'
              : /A/.test(row.index + row.worktree)
                ? 'A'
                : 'M'
      const stage = conflict
        ? 'unstaged'
        : staged && unstaged
          ? 'partly'
          : staged
            ? 'staged'
            : 'unstaged'
      let content: string | null = null
      try {
        const parent = row.path.includes('/') ? row.path.slice(0, row.path.lastIndexOf('/')) : ''
        checkedPath(target, parent)
        const full = join(target.path, row.path),
          s = lstatSync(full)
        if (s.isFile() && bytes + s.size <= 16 * 1024 * 1024) {
          const result = readWorktreeFile(target, row.path, 16 * 1024 * 1024)
          if (result.bytes) {
            content = hash(result.bytes)
            bytes += result.bytes.length
          }
        } else content = metadata(full)
      } catch (e) {
        if (e instanceof ChannelError && e.code === 'stale_revision') throw e
        content = null
      }
      const fingerprint = hash(JSON.stringify([row, tracked.get(row.path) ?? [], content]))
      const old = this.r.core.db
        .prepare(
          'SELECT fingerprint,body FROM repository_change_stamps WHERE worktree_id=? AND path=?'
        )
        .get(target.worktree_id, row.path) as { fingerprint: string; body: string } | undefined
      const detail =
        old?.fingerprint === fingerprint
          ? (JSON.parse(old.body) as Record<string, unknown>)
          : {
              kind,
              stage,
              change_id: randomUUID(),
              changed_at: new Date().toISOString(),
              time_basis: 'observed',
            }
      this.r.core.db
        .prepare(
          'INSERT INTO repository_change_stamps VALUES(?,?,?,?) ON CONFLICT(worktree_id,path) DO UPDATE SET fingerprint=excluded.fingerprint,body=excluded.body'
        )
        .run(target.worktree_id, row.path, fingerprint, JSON.stringify(detail))
      detailed.push({ ...row, ...detail })
    }
    // A clean interval separates successive changes, even if bytes later match an old edit.
    const dirty = new Set(rows.map((row) => row.path))
    for (const row of this.r.core.db
      .prepare('SELECT path FROM repository_change_stamps WHERE worktree_id=?')
      .all(target.worktree_id) as { path: string }[])
      if (!dirty.has(row.path))
        this.r.core.db
          .prepare('DELETE FROM repository_change_stamps WHERE worktree_id=? AND path=?')
          .run(target.worktree_id, row.path)
    return detailed
  }
  private async observation(
    actor: AuthorityContext,
    target: Target,
    revision: RepositoryRevision,
    directIgnored = false
  ) {
    if (revision.kind !== 'working') throw new ChannelError('invalid_revision')
    this.prune()
    const o = this.observations.get(revision.observation_id)
    if (
      !o ||
      o.owner !== actor.installation_id ||
      o.target !== target.worktree_id ||
      JSON.stringify(o.revision) !== JSON.stringify(revision)
    )
      throw new ChannelError('stale_revision')
    o.snapshot.monitor.touched = Date.now()
    if (o.snapshot.monitor.closed) throw new ChannelError('stale_revision')
    // Reliable hints still fence the observation. Exact ignored reads only skip
    // the full-scan fallback when watchers are broken; they fence path metadata below.
    // A snapshot captured before watcher readiness has no reliable hint history.
    // Startup alone moves the signature; validate disk state before adopting the
    // reliable fast path, just as while the watcher was still starting.
    if (o.snapshot.monitor.reliable && o.snapshot.reliableAtCapture) {
      if (o.snapshot.monitor.signature(o.includeIgnored) !== o.snapshot.signature)
        throw new ChannelError('stale_revision')
    } else if (
      (!directIgnored || o.snapshot.monitor.reliable) &&
      (await this.workingState(target, o.includeIgnored, 2, o.snapshot.scope)).fingerprint !==
        o.fingerprint
    )
      throw new ChannelError('stale_revision')
    return o
  }
  private async blob(actor: AuthorityContext, target: Target, p: Record<string, unknown>) {
    const result = await this.revisions.blobBytes(
      actor,
      target,
      p.revision as RepositoryRevision,
      String(p.path),
      p.larger ? 16 * 1024 * 1024 : 1024 * 1024,
      Boolean(p.include_ignored)
    )
    if ((p.revision as RepositoryRevision).kind === 'working') {
      const probe = this.watchProbe(target.worktree_id)
      probe.recent.delete(String(p.path))
      probe.recent.add(String(p.path))
      // The protocol has no tab-close signal. Retain a bounded working-file read set;
      // older reads still participate in the rotating safety scan and native hints.
      while (probe.recent.size > 128) probe.recent.delete(probe.recent.values().next().value!)
    }
    let binary = false
    if (result.bytes) {
      try {
        decodeGit(result.bytes)
        binary = result.bytes.includes(0)
      } catch {
        binary = true
      }
    }
    return {
      content_id: result.bytes ? this.objects.retain(target, result.bytes) : null,
      size: result.size,
      binary,
      requires_larger_load: result.size > 1024 * 1024 && !p.larger,
      too_large: result.size > 16 * 1024 * 1024,
    }
  }
  private async changeBaseline(target: Target) {
    const snapshot = await this.workingState(target)
    const [generation, ...dependencies] = JSON.parse(snapshot.signature) as [
      number,
      ...[string, string | null][],
    ]
    this.watchProbe(target.worktree_id).status = {
      snapshot,
      fingerprint: snapshot.fingerprint,
      generation,
      dependencies: JSON.stringify(dependencies),
      stamps: new Map(),
    }
    return baselineOf(snapshot, snapshot.monitor.gitdir)
  }
  private watchedStatus(target: Target, snapshot: WorkingSnapshot) {
    const status = this.watchProbe(target.worktree_id).status
    if (
      status?.snapshot === snapshot &&
      snapshot.monitor.ownsBaseline(snapshot.stamps) &&
      status.dependencies === JSON.stringify(snapshot.monitor.dependencies())
    )
      return status
    return undefined
  }
  private async trackedFileChanges(
    target: Target,
    baseline: ChangeBaseline
  ): Promise<TrackedFileChange[] | undefined> {
    const snapshot = this.snapshots.get(target.worktree_id + ':false')
    if (!snapshot || baseline.duplicateStatus?.size) return
    const status = this.watchedStatus(target, snapshot)
    if (!status) return
    const monitor = snapshot.monitor
    const generation = monitor.visibleGeneration
    const paths =
      generation === status.generation && status.probedPath
        ? [status.probedPath]
        : snapshot.reliableAtCapture
          ? monitor.pathsSince(status.generation)
          : undefined
    if (
      !paths?.length ||
      status.stamps.size + paths.length > 1024 ||
      Buffer.byteLength(paths.join('\0')) > 8192
    )
      return
    // A standalone content edit cannot rewrite another row in this subset. Staged
    // changes, missing paths and rename/copy detection need the complete Git comparison.
    if (
      [...baseline.status.values()].some(
        (row) => row.index !== '?' && (row.index !== ' ' || row.worktree !== 'M')
      )
    )
      return
    const files = new Map<string, TrackedFileChange>()
    for (const path of paths) {
      const tracked = snapshot.tracked.get(path)
      if (
        !safePath(path) ||
        (process.platform === 'win32' && path.includes('\\')) ||
        ['.gitignore', '.gitattributes', '.gitmodules'].includes(basename(path)) ||
        baseline.entries.get(path)?.entry.kind !== 'file' ||
        tracked?.length !== 1 ||
        !/^100(?:644|755) [a-f0-9]+ 0\t/.test(tracked[0]!)
      )
        return
      try {
        const full = checkedWorkingPath(target, path)
        const info = lstatSync(full)
        if (!info.isFile()) return
        files.set(path, { path, stamp: statMetadata(info), size: info.size, status: null })
      } catch {
        return
      }
    }
    const rows = parseStatus(
      await this.r.git.run(target.path, { kind: 'status', trackedPaths: paths })
    )
    if (generation !== monitor.visibleGeneration || this.watchedStatus(target, snapshot) !== status)
      return
    for (const row of rows) {
      const file = files.get(row.path)
      if (!file || row.index !== ' ' || row.worktree !== 'M') return
      file.status = row
    }
    for (const file of files.values())
      if (pathMetadata(join(target.path, file.path)) !== file.stamp) return
    for (const file of files.values()) status.stamps.set(file.path, file.stamp)
    status.probedPath = undefined
    status.generation = generation
    return [...files.values()]
  }
  private watchProbe(worktree: string) {
    let probe = this.watchProbes.get(worktree)
    if (!probe) {
      probe = { recent: new Set<string>() }
      this.watchProbes.set(worktree, probe)
      if (this.watchProbes.size > 32)
        for (const key of this.watchProbes.keys()) {
          if ([...this.subscriptions.values()].some((lease) => lease.target.worktree_id === key))
            continue
          this.watchProbes.delete(key)
          break
        }
    }
    return probe
  }
  /** Bounded, shared safety net for lost native hints. Never enumerate ignored output. */
  private watchNeedsReconcile(target: Target) {
    const snapshot = this.snapshots.get(target.worktree_id + ':false')
    const probe = this.watchProbe(target.worktree_id)
    const published = probe.status
    const monitor = this.monitors.get(target.worktree_id)
    // Eviction drops the heavy snapshot, but keeps the last published identity.
    // A changed dependency or generation can rehydrate it; an idle poll cannot.
    if (!published || !monitor || monitor.closed) return false
    if (
      published.generation !== monitor.visibleGeneration ||
      published.dependencies !== JSON.stringify(monitor.dependencies())
    )
      return true
    if (!snapshot) return false
    if (snapshot.fingerprint !== published.fingerprint) return true
    const status = this.watchedStatus(target, snapshot)
    if (status?.probedPath) return true
    const changed = (path: string, stamp: string | null) => {
      if (pathMetadata(join(target.path, path)) === (status?.stamps.get(path) ?? stamp))
        return false
      // Remember the exact path so a lost notification can still use a scoped read.
      if (status) status.probedPath = path
      return true
    }
    for (const path of probe.recent)
      if (snapshot.stamps.has(path) && changed(path, snapshot.stamps.get(path) ?? null)) return true
    if (probe.stamps !== snapshot.stamps) {
      probe.stamps = snapshot.stamps
      probe.scan = snapshot.stamps.entries()
    }
    // Bound idle work independently of repository size. A full traversal progresses over
    // many ticks; recently read working files are checked on every tick above.
    // At 200 ms per tick, 51 paths preserve the previous 256-path-per-second budget.
    for (let i = 0; i < 51; i++) {
      const next = probe.scan!.next()
      if (next.done) {
        probe.scan = snapshot.stamps.entries()
        break
      }
      const [path, stamp] = next.value
      if (changed(path, stamp)) return true
    }
    return false
  }
  private async watchFingerprint(target: Target, changes = false) {
    const monitor = await this.monitor(target)
    await this.configureMonitor(target, monitor)
    if (changes) return { cheap: monitor.signature(), refs: [] }
    const refs = [
      (await this.r.git.run(target.path, { kind: 'refs' })).toString('base64'),
      (await this.r.git.run(target.path, { kind: 'worktrees' })).toString('base64'),
    ]
    return {
      cheap: hash(
        JSON.stringify([
          monitor.reliable ? monitor.signature() : (await this.workingState(target)).fingerprint,
          ...refs,
        ])
      ),
      refs,
    }
  }
  /**
   * The monitor's signature moves on things no reader sees: an index rewritten by another
   * tool's `git status`, ignored files, a directory's time after a temporary file came and
   * went. Only HEAD, the visible files with their stamps, their states and the refs count.
   */
  private async watchVisible(target: Target, watched: { cheap: string; refs: string[] }) {
    let snapshot: WorkingSnapshot
    try {
      snapshot = await this.workingState(target)
    } catch (error) {
      // Too large or too busy to enumerate: every hint counts, as before.
      if (error instanceof ChannelError && ['scan_limit', 'stale_revision'].includes(error.code))
        return watched.cheap
      throw error
    }
    return hash(
      JSON.stringify([
        snapshot.head,
        snapshot.status,
        snapshot.files.map((file) => [
          file.path,
          file.kind,
          file.oid,
          snapshot.stamps.get(file.path),
        ]),
        ...watched.refs,
      ])
    )
  }
  private subscribe(...args: Parameters<RepositoryWatches['subscribe']>) {
    return this.watches.subscribe(...args)
  }
  request(actor: AuthorityContext, method: string, p: Record<string, unknown>): Promise<unknown> {
    // The injected runner controls the whole-read budget as well as individual
    // Git processes. Normal construction still uses 15s; search/blame keep their
    // separate, tighter execution budgets below. Queue time consumes this budget.
    return this.r.git.bounded(this.r.git.timeoutMs, () => this.dispatch(actor, method, p))
  }
  private async dispatch(
    actor: AuthorityContext,
    method: string,
    p: Record<string, unknown>
  ): Promise<unknown> {
    if (this.stopped) throw new ChannelError('resource_busy')
    this.r.core.authority.check(actor, 'resource', String(p.worktree_id ?? p.project_id))
    await this.acquireRead()
    try {
      if (this.stopped) throw new ChannelError('resource_busy')
      this.r.core.authority.check(actor, 'resource', String(p.worktree_id ?? p.project_id))
      let result: unknown
      if (method === 'repository.v1.worktrees') result = await this.catalog(actor, method, p)
      else if (method === 'repository.v1.worktree.get' || method === 'repository.v1.current') {
        const target = this.get(String(p.worktree_id))
        if (p.project_id && p.project_id !== target.project_id)
          throw new ChannelError('stale_resource')
        const { gitdir, sharedIndex } = await this.exactTarget(
          target,
          method === 'repository.v1.current'
        )
        if (method === 'repository.v1.worktree.get') {
          result = {
            worktree_id: target.worktree_id,
            project_id: target.project_id,
            workspace_id: target.workspace_id,
            kind: target.kind,
            path_label: basename(target.path),
            identity: {
              canonical_path: target.path,
              fingerprint: wireFingerprint(target.fingerprint),
            },
          }
        } else {
          result = await this.currentFile(
            target,
            gitdir,
            String(p.path),
            Boolean(p.include_ignored),
            sharedIndex
          )
        }
        this.checkRead(target)
      } else {
        const target = await this.validate(this.get(String(p.worktree_id)))
        const revision = p.revision as RepositoryRevision | undefined
        const directIgnored =
          revision?.kind === 'working' &&
          ['repository.v1.blob', 'repository.v1.tree'].includes(method) &&
          (Boolean(p.include_ignored) ||
            Boolean(this.observations.get(revision.observation_id)?.includeIgnored))
        if (revision?.kind === 'working')
          await this.observation(actor, target, revision, directIgnored)
        switch (method) {
          case 'repository.v1.editing.get': {
            let enabled = true
            try {
              this.fileRoot(target.worktree_id)
            } catch (error) {
              if (error instanceof ChannelError && error.code === 'unauthorized') enabled = false
              else throw error
            }
            result = { worktree_id: target.worktree_id, enabled }
            break
          }
          case 'repository.v1.resolve':
            result = {
              kind: 'commit',
              commit: await this.r.git.text(target.path, { kind: 'resolve', ref: String(p.ref) }),
            }
            break
          case 'repository.v1.divergence':
            result = await this.revisions.divergence(actor, target, p)
            break
          case 'repository.v1.refs':
            result = await this.revisions.refs(actor, target, method, p)
            break
          case 'repository.v1.observe': {
            const includeIgnored = Boolean(p.include_ignored)
            const scope = includeIgnored ? String(p.path ?? '') : ''
            const before = await this.workingState(target, includeIgnored, 2, scope),
              after = await this.workingState(target, includeIgnored, 2, scope)
            if (before.fingerprint !== after.fingerprint) throw new ChannelError('stale_revision')
            this.prune()
            const revision = {
              kind: 'working' as const,
              observation_id: randomUUID(),
              head: after.head,
              observed_at: new Date().toISOString(),
            }
            const observation: Observation = {
              target: target.worktree_id,
              owner: actor.installation_id,
              revision,
              fingerprint: after.fingerprint,
              files: after.files,
              status: await this.changeDetails(target, after.status, after.tracked),
              expires: Date.now() + ttl,
              includeIgnored,
              snapshot: after,
              ...(target.kind === 'external'
                ? {
                    registration: registrationIdentity(
                      await this.deletions.deletionRegistration(target)
                    ),
                  }
                : {}),
            }
            if (this.leaseSize(observation) > 8 * 1024 * 1024) throw new ChannelError('scan_limit')
            this.observations.set(revision.observation_id, observation)
            this.prune(after)
            result = {
              revision,
              atomic: false,
              ...(includeIgnored ? { truncated: Boolean(after.truncated) } : {}),
            }
            break
          }
          case 'repository.v1.status':
            result = this.page(
              actor,
              method,
              p,
              (await this.observation(actor, target, revision!)).status.map((row) => {
                if (p.include_change_details) return row
                const {
                  kind: _kind,
                  stage: _stage,
                  change_id: _id,
                  changed_at: _at,
                  time_basis: _basis,
                  ...raw
                } = row
                return raw
              })
            )
            break
          case 'repository.v1.tree': {
            const continued = this.continuation(actor, method, p)
            if (continued) {
              result = continued
              break
            }
            let entries: TreeEntry[]
            const omissions: string[] = []
            if (revision!.kind === 'commit')
              entries = await this.objects.commitTree(target, revision!.commit, String(p.path))
            else {
              const o = await this.observation(actor, target, revision!, directIgnored)
              const path = String(p.path ?? '')
              // Clients remember expanded directories after their contents are
              // deleted. Absence is a normal lookup result, not an unsafe path.
              if (existingEntry(path, () => checkedPath(target, path)) === undefined)
                throw new ChannelError('not_found')
              if (
                path &&
                o.snapshot.byPath.get(path)?.kind !== 'directory' &&
                (!o.includeIgnored || o.snapshot.byPath.has(path))
              )
                throw new ChannelError('unsafe_path')
              if (o.snapshot.stamps.has(path)) checkObservedPath(target, o.snapshot, path)
              entries = o.snapshot.children.get(path) ?? []
              if (o.snapshot.truncated)
                omissions.push('observation truncated; narrow the observed path')
              // An explicit directory listing reads only its immediate children,
              // including a dependency directory deliberately pruned at observe.
              if (o.includeIgnored && path && path !== o.snapshot.scope) {
                await checkWorkingBoundary(this.r.git, target, path)
                const full = checkedWorkingPath(target, path)
                if (pathMetadata(join(full, '.git')) !== null) throw new ChannelError('unsafe_path')
                const parentStamp = pathMetadata(full)
                const children = readdirSync(full, { withFileTypes: true })
                  .filter((entry) => safePath(entry.name))
                  .sort((a, b) => a.name.localeCompare(b.name))
                if (children.length > 4096)
                  omissions.push('directory truncated; narrow the observed path')
                let bytes = 0
                const selected = children.slice(0, 4096).filter((entry) => {
                  bytes += Buffer.byteLength(path + '/' + entry.name)
                  if (bytes <= 256 * 1024) return true
                  if (!omissions.includes('directory byte limit; narrow the observed path'))
                    omissions.push('directory byte limit; narrow the observed path')
                  return false
                })
                entries = selected.flatMap((entry) => {
                  const child = path + '/' + entry.name
                  const stat = existingEntry(child, () => lstatSync(join(full, entry.name)))
                  if (!stat) return []
                  const row: TreeEntry = {
                    path: child,
                    name: entry.name,
                    kind: entry.isSymbolicLink()
                      ? 'symlink'
                      : entry.isDirectory()
                        ? pathMetadata(join(full, entry.name, '.git')) !== null
                          ? 'submodule'
                          : 'directory'
                        : 'file',
                    oid: null,
                    size: stat.isDirectory() ? null : stat.size,
                  }
                  this.directTreeStamps.set(
                    row,
                    `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.mode}`
                  )
                  return [row]
                })
                this.directTreeParents.set(entries, { path, stamp: parentStamp })
              }
            }
            result = this.page(
              actor,
              method,
              p,
              revision!.kind === 'working'
                ? entries
                : entries.sort((a, b) => a.path.localeCompare(b.path)),
              {},
              omissions
            )
            break
          }
          case 'repository.v1.blob':
            result = await this.blob(actor, target, p)
            break
          case 'repository.v1.content': {
            const bytes = this.objects.content(target, String(p.content_id)),
              offset = Number(p.offset)
            result = {
              offset,
              total: bytes.length,
              base64: bytes.subarray(offset, offset + Number(p.length)).toString('base64'),
            }
            break
          }
          case 'repository.v1.history':
          case 'repository.v1.commit':
            result = await this.revisions.history(actor, target, method, p)
            break
          case 'repository.v1.compare':
            result = await this.revisions.compare(actor, target, method, p)
            break
          case 'repository.v1.patch':
            result = await this.revisions.patch(actor, target, p)
            break
          case 'repository.v1.blame':
            result = await this.r.git.bounded(5000, () => this.revisions.blame(actor, target, p))
            break
          case 'repository.v1.search':
            result = await this.r.git.bounded(5000, () =>
              this.search.search(actor, target, method, p)
            )
            break
          case 'repository.v1.watch':
            result = await this.subscribe(
              actor,
              target,
              p.changes as { stream_id: string; revision: number } | null | undefined,
              p.subscription_id as string | undefined,
              p.explicit_renewal === true
            )
            break
          case 'repository.v1.unwatch': {
            const s = this.subscriptions.get(String(p.subscription_id))
            if (
              s &&
              (s.owner.installation_id !== actor.installation_id ||
                s.target.worktree_id !== target.worktree_id)
            )
              throw new ChannelError('unauthorized')
            this.watches.unwatch(String(p.subscription_id))
            result = { removed: true }
            break
          }
          default:
            throw new ChannelError('unsupported_method')
        }
        if (revision?.kind === 'working') {
          const o = await this.observation(actor, target, revision, directIgnored)
          if (method === 'repository.v1.tree') {
            const path = String(p.path ?? '')
            checkedPath(target, path)
            const direct = this.directTreeParents.get(result as object)
            if (direct) {
              if (pathMetadata(join(target.path, direct.path)) !== direct.stamp)
                throw new ChannelError('stale_revision')
            } else checkObservedPath(target, o.snapshot, path)
          }
          if (method === 'repository.v1.blame') {
            checkedPath(target, String(p.path))
            checkObservedPath(target, o.snapshot, String(p.path))
          }
          if (
            ['repository.v1.tree', 'repository.v1.status', 'repository.v1.search'].includes(method)
          )
            for (const entry of (result as { entries: { path: string }[] }).entries) {
              if (method === 'repository.v1.tree' && this.directTreeStamps.has(entry)) {
                if (
                  pathMetadata(join(target.path, entry.path)) !== this.directTreeStamps.get(entry)
                )
                  throw new ChannelError('stale_revision')
              } else checkObservedPath(target, o.snapshot, entry.path)
            }
        }
        await this.validate(target)
      }
      this.checkPublication(actor, p, result)
      return result
    } finally {
      this.releaseJob()
    }
  }
  revoked(installation: string) {
    this.objects.clear()
    this.watches.revoked(installation)
    for (const [id, o] of this.observations)
      if (o.owner === installation) this.observations.delete(id)
    for (const [id, c] of this.cursors) if (c.owner === installation) this.cursors.delete(id)
    for (const [id, c] of this.revisions.comparisons)
      if (c.owner === installation) this.revisions.comparisons.delete(id)
  }
  async stop() {
    this.stopped = true
    for (const reader of [...this.readers]) reader.cancel()
    for (const monitor of this.monitors.values()) monitor.close()
    this.monitors.clear()
    this.snapshots.clear()
    this.watchProbes.clear()
    this.objects.clear()
    this.watches.close()
    this.changes.clear()
    await this.search.stop()
    await Promise.allSettled([...this.reconciliations])
  }
}
