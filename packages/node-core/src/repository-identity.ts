import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { ChannelError } from '@abele/channel-protocol'
import type { Project } from '@abele/node-protocol'
import { stableFingerprint, matchesLegacyFingerprint } from './filesystem-identity.js'
import { hash, type Target } from './repository-worktree.js'
import type { ResourceServices } from './resources.js'

export function projectFingerprint(p: Project) {
  return stableFingerprint([p.root_path, p.git_common_dir])
}
export function targetFingerprint(path: string) {
  return stableFingerprint([path, join(path, '.git')])
}
export function identityRefusal(p: Project) {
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

/**
 * Pins of registered folders and their worktrees, so that a folder replaced by another at the same
 * path never inherits its sessions or grants. Owns the upgrade of pins written by older releases.
 */
export class RepositoryIdentity {
  /** Old pins that were replaced by a stable one, with what replaced them. */
  readonly migrated = new Map<string, string>()
  constructor(private r: ResourceServices) {}
  migratePins() {
    const db = this.r.core.db
    for (const row of db
      .prepare('SELECT old_pin,new_pin FROM repository_identity_migrations')
      .all() as { old_pin: string; new_pin: string }[])
      this.migrated.set(row.old_pin, row.new_pin)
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
        this.migrated.set(pin, next)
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
      if (row && row.fingerprint !== projectFingerprint(p)) return true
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
        return targetFingerprint(target.path) !== target.fingerprint
      })
    } catch {
      return true
    }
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
      if (pin) return pin.fingerprint === projectFingerprint(p)
      // Older unregisters discarded the project pin. A plain repository's root
      // target pins the same root and common directory; linked roots cannot prove it.
      if (p.git_common_dir !== join(p.root_path, '.git')) return false
      const root = this.r.core.db
        .prepare(
          "SELECT fingerprint FROM repository_targets WHERE project_id=? AND kind='root' ORDER BY rowid DESC LIMIT 1"
        )
        .get(p.project_id) as { fingerprint: string } | undefined
      return !!root && root.fingerprint === targetFingerprint(p.root_path)
    } catch {
      return false
    }
  }
  /** Called only after registration, provisioning or a workspace Git inspection. */
  pinInspectedWorkspace(workspace: {
    workspace_id: string
    project_id: string
    path: string
    kind: string
  }) {
    const fingerprint = targetFingerprint(workspace.path)
    const previous = this.r.core.db
      .prepare(
        'SELECT worktree_id,fingerprint FROM repository_targets WHERE workspace_id=? AND active=1 ORDER BY rowid DESC LIMIT 1'
      )
      .get(workspace.workspace_id) as { worktree_id: string; fingerprint: string } | undefined
    if (previous) {
      if (previous.fingerprint && previous.fingerprint !== fingerprint)
        throw identityRefusal(this.r.projects.get(workspace.project_id))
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
        throw identityRefusal(this.r.projects.get(workspace.project_id))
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
        if (previous.fingerprint === targetFingerprint(workspace.path)) return previous.worktree_id
      } catch {
        /* Missing or uninspectable targets are identity refusals too. */
      }
    }
    throw identityRefusal(this.r.projects.get(workspace.project_id))
  }
}
