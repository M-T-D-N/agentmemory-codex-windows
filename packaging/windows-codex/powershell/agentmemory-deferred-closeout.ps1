Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'agentmemory-upgrade-retention.ps1')
. (Join-Path $PSScriptRoot 'Complete-PackageCloseout.ps1')
if (-not (Get-Variable -Name AgentMemoryDeferredContexts -Scope Script -ErrorAction SilentlyContinue)) {
    $script:AgentMemoryDeferredContexts = @{}
}

function Get-AgentMemoryCloseoutActorSid {
    $identity = $null
    try {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        if ($null -eq $identity.User -or -not $identity.User.Value) { throw 'Missing process SID.' }
        return [string]$identity.User.Value
    } catch { throw 'Current process SID could not be established.' }
    finally { if ($identity) { $identity.Dispose() } }
}

function Open-AgentMemoryDeferredReadHandle {
    param([Parameter(Mandatory)][string]$Path)
    return [IO.File]::Open($Path,'Open','Read','Read')
}

function Open-AgentMemoryDeferredZipEntry {
    param([Parameter(Mandatory)]$Entry)
    if ($Entry -isnot [IO.Compression.ZipArchiveEntry]) { throw 'Expected the actual recovery ZIP entry.' }
    return $Entry.Open()
}

function Get-AgentMemoryDeferredContextRecord {
    param([Parameter(Mandatory)]$Context, [switch]$ForRelease)
    $matches = @($script:AgentMemoryDeferredContexts.Values | Where-Object {
        [object]::ReferenceEquals($_.public, $Context) -and $_.pid -eq $PID
    })
    if ($matches.Count -ne 1) { throw 'Unknown or foreign closeout context.' }
    $record = $matches[0]
    if (-not $ForRelease) {
        if ($Context.id -cne $record.id -or $record.closed -or $record.lock.SafeFileHandle.IsClosed -or
            -not $record.lock.CanRead -or -not $record.lock.CanWrite) { throw 'Closed or modified closeout context.' }
        $actorSid = Get-AgentMemoryCloseoutActorSid
        if ($actorSid -isnot [string] -or $actorSid -cne $record.actor_sid) { throw 'Current process SID changed during closeout.' }
        Assert-AgentMemoryRetentionPath $record.root
        $mp = Join-Path $record.root 'config/install-manifest.json'
        Assert-AgentMemoryRetentionPath $mp
        if ((Get-FileHash -LiteralPath $mp -Algorithm SHA256).Hash -ine $record.manifest_sha256) {
            throw 'Installation changed during closeout.'
        }
        $owner = Read-AgentMemoryCloseoutOwnerRecord (Join-Path $record.root '.agentmemory-install-owner.json')
        Assert-AgentMemorySnapshotIdentityObjects -InstallRoot $record.root -Nonce $record.nonce -Live $record.manifest -Owner $owner -SnapshotManifest $record.manifest -SnapshotOwner $owner
    }
    return $record
}

