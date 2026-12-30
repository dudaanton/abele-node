import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { BrowserRecordTransport, RequestChannel } from '@abele/channel-client'
import { MemoryClientStore, NodeClient, PairedWssConnector } from '@abele/node-client'
import { LocalDiscovery, windowsDiscovery } from '@abele/node-client'
import WebSocket from 'ws'

const root = process.argv[2]
const cli = (...args) =>
  JSON.parse(
    execFileSync(process.execPath, [join(root, 'install', 'launch.mjs'), '--json', ...args], {
      encoding: 'utf8',
      timeout: 30000,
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
const failures = []
async function step(name, work) {
  const started = performance.now()
  console.log('START ' + name)
  try {
    await work()
    console.log('PASS ' + name + ' (' + Math.round(performance.now() - started) + ' ms)')
  } catch (error) {
    const paths =
      error.details?.paths ??
      error.details?.fields ??
      error.issues?.map((issue) => issue.path.join('.') || '<root>')
    failures.push(
      name + ': ' + error.message + (paths?.length ? ' (Zod paths: ' + paths.join(', ') + ')' : '')
    )
    console.error('FAIL ' + name + ' (' + Math.round(performance.now() - started) + ' ms)', error)
  }
}
async function rpc(method, call) {
  try {
    return await call()
  } catch (error) {
    const paths =
      error.details?.paths ??
      error.details?.fields ??
      error.issues?.map((issue) => issue.path.join('.') || '<root>')
    throw new Error(
      method +
        ': ' +
        error.message +
        (paths?.length ? ' (Zod paths: ' + paths.join(', ') + ')' : ''),
      { cause: error }
    )
  }
}
await step('local discovery, host files and commands', async () => {
  const discovery = new LocalDiscovery(true, () => runtime)
  const runtime = {
    fs,
    net,
    os,
    path,
    process,
    windows: windowsDiscovery(
      join(root, 'state'),
      join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      execFileSync
    ),
  }
  const { node: found, reason } = discovery.discoverResult()
  assert.equal(found?.nodeId, status.node_id, reason)
  const registration = await discovery.connect(found, 'Windows local smoke', {
    async add(_name, endpoint, token, expectedNodeId) {
      return { endpoint, token, expectedNodeId }
    },
  })
  const local = new NodeClient(
    {
      profile: 'local-token-v1',
      url: registration.endpoint,
      token: registration.token,
      expected_node_id: registration.expectedNodeId,
    },
    new MemoryClientStore()
  )
  try {
    await local.connect()
    assert.equal(local.hostDescription?.os, 'win32')
    const cwd = join(root, 'unregistered folder')
    mkdirSync(cwd)
    const common = { cwd, chat_id: 'host-smoke' }
    await step('host read, edit and search', async () => {
      writeFileSync(join(cwd, 'host.txt'), 'before')
      assert.equal((await local.host.read({ ...common, path: 'host.txt' })).text, 'before')
      await local.host.edit({
        ...common,
        path: 'host.txt',
        op_id: randomUUID(),
        old_text: 'before',
        new_text: 'host needle',
      })
      assert.ok((await local.host.search({ ...common, query: 'host needle' })).hits.length)
    })
    await step('host command', async () => {
      const result = await local.host.run({
        ...common,
        op_id: randomUUID(),
        command: "Write-Output 'host smoke'",
      })
      assert.equal(result.exit_code, 0)
    })
    await step('host live output and tree cancellation', async () => {
      const running = await local.host.run({
        ...common,
        op_id: randomUUID(),
        background: true,
        command:
          "$child = Start-Process powershell.exe -NoNewWindow -ArgumentList '-NoLogo','-NoProfile','-NonInteractive','-OutputFormat','Text','-Command','[Threading.Thread]::Sleep(60000)' -PassThru; Write-Output $child.Id; Write-Output $PID; exit 0",
      })
      const ref = { chat_id: common.chat_id, run_id: running.run_id }
      let childPid, leaderPid
      const deadline = Date.now() + 45000
      while ((!childPid || !leaderPid) && Date.now() < deadline) {
        const current = await local.host.status({ ...ref, wait_ms: 500 })
        assert.equal(current.state, 'running')
        ;[childPid, leaderPid] = current.stdout.trim().split(/\s+/).map(Number)
      }
      assert.ok(childPid > 0, 'Host child PID arrived through live output')
      assert.ok(leaderPid > 0, 'Host leader PID arrived')
      for (;;) {
        try {
          process.kill(leaderPid, 0)
          if (Date.now() >= deadline) throw new Error('Host leader did not exit')
          await delay(100)
        } catch (error) {
          if (error.code === 'ESRCH') break
          throw error
        }
      }
      assert.equal((await local.host.status(ref)).state, 'running')
      await local.host.cancel(ref)
      while (Date.now() < deadline) {
        const current = await local.host.status({ ...ref, wait_ms: 500 })
        if (current.state === 'cancelled') break
      }
      assert.equal((await local.host.status(ref)).state, 'cancelled')
      assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' })
    })
  } finally {
    await local.disconnect()
  }
})
await step('pairing, repository files and commands', async () => {
  let client, target, commands
  await step('pair', async () => {
    const invite = cli('pair', 'invite', 'windows-smoke')
    const claim = await connector.claim(invite)
    cli('pair', 'confirm', claim.installation_id, claim.device_fingerprint)
    target = await connector.target(status.node_id)
    client = new NodeClient(target, new MemoryClientStore(), connector)
    await client.connect()
  })
  if (!client?.connected) return
  try {
    const repo = join(root, 'example repository')
    mkdirSync(repo)
    const git = (...args) => execFileSync('git.exe', args, { cwd: repo, timeout: 10000 })
    git('init', '-b', 'main')
    git('config', 'user.name', 'Windows Smoke')
    git('config', 'user.email', 'smoke@example.invalid')
    writeFileSync(join(repo, 'sample.txt'), 'original text with needle\n')
    git('add', 'sample.txt')
    git('commit', '-m', 'Initial fixture')
    let project, workspace_id, file
    await step('register project (project.register, workspace.list)', async () => {
      project = await rpc('project.register', () => client.registerProject(repo, 'trusted'))
      ;[{ workspace_id }] = await client.listWorkspaces(project.project_id)
    })
    if (workspace_id) {
      await step('status (workspace.status)', async () => {
        await client.workspaceStatus(workspace_id)
      })
      await step('read (workspace.read, workspace.content)', async () => {
        file = await rpc('workspace.read', () => client.readFile(workspace_id, 'sample.txt'))
        const content = await rpc('workspace.content', () =>
          client.readContent(workspace_id, file.content_id)
        )
        assert.equal(
          Buffer.from(content.base64, 'base64').toString(),
          'original text with needle\n'
        )
      })
      if (file)
        await step('write (workspace.write, workspace.status)', async () => {
          const { operation_id } = await client.writeFile({
            workspace_id,
            path: file.path,
            expected_content_id: file.content_id,
            text: 'windows smoke needle\n',
          })
          assert.ok(await client.fileMutationResult(operation_id))
          assert.ok(
            (await client.workspaceStatus(workspace_id)).entries.some(
              (entry) => entry.path === file.path && entry.worktree === 'M'
            )
          )
        })
      await step('search (repository.v1.worktrees, observe, search)', async () => {
        const { entries } = await client.repository.worktrees({ project_id: project.project_id })
        const worktree = entries.find((entry) => entry.kind === 'root')
        assert.ok(worktree)
        const { revision } = await client.repository.observe({ worktree_id: worktree.worktree_id })
        const search = await client.repository.search({
          worktree_id: worktree.worktree_id,
          revision,
          query: 'needle',
        })
        assert.ok(search.entries.some((entry) => entry.path === 'sample.txt'))
      })
    }
    if (!project) return
    await step('command context setup', async () => {
      commands = new RequestChannel(await connector.connect(target))
      commands.start()
      await commands.request('command.context.v1.enable', {})
      const mutate = (method, params) =>
        rpc('command.context.v1.' + method, () =>
          commands.request('command.context.v1.' + method, params, randomUUID())
        )
      const parent_chat_id = 'windows-smoke'
      const { context_id } = await mutate('create', {
        parent_chat_id,
        project_id: project.project_id,
      })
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
        await mutate('execute', {
          ...ref,
          action_digest: run.approval.action_digest,
          choice: 'allow',
        })
        return ref
      }
      const until = async (check) => {
        const deadline = Date.now() + 45000
        do {
          const result = await check()
          if (result) return result
          await delay(100)
        } while (Date.now() < deadline)
        throw new Error('Timed out waiting for command smoke condition')
      }
      const read = (ref) => commands.request('command.context.v1.status', ref)
      await step('command (command.context.v1.prepare, execute, status)', async () => {
        const normal = await start({ command: "Write-Output 'hello from PowerShell'" })
        const result = await until(async () => {
          const run = await read(normal)
          return run.state === 'running' ? undefined : run
        })
        assert.equal(result.state, 'exited')
        assert.equal(result.exit_code, 0)
        assert.equal(result.stdout.trim(), 'hello from PowerShell')
      })
      await step('stop midway (command.context.v1.cancel)', async () => {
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
        const childPid = await until(
          async () => Number((await read(slow)).stdout.trim()) || undefined
        )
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
      })
    })
  } finally {
    await commands?.close()
    await client.disconnect()
  }
})
if (failures.length) throw new Error(failures.join('\n'))
