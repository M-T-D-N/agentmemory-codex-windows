param([Parameter(Mandatory=$true)][string]$ScratchRoot)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$product=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
. (Join-Path $product 'powershell\agentmemory-lifecycle.ps1')
$cases=[Collections.Generic.List[object]]::new()
$childReceipts=[Collections.Generic.List[object]]::new()
$trialChildren=[Collections.Generic.List[object]]::new()
$started=[DateTime]::UtcNow.ToString('o')
function Check([bool]$Value,[string]$Message) { if (-not $Value) { throw $Message } }
function Reject([scriptblock]$Action) {
    $failed=$false; try { & $Action | Out-Null } catch { $failed=$true }
    Check $failed 'Expected ownership or process-identity refusal'
}
function Case([string]$Name,[scriptblock]$Action) {
    try { & $Action; $cases.Add([ordered]@{name=$Name;status='passed'}) }
    catch { $cases.Add([ordered]@{name=$Name;status='failed';error=$_.Exception.Message}); throw }
}
$created='2026-10-01T00:00:00.0000000Z'
$state=[pscustomobject]@{daemon=[pscustomobject]@{pid=101;creation_date=$created};engine=[pscustomobject]@{pid=102;creation_date=$created}}
try {
    Check ($env:AGENTMEMORY_INTEGRATION -eq '0' -and $env:AGENTMEMORY_CURATE -eq '0') 'Live gates must be zero'
    Case 'MCP checks additional owned listeners before calling the service' {
        $tokens=$null; $errors=$null
        $ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $product 'powershell\agentmemory-mcp.ps1'),[ref]$tokens,[ref]$errors)
        Check ($errors.Count -eq 0) 'MCP script parse failed'
        foreach($name in @('Test-OwnedListenerPorts','Test-IPv4LoopbackAddress','Get-ReservedConnections')){
            $function=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true))
            Check ($function.Count -eq 1) 'MCP listener check is missing'
            . ([scriptblock]::Create($function[0].Extent.Text))
        }
        $reservedPorts=@()
        $listener=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
        try {
            $listener.Start()
            $port=$listener.LocalEndpoint.Port
            Check (@(Get-ReservedConnections -OwnedProcessIds @($PID) | Where-Object {$_.LocalPort -eq $port -and $_.OwningProcess -eq $PID}).Count -eq 1) 'Owned off-port listener was not observed'
            Check (@(Get-ReservedConnections | Where-Object {$_.LocalPort -eq $port}).Count -eq 0) 'An unrelated listener was returned'
        } finally { $listener.Stop() }
        $servicePorts=@{rest=1;stream=2;engine=3;mcp=4;viewer=5}
        $reservedPorts=@(1,2,3,4,5)
        $runtime=@{daemon=@{pid=10};engine=@{pid=11};worker=@{pid=12};state_worker=@{pid=13};http_worker=@{pid=14}}
        $extra=$false
        function Get-ReservedConnections([int[]]$OwnedProcessIds) {
            Check (($OwnedProcessIds -join ',') -eq '10,11,12,13,14') 'Incomplete service process set'
            foreach($p in 1..4){[pscustomobject]@{LocalAddress='127.0.0.1';LocalPort=$p;OwningProcess=@(14,11,11,12)[$p-1]}}
            if($extra){[pscustomobject]@{LocalAddress='127.0.0.1';LocalPort=6;OwningProcess=14}}
        }
        Check (Test-OwnedListenerPorts $runtime) 'Expected owned endpoints rejected'
        $extra=$true
        Check (!(Test-OwnedListenerPorts $runtime)) 'Unexpected HTTP worker listener accepted'
    }
    Case 'MCP readiness verifies endpoint ownership before sending credentials' {
        $tokens=$null; $errors=$null
        $mcpAst=[Management.Automation.Language.Parser]::ParseFile((Join-Path $product 'powershell\agentmemory-mcp.ps1'),[ref]$tokens,[ref]$errors)
        Check ($errors.Count -eq 0) 'MCP script parse failed'
        $definition=@($mcpAst.FindAll({param($ast) $ast -is [Management.Automation.Language.FunctionDefinitionAst] -and $ast.Name -eq 'Test-ServiceReady'},$true))
        Check ($definition.Count -eq 1) 'MCP readiness function is missing'
        . ([scriptblock]::Create($definition[0].Extent.Text))
        $probe=@{owned=$false; health=$true; calls=[Collections.Generic.List[string]]::new()}
        function Test-OwnedServiceConnections { $probe.calls.Add('owner'); return $probe.owned }
        function Test-AgentMemoryHealth { $probe.calls.Add('health'); return $probe.health }
        function Test-AgentMemoryMcpHttp { $probe.calls.Add('mcp'); return $true }
        Check (!(Test-ServiceReady) -and ($probe.calls -join ',') -eq 'owner') 'Unconfirmed owner received an authentication probe'
        $probe.owned=$true; $probe.health=$false; $probe.calls.Clear()
        Check (!(Test-ServiceReady) -and ($probe.calls -join ',') -eq 'owner,health') 'Unhealthy owned endpoint advanced to MCP'
        $probe.health=$true; $probe.calls.Clear()
        Check ((Test-ServiceReady) -and ($probe.calls -join ',') -eq 'owner,health,mcp') 'Owned and authenticated service did not become ready'
    }
    Case 'failed startup without worker is exited only when every recorded child is absent' {
        Check (Test-AgentMemoryRecordedRunExited -RuntimeState $state -Probe { param($ProcessId) [pscustomobject]@{state='absent'} }) 'Failed-start identities not released'
        Check (-not (Test-AgentMemoryRecordedRunExited -RuntimeState $state -Probe { param($ProcessId) if ($ProcessId -eq 102) { [pscustomobject]@{state='present';creation_date=$created} } else { [pscustomobject]@{state='absent'} } })) 'Live engine was classified exited'
    }
    Case 'reused PID is distinct from the recorded process without signalling either process' {
        Check (Test-AgentMemoryRecordedRunExited -RuntimeState $state -Probe { param($ProcessId) [pscustomobject]@{state='present';creation_date='2026-10-02T00:00:00.0000000Z'} }) 'Reused PID held old run'
    }
    Case 'unknown and malformed observations cannot authorize restart' {
        foreach ($response in @($null,[pscustomobject]@{state='unknown'},[pscustomobject]@{state='present';creation_date='invalid'})) {
            Reject { Test-AgentMemoryRecordedRunExited -RuntimeState $state -Probe { param($ProcessId) $response } }
        }
    }
    Case 'missing or invalid recorded identity cannot authorize restart' {
        foreach ($invalid in @([pscustomobject]@{},[pscustomobject]@{daemon=[pscustomobject]@{pid=0;creation_date=$created}},[pscustomobject]@{daemon=[pscustomobject]@{pid=101}})) {
            Reject { Test-AgentMemoryRecordedRunExited -RuntimeState $invalid -Probe { param($ProcessId) [pscustomobject]@{state='absent'} } }
        }
    }
    Case 'DateTime identities from JSON materialization retain exact instant comparison' {
        $materialized=[pscustomobject]@{daemon=[pscustomobject]@{pid=101;creation_date=[DateTimeOffset]::Parse($created)}}
        Check (-not (Test-AgentMemoryRecordedRunExited -RuntimeState $materialized -Probe { param($ProcessId) [pscustomobject]@{state='present';creation_date=[DateTime]::Parse($created).ToUniversalTime()} })) 'DateTime changed identity'
    }
    Case 'daemon task registration binds installation nonce owner action and working directory' {
        $root=Join-Path ([IO.Path]::GetFullPath($ScratchRoot)) 'synthetic-uncreated-install'
        $sid='S-1-5-21-100-200-300-1001'
        $registration=[pscustomobject]@{task_path='\';task_name=('AgentMemoryCodex-Daemon-'+(Get-AgentMemoryTaskSidSuffix $sid));owner_sid=$sid;install_nonce='synthetic-nonce';description='OpenAI Codex AgentMemory daemon; install_nonce=synthetic-nonce';execute=(Join-Path $root 'bin\agentmemory-hidden-launcher.exe');arguments='task';working_directory=$root}
        Assert-AgentMemoryTaskRegistration -Root $root -OwnerSid $sid -InstallNonce 'synthetic-nonce' -Kind daemon -Registration $registration
        foreach ($change in @(@{install_nonce='foreign-synthetic-nonce'},@{owner_sid='S-1-5-21-1-2-3-1001'},@{arguments='watch'},@{execute=(Join-Path $root 'different.exe')},@{working_directory=$ScratchRoot})) {
            $copy=$registration.PSObject.Copy()
            foreach ($key in $change.Keys) { $copy.$key=$change[$key] }
            Reject { Assert-AgentMemoryTaskRegistration -Root $root -OwnerSid $sid -InstallNonce 'synthetic-nonce' -Kind daemon -Registration $copy }
        }
    }

    $daemonPath=Join-Path $product 'powershell\agentmemory-daemon.ps1'
    $tokens=$null;$parseErrors=$null
    $daemonAst=[Management.Automation.Language.Parser]::ParseFile($daemonPath,[ref]$tokens,[ref]$parseErrors)
    Check ($parseErrors.Count -eq 0) 'Daemon syntax invalid'
    $native=@($daemonAst.FindAll({param($n) $n -is [Management.Automation.Language.StringConstantExpressionAst] -and $n.Value.Contains('public sealed class NoWindowProcess')},$true))
    Check ($native.Count -eq 1) 'Windowless child implementation not found'
    $controller=@'
namespace AgentMemoryTests {
    public sealed class PipeController {
        public System.Threading.Thread Thread;
        public bool PreservedBeforeRelease;
        public bool ReleaseInitiated;
        public System.Exception Failure;
        public static bool WaitForExit(System.Diagnostics.Process process, int milliseconds) { return process.WaitForExit(milliseconds); }
        public static PipeController ReleaseAfter(AgentMemory.NoWindowProcess launch) {
            var result = new PipeController();
            result.Thread = new System.Threading.Thread(delegate() {
                System.Threading.Thread.Sleep(800);
                result.PreservedBeforeRelease = !launch.Process.HasExited && !launch.ManagedShutdownRequested;
                result.ReleaseInitiated = true;
                try { launch.RequestManagedShutdown(); }
                catch (System.Exception error) {
                    result.Failure = error;
                    try { launch.Process.StandardInput.Close(); } catch {}
                }
            });
            result.Thread.IsBackground = true;
            result.Thread.Start();
            return result;
        }
    }
}
'@
    Add-Type -TypeDefinition ($native[0].Value + $controller)
    foreach($name in @('Start-OwnedProcess','Test-OwnedProcess','Stop-OwnedProcess','Wait-PreservedProcessExit','Write-OwnedShutdownWarning')) {
        $function=@($daemonAst.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true))
        Check ($function.Count -eq 1) ('Daemon function not found: '+$name)
        . ([ScriptBlock]::Create($function[0].Extent.Text))
    }
    $resolvedRoot=Join-Path ([IO.Path]::GetFullPath($ScratchRoot)) 'windowless synthetic children'
    [void][IO.Directory]::CreateDirectory($resolvedRoot)
    $childExe=Join-Path $resolvedRoot 'synthetic child.exe'
    $childSource=@'
