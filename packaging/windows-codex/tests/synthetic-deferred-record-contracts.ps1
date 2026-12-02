param([Parameter(Mandatory)][string]$ScratchRoot)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
if($env:AGENTMEMORY_INTEGRATION -ne '0' -or $env:AGENTMEMORY_CURATE -ne '0'){throw 'Synthetic gates must stay zero.'}
$product=Split-Path -Parent $PSScriptRoot
. (Join-Path $product 'powershell/agentmemory-deferred-closeout.ps1')
$script:rows=[Collections.Generic.List[object]]::new()
function Case([string]$Name,[bool]$Expected,[scriptblock]$Code) {
    $accepted=$true;$message=$null
    try {& $Code|Out-Null}catch{$accepted=$false;$message=$_.Exception.Message}
    $script:rows.Add([pscustomobject]@{name=$Name;expected_accept=$Expected;accepted=$accepted;satisfied=($accepted -eq $Expected);message=$message})
}
function Clone($Value){return (ConvertFrom-AgentMemoryDeferredRecordJson ($Value|ConvertTo-Json -Depth 30))}
function Digest([string]$Text){$h=[Security.Cryptography.SHA256]::Create();try{return [BitConverter]::ToString($h.ComputeHash([Text.Encoding]::UTF8.GetBytes($Text))).Replace('-','')}finally{$h.Dispose()}}
$bindingSha=Digest 'Explicitly synthetic shape input, not a verified binding file'
$stateSha=Digest 'Explicitly synthetic state shape input'
$manifestSha=Digest 'Explicitly synthetic manifest shape input'
$operation='20261104T000038000Z'
$state=[pscustomobject]@{schema_version=1;kind='agentmemory-resource-closeout-state';operation_id=$operation;binding_sha256=$bindingSha;request_sha256=$null;sequence=0;previous_state_sha256=$null;install_manifest_sha256_before_commit=$manifestSha;writer=$null;status='deferred';actions=@();error=$null}
Case 'initial state exact shape' $true {Assert-AgentMemoryInitialDeferredState $state $operation $bindingSha $manifestSha}
foreach($name in @($state.PSObject.Properties.Name)) {
    $x=Clone $state;$x.PSObject.Properties.Remove($name)
    Case ('state missing '+$name) $false {Assert-AgentMemoryInitialDeferredState $x $operation $bindingSha $manifestSha}
}
foreach($variant in @('version-string','version-float','future-version','sequence-string','sequence-float','future-sequence','operation','binding','manifest','kind','partial','unknown','completed','writer','request','previous','error','actions-object','actions-nonempty','extra')) {
    $x=Clone $state
    switch($variant){
        'version-string'{$x.schema_version='1'};'version-float'{$x.schema_version=[decimal]1.0};'future-version'{$x.schema_version=2}
        'sequence-string'{$x.sequence='0'};'sequence-float'{$x.sequence=[decimal]0.0};'future-sequence'{$x.sequence=1}
        'operation'{$x.operation_id='FOREIGN'};'binding'{$x.binding_sha256=Digest 'foreign'};'manifest'{$x.install_manifest_sha256_before_commit=Digest 'foreign'};'kind'{$x.kind='foreign'}
        'partial'{$x.status='partial'};'unknown'{$x.status='unknown'};'completed'{$x.status='completed'};'writer'{$x.writer=[pscustomobject]@{pid=$PID}}
        'request'{$x.request_sha256=$stateSha};'previous'{$x.previous_state_sha256=$stateSha};'error'{$x.error='uncertain'}
        'actions-object'{$x.actions=[pscustomobject]@{}};'actions-nonempty'{$x.actions=@([pscustomobject]@{status='pending'})};'extra'{$x|Add-Member -NotePropertyName unknown -NotePropertyValue $true}
    }
    Case ('state rejects '+$variant) $false {Assert-AgentMemoryInitialDeferredState $x $operation $bindingSha $manifestSha}
}
$base=Join-Path $ScratchRoot 'synthetic-root-not-an-installation'
$retire=Join-Path $base 'runtime/0.9.30-codex-r1'
$protect=Join-Path $base 'data'
$resource=[pscustomobject]@{id='runtime-r1';class='runtime';path=$retire;classification='candidate';proof_kind='runtime-manifest';proof_path=(Join-Path $base 'backups/historical/config/install-manifest.json');proof_sha256=$bindingSha;reason='Explicitly synthetic expected resource shape, not ownership proof'}
$recovery=[pscustomobject]@{completed=$true;evidence_path=(Join-Path $ScratchRoot 'synthetic-recovery-receipt.json');evidence_sha256=$stateSha;protected_paths=@($protect)}
$publication=[pscustomobject]@{completed=$true;evidence_path=(Join-Path $ScratchRoot 'synthetic-publication-declaration.json');evidence_sha256=$stateSha;protected_paths=@()}
$request=[pscustomobject]@{schema_version=2;kind='agentmemory-resource-closeout-request';binding_sha256=$bindingSha;expected_state_sha256=$stateSha;expected_install_manifest_sha256=$manifestSha;code_data_recovery=$recovery;consumers_and_publication=$publication;decisions=@([pscustomobject]@{resource_id=$resource.id;action='recycle';reason='Explicitly synthetic shape decision, not authorization'})}
function Validate($Value,$Resources=@($resource),$Protected=@($protect)) {Assert-AgentMemoryDeferredRequestShape -Request $Value -BindingSha256 $bindingSha -StateSha256 $stateSha -ManifestSha256 $manifestSha -Resources $Resources -ProtectedPaths $Protected}
Case 'request exact shape and full coverage' $true {Validate $request}
Case 'empty known resource set requires zero decisions' $true {$x=Clone $request;$x.decisions=@();Validate $x @() @($protect)}
Case 'retaining a known candidate is valid shape' $true {$x=Clone $request;$x.decisions[0].action='retain';Validate $x}
Case 'retaining an unresolved resource is shape-only, not proof' $true {$r=Clone $resource;$r.classification='unresolved';$r.proof_path=$null;$r.proof_sha256=$null;$x=Clone $request;$x.decisions[0].action='retain';Validate $x @($r)}
foreach($name in @($request.PSObject.Properties.Name)){
    $x=Clone $request;$x.PSObject.Properties.Remove($name)
    Case ('request missing '+$name) $false {Validate $x}
}
foreach($variant in @('version-string','version-float','legacy-version','future-version','kind','binding','state','manifest','decisions-object','missing-decision','extra-decision','unknown-resource','alias-resource','duplicate-decision','action','reason-null','reason-object','extra-field','decision-extra')){
    $x=Clone $request
    switch($variant){
        'version-string'{$x.schema_version='2'};'version-float'{$x.schema_version=[decimal]2.0};'legacy-version'{$x.schema_version=1};'future-version'{$x.schema_version=3}
        'kind'{$x.kind='foreign'};'binding'{$x.binding_sha256=Digest 'foreign'};'state'{$x.expected_state_sha256=Digest 'foreign'};'manifest'{$x.expected_install_manifest_sha256=Digest 'foreign'}
        'decisions-object'{$x.decisions=[pscustomobject]@{}};'missing-decision'{$x.decisions=@()};'extra-decision'{$x.decisions+=@([pscustomobject]@{resource_id='extra';action='retain';reason='synthetic'})}
        'unknown-resource'{$x.decisions[0].resource_id='foreign'};'alias-resource'{$x.decisions[0].resource_id='RUNTIME-R1'};'duplicate-decision'{$x.decisions+=@((Clone $x.decisions[0]))}
        'action'{$x.decisions[0].action='execute'};'reason-null'{$x.decisions[0].reason=$null};'reason-object'{$x.decisions[0].reason=[pscustomobject]@{x=1}}
        'extra-field'{$x|Add-Member -NotePropertyName command -NotePropertyValue 'not-executed'};'decision-extra'{$x.decisions[0]|Add-Member -NotePropertyName hook -NotePropertyValue 'not-executed'}
    }
    Case ('request rejects '+$variant) $false {Validate $x}
}
foreach($name in @('code_data_recovery','consumers_and_publication')){
    foreach($variant in @('false','string-true','bad-hash','relative','unc','dot','dotdot','wildcard','null-protections','duplicate-protections','extra-field','missing-path')){
        $x=Clone $request;$entry=$x.$name
        switch($variant){
            'false'{$entry.completed=$false};'string-true'{$entry.completed='true'};'bad-hash'{$entry.evidence_sha256='invalid'}
            'relative'{$entry.evidence_path='relative.json'};'unc'{$entry.evidence_path='\\SYNTHETIC\share\file'};'dot'{$entry.evidence_path=$ScratchRoot+'\.\file'}
            'dotdot'{$entry.evidence_path=$ScratchRoot+'\..\file'};'wildcard'{$entry.evidence_path=Join-Path $ScratchRoot '*.json'}
            'null-protections'{$entry.protected_paths=$null};'duplicate-protections'{$entry.protected_paths=@($protect,$protect.ToUpperInvariant())}
            'extra-field'{$entry|Add-Member -NotePropertyName unknown -NotePropertyValue $true};'missing-path'{$entry.PSObject.Properties.Remove('evidence_path')}
        }
        Case ($name+' rejects '+$variant) $false {Validate $x}
    }
}
foreach($variant in @('protected','unresolved','path-alias','duplicate-id','unknown-class','unknown-proof-kind','resource-extra','resource-missing','missing-proof','bad-proof-type','protected-parent','protected-child','receipt-self','retained-child','recycle-child')) {
    $x=Clone $request;$r=Clone $resource;$resources=@($r);$protected=@($protect)
    switch($variant){
        'protected'{$r.classification='protected'};'unresolved'{$r.classification='unresolved';$r.proof_path=$null;$r.proof_sha256=$null}
        'path-alias'{$r2=Clone $r;$r2.id='second';$r2.path=$r.path.ToUpperInvariant();$resources+=@($r2);$x.decisions+=@([pscustomobject]@{resource_id='second';action='retain';reason='synthetic'})}
        'duplicate-id'{$resources+=@((Clone $r));$x.decisions+=@((Clone $x.decisions[0]))};'unknown-class'{$r.class='data'};'unknown-proof-kind'{$r.proof_kind='marker'}
        'resource-extra'{$r|Add-Member -NotePropertyName unknown -NotePropertyValue 1};'resource-missing'{$r.PSObject.Properties.Remove('proof_kind')};'missing-proof'{$r.proof_sha256=$null};'bad-proof-type'{$r.proof_sha256=42}
        'protected-parent'{$protected=@((Split-Path -Parent $r.path))};'protected-child'{$protected=@((Join-Path $r.path 'agentmemory/original.txt'))}
        'receipt-self'{$r.path=Split-Path -Parent $x.code_data_recovery.evidence_path}
        'retained-child'{$r2=Clone $r;$r2.id='child';$r2.path=Join-Path $r.path 'agentmemory';$resources+=@($r2);$x.decisions+=@([pscustomobject]@{resource_id='child';action='retain';reason='synthetic'})}
        'recycle-child'{$r2=Clone $r;$r2.id='child';$r2.path=Join-Path $r.path 'agentmemory';$resources+=@($r2);$x.decisions+=@([pscustomobject]@{resource_id='child';action='recycle';reason='synthetic'})}
    }
    Case ('resource protection '+$variant) $false {Validate $x $resources $protected}
}
foreach($raw in @('{"__type":"SYNTHETIC","x":1}','{"nested":{"__type":"SYNTHETIC","x":1}}','{"items":[{"__type":"SYNTHETIC"}]}','{"\u005f\u005ftype":"SYNTHETIC","x":1}','{"a":1,"A":2}','[]','null')) {
    Case ('strict deferred JSON rejects '+$raw) $false {ConvertFrom-AgentMemoryDeferredRecordJson $raw}
}
Case 'ordinary type/item JSON fields stay literal' $true {$v=ConvertFrom-AgentMemoryDeferredRecordJson '{"type":"ordinary","item":2,"a b":1}';if($v.type -cne 'ordinary' -or $v.item -ne 2 -or $v.'a b' -ne 1){throw 'Ordinary keys changed'}}
Case 'legacy parser retains documented single type metadata behavior' $true {$v=ConvertFrom-AgentMemoryCloseoutObjectJson '{"__type":"SYNTHETIC","x":1}';if($v.x -ne 1){throw 'Legacy parser changed'}}
function New-RelationResource([string]$Class,[string]$Label) {
    $path=Join-Path $base ($Label+'/target')
    $kind=switch($Class){'backup'{'recovery-directory'};'runtime'{'runtime-manifest'};'private_payload'{'private-qualification'}}
    $proof=switch($Class){'backup'{Join-Path $path 'recovery-set.json'};'runtime'{Join-Path $base ($Label+'/cold/config/install-manifest.json')};'private_payload'{Join-Path $base ($Label+'/qualification.json')}}
    return [pscustomobject]@{id=$Label;class=$Class;path=$path;classification='candidate';proof_kind=$kind;proof_path=$proof;proof_sha256=$bindingSha;reason='Synthetic relationship only, not proof of filesystem ownership'}
}
$validPairs=@{backup=@('recovery-directory','recovery-zip');runtime=@('runtime-manifest');private_payload=@('private-qualification')}
foreach($class in @('backup','runtime','private_payload')) {
    foreach($kind in @('recovery-directory','recovery-zip','runtime-manifest','private-qualification')) {
        $r=New-RelationResource $class 'pair-a';$r.proof_kind=$kind
        $x=Clone $request;$x.decisions=@([pscustomobject]@{resource_id=$r.id;action='retain';reason='synthetic'})
        Case ('producer class/proof pair '+$class+'/'+$kind) ($validPairs[$class] -ccontains $kind) {Validate $x @($r)}
    }
    foreach($variant in @('unknown','mixed-array','wrong-type','missing')) {
        $r=New-RelationResource $class 'pair-a'
        switch($variant){'unknown'{$r.proof_kind='unknown'};'mixed-array'{$r.proof_kind=@($r.proof_kind,'runtime-manifest')};'wrong-type'{$r.proof_kind=1};'missing'{$r.PSObject.Properties.Remove('proof_kind')}}
        $x=Clone $request;$x.decisions=@([pscustomobject]@{resource_id=$r.id;action='retain';reason='synthetic'})
        Case ('producer pair rejects '+$class+'/'+$variant) $false {Validate $x @($r)}
    }
}
# Every other resource's evidence must survive until its own terminal receipt is proven.
# This shape-only step cannot discharge that lifecycle by ordering unexecuted actions.
foreach($classA in @('backup','runtime','private_payload')) {
 foreach($classB in @('backup','runtime','private_payload')) {
  foreach($actionA in @('retain','recycle')) {
   foreach($relation in @('B-ancestor-of-proof','B-equals-proof','B-descendant-of-proof')) {
    foreach($reverse in @($false,$true)) {
     $a=New-RelationResource $classA 'resource-a';$b=New-RelationResource $classB 'resource-b'
     $a.proof_path=switch($relation){'B-ancestor-of-proof'{Join-Path $b.path 'proof.json'};'B-equals-proof'{$b.path};'B-descendant-of-proof'{Split-Path -Parent $b.path}}
     $resources=@($a,$b);$decisions=@([pscustomobject]@{resource_id=$a.id;action=$actionA;reason='synthetic'},[pscustomobject]@{resource_id=$b.id;action='recycle';reason='synthetic'})
     if($reverse){[array]::Reverse($resources);[array]::Reverse($decisions)}
     $x=Clone $request;$x.decisions=$decisions
     Case ('cross evidence '+$classA+'/'+$classB+'/'+$actionA+'/'+$relation+'/reverse='+$reverse) $false {Validate $x $resources}
    }
   }
  }
  foreach($reverse in @($false,$true)) {
   $a=New-RelationResource $classA 'resource-a';$b=New-RelationResource $classB 'resource-b'
   $a.proof_path=Join-Path $b.path 'proof.json'
   $resources=@($a,$b);$decisions=@([pscustomobject]@{resource_id=$a.id;action='recycle';reason='synthetic'},[pscustomobject]@{resource_id=$b.id;action='retain';reason='synthetic'})
   if($reverse){[array]::Reverse($resources);[array]::Reverse($decisions)}
   $x=Clone $request;$x.decisions=$decisions
   Case ('proof remains in retained resource '+$classA+'/'+$classB+'/reverse='+$reverse) $true {Validate $x $resources}
  }
 }
}
foreach($name in @('code_data_recovery','consumers_and_publication')) {
 foreach($relation in @('ancestor','same','descendant')) {
  foreach($reverse in @($false,$true)) {
   $a=New-RelationResource 'runtime' 'resource-a';$b=New-RelationResource 'backup' 'resource-b'
   $x=Clone $request;$x.$name.evidence_path=switch($relation){'ancestor'{Split-Path -Parent $b.path};'same'{$b.path};'descendant'{Join-Path $b.path 'receipt.json'}}
   $resources=@($a,$b);$decisions=@([pscustomobject]@{resource_id=$a.id;action='retain';reason='synthetic'},[pscustomobject]@{resource_id=$b.id;action='recycle';reason='synthetic'})
   if($reverse){[array]::Reverse($resources);[array]::Reverse($decisions)}
   $x.decisions=$decisions
   Case ('receipt protection '+$name+'/'+$relation+'/reverse='+$reverse) $false {Validate $x $resources}
  }
 }
}
foreach($variant in @('exact-ZIP','exact-directory-descriptor','ZIP-child','ZIP-parent','directory-wrong-file','runtime-self','private-self','unknown-kind','unresolved-with-cross-proof')) {
 $r=New-RelationResource 'backup' 'self-a';$x=Clone $request;$x.decisions=@([pscustomobject]@{resource_id=$r.id;action='recycle';reason='synthetic'});$expected=$false;$resources=@($r)
 switch($variant){
  'exact-ZIP'{$r.path+='-20261104T000039000Z.zip';$r.proof_kind='recovery-zip';$r.proof_path=$r.path;$expected=$true}
  'exact-directory-descriptor'{$expected=$true}
  'ZIP-child'{$r.proof_kind='recovery-zip';$r.proof_path=Join-Path $r.path 'proof.zip'}
  'ZIP-parent'{$r.proof_kind='recovery-zip';$r.proof_path=Split-Path -Parent $r.path}
  'directory-wrong-file'{$r.proof_path=Join-Path $r.path 'unknown.json'}
  'runtime-self'{$r.class='runtime';$r.proof_kind='runtime-manifest';$r.proof_path=Join-Path $r.path 'manifest.json'}
  'private-self'{$r.class='private_payload';$r.proof_kind='private-qualification';$r.proof_path=Join-Path $r.path 'qualification.json'}
  'unknown-kind'{$r.proof_kind='unknown';$r.proof_path=$r.path}
  'unresolved-with-cross-proof'{$r.classification='unresolved';$b=New-RelationResource 'backup' 'other-b';$r.proof_path=Join-Path $b.path 'evidence.json';$resources=@($r,$b);$x.decisions=@([pscustomobject]@{resource_id=$r.id;action='retain';reason='synthetic'},[pscustomobject]@{resource_id=$b.id;action='recycle';reason='synthetic'})}
 }
 Case ('self evidence contract '+$variant) $expected {Validate $x $resources}
}
foreach($reverse in @($false,$true)) {
 $a=New-RelationResource 'backup' 'zip-a';$a.path+='.zip';$a.proof_kind='recovery-zip';$a.proof_path=$a.path
 $b=New-RelationResource 'backup' 'zip-b';$b.path+='.zip';$b.proof_kind='recovery-zip';$b.proof_path=$b.path
 $resources=@($a,$b);$decisions=@([pscustomobject]@{resource_id=$a.id;action='recycle';reason='synthetic'},[pscustomobject]@{resource_id=$b.id;action='recycle';reason='synthetic'})
 if($reverse){[array]::Reverse($resources);[array]::Reverse($decisions)}
 $x=Clone $request;$x.decisions=$decisions
 Case ('independent self ZIPs shape contract reverse='+$reverse) $true {Validate $x $resources}
}

$failed=@($script:rows|Where-Object {-not $_.satisfied}).Count
$report=[ordered]@{scope='Only actual production strict JSON/initial-state/request shape and cross-binding functions; in-memory synthetic expected digests/resources. No binding proof, receipt content validation, cold/source/tool ownership, registration or publication acceptance.';pid=$PID;runtime=$PSVersionTable.PSVersion.ToString();passed=$script:rows.Count-$failed;failed=$failed;rows=@($script:rows);effects='No service/API/model/auth/task/Job/DB/disposition or installation state writes';fixture='Only this result log is written under task-owned scratch';source_sha256=(Get-FileHash -LiteralPath (Join-Path $product 'powershell/agentmemory-deferred-closeout.ps1')).Hash}
[IO.File]::WriteAllText((Join-Path $ScratchRoot 'deferred-record-result.json'),($report|ConvertTo-Json -Depth 10),[Text.UTF8Encoding]::new($false))
if($failed){exit 1};exit 0
