param(
    [string]$Root = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$resolvedRoot = if ([string]::IsNullOrWhiteSpace($Root)) { [System.IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot)) } else { [System.IO.Path]::GetFullPath($Root) }
$envScript = Join-Path $resolvedRoot 'scripts\agentmemory-env.ps1'
$statePath = Join-Path $resolvedRoot 'data\runtime-state.json'
$installManifestPath = Join-Path $resolvedRoot 'config\install-manifest.json'
$legacyInstallStatePath = Join-Path $resolvedRoot 'config\install-state.json'
$taskRegistrationPath = Join-Path $resolvedRoot 'config\task-registration.json'
. $envScript -Root $resolvedRoot
$servicePorts = Get-AgentMemoryServicePorts -Root $resolvedRoot

$health = $false
try {
    $headers = @{ Authorization = "Bearer $($env:AGENTMEMORY_SECRET)" }
    $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$($servicePorts.rest)/agentmemory/health" -Headers $headers -TimeoutSec 2
    $health = $response.StatusCode -eq 200
}
catch {
    $health = $false
}
$mcpHealth = Test-AgentMemoryMcpHttp -VerifyFailClosed

$listeners = foreach ($line in @(& (Join-Path $env:SystemRoot 'System32\netstat.exe') -ano -p TCP)) {
    if ($line -match '^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$' -and [int]$Matches[2] -in @($servicePorts.rest, $servicePorts.stream, $servicePorts.viewer, $servicePorts.mcp, $servicePorts.engine)) {
        [pscustomobject]@{
            LocalAddress = [string]$Matches[1]
            LocalPort = [int]$Matches[2]
            OwningProcess = [int]$Matches[3]
        }
    }
}

$taskState = $null
$taskName = $null
try {
    $taskRegistration = Get-Content -Encoding UTF8 -Raw -LiteralPath $taskRegistrationPath | ConvertFrom-Json
    $taskName = [string]$taskRegistration.task_name
    Import-Module ScheduledTasks -ErrorAction Stop
    $task = Get-ScheduledTask -TaskPath ([string]$taskRegistration.task_path) -TaskName $taskName -ErrorAction Stop
    $taskState = [string]$task.State
}
catch {
    $taskState = 'unavailable'
}

$runtimeState = $null
$stateFilePresent = Test-Path -LiteralPath $statePath -PathType Leaf
$runtimeStateValid = $false
if ($stateFilePresent) {
    try { $runtimeState = Get-Content -Encoding UTF8 -Raw -LiteralPath $statePath | ConvertFrom-Json } catch { $runtimeState = $null }
    $runtimeStateValid = (
        $null -ne $runtimeState -and
        -not [string]::IsNullOrWhiteSpace([string]$runtimeState.run_id) -and
        -not [string]::IsNullOrWhiteSpace([string]$runtimeState.status) -and
        -not [string]::IsNullOrWhiteSpace([string]$runtimeState.root) -and
        [System.IO.Path]::GetFullPath([string]$runtimeState.root) -eq $resolvedRoot
    )
}
. (Join-Path $PSScriptRoot 'agentmemory-lifecycle.ps1')
$shutdown = $null
try {
    $body = Invoke-RestMethod -Uri "http://127.0.0.1:$($servicePorts.rest)/agentmemory/livez" -Headers @{ Authorization = "Bearer $($env:AGENTMEMORY_SECRET)" } -TimeoutSec 2
    $shutdown = Get-AgentMemoryShutdownSummary -RuntimeState $runtimeState -Body $body
} catch {}
if ($shutdown -and $shutdown.state -cne 'running') { $health = $false }
$stopDelivery = Get-AgentMemoryStopDeliverySummary -RuntimeState $runtimeState
$installManifest = $null
$installManifestPresent = Test-Path -LiteralPath $installManifestPath -PathType Leaf
$installManifestValid = $false
if ($installManifestPresent) {
    try { $installManifest = Get-Content -Encoding UTF8 -Raw -LiteralPath $installManifestPath | ConvertFrom-Json } catch { $installManifest = $null }
    $installManifestValid = (
        $null -ne $installManifest -and
        -not [string]::IsNullOrWhiteSpace([string]$installManifest.install_root) -and
        [System.IO.Path]::GetFullPath([string]$installManifest.install_root) -eq $resolvedRoot -and
        -not [string]::IsNullOrWhiteSpace([string]$installManifest.package_relative_path) -and
        -not [string]::IsNullOrWhiteSpace([string]$installManifest.release_revision) -and
        $null -ne $installManifest.source_hashes
    )
}
function Get-AgentMemoryCurrentRunLogs {
    param([string]$Root, [string]$RunId)
    if ([string]::IsNullOrWhiteSpace($RunId) -or $RunId.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -ge 0) { return }
    foreach ($role in @('engine', 'worker', 'state', 'http')) {
        foreach ($stream in @('stdout', 'stderr')) {
            $name = "$role-$RunId.$stream.log"
            $item = Get-Item -LiteralPath (Join-Path $Root "logs\$name") -ErrorAction SilentlyContinue
            [ordered]@{ name = $name; present = $null -ne $item; bytes = if ($item) { [long]$item.Length } else { 0 } }
        }
    }
}
$runLogs = @()
if ($runtimeState -and $runtimeState.run_id) { $runLogs = @(Get-AgentMemoryCurrentRunLogs $resolvedRoot $runtimeState.run_id) }

[ordered]@{
    healthy = $health -and $mcpHealth -and $runtimeStateValid -and $installManifestValid
    shutdown = $shutdown
    shutdown_delivery = $stopDelivery
    service_healthy = $health
    mcp_http_healthy = $mcpHealth
    state_file_present = $stateFilePresent
    runtime_state_valid = $runtimeStateValid
    install_manifest_present = $installManifestPresent
    install_manifest_valid = $installManifestValid
    task_registration_present = Test-Path -LiteralPath $taskRegistrationPath -PathType Leaf
    scheduled_task_name = $taskName
    scheduled_task_state = $taskState
    run_id = if ($runtimeState) { [string]$runtimeState.run_id } else { $null }
    runtime_status = if ($runtimeState) { [string]$runtimeState.status } else { $null }
    active_package = if ($installManifest) { [string]$installManifest.package_relative_path } else { $null }
    release_revision = if ($installManifest) { [string]$installManifest.release_revision } else { $null }
    install_manifest_verified_at_utc = if ($installManifest -and $installManifest.PSObject.Properties['verified_at_utc'] -and $null -ne $installManifest.verified_at_utc) {
        $verifiedAt = $installManifest.verified_at_utc
        if ($verifiedAt -is [DateTime] -or $verifiedAt -is [DateTimeOffset]) { $verifiedAt.ToUniversalTime().ToString('o', [Globalization.CultureInfo]::InvariantCulture) }
        else { [string]$verifiedAt }
    } else { $null }
    legacy_install_state_present = Test-Path -LiteralPath $legacyInstallStatePath -PathType Leaf
    child_log_policy = 'quiet; zero-byte stream logs mean the child emitted no console output'
    current_run_logs = $runLogs
    listeners = @($listeners)
} | ConvertTo-Json -Depth 7
