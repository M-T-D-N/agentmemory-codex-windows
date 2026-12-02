param([Parameter(Mandatory=$true)][string]$ScratchRoot)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
if($env:AGENTMEMORY_INTEGRATION -ne '0' -or $env:AGENTMEMORY_CURATE -ne '0'){throw 'Synthetic gates must remain zero'}
$source=Join-Path $PSScriptRoot '..\launcher\AgentMemoryHiddenLauncher.cs'
$fixture=Join-Path $ScratchRoot 'owned-launcher-guard'
[void][IO.Directory]::CreateDirectory($fixture)
$script:code=[IO.File]::ReadAllText($source)
function Replace-Interop([string]$Name,[string]$Declaration,[string]$Wrapper){
 $pattern='\[DllImport\("kernel32.dll"(?:, CharSet = CharSet.Unicode)?, SetLastError = true\)\]\s*'+[Regex]::Escape($Declaration)
 $regex=[Regex]::new($pattern)
 if($regex.Matches($script:code).Count -ne 1){throw ('Original interop signature changed: '+$Name)}
 $alias=$Declaration.Replace(' '+$Name+'(',' Real'+$Name+'(')
 $replacement='[DllImport("kernel32.dll", EntryPoint="'+$Name+'", CharSet=CharSet.Unicode, SetLastError=true)]'+"`n"+$alias+"`n"+$Wrapper
 $script:code=$regex.Replace($script:code,[Text.RegularExpressions.MatchEvaluator]{param($match)$replacement},1)
}
Replace-Interop 'CreateJobObject' 'private static extern IntPtr CreateJobObject(IntPtr jobAttributes, string name);' 'private static IntPtr CreateJobObject(IntPtr attributes,string name){var job=RealCreateJobObject(attributes,name);LauncherProbe.Job=job;return job;}'
Replace-Interop 'WaitForSingleObject' 'private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);' 'private static uint WaitForSingleObject(IntPtr handle,uint milliseconds){if(LauncherProbe.FailWait){LauncherProbe.WaitObserved.Set();return 0xffffffff;}return RealWaitForSingleObject(handle,milliseconds);}'
Replace-Interop 'QueryInformationJobObject' 'private static extern bool QueryInformationJobObject(IntPtr job, int informationClass, out JOBOBJECT_BASIC_ACCOUNTING_INFORMATION information, int informationLength, IntPtr returnLength);' 'private static bool QueryInformationJobObject(IntPtr job,int kind,out JOBOBJECT_BASIC_ACCOUNTING_INFORMATION information,int length,IntPtr returned){if(LauncherProbe.FailQuery){information=new JOBOBJECT_BASIC_ACCOUNTING_INFORMATION();LauncherProbe.QueryObserved.Set();return false;}bool ok=RealQueryInformationJobObject(job,kind,out information,length,returned);if(ok&&information.ActiveProcesses>0)LauncherProbe.RealActiveObserved.Set();return ok;}'
Replace-Interop 'CloseHandle' 'private static extern bool CloseHandle(IntPtr handle);' 'private static bool CloseHandle(IntPtr handle){if(handle==LauncherProbe.Job && handle!=IntPtr.Zero){JOBOBJECT_BASIC_ACCOUNTING_INFORMATION information;if(!RealQueryInformationJobObject(handle,1,out information,Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)),IntPtr.Zero)||information.ActiveProcesses>0){System.Threading.Interlocked.Increment(ref LauncherProbe.PrematureCloseAttempts);return false;}LauncherProbe.JobClosed=true;}return RealCloseHandle(handle);}'
Replace-Interop 'TerminateProcess' 'private static extern bool TerminateProcess(IntPtr process, uint exitCode);' 'private static bool TerminateProcess(IntPtr process,uint code){System.Threading.Interlocked.Increment(ref LauncherProbe.TerminationAttempts);return false;}'
$instrumented=Join-Path $fixture 'instrumented-launcher.cs'
[IO.File]::WriteAllText($instrumented,$script:code,[Text.UTF8Encoding]::new($false))
$csc=Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$probe=Join-Path $fixture 'launcher-probe.exe';$child=Join-Path $fixture 'tiny-child.exe'
& $csc /nologo /target:exe /optimize+ /main:LauncherPreservationFixture /r:System.Security.dll /r:System.Runtime.Serialization.dll /r:System.Web.Extensions.dll "/out:$probe" $instrumented (Join-Path $PSScriptRoot 'fixtures\launcher-preservation-probe.cs') *> (Join-Path $ScratchRoot 'compile.log')
if($LASTEXITCODE -ne 0){throw 'Launcher fixture compilation failed; original compiler log retained'}
& $csc /nologo /target:exe /optimize+ /r:System.Web.Extensions.dll "/out:$child" (Join-Path $PSScriptRoot 'fixtures\launcher-preservation-child.cs') *> (Join-Path $ScratchRoot 'child-compile.log')
if($LASTEXITCODE -ne 0){throw 'Owned child compilation failed; original compiler log retained'}
$started=[DateTime]::UtcNow.ToString('o')
$process=Start-Process -FilePath $probe -WorkingDirectory $fixture -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $ScratchRoot 'probe.stdout.log') -RedirectStandardError (Join-Path $ScratchRoot 'probe.stderr.log')
$processHandle=$process.Handle
$identity=[ordered]@{pid=$process.Id;parent_pid=$PID;creation_utc=$process.StartTime.ToUniversalTime().ToString('o');executable=$probe;arguments=@();handle=$processHandle.ToInt64();persistent=$false}
[IO.File]::WriteAllText((Join-Path $ScratchRoot 'probe-process.json'),($identity|ConvertTo-Json),[Text.UTF8Encoding]::new($false))
$process.WaitForExit()
$rows=Get-Content -LiteralPath (Join-Path $fixture 'results.json') -Raw|ConvertFrom-Json
$cases=@($rows|ForEach-Object {[ordered]@{name=$_.mode;status=if($_.passed){'passed'}else{'failed'}}})
$record=[ordered]@{pid=$PID;started=$started;completed=[DateTime]::UtcNow.ToString('o');live_gates='0';cases=$cases;child_processes=@($identity);probe_exit_code=$process.ExitCode;source_sha256=(Get-FileHash -LiteralPath $source).Hash;instrumented_sha256=(Get-FileHash -LiteralPath $instrumented).Hash;fixture_removed=$false;fixture_root=$fixture;scope='Current RunOwnedChild and wait bodies with interop fault injection; actual owned child/descendant and Job; attempted premature close/TerminateProcess never forwarded';limitations=@('No installed launcher/main/auth/Scheduler/native/model/operating acceptance','Existing never-resumed pre-start cleanup not executed');rows=$rows}
[IO.File]::WriteAllText((Join-Path $ScratchRoot 'hidden-launcher-contracts-result.json'),($record|ConvertTo-Json -Depth 8),[Text.UTF8Encoding]::new($false))
if($process.ExitCode -ne 0 -or $rows.Count -ne 3 -or @($rows|Where-Object {-not $_.passed -or $_.termination_attempts -ne 0 -or $_.premature_close_attempts -ne 0}).Count -gt 0){throw 'Launcher preservation regression failed; original records retained'}
Write-Output 'PASS cases=3'
