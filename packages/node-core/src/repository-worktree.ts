import { createHash } from 'node:crypto'
import {
  constants,
  openSync,
  closeSync,
  fstatSync,
  lstatSync,
  realpathSync,
  readlinkSync,
  readSync,
} from 'node:fs'
import { join } from 'node:path'
import { ChannelError } from '@abele/channel-protocol'
import type { WorktreeEntry } from '@abele/node-protocol'
import { decodeGit, parseWorktrees as parseGitWorktrees, type GitRunner } from './git.js'
import { pathMetadata } from './worktree-monitor.js'

// Reading one worktree safely: its paths, files, HEAD, index and status. Nothing here keeps state
// or decides who may read; the repository service does that before and after.

export interface Target {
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
export interface TreeEntry {
  path: string
  name: string
  kind: 'file' | 'directory' | 'symlink' | 'submodule'
  oid: string | null
  size: number | null
}
export interface Status {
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

export const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex')
export const metadata = (path: string) => {
  const s = lstatSync(path)
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.mode}`
}
// Git may retain a logical path after a worktree pool moves behind a symlink.
// Resolve at discovery, before workspace matching and identity pinning. All later
// filesystem checks still require the stored target path to remain canonical.
export const parseWorktrees = (bytes: Uint8Array) =>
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
export const pathIdentity = (path: string) => {
  const parts: unknown[] = []
  let at = '/'
  for (const component of path.split('/').filter(Boolean)) {
    at = join(at, component)
    const s = lstatSync(at)
    parts.push([at, s.ino, s.birthtimeMs, s.mode, s.isSymbolicLink() ? readlinkSync(at) : null])
  }
  return hash(JSON.stringify(parts))
}

// Directory enumeration and Git visibility checks are separate reads. A child
// can disappear between them; never turn that into failure of the repository.
// Keep root failures and every non-missing error (including unsafe_path) intact.
export const existingEntry = <T>(path: string, read: () => T): T | undefined => {
  try {
    return read()
  } catch (error) {
    if (path && ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
      return undefined
    throw error
  }
}
export const safePath = (path: string) =>
  !path.startsWith('/') &&
  !path.includes('\0') &&
  (path === '' ||
    path.split('/').every((p) => p && p !== '.' && p !== '..' && p.toLowerCase() !== '.git'))
export function checkedPath(target: Target, path: string) {
  if (!safePath(path)) throw new ChannelError('unsafe_path')
  let full = target.path
  for (const part of path.split('/').filter(Boolean)) {
    full = join(full, part)
    const s = lstatSync(full)
    if (s.isSymbolicLink()) throw new ChannelError('unsafe_path')
  }
  if (realpathSync.native(full) !== full) throw new ChannelError('unsafe_path')
  return full
}
export function readWorktreeFile(target: Target, path: string, limit: number) {
  let fd: number | undefined
  try {
    const full = checkedPath(target, path),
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
      checkedPath(target, path) !== full ||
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
export function checkedWorkingPath(target: Target, path: string) {
  const full = checkedPath(target, path)
  const parts = path.split('/').filter(Boolean)
  for (let i = 1; i < parts.length; i++)
    if (pathMetadata(join(target.path, ...parts.slice(0, i), '.git')) !== null)
      throw new ChannelError('unsafe_path')
  return full
}
export async function checkWorkingBoundary(git: GitRunner, target: Target, path: string) {
  checkedWorkingPath(target, path)
  const parts = path.split('/').filter(Boolean)
  const parents = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'))
  await checkIndexedSubmodules(git, target, parents)
}
export async function checkIndexedSubmodules(git: GitRunner, target: Target, paths: string[]) {
  if (!paths.length) return
  // An uninitialized gitlink can lack .git. Check its index identity too;
  // these pathspecs read index metadata, never enumerate untracked files.
  const targets = new Set(paths)
  await git.records(target.path, { kind: 'exact.index', paths }, (row) => {
    const match = row.match(/^160000 [a-f0-9]+ \d\t([\s\S]*)$/)
    if (match && targets.has(match[1]!)) throw new ChannelError('unsafe_path')
  })
}
export async function headCommit(git: GitRunner, target: Target) {
  try {
    return await git.text(target.path, { kind: 'resolve', ref: 'HEAD' })
  } catch (e) {
    if (e instanceof ChannelError && e.code === 'git_failed') {
      const records = parseWorktrees(await git.run(target.path, { kind: 'worktrees' }))
      if (records.find((w) => w.path === target.path)?.head.match(/^0+$/)) return null
    }
    throw e
  }
}
export function parseStatus(bytes: Buffer): Status[] {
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
/** The index entries (`mode object stage<TAB>path`) of exactly these paths. */
export async function indexEntries(git: GitRunner, target: Target, paths: string[]) {
  const entries = new Map(paths.map((path) => [path, [] as string[]]))
  for (let i = 0; i < paths.length; i += 500)
    await git.records(
      target.path,
      { kind: 'tracked', paths: paths.slice(i, i + 500) },
      // A path that was a folder also matches what is in it.
      (row) => void entries.get(row.slice(row.indexOf('\t') + 1))?.push(row)
    )
  return entries
}
