import { it, expect } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { ProcessSupervisor, systemProcessProbe } from '@abele/provider-claude'
import {
  CodexProcessInventory,
  markerInEnvironment,
  CODEX_PROCESS_MARKER,
} from '../packages/provider-codex/src/processes.js'

it('matches exact markers without returning environment contents', () => {
  const marker = 'a'.repeat(64)
  expect(
    markerInEnvironment(
      Buffer.from(`OTHER=secret\0${CODEX_PROCESS_MARKER}=${marker}\0`),
      marker,
      'linux'
    )
  ).toBe(true)
  expect(markerInEnvironment(`${CODEX_PROCESS_MARKER}=${marker}x`, marker, 'darwin')).toBe(false)
  expect(
    markerInEnvironment(`node ${CODEX_PROCESS_MARKER}=${marker} OTHER=secret`, marker, 'darwin')
  ).toBe(true)
  expect(
    markerInEnvironment(`node -c ${CODEX_PROCESS_MARKER}=\"${marker}\"`, marker, 'darwin')
  ).toBe(false)
})
it('sweeps only this run marker and cleans a reparented detached fixture without touching another run', async () => {
  const directory = mkdtempSync(resolve('.scratch/codex-inventory-')),
    pidfile = join(directory, 'child.pid'),
    otherfile = join(directory, 'other.pid')
  const marker = randomBytes(32).toString('hex'),
    otherMarker = randomBytes(32).toString('hex')
  const launch = (file: string, token: string) =>
    spawn(
      process.execPath,
      [
        '-e',
        `const{spawn}=require('node:child_process');const{writeFileSync}=require('node:fs');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore',env:{PATH:process.env.PATH,${CODEX_PROCESS_MARKER}:process.env.${CODEX_PROCESS_MARKER}}});writeFileSync(${JSON.stringify(file)},String(child.pid));child.unref()`,
      ],
      {
        detached: true,
        stdio: 'ignore',
        env: { PATH: process.env.PATH, [CODEX_PROCESS_MARKER]: token },
      }
    )
  const parent = launch(pidfile, marker),
    otherParent = launch(otherfile, otherMarker),
    evidence: any[] = []
  let owned: any, unrelated: any
  try {
    await Promise.all([
      new Promise((r) => parent.once('close', r)),
      new Promise((r) => otherParent.once('close', r)),
    ])
    owned = systemProcessProbe.identity(Number(readFileSync(pidfile, 'utf8')))
    unrelated = systemProcessProbe.identity(Number(readFileSync(otherfile, 'utf8')))
    expect(owned).toBeDefined()
    expect(unrelated).toBeDefined()
    const inventory = new CodexProcessInventory(marker, (p) => evidence.push(...p))
    await inventory.cleanup()
    expect(systemProcessProbe.identity(owned.pid)).toBeUndefined()
    expect(systemProcessProbe.identity(unrelated.pid)?.fingerprint).toBe(unrelated.fingerprint)
    expect(evidence.some((p) => p.pid === owned.pid)).toBe(true)
  } finally {
    if (owned) await ProcessSupervisor.cleanup([owned], 100)
    if (unrelated) await ProcessSupervisor.cleanup([unrelated], 100)
    rmSync(directory, { recursive: true, force: true })
  }
})
it('refreshes a sampled descendant group only for the same birth identity, and forgets a reused PID', () => {
  let actual: any = { pid: 99, group: 99, fingerprint: 'original' }
  const saved: any[] = []
  const inventory = new CodexProcessInventory(
    'b'.repeat(64),
    (p) => saved.push(p),
    { identity: () => actual, groupMembers: () => [] },
    () => []
  )
  inventory.add([{ ...actual, group: 80 }])
  inventory.refresh()
  expect(saved.at(-1)[0].group).toBe(99)
  actual = { ...actual, fingerprint: 'reused' }
  // Somebody else has the PID: ours is gone, and nothing of theirs is recorded as ours.
  inventory.refresh()
  expect(saved.at(-1)).toEqual([])
})
it('ends the group of a tool whose leader is gone and whose member keeps no marker', async () => {
  // The member was born between two samples and dropped its environment: only its group tells.
  const leader = spawn(
    '/bin/sh',
    ['-c', 'env -i /bin/sleep 120 >/dev/null 2>&1 & read line; echo $!'],
    { detached: true, stdio: ['pipe', 'pipe', 'ignore'] }
  )
  let member = 0
  leader.stdout.on('data', (data) => (member = Number(data)))
  const closed = new Promise((r) => leader.once('close', r))
  const saved: any[][] = []
  try {
    const inventory = new CodexProcessInventory('c'.repeat(64), (p) => saved.push(p))
    inventory.add([systemProcessProbe.identity(leader.pid!)!])
    leader.stdin.end('\n')
    await closed
    expect(systemProcessProbe.identity(member)?.group).toBe(leader.pid)
    inventory.refresh()
    expect(saved.at(-1)!.map((p) => p.pid)).toEqual([leader.pid])
    await inventory.cleanup()
    expect(systemProcessProbe.identity(member)).toBeUndefined()
    // Nothing of the group is left, so neither is its leader.
    inventory.refresh()
    expect(saved.at(-1)).toEqual([])
  } finally {
    if (member && systemProcessProbe.identity(member)) process.kill(member, 'SIGKILL')
  }
})
