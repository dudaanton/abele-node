import { createHash } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')

/** Released clients accept only the digest. Keep version tags in durable storage.
 * This is serialization, never a legacy dev:ino migration or a filesystem lookup.
 */
export const wireFingerprint = (pin: string) => (/^v2:[a-f0-9]{64}$/.test(pin) ? pin.slice(3) : pin)

/** Durable pins must survive mount renumbering. Birth time also guards inode reuse. */
export const stableStamp = (path: string) => {
  const stat = lstatSync(path)
  return JSON.stringify([realpathSync(path), stat.ino, stat.birthtimeMs])
}
export const stableFingerprint = (paths: (string | null)[]) =>
  'v2:' + hash(JSON.stringify(paths.map((path) => (path === null ? null : stableStamp(path)))))

/** Upgrade only when every path still has its exact current legacy identity.
 * Device numbers cannot be recovered safely after a reboot: a different volume
 * can reuse the same inode. Such pins require explicit owner confirmation.
 */
export function matchesLegacyFingerprint(pin: string, paths: (string | null)[], scalar = false) {
  if (!/^[a-f0-9]{64}$/.test(pin)) return false
  const stamps = paths.map((path) => {
    if (path === null) return null
    const stat = lstatSync(path)
    return `${stat.dev}:${stat.ino}`
  })
  return hash(scalar ? stamps[0]! : JSON.stringify(stamps)) === pin
}
