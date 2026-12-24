/** What every node takes on one connection. It is not in the welcome, and never was different. */
const MAX_FOLLOWED = 256
const CATALOG = 'catalog'
const isMailbox = (stream: string) => stream.startsWith('delegation/')

/**
 * Which streams this device follows live. It keeps a cursor for every chat and mailbox it ever
 * followed, and a node follows a limited number at once: the catalogue first, then mailboxes and
 * what was opened here, then what was used last. Any other stream keeps its cursor and is caught
 * up from it when it is opened, in the place of the one that matters least.
 *
 * Everything here is synchronous: a caller sends what it was told before it awaits anything, so
 * the count here is the node's own, which takes requests in order.
 */
export class FollowedStreams {
  /** Opened by the host since this client was made, and when. */
  private opened = new Map<string, number>()
  private clock = 0
  /** Order of last use as saved, from the last connection. */
  private saved = new Map<string, number>()
  private followed = new Set<string>()
  /** Given up on this connection to make room; events already on their way still arrive. */
  private left = new Set<string>()

  /** A new connection follows nothing yet. */
  reset() {
    this.followed = new Set()
    this.left = new Set()
  }
  open(stream: string) {
    this.opened.set(stream, ++this.clock)
  }
  /** Saved streams, given from the least to the most recently used; what matters most first. */
  order(saved: string[]) {
    this.saved = new Map(saved.map((stream, i) => [stream, i]))
    return [...saved].sort((a, b) => this.compare(b, a))
  }
  has(stream: string) {
    return this.followed.has(stream)
  }
  hasLeft(stream: string) {
    return this.left.has(stream)
  }
  get full() {
    return this.followed.size >= MAX_FOLLOWED
  }
  /** What to follow again now that there is room: what matters most of what was given up. */
  next(): string | undefined {
    if (this.full || !this.left.size) return
    return [...this.left].reduce((a, b) => (this.compare(b, a) > 0 ? b : a))
  }
  /** Counts the stream as followed; returns what the node must stop following first. */
  add(stream: string): string[] {
    const out: string[] = []
    if (!this.followed.has(stream))
      while (this.full) {
        const least = [...this.followed].reduce((a, b) => (this.compare(b, a) < 0 ? b : a))
        this.followed.delete(least)
        this.left.add(least)
        out.push(least)
      }
    this.followed.add(stream)
    this.left.delete(stream)
    return out
  }
  /** The node refused to follow it. */
  remove(stream: string) {
    this.followed.delete(stream)
  }
  /** The node refused to stop following it, so it still counts. */
  restore(stream: string) {
    this.left.delete(stream)
    this.followed.add(stream)
  }
  private compare(a: string, b: string) {
    const rank = (stream: string) =>
      stream === CATALOG ? 2 : this.opened.has(stream) || isMailbox(stream) ? 1 : 0
    return (
      rank(a) - rank(b) ||
      (this.opened.get(a) ?? 0) - (this.opened.get(b) ?? 0) ||
      (this.saved.get(a) ?? -1) - (this.saved.get(b) ?? -1)
    )
  }
}

/** The order of the saved cursors is the order of use. No field of its own: hosts validate the
 * saved state strictly, and one they do not know would make it unreadable to them. */
export function markUsed(cursors: Record<string, number>, stream: string) {
  const cursor = cursors[stream] ?? 0
  delete cursors[stream]
  cursors[stream] = cursor
}
