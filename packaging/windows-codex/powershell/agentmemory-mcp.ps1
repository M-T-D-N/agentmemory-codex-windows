param(
    [string]$Root = '',
    [string]$NodePath = '',
    [switch]$ValidateOnly,
    [switch]$EvidenceUtf8,
    [string]$EvidenceIdentityPath = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if ($EvidenceUtf8 -or -not [string]::IsNullOrWhiteSpace($EvidenceIdentityPath)) {
    . (Join-Path $PSScriptRoot 'agentmemory-evidence.ps1')
    Initialize-AgentMemoryEvidenceCapture -Utf8:$EvidenceUtf8 -IdentityPath $EvidenceIdentityPath
}

. (Join-Path $PSScriptRoot 'agentmemory-layout.ps1')
$layout = Resolve-AgentMemoryLayout -Root $Root -NodePath $NodePath
$resolvedRoot = $layout.Root
$NodePath = $layout.NodePath
$envScript = Join-Path $resolvedRoot 'scripts\agentmemory-env.ps1'
$lifecycleScript = Join-Path $resolvedRoot 'scripts\agentmemory-lifecycle.ps1'
$daemonScript = Join-Path $resolvedRoot 'scripts\agentmemory-daemon.ps1'
$taskScript = Join-Path $resolvedRoot 'scripts\agentmemory-task.ps1'
$taskRegistrationPath = Join-Path $resolvedRoot 'config\task-registration.json'
$ownerMarkerPath = Join-Path $resolvedRoot '.agentmemory-install-owner.json'
$officialCliPath = Join-Path $layout.PackageRoot 'dist\cli.mjs'
$hiddenLauncherPath = Join-Path $resolvedRoot 'bin\agentmemory-hidden-launcher.exe'
$startupLockPath = Join-Path $resolvedRoot 'data\startup.lock'
$servicePorts = Get-AgentMemoryServicePorts -Root $resolvedRoot
$reservedPorts = @($servicePorts.rest, $servicePorts.stream, $servicePorts.viewer, $servicePorts.mcp, $servicePorts.engine)

foreach ($requiredFile in @($envScript, $lifecycleScript, $daemonScript, $taskScript, $taskRegistrationPath, $ownerMarkerPath, $officialCliPath, $hiddenLauncherPath, $NodePath)) {
    if (-not (Test-Path -LiteralPath $requiredFile -PathType Leaf)) {
        [Console]::Error.WriteLine("Required AgentMemory file is missing: $requiredFile")
        exit 1
    }
}
try {
    . $envScript -Root $resolvedRoot
    . $lifecycleScript
}
catch {
    [Console]::Error.WriteLine("AgentMemory environment initialization failed: $($_.Exception.Message)")
    exit 1
}

function Get-ReservedConnections {
    param([int[]]$OwnedProcessIds = @())
    $netstatPath = Join-Path $env:SystemRoot 'System32\netstat.exe'
    $connections = foreach ($line in @(& $netstatPath -ano)) {
        if ($line -match '^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$') {
            $port = [int]$Matches[2]
            if ($port -in $reservedPorts -or [int]$Matches[3] -in $OwnedProcessIds) {
                [pscustomobject]@{
                    LocalAddress = [string]$Matches[1]
                    LocalPort = $port
                    OwningProcess = [int]$Matches[3]
                }
            }
        }
    }
    return @($connections)
}

function Test-AgentMemoryHealth {
    try {
        $headers = @{ Authorization = "Bearer $($env:AGENTMEMORY_SECRET)" }
        $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$($servicePorts.rest)/agentmemory/health" -Headers $headers -TimeoutSec 2
        return $response.StatusCode -eq 200
    }
    catch {
        return $false
    }
}

function Test-IPv4LoopbackAddress {
    param([Parameter(Mandatory = $true)][string]$Address)
    $parsed = $null
    if (-not [System.Net.IPAddress]::TryParse($Address, [ref]$parsed)) { return $false }
    if ($parsed.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) { return $false }
    return $parsed.GetAddressBytes()[0] -eq 127
}

function Test-OwnedListenerPorts($State) {
    $owned=@($State.daemon.pid,$State.engine.pid,$State.worker.pid,$State.state_worker.pid,$State.http_worker.pid)
    $connections=@(Get-ReservedConnections -OwnedProcessIds $owned)
    foreach ($connection in $Connections) {
        $expectedPid = if ($connection.LocalPort -in @($servicePorts.viewer, $servicePorts.mcp)) { $state.worker.pid } elseif ($connection.LocalPort -eq $servicePorts.rest) { $state.http_worker.pid } else { $state.engine.pid }
        if (-not (Test-IPv4LoopbackAddress -Address $connection.LocalAddress) -or $connection.LocalPort -notin $reservedPorts -or $connection.OwningProcess -ne $expectedPid) { return $false }
    }
    foreach ($port in @($servicePorts.rest, $servicePorts.stream, $servicePorts.engine, $servicePorts.mcp)) {
        if (-not @($Connections | Where-Object { $_.LocalPort -eq $port })) { return $false }
    }
    return $true
}

function Test-OwnedServiceConnections {
    try {
        $statePath = Join-Path $resolvedRoot 'data\runtime-state.json'
        $state = Get-Content -Encoding UTF8 -Raw -LiteralPath $statePath | ConvertFrom-Json
        if ($state.schema_version -ne 2 -or $state.status -ne 'active' -or [string]$state.root -ine $resolvedRoot -or -not $state.run_id) { return $false }
        $expectedPaths = @{
            daemon = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
            engine = Join-Path $resolvedRoot 'bin\iii.exe'
            state_worker = Join-Path $resolvedRoot 'bin\iii-state.exe'
            http_worker = Join-Path $resolvedRoot 'bin\iii-http.exe'
            worker = $NodePath
        }
        if ([string]$state.daemon.script_path -ine $daemonScript) { return $false }
        foreach ($role in @('daemon', 'engine', 'state_worker', 'http_worker', 'worker')) {
            $identity = $state.$role
            if ([int]$identity.pid -le 0 -or [string]$identity.executable_path -ine $expectedPaths[$role]) { return $false }
            $process = Get-Process -Id ([int]$identity.pid) -ErrorAction Stop
            try {
                $observed = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$identity.pid)" -ErrorAction Stop
                if ($process.HasExited -or [string]$process.Path -ine $expectedPaths[$role] -or
                    $process.StartTime.ToUniversalTime().Ticks -ne ([DateTimeOffset]$identity.creation_date).UtcDateTime.Ticks -or
                    [int]$observed.ParentProcessId -ne [int]$identity.parent_pid) { return $false }
                if ($role -ne 'daemon') {
                    if ([int]$identity.parent_pid -ne [int]$state.daemon.pid) { return $false }
                    $arguments = if ($role -eq 'engine') {
                        @('--config', (Join-Path $resolvedRoot 'data\iii-config.managed.yaml'), '--no-update-check')
                    } elseif ($role -eq 'state_worker') {
                        @('--url', "ws://127.0.0.1:$($servicePorts.engine)")
                    } elseif ($role -eq 'http_worker') {
                        @('--url', "ws://127.0.0.1:$($servicePorts.engine)", '--config', (Join-Path $resolvedRoot 'data\iii-http.managed.yaml'))
                    } else { @((Join-Path $resolvedRoot 'bin\agentmemory-worker.mjs'), '--no-engine', '--tools', 'all', '--port', [string]$servicePorts.rest) }
                    $expectedCommand = ((@('"' + $expectedPaths[$role] + '"') + $arguments) -join ' ')
                    if ([string]$identity.expected_command_line -cne $expectedCommand -or
                        [string]$observed.CommandLine -cne [string]$identity.command_line) { return $false }
                }
            } finally { $process.Dispose() }
        }
        $launcher = Get-Process -Id ([int]$state.daemon.parent_pid) -ErrorAction Stop
        try { if ($launcher.HasExited -or [string]$launcher.Path -ine $hiddenLauncherPath) { return $false } }
        finally { $launcher.Dispose() }
        if (!(Test-OwnedListenerPorts $state)) { return $false }
        $current = Get-Content -Encoding UTF8 -Raw -LiteralPath $statePath | ConvertFrom-Json
        return $current.status -eq 'active' -and $current.root -ieq $resolvedRoot -and $current.run_id -ceq $state.run_id
    } catch { return $false }
}

