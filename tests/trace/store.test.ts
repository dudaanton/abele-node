import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { TraceStore, TRACE_INLINE_BYTES } from '../../packages/node-core/src/trace/store.js'

const dirs: string[] = []
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), 'trace-store-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const started = new Date('2026-01-02T03:04:05.000Z')

describe('a run on disk', () => {
  it('drains accepted asynchronous values and steps before closing a run', async () => {
    const root = scratch(),
      store = new TraceStore(root)
    const writer = store.create({ session: 'async', points: [] })
    const text = JSON.stringify({ data: 'x'.repeat(200000) })
    const record = writer.recordAsync(async () => {
      const value = await writer.valueAsync('value', text)
      return writer.appendAsync({ kind: 'probe', at: 1, label: 'async', values: [value] })
    })
    await writer.closeAsync('done', 5)
    await record
    const result = store.read(writer.id)
    expect(result.run).toMatchObject({ state: 'done', steps: 1 })
    expect(store.text(writer.id, result.steps[0]!.values[0]!)).toBe(text)
  })
  it('serves a large timeline page without blocking the event loop and reuses its index', async () => {
    const root = scratch(),
      store = new TraceStore(root)
    const writer = store.create({ session: 'large', points: [] })
    const lines =
      Array.from({ length: 30000 }, (_, i) =>
        JSON.stringify({
          id: `t${i}`,
          ts: started.toISOString(),
          kind: 'probe',
          at: i,
          label: `step ${i}`,
          values: [],
        })
      ).join('\n') + '\n'
    appendFileSync(join(root, writer.id, 'timeline.jsonl'), lines)
    let ticks = 0
    const timer = setInterval(() => ticks++, 5)
    try {
      const first = await store.page(writer.id, 0, 10)
      expect(first.steps).toHaveLength(10)
      expect(ticks).toBeGreaterThan(0)
      const before = performance.now()
      const next = await store.page(writer.id, 20000, 10)
      expect(next.steps[0]?.label).toBe('step 20000')
      expect(performance.now() - before).toBeLessThan(750)
    } finally {
      clearInterval(timer)
      await store.close()
    }
  })
  it('names new runs in local time and preserves the ISO instant', () => {
    const date = new Date('2026-01-02T23:04:05Z')
    date.getFullYear = () => 2026
    date.getMonth = () => 0
    date.getDate = () => 3
    date.getHours = () => 2
    date.getMinutes = () => 4
    date.getSeconds = () => 5
    const store = new TraceStore(scratch())
    const run = store.create({ session: 's', started: date, points: [] })
    expect(run.id).toMatch(/^20260103-020405-/)
    expect(store.read(run.id).run).toMatchObject({
      name: '2026-01-03 02:04:05',
      started_at: '2026-01-02T23:04:05.000Z',
    })
  })

  it('keeps its steps in order and its values whole, small ones in the step', () => {
    const root = scratch()
    const store = new TraceStore(root)
    const run = store.create({ session: 'debug-1', name: 'Sample run', started, points: [] })
    const small = run.value('id', '"C-100"')
    const big = run.value('xml', `<doc>${'x'.repeat(100_000)}</doc>`)
    run.append({ kind: 'probe', label: 'parse', at: 12, values: [small, big] })
    run.append({ kind: 'error', label: 'SampleError', at: 30, values: [] })
    run.close('done', 45)

    const read = store.read(run.id)
    expect(read.run).toMatchObject({
      id: run.id,
      name: 'Sample run',
      state: 'done',
      length_ms: 45,
      steps: 2,
    })
    expect(read.steps.map((s) => [s.id, s.kind])).toEqual([
      ['t0001', 'probe'],
      ['t0002', 'error'],
    ])
    expect(small.inline).toBe('"C-100"')
    expect(big.inline).toBeUndefined()
    expect(big.format).toBe('xml')
    expect(store.text(run.id, read.steps[0]!.values[1]!)).toBe(`<doc>${'x'.repeat(100_000)}</doc>`)
  })

  it('stores one file for the same content taken twice, named by its hash, packed when large', () => {
    const root = scratch()
    const store = new TraceStore(root)
    const run = store.create({ session: 'debug-1', started, points: [] })
    const text = JSON.stringify({ rows: Array.from({ length: 20_000 }, (_, i) => i) })
    const a = run.value('rows', text)
    const b = run.value('again', text)
    expect(a.sha256).toBe(createHash('sha256').update(text).digest('hex'))
    expect(b.sha256).toBe(a.sha256)
    expect(readdirSync(join(root, run.id, 'blobs'))).toEqual([`${a.sha256}.gz`])
    expect(a.bytes).toBe(Buffer.byteLength(text))
    expect(TRACE_INLINE_BYTES).toBeLessThan(text.length)
  })

  it('reads a timeline whose last line was cut by a crash', () => {
    const root = scratch()
    const store = new TraceStore(root)
    const run = store.create({ session: 'debug-1', started, points: [] })
    run.append({ kind: 'probe', label: 'one', at: 1, values: [] })
    appendFileSync(join(root, run.id, 'timeline.jsonl'), '{"id":"t0002","kin')
    expect(store.read(run.id).steps).toHaveLength(1)
    expect(store.list()[0]).toMatchObject({ id: run.id, state: 'recording' })
  })

  it.each([1, 3000])('reads a run whose node was killed as cut, with %i steps', async (steps) => {
    const root = scratch(),
      left = scratch()
    const run = new TraceStore(root).create({ session: 'debug-1', started, points: [] })
    for (let i = 0; i < steps; i++) run.append({ kind: 'probe', label: 'one', at: 1, values: [] })
    // What is on disk at that moment is all the next node has: nobody writes the copy.
    cpSync(root, left, { recursive: true })
    for (const [folder, state] of [
      [root, 'recording'],
      [left, 'cut'],
    ] as const) {
      const store = new TraceStore(folder)
      expect(store.large(run.id)).toBe(steps > 1)
      expect(store.list()).toMatchObject([{ id: run.id, state, steps }])
      expect(store.read(run.id).run.state).toBe(state)
      // A large timeline is read by a worker, which writes no run itself.
      expect(await store.readOperation('list', {})).toMatchObject([{ id: run.id, state, steps }])
      expect((await store.page(run.id, 0, 1)).run.state).toBe(state)
      await store.close()
    }
    run.close('done', 1)
  })

  it('lists the newest run first, renames and deletes a run with its files', () => {
    const root = scratch()
    const store = new TraceStore(root)
    const first = store.create({ session: 's', started, points: [] })
    first.close('done', 1)
    const second = store.create({
      session: 's',
      started: new Date(started.getTime() + 1000),
      points: [],
    })
    second.close('cut', 2)
    expect(store.list().map((r) => r.id)).toEqual([second.id, first.id])
    store.rename(first.id, 'Named')
    expect(store.read(first.id).run.name).toBe('Named')
    store.delete(first.id)
    expect(existsSync(join(root, first.id))).toBe(false)
    expect(store.list().map((r) => r.id)).toEqual([second.id])
  })

  it('keeps the name given to a run while it records or is being closed', async () => {
    const store = new TraceStore(scratch())
    const run = store.create({ session: 's', started, points: [] })
    run.append({ kind: 'probe', label: 'one', at: 1, values: [] })
    store.rename(run.id, 'Early')
    run.updatePoints([{ breakpoint_id: 'b', file: 'a.ts', line: 1, take: ['v'] }])
    expect(store.read(run.id).run).toMatchObject({ name: 'Early', state: 'recording' })
    const closing = run.closeAsync('done', 5)
    // Between the writes of closing, whenever that is.
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setImmediate(resolve))
      store.rename(run.id, `Late ${i}`)
    }
    await closing
    expect(store.read(run.id).run).toMatchObject({ name: 'Late 4', state: 'done', steps: 1 })
    store.rename(run.id, 'After')
    expect(store.read(run.id).run).toMatchObject({ name: 'After', state: 'done', steps: 1 })
  })

  it('refuses names that would leave its folder', () => {
    const store = new TraceStore(scratch())
    expect(() => store.read('../etc')).toThrow(/trace_run_not_found/)
    expect(() =>
      store.text('x', { name: 'n', format: 'text', bytes: 1, sha256: '../../a' })
    ).toThrow()
  })

  it('keeps marks beside the run', () => {
    const root = scratch()
    const store = new TraceStore(root)
    const run = store.create({ session: 's', started, points: [] })
    run.append({ kind: 'probe', label: 'one', at: 1, values: [] })
    store.mark(run.id, { step: 't0001', name: 'v', path: '$.a', comment: 'look here' })
    expect(store.marks(run.id)).toEqual([
      expect.objectContaining({ step: 't0001', name: 'v', path: '$.a', comment: 'look here' }),
    ])
    expect(readFileSync(join(root, run.id, 'marks.jsonl'), 'utf8')).toContain('look here')
  })
})
