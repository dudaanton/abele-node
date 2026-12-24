import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  recordProcess,
  recordedProcess,
  systemProcessProbe,
  unchanged,
  type RecordedProcess,
} from '@abele/provider-claude'
import type { ProcessProbe } from '@abele/provider-contract'
import {
  constants,
  openSync,
  closeSync,
  fstatSync,
  lstatSync,
  realpathSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  readSync,
} from 'node:fs'
import { join, basename } from 'node:path'
import { Worker } from 'node:worker_threads'
import { ChannelError, type AuthorityContext } from '@abele/channel-protocol'
import {
  WorkspaceSchema,
  WorktreePageSchema,
  RepositoryRefsPageSchema,
  type RepositoryRevision,
  type RepositoryComparisonBase,
  type WorktreeEntry,
  type Project,
  type RepositoryMethod,
  type RepositoryParams,
  type RepositoryWrite,
  type RepositoryRestore,
} from '@abele/node-protocol'
import type { ResourceServices } from './resources.js'
import { canonical } from './index.js'
import { RepositoryObjectCache } from './object-cache.js'
import { WorktreeMonitor, pathMetadata, sourceMetadata } from './worktree-monitor.js'
import type { WatchHandle } from './watch-service.js'
import { debuglog } from 'node:util'
import { ChangeStreams, baselineOf } from './repository-changes.js'
import { decodeGit, parseWorktrees as parseGitWorktrees, type GitCommand } from './git.js'
import {
  stableStamp,
  stableFingerprint,
  matchesLegacyFingerprint,
  wireFingerprint,
} from './filesystem-identity.js'

const watchDebug = debuglog('abele-repository-watch')

// Git may retain a logical path after a worktree pool moves behind a symlink.
// Resolve at discovery, before workspace matching and identity pinning. All later
// filesystem checks still require the stored target path to remain canonical.
const parseWorktrees = (bytes: Uint8Array) =>
  parseGitWorktrees(bytes).map((record) => {
    let path = record.path
    try {
      path = realpathSync(path)
    } catch {
      // Keep missing/prunable entries visible without granting filesystem access.
    }
    return { ...record, path, registered_path: record.path }
  })

// Include every component: lstat on just the leaf follows substituted parents.
// Directory timestamps are deliberately excluded (unrelated children may change).
const pathIdentity = (path: string) => {
  const parts: unknown[] = []
  let at = '/'
  for (const component of path.split('/').filter(Boolean)) {
    at = join(at, component)
    const s = lstatSync(at)
    parts.push([at, s.ino, s.birthtimeMs, s.mode, s.isSymbolicLink() ? readlinkSync(at) : null])
  }
  return hash(JSON.stringify(parts))
}

