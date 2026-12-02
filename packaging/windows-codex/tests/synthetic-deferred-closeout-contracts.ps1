param([Parameter(Mandatory)][string]$ScratchRoot,[string]$CaseFilter = '')
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$script:fixtureJunctions=[Collections.Generic.List[object]]::new()
$script:fixtureJunctionsRemoved=0;$script:fixtureTeardownComplete=$false;$script:fixtureCasesComplete=$false
if ($env:AGENTMEMORY_INTEGRATION -ne '0' -or $env:AGENTMEMORY_CURATE -ne '0') { throw 'Synthetic live gates must be zero.' }
. (Join-Path $PSScriptRoot '..\powershell\agentmemory-deferred-closeout.ps1')
$root = Join-Path ([IO.Path]::GetFullPath($ScratchRoot)) ('deferred-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($root)
$cases = [Collections.Generic.List[object]]::new()
$started = [DateTime]::UtcNow.ToString('o')
$script:floatObservedType=$null
function Check([bool]$Value,[string]$Message) { if (-not $Value) { throw $Message } }
function Reject([scriptblock]$Action,[string]$Pattern) {
    $failure = $null
    try { & $Action | Out-Null } catch { $failure = $_.Exception.Message }
    Check ($null -ne $failure -and $failure -match $Pattern) ('Expected '+$Pattern+'; observed '+$failure)
}
function Reject-Sharing([scriptblock]$Action) {
    $rejected=$false
    try { $h=& $Action; if($h){$h.Dispose()} } catch {
        $e=$_.Exception
        while($null -ne $e) {
            if($e -is [IO.IOException] -and (($e.HResult -band 65535) -in @(32,33))){$rejected=$true;break}
            $e=$e.InnerException
        }
    }
    Check $rejected 'Expected real Windows sharing/locking conflict'
}
function Put([string]$Path,[string]$Text) {
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $Path))
    [IO.File]::WriteAllText($Path,$Text,[Text.UTF8Encoding]::new($false))
}
function Json([string]$Path,$Value) { Put $Path ($Value | ConvertTo-Json -Depth 20) }
function New-Fixture([string]$Name) {
    $fixtureInstallRoot = Join-Path $root $Name
    [void][IO.Directory]::CreateDirectory($fixtureInstallRoot)
    $nonce = 'synthetic-owner-'+[Guid]::NewGuid().ToString('N')
    $previous = [pscustomobject]@{schema_version=3;install_root=$fixtureInstallRoot;install_nonce=$nonce;owner_sid=(Get-AgentMemoryCloseoutActorSid);
        installation_status='activated';release_revision='r700';data_contract_version=5;package_relative_path='runtime/0.9.30-codex-r700/agentmemory'}
    Json (Join-Path $fixtureInstallRoot 'config/install-manifest.json') $previous
    Json (Join-Path $fixtureInstallRoot '.agentmemory-install-owner.json') ([pscustomobject]@{schema_version=1;install_nonce=$nonce;intended_root=$fixtureInstallRoot})
    Put (Join-Path $fixtureInstallRoot 'config/secret.dpapi') 'SYNTHETIC-NOT-A-DPAPI-KEY'
    Put (Join-Path $fixtureInstallRoot 'data/synthetic-state.txt') 'SYNTHETIC-NOT-USER-DATA'
    Put (Join-Path $fixtureInstallRoot 'data/startup.lock') 'synthetic startup lock'
    Put (Join-Path $fixtureInstallRoot 'scripts/synthetic-code.txt') 'synthetic code'
    $cold = Join-Path $fixtureInstallRoot 'backups/releases/20261104T000000000Z'
    [void][IO.Directory]::CreateDirectory($cold)
    New-AgentMemoryColdRecovery -InstallRoot $fixtureInstallRoot -BackupRoot $cold -PreviousManifest $previous -IncludeData
    $current = $previous | ConvertTo-Json | ConvertFrom-Json
    $current.release_revision='r701';$current.package_relative_path='runtime/0.9.30-codex-r701/agentmemory'
    $current | Add-Member -NotePropertyName upgrade_retention -NotePropertyValue ([pscustomobject]@{
        schema_version=2;recovery_directory=$cold;immediate_predecessor=[pscustomobject]@{
            release_revision='r700';data_contract_version=5;package_relative_path=$previous.package_relative_path}})
    Json (Join-Path $fixtureInstallRoot 'config/install-manifest.json') $current
    return [pscustomobject]@{root=$fixtureInstallRoot;cold=$cold;manifest=(Join-Path $fixtureInstallRoot 'config/install-manifest.json');
        descriptor=(Join-Path $cold 'recovery-set.json');ticks=(Get-Item -LiteralPath $cold).CreationTimeUtc.Ticks}
}
function Context($Fixture) { New-AgentMemoryCloseoutContext -InstallRoot $Fixture.root -ExpectedManifestSha256 (Get-FileHash -LiteralPath $Fixture.manifest -Algorithm SHA256).Hash }
function Cold($Context,$Fixture) { Read-AgentMemoryDeferredColdProof -Context $Context -Path $Fixture.cold -ExpectedRecoverySetSha256 (Get-FileHash -LiteralPath $Fixture.descriptor -Algorithm SHA256).Hash -CreationTicks $Fixture.ticks }
function Cold-Digest([string]$Path) {
    $bytes=[Text.Encoding]::UTF8.GetBytes(((Get-AgentMemoryRetentionInventory $Path)|ConvertTo-Json -Compress))
    $sha=[Security.Cryptography.SHA256]::Create()
    try{return [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-','')}finally{$sha.Dispose()}
}
function Case([string]$Name,[scriptblock]$Body) {
    if ($CaseFilter -and $Name -notin @($CaseFilter.Split(','))) { return }
    $fixture = New-Fixture $Name
    $before = Get-AgentMemoryRetentionInventory $fixture.cold
    $beforeBytes = [Text.Encoding]::UTF8.GetBytes(($before | ConvertTo-Json -Compress))
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $beforeDigest=[BitConverter]::ToString($sha.ComputeHash($beforeBytes)).Replace('-','') } finally {$sha.Dispose()}
    try {
        & $Body $fixture
        $cases.Add([ordered]@{name=$Name;status='passed';cold_before_inventory_digest=$beforeDigest;cold_after_inventory_digest=(Cold-Digest $fixture.cold)})
    } catch {
        $cases.Add([ordered]@{name=$Name;status='failed';cold_before_inventory_digest=$beforeDigest;cold_after_inventory_digest=(Cold-Digest $fixture.cold);error=$_.Exception.Message})
        throw
    }
}
function Bad-Zip($Fixture,[string]$Variant) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $inventory=Get-AgentMemoryRetentionInventory $Fixture.cold
    $zip=[IO.Compression.ZipFile]::Open(($Fixture.cold+'.zip'),[IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach($name in $inventory.Keys) {
            if($Variant -eq 'missing' -and $name -ceq 'scripts/synthetic-code.txt'){continue}
            if($name.EndsWith('/')){[void]$zip.CreateEntry($name);continue}
            if($Variant -eq 'bytes' -and $name -ceq 'scripts/synthetic-code.txt'){
                $entry=$zip.CreateEntry($name);$stream=$entry.Open();try{$b=[Text.Encoding]::UTF8.GetBytes('changed bytes');$stream.Write($b,0,$b.Length)}finally{$stream.Dispose()}
            }else{[void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,(Join-Path $Fixture.cold $name),$name)}
        }
        if($Variant -eq 'extra'){[void]$zip.CreateEntry('unclassified-extra.txt')}
        if($Variant -eq 'alias'){[void]$zip.CreateEntry('CONFIG/INSTALL-MANIFEST.JSON')}
    }finally{$zip.Dispose()}
}

function New-ArchiveRetentionFixture($Fixture,[string]$Format,[switch]$LegacySnapshot) {
    $current=Get-Content -Raw -LiteralPath $Fixture.manifest | ConvertFrom-Json
    $snapshot=$Fixture.cold
    if($LegacySnapshot){
        $previous=Get-Content -Raw -LiteralPath (Join-Path $snapshot 'config/install-manifest.json')|ConvertFrom-Json
        $previous.PSObject.Properties.Remove('schema_version');$previous.PSObject.Properties.Remove('owner_sid')
        $snapshot=Join-Path $Fixture.root 'backups/releases/20261104T000000001Z'
        [void][IO.Directory]::CreateDirectory($snapshot)
        $ownerPath=Join-Path $Fixture.root '.agentmemory-install-owner.json'
        $currentOwner=Get-Content -Raw -LiteralPath $ownerPath|ConvertFrom-Json
        $oldOwner=$currentOwner|ConvertTo-Json|ConvertFrom-Json
        $oldOwner.PSObject.Properties.Remove('schema_version')
        Json $Fixture.manifest $previous
        Json $ownerPath $oldOwner
        try{New-AgentMemoryColdRecovery -InstallRoot $Fixture.root -BackupRoot $snapshot -PreviousManifest $previous -IncludeData}
        finally{Json $Fixture.manifest $current;Json $ownerPath $currentOwner}
    }
    $previous=Read-AgentMemoryColdRecoveryDirectory -Path $snapshot -Nonce $current.install_nonce
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive=$snapshot+'.zip'
    $zip=[IO.Compression.ZipFile]::Open($archive,[IO.Compression.ZipArchiveMode]::Create)
    try{
        $inventory=Get-AgentMemoryRetentionInventory $snapshot
        foreach($name in $inventory.Keys){
            if($name.EndsWith('/')){[void]$zip.CreateEntry($name)}
            else{[void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,(Join-Path $snapshot $name),$name)}
        }
    }finally{$zip.Dispose()}
    $ret=[pscustomobject]@{immediate_predecessor=[pscustomobject]@{release_revision=$previous.release_revision;
        data_contract_version=$previous.data_contract_version;package_relative_path=$previous.package_relative_path};
        recovery_archive=$archive;recovery_sha256=(Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash}
    if($Format -eq 'schema1'){$ret|Add-Member -NotePropertyName schema_version -NotePropertyValue 1}
    $current.upgrade_retention=$ret
    Json $Fixture.manifest $current
    return [pscustomobject]@{path=$archive;manifest=$current;snapshot=$snapshot}
}
function Read-FixtureZipText($Zip,[string]$Name){
    $reader=[IO.StreamReader]::new($Zip.GetEntry($Name).Open())
    try{return $reader.ReadToEnd()}finally{$reader.Dispose()}
}
function Write-FixtureZipText($Zip,[string]$Name,[string]$Text){
    $old=$Zip.GetEntry($Name);if($old){$old.Delete()}
    $entry=$Zip.CreateEntry($Name);$stream=$null
    try{$stream=$entry.Open();$bytes=[Text.Encoding]::UTF8.GetBytes($Text);$stream.Write($bytes,0,$bytes.Length)}
    finally{if($stream){$stream.Dispose()}}
}
function Set-FixtureZipIdentity($Archive,[string]$Name,$Value){
    $zip=[IO.Compression.ZipFile]::Open($Archive,[IO.Compression.ZipArchiveMode]::Update)
    try{
        $text=$Value|ConvertTo-Json -Depth 24
        Write-FixtureZipText $zip $Name $text
        if($Name -ne 'recovery-set.json'){
            $set=Read-FixtureZipText $zip 'recovery-set.json'|ConvertFrom-Json
            $sha=[Security.Cryptography.SHA256]::Create()
            try{$set.files.PSObject.Properties[$Name].Value=[BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))).Replace('-','')}
            finally{$sha.Dispose()}
            Write-FixtureZipText $zip 'recovery-set.json' ($set|ConvertTo-Json -Depth 24)
        }
    }finally{$zip.Dispose()}
}
function Get-FixtureZipIdentity($Archive,[string]$Name){
    $zip=[IO.Compression.ZipFile]::OpenRead($Archive)
    try{return (Read-FixtureZipText $zip $Name|ConvertFrom-Json)}finally{$zip.Dispose()}
}
function Reject-ArchiveBasis($Fixture,[string]$Expected,[switch]$MissingFile){
    $context=$null;$failure=$null
    try{
        $context=Context $Fixture
        try{[void](Read-AgentMemoryArchiveRetentionBasis $context)}
        catch{$failure=$_}
    }catch{$failure=$_}
    finally{if($context){Close-AgentMemoryCloseoutContext $context}}
    Check ($null -ne $failure) 'Malformed archive basis was accepted'
    if($MissingFile){
        Check ($failure.CategoryInfo.Category.ToString() -eq 'ObjectNotFound') 'Missing archive did not fail at the file boundary'
    }else{Check ($failure.Exception.Message -match $Expected) ('Wrong basis rejection: '+$failure.Exception.Message)}
    $h=[IO.File]::Open((Join-Path $Fixture.root 'data/startup.lock'),'Open','ReadWrite','None');$h.Dispose()
    Check (Test-Path -LiteralPath $Fixture.cold -PathType Container) 'Existing original cold directory lost'
}

