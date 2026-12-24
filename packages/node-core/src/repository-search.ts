import { Worker } from 'node:worker_threads'
import { ChannelError, type AuthorityContext } from '@abele/channel-protocol'
import type { RepositoryRevision } from '@abele/node-protocol'
import { decodeGit } from './git.js'
import type { RepositoryObjects } from './repository-objects.js'
import { queryKey, type RepositoryReads, type RepositoryRevisions } from './repository-revisions.js'
import { checkObservedPath } from './repository-scan.js'
import { readWorktreeFile, type Target } from './repository-worktree.js'
import type { ResourceServices } from './resources.js'

/** Bounded, resumable search over one revision, matched in a worker that can be ended. */
export class RepositorySearch {
  private workers = new Set<Worker>()
  constructor(
    private r: ResourceServices,
    private objects: RepositoryObjects,
    private revisions: RepositoryRevisions,
    private reads: RepositoryReads
  ) {}
  get running() {
    return this.workers.size
  }
  async search(
    actor: AuthorityContext,
    target: Target,
    method: string,
    p: Record<string, unknown>
  ): Promise<unknown> {
    const saved = p.cursor ? this.reads.cursors.get(String(p.cursor)) : undefined
    if (
      p.cursor &&
      (!saved ||
        saved.owner !== actor.installation_id ||
        saved.target !== target.worktree_id ||
        saved.key !== queryKey(method, p))
    )
      throw new ChannelError('stale_cursor')
    if (saved && (saved.offset < saved.rows.length || !saved.scan))
      return this.reads.continuation(actor, method, p)
    const revision = p.revision as RepositoryRevision
    let files =
      saved?.scan?.files ??
      (revision.kind === 'commit'
        ? await this.objects.commitTree(target, revision.commit, '', true)
        : (await this.reads.observation(actor, target, revision)).files)
    // Explicit globs opt into dependency/build paths. Default searches reserve
    // their bounded scan budget for source, including ignored generated source.
    const working =
      revision.kind === 'working'
        ? await this.reads.observation(actor, target, revision)
        : undefined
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
        paths = new Set(
          (await this.reads.observation(actor, target, revision)).status.map((s) => s.path)
        )
      else {
        const detail = (await this.revisions.history(actor, target, 'repository.v1.commit', {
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
      this.reads.page(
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
            const snapshot = (await this.reads.observation(actor, target, revision)).snapshot
            checkObservedPath(target, snapshot, file.path)
            content = readWorktreeFile(target, file.path, 1024 * 1024).bytes
            checkObservedPath(target, snapshot, file.path)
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
        if (found.matches.length && content) content_id = this.objects.retain(target, content)
        for (const match of found.matches)
          rows.push({ path: file.path, line: match.line, text: match.text, content_id })
        if (found.truncated) omissions.add('matches or line text truncated')
        line = found.next ?? 0
        if (found.next !== undefined) {
          omissions.add('scan limit; continue with cursor to cover remaining matches')
          break
        }
      }
      if (revision.kind === 'working') await this.reads.observation(actor, target, revision)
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
  async stop() {
    await Promise.all([...this.workers].map((w) => w.terminate()))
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
