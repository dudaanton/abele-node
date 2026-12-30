import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { ChannelError } from '@abele/channel-protocol'
import { decodeGit, type GitRunner } from './git.js'
import {
  checkedPath,
  checkedWorkingPath,
  checkWorkingBoundary,
  existingEntry,
  headCommit,
  indexEntries,
  parseStatus,
  safePath,
  type Status,
  type Target,
  type TreeEntry,
} from './repository-worktree.js'
import {
  pathMetadata,
  sourceMetadata,
  statMetadata,
  type WorktreeMonitor,
} from './worktree-monitor.js'

export interface WorkingSnapshot {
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

/**
 * Enumerates a working tree: its visible files and folders with a stamp of each, their index
 * entries, the status rows, and the ignore files the result depends on. Undefined when the tree
 * moved during the scan; the caller decides whether to scan again.
 */
export async function scanWorktree(
  git: GitRunner,
  target: Target,
  includeIgnored: boolean,
  scope: string
) {
  let truncated = false
  let vanished = false
  const readEntry = <T>(path: string, read: () => T) => {
    const value = existingEntry(path, read)
    if (value === undefined) vanished = true
    return value
  }
  const readStatus = async () => {
    const rows = parseStatus(await git.run(target.path, { kind: 'status' }))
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
  const head = await headCommit(git, target),
    status = scope ? [] : await readStatus()
  const paths = new Map<string, { kind: TreeEntry['kind']; oid: string | null }>()
  const tracked = new Map<string, string[]>()
  const untracked = new Set<string>()
  let pathBytes = Buffer.byteLength(scope)
  if (scope) await checkWorkingBoundary(git, target, scope)
  await git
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
    for (const [path, rows] of await indexEntries(git, target, unlisted))
      if (rows.length) tracked.set(path, rows)
  if (!includeIgnored)
    await git.records(target.path, { kind: 'visible.untracked' }, (path) => {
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
        const full = checkedWorkingPath(target, path)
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
      readdirSync(checkedPath(target, parent), { withFileTypes: true })
    )
    if (!found) continue
    const entries = found
      .filter((entry) => entry.isDirectory() && safePath(entry.name))
      .map((entry) => entry.name)
    if (entries.length > 4096) throw new ChannelError('scan_limit')
    let raw = includeIgnored ? entries.map((name) => name + '/\0').join('') : ''
    for (let offset = 0; !includeIgnored && offset < entries.length; offset += 100)
      raw += decodeGit(
        await git.run(target.path, {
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
      const stat = read(path, () => lstatSync(checkedPath(target, path)))
      if (!stat?.isDirectory()) continue
      directories.add(path)
      paths.set(path, { kind: 'directory', oid: null })
      pendingDirectories.push(path)
    }
  }
  if (paths.size > 250000) throw new ChannelError('scan_limit')
  // Rebuild membership and dependency stamps together after a vanished child,
  // rather than pinning a mixed snapshot until the next explicit refresh.
  if (vanished) return undefined
  const files: TreeEntry[] = [],
    stamps = new Map<string, string | null>(),
    byPath = new Map<string, TreeEntry>(),
    children = new Map<string, TreeEntry[]>()
  const add = (entry: TreeEntry) => {
    if (byPath.has(entry.path)) return
    byPath.set(entry.path, entry)
    const parent = entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/')) : ''
    const rows = children.get(parent) ?? []
    rows.push(entry)
    children.set(parent, rows)
  }
  stamps.set('', pathMetadata(target.path))
  const submodules = [...paths].filter(([, d]) => d.kind === 'submodule').map(([path]) => path)
  let scanned = 0
  for (const [path, data] of paths) {
    // Let queued edits, commands and channel heartbeats run during a cold capture.
    if (++scanned % 512 === 0) await setImmediate()
    if (submodules.some((parent) => path.startsWith(parent + '/'))) continue
    try {
      const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
      checkedPath(target, parent)
      const full = join(target.path, path),
        s = lstatSync(full)
      stamps.set(path, statMetadata(s))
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
  for (const rows of children.values()) rows.sort((a, b) => a.path.localeCompare(b.path))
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
    await git.records(target.path, { kind: 'visible.untracked' }, (path) => {
      if (safePath(path)) confirmedUntracked.add(path)
      if (confirmedUntracked.size > 250000) throw new ChannelError('scan_limit')
    })
  if (
    JSON.stringify(confirmedStatus) !== JSON.stringify(status) ||
    confirmedUntracked.size !== untracked.size ||
    [...untracked].some((path) => !confirmedUntracked.has(path)) ||
    [...ignoreStamps].some(([path, stamp]) => sourceMetadata(path) !== stamp)
  )
    return undefined
  return { head, status, files, byPath, children, stamps, tracked, ignoreStamps, truncated }
}
/** Refuses a path that changed since the snapshot, or whose visibility rules did. */
export function checkObservedPath(target: Target, snapshot: WorkingSnapshot, path: string) {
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
