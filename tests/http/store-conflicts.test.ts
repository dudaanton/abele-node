import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { NodeCore } from '../../packages/node-core/src/index.js'

let dir: string, repo: string, core: NodeCore, project_id: string
let request: (method: string, p?: object) => any
beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'http-conflicts-')))
  repo = join(dir, 'repo')
  mkdirSync(repo)
  core = new NodeCore(join(dir, 'state'))
  const actor = core.authority.authenticate(core.createToken('test').token)
  const call = (method: string, p: unknown) =>
    core.request(actor, method, p, crypto.randomUUID()) as any
  project_id = (await call('project.register', { path: repo, trust: 'trusted' })).project_id
  request = (method, p = {}) => call(method, { project_id, ...p })
})
afterEach(() => {
  core.close()
  rmSync(dir, { recursive: true, force: true })
})
const at = (path: string) => join(repo, '.abele/requests', path)
const doc = (url: string) => ({
  name: 'One',
  method: 'GET',
  url,
  params: [],
  headers: [],
  scripts: {},
  checks: [],
})

it.each(['dev.json', 'dev.local.json'])(
  'refuses to read or save an environment whose %s cannot be read, and leaves both files',
  (broken) => {
    mkdirSync(at('env'), { recursive: true })
    writeFileSync(at('env/dev.json'), '{"vars":[{"key":"base","value":"shared"},{"key":"pin"}]}')
    writeFileSync(at('env/dev.local.json'), '{"vars":[{"key":"pin","value":"1234"}]}')
    writeFileSync(at('env/' + broken), '{"vars":[{"key":"pin","value":"1234"},]}')
    const files = () => ['dev.json', 'dev.local.json'].map((f) => readFileSync(at('env/' + f)))
    const before = files()
    expect(() => request('http.v1.env.get', { name: 'dev' })).toThrow('http_environment_unreadable')
    expect(() =>
      request('http.v1.env.save', {
        environment: { name: 'dev', vars: [{ key: 'pin', value: '5678' }] },
      })
    ).toThrow('http_environment_unreadable')
    expect(files()).toEqual(before)
    expect(readdirSync(at('env')).sort()).toEqual(['dev.json', 'dev.local.json'])
  }
)

it('refuses to save a request over a change made outside, when the client says what it read', () => {
  const id = 'One.http'
  expect(core.http.capabilities().http_v1.save_revision).toBe(true)
  const created = request('http.v1.request.save', { id, request: doc('https://a.invalid') })
  // A client that knows nothing of revisions gets the answers it always did.
  expect(created).toEqual({ id })
  expect(Object.keys(request('http.v1.request.get', { id })).sort()).toEqual(['id', 'request'])

  const { revision } = request('http.v1.request.get', { id, with_revision: true })
  const outside = 'GET https://outside.invalid\n'
  writeFileSync(at(id), outside)
  const save = (extra: object) =>
    request('http.v1.request.save', { id, request: doc('https://b.invalid'), ...extra })
  expect(() => save({ revision })).toThrow('http_conflict')
  expect(readFileSync(at(id), 'utf8')).toBe(outside)

  const fresh = request('http.v1.request.get', { id, with_revision: true }).revision
  const saved = save({ revision: fresh })
  expect(saved.revision).toBe(request('http.v1.request.get', { id, with_revision: true }).revision)
  // A move checks the file it moves.
  writeFileSync(at(id), outside)
  expect(() => save({ id: 'Two.http', from: id, revision: saved.revision })).toThrow(
    'http_conflict'
  )
  expect(readdirSync(at('.')).filter((name) => name.endsWith('.http'))).toEqual([id])
  // Deleted meanwhile: saving would bring it back.
  rmSync(at(id))
  expect(() => save({ revision: saved.revision })).toThrow('http_conflict')
  save({})
  expect(readFileSync(at(id), 'utf8')).toContain('https://b.invalid')
})

it.each(['dev.json', 'dev.local.json'])(
  'refuses to save an environment over an outside change of its %s',
  (changed) => {
    const environment = { name: 'dev', vars: [{ key: 'pin', value: '1' }] }
    request('http.v1.env.save', { environment })
    expect(request('http.v1.env.get', { name: 'dev' })).toEqual(environment)
    const { revision } = request('http.v1.env.get', { name: 'dev', with_revision: true })
    const outside = '{"vars":[{"key":"pin","value":"2"}]}'
    writeFileSync(at('env/' + changed), outside)
    const mine = { name: 'dev', vars: [{ key: 'pin', value: '3' }] }
    expect(() => request('http.v1.env.save', { environment: mine, revision })).toThrow(
      'http_conflict'
    )
    expect(readFileSync(at('env/' + changed), 'utf8')).toBe(outside)
    const fresh = request('http.v1.env.get', { name: 'dev', with_revision: true }).revision
    const saved = request('http.v1.env.save', { environment: mine, revision: fresh })
    expect(saved.revision).toBe(
      request('http.v1.env.get', { name: 'dev', with_revision: true }).revision
    )
    expect(request('http.v1.env.save', { environment: mine })).not.toHaveProperty('revision')
  }
)
