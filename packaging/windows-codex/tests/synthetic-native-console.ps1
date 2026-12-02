param([Parameter(Mandatory=$true)][string]$TestRoot)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($TestRoot)
if (Test-Path -LiteralPath $root) { throw 'Synthetic root already exists' }
$bin = Join-Path $root 'bin'
$logs = Join-Path $root 'logs'
$null = New-Item -ItemType Directory -Path $bin
$null = New-Item -ItemType Directory -Path $logs
$csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$helper = Join-Path $bin 'agentmemory-native-worker.exe'
$src = Join-Path (Split-Path -Parent $PSScriptRoot) 'launcher\AgentMemoryNativeWorker.cs'
& $csc /nologo /target:winexe /optimize+ "/out:$helper" $src
if ($LASTEXITCODE) { throw "Native helper compiler exit $LASTEXITCODE" }
& $csc /nologo /target:exe /optimize+ "/out:$bin\iii.exe" (Join-Path $PSScriptRoot 'fixtures\native-console-child.cs')
if ($LASTEXITCODE) { throw "Probe compiler exit $LASTEXITCODE" }
foreach ($file in @('iii-state.exe','iii-http.exe')) { Copy-Item -LiteralPath "$bin\iii.exe" -Destination (Join-Path $bin $file) }
$null = [Reflection.Assembly]::LoadFrom($helper)
# Reproduce a hidden daemon that inherits Ctrl+C ignore, regardless of its caller.
$null = [Reflection.Assembly]::LoadFrom((Join-Path $bin 'iii.exe'))
if (![NativeConsoleProbe]::IgnoreCtrlCInTestParent()) { throw 'Could not set the test parent console state' }
$roles = @('engine','state','http')
$owned = @{}
$previous = $env:AGENTMEMORY_TEST_PARENT_ONLY
$env:AGENTMEMORY_TEST_PARENT_ONLY = 'synthetic-probe'
$run = [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ')
$sentinel = [IO.FileStream]::new((Join-Path $root 'parent-only.handle'),[IO.FileMode]::CreateNew,[IO.FileAccess]::ReadWrite,([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Inheritable))
function Assert-Refusal([string]$File,[string]$Command,[int]$Expected) {
    $si = [Diagnostics.ProcessStartInfo]::new($File, $Command)
    $si.UseShellExecute = $false
    $si.CreateNoWindow = $true
    $testProcess = [Diagnostics.Process]::Start($si)
    try {
        if (!$testProcess.WaitForExit(4000) -or $testProcess.ExitCode -ne $Expected) { throw "Expected refusal $Expected from $Command" }
    } finally { $testProcess.Dispose() }
}
try {
    foreach ($role in $roles) {
        $owned[$role] = [AgentMemoryCodex.NativeWorker]::Start($role,$run,[string[]]@($role,[string]$sentinel.SafeFileHandle.DangerousGetHandle().ToInt64()))
        $child = $owned[$role].Process
        $log = Join-Path $logs "$role-$run.stdout.log"
        $until = [DateTime]::UtcNow.AddSeconds(5)
        while (!(Select-String -Quiet -SimpleMatch READY -LiteralPath $log)) {
            if ($child.HasExited) { throw "$role exited $($child.ExitCode) before ready" }
            if ([DateTime]::UtcNow -gt $until) { throw "$role never became ready" }
            Start-Sleep -Milliseconds 50
        }
    }
    $engine = $owned.engine.Process
    $birth = $engine.StartTime.ToUniversalTime().ToFileTimeUtc()
    Assert-Refusal $helper "stop http $($engine.Id) $birth" 65
    Assert-Refusal $helper "stop engine $($engine.Id) $($birth + 1)" 65
    Assert-Refusal (Join-Path $bin 'iii.exe') "forward stop engine $($engine.Id) $birth" 65
    $additional = [Diagnostics.ProcessStartInfo]::new((Join-Path $bin 'iii.exe'), "join $($engine.Id)")
    $additional.UseShellExecute = $false
    $additional.CreateNoWindow = $true
    $additional.RedirectStandardInput = $additional.RedirectStandardOutput = $true
    $member = [Diagnostics.Process]::Start($additional)
    try {
        $ready = $member.StandardOutput.ReadLineAsync()
        if (!$ready.Wait(3000) -or $ready.Result -ne 'ATTACHED') { throw 'Shared-console fixture did not attach' }
        Assert-Refusal $helper "stop engine $($engine.Id) $birth" 67
    } finally {
        $member.StandardInput.Close()
        try { if (!$member.WaitForExit(12000)) { throw 'Shared-console fixture still running' }
              if ($member.ExitCode -ne 0) { throw "Shared-console fixture exit $($member.ExitCode)" } }
        finally { $member.Dispose() }
    }
    $liveDisposeRejected = $false
    try { $owned.engine.Dispose() } catch { $liveDisposeRejected = $true }
    if (!$liveDisposeRejected) { throw 'Live native worker disposal accepted' }
    foreach ($role in @('http','state','engine')) {
        $item = $owned[$role]
        if ($item.Process.HasExited) { throw "$role received another console's stop" }
        $item.RequestManagedShutdown()
        if (!$item.Process.WaitForExit(5000)) { throw "$role still alive after signal" }
        if ($item.Process.ExitCode -ne 0) { throw "$role exited $($item.Process.ExitCode) after signal" }
        $item.RequestManagedShutdown()
        if (!(Select-String -Quiet -SimpleMatch STARTED -LiteralPath (Join-Path $logs "$role-$run.stderr.log"))) { throw "$role stderr misrouted" }
        if (!(Select-String -Quiet -SimpleMatch CTRL_C -LiteralPath (Join-Path $logs "$role-$run.stdout.log"))) { throw "$role missed Ctrl+C" }
    }
    $reject = [AgentMemoryCodex.NativeWorker]::Start('state',[DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ'),[string[]]@('state','reject'))
    try {
        if (!$reject.Process.WaitForExit(4000) -or $reject.Process.ExitCode -ne 19 -or $reject.ManagedShutdownRequested) { throw 'Natural startup refusal was lost' }
        $rejectedStop = $false
        try { $reject.RequestManagedShutdown() } catch { $rejectedStop = $true }
        if (!$rejectedStop) { throw 'Already exited process accepted a stop request' }
    } finally {
        if (!$reject.Process.HasExited) { $reject.RequestManagedShutdown(); [void]$reject.Process.WaitForExit(22000) }
        if ($reject.Process.HasExited) { $reject.Dispose(); $reject.Dispose() }
    }
    Write-Output 'PASS three private consoles, wrong-role refusal, scoped Ctrl+C, native exit codes and child environment'
} finally {
    $sentinel.Dispose()
    foreach ($item in $owned.Values) {
        if (!$item.Process.HasExited -and !$item.ManagedShutdownRequested) { try { $item.RequestManagedShutdown() } catch { Write-Warning $_.Exception.Message } }
        if ($item.Process.WaitForExit(22000)) { $item.Dispose() }
    }
    [Environment]::SetEnvironmentVariable('AGENTMEMORY_TEST_PARENT_ONLY',$previous,'Process')
}