const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex')
const stamp = stableStamp
const metadata = (path: string) => {
  const s = lstatSync(path)
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.mode}`
}
// Directory enumeration and Git visibility checks are separate reads. A child
// can disappear between them; never turn that into failure of the repository.
// Keep root failures and every non-missing error (including unsafe_path) intact.
const existingEntry = <T>(path: string, read: () => T): T | undefined => {
  try {
    return read()
  } catch (error) {
    if (path && ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
      return undefined
    throw error
  }
}
const safePath = (path: string) =>
  !path.startsWith('/') &&
  !path.includes('\0') &&
  (path === '' ||
    path.split('/').every((p) => p && p !== '.' && p !== '..' && p.toLowerCase() !== '.git'))
const ttl = 10 * 60 * 1000
const contentLimit = 64 * 1024 * 1024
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
export type RepositoryTarget = Target
interface Target {
  worktree_id: string
  project_id: string
  path: string
  kind: WorktreeEntry['kind']
  workspace_id: string | null
  fingerprint: string
  active: number
  /** Ephemeral per-project access epoch, captured by a request, never persisted as identity. */
  readGeneration?: number
}
interface WorkingSnapshot {
  scope?: string
  truncated?: boolean
  head: string | null
  files: TreeEntry[]
  status: Status[]
  fingerprint: string
  signature: string
  reliableAtCapture: boolean
  monitor: WorktreeMonitor
  byPath: Map<string, TreeEntry>
  children: Map<string, TreeEntry[]>
  stamps: Map<string, string | null>
  tracked: Map<string, string[]>
  ignoreStamps: Map<string, string | null>
  started: number
  boundaries: string[]
}
interface Observation {
  target: string
  owner: string
  revision: Extract<RepositoryRevision, { kind: 'working' }>
  fingerprint: string
  files: TreeEntry[]
  status: Status[]
  expires: number
  includeIgnored: boolean
  snapshot: WorkingSnapshot
  registration?: string
}
interface TreeEntry {
  path: string
  name: string
  kind: 'file' | 'directory' | 'symlink' | 'submodule'
  oid: string | null
  size: number | null
}
interface Status {
  index: string
  worktree: string
  path: string
  original_path?: string
  kind?: 'M' | 'A' | 'D' | 'R' | 'conflict'
  stage?: 'unstaged' | 'staged' | 'partly'
  change_id?: string
  changed_at?: string
  time_basis?: 'observed'
}
interface Continuation {
  owner: string
  target: string
  key: string
  rows: unknown[]
  offset: number
  expires: number
  extra: Record<string, unknown>
  omissions: string[]
  scan?: { files: TreeEntry[]; next: number; line?: number }
}
interface Comparison {
  owner: string
  target: string
  base: RepositoryComparisonBase
  baseObject: string
  head: RepositoryRevision
  mode: 'endpoint' | 'merge-base' | 'staged' | 'unstaged'
  paths: Set<string>
  patches: Map<
    string,
    {
      content_id: string
      size: number
      binary: boolean
      requires_larger_load: boolean
      too_large: boolean
    }
  >
  expires: number
}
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
  checking: boolean
  dirty?: 'filesystem' | 'reconciliation' | 'overflow'
  /** A change-stream watcher: gets numbered batches instead of invalidations. */
  changes: boolean
  monitor?: WorktreeMonitor
  detach?: () => void
  run?: (reason: 'filesystem' | 'reconciliation' | 'overflow') => void
  schedule?: () => void
}

interface Waiting {
  edit: string | undefined
  slot: boolean
  grant: () => void
  cancel: () => void
}
/** Repository targets deliberately do not enter the managed-workspace/provider tables. */
export class RepositoryService {
  readonly migratedFingerprints = new Map<string, string>()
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
      comparisons: this.comparisons.size,
      subscriptions: this.subscriptions.size,
      watch_probes: this.watchProbes.size,
      workers: this.workers.size,
      queued_readers: this.readers.length,
      objects: this.objectCache.resourceStats(),
    }
  }
  private explicitRenewalInstallations = new Set<string>()
  deleteFault?: () => void
  deletionProbe: ProcessProbe = systemProcessProbe
  private objectCache = new RepositoryObjectCache()
  private cacheGeneration = 0
  private readGenerations = new Map<string, number>()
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
  private clearObjectCache() {
    this.cacheGeneration++
    this.objectCache.clear()
  }
  private monitors = new Map<string, WorktreeMonitor>()
  private snapshots = new Map<string, WorkingSnapshot>()
  private retainedSizes = new WeakMap<object, number>()
  private rowSnapshots = new WeakMap<object, WorkingSnapshot>()
  private directTreeStamps = new WeakMap<object, string | null>()
  private directTreeParents = new WeakMap<object, { path: string; stamp: string | null }>()
  private observations = new Map<string, Observation>()
  private cursors = new Map<string, Continuation>()
  private comparisons = new Map<string, Comparison>()
  private subscriptions = new Map<string, Subscription>()
  private watchProbes = new Map<
    string,
    {
      recent: Set<string>
      stamps?: Map<string, string | null>
      scan?: Iterator<[string, string | null]>
    }
  >()
  readonly changes = new ChangeStreams(() => randomUUID())
  private workers = new Set<Worker>()
  private reconciliations = new Set<Promise<void>>()
  private active = 0
  // Watchers share the four-job ceiling, but may occupy only one slot. Foreground
  // reads and edits take every free slot in arrival order ahead of background checks.
  private backgroundActive = 0
  /** Repositories with an edit in progress: one at a time in each, never one for all. */
  private edits = new Set<string>()
  private readers: Waiting[] = []
  private stopped = false
  constructor(private r: ResourceServices) {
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
      this.migratePins()
      r.core.db.exec('COMMIT')
    } catch (error) {
      r.core.db.exec('ROLLBACK')
      throw error
    }
  }
  private migratePins() {
    const db = this.r.core.db
    for (const row of db
      .prepare('SELECT old_pin,new_pin FROM repository_identity_migrations')
      .all() as { old_pin: string; new_pin: string }[])
      this.migratedFingerprints.set(row.old_pin, row.new_pin)
    const migrate = (
      table: string,
      key: string,
      id: string,
      pin: string,
      paths: (string | null)[]
    ) => {
      try {
        if (!this.matchesLegacyPin(pin, paths)) return
        const next = stableFingerprint(paths)
        db.prepare(`UPDATE ${table} SET fingerprint=? WHERE ${key}=?`).run(next, id)
        db.prepare('INSERT OR REPLACE INTO repository_identity_migrations VALUES(?,?)').run(
          pin,
          next
        )
        this.migratedFingerprints.set(pin, next)
      } catch {
        // Missing or replaced folders retain their old pins and remain refused.
      }
    }
    for (const row of db
      .prepare(
        'SELECT p.body,r.fingerprint FROM projects p JOIN repository_projects r USING(project_id)'
      )
      .all() as { body: string; fingerprint: string }[]) {
      const p = JSON.parse(row.body) as Project
      migrate('repository_projects', 'project_id', p.project_id, row.fingerprint, [
        p.root_path,
        p.git_common_dir,
      ])
    }
    for (const t of db.prepare('SELECT * FROM repository_targets').all() as unknown as Target[])
      migrate('repository_targets', 'worktree_id', t.worktree_id, t.fingerprint, [
        t.path,
        join(t.path, '.git'),
      ])
  }
  matchesLegacyPin(pin: string, paths: (string | null)[], scalar = false) {
    if (!/^[a-f0-9]{64}$/.test(pin)) return false
    const key = hash(JSON.stringify([pin, paths, scalar]))
    const db = this.r.core.db
    if (
      db
        .prepare('SELECT 1 FROM repository_identity_attempts WHERE pin_key=? AND migrated=0')
        .get(key)
    )
      return false
    let matched = false
    try {
      // Only the root must be canonical. A literal .git entry may be a symlink;
      // its legacy pin uses lstat, while its new pin also records its realpath.
      matched =
        paths[0] !== null &&
        realpathSync(paths[0]!) === paths[0] &&
        matchesLegacyFingerprint(pin, paths, scalar)
    } catch {
      /* Missing or replaced folders require owner recovery. */
    }
    db.prepare('INSERT OR REPLACE INTO repository_identity_attempts VALUES(?,?)').run(
      key,
      matched ? 1 : 0
    )
    return matched
  }
  matchesLegacyStamp(pin: string, path: string) {
    if (!/^\d+:\d+$/.test(pin)) return false
    return this.matchesLegacyPin(hash(pin), [path], true)
  }
  identityChanged(p: Project) {
    try {
      const row = this.r.core.db
        .prepare('SELECT fingerprint FROM repository_projects WHERE project_id=?')
        .get(p.project_id) as { fingerprint: string } | undefined
      if (row && row.fingerprint !== this.projectFingerprint(p)) return true
      return (
        this.r.core.db
          .prepare(
            `SELECT t.path,t.fingerprint FROM repository_targets t
             LEFT JOIN workspaces w ON w.workspace_id=t.workspace_id
             WHERE t.project_id=? AND t.active=1 AND (w.state IS NULL OR w.state!='removed')`
          )
          .all(p.project_id) as { path: string; fingerprint: string }[]
      ).some((target) => {
        if (!target.fingerprint) return false
        if (/^[a-f0-9]{64}$/.test(target.fingerprint)) {
          const key = hash(
            JSON.stringify([target.fingerprint, [target.path, join(target.path, '.git')], false])
          )
          return !!this.r.core.db
            .prepare('SELECT 1 FROM repository_identity_attempts WHERE pin_key=? AND migrated=0')
            .get(key)
        }
        return this.targetFingerprint(target.path) !== target.fingerprint
      })
    } catch {
      return true
    }
  }
  identityRefusal(p: Project) {
    return new ChannelError(
      'stale_resource',
      'Folder identity changed; re-add the folder and confirm its new identity.',
      {
        reason: 'folder_identity_changed',
        project_id: p.project_id,
        path: p.root_path,
        recovery: 'confirm_re_registration',
      }
    )
  }
  private projectFingerprint(p: Project) {
    return stableFingerprint([p.root_path, p.git_common_dir])
  }
  sameRegistration(p: Project, inspected: Pick<Project, 'repository_path' | 'git_common_dir'>) {
    if (
      p.repository_path !== inspected.repository_path ||
      p.git_common_dir !== inspected.git_common_dir
    )
      return false
    try {
      const pin = this.r.core.db
        .prepare('SELECT fingerprint FROM repository_projects WHERE project_id=?')
        .get(p.project_id) as { fingerprint: string } | undefined
      if (pin) return pin.fingerprint === this.projectFingerprint(p)
      // Older unregisters discarded the project pin. A plain repository's root
      // target pins the same root and common directory; linked roots cannot prove it.
      if (p.git_common_dir !== join(p.root_path, '.git')) return false
      const root = this.r.core.db
        .prepare(
          "SELECT fingerprint FROM repository_targets WHERE project_id=? AND kind='root' ORDER BY rowid DESC LIMIT 1"
        )
        .get(p.project_id) as { fingerprint: string } | undefined
      return !!root && root.fingerprint === this.targetFingerprint(p.root_path)
    } catch {
      return false
    }
  }
  registered(p: Project, restore = false) {
    const fingerprint = this.projectFingerprint(p)
    const old = this.r.core.db
      .prepare('SELECT fingerprint FROM repository_projects WHERE project_id=?')
      .get(p.project_id) as { fingerprint: string } | undefined
    if (old && old.fingerprint !== fingerprint) {
      // Only an explicit folder -> Git upgrade may change a pin in place.
      // A repository/common-directory replacement must never inherit sessions
      // or execution grants, even if the linked root and its .git file survived.
      const folderFingerprint = stableFingerprint([p.root_path, null])
      if (!p.git_common_dir || old.fingerprint !== folderFingerprint) throw this.identityRefusal(p)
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
            this.targetFingerprint(target.path) === target.fingerprint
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
    this.clearObjectCache()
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
    for (const [key, s] of this.subscriptions) if (s.target.project_id === id) this.unwatch(key)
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
      this.clearObjectCache()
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
        for (const [id, c] of this.comparisons)
          if (targets.has(c.target)) this.comparisons.delete(id)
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
            this.unwatch(key)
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
      if (row.fingerprint !== this.projectFingerprint(p)) throw new Error()
    } catch {
      throw this.identityRefusal(p)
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
    if (this.targetFingerprint(target.path) !== target.fingerprint)
      throw this.identityRefusal(this.r.projects.get(target.project_id))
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
  async executionTarget(id: string) {
    await this.validate(this.get(id))
    return this.executionIdentity(id)
  }
  private targetFingerprint(path: string) {
    return stableFingerprint([path, join(path, '.git')])
  }
  /** Called only after registration, provisioning or a workspace Git inspection. */
  pinInspectedWorkspace(workspace: {
    workspace_id: string
    project_id: string
    path: string
    kind: string
  }) {
    const fingerprint = this.targetFingerprint(workspace.path)
    const previous = this.r.core.db
      .prepare(
        'SELECT worktree_id,fingerprint FROM repository_targets WHERE workspace_id=? AND active=1 ORDER BY rowid DESC LIMIT 1'
      )
      .get(workspace.workspace_id) as { worktree_id: string; fingerprint: string } | undefined
    if (previous) {
      if (previous.fingerprint && previous.fingerprint !== fingerprint)
        throw this.identityRefusal(this.r.projects.get(workspace.project_id))
      if (!previous.fingerprint)
        this.r.core.db
          .prepare('UPDATE repository_targets SET fingerprint=? WHERE worktree_id=?')
          .run(fingerprint, previous.worktree_id)
      return previous.worktree_id
    }
    const byPath = this.r.core.db
      .prepare(
        'SELECT worktree_id,fingerprint FROM repository_targets WHERE project_id=? AND path=? AND active=1 ORDER BY rowid DESC LIMIT 1'
      )
      .get(workspace.project_id, workspace.path) as
      { worktree_id: string; fingerprint: string } | undefined
    if (byPath) {
      if (byPath.fingerprint && byPath.fingerprint !== fingerprint)
        throw this.identityRefusal(this.r.projects.get(workspace.project_id))
      this.r.core.db
        .prepare(
          'UPDATE repository_targets SET workspace_id=?,kind=?,fingerprint=? WHERE worktree_id=?'
        )
        .run(workspace.workspace_id, workspace.kind, fingerprint, byPath.worktree_id)
      return byPath.worktree_id
    }
    const id = randomUUID()
    this.r.core.db
      .prepare('INSERT INTO repository_targets VALUES(?,?,?,?,?,?,?)')
      .run(
        id,
        workspace.project_id,
        workspace.path,
        workspace.kind,
        workspace.workspace_id,
        fingerprint,
        1
      )
    return id
  }
  pinRootWorkspace(project: Project) {
    const row = this.r.core.db
      .prepare(
        "SELECT workspace_id FROM workspaces WHERE project_id=? AND json_extract(body,'$.kind')='root' AND state='ready' ORDER BY rowid ASC LIMIT 1"
      )
      .get(project.project_id) as { workspace_id: string } | undefined
    if (!row) throw new ChannelError('not_found')
    return this.pinInspectedWorkspace(this.r.workspaces.get(row.workspace_id))
  }
  private async deletionRegistration(target: Target) {
    const project = this.r.projects.get(target.project_id)
    const matches = parseWorktrees(
      await this.r.git.run(project.root_path, { kind: 'worktrees' })
    ).filter((record) => record.path === target.path && !record.bare)
    if (matches.length !== 1) throw new ChannelError('stale_revision')
    return matches[0]!
  }
  private registrationIdentity(record: { registered_path: string }) {
    return hash(JSON.stringify([record.registered_path, pathIdentity(record.registered_path)]))
  }
  private async validate(target: Target) {
    if (!target.active) throw new ChannelError('stale_resource')
    const project = this.r.projects.get(target.project_id)
    this.checkRead(target)
    // Every read pays for these checks twice, so their Git processes run side by side.
    const available = this.r.projects.available(project)
    const checks = (async () => {
      if (/^[a-f0-9]{64}$/.test(target.fingerprint)) throw this.identityRefusal(project)
      if (realpathSync(target.path) !== target.path || lstatSync(target.path).isSymbolicLink())
        throw new Error()
      if (this.targetFingerprint(target.path) !== target.fingerprint)
        throw this.identityRefusal(project)
      const [identity, worktrees] = await Promise.all([
        this.r.git.identity(target.path),
        this.r.git.run(project.root_path, { kind: 'worktrees' }),
      ])
      if (
        realpathSync(identity.root) !== target.path ||
        realpathSync(identity.common) !== project.git_common_dir
      )
        throw new Error()
      const records = parseWorktrees(worktrees)
      if (!records.some((w) => w.path === target.path && !w.bare)) throw new Error()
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
        matches = this.targetFingerprint(target.path) === target.fingerprint
      } catch {
        /* Missing targets cannot satisfy their stored identity. */
      }
      if (!matches) throw this.identityRefusal(this.r.projects.get(target.project_id))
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
      matches = this.targetFingerprint(target.path) === target.fingerprint
    } catch {
      /* Missing Git metadata cannot satisfy the stored identity. */
    }
    if (!matches) throw this.identityRefusal(this.r.projects.get(target.project_id))
    if (target.workspace_id) {
      const w = this.r.workspaces.get(target.workspace_id)
      if (w.state !== 'ready' || w.path !== target.path) throw new ChannelError('resource_busy')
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
    return this.head(target)
  }
  async defaultBranchOf(actor: AuthorityContext, target: RepositoryTarget) {
    return RepositoryRefsPageSchema.parse(
      await this.refs(actor, target, 'repository.v1.refs', {
        worktree_id: target.worktree_id,
        limit: 256,
      })
    ).default_branch
  }
  /** The index entries (`mode object stage<TAB>path`) of exactly these paths. */
  async indexEntries(target: RepositoryTarget, paths: string[]) {
    const entries = new Map(paths.map((path) => [path, [] as string[]]))
    for (let i = 0; i < paths.length; i += 500)
      await this.r.git.records(
        target.path,
        { kind: 'tracked', paths: paths.slice(i, i + 500) },
        // A path that was a folder also matches what is in it.
        (row) => void entries.get(row.slice(row.indexOf('\t') + 1))?.push(row)
      )
    return entries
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
    if ((await this.head(target)) !== o.revision.head) throw new ChannelError('stale_revision')
    const current = this.parseStatus(await this.r.git.run(target.path, { kind: 'status' }))
    // The letters stay the same when another client stages other content, so the objects count.
    const entries = await this.indexEntries(target, paths)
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
      this.checkObservedPath(target, o.snapshot, path)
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
    if ((await this.head(target)) !== o.revision.head) throw new ChannelError('stale_revision')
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
    const now = staged(this.parseStatus(await this.r.git.run(target.path, { kind: 'status' })))
    const entries = await this.indexEntries(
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
      const target = await this.validate(this.get(id))
      this.fileRoot(id)
      const state = await this.workingState(target)
      if (
        state.files.some(
          (f) => f.kind === 'submodule' && (path === f.path || path.startsWith(f.path + '/'))
        )
      )
        throw new ChannelError('unsafe_path')
      this.r.core.authority.check(actor, 'mutate', id)
      this.fileRoot(id)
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
        await this.validate(this.get(String(p.worktree_id)))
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
    return this.retain(this.get(id), Buffer.from(bytes))
  }
  editedBytes(id: string, content: string) {
    return this.content(this.get(id), content)
  }
  /** Resolve a managed workspace to the same catalogue identity command/integrate accept. */
  worktreeForWorkspace(id: string): string | null {
    const workspace = this.r.workspaces.get(id)
    if (workspace.state !== 'ready') return null
    const previous = this.r.core.db
      .prepare(
        'SELECT worktree_id,fingerprint FROM repository_targets WHERE workspace_id=? AND active=1 ORDER BY rowid DESC LIMIT 1'
      )
      .get(id) as { worktree_id: string; fingerprint: string } | undefined
    if (previous?.fingerprint) {
      try {
        if (previous.fingerprint === this.targetFingerprint(workspace.path))
          return previous.worktree_id
      } catch {
        /* Missing or uninspectable targets are identity refusals too. */
      }
    }
    throw this.identityRefusal(this.r.projects.get(workspace.project_id))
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
      for (const [id, subscription] of this.subscriptions)
        if (subscription.target.worktree_id === worktree_id) this.unwatch(id)
      this.dropMonitor(worktree_id)
    }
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
    for (const probe of this.watchProbes.values())
      if (probe.stamps === snapshot.stamps) {
        probe.stamps = undefined
        probe.scan = undefined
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
  private prune(keep?: WorkingSnapshot) {
    for (const [id, monitor] of this.monitors)
      if (monitor.touched + ttl < Date.now()) this.dropMonitor(id)
    for (const map of [this.observations, this.cursors, this.comparisons]) {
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
  private key(method: string, p: Record<string, unknown>) {
    const { cursor: _c, limit: _l, ...query } = p
    return hash(JSON.stringify([method, query]))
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
      key = this.key(method, p)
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
    const records = parseWorktrees(await this.r.git.run(project.root_path, { kind: 'worktrees' }))
    if (records.length > 1024) throw new ChannelError('scan_limit')
    this.r.workspaces.reconcile(
      project.project_id,
      new Set(records.map((r) => r.path)),
      workspaceCandidates
    )
    const entries: WorktreeEntry[] = []
    let dirtyChecks = 0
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
        fingerprint = this.targetFingerprint(record.path)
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
      let dirty: boolean | null = null
      if (availability === 'available' && dirtyChecks++ < 64) {
        try {
          await this.validate(target)
          dirty = (await this.r.git.run(target.path, { kind: 'status' })).length > 0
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
        ...(p.include_selection
          ? {
              listed:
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
                ),
            }
          : {}),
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
    // Enumeration can yield to an owner opt-out. Recheck before publishing metadata or
    // retaining a continuation, even when this page contains only registered workspaces.
    if (
      entries.some((entry) => entry.kind === 'external') &&
      (!this.config(project.project_id).external_read ||
        readGeneration !== (this.readGenerations.get(project.project_id) ?? 0))
    )
      throw new ChannelError('unauthorized')
    entries.sort((a, b) => (a.kind === 'root' ? 0 : 1) - (b.kind === 'root' ? 0 : 1))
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
  private deletionSettled(intent: DeletionIntent | undefined): boolean {
    if (intent?.phase === 'prepared' || intent?.phase === 'settled') return true
    if (intent?.process) {
      const p = recordedProcess(intent.process),
        actual = this.deletionProbe.identity(p.pid)
      if (actual && !unchanged(p, actual)) throw new Error('process_identity_changed')
      return !actual && this.deletionProbe.groupMembers(p).length === 0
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
      target = intent?.target ?? (reservation ? this.get(reservation.worktree_id) : undefined)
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
          config = this.config(project.project_id)
        if (
          intent &&
          (config.fingerprint !== intent.project_fingerprint ||
            stamp(project.git_common_dir!) !== intent.common_stamp)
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
          this.targetFingerprint(target.path) === target.fingerprint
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
        for (const [id, lease] of this.subscriptions)
          if (lease.target.worktree_id === result.worktree_id) this.unwatch(id)
        this.dropMonitor(result.worktree_id)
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
  checkDeletionPublication(actor: AuthorityContext, p: Record<string, unknown>) {
    const target = this.get(String(p.worktree_id))
    this.r.core.authority.check(actor, 'publish', target.worktree_id)
    this.checkRead(target)
  }
  deleteWorktree(actor: AuthorityContext, p: Record<string, unknown>, operation?: string) {
    // It may wait for a checkout and then run for minutes, so it never takes one of the slots
    // that reads of every repository share.
    return this.editIn(p.worktree_id, false, async () => {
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
      const target = this.get(String(p.worktree_id))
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
        this.checkPublication(actor, p)
        await this.r.releaseWorktree(actor, target.path)
        const releaseReservation = this.r.targets.reserveDeletion(
          actor,
          target.project_id,
          target.path,
          target.worktree_id,
          operation!
        )
        try {
          await this.validate(target)
          const observed = this.observations.get(String(p.expected_observation_id))
          if (
            !observed ||
            observed.owner !== actor.installation_id ||
            observed.target !== target.worktree_id ||
            observed.revision.head !== p.expected_head
          )
            throw new ChannelError('stale_revision')
          await this.observation(actor, target, observed.revision)
          const records = parseWorktrees(
            await this.r.git.run(project.root_path, { kind: 'worktrees' })
          )
          const record = records.find((w) => w.path === target.path)
          if (!record || record.bare || record.prunable)
            throw new ChannelError('unmanaged_workspace')
          if (this.registrationIdentity(record) !== observed.registration)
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
          const registeredIdentity = this.registrationIdentity(record)
          const checkPaths = () => {
            try {
              if (
                this.registrationIdentity(record) !== registeredIdentity ||
                realpathSync(gitDir) !== gitDir ||
                pathIdentity(gitDir) !== gitDirIdentity ||
                realpathSync(target.path) !== target.path ||
                this.targetFingerprint(target.path) !== target.fingerprint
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
            await this.validate(target)
          }
          const checkRegistration = () => {
            checkBacklink(target.path)
          }
          checkRegistration()
          const effectFingerprint = async () =>
            hash(
              JSON.stringify([
                this.registrationIdentity(record),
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
          if ((await this.head(target)) !== p.expected_head)
            throw new ChannelError('stale_revision')
          if (
            (await this.r.git.run(target.path, { kind: 'status' })).length ||
            (await this.r.git.run(target.path, { kind: 'untracked' })).length
          )
            throw new ChannelError('workspace_dirty')
          if ((await effectFingerprint()) !== inspected) throw new ChannelError('stale_revision')
          core.authority.check(actor, 'mutate', target.worktree_id)
          this.checkPublication(actor, p)
          const intent: DeletionIntent = {
            target,
            project_fingerprint: this.config(project.project_id).fingerprint,
            common_stamp: stamp(project.git_common_dir!),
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
                  this.checkPublication(actor, p)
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
            // The IPC gate never sent "start". A settled refusal is not an
            // uncertain deletion and must not leave the target permanently fenced.
            if (refusedBeforeEffect && e instanceof ChannelError && e.code === 'stale_revision') {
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
          this.deleteFault?.()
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
  private checked(target: Target, path: string) {
    if (!safePath(path)) throw new ChannelError('unsafe_path')
    let full = target.path
    for (const part of path.split('/').filter(Boolean)) {
      full = join(full, part)
      const s = lstatSync(full)
      if (s.isSymbolicLink()) throw new ChannelError('unsafe_path')
    }
    if (realpathSync(full) !== full) throw new ChannelError('unsafe_path')
    return full
  }
  private readFile(target: Target, path: string, limit: number) {
    let fd: number | undefined
    try {
      const full = this.checked(target, path),
        before = lstatSync(full)
      if (!before.isFile()) throw new ChannelError('unsafe_path')
      if (before.size > limit) return { size: before.size, bytes: null }
      fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const opened = fstatSync(fd)
      if (
        !opened.isFile() ||
        before.dev !== opened.dev ||
        before.ino !== opened.ino ||
        opened.size > limit
      )
        throw new ChannelError('stale_revision')
      const bytes = Buffer.alloc(opened.size)
      let n = 0
      while (n < bytes.length) {
        const count = readSync(fd, bytes, n, bytes.length - n, n)
        if (!count) break
        n += count
      }
      const after = fstatSync(fd)
      if (
        n !== opened.size ||
        after.size !== opened.size ||
        after.mtimeMs !== opened.mtimeMs ||
        after.ctimeMs !== opened.ctimeMs ||
        this.checked(target, path) !== full ||
        metadata(full) !==
          `${after.dev}:${after.ino}:${after.size}:${after.mtimeMs}:${after.ctimeMs}:${after.mode}`
      )
        throw new ChannelError('stale_revision')
      return { size: bytes.length, bytes }
    } catch (e) {
      if (e instanceof ChannelError) throw e
      throw new ChannelError('unsafe_path')
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }
  private checkedWorkingPath(target: Target, path: string) {
    const full = this.checked(target, path)
    const parts = path.split('/').filter(Boolean)
    for (let i = 1; i < parts.length; i++)
      if (pathMetadata(join(target.path, ...parts.slice(0, i), '.git')) !== null)
        throw new ChannelError('unsafe_path')
    return full
  }
  private async checkWorkingBoundary(target: Target, path: string) {
    this.checkedWorkingPath(target, path)
    const parts = path.split('/').filter(Boolean)
    const parents = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'))
    if (!parents.length) return
    // An uninitialized gitlink can lack .git. Check its index identity too;
    // these pathspecs read index metadata, never enumerate untracked files.
    await this.r.git.records(target.path, { kind: 'tracked', paths: parents }, (row) => {
      const match = row.match(/^160000 [a-f0-9]+ \d\t([\s\S]*)$/)
      if (match && parents.includes(match[1]!)) throw new ChannelError('unsafe_path')
    })
  }
  private async head(target: Target) {
    try {
      return await this.r.git.text(target.path, { kind: 'resolve', ref: 'HEAD' })
    } catch (e) {
      if (e instanceof ChannelError && e.code === 'git_failed') {
        const records = parseWorktrees(await this.r.git.run(target.path, { kind: 'worktrees' }))
        if (records.find((w) => w.path === target.path)?.head.match(/^0+$/)) return null
      }
      throw e
    }
  }
  private parseStatus(bytes: Buffer): Status[] {
    const fields = decodeGit(bytes).split('\0').filter(Boolean),
      result: Status[] = []
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]!,
        row: Status = { index: f[0]!, worktree: f[1]!, path: f.slice(3) }
      if (/[RC]/.test(f.slice(0, 2))) row.original_path = fields[++i]
      if (safePath(row.path)) result.push(row)
    }
    return result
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
          const id = this.monitors.keys().next().value!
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
      for (const [path, stamp] of cached.stamps)
        if (pathMetadata(join(target.path, path)) !== stamp) {
          membershipUnchanged = false
          break
        }
      const ignoresUnchanged = [...cached.ignoreStamps].every(
        ([path, stamp]) => sourceMetadata(path) === stamp
      )
      if (membershipUnchanged && ignoresUnchanged) return cached
      monitor.generation++
      return this.workingState(target, includeIgnored, retries, scope)
    }
    let truncated = false
    let vanished = false
    const readEntry = <T>(path: string, read: () => T) => {
      const value = existingEntry(path, read)
      if (value === undefined) vanished = true
      return value
    }
    const readStatus = async () => {
      const rows = this.parseStatus(await this.r.git.run(target.path, { kind: 'status' }))
      if (!includeIgnored) return rows
      const kept: Status[] = []
      let bytes = 0
      for (const row of rows) {
        bytes += Buffer.byteLength(JSON.stringify(row))
        if (kept.length >= 4096 || bytes > 256 * 1024) {
          truncated = true
          break
        }
        kept.push(row)
      }
      return kept
    }
    const head = await this.head(target),
      status = scope ? [] : await readStatus()
    const paths = new Map<string, { kind: TreeEntry['kind']; oid: string | null }>()
    const tracked = new Map<string, string[]>()
    const untracked = new Set<string>()
    let pathBytes = Buffer.byteLength(scope)
    if (scope) await this.checkWorkingBoundary(target, scope)
    await this.r.git
      .records(target.path, scope ? { kind: 'tracked', path: scope } : { kind: 'tracked' }, (f) => {
        const m = f.match(/^(\d+) ([a-f0-9]+) \d\t([\s\S]*)$/)
        if (!m) throw new ChannelError('git_failed')
        const size = Buffer.byteLength(m[3]!)
        if (includeIgnored && (paths.size >= 20000 || pathBytes + size > 256 * 1024)) {
          throw new ChannelError('scan_limit')
        }
        if (safePath(m[3]!)) {
          if (!paths.has(m[3]!)) pathBytes += size
          const rows = tracked.get(m[3]!) ?? []
          rows.push(f)
          tracked.set(m[3]!, rows)
          paths.set(m[3]!, {
            kind: m[1] === '160000' ? 'submodule' : m[1] === '120000' ? 'symlink' : 'file',
            oid: m[2]!,
          })
        }
        if (paths.size > 250000) throw new ChannelError('scan_limit')
      })
      .catch((error) => {
        if (
          !includeIgnored ||
          !(error instanceof ChannelError) ||
          !['scan_limit', 'output_limit'].includes(error.code)
        )
          throw error
        truncated = true
      })
    // A listing cut short still knows the entry of every change it shows.
    const unlisted = status
      .filter((row) => !'?!D'.includes(row.index) && !tracked.has(row.path))
      .map((row) => row.path)
    if (truncated && unlisted.length)
      for (const [path, rows] of await this.indexEntries(target, unlisted))
        if (rows.length) tracked.set(path, rows)
    if (!includeIgnored)
      await this.r.git.records(target.path, { kind: 'visible.untracked' }, (path) => {
        if (safePath(path)) {
          untracked.add(path)
          paths.set(path, { kind: 'file', oid: null })
        }
        if (paths.size > 250000) throw new ChannelError('scan_limit')
      })
    if (paths.size > 250000) throw new ChannelError('scan_limit')
    // Default views retain Git's excludes policy. Explicit ignored observations
    // also walk ignored directories (including empty ones), never symlinks.
    if (includeIgnored) {
      // Enumerate the requested subtree ourselves: Git's --others without
      // excludes walks every ignored dependency before we can apply a budget.
      const pending = [scope]
      const heavy = new Set([
        'node_modules',
        'dist',
        'build',
        'out',
        'coverage',
        '.next',
        '.nuxt',
        '.output',
        'target',
        '.cache',
        '.turbo',
        '.parcel-cache',
        '__pycache__',
        '.venv',
        'venv',
      ])
      while (pending.length) {
        const path = pending.shift()!
        if (paths.size >= 20000) {
          truncated = true
          break
        }
        const found = readEntry(path === scope ? '' : path, () => {
          const full = this.checkedWorkingPath(target, path)
          return { full, stat: lstatSync(full) }
        })
        if (!found) continue
        const { full, stat } = found
        if (!stat.isDirectory()) {
          if (path && !paths.has(path)) paths.set(path, { kind: 'file', oid: null })
          continue
        }
        if (
          paths.get(path)?.kind === 'submodule' ||
          (path && pathMetadata(join(full, '.git')) !== null)
        ) {
          paths.set(path, { kind: 'submodule', oid: null })
          continue
        }
        if (path) paths.set(path, { kind: 'directory', oid: null })
        if (path !== scope && heavy.has(path.split('/').at(-1)!)) continue
        const entries = readEntry(path === scope ? '' : path, () =>
          readdirSync(full, { withFileTypes: true })
        )
        if (!entries) {
          paths.delete(path)
          continue
        }
        const selected = entries
          .filter((entry) => safePath(entry.name))
          .sort((a, b) => a.name.localeCompare(b.name))
        if (entries.length > 4096) truncated = true
        for (const entry of selected.slice(0, 4096)) {
          const child = path ? path + '/' + entry.name : entry.name
          const size = Buffer.byteLength(child)
          if (paths.size >= 20000 || pathBytes + size > 256 * 1024) {
            truncated = true
            break
          }
          pathBytes += size
          if (!paths.has(child))
            paths.set(child, {
              kind: entry.isSymbolicLink() ? 'symlink' : entry.isDirectory() ? 'directory' : 'file',
              oid: null,
            })
          if (entry.isDirectory()) {
            if (child.split('/').length >= 32) truncated = true
            else pending.push(child)
          }
        }
      }
    }
    const pendingDirectories = includeIgnored ? [] : ['']
    const directories = new Set<string>()
    while (pendingDirectories.length) {
      const parent = pendingDirectories.shift()!
      if (parent && pathMetadata(join(target.path, parent, '.git')) !== null) continue
      const found = readEntry(parent, () =>
        readdirSync(this.checked(target, parent), { withFileTypes: true })
      )
      if (!found) continue
      const entries = found
        .filter((entry) => entry.isDirectory() && safePath(entry.name))
        .map((entry) => entry.name)
      if (entries.length > 4096) throw new ChannelError('scan_limit')
      let raw = includeIgnored ? entries.map((name) => name + '/\0').join('') : ''
      for (let offset = 0; !includeIgnored && offset < entries.length; offset += 100)
        raw += decodeGit(
          await this.r.git.run(target.path, {
            kind: 'visible.directories',
            path: parent,
            entries: entries.slice(offset, offset + 100),
          })
        )
      for (const name of raw.split('\0').filter((name) => name.endsWith('/'))) {
        const path = (parent ? parent + '/' : '') + name.slice(0, -1)
        if (!safePath(path) || directories.has(path) || paths.get(path)?.kind === 'submodule')
          continue
        if (path.split('/').length > 32 || directories.size >= 4096)
          throw new ChannelError('scan_limit')
        // Git can report index-derived descendants that were never present in
        // this directory read. Only an entry we actually saw can have raced us.
        const read = entries.includes(name.slice(0, -1)) ? readEntry : existingEntry
        const stat = read(path, () => lstatSync(this.checked(target, path)))
        if (!stat?.isDirectory()) continue
        directories.add(path)
        paths.set(path, { kind: 'directory', oid: null })
        pendingDirectories.push(path)
      }
    }
    if (paths.size > 250000) throw new ChannelError('scan_limit')
    // Rebuild membership and dependency stamps together after a vanished child,
    // rather than pinning a mixed snapshot until the next explicit refresh.
    if (vanished) {
      if (retries) return this.workingState(target, includeIgnored, retries - 1, scope)
      throw new ChannelError('stale_revision')
    }
    const files: TreeEntry[] = [],
      stamps = new Map<string, string | null>(),
      byPath = new Map<string, TreeEntry>(),
      children = new Map<string, TreeEntry[]>()
    const add = (entry: TreeEntry) => {
      if (byPath.has(entry.path)) return
      byPath.set(entry.path, entry)
      const parent = entry.path.includes('/')
        ? entry.path.slice(0, entry.path.lastIndexOf('/'))
        : ''
      const rows = children.get(parent) ?? []
      rows.push(entry)
      children.set(parent, rows)
    }
    stamps.set('', pathMetadata(target.path))
    const submodules = [...paths].filter(([, d]) => d.kind === 'submodule').map(([path]) => path)
    for (const [path, data] of paths) {
      if (submodules.some((parent) => path.startsWith(parent + '/'))) continue
      try {
        const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
        this.checked(target, parent)
        const full = join(target.path, path),
          s = lstatSync(full)
        stamps.set(path, metadata(full))
        let directory = ''
        for (const part of parent.split('/').filter(Boolean)) {
          directory = directory ? directory + '/' + part : part
          if (!byPath.has(directory)) {
            add({ path: directory, name: part, kind: 'directory', oid: null, size: null })
            stamps.set(directory, pathMetadata(join(target.path, directory)))
          }
        }
        const entry: TreeEntry = {
          path,
          name: path.split('/').at(-1)!,
          kind: s.isSymbolicLink() ? 'symlink' : data.kind,
          oid: data.oid,
          size: s.isDirectory() ? null : s.size,
        }
        if (entry.kind !== 'directory') files.push(entry)
        add(entry)
      } catch {
        stamps.set(path, null)
      }
    }
    for (const row of status)
      if (!stamps.has(row.path)) stamps.set(row.path, pathMetadata(join(target.path, row.path)))
    for (const rows of children.values()) {
      rows.sort((a, b) => a.path.localeCompare(b.path))
      this.retainedSizes.set(rows, Buffer.byteLength(JSON.stringify(rows)))
    }
    this.retainedSizes.set(files, Buffer.byteLength(JSON.stringify(files)))
    const ignoreDirectories = new Set([
      '',
      ...children.keys(),
      ...[...byPath.values()]
        .filter((entry) => entry.kind === 'directory')
        .map((entry) => entry.path),
    ])
    for (const row of status) {
      const parts = row.path.split('/')
      parts.pop()
      for (let i = 1; i <= parts.length; i++) ignoreDirectories.add(parts.slice(0, i).join('/'))
    }
    const ignoreStamps = new Map(
      [...ignoreDirectories].map((directory) => {
        const path = join(target.path, directory, '.gitignore')
        return [path, sourceMetadata(path)] as const
      })
    )
    // Ignore files may change before their first dependency stamp is discovered.
    // Confirm the enumeration while those stamps are pinned; never cache a mixed
    // old visible-path list with new rules (even if a filesystem hint is delayed).
    const confirmedStatus = scope ? [] : await readStatus()
    const confirmedUntracked = new Set<string>()
    if (!includeIgnored)
      await this.r.git.records(target.path, { kind: 'visible.untracked' }, (path) => {
        if (safePath(path)) confirmedUntracked.add(path)
        if (confirmedUntracked.size > 250000) throw new ChannelError('scan_limit')
      })
    if (
      JSON.stringify(confirmedStatus) !== JSON.stringify(status) ||
      confirmedUntracked.size !== untracked.size ||
      [...untracked].some((path) => !confirmedUntracked.has(path)) ||
      [...ignoreStamps].some(([path, stamp]) => sourceMetadata(path) !== stamp)
    ) {
      if (retries) return this.workingState(target, includeIgnored, retries - 1, scope)
      throw new ChannelError('stale_revision')
    }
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
      scope,
      truncated,
      head,
      files,
      status,
      signature,
      reliableAtCapture: monitor.reliable,
      monitor,
      byPath,
      children,
      stamps,
      tracked,
      ignoreStamps,
      started,
      boundaries,
      // A hint invalidates the fast cache, but is not itself a filesystem change.
      // Unreliable watchers must compare the rescan's metadata, not its hint counter.
      fingerprint: hash(
        JSON.stringify([
          head,
          status,
          [...stamps],
          [...ignoreStamps],
          JSON.parse(signature).slice(1),
        ])
      ),
    }
    const footprint =
      this.retainedSizes.get(files)! +
      Buffer.byteLength(JSON.stringify([...stamps])) +
      Buffer.byteLength(JSON.stringify([...tracked])) +
      Buffer.byteLength(JSON.stringify([...ignoreStamps])) +
      Buffer.byteLength(JSON.stringify(status))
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
        this.checked(target, parent)
        const full = join(target.path, row.path),
          s = lstatSync(full)
        if (s.isFile() && bytes + s.size <= 16 * 1024 * 1024) {
          const result = this.readFile(target, row.path, 16 * 1024 * 1024)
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
  private async divergence(actor: AuthorityContext, target: Target, p: Record<string, unknown>) {
    const base_ref =
      p.base_ref === undefined
        ? RepositoryRefsPageSchema.parse(
            await this.refs(actor, target, 'repository.v1.refs', {
              worktree_id: target.worktree_id,
              limit: 256,
            })
          ).default_branch
        : String(p.base_ref)
    const head_commit = await this.head(target)
    let base_commit: string | null = null
    if (base_ref) {
      try {
        base_commit = await this.r.git.text(target.path, { kind: 'resolve', ref: base_ref })
      } catch (e) {
        if (!(e instanceof ChannelError) || e.code !== 'git_failed') throw e
      }
    }
    const result = {
      base_ref,
      base_commit,
      head_commit,
      ahead: null as number | null,
      behind: null as number | null,
    }
    if (!base_ref) return { ...result, reason: 'default_branch_required' }
    if (!head_commit) return { ...result, reason: 'unborn_head' }
    if (!base_commit) return { ...result, reason: 'unborn_base' }
    const counts = (
      await this.r.git.text(target.path, {
        kind: 'divergence',
        base: base_commit,
        head: head_commit,
      })
    )
      .trim()
      .split(/\s+/)
      .map(Number)
    if (counts.length !== 2 || counts.some((n) => !Number.isSafeInteger(n) || n < 0))
      throw new ChannelError('git_failed')
    return { ...result, behind: counts[0], ahead: counts[1], reason: 'ok' }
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
  private checkObservedPath(target: Target, snapshot: WorkingSnapshot, path: string) {
    let directory = ''
    const parents = ['']
    const parts = path.split('/').filter(Boolean)
    if (snapshot.byPath.get(path)?.kind !== 'directory') parts.pop()
    for (const part of parts) {
      directory = directory ? directory + '/' + part : part
      parents.push(directory)
    }
    const ignoresUnchanged = parents.every((directory) => {
      const source = join(target.path, directory, '.gitignore')
      return sourceMetadata(source) === (snapshot.ignoreStamps.get(source) ?? null)
    })
    // A path the observation never saw (only the base has it) is unchanged while it stays absent.
    if (
      !ignoresUnchanged ||
      pathMetadata(join(target.path, path)) !== (snapshot.stamps.get(path) ?? null)
    ) {
      // Fence the cache too: an immediate re-observe must not reuse the old state
      // while a delayed filesystem hint is still in flight.
      snapshot.monitor.generation++
      throw new ChannelError('stale_revision')
    }
  }
  private retain(target: Target, bytes: Buffer) {
    // A read completing after opt-out must neither retain nor publish old bytes, even
    // if the owner opted back in while Git/worker I/O was pending.
    this.checkRead(target)
    if (bytes.length > 16 * 1024 * 1024) throw new ChannelError('output_limit')
    const id = hash(bytes),
      db = this.r.core.db
    this.r.core.transaction(() => {
      db.prepare(
        'INSERT INTO repository_contents VALUES(?,?,?,?) ON CONFLICT(worktree_id,content_id) DO UPDATE SET touched=excluded.touched'
      ).run(target.worktree_id, id, bytes, Date.now())
      let size = Number(
        (
          db
            .prepare('SELECT COALESCE(SUM(length(content)),0) AS size FROM repository_contents')
            .get() as { size: number }
        ).size
      )
      for (const row of db
        .prepare(
          'SELECT worktree_id,content_id,length(content) AS size FROM repository_contents ORDER BY touched,rowid'
        )
        .all() as { worktree_id: string; content_id: string; size: number }[]) {
        if (size <= contentLimit) break
        db.prepare('DELETE FROM repository_contents WHERE worktree_id=? AND content_id=?').run(
          row.worktree_id,
          row.content_id
        )
        size -= row.size
      }
    })
    return id
  }
  private content(target: Target, id: string) {
    const row = this.r.core.db
      .prepare('SELECT content FROM repository_contents WHERE worktree_id=? AND content_id=?')
      .get(target.worktree_id, id) as { content: Uint8Array } | undefined
    if (!row) throw new ChannelError('content_expired')
    this.r.core.db
      .prepare('UPDATE repository_contents SET touched=? WHERE worktree_id=? AND content_id=?')
      .run(Date.now(), target.worktree_id, id)
    return Buffer.from(row.content)
  }
  private parseTree(bytes: Buffer, prefix = ''): TreeEntry[] {
    return decodeGit(bytes)
      .split('\0')
      .filter(Boolean)
      .flatMap((f) => {
        const m = f.match(/^(\d+) (\w+) ([a-f0-9]+)\s+(-|\d+)\t([\s\S]*)$/)
        if (!m) throw new ChannelError('git_failed')
        const path = prefix + m[5]!
        if (!safePath(path)) return []
        return [
          {
            path,
            name: path.split('/').at(-1)!,
            kind:
              m[1] === '160000'
                ? ('submodule' as const)
                : m[1] === '120000'
                  ? ('symlink' as const)
                  : m[2] === 'tree'
                    ? ('directory' as const)
                    : ('file' as const),
            oid: m[3]!,
            size: m[4] === '-' ? null : Number(m[4]),
          },
        ]
      })
  }
  private async immutable(
    target: Target,
    command: Extract<GitCommand, { kind: 'tree' | 'blob' | 'blob.size' }>,
    deadline?: number
  ) {
    const project = this.r.projects.get(target.project_id)
    const generation = this.cacheGeneration
    const key = JSON.stringify([
      generation,
      project.git_common_dir,
      this.config(target.project_id).fingerprint,
      command,
    ])
    const cached = this.objectCache.get(key)
    if (cached) return cached
    const bytes = await this.r.git.run(target.path, command, undefined, deadline)
    // Access is still checked by dispatch before publishing a hit or a newly loaded object.
    if (generation === this.cacheGeneration) this.objectCache.set(key, bytes)
    return bytes
  }
  private async commitTree(target: Target, commit: string, path = '', recursive = false) {
    // Resolve directory one component at a time; links/gitlinks are never dereferenced.
    let object = commit,
      prefix = ''
    for (const part of path.split('/').filter(Boolean)) {
      const entries = this.parseTree(await this.immutable(target, { kind: 'tree', object }))
      const dir = entries.find((e) => e.name === part)
      if (!dir || dir.kind !== 'directory') throw new ChannelError('unsafe_path')
      object = dir.oid!
      prefix += part + '/'
    }
    return this.parseTree(await this.immutable(target, { kind: 'tree', object, recursive }), prefix)
  }
  private async blobBytes(
    actor: AuthorityContext,
    target: Target,
    revision: RepositoryRevision,
    path: string,
    limit: number,
    includeIgnored = false
  ) {
    if (revision.kind === 'working') {
      const directIgnored =
        includeIgnored || Boolean(this.observations.get(revision.observation_id)?.includeIgnored)
      const o = await this.observation(actor, target, revision, directIgnored)
      if ((includeIgnored || o.includeIgnored) && !o.snapshot.byPath.has(path)) {
        try {
          await this.checkWorkingBoundary(target, path)
        } catch (error) {
          if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
            throw new ChannelError('not_found')
          throw error
        }
        const result = this.readFile(target, path, limit)
        await this.observation(actor, target, revision, directIgnored)
        return result
      }
      const snapshot = o.snapshot
      const entry = snapshot.byPath.get(path)
      if (!entry) {
        try {
          this.checked(target, path)
        } catch (error) {
          if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
            throw new ChannelError('not_found')
          throw error
        }
        throw new ChannelError('unsafe_path')
      }
      if (entry.kind !== 'file') throw new ChannelError('unsafe_path')
      this.checkObservedPath(target, snapshot, path)
      const result = this.readFile(target, path, limit)
      this.checkObservedPath(target, snapshot, path)
      await this.observation(actor, target, revision, directIgnored)
      return result
    }
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    const entry = (await this.commitTree(target, revision.commit, parent)).find(
      (e) => e.path === path
    )
    if (!entry) throw new ChannelError('not_found')
    if (entry.kind !== 'file') throw new ChannelError('unsafe_path')
    const size = Number(
      decodeGit(await this.immutable(target, { kind: 'blob.size', object: entry.oid! }))
    )
    if (size > limit) return { size, bytes: null }
    return { size, bytes: await this.immutable(target, { kind: 'blob', object: entry.oid! }) }
  }
  private async blob(actor: AuthorityContext, target: Target, p: Record<string, unknown>) {
    const result = await this.blobBytes(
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
      content_id: result.bytes ? this.retain(target, result.bytes) : null,
      size: result.size,
      binary,
      requires_larger_load: result.size > 1024 * 1024 && !p.larger,
      too_large: result.size > 16 * 1024 * 1024,
    }
  }
  private async refs(
    actor: AuthorityContext,
    target: Target,
    method: string,
    p: Record<string, unknown>
  ) {
    const continued = this.continuation(actor, method, p)
    const fields = decodeGit(await this.r.git.run(target.path, { kind: 'refs' })).split('\0')
    const entries: { name: string; commit: string | null; symbolic: string | null }[] = []
    for (let i = 0; i + 5 < fields.length; i += 6) {
      const name = fields[i]!.replace(/^\n/, '')
      if (!name) continue
      const commit =
        fields[i + 3] === 'commit'
          ? fields[i + 1]!
          : fields[i + 5] === 'commit'
            ? fields[i + 4]!
            : null
      entries.push({ name, commit, symbolic: fields[i + 2] || null })
    }
    const defaults = [
      ...new Set(
        entries
          .filter((e) => /^refs\/remotes\/[^/]+\/HEAD$/.test(e.name) && e.symbolic)
          .map((e) => e.symbolic!)
      ),
    ]
    const localDefaults = entries.filter((e) =>
      ['refs/heads/main', 'refs/heads/master'].includes(e.name)
    )
    const default_branch =
      this.config(target.project_id).default_branch ??
      (defaults.length === 1
        ? defaults[0]!
        : defaults.length === 0 && localDefaults.length === 1
          ? localDefaults[0]!.name
          : null)
    if (continued) {
      const saved = this.cursors.get(String(p.cursor))!
      if (
        hash(JSON.stringify(saved.rows)) !== hash(JSON.stringify(entries)) ||
        saved.extra.default_branch !== default_branch
      )
        throw new ChannelError('stale_cursor')
      return continued
    }
    return this.page(actor, method, p, entries, { default_branch })
  }
  private async history(
    actor: AuthorityContext,
    target: Target,
    method: string,
    p: Record<string, unknown>
  ) {
    const revision = p.revision as RepositoryRevision
    const commit =
      revision.kind === 'commit'
        ? revision.commit
        : (await this.observation(actor, target, revision)).revision.head
    if (!commit) {
      if (method === 'repository.v1.commit') throw new ChannelError('unborn_head')
      return this.page(actor, method, p, [])
    }
    this.prune()
    let offset = 0
    if (p.cursor) {
      const saved = this.cursors.get(String(p.cursor))
      if (
        !saved ||
        saved.owner !== actor.installation_id ||
        saved.target !== target.worktree_id ||
        saved.key !== this.key(method, p)
      )
        throw new ChannelError('stale_cursor')
      offset = Number(saved.extra.history_offset)
    }
    const rows = [],
      count = method.endsWith('.commit') ? 1 : Number(p.limit)
    let more = false,
      size = 1024
    // One Git process reads the whole page plus the row that says whether there is more.
    const fields = decodeGit(
      await this.r.git.run(target.path, {
        kind: 'history',
        commit,
        offset,
        limit: method.endsWith('.commit') ? 1 : count + 1,
        ...(p.path ? { path: String(p.path) } : {}),
      })
    ).split('\0')
    if (fields.length % 7 !== 1 || fields[fields.length - 1]!.trim())
      throw new ChannelError('unsupported_commit_metadata')
    for (let i = 0; i + 7 < fields.length; i += 7) {
      const f = fields.slice(i, i + 7)
      if (!/^[a-f0-9]{40,64}$/.test(f[0]!.trim()) || !/^(?:[a-f0-9]{40,64}(?: |$))*$/.test(f[1]!))
        throw new ChannelError('unsupported_commit_metadata')
      const row = {
        commit: f[0]!.trim(),
        parents: f[1]!.split(' ').filter(Boolean),
        author: f[2]!,
        email: f[3]!,
        authored_at: f[4]!,
        subject: f[5]!,
        message: f[6]!,
      }
      const bytes = Buffer.byteLength(JSON.stringify(row)) + 1
      if (bytes > 30000) throw new ChannelError('output_limit')
      if (method.endsWith('.commit')) return row
      if (rows.length === count || size + bytes > 32768) {
        more = true
        break
      }
      rows.push(row)
      size += bytes
    }
    let cursor: string | null = null
    if (more) {
      cursor = randomUUID()
      this.cursors.set(cursor, {
        owner: actor.installation_id,
        target: target.worktree_id,
        key: this.key(method, p),
        rows: [],
        offset: 0,
        expires: Date.now() + ttl,
        extra: { history_offset: offset + rows.length },
        omissions: [],
      })
    }
    return { entries: rows, cursor, incomplete: false, omissions: [] }
  }
  private async compare(
    actor: AuthorityContext,
    target: Target,
    method: string,
    p: Record<string, unknown>
  ) {
    let base = p.base as RepositoryComparisonBase,
      head = p.head as RepositoryRevision
    const mode = p.mode as Comparison['mode']
    if (base.kind === 'working') throw new ChannelError('invalid_revision')
    if (
      base.kind === 'empty' &&
      (head.kind !== 'working' || head.head !== null || mode === 'merge-base')
    )
      throw new ChannelError('invalid_revision')
    if (head.kind === 'working') await this.observation(actor, target, head)
    if (mode === 'merge-base') {
      const commit = head.kind === 'commit' ? head.commit : head.head
      if (!commit || base.kind !== 'commit') throw new ChannelError('invalid_revision')
      base = {
        kind: 'commit',
        commit: await this.r.git.text(target.path, {
          kind: 'merge-base',
          base: base.commit,
          head: commit,
        }),
      }
    }
    if ((mode === 'staged' || mode === 'unstaged') && head.kind !== 'working')
      throw new ChannelError('invalid_revision')
    const continued = this.continuation(actor, method, p)
    if (continued) return continued
    const baseObject =
      base.kind === 'empty'
        ? await this.r.git.text(target.path, { kind: 'empty.tree' })
        : base.commit
    const fields = decodeGit(
      await this.r.git.run(target.path, {
        kind: 'changes',
        base: baseObject,
        ...(head.kind === 'commit' ? { head: head.commit } : {}),
        staged: mode === 'staged',
        unstaged: mode === 'unstaged',
      })
    )
      .split('\0')
      .filter(Boolean)
    const rows: { path: string; status: string; index?: string; worktree?: string }[] = []
    for (let i = 0; i < fields.length; i += 2)
      if (safePath(fields[i + 1]!)) rows.push({ status: fields[i]!, path: fields[i + 1]! })
    if (head.kind === 'working') {
      const o = await this.observation(actor, target, head)
      for (const status of o.status) {
        const row = rows.find((r) => r.path === status.path)
        if (row) {
          row.index = status.index
          row.worktree = status.worktree
        } else if (status.index === '?' && mode !== 'staged')
          rows.push({ path: status.path, status: 'A', index: '?', worktree: '?' })
      }
      for (const row of rows) this.checkObservedPath(target, o.snapshot, row.path)
    }
    this.prune()
    const id = randomUUID()
    this.comparisons.set(id, {
      owner: actor.installation_id,
      target: target.worktree_id,
      base,
      baseObject,
      head,
      mode,
      paths: new Set(rows.map((r) => r.path)),
      patches: new Map(),
      expires: Date.now() + ttl,
    })
    return this.page(actor, method, p, rows, { comparison_id: id, base, head, mode })
  }
  private async patch(actor: AuthorityContext, target: Target, p: Record<string, unknown>) {
    this.prune()
    const comparison = this.comparisons.get(String(p.comparison_id)),
      path = String(p.path)
    if (
      !comparison ||
      comparison.owner !== actor.installation_id ||
      comparison.target !== target.worktree_id
    )
      throw new ChannelError('comparison_expired')
    if (!comparison.paths.has(path)) throw new ChannelError('not_found')
    const captured = comparison.patches.get(path)
    if (captured) {
      this.content(target, captured.content_id)
      return captured
    }
    let bytes: Buffer
    if (comparison.head.kind === 'working') {
      const o = await this.observation(actor, target, comparison.head)
      this.checkObservedPath(target, o.snapshot, path)
      if (o.status.some((s) => s.path === path && s.index === '?')) {
        const result = await this.blobBytes(actor, target, comparison.head, path, 1024 * 1024)
        if (!result.bytes || result.bytes.includes(0))
          throw new ChannelError('unsupported_binary_patch')
        const text = decodeGit(result.bytes),
          lines = text.split('\n')
        if (text.endsWith('\n')) lines.pop()
        bytes = Buffer.from(
          `--- /dev/null\n+++ ${JSON.stringify('b/' + path)}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => '+' + l).join('\n')}\n${text.endsWith('\n') ? '' : '\\ No newline at end of file\n'}`
        )
      } else
        bytes = await this.r.git.run(target.path, {
          kind: 'patch',
          base: comparison.baseObject,
          staged: comparison.mode === 'staged',
          unstaged: comparison.mode === 'unstaged',
          path,
        })
      this.checkObservedPath(target, o.snapshot, path)
      await this.observation(actor, target, comparison.head)
    } else
      bytes = await this.r.git.run(target.path, {
        kind: 'patch',
        base: comparison.baseObject,
        head: comparison.head.commit,
        path,
      })
    const capturedPatch = {
      content_id: this.retain(target, bytes),
      size: bytes.length,
      binary: false,
      requires_larger_load: false,
      too_large: false,
    }
    comparison.patches.set(path, capturedPatch)
    return capturedPatch
  }
  private async blame(actor: AuthorityContext, target: Target, p: Record<string, unknown>) {
    const revision = p.revision as RepositoryRevision,
      path = String(p.path)
    if (p.cursor && revision.kind === 'working') {
      const o = await this.observation(actor, target, revision)
      this.checked(target, path)
      this.checkObservedPath(target, o.snapshot, path)
    }
    const continued = this.continuation(actor, 'repository.v1.blame', p)
    if (continued) return continued
    const result = await this.blobBytes(actor, target, revision, path, 1024 * 1024)
    if (!result.bytes) throw new ChannelError('input_limit')
    if (result.bytes.includes(0)) throw new ChannelError('unsupported_binary')
    const text = decodeGit(result.bytes),
      content_id = this.retain(target, result.bytes),
      lines = text.split('\n')
    if (text.endsWith('\n')) lines.pop()
    const start = Number(p.start),
      count = Math.min(Number(p.count), Math.max(0, lines.length - start + 1))
    if (!count) return { content_id, entries: [], cursor: null, incomplete: false, omissions: [] }
    if (revision.kind === 'working') {
      const o = await this.observation(actor, target, revision)
      if (!revision.head || o.status.some((s) => s.path === path && s.index === '?'))
        return this.page(
          actor,
          'repository.v1.blame',
          { ...p, limit: count },
          lines.slice(start - 1, start - 1 + count).map((text, i) => ({
            line: start + i,
            original_line: start + i,
            commit: null,
            author: 'Uncommitted',
            text,
          })),
          { content_id }
        )
      if ((await this.head(target)) !== revision.head) throw new ChannelError('stale_revision')
    }
    const output = decodeGit(
      await this.r.git.run(target.path, {
        kind: 'blame',
        commit: revision.kind === 'commit' ? revision.commit : revision.head!,
        path,
        start,
        count,
        ...(revision.kind === 'working' ? { contents: result.bytes } : {}),
      })
    )
    const entries = []
    let entry = { line: 0, original_line: 0, commit: null as string | null, author: '', text: '' }
    for (const line of output.split('\n')) {
      const m = line.match(/^([a-f0-9]{40,64}) (\d+) (\d+)(?: \d+)?$/)
      if (m)
        entry = {
          line: Number(m[3]),
          original_line: Number(m[2]),
          commit: /^0+$/.test(m[1]!) ? null : m[1]!,
          author: '',
          text: '',
        }
      else if (line.startsWith('author ')) entry.author = line.slice(7)
      else if (line.startsWith('\t')) entries.push({ ...entry, text: line.slice(1) })
    }
    if (revision.kind === 'working') await this.observation(actor, target, revision)
    return this.page(actor, 'repository.v1.blame', { ...p, limit: count }, entries, { content_id })
  }
  private async search(
    actor: AuthorityContext,
    target: Target,
    method: string,
    p: Record<string, unknown>
  ): Promise<unknown> {
    const saved = p.cursor ? this.cursors.get(String(p.cursor)) : undefined
    if (
      p.cursor &&
      (!saved ||
        saved.owner !== actor.installation_id ||
        saved.target !== target.worktree_id ||
        saved.key !== this.key(method, p))
    )
      throw new ChannelError('stale_cursor')
    if (saved && (saved.offset < saved.rows.length || !saved.scan))
      return this.continuation(actor, method, p)
    const revision = p.revision as RepositoryRevision
    let files =
      saved?.scan?.files ??
      (revision.kind === 'commit'
        ? await this.commitTree(target, revision.commit, '', true)
        : (await this.observation(actor, target, revision)).files)
    // Explicit globs opt into dependency/build paths. Default searches reserve
    // their bounded scan budget for source, including ignored generated source.
    const working =
      revision.kind === 'working' ? await this.observation(actor, target, revision) : undefined
    if (!saved && !p.path_glob && !working?.snapshot.scope)
      files = files.filter(
        (f) =>
          !f.path
            .split('/')
            .slice(0, -1)
            .some((part) =>
              [
                'node_modules',
                'dist',
                'build',
                'out',
                'coverage',
                '.next',
                '.nuxt',
                '.output',
                'target',
              ].includes(part)
            )
      )
    if (!saved && p.scope === 'changed') {
      let paths: Set<string>
      if (revision.kind === 'working')
        paths = new Set((await this.observation(actor, target, revision)).status.map((s) => s.path))
      else {
        const detail = (await this.history(actor, target, 'repository.v1.commit', {
          ...p,
          cursor: undefined,
        })) as { parents: string[] }
        if (detail.parents[0]) {
          const fields = decodeGit(
            await this.r.git.run(target.path, {
              kind: 'changes',
              base: detail.parents[0],
              head: revision.commit,
            })
          )
            .split('\0')
            .filter(Boolean)
          paths = new Set(fields.filter((_v, i) => i % 2 === 1))
        } else paths = new Set(files.map((f) => f.path))
      }
      files = files.filter((f) => paths.has(f.path))
    }
    const start = Date.now(),
      omissions = new Set<string>(),
      rows: unknown[] = []
    if (working?.snapshot.truncated)
      omissions.add('observation truncated; narrow the observed path')
    let next = saved?.scan?.next ?? 0,
      line = saved?.scan?.line ?? 0,
      bytes = 0
    const pageParams = { ...p, cursor: undefined }
    const finish = () =>
      this.page(
        actor,
        method,
        pageParams,
        rows,
        {},
        [...omissions],
        next < files.length ? { files, next, line } : undefined
      )
    // All regular expressions, including glob matching, run off the event loop in a killable worker.
    const worker = new Worker(searchWorker, {
      eval: true,
      resourceLimits: { maxOldGenerationSizeMb: 32, stackSizeMb: 2 },
    })
    this.workers.add(worker)
    try {
      const call = (data: unknown) =>
        new Promise<any>((resolve, reject) => {
          const cleanup = () => {
            clearTimeout(timer)
            worker.off('message', message)
            worker.off('error', failure)
            worker.off('exit', exit)
          }
          const message = (value: any) => {
            cleanup()
            resolve(value)
          }
          const failure = () => {
            cleanup()
            reject(new ChannelError('search_worker_failed'))
          }
          const exit = () => failure()
          const timer = setTimeout(
            () => {
              cleanup()
              void worker.terminate()
              reject(new ChannelError('search_deadline'))
            },
            Math.max(1, 1000 - (Date.now() - start))
          )
          worker.once('message', message)
          worker.once('error', failure)
          worker.once('exit', exit)
          worker.postMessage(data)
        })
      const init = await call({
        init: true,
        query: p.query,
        mode: p.mode,
        case_sensitive: p.case_sensitive,
        path_glob: p.path_glob,
      })
      if (init.error) throw new ChannelError('unsupported_search_syntax')
      if (p.path_glob && !saved) {
        // Match in the terminable worker before consuming file/byte budgets or reading blobs.
        const filtered = await call({ filter_paths: files.map((file) => file.path) })
        files = files.filter((_file, index) => filtered.included[index])
      }
      for (; next < files.length; next++) {
        const file = files[next]!
        if (file.kind !== 'file') continue
        if (bytes >= 32 * 1024 * 1024 || Date.now() - start >= 750 || rows.length >= 1000) {
          omissions.add('scan limit; continue with cursor to cover remaining files')
          break
        }
        if (p.mode !== 'filename' && file.size !== null && file.size > 1024 * 1024) {
          omissions.add('files over 1 MiB skipped')
          continue
        }
        let content: Buffer | null = null,
          content_id: string | null = null
        if (p.mode !== 'filename') {
          if (file.size !== null && bytes + file.size > 32 * 1024 * 1024) {
            omissions.add('scan limit; continue with cursor to cover remaining files')
            break
          }
          if (revision.kind === 'working') {
            const snapshot = (await this.observation(actor, target, revision)).snapshot
            this.checkObservedPath(target, snapshot, file.path)
            content = this.readFile(target, file.path, 1024 * 1024).bytes
            this.checkObservedPath(target, snapshot, file.path)
          } else
            content = await this.r.git.run(
              target.path,
              { kind: 'blob', object: file.oid! },
              undefined,
              Math.max(1, 1000 - (Date.now() - start))
            )
          if (!content) {
            omissions.add('files over 1 MiB skipped')
            continue
          }
          bytes += content.length
          try {
            decodeGit(content)
          } catch {
            omissions.add('binary files skipped')
            continue
          }
          if (content.includes(0)) {
            omissions.add('binary files skipped')
            continue
          }
        }
        const found = await call({
          path: file.path,
          text: content ? decodeGit(content) : '',
          max: 1000 - rows.length,
          start: line,
        })
        if (found.matches.length && content) content_id = this.retain(target, content)
        for (const match of found.matches)
          rows.push({ path: file.path, line: match.line, text: match.text, content_id })
        if (found.truncated) omissions.add('matches or line text truncated')
        line = found.next ?? 0
        if (found.next !== undefined) {
          omissions.add('scan limit; continue with cursor to cover remaining matches')
          break
        }
      }
      if (revision.kind === 'working') await this.observation(actor, target, revision)
      return finish()
    } catch (e) {
      if (e instanceof ChannelError && ['search_deadline', 'git_timeout'].includes(e.code)) {
        // The outer read budget rechecks observation/authority after the worker budget expires.
        omissions.add(
          'search execution deadline; incomplete coverage; refine query or continue with cursor'
        )
        return finish()
      }
      throw e
    } finally {
      this.workers.delete(worker)
      await worker.terminate()
    }
  }
  private unwatch(id: string) {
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
  private async changeBaseline(target: Target) {
    const snapshot = await this.workingState(target)
    return baselineOf(snapshot, snapshot.monitor.gitdir)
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
    if (!snapshot || snapshot.monitor.closed) return true
    if (snapshot.signature !== snapshot.monitor.signature()) return true
    const probe = this.watchProbe(target.worktree_id)
    for (const path of probe.recent)
      if (pathMetadata(join(target.path, path)) !== (snapshot.stamps.get(path) ?? null)) return true
    if (probe.stamps !== snapshot.stamps) {
      probe.stamps = snapshot.stamps
      probe.scan = snapshot.stamps.entries()
    }
    // Bound idle work independently of repository size. A full traversal progresses over
    // many ticks; recently read working files are checked on every tick above.
    for (let i = 0; i < 128; i++) {
      const next = probe.scan!.next()
      if (next.done) {
        probe.scan = snapshot.stamps.entries()
        break
      }
      const [path, stamp] = next.value
      if (pathMetadata(join(target.path, path)) !== stamp) return true
    }
    return false
  }
  private async watchFingerprint(target: Target) {
    const monitor = await this.monitor(target)
    await this.configureMonitor(target, monitor)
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
  private async subscribe(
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
    try {
      const watched = await this.watchFingerprint(target)
      id = randomUUID()
      s = {
        explicitRenewal: !legacy,
        owner: actor,
        target,
        fingerprint: watched.cheap,
        visible: await this.watchVisible(target, watched),
        expires: Date.now() + 60000,
        watchers: [],
        checking: false,
        changes,
      }
      stream = changes
        ? await this.changes.open(target.worktree_id, () => this.changeBaseline(target))
        : undefined
      // Initial fingerprinting yields to token revocation, opt-out and shutdown.
      // Recheck before allocating timers/handles, not just when publishing the first hint.
      if (this.stopped) throw new ChannelError('resource_busy')
      if (
        prior &&
        (prior.expires < Date.now() || this.subscriptions.get(subscriptionId!) !== prior)
      )
        throw new ChannelError('unauthorized')
      this.checkRead(target)
      this.checkPublication(actor, { worktree_id: target.worktree_id })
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
      this.config(target.project_id)
      if (target.kind === 'external' && !this.config(target.project_id).external_read)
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
        () => this.changeBaseline(target),
        reason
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
          if (target.kind === 'external' && !this.config(target.project_id).external_read)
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
      const monitor = await this.monitor(target)
      if (s.monitor === monitor || !this.subscriptions.has(id)) return
      s.detach?.()
      s.monitor = monitor
      s.detach = monitor.listen((overflow) => (overflow ? run('overflow') : schedule()))
    }
    const reconcile = async (reason: 'filesystem' | 'reconciliation' | 'overflow') => {
      const started = performance.now()
      if (this.stopped || !this.subscriptions.has(id)) return
      if (s.expires < Date.now()) {
        this.unwatch(id)
        return
      }
      // Whoever still waits while a slot is free waits for its repository, not for this check.
      if (s.checking || this.active >= 4 || this.backgroundActive >= 1) {
        // Never lose overflow or a change hint while another read owns the job budget.
        if (reason === 'overflow' || s.dirty !== 'overflow') s.dirty = reason
        return
      }
      reason = s.dirty === 'overflow' ? 'overflow' : (s.dirty ?? reason)
      s.dirty = undefined
      s.checking = true
      let lost = false
      this.active++
      this.backgroundActive++
      try {
        if (s.expires < Date.now()) {
          this.unwatch(id)
          return
        }
        this.r.core.authority.check(actor, 'resource', target.worktree_id)
        await this.validate(target)
        if (changes) await attach()
        if (changes && reason !== 'overflow') {
          const recent = this.watchProbe(target.worktree_id).recent
          const batch = await this.changes.refreshFiles(target.worktree_id, recent, (path) => {
            try {
              const full = this.checked(target, path)
              const info = lstatSync(full)
              const stamp = pathMetadata(full)
              return info.isFile() && stamp ? { stamp, size: info.size } : null
            } catch {
              return null
            }
          })
          deliver(batch, 'open-file')
        }
        const watched = await this.watchFingerprint(target)
        if (this.stopped || !this.subscriptions.has(id)) return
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
          const visible = await this.watchVisible(target, watched)
          if (this.stopped || !this.subscriptions.has(id)) return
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
        this.backgroundActive--
        this.releaseJob()
        if (s.dirty && this.subscriptions.has(id) && !this.stopped) {
          // A hint heard during the scan must not cut the pause after a lost race short.
          if (lost) {
            clearTimeout(s.pending)
            s.pending = undefined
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
      if (this.stopped || !this.subscriptions.has(id)) return
      if (s.expires < Date.now()) {
        this.unwatch(id)
        return
      }
      // The next attempt is already scheduled; the interval must not run it early.
      if (reason === 'reconciliation' && s.dirty && s.pending) return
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
          const needed = this.watchNeedsReconcile(target)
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
      if (!s.pending)
        s.pending = setTimeout(() => {
          s.pending = undefined
          run('filesystem')
        }, 100)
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
          const w = this.r.watchers.watch(path, false, () =>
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
      changes ? 500 : 2000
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
    schedule()
    return {
      subscription_id: id,
      expires_at: new Date(s.expires).toISOString(),
      refresh_required: !follows,
      changes: position ?? stream,
    }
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
      else {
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
            result = await this.divergence(actor, target, p)
            break
          case 'repository.v1.refs':
            result = await this.refs(actor, target, method, p)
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
                    registration: this.registrationIdentity(
                      await this.deletionRegistration(target)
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
              entries = await this.commitTree(target, revision!.commit, String(p.path))
            else {
              const o = await this.observation(actor, target, revision!, directIgnored)
              const path = String(p.path ?? '')
              // Clients remember expanded directories after their contents are
              // deleted. Absence is a normal lookup result, not an unsafe path.
              if (existingEntry(path, () => this.checked(target, path)) === undefined)
                throw new ChannelError('not_found')
              if (
                path &&
                o.snapshot.byPath.get(path)?.kind !== 'directory' &&
                (!o.includeIgnored || o.snapshot.byPath.has(path))
              )
                throw new ChannelError('unsafe_path')
              if (o.snapshot.stamps.has(path)) this.checkObservedPath(target, o.snapshot, path)
              entries = o.snapshot.children.get(path) ?? []
              if (o.snapshot.truncated)
                omissions.push('observation truncated; narrow the observed path')
              // An explicit directory listing reads only its immediate children,
              // including a dependency directory deliberately pruned at observe.
              if (o.includeIgnored && path && path !== o.snapshot.scope) {
                await this.checkWorkingBoundary(target, path)
                const full = this.checkedWorkingPath(target, path)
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
            const bytes = this.content(target, String(p.content_id)),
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
            result = await this.history(actor, target, method, p)
            break
          case 'repository.v1.compare':
            result = await this.compare(actor, target, method, p)
            break
          case 'repository.v1.patch':
            result = await this.patch(actor, target, p)
            break
          case 'repository.v1.blame':
            result = await this.r.git.bounded(5000, () => this.blame(actor, target, p))
            break
          case 'repository.v1.search':
            result = await this.r.git.bounded(5000, () => this.search(actor, target, method, p))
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
            this.unwatch(String(p.subscription_id))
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
            this.checked(target, path)
            const direct = this.directTreeParents.get(result as object)
            if (direct) {
              if (pathMetadata(join(target.path, direct.path)) !== direct.stamp)
                throw new ChannelError('stale_revision')
            } else this.checkObservedPath(target, o.snapshot, path)
          }
          if (method === 'repository.v1.blame') {
            this.checked(target, String(p.path))
            this.checkObservedPath(target, o.snapshot, String(p.path))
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
              } else this.checkObservedPath(target, o.snapshot, entry.path)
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
    this.explicitRenewalInstallations.delete(installation)
    this.clearObjectCache()
    for (const [id, s] of this.subscriptions)
      if (s.owner.installation_id === installation) this.unwatch(id)
    for (const [id, o] of this.observations)
      if (o.owner === installation) this.observations.delete(id)
    for (const [id, c] of this.cursors) if (c.owner === installation) this.cursors.delete(id)
    for (const [id, c] of this.comparisons)
      if (c.owner === installation) this.comparisons.delete(id)
  }
  async stop() {
    this.stopped = true
    this.explicitRenewalInstallations.clear()
    for (const reader of [...this.readers]) reader.cancel()
    for (const monitor of this.monitors.values()) monitor.close()
    this.monitors.clear()
    this.snapshots.clear()
    this.watchProbes.clear()
    this.clearObjectCache()
    for (const id of this.subscriptions.keys()) this.unwatch(id)
    this.changes.clear()
    await Promise.all([...this.workers].map((w) => w.terminate()))
    await Promise.allSettled([...this.reconciliations])
    this.workers.clear()
  }
}

export const searchWorker = String.raw`
const { parentPort } = require('node:worker_threads');
let query, mode, sensitive, expression, glob;
const compileGlob = pattern => {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        i++;
        if (pattern[i + 1] === '/') { i++; source += '(?:.*/)?'; }
        else source += '.*';
      } else source += '[^/]*';
    } else if (c === '?') source += '[^/]';
    else if (c === '{') source += '(?:';
    else if (c === '}') source += ')';
    else if (c === ',') source += '|';
    else source += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  const re = new RegExp('^' + source + '$');
  return path => re.test(pattern.includes('/') ? path : path.slice(path.lastIndexOf('/') + 1));
};
parentPort.on('message', data => {
  if (data.init) {
    try {
      query = data.query; mode = data.mode; sensitive = data.case_sensitive;
      if (mode === 'regex') expression = new RegExp(query, sensitive ? '' : 'i');
      if (data.path_glob) {
        glob = compileGlob(data.path_glob);
      }
      parentPort.postMessage({ ok: true });
    } catch { parentPort.postMessage({ error: true }); }
    return;
  }
  if (data.filter_paths) {
    parentPort.postMessage({ included: data.filter_paths.map(path => !glob || glob(path)) });
    return;
  }
  const matches = []; let truncated = false, next;
  if (!glob || glob(data.path)) {
    const match = text => mode === 'regex' ? expression.test(text) : (sensitive ? text : text.toLowerCase()).includes(sensitive ? query : query.toLowerCase());
    if (mode === 'filename') { if (match(data.path)) matches.push({ line: 0, text: data.path }); }
    else {
      const lines = data.text.split('\n');
      for (let i = data.start || 0; i < lines.length; i++) if (match(lines[i])) {
        if (matches.length >= data.max) { truncated = true; next = i; break; }
        if (lines[i].length > 4096) truncated = true;
        matches.push({ line: i + 1, text: lines[i].slice(0,4096) });
      }
    }
  }
  parentPort.postMessage({ matches, truncated, next });
});
`