using System;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
public static class SyntheticChild {
    public static int Main(string[] args) {
        if (args[0] == "pipe") {
            if (Environment.GetEnvironmentVariable("III_MANAGED_STDIN_SHUTDOWN") != "1") return 91;
            var reading = Task.Run(() => Console.In.ReadToEnd());
            if (!reading.Wait(10000)) return 90;
            Console.WriteLine("SYNTHETIC_PRIVATE_PIPE_EOF");
            return 0;
        }
        if (args[0] == "ordinary") {
            if (Environment.GetEnvironmentVariable("III_MANAGED_STDIN_SHUTDOWN") != null) return 92;
            var deadline=DateTime.UtcNow.AddSeconds(10);
            while(!File.Exists(args[1]) && DateTime.UtcNow < deadline) Thread.Sleep(10);
            if(!File.Exists(args[1])) return 90;
            Console.WriteLine("SYNTHETIC_ORDINARY_RELEASE");
            return 0;
        }
        return 93;
    }
}
'@
    Add-Type -TypeDefinition $childSource -OutputAssembly $childExe -OutputType ConsoleApplication
    Case 'managed stdin belongs to one child and is not inherited by an ordinary sibling' {
        $engine=Start-OwnedProcess -FilePath $childExe -Arguments @('pipe') -StandardOutputPath (Join-Path $resolvedRoot 'pipe.stdout') -StandardErrorPath (Join-Path $resolvedRoot 'pipe.stderr') -ManagedEngineInput
        $trialChildren.Add([pscustomobject]@{start=$engine;release=$null;role='managed-pipe'})
        Check (-not $engine.Failure) 'Managed pipe child startup failed'
        Check (Test-OwnedProcess -Process $engine.Process -Identity $engine.Identity) 'Managed child identity not captured'
        Check (-not $engine.Process.HasExited) 'Managed stdin was closed during launch'
        Reject { $engine.Launch.Dispose() }
        Check (-not $engine.Process.HasExited) 'Dispose terminated a live child'
        $release=Join-Path $resolvedRoot 'release-ordinary'
        $oldFlag=[Environment]::GetEnvironmentVariable('III_MANAGED_STDIN_SHUTDOWN','Process')
        try {
            [Environment]::SetEnvironmentVariable('III_MANAGED_STDIN_SHUTDOWN','synthetic-parent-stale-value','Process')
            $sibling=Start-OwnedProcess -FilePath $childExe -Arguments @('ordinary',$release) -StandardOutputPath (Join-Path $resolvedRoot 'ordinary.stdout') -StandardErrorPath (Join-Path $resolvedRoot 'ordinary.stderr')
        } finally { [Environment]::SetEnvironmentVariable('III_MANAGED_STDIN_SHUTDOWN',$oldFlag,'Process') }
        $trialChildren.Add([pscustomobject]@{start=$sibling;release=$release;role='ordinary-sibling'})
        Check (-not $sibling.Failure) 'Ordinary sibling startup failed'
        Stop-OwnedProcess -Process $engine.Process -Identity $engine.Identity -Launch $engine.Launch
        Check ($engine.Process.HasExited -and $engine.Process.ExitCode -eq 0 -and $engine.Launch.ManagedShutdownRequested) 'Managed EOF did not yield normal child exit'
        Check (-not $sibling.Process.HasExited) 'Ordinary sibling did not stay alive across managed EOF'
        [IO.File]::WriteAllText($release,'synthetic owner release')
        Check ($sibling.Process.WaitForExit(5000) -and $sibling.Process.ExitCode -eq 0) 'Ordinary child role/environment was not preserved'
    }
    Case 'identity mismatch keeps the parent waiting without closing the child pipe' {
        $child=Start-OwnedProcess -FilePath $childExe -Arguments @('pipe') -StandardOutputPath (Join-Path $resolvedRoot 'mismatch.stdout') -StandardErrorPath (Join-Path $resolvedRoot 'mismatch.stderr') -ManagedEngineInput
        $trialChildren.Add([pscustomobject]@{start=$child;release=$null;role='identity-mismatch-held'})
        Check (-not $child.Failure) 'Preservation child startup failed'
        $wrong=[ordered]@{};foreach($key in $child.Identity.Keys){$wrong[$key]=$child.Identity[$key]};$wrong.pid=[int]$wrong.pid+1000000
        Check (-not (Test-OwnedProcess -Process $child.Process -Identity $wrong)) 'Foreign synthetic identity was accepted'
        $manual=[AgentMemoryTests.PipeController]::ReleaseAfter($child.Launch)
        Stop-OwnedProcess -Process $child.Process -Identity $wrong -Launch $child.Launch
        Check $manual.ReleaseInitiated 'Stop returned while the child was still held'
        Check ($manual.Thread.Join(5000)) 'Fixture owner release did not complete'
        Check ($manual.PreservedBeforeRelease -and -not $manual.Failure) 'Unconfirmed identity was signalled before fixture owner intervention'
        Check ($child.Process.HasExited -and $child.Process.ExitCode -eq 0) 'Fixture-owned cleanup did not exit normally'
    }
    foreach($failure in @('HasExited','WaitForExit')) {
        $selectedFailure=$failure
        Case ('process observation exception '+$failure+' preserves the parent until fixture owner release') {
            $child=Start-OwnedProcess -FilePath $childExe -Arguments @('pipe') -StandardOutputPath (Join-Path $resolvedRoot ($selectedFailure+'.stdout')) -StandardErrorPath (Join-Path $resolvedRoot ($selectedFailure+'.stderr')) -ManagedEngineInput
            $trialChildren.Add([pscustomobject]@{start=$child;release=$null;role=('observation-error-'+$selectedFailure)})
            Check (-not $child.Failure) 'Observation fixture startup failed'
            if($selectedFailure -eq 'HasExited') {
                Add-Member -InputObject $child.Process -MemberType ScriptProperty -Name HasExited -Value {throw 'SYNTHETIC process observation error'} -Force
            } else {
                Add-Member -InputObject $child.Process -MemberType NoteProperty -Name SyntheticWaitCalls -Value 0
                Add-Member -InputObject $child.Process -MemberType ScriptMethod -Name WaitForExit -Value {
                    param([int]$milliseconds)
                    $this.SyntheticWaitCalls++
                    if($this.SyntheticWaitCalls -eq 1){throw 'SYNTHETIC process wait error'}
                    return [AgentMemoryTests.PipeController]::WaitForExit($this,$milliseconds)
                } -Force
            }
            $manual=[AgentMemoryTests.PipeController]::ReleaseAfter($child.Launch)
            try {
                Stop-OwnedProcess -Process $child.Process -Identity $child.Identity -Launch $child.Launch -GracefulStopToken 'synthetic-worker-token'
                Check $manual.ReleaseInitiated 'Observation failure escaped before fixture owner release'
                Check ($manual.Thread.Join(5000)) 'Observation fixture owner did not finish'
                Check ($manual.PreservedBeforeRelease -and -not $manual.Failure) 'Observation failure delivered an unintended stop'
            } finally {
                if($selectedFailure -eq 'HasExited') { $child.Process.PSObject.Properties.Remove('HasExited') }
                else { $child.Process.PSObject.Methods.Remove('WaitForExit') }
            }
            Check ($child.Process.HasExited -and $child.Process.ExitCode -eq 0) 'Observation fixture did not exit normally'
        }
    }
    foreach($finalizerRole in @('worker','engine','http','state')) {
        $selectedRole=$finalizerRole
        Case ('actual finalizer catches '+$selectedRole+' observation failure despite state and warning failures') {
            $child=Start-OwnedProcess -FilePath $childExe -Arguments @('pipe') -StandardOutputPath (Join-Path $resolvedRoot ($selectedRole+'-finalizer.stdout')) -StandardErrorPath (Join-Path $resolvedRoot ($selectedRole+'-finalizer.stderr')) -ManagedEngineInput
            $trialChildren.Add([pscustomobject]@{start=$child;release=$null;role=($selectedRole+'-finalizer-error-held')})
            Check (-not $child.Failure) 'Finalizer fixture startup failed'
            $finalizers=@($daemonAst.FindAll({param($n) $n -is [Management.Automation.Language.TryStatementAst] -and $n.Finally -and $n.Finally.Extent.Text.Contains('Worker drain/index/durability completion')},$true))
            Check ($finalizers.Count -eq 1) 'Actual runtime finalizer not found'
            $text=$finalizers[0].Finally.Extent.Text
            $finalizer=[ScriptBlock]::Create($text.Substring(1,$text.Length-2))
            $worker=$null;$workerLaunch=$null;$workerIdentity=$null
            $engine=$null;$engineLaunch=$null;$engineIdentity=$null
            $nativeStarts=@{}; $nativeShutdown=@{}
            if($selectedRole -eq 'worker') { $worker=$child.Process;$workerLaunch=$child.Launch;$workerIdentity=$child.Identity }
            elseif($selectedRole -eq 'engine') { $engine=$child.Process;$engineLaunch=$child.Launch;$engineIdentity=$child.Identity }
            else { $nativeStarts[$selectedRole]=$child }
            $terminalStatus='inactive';$terminalError='SYNTHETIC original error';$terminalReason='synthetic';$stopDelivery=$null;$stopToken='synthetic';$engineShutdown=@{}
            $script:finalizerFailureStatus=$null;$script:finalizerFailureError=$null
            function Stop-OwnedProcess {throw 'SYNTHETIC unexpected process observation failure'}
            function Write-RuntimeState {param([string]$Status,[string]$ErrorMessage) $script:finalizerFailureStatus=$Status;$script:finalizerFailureError=$ErrorMessage;throw 'SYNTHETIC state write failure'}
            function Write-Warning {throw 'SYNTHETIC warning write failure'}
            $manual=[AgentMemoryTests.PipeController]::ReleaseAfter($child.Launch)
            Reject { . $finalizer }
            Check $manual.ReleaseInitiated 'Actual finalizer escaped while a child was live'
            Check ($manual.Thread.Join(5000)) 'Finalizer fixture owner did not finish'
            Check ($manual.PreservedBeforeRelease -and -not $manual.Failure) 'Actual finalizer signalled the unconfirmed child'
            Check ($script:finalizerFailureStatus -ceq 'failed' -and $script:finalizerFailureError.Contains('SYNTHETIC original error')) 'Finalization failure lost status or original error'
            Check ($child.Process.HasExited -and $child.Process.ExitCode -eq 0) 'Finalizer fixture did not exit normally'
        }
    }
    Case 'windowless pre-start I/O and argument failures release created log streams' {
        $output=Join-Path $resolvedRoot 'prestart.stdout'
        Reject { [AgentMemory.NoWindowProcess]::Start($childExe,@('pipe'),$resolvedRoot,$output,(Join-Path $resolvedRoot 'missing\stderr'),$true) }
        $stream=[IO.File]::Open($output,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None);$stream.Dispose()
        $output=Join-Path $resolvedRoot 'argument.stdout';$errorLog=Join-Path $resolvedRoot 'argument.stderr'
        Reject { [AgentMemory.NoWindowProcess]::Start($childExe,@("synthetic$([char]0)argument"),$resolvedRoot,$output,$errorLog,$true) }
        foreach($path in @($output,$errorLog)){$stream=[IO.File]::Open($path,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None);$stream.Dispose()}
    }

} finally {
    foreach($trial in $trialChildren) {
        $child=$trial.start.Process
        if(-not $child.HasExited) {
            if($trial.release) { [IO.File]::WriteAllText($trial.release,'synthetic fixture cleanup') }
            else { try { $child.StandardInput.Close() } catch {} }
            if(-not $child.WaitForExit(15000)) { Wait-PreservedProcessExit -Process $child -Reason 'Synthetic child cleanup is unconfirmed.' }
        }
        $childReceipts.Add([ordered]@{role=$trial.role;identity=$trial.start.Identity;exit_code=$child.ExitCode;exited=$child.HasExited;managed_eof=$trial.start.Launch.ManagedShutdownRequested;startup_failure=$trial.start.Failure})
        $trial.start.Launch.Dispose()
    }
    $record=[ordered]@{started=$started;completed=[DateTime]::UtcNow.ToString('o');pid=$PID;executable=(Get-Process -Id $PID).Path;command=[Environment]::CommandLine;cases=@($cases.ToArray());scope='Actual lifecycle functions with synthetic process/registration probes plus owned windowless synthetic children; no OS task registration, service, model, or operating restart';live_gates='0';fixtures_created=$true;child_processes=@($childReceipts.ToArray())}
    [IO.File]::WriteAllText((Join-Path $ScratchRoot 'lifecycle-contracts-result.json'),($record | ConvertTo-Json -Depth 6),[Text.UTF8Encoding]::new($false))
}
Write-Output ('PASS cases='+$cases.Count)
