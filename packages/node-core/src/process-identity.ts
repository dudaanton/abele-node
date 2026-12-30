import { windowsSystem } from './platform.js'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

/** When the process holding a PID started, as the OS records it. A PID alone is not an owner:
 * it is reused after a crash, and a container hands out the same one on every start. Undefined
 * when the OS does not say, which is never proof that the owner is gone. */
export function processStart(pid: number): string | undefined {
  try {
    if (process.platform === 'win32') {
      if (!Number.isSafeInteger(pid) || pid <= 0) return undefined
      const result = spawnSync(
        windowsSystem('WindowsPowerShell\\v1.0\\powershell.exe'),
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-OutputFormat',
          'Text',
          '-Command',
          `$ProgressPreference = 'SilentlyContinue'; (Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 20000 }
      )
      const start = result.stdout?.trim()
      return result.status === 0 && start && /^\d+$/.test(start) ? `win32:${start}` : undefined
    }
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
      if (!start || !/^\d+$/.test(start)) return undefined
      return `linux:${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${start}`
    }
    if (process.platform === 'darwin') {
      // UTC: the same process must read the same after the machine changes its time zone.
      const ps = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
        encoding: 'utf8',
        timeout: 1000,
        maxBuffer: 4096,
        env: { LC_ALL: 'C', TZ: 'UTC' },
      })
      const start = ps.status === 0 ? ps.stdout.trim() : ''
      return start ? `darwin:${start}` : undefined
    }
  } catch {
    /* Unknown, not dead. */
  }
  return undefined
}

/** Whether the process now holding `pid` is proven not to be the one recorded with `start`.
 * Records of releases that kept no start, and processes the OS hides, prove nothing. */
export function processReplaced(pid: number, start: unknown): boolean {
  if (typeof start !== 'string') return false
  const now = processStart(pid)
  return now !== undefined && now !== start
}
