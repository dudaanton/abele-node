import { spawnSync } from 'node:child_process'
import { accessSync, constants, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { recoverProviderLauncher } from '@abele/provider-contract'

export interface CodexDiscoveryOptions {
  executable?: string
  trustedPath?: string
  /** Explicit deterministic Node fixture, never passed by the production adapter or CLI. */
  fixture?: boolean
}
const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
export function supportedCodexVersion(version: string): boolean {
  const match = /^(0)\.(\d+)\.(\d+)$/.exec(version)
  return !!match && (Number(match[2]) > 160 || (Number(match[2]) === 160 && Number(match[3]) >= 1))
}
export class CodexDiscoveryError extends Error {
  constructor(
    message: string,
    readonly version?: string
  ) {
    super(message)
  }
}
// Resolve the official npm layout without running its JavaScript launcher.
// All other wrappers remain unsupported; the native target still passes every pin.
export function resolveCodexExecutable(requested: string): string {
  const entry = realpathSync(requested)
  if (readFileSync(entry).subarray(0, 2).toString() !== '#!') return entry
  try {
    const root = dirname(dirname(entry))
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    if (
      manifest.name !== '@openai/codex' ||
      !/^\d+\.\d+\.\d+$/.test(manifest.version) ||
      entry !== join(root, 'bin/codex.js')
    )
      return entry
    const triple = `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-${process.platform === 'darwin' ? 'apple-darwin' : 'unknown-linux-musl'}`
    const vendorRoots = [join(root, 'vendor')]
    const name = `@openai/codex-${process.platform}-${process.arch}`
    try {
      const file = createRequire(join(root, 'package.json')).resolve(`${name}/package.json`)
      const nativeManifest = JSON.parse(readFileSync(file, 'utf8'))
      if (
        (nativeManifest.name === name && nativeManifest.version === manifest.version) ||
        (nativeManifest.name === '@openai/codex' &&
          nativeManifest.version === `${manifest.version}-${process.platform}-${process.arch}`)
      )
        vendorRoots.unshift(join(dirname(file), 'vendor'))
    } catch {}
    for (const vendor of vendorRoots) {
      for (const folder of ['bin', 'codex']) {
        try {
          const native = realpathSync(join(vendor, triple, folder, 'codex'))
          accessSync(native, constants.X_OK)
          if (readFileSync(native).subarray(0, 2).toString() !== '#!') return native
        } catch {}
      }
    }
  } catch {}
  return entry
}
export function discoverCodex(options: CodexDiscoveryOptions = {}): CodexExecutable {
  const requested = options.executable || process.env.ABELE_CODEX_PATH
  if (requested) return inspectExecutable(recoverProviderLauncher(requested, 'codex'), options)
  // Services do not inherit the interactive npm/Homebrew PATH. Ask the owner's
  // login shell exactly as installation from that shell would resolve Codex.
  const shell = process.env.SHELL
  const login =
    options.trustedPath === undefined && shell && isAbsolute(shell)
      ? spawnSync(shell, ['-lc', 'command -v codex'], {
          encoding: 'utf8',
          timeout: 5000,
          maxBuffer: 16384,
        }).stdout?.trim()
      : undefined
  const candidates = [
    ...(login && isAbsolute(login) && !login.includes('\n') ? [login] : []),
    join(homedir(), '.local/bin/codex'),
    join(homedir(), '.codex/local/codex'),
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
    ...(options.trustedPath === undefined ? [join(dirname(process.execPath), 'codex')] : []),
    ...(options.trustedPath ?? process.env.PATH ?? '')
      .split(delimiter)
      .filter((root) => isAbsolute(root))
      .map((root) => join(root, 'codex')),
  ]
  let failure: unknown
  for (const candidate of new Set(candidates)) {
    try {
      accessSync(candidate, constants.X_OK)
    } catch {
      continue
    }
    try {
      return inspectExecutable(candidate, options)
    } catch (error) {
      failure ??= error
    }
  }
  throw failure ?? new Error('codex_executable_unavailable')
}
function inspectExecutable(requested: string, options: CodexDiscoveryOptions) {
  if (!isAbsolute(requested)) throw new Error('codex_absolute_executable_required')
  const executable = options.fixture ? realpathSync(requested) : resolveCodexExecutable(requested)
  accessSync(executable, constants.X_OK)
  const bytes = readFileSync(executable)
  // Opaque launchers cannot be fingerprinted transitively. Production accepts
  // native binaries; Node fixtures pin their interpreter explicitly.
  let interpreter: string | undefined
  if (bytes.subarray(0, 2).toString() === '#!') {
    if (!options.fixture) throw new Error('codex_opaque_wrapper_unsupported')
    const shebang = bytes.subarray(0, 256).toString().split('\n')[0]
    if (shebang !== '#!/usr/bin/env node' && shebang !== `#!${process.execPath}`)
      throw new Error('codex_opaque_wrapper_unsupported')
    interpreter = realpathSync(process.execPath)
  }
  const sha256 = digest(executable),
    interpreterHash = interpreter && digest(interpreter)
  const recheck = () => {
    if (
      (options.fixture ? realpathSync(requested) : resolveCodexExecutable(requested)) !==
        executable ||
      digest(executable) !== sha256 ||
      (interpreter && digest(interpreter) !== interpreterHash)
    )
      throw new Error('codex_executable_identity_changed')
  }
  const env = { PATH: dirname(process.execPath), HOME: '/nonexistent', CODEX_HOME: '/nonexistent' }
  const run = (args: string[]) =>
    spawnSync(interpreter ?? executable, interpreter ? [executable, ...args] : args, {
      env,
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 256 * 1024,
    })
  const version = run(['--version']),
    help = run(['app-server', '--help'])
  // No answer in time says nothing about what this Codex supports.
  if ([version, help].some((r) => (r.error as NodeJS.ErrnoException)?.code === 'ETIMEDOUT'))
    throw new Error('codex_executable_timeout')
  const detectedVersion = /^codex-cli (\d+\.\d+\.\d+)$/.exec(version.stdout?.trim() ?? '')?.[1]
  // Codex runs its tools through this helper and looks for it beside itself; without it every
  // tool call fails inside the turn while the model still answers.
  if (!interpreter) {
    try {
      accessSync(join(dirname(executable), 'codex-code-mode-host'), constants.X_OK)
    } catch {
      throw new CodexDiscoveryError('codex_code_mode_host_missing', detectedVersion)
    }
  }
  if (version.status !== 0 || !detectedVersion || !supportedCodexVersion(detectedVersion))
    throw new CodexDiscoveryError('codex_version_unsupported', detectedVersion)
  if (help.status !== 0 || !help.stdout.includes('stdio://'))
    throw new CodexDiscoveryError('codex_stdio_unsupported', detectedVersion)
  recheck()
  return { executable, interpreter, sha256, version: detectedVersion, recheck }
}
export type CodexExecutable = ReturnType<typeof inspectExecutable>
interface FileEvidence {
  uid: number
  mode: number
  isSymbolicLink(): boolean
}
export function checkManagedRequirements(file: FileEvidence, parent: FileEvidence) {
  if (
    [file, parent].some((s) => s.uid !== 0 || (s.mode & 0o022) !== 0 || s.isSymbolicLink()) ||
    (file.mode & 0o170000) !== 0o100000 ||
    (parent.mode & 0o170000) !== 0o040000
  )
    throw new Error('unsafe_managed_requirements')
}
export function checkManagedAncestry(entries: FileEvidence[]) {
  if (
    entries.some(
      (s) =>
        s.uid !== 0 ||
        (!s.isSymbolicLink() && ((s.mode & 0o022) !== 0 || (s.mode & 0o170000) !== 0o040000))
    )
  )
    throw new Error('unsafe_managed_requirements')
}
export function requireManagedFile(path = '/etc/codex/requirements.toml') {
  try {
    checkManagedRequirements(lstatSync(path), lstatSync(dirname(path)))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error('codex_managed_requirements_missing')
    throw error
  }
  const entries: FileEvidence[] = []
  for (let root of [dirname(path), realpathSync(dirname(path))]) {
    for (;;) {
      entries.push(lstatSync(root))
      const parent = dirname(root)
      if (parent === root) break
      root = parent
    }
  }
  checkManagedAncestry(entries)
}
