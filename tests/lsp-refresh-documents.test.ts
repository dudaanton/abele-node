import { afterEach, expect, it } from 'vitest'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ChannelError } from '@abele/channel-protocol'
import { LspService } from '../packages/node-core/src/lsp/service.js'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
})
function setup(files: string[]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'lsp-documents-')))
  for (const file of files) writeFileSync(join(root, file), 'disk')
  const service = new LspService(root, {
    trusted: () => true,
    // As the node's file boundary answers: a missing file is `not_found`.
    check: (base, path) => {
      try {
        return realpathSync(join(base, path))
      } catch {
        throw new ChannelError('not_found')
      }
    },
    command: (language) =>
      language === 'typescript'
        ? {
            command: process.execPath,
            args: [resolve('tests/fixtures/fake-lsp.mjs'), language, join(root, 'frames')],
          }
        : null,
  })
  cleanup.push(async () => {
    await service.stop()
    rmSync(root, { recursive: true, force: true })
  })
  const open = (path: string, owner: string | null, text?: string, version?: number) =>
    service.open(root, path, text, version, undefined, owner)
  const slot = () => [...(service as any).slots.values()][0] as any
  /** What the language server is told from now on. */
  const sent = () => {
    const messages: { method: string; params: any }[] = []
    const connection = slot().connection
    const notify = connection.notify.bind(connection)
    connection.notify = (method: string, params: any) => {
      messages.push({ method, params })
      return notify(method, params)
    }
    return messages
  }
  return { root, service, open, slot, sent }
}
const diagnosed = (s: ReturnType<typeof setup>, path: string) =>
  expect
    .poll(async () => (await s.service.query(s.root, path, 'diagnostics')).diagnostics?.length)
    .toBeGreaterThan(0)

it('makes room for an opened file by closing the oldest one no client has open', async () => {
  const files = Array.from({ length: 66 }, (_, i) => `f${i}.ts`)
  const s = setup(files)
  await s.open('f0.ts', 'client')
  for (const path of files.slice(1, 64)) await s.open(path, null)
  // Touched again by a turn: no longer the oldest.
  await s.open('f1.ts', null)
  const sent = s.sent()
  expect(await s.open('f64.ts', 'client')).toEqual({ servers: ['typescript'] })
  expect(sent.map((m) => m.method)).toEqual(['textDocument/didClose', 'textDocument/didOpen'])
  expect(sent[0]!.params.textDocument.uri).toMatch(/\/f2\.ts$/)
  expect(s.slot().docs.size).toBe(64)
  for (const path of ['f0.ts', 'f1.ts', 'f64.ts']) expect(s.slot().docs.has(path)).toBe(true)
  // Background analysis makes room the same way and never closes what a client has open.
  await s.open('f65.ts', null)
  expect(s.slot().docs.size).toBe(64)
  expect(s.slot().docs.has('f0.ts')).toBe(true)
})

it('closes a deleted file on refresh and still refreshes the others', async () => {
  const s = setup(['a.ts', 'b.ts'])
  await s.open('a.ts', 'client')
  await s.open('b.ts', 'client')
  await diagnosed(s, 'a.ts')
  const sent = s.sent()
  rmSync(join(s.root, 'a.ts'))
  writeFileSync(join(s.root, 'b.ts'), 'changed')
  await s.service.refresh(s.root)
  expect(sent.map((m) => [m.method, m.params.textDocument.uri.split('/').at(-1)])).toEqual([
    ['textDocument/didClose', 'a.ts'],
    ['textDocument/didChange', 'b.ts'],
  ])
  expect(sent[1]!.params.contentChanges).toEqual([{ text: 'changed' }])
  expect((s.service as any).diagnostics.has(s.root + '\0a.ts')).toBe(false)
  // Back on disk, the client's file opens again.
  writeFileSync(join(s.root, 'a.ts'), 'again')
  await s.open('a.ts', 'client')
  expect(sent.at(-1)!.method).toBe('textDocument/didOpen')
})

it('keeps unsaved text and the version its client counts through an agent turn', async () => {
  const s = setup(['a.ts'])
  await s.open('a.ts', 'client', 'unsaved', 5)
  const sent = s.sent()
  await s.service.refresh(s.root)
  // The turn also opens the files it edited, and those git reports.
  await s.open('a.ts', null)
  // Analysed again, as other files may have changed; only never from the disk.
  expect(sent.map((m) => m.params.contentChanges[0].text)).toEqual(['unsaved', 'unsaved'])
  await s.open('a.ts', 'client', 'typed on', 6)
  await expect(s.open('a.ts', 'client', 'late', 6)).rejects.toThrow('stale_revision')
  await s.open('a.ts', 'other device', 'elsewhere', 1)
  expect(sent.slice(2).map((m) => m.params.contentChanges[0].text)).toEqual([
    'typed on',
    'elsewhere',
  ])
  const versions = sent.map((m) => m.params.textDocument.version)
  expect(versions).toEqual([...new Set(versions)].sort((x, y) => x - y))
  // Once nobody holds that text, the file on disk speaks again.
  s.service.closeDocument(s.root, 'a.ts', 'client')
  s.service.closeDocument(s.root, 'a.ts', 'other device')
  await s.open('a.ts', null)
  expect(sent.at(-1)!.params.textDocument.text).toBe('disk')
})

