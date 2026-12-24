/** A run whose processes could not be confirmed gone: when to look again, and what was said. */
export interface CleanupRetry {
  failures: number
  until: number
  reported: Set<string>
}
export const newCleanupRetry = (): CleanupRetry => ({
  failures: 0,
  until: 0,
  reported: new Set(),
})
/** From 1 s to 60 s: a process that stays must not cost the node a constant search for it. */
export function cleanupFailed(retry: CleanupRetry) {
  retry.until = Date.now() + Math.min(1000 * 2 ** retry.failures++, 60_000)
}
export const cleanupReason = (error: unknown) =>
  (error instanceof Error ? error.message : 'cleanup_failed').slice(0, 256)
/** Some cleanups stay unconfirmed. Everything else is done, and their records are kept, so that
 * the next start retries them. */
export class CleanupUnconfirmed extends Error {
  constructor(readonly runs: string[]) {
    super(`process_cleanup_unconfirmed: ${runs.join(', ')}`)
  }
}
