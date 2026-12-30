import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { windowsArgument, windowsSystem } from '@abele/node-core'

export function windowsService(state: string, action: string, entry: string, args: string[]) {
  const task =
    'AbeleNode-' + createHash('sha256').update(state.toLowerCase()).digest('hex').slice(0, 24)
  const input = Buffer.from(
    JSON.stringify({
      task,
      action,
      node: process.execPath,
      arguments: [entry, ...args].map(windowsArgument).join(' '),
    })
  ).toString('base64')
  const script = [
    "$ProgressPreference = 'SilentlyContinue'",
    "$ErrorActionPreference = 'Stop'",
    "$config = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" +
      input +
      "')) | ConvertFrom-Json",
    '$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name',
    '$existing = Get-ScheduledTask -TaskName $config.task -ErrorAction SilentlyContinue',
    "if ($config.action -eq 'enable') {",
    '  $action = New-ScheduledTaskAction -Execute $config.node -Argument $config.arguments',
    '  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user',
    '  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited',
    '  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries',
    '  Register-ScheduledTask -TaskName $config.task -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null',
    '  $existing = Get-ScheduledTask -TaskName $config.task',
    "} elseif ($config.action -eq 'disable' -and $existing) {",
    '  Unregister-ScheduledTask -TaskName $config.task -Confirm:$false',
    '  $existing = $null',
    '}',
    'if ($existing) { Write-Output enabled } else { Write-Output disabled }',
  ].join('\n')
  const result = spawnSync(
    windowsSystem('WindowsPowerShell\\v1.0\\powershell.exe'),
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-OutputFormat',
      'Text',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 20000 }
  )
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stderr.trim() || 'scheduled_task_failed')
  return { task, enabled: result.stdout.trim() === 'enabled' }
}
