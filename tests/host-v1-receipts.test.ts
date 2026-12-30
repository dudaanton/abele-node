import { afterEach, expect, it } from 'vitest'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { NodeCore } from '@abele/node-core'

let root: string | undefined
let core: NodeCore | undefined
function fixture() {
  const cwd = (root = mkdtempSync(resolve('.scratch/host-receipts-')))
  const path = join(cwd, 'file')
  const state = join(cwd, 'state')
  const reopen = () => {
    core?.close()
    core = new NodeCore(state)
    return core
  }
  reopen()
  return {
    path,
    reopen,
    call: async (method: string, params: object) => {
      const actor = core!.authority.authenticate(core!.createToken('fixture').token)
      const working = ['read', 'write', 'edit', 'run'].includes(method) ? { cwd } : {}
      return core!.request(actor, 'host.v1.' + method, { chat_id: 'chat', ...working, ...params })
    },
  }
}
afterEach(() => {
  core?.close()
  core = undefined
  if (root) rmSync(root, { force: true, recursive: true })
})

it('joins duplicates, retains a lost reply across restart and refuses changed arguments', async () => {
  const f = fixture()
  writeFileSync(f.path, 'old\n')
  const p = { op_id: 'edit', path: f.path, old_text: 'old', new_text: 'new' }
  const [first, repeated] = await Promise.all([f.call('edit', p), f.call('edit', p)])
  expect(first).toEqual(repeated)
  f.reopen()
  expect(await f.call('result', { op_id: p.op_id })).toEqual({ state: 'done', value: first })
  await expect(f.call('edit', { ...p, new_text: 'other' })).rejects.toMatchObject({
    code: 'conflict',
  })
  expect(readFileSync(f.path, 'utf8')).toBe('new\n')
})

it('pages before images and restores only when bytes and mode still match', async () => {
  const f = fixture()
  const original = 'old\r\n' + ('x'.repeat(100) + '\n').repeat(1200)
  writeFileSync(f.path, original)
  chmodSync(f.path, 0o751)
  const { change_id } = (await f.call('edit', {
    op_id: 'edit',
    path: f.path,
    old_text: 'old',
    new_text: 'new',
  })) as { change_id: string }
  expect(await f.call('preview', { change_id, side: 'before' })).toMatchObject({
    path: f.path,
    can_restore: true,
    next: expect.any(Number),
  })
  chmodSync(f.path, 0o700)
  await expect(f.call('restore', { change_id, op_id: 'blocked' })).rejects.toMatchObject({
    code: 'changed',
  })
  chmodSync(f.path, 0o751)
  expect(await f.call('restore', { change_id, op_id: 'restore' })).toMatchObject({
    path: f.path,
    change_id,
  })
  expect(readFileSync(f.path, 'utf8')).toBe(original)
  expect(statSync(f.path).mode & 0o777).toBe(0o751)
})

it('leaves a spent ID after a crash between file publication and receipt persistence', async () => {
  const f = fixture()
  writeFileSync(f.path, 'old\n')
  core!.db.exec(`
    CREATE TRIGGER crash_host_receipt BEFORE UPDATE ON host_receipts
    WHEN NEW.op = 'crash' BEGIN SELECT RAISE(FAIL, 'interrupted receipt'); END
  `)
  const p = { op_id: 'crash', path: f.path, old_text: 'old', new_text: 'new' }
  await expect(f.call('edit', p)).rejects.toThrow('interrupted receipt')
  expect(readFileSync(f.path, 'utf8')).toBe('new\n')
  f.reopen()
  core!.db.exec('DROP TRIGGER crash_host_receipt')
  const recovered = (await f.call('result', { op_id: p.op_id })) as {
    state: string
    value: { change_id: string }
  }
  expect(recovered).toMatchObject({ state: 'done', value: { path: f.path } })
  expect(
    await f.call('preview', { change_id: recovered.value.change_id, side: 'before' })
  ).toMatchObject({ text: 'old\n' })
  await f.call('restore', { change_id: recovered.value.change_id, op_id: 'recover-old' })
  expect(readFileSync(f.path, 'utf8')).toBe('old\n')
})

it.each([false, true])(
  'recovers a published restore after receipt failure (created=%s)',
  async (created) => {
    const f = fixture()
    if (!created) writeFileSync(f.path, 'old')
    const { change_id } = (await f.call('write', {
      op_id: 'write',
      path: f.path,
      text: 'new',
    })) as { change_id: string }
    core!.db.exec(`CREATE TRIGGER restore_crash BEFORE UPDATE ON host_receipts
    WHEN NEW.op = 'restore-crash' BEGIN SELECT RAISE(FAIL, 'restore receipt interrupted'); END`)
    await expect(f.call('restore', { change_id, op_id: 'restore-crash' })).rejects.toThrow(
      'restore receipt interrupted'
    )
    f.reopen()
    core!.db.exec('DROP TRIGGER restore_crash')
    await expect(f.call('result', { op_id: 'restore-crash' })).resolves.toMatchObject({
      state: 'done',
      value: { path: f.path, change_id, ...(created ? { version: null } : {}) },
    })
  }
)

