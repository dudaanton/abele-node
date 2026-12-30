import { StringDecoder } from 'node:string_decoder'
import { hostGitOutput } from './host-git-output.js'
import { killCommandGroup, commandGroupAlive } from './host-process.js'
import { isWindows } from './platform.js'
import { spawn } from 'node:child_process'
import { dirname } from 'node:path'
import { ChannelError } from '@abele/channel-protocol'
import type { GitReadDiagnostics } from './git-read-diagnostics.js'

export interface OwnerGitResult {
  code: number
  stdout: Buffer
  /** Bounded tail of stderr and stdout, credentials removed, for plain-language reports. */
  output: string
}
/** Remove user/password, query and fragment (token parameters) from every URL a git message may quote. */
export function stripCredentials(text: string) {
  // One pass over words, never a pattern that backtracks: git output may hold megabytes from the
  // remote. Userinfo runs to the last `@` of the word, whatever characters a password holds (git
  // takes `?`, `#` and even `://` into it); a second URL in the same word may lose its start too.
  return text.replace(/\S+/g, (word) => {
    const at = word.indexOf('://')
    if (at < 0) return word
    const rest = word.slice(at + 3)
    return (
      word.slice(0, at + 3) + rest.slice(rest.lastIndexOf('@') + 1).replace(/[?#][^'"<>]*/g, '')
    )
  })
}
const tail = (text: string, bytes = 4000) => {
  const clean = stripCredentials(text)
    .replace(/\r/g, '\n')
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
  return Buffer.byteLength(clean) <= bytes
    ? clean.trim()
    : Buffer.from(clean).subarray(-bytes).toString('utf8').replace(/^�+/, '').trim()
}

/**
 * Git as the owner runs it, for explicit owner writes: the repository and user configuration,
 * hooks, filters and credential helpers apply as they do in a terminal. What never applies:
 * a client-supplied argument list or shell, an editor, pager or prompt, the daemon's own GIT_*
 * environment or $EMAIL, transports other than file, git, http(s) and ssh, and recursion into
 * submodules, whose git directories are named by files in the worktree.
 *
 * A probe (a read, also around a write) runs no program at all: no hooks, monitor or filters,
 * no transport and no lazy fetch, and it never writes the index.
 */
export class OwnerGit {
  constructor(
    readonly executable = isWindows ? 'git.exe' : '/usr/bin/git',
    readonly timeoutMs = 120000,
    /** How long a stopped git may take to remove its locks before it is killed. */
    readonly graceMs = 5000,
    private readonly diagnostics?: GitReadDiagnostics
  ) {}
  private running = new Set<(graceMs: number) => void>()
  private interrupted = false
  /**
   * For shutdown: end every git in progress with all it started, and start no more; callers get
   * `git_interrupted`.
   */
  interrupt(graceMs = this.graceMs) {
    this.interrupted = true
    for (const stop of this.running) stop(graceMs)
  }
  async run(
    cwd: string,
    args: string[],
    options: { stdin?: string; timeoutMs?: number; outputBytes?: number; probe?: boolean } = {}
  ): Promise<OwnerGitResult> {
    const filters: string[] = []
    if (options.probe && (args[0] === 'status' || args[0] === 'diff')) {
      // Comparing the worktree hashes file contents, which runs configured clean filters.
      const list = await this.run(
        cwd,
        ['config', '--null', '--get-regexp', '^filter\\..*\\.(smudge|process|clean|required)$'],
        { probe: true, timeoutMs: options.timeoutMs }
      )
      if (list.code > 1) return list
      for (const entry of list.stdout.toString('utf8').split('\0').filter(Boolean)) {
        const key = entry.split('\n', 1)[0]!
        filters.push('-c', key + (key.endsWith('.required') ? '=false' : '='))
      }
    }
    if (this.interrupted) throw new ChannelError('git_interrupted')
    const env: NodeJS.ProcessEnv = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.startsWith('GIT_') && key !== 'EMAIL' && key !== 'SSH_ASKPASS'
      )
    )
    Object.assign(env, {
      GIT_TERMINAL_PROMPT: '0',
      GIT_EDITOR: 'true',
      GIT_SEQUENCE_EDITOR: 'true',
      GIT_MERGE_AUTOEDIT: 'no',
      GIT_PAGER: 'cat',
      GIT_ALLOW_PROTOCOL: 'file:git:http:https:ssh',
      GIT_CEILING_DIRECTORIES: dirname(cwd),
      SSH_ASKPASS_REQUIRE: 'never',
      LC_ALL: 'C',
      ...(options.probe
        ? { GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' }
        : {}),
    })
    const argv = [
      '--no-pager',
      '--literal-pathspecs',
      '-c',
      'core.editor=true',
      '-c',
      'sequence.editor=true',
      '-c',
      'core.pager=cat',
      '-c',
      'color.ui=false',
      '-c',
      'core.quotepath=false',
      // Never invent an author from the host name or the environment.
      '-c',
      'user.useConfigOnly=true',
      '-c',
      'advice.detachedHead=false',
      '-c',
      'submodule.recurse=false',
      ...(options.probe
        ? ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...filters]
        : []),
      ...args,
    ]
    const limit = options.outputBytes ?? 8 * 1024 * 1024
    return new Promise((resolve, reject) => {
      const started = performance.now()
      // A session of its own: no controlling terminal to prompt on, one group to stop.
      const child = spawn(this.executable, argv, {
        cwd,
        env,
        shell: false,
        detached: true,
        stdio: [options.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      })
      const out: Buffer[] = [],
        err: Buffer[] = []
      let bytes = 0,
        failure: string | undefined,
        forced: NodeJS.Timeout | undefined,
        killed = false
      let windowsCancellation: Promise<void> | undefined
      /** Signal what is left of the group (0 only looks); false when nothing of ours is. */
      const signal = (name: 'SIGTERM' | 'SIGKILL' | 0) => {
        if (child.exitCode !== null || child.signalCode !== null)
          // A group keeps the number of its ended leader from being used again. A process that
          // has it now is somebody else's, and so is its group.
          try {
            process.kill(child.pid!, 0)
            return false
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ESRCH') return false
          }
        try {
          if (!isWindows) return process.kill(-child.pid!, name)
          if (name === 0) return commandGroupAlive(child.pid!)
          windowsCancellation ??= killCommandGroup(child)
          return true
        } catch {
          return child.kill(name)
        }
      }
      // Asked first: a killed git leaves its index.lock behind, which blocks every later write.
      const stop = (graceMs = this.graceMs) => {
        if (forced) return
        forced = setTimeout(() => {
          killed = true
          signal('SIGKILL')
        }, graceMs)
        signal('SIGTERM')
      }
      const interrupt = (graceMs: number) => {
        failure ??= 'git_interrupted'
        stop(graceMs)
      }
      this.running.add(interrupt)
      const observer = options.probe ? undefined : hostGitOutput.getStore()
      observer?.started(() => interrupt(this.graceMs))
      const outDecoder = new StringDecoder('utf8')
      const errDecoder = new StringDecoder('utf8')
      const collect = (into: Buffer[]) => (chunk: Buffer) => {
        bytes += chunk.byteLength
        if (bytes > limit) {
          failure = 'output_limit'
          stop()
        } else into.push(chunk)
      }
      child.stdout!.on('data', (chunk: Buffer) => {
        collect(out)(chunk)
        observer?.write('stdout', outDecoder.write(chunk))
      })
      child.stderr!.on('data', (chunk: Buffer) => {
        collect(err)(chunk)
        observer?.write('stderr', errDecoder.write(chunk))
      })
      if (options.stdin !== undefined) {
        child.stdin!.on('error', () => {})
        child.stdin!.end(options.stdin)
      }
      const timer = setTimeout(() => {
        failure = 'git_timeout'
        stop()
      }, options.timeoutMs ?? this.timeoutMs)
      child.once('error', () => {
        clearTimeout(timer)
        clearTimeout(forced)
        this.running.delete(interrupt)
        observer?.ended()
        reject(new ChannelError('repository_unavailable'))
      })
      const settle = (code: number | null) => {
        if (windowsCancellation) {
          const cancellation = windowsCancellation
          void cancellation.finally(() => {
            windowsCancellation = undefined
            settle(code)
          })
          return
        }
        // A hook's helper may outlive a stopped git without holding its pipes.
        if (forced && !killed && signal(0)) return void setTimeout(() => settle(code), 50)
        clearTimeout(forced)
        this.running.delete(interrupt)
        observer?.write('stdout', outDecoder.end())
        observer?.write('stderr', errDecoder.end())
        observer?.ended()
        if (failure) return reject(new ChannelError(failure))
        const stdout = Buffer.concat(out)
        resolve({
          code: code ?? 1,
          stdout,
          output: tail(Buffer.concat(err).toString('utf8') + '\n' + stdout.toString('utf8')),
        })
      }
      let pipeGrace: NodeJS.Timeout | undefined
      child.once('exit', () => {
        clearTimeout(timer)
        pipeGrace = setTimeout(() => {
          child.stdout?.destroy()
          child.stderr?.destroy()
        }, 1000)
      })
      child.once('close', (code) => {
        clearTimeout(pipeGrace)
        clearTimeout(timer)
        if (options.probe) this.diagnostics?.record(args[0]!, cwd, started)
        settle(code)
      })
    })
  }
}
