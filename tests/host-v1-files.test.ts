import { afterEach, expect, it } from 'vitest'
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { resolve, join } from 'node:path'
import { NodeCore } from '@abele/node-core'

let root: string | undefined
let core: NodeCore | undefined

function fixture() {
  root = mkdtempSync(resolve('.scratch/host-files-'))
  const node = (core = new NodeCore(join(root, 'state')))
  const actor = node.authority.authenticate(node.createToken('fixture').token)
  const base = { cwd: root, chat_id: 'chat' }
  return {
    actor,
    node,
    path: join(root, 'target'),
    link: join(root, 'link'),
    call: async (method: string, params: object) =>
      node.request(actor, 'host.v1.' + method, { ...base, ...params }),
  }
}
afterEach(() => {
  core?.close()
  if (root) rmSync(root, { force: true, recursive: true })
})

it('reads and edits a large unregistered file through a symlink with a conditional dry run', async () => {
  const f = fixture()
  writeFileSync(f.path, 'abc\r\n' + 'x'.repeat(100).concat('\r\n').repeat(1200))
  chmodSync(f.path, 0o751)
  symlinkSync(f.path, f.link)
  const params = { path: f.link, op_id: 'edit', old_text: 'abc', new_text: 'new' }
  const dry = (await f.call('edit', { ...params, dry_run: true })) as { version: string }
  expect(dry).toMatchObject({ path: f.path, created: false, diff_truncated: false })
  expect(dry).not.toHaveProperty('change_id')
  expect(readFileSync(f.path, 'utf8').startsWith('abc\r\n')).toBe(true)
  expect(await f.call('edit', { ...params, path: f.path, if_version: dry.version })).toMatchObject({
    path: f.path,
  })
  expect(readFileSync(f.link, 'utf8').startsWith('new\r\n')).toBe(true)
  expect(statSync(f.path).mode & 0o777).toBe(0o751)
  expect(await f.call('read', { path: f.link, cwd: join(f.path, 'vanished') })).toMatchObject({
    path: f.path,
    offset: 1,
    next: expect.any(Number),
  })
})

it('rejects overlapping matches and revoked owners before writing', async () => {
  const f = fixture()
  writeFileSync(f.path, 'aaa')
  await expect(
    f.call('edit', { path: f.path, op_id: 'edit', old_text: 'aa', new_text: 'x' })
  ).rejects.toMatchObject({ code: 'multiple_matches' })
  f.node.revokeToken(f.actor.installation_id)
  await expect(
    f.call('write', { path: f.path, op_id: 'write', text: 'overwritten' })
  ).rejects.toMatchObject({ code: 'unauthorized' })
  expect(readFileSync(f.path, 'utf8')).toBe('aaa')
})

it('pages literal hits without invoking Git and respects ignore files', async () => {
  const f = fixture()
  const cwd = join(f.path, '..')
  const git = join(cwd, '.git')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(git)
  writeFileSync(join(cwd, '.gitignore'), 'ignored.txt\n')
  writeFileSync(join(cwd, 'ignored.txt'), 'needle\n')
  writeFileSync(join(cwd, 'visible.txt'), 'needle\n'.repeat(220))
  const query = { cwd, query: 'needle', glob: '*.txt' }
  const first = (await f.call('search', query)) as { hits: { path: string }[]; next: string }
  expect(first.hits).toHaveLength(200)
  expect(first.hits.every((hit) => hit.path.endsWith('visible.txt'))).toBe(true)
  expect(await f.call('search', { ...query, cursor: first.next })).toMatchObject({
    hits: Array.from({ length: 20 }, (_, i) => expect.objectContaining({ line: 201 + i })),
  })
})

it('requires the live confirmed pairing on both admission and publication', async () => {
  const f = fixture()
  const { installation_id } = f.actor
  const actor = {
    installation_id,
    profile: 'paired-wss-v1',
    device_key: 'fixture-paired-key',
  } as const
  f.node.db
    .prepare('INSERT INTO paired_devices VALUES(?,?,?,?)')
    .run(installation_id, actor.device_key, 'fixture', 'confirmed')
  const params = { chat_id: 'paired', cwd: join(f.path, '..') }
  const result = await f.node.request(actor, 'host.v1.ls', params)
  expect(result).toHaveProperty('entries')
  f.node.db
    .prepare('UPDATE paired_devices SET state=? WHERE installation_id=?')
    .run('revoked', installation_id)
  expect(() => f.node.request(actor, 'host.v1.ls', params)).toThrow('unauthorized')
  expect(() => f.node.checkPublication(actor, 'host.v1.ls', params, result)).toThrow('unauthorized')
})

