import { afterEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { NodeCore } from '../packages/node-core/src/index.js'
const dirs: string[] = [],
  cores: NodeCore[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const c of cores.splice(0)) {
    await c.resources.stop()
    c.close()
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
async function plainFolder() {
  mkdirSync('.scratch', { recursive: true })
  const dir = mkdtempSync(resolve('.scratch/node-path-search-'))
  dirs.push(dir)
  const folder = join(dir, 'folder')
  mkdirSync(folder)
  const core = new NodeCore(join(dir, 'state'))
  cores.push(core)
  const client = (name: string) => {
    const actor = core.authority.authenticate(core.createToken(name).token)
    let op = 0
    return async (method: string, params: unknown) =>
      (await core.request(actor, method, params, name + '-' + ++op)) as any
  }
  const request = client('fixture')
  const project = await request('project.register', { path: folder, trust: 'untrusted' })
  const workspace_id = (await request('workspace.list', { project_id: project.project_id }))[0]
    .workspace_id
  return { folder, core, client, request, workspace_id }
}
it('pages past the cursor limit without ending the search of another device', async () => {
  const s = await plainFolder()
  writeFileSync(join(s.folder, 'one'), 'needle\n'.repeat(40))
  const params = { workspace_id: s.workspace_id, query: 'needle', limit: 1 }
  const other = s.client('other')
  const waiting = await other('workspace.search', params)
  let cursor: string | undefined,
    lines: number[] = []
  do {
    const page = await s.request('workspace.search', { ...params, cursor })
    lines.push(...page.entries.map((e: any) => e.line))
    cursor = page.cursor ?? undefined
  } while (cursor)
  expect(lines).toEqual(Array.from({ length: 40 }, (_, i) => i + 1))
  expect(
    (await other('workspace.search', { ...params, cursor: waiting.cursor })).entries
  ).toHaveLength(1)
  // Separate searches make room for each other as well.
  for (let i = 0; i < 33; i++)
    expect(
      (await s.request('workspace.search', { ...params, path_glob: '*'.repeat(i + 1) })).cursor
    ).not.toBeNull()
})
it('leaves nothing in the database and still opens a match by its content ID', async () => {
  const s = await plainFolder()
  writeFileSync(join(s.folder, 'text'), 'needle\n')
  writeFileSync(join(s.folder, 'other'), 'nothing\n')
  writeFileSync(join(s.folder, 'binary'), Buffer.concat([Buffer.from('needle'), Buffer.alloc(9)]))
  writeFileSync(join(s.folder, 'large'), 'needle\n'.repeat(200000))
  const stored = () =>
    (s.core.db.prepare('SELECT count(*) AS n FROM workspace_contents').get() as { n: number }).n
  const before = stored()
  const page = await s.request('workspace.search', {
    workspace_id: s.workspace_id,
    query: 'needle',
  })
  expect(page.entries.map((e: any) => e.path)).toEqual(['text'])
  expect(page.omissions).toEqual(['binary or large file omitted'])
  expect(stored()).toBe(before)
  const content = await s.request('workspace.content', {
    workspace_id: s.workspace_id,
    content_id: page.entries[0].content_id,
  })
  expect(Buffer.from(content.base64, 'base64').toString()).toBe('needle\n')
})
it('serves other requests while it walks a large folder', async () => {
  const s = await plainFolder()
  mkdirSync(join(s.folder, 'nested'))
  for (let i = 0; i < 100; i++) writeFileSync(join(s.folder, i % 2 ? 'nested' : '', 'n' + i), '')
  const files = s.core.resources.files as any,
    entry = files.entry.bind(files)
  let streak = 0,
    longest = 0
  vi.spyOn(files, 'entry').mockImplementation((...args) => {
    longest = Math.max(longest, ++streak)
    const until = performance.now() + 3
    while (performance.now() < until);
    return entry(...args)
  })
  const beat = setInterval(() => (streak = 0), 0)
  try {
    const page = await s.request('workspace.search', {
      workspace_id: s.workspace_id,
      query: 'n',
      mode: 'filename',
    })
    expect(page.entries).toHaveLength(100)
  } finally {
    clearInterval(beat)
  }
  // Nothing runs in between while one small batch is read, and only then.
  expect(longest).toBeLessThan(40)
})
it('searches plain folders with bounded shared syntax, paging, content IDs and no link/metadata traversal', async () => {
  mkdirSync('.scratch', { recursive: true })
  const dir = mkdtempSync(resolve('.scratch/node-path-search-'))
  dirs.push(dir)
  const folder = join(dir, 'folder')
  mkdirSync(folder)
  mkdirSync(join(folder, 'nested'))
  mkdirSync(join(folder, '.git'))
  writeFileSync(join(folder, '.git', 'secret'), 'needle metadata')
  writeFileSync(join(folder, 'one'), 'Needle first\nneedle second\n')
  writeFileSync(join(folder, 'nested', 'two'), 'needle third\n')
  const outside = join(dir, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'secret'), 'needle outside')
  symlinkSync(outside, join(folder, 'link'))
  // Remove metadata marker before registration; it remains excluded when added later.
  rmSync(join(folder, '.git'), { recursive: true })
  const core = new NodeCore(join(dir, 'state'))
  cores.push(core)
  const actor = core.authority.authenticate(core.createToken('fixture').token)
  let op = 0
  const request = async (method: string, params: unknown) =>
    (await core.request(actor, method, params, 'fixture-' + ++op)) as any
  const project = await request('project.register', { path: folder, trust: 'untrusted' })
  const workspace_id = (await request('workspace.list', { project_id: project.project_id }))[0]
    .workspace_id
  mkdirSync(join(folder, '.git'))
  writeFileSync(join(folder, '.git', 'secret'), 'needle metadata')
  const params = { workspace_id, query: 'needle', limit: 1 }
  const first = await request('workspace.search', params)
  expect(first.entries).toHaveLength(1)
  expect(first.cursor).not.toBeNull()
  expect(first.entries[0].content_id).toMatch(/^[a-f0-9]{64}$/)
  const rows = [...first.entries]
  let cursor = first.cursor
  while (cursor) {
    const page = await request('workspace.search', { ...params, cursor })
    rows.push(...page.entries)
    cursor = page.cursor
  }
  expect(rows.map((e: any) => e.path).sort()).toEqual(['nested/two', 'one', 'one'])
  const other = core.authority.authenticate(core.createToken('other').token)
  await expect(
    core.request(other, 'workspace.search', { ...params, cursor: first.cursor })
  ).rejects.toThrow('stale_cursor')
  expect(
    (await request('workspace.search', { workspace_id, query: 'two', mode: 'filename' })).entries[0]
  ).toMatchObject({ path: 'nested/two', line: 0, content_id: null })
  expect(
    (
      await request('workspace.search', {
        workspace_id,
        query: '^needle',
        mode: 'regex',
        case_sensitive: true,
        path_glob: 'nested/**',
      })
    ).entries
  ).toHaveLength(1)
})
