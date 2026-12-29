import { afterEach, expect, it, vi } from 'vitest'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { createRunIpc, cleanupRunIpc, HOST_PROTOCOL } from '@abele/provider-claude'
import type { ProcessIdentity } from '@abele/provider-contract'
import { startPiLiveSession } from '../packages/provider-pi/src/live.js'
import { createWorkerCore } from '../packages/provider-pi/src/worker-core.js'

vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  uptime: () => 86400,
}))

// One pi process lives across many turns: its limits are about what is open at once.
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** The daemon's half, attached to a host double that speaks for the worker. */
async function daemon(probeRead = () => {}) {
  const ipc = createRunIpc()
  let server!: Server, socket!: Socket
  const written: any[] = [],
    waiting = new Set<() => void>()
  const running = new Map<number, ProcessIdentity>()
  const asked: { id: string; aborted: () => boolean }[] = []
  await new Promise<void>((resolve) => {
    server = createServer((s) => {
      socket = s
      let text = ''
      s.on('error', () => {})
      s.on('data', (data) => {
        text += data
        const lines = text.split('\n')
        text = lines.pop()!
        for (const line of lines) {
          const m = JSON.parse(line)
          if (m.kind === 'attach')
            s.write(
              JSON.stringify({
                kind: 'attached',
                version: HOST_PROTOCOL,
                inventory: [],
                child: null,
                pending: [],
              }) + '\n'
            )
          if (m.kind === 'write') written.push(JSON.parse(m.line))
        }
        for (const wake of waiting) wake()
      })
    }).listen(join(ipc, 'h.sock'), resolve)
  })
  const recorded: ProcessIdentity[][] = []
  const session = await startPiLiveSession(
    {
      hostModule: '',
      root: ipc,
      config: {} as never,
      detachedMs: 1000,
      probe: {
        identity: (pid) => {
          probeRead()
          return running.get(pid)
        },
        groupMembers: (leader) => {
          probeRead()
          return [...running.values()].filter((p) => p.group === leader.group)
        },
      },
    },
    {
      session_id: 'session',
      run_id: 'run',
      cwd: ipc,
      settings: { model: '', effort: '', account: 'default', permission_mode: 'manual' },
      permission_ttl_ms: 1000,
      adopt: {
        record: { version: HOST_PROTOCOL, provider: 'pi', ipc, host_token: 'a'.repeat(64) },
        offset: 0,
        running: false,
        delivered: [],
        dispatching: [],
      },
    },
    {
      event: () => {},
      processes: (evidence) => recorded.push(evidence),
      permission: async (action, signal) => {
        asked.push({ id: action.tool_use_id, aborted: () => signal.aborted })
        return { choice: 'allow', delivered: () => true }
      },
    }
  )
  cleanups.push(async () => {
    await session.detach!()
    await new Promise((resolve) => server.close(resolve))
    cleanupRunIpc(ipc)
  })
  let offset = 0
  const say = (message: unknown) => {
    const data = Buffer.from(JSON.stringify(message) + '\n')
    socket.write(JSON.stringify({ kind: 'stdout', offset, base64: data.toString('base64') }) + '\n')
    offset += data.length
  }
  /** The next line for the worker about this id. */
  const reply = async (kind: string, id: string) => {
    for (;;) {
      const found = written.find((m) => m.kind === kind && m.id === id)
      if (found) return found
      await Promise.race([
        new Promise<void>((resolve) => waiting.add(resolve)),
        session.done.then((result) => {
          throw new Error(`session ended: ${JSON.stringify(result)}`)
        }),
      ])
      waiting.clear()
    }
  }
  return { say, reply, asked, running, recorded }
}
// 300 in all, never more than 50 open.
const batches = Array.from({ length: 6 }, (_, b) =>
  Array.from({ length: 50 }, (_, n) => b * 50 + n)
)
const group = (pid: number) => ({ pid, group: pid, fingerprint: 'group-' + pid })

