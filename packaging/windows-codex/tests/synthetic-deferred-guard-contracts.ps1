param([Parameter(Mandatory)][string]$ScratchRoot,[string]$CaseFilter='')
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
if($env:AGENTMEMORY_INTEGRATION -ne '0' -or $env:AGENTMEMORY_CURATE -ne '0'){throw 'Synthetic gates must be zero.'}
$product=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
. (Join-Path $product 'powershell/agentmemory-deferred-closeout.ps1')
. (Join-Path $product 'powershell/Complete-ReleaseBackupReview.ps1')
$tokens=$null;$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot 'synthetic-deferred-plan-contracts.ps1'),[ref]$tokens,[ref]$errors)
if($errors.Count){throw 'Actual fixture source syntax error.'}
foreach($name in @('Check','Put','Json','New-PlanFixture')){
 $fns=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$true))
 if($fns.Count -ne 1){throw 'Fixture helper identity ambiguous.'}
 . ([scriptblock]::Create($fns[0].Extent.Text))
}
$runRoot=Join-Path $ScratchRoot 'fixtures';[void][IO.Directory]::CreateDirectory($runRoot)
$cases=[Collections.Generic.List[object]]::new();$started=[DateTime]::UtcNow.ToString('o')
$effects=@{disposal=0;state_publish=0;task=0}
function Invoke-AgentMemoryRetentionRecycle {$script:effects.disposal++;throw 'Unexpected actual disposition boundary.'}
function Send-CompletedBackupToRecycleBin {$script:effects.disposal++;throw 'Unexpected actual recycle boundary.'}
function Write-AgentMemoryPrivateRetentionManifest {$script:effects.state_publish++;throw 'Unexpected state publication.'}
function Get-ScheduledTask {$script:effects.task++;throw 'Unexpected actual task query.'}
function Get-CimInstance {$script:effects.task++;throw 'Unexpected actual process query.'}
function Reject([scriptblock]$Action){
 $caught=$null
 try{& $Action|Out-Null}catch{$caught=$_}
 Check ($null -ne $caught -and $caught.ScriptStackTrace -match 'Assert-AgentMemoryCloseoutMetadata') 'Expected actual metadata guard rejection'
 return $caught.Exception.Message
}
function Legacy($f,[bool]$Marked=$true){
 Add-Type -AssemblyName System.IO.Compression
 Add-Type -AssemblyName System.IO.Compression.FileSystem
 $zipPath=$f.cold+'.zip';$zip=[IO.Compression.ZipFile]::Open($zipPath,[IO.Compression.ZipArchiveMode]::Create)
 try{
  $inventory=Get-AgentMemoryRetentionInventory $f.cold
  foreach($name in $inventory.Keys){
   if($name.EndsWith('/')){[void]$zip.CreateEntry($name)}
   else{[void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,(Join-Path $f.cold $name),$name)}
  }
 }finally{$zip.Dispose()}
 $prior=$f.state.upgrade_retention.immediate_predecessor
 $f.state.upgrade_retention=[pscustomobject]@{immediate_predecessor=$prior;recovery_archive=$zipPath;recovery_sha256=(Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash}
 if($Marked){$f.state.upgrade_retention|Add-Member -NotePropertyName schema_version -NotePropertyValue 1}
 [IO.Directory]::Move($f.cold,(Join-Path $f.root 'held-cold-original'))
 Json $f.manifest $f.state
}
function Manual($f){
 $current=[pscustomobject]@{release_revision=$f.state.release_revision;data_contract_version=$f.state.data_contract_version;source_package=$f.state.package_relative_path}
 $prior=[pscustomobject]@{release_revision='r700';data_contract_version=5;source_package='runtime/0.9.30-codex-r700/agentmemory'}
 $review=[pscustomobject]@{status='reviewed';entries=@();predecessor_known=$true;omitted_count=0;backup_root=(Join-Path $f.root 'backups/releases');current_release=$current;immediate_predecessor=$prior}
 $decision=Join-Path $f.root 'synthetic-decisions.json'
 Json $decision ([pscustomobject]@{schema_version=1;current_release=$current;immediate_predecessor=$prior;code_data_recovery=[pscustomobject]@{completed=$true;evidence='SYNTHETIC-NOT-OPERATING-ACCEPTANCE';protected_paths=@()};consumers_and_publication=[pscustomobject]@{completed=$true;evidence='SYNTHETIC-NOT-REAL-PERMISSION';protected_paths=@()};decisions=@()})
 return (Complete-ReleaseBackupReview -InstallRoot $f.root -Review $review -DecisionPath $decision -Execute)
}
function Case([string]$Name,[scriptblock]$Body){
 if($CaseFilter -and $Name -notin $CaseFilter.Split(',')){return}
 $f=New-PlanFixture $Name;$script:effects=@{disposal=0;state_publish=0;task=0}
 try{
  $detail=& $Body $f
  Check (($script:effects.Values|Measure-Object -Sum).Sum -eq 0) 'Unexpected operational boundary'
  $cases.Add([ordered]@{name=$Name;status='passed';effects=$script:effects.Clone();details=$detail})
 }catch{$cases.Add([ordered]@{name=$Name;status='failed';effects=$script:effects.Clone();error=$_.Exception.Message});throw}
}
$release=Join-Path $ScratchRoot 'release';$payload=Join-Path $release 'payload'
foreach($name in @('agentmemory-layout.ps1','agentmemory-lifecycle.ps1','agentmemory-upgrade-retention.ps1')){
 [void][IO.Directory]::CreateDirectory((Join-Path $payload 'scripts'))
 [IO.File]::Copy((Join-Path $product ('powershell/'+$name)),(Join-Path $payload ('scripts/'+$name)))
}
[IO.File]::Copy((Join-Path $product 'Initialize-WindowsCodex.ps1'),(Join-Path $release 'Initialize-WindowsCodex.ps1'),$false)
Json (Join-Path $release 'release-manifest.json') ([pscustomobject]@{product_id='agentmemory-codex-windows';downstream_version='0.1.0-synthetic';data_contract_version=5;release_files=@();immutable_files=@()})
$workspace=Join-Path $ScratchRoot 'workspace';[void][IO.Directory]::CreateDirectory($workspace)
$registry=Join-Path $workspace 'projects.json';Json $registry ([pscustomobject]@{projects=@()})
$nodeSource=Join-Path $ScratchRoot 'synthetic-node.cs';$fakeNode=Join-Path $ScratchRoot 'synthetic-node.exe'
Put $nodeSource 'using System; public static class SyntheticNode { public static int Main(string[] a) { if(a.Length!=1 || a[0]!="--version") return 91; Console.WriteLine("v24.22.2"); return 0; } }'
& (Join-Path $env:SystemRoot 'Microsoft.NET/Framework64/v4.0.30319/csc.exe') /nologo /target:exe ('/out:'+$fakeNode) $nodeSource | Out-Null
Check ($LASTEXITCODE -eq 0) 'Synthetic Node compilation failed'
try{
 Case 'strict-json-valid-nesting-and-dictionary-keys' {
  param($f)
  $v=ConvertFrom-AgentMemoryCloseoutObjectJson '{"rows":[{"x":1},{"x":2}],"files":{"a b":1,"path/item.json":2},"empty":{},"list":[]}'
  Check ($v.rows.Count -eq 2 -and $v.files.'a b' -eq 1) 'Valid JSON shape changed'
  'Built-in JSON grammar and per-object duplicate tracking; array objects remain independent'
 }
 Case 'strict-json-single-type-and-mapped-attributes' {
  param($f)
  $v=ConvertFrom-AgentMemoryCloseoutObjectJson '{"__type":"SYNTHETIC","type":"ordinary","a b":1,"item":2,"rows":[{"__type":"A","x":1},{"__type":"B","x":2}]}'
  Check ($v.type -ceq 'ordinary' -and $v.'a b' -eq 1 -and $v.item -eq 2 -and $v.rows.Count -eq 2) 'XML metadata attributes polluted independent object keys'
  'Single __type follows existing Windows ConvertFrom-Json reserved metadata semantics; ordinary type/item keys preserved'
 }
 $invalidJson=@(
  '{"__type":"SYNTHETIC","__Type":"second"}',
  '{"__Type":"first","__type":"SYNTHETIC"}',
  '{"__type":"SYNTHETIC","__type":"second"}',
  '{"x":1,"__type":"SYNTHETIC","__type":"second"}',
  '{"n":{"__type":"SYNTHETIC","__type":"second"}}',
  '{"n":{"__type":"SYNTHETIC","__TYPE":"second"}}',
  '{"rows":[{"__type":"SYNTHETIC","__type":"second"}]}',
  '{"\u005f\u005ftype":"SYNTHETIC","__type":"second"}',
  '{"x":1,"x":2}',
  '{"X":1,"x":2}',
  '{"\u0078":1,"x":2}',
  '{"a b":1,"a b":2}',
  '{"rows":[{"x":1,"x":2}]}',
  '{"x":1 /*synthetic comment*/}',
  '{"x":{ }',
  '{"x":1}{"y":2}'
 )
 for($i=0;$i -lt $invalidJson.Count;$i++){
  $raw=$invalidJson[$i]
  Case ('strict-json-reject-'+$i) {
   param($f)
   $caught=$null;try{[void](ConvertFrom-AgentMemoryCloseoutObjectJson $raw)}catch{$caught=$_}
   Check ($null -ne $caught -and $caught.Exception.Message -match 'JSON') 'Invalid/duplicate JSON was accepted'
   'Ambiguous JSON rejected without echoing input body'
  }
 }
 Case 'duplicate-wire-actual-default-entrypoints' {
  param($f)
  Legacy $f
  $normal=[IO.File]::ReadAllText($f.manifest)
  $wire=$normal.Insert($normal.IndexOf('{')+1,'"upgrade_retention":{"schema_version":2,"recovery_directory":"SYNTHETIC"},')
  Put $f.manifest $wire
  $before=(Get-FileHash -LiteralPath $f.manifest -Algorithm SHA256).Hash
  $a=Complete-AgentMemoryAutomaticRetention -InstallRoot $f.root -CurrentManifest $f.state
  $b=Complete-AgentMemoryPackageCloseout -ScratchDirectory (Split-Path -Parent $f.package) -InstallRoot $f.root -RetirePackageRoots @($f.package) -Execute -ConsumersPublicationDiagnosisEnded
  $c=Complete-AgentMemoryPrivatePackageCloseout -InstallRoot $f.root -ReleaseRoot $f.package
  $d=Manual $f
  foreach($r in @($a,$b,$c,$d)){Check ($r.status -ceq 'incomplete') 'Duplicate wire keys bypassed production guard'}
  Check ((Get-FileHash -LiteralPath $f.manifest -Algorithm SHA256).Hash -ceq $before) 'Wire failure changed source metadata'
  'Four actual entrypoints HOLD with source bytes preserved'
 }
 Case 'automatic-retention-uses-locked-live-retention' {
  param($f)
  Legacy $f
  function Get-CimInstance {return @()}
  function Get-ScheduledTask {return @()}
  function Invoke-AgentMemoryRetentionRecycle {param($Path,$ProtectedPaths,[switch]$PackageJunctions);return [pscustomobject]@{path=$Path;synthetic_spy_only=$true}}
  $stale=$f.state|ConvertTo-Json -Depth 30|ConvertFrom-Json
  $stale.upgrade_retention.recovery_archive=(Join-Path $f.root 'backups/releases/19990101T000000000Z.zip')
  $stale.upgrade_retention.immediate_predecessor.release_revision='r699'
  $before=(Get-FileHash -LiteralPath $f.manifest -Algorithm SHA256).Hash
  $liveResult=Complete-AgentMemoryAutomaticRetention -InstallRoot $f.root -CurrentManifest $f.state
  $staleResult=Complete-AgentMemoryAutomaticRetention -InstallRoot $f.root -CurrentManifest $stale
  Check ($liveResult.status -ceq 'disposed' -and $staleResult.status -ceq 'disposed') 'Stale caller still changes locked live plan'
  Check (($liveResult|ConvertTo-Json -Depth 30 -Compress) -ceq ($staleResult|ConvertTo-Json -Depth 30 -Compress)) 'Stale caller changed candidate/protection outcome'
  Check ((Get-FileHash -LiteralPath $f.manifest -Algorithm SHA256).Hash -ceq $before) 'Synthetic comparison changed source metadata'
  foreach($entry in $staleResult.attempted){Check (Test-Path -LiteralPath $entry.path) 'A fake disposition removed real fixture data'}
  'Actual function, no process/task consumers, recycle spy only; both results identical; all originals present'
 }
 foreach($marked in @($false,$true)){
  $m=$marked
  Case ('legacy-retention-'+$m) {param($f)Legacy $f $m;Assert-AgentMemoryCloseoutMetadata -Manifest $f.state -InstallRoot $f.root;Assert-AgentMemoryCloseoutMetadata -Manifest $f.state -InstallRoot $f.root -Operation update;'known legacy shape allowed; actual disposition proof still required'}
 }
 $variants=@('resource-null','resource-empty','resource-completed','schema2','mixed-directory','schema-string','schema-bool','schema-float','schema-array','schema-null','retention-array','unknown-field','prior-foreign-type','pins-scalar')
 foreach($variant in $variants){
  $v=$variant
  Case ('guard-entrypoints-'+$v) {
   param($f)
   Legacy $f
   switch($v){
    'resource-null' {$f.state|Add-Member -NotePropertyName resource_closeout -NotePropertyValue $null}
    'resource-empty' {$f.state|Add-Member -NotePropertyName resource_closeout -NotePropertyValue ([pscustomobject]@{})}
    'resource-completed' {$f.state|Add-Member -NotePropertyName resource_closeout -NotePropertyValue ([pscustomobject]@{schema_version=1;status='completed';kind='agentmemory-resource-closeout'})}
    'schema2' {$f.state.upgrade_retention.schema_version=2}
    'mixed-directory' {$f.state.upgrade_retention|Add-Member -NotePropertyName recovery_directory -NotePropertyValue $f.cold}
    'schema-string' {$f.state.upgrade_retention.schema_version='1'}
    'schema-bool' {$f.state.upgrade_retention.schema_version=$true}
    'schema-float' {$f.state.upgrade_retention.schema_version=[decimal]1.5}
    'schema-array' {$f.state.upgrade_retention.schema_version=@(1)}
    'schema-null' {$f.state.upgrade_retention.schema_version=$null}
    'retention-array' {$f.state.upgrade_retention=@($f.state.upgrade_retention)}
    'unknown-field' {$f.state.upgrade_retention|Add-Member -NotePropertyName unexpected -NotePropertyValue $true}
    'prior-foreign-type' {$f.state.upgrade_retention.immediate_predecessor.data_contract_version='5'}
    'pins-scalar' {$f.state.upgrade_retention|Add-Member -NotePropertyName pinned_paths -NotePropertyValue 'SYNTHETIC'}
   }
   Json $f.manifest $f.state
   $before=(Get-FileHash -LiteralPath $f.manifest -Algorithm SHA256).Hash
   $qbefore=(Get-FileHash -LiteralPath $f.qualification -Algorithm SHA256).Hash
   $reason=Reject {Assert-AgentMemoryCloseoutMetadata -Manifest $f.state -InstallRoot $f.root}
   $a=Complete-AgentMemoryAutomaticRetention -InstallRoot $f.root -CurrentManifest $f.state
   $b=Complete-AgentMemoryPackageCloseout -ScratchDirectory (Split-Path -Parent $f.package) -InstallRoot $f.root -RetirePackageRoots @($f.package) -Execute -ConsumersPublicationDiagnosisEnded
   $c=Complete-AgentMemoryPrivatePackageCloseout -InstallRoot $f.root -ReleaseRoot $f.package
   $d=Manual $f
   foreach($result in @($a,$b,$c,$d)){Check ($result.status -ceq 'incomplete') 'A production default entrypoint bypassed deferred/unknown guard'}
   Check ($a.attempted.Count -eq 0 -and $b.attempted.Count -eq 0 -and $d.attempted.Count -eq 0) 'An action was attempted'
   Check ((Get-FileHash -LiteralPath $f.manifest -Algorithm SHA256).Hash -ceq $before) 'Guard changed manifest'
   Check ((Get-FileHash -LiteralPath $f.qualification -Algorithm SHA256).Hash -ceq $qbefore) 'Guard changed qualification'
   [ordered]@{guard_reason=$reason;production_entrypoints=4;manifest_unchanged=$true;qualification_unchanged=$true}
  }
 }
 foreach($variant in @('valid','foreign-nonce','outside-root','changed-bytes','unknown-field','null','wrong-revision')){
  $v=$variant
  Case ('pending-upgrade-'+$v) {
   param($f)
   $f.state.PSObject.Properties.Remove('upgrade_retention')
   $f.state|Add-Member -NotePropertyName pending_upgrade_recovery -NotePropertyValue ([pscustomobject]@{backup_root=$f.cold;release_revision='r700'})
   switch($v){
    'foreign-nonce' {$f.state.install_nonce='SYNTHETIC-FOREIGN'}
    'outside-root' {$f.state.pending_upgrade_recovery.backup_root=(Join-Path $ScratchRoot 'unowned/releases/20261104T000000000Z')}
    'changed-bytes' {Put (Join-Path $f.cold 'data/synthetic.txt') 'SYNTHETIC-CORRUPTED'}
    'unknown-field' {$f.state.pending_upgrade_recovery|Add-Member -NotePropertyName unexpected -NotePropertyValue $true}
    'null' {$f.state.pending_upgrade_recovery=$null}
    'wrong-revision' {$f.state.pending_upgrade_recovery.release_revision='r699'}
   }
   Json $f.manifest $f.state
   [void](Reject {Assert-AgentMemoryCloseoutMetadata -Manifest $f.state -InstallRoot $f.root})
   if($v -ceq 'valid'){
    Assert-AgentMemoryCloseoutMetadata -Manifest $f.state -InstallRoot $f.root -Operation update
    'actual complete legacy cold proof allows existing update resume; default retirement remains HOLD'
   }else{[void](Reject {Assert-AgentMemoryCloseoutMetadata -Manifest $f.state -InstallRoot $f.root -Operation update});'unproven pending recovery HOLD'}
  }
 }
 foreach($variant in @('deferred','schema2')){
  $v=$variant
  Case ('actual-installer-prestop-'+$v) {
   param($f)
   if($v -ceq 'deferred'){
    Legacy $f
    $f.state|Add-Member -NotePropertyName resource_closeout -NotePropertyValue ([pscustomobject]@{schema_version=1})
   }
   Json $f.manifest $f.state
   $before=(Get-FileHash -LiteralPath $f.manifest -Algorithm SHA256).Hash
   $reason=Reject {& (Join-Path $product 'Install-WindowsCodex.ps1') -ReleaseRoot $release -InstallRoot $f.root -WorkspaceRoot $workspace -ProjectRegistry $registry -NodePath $fakeNode -ManagedRequirementsPath (Join-Path $ScratchRoot 'not-written.toml') -Execute}
   Check ((Get-FileHash -LiteralPath $f.manifest -Algorithm SHA256).Hash -ceq $before) 'Actual installer changed fixture metadata'
   [ordered]@{entrypoint='actual installer source with synthetic Node/release';guard_reason=$reason;manifest_unchanged=$true}
  }
 }
 foreach($resource in @($null,[pscustomobject]@{status='deferred'},[pscustomobject]@{schema_version=999},[pscustomobject]@{owner_sid='SYNTHETIC-FOREIGN';install_root='D:\SYNTHETIC';install_nonce='SYNTHETIC-FOREIGN'})){
  $resourceValue=$resource
  foreach($execute in @($false,$true)){
   $executePrepared=$execute
   Case ('actual-prepared-guard-'+$cases.Count+'-'+$executePrepared) {
    param($f)
    $f.state.installation_status='prepared'
    $f.state|Add-Member -NotePropertyName resource_closeout -NotePropertyValue $resourceValue
    Json $f.manifest $f.state
    $before=(Get-FileHash -LiteralPath $f.manifest -Algorithm SHA256).Hash
    $reason=Reject {& (Join-Path $product 'Install-WindowsCodex.ps1') -ReleaseRoot $release -InstallRoot $f.root -WorkspaceRoot $workspace -ProjectRegistry $registry -NodePath $fakeNode -ManagedRequirementsPath (Join-Path $ScratchRoot 'not-written.toml') -ActivatePrepared -Execute:$executePrepared}
    Check ((Get-FileHash -LiteralPath $f.manifest -Algorithm SHA256).Hash -ceq $before) 'Prepared rejection changed fixture metadata'
    [ordered]@{entrypoint='unmodified actual installer/initializer';execute=$executePrepared;guard_reason=$reason;manifest_unchanged=$true;auth_boundary='not reached'}
   }
  }
 }
 $installAst=[Management.Automation.Language.Parser]::ParseFile((Join-Path $product 'Install-WindowsCodex.ps1'),[ref]$tokens,[ref]$errors)
 Check ($errors.Count -eq 0) 'Actual installer syntax invalid'
 $tries=@($installAst.FindAll({param($n)$n -is [Management.Automation.Language.TryStatementAst] -and $n.Body.Statements.Count -gt 4 -and $n.Body.Statements[0] -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Body.Statements[0].Left.Extent.Text -ceq '$cutoverLock'},$true))
 Check ($tries.Count -eq 1) 'Actual cutover boundary ambiguous'
 $statements=$tries[0].Body.Statements
 $stop=@($statements | Where-Object {$_.Extent.Text -match '^Stop-OwnedRuntimeForCutover '})
 Check ($stop.Count -eq 1) 'Actual owned-stop boundary ambiguous'
 $first=@($statements | Where-Object {$_.Extent.EndOffset -le $stop[0].Extent.EndOffset} | ForEach-Object {$_.Extent.Text})
 Check ($first.Count -ge 5 -and $first[1] -match 'installedMetadataSha256' -and $first[2] -match '^Assert-AgentMemoryCloseoutMetadata ' -and $first[3] -match '^\$cutoverOwnerSid = Get-OwnedInstallSidForCutover ') 'Guard no longer precedes actual owner lookup and stop'
 $cutoverBoundary=[scriptblock]::Create($first -join "`n")
 function Get-OwnedInstallSidForCutover {$script:effects.task++;throw 'Unexpected cutover owner lookup'}
 function Stop-OwnedRuntimeForCutover {$script:effects.task++;throw 'Unexpected cutover stop'}
 Case 'actual-cutover-lock-metadata-drift' {
  param($f)
  Legacy $f
  $root=$f.root;$installManifestPath=$f.manifest;$installed=$f.state;$taskRegistrations=@();$cutoverLock=$null
  $installedMetadataSha256=(Get-FileHash -LiteralPath $f.manifest -Algorithm SHA256).Hash
  $f.state|Add-Member -NotePropertyName resource_closeout -NotePropertyValue ([pscustomobject]@{schema_version=1});Json $f.manifest $f.state
  $caught=$null
  try{try{. $cutoverBoundary}catch{$caught=$_}}finally{if($cutoverLock){$cutoverLock.Dispose()}}
  Check ($null -ne $caught -and $caught.Exception.Message -match 'metadata changed before owned cutover') 'Stale preflight metadata reached stop boundary'
  'actual under-lock hash mismatch, stop0; fixture state intentionally changed by harness'
 }
 Case 'actual-cutover-lock-deferred-guard' {
  param($f)
  Legacy $f
  $f.state|Add-Member -NotePropertyName resource_closeout -NotePropertyValue ([pscustomobject]@{schema_version=1});Json $f.manifest $f.state
  $root=$f.root;$installManifestPath=$f.manifest;$installed=$f.state;$taskRegistrations=@();$cutoverLock=$null
  $installedMetadataSha256=(Get-FileHash -LiteralPath $f.manifest -Algorithm SHA256).Hash
  try{[void](Reject {. $cutoverBoundary})}finally{if($cutoverLock){$cutoverLock.Dispose()}}
  'actual under-lock guard reached before stop, stop0'
 }
}finally{
 $proc=[Diagnostics.Process]::GetCurrentProcess()
 Json (Join-Path $ScratchRoot 'deferred-guard-result.json') ([ordered]@{scope='actual production guard entrypoints and real synthetic cold recovery, no operating resources';runtime=$PSVersionTable.PSVersion.ToString();started=$started;completed=[DateTime]::UtcNow.ToString('o');pid=$PID;creation_utc=$proc.StartTime.ToUniversalTime().ToString('o');command_line=[Environment]::CommandLine;cases=@($cases);case_filter=$CaseFilter;fixture_root=$runRoot;cleanup='preserved for original review';limitations=@('No strict binding/state/request reader or registration publisher yet','No actual service/task/auth/ACL/Job/model calls','No Windows/native/operating acceptance')})
}
