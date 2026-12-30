import { randomUUID } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { basename, dirname, join, relative, sep } from 'node:path'
import { ChannelError } from '@abele/channel-protocol'
import type { HostParams, HostResult } from '@abele/node-protocol'
import { canonical, digest } from './canonical.js'
import { hostDecode, hostDirectory, hostExistingPath, jsonBytes } from './host-files.js'

type Params = HostParams<'host.v1.search'>
type Page = HostResult<'host.v1.search'>
type Hit = Page['hits'][number]
const slash = (path: string) => path.split(sep).join('/')

function compileGlob(glob: string, ignore = false) {
  const classes = /\[[!^]?(?:[A-Za-z0-9_-])+\]|\*\*\/|\*\*|\*|\?|[.+^$${}()|[\]\\]/g
  const pattern = glob.replace(classes, (token) => {
    switch (token) {
      case '**/':
        return '(?:.*/)?'
      case '**':
        return '.*'
      case '*':
        return '[^/]*'
      case '?':
        return '[^/]'
      default:
        if (token.length > 1) {
          if (ignore) {
            const characterClass = token.replace(/^\[!/, '[^')
            try {
              return new RegExp(characterClass).source
            } catch {
              // An invalid range is treated as literal text.
            }
          }
          return '\\[' + token.slice(1, -1) + '\\]'
        }
        return '\\' + token
    }
  })
  return new RegExp('^' + pattern + '$')
}

async function repositoryRoot(start: string) {
  let directory = start
  while (true) {
    if (await lstat(join(directory, '.git')).catch(() => undefined)) return directory
    const parent = dirname(directory)
    if (parent === directory) return undefined
    directory = parent
  }
}

type IgnoreRule = {
  directory: string
  pattern: RegExp
  anchored: boolean
  directoryOnly: boolean
  include: boolean
}

async function ignoreRules(root: string, directory: string, file = join(directory, '.gitignore')) {
  const content = await readFile(file, 'utf8').catch(() => '')
  const rules: IgnoreRule[] = []
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trimEnd()
    if (!line || line.startsWith('#')) continue
    const include = line.startsWith('!')
    const directoryOnly = line.endsWith('/')
    const glob = line.slice(include ? 1 : 0, directoryOnly ? -1 : undefined)
    if (!glob) continue
    rules.push({
      directory: slash(relative(root, directory)),
      anchored: glob.includes('/'),
      pattern: compileGlob(glob.replace(/^\//, '').replace(/^\\([!#])/, '$1'), true),
      directoryOnly,
      include,
    })
  }
  return rules
}

function ignored(rules: IgnoreRule[], path: string, directory: boolean) {
  let omit = false
  for (const rule of rules) {
    if (rule.directoryOnly && !directory) continue
    if (rule.directory && !path.startsWith(rule.directory + '/')) continue
    const local = rule.directory ? path.slice(rule.directory.length + 1) : path
    if (rule.pattern.test(rule.anchored ? local : local.slice(local.lastIndexOf('/') + 1)))
      omit = !rule.include
  }
  return omit
}

async function* scan(root: string, p: Params): AsyncGenerator<Hit | null> {
  const info = await lstat(root)
  const base = info.isDirectory() ? root : dirname(root)
  const repository = p.include_ignored ? undefined : await repositoryRoot(base)
  const query = p.case_sensitive === false ? p.query.toLowerCase() : p.query
  const glob = p.glob ? compileGlob(p.glob) : undefined

  async function* walk(
    path: string,
    rules: IgnoreRule[],
    isDirectory: boolean
  ): AsyncGenerator<Hit | null> {
    if (isDirectory) {
      const current = repository ? rules.concat(await ignoreRules(repository, path)) : rules
      let entries
      try {
        entries = await hostDirectory(path)
      } catch {
        yield null
        return
      }
      for (const entry of entries) {
        const child = join(path, entry.name)
        if (
          repository &&
          (entry.name === '.git' ||
            ignored(current, slash(relative(repository, child)), entry.isDirectory()))
        )
          continue
        if (entry.isDirectory() || entry.isFile()) yield* walk(child, current, entry.isDirectory())
        else yield null
      }
      return
    }
    const local = path === root ? basename(path) : slash(relative(root, path))
    if (glob && !glob.test(local)) return
    let content
    try {
      content = hostDecode(await readFile(path))
    } catch {
      yield null
      return
    }
    const lines = content.split('\n')
    for (let index = 0; index < lines.length; index++) {
      const text = lines[index]!.replace(/\r$/, '')
      const at = (p.case_sensitive === false ? text.toLowerCase() : text).indexOf(query)
      if (at < 0) continue
      const start = Math.max(0, Math.min(at - 256, text.length - 1024))
      yield {
        path,
        line: index + 1,
        text: text.slice(start, start + 1024),
        clipped: text.length > 1024,
      }
    }
  }

  let rules: IgnoreRule[] = []
  if (repository) {
    rules = await ignoreRules(repository, repository, join(repository, '.git', 'info', 'exclude'))
    const parents: string[] = []
    for (let path = base; path !== repository; path = dirname(path)) parents.unshift(path)
    for (const directory of parents) {
      rules.push(...(await ignoreRules(repository, dirname(directory))))
      if (ignored(rules, slash(relative(repository, directory)), true)) return
    }
    if (!info.isDirectory()) {
      rules.push(...(await ignoreRules(repository, base)))
      if (ignored(rules, slash(relative(repository, root)), false)) return
    }
  }
  if (info.isFile() || info.isDirectory()) yield* walk(root, rules, info.isDirectory())
  else yield null
}

type Cursor = {
  key: string
  expires: number
  page: (check: () => void) => Promise<Page>
}

export class HostSearch {
  private cursors = new Map<string, Cursor>()

  async search(p: Params, check: () => void) {
    const { cursor, ...args } = p
    const base = hostExistingPath(p.cwd, p.path)
    const key = digest(canonical({ args, base }))
    const now = Date.now()
    for (const [id, entry] of this.cursors) {
      if (entry.expires <= now) this.cursors.delete(id)
    }
    if (cursor) {
      const saved = this.cursors.get(cursor)
      if (!saved) throw new ChannelError('expired', 'Search cursor expired')
      if (saved.key !== key)
        throw new ChannelError('invalid_request', 'Cursor belongs to a different search')
      return saved.page(check)
    }
    const iterator = scan(base.path, p)
    const page = async (check: () => void, carry?: Hit): Promise<Page> => {
      const hits: Hit[] = carry ? [carry] : []
      let skipped = 0
      let bytes = jsonBytes({
        ...base,
        hits,
        skipped: Number.MAX_SAFE_INTEGER,
        next: '0'.repeat(36),
      })
      let pending: Hit | undefined
      while (skipped < 1000) {
        check()
        const row = await iterator.next()
        if (row.done) return { ...base, hits, skipped }
        if (row.value === null) {
          skipped++
          continue
        }
        bytes += jsonBytes(row.value) + 1
        if (hits.length >= 200 || bytes > 64 * 1024) {
          if (!hits.length) throw new ChannelError('too_large', 'Search hit exceeds a page')
          pending = row.value
          break
        }
        hits.push(row.value)
      }
      const next = randomUUID()
      let replay: Promise<Page> | undefined
      if (this.cursors.size >= 256) this.cursors.delete(this.cursors.keys().next().value!)
      this.cursors.set(next, {
        key,
        expires: Date.now() + 300000,
        page: (check) => (replay ??= page(check, pending)),
      })
      return { ...base, hits, skipped, next }
    }
    return page(check)
  }
}