it('expires receipts and snapshots while retaining spent operation IDs', async () => {
  const f = fixture()
  const p = { op_id: 'creation', path: f.path, text: 'new' }
  const { change_id } = (await f.call('write', p)) as { change_id: string }
  core!.db
    .prepare('UPDATE host_receipts SET terminal=? WHERE op=?')
    .run(Date.now() - 8 * 86400000, p.op_id)
  f.reopen()
  await expect(f.call('result', { op_id: p.op_id })).rejects.toMatchObject({ code: 'expired' })
  await expect(f.call('preview', { change_id, side: 'after' })).rejects.toMatchObject({
    code: 'expired',
  })
  await expect(f.call('write', p)).rejects.toMatchObject({ code: 'expired' })
  await expect(f.call('write', { ...p, text: 'other' })).rejects.toMatchObject({ code: 'conflict' })
})

it.skipIf(process.platform === 'win32')(
  'replays a run from its durable run record without a second success payload',
  async () => {
    const f = fixture()
    const p = { op_id: 'one-run', command: 'printf once' }
    const first = await f.call('run', p)
    expect(first).toMatchObject({ state: 'exited', stdout: 'once' })
    const intent = core!.db.prepare('SELECT receipt FROM host_receipts WHERE op=?').get(p.op_id)
    expect(intent?.receipt).toBeNull()
    f.reopen()
    expect(await f.call('run', p)).toEqual(first)
    expect(await f.call('result', { op_id: p.op_id })).toEqual({ state: 'done', value: first })
    await expect(f.call('run', { ...p, command: 'printf twice' })).rejects.toMatchObject({
      code: 'conflict',
    })
  }
)

it('reconciles an interrupted edit when the original bytes remain in place', async () => {
  const f = fixture()
  writeFileSync(f.path, 'original\n')
  const p = { op_id: 'before-rename', path: f.path, old_text: 'original', new_text: 'replacement' }
  await f.call('edit', p)
  // Recreate the durable state after preparation but before publication.
  core!.db.prepare('UPDATE host_receipts SET receipt=NULL, terminal=NULL WHERE op=?').run(p.op_id)
  writeFileSync(f.path, 'original\n')
  f.reopen()
  expect(await f.call('result', { op_id: p.op_id })).toMatchObject({
    state: 'failed',
    code: 'changed',
    message: 'The original file remains in place',
  })
  await expect(f.call('edit', p)).rejects.toMatchObject({ code: 'changed' })
  expect(readFileSync(f.path, 'utf8')).toBe('original\n')
})

it('preserves an external save after the replacement is prepared', async () => {
  const f = fixture()
  writeFileSync(f.path, 'original\n')
  core!.db.function('fixture_external_save', () => {
    writeFileSync(f.path, 'external\n')
    return 0
  })
  core!.db.exec(`
    CREATE TRIGGER fixture_before_publication AFTER INSERT ON host_prepared_changes
    BEGIN SELECT fixture_external_save(); END
  `)
  const op_id = 'stale-prepared'
  await expect(
    f.call('edit', {
      op_id,
      path: f.path,
      old_text: 'original',
      new_text: 'replacement',
    })
  ).rejects.toMatchObject({ code: 'changed' })
  expect(readFileSync(f.path, 'utf8')).toBe('external\n')
  expect(await f.call('result', { op_id })).toMatchObject({ state: 'failed', code: 'changed' })
})

it('keeps recovery unknown when the file matches neither side of the edit', async () => {
  const f = fixture()
  writeFileSync(f.path, 'original\n')
  const p = { op_id: 'drifted', path: f.path, old_text: 'original', new_text: 'replacement' }
  await f.call('edit', p)
  core!.db.prepare('UPDATE host_receipts SET receipt=NULL, terminal=NULL WHERE op=?').run(p.op_id)
  writeFileSync(f.path, 'external\n')
  f.reopen()
  expect(await f.call('result', { op_id: p.op_id })).toEqual({ state: 'unknown' })
  await expect(f.call('edit', p)).rejects.toMatchObject({ code: 'conflict' })
  expect(readFileSync(f.path, 'utf8')).toBe('external\n')
})
