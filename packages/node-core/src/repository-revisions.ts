import { randomUUID } from 'node:crypto'
import { ChannelError, type AuthorityContext } from '@abele/channel-protocol'
import {
  RepositoryRefsPageSchema,
  type RepositoryComparisonBase,
  type RepositoryRevision,
} from '@abele/node-protocol'
import { decodeGit } from './git.js'
import type { RepositoryObjects } from './repository-objects.js'
import { checkObservedPath, type WorkingSnapshot } from './repository-scan.js'
import {
  checkedPath,
  checkWorkingBoundary,
  hash,
  headCommit,
  readWorktreeFile,
  safePath,
  type Status,
  type Target,
  type TreeEntry,
} from './repository-worktree.js'
import type { ResourceServices } from './resources.js'

/** How long an observation, a cursor or a comparison may be used. */
export const ttl = 10 * 60 * 1000
export interface Observation {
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
export interface Continuation {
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
/** What reading a revision needs from the service that owns observations, cursors and authority. */
export interface RepositoryReads {
  readonly observations: ReadonlyMap<string, Observation>
  readonly cursors: Map<string, Continuation>
  defaultBranch(project_id: string): string | null
  prune(): void
  page(
    actor: AuthorityContext,
    method: string,
    p: Record<string, unknown>,
    rows: unknown[],
    extra?: Record<string, unknown>,
    omissions?: string[],
    scan?: Continuation['scan']
  ): Record<string, unknown>
  continuation(
    actor: AuthorityContext,
    method: string,
    p: Record<string, unknown>
  ): Record<string, unknown> | undefined
  observation(
    actor: AuthorityContext,
    target: Target,
    revision: RepositoryRevision,
    directIgnored?: boolean
  ): Promise<Observation>
}
/** One query, whatever page of it is asked for. */
export function queryKey(method: string, p: Record<string, unknown>) {
  const { cursor: _c, limit: _l, ...query } = p
  return hash(JSON.stringify([method, query]))
}

/** Refs, history, comparisons, blame and file bytes of commits and observed working trees. */
export class RepositoryRevisions {
  readonly comparisons = new Map<string, Comparison>()
  constructor(
    private r: ResourceServices,
    private objects: RepositoryObjects,
    private reads: RepositoryReads
  ) {}
  async divergence(actor: AuthorityContext, target: Target, p: Record<string, unknown>) {
    const base_ref =
      p.base_ref === undefined
        ? RepositoryRefsPageSchema.parse(
            await this.refs(actor, target, 'repository.v1.refs', {
              worktree_id: target.worktree_id,
              limit: 256,
            })
          ).default_branch
        : String(p.base_ref)
    const head_commit = await headCommit(this.r.git, target)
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
  async blobBytes(
    actor: AuthorityContext,
    target: Target,
    revision: RepositoryRevision,
    path: string,
    limit: number,
    includeIgnored = false
  ) {
    if (revision.kind === 'working') {
      const directIgnored =
        includeIgnored ||
        Boolean(this.reads.observations.get(revision.observation_id)?.includeIgnored)
      const o = await this.reads.observation(actor, target, revision, directIgnored)
      if ((includeIgnored || o.includeIgnored) && !o.snapshot.byPath.has(path)) {
        try {
          await checkWorkingBoundary(this.r.git, target, path)
        } catch (error) {
          if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
            throw new ChannelError('not_found')
          throw error
        }
        const result = readWorktreeFile(target, path, limit)
        await this.reads.observation(actor, target, revision, directIgnored)
        return result
      }
      const snapshot = o.snapshot
      const entry = snapshot.byPath.get(path)
      if (!entry) {
        try {
          checkedPath(target, path)
        } catch (error) {
          if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
            throw new ChannelError('not_found')
          throw error
        }
        throw new ChannelError('unsafe_path')
      }
      if (entry.kind !== 'file') throw new ChannelError('unsafe_path')
      checkObservedPath(target, snapshot, path)
      const result = readWorktreeFile(target, path, limit)
      checkObservedPath(target, snapshot, path)
      await this.reads.observation(actor, target, revision, directIgnored)
      return result
    }
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    const entry = (await this.objects.commitTree(target, revision.commit, parent)).find(
      (e) => e.path === path
    )
    if (!entry) throw new ChannelError('not_found')
    if (entry.kind !== 'file') throw new ChannelError('unsafe_path')
    const size = Number(
      decodeGit(await this.objects.immutable(target, { kind: 'blob.size', object: entry.oid! }))
    )
    if (size > limit) return { size, bytes: null }
    return {
      size,
      bytes: await this.objects.immutable(target, { kind: 'blob', object: entry.oid! }),
    }
  }
  async refs(actor: AuthorityContext, target: Target, method: string, p: Record<string, unknown>) {
    const continued = this.reads.continuation(actor, method, p)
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
      this.reads.defaultBranch(target.project_id) ??
      (defaults.length === 1
        ? defaults[0]!
        : defaults.length === 0 && localDefaults.length === 1
          ? localDefaults[0]!.name
          : null)
    if (continued) {
      const saved = this.reads.cursors.get(String(p.cursor))!
      if (
        hash(JSON.stringify(saved.rows)) !== hash(JSON.stringify(entries)) ||
        saved.extra.default_branch !== default_branch
      )
        throw new ChannelError('stale_cursor')
      return continued
    }
    return this.reads.page(actor, method, p, entries, { default_branch })
  }
  async history(
    actor: AuthorityContext,
    target: Target,
    method: string,
    p: Record<string, unknown>
  ) {
    const revision = p.revision as RepositoryRevision
    const commit =
      revision.kind === 'commit'
        ? revision.commit
        : (await this.reads.observation(actor, target, revision)).revision.head
    if (!commit) {
      if (method === 'repository.v1.commit') throw new ChannelError('unborn_head')
      return this.reads.page(actor, method, p, [])
    }
    this.reads.prune()
    let offset = 0
    if (p.cursor) {
      const saved = this.reads.cursors.get(String(p.cursor))
      if (
        !saved ||
        saved.owner !== actor.installation_id ||
        saved.target !== target.worktree_id ||
        saved.key !== queryKey(method, p)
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
      this.reads.cursors.set(cursor, {
        owner: actor.installation_id,
        target: target.worktree_id,
        key: queryKey(method, p),
        rows: [],
        offset: 0,
        expires: Date.now() + ttl,
        extra: { history_offset: offset + rows.length },
        omissions: [],
      })
    }
    return { entries: rows, cursor, incomplete: false, omissions: [] }
  }
  async compare(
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
    if (head.kind === 'working') await this.reads.observation(actor, target, head)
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
    const continued = this.reads.continuation(actor, method, p)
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
      const o = await this.reads.observation(actor, target, head)
      for (const status of o.status) {
        const row = rows.find((r) => r.path === status.path)
        if (row) {
          row.index = status.index
          row.worktree = status.worktree
        } else if (status.index === '?' && mode !== 'staged')
          rows.push({ path: status.path, status: 'A', index: '?', worktree: '?' })
      }
      for (const row of rows) checkObservedPath(target, o.snapshot, row.path)
    }
    this.reads.prune()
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
    return this.reads.page(actor, method, p, rows, { comparison_id: id, base, head, mode })
  }
  async patch(actor: AuthorityContext, target: Target, p: Record<string, unknown>) {
    this.reads.prune()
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
      this.objects.content(target, captured.content_id)
      return captured
    }
    let bytes: Buffer
    if (comparison.head.kind === 'working') {
      const o = await this.reads.observation(actor, target, comparison.head)
      checkObservedPath(target, o.snapshot, path)
      if (o.status.some((s) => s.path === path && s.index === '?')) {
        const result = await this.blobBytes(actor, target, comparison.head, path, 1024 * 1024)
        if (!result.bytes || result.bytes.includes(0))
          throw new ChannelError('unsupported_binary_patch')
        const text = decodeGit(result.bytes),
          lines = text.split('\n')
        if (text.endsWith('\n')) lines.pop()
        const hunk = `@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => '+' + l).join('\n')}\n${text.endsWith('\n') ? '' : '\\ No newline at end of file\n'}`
        // An empty file has no line to add.
        bytes = Buffer.from(
          `--- /dev/null\n+++ ${JSON.stringify('b/' + path)}\n${text ? hunk : ''}`
        )
      } else
        bytes = await this.r.git.run(target.path, {
          kind: 'patch',
          base: comparison.baseObject,
          staged: comparison.mode === 'staged',
          unstaged: comparison.mode === 'unstaged',
          path,
        })
      checkObservedPath(target, o.snapshot, path)
      await this.reads.observation(actor, target, comparison.head)
    } else
      bytes = await this.r.git.run(target.path, {
        kind: 'patch',
        base: comparison.baseObject,
        head: comparison.head.commit,
        path,
      })
    const capturedPatch = {
      content_id: this.objects.retain(target, bytes),
      size: bytes.length,
      binary: false,
      requires_larger_load: false,
      too_large: false,
    }
    comparison.patches.set(path, capturedPatch)
    return capturedPatch
  }
  async blame(actor: AuthorityContext, target: Target, p: Record<string, unknown>) {
    const revision = p.revision as RepositoryRevision,
      path = String(p.path)
    if (p.cursor && revision.kind === 'working') {
      const o = await this.reads.observation(actor, target, revision)
      checkedPath(target, path)
      checkObservedPath(target, o.snapshot, path)
    }
    const continued = this.reads.continuation(actor, 'repository.v1.blame', p)
    if (continued) return continued
    const result = await this.blobBytes(actor, target, revision, path, 1024 * 1024)
    if (!result.bytes) throw new ChannelError('input_limit')
    if (result.bytes.includes(0)) throw new ChannelError('unsupported_binary')
    const text = decodeGit(result.bytes),
      content_id = this.objects.retain(target, result.bytes),
      lines = text.split('\n')
    if (text.endsWith('\n')) lines.pop()
    const start = Number(p.start),
      count = Math.min(Number(p.count), Math.max(0, lines.length - start + 1))
    if (!count) return { content_id, entries: [], cursor: null, incomplete: false, omissions: [] }
    if (revision.kind === 'working') {
      const o = await this.reads.observation(actor, target, revision)
      if (!revision.head || o.status.some((s) => s.path === path && s.index === '?'))
        return this.reads.page(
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
      if ((await headCommit(this.r.git, target)) !== revision.head)
        throw new ChannelError('stale_revision')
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
    if (revision.kind === 'working') await this.reads.observation(actor, target, revision)
    return this.reads.page(actor, 'repository.v1.blame', { ...p, limit: count }, entries, {
      content_id,
    })
  }
}
