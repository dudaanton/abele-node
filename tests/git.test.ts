import { afterEach, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { GitRunner } from '../packages/node-core/src/git.js'

mkdirSync('.scratch', { recursive: true })
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function program(body: string) {
  const dir = mkdtempSync(resolve('.scratch/git-runner-'))
  dirs.push(dir)
  const executable = join(dir, 'git fixture')
  writeFileSync(executable, `#!${process.execPath}\n${body}\n`, { mode: 0o700 })
  return { dir, executable }
}
it('records slow reads with their kind, target and execution time', async () => {
  const fixture = program(`setTimeout(() => process.stdout.write('ok'), 1030)`)
  const runner = new GitRunner(5000, 1024, fixture.executable)
  await runner.run(fixture.dir, { kind: 'root' })
  expect(runner.slowReads()).toEqual([
    {
      kind: 'root',
      target: fixture.dir,
      duration_ms: expect.any(Number),
      time: expect.any(String),
    },
  ])
  expect(runner.slowReads()[0]!.duration_ms).toBeGreaterThan(1000)
})
it('bounds oversized UTF-8 log subjects and preserves following records', async () => {
  const fixture = program(String.raw`
    process.stdout.write('a'.repeat(40) + '\0' + '界'.repeat(300000) + '\0\n');
    process.stdout.write('b'.repeat(40) + '\0next\0\n');
  `)
  const bytes = await new GitRunner(5000, 512 * 1024, fixture.executable).run(fixture.dir, {
    kind: 'log',
    offset: 0,
    limit: 2,
  })
  const fields = bytes.toString('utf8').split('\0')
  expect(fields[0]).toBe('a'.repeat(40))
  expect(fields[1]).toContain('[subject truncated]')
  expect(fields[1]).not.toContain('�')
  expect(fields.slice(2)).toEqual(['\n' + 'b'.repeat(40), 'next', '\n'])
  expect(bytes.length).toBeLessThan(17000)
})
it('bounds stdout/stderr and kills timed-out processes before resolving', async () => {
  const noisy = program("process.stdout.write('x'.repeat(100000)); setTimeout(() => {}, 60000)")
  await expect(
    new GitRunner(1000, 1024, noisy.executable).run(noisy.dir, { kind: 'status' })
  ).rejects.toThrow('output_limit')
  const hang = program('setTimeout(() => {}, 60000)')
  await expect(
    new GitRunner(30, 1024, hang.executable).run(hang.dir, { kind: 'status' })
  ).rejects.toThrow('git_timeout')
})
it('gives a checkout its own deadline and lets a stopped one clean up after itself', async () => {
  const slow = program(`
    import fs from 'node:fs'
    if (!process.argv.includes('worktree')) process.exit(1)
    process.on('SIGTERM', () => { fs.rmSync('unfinished'); process.exit(143) })
    fs.writeFileSync('unfinished', '')
    setTimeout(() => { fs.writeFileSync('finished', ''); process.exit(0) }, 5000)`)
  const add = { kind: 'worktree.add', branch: 'topic', path: '/unused' } as const
  const limits = [3000, 1024, slow.executable, 1024] as const
  const runner = new GitRunner(...limits)
  await runner.bounded(4000, () => runner.run(slow.dir, add))
  expect(existsSync(join(slow.dir, 'finished'))).toBe(true)
  rmSync(join(slow.dir, 'finished'))
  await expect(new GitRunner(...limits, 2000).run(slow.dir, add)).rejects.toThrow('git_timeout')
  expect(existsSync(join(slow.dir, 'finished'))).toBe(false)
  expect(existsSync(join(slow.dir, 'unfinished'))).toBe(false)
})
it.each([
  ['stops with it', ''],
  ['ignores the request to stop', "trap '' TERM;"],
])('stops the process that writes a checkout too, one that %s', async (_name, ignore) => {
  // Git itself exits at once; the child it left would go on writing files.
  const { dir, executable } = program('')
  writeFileSync(
    executable,
    `#!/bin/sh\ncase " $* " in *" worktree add "*) ;; *) exit 1;; esac\n(${ignore} : > started; sleep 6; : > late) &\ntrap 'exit 143' TERM\nwait\n`
  )
  const runner = new GitRunner(15000, 1024, executable, 1024, 60000, 500)
  const adding = runner.run(dir, { kind: 'worktree.add', branch: 'topic', path: '/unused' })
  const stopped = expect(adding).rejects.toThrow('git_interrupted')
  while (!existsSync(join(dir, 'started'))) await new Promise((r) => setTimeout(r, 10))
  runner.interruptCheckouts()
  await stopped
  // Whoever waited for the checkout to end continues only when nothing writes there any more.
  expect(existsSync(join(dir, 'late'))).toBe(false)
  await new Promise((r) => setTimeout(r, 6500))
  expect(existsSync(join(dir, 'late'))).toBe(false)
})
it('does not start a checkout when the shutdown came during its last check', async () => {
  const { dir, executable } = program(`
    import fs from 'node:fs'
    if (!process.argv.includes('worktree')) process.exit(1)
    fs.writeFileSync('started', '')`)
  const runner = new GitRunner(15000, 1024, executable)
  await expect(
    runner.run(dir, { kind: 'worktree.add', branch: 'topic', path: '/unused' }, async () => {
      await new Promise((r) => setTimeout(r, 20))
      runner.interruptCheckouts()
    })
  ).rejects.toThrow('git_interrupted')
  expect(existsSync(join(dir, 'started'))).toBe(false)
})
it('pins short submodule diffs and disables lazy fetch in every invocation', async () => {
  const fixture = program(
    'process.stdout.write(JSON.stringify({args:process.argv.slice(2),lazy:process.env.GIT_NO_LAZY_FETCH}))'
  )
  const bytes = await new GitRunner(1000, 4096, fixture.executable).run(fixture.dir, {
    kind: 'root',
  })
  const invoked = JSON.parse(bytes.toString()) as { args: string[]; lazy: string }
  expect(invoked.args).toContain('diff.submodule=short')
  expect(invoked.lazy).toBe('1')
})
it('serializes metadata within a repository but permits parallel independent repositories', async () => {
  const runner = new GitRunner()
  let release!: () => void
  const blocked = new Promise<void>((r) => {
    release = r
  })
  const order: string[] = []
  const first = runner.serialize('repo', async () => {
    order.push('first')
    await blocked
  })
  const second = runner.serialize('repo', async () => {
    order.push('second')
  })
  await runner.serialize('other', async () => {
    order.push('other')
  })
  expect(order).toEqual(['first', 'other'])
  release()
  await Promise.all([first, second])
  expect(order).toEqual(['first', 'other', 'second'])
})
