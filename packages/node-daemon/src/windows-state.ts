import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { isWindows, windowsSystem } from '@abele/node-core'

const secured = new Set<string>()

/** Protect the directory and existing files before SQLite or control IPC opens them. */
export function protectWindowsState(directory: string, config?: string) {
  if (!isWindows || secured.has(directory)) return
  mkdirSync(directory, { recursive: true })
  const literal = (path: string) => "'" + path.replaceAll("'", "''") + "'"
  const script = [
    "$ProgressPreference = 'SilentlyContinue'",
    "$ErrorActionPreference = 'Stop'",
    '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$root = ' + literal(directory),
    '$paths = @($root) + @([IO.Directory]::EnumerateFiles($root))',
    ...(config ? ['$paths += ' + literal(config)] : []),
    'foreach ($path in ($paths | Select-Object -Unique)) {',
    '  $attributes = [IO.File]::GetAttributes($path)',
    '  if ($attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Invalid state file" }',
    '  $directory = $attributes -band [IO.FileAttributes]::Directory',
    '  $acl = if ($directory) { [IO.Directory]::GetAccessControl($path) } else { [IO.File]::GetAccessControl($path) }',
    '  $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])',
    '  $inherit = if ($directory) { "ContainerInherit,ObjectInherit" } else { "None" }',
    '  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Equals($sid) -and',
    '      (!$directory -or $acl.AreAccessRulesProtected) -and $rules.Count -eq 1 -and',
    '      $rules[0].IdentityReference.Equals($sid) -and $rules[0].AccessControlType -eq "Allow" -and',
    '      $rules[0].FileSystemRights -eq "FullControl" -and $rules[0].InheritanceFlags -eq $inherit) { continue }',
    '  $acl.SetOwner($sid)',
    '  $acl.SetAccessRuleProtection($true, $false)',
    '  foreach ($rule in @($acl.Access)) { $acl.RemoveAccessRuleSpecific($rule) }',
    '  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, "FullControl", $inherit, "None", "Allow"))',
    '  if ($directory) { [IO.Directory]::SetAccessControl($path, $acl) } else { [IO.File]::SetAccessControl($path, $acl) }',
    '}',
  ].join('\n')
  const result = spawnSync(
    windowsSystem('WindowsPowerShell/v1.0/powershell.exe'),
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-OutputFormat',
      'Text',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    { windowsHide: true, timeout: 20000, stdio: 'pipe' }
  )
  if (result.status !== 0) throw new Error('Could not protect Windows node state')
  secured.add(directory)
}
