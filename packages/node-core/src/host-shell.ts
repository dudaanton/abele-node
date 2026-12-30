import { windowsSystem } from './platform.js'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { delimiter, join } from 'node:path'
import { homedir } from 'node:os'
import type { HostDescription } from '@abele/node-protocol'

const execute = promisify(execFile)
const ENV_AGE_MS = 60 * 60 * 1000
const MARKER = '\0abele-login-environment\0'
function configuredShell() {
  if (process.platform === 'win32') return windowsSystem('WindowsPowerShell/v1.0/powershell.exe')
  const shell = process.env.SHELL
  return shell && /^\/(?:[^/]+\/)*(?:bash|zsh)$/.test(shell) ? shell : '/bin/sh'
}

const MINIMAL_ENV = /^(HOME|USER|LOGNAME|SHELL|TMPDIR|LANG|LC_[A-Z_]+|SSH_AUTH_SOCK)$/i
const WINDOWS_ENV =
  /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|USERPROFILE|USERNAME|USERDOMAIN|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432|TEMP|TMP)$/i

export function windowsHostEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(environment)
      .filter(([name]) => MINIMAL_ENV.test(name) || WINDOWS_ENV.test(name))
      .map(([name, value]) => [name.toUpperCase(), value])
  )
}

export class HostShell {
  readonly executable = configuredShell()
  private cached?: { at: number; environment: NodeJS.ProcessEnv }
  private loading?: Promise<NodeJS.ProcessEnv>

  get description(): HostDescription | undefined {
    const os = process.platform
    if (os !== 'darwin' && os !== 'linux' && os !== 'win32') return undefined
    return { os, shell: this.executable, home: homedir() }
  }

  private warned = false
  private warning = false

  takeWarning() {
    if (!this.warning || this.warned) return undefined
    this.warned = true
    return 'Login environment capture failed; using the minimal shell environment.\n'
  }

  private minimalEnvironment(): NodeJS.ProcessEnv {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => MINIMAL_ENV.test(key))
    )
    env.PATH =
      process.platform === 'win32'
        ? 'C:\\Windows\\System32;C:\\Windows'
        : '/usr/bin:/bin:/usr/sbin:/sbin'
    return env
  }

  private async capture() {
    const env = this.minimalEnvironment()
    try {
      const { stdout } = await execute(
        this.executable,
        ['-lc', "printf '\\000abele-login-environment\\000'; /usr/bin/env -0"],
        { env, cwd: homedir(), timeout: 10000, maxBuffer: 1024 * 1024 }
      )
      const start = stdout.lastIndexOf(MARKER)
      if (start < 0) throw new Error('Missing login environment marker')
      return Object.fromEntries(
        stdout
          .slice(start + MARKER.length)
          .split('\0')
          .flatMap((entry) => {
            const separator = entry.indexOf('=')
            return separator > 0 ? [[entry.slice(0, separator), entry.slice(separator + 1)]] : []
          })
      )
    } catch {
      this.warning = true
      env.PATH = [
        env.PATH,
        '/opt/homebrew/bin',
        '/usr/local/bin',
        join(homedir(), '.local/bin'),
        join(homedir(), 'bin'),
      ].join(delimiter)
      return env
    }
  }

  environment() {
    if (process.platform === 'win32') return Promise.resolve(windowsHostEnvironment(process.env))
    if (this.cached && Date.now() - this.cached.at < ENV_AGE_MS)
      return Promise.resolve(this.cached.environment)
    return (this.loading ??= this.capture()
      .then((environment) => {
        this.cached = { environment, at: Date.now() }
        return environment
      })
      .finally(() => {
        this.loading = undefined
      }))
  }

  refresh() {
    this.cached = undefined
  }

  args(command: string) {
    return hostShellArgs(command, process.platform)
  }
}

export function hostShellArgs(command: string, platform: NodeJS.Platform) {
  if (platform !== 'win32') return ['-c', command]
  return [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-OutputFormat',
    'Text',
    '-EncodedCommand',
    Buffer.from("$ProgressPreference = 'SilentlyContinue'; " + command, 'utf16le').toString(
      'base64'
    ),
  ]
}
