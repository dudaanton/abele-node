import { protectWindowsState } from './windows-state.js'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import './warnings.js'
import Fastify from 'fastify'
import websocket from '@fastify/websocket'
import { createServer, createConnection, type Server } from 'node:net'
import {
  chmodSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
  unlinkSync,
  rmSync,
  realpathSync,
} from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir, hostname } from 'node:os'
import {
  NodeCore,
  resourceDiagnostics,
  ClaudeProviderAdapter,
  PiProviderAdapter,
  CodexProviderAdapter,
  AcpProviderAdapter,
  CleanupUnconfirmed,
  CHECKOUT_GRACE_MS,
  SHUTDOWN_MS,
  Shutdown,
  canonicalStateDir,
  processStart,
  isWindows,
  processReplaced,
  type LiveOptions,
} from '@abele/node-core'
import type { CodexOptions } from '@abele/provider-codex'
import type { PiOptions } from '@abele/provider-pi'
import type { ClaudeOptions } from '@abele/provider-claude'
import { TokenCommandSchema } from '@abele/node-protocol'
import { serveChannel } from '@abele/channel-server'
import { RecordQueue } from '@abele/channel-client'
import { ChannelError, LIMITS, type RecordTransport } from '@abele/channel-protocol'
import type WebSocket from 'ws'
import { z } from 'zod'
import { TailscaleServeManager, FileServeOwnershipStore, tailscaleRunner } from './tailscale.js'
import { Id, FingerprintSchema } from '@abele/channel-protocol'
import { databaseInUse, ownState } from './state-owner.js'
import {
  PairedListenerSchema,
  pairedAdmission,
  pairedHostAccepted,
  servePairedChannel,
  type PairedListenerConfig,
} from './paired.js'
export { PairedListenerSchema, pairedAdmission, type PairedListenerConfig } from './paired.js'
export { TailscaleServeManager } from './tailscale.js'

