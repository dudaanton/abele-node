import { spawnSync } from 'node:child_process'
import { closeSync, fsyncSync, openSync } from 'node:fs'
import { win32 } from 'node:path'

export const isWindows = process.platform === 'win32'

export function windowsSystem(program: string) {
  return process.env.SystemRoot ? win32.join(process.env.SystemRoot, 'System32', program) : program
}

export function commandShell(
  command: string,
  platform = process.platform,
  systemRoot = process.env.SystemRoot
): [string, ...string[]] {
  return platform === 'win32'
    ? [
        systemRoot
          ? win32.join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
          : 'powershell.exe',
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-OutputFormat',
        'Text',
        '-Command',
        "$ProgressPreference = 'SilentlyContinue'; " + command,
      ]
    : ['/bin/sh', '-c', command]
}

export function processTreeCommand(
  pid: number,
  systemRoot = process.env.SystemRoot
): [string, ...string[]] {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('invalid_pid')
  return [
    systemRoot ? win32.join(systemRoot, 'System32/taskkill.exe') : 'taskkill.exe',
    '/PID',
    String(pid),
    '/T',
    '/F',
  ]
}

export function signalProcessTree(pid: number, signal: NodeJS.Signals) {
  if (!isWindows) return process.kill(-pid, signal)
  const [file, ...args] = processTreeCommand(pid)
  return spawnSync(file, args, { windowsHide: true, timeout: 5000 }).status === 0
}

export function windowsArgument(value: string) {
  return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/g, '$&$&') + '"'
}

export function syncDirectory(path: string) {
  // Node's filesystem API cannot open directory handles for flushing on Windows.
  if (isWindows) return
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

// File protocol paths are slash-separated even on Windows, where colons also
// select alternate data streams and device names bypass ordinary file lookup.
export function validNativeRelativePath(path: string, platform = process.platform) {
  return (
    platform !== 'win32' ||
    path
      .split('/')
      .every(
        (part) =>
          !/[<>:"\\|?*\x00-\x1f]|[ .]$/.test(part) &&
          !/^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\s*\.|$)/i.test(part)
      )
  )
}
