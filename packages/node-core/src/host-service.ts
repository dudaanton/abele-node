import { HostReceipts } from './host-receipts.js'
import { HostRuns } from './host-runs.js'
import { HostSearch } from './host-search.js'
import { randomUUID } from 'node:crypto'
import { ChannelError, type AuthorityContext } from '@abele/channel-protocol'
import { HostMethodSchemas } from '@abele/node-protocol'
import type { NodeCore } from './index.js'
import { canonical, digest } from './canonical.js'
import {
  HostFileMutations,
  hostExistingPath,
  hostFileError,
  hostList,
  hostRead,
  jsonBytes,
} from './host-files.js'

const CURSOR_TTL = 5 * 60 * 1000
type Listing = Awaited<ReturnType<typeof hostList>>
type ListCursor = { key: string; listing: Listing; offset: number; expires: number }

export class HostService {
  private search = new HostSearch()
  private files = new HostFileMutations()
  private cursors = new Map<string, ListCursor>()

  readonly runs: HostRuns
  private receipts: HostReceipts

  constructor(private core: NodeCore) {
    this.runs = new HostRuns(core)
    this.receipts = new HostReceipts(core.db)
  }

  checkOwner(actor: AuthorityContext) {
    if (actor.profile !== 'local-token-v1' && actor.profile !== 'paired-wss-v1')
      throw new ChannelError('unauthorized')
    this.core.authority.check(actor, 'host')
  }

  private async list(raw: unknown) {
    const { cursor, ...args } = HostMethodSchemas['host.v1.ls'].parse(raw)
    const resolved = hostExistingPath(args.cwd, args.path)
    const key = digest(canonical({ args, resolved }))
    const now = Date.now()
    for (const [id, entry] of this.cursors) {
      if (entry.expires <= now) this.cursors.delete(id)
    }
    const saved = cursor ? this.cursors.get(cursor) : undefined
    if (cursor && !saved) throw new ChannelError('expired', 'Directory cursor expired')
    if (saved && saved.key !== key)
      throw new ChannelError('invalid_request', 'Cursor belongs to a different directory request')
    const { entries, ...base } = saved?.listing ?? (await hostList(resolved))
    const page: Listing['entries'] = []
    let offset = saved?.offset ?? 0
    let bytes = jsonBytes({ ...base, entries: [], next: '0'.repeat(36) })
    while (offset < entries.length && page.length < 200) {
      const row = entries[offset]!
      bytes += jsonBytes(row) + 1
      if (bytes > 64 * 1024) {
        if (!page.length) throw new ChannelError('too_large', 'Directory entry exceeds a page')
        break
      }
      page.push(row)
      offset++
    }
    if (offset >= entries.length) return { ...base, entries: page }
    const next = randomUUID()
    if (this.cursors.size >= 256) this.cursors.delete(this.cursors.keys().next().value!)
    this.cursors.set(next, {
      key,
      listing: { ...base, entries },
      offset,
      expires: now + CURSOR_TTL,
    })
    return { ...base, entries: page, next }
  }

  async request(actor: AuthorityContext, method: string, raw: unknown, signal?: AbortSignal) {
    const check = () => this.checkOwner(actor)
    check()
    if (!this.runs.shell.description)
      throw new ChannelError('unsupported_method', 'Update the node')
    let result: unknown
    let params: Record<string, unknown> | undefined
    try {
      if (!Object.hasOwn(HostMethodSchemas, method)) throw new ChannelError('unsupported_method')
      const parsed = HostMethodSchemas[method as keyof typeof HostMethodSchemas].safeParse(raw)
      if (!parsed.success) throw new ChannelError('invalid_request')
      params = parsed.data
      this.receipts.purge()
      switch (method) {
        case 'host.v1.ls':
          result = await this.list(raw)
          break
        case 'host.v1.read': {
          const input = HostMethodSchemas[method].parse(raw)
          result = await hostRead(input)
          break
        }
        case 'host.v1.search': {
          const input = HostMethodSchemas[method].parse(raw)
          result = await this.search.search(input, check)
          break
        }
        case 'host.v1.edit':
        case 'host.v1.write': {
          const input = HostMethodSchemas[method].parse(raw)
          const p = input
          if (p.dry_run) result = await this.files.edit(p, check)
          else
            result = await this.receipts.perform(method, p, async () => {
              const change = await this.files.edit(p, check, (change, snapshot) =>
                this.receipts.saveSnapshot(p, change, snapshot)
              )
              if (!('change_id' in change) || !change.change_id)
                throw new Error('Missing change ID')
              return change as import('@abele/node-protocol').HostChange
            })
          break
        }
        case 'host.v1.run': {
          const input = HostMethodSchemas[method].parse(raw)
          const p = input
          result = await this.receipts.perform(
            method,
            p,
            () =>
              this.runs.run(p, check, (row) =>
                this.receipts.audit(actor, method, p, row.cwd, row.state, row.exit_code)
              ),
            () => this.runs.view(p.chat_id, p.op_id)
          )
          break
        }
        case 'host.v1.status': {
          const input = HostMethodSchemas[method].parse(raw)
          result = await this.runs.status(input, signal)
          break
        }
        case 'host.v1.cancel': {
          const input = HostMethodSchemas[method].parse(raw)
          result = await this.runs.cancel(input, check)
          break
        }
        case 'host.v1.result': {
          const p = HostMethodSchemas[method].parse(raw)
          result = this.receipts.result(p, () => this.runs.view(p.chat_id, p.op_id))
          break
        }
        case 'host.v1.preview': {
          const p = HostMethodSchemas[method].parse(raw)
          result = await this.files.preview(this.receipts.snapshot(p.chat_id, p.change_id), p)
          break
        }
        case 'host.v1.restore': {
          const p = HostMethodSchemas[method].parse(raw)
          result = await this.receipts.perform(method, p, () =>
            this.files.restore(
              this.receipts.snapshot(p.chat_id, p.change_id),
              p.change_id,
              check,
              (result, snapshot) => this.receipts.saveSnapshot(p, result, snapshot, randomUUID())
            )
          )
          break
        }
        default:
          throw new ChannelError('unsupported_method')
      }
    } catch (error) {
      check()
      if ((error as NodeJS.ErrnoException)?.code?.startsWith('ERR_SQLITE')) throw error
      const failure = hostFileError(error)
      if (params)
        this.receipts.audit(actor, method, params, failure.details.path ?? params.cwd, failure.code)
      throw failure
    }
    check()
    const detail = result as {
      path?: string
      cwd?: string
      state?: string
      exit_code?: number | null
    }
    if (params && (method !== 'host.v1.run' || detail.state === 'running'))
      this.receipts.audit(
        actor,
        method,
        params,
        detail.path ?? detail.cwd,
        detail.state ?? 'ok',
        detail.exit_code
      )
    return result
  }
}