export function readRuntime(dir: string):
  | {
      pid: number
      start_identity?: string
      port?: number
      node_id?: string
      node_name?: string
      claude?: unknown
      pi?: unknown
      control_socket?: string
      paired?: PairedListenerConfig
      runtime?: { cli_path: string; version: string }
      codex?: unknown
    }
  | undefined {
  try {
    dir = canonicalStateDir(dir)
    const value = JSON.parse(readFileSync(join(dir, 'daemon.lock'), 'utf8')) as {
      pid: number
      start_identity?: string
      port?: number
      node_id?: string
      node_name?: string
      claude?: unknown
      pi?: unknown
      control_socket?: string
      paired?: PairedListenerConfig
      runtime?: { cli_path: string; version: string }
      codex?: unknown
    }
    if (!Number.isSafeInteger(value.pid) || value.pid < 1) return
    process.kill(value.pid, 0)
    if (processReplaced(value.pid, value.start_identity)) return
    return value
  } catch {
    return
  }
}
/** Write the lock beside its place first: a full disk or a crash leaves the previous one whole. */
function replaceLock(dir: string, record: object) {
  const path = join(dir, 'daemon.lock'),
    next = path + '.next'
  try {
    writeFileSync(next, JSON.stringify(record), { mode: 0o600 })
    renameSync(next, path)
  } catch (error) {
    rmSync(next, { force: true })
    throw error
  }
}
/** Create the lock, or leave nothing: an empty one would block every later start. */
function createLock(path: string, record: object) {
  const fd = openSync(path, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(record))
  } catch (error) {
    unlinkSync(path)
    throw error
  } finally {
    closeSync(fd)
  }
}
export function takeLock(dir: string): () => void {
  dir = canonicalStateDir(dir)
  protectWindowsState(dir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const path = join(dir, 'daemon.lock')
  // Taken before the record is read: two starts never judge the same record at once.
  const disown = ownState(dir)
  try {
    for (let i = 0; i < 2; i++) {
      try {
        createLock(path, { pid: process.pid, start_identity: processStart(process.pid) })
        return () => {
          try {
            const lock = JSON.parse(readFileSync(path, 'utf8')) as { pid: number }
            if (lock.pid === process.pid) unlinkSync(path)
          } catch {}
          disown()
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        removeDeadLock(dir, path)
      }
    }
    throw new ChannelError('already_running')
  } catch (error) {
    disown()
    throw error
  }
}
/** Only for the owner of the state folder: any record there is of a dead daemon, or of a release
 * that knows no other lock than the record. */
function removeDeadLock(dir: string, path: string) {
  // An unreadable or half-written owner record is never proof that its owner died.
  let record: string, pid: number, start: unknown
  try {
    record = readFileSync(path, 'utf8')
    const owner = JSON.parse(record) as { pid: number; start_identity?: unknown }
    pid = owner.pid
    start = owner.start_identity
  } catch {
    throw new ChannelError('lock_needs_doctor')
  }
  if (!Number.isSafeInteger(pid) || pid < 1) throw new ChannelError('lock_needs_doctor')
  // A container gives every start the same PID, so its own says nothing about the owner.
  if (pid !== process.pid) {
    let refused: unknown
    try {
      process.kill(pid, 0)
      refused = new ChannelError('already_running')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') refused = e
    }
    if (refused && !processReplaced(pid, start)) throw refused
  }
  // Without a start it can be an older release, alive in another container on this volume.
  if (typeof start !== 'string' && databaseInUse(dir)) throw new ChannelError('already_running')
  // An older release may have reclaimed it meanwhile: only the record judged dead is removed.
  if (readFileSync(path, 'utf8') !== record) throw new ChannelError('already_running')
  unlinkSync(path)
}
class WsTransport implements RecordTransport {
  private queue = new RecordQueue()
  constructor(private ws: WebSocket) {
    ws.on('message', (data, binary) => {
      try {
        if (!binary) throw new ChannelError('binary_required')
        const buffer = Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[])
        this.queue.push(buffer)
      } catch {
        ws.terminate()
        this.queue.end()
      }
    })
    ws.on('close', () => this.queue.end())
    ws.on('error', () => this.queue.end())
  }
  async send(bytes: Uint8Array) {
    if (this.ws.readyState !== 1) throw new ChannelError('disconnected')
    if (this.ws.bufferedAmount + bytes.length > LIMITS.unacked_bytes) {
      this.ws.terminate()
      throw new ChannelError('slow_consumer')
    }
    await new Promise<void>((resolve, reject) =>
      this.ws.send(bytes, { binary: true }, (e) => (e ? reject(e) : resolve()))
    )
  }
  receive() {
    return this.queue
  }
  async close(reason: string) {
    this.queue.end()
    if (this.ws.readyState < 2) {
      this.ws.close(1000, reason.slice(0, 100))
      this.ws.terminate()
    }
  }
}
export const PairingControlSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('pairing.issue'),
      endpoint: z.string().max(16 * 1024 * 1024),
      label: z.string().max(16 * 1024 * 1024),
      installation_id: Id.optional(),
    })
    .strict(),
  z
    .object({
      action: z.enum(['pairing.confirm', 'pairing.approve']),
      installation_id: Id,
      device_fingerprint: FingerprintSchema,
    })
    .strict(),
  z.object({ action: z.literal('pairing.revoke'), installation_id: Id }).strict(),
  z.object({ action: z.literal('pairing.list') }).strict(),
  z.object({ action: z.literal('pairing.rotate') }).strict(),
])
const WorktreeRecoveryControlSchema = z
  .object({
    action: z.literal('worktree.recover'),
    operation_id: z.string().min(1).max(128).optional(),
    installation_id: z.string().min(1).max(128).optional(),
  })
  .strict()
const CodexPreflightSchema = z.object({ action: z.literal('codex.preflight') }).strict()
const ShutdownControlSchema = z.object({ action: z.literal('shutdown') }).strict()
const ResourcesControlSchema = z.object({ action: z.literal('resources') }).strict()
const ServeControlSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('tailscale.enable'), policy_verified: z.literal(true) }).strict(),
  z.object({ action: z.literal('tailscale.disable') }).strict(),
])
export type OwnerCommand =
  | { action: string; value?: string }
  | z.infer<typeof PairingControlSchema>
  | z.infer<typeof WorktreeRecoveryControlSchema>
  | z.infer<typeof ServeControlSchema>
