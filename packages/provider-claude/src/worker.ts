// The worker survives daemon loss long enough to terminate its independent Claude process group.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import {
  identity,
  ProcessSupervisor,
  systemProcessProbe,
  type ProcessIdentity,
} from './supervisor.js'
import { processSnapshots, recentProcessActivity, watchProcesses } from './snapshot.js'
import { stillOwned, unchanged } from './evidence.js'
import { cleanupRunIpc } from './ipc.js'
import { dirname } from 'node:path'
let child: ChildProcessWithoutNullStreams | undefined
const self = identity(process.pid)
let inventory: ProcessIdentity[] = self ? [self] : []
let cancelWatch: (() => void) | undefined
let childEvidence: ProcessIdentity | undefined
let stopping = false
let working = false
let lastActivity = -Infinity
let ipcDirectory: string | undefined
const send = (message: unknown) => {
  if (process.connected) process.send?.(message)
}
async function stop(code = 1) {
  if (stopping) return
  stopping = true
  cancelWatch?.()
  try {
    await ProcessSupervisor.cleanup(inventory, 500, systemProcessProbe, childEvidence)
    if (ipcDirectory) cleanupRunIpc(ipcDirectory)
  } catch {
    code = 1
  }
  process.exit(code)
}
process.on('disconnect', () => {
  void stop()
})
process.on('SIGTERM', () => {
  void stop()
})
process.on('SIGINT', () => {
  void stop()
})
process.on('message', (raw: any) => {
  if (
    raw?.kind === 'start' &&
    !child &&
    typeof raw.executable === 'string' &&
    typeof raw.cwd === 'string' &&
    Array.isArray(raw.args) &&
    raw.args.every((s: unknown) => typeof s === 'string')
  ) {
    const configIndex = raw.args.indexOf('--mcp-config')
    if (configIndex >= 0) ipcDirectory = dirname(raw.args[configIndex + 1])
    // Only the named configuration directory may differ from the daemon's environment.
    const configDirectory =
      typeof raw.env?.CLAUDE_CONFIG_DIR === 'string' ? raw.env.CLAUDE_CONFIG_DIR : undefined
    child = spawn(raw.executable, raw.args, {
      cwd: raw.cwd,
      detached: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(configDirectory ? { env: { ...process.env, CLAUDE_CONFIG_DIR: configDirectory } } : {}),
    })
    child.stdin.on('error', () => {})
    child.once('error', () => {
      send({ kind: 'exit', code: null, reason: 'spawn_failed' })
      void stop()
    })
    child.once('spawn', () => {
      const evidence = identity(child!.pid!)
      if (!evidence) {
        void stop()
        return
      }
      inventory = self ? [self, evidence] : [evidence]
      send({ kind: 'spawned', evidence })
      childEvidence = evidence
      cancelWatch = watchProcesses(
        () =>
          processSnapshots.next(
            () =>
              working ||
              recentProcessActivity(lastActivity) ||
              inventory.some((p) => p.pid !== process.pid && p.pid !== evidence.pid)
          ),
        (view) => {
          const actual = view.identity(evidence.pid)
          if (actual && !unchanged(evidence, actual)) throw new Error('process_identity_changed')
          inventory = stillOwned(inventory, actual ? view.descendants(evidence.pid) : [], view)
          send({ kind: 'inventory', evidence: inventory })
        },
        () => void stop(),
        true
      )
    })
    child.stdout.on('data', (data: Buffer) => {
      lastActivity = performance.now()
      child!.stdout.pause()
      send({ kind: 'stdout', base64: data.toString('base64') })
    })
    let stderrBytes = 0
    child.stderr.on('data', (data: Buffer) => {
      lastActivity = performance.now()
      stderrBytes += data.length
      if (stderrBytes <= 65536) send({ kind: 'stderr', base64: data.toString('base64') })
    })
    child.once('close', (code, signal) => {
      send({ kind: 'exit', code, signal })
      void stop(0)
    })
  } else if (raw?.kind === 'deliver' && child && typeof raw.text === 'string') {
    // Single input only; EOF makes this one invocation, never an interactive queue.
    working = true
    child.stdin.end(raw.text)
  } else if (raw?.kind === 'write' && child && typeof raw.line === 'string') {
    // A long-lived session: one JSON record per line, stdin stays open between turns.
    if (!child.stdin.destroyed && !child.stdin.writableEnded) {
      lastActivity = performance.now()
      child.stdin.write(raw.line + '\n')
    }
  } else if (raw?.kind === 'close_input' && child) {
    child.stdin.end()
  } else if (raw?.kind === 'output_ack') child?.stdout.resume()
  else if (raw?.kind === 'stop') void stop()
})
send({ kind: 'ready', evidence: identity(process.pid) })
