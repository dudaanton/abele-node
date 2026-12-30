import type { DesktopRuntime } from './local-discovery.js'

/** Construct the Windows discovery bridge using the desktop host’s native execFileSync. */
export function windowsDiscovery(
  stateDirectory: string,
  executable: string,
  execute: (
    file: string,
    args: string[],
    options: { timeout: number; windowsHide: boolean }
  ) => unknown
): NonNullable<DesktopRuntime['windows']> {
  return {
    stateDirectory,
    isPrivate(file: string) {
      const script = [
        "$ErrorActionPreference = 'Stop'",
        '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User',
        "$item = Get-Item -Force -LiteralPath '" + file.replaceAll("'", "''") + "'",
        'if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 1 }',
        "$acl = Get-Acl -LiteralPath '" + file.replaceAll("'", "''") + "'",
        '$owner = $acl.GetOwner([Security.Principal.SecurityIdentifier])',
        '$rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])',
        "if ($owner -ne $sid -or ($rules | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference -ne $sid })) { exit 1 }",
      ].join('; ')
      let utf16le = ''
      for (let i = 0; i < script.length; i++) {
        const unit = script.charCodeAt(i)
        utf16le += String.fromCharCode(unit & 0xff, unit >>> 8)
      }
      try {
        execute(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', btoa(utf16le)], {
          timeout: 5000,
          windowsHide: true,
        })
        return true
      } catch {
        return false
      }
    },
  }
}
