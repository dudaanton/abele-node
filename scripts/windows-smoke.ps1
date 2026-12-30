$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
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
    if (!$command) { throw ($failures -join [Environment]::NewLine) }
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
        $status = $null
        do {
            if ($restart.HasExited) { throw 'Restart exited' }
            $status = & $command status --json | ConvertFrom-Json
            if ($LASTEXITCODE -ne 0) { throw 'Status failed during restart' }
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
    $step = 'in-place update and rollback'
    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    Write-Host "START $step"
    try {
        $beforeUpdate = & $command status --json | ConvertFrom-Json
        $afterUpdate = & $installer -Prefix $prefix -Archive $archive[0].FullName
        if (!$afterUpdate.running -or $beforeUpdate.node_id -ne $afterUpdate.node_id) {
            throw 'Update lost node identity'
        }
        if (!(& $command service status --json | ConvertFrom-Json).enabled) { throw 'Update lost logon task' }

        $broken = Join-Path $root 'broken'
        $brokenCli = Join-Path $broken 'packages/node-daemon/dist'
        New-Item -ItemType Directory -Path $brokenCli -Force | Out-Null
        [IO.File]::WriteAllText((Join-Path $brokenCli 'cli.js'), 'process.exit(process.argv.includes("--help") ? 0 : 1)')
        $brokenArchive = Join-Path $root 'abele-node-0.0.0-win32-x64.tar.gz'
        & tar.exe -czf $brokenArchive -C $broken .
        if ($LASTEXITCODE -ne 0) { throw 'Broken archive fixture failed' }
        $checksum = Join-Path $root 'broken-checksum.txt'
        [IO.File]::WriteAllText($checksum, (Get-FileHash -LiteralPath $brokenArchive -Algorithm SHA256).Hash +
            '  ' + (Split-Path -Leaf $brokenArchive))
        $rejected = $false
        try {
            & $installer -Prefix $prefix -Archive $brokenArchive -ChecksumFile $checksum | Out-Null
        } catch {
            $rejected = $true
        }
        if (!$rejected) { throw 'Broken deployment was accepted' }
        $rolledBack = & $command status --json | ConvertFrom-Json
        if (!$rolledBack.running -or $rolledBack.node_id -ne $beforeUpdate.node_id -or
            $rolledBack.pid -eq $afterUpdate.pid) { throw 'Previous runtime was not restarted' }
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
    } catch {
        Write-Warning "Cleanup uninstall failed: $_"
    } finally {
        if ($restart -and !$restart.HasExited) { Stop-Process -Id $restart.Id -ErrorAction SilentlyContinue }
        Remove-Item -LiteralPath $root -Recurse -Force
    }
}
