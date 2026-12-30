import { validNativeRelativePath } from './platform.js'
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs'
import { open, readdir } from 'node:fs/promises'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { ChannelError } from '@abele/channel-protocol'
import type { HostChange, HostParams } from '@abele/node-protocol'

const flush = promisify(fsync)
const PAGE_BYTES = 64 * 1024
const READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0)
const FILE_BYTES = 2 * 1024 * 1024
const DIFF_BYTES = 48 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
export const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
export const hostVersion = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

const errno = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code
const gone = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes(errno(error) ?? '')

export function hostFileError(error: unknown): ChannelError {
  if (error instanceof ChannelError) return error
  if (gone(error)) return new ChannelError('not_found', 'Path does not exist')
  if (['EACCES', 'EPERM', 'EROFS'].includes(errno(error) ?? ''))
    return new ChannelError('permission_denied', 'The daemon account cannot access this path')
  return new ChannelError('io_error', 'The filesystem operation failed')
}

function absolute(path: string, cwd: string): string {
  if (
    path === '~' ||
    path.startsWith('~/') ||
    (process.platform === 'win32' && path.startsWith('~\\'))
  )
    return process.platform === 'win32'
      ? absolute(homedir() + sep + path.slice(2), homedir())
      : homedir() + sep + path.slice(2)
  if (
    process.platform === 'win32' &&
    (/^[\\/]{2}[?.][\\/]/.test(path) ||
      /^[a-z]:[^/\\]/i.test(path) ||
      /^[a-z]:$/i.test(path) ||
      /^[\\/](?![\\/])/.test(path))
  )
    throw new ChannelError('invalid_request', 'Use a drive-rooted or UNC path')
  if (
    process.platform === 'win32' &&
    !validNativeRelativePath(
      path
        .replace(/^[a-z]:/i, '')
        .replace(/\\/g, '/')
        .split('/')
        .filter((part) => part !== '.' && part !== '..')
        .join('/')
    )
  )
    throw new ChannelError('invalid_request', 'Path contains a reserved Windows name')
  return process.platform === 'win32'
    ? resolve(cwd, path)
    : isAbsolute(path)
      ? path
      : cwd + sep + path
}
function resolveCwd(input: string): string {
  const path = absolute(input, homedir())
  try {
    const cwd = realpathSync.native(path)
    if (statSync(cwd).isDirectory()) return cwd
  } catch (error) {
    if (!gone(error)) throw hostFileError(error)
  }
  throw new ChannelError('bad_cwd', 'Working directory does not exist', { path })
}
export function hostPaths(input: string, requested = '.') {
  let cwd: string
  try {
    cwd = resolveCwd(input)
  } catch (error) {
    if (
      !(error instanceof ChannelError && error.code === 'bad_cwd') ||
      !(
        isAbsolute(requested) ||
        requested === '~' ||
        requested.startsWith('~/') ||
        (process.platform === 'win32' && requested.startsWith('~\\'))
      )
    )
      throw error
    cwd = resolveCwd('~')
  }
  return { cwd, candidate: absolute(requested, cwd) }
}
function destination(candidate: string, allowMissing: boolean) {
  try {
    return realpathSync.native(candidate)
  } catch (error) {
    if (!gone(error)) throw error
    const parent = realpathSync.native(dirname(candidate))
    const path = join(parent, basename(candidate))
    if (allowMissing) {
      // A dangling symlink is an existing entry and must never be replaced as a creation.
      try {
        lstatSync(path)
      } catch (missing) {
        if (gone(missing)) return path
        throw missing
      }
    }
    throw new ChannelError('not_found', 'File does not exist', { path })
  }
}

export function hostDecode(bytes: Buffer) {
  try {
    if (bytes.includes(0)) throw new Error('NUL')
    return decoder.decode(bytes)
  } catch {
    throw new ChannelError('not_text', 'Expected a UTF-8 text file')
  }
}
function lines(text: string) {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}
export function hostTextPage<T extends object>(base: T, text: string, offset = 1, limit = 2000) {
  const all = lines(text)
  const page = []
  let bytes = jsonBytes({ ...base, offset, text: '', next: Number.MAX_SAFE_INTEGER })
  let index = offset - 1
  for (; index < all.length && page.length < limit; index++) {
    const line = all[index]!
    bytes += jsonBytes(line) - 2
    if (bytes > PAGE_BYTES) {
      if (!page.length) throw new ChannelError('too_large', 'A line exceeds the 64 KiB JSON page')
      break
    }
    page.push(line)
  }
  return {
    ...base,
    offset,
    text: page.join(''),
    ...(index < all.length ? { next: index + 1 } : {}),
  }
}

