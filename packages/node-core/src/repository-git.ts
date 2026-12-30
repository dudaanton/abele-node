import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  realpathSync,
  unlinkSync,
  type Stats,
} from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { ChannelError, type AuthorityContext } from '@abele/channel-protocol'
import {
  GIT_WRITE_ERROR_MESSAGES,
  REPOSITORY_GIT_MUTATIONS,
  type GitFailureCode,
  type GitInfo,
} from '@abele/node-protocol'
import type { ResourceServices } from './resources.js'
import type { RepositoryTarget } from './repository.js'
import { canonical } from './canonical.js'
import { pathMetadata } from './worktree-monitor.js'
import { OwnerGit, stripCredentials, type OwnerGitResult } from './git-owner.js'
import { createBranch, fetchRemote } from './repository-git-refs.js'
import { Shutdown } from './shutdown.js'

import { hostGitOutput } from './host-git-output.js'

const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex')
type Params = Record<string, unknown>
type Operation = 'rebase' | 'merge' | 'cherry-pick' | 'revert'
export interface Failure {
  state: 'failed'
  code: GitFailureCode
  message: string
  output: string
}
export const fail = (code: GitFailureCode, output = ''): Failure => ({
  state: 'failed',
  code,
  message: GIT_WRITE_ERROR_MESSAGES[code] ?? code,
  output: output.slice(-4096),
})
/** A failure this node explains in its own words. */
const refusal = (code: GitFailureCode, message: string): Failure => ({
  ...fail(code, message),
  message: message.slice(0, 512),
})
export const AUTH =
  /Authentication failed|Permission denied|could not read (Username|Password)|terminal prompts disabled|Invalid username or password|The requested URL returned error: 40[13]|Repository not found|access denied/i
export const UNREACHABLE =
  /Could not resolve host|Connection refused|Connection timed out|Operation timed out|Network is unreachable|unable to access|Could not read from remote repository|does not appear to be a git repository|No such device or address/i
const STALE = /\(stale info\)/
const REJECTED = /\[rejected\]|\(fetch first\)|non-fast-forward|\[remote rejected\]/i
const HOOK = /hook declined|pre-push hook|hook .* failed/i
/** A remote name we are willing to pass as an argument: never option-like. */
export const REMOTE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
export const COMMIT = /^[a-f0-9]{40,64}$/

