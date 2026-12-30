[CmdletBinding()]
param(
    [string]$Prefix = (Join-Path $env:LOCALAPPDATA 'AbeleNode'),
    [string]$StateDir = (Join-Path $env:LOCALAPPDATA 'AbeleNode-state'),
    [ValidateRange(0, 65535)][int]$Port = 0,
    [string]$Version,
    [string]$Archive,
    [string]$ChecksumFile,
    [string]$PairedConfig,
    [switch]$StartAtLogon,
    [switch]$Uninstall
)
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
# Native exit codes are checked explicitly, including on PowerShell 7.
$PSNativeCommandUseErrorActionPreference = $false
$Prefix = [IO.Path]::GetFullPath($Prefix)
$StateDir = [IO.Path]::GetFullPath($StateDir)
$prefixPath = $Prefix.TrimEnd('\') + '\'
$statePath = $StateDir.TrimEnd('\') + '\'
if ($statePath.StartsWith($prefixPath, [StringComparison]::OrdinalIgnoreCase) -or
    $prefixPath.StartsWith($statePath, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Install prefix and state directory must be separate'
}
$marker = Join-Path $Prefix 'installation.json'
$launcher = Join-Path $Prefix 'abele-node.cmd'

function Invoke-Abele {
    & $launcher @args
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0) { throw "abele-node $($args[0]) failed ($exitCode)" }
}
function Set-InstallPath([bool]$Add) {
    $parts = @([Environment]::GetEnvironmentVariable('Path', 'User') -split ';' |
        Where-Object { $_ -and $_ -ne $Prefix })
    if ($Add) { $parts += $Prefix }
    [Environment]::SetEnvironmentVariable('Path', ($parts -join ';'), 'User')
    $parts = @($env:Path -split ';' | Where-Object { $_ -and $_ -ne $Prefix })
    if ($Add) { $parts += $Prefix }
    $env:Path = $parts -join ';'
}
function Start-AbeleDeployment {
    $entry = Join-Path $Prefix 'launch.mjs'
    $stdout = Join-Path $Prefix 'stdout.log'
    $stderr = Join-Path $Prefix 'stderr.log'
    $ready = $null
    $script:process = Start-Process -FilePath $node -ArgumentList @(('"' + $entry + '"'), 'start', '--json') -RedirectStandardOutput $stdout -RedirectStandardError $stderr -WindowStyle Hidden -PassThru
    $deadline = [DateTime]::UtcNow.AddSeconds(35)
    do {
        if ($process.HasExited) {
            $detail = Get-Content -LiteralPath $stderr -Raw -ErrorAction SilentlyContinue
            throw "Daemon exited during startup ($($process.ExitCode)). $detail"
        }
        $line = Get-Content -LiteralPath $stdout -Tail 1 -ErrorAction SilentlyContinue
        if ($line) {
            $ready = $line | ConvertFrom-Json -ErrorAction SilentlyContinue
            if ($ready.type -eq 'listening' -and $ready.pid -eq $process.Id -and $ready.port) { break }
        }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    if (!$ready.port -or $ready.pid -ne $process.Id) {
        $detail = Get-Content -LiteralPath $stderr -Tail 20 -ErrorAction SilentlyContinue
        throw "Daemon did not become ready. $($detail -join [Environment]::NewLine)"
    }
    $status = Invoke-Abele status --json | ConvertFrom-Json
    if (!$status.running -or $status.pid -ne $process.Id) { throw 'Daemon exited after startup' }
    Invoke-Abele doctor --resources --json | Out-Null
    return $status
}
if ($Uninstall) {
    if (!(Test-Path -LiteralPath $marker -PathType Leaf)) { throw 'Installation marker missing' }
    $phase = [Diagnostics.Stopwatch]::StartNew()
    Invoke-Abele stop --json
    Write-Host "Installer stop: $($phase.ElapsedMilliseconds) ms"
    $phase.Restart()
    Invoke-Abele service disable --json
    Write-Host "Installer logon task removal: $($phase.ElapsedMilliseconds) ms"
    $phase.Restart()
    Set-InstallPath $false
    Remove-Item -LiteralPath $Prefix -Recurse -Force
    Write-Host "Installer deployment removal: $($phase.ElapsedMilliseconds) ms"
    return
}
$updating = Test-Path -LiteralPath $Prefix
if ($updating -and !(Test-Path -LiteralPath $marker -PathType Leaf)) { throw 'Installation marker missing' }
if ($updating) {
    try {
        $retained = Get-Content -LiteralPath $marker -Raw | ConvertFrom-Json
        if (!$retained.arguments) { throw 'Missing launch arguments' }
    } catch { throw 'Invalid installation configuration file' }
}
$backup = $null
$process = $null
$taskRegistered = $false
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
& $node -e "if(process.platform!=='win32'||process.arch!=='x64'||Number(process.versions.node.split('.')[0])<22)process.exit(1); require('node:sqlite')"
if ($LASTEXITCODE -ne 0) { throw 'Install x64 Node.js 22 with node:sqlite support' }
if ($PairedConfig) { $PairedConfig = (Resolve-Path -LiteralPath $PairedConfig).Path }
$staging = Join-Path (Split-Path -Parent $Prefix) ('.abele-install-' + [guid]::NewGuid())
$deployed = $false
try {
    New-Item -ItemType Directory -Path $staging -Force | Out-Null
    if (!$Archive) {
        if (!$Version) {
            $Version = (Invoke-RestMethod 'https://api.github.com/repos/dudaanton/abele-node/releases/latest').tag_name
        }
        $Version = $Version -replace '^v', ''
        if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid release version' }
        $release = "https://github.com/dudaanton/abele-node/releases/download/v$Version"
        $Archive = Join-Path $staging "abele-node-$Version-win32-x64.tar.gz"
        $ChecksumFile = Join-Path $staging 'SHA256SUMS'
        Invoke-WebRequest "$release/$(Split-Path -Leaf $Archive)" -OutFile $Archive -UseBasicParsing
        Invoke-WebRequest "$release/SHA256SUMS" -OutFile $ChecksumFile -UseBasicParsing
    }
    $name = Split-Path -Leaf $Archive
    if ($name -notmatch '^abele-node-\d+\.\d+\.\d+-win32-x64\.tar\.gz$') { throw 'Invalid Windows archive name' }
    if (!$ChecksumFile) { $ChecksumFile = Join-Path (Split-Path -Parent (Resolve-Path $Archive)) 'SHA256SUMS' }
    $pattern = '^([a-fA-F0-9]{64})  ' + [regex]::Escape($name) + '$'
    $checksums = @(Get-Content -LiteralPath $ChecksumFile | Where-Object { $_ -match $pattern })
    if ($checksums.Count -ne 1 -or (Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash -ne $checksums[0].Substring(0, 64)) {
        throw 'Archive SHA-256 verification failed'
    }
    $runtime = Join-Path $staging 'runtime'
    New-Item -ItemType Directory -Path $runtime | Out-Null
    $phase = [Diagnostics.Stopwatch]::StartNew()
    & tar.exe -xzf $Archive -C $runtime
    if ($LASTEXITCODE -ne 0) { throw 'Archive extraction failed' }

    Write-Host "Installer extraction: $($phase.ElapsedMilliseconds) ms"
    $phase.Restart()
    if ($updating) {
        $currentRuntime = Join-Path $Prefix 'runtime'
        $savedRuntime = Join-Path $staging 'previous'
        # Check that the staged CLI loads before touching the running deployment.
        & $node (Join-Path $runtime 'packages/node-daemon/dist/cli.js') --help | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Staged runtime failed validation' }
        Invoke-Abele stop --json | Out-Null
        [IO.Directory]::Move($currentRuntime, $savedRuntime)
        $backup = $savedRuntime
        [IO.Directory]::Move($runtime, $currentRuntime)
        $status = Start-AbeleDeployment
        $status
        $backup = $null
        return
    }
    $newState = !(Test-Path -LiteralPath $StateDir)
    if ($newState) { New-Item -ItemType Directory -Path $StateDir -Force | Out-Null }
    if ((Get-Item -LiteralPath $StateDir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'State directory must be a physical directory'
    }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $acl = Get-Acl -LiteralPath $StateDir
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $identity.User) {
        if (!$newState) { throw 'Choose a state directory owned by the current user' }
        $acl.SetOwner($identity.User)
    }
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($rule in @($acl.Access)) { $acl.RemoveAccessRuleSpecific($rule) }
    $rule = [Security.AccessControl.FileSystemAccessRule]::new(
        $identity.User, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $StateDir -AclObject $acl

    $defaults = @('--state-dir', $StateDir, '--port', [string]$Port)
    if ($PairedConfig) { $defaults += @('--paired-config', $PairedConfig) }
    $settings = @{ arguments = $defaults } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText((Join-Path $staging 'installation.json'), $settings)
    [IO.File]::WriteAllText((Join-Path $staging 'launch.mjs'), @'
import { readFileSync } from 'node:fs'
let settings
try {
    settings = JSON.parse(readFileSync(new URL('./installation.json', import.meta.url), 'utf8'))
    if (!Array.isArray(settings.arguments) || settings.arguments.some((arg) => typeof arg !== 'string'))
        throw new Error()
} catch {
    console.error('Invalid installation configuration file')
    process.exit(1)
}
process.argv.push(...settings.arguments)
await import('./runtime/packages/node-daemon/dist/cli.js')
'@)
    [IO.File]::WriteAllText((Join-Path $staging 'abele-node.cmd'), ('@echo off' + [Environment]::NewLine +
        '"' + $node.Replace('%', '%%') + '" "%~dp0launch.mjs" %*' + [Environment]::NewLine))
    [IO.Directory]::Move($staging, $Prefix)
    $deployed = $true
    $entry = Join-Path $Prefix 'launch.mjs'
    if ((Test-Path -LiteralPath (Join-Path $StateDir 'daemon.lock')) -and (Invoke-Abele status --json | ConvertFrom-Json).running) { throw 'State already has a running daemon' }
    Write-Host "Installer state and deployment: $($phase.ElapsedMilliseconds) ms"
    $phase.Restart()
    $status = Start-AbeleDeployment
    Write-Host "Installer startup and status: $($phase.ElapsedMilliseconds) ms"
    Set-InstallPath $true
    if ($StartAtLogon -and !(Invoke-Abele service status --json | ConvertFrom-Json).enabled) {
        Invoke-Abele service enable --json
        $taskRegistered = $true
    }
    $status
} catch {
    if ($process -and !$process.HasExited) {
        try {
            $current = Invoke-Abele status --json | ConvertFrom-Json
            if ($current.pid -eq $process.Id -and $current.port) { Invoke-Abele stop --json }
        } catch { Write-Warning $_ }
        if (!$process.HasExited) {
            Stop-Process -Id $process.Id -ErrorAction SilentlyContinue
            if (!$process.WaitForExit(5000)) { throw 'Could not stop failed deployment for rollback' }
        }
    }
    if ($backup) {
        $currentRuntime = Join-Path $Prefix 'runtime'
        if (Test-Path -LiteralPath $currentRuntime) {
            [IO.Directory]::Move($currentRuntime, (Join-Path $staging 'failed'))
        }
        [IO.Directory]::Move($backup, $currentRuntime)
        $backup = $null
        Start-AbeleDeployment | Out-Null
    }
    if ($deployed) {
        if ($taskRegistered) { try { Invoke-Abele service disable --json } catch { Write-Warning $_ } }
        Remove-Item -LiteralPath $Prefix -Recurse -Force
    }
    throw
} finally {
    if (!$backup -and (Test-Path -LiteralPath $staging)) { Remove-Item -LiteralPath $staging -Recurse -Force }
}
