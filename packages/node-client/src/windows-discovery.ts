import type { DesktopRuntime } from './local-discovery.js'

/** Construct the Windows discovery bridge using the desktop host’s native execFileSync. */
export function windowsDiscovery(
  stateDirectory: string,
  executable: string,
  execute: (
    file: string,
    args: string[],
    options: { timeout: number; windowsHide: boolean; stdio: 'pipe' }
  ) => unknown
): NonNullable<DesktopRuntime['windows']> {
  let cached: { stamp: string; verdict: string | undefined } | undefined
  return {
    stateDirectory,
    checkState(directory, stamp) {
      if (cached?.stamp === stamp) return cached.verdict
      const root = "'" + directory.replaceAll("'", "''") + "'"
      const script = [
        "$ProgressPreference = 'SilentlyContinue'",
        "$ErrorActionPreference = 'Stop'",
        '$identity = [Security.Principal.WindowsIdentity]::GetCurrent()',
        '$sid = $identity.User.Value',
        '$principal = [Security.Principal.WindowsPrincipal]::new($identity)',
        '$admin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
        '$root = ' + root,
        "foreach ($name in @('', 'daemon.lock', 'control.key')) {",
        '  $file = if ($name) { [IO.Path]::Combine($root, $name) } else { $root }',
        '  if ([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::ReparsePoint) { throw "reparse point: $name" }',
        '  $acl = if ($name) { [IO.File]::GetAccessControl($file) } else { [IO.Directory]::GetAccessControl($file) }',
        '  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value',
        '  if ($owner -ne $sid -and !($admin -and $owner -eq "S-1-5-32-544")) { throw "unexpected owner: $name" }',
        '  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {',
        '    if ($rule.AccessControlType -eq "Allow" -and $rule.IdentityReference.Value -ne $sid) { throw "unexpected ACL grant: $name" }',
        '  }',
        '}',
      ].join('\n')
      let bytes = ''
      for (let i = 0; i < script.length; i++) {
        const unit = script.charCodeAt(i)
        bytes += String.fromCharCode(unit & 0xff, unit >>> 8)
      }
      try {
        execute(
          executable,
          [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-OutputFormat',
            'Text',
            '-EncodedCommand',
            btoa(bytes),
          ],
          { timeout: 20000, windowsHide: true, stdio: 'pipe' }
        )
        cached = { stamp, verdict: undefined }
        return undefined
      } catch (error) {
        const failure = error as { code?: string; stderr?: unknown; message?: string }
        return (
          'windows_acl: ' +
          (failure.code === 'ETIMEDOUT'
            ? 'PowerShell timed out'
            : String(failure.stderr || failure.message || error)
                .trim()
                .slice(0, 1000))
        )
      }
    },
  }
}
