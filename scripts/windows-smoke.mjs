import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { BrowserRecordTransport, RequestChannel } from '@abele/channel-client'
import { MemoryClientStore, NodeClient, PairedWssConnector } from '@abele/node-client'
import WebSocket from 'ws'

const root = process.argv[2]
const cli = (...args) =>
  JSON.parse(
    execFileSync(process.execPath, [join(root, 'install', 'launch.mjs'), '--json', ...args], {
      encoding: 'utf8',
      timeout: 15000,
    })
  )
const status = cli('status')
assert.equal(status.running, true)
assert.ok(status.paired.backend_port > 0)
writeFileSync(join(root, 'node-id'), status.node_id)
const port = status.paired.backend_port
let device
// Exercise the paired protocol directly against its loopback backend. The WSS
// proxy in front of this listener normally supplies the canonical Host header.
const connector = new PairedWssConnector(
  {
    load: async () => device,
    save: async (value) => {
      device = value
    },
    async transaction(_nodeId, work) {
      const next = await work(device)
      device = next.device
      return next.result
    },
  },
  async (endpoint) => {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/channel', {
      headers: { Host: new URL(endpoint).host },
      origin: 'app://obsidian.md',
    })
    const transport = new BrowserRecordTransport(ws)
    await once(ws, 'open')
    return transport
  }
)
const invite = cli('pair', 'invite', 'windows-smoke')
const claim = await connector.claim(invite)
cli('pair', 'confirm', claim.installation_id, claim.device_fingerprint)
const target = await connector.target(status.node_id)
const client = new NodeClient(target, new MemoryClientStore(), connector)
let commands
try {
  await client.connect()
  const repo = join(root, 'example repository')
  mkdirSync(repo)
  const git = (...args) => execFileSync('git.exe', args, { cwd: repo, timeout: 10000 })
  git('init', '-b', 'main')
  git('config', 'user.name', 'Windows Smoke')
  git('config', 'user.email', 'smoke@example.invalid')
  writeFileSync(join(repo, 'sample.txt'), 'original text\n')
  git('add', 'sample.txt')
  git('commit', '-m', 'Initial fixture')
  const project = await client.registerProject(repo, 'trusted')
  const [{ workspace_id }] = await client.listWorkspaces(project.project_id)
  const file = await client.readFile(workspace_id, 'sample.txt')
  const content = await client.readContent(workspace_id, file.content_id)
  assert.equal(Buffer.from(content.base64, 'base64').toString(), 'original text\n')
  const { operation_id } = await client.writeFile({
    workspace_id,
    path: file.path,
    expected_content_id: file.content_id,
    text: 'windows smoke needle\n',
  })
  assert.ok(await client.fileMutationResult(operation_id))
  const edited = await client.readFile(workspace_id, file.path)
  assert.notEqual(edited.content_id, file.content_id)
  const search = await client.request('workspace.search', { workspace_id, query: 'smoke needle' })
  assert.ok(search.entries.some((entry) => entry.path === file.path))
  const gitStatus = await client.workspaceStatus(workspace_id)
  assert.ok(gitStatus.entries.some((entry) => entry.path === file.path && entry.worktree === 'M'))

  commands = new RequestChannel(await connector.connect(target))
  commands.start()
  const mutate = (method, params) =>
    commands.request('command.context.v1.' + method, params, randomUUID())
  const parent_chat_id = 'windows-smoke'
  const { context_id } = await mutate('create', { parent_chat_id, project_id: project.project_id })
  const binding = { context_id, parent_chat_id }
  const start = async (input) => {
    const run = await mutate('prepare', {
      ...binding,
      ...input,
      permission_mode: 'ask',
      timeout_ms: 30000,
    })
    assert.equal(run.state, 'pending_approval')
    const ref = { ...binding, run_id: run.run_id }
    await mutate('execute', { ...ref, action_digest: run.approval.action_digest, choice: 'allow' })
    return ref
  }
  const until = async (check) => {
    const deadline = Date.now() + 15000
    do {
      const result = await check()
      if (result) return result
      await delay(100)
    } while (Date.now() < deadline)
    throw new Error('Timed out waiting for command smoke condition')
  }
  const read = (ref) => commands.request('command.context.v1.status', ref)
  const normal = await start({ command: "Write-Output 'hello from PowerShell'" })
  const result = await until(async () => {
    const run = await read(normal)
    return run.state === 'running' ? undefined : run
  })
  assert.equal(result.state, 'exited')
  assert.equal(result.exit_code, 0)
  assert.equal(result.stdout.trim(), 'hello from PowerShell')

  writeFileSync(
    join(repo, 'parent.cjs'),
    [
      "const { spawn } = require('node:child_process')",
      "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })",
      'console.log(child.pid)',
      'setTimeout(() => {}, 60000)',
    ].join('\n')
  )
  const slow = await start({ argv: [process.execPath, 'parent.cjs'] })
  const childPid = await until(async () => Number((await read(slow)).stdout.trim()) || undefined)
  await mutate('cancel', slow)
  assert.equal((await read(slow)).state, 'cancelled')
  await until(() => {
    try {
      process.kill(childPid, 0)
      return false
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
      return true
    }
  })
} finally {
  await commands?.close()
  await client.disconnect()
}
