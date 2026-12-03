import { EventEmitter } from 'node:events'
import { WatchService } from '../../packages/node-core/src/watch-service.js'

// Real disk/Git, with deterministic ready handles for manually injected hints.
export function readyWatchService() {
  return new WatchService({
    platform: 'linux',
    native: (_path, _recursive, listener) => {
      const handle = new EventEmitter()
      handle.on('change', listener)
      return Object.assign(handle, {
        ready: true,
        close() {
          handle.removeAllListeners()
        },
      })
    },
  })
}
