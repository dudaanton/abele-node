import { AsyncLocalStorage } from 'node:async_hooks'

type GitOutputObserver = {
  write: (stream: 'stdout' | 'stderr', text: string) => void
  started: (stop: () => void) => void
  ended: () => void
}

/** Observes only explicit effects in the callback's async context. */
export const hostGitOutput = new AsyncLocalStorage<GitOutputObserver>()