it('answers more questions than may be open at once, each of them once', async () => {
  const d = await daemon()
  const question = (n: number) => ({
    kind: 'question',
    id: 'q' + n,
    action: { tool_use_id: 'tool-' + n, tool_name: 'bash', input: {} },
  })
  for (const batch of batches) {
    for (const n of batch) d.say(question(n))
    for (const n of batch)
      expect(await d.reply('answer', 'q' + n)).toMatchObject({ choice: 'allow' })
    for (const n of batch) d.say({ kind: 'consume', id: 'q' + n })
    for (const n of batch)
      expect(await d.reply('confirmed', 'q' + n)).toMatchObject({ confirmed: true })
  }
  // A replayed question that already has its answer is not put to the owner again.
  d.say(question(7))
  d.say(question(300))
  await d.reply('answer', 'q300')
  expect(d.asked.map((q) => q.id).filter((id, at, all) => all.indexOf(id) !== at)).toEqual([])
  expect(d.asked).toHaveLength(301)
})

it('registers and releases more command groups than may run at once', async () => {
  const d = await daemon()
  for (const batch of batches) {
    const groups = batch.map((n) => group(100_000_000 + n))
    for (const evidence of groups) {
      d.running.set(evidence.pid, evidence)
      d.say({ kind: 'process_claim', id: 'claim' + evidence.pid, evidence })
    }
    for (const { pid } of groups) await d.reply('registered', 'claim' + pid)
    expect(d.recorded.at(-1)).toEqual(groups)
    for (const evidence of groups) {
      d.running.delete(evidence.pid)
      d.say({ kind: 'group_reaped', id: 'reaped' + evidence.pid, evidence })
    }
    for (const { pid } of groups) await d.reply('registered', 'reaped' + pid)
    expect(d.recorded.at(-1)).toEqual([])
  }
})

function worker() {
  const sent: any[] = []
  const core = createWorkerCore(
    (m) => {
      sent.push(m)
      if (['process_claim', 'group_reaped'].includes(m.kind))
        queueMicrotask(() => core.handle({ kind: 'registered', id: m.id, confirmed: true }, false))
    },
    new AbortController().signal,
    () => true
  )
  return { core, sent }
}

it('runs any number of commands one after another, and bounds how many run at once', async () => {
  const { core, sent } = worker()
  for (let n = 0; n < 300; n++) {
    await core.groups.claim(group(1000 + n))
    await core.groups.reaped(group(1000 + n))
  }
  for (let n = 0; n < 256; n++) await core.groups.claim(group(5000 + n))
  const extra = group(9000)
  await expect(core.groups.claim(extra)).rejects.toThrow('pi_process_limit')
  // Its cleanup must not ask the daemon to release a group it never heard of.
  const before = sent.length
  await core.groups.reaped(extra)
  expect(sent).toHaveLength(before)
  await core.groups.reaped(group(5000))
  await expect(core.groups.claim(extra)).resolves.toBeUndefined()
})

it('retries unavailable claim and release verification before acknowledging either', async () => {
  let failures = 1
  const d = await daemon(() => {
    if (failures-- > 0) throw new Error('process_probe_unavailable')
  })
  const evidence = group(100_000_000)
  d.running.set(evidence.pid, evidence)
  d.say({ kind: 'process_claim', id: 'claim', evidence })
  expect(await d.reply('registered', 'claim')).toMatchObject({ confirmed: true })
  expect(d.recorded.at(-1)).toEqual([evidence])
  failures = 1
  d.running.delete(evidence.pid)
  d.say({ kind: 'group_reaped', id: 'release', evidence })
  expect(await d.reply('registered', 'release')).toMatchObject({ confirmed: true })
  expect(d.recorded.at(-1)).toEqual([])
})

it('keeps a claim gated and its anchor recorded beyond the former registration deadline', async () => {
  vi.useFakeTimers()
  const sent: any[] = []
  const core = createWorkerCore(
    (m) => sent.push(m),
    new AbortController().signal,
    () => true
  )
  const evidence = group(93001)
  let admitted = false
  try {
    const claim = core.groups.claim(evidence).then(() => {
      admitted = true
    })
    const result = expect(claim).resolves.toBeUndefined()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(admitted).toBe(false)
    expect(core.owned.get(evidence.pid)).toEqual(evidence)
    core.resync()
    expect(sent[1]).toEqual(sent[0])
    core.handle({ kind: 'registered', id: sent[0].id, confirmed: true }, false)
    await result
    expect(admitted).toBe(true)
  } finally {
    core.release()
    vi.useRealTimers()
  }
})
