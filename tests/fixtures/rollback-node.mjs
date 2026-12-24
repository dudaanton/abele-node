// One node of a given release over the fake providers, for tests that swap the release under a
// state directory. Arguments: release root, scratch directory, provider. Commands arrive as JSON
// lines on stdin and are answered in order on stdout.
import { cpSync, chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [root, dir, provider] = process.argv.slice(2)
const load = (path) => import(pathToFileURL(join(root, path)).href)
const { NodeCore, ClaudeProviderAdapter, AcpProviderAdapter } = await load(
  'packages/node-core/dist/index.js'
)
const fixture = (name) => fileURLToPath(new URL('./' + name, import.meta.url))
const state = join(dir, 'state'),
  repo = join(dir, 'repo'),
  bin = join(dir, 'bin'),
  home = join(dir, 'home')
if (!existsSync(repo)) {
  for (const path of [state, repo, bin, home]) mkdirSync(path, { mode: 0o700 })
  spawnSync('/usr/bin/git', ['init', '-b', 'main'], { cwd: repo })
  spawnSync(
    '/usr/bin/git',
    '-c user.name=T -c user.email=t@example.invalid commit --allow-empty -m f'.split(' '),
    { cwd: repo }
  )
  for (const [from, to] of [
    ['claude-live.mjs', 'claude'],
    ['acp-agent.mjs', 'fake-acp'],
  ]) {
    cpSync(fixture(from), join(bin, to))
    chmodSync(join(bin, to), 0o700)
  }
  writeFileSync(join(home, 'fixture.json'), JSON.stringify({ mode: 'live' }))
  writeFileSync(
    join(state, 'acp-agents.json'),
    JSON.stringify({ agents: [{ id: 'fake', name: 'Fake', command: join(bin, 'fake-acp') }] })
  )
}
const settings = {
  model: 'default',
  effort: 'low',
  account: 'default',
  permission_mode: 'manual',
}
async function codex() {
  const { CodexProviderAdapter } = await load('packages/provider-codex/dist/index.js')
  const { discoverCodex } = await load('packages/provider-codex/dist/discovery.js')
  const { startCodexLiveSession } = await load('packages/provider-codex/dist/live.js')
  const executable = discoverCodex({ executable: fixture('codex.mjs'), fixture: true })
  return {
    available: true,
    liveAvailable: true,
    configuration: { model: null, permission_ttl_ms: 1000 },
    capabilities: () => ({ provider: 'codex', available: true }),
    configurationForTurn: () => ({}),
    reconcile: (...args) => new CodexProviderAdapter({ stateDir: state }).reconcile(...args),
    startTurn: () => Promise.reject(new Error('live only')),
    sessionDefaults: () => settings,
    validateSettings() {},
    startSession: (context, sink) =>
      startCodexLiveSession(
        { executable, paths: { home, state, workspace: context.cwd, sibling: dir }, context },
        sink
      ),
  }
}
const adapters = {
  claude: () => new ClaudeProviderAdapter({ executable: join(bin, 'claude'), profile: 'isolated' }),
  acp: () => new AcpProviderAdapter({ stateDir: state, path: bin }),
  codex,
  pi: async () => {
    const { PiProviderAdapter } = await load('packages/provider-pi/dist/index.js')
    const hostModule = fixture('pi-live-host.mjs')
    return new PiProviderAdapter({ stateDir: state, profile: 'isolated', hostModule })
  },
}
const core = new NodeCore(state, { [provider]: await adapters[provider]() })
const token = core.createToken('test').token
const request = (method, params) =>
  core.request(core.authority.authenticate(token), method, params, randomUUID())
const until = async (test) => {
  while (!test()) await new Promise((r) => setTimeout(r, 20))
}
let pump, draining
const commands = {
  async boot() {
    await core.resources.ready
    await core.execution.reconcile()
    pump = setInterval(() => {
      draining ??= core.execution.drain().finally(() => (draining = undefined))
    }, 10)
  },
  async session() {
    const project = await request('project.register', { path: repo, trust: 'trusted' })
    const job = await request('workspace.create', { project_id: project.project_id })
    await core.resources.jobs.drain()
    return (
      await request('session.create', {
        title: 'chat',
        provider,
        workspace_id: job.workspace_id,
        ...(provider === 'acp' ? { agent: 'fake' } : {}),
      })
    ).session_id
  },
  /** The state the input ends in. */
  async send({ session_id, text, state = 'completed' }) {
    const { input_id } = await request('session.send', {
      session_id,
      text,
      observed_seq: core.head(session_id),
    })
    const row = core.db.prepare('SELECT state FROM inputs WHERE input_id=?')
    await until(() => [state, 'failed', 'delivery_unknown'].includes(row.get(input_id).state))
    return row.get(input_id).state
  },
  state: ({ session_id }) => request('session.state', { session_id }),
  runs: () => core.db.prepare('SELECT * FROM provider_runs ORDER BY rowid').all(),
  async stop({ keepLive }) {
    clearInterval(pump)
    await draining
    await core.execution.stop({ keepLive })
    await core.resources.stop()
    core.close()
  },
}
for await (const line of createInterface({ input: process.stdin })) {
  const { command, ...params } = JSON.parse(line)
  let answer
  try {
    answer = { result: (await commands[command](params)) ?? null }
  } catch (error) {
    answer = { error: error instanceof Error ? error.message : String(error) }
  }
  process.stdout.write('\n' + JSON.stringify({ answer }) + '\n')
  if (command === 'stop') process.exit(0)
}
