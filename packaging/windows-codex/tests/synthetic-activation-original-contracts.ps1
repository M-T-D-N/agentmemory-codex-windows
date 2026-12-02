param([Parameter(Mandatory)][string]$ScratchRoot)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
if($env:AGENTMEMORY_INTEGRATION -ne '0' -or $env:AGENTMEMORY_CURATE -ne '0'){throw 'Synthetic gates must remain zero.'}
$product=Split-Path -Parent $PSScriptRoot
. (Join-Path $product 'powershell/agentmemory-upgrade-retention.ps1')
. (Join-Path $product 'Initialize-WindowsCodex.ps1')
function Put($Path,$Text){[void][IO.Directory]::CreateDirectory((Split-Path -Parent $Path));[IO.File]::WriteAllText($Path,$Text,[Text.UTF8Encoding]::new($false))}
function Json($Path,$Value){Put $Path ($Value|ConvertTo-Json -Depth 30)}
function Check($Value,$Message){if(-not $Value){throw $Message}}
$tokens=$null;$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $product 'Initialize-WindowsCodex.ps1'),[ref]$tokens,[ref]$errors)
Check ($errors.Count -eq 0) 'Production initializer syntax invalid.'
$functions=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq 'Invoke-FreshInstallation'},$true))
Check ($functions.Count -eq 1) 'Production fresh function ambiguous.'
$authCalls=@($functions[0].FindAll({param($n)$n -is [Management.Automation.Language.InvokeMemberExpressionAst] -and $n.Extent.Text.StartsWith('[Security.Cryptography.ProtectedData]::Unprotect(')},$true))
Check ($authCalls.Count -eq 1) 'Synthetic authentication seam ambiguous.'
$raw=$functions[0].Extent.Text
$start=$authCalls[0].Extent.StartOffset-$functions[0].Extent.StartOffset
$testFunction=$raw.Remove($start,$authCalls[0].Extent.Text.Length).Insert($start,'(Get-SyntheticPreparedSecret)')
. ([scriptblock]::Create($testFunction))
$assignment=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -ceq '$installed' -and $n.Right.Extent.Text -match 'schema_version = 3; status = .prepared.'},$true))
Check ($assignment.Count -eq 1) 'Production prepared producer ambiguous.'
$producer=[scriptblock]::Create($assignment[0].Extent.Text)
$script:effects=@{};$script:fakeTasks=@{}
function Get-SyntheticPreparedSecret {$script:effects.auth_spy++;return ,([Text.Encoding]::UTF8.GetBytes('SYNTHETIC-NOT-A-REAL-KEY'))}
function Assert-AgentMemoryInstallNodeIdentity {}
function Get-ManagedDataContractVersion {param($Manifest);return $Manifest.data_contract_version}
function New-HookArtifacts {param($Root,$Spec);return [pscustomobject]@{Toml='SYNTHETIC-HOOKS';Json='{}'}}
function Import-Module {param($Name,$ErrorAction)}
function Get-InstallPortConflicts {return @()}
function New-ScheduledTaskPrincipal {param($UserId,$LogonType,$RunLevel);return 'SYNTHETIC'}
function New-ScheduledTaskSettingsSet {param($MultipleInstances,$ExecutionTimeLimit,$RestartCount,$RestartInterval,[switch]$AllowStartIfOnBatteries,[switch]$DontStopIfGoingOnBatteries);return 'SYNTHETIC'}
function New-ScheduledTaskAction {param($Execute,$Argument,$WorkingDirectory);return 'SYNTHETIC'}
function New-ScheduledTaskTrigger {param([switch]$AtLogOn,$User);return 'SYNTHETIC'}
function New-ScheduledTask {param($Action,$Principal,$Settings,$Description,$Trigger);return [pscustomobject]@{Description=$Description}}
function Register-ScheduledTask {param($TaskPath,$TaskName,$InputObject,$ErrorAction);if($variant -ceq 'failure-register' -and $TaskName -like '*-Watchdog-*'){throw 'SYNTHETIC second registration failure'};$script:effects.task_register++;$script:fakeTasks[$TaskName]=[pscustomobject]@{TaskName=$TaskName;Description=$InputObject.Description}}
function Get-ScheduledTask {param($TaskPath,$TaskName,$ErrorAction);return $script:fakeTasks[$TaskName]}
function Unregister-ScheduledTask {param($InputObject,[switch]$Confirm);$script:effects.task_remove++;$script:fakeTasks.Remove($InputObject.TaskName)}
function Set-InstalledNodeIdentity {param($Manifest,$Identity,$NodePath);$Manifest.node_path=$NodePath;$Manifest.node_version=$Identity.Version}
function Write-Utf8NoBom {param($Path,$Text);$script:effects.file_write++;if($variant -ceq 'failure-write' -and $Path -ceq $installManifestPath){throw 'SYNTHETIC manifest write failure'};Put $Path $Text}
$workspace=Join-Path $ScratchRoot 'workspace';[void][IO.Directory]::CreateDirectory($workspace)
$registry=Join-Path $workspace 'projects.json';Json $registry ([pscustomobject]@{projects=@()})
$node=Join-Path $ScratchRoot 'synthetic-node-not-executed.exe';Put $node 'SYNTHETIC-NOT-EXECUTABLE'
$installNodeIdentity=[pscustomobject]@{Path=$node;Version='v24.22.2'}
$release=Join-Path $ScratchRoot 'release';$payload=Join-Path $release 'payload'
Json (Join-Path $payload 'config/hook-spec.json') ([pscustomobject]@{events=@()})
[void][IO.Directory]::CreateDirectory((Join-Path $payload 'scripts'));[IO.File]::Copy((Join-Path $product 'powershell/agentmemory-upgrade-retention.ps1'),(Join-Path $payload 'scripts/agentmemory-upgrade-retention.ps1'),$false)
$releaseManifest=[pscustomobject]@{product='SYNTHETIC';product_id='agentmemory-codex-windows';downstream_version='0.1.0-synthetic';agentmemory_version='0.9.30';release_revision='r701';package_relative_path='runtime/0.9.30-codex-r701/agentmemory';immutable_files=@()}
$releaseManifestPath=Join-Path $release 'release-manifest.json';Json $releaseManifestPath $releaseManifest
$targetDataContract=5;$servicePorts=[pscustomobject]@{rest=32001;stream=32002;viewer=32003;mcp=32004;engine=60001}
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value

