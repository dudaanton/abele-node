import { ChannelError, LIMITS } from '@abele/channel-protocol'
import {
  HostMethodSchemas,
  HostResultSchemas,
  type HostMethod,
  type HostParams,
  type HostResult,
} from '@abele/node-protocol'

/** One request per action. Recover uncertain outcomes through result using the saved op_id. */
export class HostClient {
  constructor(private request: (method: HostMethod, params: unknown) => Promise<unknown>) {}

  async call<M extends HostMethod>(method: M, params: HostParams<M>): Promise<HostResult<M>> {
    const input = HostMethodSchemas[method].parse(params)
    let reply: unknown
    try {
      reply = await this.request(method, input)
    } catch (error) {
      if (!(
        error instanceof ChannelError &&
        error.code === 'record_too_large' &&
        method === 'host.v1.write'
      ))
        throw error
      const overhead = new TextEncoder().encode(
        JSON.stringify({
          kind: 'request',
          request_id: '0'.repeat(36),
          method,
          params: { ...input, text: '' },
        })
      ).byteLength
      const max = Math.max(0, LIMITS.record_bytes - overhead)
      throw new ChannelError(
        'too_large',
        `Write text can occupy at most ${max} UTF-8 bytes after JSON escaping in this request. Use edit or a command.`,
        { max_text_bytes: max }
      )
    }
    const result = HostResultSchemas[method].parse(reply)
    if (
      (method === 'host.v1.edit' || method === 'host.v1.write') &&
      'change_id' in result === ('dry_run' in input && input.dry_run === true)
    )
      throw new ChannelError('invalid_response', 'The host returned the wrong change receipt')
    return result as HostResult<M>
  }

  ls(params: HostParams<'host.v1.ls'>) {
    return this.call('host.v1.ls', params)
  }

  read(params: HostParams<'host.v1.read'>) {
    return this.call('host.v1.read', params)
  }

  search(params: HostParams<'host.v1.search'>) {
    return this.call('host.v1.search', params)
  }

  write(params: HostParams<'host.v1.write'>) {
    return this.call('host.v1.write', params)
  }

  edit(params: HostParams<'host.v1.edit'>) {
    return this.call('host.v1.edit', params)
  }

  run(params: HostParams<'host.v1.run'>) {
    return this.call('host.v1.run', params)
  }

  status(params: HostParams<'host.v1.status'>) {
    return this.call('host.v1.status', params)
  }

  cancel(params: HostParams<'host.v1.cancel'>) {
    return this.call('host.v1.cancel', params)
  }

  result(params: HostParams<'host.v1.result'>) {
    return this.call('host.v1.result', params)
  }

  preview(params: HostParams<'host.v1.preview'>) {
    return this.call('host.v1.preview', params)
  }

  restore(params: HostParams<'host.v1.restore'>) {
    return this.call('host.v1.restore', params)
  }
}

export { negotiatedHost, HOST_METHODS } from '@abele/node-protocol'
export type { HostDescription, HostMethod, HostParams, HostResult } from '@abele/node-protocol'
