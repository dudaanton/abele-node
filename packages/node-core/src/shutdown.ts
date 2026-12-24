/** All a stopping node may take. launchd, systemd and Compose kill it 45 s after they ask. */
export const SHUTDOWN_MS = 40_000
/** How long an ordinary checkout may go on before a stopping node ends it. */
export const CHECKOUT_GRACE_MS = 15_000
/** The one deadline of a shutdown. Every phase ends by its share of it, so whatever never answers
 * leaves time for what comes after: a node that closes itself loses less than one that is killed.
 * What was left is on record, as after a crash, and the next start takes it up. */
export class Shutdown {
  private readonly began = performance.now()
  constructor(private readonly ms = SHUTDOWN_MS) {}
  /** Milliseconds until this share of the whole time is over. */
  left(share = 1) {
    return Math.max(0, this.began + this.ms * share - performance.now())
  }
  /** False: the phase did not answer in time and the shutdown goes on without it. */
  async phase(name: string, share: number, work: () => unknown) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const task = (async () => {
      await work()
      return true
    })()
    // It may still fail when nobody waits for it any more.
    task.catch(() => {})
    try {
      const done = await Promise.race([
        task,
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), this.left(share))
        }),
      ])
      if (!done) console.error(`shutdown_phase_unfinished: ${name}`)
      return done
    } finally {
      clearTimeout(timer)
    }
  }
}