. (Join-Path $product 'powershell/agentmemory-deferred-closeout.ps1')
$variant='normal';$root=Join-Path $ScratchRoot 'fixture'
foreach($name in @('config','data','home','scripts','backups/releases','runtime/0.9.30-codex-r701/agentmemory','runtime/0.9.30-codex-r702/agentmemory','runtime/0.9.30-codex-r703/agentmemory')){[void][IO.Directory]::CreateDirectory((Join-Path $root $name))}
foreach($revision in @(701,702,703)){Put (Join-Path $root ('runtime/0.9.30-codex-r'+$revision+'/agentmemory/synthetic.txt')) ('SYNTHETIC-CODE-R'+$revision)}
$ownerPath=Join-Path $root '.agentmemory-install-owner.json';$installManifestPath=Join-Path $root 'config/install-manifest.json'
$nonce='SYNTHETIC-'+[Guid]::NewGuid().ToString('N')
$runtime701=Join-Path $root 'runtime/0.9.30-codex-r701'
$relative701='runtime/0.9.30-codex-r701/agentmemory/synthetic.txt'
$hashes=[ordered]@{};$hashes[$relative701]=(Get-FileHash -LiteralPath (Join-Path $root $relative701) -Algorithm SHA256).Hash
$releaseManifest.immutable_files=@([pscustomobject]@{path=$relative701;sha256=$hashes[$relative701]})
Json $releaseManifestPath $releaseManifest
. $producer
Json $installManifestPath $installed
$preparedBytes=[IO.File]::ReadAllBytes($installManifestPath)
$preparedDigest=Get-PreparedActivationDigest $preparedBytes
Json $ownerPath ([pscustomobject]@{schema_version=1;install_nonce=$nonce;intended_root=$root})
Json (Join-Path $root 'config/codex-workspace.json') ([pscustomobject]@{workspace_root=$workspace;project_registry=$registry;service_ports=$servicePorts})
Put (Join-Path $root 'config/managed-requirements.toml') 'SYNTHETIC-HOOKS'
Put (Join-Path $root 'config/secret.dpapi') 'SYNTHETIC-OPAQUE-BYTES-NOT-A-REAL-KEY'
Put (Join-Path $root 'data/synthetic.txt') 'SYNTHETIC-NOT-OPERATING-DATA'
Put (Join-Path $root 'scripts/synthetic.ps1') '# SYNTHETIC'
$managedRequirements=Join-Path $ScratchRoot 'synthetic-managed.toml'
$script:effects=@{auth_spy=0;task_register=0;task_remove=0;file_write=0};$script:fakeTasks=@{}
$activation=Invoke-FreshInstallation -Activate -Execute|ConvertFrom-Json
Check ($activation.activated -and $script:effects.task_register -eq 2) 'Actual activation producer did not finish in synthetic boundary'
$originalPath=[string]$activation.activation_manifest_original
$originalBytes=[IO.File]::ReadAllBytes($originalPath)
$originalDigest=Get-PreparedActivationDigest $originalBytes
Check ($preparedDigest -ceq $originalDigest) 'Production original bytes differ from prepared input'
$snapshot=ConvertFrom-AgentMemoryCloseoutObjectJson ([Text.Encoding]::UTF8.GetString($originalBytes))
Check ($snapshot.install_nonce -ceq $nonce -and $snapshot.install_root -ceq $root -and $snapshot.owner_sid -ceq $sid -and $snapshot.installation_status -ceq 'prepared') 'Production original identity differs'
$ownerDigest=(Get-FileHash -LiteralPath $ownerPath -Algorithm SHA256).Hash
$r701=ConvertFrom-AgentMemoryCloseoutObjectJson ([IO.File]::ReadAllText($installManifestPath))
$historical=Join-Path $root 'backups/historical'
[void][IO.Directory]::CreateDirectory($historical)
New-AgentMemoryColdRecovery -InstallRoot $root -BackupRoot $historical -PreviousManifest $r701 -IncludeData
$r702=$r701|ConvertTo-Json -Depth 30|ConvertFrom-Json
$r702.release_revision='r702';$r702.package_relative_path='runtime/0.9.30-codex-r702/agentmemory'
$key702='runtime/0.9.30-codex-r702/agentmemory/synthetic.txt'
$r702.source_hashes=[pscustomobject]@{};$r702.source_hashes|Add-Member -NotePropertyName $key702 -NotePropertyValue (Get-FileHash -LiteralPath (Join-Path $root $key702) -Algorithm SHA256).Hash
Json $installManifestPath $r702
$cold=Join-Path $root 'backups/releases/20261104T000036000Z'
[void][IO.Directory]::CreateDirectory($cold)
New-AgentMemoryColdRecovery -InstallRoot $root -BackupRoot $cold -PreviousManifest $r702 -IncludeData
$r703=$r702|ConvertTo-Json -Depth 30|ConvertFrom-Json
$r703.release_revision='r703';$r703.package_relative_path='runtime/0.9.30-codex-r703/agentmemory'
$key703='runtime/0.9.30-codex-r703/agentmemory/synthetic.txt'
$r703.source_hashes=[pscustomobject]@{};$r703.source_hashes|Add-Member -NotePropertyName $key703 -NotePropertyValue (Get-FileHash -LiteralPath (Join-Path $root $key703) -Algorithm SHA256).Hash
$r703|Add-Member -NotePropertyName upgrade_retention -NotePropertyValue ([pscustomobject]@{schema_version=2;recovery_directory=$cold;immediate_predecessor=[pscustomobject]@{release_revision='r702';data_contract_version=5;package_relative_path=$r702.package_relative_path}})
Json $installManifestPath $r703
function Get-CimInstance {return @()}
function Get-ScheduledTask {return @()}
function Invoke-AgentMemoryRetentionRecycle {throw 'No disposition is allowed'}
function Prepare-AgentMemoryDeferredRecoveryArchive {throw 'No archive preparation is allowed'}

