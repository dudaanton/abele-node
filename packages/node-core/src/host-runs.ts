import { spawn, type ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { ChannelError } from '@abele/channel-protocol'
import type { HostParams, HostRun } from '@abele/node-protocol'
import type { NodeCore } from './index.js'
import { hostPaths } from './host-files.js'
import { HostShell } from './host-shell.js'
import {
  commandGroupEnded,
  killCommandGroup,
  trackCommandDescendants,
  windowsTicks,
} from './host-process.js'

type Params = HostParams<'host.v1.run'>
type RunRow = Pick<HostRun, 'cwd' | 'run_id' | 'state' | 'exit_code' | 'signal' | 'reason'>
type Stream = 'stdout' | 'stderr'
type Output = { seq: number; stream: Stream; text: string; bytes: number }
type Stop = 'timed_out' | 'cancelled' | 'outcome_unknown'
type LiveRun = {
  managedShutdown?: boolean
  row: RunRow
  check?: () => void
  wake: Set<() => void>
  stop: (reason: Stop) => void
  done: Promise<void>
  spawned: Promise<unknown>
}
const OUTPUT_BYTES = 1024 * 1024
const PAGE_BYTES = 16 * 1024
const RETENTION = 7 * 86400000
const FOREGROUND_MS = 120000

export class HostRuns {
  private active = new Map<string, LiveRun>()
  private closed = false
  readonly shell = new HostShell()

  constructor(private core: NodeCore) {
    core.db.exec(`
      CREATE TABLE IF NOT EXISTS host_runs (
        chat TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, next INTEGER NOT NULL,
        evicted INTEGER NOT NULL, bytes INTEGER NOT NULL, finished INTEGER,
        PRIMARY KEY (chat, id)
      );
      CREATE TABLE IF NOT EXISTS host_output (
        chat TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL,
        stream TEXT NOT NULL, text TEXT NOT NULL, bytes INTEGER NOT NULL,
        PRIMARY KEY (chat, id, seq)
      );
      UPDATE host_runs SET body=json_set(body, '$.state', 'outcome_unknown'),
        finished=unixepoch()*1000 WHERE finished IS NULL;
    `)
  }

  private key(chat: string, id: string) {
    return JSON.stringify([chat, id])
  }

  private load(chat: string, id: string) {
    return this.core.db.prepare('SELECT * FROM host_runs WHERE chat=? AND id=?').get(chat, id) as
      | { body: string; next: number; evicted: number; bytes: number; finished: number | null }
      | undefined
  }

  private publishOutput(chat: string, live: LiveRun, stream: Stream, text: string) {
    if (this.closed || !text) return
    const id = live.row.run_id
    const current = this.load(chat, id)!
    let { next, bytes, evicted } = current
    this.core.transaction(() => {
      const insert = this.core.db.prepare('INSERT INTO host_output VALUES(?,?,?,?,?,?)')
      const buffer = Buffer.from(text)
      let start = 0
      while (start < buffer.length) {
        let end = Math.min(buffer.length, start + 4096)
        while (end < buffer.length && (buffer[end]! & 0xc0) === 0x80) end--
        const part = buffer.toString('utf8', start, end)
        insert.run(chat, id, next++, stream, part, end - start)
        bytes += end - start
        start = end
      }
      if (bytes > OUTPUT_BYTES) {
        const oldest = this.core.db
          .prepare('SELECT seq, bytes FROM host_output WHERE chat=? AND id=? ORDER BY seq')
          .iterate(chat, id) as Iterable<Pick<Output, 'seq' | 'bytes'>>
        for (const event of oldest) {
          if (bytes <= OUTPUT_BYTES) break
          bytes -= event.bytes
          evicted = event.seq + 1
        }
        this.core.db
          .prepare('DELETE FROM host_output WHERE chat=? AND id=? AND seq<?')
          .run(chat, id, evicted)
      }
      this.core.db
        .prepare('UPDATE host_runs SET next=?, bytes=?, evicted=? WHERE chat=? AND id=?')
        .run(next, bytes, evicted, chat, id)
    })
    for (const wake of live.wake) wake()
  }

  view(chat: string, id: string, cursor = 0): HostRun | undefined {
    const saved = this.load(chat, id)
    if (!saved) return undefined
    if (saved.finished !== null && Date.now() - saved.finished >= RETENTION)
      throw new ChannelError('expired', 'Run output has expired')
    const row = JSON.parse(saved.body) as RunRow
    // The leader can exit while the group is still running. Its exit metadata
    // is live until final settlement writes the durable row.
    const active = this.active.get(this.key(chat, id))
    if (active && saved.finished === null) {
      row.exit_code = active.row.exit_code
      row.signal = active.row.signal
    }
    const output = { stdout: '', stderr: '' }
    const chunks: HostRun['chunks'] = []
    let encoded = 0
    const sizes = { stdout: 0, stderr: 0 }
    let next = Math.min(saved.next, Math.max(cursor, saved.evicted))
    const events = this.core.db
      .prepare(
        'SELECT seq, stream, text, bytes FROM host_output WHERE chat=? AND id=? AND seq>=? ORDER BY seq LIMIT 32768'
      )
      .iterate(chat, id, next) as Iterable<Output>
    for (const event of events) {
      const chunk = { stream: event.stream, text: event.text }
      encoded +=
        Buffer.byteLength(JSON.stringify(chunk)) + Buffer.byteLength(JSON.stringify(event.text)) + 1
      if (sizes[event.stream] + event.bytes > PAGE_BYTES || encoded > 224 * 1024) break
      chunks.push(chunk)
      sizes[event.stream] += event.bytes
      output[event.stream] += event.text
      next = event.seq + 1
    }
    return { ...row, ...output, chunks, next, truncated: cursor < saved.evicted }
  }

  private required(chat: string, id: string, cursor?: number) {
    const result = this.view(chat, id, cursor)
    if (!result) throw new ChannelError('not_found', 'Run does not exist')
    return result
  }

  async status(p: HostParams<'host.v1.status'>, signal?: AbortSignal) {
    const cursor = p.cursor ?? 0
    const current = this.required(p.chat_id, p.run_id, cursor)
    const active = this.active.get(this.key(p.chat_id, p.run_id))
    if (
      !active ||
      !p.wait_ms ||
      current.state !== 'running' ||
      current.next > cursor ||
      signal?.aborted
    )
      return current
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        active.wake.delete(done)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, p.wait_ms)
      active.wake.add(done)
      signal?.addEventListener('abort', done, { once: true })
    })
    return this.required(p.chat_id, p.run_id, cursor)
  }

  async cancel(p: HostParams<'host.v1.cancel'>, check: () => void) {
    const live = this.active.get(this.key(p.chat_id, p.run_id))
    if (live) {
      check()
      live.stop('cancelled')
      await live.done
    }
    return this.required(p.chat_id, p.run_id)
  }

  async run(p: Params, check: () => void, completed: (row: RunRow) => void) {
    if (this.closed) throw new ChannelError('io_error', 'Node is shutting down')
    const { cwd } = hostPaths(p.cwd)
    if (this.load(p.chat_id, p.op_id))
      throw new ChannelError('conflict', 'Run ID is already in use')
    check()
    const row: RunRow = { cwd, run_id: p.op_id, state: 'running', exit_code: null, signal: null }
    this.core.db
      .prepare('INSERT INTO host_runs VALUES(?,?,?,0,0,0,NULL)')
      .run(p.chat_id, p.op_id, JSON.stringify(row))
    const live = this.start(p, row, check, completed)
    if (p.background) await live.spawned
    else {
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          live.done,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, FOREGROUND_MS)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    return this.required(p.chat_id, p.op_id)
  }

  revokeInvalidRuns() {
    for (const live of this.active.values()) {
      try {
        live.check?.()
      } catch {
        live.row.reason = 'authority_revoked'
        live.stop('cancelled')
      }
    }
  }

  private start(p: Params, row: RunRow, check: () => void, completed: (row: RunRow) => void) {
    const key = this.key(p.chat_id, p.op_id)
    let child: ChildProcess | undefined
    let reason: Stop | undefined
    let cancellation: Promise<void> | undefined
    let descendants: ReturnType<typeof trackCommandDescendants> | undefined
    let started: () => void
    const spawned = new Promise<void>((resolve) => {
      started = resolve
    })
    const live: LiveRun = {
      row,
      check,
      wake: new Set(),
      spawned,
      done: Promise.resolve(),
      stop: (state) => {
        if (row.state !== 'running' || reason) return
        reason = state
        if (child) cancellation = killCommandGroup(child, descendants)
      },
    }
    this.active.set(key, live)
    live.done = (async () => {
      const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') }
      let timer: NodeJS.Timeout | undefined
      const publish = (stream: Stream, text: string) => {
        try {
          this.publishOutput(p.chat_id, live, stream, text)
        } catch {
          live.stop('outcome_unknown')
        }
      }
      try {
        const env = await this.shell.environment()
        if (reason) return
        check()
        const warning = this.shell.takeWarning()
        if (warning) publish('stderr', warning)
        const launchTicks = windowsTicks()
        const running = spawn(this.shell.executable, this.shell.args(p.command), {
          cwd: row.cwd,
          env,
          detached: process.platform !== 'win32',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        child = running
        descendants = trackCommandDescendants(running, launchTicks)
        for (const stream of ['stdout', 'stderr'] as const)
          running[stream].on('data', (data: Buffer) =>
            publish(stream, decoders[stream].write(data))
          )
        timer = setTimeout(() => live.stop('timed_out'), p.timeout_ms ?? 600000)
        await new Promise<void>((resolve, reject) => {
          let poll: NodeJS.Timeout | undefined
          let drain: NodeJS.Timeout | undefined
          let groupEnded = false
          let pipesClosed = false
          const tidy = () => {
            clearTimeout(poll)
            clearTimeout(drain)
          }
          const complete = () => {
            if (!groupEnded || !pipesClosed) return
            tidy()
            resolve()
          }
          const inspect = async () => {
            if (reason || !running.pid || (await commandGroupEnded(running.pid, running))) {
              groupEnded = true
              if (!pipesClosed)
                drain = setTimeout(() => {
                  running.stdout.destroy()
                  running.stderr.destroy()
                }, 1000)
              complete()
            } else poll = setTimeout(() => void inspect(), process.platform === 'win32' ? 500 : 50)
          }
          running.once('spawn', () => started())
          running.once('error', (error) => {
            tidy()
            reject(error)
          })
          running.once('exit', (code, signal) => {
            row.exit_code = code
            row.signal = signal
            for (const wake of live.wake) wake()
            void inspect()
          })
          running.once('close', () => {
            pipesClosed = true
            complete()
          })
        })
        publish('stdout', decoders.stdout.end())
        publish('stderr', decoders.stderr.end())
        row.state = reason ?? 'exited'
        if (row.exit_code === 127) this.shell.refresh()
      } catch {
        row.state = reason ?? 'failed'
      } finally {
        clearTimeout(timer)
        await cancellation
        if (row.state === 'running') row.state = reason ?? 'outcome_unknown'
        try {
          if (!this.closed)
            this.core.transaction(() => {
              this.core.db
                .prepare('UPDATE host_runs SET body=?, finished=? WHERE chat=? AND id=?')
                .run(JSON.stringify(row), Date.now(), p.chat_id, p.op_id)
              completed(row)
            })
        } finally {
          this.active.delete(key)
          started!()
          for (const wake of live.wake) wake()
        }
      }
    })()
    void live.done.catch(() => {})
    return live
  }

  /** Folder-mode admission remains with its existing manager. */
  external(chat: string, id: string, cwd: string, cancel: () => void, managedShutdown = false) {
    if (this.closed) throw new ChannelError('io_error', 'Node is shutting down')
    const row: RunRow = { cwd, run_id: id, state: 'running', exit_code: null, signal: null }
    this.core.db
      .prepare('INSERT INTO host_runs VALUES(?,?,?,0,0,0,NULL)')
      .run(chat, id, JSON.stringify(row))
    const key = this.key(chat, id)
    let ended!: () => void
    const live: LiveRun = {
      row,
      wake: new Set(),
      spawned: Promise.resolve(),
      done: new Promise<void>((resolve) => {
        ended = resolve
      }),
      stop: cancel,
      managedShutdown,
    }
    this.active.set(key, live)
    return {
      write: (stream: Stream, text: string) => {
        try {
          this.publishOutput(chat, live, stream, text)
        } catch {
          cancel()
        }
      },
      finish: (state: RunRow['state'], exit_code: number | null, signal: string | null) => {
        try {
          if (!this.closed)
            this.core.db
              .prepare('UPDATE host_runs SET body=?, finished=? WHERE chat=? AND id=?')
              .run(JSON.stringify({ ...row, state, exit_code, signal }), Date.now(), chat, id)
        } finally {
          this.active.delete(key)
          ended()
          for (const wake of live.wake) wake()
        }
      },
    }
  }

  async stop() {
    // Repository commits have their own bounded shutdown and must keep their grace period.
    const runs = [...this.active.values()].filter((live) => !live.managedShutdown)
    for (const live of runs) live.stop('cancelled')
    await Promise.allSettled(runs.map((live) => live.done))
  }

  close() {
    this.closed = true
    void this.stop()
  }
}
