import { lstatSync, readFileSync, realpathSync, type Stats } from 'node:fs'
import type { WatchFactory, WatchHandle } from './watch-service.js'
import { join, basename, relative } from 'node:path'

export function pathMetadata(path: string): string | null {
  try {
    return statMetadata(lstatSync(path))
  } catch {
    return null
  }
}
export function statMetadata(s: Stats) {
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.mode}`
}

export function sourceMetadata(path: string): string | null {
  try {
    const real = realpathSync(path)
    return JSON.stringify([pathMetadata(path), real, pathMetadata(real)])
  } catch {
    return pathMetadata(path)
  }
}

/** Watch before capture, never trust a snapshot after an error/overflow.
 * Recursive watches are supported by Node 22 on both supported hosts (Linux/macOS).
 * If setup fails, callers use the conservative full-validation route instead.
 */
export class WorktreeMonitor {
  private readonly watchers = new Map<string, WatchHandle>()
  private readonly starting = new Set<WatchHandle>()
  private watchFailed = false
  private retry?: NodeJS.Timeout
  private baseline: ReadonlyMap<string, string | null> = new Map()
  private ignoreBaseline: ReadonlyMap<string, string | null> = new Map()
  private gitBaseline: ReadonlyMap<string, string | null> = new Map()
  private capturedBefore = 0
  private boundaries = new Set<string>()
  private configSources: string[] = []
  private excludeSource: string | null = null
  private configured: string | null = null
  private listeners = new Set<(overflow: boolean) => void>()
  generation = 0
  private readonly fileHints = new Map<number, string>()
  private ignoredGeneration = 0
  get visibleGeneration() {
    return this.generation - this.ignoredGeneration
  }
  private ignoredOutputRoots = new Map<string, string>()
  reliable = true
  closed = false
  touched = Date.now()
  constructor(
    readonly root: string,
    readonly gitdir: string,
    readonly common: string,
    private readonly watch: WatchFactory,
    private readonly retryMs = 60_000
  ) {
    this.retryWatches()
  }
  private paths() {
    return new Set([this.root, this.gitdir, this.common])
  }
  private scheduleRetry() {
    if (this.closed || this.retry) return
    this.retry = setTimeout(() => {
      this.retry = undefined
      this.retryWatches()
    }, this.retryMs)
    this.retry.unref()
  }
  private becameReliable() {
    if (
      this.closed ||
      this.watchFailed ||
      this.starting.size ||
      this.watchers.size < this.paths().size
    )
      return
    clearTimeout(this.retry)
    this.retry = undefined
    if (!this.reliable) {
      // Force validation of snapshots captured while hints were unavailable.
      this.generation++
      this.reliable = true
      for (const listener of this.listeners) listener(false)
    }
  }
  retryWatches() {
    if (this.closed || this.watchers.size === this.paths().size) return
    this.watchFailed = false
    for (const path of this.paths()) {
      if (this.watchers.has(path)) continue
      try {
        const watcher = this.watch(path, true, (_event, name) => this.changed(path, name))
        this.watchers.set(path, watcher)
        if (!watcher.ready) {
          this.reliable = false
          this.starting.add(watcher)
          watcher.on('ready', () => {
            if (this.closed) return
            this.starting.delete(watcher)
            this.becameReliable()
          })
        }
        watcher.on('error', () => {
          this.starting.delete(watcher)
          this.watchers.delete(path)
          watcher.close()
          this.watchFailed = true
          this.generation++
          this.reliable = false
          for (const listener of this.listeners) listener(true)
          this.scheduleRetry()
        })
      } catch {
        this.watchFailed = true
        this.reliable = false
        this.scheduleRetry()
      }
    }
    this.becameReliable()
  }
  private settingsSources() {
    return [
      ...new Set([
        join(this.common, 'config'),
        join(this.gitdir, 'config.worktree'),
        ...this.configSources,
      ]),
    ]
  }
  private excludeSources() {
    return [
      ...this.settingsSources(),
      join(this.common, 'info/exclude'),
      join(this.root, '.gitignore'),
      ...(this.excludeSource ? [this.excludeSource] : []),
    ]
  }
  private configSignature() {
    // onbranch conditional includes can select a different excludes file even
    // though none of the config files themselves changed.
    return JSON.stringify([
      pathMetadata(join(this.gitdir, 'HEAD')),
      ...this.refStamps(),
      ...this.settingsSources().map((path) => [path, sourceMetadata(path)]),
    ])
  }
  needsConfiguration() {
    return this.configured !== this.configSignature()
  }
  configurationStale() {
    this.configured = null
  }
  configure(sources: { configs: string[]; excludes: string }) {
    this.configSources = sources.configs
    this.excludeSource = sources.excludes
    this.configured = this.configSignature()
  }
  ownsBaseline(stamps: Map<string, string | null>) {
    return this.baseline === stamps
  }
  releaseBaseline() {
    // Detach, never mutate a snapshot's shared maps. Event hints do not refill them.
    this.baseline = new Map()
    this.ignoreBaseline = new Map()
    this.gitBaseline = new Map()
    this.boundaries.clear()
    this.ignoredOutputRoots.clear()
    this.capturedBefore = 0
  }
  private hasBaseline(path: string) {
    return (
      this.baseline.has(relative(this.root, path)) ||
      this.ignoreBaseline.has(path) ||
      this.gitBaseline.has(path)
    )
  }
  private unchanged(path: string) {
    if (this.ignoreBaseline.has(path)) return this.ignoreBaseline.get(path) === sourceMetadata(path)
    if (this.gitBaseline.has(path)) return this.gitBaseline.get(path) === pathMetadata(path)
    const local = relative(this.root, path)
    return this.baseline.has(local) && this.baseline.get(local) === pathMetadata(path)
  }
  private changed(path: string, name: string | Buffer | null) {
    let fileHint: string | undefined
    if (name) {
      const relative = String(name)
      if (path === this.root) {
        const parts = relative.split('/')
        if (parts.slice(1).some((part) => part.toLowerCase() === '.git')) return
        for (let i = 1; i < parts.length; i++)
          if (this.boundaries.has(parts.slice(0, i).join('/'))) return
      }
      const gitRelative =
        path === this.root
          ? relative.startsWith('.git/')
            ? relative.slice(5)
            : relative === '.git'
              ? ''
              : null
          : relative
      if (
        gitRelative !== null &&
        !this.excludeSources().includes(join(path, relative)) &&
        (gitRelative.endsWith('.lock') ||
          !/^(HEAD|index|packed-refs|config|commondir|gitdir|info\/exclude|refs\/.+)$/.test(
            gitRelative
          ))
      )
        return
      let full = join(path, relative)
      // A directory whose only ignore rule is '*' cannot expose new untracked
      // children. Recorder/build output there must not invalidate visible trees.
      // Tracked children and edits to the ignore rule itself remain fenced.
      for (const [root, source] of this.ignoredOutputRoots) {
        if (
          full.startsWith(root + '/') &&
          full !== source &&
          sourceMetadata(source) === this.ignoreBaseline.get(source)
        ) {
          this.generation++
          this.ignoredGeneration++
          return
        }
      }
      if (
        path === this.root &&
        relative === basename(path) &&
        !this.hasBaseline(full) &&
        pathMetadata(full) === null
      ) {
        // macOS reports the watched directory's own basename for a root-self
        // event, not a relative child. Known same-named children remain fenced.
        full = path
      }
      if (this.unchanged(full)) return
      const current = pathMetadata(full)
      if (!this.hasBaseline(full) && current !== null) {
        try {
          if (lstatSync(full).ctimeMs <= this.capturedBefore) {
            return
          }
        } catch {
          /* A concurrent removal is an invalidation. */
        }
      }
      if (
        path === this.root &&
        gitRelative === null &&
        full !== this.root &&
        !relative.includes('\uFFFD')
      )
        fileHint = relative
    }
    this.generation++
    if (fileHint) {
      if (this.fileHints.size === 128) this.fileHints.delete(this.fileHints.keys().next().value!)
      this.fileHints.set(this.visibleGeneration, fileHint)
    }
    for (const listener of this.listeners) listener(false)
  }
  /** An undefined result leaves metadata, unknown events and overflow to a full scan. */
  pathsSince(generation: number) {
    const current = this.visibleGeneration
    if (!this.reliable || current - generation > this.fileHints.size) return undefined
    const paths = new Set<string>()
    for (let next = generation + 1; next <= current; next++) {
      const path = this.fileHints.get(next)
      if (!path) return undefined
      paths.add(path)
    }
    return [...paths]
  }
  /** Hears every change that moves the signature; `overflow` when a watcher failed. */
  listen(listener: (overflow: boolean) => void) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  capture(
    stamps: Map<string, string | null>,
    started: number,
    boundaries: string[],
    ignores: Map<string, string | null>
  ) {
    this.capturedBefore = started
    this.boundaries = new Set(boundaries)
    // FSEvents can deliver pre-watch events late. Metadata-equivalent hints must not
    // invalidate a just-captured snapshot, but replacements/edits always do.
    this.baseline = stamps
    this.ignoreBaseline = ignores
    this.ignoredOutputRoots.clear()
    const visibleParents = new Set<string>()
    for (const path of stamps.keys()) {
      for (let slash = path.indexOf('/'); slash >= 0; slash = path.indexOf('/', slash + 1))
        visibleParents.add(path.slice(0, slash))
    }
    for (const source of ignores.keys()) {
      try {
        if (lstatSync(source).size > 4096) continue
        if (readFileSync(source, 'utf8').trim() !== '*') continue
        const root = source.slice(0, -'/.gitignore'.length)
        const prefix = relative(this.root, root)
        if (!prefix || visibleParents.has(prefix)) continue
        this.ignoredOutputRoots.set(root, source)
      } catch {
        /* Missing or unreadable rules never establish an ignored boundary. */
      }
    }
    const gitBaseline = new Map<string, string | null>()
    for (const path of [
      join(this.gitdir, 'HEAD'),
      join(this.gitdir, 'index'),
      join(this.common, 'packed-refs'),
      ...this.excludeSources(),
    ])
      gitBaseline.set(path, pathMetadata(path))
    for (const [path, value] of this.refStamps()) gitBaseline.set(path, value)
    this.gitBaseline = gitBaseline
  }
  /** Also fences same-turn index/HEAD/ref changes before fs events are delivered. */
  signature(includeIgnored = false) {
    return JSON.stringify([
      includeIgnored ? this.generation : this.visibleGeneration,
      ...this.dependencies(),
    ])
  }
  dependencies() {
    const rows: [string, string | null][] = []
    for (const path of [
      this.root,
      join(this.root, '.git'),
      join(this.gitdir, 'HEAD'),
      join(this.gitdir, 'index'),
      join(this.common, 'packed-refs'),
    ])
      rows.push([path, pathMetadata(path)])
    for (const path of this.excludeSources()) rows.push([path, sourceMetadata(path)])
    rows.push(...this.refStamps())
    return rows
  }
  private refStamps(): [string, string | null][] {
    const rows: [string, string | null][] = []
    let path = join(this.gitdir, 'HEAD')
    for (let i = 0; i < 10; i++) {
      let value: string
      try {
        value = readFileSync(path, 'utf8').trim()
      } catch {
        break
      }
      if (!value.startsWith('ref: ')) break
      const ref = value.slice(5)
      if (
        !/^refs\/[A-Za-z0-9._/-]+$/.test(ref) ||
        ref.split('/').some((p) => p === '..' || p === '.')
      )
        break
      path = join(this.common, ref)
      rows.push([path, pathMetadata(path)])
    }
    return rows
  }
  close() {
    this.releaseBaseline()
    this.closed = true
    clearTimeout(this.retry)
    this.reliable = false
    this.generation++
    for (const watcher of this.watchers.values()) watcher.close()
    this.watchers.clear()
    this.starting.clear()
    this.listeners.clear()
  }
}