/** Remove credentials from a remote URL; scp-like and ssh users are not secrets. */
export function sanitizeRemoteUrl(url: string) {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/([^/]*@)?(.*)$/i.exec(url)
  if (!scheme) return stripCredentials(url)
  const [, protocol, userinfo, rest] = scheme
  const keepUser =
    /^ssh$|^git\+ssh$|^ssh\+git$/i.test(protocol!) && userinfo && !userinfo.includes(':')
  return `${protocol}://${keepUser ? userinfo : ''}${rest}`.replace(/[?#].*$/, '')
}
/** Which hosted repository a remote is, when it looks like one. */
export function remoteForge(url: string): GitInfo['remotes'][number]['forge'] {
  const match =
    /^(?:https?|ssh|git|git\+ssh|ssh\+git):\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/*$/i.exec(
      url
    ) ?? /^(?:[^@/:]+@)?([^/:]+):(?!\/)(.+?)(?:\.git)?\/*$/.exec(url)
  if (!match) return null
  const host = match[1]!.toLowerCase(),
    parts = match[2]!.split('/').filter(Boolean)
  if (parts.length < 2 || !host.includes('.')) return null
  return {
    kind:
      host === 'github.com' || host.endsWith('.github.com')
        ? 'github'
        : host.includes('gitlab')
          ? 'gitlab'
          : 'other',
    host: host.replace(/^ssh\.(github\.com)$/, '$1'),
    owner: parts.slice(0, -1).join('/'),
    name: parts[parts.length - 1]!,
  }
}

/**
 * Explicit owner git writes on a repository target: stage, discard, commit, update from base,
 * push. Authority is the target's editing permission; each write is a durable operation whose
 * interrupted effect settles as `outcome_unknown` and is never replayed.
 */
export class RepositoryGitService {
  readonly owner: OwnerGit
  /** Test hook: runs after the durable intent and before the git effect. */
  fault?: (method: string) => void | Promise<void>
  constructor(private r: ResourceServices) {
    this.owner = new OwnerGit(r.git.executable, undefined, undefined, r.git.diagnostics)
    r.core.db.exec(
      `CREATE TABLE IF NOT EXISTS repository_git_effects(principal_id TEXT NOT NULL, operation_id TEXT NOT NULL, request_hash TEXT NOT NULL, PRIMARY KEY(principal_id,operation_id));`
    )
    // Effects a previous run did not finish: settled as unknown, never repeated.
    for (const row of r.core.db.prepare('SELECT * FROM repository_git_effects').all() as {
      principal_id: string
      operation_id: string
      request_hash: string
    }[])
      r.core.transaction(() => {
        r.core.db
          .prepare('INSERT OR IGNORE INTO operations VALUES(?,?,?,?)')
          .run(
            row.principal_id,
            row.operation_id,
            row.request_hash,
            JSON.stringify({ state: 'outcome_unknown' })
          )
        r.core.db
          .prepare('DELETE FROM repository_git_effects WHERE principal_id=? AND operation_id=?')
          .run(row.principal_id, row.operation_id)
      })
  }
  private writes = new Set<Promise<unknown>>()
  private stopping = false
  /**
   * Start no more writes. Those that run have until 0.8 of the shutdown to end by themselves, and
   * then git ends with everything it started: it is a group of its own, which would outlive the
   * node and write behind the back of the next one. Resolves when every write has its outcome.
   */
  async stop(shutdown = new Shutdown()) {
    if (!this.stopping) {
      this.stopping = true
      setTimeout(
        () => this.owner.interrupt(Math.min(this.owner.graceMs, shutdown.left(0.92))),
        shutdown.left(0.8)
      ).unref()
    }
    await Promise.allSettled([...this.writes])
  }
  handles(method: string) {
    return method.startsWith('repository.v1.git.')
  }
  isMutation(method: string) {
    return (REPOSITORY_GIT_MUTATIONS as readonly string[]).includes(method)
  }
  async request(actor: AuthorityContext, method: string, p: Params, operation?: string) {
    if (method === 'repository.v1.git.info') return this.info(actor, p)
    if (!this.isMutation(method)) throw new ChannelError('unsupported_method')
    if (!operation || operation.length > 128) throw new ChannelError('operation_id_required')
    const core = this.r.core
    const previous = core.operationReceipt(actor, method, p, operation)
    if (previous) return previous.result
    const target = await this.r.repository.writableTarget(actor, String(p.worktree_id))
    // One write at a time per worktree; a retry waits for the effect it repeats.
    const write = this.r.git.serialize('git-write:' + target.path, async () => {
      const previous = core.operationReceipt(actor, method, p, operation)
      if (previous) return previous.result
      const pending = core.db
        .prepare(
          'SELECT request_hash FROM repository_git_effects WHERE principal_id=? AND operation_id=?'
        )
        .get(actor.installation_id, operation) as { request_hash: string } | undefined
      if (pending) {
        if (pending.request_hash !== hash({ method, params: p }))
          throw new ChannelError('idempotency_mismatch')
        return this.finish(actor, method, p, operation, target, { state: 'outcome_unknown' })
      }
      if (this.stopping) throw new ChannelError('resource_busy')
      let started = false
      const effect = async () => {
        if (this.stopping) throw new ChannelError('resource_busy')
        this.r.repository.checkWritable(actor, target.worktree_id)
        const reserved = core.reserveOperation(actor, method, p, operation, () => {
          core.db
            .prepare('INSERT INTO repository_git_effects VALUES(?,?,?)')
            .run(actor.installation_id, operation, hash({ method, params: p }))
        })
        if (reserved) throw new Replayed(reserved.result)
        started = true
        await this.fault?.(method)
      }
      let result: unknown
      try {
        result = await this.operate(actor, method, p, target, effect, operation)
      } catch (e) {
        if (e instanceof Replayed) return e.result
        if (!started) throw e
        result = { state: 'outcome_unknown' }
      }
      return this.finish(actor, method, p, operation, target, result)
    })
    this.writes.add(write)
    try {
      return await write
    } finally {
      this.writes.delete(write)
    }
  }
  private finish(
    actor: AuthorityContext,
    method: string,
    p: Params,
    operation: string,
    target: RepositoryTarget,
    result: unknown
  ) {
    const receipt = this.r.core.commitOperation(actor, method, p, operation, () => {
      this.r.core.db
        .prepare('DELETE FROM repository_git_effects WHERE principal_id=? AND operation_id=?')
        .run(actor.installation_id, operation)
      return result
    })
    try {
      this.r.repository.gitChanged(actor, target)
    } catch {
      // A refresh hint is best effort; the receipt is what the client relies on.
    }
    return receipt
  }
  private operate(
    actor: AuthorityContext,
    method: string,
    p: Params,
    target: RepositoryTarget,
    effect: () => Promise<void>,
    operation: string
  ): Promise<unknown> {
    switch (method) {
      case 'repository.v1.git.stage':
        return this.stage(p, target, effect)
      case 'repository.v1.git.unstage':
        return this.unstage(actor, p, target, effect)
      case 'repository.v1.git.discard':
        return this.discard(actor, p, target, effect)
      case 'repository.v1.git.commit':
        return this.commit(actor, p, target, effect, operation)
      case 'repository.v1.git.update':
        return this.update(actor, p, target, effect)
      case 'repository.v1.git.continue':
        return this.continue(p, target, effect)
      case 'repository.v1.git.abort':
        return this.abort(p, target, effect)
      case 'repository.v1.git.push':
        return this.push(p, target, effect)
      case 'repository.v1.git.fetch':
        return fetchRemote(this, p, target, effect)
      case 'repository.v1.git.create_branch':
        return createBranch(this, p, target, effect)
      default:
        throw new ChannelError('unsupported_method')
    }
  }
  git(target: RepositoryTarget, args: string[], options?: Parameters<OwnerGit['run']>[2]) {
    return this.owner.run(target.path, args, { timeoutMs: 15000, ...options })
  }
  async text(target: RepositoryTarget, args: string[], probe = true) {
    const r = await this.git(target, args, { probe })
    return r.code === 0 ? r.stdout.toString('utf8').trim() : null
  }
  async expectHead(target: RepositoryTarget, expected: unknown) {
    const head = await this.r.repository.headOf(target)
    if (head !== expected) throw new ChannelError('stale_revision')
    return head
  }
  async branch(target: RepositoryTarget) {
    return this.text(target, ['symbolic-ref', '--quiet', 'HEAD'])
  }
  async operation(target: RepositoryTarget): Promise<Operation | null> {
    const dir = (await this.r.git.text(target.path, { kind: 'directory' })).trim()
    if (existsSync(join(dir, 'rebase-merge')) || existsSync(join(dir, 'rebase-apply')))
      return 'rebase'
    if (existsSync(join(dir, 'MERGE_HEAD'))) return 'merge'
    if (existsSync(join(dir, 'CHERRY_PICK_HEAD'))) return 'cherry-pick'
    if (existsSync(join(dir, 'REVERT_HEAD'))) return 'revert'
    return null
  }
  /** Unmerged index entries; the index alone, so nothing in the worktree is read. */
  async conflicted(target: RepositoryTarget) {
    const r = await this.git(target, ['ls-files', '--unmerged', '-z'], { probe: true })
    if (r.code !== 0) throw new ChannelError('git_failed')
    const paths = r.stdout
      .toString('utf8')
      .split('\0')
      .map((row) => row.slice(row.indexOf('\t') + 1))
      .filter(Boolean)
    return [...new Set(paths)].slice(0, 1000)
  }
  private async author(target: RepositoryTarget) {
    const ident = await this.text(target, ['var', 'GIT_AUTHOR_IDENT'])
    const match = ident && /^(.*) <(.*)> \d+ [+-]\d{4}$/.exec(ident)
    return match && match[1] && match[2] ? { name: match[1], email: match[2] } : null
  }
  async remotes(target: RepositoryTarget) {
    const names = ((await this.text(target, ['remote'])) ?? '')
      .split('\n')
      .map((n) => n.trim())
      .filter(Boolean)
    return names.filter((n) => REMOTE.test(n)).slice(0, 32)
  }
  async upstream(target: RepositoryTarget, branch: string) {
    const row = await this.text(target, [
      'for-each-ref',
      '--format=%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)',
      branch,
    ])
    if (!row) return null
    const [ref, remote, remoteRef] = row.split('\0')
    return ref && remote && remoteRef ? { ref, remote, branch: remoteRef } : null
  }
  /** The branch's upstream with its local remote-tracking commit and ahead/behind (no fetch). */
  async tracking(
    target: RepositoryTarget,
    head: string | null,
    branch: string
  ): Promise<GitInfo['upstream']> {
    const tracked = await this.upstream(target, branch)
    if (!tracked) return null
    let ahead: number | null = null,
      behind: number | null = null
    const remoteHead = await this.text(target, [
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      tracked.ref + '^{commit}',
    ])
    const commit = remoteHead && COMMIT.test(remoteHead) ? remoteHead : null
    if (head && commit) {
      const counts = (
        (await this.text(target, [
          'rev-list',
          '--left-right',
          '--count',
          `${head}...${commit}`,
          '--',
        ])) ?? ''
      )
        .split(/\s+/)
        .map(Number)
      if (counts.length === 2 && counts.every((n) => Number.isSafeInteger(n) && n >= 0))
        [ahead, behind] = counts as [number, number]
    }
    return { ...tracked, commit, ahead, behind }
  }
  private async hasHook(target: RepositoryTarget, names: string[]) {
    // Where the write's hooks are: the owner's setting, which a probe pins away. Neither runs one.
    const configured = await this.text(target, ['config', '--get', 'core.hooksPath'], false)
    const hooks = configured
      ? isAbsolute(configured)
        ? configured
        : join(target.path, configured)
      : await this.text(
          target,
          ['rev-parse', '--path-format=absolute', '--git-path', 'hooks'],
          false
        )
    if (!hooks) return false
    return names.some((name) => {
      try {
        accessSync(join(hooks, name), constants.X_OK)
        return true
      } catch {
        return false
      }
    })
  }
  private async stage(p: Params, target: RepositoryTarget, effect: () => Promise<void>) {
    const head = await this.expectHead(target, p.expected_head)
    await effect()
    const r = await this.git(
      target,
      p.all ? ['add', '--all'] : ['add', '--all', '--', ...(p.paths as string[])],
      { timeoutMs: 60000 }
    )
    return r.code === 0 ? { state: 'applied', head } : fail('git_failed', r.output)
  }
  /** The staged changes this write takes, if the client says which observation showed them. */
  private async expectStaged(actor: AuthorityContext, p: Params, target: RepositoryTarget) {
    if (p.expected_observation_id !== undefined)
      await this.r.repository.checkObservedStaged(
        actor,
        target,
        String(p.expected_observation_id),
        p.paths as string[] | undefined
      )
  }
  private async unstage(
    actor: AuthorityContext,
    p: Params,
    target: RepositoryTarget,
    effect: () => Promise<void>
  ) {
    const head = await this.expectHead(target, p.expected_head)
    const paths = p.all ? ['.'] : (p.paths as string[])
    await this.expectStaged(actor, p, target)
    await effect()
    const r = await this.git(
      target,
      head === null
        ? ['rm', '-r', '--cached', '--quiet', '--ignore-unmatch', '--', ...paths]
        : ['restore', '--staged', '--', ...paths],
      { timeoutMs: 60000 }
    )
    return r.code === 0 ? { state: 'applied', head } : fail('git_failed', r.output)
  }
  /**
   * The untracked or newly added regular file or link to delete, without following links on the
   * way to it; null when it is already gone. Anything else is refused.
   */
  private removable(target: RepositoryTarget, path: string) {
    const file = join(target.path, path)
    try {
      let full = target.path
      for (const part of path.split('/').slice(0, -1)) {
        full = join(full, part)
        const s = lstatSync(full)
        if (s.isSymbolicLink() || !s.isDirectory()) throw new ChannelError('unsafe_path')
      }
      if (realpathSync(dirname(file)) !== dirname(file)) throw new ChannelError('unsafe_path')
      const s = lstatSync(file)
      if (!s.isFile() && !s.isSymbolicLink()) throw new ChannelError('unsafe_path')
      return file
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw e
    }
  }
  /**
   * What stands where git would put a file back: the path itself, or a parent that is no longer
   * a folder. Git replaces either without a word, a folder with everything in it.
   */
  private occupant(target: RepositoryTarget, path: string) {
    const parts = path.split('/')
    for (let i = 1; i <= parts.length; i++) {
      const at = parts.slice(0, i).join('/')
      let s: Stats
      try {
        s = lstatSync(join(target.path, at))
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw e
      }
      if (i === parts.length || !s.isDirectory()) return { path: at, stats: s }
    }
    return null
  }
  private async discard(
    actor: AuthorityContext,
    p: Params,
    target: RepositoryTarget,
    effect: () => Promise<void>
  ) {
    if (p.confirmed !== true) throw new ChannelError('confirmation_required')
    const { head, rows, entries } = await this.r.repository.observedChanges(
      actor,
      target,
      String(p.expected_observation_id),
      [...new Set(p.paths as string[])]
    )
    if (
      rows.some(
        (r) =>
          r.index === 'U' ||
          r.worktree === 'U' ||
          (r.index === 'A' && r.worktree === 'A') ||
          (r.index === 'D' && r.worktree === 'D')
      )
    )
      return fail('conflicted')
    const refuse = (output: string) => refusal('git_failed', output)
    const twice = rows.find((row, i) => rows.findIndex((r) => r.path === row.path) !== i)
    if (twice)
      return refuse(
        `${twice.path} was removed from the index but is still on disk. Unstage the removal first.`
      )
    const untracked = rows.filter((r) => r.index === '?').map((r) => r.path)
    const tracked = rows.filter((r) => r.index !== '?' && r.index !== '!')
    // Paths the index added: with staged changes discarded they leave the index and the disk.
    const added = p.include_staged
      ? tracked.filter((r) => head === null || 'ARC'.includes(r.index)).map((r) => r.path)
      : []
    const restore = p.include_staged
      ? tracked.filter((r) => !added.includes(r.path)).map((r) => r.path)
      : tracked.filter((r) => r.worktree !== ' ').map((r) => r.path)
    // Every path is checked before the first one changes.
    for (const path of [...added, ...untracked]) this.removable(target, path)
    if (tracked.some((r) => r.worktree === 'R'))
      return refuse('This rename is only partly staged. Stage it or undo it in a terminal.')
    for (const row of tracked) {
      if (!restore.includes(row.path)) continue
      const found = this.occupant(target, row.path)
      // The row describes the file itself, or a submodule folder, which git leaves alone.
      const shown =
        found?.path === row.path &&
        (found.stats.isDirectory()
          ? row.index === 'M' && row.worktree === ' '
          : row.index !== 'D' && row.worktree !== 'D')
      if (found && !shown)
        return refuse(`Restoring ${row.path} would replace ${found.path}, which is not part of it.`)
    }
    // A staged rename is a new path and a missing one: undoing it also brings the old one back.
    const originals = tracked.flatMap((r) =>
      p.include_staged && r.index === 'R' && r.original_path
        ? [{ path: r.original_path, renamed: r.path }]
        : []
    )
    for (const { path, renamed } of originals) {
      const found = this.occupant(target, path)
      if (!found || (found.path === path && untracked.includes(path))) continue
      // A case-only rename on a filesystem that ignores case: both names are the same file.
      const own = this.removable(target, renamed)
      const stats = own && lstatSync(own)
      if (stats && stats.dev === found.stats.dev && stats.ino === found.stats.ino) continue
      return refuse(`${renamed} was renamed from ${path}, but ${found.path} is in the way there.`)
    }
    // Restoring many files takes time: what is deleted after it must still be what was shown.
    const deleted = [...added, ...untracked]
    const stamps = deleted.map((path) => pathMetadata(join(target.path, path)))
    const edited = () =>
      deleted.find((path, i) => pathMetadata(join(target.path, path)) !== stamps[i])
    const meanwhile = (path: string) =>
      refuse(`${path} changed while the others were being discarded, so it was kept.`)
    await effect()
    if (restore.length) {
      const r = await this.git(
        target,
        p.include_staged
          ? ['restore', `--source=${head}`, '--staged', '--worktree', '--', ...restore]
          : ['restore', '--worktree', '--', ...restore],
        { timeoutMs: 60000 }
      )
      if (r.code !== 0) return fail('git_failed', r.output)
    }
    // Another client may have staged one of them, which leaves the file itself as it was.
    const staged = await this.r.repository.indexEntries(target, deleted)
    const restaged = deleted.find((path) => staged.get(path)!.join() !== entries.get(path)!.join())
    if (restaged) return meanwhile(restaged)
    if (added.length) {
      const changed = edited()
      if (changed) return meanwhile(changed)
      // Without -f git refuses a file edited after it was staged; both versions were confirmed.
      const r = await this.git(target, ['rm', '--cached', '-f', '--quiet', '--', ...added])
      if (r.code !== 0) return fail('git_failed', r.output)
      const left = await this.r.repository.indexEntries(target, deleted)
      const again = deleted.find((path) => left.get(path)!.length)
      if (again) return meanwhile(again)
    }
    const changed = edited()
    if (changed) return meanwhile(changed)
    for (const path of deleted) {
      const file = this.removable(target, path)
      if (file) unlinkSync(file)
    }
    if (originals.length) {
      // Everything accepted at an old path is gone by now. What stands there appeared since.
      for (const { path, renamed } of originals) {
        const found = this.occupant(target, path)
        if (found)
          return refuse(
            `${renamed} is gone, but ${path} was not brought back: ${found.path} appeared there meanwhile.`
          )
      }
      const r = await this.git(
        target,
        [
          'restore',
          `--source=${head}`,
          '--staged',
          '--worktree',
          '--',
          ...originals.map((o) => o.path),
        ],
        { timeoutMs: 60000 }
      )
      if (r.code !== 0) return fail('git_failed', r.output)
    }
    return {
      state: 'applied',
      head,
      discarded: rows
        .filter(
          (r) => untracked.includes(r.path) || added.includes(r.path) || restore.includes(r.path)
        )
        .map((r) => r.path),
    }
  }
  /**
   * An ignored file an update would replace. Git refuses to write over an untracked file but
   * takes an ignored one for disposable, and rebase has no option against it. Looked at: what
   * `base` adds to `head`, and what the commits replayed on it add on the way.
   */
  private async ignoredInTheWay(target: RepositoryTarget, head: string | null, base: string) {
    const names = async (args: string[]) => {
      const r = await this.git(target, args, {
        probe: true,
        timeoutMs: 60000,
        outputBytes: 64 * 1024 * 1024,
      })
      if (r.code !== 0) throw new ChannelError('git_failed')
      return r.stdout.toString('utf8').split('\0').filter(Boolean)
    }
    const adds = ['--name-only', '--no-renames', '--diff-filter=A', '-z']
    const written = head
      ? [
          ...(await names(['diff-tree', '-r', ...adds, head, base, '--'])),
          ...(await names(['log', '--format=', ...adds, `${base}..${head}`, '--'])),
        ]
      : await names(['ls-tree', '-r', '--name-only', '-z', base])
    const present = new Set<string>()
    for (const path of written) {
      const found = this.occupant(target, path)
      if (found) present.add(found.path)
    }
    const paths = [...present]
    const ignored = ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--']
    for (let i = 0; i < paths.length; i += 500) {
      const [found] = await names([...ignored, ...paths.slice(i, i + 500)])
      if (found) return found
    }
    return null
  }
  /**
   * Whether a rebase of `head` onto `base` has nothing to do, as git decides it: the branch
   * already stands on `base` with no merge on the way, and is not replayed from another commit.
   */
  private async upToDate(
    target: RepositoryTarget,
    head: string,
    base: string,
    forkPoint: string | null
  ) {
    if (forkPoint && forkPoint !== base) return false
    if ((await this.text(target, ['merge-base', head, base])) !== base) return false
    const merges = ['rev-list', '--min-parents=2', '--max-count=1', `${base}..${head}`, '--']
    return (await this.text(target, merges)) === ''
  }
  private async commit(
    actor: AuthorityContext,
    p: Params,
    target: RepositoryTarget,
    effect: () => Promise<void>,
    operation: string
  ) {
    const parent = await this.expectHead(target, p.expected_head)
    if (await this.operation(target)) return fail('operation_in_progress')
    if ((await this.conflicted(target)).length) return fail('conflicted')
    const staged = await this.git(
      target,
      ['diff', '--cached', '--quiet', '--ignore-submodules=none'],
      { probe: true }
    )
    if (staged.code === 0) return fail('nothing_staged')
    if (staged.code !== 1) return fail('git_failed', staged.output)
    const author = await this.author(target)
    if (!author) return fail('identity_missing')
    await this.expectStaged(actor, p, target)
    await effect()
    let halt: (() => void) | undefined
    let cancelled = false
    const live = this.r.core.host.runs.external(
      String(p.live_chat_id ?? p.worktree_id),
      operation,
      target.path,
      () => {
        cancelled = true
        halt?.()
      },
      true
    )
    let r: OwnerGitResult
    try {
      r = await hostGitOutput.run(
        {
          write: live.write,
          started: (stop) => {
            halt = stop
            if (cancelled) stop()
          },
          ended: () => {
            halt = undefined
          },
        },
        () =>
          this.git(target, ['commit', '--file=-'], {
            stdin: String(p.message),
            timeoutMs: 120000,
          })
      )
      live.finish('exited', r.code, null)
    } catch (error) {
      live.finish(cancelled ? 'outcome_unknown' : 'failed', null, null)
      throw error
    }
    const head = await this.r.repository.headOf(target)
    if (head && head !== parent) return { state: 'committed', commit: head, parent, author }
    if (await this.hasHook(target, ['pre-commit', 'prepare-commit-msg', 'commit-msg']))
      return fail('hook_failed', r.output)
    return fail('commit_failed', r.output)
  }
  private async update(
    actor: AuthorityContext,
    p: Params,
    target: RepositoryTarget,
    effect: () => Promise<void>
  ) {
    const previous = await this.expectHead(target, p.expected_head)
    if (await this.operation(target)) return fail('operation_in_progress')
    const branch = await this.branch(target)
    if (!branch) return fail('detached_head')
    const dirty = await this.git(
      target,
      ['status', '--porcelain', '-z', '--untracked-files=no', '--ignore-submodules=all'],
      { probe: true }
    )
    if (dirty.code !== 0) return fail('git_failed', dirty.output)
    if (dirty.stdout.length) return fail('workspace_dirty')
    const base =
      (p.base_ref as string | undefined) ?? (await this.r.repository.defaultBranchOf(actor, target))
    if (!base) return fail('default_branch_required')
    const remotes = await this.remotes(target)
    const exists = async (ref: string) =>
      (
        await this.git(
          target,
          ['rev-parse', '--verify', '--quiet', '--end-of-options', ref + '^{commit}'],
          { probe: true }
        )
      ).code === 0
    const candidates = base.startsWith('refs/')
      ? [base]
      : ['refs/remotes/' + base, 'refs/heads/' + base]
    let full: string | undefined
    let remote: { name: string; branch: string } | undefined
    for (const candidate of candidates) {
      const name = remotes
        .filter((r) => candidate.startsWith(`refs/remotes/${r}/`))
        .sort((a, b) => b.length - a.length)[0]
      if (name && REMOTE.test(name)) {
        full = candidate
        remote = { name, branch: candidate.slice(`refs/remotes/${name}/`.length) }
        break
      }
      if (!candidate.startsWith('refs/remotes/') && (await exists(candidate))) {
        full = candidate
        break
      }
    }
    if (!full) return fail('base_not_found')
    let forkPoint: string | null = null
    if (remote && previous) {
      const fork = await this.text(target, ['merge-base', '--fork-point', full, 'HEAD'])
      forkPoint = fork && COMMIT.test(fork) ? fork : null
    }
    await effect()
    const scratch = `refs/abele/update/${randomUUID()}`
    try {
      let baseCommit: string | null
      if (remote) {
        const fetch = await this.git(
          target,
          [
            'fetch',
            '--no-recurse-submodules',
            '--no-tags',
            '--no-write-fetch-head',
            remote.name,
            `+refs/heads/${remote.branch}:${scratch}`,
            `+refs/heads/${remote.branch}:${full}`,
          ],
          { timeoutMs: 60000 }
        )
        if (fetch.code !== 0) {
          if (/couldn't find remote ref/i.test(fetch.output))
            return fail('base_not_found', fetch.output)
          if (AUTH.test(fetch.output)) return fail('auth_failed', fetch.output)
          if (UNREACHABLE.test(fetch.output)) return fail('remote_unreachable', fetch.output)
          return fail('fetch_failed', fetch.output)
        }
        baseCommit = await this.text(target, ['rev-parse', '--verify', '--quiet', scratch])
      } else
        baseCommit = await this.text(target, [
          'rev-parse',
          '--verify',
          '--quiet',
          full + '^{commit}',
        ])
      if (!baseCommit || !COMMIT.test(baseCommit)) return fail('base_not_found')
      const upToDate =
        previous !== null && (await this.upToDate(target, previous, baseCommit, forkPoint))
      const ignored = upToDate ? null : await this.ignoredInTheWay(target, previous, baseCommit)
      if (ignored)
        return refusal(
          'update_failed',
          `Updating would replace ${ignored}, an ignored file git keeps no copy of. Move it away first.`
        )
      // A fetch may take a minute, and a rebase rewrites whatever is checked out by then.
      if (
        (await this.branch(target)) !== branch ||
        (await this.r.repository.headOf(target)) !== previous
      )
        return refusal(
          'update_failed',
          'The branch or its commit changed during the fetch, so nothing was rebased. Refresh and try again.'
        )
      const strategy = previous ? 'rebase' : 'fast-forward'
      // Not left to git: a setting that makes it replay anyway would replace what was not checked.
      if (upToDate)
        return {
          state: 'updated',
          strategy,
          previous_head: previous,
          head: previous,
          base_ref: full,
          base_commit: baseCommit,
          changed: false,
        }
      const r = await this.git(
        target,
        previous
          ? forkPoint
            ? ['rebase', '--no-autostash', '--onto', baseCommit, forkPoint]
            : ['rebase', '--no-autostash', baseCommit]
          : ['merge', '--ff-only', baseCommit],
        { timeoutMs: 120000 }
      )
      if (r.code !== 0) {
        if ((await this.operation(target)) === 'rebase') {
          const conflicted_paths = await this.conflicted(target)
          if (conflicted_paths.length)
            return { state: 'conflicts', operation: 'rebase', base_ref: full, conflicted_paths }
          // Stopped for another reason: put the worktree back rather than leave it half-way.
          const abort = await this.git(target, ['rebase', '--abort'], { timeoutMs: 60000 })
          if (abort.code !== 0) throw new ChannelError('git_failed')
        }
        return fail(
          (await this.hasHook(target, ['pre-rebase'])) && /hook/i.test(r.output)
            ? 'hook_failed'
            : 'update_failed',
          r.output
        )
      }
      const head = await this.r.repository.headOf(target)
      return {
        state: 'updated',
        strategy,
        previous_head: previous,
        head,
        base_ref: full,
        base_commit: baseCommit,
        changed: head !== previous,
      }
    } finally {
      await this.git(target, ['update-ref', '-d', scratch]).catch(() => undefined)
    }
  }
  private async continue(p: Params, target: RepositoryTarget, effect: () => Promise<void>) {
    if ((await this.operation(target)) !== p.operation) return fail('no_operation')
    const operation = p.operation as 'rebase' | 'merge'
    let conflicted_paths = await this.conflicted(target)
    if (conflicted_paths.length)
      return { state: 'conflicts', operation, base_ref: null, conflicted_paths }
    await effect()
    const r = await this.git(target, [operation, '--continue'], { timeoutMs: 120000 })
    if (r.code !== 0) {
      conflicted_paths = (await this.operation(target)) ? await this.conflicted(target) : []
      if (conflicted_paths.length)
        return { state: 'conflicts', operation, base_ref: null, conflicted_paths }
      return fail('git_failed', r.output)
    }
    return { state: 'continued', head: await this.r.repository.headOf(target) }
  }
  private async abort(p: Params, target: RepositoryTarget, effect: () => Promise<void>) {
    const current = await this.operation(target)
    if (!current) return { state: 'not_in_progress', head: await this.r.repository.headOf(target) }
    if (current !== p.operation) return fail('no_operation')
    await effect()
    const r = await this.git(target, [String(p.operation), '--abort'], { timeoutMs: 60000 })
    if (r.code !== 0) return fail('git_failed', r.output)
    return { state: 'aborted', head: await this.r.repository.headOf(target) }
  }
  private async push(p: Params, target: RepositoryTarget, effect: () => Promise<void>) {
    const head = await this.expectHead(target, p.expected_head)
    const branch = await this.branch(target)
    if (!branch) return fail('detached_head')
    if (await this.operation(target)) return fail('operation_in_progress')
    const remotes = await this.remotes(target)
    if (!remotes.length) return fail('no_remote')
    const upstream = await this.upstream(target, branch)
    if (upstream && p.remote !== undefined && p.remote !== upstream.remote)
      return fail('upstream_mismatch')
    if (upstream && upstream.branch !== branch) return fail('upstream_mismatch')
    const remote =
      upstream?.remote ??
      (p.remote as string | undefined) ??
      (remotes.length === 1 ? remotes[0] : remotes.includes('origin') ? 'origin' : undefined)
    if (!remote) return fail('remote_required')
    if (!remotes.includes(remote)) return fail('no_remote')
    await effect()
    const r = await this.git(
      target,
      [
        'push',
        '--porcelain',
        '--no-recurse-submodules',
        ...(upstream ? [] : ['--set-upstream']),
        // Never a bare force: the remote branch is replaced only if it is still the commit
        // the client saw.
        ...(p.force_with_lease ? [`--force-with-lease=${branch}:${p.force_with_lease}`] : []),
        remote,
        `${branch}:${branch}`,
      ],
      { timeoutMs: 120000 }
    )
    if (r.code !== 0) {
      if (STALE.test(r.output)) return fail('lease_rejected', r.output)
      if (REJECTED.test(r.output)) return fail('push_rejected', r.output)
      if (HOOK.test(r.output)) return fail('hook_failed', r.output)
      if (AUTH.test(r.output)) return fail('auth_failed', r.output)
      if (UNREACHABLE.test(r.output)) return fail('remote_unreachable', r.output)
      return fail('push_failed', r.output)
    }
    const short = branch.replace(/^refs\/heads\//, '')
    return {
      state: 'pushed',
      remote,
      branch,
      upstream: (await this.upstream(target, branch))?.ref ?? `refs/remotes/${remote}/${short}`,
      set_upstream: !upstream,
      commit: head,
    }
  }
  private async info(actor: AuthorityContext, p: Params): Promise<GitInfo> {
    const target = await this.r.repository.readableTarget(actor, String(p.worktree_id))
    const head = await this.r.repository.headOf(target)
    const branch = await this.branch(target)
    const kind = await this.operation(target)
    const upstream = branch ? await this.tracking(target, head, branch) : null
    const remotes: GitInfo['remotes'] = []
    for (const name of await this.remotes(target)) {
      const raw = await this.text(target, ['remote', 'get-url', name])
      if (raw === null) continue
      const url = sanitizeRemoteUrl(raw)
      remotes.push({ name, url, forge: remoteForge(url) })
    }
    const result: GitInfo = {
      head,
      branch,
      detached: branch === null,
      operation: kind ? { kind, conflicted_paths: await this.conflicted(target) } : null,
      upstream,
      default_branch: await this.r.repository.defaultBranchOf(actor, target),
      remotes,
      author: await this.author(target),
    }
    await this.r.repository.readableTarget(actor, target.worktree_id)
    return result
  }
}
class Replayed {
  constructor(readonly result: unknown) {}
}
