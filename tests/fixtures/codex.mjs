#!/usr/bin/env node
// Deterministic app-server double. No credentials, executable discovery or inference.
import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, appendFileSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { randomUUID } from 'node:crypto'
const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('codex-cli 0.160.1')
  process.exit(0)
}
if (args.includes('--help')) {
  console.log('app-server --listen stdio:// generate-ts')
  process.exit(0)
}
if (args.includes('generate-ts')) {
  const kind = args.includes('--experimental') ? 'experimental' : 'stable'
  const data = JSON.parse(
    gunzipSync(readFileSync(new URL('./codex-0.160.1-schemas.json.gz', import.meta.url)))
  )[kind]
  const out = args[args.indexOf('--out') + 1]
  for (const [name, content] of Object.entries(data)) {
    mkdirSync(dirname(join(out, name)), { recursive: true })
    writeFileSync(join(out, name), content)
  }
  process.exit(0)
}
if (!args.includes('app-server') || !args.includes('stdio://')) process.exit(64)
const home = process.env.CODEX_HOME,
  config = { mcp_servers: {}, plugins: {} }
for (let i = 0; i < args.length; i++)
  if (args[i] === '-c') {
    const override = args[++i],
      at = override.indexOf('=')
    const keys = override
      .slice(0, at)
      .match(/"(?:[^"\\]|\\.)*"|[^.]+/g)
      .map((k) => (k.startsWith('"') ? JSON.parse(k) : k))
    let target = config
    for (const key of keys.slice(0, -1)) target = target[key] ??= {}
    const value = override.slice(at + 1)
    if (value.startsWith('{ ')) {
      const table = {}
      for (const match of value.matchAll(/("(?:[^"\\]|\\.)*") = ("(?:[^"\\]|\\.)*"|true|false)/g))
        table[JSON.parse(match[1])] = JSON.parse(match[2])
      target[keys.at(-1)] = table
    } else target[keys.at(-1)] = JSON.parse(value)
  }
let mode = 'normal',
  initializeDelayMs = 0,
  trackRequests = false
try {
  const fixture = JSON.parse(readFileSync(join(home, 'fixture.json'), 'utf8'))
  mode = fixture.mode
  initializeDelayMs = fixture.initialize_delay_ms ?? 0
  trackRequests = fixture.track_requests === true
} catch {}
const defaultModel = mode === 'user-model' ? 'fixture-user-default' : 'fixture-small'
if (mode === 'user-model') config.model = defaultModel
if (mode === 'model-missing') config.model = 'fixture-missing'
if (['default-hidden', 'default-no-low'].includes(mode)) config.model = 'fixture-small'
writeFileSync(
  join(home, 'launch.json'),
  JSON.stringify({
    home: process.env.HOME,
    hasApiKey: !!process.env.OPENAI_API_KEY,
    config,
  }),
  { mode: 0o600 }
)
const send = (record) => process.stdout.write(JSON.stringify(record) + '\n')
const reply = (id, result) => send({ id, result })
const notify = (method, params) => send({ method, params })
let thread,
  turn,
  waiting = false,
  lived = 0,
  longLife = mode.startsWith('long-life'),
  dynamicTools = []
const said = (input) =>
  input.map((i) => (i.type === 'skill' ? `[skill ${i.name}]` : i.text)).join(' + ')
