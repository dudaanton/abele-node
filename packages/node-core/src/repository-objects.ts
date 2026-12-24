import { ChannelError } from '@abele/channel-protocol'
import { decodeGit, type GitCommand } from './git.js'
import { RepositoryObjectCache } from './object-cache.js'
import { hash, safePath, type Target, type TreeEntry } from './repository-worktree.js'
import type { ResourceServices } from './resources.js'

const contentLimit = 64 * 1024 * 1024

function parseTree(bytes: Buffer, prefix = ''): TreeEntry[] {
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

/**
 * Bytes that never change under their name: Git objects read from a repository, cached in memory,
 * and the contents handed out by id, kept in `repository_contents` up to a total size.
 */
export class RepositoryObjects {
  private cache = new RepositoryObjectCache()
  private generation = 0
  constructor(
    private r: ResourceServices,
    /** Throws unless this target may be read now. */
    private checkRead: (target: Target) => void,
    /** The current registration of a project, part of every cache key. */
    private registration: (project_id: string) => string
  ) {}
  resourceStats() {
    return this.cache.resourceStats()
  }
  /** Also keeps out an object whose read started before this. */
  clear() {
    this.generation++
    this.cache.clear()
  }
  async immutable(
    target: Target,
    command: Extract<GitCommand, { kind: 'tree' | 'blob' | 'blob.size' }>,
    deadline?: number
  ) {
    const project = this.r.projects.get(target.project_id)
    const generation = this.generation
    const key = JSON.stringify([
      generation,
      project.git_common_dir,
      this.registration(target.project_id),
      command,
    ])
    const cached = this.cache.get(key)
    if (cached) return cached
    const bytes = await this.r.git.run(target.path, command, undefined, deadline)
    // Access is still checked by dispatch before publishing a hit or a newly loaded object.
    if (generation === this.generation) this.cache.set(key, bytes)
    return bytes
  }
  async commitTree(target: Target, commit: string, path = '', recursive = false) {
    // Resolve directory one component at a time; links/gitlinks are never dereferenced.
    let object = commit,
      prefix = ''
    for (const part of path.split('/').filter(Boolean)) {
      const entries = parseTree(await this.immutable(target, { kind: 'tree', object }))
      const dir = entries.find((e) => e.name === part)
      if (!dir || dir.kind !== 'directory') throw new ChannelError('unsafe_path')
      object = dir.oid!
      prefix += part + '/'
    }
    return parseTree(await this.immutable(target, { kind: 'tree', object, recursive }), prefix)
  }
  retain(target: Target, bytes: Buffer) {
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
  content(target: Target, id: string) {
    const row = this.r.core.db
      .prepare('SELECT content FROM repository_contents WHERE worktree_id=? AND content_id=?')
      .get(target.worktree_id, id) as { content: Uint8Array } | undefined
    if (!row) throw new ChannelError('content_expired')
    this.r.core.db
      .prepare('UPDATE repository_contents SET touched=? WHERE worktree_id=? AND content_id=?')
      .run(Date.now(), target.worktree_id, id)
    return Buffer.from(row.content)
  }
}
