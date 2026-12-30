interface SlowGitRead {
  kind: string
  target: string
  duration_ms: number
  time: string
}

export class GitReadDiagnostics {
  private readonly recent: SlowGitRead[] = []

  record(kind: string, target: string, started: number) {
    const elapsed = performance.now() - started
    if (elapsed <= 1000) return
    const row = {
      kind,
      target,
      duration_ms: Math.ceil(elapsed),
      time: new Date().toISOString(),
    }
    if (this.recent.length === 32) this.recent.shift()
    this.recent.push(row)
    console.warn(JSON.stringify({ level: 'warn', event: 'slow_git_read', ...row }))
  }

  reads() {
    return this.recent.map((row) => ({ ...row }))
  }
}
