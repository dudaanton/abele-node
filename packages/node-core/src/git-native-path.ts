import { realpathSync } from 'node:fs'
import { win32 } from 'node:path'

/** Git prints native paths with its own spelling, including slash and DOS short-name aliases. */
export function canonicalGitPath(
  path: string,
  platform = process.platform,
  nativeRealpath: (path: string) => string = realpathSync.native
): string {
  if (platform !== 'win32') return realpathSync(path)
  return win32.normalize(nativeRealpath(win32.normalize(path)))
}

export function sameGitPath(
  left: string,
  right: string,
  platform = process.platform,
  nativeRealpath: (path: string) => string = realpathSync.native
): boolean {
  if (platform !== 'win32') return left === right
  const key = (path: string) =>
    canonicalGitPath(path, platform, nativeRealpath).replace(/^[a-z]:/i, (drive) =>
      drive.toUpperCase()
    )
  try {
    return key(left) === key(right)
  } catch {
    return false
  }
}