async function tokenCommand(core: NodeCore, raw: unknown) {
  const recovery = WorktreeRecoveryControlSchema.safeParse(raw)
  if (recovery.success)
    return core.resources.repository.recoverDeletions(
      recovery.data.operation_id,
      recovery.data.installation_id
    )
  const paired = PairingControlSchema.safeParse(raw)
  if (paired.success) {
    const c = paired.data
    switch (c.action) {
      case 'pairing.issue':
        return core.pairing.issue(c.endpoint, c.label, 300000, c.installation_id)
      case 'pairing.approve':
        return core.pairing.approve(c.installation_id, c.device_fingerprint)
      case 'pairing.confirm':
        return core.pairing.confirm(c.installation_id, c.device_fingerprint)
      case 'pairing.list':
        return core.pairing.list()
      case 'pairing.revoke':
        core.pairing.revoke(c.installation_id)
        return { revoked: c.installation_id }
      case 'pairing.rotate':
        return { node_key: (await core.pairing.identity.rotate()).public_key }
    }
  }
  const command = TokenCommandSchema.parse(raw)
  switch (command.action) {
    case 'create':
      return core.createToken(command.value ?? 'installation')
    case 'list':
      return core.listTokens()
    case 'revoke':
      if (!command.value) throw new Error('installation_id_required')
      core.revokeToken(command.value)
      return { revoked: command.value }
    default:
      throw new Error('unknown_token_command')
  }
}
/** A command's own failure reaches the operator; malformed requests stay generic. */
function controlError(error: unknown) {
  const message = error instanceof Error && error.name === 'Error' ? error.message : ''
  return /^[a-z][a-z0-9_]+(: [^\n]{1,300})?$/.test(message) ? message : 'invalid_control_command'
}
export async function control(dir: string, command: OwnerCommand): Promise<unknown> {
  dir = canonicalStateDir(dir)
  return new Promise((resolve, reject) => {
    const runtime = readRuntime(dir)
    // Older running daemons did not publish an endpoint; keep their CLI compatible.
    const endpoint =
      typeof runtime?.control_socket === 'string'
        ? runtime.control_socket
        : join(dir, 'control.sock')
    if (isWindows && !/^\\\\\.\\pipe\\abele-node-[a-f0-9-]{36}$/.test(endpoint))
      throw new Error('invalid_control_endpoint')
    const request = isWindows
      ? { key: readFileSync(join(dir, 'control.key'), 'utf8'), command }
      : command
    const socket = createConnection(endpoint)
    let data = ''
    if (isWindows) socket.setEncoding('utf8')
    socket.setTimeout(
      command.action.startsWith('tailscale.') ||
        command.action === 'codex.preflight' ||
        command.action === 'worktree.recover'
        ? 60000
        : 3000,
      () => socket.destroy(new Error('control_timeout'))
    )
    socket.on('connect', () => {
      const message = JSON.stringify(request) + '\n'
      if (isWindows) socket.write(message)
      else socket.end(message)
    })
    socket.on('data', (chunk) => {
      data += chunk
      if (data.length > 65536) socket.destroy(new Error('control_too_large'))
      else if (isWindows && data.endsWith('\n')) {
        result()
        socket.destroy()
      }
    })
    socket.on('error', reject)
    socket.on('end', result)
    function result() {
      try {
        const response = JSON.parse(data) as { result?: unknown; error?: string }
        if (response.error) reject(new Error(response.error))
        else resolve(response.result)
      } catch (error) {
        reject(error)
      }
    }
  })
}
export async function offlineToken(dir: string, command: OwnerCommand) {
  dir = canonicalStateDir(dir)
  if (readRuntime(dir)) return control(dir, command)
  const release = takeLock(dir)
  try {
    const core = new NodeCore(dir)
    try {
      await core.resources.ready
      return await tokenCommand(core, command)
    } finally {
      await core.resources.stop()
      core.close()
    }
  } finally {
    release()
  }
}
export async function startDaemon(
  dir: string,
  port = 7777,
  worktreeRoot?: string,
  claudeOptions: ClaudeOptions = {},
  pairedConfig?: PairedListenerConfig,
  tailscalePath?: string,
  piOptions: Omit<PiOptions, 'stateDir'> = {},
  codexOptions: Omit<CodexOptions, 'stateDir'> = {},
  debuggerOptions: { enabled?: boolean } = {},
  liveOptions: LiveOptions = {}
) {
  dir = canonicalStateDir(dir)
  const paired = pairedConfig ? PairedListenerSchema.parse(pairedConfig) : undefined
  const release = takeLock(dir)
  let core: NodeCore | undefined, ipc: Server | undefined
  const app = Fastify({ logger: false, bodyLimit: LIMITS.record_bytes })
  const pairedApp = Fastify({ logger: false, bodyLimit: LIMITS.record_bytes })
  let pairedPort: number | undefined
  const serveManager = new TailscaleServeManager(
    tailscaleRunner(tailscalePath),
    new FileServeOwnershipStore(join(dir, 'serve-ownership.json'))
  )
  const sockets = new Set<WebSocket>()
  const channels = new Set<Promise<void>>()
  let jobs: Promise<void> | undefined
  let execution: Promise<void> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let stopped = false
  let controlDirectory: string | undefined
  const stop = async (limitMs = SHUTDOWN_MS) => {
    if (stopped) return
    stopped = true
    if (timer) clearInterval(timer)
    for (const socket of sockets) socket.terminate()
    // The service manager kills a node that takes longer, so all phases share one deadline. None
    // may leave the database open and the lock taken, neither by failing nor by never answering.
    const shutdown = new Shutdown(limitMs)
    // From the start, so that no git write begins now; the resources phase waits for the rest.
    void core?.resources.repositoryGit.stop(shutdown)
    const hostRuns = core?.host.runs.stop()
    // Nothing else ends a debugged program: the service manager may leave it holding its port.
    const programs = core?.debuggerLaunches.close()
    programs?.catch(() => {})
    let failed: { error: unknown } | undefined
    const phase = async (name: string, share: number, work: () => unknown) => {
      try {
        await shutdown.phase(name, share, work)
      } catch (error) {
        if (error instanceof CleanupUnconfirmed) console.error(error.message)
        else failed ??= { error }
      }
    }
    await phase('listeners', 0.05, () => Promise.all([app.close(), pairedApp.close()]))
    // Requests in flight finish first, but a large checkout must not outlast the service manager.
    const late = setTimeout(
      () => core?.resources.git.interruptCheckouts(),
      Math.min(CHECKOUT_GRACE_MS, shutdown.left(0.4))
    )
    await phase('requests', 0.5, () => Promise.allSettled([...channels]))
    clearTimeout(late)
    await phase('host runs', 0.6, () => hostRuns)
    await phase('debugged programs', 0.6, () => programs)
    await phase('trace recordings', 0.65, () => core?.trace.stop())
    // A restart or an update leaves long-lived sessions running; the next node adopts them.
    // What cannot be confirmed gone stays recorded, and the next start retries it.
    await phase('processes', 0.83, () =>
      core?.execution.stop({ keepLive: claudeOptions.detachedMs !== 0, shutdown })
    )
    await phase('queue', 0.83, () => execution?.catch(() => {}))
    await phase('resources', 0.97, () => core?.resources.stop(shutdown))
    await phase('control socket', 0.98, () => ipc && new Promise((r) => ipc!.close(r)))
    if (controlDirectory) rmSync(controlDirectory, { recursive: true, force: true })
    try {
      core?.close()
    } finally {
      release()
    }
    if (failed) throw failed.error
  }
  try {
    const codex = new CodexProviderAdapter({
      ...codexOptions,
      ...(isWindows ? { enabled: false } : {}),
      stateDir: dir,
    })
    await codex.prepare()
    core = new NodeCore(dir, {
      allowBypass: claudeOptions.allowBypass === true,
      debuggerEnabled: !isWindows && debuggerOptions.enabled,
      ...(worktreeRoot ? { worktreeRoot } : {}),
      ...(isWindows
        ? {}
        : {
            claude: new ClaudeProviderAdapter(claudeOptions),
            pi: new PiProviderAdapter({ ...piOptions, stateDir: dir }),
            codex,
            acp: new AcpProviderAdapter({ stateDir: dir }),
          }),
      live: liveOptions,
    })
    await core.resources.ready
    await core.execution.reconcile({ quarantine: true })
    await app.register(websocket, {
      options: { maxPayload: LIMITS.record_bytes, perMessageDeflate: false },
    })
    app.addHook('onRequest', async (request, reply) => {
      const host = request.headers.host,
        origin = request.headers.origin
      const localAddress = request.socket.remoteAddress
      const bound = app.server.address()
      if (
        !bound ||
        typeof bound === 'string' ||
        host !== `127.0.0.1:${bound.port}` ||
        localAddress !== '127.0.0.1' ||
        (origin !== undefined && origin !== 'app://obsidian.md')
      )
        return reply.code(403).send()
      if (request.url !== '/channel') return reply.code(404).send()
      if (sockets.size >= LIMITS.connections) return reply.code(503).send()
    })
    app.get('/channel', { websocket: true }, (socket) => {
      // Several async upgrade hooks can pass simultaneously; enforce again here.
      if (sockets.size >= LIMITS.connections) {
        socket.terminate()
        return
      }
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      const task = serveChannel(new WsTransport(socket), core!)
      channels.add(task)
      void task.finally(() => channels.delete(task)).catch(() => {})
    })
    await app.listen({ host: '127.0.0.1', port })
    const address = app.server.address()
    if (!address || typeof address === 'string') throw new Error('invalid_listener')
    const localPort = address.port
    if (paired) {
      await pairedApp.register(websocket, {
        options: { maxPayload: LIMITS.record_bytes, perMessageDeflate: false },
      })
      pairedApp.addHook('onRequest', async (request, reply) => {
        if (
          request.socket.remoteAddress !== '127.0.0.1' ||
          !pairedAdmission(paired, request.headers.host, request.headers.origin, request.url)
        )
          return reply
            .header(
              'x-abele-pairing-error',
              pairedHostAccepted(paired, request.headers.host)
                ? 'policy_not_accepted'
                : 'host_not_accepted'
            )
            .code(403)
            .send()
        if (sockets.size >= LIMITS.connections) return reply.code(503).send()
      })
      pairedApp.get('/channel', { websocket: true }, (socket) => {
        if (sockets.size >= LIMITS.connections) {
          socket.terminate()
          return
        }
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
        const task = servePairedChannel(new WsTransport(socket), core!, paired.endpoint)
        channels.add(task)
        void task.finally(() => channels.delete(task)).catch(() => {})
      })
      await pairedApp.listen({ host: '127.0.0.1', port: paired.backend_port })
      const a = pairedApp.server.address()
      if (!a || typeof a === 'string') throw new Error('invalid_listener')
      pairedPort = a.port
    }
    // macOS/libuv can silently truncate long sun_path values. The state directory
    // is unbounded, so put the endpoint in a private, randomly named short directory
    // and publish it only after listen/chmod succeed. Long custom TMPDIRs use /tmp.
    const base =
      Buffer.byteLength(join(tmpdir(), 'abele-c-XXXXXX/c.sock')) <= 100 ? tmpdir() : '/tmp'
    let socketPath: string
    let controlKey: string | undefined
    if (isWindows) {
      socketPath = '\\\\.\\pipe\\abele-node-' + randomUUID()
      controlKey = randomBytes(32).toString('hex')
      writeFileSync(join(dir, 'control.key'), controlKey)
    } else {
      controlDirectory = mkdtempSync(join(base, 'abele-c-'))
      chmodSync(controlDirectory, 0o700)
      socketPath = join(realpathSync(controlDirectory), 'c.sock')
    }
    ipc = createServer({ allowHalfOpen: true }, (socket) => {
      let data = ''
      if (isWindows) socket.setEncoding('utf8')
      const respond = (payload: object) =>
        socket.end(JSON.stringify(payload) + (isWindows ? '\n' : ''))
      socket.setTimeout(3000, () => socket.destroy())
      socket.on('error', () => {})
      let claimed = false
      socket.on('data', (chunk) => {
        data += chunk
        if (data.length > LIMITS.auth_bytes) socket.destroy()
        else if (isWindows && data.includes('\n')) request()
      })
      if (!isWindows) socket.on('end', request)
      function request() {
        if (claimed) return
        claimed = true
        void (async () => {
          try {
            let raw: unknown = JSON.parse(data)
            if (controlKey) {
              const envelope = z
                .object({ key: z.string().length(64), command: z.unknown() })
                .parse(raw)
              const key = Buffer.from(envelope.key, 'utf8')
              if (key.length !== 64 || !timingSafeEqual(key, Buffer.from(controlKey)))
                throw new Error('invalid_control_command')
              raw = envelope.command
              if (ShutdownControlSchema.safeParse(raw).success) {
                respond({ result: { stopping: process.pid } })
                setImmediate(() => void stop().catch(console.error))
                return
              }
            }
            const preflight = CodexPreflightSchema.safeParse(raw)
            const serve = ServeControlSchema.safeParse(raw)
            // Serve runs several Tailscale commands; match the client's own deadline.
            if (WorktreeRecoveryControlSchema.safeParse(raw).success || serve.success)
              socket.setTimeout(60000, () => socket.destroy())
            if (ResourcesControlSchema.safeParse(raw).success) {
              respond({ result: await resourceDiagnostics(core!) })
            } else if (preflight.success) {
              socket.setTimeout(60000, () => socket.destroy())
              await codex.prepare()
              const report = codex.capabilities()
              const lock = readRuntime(dir)
              if (!lock || lock.pid !== process.pid) throw new Error('daemon_lock_changed')
              replaceLock(dir, { ...lock, codex: report })
              respond({ result: report })
            } else if (serve.success) {
              if (!paired || !pairedPort) throw new Error('paired_listener_required')
              if (serve.data.action === 'tailscale.enable')
                await serveManager.enable(paired.endpoint, pairedPort, localPort)
              else await serveManager.disable(paired.endpoint, pairedPort)
              respond({ result: { action: serve.data.action, completed: true } })
            } else {
              const cmd = PairingControlSchema.safeParse(raw)
              if (
                cmd.success &&
                cmd.data.action === 'pairing.issue' &&
                (!paired || cmd.data.endpoint !== paired.endpoint)
              )
                throw new Error('paired_endpoint_mismatch')
              respond({ result: await tokenCommand(core!, raw) })
            }
          } catch (error) {
            respond({ error: controlError(error) })
          }
        })()
      }
    })
    await new Promise<void>((resolve, reject) => {
      ipc!.once('error', reject)
      ipc!.listen(socketPath, () => resolve())
    })
    if (!isWindows) chmodSync(socketPath, 0o600)
    const runtimeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
    const runtime = {
      cli_path: realpathSync(join(runtimeRoot, 'packages/node-daemon/dist/cli.js')),
      version: (
        JSON.parse(readFileSync(join(runtimeRoot, 'package.json'), 'utf8')) as { version: string }
      ).version,
    }
    replaceLock(dir, {
      pid: process.pid,
      start_identity: processStart(process.pid),
      runtime,
      port: localPort,
      node_id: core.node_id,
      node_name: hostname(),
      claude: core.execution.capabilities(),
      pi: core.execution.capabilities('pi'),
      codex: core.execution.capabilities('codex'),
      control_socket: socketPath,
      ...(paired ? { paired: { ...paired, backend_port: pairedPort } } : {}),
    })
    timer = setInterval(() => {
      try {
        core!.tick()
        if (!execution) {
          execution = core!.execution.drain()
          void execution
            .catch(() => {
              console.error('provider execution paused: inspect durable runs and restart')
              if (timer) clearInterval(timer)
            })
            .finally(() => {
              execution = undefined
            })
        }
        // Also while jobs run: a slow checkout must not hold back one requested since.
        const provisioning = core!.resources.jobs.drain()
        if (jobs !== provisioning) {
          jobs = provisioning
          void jobs.catch(() => {
            console.error('provisioning paused: inspect durable jobs and restart')
            if (timer) clearInterval(timer)
          })
        }
      } catch {
        console.error('storage_unavailable: execution paused until restart')
        if (timer) clearInterval(timer)
      }
    }, 20)
    return { port: localPort, paired_port: pairedPort, node_id: core.node_id, stop }
  } catch (error) {
    await stop()
    throw error
  }
}