it('serializes different edits against the same approved version', async () => {
  const f = fixture()
  writeFileSync(f.path, 'old\n')
  const { version } = (await f.call('read', { path: f.path })) as { version: string }
  const changes = await Promise.allSettled([
    f.call('edit', {
      path: f.path,
      op_id: 'one',
      old_text: 'old',
      new_text: 'one',
      if_version: version,
    }),
    f.call('edit', {
      path: f.path,
      op_id: 'two',
      old_text: 'old',
      new_text: 'two',
      if_version: version,
    }),
  ])
  expect(changes.filter((change) => change.status === 'fulfilled')).toHaveLength(1)
  expect(changes.filter((change) => change.status === 'rejected')).toEqual([
    expect.objectContaining({ reason: expect.objectContaining({ code: 'changed' }) }),
  ])
  expect(readFileSync(f.path, 'utf8')).toMatch(/^(one|two)\n$/)
})

it('honors ancestor ignore rules when search starts inside an ignored directory', async () => {
  const f = fixture()
  const cwd = join(f.path, '..')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(join(cwd, '.git'))
  mkdirSync(join(cwd, 'ignored', 'nested'), { recursive: true })
  writeFileSync(join(cwd, '.gitignore'), '/ignored/\n')
  writeFileSync(join(cwd, 'ignored', 'nested', 'text'), 'needle')
  const args = { cwd, query: 'needle', path: 'ignored/nested' }
  expect(await f.call('search', args)).toMatchObject({ hits: [] })
  expect(await f.call('search', { ...args, include_ignored: true })).toMatchObject({
    hits: [expect.objectContaining({ text: 'needle' })],
  })
})

it('rejects directory and search cursors when the same cwd alias moves', async () => {
  const f = fixture()
  const { mkdirSync, unlinkSync } = await import('node:fs')
  const other = f.path + '-other'
  mkdirSync(f.path)
  mkdirSync(other)
  symlinkSync(f.path, f.link)
  for (let n = 0; n < 201; n++) writeFileSync(join(f.path, 'file-' + n), 'needle\n')
  const list = (await f.call('ls', { cwd: f.link })) as { next: string }
  const search = (await f.call('search', {
    cwd: f.link,
    query: 'needle',
    include_ignored: true,
  })) as { next: string }
  expect(list.next).toBeTruthy()
  expect(search.next).toBeTruthy()
  unlinkSync(f.link)
  symlinkSync(other, f.link)
  await expect(f.call('ls', { cwd: f.link, cursor: list.next })).rejects.toMatchObject({
    code: 'invalid_request',
  })
  await expect(
    f.call('search', { cwd: f.link, query: 'needle', include_ignored: true, cursor: search.next })
  ).rejects.toMatchObject({ code: 'invalid_request' })
})

it('resolves parent components after following directory symlinks', async () => {
  const f = fixture()
  const { mkdirSync } = await import('node:fs')
  mkdirSync(join(f.path, 'inner'), { recursive: true })
  symlinkSync(join(f.path, 'inner'), f.link)
  await f.call('write', { op_id: 'native-path', path: f.link + '/../text', text: 'native' })
  expect(readFileSync(join(f.path, 'text'), 'utf8')).toBe('native')
})

it('excludes Git ignore character classes from host search', async () => {
  const f = fixture()
  const cwd = join(f.path, '..')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(join(cwd, '.git'))
  mkdirSync(join(cwd, 'Build'))
  writeFileSync(join(cwd, '.gitignore'), '[Bb]uild/\n')
  writeFileSync(join(cwd, 'Build', 'text'), 'needle')
  expect(await f.call('search', { cwd, query: 'needle' })).toMatchObject({ hits: [] })
})