export async function hostRead(p: HostParams<'host.v1.read'>) {
  const { cwd, candidate } = hostPaths(p.cwd, p.path)
  const path = destination(candidate, false)
  const file = await open(path, READ_FLAGS).catch((error: unknown) => {
    if (gone(error)) throw new ChannelError('not_found', 'File does not exist', { path })
    throw error
  })
  try {
    const identity = await file.stat({ bigint: true })
    if (!identity.isFile()) throw new ChannelError('not_text', 'Expected a regular file', { path })
    const hash = createHash('sha256')
    const offset = p.offset ?? 1
    const limit = p.limit ?? 2000
    const base = { cwd, path, offset }
    let bytes = jsonBytes({
      ...base,
      text: '',
      version: '0'.repeat(64),
      next: Number.MAX_SAFE_INTEGER,
    })
    const page: string[] = []
    let partial = ''
    let line = 1
    let next: number | undefined
    const append = (text: string, complete: boolean) => {
      if (next === undefined && line >= offset) {
        bytes += jsonBytes(text) - 2
        if (page.length >= limit || bytes > PAGE_BYTES) {
          if (!page.length)
            throw new ChannelError('too_large', 'A line exceeds the 64 KiB JSON page')
          next = line
        } else {
          partial += text
          if (complete) {
            page.push(partial)
            partial = ''
          }
        }
      }
      if (complete) line++
    }
    const chunks = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    for await (const buffer of file.createReadStream({ autoClose: false })) {
      const chunk = buffer as Buffer
      hash.update(chunk)
      let text: string
      try {
        if (chunk.includes(0)) throw new Error('NUL')
        text = chunks.decode(chunk, { stream: true })
      } catch {
        throw new ChannelError('not_text', 'Expected a UTF-8 text file', { path })
      }
      if (next !== undefined) continue
      let start = 0
      for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n', start)) {
        append(text.slice(start, end + 1), true)
        start = end + 1
        if (next !== undefined) break
      }
      if (start < text.length && next === undefined) append(text.slice(start), false)
    }
    try {
      chunks.decode()
    } catch {
      throw new ChannelError('not_text', 'Expected a UTF-8 text file', { path })
    }
    if (partial && next === undefined) page.push(partial)
    if (!sameFile(identity, await file.stat({ bigint: true })))
      throw new ChannelError('changed', 'File changed during the read', { path })
    return {
      ...base,
      text: page.join(''),
      version: hash.digest('hex'),
      ...(next === undefined ? {} : { next }),
    }
  } finally {
    await file.close()
  }
}

export async function hostDirectory(path: string) {
  const entries = await readdir(path, { withFileTypes: true })
  return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}
export function hostExistingPath(cwd: string, requested?: string) {
  const resolved = hostPaths(cwd, requested)
  return { cwd: resolved.cwd, path: destination(resolved.candidate, false) }
}

export async function hostList({ cwd, path }: ReturnType<typeof hostExistingPath>) {
  const entries = (await hostDirectory(path)).map((entry) => ({
    name: entry.name,
    kind: entry.isDirectory()
      ? 'dir'
      : entry.isSymbolicLink()
        ? 'link'
        : entry.isFile()
          ? 'file'
          : 'other',
  }))
  return { cwd, path, entries }
}

type Image = { bytes: Buffer; stat: BigIntStats }
function image(path: string): Image | null {
  let fd: number
  try {
    fd = openSync(path, READ_FLAGS)
  } catch (error) {
    if (gone(error)) return null
    throw error
  }
  try {
    const identity = fstatSync(fd, { bigint: true })
    if (!identity.isFile()) throw new ChannelError('not_text', 'Expected a regular file', { path })
    if (identity.size > FILE_BYTES)
      throw new ChannelError('too_large', 'File exceeds 2 MiB. Use a command for larger files.')
    const bytes = Buffer.alloc(Number(identity.size) + 1)
    let used = 0
    while (used < bytes.length) {
      const length = readSync(fd, bytes, used, bytes.length - used, null)
      if (!length) break
      used += length
    }
    if (used !== Number(identity.size))
      throw new ChannelError('changed', 'File size changed during the read', { path })
    return { bytes: bytes.subarray(0, used), stat: identity }
  } finally {
    closeSync(fd)
  }
}