function New-AgentMemoryCloseoutContext {
    param([Parameter(Mandatory)][string]$InstallRoot,
          [Parameter(Mandatory)][string]$ExpectedManifestSha256)
    if ($InstallRoot -notmatch '^[A-Za-z]:[\\/]' -or $InstallRoot.IndexOfAny([char[]]'*?[]') -ge 0 -or
        $ExpectedManifestSha256 -notmatch '^[a-fA-F0-9]{64}$') { throw 'Literal root and exact manifest hash are required.' }
    $root = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
    if ($root -ieq [IO.Path]::GetPathRoot($root).TrimEnd('\')) { throw 'Installation cannot be a volume root.' }
    Assert-AgentMemoryRetentionPath $root
    if (@($script:AgentMemoryDeferredContexts.Values | Where-Object { $_.root -ieq $root }).Count) {
        throw 'Closeout context reentry is not allowed.'
    }
    $lock = $null
    try {
        $lockPath = Join-Path $root 'data/startup.lock'
        Assert-AgentMemoryRetentionPath $lockPath
        $lock = [IO.File]::Open($lockPath,'Open','ReadWrite','None')
        $mp = Join-Path $root 'config/install-manifest.json'
        Assert-AgentMemoryRetentionPath $mp
        if ((Get-FileHash -LiteralPath $mp -Algorithm SHA256).Hash -ine $ExpectedManifestSha256) {
            throw 'Installation changed before exclusive closeout acquisition.'
        }
        $manifest = ConvertFrom-AgentMemoryCloseoutObjectJson ([IO.File]::ReadAllText($mp))
        if (-not $manifest.PSObject.Properties['schema_version'] -or
            ($manifest.schema_version -isnot [int] -and $manifest.schema_version -isnot [long]) -or $manifest.schema_version -ne 3) {
            throw 'Unsupported current installation schema.'
        }
        $owner = Read-AgentMemoryCloseoutOwnerRecord (Join-Path $root '.agentmemory-install-owner.json')
        if ($manifest.install_nonce -isnot [string] -or -not $manifest.install_nonce -or $owner.install_nonce -cne $manifest.install_nonce -or
            $manifest.install_root -isnot [string] -or $manifest.installation_status -isnot [string] -or
            [IO.Path]::GetFullPath([string]$manifest.install_root).TrimEnd('\') -ine $root -or
            $manifest.installation_status -cne 'activated' -or -not $manifest.owner_sid) {
            throw 'Active owned installation identity is incomplete.'
        }
        Assert-AgentMemorySnapshotIdentityObjects -InstallRoot $root -Nonce $manifest.install_nonce -Live $manifest -Owner $owner -SnapshotManifest $manifest -SnapshotOwner $owner
        $actorSid = Get-AgentMemoryCloseoutActorSid
        if ($actorSid -isnot [string] -or $actorSid -notmatch '^S-1-\d+(?:-\d+)+$' -or
            $manifest.owner_sid -isnot [string] -or $manifest.owner_sid -notmatch '^S-1-\d+(?:-\d+)+$' -or
            $manifest.owner_sid -cne $actorSid) { throw 'Current process SID does not match the installation owner.' }
        $id = [Guid]::NewGuid().ToString('N')
        $public = [pscustomobject]@{ id=$id }
        $record = [pscustomobject]@{ id=$id; public=$public; pid=$PID; root=$root; nonce=[string]$manifest.install_nonce;
            manifest=$manifest; manifest_sha256=$ExpectedManifestSha256; actor_sid=$actorSid; lock=$lock; closed=$false; proofs=@{} }
        $script:AgentMemoryDeferredContexts[$id] = $record
        $lock = $null
        return $public
    } finally { if ($lock) { $lock.Dispose() } }
}

function Close-AgentMemoryCloseoutContext {
    param([Parameter(Mandatory)]$Context)
    $record = Get-AgentMemoryDeferredContextRecord $Context -ForRelease
    try {
        foreach ($proof in @($record.proofs.Values)) {
            foreach ($h in @($proof.handles)) { $h.Dispose() }
            $proof.closed = $true
        }
    } finally {
        $record.lock.Dispose()
        $record.closed = $true
        $script:AgentMemoryDeferredContexts.Remove($record.id)
    }
}

function Get-AgentMemoryDeferredStreamSha256 {
    param([Parameter(Mandatory)][IO.Stream]$Stream)
    $Stream.Position = 0
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($Stream)).Replace('-','') }
    finally { $sha.Dispose(); $Stream.Position = 0 }
}

function Read-AgentMemoryDeferredColdProof {
    param([Parameter(Mandatory)]$Context, [Parameter(Mandatory)][string]$Path,
          [Parameter(Mandatory)][string]$ExpectedRecoverySetSha256,
          [Parameter(Mandatory)][long]$CreationTicks)
    $record = Get-AgentMemoryDeferredContextRecord $Context
    if ($Path -notmatch '^[A-Za-z]:[\\/]' -or $Path.IndexOfAny([char[]]'*?[]') -ge 0 -or
        $ExpectedRecoverySetSha256 -notmatch '^[a-fA-F0-9]{64}$') { throw 'Exact cold path and descriptor hash are required.' }
    $full = [IO.Path]::GetFullPath($Path).TrimEnd('\')
    Assert-AgentMemoryRetentionPath $full
    $item = Get-Item -Force -LiteralPath $full
    if (-not $item.PSIsContainer -or $item.Parent.FullName -ine (Join-Path $record.root 'backups/releases') -or
        $item.Name -notmatch '^[0-9]{8}T[0-9]{9}Z$' -or $item.CreationTimeUtc.Ticks -ne $CreationTicks) {
        throw 'Cold directory is outside the bound installation identity.'
    }
    $handles = [Collections.Generic.List[IO.FileStream]]::new()
    $fileIdentities=[Collections.Generic.List[object]]::new();$descriptorProof=$null
    try {
        $descriptorProof=Open-AgentMemoryDeferredEvidenceFile -Context $Context -Path (Join-Path $full 'recovery-set.json') -ExpectedSha256 $ExpectedRecoverySetSha256
        $before = Get-AgentMemoryRetentionInventory $full
        $sizes = @{}
        foreach ($relative in $before.Keys) {
            if ($relative.EndsWith('/')) { continue }
            $fp = Join-Path $full $relative
            Assert-AgentMemoryRetentionPath $fp
            $h = Open-AgentMemoryDeferredReadHandle $fp
            try { $handles.Add($h) } catch { $h.Dispose(); throw }
            if ((Get-AgentMemoryDeferredStreamSha256 $h) -ine $before[$relative]) { throw 'Cold file changed before read identity was held.' }
            $observation=[pscustomobject]@{path=$fp;stream=$h;identity=[AgentMemoryDeferredFileHandles]::Id($h.SafeFileHandle);length=$h.Length}
            Assert-AgentMemoryDeferredHeldFileIdentity $observation
            $fileIdentities.Add($observation)
            $sizes[$relative] = $h.Length
        }
        $rp = Join-Path $full 'recovery-set.json'
        if ((Get-FileHash -LiteralPath $rp -Algorithm SHA256).Hash -ine $ExpectedRecoverySetSha256) {
            throw 'Cold descriptor differs from the bound real descriptor.'
        }
        $recovery = ConvertFrom-AgentMemoryCloseoutObjectJson ([IO.File]::ReadAllText($rp))
        if (($recovery.schema_version -isnot [int] -and $recovery.schema_version -isnot [long]) -or
            $recovery.schema_version -ne 1 -or $recovery.cold_snapshot -isnot [bool] -or -not $recovery.cold_snapshot) {
            throw 'Unsupported real cold descriptor format.'
        }
        $manifest = Read-AgentMemoryColdRecoveryDirectory -Path $full -Nonce $record.nonce
        [void](ConvertFrom-AgentMemoryCloseoutObjectJson ([IO.File]::ReadAllText((Join-Path $full 'config/install-manifest.json'))))
        $owner = Read-AgentMemoryCloseoutOwnerRecord (Join-Path $full '.agentmemory-install-owner.json')
        $liveOwner=Read-AgentMemoryCloseoutOwnerRecord (Join-Path $record.root '.agentmemory-install-owner.json')
        Assert-AgentMemorySnapshotIdentityObjects -InstallRoot $record.root -Nonce $record.nonce -Live $record.manifest -Owner $liveOwner -SnapshotManifest $manifest -SnapshotOwner $owner
        if($manifest.owner_sid -cne $record.manifest.owner_sid){throw 'Cold process owner differs.'}
        $after = Get-AgentMemoryRetentionInventory $full
        if (-not (Test-AgentMemoryRetentionInventory $before $after) -or
            (Get-Item -Force -LiteralPath $full).CreationTimeUtc.Ticks -ne $CreationTicks) { throw 'Cold inventory changed.' }
        [void](Get-AgentMemoryDeferredContextRecord $Context)
        $id = [Guid]::NewGuid().ToString('N')
        $public = [pscustomobject]@{ id=$id }
        $proof = [pscustomobject]@{id=$id;public=$public;kind='directory';path=$full;creation_ticks=$CreationTicks;
            descriptor_sha256=$ExpectedRecoverySetSha256;manifest=$manifest;inventory=$after;sizes=$sizes;handles=$handles;file_identities=$fileIdentities;descriptor_proof=$descriptorProof;closed=$false}
        $record.proofs[$id] = $proof
        return $public
    } catch {
        foreach ($h in $handles) { $h.Dispose() }
        if($descriptorProof){Close-AgentMemoryDeferredEvidenceFile -Context $Context -Proof $descriptorProof}
        throw
    }
}

function Get-AgentMemoryDeferredProofRecord {
    param([Parameter(Mandatory)]$Context, [Parameter(Mandatory)]$Proof,
          [Parameter(Mandatory)][ValidateSet('directory','archive','archive-basis')][string]$Kind)
    $record = Get-AgentMemoryDeferredContextRecord $Context
    $matches = @($record.proofs.Values | Where-Object { [object]::ReferenceEquals($_.public,$Proof) })
    if ($matches.Count -ne 1 -or $Proof.id -cne $matches[0].id -or
        $matches[0].closed -or $matches[0].kind -cne $Kind) { throw 'Unknown, closed or foreign recovery proof.' }
    $p = $matches[0]
    foreach ($h in $p.handles) {
        if ($h.SafeFileHandle.IsClosed -or -not $h.CanRead) { throw 'Recovery read identity was released.' }
    }
    Assert-AgentMemoryRetentionPath $p.path
    if ($Kind -eq 'directory') {
        [void](Get-AgentMemoryDeferredEvidenceRecord -Context $Context -Proof $p.descriptor_proof)
        foreach($file in $p.file_identities){Assert-AgentMemoryDeferredHeldFileIdentity $file}
        if ((Get-Item -Force -LiteralPath $p.path).CreationTimeUtc.Ticks -ne $p.creation_ticks -or
            -not (Test-AgentMemoryRetentionInventory $p.inventory (Get-AgentMemoryRetentionInventory $p.path)) -or
            (Get-FileHash -LiteralPath (Join-Path $p.path 'recovery-set.json') -Algorithm SHA256).Hash -ine $p.descriptor_sha256) {
            throw 'Cold proof changed after acquisition.'
        }
    }
    return $p
}

function Assert-AgentMemoryDeferredZipInventory {
    param([Parameter(Mandatory)][IO.Stream]$Stream, [Parameter(Mandatory)]$DirectoryProof)
    Add-Type -AssemblyName System.IO.Compression
    $Stream.Position = 0
    $zip = [IO.Compression.ZipArchive]::new($Stream,[IO.Compression.ZipArchiveMode]::Read,$true)
    try {
        $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        if ($zip.Entries.Count -ne $DirectoryProof.inventory.Count) { throw 'Recovery ZIP entry count differs.' }
        foreach ($entry in $zip.Entries) {
            $name = $entry.FullName
            if (-not $seen.Add($name) -or $name.Contains('\') -or $name.StartsWith('/') -or
                $name.Split('/') -contains '..' -or $DirectoryProof.inventory.Keys -cnotcontains $name) {
                throw 'Recovery ZIP has an unknown or ambiguous entry.'
            }
            if ($name.EndsWith('/')) {
                if ($entry.Length -ne 0 -or $DirectoryProof.inventory[$name] -cne 'directory') { throw 'Recovery ZIP directory differs.' }
            } else {
                if ($entry.Length -ne $DirectoryProof.sizes[$name]) { throw 'Recovery ZIP entry size differs.' }
                $input = $entry.Open()
                $sha = [Security.Cryptography.SHA256]::Create()
                try { $hash = [BitConverter]::ToString($sha.ComputeHash($input)).Replace('-','') }
                finally { $input.Dispose(); $sha.Dispose() }
                if ($hash -ine $DirectoryProof.inventory[$name]) { throw 'Recovery ZIP entry bytes differ.' }
            }
        }
    } finally { $zip.Dispose(); $Stream.Position = 0 }
}

function Prepare-AgentMemoryDeferredRecoveryArchive {
    param([Parameter(Mandatory)]$Context, [Parameter(Mandatory)]$ColdProof)
    $record = Get-AgentMemoryDeferredContextRecord $Context
    $cold = Get-AgentMemoryDeferredProofRecord $Context $ColdProof 'directory'
    $archive = $cold.path + '.zip'
    $partial = $archive + '.partial'
    if (Test-Path -LiteralPath $partial) { throw 'Prior partial recovery ZIP is preserved; no automatic retry.' }
    if (-not (Test-Path -LiteralPath $archive)) {
        $output = $null
        $zip = $null
        try {
            Add-Type -AssemblyName System.IO.Compression
            $output = [IO.File]::Open($partial,'CreateNew','ReadWrite','None')
            $zip = [IO.Compression.ZipArchive]::new($output,[IO.Compression.ZipArchiveMode]::Create,$true)
            foreach ($name in $cold.inventory.Keys) {
                $entry = $zip.CreateEntry($name)
                if ($name.EndsWith('/')) { continue }
                $source = $null
                $destination = $null
                try {
                    $source = Open-AgentMemoryDeferredReadHandle (Join-Path $cold.path $name)
                    $destination = Open-AgentMemoryDeferredZipEntry $entry
                    $source.CopyTo($destination)
                } finally {
                    try { if ($destination) { $destination.Dispose() } }
                    finally { if ($source) { $source.Dispose() } }
                }
            }
            $zip.Dispose(); $zip = $null
            $output.Flush($true)
            Assert-AgentMemoryDeferredZipInventory $output $cold
            [void](Get-AgentMemoryDeferredProofRecord $Context $ColdProof 'directory')
            $output.Dispose(); $output = $null
            [IO.File]::Move($partial,$archive)
        } finally {
            try { if ($zip) { $zip.Dispose() } }
            finally { if ($output) { $output.Dispose() } }
        }
    }
    Assert-AgentMemoryRetentionPath $archive
    $held = Open-AgentMemoryDeferredReadHandle $archive
    try {
        Assert-AgentMemoryDeferredZipInventory $held $cold
        $hash = Get-AgentMemoryDeferredStreamSha256 $held
        [void](Get-AgentMemoryDeferredProofRecord $Context $ColdProof 'directory')
        $id = [Guid]::NewGuid().ToString('N')
        $public = [pscustomobject]@{id=$id}
        $proof = [pscustomobject]@{id=$id;public=$public;kind='archive';path=$archive;
            sha256=$hash;cold=$ColdProof;handles=@($held);closed=$false}
        $record.proofs[$id] = $proof
        $held = $null
        return $public
    } finally { if ($held) { $held.Dispose() } }
}

function Assert-AgentMemoryDeferredArchiveProof {
    param([Parameter(Mandatory)]$Context, [Parameter(Mandatory)]$ArchiveProof)
    $archive = Get-AgentMemoryDeferredProofRecord $Context $ArchiveProof 'archive'
    $cold = Get-AgentMemoryDeferredProofRecord $Context $archive.cold 'directory'
    $stream = $archive.handles[0]
    if ((Get-AgentMemoryDeferredStreamSha256 $stream) -ine $archive.sha256 -or
        (Get-FileHash -LiteralPath $archive.path -Algorithm SHA256).Hash -ine $archive.sha256) {
        throw 'Recovery ZIP container bytes or identity changed.'
    }
    Assert-AgentMemoryDeferredZipInventory $stream $cold
    [void](Read-AgentMemoryRecoveryArchive -Path $archive.path -Nonce (Get-AgentMemoryDeferredContextRecord $Context).nonce -RequireComplete)
    [void](Get-AgentMemoryDeferredProofRecord $Context $archive.cold 'directory')
}

function New-AgentMemoryDeferredRecoveryBasis {
    param([Parameter(Mandatory)][string]$InstallRoot,
          [Parameter(Mandatory)][string]$ExpectedManifestSha256,
          [Parameter(Mandatory)][string]$ColdDirectory,
          [Parameter(Mandatory)][string]$ExpectedRecoverySetSha256,
          [Parameter(Mandatory)][long]$CreationTicks)
    $context = New-AgentMemoryCloseoutContext -InstallRoot $InstallRoot -ExpectedManifestSha256 $ExpectedManifestSha256
    try {
        $cold = Read-AgentMemoryDeferredColdProof -Context $context -Path $ColdDirectory -ExpectedRecoverySetSha256 $ExpectedRecoverySetSha256 -CreationTicks $CreationTicks
        return [pscustomobject]@{context=$context;cold=$cold}
    } catch {
        Close-AgentMemoryCloseoutContext $context
        throw
    }
}


function Read-AgentMemoryCloseoutOwnerRecord {
    param([Parameter(Mandatory)][string]$Path)
    Assert-AgentMemoryRetentionPath $Path
    $owner = ConvertFrom-AgentMemoryCloseoutObjectJson ([IO.File]::ReadAllText($Path))
    Assert-AgentMemoryCloseoutObjectKeys $owner @('install_nonce','intended_root') @('schema_version')
    if ($owner.install_nonce -isnot [string] -or [string]::IsNullOrWhiteSpace($owner.install_nonce) -or
        $owner.intended_root -isnot [string] -or $owner.intended_root -notmatch '^[A-Za-z]:[\\/]') {
        throw 'Unsupported installation owner field type or value.'
    }
    if ($owner.PSObject.Properties['schema_version'] -and
        (($owner.schema_version -isnot [int] -and $owner.schema_version -isnot [long]) -or $owner.schema_version -ne 1)) {
        throw 'Unsupported installation owner schema.'
    }
    return $owner
}

function Read-AgentMemoryArchiveRetentionBasis {
    param([Parameter(Mandatory)]$Context)
    $record = Get-AgentMemoryDeferredContextRecord $Context
    $manifest = $record.manifest
    if ($manifest.PSObject.Properties['resource_closeout'] -or $manifest.PSObject.Properties['pending_upgrade_recovery']) {
        throw 'Deferred or pending metadata cannot be read as legacy recovery.'
    }
    if (-not $manifest.PSObject.Properties['upgrade_retention']) { throw 'Archive retention metadata is missing.' }
    $retention = $manifest.upgrade_retention
    Assert-AgentMemoryCloseoutObjectKeys $retention @('immediate_predecessor','recovery_archive','recovery_sha256') @('schema_version','pinned_paths','source_preservations')
    $format = 'legacy-archive'
    if ($retention.PSObject.Properties['schema_version']) {
        if (($retention.schema_version -isnot [int] -and $retention.schema_version -isnot [long]) -or $retention.schema_version -ne 1) {
            throw 'Unsupported archive retention schema type or version.'
        }
        $format = 'archive-schema1'
    }
    foreach ($name in @('pinned_paths','source_preservations')) {
        if ($retention.PSObject.Properties[$name] -and $retention.$name -isnot [array]) { throw "Unsupported $name type." }
    }
    $prior = $retention.immediate_predecessor
    Assert-AgentMemoryCloseoutObjectKeys $prior @('release_revision','data_contract_version','package_relative_path')
    if ($prior.release_revision -isnot [string] -or [string]::IsNullOrWhiteSpace($prior.release_revision) -or
        ($prior.data_contract_version -isnot [int] -and $prior.data_contract_version -isnot [long]) -or $prior.data_contract_version -lt 1 -or
        $prior.package_relative_path -isnot [string] -or $prior.package_relative_path -notmatch '^runtime[\\/]\d+\.\d+\.\d+-codex-r\d+[\\/]agentmemory$' -or
        $retention.recovery_archive -isnot [string] -or $retention.recovery_archive -notmatch '^[A-Za-z]:[\\/]' -or
        $retention.recovery_archive.IndexOfAny([char[]]'*?[]') -ge 0 -or
        $retention.recovery_sha256 -isnot [string] -or $retention.recovery_sha256 -notmatch '^[a-fA-F0-9]{64}$') {
        throw 'Incomplete or malformed archive recovery identity.'
    }
    $path = [IO.Path]::GetFullPath($retention.recovery_archive)
    Assert-AgentMemoryRetentionPath $path
    $item = Get-Item -Force -LiteralPath $path
    if ($item.PSIsContainer -or $item.Directory.FullName -ine (Join-Path $record.root 'backups/releases') -or
        $item.Name -notmatch '^[0-9]{8}T[0-9]{9}Z\.zip$' -or $item.FullName -ine $path) {
        throw 'Archive recovery is outside the owned direct release scope.'
    }
    $held = Open-AgentMemoryDeferredReadHandle $path
    try {
        $hash = Get-AgentMemoryDeferredStreamSha256 $held
        if ($hash -ine $retention.recovery_sha256) { throw 'Archive container bytes changed.' }
        $archived = Read-AgentMemoryRecoveryArchive -Path $path -Nonce $record.nonce -RequireComplete
        if ($archived.PSObject.Properties['schema_version'] -and
            (($archived.schema_version -isnot [int] -and $archived.schema_version -isnot [long]) -or $archived.schema_version -ne 3)) {
            throw 'Unsupported archived installation schema.'
        }
        if ($archived.release_revision -isnot [string] -or $archived.package_relative_path -isnot [string] -or
            ($archived.data_contract_version -isnot [int] -and $archived.data_contract_version -isnot [long])) {
            throw 'Unsupported archived predecessor field types.'
        }
        foreach ($name in @('release_revision','data_contract_version','package_relative_path')) {
            if (-not $archived.PSObject.Properties[$name] -or $archived.$name -cne $prior.$name) { throw 'Actual archive predecessor differs.' }
        }
        if ($archived.release_revision -ceq $manifest.release_revision -or $archived.install_root -isnot [string] -or
            $archived.install_nonce -isnot [string] -or $archived.install_nonce -cne $record.nonce) {
            throw 'Archive root/nonce/predecessor differs.'
        }
        if ($archived.PSObject.Properties['owner_sid'] -and
            ($archived.owner_sid -isnot [string] -or $archived.owner_sid -cne $record.actor_sid)) {
            throw 'Archive process owner SID differs.'
        }
        Add-Type -AssemblyName System.IO.Compression
        $held.Position = 0
        $zip = [IO.Compression.ZipArchive]::new($held,[IO.Compression.ZipArchiveMode]::Read,$true)
        try {
            function Read-BasisZipObject([string]$Name) {
                $entry = $zip.GetEntry($Name)
                if ($null -eq $entry -or $entry.Length -gt 16MB) { throw 'Missing or oversized archive identity metadata.' }
                $reader = [IO.StreamReader]::new($entry.Open())
                try { return (ConvertFrom-AgentMemoryCloseoutObjectJson $reader.ReadToEnd()) } finally { $reader.Dispose() }
            }
            [void](Read-BasisZipObject 'config/install-manifest.json')
            $set = Read-BasisZipObject 'recovery-set.json'
            if (($set.schema_version -isnot [int] -and $set.schema_version -isnot [long]) -or $set.schema_version -ne 1 -or
                $set.cold_snapshot -isnot [bool] -or -not $set.cold_snapshot) {
                throw 'Unsupported complete recovery flags or version.'
            }
            Assert-AgentMemoryCloseoutObjectKeys $set @('schema_version','install_nonce','release_revision','data_contract_version','package_relative_path','cold_snapshot','files')
            if ($set.install_nonce -isnot [string] -or $set.install_nonce -cne $record.nonce -or
                $set.release_revision -isnot [string] -or $set.release_revision -cne $archived.release_revision -or
                $set.package_relative_path -isnot [string] -or $set.package_relative_path -cne $archived.package_relative_path -or
                ($set.data_contract_version -isnot [int] -and $set.data_contract_version -isnot [long]) -or
                $set.data_contract_version -ne $archived.data_contract_version) {
                throw 'Unsupported recovery record identity types or values.'
            }
            if ($null -eq $set.files -or $set.files.GetType().FullName -cne 'System.Management.Automation.PSCustomObject' -or
                $zip.Entries.Count -ne (@($set.files.PSObject.Properties).Count + 1) -or
                $set.files.PSObject.Properties['recovery-set.json']) { throw 'Recovery inventory or ZIP entry count differs.' }
            foreach ($property in $set.files.PSObject.Properties) {
                if ($property.Value -isnot [string] -or
                    ($property.Name.EndsWith('/') -and $property.Value -cne 'directory') -or
                    (-not $property.Name.EndsWith('/') -and $property.Value -notmatch '^[A-Fa-f0-9]{64}$')) {
                    throw 'Unsupported recovery inventory field type or value.'
                }
            }
            $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
            foreach ($entry in $zip.Entries) {
                $mode = ($entry.ExternalAttributes -shr 16) -band 61440
                if (-not $seen.Add($entry.FullName) -or $mode -notin @(0,16384,32768) -or
                    ($entry.ExternalAttributes -band 1024)) { throw 'Ambiguous or reparse archive entry.' }
                if ($entry.FullName -cne 'recovery-set.json' -and @($set.files.PSObject.Properties.Name) -cnotcontains $entry.FullName) {
                    throw 'Unclassified extra ZIP entry.'
                }
            }
            $owner = Read-BasisZipObject '.agentmemory-install-owner.json'
            Assert-AgentMemoryCloseoutObjectKeys $owner @('install_nonce','intended_root') @('schema_version')
            if ($owner.PSObject.Properties['schema_version'] -and
                (($owner.schema_version -isnot [int] -and $owner.schema_version -isnot [long]) -or $owner.schema_version -ne 1)) {
                throw 'Unsupported archived owner format.'
            }
            $liveOwner=Read-AgentMemoryCloseoutOwnerRecord (Join-Path $record.root '.agentmemory-install-owner.json')
            try {Assert-AgentMemorySnapshotIdentityObjects -InstallRoot $record.root -Nonce $record.nonce -Live $record.manifest -Owner $liveOwner -SnapshotManifest $archived -SnapshotOwner $owner}
            catch {throw ('Archive root/nonce ownership identity differs: '+$_.Exception.Message)}
        } finally { $zip.Dispose(); $held.Position = 0 }
        [void](Get-AgentMemoryDeferredContextRecord $Context)
        if ((Get-AgentMemoryDeferredStreamSha256 $held) -ine $hash -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ine $hash) {
            throw 'Archive identity changed during complete verification.'
        }
        $id = [Guid]::NewGuid().ToString('N')
        $public = [pscustomobject]@{id=$id}
        $proof = [pscustomobject]@{id=$id;public=$public;kind='archive-basis';path=$path;sha256=$hash;
            retention_format=$format;manifest=$archived;handles=@($held);closed=$false}
        $record.proofs[$id] = $proof
        $held = $null
        return $public
    } finally { if ($held) { $held.Dispose() } }
}

function Assert-AgentMemoryArchiveRetentionBasis {
    param([Parameter(Mandatory)]$Context,[Parameter(Mandatory)]$Basis)
    $proof = Get-AgentMemoryDeferredProofRecord $Context $Basis 'archive-basis'
    if ((Get-AgentMemoryDeferredStreamSha256 $proof.handles[0]) -ine $proof.sha256 -or
        (Get-FileHash -LiteralPath $proof.path -Algorithm SHA256).Hash -ine $proof.sha256) {
        throw 'Archive basis bytes changed or identity is unavailable.'
    }
    [void](Read-AgentMemoryRecoveryArchive -Path $proof.path -Nonce (Get-AgentMemoryDeferredContextRecord $Context).nonce -RequireComplete)
}

function Get-AgentMemoryDeferredCollectorBasis {
    param([Parameter(Mandatory)]$Context,[Parameter(Mandatory)]$Basis)
    $record = Get-AgentMemoryDeferredContextRecord $Context
    $proofs = @($record.proofs.Values | Where-Object { [object]::ReferenceEquals($_.public,$Basis) })
    if ($proofs.Count -ne 1) { throw 'Collector recovery basis is foreign.' }
    $proof = $proofs[0]
    if ($proof.kind -ceq 'archive-basis') {
        Assert-AgentMemoryArchiveRetentionBasis -Context $Context -Basis $Basis
        return [pscustomobject]@{predecessor=$proof.manifest;paths=@($proof.path)}
    }
    $proof = Get-AgentMemoryDeferredProofRecord -Context $Context -Proof $Basis -Kind 'directory'
    $retention = $record.manifest.upgrade_retention
    Assert-AgentMemoryCloseoutObjectKeys $retention @('schema_version','immediate_predecessor','recovery_directory') @('pinned_paths','source_preservations')
    if (($retention.schema_version -isnot [int] -and $retention.schema_version -isnot [long]) -or $retention.schema_version -ne 2 -or
        $retention.recovery_directory -isnot [string] -or $retention.recovery_directory -cne $proof.path -or
        $record.manifest.PSObject.Properties['pending_upgrade_recovery']) { throw 'Deferred collector recovery identity differs.' }
    $prior = $retention.immediate_predecessor
    Assert-AgentMemoryCloseoutObjectKeys $prior @('release_revision','data_contract_version','package_relative_path')
    foreach ($key in @('release_revision','data_contract_version','package_relative_path')) {
        if ($prior.$key.GetType() -ne $proof.manifest.$key.GetType() -or $prior.$key -cne $proof.manifest.$key) { throw 'Collector predecessor differs from the complete cold proof.' }
    }
    if ($prior.release_revision -ceq $record.manifest.release_revision) { throw 'Collector requires the actual distinct predecessor.' }
    foreach ($key in @('pinned_paths','source_preservations')) {
        if ($retention.PSObject.Properties[$key] -and $retention.$key -isnot [array]) { throw 'Collector protection list type differs.' }
    }
    return [pscustomobject]@{predecessor=$proof.manifest;paths=@($proof.path)}
}

function Assert-AgentMemoryDeferredPrivatePayloadBytes {
    param([Parameter(Mandatory)][string]$Payload,[Parameter(Mandatory)]$Manifest)
    foreach ($file in $Manifest.immutable_files) {
        if ($file.sha256 -isnot [string] -or $file.sha256 -notmatch '^[a-fA-F0-9]{64}$' -or
            (Get-FileHash -LiteralPath (Join-Path $Payload $file.path) -Algorithm SHA256).Hash -ine $file.sha256) {
            throw 'Private payload bytes changed.'
        }
    }
}

function Assert-AgentMemoryRecordedUncertainStageAbsent {
    param([Parameter(Mandatory)][string]$Path,[Parameter(Mandatory)][string]$TaskBoundary)
    if ($Path -notmatch '^[A-Za-z]:[\\/]' -or $Path.Substring(2).Contains(':') -or
        $Path.IndexOfAny([char[]]'*?[]') -ge 0 -or [IO.Path]::GetFullPath($Path) -ine $Path -or
        -not (Test-AgentMemoryPackageWithin $Path $TaskBoundary)) { throw 'Recorded prior stage escapes its task boundary.' }
    Assert-AgentMemoryRetentionPath $TaskBoundary
    if (Test-Path -LiteralPath $Path -ErrorAction Stop) { throw 'Recorded prior uncertain stage remains or reappeared.' }
    $parent=[IO.Path]::GetDirectoryName($Path)
    while (-not (Test-Path -LiteralPath $parent -ErrorAction Stop)) { $parent=[IO.Path]::GetDirectoryName($parent) }
    Assert-AgentMemoryRetentionPath $parent
}

function Assert-AgentMemoryRecordedPrivateCompletion {
    param([Parameter(Mandatory)]$Entry,[Parameter(Mandatory)]$Candidate,[Parameter(Mandatory)][string]$Payload)
    if ($Entry.disposition -isnot [string] -or $Entry.disposition -cne 'disposed' -or (Test-Path -LiteralPath $Payload -ErrorAction Stop)) {
        throw 'Private completion history requires a disposed entry and absent original payload.'
    }
    $records=@($Candidate.qualification.PSObject.Properties | Where-Object Name -Like 'package_closeout_*')
    $completed=@($records | Where-Object { $_.Value.status -ceq 'recycled' })
    if ($completed.Count -ne 1) { throw 'Private completion record is missing or nonunique.' }
    function Assert-RecordedIdentity($Property,[string]$Status) {
        $value=$Property.Value
        Assert-AgentMemoryCloseoutObjectKeys $value @('operation_id','at','package','payload','source_commit','manifest_sha256','files','logical_bytes','status','attempt')
        if ($value.status -isnot [string] -or $value.status -cne $Status -or $value.operation_id -isnot [string] -or $value.operation_id -cnotmatch '^[a-f0-9]{32}$' -or
            $Property.Name -cne ('package_closeout_'+$value.operation_id) -or $value.package -isnot [string] -or
            $value.package -ine $Entry.release_root -or $value.payload -isnot [string] -or $value.payload -ine $Payload -or
            $value.source_commit -isnot [string] -or $value.source_commit -cne $Entry.source_commit -or
            $value.manifest_sha256 -isnot [string] -or $value.manifest_sha256 -ine $Entry.manifest_sha256 -or
            ($value.files -isnot [int] -and $value.files -isnot [long]) -or $value.files -le 0 -or
            ($value.logical_bytes -isnot [int] -and $value.logical_bytes -isnot [long]) -or $value.logical_bytes -lt 0 -or
            $value.at -isnot [string] -or
            $value.at -cnotmatch '\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,7})?(?:Z|[+-][0-9]{2}:[0-9]{2})\z') { throw 'Private record does not match its operation, source, manifest or target.' }
        $at=[DateTimeOffset]::MinValue
        if (-not [DateTimeOffset]::TryParse($value.at,[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::None,[ref]$at)) { throw 'Private record time is invalid.' }
        return $at
    }
    $done=$completed[0].Value
    $completedAt=Assert-RecordedIdentity $completed[0] recycled
    function Assert-RecordedAttempt($Attempt) {
        Assert-AgentMemoryCloseoutObjectKeys $Attempt @('original','stage','recycle_path','receipt_path','status','restored')
        if ($Attempt.original -isnot [string] -or $Attempt.original -ine $Payload -or $Attempt.status -isnot [string] -or $Attempt.status -cne 'recycled' -or
            $Attempt.restored -isnot [bool] -or $Attempt.restored -or
            ($null -ne $Attempt.stage -and $Attempt.stage -isnot [string])) { throw 'Private completion attempt is not a completed disposition.' }
        $pathNames=@('recycle_path','receipt_path')
        if ($null -ne $Attempt.stage) { $pathNames+=@('stage') }
        foreach ($name in $pathNames) {
            $path=$Attempt.$name
            if ($path -isnot [string] -or $path -notmatch '^[A-Za-z]:[\\/]' -or $path.Substring(2).Contains(':') -or
                $path.IndexOfAny([char[]]'*?[]') -ge 0 -or [IO.Path]::GetFullPath($path) -ine $path) {
                throw 'Private completion receipt path is invalid.'
            }
        }
        $leaf=[IO.Path]::GetFileName($Attempt.recycle_path)
        if (-not $leaf.StartsWith('$R',[StringComparison]::Ordinal) -or $leaf.Length -le 2 -or
            $Attempt.receipt_path -ine (Join-Path ([IO.Path]::GetDirectoryName($Attempt.recycle_path)) ('$I'+$leaf.Substring(2))) -or
            [IO.Path]::GetPathRoot($Attempt.recycle_path) -ine [IO.Path]::GetPathRoot($Payload)) {
            throw 'Private completion receipt and recycle target differ.'
        }
    }
    function Assert-SameRecordedAttempt($Other) {
        Assert-RecordedAttempt $Other
        foreach ($name in @('original','stage','recycle_path','receipt_path','status','restored')) {
            if ($Other.$name -ine $done.attempt.$name) { throw 'Private completion receipt history differs.' }
        }
    }
    Assert-RecordedAttempt $done.attempt
    $last=$Entry.last_closeout
    if ($null -eq $last -or $last.status -isnot [string]) { throw 'Private completion has no installation history binding.' }
    if ($last.status -ceq 'recycled') {
        $installedAt=Assert-RecordedIdentity ([pscustomobject]@{Name=$completed[0].Name;Value=$last}) recycled
        if ($installedAt -ne $completedAt) { throw 'Private completion installation time differs.' }
        foreach ($name in @('operation_id','package','payload','source_commit','manifest_sha256','files','logical_bytes')) {
            if ($null -eq $last.$name -or $last.$name.GetType() -ne $done.$name.GetType() -or
                $last.$name -ine $done.$name) { throw 'Private completion installation record differs.' }
        }
        Assert-SameRecordedAttempt $last.attempt
    } elseif ($last.status -ceq 'disposed' -and $last.execute -is [bool] -and $last.execute -and
        $last.reviewed -is [array] -and $last.retained -is [array] -and
        $last.unresolved -is [array] -and $last.attempted -is [array] -and $last.recycled -is [array] -and
        @($last.unresolved).Count -eq 0 -and @($last.attempted).Count -eq 1 -and @($last.recycled).Count -eq 1) {
        Assert-AgentMemoryCloseoutObjectKeys $last @('status','execute','reviewed','attempted','recycled','retained','unresolved')
        Assert-SameRecordedAttempt $last.attempted[0]
        $item=$last.recycled[0]
        Assert-AgentMemoryCloseoutObjectKeys $item @('original','stage','recycle_path','receipt_path','files','logical_bytes','verified')
        if ($item.original -isnot [string] -or $item.recycle_path -isnot [string] -or $item.receipt_path -isnot [string] -or
            ($null -ne $item.stage -and $item.stage -isnot [string]) -or
            ($item.files -isnot [int] -and $item.files -isnot [long]) -or $item.files -le 0 -or
            ($item.logical_bytes -isnot [int] -and $item.logical_bytes -isnot [long]) -or $item.logical_bytes -lt 0) {
            throw 'Private completion aggregate receipt has invalid field types.'
        }
        foreach ($name in @('original','stage','recycle_path','receipt_path')) {
            if ($item.$name -ine $done.attempt.$name) { throw 'Private completion aggregate receipt differs.' }
        }
        if ($item.verified -isnot [bool] -or -not $item.verified -or $item.files -ne $done.files -or
            $item.logical_bytes -ne $done.logical_bytes) { throw 'Private completion aggregate is incomplete.' }
    } else { throw 'Private completion installation history is incomplete or ambiguous.' }
    $priorStages=@()
    $taskBoundary=Resolve-AgentMemoryPackageCloseoutBoundary -Path $Candidate.entry.scratch_directory -Kind private -Policy (Get-AgentMemoryPackageCloseoutBoundaryPolicy)
    if (-not $taskBoundary) { throw 'Recorded history task boundary is unavailable.' }
    foreach ($property in $records | Where-Object Name -CNE $completed[0].Name) {
        $priorAt=Assert-RecordedIdentity $property uncertain
        $prior=$property.Value;$attempt=$prior.attempt
        Assert-AgentMemoryCloseoutObjectKeys $attempt @('original','stage','recycle_path','receipt_path','status','restored','error')
        if ($priorAt -ge $completedAt -or $prior.files -ne $done.files -or $prior.logical_bytes -ne $done.logical_bytes -or
            $attempt.original -isnot [string] -or $attempt.original -ine $Payload -or $attempt.status -isnot [string] -or $attempt.status -cne 'uncertain' -or
            $attempt.stage -isnot [string] -or $null -ne $attempt.recycle_path -or $null -ne $attempt.receipt_path -or
            $attempt.restored -isnot [bool] -or $attempt.restored -or $attempt.error -isnot [string] -or
            [string]::IsNullOrWhiteSpace($attempt.error)) { throw 'Prior uncertain attempt is not bound before the completed disposition.' }
        Assert-AgentMemoryRecordedUncertainStageAbsent -Path $attempt.stage -TaskBoundary $taskBoundary
        $priorStages+=@($attempt.stage)
    }
    # These are source-bound local completion records, not a revalidation of recycle-bin contents.
    return [pscustomobject]@{historical_uncertain_attempts=$priorStages.Count;prior_stages=$priorStages;task_boundary=$taskBoundary}
}

function Get-AgentMemoryDeferredPrivatePlan {
    param([Parameter(Mandatory)]$Context,[Parameter(Mandatory)]$Basis)
    $record = Get-AgentMemoryDeferredContextRecord $Context
    $recovery = Get-AgentMemoryDeferredCollectorBasis -Context $Context -Basis $Basis
    $result = [ordered]@{status='incomplete';candidates=@();retained=@();unresolved=@();reviewed=@();proofs=@();recorded_completed=@();historical_uncertain_attempts=0}
    if (-not $record.manifest.PSObject.Properties['private_package_retention']) {
        $result.status='planned'
        return [pscustomobject]$result
    }
    $history=$record.manifest.private_package_retention
    Assert-AgentMemoryCloseoutObjectKeys $history @('schema_version','policy','packages')
    if (($history.schema_version -isnot [int] -and $history.schema_version -isnot [long]) -or $history.schema_version -ne 1 -or
        $history.policy -cne 'private-install-candidate-rolling-v1' -or $history.packages -isnot [array]) {
        throw 'Unsupported private source history.'
    }
    $seen=@{}
    foreach ($entry in $history.packages) {
        $path=''
        try {
            Assert-AgentMemoryCloseoutObjectKeys $entry @('release_root','scratch_directory','release_revision','source_commit','manifest_sha256','pinned','accepted_at_utc','disposition','last_closeout')
            $path=Resolve-AgentMemoryPrivatePath ([string]$entry.release_root)
            if ($seen.ContainsKey($path)) { throw 'Duplicate private source history.' }
            foreach ($prior in $seen.Keys) {
                if (Test-AgentMemoryPackageOverlap $path $prior) { throw 'Overlapping private source history.' }
            }
            $seen[$path]=$true
            $candidate=Read-AgentMemoryPrivateCandidate $path
            foreach ($key in @('release_root','scratch_directory','release_revision','source_commit','manifest_sha256')) {
                if ($entry.$key -isnot [string] -or $entry.$key -ine $candidate.entry.$key) { throw 'Stored private candidate identity changed.' }
            }
            if ($entry.pinned -isnot [bool] -or $entry.disposition -notin @('accepted','pending','incomplete','disposed')) { throw 'Unknown private candidate state is protected.' }
            $result.proofs+=@([pscustomobject]@{path=$path;manifest_sha256=$candidate.entry.manifest_sha256;
                qualification_path=$candidate.qualification_path;qualification_sha256=$candidate.qualification_sha256})
            if ($entry.pinned -or $candidate.entry.pinned -or
                $entry.release_revision -in @($record.manifest.release_revision,$recovery.predecessor.release_revision)) {
                $result.retained+=@($path)
                continue
            }
            $payload=Join-Path $path 'payload'
            if ($entry.disposition -ceq 'disposed') {
                $completion=Assert-AgentMemoryRecordedPrivateCompletion -Entry $entry -Candidate $candidate -Payload $payload
                $result.proofs[-1] | Add-Member -NotePropertyName recorded_completed -NotePropertyValue $true
                $result.proofs[-1] | Add-Member -NotePropertyName prior_uncertain_stages -NotePropertyValue $completion.prior_stages
                $result.proofs[-1] | Add-Member -NotePropertyName prior_uncertain_boundary -NotePropertyValue $completion.task_boundary
                $result.recorded_completed+=@($path)
                $result.historical_uncertain_attempts+=$completion.historical_uncertain_attempts
                continue
            }
            $outcomes=@($candidate.qualification.PSObject.Properties | Where-Object Name -Like 'package_closeout_*' | ForEach-Object Value |
                Where-Object {$_.package -ieq $path -and $_.manifest_sha256 -ieq $entry.manifest_sha256 -and $_.source_commit -ceq $entry.source_commit})
            # A disposed/partial history needs the later receipt reconciler, never an automatic retry.
            if (-not(Test-Path -LiteralPath $payload) -or $entry.disposition -cne 'accepted' -or $outcomes.Count) {
                throw 'Private payload requires receipt reconciliation; read-only collector will not retry.'
            }
            $details=[ordered]@{reviewed=@()}
            $plan=Get-AgentMemoryPackageCloseoutPlan -ScratchDirectory $entry.scratch_directory -InstallRoot $record.root -RetirePackageRoots @($path) -Context $Context -RecoveryBasis $Basis -Result $details
            foreach ($reviewed in $plan.entries) {
                # The existing payload topology/size proof remains; deferred collection additionally binds file bytes.
                Assert-AgentMemoryDeferredPrivatePayloadBytes -Payload $reviewed.payload -Manifest $reviewed.manifest
                $result.candidates+=@($reviewed.payload)
                $result.reviewed+=@($details.reviewed)
            }
        } catch { $result.unresolved+=@([pscustomobject]@{path=$path;reason=$_.Exception.Message}) }
    }
    foreach ($proof in $result.proofs) {
        try {
            $observed=Read-AgentMemoryPrivateCandidate $proof.path
            if ($observed.qualification_sha256 -ine $proof.qualification_sha256 -or
                (Get-FileHash -LiteralPath $proof.qualification_path -Algorithm SHA256).Hash -ine $proof.qualification_sha256) {
                throw 'Private source proof changed during collection.'
            }
        } catch { $result.unresolved+=@([pscustomobject]@{path=$proof.path;reason=$_.Exception.Message}) }
    }
    $result.status=if($result.unresolved.Count){'incomplete'}else{'planned'}
    [void](Get-AgentMemoryDeferredContextRecord $Context)
    return [pscustomobject]$result
}

function Get-AgentMemoryRetentionPlanObservations {
    param([Parameter(Mandatory)]$Plan)
    $sources=@($Plan.source_preservations | ForEach-Object {
        [ordered]@{path=$_.path.ToLowerInvariant();descriptor_sha256=$_.descriptor_sha256.ToLowerInvariant();file_count=$_.file_count;size_bytes=$_.size_bytes}
    } | Sort-Object { $_.path })
    return ([ordered]@{
        candidates=@($Plan.candidates | ForEach-Object { $_.ToLowerInvariant() } | Sort-Object)
        protected=@($Plan.protected | ForEach-Object { $_.ToLowerInvariant() } | Sort-Object)
        retained=@($Plan.retained | ForEach-Object { $_.ToLowerInvariant() } | Sort-Object)
        source_preservations=$sources
        runtime_evidence=@($Plan.runtime_evidence | ForEach-Object {
            $runtime=$_
            [ordered]@{path=$runtime.path.ToLowerInvariant();release_revision=$runtime.manifest.release_revision;package_relative_path=$runtime.manifest.package_relative_path.Replace('\','/');
                source_hashes=@($runtime.manifest.source_hashes.PSObject.Properties | Sort-Object Name | ForEach-Object {[ordered]@{path=$_.Name.Replace('\','/');sha256=([string]$_.Value).ToLowerInvariant()}});
                inventory=@($runtime.inventory.Keys | Sort-Object | ForEach-Object -Begin {$values=$runtime.inventory} -Process {[ordered]@{path=$_;value=$values[$_]}})}
        } | Sort-Object {$_.path})
    } | ConvertTo-Json -Depth 8 -Compress)
}

function Assert-AgentMemoryDeferredPrivateObservation {
    param([Parameter(Mandatory)]$Context,[Parameter(Mandatory)]$Proof,[bool]$Candidate)
    [void](Get-AgentMemoryDeferredContextRecord $Context)
    $current=Read-AgentMemoryPrivateCandidate $Proof.path
    if ($current.entry.manifest_sha256 -ine $Proof.manifest_sha256 -or $current.qualification_sha256 -ine $Proof.qualification_sha256 -or
        (Get-FileHash -LiteralPath $Proof.qualification_path -Algorithm SHA256).Hash -ine $Proof.qualification_sha256) {
        throw 'Private source identity changed before final observation.'
    }
    if ($Proof.PSObject.Properties['recorded_completed'] -and $Proof.recorded_completed -and
        (Test-Path -LiteralPath (Join-Path $Proof.path 'payload') -ErrorAction Stop)) {
        throw 'Recorded completed private payload reappeared during observation.'
    }
    if ($Proof.PSObject.Properties['prior_uncertain_stages']) {
        foreach ($stage in $Proof.prior_uncertain_stages) {
            Assert-AgentMemoryRecordedUncertainStageAbsent -Path $stage -TaskBoundary $Proof.prior_uncertain_boundary
        }
    }
    if ($Candidate) {
        $payload=Join-Path $Proof.path 'payload'
        $manifest=Read-AgentMemoryPackageJson (Join-Path $Proof.path 'release-manifest.json')
        [void](Get-AgentMemoryPackagePayloadProof $payload $manifest)
        Assert-AgentMemoryDeferredPrivatePayloadBytes -Payload $payload -Manifest $manifest
        # Metadata is checked again after byte reads; this remains sequential, not an atomic snapshot.
        [void](Read-AgentMemoryPrivateCandidate $Proof.path)
        if ((Get-FileHash -LiteralPath $Proof.qualification_path -Algorithm SHA256).Hash -ine $Proof.qualification_sha256 -or
            (Get-FileHash -LiteralPath (Join-Path $Proof.path 'release-manifest.json') -Algorithm SHA256).Hash -ine $Proof.manifest_sha256) {
            throw 'Private source changed during final byte observation.'
        }
    }
}

function Get-AgentMemoryDeferredResourcePlan {
    param([Parameter(Mandatory)]$Context,[Parameter(Mandatory)]$RecoveryBasis)
    $result=[ordered]@{status='incomplete';backup=$null;runtime=$null;private_payload=$null;unresolved=@();candidates=@();protected=@()}
    try {
        $record=Get-AgentMemoryDeferredContextRecord $Context
        $basis=Get-AgentMemoryDeferredCollectorBasis -Context $Context -Basis $RecoveryBasis
        try {
            $plan=Get-AgentMemoryRetentionPlan -InstallRoot $record.root -Live $record.manifest -Predecessor $basis.predecessor -RecoveryPaths $basis.paths
            $runtimeRoot=Join-Path $record.root 'runtime'
            $result.backup=[pscustomobject]@{status=$plan.status;candidates=@($plan.candidates | Where-Object {-not (Test-AgentMemoryPackageWithin $_ $runtimeRoot)});retained=@($plan.retained);source_preservations=@($plan.source_preservations)}
            $result.runtime=[pscustomobject]@{status=$plan.status;candidates=@($plan.candidates | Where-Object {Test-AgentMemoryPackageWithin $_ $runtimeRoot})}
            $result.unresolved+=@($plan.unresolved)
            $result.candidates+=@($plan.candidates);$result.protected+=@($plan.protected)
        } catch { $result.unresolved+=@([pscustomobject]@{class='backup-runtime';reason=$_.Exception.Message}) }
        try {
            $private=Get-AgentMemoryDeferredPrivatePlan -Context $Context -Basis $RecoveryBasis
            $result.private_payload=$private
            $result.unresolved+=@($private.unresolved)
            $result.candidates+=@($private.candidates);$result.protected+=@($private.retained)
        } catch { $result.unresolved+=@([pscustomobject]@{class='private_payload';reason=$_.Exception.Message}) }
        # Re-run the actual consumer probes after all three classes have been collected.
        if (-not $result.unresolved.Count) {
            $internalCandidates=@($result.backup.candidates)+@($result.runtime.candidates)
            $result.unresolved+=@(Get-AgentMemoryRetentionConsumerIssues -InstallRoot $record.root -Retention $record.manifest.upgrade_retention -AllCandidates $internalCandidates -RuntimeEvidence $plan.runtime_evidence)
            foreach ($entry in $result.private_payload.proofs) {
                if ($result.private_payload.candidates -icontains (Join-Path $entry.path 'payload')) {
                    Assert-AgentMemoryPackageConsumers -Package $entry.path -Installation $record.root
                }
                [void](Read-AgentMemoryPrivateCandidate $entry.path)
                if ((Get-FileHash -LiteralPath $entry.qualification_path -Algorithm SHA256).Hash -ine $entry.qualification_sha256) { throw 'Private source changed before plan return.' }
            }
        }
        # No process/task consumer query runs after this final inventory/byte phase.
        if (-not $result.unresolved.Count) {
            $last=Get-AgentMemoryRetentionInventoryPlan -InstallRoot $record.root -Live $record.manifest -Predecessor $basis.predecessor -RecoveryPaths $basis.paths
            $result.unresolved+=@($last.unresolved)
            if ((Get-AgentMemoryRetentionPlanObservations $plan) -cne (Get-AgentMemoryRetentionPlanObservations $last)) {
                $result.unresolved+=@([pscustomobject]@{class='backup-runtime';reason='Candidate set or protected classification changed during collection.'})
            }
            foreach ($entry in $result.private_payload.proofs) {
                $candidate=$result.private_payload.candidates -icontains (Join-Path $entry.path 'payload')
                Assert-AgentMemoryDeferredPrivateObservation -Context $Context -Proof $entry -Candidate $candidate
            }
        }
        [void](Get-AgentMemoryDeferredCollectorBasis -Context $Context -Basis $RecoveryBasis)
        [void](Get-AgentMemoryDeferredContextRecord $Context)
        if (-not $result.unresolved.Count) { $result.status='planned' }
    } catch { $result.unresolved+=@([pscustomobject]@{class='context';reason=$_.Exception.Message}) }
    return [pscustomobject]$result
}

function ConvertFrom-AgentMemoryDeferredRecordJson {
    param([Parameter(Mandatory)][string]$Json)
    $value=ConvertFrom-AgentMemoryCloseoutObjectJson $Json
    $reader=$null
    try {
        $reader=[Runtime.Serialization.Json.JsonReaderWriterFactory]::CreateJsonReader([Text.Encoding]::UTF8.GetBytes($Json),[Xml.XmlDictionaryReaderQuotas]::Max)
        while($reader.Read()) {
            if($reader.NodeType -eq [Xml.XmlNodeType]::Element) {
                $name=if($reader.NamespaceURI -ceq 'item'){$reader.GetAttribute('item')}else{$reader.LocalName}
                if($null -ne $reader.GetAttribute('__type','') -or $name -ieq '__type') {
                    throw 'Deferred records do not support JSON type metadata.'
                }
            }
        }
    } finally {if($reader){$reader.Dispose()}}
    return $value
}

function Assert-AgentMemoryInitialDeferredState {
    param([Parameter(Mandatory)]$State,[Parameter(Mandatory)][string]$OperationId,
          [Parameter(Mandatory)][string]$BindingSha256,[Parameter(Mandatory)][string]$ManifestSha256)
    Assert-AgentMemoryCloseoutObjectKeys $State @('schema_version','kind','operation_id','binding_sha256','request_sha256','sequence','previous_state_sha256','install_manifest_sha256_before_commit','writer','status','actions','error')
    if($OperationId -notmatch '^[0-9]{8}T[0-9]{9}Z$' -or $BindingSha256 -notmatch '^[a-fA-F0-9]{64}$' -or $ManifestSha256 -notmatch '^[a-fA-F0-9]{64}$') {throw 'Initial deferred state requires exact expected identities.'}
    if(($State.schema_version -isnot [int] -and $State.schema_version -isnot [long]) -or $State.schema_version -ne 1 -or
        $State.kind -isnot [string] -or $State.kind -cne 'agentmemory-resource-closeout-state' -or
        $State.operation_id -isnot [string] -or $State.operation_id -cne $OperationId -or
        $State.binding_sha256 -isnot [string] -or $State.binding_sha256 -ine $BindingSha256 -or
        $State.install_manifest_sha256_before_commit -isnot [string] -or $State.install_manifest_sha256_before_commit -ine $ManifestSha256 -or
        ($State.sequence -isnot [int] -and $State.sequence -isnot [long]) -or $State.sequence -ne 0 -or
        $State.status -isnot [string] -or $State.status -cne 'deferred' -or
        $null -ne $State.request_sha256 -or $null -ne $State.previous_state_sha256 -or $null -ne $State.writer -or $null -ne $State.error -or
        $State.actions -isnot [array] -or $State.actions.Count -ne 0) {throw 'Unsupported, mixed or foreign initial deferred state.'}
}

function Assert-AgentMemoryDeferredRequestShape {
    param([Parameter(Mandatory)]$Request,[Parameter(Mandatory)][string]$BindingSha256,
          [Parameter(Mandatory)][string]$StateSha256,[Parameter(Mandatory)][string]$ManifestSha256,
          [Parameter(Mandatory)][AllowEmptyCollection()][object[]]$Resources,
          [Parameter(Mandatory)][AllowEmptyCollection()][string[]]$ProtectedPaths)
    Assert-AgentMemoryCloseoutObjectKeys $Request @('schema_version','kind','binding_sha256','expected_state_sha256','expected_install_manifest_sha256','code_data_recovery','consumers_and_publication','decisions')
    foreach($digest in @($BindingSha256,$StateSha256,$ManifestSha256)){if($digest -notmatch '^[a-fA-F0-9]{64}$'){throw 'Request requires exact expected digests.'}}
    if(($Request.schema_version -isnot [int] -and $Request.schema_version -isnot [long]) -or $Request.schema_version -ne 2 -or
        $Request.kind -isnot [string] -or $Request.kind -cne 'agentmemory-resource-closeout-request' -or
        $Request.binding_sha256 -isnot [string] -or $Request.binding_sha256 -ine $BindingSha256 -or
        $Request.expected_state_sha256 -isnot [string] -or $Request.expected_state_sha256 -ine $StateSha256 -or
        $Request.expected_install_manifest_sha256 -isnot [string] -or $Request.expected_install_manifest_sha256 -ine $ManifestSha256 -or
        $Request.decisions -isnot [array]) {throw 'Unsupported, stale or foreign deferred request.'}
    function Resolve-RequestLiteralPath($Value) {
        if($Value -isnot [string] -or $Value -notmatch '^[A-Za-z]:[\\/]' -or $Value.IndexOfAny([char[]]'*?[]') -ge 0 -or
            $Value -match '[\x00-\x1f]' -or @($Value.Replace('\','/').Split('/') | Where-Object {$_ -in @('.','..')}).Count) {throw 'Deferred request requires a literal absolute path.'}
        return [IO.Path]::GetFullPath($Value).TrimEnd('\')
    }
    $protected=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach($path in $ProtectedPaths){[void]$protected.Add((Resolve-RequestLiteralPath $path))}
    foreach($name in @('code_data_recovery','consumers_and_publication')) {
        $evidence=$Request.$name
        Assert-AgentMemoryCloseoutObjectKeys $evidence @('completed','evidence_path','evidence_sha256','protected_paths')
        if($evidence.completed -isnot [bool] -or -not $evidence.completed -or $evidence.evidence_sha256 -isnot [string] -or
            $evidence.evidence_sha256 -notmatch '^[a-fA-F0-9]{64}$' -or $evidence.protected_paths -isnot [array]) {throw 'Unfinished or unsupported deferred request evidence shape.'}
        $evidencePath=Resolve-RequestLiteralPath $evidence.evidence_path
        # Receipt/declaration paths cannot authorize their own disposal.
        [void]$protected.Add($evidencePath)
        $seen=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        foreach($path in $evidence.protected_paths) {
            $full=Resolve-RequestLiteralPath $path
            if(-not $seen.Add($full)){throw 'Ambiguous deferred protection paths.'}
            [void]$protected.Add($full)
        }
    }
    $proofKindsByClass=@{backup=@('recovery-directory','recovery-zip');runtime=@('runtime-manifest');private_payload=@('private-qualification')}
    $resourcesById=[Collections.Generic.Dictionary[string,object]]::new([StringComparer]::OrdinalIgnoreCase)
    $resourcePaths=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach($resource in $Resources) {
        Assert-AgentMemoryCloseoutObjectKeys $resource @('id','class','path','classification','proof_kind','proof_path','proof_sha256','reason')
        if($resource.id -isnot [string] -or $resource.id -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' -or
            $resource.class -isnot [string] -or $resource.class -cnotin @('backup','runtime','private_payload') -or
            $resource.classification -isnot [string] -or $resource.classification -cnotin @('candidate','protected','unresolved') -or
            $resource.proof_kind -isnot [string] -or $resource.proof_kind -cnotin @('recovery-directory','recovery-zip','runtime-manifest','private-qualification') -or
            $resource.reason -isnot [string] -or [string]::IsNullOrWhiteSpace($resource.reason) -or $resource.reason.Length -gt 1024 -or $resourcesById.ContainsKey($resource.id)) {throw 'Unsupported expected resource identity.'}
        if($resource.proof_kind -cnotin $proofKindsByClass[$resource.class]){throw 'Resource class and producer proof kind are incompatible.'}
        $full=Resolve-RequestLiteralPath $resource.path
        if(-not $resourcePaths.Add($full)){throw 'Duplicate expected resource path.'}
        if($resource.classification -ceq 'unresolved') {
            if($null -ne $resource.proof_path){[void](Resolve-RequestLiteralPath $resource.proof_path)}
            if($null -ne $resource.proof_sha256 -and ($resource.proof_sha256 -isnot [string] -or $resource.proof_sha256 -notmatch '^[a-fA-F0-9]{64}$')){throw 'Invalid unresolved proof digest shape.'}
        } else {
            [void](Resolve-RequestLiteralPath $resource.proof_path)
            if($resource.proof_sha256 -isnot [string] -or $resource.proof_sha256 -notmatch '^[a-fA-F0-9]{64}$'){throw 'Expected resource lacks a proof digest shape.'}
        }
        if($resource.classification -cne 'candidate'){[void]$protected.Add($full)}
        $resourcesById.Add($resource.id,$resource)
    }
    if($Request.decisions.Count -ne $resourcesById.Count){throw 'Deferred decisions do not cover the exact resource set.'}
    foreach($decision in $Request.decisions) {
        if($decision -is [pscustomobject] -and $decision.PSObject.Properties['action'] -and $decision.action -is [string] -and $decision.action -ceq 'retain' -and
            $decision.PSObject.Properties['resource_id'] -and $decision.resource_id -is [string] -and $resourcesById.ContainsKey($decision.resource_id)) {
            [void]$protected.Add((Resolve-RequestLiteralPath $resourcesById[$decision.resource_id].path))
        }
    }
    $decided=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $recyclePaths=[Collections.Generic.List[string]]::new()
    foreach($decision in $Request.decisions) {
        Assert-AgentMemoryCloseoutObjectKeys $decision @('resource_id','action','reason')
        if($decision.resource_id -isnot [string] -or -not $resourcesById.ContainsKey($decision.resource_id) -or -not $decided.Add($decision.resource_id) -or
            $decision.action -isnot [string] -or $decision.action -cnotin @('retain','recycle') -or
            $decision.reason -isnot [string] -or [string]::IsNullOrWhiteSpace($decision.reason) -or $decision.reason.Length -gt 1024){throw 'Unsupported or ambiguous deferred resource decision.'}
        $resource=$resourcesById[$decision.resource_id]
        if($decision.resource_id -cne $resource.id){throw 'Deferred resource ID spelling differs.'}
        if($decision.action -ceq 'recycle') {
            if($resource.classification -cne 'candidate'){throw 'Protected or unresolved resource cannot be recycled.'}
            $full=Resolve-RequestLiteralPath $resource.path
            foreach($path in $protected){if($full -ieq $path -or $full.StartsWith($path+'\',[StringComparison]::OrdinalIgnoreCase) -or $path.StartsWith($full+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Deferred recycle scope overlaps protected evidence.'}}
            foreach($path in $recyclePaths){if($full.StartsWith($path+'\',[StringComparison]::OrdinalIgnoreCase) -or $path.StartsWith($full+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Overlapping deferred recycle scopes.'}}
            $recyclePaths.Add($full)
        }
    }
    # Unexecuted action order cannot discharge another resource's evidence lifetime.
    foreach($decision in $Request.decisions) {
        if($decision.action -cne 'recycle'){continue}
        $resource=$resourcesById[$decision.resource_id]
        $full=Resolve-RequestLiteralPath $resource.path
        foreach($witness in $Resources) {
            if($null -eq $witness.proof_path){continue}
            $proof=Resolve-RequestLiteralPath $witness.proof_path
            $overlap=$full -ieq $proof -or $full.StartsWith($proof+'\',[StringComparison]::OrdinalIgnoreCase) -or $proof.StartsWith($full+'\',[StringComparison]::OrdinalIgnoreCase)
            if(-not $overlap){continue}
            $ownProof=$witness.id -ceq $resource.id
            $selfZip=$ownProof -and $resource.class -ceq 'backup' -and $resource.proof_kind -ceq 'recovery-zip' -and $full -ieq $proof
            $selfDirectory=$ownProof -and $resource.class -ceq 'backup' -and $resource.proof_kind -ceq 'recovery-directory' -and $proof -ieq (Join-Path $full 'recovery-set.json')
            if(-not ($selfZip -or $selfDirectory)){throw 'Deferred recycle scope conflicts with a resource proof lifetime.'}
        }
    }
    # This validates shape/cross-binding only; it does not read proof bytes or authorize disposition.
}

function Initialize-AgentMemoryDeferredFileHandles {
    if('AgentMemoryDeferredFileHandles' -as [type]){return}
    # Read-only subset of the existing Windows evidence preparation handle API.
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class AgentMemoryDeferredFileHandles {
 [StructLayout(LayoutKind.Sequential)] public struct FileInfo {
  public uint attributes; public System.Runtime.InteropServices.ComTypes.FILETIME creation,access,write;
  public uint volume,sizeHigh,sizeLow,links,indexHigh,indexLow;
 }
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
 static extern SafeFileHandle CreateFile(string p,uint access,uint share,IntPtr sa,uint disposition,uint flags,IntPtr template);
 [DllImport("kernel32.dll",SetLastError=true)]
 static extern bool GetFileInformationByHandle(SafeFileHandle h,out FileInfo info);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
 static extern uint GetFinalPathNameByHandle(SafeFileHandle h,StringBuilder b,uint n,uint flags);
 public static SafeFileHandle LockDirectory(string path) {
  var h=CreateFile(path,0,1,IntPtr.Zero,3,0x02000000,IntPtr.Zero);
  if(h.IsInvalid){int e=Marshal.GetLastWin32Error();h.Dispose();throw new System.ComponentModel.Win32Exception(e);}
  return h;
 }
 public static FileInfo Info(SafeFileHandle h) {
  FileInfo i;if(!GetFileInformationByHandle(h,out i))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());return i;
 }
 public static string Id(SafeFileHandle h){var i=Info(h);return i.volume+":"+i.indexHigh+":"+i.indexLow;}
 public static string Final(SafeFileHandle h) {
  var b=new StringBuilder(32768);uint n=GetFinalPathNameByHandle(h,b,(uint)b.Capacity,0);
  if(n==0||n>=b.Capacity)throw new InvalidOperationException("Physical path unavailable");
  string s=b.ToString();return s.StartsWith(@"\\?\")?s.Substring(4):s;
 }
}
'@
}

function Open-AgentMemoryDeferredEvidenceFile {
    param([Parameter(Mandatory)]$Context,[Parameter(Mandatory)]$Path,[Parameter(Mandatory)]$ExpectedSha256)
    $record=Get-AgentMemoryDeferredContextRecord $Context
    if($Path -isnot [string] -or $Path -notmatch '^[A-Za-z]:[\\/]' -or $Path -match '[\x00-\x1f*?\[\]]' -or
        @($Path.Replace('\','/').Split('/')|Where-Object {$_ -in @('.','..')}).Count -or
        $ExpectedSha256 -isnot [string] -or $ExpectedSha256 -notmatch '^[a-fA-F0-9]{64}$'){throw 'Evidence requires an exact literal file and digest.'}
    $full=[IO.Path]::GetFullPath($Path)
    if(-not $full.StartsWith($record.root+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Evidence file escapes the owned installation namespace.'}
    Initialize-AgentMemoryDeferredFileHandles
    $handles=[Collections.Generic.List[object]]::new();$directories=[Collections.Generic.List[object]]::new();$files=[Collections.Generic.List[object]]::new();$keep=$false
    try {
        $parents=[Collections.Generic.List[string]]::new();$parent=[IO.Path]::GetDirectoryName($full)
        while($parent -and ($parent -ieq $record.root -or $parent.StartsWith($record.root+'\',[StringComparison]::OrdinalIgnoreCase))){$parents.Add($parent);if($parent -ieq $record.root){break};$parent=[IO.Path]::GetDirectoryName($parent)}
        if(-not $parents.Count -or $parents[$parents.Count-1] -ine $record.root){throw 'Evidence parent ownership is incomplete.'}
        for($i=$parents.Count-1;$i -ge 0;$i--){
            $pathItem=Get-Item -Force -LiteralPath $parents[$i]
            if(-not $pathItem.PSIsContainer -or $pathItem.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Redirected evidence parent is protected.'}
            $held=[AgentMemoryDeferredFileHandles]::LockDirectory($parents[$i]);$handles.Add($held)
            if([AgentMemoryDeferredFileHandles]::Final($held) -ine $parents[$i] -or ([AgentMemoryDeferredFileHandles]::Info($held)).attributes -band 1024 -or -not (([AgentMemoryDeferredFileHandles]::Info($held)).attributes -band 16)){throw 'Evidence parent physical identity changed.'}
            $directories.Add([pscustomobject]@{path=$parents[$i];handle=$held;identity=[AgentMemoryDeferredFileHandles]::Id($held)})
        }
        $paths=@((Join-Path $record.root 'config/install-manifest.json'),(Join-Path $record.root '.agentmemory-install-owner.json'),$full)
        foreach($filePath in $paths){
            Assert-AgentMemoryRetentionPath $filePath
            $stream=[IO.File]::Open($filePath,'Open','Read','Read');$handles.Add($stream)
            $info=[AgentMemoryDeferredFileHandles]::Info($stream.SafeFileHandle)
            if($info.attributes -band 1040 -or $info.links -ne 1 -or [AgentMemoryDeferredFileHandles]::Final($stream.SafeFileHandle) -ine $filePath){throw 'Evidence file identity is redirected, shared or unsupported.'}
            $digest=Get-AgentMemoryDeferredStreamSha256 $stream
            $files.Add([pscustomobject]@{path=$filePath;stream=$stream;identity=[AgentMemoryDeferredFileHandles]::Id($stream.SafeFileHandle);sha256=$digest;length=$stream.Length})
        }
        if($files[0].sha256 -ine $record.manifest_sha256 -or $files[2].sha256 -ine $ExpectedSha256){throw 'Evidence byte identity differs from the exact expected inputs.'}
        [void](Get-AgentMemoryDeferredContextRecord $Context)
        $id=[Guid]::NewGuid().ToString('N');$public=[pscustomobject]@{id=$id}
        $proof=[pscustomobject]@{id=$id;public=$public;kind='evidence-file';path=$full;files=$files;directories=$directories;handles=$handles;closed=$false}
        $record.proofs[$id]=$proof
        try {[void](Get-AgentMemoryDeferredEvidenceRecord -Context $Context -Proof $public)}catch{$record.proofs.Remove($id);throw}
        $keep=$true
        return $public
    } finally {if(-not $keep){for($i=$handles.Count-1;$i -ge 0;$i--){$handles[$i].Dispose()}}}
}

function Assert-AgentMemoryDeferredHeldFileIdentity {
    param([Parameter(Mandatory)]$File)
    if($File.stream.SafeFileHandle.IsClosed -or -not $File.stream.CanRead){throw 'Evidence read handle was released.'}
    $info=[AgentMemoryDeferredFileHandles]::Info($File.stream.SafeFileHandle)
    if($info.attributes -band 1040 -or $info.links -ne 1 -or [AgentMemoryDeferredFileHandles]::Id($File.stream.SafeFileHandle) -cne $File.identity -or
        [AgentMemoryDeferredFileHandles]::Final($File.stream.SafeFileHandle) -ine $File.path -or $File.stream.Length -ne $File.length){throw 'Held physical file identity changed.'}
    $observed=[IO.File]::Open($File.path,'Open','Read','Read')
    try {
        if([AgentMemoryDeferredFileHandles]::Id($observed.SafeFileHandle) -cne $File.identity -or [AgentMemoryDeferredFileHandles]::Final($observed.SafeFileHandle) -ine $File.path){throw 'Evidence path and held file are no longer identical.'}
    } finally {$observed.Dispose()}
}

function Get-AgentMemoryDeferredEvidenceRecord {
    param([Parameter(Mandatory)]$Context,[Parameter(Mandatory)]$Proof,[switch]$ForRelease)
    $record=Get-AgentMemoryDeferredContextRecord $Context -ForRelease:$ForRelease
    if(-not $ForRelease){Assert-AgentMemoryCloseoutObjectKeys $Proof @('id')}
    $matches=@($record.proofs.Values|Where-Object {[object]::ReferenceEquals($_.public,$Proof)})
    if($matches.Count -ne 1 -or $matches[0].kind -cne 'evidence-file'){throw 'Unknown or foreign evidence proof.'}
    $p=$matches[0]
    if($ForRelease){return $p}
    if($Proof.id -isnot [string] -or $Proof.id -cne $p.id -or $p.closed){throw 'Changed or closed evidence proof.'}
    foreach($directory in $p.directories){
        if($directory.handle.IsClosed -or $directory.handle.IsInvalid -or [AgentMemoryDeferredFileHandles]::Id($directory.handle) -cne $directory.identity -or
            [AgentMemoryDeferredFileHandles]::Final($directory.handle) -ine $directory.path){throw 'Evidence directory handle identity changed.'}
    }
    foreach($file in $p.files){
        Assert-AgentMemoryDeferredHeldFileIdentity $file
        if((Get-AgentMemoryDeferredStreamSha256 $file.stream) -ine $file.sha256){throw 'Held evidence bytes changed.'}
    }
    [void](Get-AgentMemoryDeferredContextRecord $Context)
    return $p
}

function Read-AgentMemoryDeferredEvidenceObject {
    param([Parameter(Mandatory)]$Context,[Parameter(Mandatory)]$Proof)
    $p=Get-AgentMemoryDeferredEvidenceRecord $Context $Proof
    $stream=$p.files[2].stream
    if($stream.Length -gt 16MB){throw 'Evidence JSON exceeds the supported metadata boundary.'}
    $stream.Position=0;$reader=[IO.StreamReader]::new($stream,[Text.UTF8Encoding]::new($false,$true),$false,4096,$true)
    try {$text=$reader.ReadToEnd()}finally{$reader.Dispose();$stream.Position=0}
    if($text.Length -and $text[0] -eq [char]0xfeff){$text=$text.Substring(1)}
    $value=ConvertFrom-AgentMemoryDeferredRecordJson $text
    [void](Get-AgentMemoryDeferredEvidenceRecord $Context $Proof)
    return $value
}

function Close-AgentMemoryDeferredEvidenceFile {
    param([Parameter(Mandatory)]$Context,[Parameter(Mandatory)]$Proof)
    $p=Get-AgentMemoryDeferredEvidenceRecord $Context $Proof -ForRelease
    try {for($i=$p.handles.Count-1;$i -ge 0;$i--){$p.handles[$i].Dispose()}}finally{$p.closed=$true}
}

function ConvertTo-AgentMemoryResourceVerification {
    param($Plan,[Parameter(Mandatory)][AllowEmptyString()][string]$ManifestSha256,
          [Parameter(Mandatory)][string]$Reason,[Parameter(Mandatory)]$ToolHashes)
    $verified=$Reason -ceq 'verified_read_only'
    $counts=[ordered]@{backup=0;runtime=0;private_payload=0;protected=0;unresolved=0;recorded_completed=0;historical_uncertain_attempts=0}
    if($null -ne $Plan){
        foreach($name in @('backup','runtime','private_payload')){
            if($null -ne $Plan.$name){$counts[$name]=@($Plan.$name.candidates).Count}
        }
        $counts.protected=@($Plan.protected|Sort-Object -Unique).Count
        $counts.unresolved=@($Plan.unresolved).Count
        if ($null -ne $Plan.private_payload -and $Plan.private_payload.PSObject.Properties['recorded_completed']) {
            $counts.recorded_completed=@($Plan.private_payload.recorded_completed).Count
            $counts.historical_uncertain_attempts=$Plan.private_payload.historical_uncertain_attempts
        }
    }
    return [pscustomobject][ordered]@{
        schema_version=1;kind='agentmemory-read-only-resource-verification'
        status=$(if($verified){'VERIFIED_READ_ONLY'}else{'HOLD'})
        reason_codes=@($Reason);counts=[pscustomobject]$counts
        install_manifest_sha256=$ManifestSha256.ToLowerInvariant();tool_sha256=$ToolHashes
        read_only=$true;disposal_authorized=$false;atomic_snapshot=$false
        observed_after_change_possible=$true
    }
}

function Test-AgentMemoryResourceRetention {
    param([Parameter(Mandatory)][string]$InstallRoot,
          [Parameter(Mandatory)][string]$ExpectedManifestSha256)
    $context=$null;$plan=$null;$reason='input_or_identity_unverified';$hashes=[ordered]@{}
    $toolFiles=@('agentmemory-deferred-closeout.ps1','agentmemory-upgrade-retention.ps1','Complete-PackageCloseout.ps1')
    try{
        foreach($name in $toolFiles){$hashes[$name]=(Get-FileHash -LiteralPath (Join-Path $PSScriptRoot $name) -Algorithm SHA256).Hash.ToLowerInvariant()}
        $context=New-AgentMemoryCloseoutContext -InstallRoot $InstallRoot -ExpectedManifestSha256 $ExpectedManifestSha256
        $record=Get-AgentMemoryDeferredContextRecord $context
        [void](Open-AgentMemoryDeferredEvidenceFile -Context $context -Path (Join-Path $record.root 'config/install-manifest.json') -ExpectedSha256 $ExpectedManifestSha256)
        $reason='unsupported_recovery_metadata'
        if($record.manifest.PSObject.Properties['resource_closeout'] -or $record.manifest.PSObject.Properties['pending_upgrade_recovery'] -or
            -not $record.manifest.PSObject.Properties['upgrade_retention']){throw 'Unsupported verification input.'}
        $retention=$record.manifest.upgrade_retention
        if($retention.PSObject.Properties['schema_version'] -and
            ($retention.schema_version -is [int] -or $retention.schema_version -is [long]) -and $retention.schema_version -eq 2){
            Assert-AgentMemoryCloseoutObjectKeys $retention @('schema_version','immediate_predecessor','recovery_directory') @('pinned_paths','source_preservations')
            $path=$retention.recovery_directory
            if($path -isnot [string] -or $path -notmatch '^[A-Za-z]:[\\/]' -or $path.Substring(2).Contains(':') -or
                $path.IndexOfAny([char[]]'*?[]') -ge 0){throw 'Unsupported cold path.'}
            $full=[IO.Path]::GetFullPath($path).TrimEnd('\')
            if((Split-Path -Parent $full) -ine (Join-Path $record.root 'backups/releases') -or
                (Split-Path -Leaf $full) -notmatch '^[0-9]{8}T[0-9]{9}Z$'){throw 'Unsupported cold scope.'}
            $reason='recovery_evidence_unverified'
            Assert-AgentMemoryRetentionPath $full
            $descriptor=Join-Path $full 'recovery-set.json';Assert-AgentMemoryRetentionPath $descriptor
            $basis=Read-AgentMemoryDeferredColdProof -Context $context -Path $full -ExpectedRecoverySetSha256 (Get-FileHash -LiteralPath $descriptor -Algorithm SHA256).Hash -CreationTicks (Get-Item -LiteralPath $full -Force).CreationTimeUtc.Ticks
        }else{
            $reason='recovery_evidence_unverified'
            $basis=Read-AgentMemoryArchiveRetentionBasis -Context $context
        }
        $reason='inventory_or_consumers_unverified'
        $plan=Get-AgentMemoryDeferredResourcePlan -Context $context -RecoveryBasis $basis
        [void](Get-AgentMemoryDeferredCollectorBasis -Context $context -Basis $basis)
        [void](Get-AgentMemoryDeferredContextRecord $context)
        if($plan.status -ceq 'planned' -and @($plan.unresolved).Count -eq 0){$reason='verified_read_only'}
    }catch{
        # The public result never contains exception messages or private paths.
    }finally{
        if($context){try{Close-AgentMemoryCloseoutContext $context}catch{$reason='owned_handles_unconfirmed'}}
    }
    foreach($name in @($hashes.Keys)){
        try{if((Get-FileHash -LiteralPath (Join-Path $PSScriptRoot $name) -Algorithm SHA256).Hash -ine $hashes[$name]){$reason='tool_bytes_changed'}}
        catch{$reason='tool_bytes_unverified'}
    }
    $digest=if($ExpectedManifestSha256 -match '^[a-fA-F0-9]{64}$'){$ExpectedManifestSha256}else{''}
    return (ConvertTo-AgentMemoryResourceVerification -Plan $plan -ManifestSha256 $digest -Reason $reason -ToolHashes ([pscustomobject]$hashes))
}
