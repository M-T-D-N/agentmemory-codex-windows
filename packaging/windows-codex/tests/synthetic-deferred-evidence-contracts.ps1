param([Parameter(Mandatory)][string]$ScratchRoot)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$script:fixtureJunctions=[Collections.Generic.List[object]]::new()
$script:fixtureJunctionsRemoved=0;$script:fixtureTeardownComplete=$false;$script:fixtureCasesComplete=$false
if($env:AGENTMEMORY_INTEGRATION -ne '0' -or $env:AGENTMEMORY_CURATE -ne '0'){throw 'Synthetic gates must remain zero.'}
$product=Split-Path -Parent $PSScriptRoot
. (Join-Path $product 'powershell/agentmemory-deferred-closeout.ps1')
$script:rows=[Collections.Generic.List[object]]::new();$script:number=0;$script:detail=$null
function Put($Path,$Text){[void][IO.Directory]::CreateDirectory((Split-Path -Parent $Path));[IO.File]::WriteAllText($Path,$Text,[Text.UTF8Encoding]::new($false))}
function Json($Path,$Value){Put $Path ($Value|ConvertTo-Json -Depth 20)}
function Check($Value,$Message){if(-not $Value){throw $Message}}
function New-Fixture {
 $script:number++;$root=Join-Path $ScratchRoot ('fixture-'+$script:number)
 foreach($name in @('config','data','evidence')){[void][IO.Directory]::CreateDirectory((Join-Path $root $name))}
 $nonce='SYNTHETIC-'+[Guid]::NewGuid().ToString('N')
 $manifest=Join-Path $root 'config/install-manifest.json';$owner=Join-Path $root '.agentmemory-install-owner.json'
 Json $manifest ([pscustomobject]@{schema_version=3;install_root=$root;install_nonce=$nonce;owner_sid=(Get-AgentMemoryCloseoutActorSid);installation_status='activated';release_revision='r701';data_contract_version=5;package_relative_path='runtime/0.9.30-codex-r701/agentmemory'})
 Json $owner ([pscustomobject]@{schema_version=1;install_nonce=$nonce;intended_root=$root})
 Put (Join-Path $root 'data/startup.lock') 'SYNTHETIC-LOCK'
 $path=Join-Path $root 'evidence/value.json';Put $path '{"synthetic":true,"value":"A"}'
 $context=New-AgentMemoryCloseoutContext -InstallRoot $root -ExpectedManifestSha256 (Get-FileHash $manifest).Hash
 return [pscustomobject]@{root=$root;manifest=$manifest;owner=$owner;path=$path;hash=(Get-FileHash $path).Hash;context=$context}
}
function Case([string]$Name,[bool]$Expected,[scriptblock]$Code) {
 $f=New-Fixture;$accepted=$true;$errorMessage=$null;$script:detail=$null
 try {& $Code $f|Out-Null}catch{$accepted=$false;$errorMessage=$_.Exception.Message}
 finally {if($f.context){Close-AgentMemoryCloseoutContext $f.context}}
 $script:rows.Add([pscustomobject]@{name=$Name;expected_accept=$Expected;accepted=$accepted;satisfied=($accepted -eq $Expected);message=$errorMessage;detail=$script:detail})
}
Case 'actual held bytes and strict JSON' $true {param($f)
 $proof=Open-AgentMemoryDeferredEvidenceFile $f.context $f.path $f.hash
 $value=Read-AgentMemoryDeferredEvidenceObject $f.context $proof
 Check ($value.synthetic -is [bool] -and $value.synthetic -and $value.value -ceq 'A') 'Actual file content differs'
 $private=Get-AgentMemoryDeferredEvidenceRecord $f.context $proof
 Check ($private.files[2].sha256 -ceq $f.hash -and $private.files[2].identity) 'Actual held identity or digest missing'
 $script:detail=@{physical_identity_confirmed=$true;bytes_confirmed=$true;opaque_public_keys=@($proof.PSObject.Properties.Name)}
}
Case 'case spelling resolves the same actual file' $true {param($f)$p=Open-AgentMemoryDeferredEvidenceFile $f.context $f.path.ToUpperInvariant() $f.hash;[void](Read-AgentMemoryDeferredEvidenceObject $f.context $p)}
Case 'wrong declared hash' $false {param($f)Open-AgentMemoryDeferredEvidenceFile $f.context $f.path ('0'*64)}
Case 'same length mutation before admission' $false {param($f)$before=(Get-Item $f.path).Length;Put $f.path '{"synthetic":true,"value":"B"}';Check ((Get-Item $f.path).Length -eq $before) 'Fault must preserve length';Open-AgentMemoryDeferredEvidenceFile $f.context $f.path $f.hash}
Case 'missing evidence' $false {param($f)Open-AgentMemoryDeferredEvidenceFile $f.context (Join-Path $f.root 'evidence/missing.json') $f.hash}
Case 'directory is not file evidence' $false {param($f)Open-AgentMemoryDeferredEvidenceFile $f.context (Join-Path $f.root 'evidence') $f.hash}
Case 'literal outside owned root' $false {param($f)$outside=Join-Path $ScratchRoot 'outside.json';Put $outside '{"synthetic":true}';Open-AgentMemoryDeferredEvidenceFile $f.context $outside (Get-FileHash $outside).Hash}
foreach($variant in @('relative','unc','dot','dotdot','wildcard','digest-type')){
 Case ('literal admission '+$variant) $false {param($f)
  $path=switch($variant){'relative'{'evidence/value.json'};'unc'{'\\SYNTHETIC\share\file.json'};'dot'{$f.root+'\evidence\.\value.json'};'dotdot'{$f.root+'\evidence\..\value.json'};'wildcard'{$f.root+'\evidence\*.json'};default{$f.path}}
  $hash=if($variant -ceq 'digest-type'){[pscustomobject]@{value=$f.hash}}else{$f.hash}
  Open-AgentMemoryDeferredEvidenceFile $f.context $path $hash
 }
}
foreach($variant in @('owner-nonce','owner-root','manifest-bytes','manifest-owner')){
 Case ('current context identity '+$variant) $false {param($f)
  switch($variant){
   'owner-nonce'{$o=Get-Content -Raw $f.owner|ConvertFrom-Json;$o.install_nonce='SYNTHETIC-FOREIGN';Json $f.owner $o}
   'owner-root'{$o=Get-Content -Raw $f.owner|ConvertFrom-Json;$o.intended_root=Join-Path $ScratchRoot 'foreign';Json $f.owner $o}
   'manifest-bytes'{[IO.File]::AppendAllText($f.manifest,' ')}
   'manifest-owner'{Close-AgentMemoryCloseoutContext $f.context;$f.context=$null;$m=Get-Content -Raw $f.manifest|ConvertFrom-Json;$m.owner_sid='S-1-5-18';Json $f.manifest $m;$f.context=New-AgentMemoryCloseoutContext $f.root (Get-FileHash $f.manifest).Hash}
  }
  Open-AgentMemoryDeferredEvidenceFile $f.context $f.path $f.hash
 }
}
Case 'hardlink aliases have one ID and are rejected' $true {param($f)
 Initialize-AgentMemoryDeferredFileHandles
 $alias=Join-Path $f.root 'evidence/alias.json';[void](New-Item -ItemType HardLink -Path $alias -Value $f.path)
 $a=[IO.File]::OpenRead($f.path);$b=[IO.File]::OpenRead($alias)
 try{Check ([AgentMemoryDeferredFileHandles]::Id($a.SafeFileHandle) -ceq [AgentMemoryDeferredFileHandles]::Id($b.SafeFileHandle)) 'Fixture is not an actual physical alias';$script:detail=@{same_physical_id=$true;links=([AgentMemoryDeferredFileHandles]::Info($a.SafeFileHandle)).links}}finally{$b.Dispose();$a.Dispose()}
 $blocked=$false;try{[void](Open-AgentMemoryDeferredEvidenceFile $f.context $alias $f.hash)}catch{$blocked=$true}
 Check $blocked 'Hardlink alias admitted'
}
Case 'reparse parent rejected' $true {param($f)
 $link=Join-Path $f.root 'redirect';[void](New-Item -ItemType Junction -Path $link -Value (Join-Path $f.root 'evidence'))
 $script:fixtureJunctions.Add([pscustomobject]@{path=$link;target=(Join-Path $f.root 'evidence')})
 $blocked=$false;try{[void](Open-AgentMemoryDeferredEvidenceFile $f.context (Join-Path $link 'value.json') $f.hash)}catch{$blocked=$true}
 Check $blocked 'Reparse parent admitted';$script:detail=@{actual_junction_created=$true;admission_blocked=$blocked}
}
Case 'held file and metadata writes denied' $true {param($f)
 $proof=Open-AgentMemoryDeferredEvidenceFile $f.context $f.path $f.hash;$blocked=0
 foreach($path in @($f.path,$f.manifest,$f.owner)){try{$s=[IO.File]::Open($path,'Open','Write','ReadWrite');$s.Dispose()}catch [IO.IOException]{$blocked++}}
 Check ($blocked -eq 3) 'A held input allowed a writer';[void](Read-AgentMemoryDeferredEvidenceObject $f.context $proof);$script:detail=@{actual_sharing_denials=$blocked}
}
Case 'held parent rename denied' $true {param($f)
 $p=Open-AgentMemoryDeferredEvidenceFile $f.context $f.path $f.hash;$dir=Split-Path -Parent $f.path;$blocked=$false
 try{[IO.Directory]::Move($dir,$dir+'-moved')}catch [IO.IOException]{$blocked=$true}
 Check $blocked 'Held parent renamed';[void](Read-AgentMemoryDeferredEvidenceObject $f.context $p);$script:detail=@{actual_parent_rename_denied=$blocked}
}
Case 'proof released and own file writable again' $true {param($f)
 $p=Open-AgentMemoryDeferredEvidenceFile $f.context $f.path $f.hash;Close-AgentMemoryDeferredEvidenceFile $f.context $p
 Put $f.path '{"synthetic":true,"value":"B"}';$blocked=$false;try{Read-AgentMemoryDeferredEvidenceObject $f.context $p}catch{$blocked=$true}
 Check $blocked 'Closed proof accepted';$script:detail=@{closed_proof_rejected=$blocked;actual_file_writable=$true}
}
Case 'forged public ID is not a proof' $false {param($f)$p=Open-AgentMemoryDeferredEvidenceFile $f.context $f.path $f.hash;$forged=[pscustomobject]@{id=$p.id};Read-AgentMemoryDeferredEvidenceObject $f.context $forged}
Case 'extra public field rejected' $false {param($f)$p=Open-AgentMemoryDeferredEvidenceFile $f.context $f.path $f.hash;$p|Add-Member -NotePropertyName forged -NotePropertyValue $true;Read-AgentMemoryDeferredEvidenceObject $f.context $p}
Case 'foreign context rejects same proof object' $true {param($f)
 $p=Open-AgentMemoryDeferredEvidenceFile $f.context $f.path $f.hash;$other=New-Fixture
 try{$blocked=$false;try{Read-AgentMemoryDeferredEvidenceObject $other.context $p}catch{$blocked=$true};Check $blocked 'Foreign context accepted proof'}finally{Close-AgentMemoryCloseoutContext $other.context}
}
Case 'closed file handle fault safely releases remaining handles' $true {param($f)
 $p=Open-AgentMemoryDeferredEvidenceFile $f.context $f.path $f.hash;$private=Get-AgentMemoryDeferredEvidenceRecord $f.context $p;$private.files[2].stream.Dispose()
 $blocked=$false;try{Read-AgentMemoryDeferredEvidenceObject $f.context $p}catch{$blocked=$true};Check $blocked 'Released handle accepted'
 Close-AgentMemoryDeferredEvidenceFile $f.context $p;Put $f.path '{"synthetic":true,"value":"B"}'
 $script:detail=@{read_rejected=$blocked;failure_release_succeeded=$true}
}
Case 'context closure ends proof lifetime' $true {param($f)
 $p=Open-AgentMemoryDeferredEvidenceFile $f.context $f.path $f.hash;$oldContext=$f.context;Close-AgentMemoryCloseoutContext $oldContext;$f.context=$null
 $blocked=$false;try{Read-AgentMemoryDeferredEvidenceObject $oldContext $p}catch{$blocked=$true};Check $blocked 'Closed context accepted proof';Put $f.path '{"synthetic":true,"value":"B"}'
}
Case 'existing writable mapping blocks admission or tampered proof' $true {param($f)
 Add-Type -AssemblyName System.Core
 $mapping=[IO.MemoryMappedFiles.MemoryMappedFile]::CreateFromFile($f.path,[IO.FileMode]::Open,('AgentMemorySynthetic-'+[Guid]::NewGuid().ToString('N')),0,[IO.MemoryMappedFiles.MemoryMappedFileAccess]::ReadWrite)
 $view=$null;$p=$null
 try{
  $view=$mapping.CreateViewAccessor();$admitted=$true
  try{$p=Open-AgentMemoryDeferredEvidenceFile $f.context $f.path $f.hash}catch{$admitted=$false}
  if($admitted){
   $bytes=[Text.Encoding]::UTF8.GetBytes('{"synthetic":true,"value":"B"}');$view.WriteArray(0,$bytes,0,$bytes.Length);$view.Flush()
   $blocked=$false;try{Read-AgentMemoryDeferredEvidenceObject $f.context $p}catch{$blocked=$true};Check $blocked 'Mapped same-size mutation not detected';$script:detail=@{admitted=$true;subsequent_same_size_mutation_rejected=$blocked}
  }else{$script:detail=@{admitted=$false;existing_writer_rejected_before_read=$true}}
 }finally{if($view){$view.Dispose()};$mapping.Dispose()}
}
foreach($variant in @('utf8-bom','invalid-utf8','utf16','duplicate-key','type-metadata','json-array')){
 $expected=$variant -ceq 'utf8-bom'
 Case ('actual JSON encoding '+$variant) $expected {param($f)
  switch($variant){
   'utf8-bom'{[IO.File]::WriteAllBytes($f.path,([byte[]]@(239,187,191)+[Text.Encoding]::UTF8.GetBytes('{"synthetic":true}')))}
   'invalid-utf8'{[IO.File]::WriteAllBytes($f.path,[byte[]]@(123,34,120,34,58,34,195,40,34,125))}
   'utf16'{[IO.File]::WriteAllBytes($f.path,[Text.Encoding]::Unicode.GetBytes('{"synthetic":true}'))}
   'duplicate-key'{Put $f.path '{"x":1,"X":2}'};'type-metadata'{Put $f.path '{"__type":"SYNTHETIC","x":1}'};'json-array'{Put $f.path '[]'}
  }
  $p=Open-AgentMemoryDeferredEvidenceFile $f.context $f.path (Get-FileHash $f.path).Hash;[void](Read-AgentMemoryDeferredEvidenceObject $f.context $p)
 }
}
function Set-UpActualColdFixture($f) {
 Close-AgentMemoryCloseoutContext $f.context;$f.context=$null
 $current=Get-Content -Raw $f.manifest|ConvertFrom-Json
 $previous=$current|ConvertTo-Json -Depth 20|ConvertFrom-Json
 $previous.release_revision='r700';$previous.package_relative_path='runtime/0.9.30-codex-r700/agentmemory'
 Json $f.manifest $previous
 Put (Join-Path $f.root 'config/secret.dpapi') 'SYNTHETIC-OPAQUE-NOT-A-KEY'
 Put (Join-Path $f.root 'data/synthetic.txt') 'SYNTHETIC-COLD-DATA'
 $cold=Join-Path $f.root 'backups/releases/20261104T000040000Z';[void][IO.Directory]::CreateDirectory($cold)
 New-AgentMemoryColdRecovery -InstallRoot $f.root -BackupRoot $cold -PreviousManifest $previous -IncludeData
 $current|Add-Member -NotePropertyName upgrade_retention -NotePropertyValue ([pscustomobject]@{schema_version=2;recovery_directory=$cold;immediate_predecessor=[pscustomobject]@{release_revision=$previous.release_revision;package_relative_path=$previous.package_relative_path;data_contract_version=$previous.data_contract_version}})
 Json $f.manifest $current
 $f.context=New-AgentMemoryCloseoutContext $f.root (Get-FileHash $f.manifest).Hash
 $f|Add-Member -NotePropertyName cold -NotePropertyValue $cold
 $f|Add-Member -NotePropertyName descriptor -NotePropertyValue (Join-Path $cold 'recovery-set.json')
}
function Acquire-Cold($f) {
 return (Read-AgentMemoryDeferredColdProof -Context $f.context -Path $f.cold -ExpectedRecoverySetSha256 (Get-FileHash $f.descriptor).Hash -CreationTicks (Get-Item $f.cold).CreationTimeUtc.Ticks)
}
Case 'real complete cold producer is linked to physical held proof' $true {param($f)
 Set-UpActualColdFixture $f;$p=Acquire-Cold $f;$private=Get-AgentMemoryDeferredProofRecord $f.context $p 'directory'
 Check ($private.file_identities.Count -eq $private.handles.Count -and $private.file_identities.Count -gt 2) 'Cold file identity inventory missing'
 [void](Get-AgentMemoryDeferredEvidenceRecord $f.context $private.descriptor_proof)
 $script:detail=@{actual_cold_producer_used=$true;all_cold_files_have_held_physical_identity=$true;no_fabricated_archive=$true}
}
foreach($variant in @('data','descriptor')){
 Case ('complete cold byte inventory still rejects physical alias '+$variant) $true {param($f)
  Set-UpActualColdFixture $f
  $source=if($variant -ceq 'data'){Join-Path $f.cold 'data/synthetic.txt'}else{$f.descriptor}
  [void](New-Item -ItemType HardLink -Path (Join-Path $f.root 'evidence/cold-alias') -Value $source)
  $record=Get-AgentMemoryDeferredContextRecord $f.context
  [void](Read-AgentMemoryColdRecoveryDirectory -Path $f.cold -Nonce $record.nonce)
  $blocked=$false;try{[void](Acquire-Cold $f)}catch{$blocked=$true}
  Check $blocked 'Byte-valid but physically aliased cold proof accepted'
  $script:detail=@{actual_byte_inventory_valid=$true;physical_admission_rejected=$blocked}
 }
}
Case 'closed cold descriptor evidence invalidates recovery proof' $true {param($f)
 Set-UpActualColdFixture $f;$p=Acquire-Cold $f;$private=Get-AgentMemoryDeferredProofRecord $f.context $p 'directory'
 Close-AgentMemoryDeferredEvidenceFile $f.context $private.descriptor_proof
 $blocked=$false;try{Get-AgentMemoryDeferredProofRecord $f.context $p 'directory'}catch{$blocked=$true};Check $blocked 'Cold proof outlived descriptor evidence'
}
Case 'closed cold file identity invalidates recovery proof' $true {param($f)
 Set-UpActualColdFixture $f;$p=Acquire-Cold $f;$private=Get-AgentMemoryDeferredProofRecord $f.context $p 'directory';$private.file_identities[0].stream.Dispose()
 $blocked=$false;try{Get-AgentMemoryDeferredProofRecord $f.context $p 'directory'}catch{$blocked=$true};Check $blocked 'Cold proof outlived actual file handle'
}
Case 'physical cold root rename denied through proof lifetime' $true {param($f)
 Set-UpActualColdFixture $f;$p=Acquire-Cold $f;$blocked=$false
 try{[IO.Directory]::Move($f.cold,$f.cold+'-moved')}catch [IO.IOException]{$blocked=$true}
 Check $blocked 'Cold physical root renamed while held';[void](Get-AgentMemoryDeferredProofRecord $f.context $p 'directory')
}