function sameFile(expected: BigIntStats | undefined, current: BigIntStats | undefined) {
  if (!expected || !current) return expected === current
  return (
    expected.dev === current.dev &&
    expected.ino === current.ino &&
    expected.size === current.size &&
    expected.ctimeNs === current.ctimeNs &&
    expected.mtimeNs === current.mtimeNs &&
    expected.mode === current.mode
  )
}
function validateDestination(path: string, before: Image | null) {
  let current: BigIntStats | undefined
  try {
    current = lstatSync(path, { bigint: true })
  } catch (error) {
    if (!gone(error)) throw error
  }
  if (
    realpathSync.native(dirname(path)) !== dirname(path) ||
    !sameFile(before?.stat, current) ||
    (before && !image(path)?.bytes.equals(before.bytes))
  )
    throw new ChannelError('changed', 'File changed before publication', { path })
}

async function publishHostFile(
  path: string,
  before: Image | null,
  bytes: Buffer,
  check: () => void,
  options: { mode?: number; prepared?: (mode: number) => void } = {}
) {
  const temp = join(dirname(path), '.abele-' + randomUUID())
  const fd = openSync(temp, 'wx', before ? 0o600 : 0o666)
  try {
    try {
      writeFileSync(fd, bytes)
      const keepMode = options.mode ?? (before ? fileMode(before) : undefined)
      if (keepMode !== undefined) fchmodSync(fd, keepMode)
      await flush(fd)
      if (options.prepared) options.prepared(fstatSync(fd).mode & 0o7777)
    } finally {
      closeSync(fd)
    }
    check()
    validateDestination(path, before)
    try {
      if (before) renameSync(temp, path)
      else linkSync(temp, path)
    } catch (error) {
      if (errno(error) === 'EEXIST')
        throw new ChannelError('changed', 'File was created concurrently', { path })
      throw error
    }
  } finally {
    try {
      unlinkSync(temp)
    } catch {
      // Cleanup after publication cannot change a successful result.
    }
  }
}