$baselineManifest=[IO.File]::ReadAllBytes($installManifestPath)
$baselineOriginal=[IO.File]::ReadAllBytes($originalPath)
$baselineOwner=[IO.File]::ReadAllBytes($ownerPath)
$rows=@()
function Observe([string]$Name,[bool]$Expected) {
 $before=@((Get-FileHash $installManifestPath).Hash,(Get-FileHash $originalPath).Hash,(Get-FileHash $ownerPath).Hash)
 $context=$null
 try {
  $live=ConvertFrom-AgentMemoryCloseoutObjectJson ([IO.File]::ReadAllText($installManifestPath))
  $inventory=Get-AgentMemoryRetentionInventoryPlan -InstallRoot $root -Live $live -Predecessor $r702 -RecoveryPaths @($cold)
  $consumers=@(Get-AgentMemoryRetentionConsumerIssues -InstallRoot $root -Retention $live.upgrade_retention -AllCandidates $inventory.candidates -RuntimeEvidence $inventory.runtime_evidence)
  $plan=Get-AgentMemoryRetentionPlan -InstallRoot $root -Live $live -Predecessor $r702 -RecoveryPaths @($cold)
  $context=New-AgentMemoryCloseoutContext -InstallRoot $root -ExpectedManifestSha256 $before[0]
  $basis=Read-AgentMemoryDeferredColdProof -Context $context -Path $cold -ExpectedRecoverySetSha256 (Get-FileHash -LiteralPath (Join-Path $cold 'recovery-set.json') -Algorithm SHA256).Hash -CreationTicks (Get-Item -LiteralPath $cold).CreationTimeUtc.Ticks
  $collector=Get-AgentMemoryDeferredResourcePlan -Context $context -RecoveryBasis $basis
  $actual=$inventory.status -ceq 'planned' -and $consumers.Count -eq 0 -and $plan.status -ceq 'planned' -and $collector.status -ceq 'planned'
  $row=[ordered]@{name=$Name;expected_planned=$Expected;planned=$actual;inventory=$inventory.status;consumers=$consumers.Count;plan=$plan.status;collector=$collector.status;reason=@($collector.unresolved|ForEach-Object reason)}
 } catch {
  $actual=$false
  $row=[ordered]@{name=$Name;expected_planned=$Expected;planned=$false;reason=$_.Exception.Message}
 } finally {if($context){Close-AgentMemoryCloseoutContext $context}}
 $after=@((Get-FileHash $installManifestPath).Hash,(Get-FileHash $originalPath).Hash,(Get-FileHash $ownerPath).Hash)
 Check (($before -join '|') -ceq ($after -join '|')) ('Read-only bytes changed: '+$Name)
 $row.preserved=$true;$row.satisfied=$actual -eq $Expected
 $script:rows+=@($row)
 Json (Join-Path $ScratchRoot 'RESULT.json') ([ordered]@{scope='Actual fresh producer and read-only consumer/default/collector, synthetic metadata revisions only; no real installation/disposal';rows=$script:rows;effects=$script:effects;passed=@($script:rows|Where-Object satisfied).Count;failed=@($script:rows|Where-Object {-not $_.satisfied}).Count})
 Check $row.satisfied ('Unexpected classification: '+($row|ConvertTo-Json -Depth 8 -Compress))
}
function Restore {
 [IO.File]::WriteAllBytes($installManifestPath,$baselineManifest)
 [IO.File]::WriteAllBytes($originalPath,$baselineOriginal)
 [IO.File]::WriteAllBytes($ownerPath,$baselineOwner)
 $script:syntheticProcesses=@();$script:syntheticTasks=@()
}
function Rebind($Original) {
 Json $originalPath $Original
 $live=ConvertFrom-AgentMemoryCloseoutObjectJson ([Text.Encoding]::UTF8.GetString($baselineManifest))
 $live.activation_manifest_original.sha256=(Get-FileHash $originalPath).Hash
 Json $installManifestPath $live
}
function Get-CimInstance {return $script:syntheticProcesses}
function Get-ScheduledTask {return $script:syntheticTasks}
Restore
Observe 'actual-fresh-two-revision-consumer-plan-collector' $true
foreach($case in @('unknown-top','unknown-security','unknown-adoption','nested-adoption','extra-source-retired','extra-source-unrelated','bad-source-hash','noncanonical-source','mixed-closeout','bad-owner-hash','missing-binding','original-mutation')) {
 Restore
 $original=ConvertFrom-AgentMemoryCloseoutObjectJson ([Text.Encoding]::UTF8.GetString($baselineOriginal))
 switch($case){
  'unknown-top' {$original|Add-Member -NotePropertyName unknown -NotePropertyValue $r701.package_relative_path}
  'unknown-security' {$original.security|Add-Member -NotePropertyName unknown -NotePropertyValue @{path=$r701.package_relative_path}}
  'unknown-adoption' {$original|Add-Member -NotePropertyName upstream_adoption -NotePropertyValue @{source_version='0.9.30';source_package='D:\SYNTHETIC\package';source_data='D:\SYNTHETIC\data';original_preserved=$true;unknown='extra'}}
  'nested-adoption' {$original|Add-Member -NotePropertyName upstream_adoption -NotePropertyValue @{source_version=@{nested='bad'};source_package='D:\SYNTHETIC\package';source_data='D:\SYNTHETIC\data';original_preserved=$true}}
  'extra-source-retired' {$original.source_hashes|Add-Member -NotePropertyName ($r701.package_relative_path+'/unknown.txt') -NotePropertyValue ('A'*64)}
  'extra-source-unrelated' {$original.source_hashes|Add-Member -NotePropertyName 'unknown/extra.txt' -NotePropertyValue ('A'*64)}
  'bad-source-hash' {$original.source_hashes.PSObject.Properties[$relative701].Value=('A'*64)}
  'noncanonical-source' {$original.source_hashes|Add-Member -NotePropertyName 'runtime/../unknown.txt' -NotePropertyValue ('A'*64)}
  'mixed-closeout' {$original|Add-Member -NotePropertyName resource_closeout -NotePropertyValue @{schema_version=1}}
 }
 Rebind $original
 if($case -eq 'bad-owner-hash'){$live=Get-Content -Raw $installManifestPath|ConvertFrom-Json;$live.activation_manifest_original.owner_sha256='B'*64;Json $installManifestPath $live}
 if($case -eq 'missing-binding'){$live=Get-Content -Raw $installManifestPath|ConvertFrom-Json;$live.PSObject.Properties.Remove('activation_manifest_original');Json $installManifestPath $live}
 if($case -eq 'original-mutation'){[IO.File]::AppendAllText($originalPath,' ')}
 Observe $case $false
}
Restore
# Reuse the actual adoption producer assignment, with a synthetic source identity only.
$adoptionAst=[Management.Automation.Language.Parser]::ParseFile((Join-Path $product 'Adopt-WindowsCodex.ps1'),[ref]$tokens,[ref]$errors)
$adoption=@($adoptionAst.FindAll({param($n)$n -is [Management.Automation.Language.PipelineAst] -and $n.Extent.Text.StartsWith('$manifest | Add-Member -NotePropertyName upstream_adoption')},$true))
Check ($adoption.Count -eq 1) 'Actual adoption producer ambiguous'
$source=[pscustomobject]@{Version='0.9.30';Package='D:\SYNTHETIC-UPSTREAM\package';Data='D:\SYNTHETIC-UPSTREAM\data'}
$manifest=ConvertFrom-AgentMemoryCloseoutObjectJson ([Text.Encoding]::UTF8.GetString($baselineOriginal))
. ([scriptblock]::Create($adoption[0].Extent.Text))
Rebind $manifest
Observe 'actual-adoption-producer-shape' $true
Restore
$normal=Join-Path $root 'config/synthetic-live-consumer.json'
Json $normal @{runtime=$runtime701};Observe 'normal-config-consumer' $false
Json $normal @{}
foreach($kind in @('process','task','original-reference')){
 Restore
 if($kind -eq 'process'){$script:syntheticProcesses=@([pscustomobject]@{CommandLine=$runtime701})}
 if($kind -eq 'task'){$script:syntheticTasks=@([pscustomobject]@{Actions=@([pscustomobject]@{Execute=$runtime701;Arguments='';WorkingDirectory=$root})})}
 if($kind -eq 'original-reference'){Json $normal @{runtime=(Split-Path -Leaf $originalPath)}}
 Observe $kind $false
 Json $normal @{}
}
Restore
$fake=Join-Path $root 'config/install-manifest.activation-00000000000000000000000000000000.original.json'
Json $fake @{install_nonce='FOREIGN';package_relative_path=$r701.package_relative_path};Observe 'unbound-foreign-lookalike' $false
Json $fake @{}
$held=Open-AgentMemoryActivationOriginalEvidence $root
try {
 foreach($path in @($installManifestPath,$originalPath,$ownerPath)) {
  $blocked=$false
  try{$stream=[IO.File]::Open($path,'Open','Write','ReadWrite');$stream.Dispose()}catch [IO.IOException]{$blocked=$true}
  Check $blocked 'Read handles did not prevent mutation'
 }
}finally{for($i=$held.handles.Count-1;$i -ge 0;$i--){$held.handles[$i].Dispose()}}
Observe 'held-current-original-owner-deny-write' $true
Restore
# Model an already-approved relocation without moving or modifying any owner/original bytes.
# Exact existing identity contract allows the recorded old root, not arbitrary roots.
$currentRoot=$root
$oldRoot=Join-Path $ScratchRoot 'recorded-original-root'
$m=ConvertFrom-AgentMemoryCloseoutObjectJson ([Text.Encoding]::UTF8.GetString($baselineManifest))
$o=ConvertFrom-AgentMemoryCloseoutObjectJson ([Text.Encoding]::UTF8.GetString($baselineOwner))
$snap=ConvertFrom-AgentMemoryCloseoutObjectJson ([Text.Encoding]::UTF8.GetString($baselineOriginal))
$m|Add-Member -NotePropertyName relocated_from -NotePropertyValue $oldRoot
$o.intended_root=$oldRoot;$snap.install_root=$oldRoot
foreach($case in @('approved','missing','foreign','nonce','mixed-owner','ambiguous-multiple')) {
 $live=$m|ConvertTo-Json -Depth 32|ConvertFrom-Json
 $owner=$o|ConvertTo-Json -Depth 32|ConvertFrom-Json
 $snapshot=$snap|ConvertTo-Json -Depth 32|ConvertFrom-Json
 $snapshotOwner=$o|ConvertTo-Json -Depth 32|ConvertFrom-Json
 switch($case){'missing'{$live.PSObject.Properties.Remove('relocated_from')};'foreign'{$snapshot.install_root='D:\FOREIGN'};'nonce'{$snapshot.install_nonce='FOREIGN'};'mixed-owner'{$snapshotOwner.intended_root=$currentRoot};'ambiguous-multiple'{$live.relocated_from=@($oldRoot,$currentRoot)}}
 $ok=$true
 try{Assert-AgentMemorySnapshotIdentityObjects -InstallRoot $currentRoot -Nonce $nonce -Live $live -Owner $owner -SnapshotManifest $snapshot -SnapshotOwner $snapshotOwner}catch{$ok=$false}
 Check ($ok -eq ($case -eq 'approved')) ('Relocation identity classification differs: '+$case)
 $script:rows+=@([ordered]@{name=('identity-'+$case);satisfied=$true;accepted=$ok;scope='existing pure relocation identity contract, not actual moved installation'})
}
Restore
$oldRoot=$root;$movedRoot=Join-Path $ScratchRoot 'fixture-moved'
Check ($oldRoot.StartsWith($ScratchRoot+'\') -and $movedRoot.StartsWith($ScratchRoot+'\') -and -not(Test-Path $movedRoot)) 'Synthetic move must stay in this owned scratch root'
[IO.Directory]::Move($oldRoot,$movedRoot)
$root=$movedRoot
$installManifestPath=Join-Path $root 'config/install-manifest.json'
$ownerPath=Join-Path $root '.agentmemory-install-owner.json'
$originalPath=Join-Path $root $r703.activation_manifest_original.path
$runtime701=Join-Path $root 'runtime/0.9.30-codex-r701'
$cold=Join-Path $root 'backups/releases/20261104T000036000Z'
$live=ConvertFrom-AgentMemoryCloseoutObjectJson ([Text.Encoding]::UTF8.GetString($baselineManifest))
$live.install_root=$root;$live.upgrade_retention.recovery_directory=$cold
$live|Add-Member -NotePropertyName relocated_from -NotePropertyValue $oldRoot
Json $installManifestPath $live
Check ((Get-PreparedActivationDigest ([IO.File]::ReadAllBytes($ownerPath))) -ceq (Get-PreparedActivationDigest $baselineOwner)) 'Approved move changed owner bytes'
Check ((Get-PreparedActivationDigest ([IO.File]::ReadAllBytes($originalPath))) -ceq (Get-PreparedActivationDigest $baselineOriginal)) 'Approved move changed original bytes'
Observe 'actual-moved-fixture-default-plan-and-cold-collector' $true
$live.PSObject.Properties.Remove('relocated_from');Json $installManifestPath $live
Observe 'actual-moved-fixture-missing-relocation-holds' $false
Json (Join-Path $ScratchRoot 'RESULT.json') ([ordered]@{scope='Actual activation producer and read-only retention/default/collector; synthetic revisions; actual moved synthetic fixture with unchanged owner/original and recorded relocation; not an operating relocation';passed=$rows.Count;failed=0;rows=$rows;all_originals_present=$true;activation_task_spies=$script:effects.task_register;operating_effects=0;actual_disposition=0;cleanup='Retained own fixtures and originals for review; no actual disposal'})
exit 0