const texts = (sent: { method: string; params: any }[]) =>
  sent.map((m) => m.params.contentChanges?.[0].text ?? m.params.textDocument.text)

it('analyses what a turn wrote when the client had sent the text that was on disk', async () => {
  const s = setup(['a.ts'])
  await s.open('a.ts', 'client', 'disk', 1)
  const sent = s.sent()
  writeFileSync(join(s.root, 'a.ts'), 'agent')
  await s.service.refresh(s.root)
  expect(texts(sent)).toEqual(['agent'])
  // The client still counts its own versions.
  await expect(s.open('a.ts', 'client', 'late', 1)).rejects.toThrow('stale_revision')
})
it('lets the disk speak again once typed text is saved', async () => {
  const s = setup(['a.ts', 'b.ts', 'c.ts'])
  for (const path of ['a.ts', 'b.ts', 'c.ts']) await s.open(path, 'client', 'typed', 1)
  const sent = s.sent()
  const write = (text: string) => {
    for (const path of ['a.ts', 'b.ts', 'c.ts']) writeFileSync(join(s.root, path), text)
  }
  write('typed')
  // Saved through the node, sent again by the client, or seen by a turn that left it alone.
  s.service.saved(s.root, 'a.ts')
  await s.open('b.ts', 'client', 'typed', 2)
  await s.open('c.ts', null)
  sent.length = 0
  write('agent')
  await s.service.refresh(s.root)
  expect(texts(sent)).toEqual(['agent', 'agent', 'agent'])
})
it('keeps text typed on after a save', async () => {
  const s = setup(['a.ts'])
  await s.open('a.ts', 'client', 'typed on', 2)
  const sent = s.sent()
  writeFileSync(join(s.root, 'a.ts'), 'typed')
  s.service.saved(s.root, 'a.ts')
  await s.service.refresh(s.root)
  expect(texts(sent)).toEqual(['typed on'])
})
it.each(['close', 'disconnect'])(
  'drops the unsaved text of a client on %s while another has the file open',
  async (how) => {
    const s = setup(['a.ts'])
    const leave = (owner: string) =>
      how === 'close'
        ? s.service.closeDocument(s.root, 'a.ts', owner)
        : s.service.releaseOwner(owner)
    await s.open('a.ts', 'viewer', 'disk', 1)
    await s.open('a.ts', 'first', 'first', 1)
    await s.open('a.ts', 'second', 'second', 1)
    await s.open('a.ts', 'third', 'third', 1)
    const sent = s.sent()
    // Not the text on show: nothing to tell the server.
    leave('second')
    expect(sent).toEqual([])
    leave('third')
    expect(texts(sent)).toEqual(['first'])
    await s.service.refresh(s.root)
    expect(texts(sent)).toEqual(['first', 'first'])
    leave('first')
    expect(texts(sent)).toEqual(['first', 'first', 'disk'])
    const versions = sent.map((m) => m.params.textDocument.version)
    expect(versions).toEqual([...new Set(versions)].sort((x, y) => x - y))
    writeFileSync(join(s.root, 'a.ts'), 'agent')
    await s.service.refresh(s.root)
    expect(texts(sent).at(-1)).toBe('agent')
    leave('viewer')
    expect(sent.at(-1)!.method).toBe('textDocument/didClose')
  }
)
it('survives a disconnect after the folder is gone', async () => {
  const s = setup(['a.ts'])
  await s.open('a.ts', 'viewer')
  await s.open('a.ts', 'typist', 'typed', 1)
  // The language server runs on and may still write its log into the folder being removed.
  rmSync(s.root, { recursive: true, maxRetries: 20, retryDelay: 50 })
  expect(existsSync(s.root)).toBe(false)
  s.service.releaseOwner('typist')
  expect(s.slot().docs.get('a.ts').owners.size).toBe(1)
})

it.each(['deleted', 'renamed'])(
  'releases the document of a %s file when its tab closes',
  async (how) => {
    const s = setup(['a.ts', 'b.ts'])
    await s.open('a.ts', 'client')
    await s.open('a.ts', 'other')
    await s.open('b.ts', 'client')
    const sent = s.sent()
    if (how === 'deleted') rmSync(join(s.root, 'a.ts'))
    else renameSync(join(s.root, 'a.ts'), join(s.root, 'c.ts'))
    expect(s.service.closeDocument(s.root, 'a.ts', 'client')).toEqual({ closed: true })
    expect(sent).toEqual([])
    expect(s.service.closeDocument(s.root, 'a.ts', 'other')).toEqual({ closed: true })
    expect(sent.map((m) => [m.method, m.params.textDocument.uri.split('/').at(-1)])).toEqual([
      ['textDocument/didClose', 'a.ts'],
    ])
    expect([...s.slot().docs.keys()]).toEqual(['b.ts'])
    // Closed already, by a refresh or by the disconnect: there is nothing left to fail.
    expect(s.service.closeDocument(s.root, 'a.ts', 'client')).toEqual({ closed: true })
  }
)
