import { EventEmitter } from 'node:events'

export function watch() {
  const watcher = new EventEmitter()
  watcher.close = () => {}
  setImmediate(() => watcher.emit('error', new Error('EMFILE: too many open files, watch')))
  return watcher
}