function Test-ServiceReady {
    try {
        if (!(Test-OwnedServiceConnections)) { return $false }
        if (-not (Test-AgentMemoryHealth)) {
            return $false
        }
        if (-not (Test-AgentMemoryMcpHttp)) {
            return $false
        }
        return $true
    }
    catch {
        return $false
    }
}

function Wait-ServiceReady {
    param([int]$TimeoutSeconds)
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    do {
        if (Test-ServiceReady) {
            return $true
        }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    return $false
}

function Wait-CodexConsumerPresent {
    param([int]$TimeoutSeconds)
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    do {
        try {
            $consumer = Get-AgentMemoryConsumerState -Root $resolvedRoot -LeaseState ([pscustomobject]@{State='Absent'; ActiveCount=0; StaleCount=0})
        }
        catch {
            $consumer = [pscustomobject]@{ State = 'Unknown' }
        }
        if ($consumer.State -eq 'Present') { return $consumer }
        if ($consumer.State -eq 'Unknown' -and (Test-ServiceReady)) { return $consumer }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    return $null
}

function Get-XmlChildText {
    param(
        [AllowNull()][System.Xml.XmlNode]$Node,
        [Parameter(Mandatory = $true)][string]$Name
    )
    if ($null -eq $Node) { return '' }
    $child = $Node.SelectSingleNode("./*[local-name()='$Name']")
    if ($null -eq $child) { return '' }
    return [string]$child.InnerText
}

function Assert-OwnedScheduledTaskRegistration {
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    $ownerSid = $identity.User.Value
    $ownerMarker = Get-Content -Encoding UTF8 -Raw -LiteralPath $ownerMarkerPath | ConvertFrom-Json
    $registration = Get-Content -Encoding UTF8 -Raw -LiteralPath $taskRegistrationPath | ConvertFrom-Json
    Assert-AgentMemoryTaskRegistration -Root $resolvedRoot -OwnerSid $ownerSid -InstallNonce ([string]$ownerMarker.install_nonce) -Kind daemon -Registration $registration
    $expectedName = [string]$registration.task_name
    $expectedDescription = "OpenAI Codex AgentMemory daemon; install_nonce=$([string]$ownerMarker.install_nonce)"
    $expectedArguments = 'task'

    $schtasksPath = Join-Path $env:SystemRoot 'System32\schtasks.exe'
    $taskXmlText = @(& $schtasksPath /Query /TN "\$expectedName" /XML ONE 2>$null)
    if ($LASTEXITCODE -ne 0 -or $taskXmlText.Count -eq 0) {
        throw 'The installed AgentMemory scheduled task could not be read for ownership verification.'
    }
    try {
        [xml]$taskXml = $taskXmlText -join [Environment]::NewLine
    }
    catch {
        throw 'The installed AgentMemory scheduled task returned invalid XML.'
    }
    $principals = @($taskXml.SelectNodes('/*[local-name()="Task"]/*[local-name()="Principals"]/*[local-name()="Principal"]'))
    $actionNodes = @($taskXml.SelectNodes('/*[local-name()="Task"]/*[local-name()="Actions"]/*'))
    $actions = @($actionNodes | Where-Object { $_.LocalName -eq 'Exec' })
    $triggers = @($taskXml.SelectNodes('/*[local-name()="Task"]/*[local-name()="Triggers"]/*'))
    $registrationInfoNode = $taskXml.SelectSingleNode('/*[local-name()="Task"]/*[local-name()="RegistrationInfo"]')
    $settingsNode = $taskXml.SelectSingleNode('/*[local-name()="Task"]/*[local-name()="Settings"]')
    $restartNode = if ($settingsNode) { $settingsNode.SelectSingleNode("./*[local-name()='RestartOnFailure']") } else { $null }
    $description = Get-XmlChildText -Node $registrationInfoNode -Name 'Description'
    $principalUserId = if ($principals.Count -eq 1) { Get-XmlChildText -Node $principals[0] -Name 'UserId' } else { '' }
    $principalSid = if ($principalUserId) { Resolve-AgentMemoryTaskPrincipalSid -UserId $principalUserId } else { $null }
    $logonType = if ($principals.Count -eq 1) { Get-XmlChildText -Node $principals[0] -Name 'LogonType' } else { '' }
    $runLevel = if ($principals.Count -eq 1) { Get-XmlChildText -Node $principals[0] -Name 'RunLevel' } else { '' }
    $executionLimit = Get-XmlChildText -Node $settingsNode -Name 'ExecutionTimeLimit'
    $restartInterval = Get-XmlChildText -Node $restartNode -Name 'Interval'
    $restartCount = Get-XmlChildText -Node $restartNode -Name 'Count'
    $allowDemandStart = Get-XmlChildText -Node $settingsNode -Name 'AllowStartOnDemand'
    $multipleInstances = Get-XmlChildText -Node $settingsNode -Name 'MultipleInstancesPolicy'
    $actionCommand = if ($actions.Count -eq 1) { Get-XmlChildText -Node $actions[0] -Name 'Command' } else { '' }
    $actionArguments = if ($actions.Count -eq 1) { Get-XmlChildText -Node $actions[0] -Name 'Arguments' } else { '' }
    $actionWorkingDirectory = if ($actions.Count -eq 1) { Get-XmlChildText -Node $actions[0] -Name 'WorkingDirectory' } else { '' }
    if (
        $description -ne $expectedDescription -or
        $principals.Count -ne 1 -or
        $actionNodes.Count -ne 1 -or
        $actions.Count -ne 1 -or
        [System.IO.Path]::GetFullPath($actionCommand) -ne $hiddenLauncherPath -or
        $actionArguments -ne $expectedArguments -or
        [System.IO.Path]::GetFullPath($actionWorkingDirectory) -ne $resolvedRoot -or
        $triggers.Count -ne 0 -or
        $principalSid -ne $ownerSid -or
        $logonType -notin @('Interactive', 'InteractiveToken') -or
        $runLevel -notin @('', 'Limited', 'LeastPrivilege') -or
        $multipleInstances -ne 'IgnoreNew' -or
        $executionLimit -notin @('00:00:00', 'PT0S') -or
        [int]$restartCount -ne 3 -or
        $restartInterval -notin @('00:01:00', 'PT1M') -or
        $allowDemandStart -notin @('', 'true', 'True')
    ) {
        throw 'The installed AgentMemory scheduled task failed its ownership or least-privilege checks.'
    }
}

function Get-OwnedScheduledTask {
    Import-Module ScheduledTasks -ErrorAction Stop
    $ownerSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $ownerMarker = Get-Content -Encoding UTF8 -Raw -LiteralPath $ownerMarkerPath | ConvertFrom-Json
    $registration = Get-Content -Encoding UTF8 -Raw -LiteralPath $taskRegistrationPath | ConvertFrom-Json
    Assert-AgentMemoryTaskRegistration -Root $resolvedRoot -OwnerSid $ownerSid -InstallNonce ([string]$ownerMarker.install_nonce) -Kind daemon -Registration $registration
    $task = Get-ScheduledTask -TaskPath ([string]$registration.task_path) -TaskName ([string]$registration.task_name) -ErrorAction Stop
    return Assert-AgentMemoryScheduledTaskOwnership -Root $resolvedRoot -OwnerSid $ownerSid -InstallNonce ([string]$ownerMarker.install_nonce) -Kind daemon -Registration $registration -Task $task
}

$initialConsumer = Wait-CodexConsumerPresent -TimeoutSeconds 10
if (-not $initialConsumer) {
    [Console]::Error.WriteLine('AgentMemory startup was withheld because no trusted running Windows Codex app was found.')
    exit 1
}

$startupLock = $null
try {
    $lockDeadline = [DateTime]::UtcNow.AddSeconds(60)
    do {
        try {
            $startupLock = [System.IO.File]::Open(
                $startupLockPath,
                [System.IO.FileMode]::OpenOrCreate,
                [System.IO.FileAccess]::ReadWrite,
                [System.IO.FileShare]::None
            )
        }
        catch [System.IO.IOException] {
            Start-Sleep -Milliseconds 250
        }
    } while (-not $startupLock -and [DateTime]::UtcNow -lt $lockDeadline)
    if (-not $startupLock) {
        throw 'Timed out waiting for the AgentMemory startup file lock.'
    }
    try {
        $consumerRecheck = Get-AgentMemoryConsumerState -Root $resolvedRoot -LeaseState ([pscustomobject]@{State='Absent'; ActiveCount=0; StaleCount=0})
    }
    catch {
        $consumerRecheck = [pscustomobject]@{ State = 'Unknown' }
    }
    if ($consumerRecheck.State -ne 'Present' -and -not ($consumerRecheck.State -eq 'Unknown' -and (Test-ServiceReady))) {
        throw 'AgentMemory startup was withheld because the trusted Windows Codex app exited or became indeterminate.'
    }
    Assert-OwnedScheduledTaskRegistration
    if (-not (Test-ServiceReady)) {
        $drainDeadline = [DateTime]::UtcNow.AddSeconds(3)
        do {
            $occupiedPorts = @(Get-ReservedConnections)
            if ($occupiedPorts.Count -eq 0 -or (Test-ServiceReady)) {
                break
            }
            Start-Sleep -Milliseconds 250
        } while ([DateTime]::UtcNow -lt $drainDeadline)

        if (-not (Test-ServiceReady)) {
            $occupiedPorts = @(Get-ReservedConnections)
            if ($occupiedPorts.Count -eq 0) {
                $ownedTask = Get-OwnedScheduledTask
                Start-ScheduledTask -InputObject $ownedTask -ErrorAction Stop
            }
            if (-not (Wait-ServiceReady -TimeoutSeconds 45)) {
                if ($occupiedPorts.Count -gt 0) {
                    throw "AgentMemory did not become owned and ready while reserved ports were occupied ($($occupiedPorts.LocalPort -join ', ')); manual inspection is required."
                }
                $failureDetail = $null
                $statePath = Join-Path $resolvedRoot 'data\runtime-state.json'
                try {
                    $runtimeState = Get-Content -Encoding UTF8 -Raw -LiteralPath $statePath | ConvertFrom-Json
                    if ([string]$runtimeState.status -eq 'failed' -and $runtimeState.error_message) {
                        $failureDetail = [string]$runtimeState.error_message
                    }
                }
                catch {}
                if ($failureDetail) {
                    throw "AgentMemory scheduled task did not start: $failureDetail"
                }
                throw 'AgentMemory scheduled task did not become ready.'
            }
        }
    }
}
catch {
    [Console]::Error.WriteLine("AgentMemory startup failed: $($_.Exception.Message)")
    exit 1
}
finally {
    if ($startupLock) {
        $startupLock.Dispose()
    }
}

if ($ValidateOnly) {
    exit 0
}

& $NodePath $officialCliPath mcp --no-engine --tools all
exit $LASTEXITCODE
