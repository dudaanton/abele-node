$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$root = Join-Path ([IO.Path]::GetTempPath()) ('abele windows ' + [guid]::NewGuid())
$prefix = Join-Path $root 'install'
$state = Join-Path $root 'state'
$config = Join-Path $root 'paired.json'
$archive = @(Get-ChildItem .scratch/release/abele-node-*-win32-x64.tar.gz)
if ($archive.Count -ne 1) { throw 'Expected one Windows archive' }
New-Item -ItemType Directory -Path $root | Out-Null
[IO.File]::WriteAllText($config, '{"endpoint":"wss://windows-smoke.example.ts.net:8443/channel","backend_port":0,"origins":["app://obsidian.md"]}')
$installer = Join-Path $PSScriptRoot '../install.ps1'
$failures = [Collections.Generic.List[string]]::new()
try {
    $step = 'checksum refusal'
    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    Write-Host "START $step"
    try {
        $badChecksum = Join-Path $root 'bad-checksum.txt'
        [IO.File]::WriteAllText($badChecksum, ('0' * 64) + '  ' + $archive[0].Name)
        $refused = $false
        try {
            & $installer -Prefix $prefix -StateDir $state -Archive $archive[0].FullName -ChecksumFile $badChecksum | Out-Null
        } catch {
            if ($_.Exception.Message -ne 'Archive SHA-256 verification failed') { throw }
            $refused = $true
        }
        if (!$refused -or (Test-Path -LiteralPath $prefix)) { throw 'Checksum mismatch was not rejected cleanly' }
        Write-Host "PASS $step ($($elapsed.ElapsedMilliseconds) ms)"
    } catch {
        $failures.Add("$step ($($elapsed.ElapsedMilliseconds) ms): $_")
        Write-Host "FAIL $($failures[$failures.Count - 1])"
    }
    $step = 'install and start'
    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    Write-Host "START $step"
    try {
        & $installer -Prefix $prefix -StateDir $state -Archive $archive[0].FullName -PairedConfig $config | Out-Null
        $command = Join-Path $prefix 'abele-node.cmd'
        Write-Host "PASS $step ($($elapsed.ElapsedMilliseconds) ms)"
    } catch {
        $failures.Add("$step ($($elapsed.ElapsedMilliseconds) ms): $_")
        Write-Host "FAIL $($failures[$failures.Count - 1])"
    }
    $step = 'status'
    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    Write-Host "START $step"
    try {
        & $command status --json | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'status failed' }
        Write-Host "PASS $step ($($elapsed.ElapsedMilliseconds) ms)"
    } catch {
        $failures.Add("$step ($($elapsed.ElapsedMilliseconds) ms): $_")
        Write-Host "FAIL $($failures[$failures.Count - 1])"
    }
    $step = 'client smoke'
    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    Write-Host "START $step"
    try {
        & node (Join-Path $PSScriptRoot 'windows-smoke.mjs') $root
        if ($LASTEXITCODE -ne 0) { throw 'Client smoke failed' }
        Write-Host "PASS $step ($($elapsed.ElapsedMilliseconds) ms)"
    } catch {
        $failures.Add("$step ($($elapsed.ElapsedMilliseconds) ms): $_")
        Write-Host "FAIL $($failures[$failures.Count - 1])"
    }
    $step = 'stop'
    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    Write-Host "START $step"
    try {
        & $command stop --json | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'stop failed' }
        if ((& $command status --json | ConvertFrom-Json).running) { throw 'Node still running after stop' }
        Write-Host "PASS $step ($($elapsed.ElapsedMilliseconds) ms)"
    } catch {
        $failures.Add("$step ($($elapsed.ElapsedMilliseconds) ms): $_")
        Write-Host "FAIL $($failures[$failures.Count - 1])"
    }
    $step = 'restart'
    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    Write-Host "START $step"
    try {
        $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
        $entry = Join-Path $prefix 'launch.mjs'
        $restart = Start-Process -FilePath $node -ArgumentList @(('"' + $entry + '"'), 'start', '--json') -RedirectStandardOutput (Join-Path $root 'restart.stdout') -RedirectStandardError (Join-Path $root 'restart.stderr') -WindowStyle Hidden -PassThru
        $deadline = [DateTime]::UtcNow.AddSeconds(35)
        do {
            if ($restart.HasExited) { throw 'Restart exited' }
            $status = & $command status --json | ConvertFrom-Json
            if ($status.running -and $status.pid -eq $restart.Id -and $status.port) { break }
            Start-Sleep -Milliseconds 250
        } while ([DateTime]::UtcNow -lt $deadline)
        if (!$status.port -or $status.pid -ne $restart.Id) { throw 'Restart failed' }
        if ($status.node_id -ne (Get-Content (Join-Path $root 'node-id'))) { throw 'Node identity changed on restart' }
        Write-Host "PASS $step ($($elapsed.ElapsedMilliseconds) ms)"
    } catch {
        $failures.Add("$step ($($elapsed.ElapsedMilliseconds) ms): $_")
        Write-Host "FAIL $($failures[$failures.Count - 1])"
    }
    $step = 'logon task'
    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    Write-Host "START $step"
    try {
        $task = & $command service enable --json | ConvertFrom-Json
        if ($LASTEXITCODE -ne 0 -or !$task.enabled) { throw 'Logon task registration failed' }
        if (!(& $command service status --json | ConvertFrom-Json).enabled) { throw 'Logon task missing' }
        Write-Host "PASS $step ($($elapsed.ElapsedMilliseconds) ms)"
    } catch {
        $failures.Add("$step ($($elapsed.ElapsedMilliseconds) ms): $_")
        Write-Host "FAIL $($failures[$failures.Count - 1])"
    }
    $step = 'uninstall'
    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    Write-Host "START $step"
    try {
        & $installer -Prefix $prefix -Uninstall | Out-Null
        if (Test-Path -LiteralPath $prefix) { throw 'Deployment remains after uninstall' }
        if ($task -and (Get-ScheduledTask -TaskName $task.task -ErrorAction SilentlyContinue)) { throw 'Logon task remains after uninstall' }
        if (!(Test-Path -LiteralPath (Join-Path $state 'node.sqlite'))) { throw 'Uninstall removed node state' }
        if ($restart -and !$restart.WaitForExit(5000)) { throw 'Daemon process remains after uninstall' }
        Write-Host "PASS $step ($($elapsed.ElapsedMilliseconds) ms)"
    } catch {
        $failures.Add("$step ($($elapsed.ElapsedMilliseconds) ms): $_")
        Write-Host "FAIL $($failures[$failures.Count - 1])"
    }
    if ($failures.Count) { throw ($failures -join [Environment]::NewLine) }
} catch {
    foreach ($log in @((Join-Path $prefix 'stderr.log'), (Join-Path $root 'restart.stderr'))) {
        if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log }
    }
    throw
} finally {
    try {
        if (Test-Path -LiteralPath (Join-Path $prefix 'installation.json')) {
            & $installer -Prefix $prefix -Uninstall | Out-Null
        }
    } finally {
        if ($restart -and !$restart.HasExited) { Stop-Process -Id $restart.Id -ErrorAction SilentlyContinue }
        Remove-Item -LiteralPath $root -Recurse -Force
    }
}