const complete = (status = 'completed', text = 'fake response') => {
  if (mode === 'live' && status === 'completed')
    notify('thread/tokenUsage/updated', {
      threadId: thread.id,
      turnId: turn.id,
      tokenUsage: {
        total: { totalTokens: 4000 },
        last: { totalTokens: 2500 },
        modelContextWindow: 10000,
      },
    })
  if (text)
    notify('item/completed', {
      threadId: thread.id,
      turnId: turn.id,
      item: { id: 'message', type: 'agentMessage', text },
    })
  notify('turn/completed', { threadId: thread.id, turn: { ...turn, status, error: null } })
  turn.status = status
}
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line),
    p = msg.params
  if (!msg.method) {
    // One request after another, more of them over a life than may ever be open at once.
    if (longLife && msg.error) {
      if (lived < 4200) send({ id: `life-${lived++}`, method: 'unsupported', params: {} })
      else {
        // The one request that is still open, asked under the same id again.
        if (mode === 'long-life-held') send({ id: 'held', method: 'held', params: {} })
        notify('life/done', {})
      }
    }
    if (msg.id === 'obsidian-call') {
      appendFileSync(join(home, 'tool-responses.jsonl'), JSON.stringify(msg) + '\n')
      complete('completed', 'tool completed')
    }
    if (msg.id === 'native-approval' && waiting) {
      waiting = false
      if (!['accept', 'decline', 'cancel'].includes(msg.result?.decision)) process.exit(70)
      appendFileSync(join(home, 'approval-responses.jsonl'), JSON.stringify(msg) + '\n', {
        mode: 0o600,
      })
      if (msg.result.decision === 'accept')
        writeFileSync(join(thread.cwd, 'approved-effect.txt'), 'approved single action', {
          mode: 0o600,
        })
      if (mode === 'approval-crash') process.exit(17)
      complete('completed', msg.result.decision === 'accept' ? 'accepted' : 'declined')
    }
    continue
  }
  if (trackRequests) appendFileSync(join(home, 'request-log.jsonl'), JSON.stringify(msg) + '\n')
  if (msg.method === 'initialize') {
    // Exercise cold process I/O independently of the parent's logical RPC clock.
    await new Promise((r) => setTimeout(r, initializeDelayMs))
    reply(msg.id, {
      userAgent: 'codex/0.160.1',
      codexHome: home,
      platformFamily: 'unix',
      platformOs: 'fixture',
    })
  } else if (msg.method === 'initialized') {
    if (longLife) {
      if (mode === 'long-life-held') send({ id: 'held', method: 'held', params: {} })
      process.stderr.write('x'.repeat(1200 * 1024))
      while (lived < 30) send({ id: `life-${lived++}`, method: 'unsupported', params: {} })
    }
    if (mode === 'duplicate-response') reply(1, { token: 'never retain' })
    if (mode === 'invalid-utf8') process.stdout.write(Buffer.from([0xff, 10]))
    if (mode === 'truncated') {
      process.stdout.write('{')
      process.exit(0)
    }
    if (mode === 'duplicate-request') {
      send({ id: 'request', method: 'unsupported', params: {} })
      setTimeout(() => send({ id: 'request', method: 'unsupported', params: {} }), 50)
    }
  } else if (msg.method === 'config/read') {
    if (mode === 'timeout') continue
    if (mode === 'crash') process.exit(17)
    reply(msg.id, { config, layers: [] })
  } else if (msg.method === 'configRequirements/read')
    reply(msg.id, { requirements: { allowRemoteControl: false } })
  else if (msg.method === 'account/read')
    reply(msg.id, {
      account:
        mode === 'logged-out'
          ? null
          : {
              type:
                mode === 'environment-key'
                  ? process.env.OPENAI_API_KEY
                    ? 'apiKey'
                    : 'logged-out'
                  : ['apiKey', 'amazonBedrock'].includes(mode)
                    ? mode
                    : 'chatgpt',
            },
      requiresOpenaiAuth: true,
    })
  else if (msg.method === 'model/list')
    reply(msg.id, {
      data: [
        {
          id: 'fixture-small',
          model: 'fixture-small',
          hidden: mode === 'default-hidden',
          ...(mode === 'no-model-metadata' ? {} : { isDefault: true }),
          supportedReasoningEfforts: [
            { reasoningEffort: mode === 'default-no-low' ? 'high' : 'low' },
          ],
        },
        {
          id: 'fixture-user-default',
          model: 'fixture-user-default',
          hidden: false,
          supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
        },
        ...(mode === 'oversized-catalog'
          ? Array.from({ length: 100 }, (_, i) => ({
              id: `extra-${i}`,
              model: `extra-${i}`,
              hidden: false,
              supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
            }))
          : []),
      ],
      nextCursor: null,
    })
  else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    if (
      p.path ||
      p.history ||
      p.permissions !== 'abele' ||
      p.approvalPolicy !== 'on-request' ||
      p.approvalsReviewer !== 'user'
    )
      process.exit(70)
    let saved = {}
    try {
      saved = JSON.parse(readFileSync(join(home, 'threads.json'), 'utf8'))
    } catch {}
    if (msg.method === 'thread/resume') {
      if (!saved[p.threadId]) {
        send({ id: msg.id, error: { code: -32000 } })
        continue
      }
      thread = saved[p.threadId]
    } else {
      if (p.ephemeral !== false) process.exit(70)
      thread = { id: `thread-${randomUUID()}`, cwd: p.cwd }
      dynamicTools = p.dynamicTools ?? []
      saved[thread.id] = thread
      writeFileSync(join(home, 'threads.json'), JSON.stringify(saved), { mode: 0o600 })
    }
    if (mode === 'crash-before-binding') process.exit(17)
    if (msg.method === 'thread/resume')
      notify('thread/status/changed', { threadId: thread.id, status: { type: 'idle' } })
    reply(msg.id, {
      thread,
      model: mode === 'model-fallback' ? 'other' : (p.model ?? defaultModel),
      modelProvider: 'openai',
      cwd: p.cwd,
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      activePermissionProfile: { id: 'abele', extends: null },
      runtimeWorkspaceRoots: [p.cwd],
    })
  } else if (msg.method === 'turn/start') {
    const temp = config.shell_environment_policy?.set?.TMPDIR
    if (
      typeof temp !== 'string' ||
      !statSync(temp).isDirectory() ||
      !readFileSync(join(temp, '.gitignore'), 'utf8').includes('*')
    )
      process.exit(70)
    if (
      !thread ||
      p.threadId !== thread.id ||
      p.permissions !== 'abele' ||
      (p.effort !== undefined && !['low', 'medium', 'high', 'xhigh'].includes(p.effort)) ||
      (p.model !== undefined && p.model !== 'fixture-small' && p.model !== 'fixture-user-default')
    )
      process.exit(70)
    if (mode === 'crash-after-binding') process.exit(17)
    appendFileSync(join(home, 'turn-log.jsonl'), JSON.stringify(p) + '\n', { mode: 0o600 })
    turn = { id: `turn-${randomUUID()}`, status: 'inProgress' }
    reply(msg.id, { turn })
    notify('turn/started', { threadId: thread.id, turn })
    if (mode === 'obsidian-tools') {
      if (!dynamicTools.some((t) => t.type === 'function' && t.name === 'obsidian_create'))
        process.exit(70)
      send({
        id: 'obsidian-call',
        method: 'item/tool/call',
        params: {
          threadId: thread.id,
          turnId: turn.id,
          callId: 'create-one',
          namespace: null,
          tool: 'obsidian_create',
          arguments: { path: 'note', text: 'hello' },
        },
      })
      continue
    }
    if (mode === 'crash-after-dispatch') process.exit(17)
    if (mode === 'hang') continue
    // A live session holds a turn open until it is steered or interrupted.
    if (mode === 'live' && said(p.input).includes('hold')) continue
    if (mode === 'live') {
      // A tool that outlives the agent. It ends alone if a test fails.
      if (said(p.input).includes('detach'))
        spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], {
          detached: true,
          stdio: 'ignore',
        }).unref()
      complete('completed', `heard: ${said(p.input)}`)
      continue
    }
    if (mode === 'approval' || mode === 'approval-crash') {
      notify('item/started', {
        threadId: thread.id,
        turnId: turn.id,
        item: {
          id: 'command',
          type: 'commandExecution',
          command: 'printf harmless',
          cwd: thread.cwd,
          status: 'inProgress',
        },
      })
      waiting = true
      send({
        id: 'native-approval',
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId: thread.id,
          turnId: turn.id,
          itemId: 'command',
          kind: 'command',
          environmentId: null,
          command: 'printf harmless',
          cwd: thread.cwd,
        },
      })
      continue
    }
    complete()
  } else if (msg.method === 'turn/steer') {
    if (!turn || turn.status !== 'inProgress' || p.expectedTurnId !== turn.id) {
      send({ id: msg.id, error: { code: -32000 } })
      continue
    }
    appendFileSync(join(home, 'steer-log.jsonl'), JSON.stringify(p) + '\n', { mode: 0o600 })
    // Coalesce acceptance and completion, as pipes commonly do on busy runners.
    process.stdout.cork()
    reply(msg.id, { turnId: turn.id })
    if (!said(p.input).includes('hold')) {
      complete('completed', `steered: ${said(p.input)}`)
    }
    process.stdout.uncork()
  } else if (msg.method === 'thread/compact/start') {
    if (!thread || p.threadId !== thread.id) process.exit(70)
    reply(msg.id, {})
    turn = { id: `turn-${randomUUID()}`, status: 'inProgress' }
    notify('turn/started', { threadId: thread.id, turn })
    const item = { id: `compaction-${turn.id}`, type: 'contextCompaction' }
    notify('item/started', { threadId: thread.id, turnId: turn.id, item })
    notify('item/completed', { threadId: thread.id, turnId: turn.id, item })
    notify('turn/completed', { threadId: thread.id, turn: { ...turn, status: 'completed' } })
  } else if (msg.method === 'skills/list') {
    reply(msg.id, {
      data: [
        {
          cwd: p.cwds?.[0] ?? '',
          skills: [
            {
              name: 'fixture-skill',
              description: 'A skill the fixture offers',
              path: join(home, 'skills', 'fixture-skill', 'SKILL.md'),
              scope: 'user',
              enabled: true,
              pluginId: null,
            },
            {
              name: 'off-skill',
              description: 'Disabled',
              path: join(home, 'skills', 'off-skill', 'SKILL.md'),
              scope: 'user',
              enabled: false,
              pluginId: null,
            },
          ],
          errors: [],
        },
      ],
    })
  } else if (msg.method === 'turn/interrupt') {
    reply(msg.id, {})
    if (turn) complete('interrupted', '')
  } else send({ id: msg.id, error: { code: -32601, message: 'Unsupported fixture method' } })
}