$failed=@($script:rows|Where-Object {-not $_.satisfied}).Count
try {
 if(-not $failed){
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
} finally {
$report=[ordered]@{scope='Actual Windows file/parent handles, physical file ID/link count/final path, real byte hashes and strict JSON inside synthetic owned contexts. Actual complete synthetic cold producer/reader is included. Not binding/receipt semantic validation, registration publication, source/distribution qualification or operating E2E.';pid=$PID;runtime=$PSVersionTable.PSVersion.ToString();passed=$script:rows.Count-$failed;failed=$failed;rows=@($script:rows);operating_effects=0;publication_effects=0;actual_disposition=0;fixture_junctions=@($script:fixtureJunctions);fixture_junctions_created=$script:fixtureJunctions.Count;fixture_junctions_removed=$script:fixtureJunctionsRemoved;fixture_teardown_complete=$script:fixtureTeardownComplete;cleanup='Successful test-created junctions removed; other synthetic hardlinks/mapping scenarios, originals and all failures retained. Owned handles closed before teardown.';source_sha256=(Get-FileHash -LiteralPath (Join-Path $product 'powershell/agentmemory-deferred-closeout.ps1')).Hash}
[IO.File]::WriteAllText((Join-Path $ScratchRoot 'deferred-evidence-result.json'),($report|ConvertTo-Json -Depth 10),[Text.UTF8Encoding]::new($false))
}
if($failed){exit 1};exit 0
