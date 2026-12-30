import { vi } from 'vitest'
import { LspConnection } from '../../packages/node-core/src/lsp/connection.js'
import type { LspService } from '../../packages/node-core/src/lsp/service.js'

/** Idle removal drops the slot before its connection has finished shutting down. */
export function trackLspShutdown(service: LspService) {
  const stop = vi.spyOn(LspConnection.prototype, 'stop')
  return async () => {
    try {
      await service.stop()
      await Promise.all(stop.mock.results.map(({ value }) => value))
    } finally {
      stop.mockRestore()
    }
  }
}
