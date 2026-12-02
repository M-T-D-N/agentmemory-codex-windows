param(
    [string]$Root = '',
    [string]$NodePath = '',
    [int]$LauncherPid = 0,
    [ValidateRange(2, 60)][int]$CodexExitGraceSeconds = 5,
    [ValidateRange(1, 30)][int]$ConsumerProbeSeconds = 5,
    [ValidateRange(10, 300)][int]$LeaseDiagnosticSeconds = 30
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

. (Join-Path $PSScriptRoot 'agentmemory-layout.ps1')
$layout = Resolve-AgentMemoryLayout -Root $Root -NodePath $NodePath
$resolvedRoot = $layout.Root
$NodePath = $layout.NodePath
$envScript = Join-Path $resolvedRoot 'scripts\agentmemory-env.ps1'
$lifecycleScript = Join-Path $resolvedRoot 'scripts\agentmemory-lifecycle.ps1'
$enginePath = Join-Path $resolvedRoot 'bin\iii.exe'
$engineConfig = Join-Path $resolvedRoot 'data\iii-config.managed.yaml'
$httpConfig = Join-Path $resolvedRoot 'data\iii-http.managed.yaml'
$nativeSupervisor = Join-Path $resolvedRoot 'bin\agentmemory-native-worker.exe'
$servicesConfig = Join-Path $resolvedRoot 'bin\managed-services.mjs'
$installManifestPath = Join-Path $resolvedRoot 'config\install-manifest.json'
$workerWrapper = Join-Path $resolvedRoot 'bin\agentmemory-worker.mjs'
$workerCli = Join-Path $layout.PackageRoot 'dist\cli.mjs'
$statePath = Join-Path $resolvedRoot 'data\runtime-state.json'
$stopPath = Join-Path $resolvedRoot 'data\stop-request.json'
$startupLockPath = Join-Path $resolvedRoot 'data\startup.lock'
$logsPath = Join-Path $resolvedRoot 'logs'
$servicePorts = Get-AgentMemoryServicePorts -Root $resolvedRoot
$reservedPorts = @($servicePorts.rest, $servicePorts.stream, $servicePorts.viewer, $servicePorts.mcp, $servicePorts.engine)

foreach ($requiredFile in @($envScript, $lifecycleScript, $enginePath, $nativeSupervisor, $servicesConfig, (Join-Path $resolvedRoot 'bin\iii-state.exe'), (Join-Path $resolvedRoot 'bin\iii-http.exe'), $installManifestPath, $NodePath, $workerWrapper, $workerCli)) {
    if (-not (Test-Path -LiteralPath $requiredFile -PathType Leaf)) {
        throw "Required AgentMemory file is missing: $requiredFile"
    }
}
foreach ($directory in @((Join-Path $resolvedRoot 'data'), (Join-Path $resolvedRoot 'home'), $logsPath)) {
    [void](New-Item -ItemType Directory -Path $directory -Force)
}

. $envScript -Root $resolvedRoot
. $lifecycleScript

if (-not ('AgentMemory.NativeProcessIdentity' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace AgentMemory {
    public static class NativeProcessIdentity {
        [StructLayout(LayoutKind.Sequential)]
        private struct ProcessBasicInformation {
            public IntPtr Reserved1;
            public IntPtr PebBaseAddress;
            public IntPtr Reserved2_0;
            public IntPtr Reserved2_1;
            public IntPtr UniqueProcessId;
            public IntPtr InheritedFromUniqueProcessId;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct UnicodeString {
            public UInt16 Length;
            public UInt16 MaximumLength;
            public IntPtr Buffer;
        }

        [DllImport("ntdll.dll")]
        private static extern int NtQueryInformationProcess(
            IntPtr processHandle,
            int processInformationClass,
            IntPtr processInformation,
            int processInformationLength,
            out int returnLength);

        public static int GetParentProcessId(IntPtr processHandle) {
            int size = Marshal.SizeOf(typeof(ProcessBasicInformation));
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try {
                int returned;
                int status = NtQueryInformationProcess(processHandle, 0, buffer, size, out returned);
                if (status != 0) throw new Win32Exception(status, "NtQueryInformationProcess(ProcessBasicInformation) failed");
                ProcessBasicInformation info = (ProcessBasicInformation)Marshal.PtrToStructure(buffer, typeof(ProcessBasicInformation));
                return info.InheritedFromUniqueProcessId.ToInt32();
            }
            finally {
                Marshal.FreeHGlobal(buffer);
            }
        }

        public static string GetCommandLine(IntPtr processHandle) {
            int required;
            NtQueryInformationProcess(processHandle, 60, IntPtr.Zero, 0, out required);
            if (required <= 0) throw new InvalidOperationException("Could not determine the process command-line buffer size.");
            IntPtr buffer = Marshal.AllocHGlobal(required);
            try {
                int returned;
                int status = NtQueryInformationProcess(processHandle, 60, buffer, required, out returned);
                if (status != 0) throw new Win32Exception(status, "NtQueryInformationProcess(ProcessCommandLineInformation) failed");
                UnicodeString value = (UnicodeString)Marshal.PtrToStructure(buffer, typeof(UnicodeString));
                return Marshal.PtrToStringUni(value.Buffer, value.Length / 2);
            }
            finally {
                Marshal.FreeHGlobal(buffer);
            }
        }
    }

    public sealed class NoWindowProcess : IDisposable {
        private readonly StreamWriter output;
        private readonly StreamWriter error;
        private readonly object outputLock = new object();
        private readonly object errorLock = new object();
        private bool disposed;

        public Process Process { get; private set; }

        private NoWindowProcess(Process process, StreamWriter output, StreamWriter error) {
            this.Process = process;
            this.output = output;
            this.error = error;
        }

        private StreamWriter managedInput;
        private IntPtr managedInputHandle;
        public bool ManagedShutdownRequested { get; private set; }
        public Exception StartupError { get; private set; }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint GetFileType(IntPtr handle);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetHandleInformation(IntPtr handle, out uint flags);

        private static IntPtr ValidateManagedInput(StreamWriter input) {
            var stream = input.BaseStream as FileStream;
            if (stream == null) throw new InvalidOperationException("Managed stdin is not an owned file stream.");
            IntPtr handle = stream.SafeFileHandle.DangerousGetHandle();
            uint flags;
            if (handle == IntPtr.Zero || handle == new IntPtr(-1) ||
                GetFileType(handle) != 3 || !GetHandleInformation(handle, out flags) ||
                (flags & 1) != 0) {
                throw new InvalidOperationException("Managed stdin must be a non-inheritable parent pipe writer.");
            }
            return handle;
        }

        public void RequestManagedShutdown() {
            if (ManagedShutdownRequested) return;
            if (managedInput == null || Process.HasExited) {
                throw new InvalidOperationException("The live managed child input is unavailable.");
            }
            if (ValidateManagedInput(managedInput) != managedInputHandle) {
                throw new InvalidOperationException("The managed child input handle changed.");
            }
            managedInput.Close();
            ManagedShutdownRequested = true;
        }

        public static NoWindowProcess Start(string filePath, string[] arguments, string workingDirectory, string outputPath, string errorPath, bool managedEngineInput = false) {
            StreamWriter output = null;
            StreamWriter error = null;
            Process process = null;
            NoWindowProcess launched = null;
            bool started = false;
            try {
                output = new StreamWriter(new FileStream(outputPath, FileMode.CreateNew, FileAccess.Write, FileShare.Read), new UTF8Encoding(false));
                error = new StreamWriter(new FileStream(errorPath, FileMode.CreateNew, FileAccess.Write, FileShare.Read), new UTF8Encoding(false));
                output.AutoFlush = true;
                error.AutoFlush = true;
                var start = new ProcessStartInfo {
                    FileName = filePath,
                    Arguments = BuildArguments(arguments),
                    WorkingDirectory = workingDirectory,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden,
                    ErrorDialog = false,
                    RedirectStandardInput = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                };
                start.EnvironmentVariables.Remove("III_MANAGED_STDIN_SHUTDOWN");
                if (managedEngineInput) start.EnvironmentVariables["III_MANAGED_STDIN_SHUTDOWN"] = "1";
                process = new Process { StartInfo = start, EnableRaisingEvents = true };
                launched = new NoWindowProcess(process, output, error);
                process.OutputDataReceived += delegate(object sender, DataReceivedEventArgs eventArgs) {
                    if (eventArgs.Data == null) return;
                    lock (launched.outputLock) launched.output.WriteLine(eventArgs.Data);
                };
                process.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs eventArgs) {
                    if (eventArgs.Data == null) return;
                    lock (launched.errorLock) launched.error.WriteLine(eventArgs.Data);
                };
                if (!process.Start()) throw new InvalidOperationException("The no-window child process did not start.");
                started = true;
                if (managedEngineInput) {
                    launched.managedInput = process.StandardInput;
                    launched.managedInputHandle = ValidateManagedInput(launched.managedInput);
                } else {
                    process.StandardInput.Close();
                }
                process.BeginOutputReadLine();
                process.BeginErrorReadLine();
                return launched;
            }
            catch (Exception failure) {
                if (started && launched != null) {
                    launched.StartupError = failure;
                    return launched;
                }
                if (process != null) process.Dispose();
                if (output != null) output.Dispose();
                if (error != null) error.Dispose();
                throw;
            }
        }

        private static string BuildArguments(string[] arguments) {
            var commandLine = new StringBuilder();
            foreach (string argument in arguments) {
                if (commandLine.Length > 0) commandLine.Append(' ');
                commandLine.Append(Quote(argument));
            }
            return commandLine.ToString();
        }

        private static string Quote(string value) {
            if (value == null) throw new ArgumentNullException("value");
            if (value.IndexOf('\0') >= 0) throw new InvalidOperationException("A process argument contains NUL.");
            if (value.Length > 0 && value.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return value;
            var result = new StringBuilder("\"");
            int backslashes = 0;
            foreach (char character in value) {
                if (character == '\\') backslashes++;
                else if (character == '"') {
                    result.Append('\\', backslashes * 2 + 1).Append('"');
                    backslashes = 0;
                }
                else {
                    result.Append('\\', backslashes).Append(character);
                    backslashes = 0;
                }
            }
            result.Append('\\', backslashes * 2).Append('"');
            return result.ToString();
        }

        public void Dispose() {
            if (disposed) return;
            if (!Process.HasExited) throw new InvalidOperationException("A live child launch must be preserved.");
            disposed = true;
            Process.WaitForExit();
            lock (outputLock) output.Dispose();
            lock (errorLock) error.Dispose();
        }
    }
}
'@
}

$daemonProcess = Get-Process -Id $PID -ErrorAction Stop
$actualLauncherPid = [AgentMemory.NativeProcessIdentity]::GetParentProcessId($daemonProcess.Handle)
$hiddenLauncherPath = Join-Path $resolvedRoot 'bin\agentmemory-hidden-launcher.exe'
if ($LauncherPid -le 0 -or $actualLauncherPid -ne $LauncherPid) {
    throw "AgentMemory daemon launcher parent mismatch: expected $LauncherPid, got $actualLauncherPid"
}
$hiddenLauncher = Get-Process -Id $LauncherPid -ErrorAction Stop
$hiddenLauncherCommandLine = [AgentMemory.NativeProcessIdentity]::GetCommandLine($hiddenLauncher.Handle)
if (
    [System.IO.Path]::GetFullPath([string]$hiddenLauncher.Path) -ne $hiddenLauncherPath -or
    $hiddenLauncherCommandLine -notmatch '(?i)\s+task\s*$'
) {
    throw 'AgentMemory daemon must be contained by the owned hidden task launcher.'
}
$installManifest = Get-Content -Encoding UTF8 -Raw -LiteralPath $installManifestPath | ConvertFrom-Json
$expectedHiddenLauncherHash = [string]$installManifest.source_hashes.'bin\agentmemory-hidden-launcher.exe'
if (
    $expectedHiddenLauncherHash -notmatch '^[A-Fa-f0-9]{64}$' -or
    (Get-FileHash -Algorithm SHA256 -LiteralPath $hiddenLauncherPath).Hash -ne $expectedHiddenLauncherHash.ToUpperInvariant()
) {
    throw 'AgentMemory hidden launcher hash does not match the protected install manifest.'
}

$nativeHash = [string]$installManifest.source_hashes.'bin\agentmemory-native-worker.exe'
if ($nativeHash -notmatch '^[A-Fa-f0-9]{64}$' -or (Get-FileHash -LiteralPath $nativeSupervisor -Algorithm SHA256).Hash -ine $nativeHash) {
    throw 'Native worker supervisor does not match the install manifest.'
}
$null = [Reflection.Assembly]::LoadFrom($nativeSupervisor)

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

function Test-IPv4LoopbackAddress {
    param([Parameter(Mandatory = $true)][string]$Address)
    $parsed = $null
    if (-not [System.Net.IPAddress]::TryParse($Address, [ref]$parsed)) { return $false }
    if ($parsed.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) { return $false }
    return $parsed.GetAddressBytes()[0] -eq 127
}

function Assert-LoopbackOnly {
    $unsafe = @(Get-ReservedConnections | Where-Object { -not (Test-IPv4LoopbackAddress -Address $_.LocalAddress) })
    if ($unsafe.Count -gt 0) {
        throw "A reserved AgentMemory port is exposed beyond IPv4 loopback: $($unsafe.LocalPort -join ', ')"
    }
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

function Wait-Condition {
    param(
        [Parameter(Mandatory = $true)][scriptblock]$Condition,
        [Parameter(Mandatory = $true)][int]$TimeoutSeconds,
        [Parameter(Mandatory = $true)][string]$FailureMessage
    )
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    do {
        if (& $Condition) {
            return
        }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    throw $FailureMessage
}

function Get-StopToken {
    param(
        [Parameter(Mandatory = $true)][string]$RunId,
        [Parameter(Mandatory = $true)][int]$DaemonPid
    )
    $keyBytes = [System.Text.Encoding]::UTF8.GetBytes($env:AGENTMEMORY_SECRET)
    $messageBytes = [System.Text.Encoding]::UTF8.GetBytes("Codex.AgentMemory.Stop.v1|$DaemonPid|$RunId")
    $hmac = New-Object System.Security.Cryptography.HMACSHA256(,$keyBytes)
    try {
        return [Convert]::ToBase64String($hmac.ComputeHash($messageBytes))
    }
    finally {
        $hmac.Dispose()
        [System.Array]::Clear($keyBytes, 0, $keyBytes.Length)
        [System.Array]::Clear($messageBytes, 0, $messageBytes.Length)
    }
}

function Test-StopRequest {
    param(
        [Parameter(Mandatory = $true)][int]$WorkerPid,
        [Parameter(Mandatory = $true)][string]$ExpectedToken
    )
    if (-not [System.IO.File]::Exists($stopPath)) {
        return $false
    }
    try {
        $request = Get-Content -Encoding UTF8 -Raw -LiteralPath $stopPath | ConvertFrom-Json
        return (
            [int]$request.worker_pid -eq $WorkerPid -and
            [string]$request.token -eq $ExpectedToken
        )
    }
    catch {
        return $false
    }
}

function Start-OwnedProcess {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [Parameter(Mandatory = $true)][string]$StandardOutputPath,
        [Parameter(Mandatory = $true)][string]$StandardErrorPath,
        [ValidateSet("engine","state","http")][string]$NativeRole,
        [switch]$ManagedEngineInput
    )
    $expectedPath = [System.IO.Path]::GetFullPath($FilePath)
    if ($NativeRole -and $ManagedEngineInput) { throw 'Choose one normal-shutdown transport per child.' }
    $launch = if ($NativeRole) {
        [AgentMemoryCodex.NativeWorker]::Start($NativeRole, $runId, $Arguments)
    } else {
        [AgentMemory.NoWindowProcess]::Start($expectedPath, $Arguments, $resolvedRoot, $StandardOutputPath, $StandardErrorPath, $ManagedEngineInput.IsPresent)
    }
    $process = $launch.Process
    $identity = $null
    try {
        $actualPath = $null
        $startTime = $null
        $identityDeadline = [DateTime]::UtcNow.AddSeconds(2)
        do {
            $process.Refresh()
            if ($process.HasExited) {
                throw "Started process exited before identity capture (PID $($process.Id), code $($process.ExitCode)): $expectedPath"
            }
            try {
                [void]$process.Handle
                $candidatePath = [string]$process.Path
                if (-not [string]::IsNullOrWhiteSpace($candidatePath)) {
                    $actualPath = [System.IO.Path]::GetFullPath($candidatePath)
                    $startTime = $process.StartTime
                    break
                }
            }
            catch {
                if ($process.HasExited) {
                    throw "Started process exited during identity capture (PID $($process.Id), code $($process.ExitCode)): $expectedPath"
                }
            }
            Start-Sleep -Milliseconds 50
        } while ([DateTime]::UtcNow -lt $identityDeadline)
        if (-not $actualPath -or -not $startTime) {
            throw "Could not capture the started process identity: $expectedPath"
        }
        if ($actualPath -ne $expectedPath) {
            throw "Started process executable mismatch: $actualPath"
        }
        $actualParentPid = [AgentMemory.NativeProcessIdentity]::GetParentProcessId($process.Handle)
        if ($actualParentPid -ne $PID) {
            throw "Started process parent mismatch: expected $PID, got $actualParentPid"
        }
        $actualCommandLine = [AgentMemory.NativeProcessIdentity]::GetCommandLine($process.Handle)
        if ([string]::IsNullOrWhiteSpace($actualCommandLine)) {
            throw 'Started process command line is empty.'
        }
        foreach ($argument in $Arguments) {
            if ($actualCommandLine.IndexOf([string]$argument, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) {
                throw "Started process command line is missing an expected argument: $argument"
            }
        }
        $identity = [ordered]@{
            pid = $process.Id
            parent_pid = $actualParentPid
            executable_path = $actualPath
            arguments = @($Arguments)
            command_line = $actualCommandLine
            expected_command_line = ((@('"' + $expectedPath + '"') + $Arguments) -join ' ')
            creation_date = $startTime.ToUniversalTime().ToString('o')
            handle = $process.Handle.ToInt64()
        }
        if ($launch.StartupError) { throw $launch.StartupError }
        return [pscustomobject]@{ Process = $process; Identity = $identity; Launch = $launch; Failure = $null }
    }
    catch {
        return [pscustomobject]@{ Process = $process; Identity = $identity; Launch = $launch; Failure = $_.Exception.Message }
    }
}

function Test-OwnedProcess {
    param(
        [Parameter(Mandatory = $true)][System.Diagnostics.Process]$Process,
        [Parameter(Mandatory = $true)]$Identity
    )
    try {
        $Process.Refresh()
        if ($Process.HasExited) {
            return $false
        }
        $expectedIdentityCommandLine = ((@('"' + [string]$Identity.executable_path + '"') + @($Identity.arguments)) -join ' ')
        return (
            $Process.Id -eq [int]$Identity.pid -and
            $Process.Handle.ToInt64() -eq [long]$Identity.handle -and
            [System.IO.Path]::GetFullPath([string]$Process.Path) -eq [string]$Identity.executable_path -and
            $Process.StartTime.ToUniversalTime().ToString('o') -eq [string]$Identity.creation_date -and
            [int]$Identity.parent_pid -eq $PID -and
            [AgentMemory.NativeProcessIdentity]::GetParentProcessId($Process.Handle) -eq [int]$Identity.parent_pid -and
            [AgentMemory.NativeProcessIdentity]::GetCommandLine($Process.Handle) -eq [string]$Identity.command_line -and
            [string]$Identity.expected_command_line -eq $expectedIdentityCommandLine
        )
    }
    catch {
        return $false
    }
}

function Request-OwnedGracefulStop {
    param($Process, $Identity, [string]$ExpectedToken)
    $publishAttempted = $false
    try {
        if (-not (Test-OwnedProcess -Process $Process -Identity $Identity)) { return 'identity_changed' }
        if (Test-StopRequest -WorkerPid ([int]$Identity.pid) -ExpectedToken $ExpectedToken) { return 'delivered' }
        $temporaryPath = "$stopPath.$PID.tmp"
        $request = [ordered]@{ schema_version = 1; token = $ExpectedToken; worker_pid = [int]$Identity.pid; requested_at_utc = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json
        [IO.File]::WriteAllText($temporaryPath, $request, (New-Object Text.UTF8Encoding($false)))
        if (-not (Test-OwnedProcess -Process $Process -Identity $Identity)) { return 'identity_changed' }
        $publishAttempted = $true
        Move-Item -LiteralPath $temporaryPath -Destination $stopPath -Force -ErrorAction Stop
        return 'delivered'
    }
    catch {
        if (Test-StopRequest -WorkerPid ([int]$Identity.pid) -ExpectedToken $ExpectedToken) { return 'delivered' }
        if ($publishAttempted) { return 'uncertain' }
        return 'not_delivered'
    }
}

function Update-OwnedStopDelivery {
    param($Process, $Identity, [string]$ExpectedToken, [hashtable]$State, [DateTime]$NowUtc = [DateTime]::UtcNow)
    $Process.Refresh()
    if ($Process.HasExited) { $State.delivery = 'exited'; return }
    if (-not (Test-OwnedProcess -Process $Process -Identity $Identity)) { $State.delivery = 'identity_changed'; return }
    if (Test-StopRequest -WorkerPid ([int]$Identity.pid) -ExpectedToken $ExpectedToken) { $State.delivery = 'delivered'; return }
    if ($State.delivery -in @('delivered','uncertain','failed','identity_changed') -or $NowUtc -lt $State.next_attempt_utc) { return }
    $State.attempts++
    $State.delivery = Request-OwnedGracefulStop -Process $Process -Identity $Identity -ExpectedToken $ExpectedToken
    $State.next_attempt_utc = $NowUtc.AddSeconds(1)
    if ($State.delivery -eq 'not_delivered' -and $State.attempts -ge 3) { $State.delivery = 'failed' }
}

function Write-OwnedShutdownWarning {
    param([string]$Message)
    try { Write-Warning -Message $Message -WarningAction Continue } catch {}
}

function Continue-OwnedShutdown {
    param($Process, $Identity, $EngineIdentity, [string]$ExpectedToken, [hashtable]$State, [string]$Reason)
    $previous = "$($State.delivery):$($State.attempts)"
    try {
        Update-OwnedStopDelivery -Process $Process -Identity $Identity -ExpectedToken $ExpectedToken -State $State
    }
    catch {
        $State.delivery = 'uncertain'
        Write-OwnedShutdownWarning 'Owned shutdown identity or delivery could not be inspected; runtime is preserved.'
    }
    if ($previous -cne "$($State.delivery):$($State.attempts)") {
        Write-OwnedShutdownWarning "Owned shutdown delivery: $($State.delivery), attempts=$($State.attempts). Runtime is preserved until clean worker exit."
        try {
            Write-RuntimeState -Status 'active' -EngineIdentity $EngineIdentity -WorkerIdentity $Identity -TerminalReason $Reason -ShutdownRequest $State
        }
        catch {
            Write-OwnedShutdownWarning 'Owned shutdown progress could not be persisted; runtime is preserved.'
        }
    }
}

function Assert-OwnedWorkerStoppedCleanly {
    param([int]$ExitCode, [bool]$StopRequested)
    if ($ExitCode -ne 0) { throw "AgentMemory worker exited with code $ExitCode." }
    if (-not $StopRequested) { throw 'AgentMemory worker exited without an authenticated stop request.' }
}

function Wait-PreservedProcessExit {
    param([Parameter(Mandatory = $true)][Diagnostics.Process]$Process, [string]$Reason)
    Write-OwnedShutdownWarning "Preserving the child and its parent Job: $Reason"
    while ($true) {
        try { if ($Process.WaitForExit(1000)) { return } }
        catch { Start-Sleep -Milliseconds 1000 }
    }
}

function Stop-OwnedProcess {
    param(
        [Parameter(Mandatory = $true)][System.Diagnostics.Process]$Process,
        [AllowNull()]$Identity,
        $Launch,
        [string]$GracefulStopToken
    )
    try {
        if ($Process.HasExited) { return }
        if (-not $Identity -or -not (Test-OwnedProcess -Process $Process -Identity $Identity)) {
            Wait-PreservedProcessExit -Process $Process -Reason 'The complete child identity is unconfirmed; no stop was delivered.'
            return
        }
        if ($GracefulStopToken) {
            $state = @{ requested_at_utc = [DateTime]::UtcNow.ToString('o'); delivery = 'pending'; attempts = 0; next_attempt_utc = [DateTime]::MinValue }
            $warningDeadline = [DateTime]::UtcNow.AddSeconds(10)
            while (-not $Process.WaitForExit(250)) {
                try { Update-OwnedStopDelivery -Process $Process -Identity $Identity -ExpectedToken $GracefulStopToken -State $state }
                catch { $state.delivery = 'uncertain' }
                if ([DateTime]::UtcNow -ge $warningDeadline) {
                    Wait-PreservedProcessExit -Process $Process -Reason "Worker graceful stop remains $($state.delivery); no force fallback."
                    break
                }
            }
            return
        }
        try {
            if (-not $Launch) { throw 'The native console owner is unavailable.' }
            $Launch.RequestManagedShutdown()
        }
        catch {
            Write-OwnedShutdownWarning 'Native Ctrl+C delivery is unconfirmed; preserving the process.'
            Wait-PreservedProcessExit -Process $Process -Reason 'Native console delivery could not be confirmed.'
            return
        }
        if (-not $Process.WaitForExit(10000)) {
            Wait-PreservedProcessExit -Process $Process -Reason 'Native process has not confirmed exit after Ctrl+C.'
        }
    }
    catch {
        Wait-PreservedProcessExit -Process $Process -Reason 'Child state or stop delivery failed; no force fallback.'
    }
}

function Test-NativeEndpoints {
    param([int]$EnginePid, [int]$StatePid = 0, [int]$HttpPid = 0)
    $nativeIds = @($EnginePid, $StatePid, $HttpPid) | Where-Object { $_ -gt 0 }
    $expected = @{ ([int]$servicePorts.engine) = $EnginePid; ([int]$servicePorts.stream) = $EnginePid }
    if ($HttpPid) { $expected[[int]$servicePorts.rest] = $HttpPid }
    $found = @{}
    foreach ($row in @(Get-ReservedConnections -OwnedProcessIds $nativeIds)) {
        if (!$expected.ContainsKey($row.LocalPort) -and $row.OwningProcess -notin $nativeIds) { continue }
        if ($row.LocalAddress -ne '127.0.0.1' -or !$expected.ContainsKey($row.LocalPort) -or $expected[$row.LocalPort] -ne $row.OwningProcess) { return $false }
        $found[$row.LocalPort] = $true
    }
    return $found.Count -eq $expected.Count
}

function Test-NativeWorkerRegistrations {
    param([int]$StatePid, [int]$HttpPid)
    # Direct standalone workers have a null PID in engine::workers::list.
    # Bind the two OS processes to the manager socket before trusting registrations.
    $connected = @{}
    $managerEndpoint = "127.0.0.1:$($servicePorts.engine)"
    $netstat = Join-Path $env:SystemRoot 'System32\netstat.exe'
    foreach ($line in @(& $netstat -ano -p TCP)) {
        if ($line -match '^\s*TCP\s+127\.0\.0\.1:\d+\s+(\S+)\s+ESTABLISHED\s+(\d+)\s*$' -and $Matches[1] -eq $managerEndpoint) {
            $connected[[int]$Matches[2]] = $true
        }
    }
    if (!$connected.ContainsKey($StatePid) -or !$connected.ContainsKey($HttpPid)) { return $false }
    try {
        $rows = & $enginePath --no-update-check trigger 'engine::workers::list' --engine "ws://$managerEndpoint" --json '{}' --timeout-ms 1500 2>$null
        if ($LASTEXITCODE -ne 0) { return $false }
        $result = ($rows -join [Environment]::NewLine) | ConvertFrom-Json
        foreach ($role in @('state','http')) {
            if (@($result.workers | Where-Object { $_.name -ceq $role -and $_.status -ceq 'connected' }).Count -ne 1) { return $false }
        }
        return $true
    } catch { return $false }
}

function Test-ServiceReady {
    param([int]$EnginePid, [int]$WorkerPid)
    try {
        if (!(Test-NativeEndpoints $EnginePid $nativeStarts.state.Process.Id $nativeStarts.http.Process.Id)) { return $false }
        Assert-LoopbackOnly
        $connections = Get-ReservedConnections
        $viewerConnections = @($connections | Where-Object { $_.LocalPort -eq $servicePorts.viewer })
        if ($viewerConnections.Count -gt 0 -and @($viewerConnections | Where-Object { $_.OwningProcess -ne $WorkerPid }).Count -gt 0) {
            return $false
        }
        if (-not @($connections | Where-Object { $_.LocalPort -eq $servicePorts.mcp -and $_.OwningProcess -eq $WorkerPid })) {
            return $false
        }
        return ((Test-AgentMemoryHealth) -and (Test-AgentMemoryMcpHttp -VerifyFailClosed))
    }
    catch {
        return $false
    }
}

function Test-RuntimeResponsive {
    try {
        foreach ($path in @("http://127.0.0.1:$($servicePorts.rest)/agentmemory/livez", "http://127.0.0.1:$($servicePorts.mcp)/.well-known/oauth-protected-resource")) {
            $request = [System.Net.HttpWebRequest]::Create($path)
            $request.Proxy = $null
            $request.Timeout = 3000
            $request.ReadWriteTimeout = 3000
            $response = $null
            $reader = $null
            try {
                $response = $request.GetResponse()
                $reader = [System.IO.StreamReader]::new($response.GetResponseStream())
                $body = $reader.ReadToEnd() | ConvertFrom-Json
                if ($path.EndsWith('/livez')) {
                    if ($body.status -cne 'ok' -or $body.service -cne 'agentmemory' -or
                        ($body.PSObject.Properties.Name -contains 'writeRecoveryRequired' -and $body.writeRecoveryRequired -eq $true)) { return $false }
                }
                elseif ($body.resource -cne "http://127.0.0.1:$($servicePorts.mcp)/mcp") { return $false }
            }
            finally {
                if ($reader) { $reader.Dispose() }
                if ($response) { $response.Dispose() }
            }
        }
        return $true
    }
    catch { return $false }
}

function Get-StallProcessSample {
    param([Diagnostics.Process]$Process, $Identity)
    if (-not (Test-OwnedProcess -Process $Process -Identity $Identity)) { return @{ available=$false; reason='identity_mismatch' } }
    try {
        $Process.Refresh()
        $threads = @($Process.Threads | Sort-Object Id | Select-Object -First 32 | ForEach-Object {
            $reason = 'not_waiting'
            try { if ($_.ThreadState -eq [Diagnostics.ThreadState]::Wait) { $reason = [string]$_.WaitReason } } catch { $reason='unavailable' }
            @{ tid=$_.Id; state=[string]$_.ThreadState; wait_reason=$reason }
        })
        return @{ available=$true; pid=$Process.Id; created_at_utc=$Process.StartTime.ToUniversalTime().ToString('o');
            cpu_ms=$Process.TotalProcessorTime.TotalMilliseconds; working_set_bytes=$Process.WorkingSet64;
            private_bytes=$Process.PrivateMemorySize64; thread_count=$Process.Threads.Count; threads=$threads }
    } catch { return @{ available=$false; reason='sample_failed' } }
}

function Save-RuntimeStallEvidence {
    param([string]$LogsPath, [string]$RunId, [Diagnostics.Process]$Worker, $WorkerIdentity,
        [Diagnostics.Process]$Engine, $EngineIdentity)
    try {
        if ($RunId -notmatch '^\d{8}T\d{9}Z$') { return }
        $snapshot = $null; $snapshotStatus = 'unavailable'
        $path = Join-Path $LogsPath "worker-diagnostics-$RunId.json"
        try {
        if ((Test-Path -LiteralPath $path -PathType Leaf) -and (Get-Item -LiteralPath $path).Length -le 131072) {
            $raw = Get-Content -Encoding UTF8 -LiteralPath $path -Raw | ConvertFrom-Json
            if ($raw.schema -eq 1 -and $raw.runId -ceq $RunId -and $raw.pid -eq $WorkerIdentity.pid) {
                $cleanEntries = {
                    param($entries, [switch]$Recent)
                    @($entries | Select-Object -First $(if($Recent){64}else{128}) | ForEach-Object {
                        if ($_.name -match '^(?:other|(?:mem|api)::[a-zA-Z0-9:_-]{1,90}|mcp::(?:tools::(?:list|call)|resources::(?:list|read)|prompts::(?:list|get))|state::(?:get|set|update|delete|list|list_groups))$' -and $_.kind -in @('function','state')) {
                            $entry=@{id=[long]$_.id;parent=$(if($null -ne $_.parent){[long]$_.parent}else{$null});kind=[string]$_.kind;name=[string]$_.name;started_at_ms=[long]$_.startedAt}
                            if ($Recent) { $entry.duration_ms=[long]$_.durationMs; $entry.outcome=if($_.outcome -eq 'ok'){'ok'}else{'error'} }
                            else { $entry.age_ms=[long]$_.ageMs }
                            $entry
                        }
                    })
                }
                $snapshot=@{snapshot_age_ms=([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()-[long]$raw.observedAt);observed_at_ms=[long]$raw.observedAt;heartbeat_at_ms=$(if($null -ne $raw.heartbeatAt){[long]$raw.heartbeatAt}else{$null});heartbeat_age_ms=$(if($null -ne $raw.heartbeatAgeMs){[long]$raw.heartbeatAgeMs}else{$null});
                    dropped_events=[long]$raw.droppedEvents;dropped_active=[long]$raw.droppedActive;
                    active=@(& $cleanEntries $raw.active);recent=@(& $cleanEntries $raw.recent -Recent)}
                if ($raw.memory) { $snapshot.memory=@{rss=[long]$raw.memory.rss;heap_used=[long]$raw.memory.heapUsed;heap_total=[long]$raw.memory.heapTotal;external=[long]$raw.memory.external} }
                $snapshotStatus='available'
            } else { $snapshotStatus='identity_mismatch' }
        }
        } catch { $snapshot=$null; $snapshotStatus='invalid' }
        $evidence=@{schema_version=1;run_id=$RunId;reason='runtime_unresponsive';captured_at_utc=[DateTime]::UtcNow.ToString('o');
            snapshot_status=$snapshotStatus;snapshot=$snapshot;
            worker=(Get-StallProcessSample $Worker $WorkerIdentity);engine=(Get-StallProcessSample $Engine $EngineIdentity)}
        $destination=Join-Path $LogsPath "stall-$RunId.json"
        $bytes=[Text.UTF8Encoding]::new($false).GetBytes(($evidence | ConvertTo-Json -Depth 8))
        $stream=[IO.File]::Open($destination,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::Read)
        try { $stream.Write($bytes,0,$bytes.Length) } finally { $stream.Dispose() }
    } catch { Write-Warning 'Runtime stall evidence was unavailable; owned recovery will continue.' }
}


function Test-RuntimeRecoveryDue {
    param(
        [Parameter(Mandatory = $true)][hashtable]$State,
        [Parameter(Mandatory = $true)][DateTime]$Now,
        [scriptblock]$Probe = { Test-RuntimeResponsive }
    )
    if (($Now - $State.LastProbeUtc).TotalSeconds -lt 30) { return $false }
    $State.LastProbeUtc = $Now
    $responsive = $false
    try { $responsive = [bool](& $Probe) } catch { $responsive = $false }
    if ($responsive) { $State.ConsecutiveFailures = 0 }
    else { $State.ConsecutiveFailures++ }
    return $State.ConsecutiveFailures -ge 3
}

function Write-RuntimeState {
    param(
        [Parameter(Mandatory = $true)][string]$Status,
        $EngineIdentity,
        $WorkerIdentity,
        [string]$ErrorMessage,
        [string]$TerminalReason,
        [AllowNull()][object]$ShutdownRequest = $null,
        [AllowNull()][object]$EngineShutdown = $null
    )
    if ($Status -eq 'failed' -and -not $EngineIdentity -and -not $WorkerIdentity -and (Test-Path -LiteralPath $statePath -PathType Leaf)) {
        $previousState = Get-Content -Encoding UTF8 -Raw -LiteralPath $statePath | ConvertFrom-Json
        if (-not (Test-AgentMemoryRecordedRunExited -RuntimeState $previousState -Probe { param($id) Get-AgentMemoryProcessIdentity -ProcessId $id })) {
            return
        }
    }
    $daemonProcess = Get-Process -Id $PID -ErrorAction Stop
    $state = [ordered]@{
        schema_version = 2
        run_id = $runId
        status = $Status
        lifecycle_mode = 'windows_codex_desktop_window'
        terminal_reason = $TerminalReason
        root = $resolvedRoot
        updated_at_utc = [DateTime]::UtcNow.ToString('o')
        daemon = [ordered]@{
            pid = $PID
            parent_pid = $LauncherPid
            executable_path = $daemonProcess.Path
            script_path = $PSCommandPath
            creation_date = $daemonProcess.StartTime.ToUniversalTime().ToString('o')
        }
        engine = $EngineIdentity
        engine_shutdown = $EngineShutdown
        worker = $WorkerIdentity
        state_worker = if ($nativeStarts.ContainsKey('state')) { $nativeStarts.state.Identity } else { $null }
        http_worker = if ($nativeStarts.ContainsKey('http')) { $nativeStarts.http.Identity } else { $null }
        native_shutdown = $nativeShutdown
        error_message = $ErrorMessage
        shutdown_request = if ($ShutdownRequest) { [ordered]@{ requested_at_utc = $ShutdownRequest.requested_at_utc; delivery = $ShutdownRequest.delivery; attempts = $ShutdownRequest.attempts } } else { $null }
    }
    $temporaryPath = "$statePath.$PID.tmp"
    $state | ConvertTo-Json -Depth 7 | Set-Content -LiteralPath $temporaryPath -Encoding UTF8
    Move-Item -LiteralPath $temporaryPath -Destination $statePath -Force
}

function Get-SafeConsumerState {
    param([AllowNull()][object]$LeaseState = $null)
    try {
        return Get-AgentMemoryConsumerState -Root $resolvedRoot -LeaseState $LeaseState
    }
    catch {
        return [pscustomobject]@{
            State = 'Unknown'
            DesktopState = 'Unknown'
            DesktopClassificationReason = 'daemon_probe_exception'
        }
    }
}

function Get-SafeLeaseState {
    try {
        return Get-AgentMemoryMcpLeaseState -Root $resolvedRoot
    }
    catch {
        return [pscustomobject]@{
            State = 'Unknown'
            ActiveCount = 0
            StaleCount = 0
        }
    }
}

$runId = [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ')
$engineOut = Join-Path $logsPath "engine-$runId.stdout.log"
$engineErr = Join-Path $logsPath "engine-$runId.stderr.log"
$workerOut = Join-Path $logsPath "worker-$runId.stdout.log"
$workerErr = Join-Path $logsPath "worker-$runId.stderr.log"
$engine = $null
$worker = $null
$engineLaunch = $null
$nativeStarts = @{}
$nativeShutdown = @{}
$workerLaunch = $null
$engineIdentity = $null
$workerIdentity = $null
$terminalStatus = 'inactive'
$terminalError = $null
$terminalReason = $null
$explicitStopRequested = $false
$stopDelivery = $null
$engineShutdown = @{ delivery = 'not_requested'; exit_code = $null }
$stopToken = Get-StopToken -RunId $runId -DaemonPid $PID

if (Test-Path -LiteralPath $stopPath -PathType Leaf) {
    Remove-Item -Force -LiteralPath $stopPath
}

$initialConsumerState = Get-SafeConsumerState
if ($initialConsumerState.State -ne 'Present') {
    $withheldReason = if ($initialConsumerState.State -eq 'Unknown') {
        'codex_desktop_window_indeterminate_before_start'
    } else {
        'codex_desktop_window_absent_before_start'
    }
    Write-RuntimeState -Status 'inactive' -EngineIdentity $null -WorkerIdentity $null -ErrorMessage $null -TerminalReason $withheldReason
    exit 0
}

try {
    $occupiedPorts = @(Get-ReservedConnections)
    if ($occupiedPorts.Count -gt 0) {
        throw "Reserved AgentMemory ports are already in use: $($occupiedPorts.LocalPort -join ', ')"
    }

    & $NodePath $servicesConfig $resolvedRoot $layout.PackageRoot $servicePorts.engine $servicePorts.stream $servicePorts.rest $servicePorts.viewer
    if ($LASTEXITCODE -ne 0) { throw 'Could not prepare the effective local service configuration.' }
    $engineStart = Start-OwnedProcess -FilePath $enginePath -Arguments @('--config', $engineConfig, '--no-update-check') -StandardOutputPath $engineOut -StandardErrorPath $engineErr -NativeRole engine
    $engine = $engineStart.Process
    $engineLaunch = $engineStart.Launch
    $engineIdentity = $engineStart.Identity
    if ($engineStart.Failure) { throw $engineStart.Failure }
    # Loading a large persisted state can exceed 20 seconds on a cold start.
    Wait-Condition -Condition {
        if ($engine.HasExited) {
            throw "The iii engine exited during startup with code $($engine.ExitCode). Engine logs: '$engineOut', '$engineErr'."
        }
        return Test-NativeEndpoints -EnginePid $engine.Id
    } -TimeoutSeconds 300 -FailureMessage 'The iii engine did not become loopback-ready.'

    $url = "ws://127.0.0.1:$($servicePorts.engine)"
    foreach ($role in @('state','http')) {
        $arguments = @('--url', $url)
        if ($role -eq 'http') { $arguments += @('--config', $httpConfig) }
        $child = Start-OwnedProcess -NativeRole $role -FilePath (Join-Path $resolvedRoot "bin\iii-$role.exe") -Arguments $arguments -StandardOutputPath (Join-Path $logsPath "$role-$runId.stdout.log") -StandardErrorPath (Join-Path $logsPath "$role-$runId.stderr.log")
        $nativeStarts[$role] = $child
        if ($child.Failure) { throw $child.Failure }
    }
    Wait-Condition -Condition {
        foreach ($role in @('state','http')) {
            if ($nativeStarts[$role].Process.HasExited) { throw "$role exited during startup with code $($nativeStarts[$role].Process.ExitCode)" }
        }
        if ($engine.HasExited) { throw "Engine exited during native startup with code $($engine.ExitCode)" }
        if (!(Test-NativeEndpoints $engine.Id $nativeStarts.state.Process.Id $nativeStarts.http.Process.Id)) { return $false }
        return Test-NativeWorkerRegistrations $nativeStarts.state.Process.Id $nativeStarts.http.Process.Id
    } -TimeoutSeconds 300 -FailureMessage 'Native HTTP and State startup endpoints were not confirmed.'

    $previousDiagnosticsFile = [Environment]::GetEnvironmentVariable('AGENTMEMORY_DIAGNOSTICS_FILE', 'Process')
    $previousDiagnosticsRun = [Environment]::GetEnvironmentVariable('AGENTMEMORY_DIAGNOSTICS_RUN_ID', 'Process')
    $previousStopFile = [Environment]::GetEnvironmentVariable('AGENTMEMORY_STOP_FILE', 'Process')
    $previousStopToken = [Environment]::GetEnvironmentVariable('AGENTMEMORY_STOP_TOKEN', 'Process')
    try {
        [Environment]::SetEnvironmentVariable('AGENTMEMORY_DIAGNOSTICS_FILE', (Join-Path $logsPath "worker-diagnostics-$runId.json"), 'Process')
        [Environment]::SetEnvironmentVariable('AGENTMEMORY_DIAGNOSTICS_RUN_ID', $runId, 'Process')
        [Environment]::SetEnvironmentVariable('AGENTMEMORY_STOP_FILE', $stopPath, 'Process')
        [Environment]::SetEnvironmentVariable('AGENTMEMORY_STOP_TOKEN', $stopToken, 'Process')
        $workerStart = Start-OwnedProcess -FilePath $NodePath -Arguments @($workerWrapper, '--no-engine', '--tools', 'all', '--port', [string]$servicePorts.rest) -StandardOutputPath $workerOut -StandardErrorPath $workerErr
    }
    finally {
        [Environment]::SetEnvironmentVariable('AGENTMEMORY_DIAGNOSTICS_FILE', $previousDiagnosticsFile, 'Process')
        [Environment]::SetEnvironmentVariable('AGENTMEMORY_DIAGNOSTICS_RUN_ID', $previousDiagnosticsRun, 'Process')
        [Environment]::SetEnvironmentVariable('AGENTMEMORY_STOP_FILE', $previousStopFile, 'Process')
        [Environment]::SetEnvironmentVariable('AGENTMEMORY_STOP_TOKEN', $previousStopToken, 'Process')
    }
    $worker = $workerStart.Process
    $workerLaunch = $workerStart.Launch
    $workerIdentity = $workerStart.Identity
    if ($workerStart.Failure) { throw $workerStart.Failure }
    Wait-Condition -Condition {
        if ($engine.HasExited) {
            throw "The iii engine exited during worker startup with code $($engine.ExitCode). Engine logs: '$engineOut', '$engineErr'."
        }
        if ($worker.HasExited) {
            throw "AgentMemory worker exited during startup with code $($worker.ExitCode). Worker logs: '$workerOut', '$workerErr'."
        }
        return Test-ServiceReady -EnginePid $engine.Id -WorkerPid $worker.Id
    } -TimeoutSeconds 180 -FailureMessage 'AgentMemory did not become authenticated and loopback-ready.'
    Write-RuntimeState -Status 'active' -EngineIdentity $engineIdentity -WorkerIdentity $workerIdentity

    $consumerAbsentSince = $null
    $lastConsumerProbe = [DateTime]::MinValue
    $lastLeaseDiagnostic = [DateTime]::MinValue
    $cachedLeaseState = $null
    $runtimeHealth = @{ LastProbeUtc = [DateTime]::UtcNow; ConsecutiveFailures = 0 }
    while (-not $worker.WaitForExit(250)) {
        if ($explicitStopRequested) {
            Continue-OwnedShutdown -Process $worker -Identity $workerIdentity -EngineIdentity $engineIdentity -ExpectedToken $stopToken -State $stopDelivery -Reason $terminalReason
            continue
        }
        if (Test-StopRequest -WorkerPid $worker.Id -ExpectedToken $stopToken) {
            $explicitStopRequested = $true
            $terminalReason = 'authenticated_external_stop'
            $stopDelivery = @{ requested_at_utc = [DateTime]::UtcNow.ToString('o'); delivery = 'pending'; attempts = 0; next_attempt_utc = [DateTime]::MinValue }
            Continue-OwnedShutdown -Process $worker -Identity $workerIdentity -EngineIdentity $engineIdentity -ExpectedToken $stopToken -State $stopDelivery -Reason $terminalReason
            continue
        }
        if (Test-RuntimeRecoveryDue -State $runtimeHealth -Now ([DateTime]::UtcNow)) {
            Save-RuntimeStallEvidence -LogsPath $logsPath -RunId $runId -Worker $worker -WorkerIdentity $workerIdentity -Engine $engine -EngineIdentity $engineIdentity
            $terminalReason = 'runtime_unresponsive'
            throw 'AgentMemory failed three consecutive runtime responsiveness checks at 30-second intervals.'
        }
        $consumerProbeNow = [DateTime]::UtcNow
        if (($consumerProbeNow - $lastConsumerProbe).TotalSeconds -ge $ConsumerProbeSeconds) {
            $lastConsumerProbe = $consumerProbeNow
            if ($null -eq $cachedLeaseState -or ($consumerProbeNow - $lastLeaseDiagnostic).TotalSeconds -ge $LeaseDiagnosticSeconds) {
                $cachedLeaseState = Get-SafeLeaseState
                $lastLeaseDiagnostic = [DateTime]::UtcNow
            }
            $consumerState = Get-SafeConsumerState -LeaseState $cachedLeaseState
            if ($consumerState.State -in @('Present', 'Unknown')) {
                # Unknown is fail-open: never stop when the official app/window state cannot be classified.
                $consumerAbsentSince = $null
            }
            elseif (-not $consumerAbsentSince) {
                $consumerAbsentSince = $consumerProbeNow
            }
            elseif (($consumerProbeNow - $consumerAbsentSince).TotalSeconds -ge $CodexExitGraceSeconds) {
                $lifecycleLock = $null
                try {
                    try {
                        $lifecycleLock = [System.IO.File]::Open(
                            $startupLockPath,
                            [System.IO.FileMode]::OpenOrCreate,
                            [System.IO.FileAccess]::ReadWrite,
                            [System.IO.FileShare]::None
                        )
                    }
                    catch [System.IO.IOException] {}
                    if ($lifecycleLock) {
                        $consumerRecheck = Get-SafeConsumerState
                        if ($consumerRecheck.State -eq 'Absent') {
                            $explicitStopRequested = $true
                            $terminalReason = 'codex_desktop_window_absent'
                            $stopDelivery = @{ requested_at_utc = [DateTime]::UtcNow.ToString('o'); delivery = 'pending'; attempts = 0; next_attempt_utc = [DateTime]::MinValue }
                            Continue-OwnedShutdown -Process $worker -Identity $workerIdentity -EngineIdentity $engineIdentity -ExpectedToken $stopToken -State $stopDelivery -Reason $terminalReason
                            continue
                        }
                        $consumerAbsentSince = $null
                    }
                }
                finally {
                    if ($lifecycleLock) { $lifecycleLock.Dispose() }
                }
            }
        }
        foreach ($role in @('state','http')) {
            if ($nativeStarts[$role].Process.HasExited) { throw "$role exited unexpectedly with code $($nativeStarts[$role].Process.ExitCode)" }
        }
        if ($engine.HasExited) {
            throw "The iii engine exited unexpectedly with code $($engine.ExitCode)."
        }
    }
    if (-not $explicitStopRequested -and (Test-StopRequest -WorkerPid $worker.Id -ExpectedToken $stopToken)) {
        $explicitStopRequested = $true
        $terminalReason = 'authenticated_external_stop'
    }
    Assert-OwnedWorkerStoppedCleanly -ExitCode $worker.ExitCode -StopRequested $explicitStopRequested
}
catch {
    $terminalStatus = 'failed'
    $terminalError = $_.Exception.Message
    throw
}
finally {
    try {
        if ($worker) {
            Stop-OwnedProcess -Process $worker -Identity $workerIdentity -GracefulStopToken $stopToken
        }
        $workerClean = -not $worker
        if ($worker) {
            $workerClean = $worker.HasExited -and $worker.ExitCode -eq 0 -and (Test-StopRequest -WorkerPid $worker.Id -ExpectedToken $stopToken)
            if (-not $workerClean) {
                $terminalStatus = 'failed'
                $detail = 'Worker drain/index/durability completion is unconfirmed; the engine was preserved.'
                $terminalError = if ($terminalError) { $terminalError + ' ' + $detail } else { $detail }
            }
        }
        foreach ($role in @('http','state')) {
            if (!$nativeStarts.ContainsKey($role)) { continue }
            $child = $nativeStarts[$role]
            if (!$workerClean) {
                Wait-PreservedProcessExit -Process $child.Process -Reason $terminalError
            } else {
                Stop-OwnedProcess -Process $child.Process -Identity $child.Identity -Launch $child.Launch
            }
            $nativeShutdown[$role] = @{ delivery = if ($child.Launch.ManagedShutdownRequested) { 'ctrl_c' } else { 'unconfirmed' }; exit_code = $child.Process.ExitCode }
            if (!$child.Launch.ManagedShutdownRequested -or $child.Process.ExitCode -ne 0) {
                $terminalStatus = 'failed'
                $terminalError = "$terminalError $role normal shutdown was not confirmed.".Trim()
            }
            $child.Launch.Dispose()
        }
        if ($engine) {
            if (-not $workerClean) {
                try { Write-RuntimeState -Status 'failed' -EngineIdentity $engineIdentity -WorkerIdentity $workerIdentity -ErrorMessage $terminalError -TerminalReason $terminalReason -ShutdownRequest $stopDelivery -EngineShutdown $engineShutdown } catch { Write-OwnedShutdownWarning 'Shutdown failure state could not be persisted; the live child and parent Job remain preserved.' }
                Wait-PreservedProcessExit -Process $engine -Reason $terminalError
            } else {
                Stop-OwnedProcess -Process $engine -Identity $engineIdentity -Launch $engineLaunch
            }
            $engineShutdown.delivery = if ($engineLaunch -and $engineLaunch.ManagedShutdownRequested) { 'ctrl_c' } else { 'unconfirmed' }
            $engineShutdown.exit_code = $engine.ExitCode
            if ($engineShutdown.delivery -ne 'ctrl_c' -or $engine.ExitCode -ne 0) {
                $terminalStatus = 'failed'
                $detail = 'Engine shutdown was not a confirmed managed Ctrl+C followed by exit 0.'
                $terminalError = if ($terminalError) { $terminalError + ' ' + $detail } else { $detail }
            }
        }
        if ($workerLaunch -and $worker -and $worker.HasExited) { $workerLaunch.Dispose() }
        if ($engineLaunch -and $engine -and $engine.HasExited) { $engineLaunch.Dispose() }
        if ($engineIdentity -or $workerIdentity -or $terminalStatus -eq 'failed') {
            Write-RuntimeState -Status $terminalStatus -EngineIdentity $engineIdentity -WorkerIdentity $workerIdentity -ErrorMessage $terminalError -TerminalReason $terminalReason -ShutdownRequest $stopDelivery -EngineShutdown $engineShutdown
        }
        if ($terminalStatus -eq 'inactive' -and (Test-Path -LiteralPath $stopPath -PathType Leaf)) {
            Remove-Item -Force -LiteralPath $stopPath
        }
    }
    catch {
        $terminalStatus = 'failed'
        $detail = 'Runtime finalization could not confirm child completion; the parent Job was preserved.'
        $terminalError = if ($terminalError) { $terminalError + ' ' + $detail } else { $detail }
        try { Write-RuntimeState -Status 'failed' -EngineIdentity $engineIdentity -WorkerIdentity $workerIdentity -ErrorMessage $terminalError -TerminalReason $terminalReason -ShutdownRequest $stopDelivery -EngineShutdown $engineShutdown }
        catch { Write-OwnedShutdownWarning 'Finalization failure state could not be persisted; the parent Job remains preserved.' }
        Write-OwnedShutdownWarning 'Runtime finalization failed; waiting for every recorded child before allowing the parent Job to close.'
        foreach ($remaining in @($worker, $engine) + @($nativeStarts.Keys | Where-Object { !$nativeShutdown.ContainsKey($_) } | ForEach-Object { $nativeStarts[$_].Process })) {
            if ($null -ne $remaining) {
                Wait-PreservedProcessExit -Process $remaining -Reason 'Runtime finalization could not confirm child completion.'
            }
        }
        throw
    }
}