try {
    Case 'exclusive-lock-and-reentry' {
        param($f)
        $c=Context $f
        try{
            Reject-Sharing { [IO.File]::Open((Join-Path $f.root 'data/startup.lock'),'Open','ReadWrite','None') }
            Reject { Context $f } 'reentry'
            Reject { Get-AgentMemoryDeferredContextRecord ([pscustomobject]@{id=$c.id}) } 'Unknown'
        }finally{Close-AgentMemoryCloseoutContext $c}
        Reject { Get-AgentMemoryDeferredContextRecord $c } 'Unknown'
        $h=[IO.File]::Open((Join-Path $f.root 'data/startup.lock'),'Open','ReadWrite','None');$h.Dispose()
    }
    Case 'exception-release-and-closed-handle' {
        param($f)
        $c=Context $f
        try{(Get-AgentMemoryDeferredContextRecord $c).lock.Dispose();Reject {Get-AgentMemoryDeferredContextRecord $c} 'Closed'}
        finally{Close-AgentMemoryCloseoutContext $c}
        $c=Context $f
        try{try{throw 'synthetic exception'}catch{Check ($_.Exception.Message -eq 'synthetic exception') 'Exception hidden'}}
        finally{Close-AgentMemoryCloseoutContext $c}
        $c=Context $f;Close-AgentMemoryCloseoutContext $c
    }
    Case 'real-producer-directory-and-archive' {
        param($f)
        $c=Context $f
        try{
            $p=Cold $c $f
            $a=Prepare-AgentMemoryDeferredRecoveryArchive $c $p
            Assert-AgentMemoryDeferredArchiveProof $c $a
            Check (Test-Path -LiteralPath $f.cold -PathType Container) 'Cold source removed'
            Check (Test-Path -LiteralPath ($f.cold+'.zip') -PathType Leaf) 'Prepared ZIP absent'
            Reject {Assert-AgentMemoryDeferredArchiveProof $c ([pscustomobject]@{id=$a.id})} 'Unknown'
            Reject-Sharing {[IO.File]::Open(($f.cold+'.zip'),'Open','ReadWrite','None')}
            $a2=Prepare-AgentMemoryDeferredRecoveryArchive $c $p
            Assert-AgentMemoryDeferredArchiveProof $c $a2
        }finally{Close-AgentMemoryCloseoutContext $c}
    }
    Case 'added-source-entry-after-proof' {
        param($f)
        $c=Context $f
        try{$p=Cold $c $f;Put (Join-Path $f.cold 'unexpected.txt') 'synthetic extra';Reject {Prepare-AgentMemoryDeferredRecoveryArchive $c $p} 'changed'}
        finally{Close-AgentMemoryCloseoutContext $c}
        Check (-not(Test-Path -LiteralPath ($f.cold+'.zip'))) 'Archive created from changed source'
    }
    Case 'foreign-proof-root' {
        param($f)
        $other=New-Fixture 'foreign'
        $c=Context $f
        try{Reject {Cold $c $other} 'outside|differs'}
        finally{Close-AgentMemoryCloseoutContext $c}
    }
    Case 'manifest-drift' {
        param($f)
        $c=Context $f
        try{Put $f.manifest '{}';Reject {Get-AgentMemoryDeferredContextRecord $c} 'changed'}
        finally{Close-AgentMemoryCloseoutContext $c}
    }
    Case 'prior-partial-preserved' {
        param($f)
        Put ($f.cold+'.zip.partial') 'synthetic prior failed partial'
        $c=Context $f
        try{$p=Cold $c $f;Reject {Prepare-AgentMemoryDeferredRecoveryArchive $c $p} 'partial'}
        finally{Close-AgentMemoryCloseoutContext $c}
        Check ([IO.File]::ReadAllText($f.cold+'.zip.partial') -ceq 'synthetic prior failed partial') 'Prior partial changed'
        Check (Test-Path -LiteralPath $f.cold) 'Cold source disappeared'
    }
    foreach($variant in @('missing','extra','bytes','alias')){
        $v=$variant
        Case ('bad-zip-'+$variant) {
            param($f)
            Bad-Zip $f $v
            $before=(Get-FileHash -LiteralPath ($f.cold+'.zip') -Algorithm SHA256).Hash
            $c=Context $f
            try{$p=Cold $c $f;Reject {Prepare-AgentMemoryDeferredRecoveryArchive $c $p} 'count|size|bytes|ambiguous'}
            finally{Close-AgentMemoryCloseoutContext $c}
            Check ((Get-FileHash -LiteralPath ($f.cold+'.zip') -Algorithm SHA256).Hash -ceq $before) 'Rejected archive overwritten'
            Check (Test-Path -LiteralPath $f.cold) 'Cold source disappeared'
        }
    }
    foreach($variant in @('string-version','future-version','string-cold-snapshot')){
        $v=$variant
        Case $variant {
            param($f)
            $r=Get-Content -Raw -LiteralPath $f.descriptor | ConvertFrom-Json
            if($v -eq 'string-version'){$r.schema_version='1'}
            elseif($v -eq 'future-version'){$r.schema_version=2}
            else{$r.cold_snapshot='true'}
            Json $f.descriptor $r
            $c=Context $f
            try{Reject {Cold $c $f} 'Unsupported'}
            finally{Close-AgentMemoryCloseoutContext $c}
        }
    }
    Case 'descriptor-tamper-bound-hash' {
        param($f)
        $bound=(Get-FileHash -LiteralPath $f.descriptor -Algorithm SHA256).Hash
        Put $f.descriptor ([IO.File]::ReadAllText($f.descriptor)+' ')
        $c=Context $f
        try{Reject {Read-AgentMemoryDeferredColdProof $c $f.cold $bound $f.ticks} 'differs'}
        finally{Close-AgentMemoryCloseoutContext $c}
    }

    foreach($variant in @('foreign','missing','malformed','present-only')){
        $sidVariant=$variant
        Case ('actor-sid-'+$variant) {
            param($f)
            $m=Get-Content -Raw -LiteralPath $f.manifest|ConvertFrom-Json
            if($sidVariant -eq 'foreign'){$m.owner_sid='S-1-0-0'}
            elseif($sidVariant -eq 'missing'){$m.PSObject.Properties.Remove('owner_sid')}
            elseif($sidVariant -eq 'malformed'){$m.owner_sid=123}
            else{$m.owner_sid='S-1'}
            Json $f.manifest $m
            Reject {Context $f} 'SID|owner_sid|incomplete'
            $h=[IO.File]::Open((Join-Path $f.root 'data/startup.lock'),'Open','ReadWrite','None');$h.Dispose()
        }
    }
    foreach($variant in @('query-failure','missing-result','object-result')){
        $script:sidFaultVariant=$variant
        Case ('actor-'+$variant) {
            param($f)
            $savedSid=(Get-Command Get-AgentMemoryCloseoutActorSid).ScriptBlock
            Set-Item -Path Function:script:Get-AgentMemoryCloseoutActorSid -Value {
                if($script:sidFaultVariant -eq 'query-failure'){throw 'synthetic SID query failure'}
                if($script:sidFaultVariant -eq 'missing-result'){return $null}
                return [pscustomobject]@{sid='synthetic invalid lookup result'}
            }
            try{Reject {Context $f} 'SID'}
            finally{Set-Item -Path Function:script:Get-AgentMemoryCloseoutActorSid -Value $savedSid}
            $h=[IO.File]::Open((Join-Path $f.root 'data/startup.lock'),'Open','ReadWrite','None');$h.Dispose()
        }
    }
    foreach($specification in @(@{name='second-open';ordinal=2;cancel=$false},@{name='fourth-open';ordinal=4;cancel=$false},@{name='mid-cancel';ordinal=3;cancel=$true})){
        $script:readFailureSpec=$specification
        Case ('bounded-'+$specification.name) {
            param($f)
            $script:originalRead=(Get-Command Open-AgentMemoryDeferredReadHandle).ScriptBlock
            $script:observedReads=0
            $script:observedHandles=[Collections.Generic.List[IO.FileStream]]::new()
            $script:observedSafeHandles=[Collections.Generic.List[object]]::new()
            $script:observedReadPaths=[Collections.Generic.List[string]]::new()
            $digest=Cold-Digest $f.cold
            Set-Item -Path Function:script:Open-AgentMemoryDeferredReadHandle -Value {
                param([string]$Path)
                $script:observedReads++
                if($script:observedReads -eq $script:readFailureSpec.ordinal){
                    if($script:readFailureSpec.cancel){throw [OperationCanceledException]::new('synthetic bounded cancel')}
                    throw [IO.IOException]::new('synthetic bounded open failure')
                }
                $h=& $script:originalRead $Path
                $script:observedHandles.Add($h)
                $script:observedSafeHandles.Add($h.SafeFileHandle)
                $script:observedReadPaths.Add($Path)
                return $h
            }
            try{
                Reject {
                    New-AgentMemoryDeferredRecoveryBasis -InstallRoot $f.root -ExpectedManifestSha256 (Get-FileHash -LiteralPath $f.manifest -Algorithm SHA256).Hash -ColdDirectory $f.cold -ExpectedRecoverySetSha256 (Get-FileHash -LiteralPath $f.descriptor -Algorithm SHA256).Hash -CreationTicks $f.ticks
                } 'synthetic bounded'
            }finally{Set-Item -Path Function:script:Open-AgentMemoryDeferredReadHandle -Value $script:originalRead}
            Check ($script:observedReads -eq $script:readFailureSpec.ordinal) 'Fault was not injected at the production read boundary'
            Check ($script:observedHandles.Count -eq ($script:readFailureSpec.ordinal-1)) 'Unexpected bounded handle count'
            foreach($h in $script:observedSafeHandles){Check ($h.IsClosed) 'Opened cold handle leaked after failure'}
            foreach($h in $script:observedHandles){Check (-not $h.CanRead) 'Disposed stream remains readable'}
            foreach($path in $script:observedReadPaths){$h=[IO.File]::Open($path,'Open','ReadWrite','None');$h.Dispose()}
            $h=[IO.File]::Open((Join-Path $f.root 'data/startup.lock'),'Open','ReadWrite','None');$h.Dispose()
            Check ((Cold-Digest $f.cold) -ceq $digest) 'Cold bytes changed after bounded failure'
            Check (-not(Test-Path -LiteralPath ($f.cold+'.zip'))) 'Archive created after failed F1 basis'
        }
    }
    Case 'successful-basis-explicit-lifetime' {
        param($f)
        $basis=New-AgentMemoryDeferredRecoveryBasis -InstallRoot $f.root -ExpectedManifestSha256 (Get-FileHash -LiteralPath $f.manifest -Algorithm SHA256).Hash -ColdDirectory $f.cold -ExpectedRecoverySetSha256 (Get-FileHash -LiteralPath $f.descriptor -Algorithm SHA256).Hash -CreationTicks $f.ticks
        try{
            [void](Get-AgentMemoryDeferredProofRecord $basis.context $basis.cold 'directory')
            Reject-Sharing {[IO.File]::Open((Join-Path $f.root 'data/startup.lock'),'Open','ReadWrite','None')}
        }finally{Close-AgentMemoryCloseoutContext $basis.context}
        Reject {Get-AgentMemoryDeferredContextRecord $basis.context} 'Unknown'
        $h=[IO.File]::Open((Join-Path $f.root 'data/startup.lock'),'Open','ReadWrite','None');$h.Dispose()
    }


    foreach($cancel in @($false,$true)){
        $script:entryFailureIsCancel=$cancel
        $entryCase=if($cancel){'zip-entry-open-cancel'}else{'zip-entry-open-failure'}
        Case $entryCase {
            param($f)
            $basis=New-AgentMemoryDeferredRecoveryBasis -InstallRoot $f.root -ExpectedManifestSha256 (Get-FileHash -LiteralPath $f.manifest -Algorithm SHA256).Hash -ColdDirectory $f.cold -ExpectedRecoverySetSha256 (Get-FileHash -LiteralPath $f.descriptor -Algorithm SHA256).Hash -CreationTicks $f.ticks
            $coldRecord=Get-AgentMemoryDeferredProofRecord $basis.context $basis.cold 'directory'
            $coldHandles=@($coldRecord.handles|ForEach-Object {$_.SafeFileHandle})
            $digest=Cold-Digest $f.cold
            $savedEntry=(Get-Command Open-AgentMemoryDeferredZipEntry).ScriptBlock
            $savedRead=(Get-Command Open-AgentMemoryDeferredReadHandle).ScriptBlock
            $savedRecycle=(Get-Command Invoke-AgentMemoryRetentionRecycle).ScriptBlock
            $script:writerSourceGetter=$savedRead
            $script:writerReadHandles=[Collections.Generic.List[IO.FileStream]]::new()
            $script:writerSafeHandles=[Collections.Generic.List[object]]::new()
            $script:writerReadPaths=[Collections.Generic.List[string]]::new()
            $script:entryOpenCalls=0;$script:disposalCalls=0
            Set-Item -Path Function:script:Open-AgentMemoryDeferredReadHandle -Value {
                param([string]$Path)
                $h=& $script:writerSourceGetter $Path
                $script:writerReadHandles.Add($h);$script:writerSafeHandles.Add($h.SafeFileHandle);$script:writerReadPaths.Add($Path)
                return $h
            }
            Set-Item -Path Function:script:Open-AgentMemoryDeferredZipEntry -Value {
                param($Entry)
                $script:entryOpenCalls++
                if($script:entryFailureIsCancel){throw [OperationCanceledException]::new('synthetic entry-open cancel')}
                throw [IO.IOException]::new('synthetic entry-open failure')
            }
            Set-Item -Path Function:script:Invoke-AgentMemoryRetentionRecycle -Value {
                $script:disposalCalls++
                throw 'Disposal must not run in archive preparation'
            }
            try{
                Reject {Prepare-AgentMemoryDeferredRecoveryArchive $basis.context $basis.cold} 'synthetic entry-open'
                Check ($script:entryOpenCalls -eq 1 -and $script:writerReadHandles.Count -eq 1) 'Wrong ZIP acquisition fault boundary'
                foreach($h in $script:writerSafeHandles){Check ($h.IsClosed) 'Writer source handle leaked'}
                foreach($h in $script:writerReadHandles){Check (-not $h.CanRead) 'Writer source remains readable'}
                $partial=$f.cold+'.zip.partial'
                Check (Test-Path -LiteralPath $partial -PathType Leaf) 'Failed partial was not preserved'
                $partialHash=(Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash
                $h=[IO.File]::Open($partial,'Open','ReadWrite','None');$h.Dispose()
                foreach($path in $script:writerReadPaths){$h=[IO.File]::Open($path,'Open','Read','Read');$h.Dispose()}
                Reject {Prepare-AgentMemoryDeferredRecoveryArchive $basis.context $basis.cold} 'partial'
                Check ($script:entryOpenCalls -eq 1 -and $script:writerReadHandles.Count -eq 1) 'Failed partial was automatically retried'
                Check ((Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -ceq $partialHash) 'Failed partial bytes changed'
                Check ($script:disposalCalls -eq 0) 'Disposal was called after acquisition failure'
                Check ((Cold-Digest $f.cold) -ceq $digest) 'Original cold bytes changed'
                Check (-not(Test-Path -LiteralPath ($f.cold+'.zip'))) 'Failed archive was published'
                Reject-Sharing {[IO.File]::Open((Join-Path $f.root 'data/startup.lock'),'Open','ReadWrite','None')}
            }finally{
                Set-Item -Path Function:script:Open-AgentMemoryDeferredZipEntry -Value $savedEntry
                Set-Item -Path Function:script:Open-AgentMemoryDeferredReadHandle -Value $savedRead
                Set-Item -Path Function:script:Invoke-AgentMemoryRetentionRecycle -Value $savedRecycle
                Close-AgentMemoryCloseoutContext $basis.context
            }
            foreach($h in $coldHandles){Check ($h.IsClosed) 'Basis cold handle leaked after caller close'}
            foreach($path in $script:writerReadPaths){$h=[IO.File]::Open($path,'Open','ReadWrite','None');$h.Dispose()}
            $h=[IO.File]::Open((Join-Path $f.root 'data/startup.lock'),'Open','ReadWrite','None');$h.Dispose()
        }
    }


    foreach($format in @('legacy','schema1')){
        $archiveFormat=$format
        Case ('archive-basis-valid-'+$format) {
            param($f)
            $a=New-ArchiveRetentionFixture $f $archiveFormat
            $c=Context $f
            try{
                $proof=Read-AgentMemoryArchiveRetentionBasis $c
                Assert-AgentMemoryArchiveRetentionBasis $c $proof
                $record=Get-AgentMemoryDeferredProofRecord $c $proof 'archive-basis'
                Check ($record.retention_format -ceq $(if($archiveFormat -eq 'legacy'){'legacy-archive'}else{'archive-schema1'})) 'Wrong legacy/schema1 classification'
                Reject-Sharing {[IO.File]::Open($a.path,'Open','ReadWrite','None')}
            }finally{Close-AgentMemoryCloseoutContext $c}
            $h=[IO.File]::Open($a.path,'Open','ReadWrite','None');$h.Dispose()
        }
    }
    Case 'archive-basis-unversioned-old-snapshot' {
        param($f)
        $a=New-ArchiveRetentionFixture $f 'legacy' -LegacySnapshot
        $c=Context $f
        try{$proof=Read-AgentMemoryArchiveRetentionBasis $c;Assert-AgentMemoryArchiveRetentionBasis $c $proof}
        finally{Close-AgentMemoryCloseoutContext $c}
    }
    $archiveFaults=@('marker-string','marker-bool','marker-float','marker-null','marker-array','marker-object','marker-unknown',
        'unknown-field','mixed-directory','ret-array','prior-array','prior-contract-string',
        'missing-archive','missing-hash','missing-predecessor','relative-path','wildcard-path','outside-path','absent-file','reparse-path',
        'container-hash','zip-extra','zip-missing','zip-bytes','foreign-nonce','foreign-root','foreign-sid',
        'archived-owner-nonce','archived-owner-root','cold-flag-string','cold-flag-number','cold-flag-false','record-schema-string','record-schema-unknown',
        'record-contract-string','record-files-array','record-directory-marker','zip-reparse','archive-install-schema-string',
        'archive-install-schema-unknown','archive-contract-string','top-deferred','top-pending','current-array',
        'current-schema-string','current-schema-unknown','current-schema-missing')
    foreach($fault in $archiveFaults){
        $archiveFault=$fault
        Case ('archive-basis-reject-'+$fault) {
            param($f)
            $a=New-ArchiveRetentionFixture $f 'legacy'
            $m=$a.manifest;$ret=$m.upgrade_retention
            $expected='Unsupported|Missing|Unknown|mixed|Incomplete|malformed|differs|changed|identity|outside|reparse|Ambiguous|JSON|object|inventory|Deferred|schema'
            $refreshContainer=$false
            switch($archiveFault){
                'marker-string' {$ret|Add-Member -NotePropertyName schema_version -NotePropertyValue '1'}
                'marker-bool' {$ret|Add-Member -NotePropertyName schema_version -NotePropertyValue $true}
                'marker-float' {$ret|Add-Member -NotePropertyName schema_version -NotePropertyValue ([double]1.0)}
                'marker-null' {$ret|Add-Member -NotePropertyName schema_version -NotePropertyValue $null}
                'marker-array' {$ret|Add-Member -NotePropertyName schema_version -NotePropertyValue @(1)}
                'marker-object' {$ret|Add-Member -NotePropertyName schema_version -NotePropertyValue ([pscustomobject]@{value=1})}
                'marker-unknown' {$ret|Add-Member -NotePropertyName schema_version -NotePropertyValue 999}
                'unknown-field' {$ret|Add-Member -NotePropertyName unexpected -NotePropertyValue 'synthetic unknown'}
                'mixed-directory' {$ret|Add-Member -NotePropertyName recovery_directory -NotePropertyValue $f.cold}
                'ret-array' {$m.upgrade_retention=@($ret)}
                'prior-array' {$ret.immediate_predecessor=@($ret.immediate_predecessor)}
                'prior-contract-string' {$ret.immediate_predecessor.data_contract_version='5'}
                'missing-archive' {$ret.PSObject.Properties.Remove('recovery_archive')}
                'missing-hash' {$ret.PSObject.Properties.Remove('recovery_sha256')}
                'missing-predecessor' {$ret.PSObject.Properties.Remove('immediate_predecessor')}
                'relative-path' {$ret.recovery_archive='backups/releases/20261104T000000000Z.zip'}
                'wildcard-path' {$ret.recovery_archive=$ret.recovery_archive.Replace('.zip','*.zip')}
                'outside-path' {
                    $outside=Join-Path $f.root 'config/20261104T000000000Z.zip'
                    [IO.File]::Copy($a.path,$outside,$false);$ret.recovery_archive=$outside
                }
                'absent-file' {$ret.recovery_archive=Join-Path $f.root 'backups/releases/20261104T000000099Z.zip'}
                'reparse-path' {
                    $link=Join-Path $f.root 'backups/releases-link'
                    New-Item -ItemType Junction -Path $link -Value (Join-Path $f.root 'backups/releases') -ErrorAction Stop|Out-Null
                    $script:fixtureJunctions.Add([pscustomobject]@{path=$link;target=(Join-Path $f.root 'backups/releases')})
                    $ret.recovery_archive=Join-Path $link ([IO.Path]::GetFileName($a.path))
                }
                'container-hash' {$ret.recovery_sha256='0'*64}
                'zip-extra' {
                    $zip=[IO.Compression.ZipFile]::Open($a.path,[IO.Compression.ZipArchiveMode]::Update)
                    try{[void]$zip.CreateEntry('extra-unclassified.txt')}finally{$zip.Dispose()}
                    $refreshContainer=$true
                }
                'zip-missing' {
                    $zip=[IO.Compression.ZipFile]::Open($a.path,[IO.Compression.ZipArchiveMode]::Update)
                    try{$zip.GetEntry('scripts/synthetic-code.txt').Delete()}finally{$zip.Dispose()}
                    $refreshContainer=$true
                }
                'zip-bytes' {
                    $expected='^Recovery byte verification failed\.$'
                    $zip=[IO.Compression.ZipFile]::Open($a.path,[IO.Compression.ZipArchiveMode]::Update)
                    try{Write-FixtureZipText $zip 'scripts/synthetic-code.txt' 'synthetic changed bytes without record refresh'}finally{$zip.Dispose()}
                    $refreshContainer=$true
                }
                'foreign-nonce' {
                    $expected='^Foreign backup owner\.$'
                    $x=Get-FixtureZipIdentity $a.path 'config/install-manifest.json';$x.install_nonce='synthetic-foreign-nonce'
                    Set-FixtureZipIdentity $a.path 'config/install-manifest.json' $x;$refreshContainer=$true
                }
                'foreign-root' {
                    $x=Get-FixtureZipIdentity $a.path 'config/install-manifest.json';$x.install_root='D:\SYNTHETIC-NOT-REAL-ROOT'
                    Set-FixtureZipIdentity $a.path 'config/install-manifest.json' $x;$refreshContainer=$true
                }
                'foreign-sid' {
                    $x=Get-FixtureZipIdentity $a.path 'config/install-manifest.json';$x.owner_sid='S-1-0-0'
                    Set-FixtureZipIdentity $a.path 'config/install-manifest.json' $x;$refreshContainer=$true
                }
                'archived-owner-nonce' {
                    $x=Get-FixtureZipIdentity $a.path '.agentmemory-install-owner.json';$x.install_nonce='synthetic-foreign-nonce'
                    Set-FixtureZipIdentity $a.path '.agentmemory-install-owner.json' $x;$refreshContainer=$true
                }
                'archived-owner-root' {
                    $x=Get-FixtureZipIdentity $a.path '.agentmemory-install-owner.json';$x.intended_root='D:\SYNTHETIC-NOT-REAL-ROOT'
                    Set-FixtureZipIdentity $a.path '.agentmemory-install-owner.json' $x;$refreshContainer=$true
                }
                'cold-flag-string' {
                    $x=Get-FixtureZipIdentity $a.path 'recovery-set.json';$x.cold_snapshot='true'
                    Set-FixtureZipIdentity $a.path 'recovery-set.json' $x;$refreshContainer=$true
                }
                'cold-flag-number' {
                    $x=Get-FixtureZipIdentity $a.path 'recovery-set.json';$x.cold_snapshot=1
                    Set-FixtureZipIdentity $a.path 'recovery-set.json' $x;$refreshContainer=$true
                }
                'cold-flag-false' {
                    $x=Get-FixtureZipIdentity $a.path 'recovery-set.json';$x.cold_snapshot=$false
                    Set-FixtureZipIdentity $a.path 'recovery-set.json' $x;$refreshContainer=$true
                }
                'record-schema-string' {
                    $x=Get-FixtureZipIdentity $a.path 'recovery-set.json';$x.schema_version='1'
                    Set-FixtureZipIdentity $a.path 'recovery-set.json' $x;$refreshContainer=$true
                }
                'record-schema-unknown' {
                    $x=Get-FixtureZipIdentity $a.path 'recovery-set.json';$x.schema_version=2
                    Set-FixtureZipIdentity $a.path 'recovery-set.json' $x;$refreshContainer=$true
                }
                'record-contract-string' {
                    $x=Get-FixtureZipIdentity $a.path 'recovery-set.json';$x.data_contract_version='5'
                    Set-FixtureZipIdentity $a.path 'recovery-set.json' $x;$refreshContainer=$true
                }
                'record-files-array' {
                    $x=Get-FixtureZipIdentity $a.path 'recovery-set.json';$x.files=@()
                    Set-FixtureZipIdentity $a.path 'recovery-set.json' $x;$refreshContainer=$true
                }
                'record-directory-marker' {
                    $x=Get-FixtureZipIdentity $a.path 'recovery-set.json';$x.files.PSObject.Properties['data/'].Value='not-a-directory'
                    Set-FixtureZipIdentity $a.path 'recovery-set.json' $x;$refreshContainer=$true
                }
                'zip-reparse' {
                    $zip=[IO.Compression.ZipFile]::Open($a.path,[IO.Compression.ZipArchiveMode]::Update)
                    try{$zip.GetEntry('scripts/synthetic-code.txt').ExternalAttributes=-1610612736}finally{$zip.Dispose()}
                    $refreshContainer=$true
                }
                'archive-install-schema-string' {
                    $x=Get-FixtureZipIdentity $a.path 'config/install-manifest.json';$x.schema_version='3'
                    Set-FixtureZipIdentity $a.path 'config/install-manifest.json' $x;$refreshContainer=$true
                }
                'archive-install-schema-unknown' {
                    $x=Get-FixtureZipIdentity $a.path 'config/install-manifest.json';$x.schema_version=999
                    Set-FixtureZipIdentity $a.path 'config/install-manifest.json' $x;$refreshContainer=$true
                }
                'archive-contract-string' {
                    $x=Get-FixtureZipIdentity $a.path 'config/install-manifest.json';$x.data_contract_version='5'
                    Set-FixtureZipIdentity $a.path 'config/install-manifest.json' $x;$refreshContainer=$true
                }
                'top-deferred' {$m|Add-Member -NotePropertyName resource_closeout -NotePropertyValue ([pscustomobject]@{schema_version=1})}
                'top-pending' {$m|Add-Member -NotePropertyName pending_upgrade_recovery -NotePropertyValue ([pscustomobject]@{backup_root=$f.cold})}
                'current-array' {}
                'current-schema-string' {$m.schema_version='3'}
                'current-schema-unknown' {$m.schema_version=999}
                'current-schema-missing' {$m.PSObject.Properties.Remove('schema_version')}
            }
            if($refreshContainer){$ret.recovery_sha256=(Get-FileHash -LiteralPath $a.path -Algorithm SHA256).Hash}
            if($archiveFault -eq 'current-array'){Put $f.manifest ('['+($m|ConvertTo-Json -Depth 24)+']')}
            else{Json $f.manifest $m}
            if($archiveFault -eq 'marker-float'){
                $text=[IO.File]::ReadAllText($f.manifest)
                $pattern='("schema_version"\s*:\s*)1(?=[,\s}])'
                Check ([regex]::Matches($text,$pattern).Count -eq 1) 'Float wire fixture token was not unique'
                Put $f.manifest ([regex]::Replace($text,$pattern,[Text.RegularExpressions.MatchEvaluator]{param($match) $match.Groups[1].Value+'1.0'}))
                $round=Get-Content -Raw -LiteralPath $f.manifest|ConvertFrom-Json
                $script:floatObservedType=$round.upgrade_retention.schema_version.GetType().FullName
                Check (($round.upgrade_retention.schema_version -is [double]) -or ($round.upgrade_retention.schema_version -is [decimal])) ('Unexpected float decoder type: '+$script:floatObservedType)
            }
            Reject-ArchiveBasis $f $expected -MissingFile:($archiveFault -eq 'absent-file')
        }
    }

 $script:fixtureCasesComplete=$true
} finally {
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
    $result=[ordered]@{schema_version=1;scope='synthetic production context/cold/ZIP foundations only';
        live_gates='0';runtime_version=$PSVersionTable.PSVersion.ToString();actor_binding='real current process SID compared, not exported';pid=$PID;creation_utc=$proc.StartTime.ToUniversalTime().ToString('o');
        command_line=[Environment]::CommandLine;started=$started;completed=[DateTime]::UtcNow.ToString('o');
        float_decoder_type=$script:floatObservedType;case_filter=$CaseFilter;cases=@($cases);fixture_root=$root;fixture_removed=$false;
        fixture_junctions=@($script:fixtureJunctions);fixture_junctions_created=$script:fixtureJunctions.Count;fixture_junctions_removed=$script:fixtureJunctionsRemoved;fixture_teardown_complete=$script:fixtureTeardownComplete;cleanup='Successful test-created junctions removed; other synthetic originals and all failures retained for review';
        limitations=@('No full orchestrator/private collector/pending guard','No actual OS tasks/Job/DPAPI/service/DB/model calls','No operating or Windows4/native acceptance')}
    Put (Join-Path $ScratchRoot 'deferred-closeout-contracts-result.json') ($result|ConvertTo-Json -Depth 12)
 }
}
