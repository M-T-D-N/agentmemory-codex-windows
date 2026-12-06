param(
    [Parameter(Mandatory = $true)][string]$ReleaseRoot,
    [Parameter(Mandatory = $true)][string]$InstallRoot,
    [Parameter(Mandatory = $true)][string]$WorkspaceRoot,
    [Parameter(Mandatory = $true)][string]$ProjectRegistry,
    [Parameter(Mandatory = $true)][string]$NodePath,
    [string]$ManagedRequirementsPath = 'C:\ProgramData\OpenAI\Codex\requirements.toml',
    [ValidateRange(1, 19512)][int]$RestPort = 3111,
    [string]$UpstreamPackageRoot = '',
    [string]$UpstreamDataDir = '',
    [string]$UpstreamRuntimeDir = '',
    [string]$UpstreamHome = '',
    [switch]$Execute,
    [switch]$Fresh,
    [switch]$ActivatePrepared,
    [string]$MaintenancePlanPath = '',
    [string]$RetirementScopePath = '',
    [switch]$EvidenceUtf8,
    [string]$EvidenceIdentityPath = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if ($EvidenceUtf8 -or -not [string]::IsNullOrWhiteSpace($EvidenceIdentityPath)) {
    . (Join-Path $PSScriptRoot 'payload\scripts\agentmemory-evidence.ps1')
    Initialize-AgentMemoryEvidenceCapture -Utf8:$EvidenceUtf8 -IdentityPath $EvidenceIdentityPath
}

function Compress-CompletedReleaseBackup {
    param([Parameter(Mandatory)][string]$InstallRoot,
          [Parameter(Mandatory)][string]$BackupRoot,
          [Parameter(Mandatory)][long]$CreationTicks)
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    function Assert-BackupPath {
        param([Parameter(Mandatory)][string]$Path)
        $cursor = Get-Item -LiteralPath $Path -Force
        while ($null -ne $cursor) {
            if ($cursor.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Backup has a reparse ancestor or entry.' }
            $cursor = if ($cursor -is [IO.DirectoryInfo]) { $cursor.Parent } else { $cursor.Directory }
        }
    }
    function Get-BackupStreamHash {
        param([Parameter(Mandatory)][IO.Stream]$Stream)
        $Stream.Position = 0
        $sha = [Security.Cryptography.SHA256]::Create()
        try { return [BitConverter]::ToString($sha.ComputeHash($Stream)).Replace('-', '') }
        finally { $sha.Dispose(); $Stream.Position = 0 }
    }
    function Test-BackupArchive {
        param([Parameter(Mandatory)][IO.Compression.ZipArchive]$Zip)
        if ($Zip.Entries.Count -ne ($files.Count + $directories.Count)) { return $false }
        $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        foreach ($entry in $Zip.Entries) {
            if (-not $seen.Add($entry.FullName)) { return $false }
            if ($entry.FullName.EndsWith('/', [StringComparison]::Ordinal)) {
                if ($directories -cnotcontains $entry.FullName -or $entry.Length -ne 0) { return $false }
            }
            else {
                if (-not $files.ContainsKey($entry.FullName) -or $files.Keys -cnotcontains $entry.FullName) { return $false }
                $stream = $entry.Open()
                $sha = [Security.Cryptography.SHA256]::Create()
                try { $hash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
                finally { $stream.Dispose(); $sha.Dispose() }
                if ($hash -ne $files[$entry.FullName]) { return $false }
            }
        }
        return $true
    }
    $expectedParent = [IO.Path]::GetFullPath((Join-Path $InstallRoot 'backups\releases')).TrimEnd('\')
    $item = Get-Item -LiteralPath $BackupRoot -Force
    if (-not $item.PSIsContainer -or $item.Parent.FullName -ine $expectedParent -or
        $item.Name -notmatch '^[0-9]{8}T[0-9]{9}Z$' -or $item.CreationTimeUtc.Ticks -ne $CreationTicks) {
        throw 'Completed backup identity does not match this installation.'
    }
    $cursor = $item
    while ($null -ne $cursor) {
        if ($cursor.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Backup has a reparse ancestor.' }
        $cursor = $cursor.Parent
    }
    $files = @{}
    $directories = @()
    $pending = New-Object 'Collections.Generic.Stack[IO.DirectoryInfo]'
    $pending.Push($item)
    while ($pending.Count) {
        foreach ($child in $pending.Pop().EnumerateFileSystemInfos()) {
            if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Backup contains a reparse entry.' }
            if ($child -is [IO.DirectoryInfo]) {
                $directories += $child.FullName.Substring($item.FullName.Length + 1).Replace('\', '/') + '/'
                $pending.Push($child)
            }
            else {
                $relative = $child.FullName.Substring($item.FullName.Length + 1).Replace('\', '/')
                $files[$relative] = (Get-FileHash -LiteralPath $child.FullName -Algorithm SHA256).Hash
            }
        }
    }
    $archive = $item.FullName + '.zip'
    $partial = $archive + '.partial'
    if ((Test-Path -LiteralPath $archive) -or (Test-Path -LiteralPath $partial)) { throw 'Backup archive destination already exists.' }
    $created = $false
    $reused = $false
    $archiveInput = $null
    $archiveHash = $null
    try {
        foreach ($candidate in @(Get-ChildItem -LiteralPath $expectedParent -File -Force | Where-Object {
            $_.Name -match '^[0-9]{8}T[0-9]{9}Z\.zip$'
        } | Sort-Object Name -Descending)) {
            $input = $null
            try {
                Assert-BackupPath -Path $candidate.FullName
                $input = [IO.File]::Open($candidate.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
                $candidateHash = Get-BackupStreamHash -Stream $input
                $zip = [IO.Compression.ZipArchive]::new($input, [IO.Compression.ZipArchiveMode]::Read, $true)
                try { $matches = Test-BackupArchive -Zip $zip } finally { $zip.Dispose() }
                if ($matches) {
                    $archive = $candidate.FullName
                    $archiveInput = $input
                    $input = $null
                    $archiveHash = $candidateHash
                    $reused = $true
                    break
                }
            }
            catch { } # Unknown, unreadable and corrupt archives remain untouched.
            finally { if ($input) { $input.Dispose() } }
        }
        if (-not $reused) {
            $output = [IO.File]::Open($partial, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
            $created = $true
            try { $writer = [IO.Compression.ZipArchive]::new($output, [IO.Compression.ZipArchiveMode]::Create, $false) }
            catch { $output.Dispose(); throw }
            try {
                foreach ($directory in $directories) { [void]$writer.CreateEntry($directory) }
                foreach ($relative in $files.Keys) {
                    [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($writer, (Join-Path $item.FullName $relative), $relative, [IO.Compression.CompressionLevel]::Optimal)
                }
            } finally { $writer.Dispose(); $output.Dispose() }
            $zip = [IO.Compression.ZipFile]::OpenRead($partial)
            try {
                if (-not (Test-BackupArchive -Zip $zip)) { throw 'Backup archive path or content mismatch.' }
            } finally { $zip.Dispose() }
        }
        Assert-BackupPath -Path $item.FullName
        $current = Get-Item -LiteralPath $item.FullName -Force
        if (($current.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $current.CreationTimeUtc.Ticks -ne $CreationTicks) {
            throw 'Backup identity changed during compression.'
        }
        $pending.Push($current)
        $entryCount = 0
        while ($pending.Count) {
            foreach ($child in $pending.Pop().EnumerateFileSystemInfos()) {
                $entryCount++
                if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Backup changed to a reparse entry.' }
                if ($child -is [IO.DirectoryInfo]) {
                    $relative = $child.FullName.Substring($item.FullName.Length + 1).Replace('\', '/') + '/'
                    if ($directories -notcontains $relative) { throw 'Backup directories changed during compression.' }
                    $pending.Push($child)
                }
                else {
                    $relative = $child.FullName.Substring($item.FullName.Length + 1).Replace('\', '/')
                    if (-not $files.ContainsKey($relative) -or
                        (Get-FileHash -LiteralPath $child.FullName -Algorithm SHA256).Hash -ne $files[$relative]) {
                        throw 'Backup content changed during compression.'
                    }
                }
            }
        }
        if ($entryCount -ne ($files.Count + $directories.Count)) { throw 'Backup entries changed during compression.' }
        if (-not $reused) {
            [IO.File]::Move($partial, $archive)
            Assert-BackupPath -Path $archive
            $archiveInput = [IO.File]::Open($archive, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
            $archiveHash = Get-BackupStreamHash -Stream $archiveInput
        }
        Assert-BackupPath -Path $archive
        if ((Get-BackupStreamHash -Stream $archiveInput) -ne $archiveHash -or
            (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $archiveHash) {
            throw 'Backup archive changed before compaction.'
        }
        Assert-BackupPath -Path $item.FullName
        if ((Get-Item -LiteralPath $item.FullName -Force).CreationTimeUtc.Ticks -ne $CreationTicks) {
            throw 'Backup identity changed before compaction.'
        }
        try {
            Remove-Item -LiteralPath $item.FullName -Recurse -Force -ErrorAction Stop
            return [pscustomobject]@{ archive = $archive; compacted = $true; reused_archive = $reused; created_archive = (-not $reused); error = $null }
        } catch {
            return [pscustomobject]@{ archive = $archive; compacted = $false; reused_archive = $reused; created_archive = (-not $reused); error = $_.Exception.Message }
        }
    } finally {
        if ($archiveInput) { $archiveInput.Dispose() }
        if ($created -and (Test-Path -LiteralPath $partial)) { Remove-Item -LiteralPath $partial -Force }
    }
}

function Get-ReleaseBackupRetentionReview {
    param([Parameter(Mandatory)][string]$InstallRoot,
          [Parameter(Mandatory)]$CurrentManifest,
          [Parameter(Mandatory)]$PreviousManifest,
          [ValidateRange(1, 1000)][int]$Limit = 100,
          [string[]]$RecoveryPackagePins = @(),
          [switch]$RecoveryPinsReviewed)
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    function Assert-ReviewPath {
        param([string]$Path)
        $cursor = Get-Item -LiteralPath $Path -Force
        while ($null -ne $cursor) {
            if ($cursor.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Reparse path is protected.' }
            $cursor = if ($cursor -is [IO.DirectoryInfo]) { $cursor.Parent } else { $cursor.Directory }
        }
    }
    function Get-RuntimePackageReview {
        $runtimeRoot = [IO.Path]::GetFullPath((Join-Path $InstallRoot 'runtime'))
        $runtime = [ordered]@{ automatic_delete = $false; root = $runtimeRoot; entries = @(); omitted_count = 0; recovery_pins_reviewed = [bool]$RecoveryPinsReviewed }
        try {
            if (-not (Test-Path -LiteralPath $runtimeRoot)) { return [pscustomobject]$runtime }
            Assert-ReviewPath -Path $runtimeRoot
            $items = @(Get-ChildItem -LiteralPath $runtimeRoot -Force | Sort-Object Name)
            $runtime.omitted_count = [Math]::Max(0, $items.Count - $Limit)
            $known = @($current, $previous) + @($review.entries | Where-Object { $null -eq $_.error } | ForEach-Object metadata)
            foreach ($item in @($items | Select-Object -First $Limit)) {
                $entry = [ordered]@{ path = $item.FullName; package_path = $null; disposition = 'protected_unknown'; metadata = $null; error = $null }
                try {
                    Assert-ReviewPath -Path $item.FullName
                    if (-not $item.PSIsContainer -or $item.Name -notmatch '^\d+\.\d+\.\d+-codex-r\d+$') { throw 'Unrecognized runtime entry.' }
                    $package = Join-Path $item.FullName 'agentmemory'
                    $entry.package_path = $package
                    Assert-ReviewPath -Path $package
                    $relative = 'runtime/' + $item.Name + '/agentmemory'
                    $identities = @($known | Where-Object { $null -ne $_ -and $_.source_package.Replace('\','/') -ceq $relative })
                    if ($identities.Count -eq 0) { throw 'Runtime release identity is unproven; directory names do not certify legacy packages.' }
                    $metadata = $identities[0]
                    foreach ($identity in $identities) { if (-not (Test-SameBackupRelease -Left $identity -Right $metadata)) { throw 'Conflicting runtime release identities.' } }
                    $packageJson = Join-Path $package 'package.json'
                    Assert-ReviewPath -Path $packageJson
                    if ((Get-Item -LiteralPath $packageJson).Length -gt 1MB) { throw 'Runtime package metadata exceeds review limit.' }
                    $packageMetadata = Get-Content -Encoding UTF8 -Raw -LiteralPath $packageJson | ConvertFrom-Json
                    $contract = if ($packageMetadata.PSObject.Properties['agentmemoryDownstream']) { $packageMetadata.agentmemoryDownstream.dataContractVersion } else { 1 }
                    if (($contract -isnot [int] -and $contract -isnot [long]) -or $contract -lt 1 -or $contract -ne $metadata.data_contract_version -or [string]$packageMetadata.version -cne ($item.Name -replace '-codex-r\d+$','')) { throw 'Runtime package compatibility or data contract conflicts with release identity.' }
                    $entry.metadata = $metadata
                    if (Test-SameBackupRelease -Left $metadata -Right $current) { $entry.disposition = 'protect_current_release' }
                    elseif ($predecessorKnown -and (Test-SameBackupRelease -Left $metadata -Right $previous)) { $entry.disposition = 'protect_immediate_predecessor' }
                    else {
                        $pinned = $false
                        foreach ($pin in $RecoveryPackagePins) {
                            $protected = [IO.Path]::GetFullPath($pin).TrimEnd('\')
                            if ($package -ieq $protected -or $package.StartsWith($protected + '\', [StringComparison]::OrdinalIgnoreCase) -or $protected.StartsWith($item.FullName + '\', [StringComparison]::OrdinalIgnoreCase)) { $pinned = $true }
                        }
                        if ($pinned) { $entry.disposition = 'protect_recovery_pin' }
                        elseif (-not $predecessorKnown) { $entry.disposition = 'distinct_candidate_predecessor_unknown' }
                        elseif (-not $RecoveryPinsReviewed) { $entry.disposition = 'protect_recovery_scope_unknown' }
                        else { $entry.disposition = 'older_distinct_maintenance_candidate' }
                    }
                } catch { $entry.error = $_.Exception.Message }
                $runtime.entries += [pscustomobject]$entry
            }
        } catch { $runtime.error = $_.Exception.Message; $runtime.status = 'protected_unknown' }
        return [pscustomobject]$runtime
    }
    function Get-BackupReleaseMetadata {
        param($Manifest)
        foreach ($name in @('release_revision', 'data_contract_version', 'package_relative_path')) {
            if ($null -eq $Manifest -or $null -eq $Manifest.PSObject.Properties[$name]) { throw 'Incomplete backup release metadata.' }
        }
        $revision = [string]$Manifest.release_revision
        $package = [string]$Manifest.package_relative_path
        $contract = $Manifest.data_contract_version
        if ([string]::IsNullOrWhiteSpace($revision) -or
            [string]::IsNullOrWhiteSpace($package) -or [IO.Path]::IsPathRooted($package) -or
            $package.Replace('\','/').Split('/') -contains '..' -or
            ($contract -isnot [int] -and $contract -isnot [long]) -or $contract -lt 1) {
            throw 'Invalid backup release metadata.'
        }
        return [pscustomobject]@{ release_revision = $revision; data_contract_version = $contract; source_package = $package }
    }
    function Test-SameBackupRelease {
        param($Left, $Right)
        return ($null -ne $Left -and $null -ne $Right -and
            $Left.release_revision -ceq $Right.release_revision -and
            $Left.data_contract_version -eq $Right.data_contract_version -and
            $Left.source_package -ceq $Right.source_package)
    }
    $root = [IO.Path]::GetFullPath((Join-Path $InstallRoot 'backups\releases'))
    $current = $null
    $previous = $null
    try { $current = Get-BackupReleaseMetadata -Manifest $CurrentManifest } catch { }
    try { $previous = Get-BackupReleaseMetadata -Manifest $PreviousManifest } catch { }
    $predecessorKnown = ($null -ne $current -and $null -ne $previous -and
        $previous.release_revision -cne $current.release_revision)
    $review = [ordered]@{
        action = 'explicit-maintenance-review-only'
        automatic_delete = $false
        current_release = $current
        immediate_predecessor = if ($predecessorKnown) { $previous } else { $null }
        predecessor_known = $predecessorKnown
        data_restore = 'Code/config backups alone cannot restore data; review matching code/data snapshot compatibility, data-linked pins, audit archives and current consumers before any maintenance.'
        backup_root = $root
        entries = @()
        limit = $Limit
        omitted_count = 0
    }
    try {
        if (-not (Test-Path -LiteralPath $root)) { $review.runtime_packages = Get-RuntimePackageReview; return [pscustomobject]$review }
        Assert-ReviewPath -Path $root
        $items = @(Get-ChildItem -LiteralPath $root -Force | Sort-Object Name -Descending)
        $review.omitted_count = [Math]::Max(0, $items.Count - $Limit)
        foreach ($item in @($items | Select-Object -First $Limit)) {
            $entry = [ordered]@{ path = $item.FullName; disposition = 'protected_unknown'; metadata = $null; error = $null }
            try {
                Assert-ReviewPath -Path $item.FullName
                if ($item.Name -notmatch '^[0-9]{8}T[0-9]{9}Z(\.zip)?$') { throw 'Unrecognized backup entry.' }
                if ($item.PSIsContainer) {
                    $manifestPath = Join-Path $item.FullName 'config\install-manifest.json'
                    Assert-ReviewPath -Path $manifestPath
                    if ((Get-Item -LiteralPath $manifestPath).Length -gt 16MB) { throw 'Backup manifest exceeds review limit.' }
                    $manifestText = [IO.File]::ReadAllText($manifestPath)
                }
                else {
                    if ($item.Extension -ine '.zip') { throw 'Unrecognized backup archive.' }
                    $zip = [IO.Compression.ZipFile]::OpenRead($item.FullName)
                    try {
                        $manifests = @($zip.Entries | Where-Object { $_.FullName -ceq 'config/install-manifest.json' })
                        if ($manifests.Count -ne 1 -or $manifests[0].Length -gt 16MB) { throw 'Missing, duplicate or oversized backup manifest.' }
                        $reader = [IO.StreamReader]::new($manifests[0].Open())
                        try { $manifestText = $reader.ReadToEnd() } finally { $reader.Dispose() }
                    } finally { $zip.Dispose() }
                }
                $entry.metadata = Get-BackupReleaseMetadata -Manifest ($manifestText | ConvertFrom-Json)
                if ($null -eq $current) { throw 'Current release metadata is unknown.' }
                if (($entry.metadata.release_revision -ceq $current.release_revision -and
                    -not (Test-SameBackupRelease -Left $entry.metadata -Right $current)) -or
                    ($null -ne $previous -and $entry.metadata.release_revision -ceq $previous.release_revision -and
                    -not (Test-SameBackupRelease -Left $entry.metadata -Right $previous)) -or
                    $entry.metadata.data_contract_version -gt $current.data_contract_version) {
                    throw 'Backup metadata conflicts with the current or predecessor release.'
                }
                if (Test-SameBackupRelease -Left $entry.metadata -Right $current) { $entry.disposition = 'protect_current_release' }
                elseif ($predecessorKnown -and (Test-SameBackupRelease -Left $entry.metadata -Right $previous)) {
                    $entry.disposition = 'protect_immediate_predecessor'
                }
                else {
                    $entry.disposition = if ($predecessorKnown) { 'older_distinct_maintenance_candidate' } else { 'distinct_candidate_predecessor_unknown' }
                }
            }
            catch { $entry.error = $_.Exception.Message }
            $review.entries += [pscustomobject]$entry
        }
        if ($review.omitted_count -gt 0) { $review.omitted_disposition = 'protected_unreviewed' }
    }
    catch { $review.error = $_.Exception.Message; $review.status = 'protected_unknown' }
    $review.runtime_packages = Get-RuntimePackageReview
    return [pscustomobject]$review
}

function Get-ManagedDataContractVersion {
    param([Parameter(Mandatory = $true)]$Manifest)
    $property = $Manifest.PSObject.Properties['data_contract_version']
    if ($null -eq $property) { return 1 }
    $value = $property.Value
    if (($value -isnot [int] -and $value -isnot [long]) -or $value -lt 1 -or $value -gt 9007199254740991) {
        throw 'Invalid managed data contract version.'
    }
    return [long]$value
}

function Write-Utf8NoBom {
    param([Parameter(Mandatory = $true)][string]$Path, [Parameter(Mandatory = $true)][string]$Content)
    $encoding = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $encoding)
}

function Get-NormalizedTextSha256 {
    param([Parameter(Mandatory = $true)][string]$Path)
    $text = [System.IO.File]::ReadAllText($Path).Replace("`r`n", "`n").Replace("`r", "`n")
    $encoding = New-Object System.Text.UTF8Encoding($false)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        return (($sha.ComputeHash($encoding.GetBytes($text)) | ForEach-Object { $_.ToString('x2') }) -join '').ToUpperInvariant()
    }
    finally {
        $sha.Dispose()
    }
}

function Get-NormalizedStringSha256 {
    param([Parameter(Mandatory = $true)][string]$Text)
    $normalized = $Text.Replace("`r`n", "`n").Replace("`r", "`n")
    $encoding = New-Object System.Text.UTF8Encoding($false)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        return (($sha.ComputeHash($encoding.GetBytes($normalized)) | ForEach-Object { $_.ToString('x2') }) -join '').ToUpperInvariant()
    }
    finally {
        $sha.Dispose()
    }
}

function Get-CutoverProcessRoles {
    param($ExpectedManifest)
    $roles = @('daemon','engine','worker')
    if (!$ExpectedManifest.PSObject.Properties['source_hashes']) { return $roles }
    $hashes = $ExpectedManifest.source_hashes
    $key = 'bin\agentmemory-native-worker.exe'
    $split = if ($hashes -is [Collections.IDictionary]) { $hashes.Contains($key) } else { $null -ne $hashes.PSObject.Properties[$key] }
    if ($split) { $roles += @('state_worker','http_worker') }
    return $roles
}

function Test-OwnedCutoverCandidateRun {
    param([string]$Root, $State, [string]$PreviousRunId, [DateTime]$StartedAfterUtc,
          $ExpectedManifest, $InstalledManifest, [hashtable]$Processes)
    try {
        $rootPath = [IO.Path]::GetFullPath($Root).TrimEnd('\')
        if (-not [StringComparer]::OrdinalIgnoreCase.Equals([IO.Path]::GetFullPath([string]$State.root).TrimEnd('\'),$rootPath) -or
            $State.status -cne 'active' -or $State.run_id -isnot [string] -or [string]::IsNullOrWhiteSpace($State.run_id) -or $State.run_id -ceq $PreviousRunId) { return $false }
        foreach ($name in @('install_nonce','release_revision','package_relative_path','node_path')) {
            if ([string]::IsNullOrWhiteSpace([string]$ExpectedManifest.$name) -or [string]$InstalledManifest.$name -cne [string]$ExpectedManifest.$name) { return $false }
        }
        if ($ExpectedManifest.PSObject.Properties['release_manifest_sha256'] -and
            [string]$InstalledManifest.release_manifest_sha256 -ine [string]$ExpectedManifest.release_manifest_sha256) { return $false }
        if (-not [StringComparer]::OrdinalIgnoreCase.Equals([IO.Path]::GetFullPath([string]$State.daemon.script_path),(Join-Path $rootPath 'scripts\agentmemory-daemon.ps1'))) { return $false }
        $paths=@{daemon=(Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe');engine=(Join-Path $rootPath 'bin\iii.exe');state_worker=(Join-Path $rootPath 'bin\iii-state.exe');http_worker=(Join-Path $rootPath 'bin\iii-http.exe');worker=[string]$ExpectedManifest.node_path}
        foreach ($role in @(Get-CutoverProcessRoles $ExpectedManifest)) {
            $recorded=$State.$role; $actual=$Processes[$role]
            if ($null -eq $recorded -or $null -eq $actual -or [int]$recorded.pid -le 0 -or [int]$recorded.pid -ne [int]$actual.pid -or $actual.has_exited) { return $false }
            $recordedTime=$recorded.creation_date
            if ($recordedTime -is [DateTime] -or $recordedTime -is [DateTimeOffset]) { $recordedTime=$recordedTime.ToUniversalTime().ToString('o') }
            $created=[DateTimeOffset]::MinValue; $liveCreated=[DateTimeOffset]::MinValue
            if (-not [DateTimeOffset]::TryParseExact([string]$recordedTime,'o',[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::None,[ref]$created) -or
                -not [DateTimeOffset]::TryParseExact([string]$actual.creation_date,'o',[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::None,[ref]$liveCreated) -or
                $created.UtcDateTime.Ticks -ne $liveCreated.UtcDateTime.Ticks -or $created.UtcDateTime -lt $StartedAfterUtc.ToUniversalTime()) { return $false }
            foreach ($path in @([string]$recorded.executable_path,[string]$actual.executable_path)) {
                if (-not [StringComparer]::OrdinalIgnoreCase.Equals([IO.Path]::GetFullPath($path),[IO.Path]::GetFullPath($paths[$role]))) { return $false }
            }
        }
        return $true
    } catch { return $false }
}

function Wait-OwnedCutoverReadiness {
    param([string]$Root, [string]$RuntimeStatePath, [string]$PreviousRunId,
          [Parameter(Mandatory)][DateTime]$StartedAfterUtc, [Parameter(Mandatory)]$ExpectedManifest)
    $deadline = [DateTime]::UtcNow.AddSeconds(780)
    do {
        Start-Sleep -Milliseconds 500
        $healthy = $false; $startupFailure = $null
        try {
            $state = Get-Content -Encoding UTF8 -Raw -LiteralPath $RuntimeStatePath | ConvertFrom-Json
            $fresh = [IO.Path]::GetFullPath([string]$state.root) -eq $Root -and -not [string]::IsNullOrWhiteSpace([string]$state.run_id) -and [string]$state.run_id -ne $PreviousRunId
            $created=[DateTimeOffset]::MinValue; $daemonCreated=$state.daemon.creation_date
            if ($daemonCreated -is [DateTime] -or $daemonCreated -is [DateTimeOffset]) { $daemonCreated=$daemonCreated.ToUniversalTime().ToString('o') }
            $fresh = $fresh -and [DateTimeOffset]::TryParseExact([string]$daemonCreated,'o',[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::None,[ref]$created) -and $created.UtcDateTime -ge $StartedAfterUtc.ToUniversalTime()
            if ($fresh -and [string]$state.status -eq 'failed') {
                $startupFailure = [string]$state.error_message
                if ([string]::IsNullOrWhiteSpace($startupFailure)) { $startupFailure = 'The owned runtime reported a failed startup.' }
            }
            elseif ($fresh -and [string]$state.status -eq 'active') {
                $processes=@{}
                foreach ($role in @(Get-CutoverProcessRoles $ExpectedManifest)) {
                    $process=Get-Process -Id ([int]$state.$role.pid) -ErrorAction Stop
                    try { $processes[$role]=[pscustomobject]@{pid=$process.Id;has_exited=$process.HasExited;creation_date=$process.StartTime.ToUniversalTime().ToString('o');executable_path=$process.Path} }
                    finally { $process.Dispose() }
                }
                $installedNow=Get-Content -Encoding UTF8 -Raw -LiteralPath (Join-Path $Root 'config\install-manifest.json') | ConvertFrom-Json
                $healthy=Test-OwnedCutoverCandidateRun -Root $Root -State $state -PreviousRunId $PreviousRunId -StartedAfterUtc $StartedAfterUtc -ExpectedManifest $ExpectedManifest -InstalledManifest $installedNow -Processes $processes
            }
        } catch { $healthy = $false }
        if ($startupFailure) { throw "AgentMemory failed during cutover startup: $startupFailure" }
        if ($healthy) { return }
    } while ([DateTime]::UtcNow -lt $deadline)
    throw 'AgentMemory did not become healthy after cutover.'
}

function Write-CutoverOutcome {
    param($Installed, [string]$InstallManifestPath, $OriginalFailure, [string]$Phase,
        [string]$BackupRoot, [ValidateSet('automatic_rollback','rollback_failed','rollback_withheld')][string]$Outcome,
        [bool]$RestorationCompleted, [bool]$RuntimeReady, [bool]$RuntimeStopped, [string]$RestoreError = '')
    $record = [ordered]@{ outcome = $Outcome; phase = $Phase; backup_root = $BackupRoot
        original_error = $OriginalFailure.Exception.Message; original_error_id = $OriginalFailure.FullyQualifiedErrorId
        original_error_hresult = $OriginalFailure.Exception.HResult; restoration_completed = $RestorationCompleted
        runtime_ready = $RuntimeReady; runtime_stopped = $RuntimeStopped }
    if ($RestoreError) { $record.restore_error = $RestoreError }
    if ($OriginalFailure.Exception.Data.Contains('AgentMemoryEngineCopy')) {
        $record.engine_copy = $OriginalFailure.Exception.Data['AgentMemoryEngineCopy']
    }
    if ($Outcome -eq 'automatic_rollback' -and (-not $RestorationCompleted -or -not $RuntimeReady)) { throw 'Automatic rollback requires restoration and fresh readiness.' }
    Set-ObjectProperty -Object $Installed -Name 'cutover_failure' -Value ([pscustomobject]$record)
    if ($Outcome -ne 'automatic_rollback') {
        Set-ObjectProperty -Object $Installed -Name 'installation_status' -Value $(if ($Outcome -eq 'rollback_failed') {'rollback_failed'} else {'cutover_failed'})
    }
    try { Write-Utf8NoBom -Path $InstallManifestPath -Content ($Installed | ConvertTo-Json -Depth 14) }
    catch { throw "Cutover outcome could not be recorded. Original ($Phase): $($OriginalFailure.Exception.Message) Restore: $RestoreError State: $($_.Exception.Message)" }
}

function Invoke-RollbackRestoration {
    param([scriptblock]$Action, $OriginalFailure, [string]$Phase, [string]$BackupRoot,
        $Installed, [string]$InstallManifestPath)
    try { & $Action }
    catch {
        $restoreFailure = $_
        Set-ObjectProperty -Object $Installed -Name 'installation_status' -Value 'rollback_failed'
        $record = [ordered]@{
            outcome = 'rollback_failed'; phase = $Phase; backup_root = $BackupRoot
            original_error = $OriginalFailure.Exception.Message
            original_error_id = $OriginalFailure.FullyQualifiedErrorId; original_error_hresult = $OriginalFailure.Exception.HResult
            restoration_completed = $false; runtime_ready = $false
            restore_error = $restoreFailure.Exception.Message; runtime_stopped = $true
        }
        if ($OriginalFailure.Exception.Data.Contains('AgentMemoryEngineCopy')) {
            $record.engine_copy = $OriginalFailure.Exception.Data['AgentMemoryEngineCopy']
        }
        if ($restoreFailure.Exception.Data.Contains('AgentMemoryEngineCopy')) {
            $record.restore_engine_copy = $restoreFailure.Exception.Data['AgentMemoryEngineCopy']
        }
        Set-ObjectProperty -Object $Installed -Name 'cutover_failure' -Value ([pscustomobject]$record)
        $stateFailure = ''
        try { Write-Utf8NoBom -Path $InstallManifestPath -Content ($Installed | ConvertTo-Json -Depth 14) }
        catch { $stateFailure = " Failure-state write also failed: $($_.Exception.Message)" }
        throw "AgentMemory cutover failed; automatic rollback is incomplete and the owned runtime remains stopped. Preserve data and inspect $BackupRoot. Original ($Phase): $($OriginalFailure.Exception.Message) Restore: $($restoreFailure.Exception.Message)$stateFailure"
    }
}

function Set-ObjectProperty {
    param([Parameter(Mandatory = $true)]$Object, [Parameter(Mandatory = $true)][string]$Name, $Value)
    if ($null -ne $Object.PSObject.Properties[$Name]) {
        $Object.$Name = $Value
    }
    else {
        $Object | Add-Member -NotePropertyName $Name -NotePropertyValue $Value
    }
}

function Set-InstalledNodeIdentity {
    param([Parameter(Mandatory = $true)]$Manifest,
          [Parameter(Mandatory = $true)]$Identity,
          [Parameter(Mandatory = $true)][string]$NodePath)
    Assert-AgentMemoryInstallNodeIdentity -Identity $Identity -NodePath $NodePath
    Set-ObjectProperty -Object $Manifest -Name 'node_path' -Value $Identity.Path
    Set-ObjectProperty -Object $Manifest -Name 'node_version' -Value $Identity.Version
}

function ConvertTo-WindowsManifestPath {
    param([Parameter(Mandatory = $true)][string]$Path)
    return $Path.Replace('/', '\')
}

function Test-ExistingPackageMatchesRelease {
    param(
        [Parameter(Mandatory = $true)][string]$PackageRoot,
        [Parameter(Mandatory = $true)]$Manifest
    )

    $prefix = ([string]$Manifest.package_relative_path).TrimEnd('/', '\') + '/'
    $expected = [ordered]@{}
    foreach ($file in $Manifest.immutable_files) {
        $manifestPath = [string]$file.path
        if (-not $manifestPath.StartsWith($prefix, [System.StringComparison]::Ordinal)) { continue }
        $relative = ConvertTo-WindowsManifestPath -Path $manifestPath.Substring($prefix.Length)
        $expected[$relative] = [string]$file.sha256
    }

    $actualFiles = @(Get-ChildItem -Force -Recurse -File -LiteralPath $PackageRoot)
    if ($actualFiles.Count -ne $expected.Count) { return $false }
    foreach ($file in $actualFiles) {
        $relative = $file.FullName.Substring($PackageRoot.Length).TrimStart('\')
        if (-not $expected.Contains($relative)) { return $false }
        if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file.FullName).Hash -ne $expected[$relative]) { return $false }
    }
    return $true
}

function Initialize-CutoverAdapterFile {
    if ('AgentMemoryCutoverAdapterFile' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class AgentMemoryCutoverAdapterFile {
    [StructLayout(LayoutKind.Sequential)]
    struct Info {
        public uint attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME creation, access, write;
        public uint volume, sizeHigh, sizeLow, links, indexHigh, indexLow;
    }
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle h, out Info info);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern uint GetFinalPathNameByHandle(SafeFileHandle h, StringBuilder path, uint size, uint flags);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafeFileHandle CreateFile(string path, uint rights, uint share, IntPtr security, uint mode, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetFileInformationByHandle(SafeFileHandle h, int kind, ref byte value, uint size);

    public static FileStream OpenEngineFile(string path, bool write, bool allowWriter, string operation) {
        var handle = CreateFile(path, write ? 0xC0000000U : 0x80000000U, allowWriter ? 3U : 1U,
                                IntPtr.Zero, 3, 0x00200000, IntPtr.Zero);
        if (handle.IsInvalid) {
            int error = Marshal.GetLastWin32Error();
            handle.Dispose();
            throw new IOException("bin/iii.exe (" + operation + "): " + new Win32Exception(error).Message,
                                  unchecked((int)(0x80070000U | (uint)error)));
        }
        // An unsuccessful write must not leave a managed buffer for Dispose to replay.
        try { return new FileStream(handle, write ? FileAccess.ReadWrite : FileAccess.Read, write ? 1 : 4096); }
        catch { handle.Dispose(); throw; }
    }

    // Keep the physical identity for comparison; metadata-only access need not block a rename.
    public static SafeFileHandle OpenIdentityPin(string path) {
        var handle = CreateFile(path, 0, 3, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero);
        if (handle.IsInvalid) {
            int error = Marshal.GetLastWin32Error(); handle.Dispose();
            throw new IOException("bin/iii.exe (identity anchor): " + new Win32Exception(error).Message,
                                  unchecked((int)(0x80070000U | (uint)error)));
        }
        try { Identity(handle, path); return handle; }
        catch { handle.Dispose(); throw; }
    }

    public static string Identity(SafeFileHandle handle, string path) {
        Info info;
        if (!GetFileInformationByHandle(handle, out info)) throw new Win32Exception();
        var final = new StringBuilder(32768);
        uint n = GetFinalPathNameByHandle(handle, final, (uint)final.Capacity, 0);
        if (n == 0 || n >= final.Capacity) throw new IOException("Adapter file physical path unavailable.");
        string name = final.ToString();
        if (name.StartsWith(@"\\?\UNC\")) name = @"\\" + name.Substring(8);
        else if (name.StartsWith(@"\\?\")) name = name.Substring(4);
        if (info.links != 1 || (info.indexLow == 0 && info.indexHigh == 0) || (info.attributes & (uint)(FileAttributes.ReparsePoint|FileAttributes.Directory)) != 0 ||
            !string.Equals(name, Path.GetFullPath(path), StringComparison.OrdinalIgnoreCase))
            throw new IOException("Adapter file is shared or redirected: " + path);
        return info.volume + ":" + info.indexHigh + ":" + info.indexLow + ":" + info.creation.dwHighDateTime + ":" + info.creation.dwLowDateTime;
    }

    public static string Verify(FileStream file, string path, string sha) {
        string id = Identity(file.SafeFileHandle, path);
        file.Position = 0;
        using (var digest = SHA256.Create()) {
            if (!string.Equals(BitConverter.ToString(digest.ComputeHash(file)).Replace("-",""), sha, StringComparison.OrdinalIgnoreCase))
                throw new IOException("Adapter file content changed: " + path);
        }
        return id;
    }

    public static string CopyNew(string source, string path, string sha) {
        using (var input = File.OpenRead(source))
        using (var output = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None)) {
            input.CopyTo(output);
            output.Flush(true);
            return Verify(output, path, sha);
        }
    }

    public static void RemoveCreated(string path, string id, string sha) {
        // OPEN_EXISTING, OPEN_REPARSE_POINT, GENERIC_READ | DELETE, share read only.
        using (var h = CreateFile(path, 0x80010000, 1, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero)) {
            if (h.IsInvalid) throw new Win32Exception();
            using (var file = new FileStream(h, FileAccess.Read)) {
                if (Verify(file, path, sha) != id) throw new IOException("Adapter file identity changed: " + path);
                byte remove = 1;
                if (!SetFileInformationByHandle(h, 4, ref remove, 1)) throw new Win32Exception();
            }
        }
    }
}
'@
}

function Sync-CutoverEngineFile {
    param([string]$Source, [string]$Destination, [string]$SourceHash, [string]$ExpectedHash, [hashtable]$State,
        [ValidateSet('forward','restore')][string]$Direction = 'forward')
    if ($SourceHash -notmatch '^[0-9a-fA-F]{64}$' -or $ExpectedHash -notmatch '^[0-9a-fA-F]{64}$') { throw 'Missing cutover engine digest.' }
    Assert-AgentMemoryRetentionPath $Source
    Assert-AgentMemoryRetentionPath $Destination
    Initialize-CutoverAdapterFile
    $inputFile = $pin = $writer = $null
    $anchors = @{}
    $duration = [Diagnostics.Stopwatch]::StartNew()
    $failureToThrow = $null
    $retry = @{ clock = [Diagnostics.Stopwatch]::new(); cause = $null; attempts = 1; operation = 'pin_source_identity'
        deadline_before = $null; write_started = $false }
    $check = {
        param($next)
        if ($null -ne $retry.cause -and $retry.clock.ElapsedMilliseconds -ge 5000L) {
            $retry.deadline_before = $next
            throw $retry.cause
        }
    }
    $wait = {
        param($cause)
        $retry.clock.Start()
        $retry.cause = $cause
        $remaining = 5000L - $retry.clock.ElapsedMilliseconds
        if ($remaining -le 0) { $retry.deadline_before = $retry.operation; throw $cause }
        Start-Sleep -Milliseconds ([int][Math]::Min(200L, $remaining))
    }
    # Retry only a failed open. Neither identity/content verification nor copied bytes are replayed.
    $open = {
        param($path, $write, $allowWriter, $operation, $expectedId, $requirePriorIdentity)
        $retry.operation = $operation
        $retry.attempts = 0
        while ($true) {
            & $check $operation
            $retry.attempts++
            try { $file = [AgentMemoryCutoverAdapterFile]::OpenEngineFile($path, $write, $allowWriter, $operation) }
            catch {
                $cause = $_.Exception.GetBaseException()
                if ($cause.HResult -ne -2147024864 -and (-not $write -or $cause.HResult -ne -2147023672)) { throw $cause }
                $retry.clock.Start()
                $retry.cause = $cause
                if ($requirePriorIdentity -and -not $expectedId) { throw 'Installed cutover engine baseline unavailable before blocked read.' }
                if (-not $anchors.ContainsKey($path)) {
                    $anchor = [AgentMemoryCutoverAdapterFile]::OpenIdentityPin($path)
                    $anchors[$path] = $anchor
                    $anchorId = [AgentMemoryCutoverAdapterFile]::Identity($anchor, $path)
                    if ($expectedId -and $anchorId -cne $expectedId) { throw 'Installed cutover engine identity changed while blocked.' }
                }
                & $wait $cause
                continue
            }
            $retry.clock.Stop()
            $retry.cause = $null
            try {
                $openedId = [AgentMemoryCutoverAdapterFile]::Identity($file.SafeFileHandle, $path)
                if ($expectedId -and $openedId -cne $expectedId) { throw 'Cutover engine identity changed.' }
                if ($anchors.ContainsKey($path) -and [AgentMemoryCutoverAdapterFile]::Identity($anchors[$path], $path) -cne $openedId) { throw 'Cutover engine anchor identity changed.' }
            } catch {
                $openFailure = $_.Exception.GetBaseException()
                try { $file.Dispose() } catch {}
                throw $openFailure
            }
            return $file
        }
    }
    try {
        $sourceAnchor = [AgentMemoryCutoverAdapterFile]::OpenIdentityPin($Source)
        $anchors[$Source] = $sourceAnchor
        $sourceId = [AgentMemoryCutoverAdapterFile]::Identity($sourceAnchor, $Source)
        $inputFile = & $open $Source $false $false 'open_source' $sourceId $false
        $retry.operation = 'verify_source'
        $retry.attempts = 1
        [void][AgentMemoryCutoverAdapterFile]::Verify($inputFile, $Source, $SourceHash)
        $needsWrite = $SourceHash -ine $ExpectedHash
        $pin = & $open $Destination $false $needsWrite 'pin_installed' $State['id'] $true
        $retry.operation = 'verify_installed'
        $retry.attempts = 1
        $id = [AgentMemoryCutoverAdapterFile]::Verify($pin, $Destination, $ExpectedHash)
        $State['id'] = $id
        if ($needsWrite) {
            $writer = & $open $Destination $true $false 'open_installed_for_write' $id $false
            $retry.operation = 'verify_writer'
            $retry.attempts = 1
            if ([AgentMemoryCutoverAdapterFile]::Verify($writer, $Destination, $ExpectedHash) -cne $id) { throw 'Cutover engine changed before write.' }
            $retry.operation = 'truncate_installed'
            $retry.attempts = 0
            while ($true) {
                & $check 'truncate_installed'
                $retry.attempts++
                try { $writer.SetLength(0); $retry.write_started = $true; $retry.clock.Stop(); $retry.cause = $null; break }
                catch {
                    $cause = $_.Exception.GetBaseException()
                    if ($cause.HResult -ne -2147023672) { throw $cause }
                    & $wait $cause
                }
            }
            $inputFile.Position = 0
            $writer.Position = 0
            $retry.operation = 'copy'
            $retry.attempts = 1
            $inputFile.CopyTo($writer)
            $retry.operation = 'flush'
            $writer.Flush($true)
            $retry.operation = 'verify_result'
            [void][AgentMemoryCutoverAdapterFile]::Verify($writer, $Destination, $SourceHash)
        }
        $State['hash'] = $SourceHash
    } catch { $failureToThrow = $_.Exception.GetBaseException() }
    finally {
        foreach ($ownedHandle in (@($writer, $pin, $inputFile) + @($anchors.Values))) {
            if ($null -eq $ownedHandle) { continue }
            try { $ownedHandle.Dispose() }
            catch {
                if ($null -eq $failureToThrow) {
                    $failureToThrow = $_.Exception.GetBaseException()
                    $retry.operation = 'close_handles'
                    $retry.attempts = 1
                }
            }
        }
    }
    if ($null -ne $failureToThrow) {
        $failureToThrow.Data['AgentMemoryEngineCopy'] = @{
            path = 'bin/iii.exe'; direction = $Direction; operation = $retry.operation
            attempts = $retry.attempts; elapsed_ms = $duration.ElapsedMilliseconds
            write_started = $retry.write_started; deadline_before = $retry.deadline_before
        }
        throw $failureToThrow
    }
}

function Restore-CutoverEngineFile {
    param([string]$Root, [string]$BackupRoot, $Inventory, [hashtable]$State)
    if (-not $Inventory.Contains('bin/iii.exe')) { return }
    $backupHash = $Inventory['bin/iii.exe']
    $expectedHash = if ($State['hash']) { $State['hash'] } else { $backupHash }
    Sync-CutoverEngineFile (Join-Path $BackupRoot 'bin\iii.exe') (Join-Path $Root 'bin\iii.exe') $backupHash $expectedHash $State -Direction restore
}

function Copy-CutoverAdapterFile {
    param([string]$Root, [string]$Payload, $File, $Before, $Added, [hashtable]$EngineState = @{})
    $relative = [string]$File.path
    if ($relative -cnotmatch '^(scripts|src|bin|licenses)/' -or $relative -match '[:\\]|(^|/)\.{1,2}(/|$)|[. ](/|$)|//') {
        throw "Invalid adapter file path: $relative"
    }
    $destination = Join-Path $Root (ConvertTo-WindowsManifestPath $relative)
    $source = Join-Path $Payload (ConvertTo-WindowsManifestPath $relative)
    $parent = Split-Path -Parent $destination
    $ancestor = $parent
    while (-not [IO.Directory]::Exists($ancestor)) { $ancestor = Split-Path -Parent $ancestor }
    Assert-AgentMemoryRetentionPath $ancestor
    [void][IO.Directory]::CreateDirectory($parent)
    Assert-AgentMemoryRetentionPath $parent
    if ($Before.Contains($relative)) {
        Assert-AgentMemoryRetentionPath $destination
        if ($relative -ceq 'bin/iii.exe') {
            Sync-CutoverEngineFile $source $destination $File.sha256 $Before[$relative] $EngineState
            return
        }
        Copy-FileWhenChanged -Source $source -Destination $destination
        return
    }
    # Record attempted ownership before CreateNew. Unknown/partial/racing copies must be preserved.
    $entry = [pscustomobject]@{ path = $destination; sha256 = [string]$File.sha256; id = $null }
    $Added.Add($entry)
    Initialize-CutoverAdapterFile
    $entry.id = [AgentMemoryCutoverAdapterFile]::CopyNew($source, $destination, $entry.sha256)
}

function Undo-CutoverAdapterAdditions {
    param($Added)
    foreach ($entry in $Added) {
        if (-not $entry.id) { throw "Candidate adapter file ownership was not established: $($entry.path)" }
        Assert-AgentMemoryRetentionPath $entry.path
        [AgentMemoryCutoverAdapterFile]::RemoveCreated($entry.path, $entry.id, $entry.sha256)
        if (Test-Path -LiteralPath $entry.path) { throw "Candidate adapter path still exists: $($entry.path)" }
    }
}

function Copy-FileWhenChanged {
    param(
        [Parameter(Mandatory = $true)][string]$Source,
        [Parameter(Mandatory = $true)][string]$Destination
    )

    if (Test-Path -LiteralPath $Destination -PathType Leaf) {
        $sourceHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $Source).Hash
        $destinationHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $Destination).Hash
        if ($sourceHash -eq $destinationHash) { return }
    }
    Copy-Item -LiteralPath $Source -Destination $Destination -Force
}

function Move-PackageJunctionTargets {
    param(
        [Parameter(Mandatory = $true)][string]$SourceRoot,
        [Parameter(Mandatory = $true)][string]$DestinationRoot
    )

    $source = [System.IO.Path]::GetFullPath($SourceRoot).TrimEnd('\')
    $destination = [System.IO.Path]::GetFullPath($DestinationRoot).TrimEnd('\')
    $sourcePrefix = $source + [System.IO.Path]::DirectorySeparatorChar
    $destinationPrefix = $destination + [System.IO.Path]::DirectorySeparatorChar
    $junctions = @(
        Get-ChildItem -LiteralPath $destination -Recurse -Force -Attributes ReparsePoint |
            Where-Object { $_.LinkType -eq 'Junction' } |
            Sort-Object { $_.FullName.Length } -Descending
    )

    foreach ($junction in $junctions) {
        $targets = @($junction.Target)
        if ($targets.Count -ne 1) {
            throw "Package junction has an unexpected target count: $($junction.FullName)"
        }
        $sourceTarget = [System.IO.Path]::GetFullPath([string]$targets[0])
        if ($sourceTarget -ne $source -and -not $sourceTarget.StartsWith($sourcePrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "Package junction target escapes the release package: $($junction.FullName)"
        }
        $relativeTarget = if ([System.StringComparer]::OrdinalIgnoreCase.Equals($sourceTarget, $source)) {
            '.'
        } else {
            $sourceTarget.Substring($sourcePrefix.Length)
        }
        $destinationTarget = [System.IO.Path]::GetFullPath((Join-Path $destination $relativeTarget))
        if ($destinationTarget -ne $destination -and -not $destinationTarget.StartsWith($destinationPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "Relocated package junction target escapes the installed package: $($junction.FullName)"
        }
        if (-not (Test-Path -LiteralPath $destinationTarget -PathType Container)) {
            throw "Relocated package junction target is missing: $destinationTarget"
        }

        [System.IO.Directory]::Delete($junction.FullName)
        [void](New-Item -ItemType Junction -Path $junction.FullName -Target $destinationTarget)
    }
}

function Get-OwnedTaskRegistrations {
    param([Parameter(Mandatory = $true)][string]$Root)

    $registrations = @()
    foreach ($name in @('task-registration.json', 'watchdog-task-registration.json')) {
        $path = Join-Path $Root "config\$name"
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
        $registration = Get-Content -Encoding UTF8 -Raw -LiteralPath $path | ConvertFrom-Json
        $registrations += [pscustomobject]@{
            Name = $name
            TaskPath = [string]$registration.task_path
            TaskName = [string]$registration.task_name
        }
    }
    return @($registrations)
}

function Get-OwnedInstallSidForCutover {
    param([Parameter(Mandatory)][string]$Root,
          [Parameter(Mandatory)]$Installed,
          [Parameter(Mandatory)][object[]]$Registrations)

    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    if ($sid -notmatch '^S-1-\d+(?:-\d+)+$' -or
        ($Installed.schema_version -isnot [int] -and $Installed.schema_version -isnot [long]) -or $Installed.schema_version -ne 3) {
        throw 'Installation owner identity is unproven.'
    }
    $recordedSid = $Installed.PSObject.Properties['owner_sid']
    if ($recordedSid -and ($recordedSid.Value -isnot [string] -or $recordedSid.Value -cne $sid)) {
        throw 'Recorded installation owner SID differs from the current user.'
    }
    $owner = Get-Content -Encoding UTF8 -Raw -LiteralPath (Join-Path $Root '.agentmemory-install-owner.json') | ConvertFrom-Json
    Assert-AgentMemorySnapshotIdentityObjects -InstallRoot $Root -Nonce $Installed.install_nonce -Live $Installed -Owner $owner -SnapshotManifest $Installed -SnapshotOwner $owner
    if ($recordedSid) { return $sid }
    if ($Registrations.Count -ne 2) { throw 'Both managed task registrations are required to establish the installation owner.' }
    foreach ($name in @('task-registration.json', 'watchdog-task-registration.json')) {
        $registration = @($Registrations | Where-Object Name -CEQ $name)
        if ($registration.Count -ne 1) { throw 'Managed task registration identity is missing or ambiguous.' }
        [void](Get-OwnedTaskForCutover -Root $Root -Registration $registration[0])
    }
    return $sid
}

function Open-OwnedWatchdogLockForCutover {
    param([string]$Root, $Registration)
    $task = Get-OwnedTaskForCutover -Root $Root -Registration $Registration
    if ([string]$task.State -cne 'Ready') { throw 'The owned watchdog task is not Ready; cutover was withheld.' }
    $path = Join-Path $Root 'data\watchdog.lock'
    Assert-AgentMemoryRetentionPath (Split-Path -Parent $path)
    if (Test-Path -LiteralPath $path) { Assert-AgentMemoryRetentionPath $path }
    $held = $null
    try {
        try { $held = [IO.File]::Open($path, 'OpenOrCreate', 'ReadWrite', 'None') }
        catch { throw 'The owned watchdog lock is unavailable; cutover was withheld.' }
        Assert-AgentMemoryRetentionPath $path
        $task = Get-OwnedTaskForCutover -Root $Root -Registration $Registration
        if ([string]$task.State -cne 'Ready') { throw 'The owned watchdog task is not Ready; cutover was withheld.' }
        $result = $held; $held = $null
        return $result
    } finally { if ($held) { $held.Dispose() } }
}

function Stop-OwnedRuntimeForCutover {
    param(
        [Parameter(Mandatory = $true)][string]$Root,
        [Parameter(Mandatory = $true)][object[]]$Registrations,
        [hashtable]$WatchdogLease = $null
    )

    # Capture the original run before stop scripts or Job close can replace state.
    $runtimeStatePath = Join-Path $Root 'data\runtime-state.json'
    if (-not (Test-Path -LiteralPath $runtimeStatePath -PathType Leaf)) { throw 'Cannot confirm AgentMemory stop without the recorded runtime state.' }
    $runtimeState = Get-Content -Encoding UTF8 -Raw -LiteralPath $runtimeStatePath | ConvertFrom-Json
    if (-not $runtimeState.PSObject.Properties['run_id'] -or $runtimeState.run_id -isnot [string] -or [string]::IsNullOrWhiteSpace($runtimeState.run_id)) { throw 'Recorded run identity is missing; cutover was withheld.' }
    Import-Module ScheduledTasks -ErrorAction Stop
    $watchdogRegistrations = @($Registrations | Where-Object { $_.Name -eq 'watchdog-task-registration.json' })
    $watchStopScript = Join-Path $Root 'scripts\agentmemory-watch-stop.ps1'
    if ($watchdogRegistrations.Count -gt 0 -and -not (Test-Path -LiteralPath $watchStopScript -PathType Leaf)) {
        throw 'The owned watchdog stop entrypoint is missing; cutover was withheld.'
    }
    if ($watchdogRegistrations.Count -gt 1) { throw 'Watchdog registration is ambiguous; cutover was withheld.' }
    $watchdogLock = $null; $retained = $false
    if ($WatchdogLease) {
        if (-not $WatchdogLease.ContainsKey('root') -or -not $WatchdogLease.ContainsKey('handle') -or
            -not [StringComparer]::OrdinalIgnoreCase.Equals([IO.Path]::GetFullPath([string]$WatchdogLease.root).TrimEnd('\'),[IO.Path]::GetFullPath($Root).TrimEnd('\'))) { throw 'Watchdog lease root differs.' }
        [void]$WatchdogLease.Remove('stopped_run')
        $watchdogLock = $WatchdogLease.handle
        if ($watchdogLock) {
            if ($watchdogLock -isnot [IO.FileStream] -or -not $watchdogLock.CanRead) { throw 'Watchdog lease handle is unavailable.' }
            $retained = $true
        }
    }
    try {
        $watchdogStatePath = Join-Path $Root 'data\watchdog-state.json'
        if ($watchdogRegistrations.Count -gt 0 -and -not $watchdogLock -and -not (Test-Path -LiteralPath $watchdogStatePath -PathType Leaf)) {
            $watchdogLock = Open-OwnedWatchdogLockForCutover -Root $Root -Registration $watchdogRegistrations[0]
            if (Test-Path -LiteralPath $watchdogStatePath) { throw 'Watchdog state or task changed during the idle check; cutover was withheld.' }
        }
        if (-not $watchdogLock -and (Test-Path -LiteralPath $watchStopScript -PathType Leaf)) {
            & $watchStopScript -Root $Root -TimeoutSeconds 15
        }
        foreach ($registration in $watchdogRegistrations) { Wait-OwnedTaskReadyForCutover -Root $Root -Registration $registration }
        if ($watchdogRegistrations.Count -gt 0 -and -not $watchdogLock) {
            $watchdogLock = Open-OwnedWatchdogLockForCutover -Root $Root -Registration $watchdogRegistrations[0]
        }
        if ($WatchdogLease -and $watchdogLock) {
            $WatchdogLease.handle = $watchdogLock; $retained = $true
        }

        $stopScript = Join-Path $Root 'scripts\agentmemory-stop.ps1'
        $stopFailure = $null
        $alreadyInactive = $runtimeState.PSObject.Properties['status'] -and $runtimeState.status -ceq 'inactive'
        if (-not $alreadyInactive -and (Test-Path -LiteralPath $stopScript -PathType Leaf)) {
            try { & $stopScript -Root $Root -TimeoutSeconds 30 } catch { $stopFailure = $_ }
        }
        if ($stopFailure) { throw "Runtime stop is unconfirmed; preserving the daemon and engine. $($stopFailure.Exception.Message)" }
        # Port release and a successful stop command do not prove process exit.
        $deadline = [DateTime]::UtcNow.AddSeconds(15)
        try {
            do {
                $runExited = Test-AgentMemoryRecordedRunExited -RuntimeState $runtimeState -Probe { param($ProcessId) Get-AgentMemoryProcessIdentity -ProcessId $ProcessId }
                if ($runExited) { break }
                Start-Sleep -Milliseconds 250
            } while ([DateTime]::UtcNow -lt $deadline)
        } catch {
            if ($stopFailure) { throw "$($stopFailure.Exception.Message) Stop confirmation failed: $($_.Exception.Message)" }
            throw
        }
        if (-not $runExited) {
            if ($stopFailure) { throw $stopFailure }
            throw 'The recorded AgentMemory run did not exit before the stop confirmation timeout.'
        }
        $terminal = Get-Content -Encoding UTF8 -Raw -LiteralPath $runtimeStatePath | ConvertFrom-Json
        if (@('run_id','status','terminal_reason') | Where-Object { -not $terminal.PSObject.Properties[$_] -or $terminal.$_ -isnot [string] }) { throw 'Runtime clean-stop metadata is missing or incorrectly typed; cold cutover was withheld.' }
        if (-not $runtimeState.PSObject.Properties['run_id'] -or $terminal.run_id -cne $runtimeState.run_id -or $terminal.status -cne 'inactive' -or $terminal.terminal_reason -cnotin @('authenticated_external_stop','codex_desktop_window_absent')) { throw 'Runtime exited without a clean authenticated stop; cold cutover was withheld.' }
        foreach ($registration in @($Registrations | Where-Object { $_.Name -eq 'task-registration.json' })) {
            Wait-OwnedTaskReadyForCutover -Root $Root -Registration $registration
        }
        if ($null -ne $WatchdogLease) {
            $WatchdogLease.stopped_run = [pscustomobject]@{root=$Root;run_id=[string]$terminal.run_id;status=[string]$terminal.status;terminal_reason=[string]$terminal.terminal_reason;exited=$true}
        }
    } finally {
        if ($watchdogLock -and -not $retained) { $watchdogLock.Dispose() }
    }
}

function Wait-OwnedTaskReadyForCutover {
    param([Parameter(Mandatory = $true)][string]$Root, [Parameter(Mandatory = $true)]$Registration)
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    do {
        $task = Get-OwnedTaskForCutover -Root $Root -Registration $Registration
        if ([string]$task.State -ceq 'Ready') { return }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    throw 'The owned task did not finish normally; cutover was withheld without stopping it.'
}

function Get-OwnedTaskForCutover {
    param([Parameter(Mandatory = $true)][string]$Root, [Parameter(Mandatory = $true)]$Registration)
    $kind = switch ([string]$Registration.Name) {
        'task-registration.json' { 'daemon' }
        'watchdog-task-registration.json' { 'watchdog' }
        default { throw 'Unknown AgentMemory task registration.' }
    }
    $ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $ownerMarker = Get-Content -Encoding UTF8 -Raw -LiteralPath (Join-Path $Root '.agentmemory-install-owner.json') | ConvertFrom-Json
    $protectedRegistration = Get-Content -Encoding UTF8 -Raw -LiteralPath (Join-Path $Root "config\$($Registration.Name)") | ConvertFrom-Json
    Assert-AgentMemoryTaskRegistration -Root $Root -OwnerSid $ownerSid -InstallNonce ([string]$ownerMarker.install_nonce) -Kind $kind -Registration $protectedRegistration
    $task = Get-ScheduledTask -TaskPath ([string]$protectedRegistration.task_path) -TaskName ([string]$protectedRegistration.task_name) -ErrorAction Stop
    return Assert-AgentMemoryScheduledTaskOwnership -Root $Root -OwnerSid $ownerSid -InstallNonce ([string]$ownerMarker.install_nonce) -Kind $kind -Registration $protectedRegistration -Task $task
}

function Start-OwnedTasks {
    param([Parameter(Mandatory = $true)][string]$Root, [Parameter(Mandatory = $true)][object[]]$Registrations, [hashtable]$WatchdogLease = $null)

    Import-Module ScheduledTasks -ErrorAction Stop
    foreach ($registration in $Registrations) {
        $ownedTask = Get-OwnedTaskForCutover -Root $Root -Registration $registration
        if ($WatchdogLease -and $WatchdogLease.handle) {
            if (-not [StringComparer]::OrdinalIgnoreCase.Equals([IO.Path]::GetFullPath([string]$WatchdogLease.root).TrimEnd('\'),[IO.Path]::GetFullPath($Root).TrimEnd('\'))) { throw 'Watchdog lease root differs before task start.' }
            $WatchdogLease.handle.Dispose(); $WatchdogLease.handle = $null
        }
        Start-ScheduledTask -InputObject $ownedTask -ErrorAction Stop
    }
}

function ConvertTo-TomlBasicString {
    param([Parameter(Mandatory = $true)][string]$Value)
    return '"' + $Value.Replace('\', '\\').Replace('"', '\"') + '"'
}

function New-HookArtifacts {
    param(
        [Parameter(Mandatory = $true)][string]$Root,
        [Parameter(Mandatory = $true)]$Spec
    )
    $powerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $hookScript = Join-Path $Root 'scripts\agentmemory-hook.ps1'
    $command = '"' + $powerShell + '" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $hookScript + '" -ScriptName "codex-turn.mjs"'
    $commandWindows = "& '$powerShell' -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File '$hookScript' -ScriptName 'codex-turn.mjs'"

    $hookMap = [ordered]@{}
    $toml = New-Object System.Collections.Generic.List[string]
    $toml.Add('[features]')
    $toml.Add('hooks = true')
    $toml.Add('')
    $toml.Add('[hooks]')
    $toml.Add('windows_managed_dir = ' + (ConvertTo-TomlBasicString (Join-Path $Root 'scripts')))
    foreach ($event in $Spec.events) {
        $name = [string]$event.name
        $entry = [ordered]@{
            type = 'command'
            command = $command
            commandWindows = $commandWindows
            timeout = [int]$event.timeout_seconds
        }
        if ($event.PSObject.Properties.Name -contains 'additional_context_limit') {
            $entry.additionalContextLimit = [int]$event.additional_context_limit
        }
        $hookMap[$name] = @([ordered]@{ hooks = @($entry) })

        $toml.Add('')
        $toml.Add("[[hooks.$name]]")
        $toml.Add('')
        $toml.Add("[[hooks.$name.hooks]]")
        $toml.Add('type = "command"')
        $toml.Add('command = ' + (ConvertTo-TomlBasicString $command))
        $toml.Add('command_windows = ' + (ConvertTo-TomlBasicString $commandWindows))
        $toml.Add("timeout = $([int]$event.timeout_seconds)")
        if ($event.PSObject.Properties.Name -contains 'additional_context_limit') {
            $toml.Add("additionalContextLimit = $([int]$event.additional_context_limit)")
        }
    }
    return [pscustomobject]@{
        Toml = (($toml -join [Environment]::NewLine) + [Environment]::NewLine)
        Json = ([ordered]@{ description = [string]$Spec.description; hooks = $hookMap } | ConvertTo-Json -Depth 10)
    }
}

$release = [System.IO.Path]::GetFullPath($ReleaseRoot)
$root = [System.IO.Path]::GetFullPath($InstallRoot)
$workspace = [System.IO.Path]::GetFullPath($WorkspaceRoot)
$registry = [System.IO.Path]::GetFullPath($ProjectRegistry)
$node = [System.IO.Path]::GetFullPath($NodePath)
$managedRequirements = [System.IO.Path]::GetFullPath($ManagedRequirementsPath)
$releaseManifestPath = Join-Path $release 'release-manifest.json'
$payload = Join-Path $release 'payload'
$ownerPath = Join-Path $root '.agentmemory-install-owner.json'
$installManifestPath = Join-Path $root 'config\install-manifest.json'
$servicePorts = [pscustomobject]@{ rest = $RestPort; stream = $RestPort + 1; viewer = $RestPort + 2; mcp = $RestPort + 3; engine = $RestPort + 46023 }

if ($Fresh -and $ActivatePrepared) { throw 'Choose Fresh or ActivatePrepared.' }
if ($UpstreamPackageRoot -or $UpstreamDataDir -or $UpstreamRuntimeDir -or $UpstreamHome) {
    if (-not $UpstreamPackageRoot -or -not $UpstreamDataDir -or $Fresh -or $ActivatePrepared) { throw 'Upstream adoption needs both package and data directories and cannot be combined with Fresh or ActivatePrepared.' }
}
$automaticFresh = -not $Fresh -and -not $ActivatePrepared -and
    -not (Test-Path -LiteralPath $ownerPath) -and -not (Test-Path -LiteralPath $installManifestPath) -and
    (-not (Test-Path -LiteralPath $root) -or
        ((Test-Path -LiteralPath $root -PathType Container) -and @(Get-ChildItem -Force -LiteralPath $root).Count -eq 0))
if ($RetirementScopePath -and ($Fresh -or $ActivatePrepared -or $automaticFresh -or $MaintenancePlanPath)) {
    throw 'RetirementScopePath is only supported for managed automatic-retention updates, without MaintenancePlanPath.'
}
$requiredInputs = @($releaseManifestPath, $payload, $registry, $node)
if (-not $Fresh -and -not $automaticFresh) { $requiredInputs += @($ownerPath, $installManifestPath) }
foreach ($required in $requiredInputs) {
    if (-not (Test-Path -LiteralPath $required)) { throw "Required install input is missing: $required" }
}
if ($root.TrimEnd('\') -eq [System.IO.Path]::GetPathRoot($root).TrimEnd('\')) {
    throw 'InstallRoot cannot be a drive root.'
}

$releaseManifest = Get-Content -Encoding UTF8 -Raw -LiteralPath $releaseManifestPath | ConvertFrom-Json
$targetDataContract = Get-ManagedDataContractVersion -Manifest $releaseManifest
if ([string]$releaseManifest.product_id -ne 'agentmemory-codex-windows') {
    throw 'Release manifest product_id is not agentmemory-codex-windows.'
}
if ([string]$releaseManifest.downstream_version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$') {
    throw 'Release manifest downstream_version is invalid.'
}
foreach ($file in $releaseManifest.release_files) {
    $candidate = [System.IO.Path]::GetFullPath((Join-Path $release ([string]$file.path)))
    if (-not $candidate.StartsWith($release + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Release manifest path escapes release root: $($file.path)"
    }
    if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { throw "Release file is missing: $candidate" }
    $actualHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $candidate).Hash
    if ($actualHash -ne [string]$file.sha256) { throw "Release file hash mismatch: $($file.path)" }
}
foreach ($file in $releaseManifest.immutable_files) {
    $candidate = [System.IO.Path]::GetFullPath((Join-Path $payload ([string]$file.path)))
    if (-not $candidate.StartsWith($payload + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Release manifest path escapes payload: $($file.path)"
    }
    if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { throw "Release payload file is missing: $candidate" }
    $actualHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $candidate).Hash
    if ($actualHash -ne [string]$file.sha256) { throw "Release payload hash mismatch: $($file.path)" }
}

. (Join-Path $payload 'scripts\agentmemory-layout.ps1')
$installNodeIdentity = Open-AgentMemoryInstallNodeIdentity -NodePath $node
try {
if ($Fresh -or $ActivatePrepared -or $automaticFresh) {
    . (Join-Path $release 'Initialize-WindowsCodex.ps1')
    if ($UpstreamPackageRoot) {
        . (Join-Path $release 'Adopt-WindowsCodex.ps1')
        Invoke-UpstreamAdoption
        return
    }
    Invoke-FreshInstallation -Activate:$ActivatePrepared -Execute:$Execute
    if ($automaticFresh -and $Execute) {
        Invoke-FreshInstallation -Activate -Execute
        & (Join-Path $root 'scripts\agentmemory-mcp.ps1') -Root $root -ValidateOnly
        if ($LASTEXITCODE -ne 0) { throw 'Fresh installation was activated but its service validation failed.' }
    }
    if ($Execute -and ($automaticFresh -or $ActivatePrepared)) {
        $freshQualification = Join-Path (Split-Path -Parent $release) 'qualification.json'
        if ((Test-Path -LiteralPath $freshQualification -PathType Leaf) -and (Get-Content -LiteralPath $freshQualification -Raw | ConvertFrom-Json).PSObject.Properties['storage_lifecycle']) {
            if (-not $automaticFresh) {
                & (Join-Path $root 'scripts\agentmemory-mcp.ps1') -Root $root -ValidateOnly
                if ($LASTEXITCODE -ne 0) { throw 'Fresh private candidate service validation failed; source acceptance was withheld.' }
            }
            . (Join-Path $payload 'scripts\agentmemory-upgrade-retention.ps1')
            . (Join-Path $payload 'scripts\Complete-PackageCloseout.ps1')
            $sourceCloseout = Complete-AgentMemoryPrivatePackageCloseout -InstallRoot $root -ReleaseRoot $release
            $sourceCloseout | ConvertTo-Json -Depth 32
            if ($sourceCloseout.status -eq 'incomplete') { exit 1 }
        }
    }
    return
}

. (Join-Path $payload 'scripts\agentmemory-lifecycle.ps1')
. (Join-Path $payload 'scripts\agentmemory-upgrade-retention.ps1')
if ($UpstreamPackageRoot) { throw 'The target is already managed; update it without upstream adoption arguments.' }

$owner = Get-Content -Encoding UTF8 -Raw -LiteralPath $ownerPath | ConvertFrom-Json
$installedBytes = [IO.File]::ReadAllBytes($installManifestPath)
$installed = ConvertFrom-AgentMemoryCloseoutObjectJson ([Text.Encoding]::UTF8.GetString($installedBytes).TrimStart([char]0xfeff))
$metadataSha = [Security.Cryptography.SHA256]::Create()
try { $installedMetadataSha256 = [BitConverter]::ToString($metadataSha.ComputeHash($installedBytes)).Replace('-','') }
finally { $metadataSha.Dispose() }
Assert-AgentMemoryCloseoutMetadata -Manifest $installed -InstallRoot $root -Operation update
$retirementOptions = @{}
if ($RetirementScopePath) {
    $retirementScope = Read-AgentMemoryRetirementScope -Path $RetirementScopePath -InstallRoot $root
    $retirementOptions.AllowedRetirementPaths = @($retirementScope.allowed_paths)
}
$currentDataContract = Get-ManagedDataContractVersion -Manifest $installed
if ($targetDataContract -lt $currentDataContract) {
    throw "Runtime downgrade cannot read this installation's data contract ($currentDataContract). Restore a matching pre-upgrade data backup in a separately reviewed recovery operation."
}
if ($null -ne $installed.PSObject.Properties['installation_status'] -and [string]$installed.installation_status -eq 'prepared') {
    throw 'Use ActivatePrepared for a prepared first installation before updating it.'
}
if (-not $owner.install_nonce -or [string]$owner.install_nonce -ne [string]$installed.install_nonce) {
    throw 'The install owner and manifest nonce do not match.'
}
if ([System.IO.Path]::GetFullPath([string]$installed.install_root) -ne $root) {
    throw 'The existing install manifest does not own InstallRoot.'
}

$existingWorkspacePath = Join-Path $root 'config\codex-workspace.json'
$existingWorkspace = $null
$preservedCodexSourceRoot = $null
if (Test-Path -LiteralPath $existingWorkspacePath -PathType Leaf) {
    $existingWorkspace = Get-Content -Encoding UTF8 -Raw -LiteralPath $existingWorkspacePath | ConvertFrom-Json
    if ($existingWorkspace.PSObject.Properties['codex_source_root']) {
        if ($existingWorkspace.codex_source_root -isnot [string] -or $existingWorkspace.codex_source_root -notmatch '^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+(?:[\\/]|$))') {
            throw 'The configured Codex source root must be an absolute path.'
        }
        $preservedCodexSourceRoot = [System.IO.Path]::GetFullPath($existingWorkspace.codex_source_root)
    }
    if ($existingWorkspace.PSObject.Properties['local_qwen']) {
        [void](Get-AgentMemoryLocalQwenSettings -WorkspaceRoot $workspace -Settings $existingWorkspace.local_qwen -TrustedProfilePath (Join-Path $payload 'config\third-party-inputs.json'))
    }
    $previousWorkspaceRoot = [string]$existingWorkspace.workspace_root
    $explicitLauncher = $existingWorkspace.PSObject.Properties['local_qwen'] -and $existingWorkspace.local_qwen.PSObject.Properties['lifecycle_script']
    if (-not $explicitLauncher -and -not [string]::IsNullOrWhiteSpace($previousWorkspaceRoot)) {
        $localAIRelative = 'projects\local-ai\scripts\Invoke-LocalAI.ps1'
        $previousLocalAI = Join-Path $previousWorkspaceRoot $localAIRelative
        $targetLocalAI = Join-Path $workspace $localAIRelative
        if ((Test-Path -LiteralPath $previousLocalAI -PathType Leaf) -and
            -not (Test-Path -LiteralPath $targetLocalAI -PathType Leaf)) {
            throw "WorkspaceRoot would disconnect the existing LocalAI automatic startup integration. Preserve workspace root '$previousWorkspaceRoot' or restore the launcher at '$targetLocalAI' before updating."
        }
    }
}

$servicePorts = Get-AgentMemoryServicePorts -Root $root

$existingManagedCopy = Join-Path $root 'config\managed-requirements.toml'
if (Test-Path -LiteralPath $managedRequirements -PathType Leaf) {
    if (-not (Test-Path -LiteralPath $existingManagedCopy -PathType Leaf)) {
        throw 'Managed requirements exist but the owned predecessor copy is missing.'
    }
    $managedHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $managedRequirements).Hash
    $ownedHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $existingManagedCopy).Hash
    if ($managedHash -ne $ownedHash) {
        $candidateHookSpec = Get-Content -Encoding UTF8 -Raw -LiteralPath (Join-Path $payload 'config\hook-spec.json') | ConvertFrom-Json
        $candidateHookArtifacts = New-HookArtifacts -Root $root -Spec $candidateHookSpec
        $managedNormalizedHash = Get-NormalizedTextSha256 -Path $managedRequirements
        $candidateNormalizedHash = Get-NormalizedStringSha256 -Text $candidateHookArtifacts.Toml
        if ($managedNormalizedHash -ne $candidateNormalizedHash) {
            throw 'Managed requirements differ from both the owned predecessor and the exact release candidate; refusing to overwrite unrelated Codex policy.'
        }
    }
}

$newPackageRoot = [System.IO.Path]::GetFullPath((Join-Path $root ([string]$releaseManifest.package_relative_path)))
$reuseExistingPackage = $false
if (Test-Path -LiteralPath $newPackageRoot) {
    if (-not (Test-ExistingPackageMatchesRelease -PackageRoot $newPackageRoot -Manifest $releaseManifest)) {
        throw "The versioned package target exists but does not exactly match the release: $newPackageRoot"
    }
    $reuseExistingPackage = $true
}
$taskRegistrations = @(Get-OwnedTaskRegistrations -Root $root)
$hiddenLauncherRelative = 'bin\agentmemory-hidden-launcher.exe'
$hiddenLauncherPath = Join-Path $root $hiddenLauncherRelative
$hiddenLauncherSourcePath = Join-Path $root 'src\AgentMemoryHiddenLauncher.cs'
$expectedLauncherSourceHash = [string]$releaseManifest.adapter_source_hashes.hidden_launcher
$expectedNormalizedLauncherSourceHash = [string]$releaseManifest.adapter_source_hashes.hidden_launcher_normalized
$installedLauncherHash = [string]$installed.source_hashes.$hiddenLauncherRelative
$preserveHiddenLauncher = (
    $expectedLauncherSourceHash -match '^[A-Fa-f0-9]{64}$' -and
    $expectedNormalizedLauncherSourceHash -match '^[A-Fa-f0-9]{64}$' -and
    $installedLauncherHash -match '^[A-Fa-f0-9]{64}$' -and
    (Test-Path -LiteralPath $hiddenLauncherSourcePath -PathType Leaf) -and
    (Test-Path -LiteralPath $hiddenLauncherPath -PathType Leaf) -and
    (Get-NormalizedTextSha256 -Path $hiddenLauncherSourcePath) -eq $expectedNormalizedLauncherSourceHash.ToUpperInvariant() -and
    (Get-FileHash -Algorithm SHA256 -LiteralPath $hiddenLauncherPath).Hash -eq $installedLauncherHash.ToUpperInvariant()
)

$summary = [ordered]@{
    ready = $true
    execute = [bool]$Execute
    install_root = $root
    current_downstream_version = if ($installed.PSObject.Properties.Name -contains 'downstream_version') { [string]$installed.downstream_version } else { $null }
    target_downstream_version = [string]$releaseManifest.downstream_version
    current_version = [string]$installed.agentmemory_version
    target_version = [string]$releaseManifest.agentmemory_version
    target_package = $newPackageRoot
    reused_staged_package = $reuseExistingPackage
    preserve_existing_hidden_launcher = $preserveHiddenLauncher
    canonical_data = (Join-Path $root 'data')
    data_action = 'preserve'
    current_data_contract_version = $currentDataContract
    target_data_contract_version = $targetDataContract
}
if (-not $Execute) {
    $summary | ConvertTo-Json
    return
}

$previousReleaseManifest = ($installed | ConvertTo-Json -Depth 12 | ConvertFrom-Json)
$resumeUpgrade = $false
$recoveryBackupRoot = $null
if ($installed.PSObject.Properties['pending_upgrade_recovery'] -and $null -ne $installed.pending_upgrade_recovery) {
    $pending = $installed.pending_upgrade_recovery
    $recoveryBackupRoot = [IO.Path]::GetFullPath([string]$pending.backup_root)
    if ((Split-Path -Parent $recoveryBackupRoot) -ine (Join-Path $root 'backups/releases') -or
        (Split-Path -Leaf $recoveryBackupRoot) -notmatch '^[0-9]{8}T[0-9]{9}Z$') { throw 'Pending recovery root is not an owned direct release backup.' }
    $previousReleaseManifest = Read-AgentMemoryColdRecoveryDirectory -Path $recoveryBackupRoot -Nonce $installed.install_nonce
    if ($previousReleaseManifest.release_revision -cne $pending.release_revision) { throw 'Pending predecessor revision changed.' }
    $resumeUpgrade = $true
}
$backupId = [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ')
$backupRoot = Join-Path $root "backups\releases\$backupId"
if (Test-Path -LiteralPath $backupRoot) { throw 'Release backup destination already exists.' }
Assert-AgentMemoryInstallNodeIdentity -Identity $installNodeIdentity -NodePath $node
$generatedTransientBackup = $null
$distinctRevision = [string]$previousReleaseManifest.release_revision -cne [string]$releaseManifest.release_revision
$cutoverLock = $null
$cutoverWatchdogLease = @{ root = $root; handle = $null }
$addedAdapterFiles = [Collections.Generic.List[object]]::new()
$engineState = @{}
$installedEnginePin = $null
$cutoverTouched = $false
$candidateStartAttempted = $false
$cutoverPhase = 'stop-and-backup'
try {
    $cutoverLock = [IO.File]::Open((Join-Path $root 'data\startup.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    if ((Get-FileHash -LiteralPath $installManifestPath -Algorithm SHA256).Hash -ine $installedMetadataSha256) { throw 'Installation metadata changed before owned cutover.' }
    Assert-AgentMemoryCloseoutMetadata -Manifest $installed -InstallRoot $root -Operation update
    $cutoverOwnerSid = Get-OwnedInstallSidForCutover -Root $root -Installed $installed -Registrations $taskRegistrations
    $installedEnginePath = Join-Path $root 'bin\iii.exe'
    if (Test-Path -LiteralPath $installedEnginePath -PathType Leaf) {
        Initialize-CutoverAdapterFile
        $installedEnginePin = [AgentMemoryCutoverAdapterFile]::OpenIdentityPin($installedEnginePath)
        $engineState['id'] = [AgentMemoryCutoverAdapterFile]::Identity($installedEnginePin, $installedEnginePath)
    }
    Stop-OwnedRuntimeForCutover -Root $root -Registrations $taskRegistrations -WatchdogLease $cutoverWatchdogLease
    $stoppedRunProof = $cutoverWatchdogLease.stopped_run
    try {
        New-AgentMemoryExclusiveBackupDirectory -Path $backupRoot
        $backupCreationTicks = (Get-Item -LiteralPath $backupRoot -Force).CreationTimeUtc.Ticks
    } catch {
        $allocationFailure = $_
        try {
            if ((Get-FileHash -LiteralPath $installManifestPath -Algorithm SHA256).Hash -ine $installedMetadataSha256) { throw 'Installation metadata changed before unchanged predecessor restart.' }
            $runtimeStatePath = Join-Path $root 'data\runtime-state.json'
            $restartState = Get-Content -Encoding UTF8 -Raw -LiteralPath $runtimeStatePath | ConvertFrom-Json
            if (@('run_id','status','terminal_reason') | Where-Object { -not $restartState.PSObject.Properties[$_] -or $restartState.$_ -isnot [string] }) { throw 'Stopped run metadata is missing or incorrectly typed; restart withheld.' }
            if ($null -eq $stoppedRunProof -or $stoppedRunProof.run_id -isnot [string] -or [string]::IsNullOrWhiteSpace($stoppedRunProof.run_id) -or
                $stoppedRunProof.root -cne $root -or $stoppedRunProof.exited -cne $true -or $stoppedRunProof.status -cne 'inactive' -or
                $stoppedRunProof.terminal_reason -cnotin @('authenticated_external_stop','codex_desktop_window_absent') -or
                $restartState.run_id -cne $stoppedRunProof.run_id -or $restartState.status -cne $stoppedRunProof.status -or
                $restartState.terminal_reason -cne $stoppedRunProof.terminal_reason) { throw 'Stopped run identity or clean terminal state changed; restart withheld.' }
            $previousRunId = $stoppedRunProof.run_id
            $restartAfterUtc = [DateTime]::UtcNow
            Start-OwnedTasks -Root $root -Registrations $taskRegistrations -WatchdogLease $cutoverWatchdogLease
            Wait-OwnedCutoverReadiness -Root $root -RuntimeStatePath $runtimeStatePath -PreviousRunId $previousRunId -StartedAfterUtc $restartAfterUtc -ExpectedManifest $installed
        } catch {
            throw "Release backup allocation failed; unchanged predecessor restart is unconfirmed. Preserve $backupRoot. Allocation: $($allocationFailure.Exception.Message) Restart: $($_.Exception.Message)"
        }
        throw "Release backup allocation failed; unchanged predecessor restarted with fresh readiness. Preserve any partial allocation at $backupRoot. Allocation: $($allocationFailure.Exception.Message)"
    }
    $generatedBackupFiles=New-AgentMemoryColdRecovery -InstallRoot $root -BackupRoot $backupRoot -PreviousManifest $installed -IncludeData:($distinctRevision -and -not $resumeUpgrade) -ManagedRequirementsPath $managedRequirements -PassThru
    if ($generatedBackupFiles.Contains('bin/iii.exe') -ne ($null -ne $installedEnginePin)) {
        throw 'Installed engine presence changed during cold backup.'
    }
    if ($installedEnginePin) {
        $currentEnginePin = [AgentMemoryCutoverAdapterFile]::OpenIdentityPin($installedEnginePath)
        try {
            if ([AgentMemoryCutoverAdapterFile]::Identity($currentEnginePin, $installedEnginePath) -cne $engineState['id'] -or
                [AgentMemoryCutoverAdapterFile]::Identity($installedEnginePin, $installedEnginePath) -cne $engineState['id']) {
                throw 'Installed engine identity changed during cold backup.'
            }
        } finally { $currentEnginePin.Dispose() }
    }
    if ($RetirementScopePath -and (-not $distinctRevision -or $resumeUpgrade)) {
        $generatedTransientBackup=[pscustomobject]@{path=$backupRoot;creation_ticks=$backupCreationTicks;inventory=$generatedBackupFiles}
        Assert-AgentMemoryGeneratedTransientBackup -InstallRoot $root -Path $backupRoot -Proof $generatedTransientBackup -Manifest $installed
    }
    $runtimeStatePath = Join-Path $root 'data\runtime-state.json'
    $previousRunId = $null
    try {
        $previousRuntimeState = Get-Content -Encoding UTF8 -Raw -LiteralPath $runtimeStatePath | ConvertFrom-Json
        $previousRunId = [string]$previousRuntimeState.run_id
    }
    catch {}

    if ($distinctRevision) {
        if (-not $resumeUpgrade) { $recoveryBackupRoot = $backupRoot }
        Set-ObjectProperty -Object $installed -Name 'pending_upgrade_recovery' -Value ([pscustomobject]@{ backup_root = $recoveryBackupRoot; release_revision = $previousReleaseManifest.release_revision })
    }
    $cutoverTouched = $true
    Set-ObjectProperty -Object $installed -Name 'data_contract_version' -Value $targetDataContract
    Set-ObjectProperty -Object $installed -Name 'owner_sid' -Value $cutoverOwnerSid
    Set-ObjectProperty -Object $installed -Name 'installation_status' -Value 'cutover'
    Write-Utf8NoBom -Path $installManifestPath -Content ($installed | ConvertTo-Json -Depth 12)
    $packageSource = [System.IO.Path]::GetFullPath((Join-Path $payload ([string]$releaseManifest.package_relative_path)))
    $cutoverPhase = 'copy-package'
    if (-not $reuseExistingPackage) {
        [void][System.IO.Directory]::CreateDirectory((Split-Path -Parent $newPackageRoot))
        $robocopy = Join-Path $env:SystemRoot 'System32\robocopy.exe'
        # pnpm deploy uses package-internal junctions. Preserve their compact
        # topology, then relocate their absolute targets into the install root.
        & $robocopy $packageSource $newPackageRoot /E /SL /SJ /COPY:DAT /DCOPY:DAT /R:1 /W:1 /NFL /NDL /NJH /NJS /NP
        $copyExit = $LASTEXITCODE
        if ($copyExit -ge 8) { throw "Versioned package copy failed with robocopy exit code $copyExit." }
        Move-PackageJunctionTargets -SourceRoot $packageSource -DestinationRoot $newPackageRoot
        if (-not (Test-ExistingPackageMatchesRelease -PackageRoot $newPackageRoot -Manifest $releaseManifest)) {
            throw 'The copied versioned package does not exactly match the release manifest.'
        }
    }
    $cutoverPhase = 'copy-adapter'
    foreach ($file in $releaseManifest.immutable_files) {
        $relative = [string]$file.path
        if ($relative -cnotmatch '^(scripts|src|bin|licenses)/') { continue }
        if ($preserveHiddenLauncher -and $relative -ieq 'bin/agentmemory-hidden-launcher.exe') { continue }
        Copy-CutoverAdapterFile -Root $root -Payload $payload -File $file -Before $generatedBackupFiles -Added $addedAdapterFiles -EngineState $engineState
    }
    foreach ($name in @('iii-config.yaml', 'hook-spec.json', 'third-party-inputs.json', 'upstream-source.json', 'mcp-launcher-environment.json')) {
        Copy-Item -LiteralPath (Join-Path $payload "config\$name") -Destination (Join-Path $root "config\$name") -Force
    }

    $cutoverPhase = 'write-install-config'
    $workspaceConfig = [ordered]@{ schema_version = 1; workspace_root = $workspace; project_registry = $registry }
    if ($existingWorkspace) {
        foreach ($property in $existingWorkspace.PSObject.Properties) {
            if ($property.Name -notin @('schema_version', 'workspace_root', 'project_registry')) { $workspaceConfig[$property.Name] = $property.Value }
        }
    }
    if ($null -ne $preservedCodexSourceRoot) { $workspaceConfig.codex_source_root = $preservedCodexSourceRoot }
    Write-Utf8NoBom -Path (Join-Path $root 'config\codex-workspace.json') -Content ($workspaceConfig | ConvertTo-Json -Depth 6)
    $hookSpec = Get-Content -Encoding UTF8 -Raw -LiteralPath (Join-Path $root 'config\hook-spec.json') | ConvertFrom-Json
    $hookArtifacts = New-HookArtifacts -Root $root -Spec $hookSpec
    Write-Utf8NoBom -Path (Join-Path $root 'config\managed-requirements.toml') -Content $hookArtifacts.Toml
    Write-Utf8NoBom -Path (Join-Path $root 'config\codex-hooks.json') -Content $hookArtifacts.Json
    Write-Utf8NoBom -Path $managedRequirements -Content $hookArtifacts.Toml

    Set-ObjectProperty -Object $installed -Name 'product' -Value ([string]$releaseManifest.product)
    Set-ObjectProperty -Object $installed -Name 'product_id' -Value ([string]$releaseManifest.product_id)
    Set-ObjectProperty -Object $installed -Name 'downstream_version' -Value ([string]$releaseManifest.downstream_version)
    Set-ObjectProperty -Object $installed -Name 'agentmemory_version' -Value ([string]$releaseManifest.agentmemory_version)
    Set-ObjectProperty -Object $installed -Name 'release_revision' -Value ([string]$releaseManifest.release_revision)
    Set-ObjectProperty -Object $installed -Name 'package_relative_path' -Value ([string]$releaseManifest.package_relative_path)
    Set-InstalledNodeIdentity -Manifest $installed -Identity $installNodeIdentity -NodePath $node
    Set-ObjectProperty -Object $installed -Name 'verified_at_utc' -Value ([DateTime]::UtcNow.ToString('o'))
    Set-ObjectProperty -Object $installed -Name 'release_manifest_sha256' -Value ((Get-FileHash -Algorithm SHA256 -LiteralPath $releaseManifestPath).Hash)
    Set-ObjectProperty -Object $installed -Name 'preserved_existing_hidden_launcher' -Value $preserveHiddenLauncher
    if ($null -ne $installed.security) {
        Set-ObjectProperty -Object $installed.security -Name 'external_llm' -Value 'loopback-only local Qwen enabled for typed graph extraction; remote fallback disabled'
        Set-ObjectProperty -Object $installed.security -Name 'automatic_graph_extraction' -Value $true
        Set-ObjectProperty -Object $installed.security -Name 'graph_extraction_mode' -Value 'keyless structural extraction plus exact-provenance local-Qwen typed extraction'
        Set-ObjectProperty -Object $installed.security -Name 'mcp_tool_approval' -Value 'Codex UI approval remains approve for the single complete AgentMemory MCP registration'
        Set-ObjectProperty -Object $installed.security -Name 'mcp_transport' -Value "shared Streamable HTTP on http://127.0.0.1:$($servicePorts.mcp)/mcp; hidden stdio launcher retained for compatibility"
        Set-ObjectProperty -Object $installed.security -Name 'mcp_authentication' -Value 'local OAuth dynamic client registration with S256 PKCE and explicit consent; bearer is domain-separated from the DPAPI backend secret'
        Set-ObjectProperty -Object $installed.security -Name 'mcp_fail_closed' -Value $true
    }
    $sourceHashes = [ordered]@{}
    foreach ($file in $releaseManifest.immutable_files) {
        $sourceHashes[(ConvertTo-WindowsManifestPath -Path ([string]$file.path))] = [string]$file.sha256
    }
    if ($preserveHiddenLauncher) {
        $sourceHashes[$hiddenLauncherRelative] = (Get-FileHash -Algorithm SHA256 -LiteralPath $hiddenLauncherPath).Hash
    }
    Set-ObjectProperty -Object $installed -Name 'source_hashes' -Value $sourceHashes
    Set-ObjectProperty -Object $installed -Name 'installation_status' -Value 'activated'
    Set-ObjectProperty -Object $installed -Name 'schema_version' -Value 3
    Set-ObjectProperty -Object $installed -Name 'status' -Value 'active'
    Write-Utf8NoBom -Path $installManifestPath -Content ($installed | ConvertTo-Json -Depth 12)
    $legacyInstallStatePath = Join-Path $root 'config\install-state.json'
    if (Test-Path -LiteralPath $legacyInstallStatePath -PathType Leaf) {
        Remove-Item -LiteralPath $legacyInstallStatePath -Force
    }

    $cutoverPhase = 'start-candidate'
    Assert-AgentMemoryInstallNodeIdentity -Identity $installNodeIdentity -NodePath $node
    $candidateStartAttempted = $true
    $candidateStartedAfterUtc = [DateTime]::UtcNow
    Start-OwnedTasks -Root $root -Registrations $taskRegistrations -WatchdogLease $cutoverWatchdogLease

    # The scheduled daemon runs in the interactive user's DPAPI context and
    # writes active state only after authenticated loopback health succeeds.
    # The installer may run under an elevated/sandbox token that cannot decrypt
    # that CurrentUser secret, so consume the daemon's fresh readiness result.
    # Covers observed daemon bootstrap (240s), bounded engine cold-start (300s),
    # worker recovery/readiness (180s), and dispatch/cleanup (60s).
    Wait-OwnedCutoverReadiness -Root $root -RuntimeStatePath $runtimeStatePath -PreviousRunId $previousRunId -StartedAfterUtc $candidateStartedAfterUtc -ExpectedManifest $installed

    $summary.backup_root = $backupRoot
    $summary.healthy = $true
}
catch {
    $failure = $_
    if (-not $cutoverLock -or -not $cutoverTouched) { throw $failure }
    try { Stop-OwnedRuntimeForCutover -Root $root -Registrations $taskRegistrations -WatchdogLease $cutoverWatchdogLease } catch {
        Write-CutoverOutcome -Installed $installed -InstallManifestPath $installManifestPath -OriginalFailure $failure -Phase $cutoverPhase -BackupRoot $backupRoot -Outcome 'rollback_withheld' -RestorationCompleted $false -RuntimeReady $false -RuntimeStopped $false -RestoreError $_.Exception.Message
        throw "Cutover failed and runtime stop is unconfirmed; no predecessor files were restored. Preserve data and inspect $backupRoot. $($failure.Exception.Message) Stop: $($_.Exception.Message)"
    }
    if ($candidateStartAttempted -or $targetDataContract -gt $currentDataContract) {
        Write-CutoverOutcome -Installed $installed -InstallManifestPath $installManifestPath -OriginalFailure $failure -Phase $cutoverPhase -BackupRoot $backupRoot -Outcome 'rollback_withheld' -RestorationCompleted $false -RuntimeReady $false -RuntimeStopped $true
        throw "Cutover failed after a data-contract transition or candidate start. Automatic rollback was withheld; canonical data and candidate files were preserved and the owned runtime stopped. Complete or repair a compatible release, or review recovery using $backupRoot. $($failure.Exception.Message)"
    }
    Invoke-RollbackRestoration -OriginalFailure $failure -Phase $cutoverPhase -BackupRoot $backupRoot -Installed $installed -InstallManifestPath $installManifestPath -Action {
    Restore-CutoverEngineFile $root $backupRoot $generatedBackupFiles $engineState
    Undo-CutoverAdapterAdditions $addedAdapterFiles
    $scriptsBackup = Join-Path $backupRoot 'scripts'
    if (Test-Path -LiteralPath $scriptsBackup) {
        Copy-Item -Path (Join-Path $scriptsBackup '*') -Destination (Join-Path $root 'scripts') -Recurse -Force
    }
    $binBackup = Join-Path $backupRoot 'bin'
    if (Test-Path -LiteralPath $binBackup) {
        foreach ($file in @(Get-ChildItem -File -LiteralPath $binBackup)) {
            if ($preserveHiddenLauncher -and $file.Name -eq 'agentmemory-hidden-launcher.exe') { continue }
            if ($file.Name -ieq 'iii.exe') { continue }
            Copy-FileWhenChanged -Source $file.FullName -Destination (Join-Path $root "bin\$($file.Name)")
        }
    }
    $srcBackup = Join-Path $backupRoot 'src'
    $licensesBackup = Join-Path $backupRoot 'licenses'
    if (Test-Path -LiteralPath $licensesBackup) {
        Copy-Item -Path (Join-Path $licensesBackup '*') -Destination (Join-Path $root 'licenses') -Recurse -Force
    }
    if (Test-Path -LiteralPath $srcBackup) {
        Copy-Item -Path (Join-Path $srcBackup '*') -Destination (Join-Path $root 'src') -Recurse -Force
    }
    foreach ($relative in @('config\iii-config.yaml', 'config\hook-spec.json', 'config\third-party-inputs.json', 'config\upstream-source.json', 'config\mcp-launcher-environment.json', 'config\codex-workspace.json', 'config\codex-hooks.json', 'config\managed-requirements.toml', 'config\install-manifest.json', 'config\install-state.json')) {
        $backup = Join-Path $backupRoot $relative
        if (Test-Path -LiteralPath $backup -PathType Leaf) {
            Copy-Item -LiteralPath $backup -Destination (Join-Path $root $relative) -Force
        }
        elseif (Test-Path -LiteralPath (Join-Path $root $relative) -PathType Leaf) {
            Remove-Item -LiteralPath (Join-Path $root $relative) -Force
        }
    }
    $requirementsBackup = Join-Path $backupRoot 'requirements.toml'
    if (Test-Path -LiteralPath $requirementsBackup -PathType Leaf) {
        Copy-Item -LiteralPath $requirementsBackup -Destination $managedRequirements -Force
    }
    }
    $restored = Get-Content -Encoding UTF8 -Raw -LiteralPath $installManifestPath | ConvertFrom-Json
    try {
        $restoredStartedAfterUtc = [DateTime]::UtcNow
        Start-OwnedTasks -Root $root -Registrations $taskRegistrations -WatchdogLease $cutoverWatchdogLease
        Wait-OwnedCutoverReadiness -Root $root -RuntimeStatePath $runtimeStatePath -PreviousRunId $previousRunId -StartedAfterUtc $restoredStartedAfterUtc -ExpectedManifest $restored
    } catch {
        $restartFailure = $_.Exception.Message; $stopped = $false
        try { Stop-OwnedRuntimeForCutover -Root $root -Registrations $taskRegistrations -WatchdogLease $cutoverWatchdogLease; $stopped = $true } catch { $restartFailure += " Stop unconfirmed: $($_.Exception.Message)" }
        Write-CutoverOutcome -Installed $restored -InstallManifestPath $installManifestPath -OriginalFailure $failure -Phase $cutoverPhase -BackupRoot $backupRoot -Outcome 'rollback_failed' -RestorationCompleted $true -RuntimeReady $false -RuntimeStopped $stopped -RestoreError $restartFailure
        throw "Cutover failed; predecessor files restored but restart failed. Original ($cutoverPhase): $($failure.Exception.Message) Restore: $restartFailure"
    }
    Write-CutoverOutcome -Installed $restored -InstallManifestPath $installManifestPath -OriginalFailure $failure -Phase $cutoverPhase -BackupRoot $backupRoot -Outcome 'automatic_rollback' -RestorationCompleted $true -RuntimeReady $true -RuntimeStopped $false
    throw "AgentMemory cutover failed; owned predecessor files restored and fresh readiness confirmed. Backup: $backupRoot. Original ($cutoverPhase): $($failure.Exception.Message)"
}
finally {
    if ($installedEnginePin) { $installedEnginePin.Dispose() }
    if ($cutoverWatchdogLease.handle) { $cutoverWatchdogLease.handle.Dispose(); $cutoverWatchdogLease.handle = $null }
    if ($cutoverLock) { $cutoverLock.Dispose() }
}

# Retirement runs only after candidate readiness and independently of rollback.
$summary.backup_archive = $null
$summary.backup_compacted = $false
$summary.backup_archive_reused = $false
$summary.backup_archive_created = $false
$summary.release_backup_closeout = [ordered]@{ status = 'incomplete'; recycled = @() }
$maintenanceHelper = Join-Path $payload 'scripts\Complete-ReleaseBackupReview.ps1'
try {
    . $maintenanceHelper
    if ($distinctRevision) {
        $coldRecovery = Read-AgentMemoryColdRecoveryDirectory -Path $recoveryBackupRoot -Nonce $installed.install_nonce
        foreach ($name in @('release_revision', 'data_contract_version', 'package_relative_path')) {
            if ($coldRecovery.$name -cne $previousReleaseManifest.$name) { throw 'Cold recovery differs from the actual predecessor; compaction was withheld.' }
        }
        $compaction = Compress-CompletedReleaseBackup -InstallRoot $root -BackupRoot $recoveryBackupRoot -CreationTicks (Get-Item -LiteralPath $recoveryBackupRoot -Force).CreationTimeUtc.Ticks
        $summary.backup_archive = $compaction.archive
        $summary.backup_compacted = $compaction.compacted
        $summary.backup_archive_reused = $compaction.reused_archive
        $summary.backup_archive_created = $compaction.created_archive
        if (-not $compaction.compacted) { throw $compaction.error }
        [void](Read-AgentMemoryRecoveryArchive -Path $compaction.archive -Nonce $installed.install_nonce -RequireComplete)
        $retention = [pscustomobject]@{
            schema_version = 1
            immediate_predecessor = [pscustomobject]@{
                release_revision = $previousReleaseManifest.release_revision
                data_contract_version = $previousReleaseManifest.data_contract_version
                package_relative_path = $previousReleaseManifest.package_relative_path
            }
            recovery_archive = $compaction.archive
            recovery_sha256 = (Get-FileHash -LiteralPath $compaction.archive -Algorithm SHA256).Hash
        }
        if ($installed.PSObject.Properties['upgrade_retention'] -and $installed.upgrade_retention.PSObject.Properties['pinned_paths']) {
            $retention | Add-Member -NotePropertyName 'pinned_paths' -NotePropertyValue @($installed.upgrade_retention.pinned_paths)
        }
        if ($installed.PSObject.Properties['upgrade_retention'] -and $installed.upgrade_retention.PSObject.Properties['source_preservations']) {
            $retention | Add-Member -NotePropertyName 'source_preservations' -NotePropertyValue @($installed.upgrade_retention.source_preservations)
        }
        Set-ObjectProperty -Object $installed -Name 'upgrade_retention' -Value $retention
        $installed.PSObject.Properties.Remove('pending_upgrade_recovery')
        Write-Utf8NoBom -Path $installManifestPath -Content ($installed | ConvertTo-Json -Depth 12)
        $summary.backup_root = if (Test-Path -LiteralPath $backupRoot) { $backupRoot } else { $null }
    }
    if ($installed.PSObject.Properties['upgrade_retention']) {
        $previousForReview = $installed.upgrade_retention.immediate_predecessor
        $summary.release_backup_retention_review = Get-ReleaseBackupRetentionReview -InstallRoot $root -CurrentManifest $installed -PreviousManifest $previousForReview
        if ($MaintenancePlanPath) {
            $summary.release_backup_closeout = Complete-ReleaseBackupReview -InstallRoot $root -Review $summary.release_backup_retention_review -DecisionPath $MaintenancePlanPath -Execute
        } else {
            $summary.release_backup_closeout = Complete-AgentMemoryAutomaticRetention -InstallRoot $root -CurrentManifest $installed -TransientBackup:$(if ($distinctRevision -and -not $resumeUpgrade) { '' } else { $backupRoot }) -GeneratedTransientBackup $generatedTransientBackup @retirementOptions
            if ($summary.release_backup_closeout.status -eq 'disposed') {
                $reviewPins = @()
                if ($installed.upgrade_retention.PSObject.Properties['pinned_paths']) { $reviewPins = @($installed.upgrade_retention.pinned_paths) }
                $summary.release_backup_retention_review = Get-ReleaseBackupRetentionReview -InstallRoot $root -CurrentManifest $installed -PreviousManifest $previousForReview -RecoveryPackagePins $reviewPins -RecoveryPinsReviewed
            }
        }
        if ((-not $distinctRevision -or $resumeUpgrade) -and -not (Test-Path -LiteralPath $backupRoot)) { $summary.backup_root = $null }
    } else {
        # A same-revision reinstall before the first upgrade has no predecessor to infer.
        $protected = @((Join-Path $root 'data'),(Join-Path $root 'config'),(Split-Path -Parent $newPackageRoot))
        if ($RetirementScopePath) { Assert-AgentMemoryGeneratedTransientBackup -InstallRoot $root -Path $backupRoot -Proof $generatedTransientBackup -Manifest $installed }
        $recycled = Invoke-AgentMemoryRetentionRecycle -Path $backupRoot -ProtectedPaths $protected
        $summary.backup_root = $null
        $summary.release_backup_closeout = [ordered]@{ status = 'protected_only'; recycled = @($recycled); retained = $protected; unresolved = @() }
    }
} catch {
    $summary.release_backup_closeout = [pscustomobject]$summary.release_backup_closeout
    Set-ObjectProperty -Object $summary.release_backup_closeout -Name 'status' -Value 'incomplete'
    Set-ObjectProperty -Object $summary.release_backup_closeout -Name 'error' -Value $_.Exception.Message
}
$summary.private_package_closeout = [ordered]@{ status = 'not_applicable' }
if ($summary.release_backup_closeout.status -in @('disposed','protected_only')) {
    try {
        $privateHelper = Join-Path $payload 'scripts\Complete-PackageCloseout.ps1'
        if (Test-Path -LiteralPath $privateHelper -PathType Leaf) {
            . $privateHelper
            $summary.private_package_closeout = Complete-AgentMemoryPrivatePackageCloseout -InstallRoot $root -ReleaseRoot $release @retirementOptions
        } else {
            $privateQualification = Join-Path (Split-Path -Parent $release) 'qualification.json'
            if ($installed.PSObject.Properties['private_package_retention'] -or
                ((Test-Path -LiteralPath $privateQualification -PathType Leaf) -and (Get-Content -LiteralPath $privateQualification -Raw | ConvertFrom-Json).PSObject.Properties['storage_lifecycle'])) { throw 'Private source closeout helper is missing; accepted history was preserved.' }
        }
    } catch {
        $summary.private_package_closeout = [pscustomobject]$summary.private_package_closeout
        Set-ObjectProperty -Object $summary.private_package_closeout -Name 'status' -Value 'incomplete'
        Set-ObjectProperty -Object $summary.private_package_closeout -Name 'error' -Value $_.Exception.Message
    }
}
$summary | ConvertTo-Json -Depth 32
if ($summary.release_backup_closeout.status -eq 'incomplete' -or $summary.private_package_closeout.status -eq 'incomplete') { exit 1 }
} finally {
    $installNodeIdentity.Handle.Dispose()
}
