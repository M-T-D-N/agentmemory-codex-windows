param([Parameter(Mandatory)][string]$ScratchRoot,[string]$CaseFilter='',[switch]$VerifierOnly)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$script:fixtureJunctions=[Collections.Generic.List[object]]::new()
$script:fixtureJunctionsRemoved=0;$script:fixtureTeardownComplete=$false;$script:fixtureCasesComplete=$false
if($env:AGENTMEMORY_INTEGRATION -ne '0' -or $env:AGENTMEMORY_CURATE -ne '0'){throw 'Synthetic gates must remain zero.'}
. (Join-Path $PSScriptRoot '..\powershell\agentmemory-deferred-closeout.ps1')
$runRoot=Join-Path $ScratchRoot ('collector-'+[Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($runRoot)
$cases=[Collections.Generic.List[object]]::new()
$started=[DateTime]::UtcNow.ToString('o')
if($VerifierOnly){$CaseFilter='__verifier_only__'}
$script:effects=@{compression=0;state_publish=0;disposal=0;service=0;api=0;model=0}
$script:fault='';$script:fixture=$null;$script:probes=0
function Invoke-AgentMemoryRetentionRecycle { $script:effects.disposal++;throw 'Unexpected disposal.' }
function Prepare-AgentMemoryDeferredRecoveryArchive { $script:effects.compression++;throw 'Unexpected compression.' }
function Compress-CompletedReleaseBackup { $script:effects.compression++;throw 'Unexpected compression.' }
function Write-AgentMemoryPrivateRetentionManifest { $script:effects.state_publish++;throw 'Unexpected state publish.' }
function Save-PrivateHistory { $script:effects.state_publish++;throw 'Unexpected state publish.' }
function Check([bool]$Value,[string]$Message){if(-not $Value){throw $Message}}
function Put([string]$Path,[string]$Text){
 [void][IO.Directory]::CreateDirectory((Split-Path -Parent $Path))
 [IO.File]::WriteAllText($Path,$Text,[Text.UTF8Encoding]::new($false))
}
function Json([string]$Path,$Value){Put $Path ($Value|ConvertTo-Json -Depth 30)}
function Get-CimInstance {
 $script:probes++
 if($script:fault -ceq 'probe-error'){throw 'SYNTHETIC CIM failure'}
 if($script:fault -ceq 'identity-drift'){
  Put (Join-Path $script:fixture.root 'config/install-manifest.json') '{"SYNTHETIC":"drift"}'
 }
 if($script:fault -ceq 'late-source-drift' -and $script:probes -eq 2){
  Put $script:fixture.log 'CHANGED-SYNTHETIC-SOURCE'
 }
 if($script:fault -in @('late-runtime-bytes','late-private-bytes')){
  $at=if($script:fault -ceq 'late-runtime-bytes'){3}else{4}
  if($script:probes -eq $at){
   $path=if($script:fault -ceq 'late-runtime-bytes'){$script:fixture.oldfile}else{$script:fixture.privatecode}
   $beforeLength=(Get-Item -LiteralPath $path).Length
   $beforeHash=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
   Put $path ('Z'*[int]$beforeLength)
   $script:injection=[ordered]@{phase='final-consumer';probe=$script:probes;before_length=$beforeLength;after_length=(Get-Item -LiteralPath $path).Length;before_sha256=$beforeHash;after_sha256=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash}
  }
 }
 $rows=@([pscustomobject]@{ProcessId=$PID;ParentProcessId=0;CreationDate=[DateTime]'2026-01-01';CommandLine='SYNTHETIC collector harness'})
 if($script:fault -ceq 'process-consumer' -or ($script:fault -ceq 'late-consumer' -and $script:probes -ge 3)){
  $rows+=@([pscustomobject]@{ProcessId=2147483000;ParentProcessId=0;CreationDate=[DateTime]'2026-01-02';CommandLine=('SYNTHETIC '+$script:fixture.oldruntime)})
 }
 if($script:fault -in @('private-consumer','retained-consumer')){
  $rows+=@([pscustomobject]@{ProcessId=2147483000;ParentProcessId=0;CreationDate=[DateTime]'2026-01-02';CommandLine=('SYNTHETIC '+$script:fixture.package)})
 }
 return $rows
}
$script:actualInventoryPlan=${function:Get-AgentMemoryRetentionInventoryPlan}
$script:actualPrivateObservation=${function:Assert-AgentMemoryDeferredPrivateObservation}
$script:actualPrivateCandidate=${function:Read-AgentMemoryPrivateCandidate}
function Read-AgentMemoryPrivateCandidate([string]$Package){
 $value=& $script:actualPrivateCandidate $Package
 if($script:fault -ceq 'completed-read-hash-window' -and $Package -ieq $script:fixture.package){
  $q=Get-Content -LiteralPath $script:fixture.qualification -Raw|ConvertFrom-Json
  $q.PSObject.Properties['package_closeout_11111111111111111111111111111111'].Value.attempt.receipt_path=Join-Path (Split-Path -Parent $Package) '$Ialtered'
  Json $script:fixture.qualification $q
  $script:injection=[ordered]@{phase='after-candidate-read-before-collector-proof';parsed_sha256=$value.qualification_sha256;changed_sha256=(Get-FileHash -LiteralPath $script:fixture.qualification -Algorithm SHA256).Hash}
  $script:fault='completed-read-hash-injected'
 }
 if($script:fault -ceq 'prior-read-hash-window' -and $Package -ieq $script:fixture.package){
  $q=Get-Content -LiteralPath $script:fixture.qualification -Raw|ConvertFrom-Json
  $q.PSObject.Properties['package_closeout_33333333333333333333333333333333'].Value.attempt.stage=Join-Path (Split-Path -Parent $Package) 'altered-prior-stage'
  Json $script:fixture.qualification $q
  $script:injection=[ordered]@{phase='after-prior-record-read-before-proof';parsed_sha256=$value.qualification_sha256;changed_sha256=(Get-FileHash -LiteralPath $script:fixture.qualification -Algorithm SHA256).Hash}
  $script:fault='prior-read-hash-injected'
 }
 return $value
}
function Get-AgentMemoryRetentionInventoryPlan {
 param([string]$InstallRoot,$Live,$Predecessor,[string[]]$RecoveryPaths,[string]$TransientBackup='')
 $script:inventoryPasses++
 if($script:inventoryPasses -eq 2){
  switch($script:fault){
   'final-candidate-add' {Copy-Item -LiteralPath $script:fixture.oldbackup -Destination (Join-Path $script:fixture.root 'backups/added') -Recurse}
   'final-candidate-loss' {[IO.Directory]::Move($script:fixture.oldbackup,(Join-Path $script:fixture.root 'held-original-backup'))}
   'final-protected-loss' {[IO.Directory]::Move((Join-Path $script:fixture.root 'runtime/0.9.30-codex-r700'),(Join-Path $script:fixture.root 'held-protected-runtime'))}
   'final-inventory-error' {throw 'SYNTHETIC final inventory read failure'}
   'final-private-classification' {$q=Get-Content -LiteralPath $script:fixture.qualification -Raw|ConvertFrom-Json;$q.storage_lifecycle.pinned=$true;Json $script:fixture.qualification $q}
  }
  if($script:fault -like 'final-*'){$script:injection=[ordered]@{phase='final-inventory';kind=$script:fault}}
 }
 & $script:actualInventoryPlan @PSBoundParameters
}
function Assert-AgentMemoryDeferredPrivateObservation {
 param($Context,$Proof,[bool]$Candidate)
 if($script:fault -ceq 'final-private-read-error'){throw 'SYNTHETIC final private proof read failure'}
 if($script:fault -ceq 'completed-final-payload-reappears'){
  Copy-Item -LiteralPath $script:fixture.heldpayload -Destination $script:fixture.payload -Recurse
  $script:fault='completed-payload-injected'
 }
 if($script:fault -ceq 'completed-final-record-drift'){
  $q=Get-Content -LiteralPath $script:fixture.qualification -Raw|ConvertFrom-Json
  $q.PSObject.Properties['package_closeout_11111111111111111111111111111111'].Value.attempt.receipt_path='D:\SYNTHETIC\$Ialtered'
  Json $script:fixture.qualification $q
  $script:fault='completed-record-injected'
 }
 if($script:fault -ceq 'prior-stage-reappears'){
  Put (Join-Path $script:fixture.priorstage 'SYNTHETIC.txt') 'SYNTHETIC late stage'
  $script:fault='prior-stage-injected'
 }
 & $script:actualPrivateObservation @PSBoundParameters
}
function Get-ScheduledTask {
 if($script:fault -ceq 'task-error'){throw 'SYNTHETIC task failure'}
 if($script:fault -ceq 'task-consumer'){
  return @([pscustomobject]@{Actions=@([pscustomobject]@{Execute='SYNTHETIC';Arguments=$script:fixture.oldruntime;WorkingDirectory=$script:fixture.root})})
 }
 return @()
}
function New-PlanFixture([string]$Name){
 $base=Join-Path $runRoot $Name
 foreach($n in @('config','data','home','scripts','backups/releases','runtime/0.9.30-codex-r699/agentmemory','runtime/0.9.30-codex-r700/agentmemory','runtime/0.9.30-codex-r701/agentmemory')){
  [void][IO.Directory]::CreateDirectory((Join-Path $base $n))
 }
 $nonce='SYNTHETIC-'+[Guid]::NewGuid().ToString('N')
 $mp=Join-Path $base 'config/install-manifest.json'
 $oldruntime=Join-Path $base 'runtime/0.9.30-codex-r699'
 $oldfile=Join-Path $oldruntime 'agentmemory/synthetic.txt'
 Put $oldfile 'SYNTHETIC-OLD-RUNTIME'
 $old=[pscustomobject]@{schema_version=3;install_root=$base;install_nonce=$nonce;owner_sid=(Get-AgentMemoryCloseoutActorSid);installation_status='activated';release_revision='r699';data_contract_version=5;package_relative_path='runtime/0.9.30-codex-r699/agentmemory';source_hashes=[pscustomobject]@{'runtime/0.9.30-codex-r699/agentmemory/synthetic.txt'=(Get-FileHash -LiteralPath $oldfile -Algorithm SHA256).Hash}}
 Json $mp $old
 Json (Join-Path $base '.agentmemory-install-owner.json') ([pscustomobject]@{schema_version=1;install_nonce=$nonce;intended_root=$base})
 Put (Join-Path $base 'config/secret.dpapi') 'SYNTHETIC-OPAQUE-NOT-A-KEY'
 Put (Join-Path $base 'data/synthetic.txt') 'SYNTHETIC-NOT-OPERATING-DATA'
 Put (Join-Path $base 'data/startup.lock') 'SYNTHETIC'
 Put (Join-Path $base 'scripts/synthetic.ps1') '# SYNTHETIC'
 $oldbackup=Join-Path $base 'backups/historical'
 [void][IO.Directory]::CreateDirectory($oldbackup)
 New-AgentMemoryColdRecovery -InstallRoot $base -BackupRoot $oldbackup -PreviousManifest $old -IncludeData
 $previous=$old|ConvertTo-Json -Depth 20|ConvertFrom-Json
 $previous.source_hashes=[pscustomobject]@{}
 $previous.release_revision='r700';$previous.package_relative_path='runtime/0.9.30-codex-r700/agentmemory'
 Json $mp $previous
 $cold=Join-Path $base 'backups/releases/20261104T000000000Z'
 [void][IO.Directory]::CreateDirectory($cold)
 New-AgentMemoryColdRecovery -InstallRoot $base -BackupRoot $cold -PreviousManifest $previous -IncludeData
 $current=$previous|ConvertTo-Json -Depth 20|ConvertFrom-Json
 $current.release_revision='r701';$current.package_relative_path='runtime/0.9.30-codex-r701/agentmemory'
 $current|Add-Member -NotePropertyName upgrade_retention -NotePropertyValue ([pscustomobject]@{schema_version=2;recovery_directory=$cold;immediate_predecessor=[pscustomobject]@{release_revision='r700';data_contract_version=5;package_relative_path=$previous.package_relative_path}})
 $scratch=Join-Path $runRoot ($Name+'-private-build')
 $package=Join-Path $scratch 'candidate'
 $payload=Join-Path $package 'payload'
 $code=Join-Path $payload 'scripts/synthetic.ps1'
 Put $code '# SYNTHETIC-PRIVATE-CODE'
 $manifest=[pscustomobject]@{build_kind='release_candidate';tests_skipped=$false;source_commit=('a'*40);source_input_digest=('b'*64);release_revision='r698';immutable_files=@([pscustomobject]@{path='scripts/synthetic.ps1';size_bytes=(Get-Item -LiteralPath $code).Length;sha256=(Get-FileHash -LiteralPath $code -Algorithm SHA256).Hash})}
 $candidateManifest=Join-Path $package 'release-manifest.json'
 Json $candidateManifest $manifest
 $log=Join-Path $scratch 'synthetic.log';Put $log 'SYNTHETIC-QUALIFICATION'
 $suite=[pscustomobject]@{status='passed';passed=1;failed=0;cancelled=0;skipped=0;total=1;log_path=$log;log_sha256=(Get-FileHash -LiteralPath $log -Algorithm SHA256).Hash}
 $qualification=[pscustomobject]@{schema_version=1;tests_skipped=$false;source_commit=$manifest.source_commit;source_input_digest=$manifest.source_input_digest;manifest_sha256=(Get-FileHash -LiteralPath $candidateManifest -Algorithm SHA256).Hash;suites=[pscustomobject]@{source=$suite;adapter=$suite;packaging=$suite};storage_lifecycle=[pscustomobject]@{schema_version=1;policy='private-install-candidate-rolling-v1';private_not_published=$true;pinned=$false;scratch_directory=$scratch;release_root=$package}}
 $qp=Join-Path $scratch 'qualification.json';Json $qp $qualification
 $entry=[pscustomobject]@{release_root=$package;scratch_directory=$scratch;release_revision='r698';source_commit=$manifest.source_commit;manifest_sha256=$qualification.manifest_sha256;pinned=$false;accepted_at_utc='2026-01-01T00:00:00Z';disposition='accepted';last_closeout=$null}
 $current|Add-Member -NotePropertyName private_package_retention -NotePropertyValue ([pscustomobject]@{schema_version=1;policy='private-install-candidate-rolling-v1';packages=@($entry)})
 Json $mp $current
 return [pscustomobject]@{root=$base;manifest=$mp;state=$current;cold=$cold;descriptor=(Join-Path $cold 'recovery-set.json');oldbackup=$oldbackup;oldruntime=$oldruntime;oldfile=$oldfile;package=$package;payload=$payload;privatecode=$code;qualification=$qp;log=$log;entry=$entry}
}
function Plan($f){
 $context=$null
 try{
  $context=New-AgentMemoryCloseoutContext -InstallRoot $f.root -ExpectedManifestSha256 (Get-FileHash -LiteralPath $f.manifest -Algorithm SHA256).Hash
  $basis=Read-AgentMemoryDeferredColdProof -Context $context -Path $f.cold -ExpectedRecoverySetSha256 (Get-FileHash -LiteralPath $f.descriptor -Algorithm SHA256).Hash -CreationTicks (Get-Item -LiteralPath $f.cold).CreationTimeUtc.Ticks
  return (Get-AgentMemoryDeferredResourcePlan -Context $context -RecoveryBasis $basis)
 }finally{if($context){Close-AgentMemoryCloseoutContext $context}}
}
function Recorded-Completion($f,[switch]$Aggregate,[switch]$Staged){
 $held=$f.payload+'.synthetic-held'
 [IO.Directory]::Move($f.payload,$held)
 $f|Add-Member -NotePropertyName heldpayload -NotePropertyValue $held
 $f|Add-Member -NotePropertyName completed_fixture -NotePropertyValue $true
 $f|Add-Member -NotePropertyName expected_private -NotePropertyValue 0
 $attempt=[pscustomobject]@{original=$f.payload;stage=$null;recycle_path=(Join-Path (Split-Path -Parent $f.package) '$Rsynthetic');receipt_path=(Join-Path (Split-Path -Parent $f.package) '$Isynthetic');status='recycled';restored=$false}
 if($Staged){$attempt.stage=Join-Path (Split-Path -Parent $f.package) 's/0123abcd'}
 $done=[pscustomobject]@{operation_id=('1'*32);at='2026-01-02T00:00:00Z';package=$f.package;payload=$f.payload;source_commit=$f.entry.source_commit;manifest_sha256=$f.entry.manifest_sha256;files=1;logical_bytes=(Get-Item -LiteralPath (Join-Path $held 'scripts/synthetic.ps1')).Length;status='recycled';attempt=$attempt}
 $q=Get-Content -LiteralPath $f.qualification -Raw|ConvertFrom-Json
 $q|Add-Member -NotePropertyName ('package_closeout_'+$done.operation_id) -NotePropertyValue $done
 Json $f.qualification $q
 $f.entry.disposition='disposed'
 if($Aggregate){
  $f.entry.last_closeout=[pscustomobject]@{status='disposed';execute=$true;reviewed=@();retained=@();unresolved=@();attempted=@(($attempt|ConvertTo-Json|ConvertFrom-Json));recycled=@([pscustomobject]@{original=$attempt.original;stage=$attempt.stage;recycle_path=$attempt.recycle_path;receipt_path=$attempt.receipt_path;verified=$true;files=$done.files;logical_bytes=$done.logical_bytes})}
 }else{$f.entry.last_closeout=$done|ConvertTo-Json -Depth 12|ConvertFrom-Json}
 Json $f.manifest $f.state
 return $q
}
function Prior-Uncertain($f,$q){
 $prior=$q.PSObject.Properties['package_closeout_11111111111111111111111111111111'].Value|ConvertTo-Json -Depth 12|ConvertFrom-Json
 $stage=Join-Path (Split-Path -Parent $f.package) 'old-stage'
 $f|Add-Member -NotePropertyName priorstage -NotePropertyValue $stage
 $prior.operation_id='3'*32;$prior.at='2026-01-01T12:00:00Z';$prior.status='uncertain'
 $prior.attempt=[pscustomobject]@{original=$f.payload;stage=$stage;recycle_path=$null;receipt_path=$null;status='uncertain';restored=$false;error='SYNTHETIC previous recycle failure'}
 $q|Add-Member -NotePropertyName ('package_closeout_'+$prior.operation_id) -NotePropertyValue $prior
 Json $f.qualification $q
 return $prior
}
function Run([string]$Name,[scriptblock]$Prepare,[bool]$Expected,[scriptblock]$Inspect={}){
 if($CaseFilter -and $Name -notin $CaseFilter.Split(',')){return}
 $f=New-PlanFixture $Name;$script:fixture=$f;$script:fault='';$script:probes=0;$script:inventoryPasses=0;$script:injection=$null
 $script:effects=@{compression=0;state_publish=0;disposal=0;service=0;api=0;model=0}
 try{
  & $Prepare $f
  $watched=@($f.manifest,$f.qualification,$f.log,$f.oldfile,(Join-Path $f.root 'data/synthetic.txt'))
  $hashes=@{};foreach($path in $watched){$hashes[$path]=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash}
  $plan=Plan $f
  $changed=@($watched|Where-Object {(Get-FileHash -LiteralPath $_ -Algorithm SHA256).Hash -ine $hashes[$_]})
  if($script:fault -notin @('identity-drift','late-source-drift','late-runtime-bytes','late-private-bytes','final-private-classification','completed-record-injected','completed-read-hash-injected','prior-read-hash-injected')){Check ($changed.Count -eq 0) 'Collector changed watched fixture state'}
  $requiredPaths=@($f.cold,$f.oldruntime)
  if($f.PSObject.Properties['completed_fixture']){$requiredPaths+=@($f.heldpayload)}else{$requiredPaths+=@($f.payload)}
  if($script:fault -cne 'final-candidate-loss'){$requiredPaths+=@($f.oldbackup)}
  foreach($path in $requiredPaths){Check (Test-Path -LiteralPath $path) 'Collector removed a fixture resource'}
  if($Expected){
   Check ($plan.status -ceq 'planned' -and $plan.unresolved.Count -eq 0) ('Expected plan; status='+$plan.status+'; reasons='+(($plan.unresolved|ForEach-Object reason)-join ';'))
   $expectedBackups=if($f.PSObject.Properties['expected_backups']){$f.expected_backups}else{1}
   $expectedPrivate=if($f.PSObject.Properties['expected_private']){$f.expected_private}else{1}
   Check ($plan.backup.candidates.Count -eq $expectedBackups -and $plan.runtime.candidates.Count -eq 1 -and $plan.private_payload.candidates.Count -eq $expectedPrivate) 'Expected all three actual candidate classes'
  }else{
   Check ($plan.status -ceq 'incomplete' -and $plan.unresolved.Count -gt 0) 'Expected incomplete three-class plan'
  }
  & $Inspect $f $plan
  Check (($script:effects.Values|Measure-Object -Sum).Sum -eq 0) 'Read-only collector called an effect'
  $cases.Add([ordered]@{name=$Name;status='passed';plan_status=$plan.status;unresolved=@($plan.unresolved);effects=$script:effects.Clone();probes=$script:probes;injected_fault=$script:fault;changed_watched_files=$changed.Count;inventory_passes=$script:inventoryPasses;injection=$script:injection})
 }catch{
  $cases.Add([ordered]@{name=$Name;status='failed';error=$_.Exception.Message;effects=$script:effects.Clone()})
  throw
 }
}

function Start-OwnedTasks {$script:effects.service++;throw 'Unexpected service start'}
function Stop-OwnedRuntimeForCutover {$script:effects.service++;throw 'Unexpected service stop'}
function Invoke-RestMethod {$script:effects.api++;throw 'Unexpected API'}
function Invoke-WebRequest {$script:effects.api++;throw 'Unexpected API'}
function Invoke-LocalQwen {$script:effects.model++;throw 'Unexpected model'}
function Register-AgentMemoryDeferredCloseout {$script:effects.state_publish++;throw 'Unexpected registration'}
function Complete-AgentMemoryDeferredCloseout {$script:effects.disposal++;throw 'Unexpected closeout'}
function VerifierCase([string]$Name,[scriptblock]$Prepare,[string]$Status,[bool]$Direct=$false,[switch]$Repeat,[switch]$HoldLock,[switch]$StaleHash){
 if($CaseFilter -and $CaseFilter -cne '__verifier_only__' -and $Name -notin $CaseFilter.Split(',')){return}
 $f=New-PlanFixture $Name;$script:fixture=$f;$script:fault='';$script:probes=0;$script:inventoryPasses=0;$script:injection=$null
 & $Prepare $f
 $global:AgentMemoryReadonlyVerifier42State=@{fault=$script:fault;probes=0}
 function Get-CimInstance {
  $global:AgentMemoryReadonlyVerifier42State.probes++
  if($global:AgentMemoryReadonlyVerifier42State.fault -ceq 'probe-error'){throw 'SYNTHETIC consumer probe failed'}
  return @([pscustomobject]@{ProcessId=$PID;ParentProcessId=0;CreationDate=[DateTime]'2026-01-01';CommandLine='SYNTHETIC verifier harness'})
 }
 function Get-ScheduledTask {return @()}
 $script:effects=@{compression=0;state_publish=0;disposal=0;service=0;api=0;model=0}
 $watched=@($f.manifest,$f.qualification,$f.log,$f.oldfile,$f.privatecode,(Join-Path $f.root 'data/synthetic.txt'),(Join-Path $f.root '.agentmemory-install-owner.json'))
 $hashes=@{};foreach($path in $watched){$hashes[$path]=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash}
 $expected=(Get-FileHash -LiteralPath $f.manifest -Algorithm SHA256).Hash
 if($StaleHash){$expected='0'*64}
 $held=$null;$output=$null;$entryExit=$null
 try{
  if($HoldLock){$held=[IO.File]::Open((Join-Path $f.root 'data/startup.lock'),'Open','ReadWrite','None')}
  $entry=Join-Path $PSScriptRoot '../powershell/Test-ResourceRetention.ps1'
  if($Direct){$output=Test-AgentMemoryResourceRetention -InstallRoot $f.root -ExpectedManifestSha256 $expected}
  else{
   $raw=(& $entry -InstallRoot $f.root -ExpectedManifestSha256 $expected|Out-String);$entryExit=$LASTEXITCODE
   $output=$raw|ConvertFrom-Json
   $script:lastVerifierResult=$output
   Check ($entryExit -eq $(if($Status -ceq 'VERIFIED_READ_ONLY'){0}else{2})) ('Unexpected entry exit code: '+$entryExit+'; status='+$output.status+'; reasons='+($output.reason_codes -join ','))
  }
  Check ($output.status -ceq $Status -and $output.read_only -and -not $output.disposal_authorized -and -not $output.atomic_snapshot) 'Invalid read-only result'
  $public=$output|ConvertTo-Json -Depth 8 -Compress
  foreach($private in @($f.root,$f.package,$f.state.install_nonce,$f.state.owner_sid,'SYNTHETIC')){
   Check (-not $public.Contains([string]$private)) 'Public result exposed private material'
  }
  Check ($public -notmatch 'Exception|CommandLine|protected_paths|candidate_paths') 'Raw internal result escaped projection'
  if($Status -ceq 'VERIFIED_READ_ONLY'){
   Check ($output.counts.backup -ge 1 -and $output.counts.runtime -eq 1 -and $output.counts.private_payload -eq 1 -and $output.counts.unresolved -eq 0) 'Actual three-class result missing'
  }
  if($Repeat){
   $again=(& $entry -InstallRoot $f.root -ExpectedManifestSha256 $expected|Out-String)|ConvertFrom-Json
   Check ($LASTEXITCODE -eq 0 -and ($again|ConvertTo-Json -Depth 8 -Compress) -ceq $public) 'Repeated read changed result/state'
  }
  if($held){Check ($held.CanRead -and -not $held.SafeFileHandle.IsClosed) 'Verifier released a foreign lock'}
 }finally{if($held){$held.Dispose()}}
 foreach($path in $watched){Check ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ceq $hashes[$path]) 'Verifier changed fixture bytes'}
 foreach($path in @($f.oldruntime,$f.oldbackup,$f.payload)){Check (Test-Path -LiteralPath $path) 'Verifier retired a fixture resource'}
 Check (($script:effects.Values|Measure-Object -Sum).Sum -eq 0) 'Verifier called a forbidden effect'
 $released=[IO.File]::Open((Join-Path $f.root 'data/startup.lock'),'Open','ReadWrite','None');$released.Dispose()
 $fileHandle=[IO.File]::Open($f.manifest,'Open','ReadWrite','None');$fileHandle.Dispose()
 $cases.Add([ordered]@{name=$Name;status='passed';entry_mode=$(if($Direct){'actual production function with effect/fault spies'}else{'actual unmodified Test-ResourceRetention.ps1'});entry_exit=$entryExit;result=$output;effects=$script:effects.Clone();watched_bytes_unchanged=$true;owned_handles_released=$true;injection=$script:injection})
}

try{
 Run 'json-bound-same-bytes' {
  param($f)
  $path=Join-Path $f.root 'synthetic-bound.json';Put $path '{"value":"SYNTHETIC-original"}'
  $expected=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
  $record=Read-AgentMemoryPackageJson $path -WithDigest
  $value=$record.value;$digest=$record.sha256
  Put $path '{"value":"SYNTHETIC-modified"}'
  Check ($value.value -ceq 'SYNTHETIC-original' -and $digest -ceq $expected -and $digest -cne (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash) 'Parsed JSON and digest did not bind the original bytes'
 } $true
 Run 'json-bound-bom' {
  param($f)
  $path=Join-Path $f.root 'synthetic-bound.json'
  [IO.File]::WriteAllBytes($path,([byte[]]@(239,187,191)+[Text.Encoding]::UTF8.GetBytes('{"value":"SYNTHETIC-BOM"}')))
  $record=Read-AgentMemoryPackageJson $path -WithDigest
  $value=$record.value;$digest=$record.sha256
  Check ($value.value -ceq 'SYNTHETIC-BOM' -and $digest -ceq (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash) 'BOM bytes were omitted from bound digest'
 } $true
 foreach($invalid in @('utf8','duplicate-key')){
  $chosenInvalid=$invalid
  Run ('json-bound-reject-'+$chosenInvalid) {
   param($f)
   $path=Join-Path $f.root 'synthetic-bound.json'
   if($chosenInvalid -ceq 'utf8'){[IO.File]::WriteAllBytes($path,[byte[]]@(123,255,125))}else{Put $path '{"value":1,"value":2}'}
   $record=$null;$rejected=$false
   try{$record=Read-AgentMemoryPackageJson $path -WithDigest}catch{$rejected=$true}
   Check ($rejected -and $null -eq $record) 'Invalid JSON obtained a bound digest'
  } $true
 }
 Run 'three-class-happy' {} $true
 foreach($mask in 1..7){
  $m=$mask
  Run ('unresolved-mask-'+$m) {
   param($f)
   if($m -band 1){Put (Join-Path $f.root 'backups/unknown.bin') 'SYNTHETIC'}
   if($m -band 2){[void][IO.Directory]::CreateDirectory((Join-Path $f.root 'runtime/unknown'))}
   if($m -band 4){Put $f.log 'CHANGED-SYNTHETIC'}
  } $false
 }
 foreach($fault in @('process-consumer','task-consumer','private-consumer','probe-error','task-error','late-consumer','identity-drift','late-source-drift')){
  $chosen=$fault
  Run $chosen {param($f)$script:fault=$chosen} $false
 }
 Run 'runtime-same-size-bytes' {param($f)Put $f.oldfile 'SYNTHETIC-NEW-RUNTIME'} $false
 Run 'private-same-size-bytes' {param($f)Put $f.privatecode '# SYNTHETIC-CHANGED-CODE'} $false
 Run 'runtime-config-absolute-consumer' {param($f)Json (Join-Path $f.root 'config/consumer.json') ([pscustomobject]@{path=$f.oldruntime})} $false
 Run 'runtime-config-relative-consumer' {param($f)Put (Join-Path $f.root 'config/consumer.toml') 'path="runtime/0.9.30-codex-r699"'} $false
 Run 'private-config-consumer' {param($f)Json (Join-Path $f.root 'config/consumer.json') ([pscustomobject]@{path=$f.package})} $false
 Run 'explicit-backup-pin' {param($f)$f.state.upgrade_retention|Add-Member -NotePropertyName pinned_paths -NotePropertyValue @($f.oldbackup);Json $f.manifest $f.state} $false
 Run 'duplicate-private-history' {param($f)$f.state.private_package_retention.packages+=@($f.entry);Json $f.manifest $f.state} $false
 Run 'private-pending-no-retry' {param($f)$f.entry.disposition='pending';Json $f.manifest $f.state} $false
 Run 'recorded-completed-direct' {param($f)[void](Recorded-Completion $f)} $true {
  param($f,$p)
  Check ($p.private_payload.recorded_completed.Count -eq 1 -and -not(Test-Path -LiteralPath $f.payload)) 'Recorded completion was not separately classified'
  Check (-not(Test-Path -LiteralPath $f.entry.last_closeout.attempt.receipt_path)) 'Synthetic historical receipt unexpectedly exists'
  $view=ConvertTo-AgentMemoryResourceVerification -Plan $p -ManifestSha256 ('a'*64) -Reason verified_read_only -ToolHashes @{}
  Check ($view.counts.recorded_completed -eq 1 -and $view.counts.private_payload -eq 0 -and -not $view.disposal_authorized) 'Recorded history was counted as an active payload or disposal approval'
 }
 Run 'recorded-completed-aggregate' {param($f)[void](Recorded-Completion $f -Aggregate)} $true {param($f,$p)Check ($p.private_payload.recorded_completed.Count -eq 1) 'Aggregate completion was not classified'}
 Run 'recorded-completed-staged' {param($f)[void](Recorded-Completion $f -Staged)} $true
 foreach($format in @('fraction-zero','utc-offset')){
  $timeFormat=$format
  Run ('recorded-completed-equivalent-time-'+$timeFormat) {
   param($f)
   $q=Recorded-Completion $f
   $done=$q.PSObject.Properties['package_closeout_11111111111111111111111111111111'].Value
   if($timeFormat -ceq 'fraction-zero'){$done.at='2026-01-02T00:00:00.1234560Z';$f.entry.last_closeout.at='2026-01-02T00:00:00.123456Z'}
   else{$f.entry.last_closeout.at='2026-01-02T01:00:00+01:00'}
   Json $f.qualification $q;Json $f.manifest $f.state
  } $true
 }
 foreach($aggregate in @($false,$true)){
  $aggregateMode=$aggregate
  Run ('prior-uncertain-completed-'+$(if($aggregateMode){'aggregate'}else{'direct'})) {
   param($f)$q=Recorded-Completion $f -Aggregate:$aggregateMode;[void](Prior-Uncertain $f $q)
  } $true {
   param($f,$p)
   Check ($p.private_payload.recorded_completed.Count -eq 1 -and $p.private_payload.historical_uncertain_attempts -eq 1) 'Historical attempt was not separately counted'
   $q=Get-Content -LiteralPath $f.qualification -Raw|ConvertFrom-Json
   Check ($q.PSObject.Properties['package_closeout_33333333333333333333333333333333'].Value.status -ceq 'uncertain') 'Prior uncertain status was rewritten'
   $view=ConvertTo-AgentMemoryResourceVerification -Plan $p -ManifestSha256 ('a'*64) -Reason verified_read_only -ToolHashes @{}
   Check ($view.counts.unresolved -eq 0 -and $view.counts.recorded_completed -eq 1 -and $view.counts.historical_uncertain_attempts -eq 1 -and -not $view.disposal_authorized) 'History was promoted to disposal approval or an active issue'
  }
 }
 foreach($scope in @('prior','completed','install-direct','install-aggregate')){
  foreach($field in @('status','source_commit','manifest_sha256','attempt.status')){
   if($scope -ceq 'install-aggregate' -and $field -in @('source_commit','manifest_sha256')){continue}
   foreach($shape in @('empty','single')){
    $arrayScope=$scope;$arrayField=$field;$arrayShape=$shape
    Run ('recorded-string-type-'+$arrayScope+'-'+$arrayField+'-'+$arrayShape) {
     param($f)
     $q=Recorded-Completion $f -Aggregate:($arrayScope -ceq 'install-aggregate')
     $target=$q.PSObject.Properties['package_closeout_11111111111111111111111111111111'].Value
     if($arrayScope -ceq 'prior'){$target=Prior-Uncertain $f $q}
     if($arrayScope -like 'install-*'){$target=$f.entry.last_closeout}
     $property=$arrayField
     if($arrayField -ceq 'attempt.status'){
      $target=if($arrayScope -ceq 'install-aggregate'){$target.attempted[0]}else{$target.attempt}
      $property='status'
     }
     $original=$target.$property
     if($arrayShape -ceq 'empty'){$target.$property=@()}else{$target.$property=@($original)}
     Json $f.qualification $q;Json $f.manifest $f.state
    } $false
   }
  }
 }
 foreach($fault in @('target','attempt-target','source','manifest','counts','operation','same-operation','time-invalid','time-equal','time-after','time-subtick','stage-scope','stage-relative','stage-present','stage-reappears','stage-reparse-parent','pending','unknown','post-unknown','non-null-receipt','non-null-recycle','missing-error','restored','unknown-attempt-field','read-hash-window')){
  $priorFault=$fault
  Run ('prior-uncertain-hold-'+$priorFault) {
   param($f)
   $q=Recorded-Completion $f;$prior=Prior-Uncertain $f $q
   switch($priorFault){
    'target' {$prior.payload=$f.root}
    'attempt-target' {$prior.attempt.original=$f.root}
    'source' {$prior.source_commit='c'*40}
    'manifest' {$prior.manifest_sha256='d'*64}
    'counts' {$prior.files++}
    'operation' {$prior.operation_id='4'*32}
    'same-operation' {$prior.operation_id='1'*32}
    'time-invalid' {$prior.at='SYNTHETIC invalid date'}
    'time-equal' {$prior.at='2026-01-02T00:00:00Z'}
    'time-after' {$prior.at='2026-01-03T00:00:00Z'}
    'time-subtick' {$prior.at='2026-01-01T00:00:00.00000001Z'}
    'stage-scope' {$prior.attempt.stage='D:\SYNTHETIC-outside-task'}
    'stage-relative' {$prior.attempt.stage='SYNTHETIC-relative-stage'}
    'stage-present' {Put (Join-Path $f.priorstage 'SYNTHETIC.txt') 'SYNTHETIC retained stage'}
    'stage-reappears' {$script:fault='prior-stage-reappears'}
    'stage-reparse-parent' {
     $junction=Join-Path (Split-Path -Parent $f.package) 'synthetic-stage-link';$target=$f.root
     [void](New-Item -ItemType Junction -Path $junction -Target $target -ErrorAction Stop)
     $script:fixtureJunctions.Add([pscustomobject]@{path=$junction;target=$target})
     $prior.attempt.stage=Join-Path $junction 'SYNTHETIC-absent-stage'
    }
    'pending' {$prior.status='pending';$prior.attempt.status='pending'}
    'unknown' {$prior.status='unknown';$prior.attempt.status='unknown'}
    'post-unknown' {$prior.status='unknown';$prior.at='2026-01-03T00:00:00Z'}
    'non-null-receipt' {$prior.attempt.receipt_path=Join-Path (Split-Path -Parent $f.package) '$Iunknown'}
    'non-null-recycle' {$prior.attempt.recycle_path=Join-Path (Split-Path -Parent $f.package) '$Runknown'}
    'missing-error' {$prior.attempt.PSObject.Properties.Remove('error')}
    'restored' {$prior.attempt.restored=$true}
    'unknown-attempt-field' {$prior.attempt|Add-Member -NotePropertyName extra -NotePropertyValue ([pscustomobject]@{state='unknown'})}
    'read-hash-window' {$script:fault='prior-read-hash-window'}
   }
   Json $f.qualification $q
  } $false
 }
 foreach($fault in @('missing-record','duplicate-record','wrong-source','wrong-manifest','wrong-package','wrong-payload','missing-receipt','mismatched-receipt','restored-attempt','pending-outcome','unknown-outcome','record-key-mismatch','relative-stage','missing-install-record','tampered-install-record','unknown-install-record-field','direct-time-empty','direct-time-single','direct-time-null','direct-time-number','direct-time-invalid','direct-time-different','direct-time-tick','direct-time-subtick','direct-time-precision-alias','direct-time-local','direct-time-calendar','direct-time-offset-invalid','direct-receipt-drift','aggregate-receipt-drift','aggregate-not-verified','aggregate-unknown-field','aggregate-files-string','aggregate-bytes-string','aggregate-missing-field','aggregate-reviewed-null','aggregate-reviewed-scalar','aggregate-retained-null','aggregate-retained-scalar','ambiguous-aggregate','payload-reappears','read-hash-window','final-record-drift','final-payload-reappears')){
  $chosen=$fault
  Run ('recorded-completed-'+$chosen) {
   param($f)
   $q=Recorded-Completion $f -Aggregate:($chosen -in @('ambiguous-aggregate','aggregate-receipt-drift','aggregate-not-verified','aggregate-unknown-field','aggregate-files-string','aggregate-bytes-string','aggregate-missing-field','aggregate-reviewed-null','aggregate-reviewed-scalar','aggregate-retained-null','aggregate-retained-scalar'))
   $key='package_closeout_'+('1'*32);$done=$q.PSObject.Properties[$key].Value
   switch($chosen){
    'missing-record' {$q.PSObject.Properties.Remove($key)}
    'duplicate-record' {$q|Add-Member -NotePropertyName ('package_closeout_'+('2'*32)) -NotePropertyValue ($done|ConvertTo-Json -Depth 12|ConvertFrom-Json)}
    'wrong-source' {$done.source_commit='c'*40}
    'wrong-manifest' {$done.manifest_sha256='d'*64}
    'wrong-package' {$done.package=$f.root}
    'wrong-payload' {$done.payload=$f.root}
    'missing-receipt' {$done.attempt.PSObject.Properties.Remove('receipt_path')}
    'mismatched-receipt' {$done.attempt.receipt_path=Join-Path (Split-Path -Parent $f.package) '$Ianother'}
    'restored-attempt' {$done.attempt.restored=$true}
    'pending-outcome' {$done.status='recycling'}
    'unknown-outcome' {$done.status='unknown'}
    'record-key-mismatch' {$done.operation_id='2'*32}
    'relative-stage' {$done.attempt.stage='SYNTHETIC-relative'}
    'missing-install-record' {$f.entry.last_closeout=$null}
    'tampered-install-record' {$f.entry.last_closeout.attempt.recycle_path=Join-Path (Split-Path -Parent $f.package) '$Ranother'}
    'unknown-install-record-field' {$f.entry.last_closeout|Add-Member -NotePropertyName uncertain -NotePropertyValue $true}
    'direct-time-empty' {$f.entry.last_closeout.at=@()}
    'direct-time-single' {$f.entry.last_closeout.at=@($f.entry.last_closeout.at)}
    'direct-time-null' {$f.entry.last_closeout.at=$null}
    'direct-time-number' {$f.entry.last_closeout.at=123}
    'direct-time-invalid' {$f.entry.last_closeout.at='SYNTHETIC invalid time'}
    'direct-time-different' {$f.entry.last_closeout.at='2026-01-03T00:00:00Z'}
    'direct-time-tick' {$f.entry.last_closeout.at='2026-01-02T00:00:00.0000001Z'}
    'direct-time-subtick' {$f.entry.last_closeout.at='2026-01-02T00:00:00.00000001Z'}
    'direct-time-precision-alias' {$done.at='2026-01-02T00:00:00.00000001Z';$f.entry.last_closeout.at='2026-01-02T00:00:00.00000002Z'}
    'direct-time-local' {$f.entry.last_closeout.at='2026-01-02T00:00:00'}
    'direct-time-calendar' {$f.entry.last_closeout.at='2026-02-30T00:00:00Z'}
    'direct-time-offset-invalid' {$f.entry.last_closeout.at='2026-01-02T00:00:00+99:99'}
    'direct-receipt-drift' {$f.entry.last_closeout.attempt.recycle_path=Join-Path (Split-Path -Parent $f.package) '$Ranother';$f.entry.last_closeout.attempt.receipt_path=Join-Path (Split-Path -Parent $f.package) '$Ianother'}
    'aggregate-receipt-drift' {$f.entry.last_closeout.recycled[0].recycle_path=Join-Path (Split-Path -Parent $f.package) '$Ranother';$f.entry.last_closeout.recycled[0].receipt_path=Join-Path (Split-Path -Parent $f.package) '$Ianother'}
    'aggregate-not-verified' {$f.entry.last_closeout.recycled[0].verified=$false}
    'aggregate-unknown-field' {$f.entry.last_closeout.recycled[0]|Add-Member -NotePropertyName extra -NotePropertyValue ([pscustomobject]@{state='unknown'})}
    'aggregate-files-string' {$f.entry.last_closeout.recycled[0].files=[string]$f.entry.last_closeout.recycled[0].files}
    'aggregate-bytes-string' {$f.entry.last_closeout.recycled[0].logical_bytes=[string]$f.entry.last_closeout.recycled[0].logical_bytes}
    'aggregate-missing-field' {$f.entry.last_closeout.recycled[0].PSObject.Properties.Remove('stage')}
    'aggregate-reviewed-null' {$f.entry.last_closeout.reviewed=$null}
    'aggregate-reviewed-scalar' {$f.entry.last_closeout.reviewed='SYNTHETIC'}
    'aggregate-retained-null' {$f.entry.last_closeout.retained=$null}
    'aggregate-retained-scalar' {$f.entry.last_closeout.retained='SYNTHETIC'}
    'ambiguous-aggregate' {$f.entry.last_closeout.attempted+=@($f.entry.last_closeout.attempted[0])}
    'payload-reappears' {Copy-Item -LiteralPath $f.heldpayload -Destination $f.payload -Recurse}
    'read-hash-window' {$script:fault='completed-read-hash-window'}
    'final-record-drift' {$script:fault='completed-final-record-drift'}
    'final-payload-reappears' {$script:fault='completed-final-payload-reappears'}
   }
   Json $f.qualification $q;Json $f.manifest $f.state
  } $false
 }
 Run 'unknown-history-field' {param($f)$f.state.private_package_retention|Add-Member -NotePropertyName unexpected -NotePropertyValue $true;Json $f.manifest $f.state} $false
 Run 'unknown-cold-field' {param($f)$f.state.upgrade_retention|Add-Member -NotePropertyName recovery_archive -NotePropertyValue 'SYNTHETIC';Json $f.manifest $f.state} $false
 Run 'private-declared-scope-escape' {param($f)$q=Get-Content -LiteralPath $f.qualification -Raw|ConvertFrom-Json;$q.storage_lifecycle.scratch_directory=$f.root;Json $f.qualification $q} $false
 Run 'private-path-missing' {param($f)$f.entry.release_root='D:\SYNTHETIC-UNOWNED';Json $f.manifest $f.state} $false
 function Add-SourcePreservation($f){
  $path=Join-Path $f.root 'backups/source-preserved'
  $file=Join-Path $path 'synthetic.jsonl';Put $file '{"synthetic":true,"not_user_data":true}'
  $descriptor=[pscustomobject]@{schema_version=1;kind='source-preservation-only';install_root=$f.root;install_nonce=$f.state.install_nonce;preservation_root=$path;files=@([pscustomobject]@{name='synthetic.jsonl';bytes=(Get-Item -LiteralPath $file).Length;sha256=(Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash})}
  $dp=Join-Path $path 'source-preservation.json';Json $dp $descriptor
  $f.state.upgrade_retention|Add-Member -NotePropertyName source_preservations -NotePropertyValue @([pscustomobject]@{path=$path;descriptor_sha256=(Get-FileHash -LiteralPath $dp -Algorithm SHA256).Hash})
  Json $f.manifest $f.state
 }
 Run 'source-only-protected' {param($f)Add-SourcePreservation $f} $true {param($f,$p)Check ($p.backup.source_preservations.Count -eq 1 -and $p.protected -contains (Join-Path $f.root 'backups/source-preserved')) 'Missing source-only protection'}
 Run 'source-only-bytes-drift' {param($f)Add-SourcePreservation $f;Put (Join-Path $f.root 'backups/source-preserved/synthetic.jsonl') 'SYNTHETIC-CHANGED'} $false
 Run 'failure-evidence-protected' {
  param($f)
  $failed=Join-Path $f.root 'backups/releases/20261104T000000001Z';[void][IO.Directory]::CreateDirectory($failed)
  New-AgentMemoryColdRecovery -InstallRoot $f.root -BackupRoot $failed -PreviousManifest $f.state -IncludeData
  $f.state|Add-Member -NotePropertyName cutover_failure -NotePropertyValue ([pscustomobject]@{outcome='automatic_rollback';restoration_completed=$true;runtime_ready=$true;runtime_stopped=$false;phase='copy-adapter';original_error='SYNTHETIC';original_error_id='SYNTHETIC';backup_root=$failed})
  Json $f.manifest $f.state
 } $true {param($f,$p)Check ($p.protected -contains (Join-Path $f.root 'backups/releases/20261104T000000001Z')) 'Missing actual failure protection'}
 Run 'foreign-backup-owner' {param($f)Json (Join-Path $f.oldbackup '.agentmemory-install-owner.json') ([pscustomobject]@{schema_version=1;install_nonce='SYNTHETIC-FOREIGN';intended_root=$f.root})} $false
 Run 'default-schema2-retention-refuses' {param($f)$r=Complete-AgentMemoryAutomaticRetention -InstallRoot $f.root -CurrentManifest $f.state;Check ($r.status -ceq 'incomplete' -and $r.attempted.Count -eq 0) 'Default helper accepted unprepared archive metadata'} $true
 Run 'default-schema2-private-refuses' {param($f)$r=Complete-AgentMemoryPackageCloseout -ScratchDirectory (Split-Path -Parent $f.package) -InstallRoot $f.root -RetirePackageRoots @($f.package);Check ($r.status -ceq 'incomplete' -and $r.attempted.Count -eq 0) 'Default helper accepted unprepared archive metadata'} $true
 Run 'default-schema1-private-readonly-plan' {
  param($f)
  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $archive=$f.cold+'.zip';$zip=[IO.Compression.ZipFile]::Open($archive,[IO.Compression.ZipArchiveMode]::Create)
  try{
   $inventory=Get-AgentMemoryRetentionInventory $f.cold
   foreach($relative in $inventory.Keys){
    if($relative.EndsWith('/')){[void]$zip.CreateEntry($relative)}
    else{[void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,(Join-Path $f.cold $relative),$relative)}
   }
  }finally{$zip.Dispose()}
  $originalRetention=$f.state.upgrade_retention
  try{
   $f.state.upgrade_retention=[pscustomobject]@{schema_version=1;immediate_predecessor=$originalRetention.immediate_predecessor;recovery_archive=$archive;recovery_sha256=(Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash}
   Json $f.manifest $f.state
   [void](Read-AgentMemoryRecoveryArchive -Path $archive -Nonce $f.state.install_nonce -RequireComplete)
   $r=Complete-AgentMemoryPackageCloseout -ScratchDirectory (Split-Path -Parent $f.package) -InstallRoot $f.root -RetirePackageRoots @($f.package)
   Check ($r.status -ceq 'planned' -and $r.reviewed.Count -eq 1 -and $r.attempted.Count -eq 0) 'Existing schema1 private read-only helper regressed'
  }finally{$f.state.upgrade_retention=$originalRetention;Json $f.manifest $f.state}
  $f|Add-Member -NotePropertyName expected_backups -NotePropertyValue 2
 } $true
 function Protect-PrivateFixture($f,[string]$Kind){
  if($Kind -ceq 'pinned'){$f.entry.pinned=$true}
  else{
   $revision=if($Kind -ceq 'current'){'r701'}else{'r700'}
   $mp=Join-Path $f.package 'release-manifest.json';$m=Get-Content -LiteralPath $mp -Raw|ConvertFrom-Json;$m.release_revision=$revision;Json $mp $m
   $q=Get-Content -LiteralPath $f.qualification -Raw|ConvertFrom-Json;$q.manifest_sha256=(Get-FileHash -LiteralPath $mp -Algorithm SHA256).Hash;Json $f.qualification $q
   $f.entry.release_revision=$revision;$f.entry.manifest_sha256=$q.manifest_sha256
  }
  Json $f.manifest $f.state
  $f|Add-Member -NotePropertyName expected_private -NotePropertyValue 0
 }
 foreach($retainedKind in @('pinned','current','prior')){
  $kind=$retainedKind
  Run ('active-retained-'+$kind) {param($f)Protect-PrivateFixture $f $kind;$script:fault='retained-consumer'} $true {param($f,$p)Check ($p.private_payload.retained -contains $f.package) 'Active protected package was not retained'}
 }
 Run 'active-retained-invalid-source' {param($f)Protect-PrivateFixture $f 'pinned';$script:fault='retained-consumer';Put $f.log 'SYNTHETIC-INVALID-SOURCE'} $false
 Run 'active-retained-invalid-identity' {param($f)Protect-PrivateFixture $f 'current';$script:fault='retained-consumer';$f.entry.manifest_sha256=('c'*64);Json $f.manifest $f.state} $false
 foreach($fault in @('late-runtime-bytes','late-private-bytes','final-candidate-add','final-candidate-loss','final-protected-loss','final-inventory-error','final-private-classification','final-private-read-error')){
  $chosen=$fault
  Run $chosen {param($f)$script:fault=$chosen} $false {param($f,$p)Check ($script:inventoryPasses -ge 2) 'Final inventory boundary was not exercised'}
 }
 Run 'runtime-reparse-sibling' {param($f)[void](New-Item -ItemType Junction -Path (Join-Path $f.root 'runtime/linked') -Target $f.oldruntime -ErrorAction Stop);$script:fixtureJunctions.Add([pscustomobject]@{path=(Join-Path $f.root 'runtime/linked');target=$f.oldruntime})} $false

 VerifierCase 'verify-directory-happy' {} 'VERIFIED_READ_ONLY'
 VerifierCase 'verify-legacy-zip-happy' {
  param($f)
  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $archive=$f.cold+'.zip';$zip=[IO.Compression.ZipFile]::Open($archive,[IO.Compression.ZipArchiveMode]::Create)
  try{foreach($relative in (Get-AgentMemoryRetentionInventory $f.cold).Keys){
   if($relative.EndsWith('/')){[void]$zip.CreateEntry($relative)}
   else{[void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,(Join-Path $f.cold $relative),$relative)}
  }}finally{$zip.Dispose()}
  $prior=$f.state.upgrade_retention.immediate_predecessor
  $f.state.upgrade_retention=[pscustomobject]@{schema_version=1;immediate_predecessor=$prior;recovery_archive=$archive;recovery_sha256=(Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash}
  Json $f.manifest $f.state
  [IO.Directory]::Move($f.cold,(Join-Path $runRoot 'verify-legacy-original-cold-preserved'))
 } 'VERIFIED_READ_ONLY'
 VerifierCase 'verify-pending-hold' {param($f)$f.state|Add-Member -NotePropertyName pending_upgrade_recovery -NotePropertyValue ([pscustomobject]@{backup_root=$f.cold;release_revision='r700'});Json $f.manifest $f.state} 'HOLD'
 VerifierCase 'verify-foreign-owner-hold' {param($f)$owner=Get-Content -LiteralPath (Join-Path $f.root '.agentmemory-install-owner.json') -Raw|ConvertFrom-Json;$owner.install_nonce='SYNTHETIC-FOREIGN';Json (Join-Path $f.root '.agentmemory-install-owner.json') $owner} 'HOLD'
 VerifierCase 'verify-same-size-runtime-hold' {param($f)Put $f.oldfile ('Z'*(Get-Item -LiteralPath $f.oldfile).Length)} 'HOLD'
 VerifierCase 'verify-consumer-error-hold' {param($f)$script:fault='probe-error'} 'HOLD'
 VerifierCase 'verify-private-output-hold' {param($f)Put $f.log ('SYNTHETIC-NOT-FOR-OUTPUT-'+$f.root);[void](New-Item -ItemType Junction -Path (Join-Path $f.root 'runtime/linked') -Target $f.oldruntime -ErrorAction Stop);$script:fixtureJunctions.Add([pscustomobject]@{path=(Join-Path $f.root 'runtime/linked');target=$f.oldruntime})} 'HOLD'
 VerifierCase 'verify-candidate-drift-hold' {param($f)$script:fault='final-candidate-add'} 'HOLD' $true
 VerifierCase 'verify-effect-boundary' {
  param($f)
  Add-SourcePreservation $f
  $failed=Join-Path $f.root 'backups/releases/20261104T000000001Z';[void][IO.Directory]::CreateDirectory($failed)
  New-AgentMemoryColdRecovery -InstallRoot $f.root -BackupRoot $failed -PreviousManifest $f.state -IncludeData
  $f.state|Add-Member -NotePropertyName cutover_failure -NotePropertyValue ([pscustomobject]@{outcome='automatic_rollback';restoration_completed=$true;runtime_ready=$true;runtime_stopped=$false;phase='copy-adapter';original_error='SYNTHETIC';original_error_id='SYNTHETIC';backup_root=$failed})
  Json $f.manifest $f.state
 } 'VERIFIED_READ_ONLY' $true
 VerifierCase 'verify-stale-hash-hold' {} 'HOLD' -StaleHash
 VerifierCase 'verify-foreign-lock-held' {} 'HOLD' -HoldLock
 VerifierCase 'verify-repeat-read-only' {} 'VERIFIED_READ_ONLY' -Repeat

 $script:fixtureCasesComplete=$true
}finally{
 try{
  if($script:fixtureCasesComplete){
      $ownerPrefix=[IO.Path]::GetFullPath($ScratchRoot).TrimEnd('\')+'\'
      foreach($junction in $script:fixtureJunctions){
        $path=[IO.Path]::GetFullPath($junction.path);$target=[IO.Path]::GetFullPath($junction.target)
        Check ($path.StartsWith($ownerPrefix,[StringComparison]::OrdinalIgnoreCase) -and $target.StartsWith($ownerPrefix,[StringComparison]::OrdinalIgnoreCase)) 'Synthetic junction ownership changed'
        $item=Get-Item -LiteralPath $path -Force -ErrorAction Stop;$targets=@($item.Target)
        Check (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -and $item.LinkType -ceq 'Junction' -and $targets.Count -eq 1 -and [IO.Path]::GetFullPath([string]$targets[0]) -ieq $target) 'Synthetic junction identity changed'
        [IO.Directory]::Delete($path)
        $script:fixtureJunctionsRemoved++
        Check (-not [IO.Directory]::Exists($path) -and [IO.Directory]::Exists($target) -and [IO.Directory]::Exists([IO.Path]::GetDirectoryName($path))) 'Synthetic junction teardown changed its target or parent'
      }
      $script:fixtureTeardownComplete=$true
  }
 }finally{
 $proc=[Diagnostics.Process]::GetCurrentProcess()
 Json (Join-Path $ScratchRoot 'deferred-plan-result.json') ([ordered]@{
  scope='production read-only three-class collector; synthetic filesystem/CIM/task boundaries';runtime=$PSVersionTable.PSVersion.ToString();started=$started;completed=[DateTime]::UtcNow.ToString('o');pid=$PID;creation_utc=$proc.StartTime.ToUniversalTime().ToString('o');command_line=[Environment]::CommandLine;case_filter=$CaseFilter;cases=@($cases);fixture_root=$runRoot;effects='compression/state publication/disposal spies; fixture/evidence writes separate';fixture_junctions=@($script:fixtureJunctions);fixture_junctions_created=$script:fixtureJunctions.Count;fixture_junctions_removed=$script:fixtureJunctionsRemoved;fixture_teardown_complete=$script:fixtureTeardownComplete;cleanup='Successful test-created junctions removed; other synthetic originals and all failures retained for review';limitations=@('No state/receipt/mutation orchestrator acceptance','No operating root/API/service/DB/auth/ACL/Job/model','No full packaging/default regression acceptance')})
 }
}