function unifiedDiff(path: string, before: string | null, after: string) {
  const a = lines(before ?? '')
  const b = lines(after)
  let common = 0
  while (common < a.length && common < b.length && a[common] === b[common]) common++
  if (common === a.length && common === b.length) return { diff: '', diff_truncated: false }
  let endA = a.length
  let endB = b.length
  while (endA > common && endB > common && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const start = Math.max(0, common - 3)
  const context = Math.min(3, a.length - endA)
  const lengthA = endA - start + context
  const lengthB = endB - start + context
  const name = path.split(sep).join('/')
  const oldName = before === null ? '/dev/null' : JSON.stringify(name)
  const header = `--- ${oldName}\n+++ ${JSON.stringify(name)}\n@@ -${lengthA ? start + 1 : start},${lengthA} +${lengthB ? start + 1 : start},${lengthB} @@\n`
  const parts = [header]
  let bytes = jsonBytes(header)
  const append = (sequence: string[], from: number, to: number, sign: string) => {
    for (let index = from; index < to; index++) {
      const value = sequence[index]!
      const row = sign + (value.endsWith('\n') ? value : value + '\n\\ No newline at end of file\n')
      bytes += jsonBytes(row) - 2
      if (bytes > DIFF_BYTES) return false
      parts.push(row)
    }
    return true
  }
  const complete =
    append(a, start, common, ' ') &&
    append(a, common, endA, '-') &&
    append(b, common, endB, '+') &&
    append(a, endA, endA + context, ' ')
  return { diff: parts.join(''), diff_truncated: !complete }
}

type Edit = HostParams<'host.v1.edit'> | HostParams<'host.v1.write'>
export type HostSnapshot = {
  path: string
  before: Buffer | null
  beforeMode: number | null
  after: Buffer
  afterMode: number
}

const fileMode = (file: Image) => Number(file.stat.mode & 0o7777n)
// Negative mode is reserved for a prepared unlink in the existing snapshot schema.
const ABSENT_MODE = -1
function matchingImage(current: Image | null, snapshot: HostSnapshot) {
  if (snapshot.afterMode === ABSENT_MODE) return current === null
  return (
    current !== null &&
    fileMode(current) === snapshot.afterMode &&
    current.bytes.equals(snapshot.after)
  )
}
export function snapshotState(snapshot: HostSnapshot) {
  try {
    if (realpathSync.native(dirname(snapshot.path)) !== dirname(snapshot.path)) return 'unknown'
    const current = image(snapshot.path)
    if (matchingImage(current, snapshot)) return 'after'
    if (
      current === null
        ? snapshot.before === null
        : snapshot.before?.equals(current.bytes) && snapshot.beforeMode === fileMode(current)
    )
      return 'before'
  } catch {
    // An inaccessible or changed destination cannot prove either outcome.
  }
  return 'unknown'
}
async function currentImage(path: string) {
  if (realpathSync.native(dirname(path)) !== dirname(path))
    throw new ChannelError('changed', 'The parent directory changed', { path })
  return image(path)
}

export class HostFileMutations {
  private tails = new Map<string, Promise<unknown>>()

  private async locked<T>(path: string, work: () => Promise<T>) {
    const key = process.platform === 'win32' ? path.toLowerCase() : path
    const job = Promise.resolve(this.tails.get(key))
      .catch(() => {})
      .then(work)
    this.tails.set(key, job)
    try {
      return await job
    } finally {
      if (this.tails.get(key) === job) this.tails.delete(key)
    }
  }

  async edit(p: Edit, check: () => void, save?: (change: HostChange, image: HostSnapshot) => void) {
    const { cwd, candidate } = hostPaths(p.cwd, p.path)
    const path = destination(candidate, 'text' in p)
    if (p.if_version !== undefined && isAbsolute(p.path) && candidate !== path)
      throw new ChannelError('changed', 'Approved path no longer resolves to itself', { path })
    return this.locked(path, async () => {
      check()
      const before = image(path)
      const version = before ? hostVersion(before.bytes) : null
      if (p.if_version !== undefined && p.if_version !== version)
        throw new ChannelError('changed', 'File version changed', { path })
      const original = before ? hostDecode(before.bytes) : null
      let after: string
      if ('text' in p) {
        after = p.text
      } else {
        if (original === null) throw new ChannelError('not_found', 'File does not exist', { path })
        const at = original.indexOf(p.old_text)
        if (at < 0) throw new ChannelError('no_match', 'Old text was not found', { path })
        if (original.indexOf(p.old_text, at + 1) >= 0)
          throw new ChannelError('multiple_matches', 'Old text occurs more than once', { path })
        after = original.slice(0, at) + p.new_text + original.slice(at + p.old_text.length)
      }
      const bytes = Buffer.from(after)
      if (bytes.length > FILE_BYTES)
        throw new ChannelError(
          'too_large',
          'The result exceeds 2 MiB. Use a command for larger files.'
        )
      if (hostDecode(bytes) !== after)
        throw new ChannelError('not_text', 'Expected valid UTF-8 text')
      const change = {
        cwd,
        path,
        created: original === null,
        ...unifiedDiff(path, original, after),
      }
      if (p.dry_run) return { ...change, version }
      const receipt = { ...change, version: hostVersion(bytes), change_id: randomUUID() }
      await publishHostFile(path, before, bytes, check, {
        prepared:
          save &&
          ((afterMode) =>
            save(receipt, {
              path,
              before: before?.bytes ?? null,
              beforeMode: before ? fileMode(before) : null,
              after: bytes,
              afterMode,
            })),
      })
      return receipt
    })
  }

  async preview(change: HostSnapshot, p: HostParams<'host.v1.preview'>) {
    const current = await currentImage(change.path).catch((error: unknown) => {
      if (gone(error) || errno(error) === 'ELOOP' || error instanceof ChannelError) return null
      throw error
    })
    const body = p.side === 'current' ? (current?.bytes ?? null) : change[p.side]
    const base = { path: change.path, can_restore: matchingImage(current, change) }
    return body === null
      ? { ...base, text: null, offset: p.offset ?? 1 }
      : hostTextPage(base, hostDecode(body), p.offset, p.limit)
  }

  async restore(
    change: HostSnapshot,
    change_id: string,
    check: () => void,
    prepare: (
      result: { path: string; change_id: string; version: string | null },
      snapshot: HostSnapshot
    ) => void
  ) {
    const path = change.path
    return this.locked(path, async () => {
      check()
      const current = await currentImage(path).catch((error: unknown) => {
        if (gone(error) || errno(error) === 'ELOOP') return null
        throw error
      })
      if (!current || !matchingImage(current, change))
        throw new ChannelError('changed', 'File content or mode differs from the recorded change', {
          path,
        })
      const result = { path, change_id, version: change.before ? hostVersion(change.before) : null }
      const prepared = (mode: number) =>
        prepare(result, {
          path,
          before: current.bytes,
          beforeMode: fileMode(current),
          after: change.before ?? Buffer.alloc(0),
          afterMode: mode,
        })
      if (change.before === null) {
        prepared(ABSENT_MODE)
        check()
        validateDestination(path, current)
        unlinkSync(path)
      } else {
        await publishHostFile(path, current, change.before, check, {
          mode: change.beforeMode!,
          prepared,
        })
      }
      return result
    })
  }
}
