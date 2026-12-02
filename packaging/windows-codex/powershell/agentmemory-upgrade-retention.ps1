function ConvertFrom-AgentMemoryCloseoutObjectJson {
    param([Parameter(Mandatory)][string]$Json)
    $text=$Json.Trim()
    if (-not $text.StartsWith('{') -or -not $text.EndsWith('}')) { throw 'Closeout metadata requires a JSON object.' }
    $reader=$null
    try {
        if (-not ('System.Runtime.Serialization.Json.JsonReaderWriterFactory' -as [type])) {
            Add-Type -AssemblyName System.Runtime.Serialization
        }
        $reader=[System.Runtime.Serialization.Json.JsonReaderWriterFactory]::CreateJsonReader(
            [Text.Encoding]::UTF8.GetBytes($text),[Xml.XmlDictionaryReaderQuotas]::Max)
        $frames=[Collections.Generic.Stack[object]]::new()
        while ($reader.Read()) {
            if ($reader.NodeType -eq [Xml.XmlNodeType]::Element) {
                if ($frames.Count) {
                    $parent=$frames.Peek()
                    if ($parent.kind -ceq 'object' -and $reader.Depth -eq ($parent.depth+1)) {
                        $name=if($reader.NamespaceURI -ceq 'item'){$reader.GetAttribute('item')}else{$reader.LocalName}
                        if ($null -eq $name -or -not $parent.names.Add($name)) { throw 'Ambiguous closeout JSON key.' }
                    }
                }
                $kind=$reader.GetAttribute('type')
                if ($kind -in @('object','array') -and -not $reader.IsEmptyElement) {
                    $names=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
                    if ($kind -ceq 'object' -and $null -ne $reader.GetAttribute('__type','')) {
                        [void]$names.Add('__type')
                    }
                    $frames.Push([pscustomobject]@{kind=$kind;depth=$reader.Depth;names=$names})
                }
            } elseif ($reader.NodeType -eq [Xml.XmlNodeType]::EndElement -and
                $frames.Count -and $frames.Peek().depth -eq $reader.Depth) {
                [void]$frames.Pop()
            }
        }
        if ($frames.Count) { throw 'Incomplete closeout JSON object.' }
        $value=ConvertFrom-Json -InputObject $text -ErrorAction Stop
        if ($null -eq $value -or $value.GetType().FullName -cne 'System.Management.Automation.PSCustomObject') {
            throw 'Closeout metadata requires an object without coercion.'
        }
        return $value
    } catch { throw 'Invalid or ambiguous closeout metadata JSON.' }
    finally { if($reader){$reader.Dispose()} }
}

function Assert-AgentMemoryCloseoutObjectKeys {
    param([Parameter(Mandatory)]$Value,[string[]]$Required,[string[]]$Optional=@())
    if ($null -eq $Value -or $Value.GetType().FullName -cne 'System.Management.Automation.PSCustomObject') {
        throw 'Unsupported closeout object type.'
    }
    $names = @($Value.PSObject.Properties.Name)
    $present = [Collections.Generic.HashSet[string]]::new([string[]]$names,[StringComparer]::Ordinal)
    $allowed = [Collections.Generic.HashSet[string]]::new([string[]]@($Required + $Optional),[StringComparer]::Ordinal)
    foreach ($name in $Required) {
        if (-not $present.Contains($name)) { throw "Missing closeout field: $name" }
    }
    foreach ($name in $names) {
        if (-not $allowed.Contains($name)) { throw "Unknown or mixed closeout field: $name" }
    }
}

function Read-AgentMemoryRetirementScope {
    param([Parameter(Mandatory)][string]$Path,[Parameter(Mandatory)][string]$InstallRoot)
    Assert-AgentMemoryRetentionPath $Path
    $scope = ConvertFrom-AgentMemoryCloseoutObjectJson ([IO.File]::ReadAllText($Path))
    Assert-AgentMemoryCloseoutObjectKeys $scope @('schema_version','install_root','allowed_paths')
    if (($scope.schema_version -isnot [int] -and $scope.schema_version -isnot [long]) -or
        $scope.schema_version -ne 1 -or $scope.allowed_paths -isnot [array]) { throw 'Unsupported retirement scope.' }
    function LiteralPath($Value) {
        if ($Value -isnot [string] -or $Value -notmatch '^[A-Za-z]:[\\/]' -or
            $Value.IndexOfAny([char[]]'*?[]') -ge 0 -or $Value.Replace('\','/').Split('/') -contains '..') {
            throw 'Retirement scope requires literal absolute paths.'
        }
        return [IO.Path]::GetFullPath($Value).TrimEnd('\')
    }
    if (-not [StringComparer]::OrdinalIgnoreCase.Equals((LiteralPath $scope.install_root),[IO.Path]::GetFullPath($InstallRoot).TrimEnd('\'))) { throw 'Retirement scope names another installation.' }
    $paths = [Collections.Generic.List[string]]::new()
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($value in $scope.allowed_paths) {
        $full = LiteralPath $value
        if (-not $seen.Add($full)) { throw 'Duplicate retirement scope path.' }
        $paths.Add($full)
    }
    return [pscustomobject]@{ allowed_paths = @($paths.ToArray()) }
}

function Assert-AgentMemoryRetirementSelection {
    param([Parameter(Mandatory)][AllowEmptyCollection()][string[]]$Candidates,
          [Parameter(Mandatory)][AllowEmptyCollection()][string[]]$AllowedPaths)
    $allowed = [Collections.Generic.HashSet[string]]::new($AllowedPaths,[StringComparer]::OrdinalIgnoreCase)
    foreach ($path in $Candidates) {
        if (-not $allowed.Contains([IO.Path]::GetFullPath($path).TrimEnd('\'))) {
            throw 'Retirement candidate is outside the explicit allowed paths.'
        }
    }
}

function New-AgentMemoryExclusiveBackupDirectory {
    param([Parameter(Mandatory)][string]$Path)
    $parent=Split-Path -Parent ([IO.Path]::GetFullPath($Path))
    $existing=$parent
    while (-not (Test-Path -LiteralPath $existing)) { $existing=Split-Path -Parent $existing }
    Assert-AgentMemoryRetentionPath $existing
    [void][IO.Directory]::CreateDirectory($parent)
    Assert-AgentMemoryRetentionPath $parent
    if (-not ('AgentMemory.ExclusiveBackupDirectoryV1' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
namespace AgentMemory {
  public static class ExclusiveBackupDirectoryV1 {
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateDirectoryW(string path, IntPtr attributes);
    public static void Create(string path) {
      if (!CreateDirectoryW(path, IntPtr.Zero))
        throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot exclusively create cutover backup directory.");
    }
  }
}
'@
    }
    [AgentMemory.ExclusiveBackupDirectoryV1]::Create([IO.Path]::GetFullPath($Path))
}

function Assert-AgentMemoryGeneratedTransientBackup {
    param([string]$InstallRoot,[string]$Path,$Proof,$Manifest)
    $full=[IO.Path]::GetFullPath($Path).TrimEnd('\')
    if ($null -eq $Proof -or -not [StringComparer]::OrdinalIgnoreCase.Equals($full,$Proof.path) -or
        -not [StringComparer]::OrdinalIgnoreCase.Equals((Split-Path -Parent $full),(Join-Path $InstallRoot 'backups/releases')) -or
        (Split-Path -Leaf $full) -notmatch '^\d{8}T\d{9}Z$') { throw 'Current invocation transient backup proof is missing or mismatched.' }
    Assert-AgentMemoryRetentionPath $full
    $item=Get-Item -LiteralPath $full -Force
    if (-not $item.PSIsContainer -or $item.CreationTimeUtc.Ticks -ne $Proof.creation_ticks -or
        (Test-Path -LiteralPath (Join-Path $full 'recovery-set.json')) -or
        (Test-Path -LiteralPath (Join-Path $full 'data')) -or (Test-Path -LiteralPath (Join-Path $full 'home'))) {
        throw 'Generated transient backup identity changed or includes protected cold data.'
    }
    if ($Manifest.PSObject.Properties['cutover_failure'] -and
        [StringComparer]::OrdinalIgnoreCase.Equals($full,[string]$Manifest.cutover_failure.backup_root)) { throw 'Failure evidence cannot be transient.' }
    if (-not (Test-AgentMemoryRetentionInventory $Proof.inventory (Get-AgentMemoryRetentionInventory $full))) { throw 'Generated transient backup bytes changed.' }
    $snapshot=ConvertFrom-AgentMemoryCloseoutObjectJson ([IO.File]::ReadAllText((Join-Path $full 'config/install-manifest.json')))
    Assert-AgentMemorySnapshotInstallIdentity -Path $full -InstallRoot $InstallRoot -Nonce $Manifest.install_nonce -SnapshotManifest $snapshot
}

function Assert-AgentMemoryCloseoutMetadata {
    param([Parameter(Mandatory)]$Manifest,[Parameter(Mandatory)][string]$InstallRoot,
          [ValidateSet('retire','update')][string]$Operation='retire')
    if ($Manifest.GetType().FullName -cne 'System.Management.Automation.PSCustomObject') {
        throw 'Closeout metadata requires an installation object.'
    }
    if ($Manifest.PSObject.Properties['resource_closeout']) {
        throw 'Deferred closeout is protected; use its supported bound continuation.'
    }
    if ($Manifest.PSObject.Properties['upgrade_retention']) {
        $retention=$Manifest.upgrade_retention
        Assert-AgentMemoryCloseoutObjectKeys $retention @('immediate_predecessor','recovery_archive','recovery_sha256') @('schema_version','pinned_paths','source_preservations')
        if ($retention.PSObject.Properties['schema_version'] -and
            (($retention.schema_version -isnot [int] -and $retention.schema_version -isnot [long]) -or $retention.schema_version -ne 1)) {
            throw 'Unsupported retention state; default mutation is protected.'
        }
        Assert-AgentMemoryCloseoutObjectKeys $retention.immediate_predecessor @('release_revision','data_contract_version','package_relative_path')
        $previous=$retention.immediate_predecessor
        if ($previous.release_revision -isnot [string] -or [string]::IsNullOrWhiteSpace($previous.release_revision) -or
            ($previous.data_contract_version -isnot [int] -and $previous.data_contract_version -isnot [long]) -or $previous.data_contract_version -lt 1 -or
            $previous.package_relative_path -isnot [string] -or $previous.package_relative_path -notmatch '^runtime[\\\/]\d+\.\d+\.\d+-codex-r\d+[\\\/]agentmemory$' -or
            $retention.recovery_archive -isnot [string] -or $retention.recovery_archive -notmatch '^[A-Za-z]:[\\/]' -or
            $retention.recovery_archive.IndexOfAny([char[]]'*?[]') -ge 0 -or
            $retention.recovery_sha256 -isnot [string] -or $retention.recovery_sha256 -notmatch '^[a-fA-F0-9]{64}$') {
            throw 'Malformed legacy retention identity is protected.'
        }
        foreach ($name in @('pinned_paths','source_preservations')) {
            if ($retention.PSObject.Properties[$name] -and $retention.$name -isnot [array]) { throw 'Malformed legacy protection list is protected.' }
        }
    }
    if ($Manifest.PSObject.Properties['pending_upgrade_recovery']) {
        if ($Operation -cne 'update') { throw 'Pending upgrade recovery is protected from closeout.' }
        $pending=$Manifest.pending_upgrade_recovery
        Assert-AgentMemoryCloseoutObjectKeys $pending @('backup_root','release_revision')
        if ($pending.backup_root -isnot [string] -or $pending.backup_root -notmatch '^[A-Za-z]:[\\/]' -or
            $pending.backup_root.IndexOfAny([char[]]'*?[]') -ge 0 -or $pending.backup_root.Replace('\','/').Split('/') -contains '..' -or
            $pending.release_revision -isnot [string] -or [string]::IsNullOrWhiteSpace($pending.release_revision) -or
            $Manifest.install_nonce -isnot [string] -or [string]::IsNullOrWhiteSpace($Manifest.install_nonce)) {
            throw 'Unproven pending recovery identity is protected.'
        }
        $path=[IO.Path]::GetFullPath($pending.backup_root).TrimEnd('\')
        $root=[IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
        if ((Split-Path -Parent $path) -ine (Join-Path $root 'backups/releases') -or
            (Split-Path -Leaf $path) -notmatch '^[0-9]{8}T[0-9]{9}Z$') {
            throw 'Pending recovery is outside the owned direct release scope.'
        }
        $prior=Read-AgentMemoryBackupRecoveryDirectory -Path $path -InstallRoot $root -Nonce $Manifest.install_nonce
        if ($prior.release_revision -isnot [string] -or $prior.release_revision -cne $pending.release_revision) {
            throw 'Pending recovery predecessor identity changed.'
        }
    }
}

function Assert-AgentMemoryRetentionPath {
    param([string]$Path)
    $item = Get-Item -LiteralPath $Path -Force
    while ($null -ne $item) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Reparse ancestor is protected: $Path" }
        $item = if ($item -is [IO.DirectoryInfo]) { $item.Parent } else { $item.Directory }
    }
}

function Get-AgentMemoryRetentionInventory {
    param([string]$Path, [switch]$PackageJunctions, [switch]$ExcludeRuntimeLocks, [switch]$TopologyOnly, [string]$JunctionSourceRoot = '')
    Assert-AgentMemoryRetentionPath $Path
    $base = (Get-Item -LiteralPath $Path -Force).FullName.TrimEnd('\')
    $entries = [ordered]@{}
    $pending = New-Object 'Collections.Generic.Stack[IO.DirectoryInfo]'
    $pending.Push((Get-Item -LiteralPath $base -Force))
    while ($pending.Count) {
        foreach ($item in @($pending.Pop().EnumerateFileSystemInfos() | Sort-Object Name)) {
            $relative = $item.FullName.Substring($base.Length + 1).Replace('\','/')
            # Only the two root mutex files are recreated on startup; preserve all state and nested names.
            if ($ExcludeRuntimeLocks -and $relative -iin @('startup.lock','watchdog.lock') -and
                $item -isnot [IO.DirectoryInfo] -and -not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                $link = Get-Item -LiteralPath $item.FullName -Force
                $targets = @($link.Target)
                if (-not $PackageJunctions -or $link.LinkType -ne 'Junction' -or $targets.Count -ne 1) { throw "Unproven reparse entry: $relative" }
                $target = [IO.Path]::GetFullPath([string]$targets[0])
                $junctionBase = if ($JunctionSourceRoot) { $JunctionSourceRoot.TrimEnd('\') } else { $base }
                if (-not $target.StartsWith($junctionBase + '\', [StringComparison]::OrdinalIgnoreCase)) { throw "External package junction: $relative" }
                if (-not $JunctionSourceRoot) { Assert-AgentMemoryRetentionPath $target }
                $entries[$relative + '/'] = 'junction:' + $target.Substring($junctionBase.Length + 1).Replace('\','/')
            } elseif ($item -is [IO.DirectoryInfo]) {
                $entries[$relative + '/'] = 'directory'
                $pending.Push($item)
            } else { $entries[$relative] = if ($TopologyOnly) { 'file' } else { (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash } }
        }
    }
    return ,$entries
}

function Test-AgentMemoryRetentionInventory {
    param($Left, $Right)
    if ($Left.Count -ne $Right.Count) { return $false }
    foreach ($key in $Left.Keys) { if (-not $Right.Contains($key) -or $Left[$key] -cne $Right[$key]) { return $false } }
    return $true
}

function New-AgentMemoryColdRecovery {
    param([string]$InstallRoot, [string]$BackupRoot, $PreviousManifest, [switch]$IncludeData, [string]$ManagedRequirementsPath = '',[switch]$PassThru)
    Assert-AgentMemoryRetentionPath $InstallRoot
    Assert-AgentMemoryRetentionPath $BackupRoot
    $files = [ordered]@{}
    foreach ($name in @('scripts','bin','src','licenses','config','.agentmemory-install-owner.json') + $(if ($IncludeData) { @('data','home') } else { @() })) {
        $source = Join-Path $InstallRoot $name
        if (-not (Test-Path -LiteralPath $source)) { continue }
        $destination = Join-Path $BackupRoot $name
        Assert-AgentMemoryRetentionPath $source
        if (Test-Path -LiteralPath $source -PathType Container) {
            $files[$name + '/'] = 'directory'
            $before = Get-AgentMemoryRetentionInventory -Path $source -ExcludeRuntimeLocks:($name -eq 'data')
            [void][IO.Directory]::CreateDirectory($destination)
            foreach ($relative in $before.Keys) {
                $target = Join-Path $destination $relative
                if ($relative.EndsWith('/')) { [void][IO.Directory]::CreateDirectory($target) }
                else { [void][IO.Directory]::CreateDirectory((Split-Path -Parent $target)); [IO.File]::Copy((Join-Path $source $relative), $target, $false) }
                $files[($name + '/' + $relative)] = $before[$relative]
            }
            $after = Get-AgentMemoryRetentionInventory -Path $source -ExcludeRuntimeLocks:($name -eq 'data')
            $copy = Get-AgentMemoryRetentionInventory -Path $destination
            if (-not (Test-AgentMemoryRetentionInventory $before $after) -or -not (Test-AgentMemoryRetentionInventory $before $copy)) { throw "Cold recovery copy changed: $name" }
        } else {
            $hash = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash
            [IO.File]::Copy($source,$destination,$false)
            if ((Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -ne $hash -or (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash -ne $hash) { throw 'Recovery identity changed.' }
            $files[$name] = $hash
        }
    }
    if ($ManagedRequirementsPath -and (Test-Path -LiteralPath $ManagedRequirementsPath -PathType Leaf)) {
        Assert-AgentMemoryRetentionPath $ManagedRequirementsPath
        $hash = (Get-FileHash -LiteralPath $ManagedRequirementsPath -Algorithm SHA256).Hash
        [IO.File]::Copy($ManagedRequirementsPath, (Join-Path $BackupRoot 'requirements.toml'), $false)
        if ((Get-FileHash -LiteralPath (Join-Path $BackupRoot 'requirements.toml') -Algorithm SHA256).Hash -cne $hash -or (Get-FileHash -LiteralPath $ManagedRequirementsPath -Algorithm SHA256).Hash -cne $hash) { throw 'Managed requirements recovery changed.' }
        $files['requirements.toml'] = $hash
    }
    foreach ($relative in $files.Keys) {
        if ($relative.EndsWith('/')) { continue }
        $source = if ($relative -ceq 'requirements.toml') { $ManagedRequirementsPath } else { Join-Path $InstallRoot $relative }
        Assert-AgentMemoryRetentionPath $source
        if ((Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash -cne $files[$relative]) { throw 'Recovery source changed before cutover.' }
    }
    if ($IncludeData) {
        foreach ($required in @('data','config/install-manifest.json','config/secret.dpapi','.agentmemory-install-owner.json')) {
            if (-not (Test-Path -LiteralPath (Join-Path $BackupRoot $required))) { throw "Required recovery input is missing: $required" }
        }
        $record = [ordered]@{ schema_version = 1; install_nonce = [string]$PreviousManifest.install_nonce; release_revision = [string]$PreviousManifest.release_revision; data_contract_version = $PreviousManifest.data_contract_version; package_relative_path = [string]$PreviousManifest.package_relative_path; cold_snapshot = $true; files = $files }
        [IO.File]::WriteAllText((Join-Path $BackupRoot 'recovery-set.json'), ($record | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($false))
        if ($PassThru) { $files['recovery-set.json']=(Get-FileHash -LiteralPath (Join-Path $BackupRoot 'recovery-set.json') -Algorithm SHA256).Hash }
    }
    if ($PassThru) { return ,$files }
}

function Read-AgentMemoryColdRecoveryDirectory {
    param([string]$Path, [string]$Nonce)
    $actual = Get-AgentMemoryRetentionInventory $Path
    $record = Get-Content -LiteralPath (Join-Path $Path 'recovery-set.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $manifest = Get-Content -LiteralPath (Join-Path $Path 'config/install-manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($record.schema_version -ne 1 -or $record.cold_snapshot -ne $true -or $record.install_nonce -cne $Nonce -or $manifest.install_nonce -cne $Nonce -or $record.release_revision -cne $manifest.release_revision -or $record.package_relative_path -cne $manifest.package_relative_path -or $record.data_contract_version -ne $manifest.data_contract_version) { throw 'Pending cold recovery identity mismatch.' }
    if ($actual.Count -ne ($record.files.PSObject.Properties.Name.Count + 1)) { throw 'Pending recovery inventory changed.' }
    foreach ($file in $record.files.PSObject.Properties) {
        if (-not $actual.Contains($file.Name) -or $actual[$file.Name] -cne $file.Value) { throw 'Pending recovery bytes changed.' }
    }
    foreach ($required in @('config/secret.dpapi','.agentmemory-install-owner.json')) { if ($null -eq $record.files.PSObject.Properties[$required]) { throw 'Pending authentication recovery is incomplete.' } }
    if (@($record.files.PSObject.Properties | Where-Object Name -like 'data/*').Count -eq 0) { throw 'Pending data recovery is incomplete.' }
    return $manifest
}

function Read-AgentMemoryRecoveryArchive {
    param([string]$Path, [string]$Nonce, [switch]$RequireComplete)
    Assert-AgentMemoryRetentionPath $Path
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($Path)
    try {
        $names = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        foreach ($entry in $zip.Entries) {
            if (-not $names.Add($entry.FullName) -or $entry.FullName.Contains('\') -or $entry.FullName.StartsWith('/') -or $entry.FullName.Split('/') -contains '..') { throw 'Ambiguous archive paths.' }
        }
        function Read-ArchiveJson([string]$Name) {
            $entry = $zip.GetEntry($Name)
            if ($null -eq $entry -or $entry.Length -gt 16MB) { throw "Missing or oversized recovery metadata: $Name" }
            $reader = [IO.StreamReader]::new($entry.Open())
            try { return ($reader.ReadToEnd() | ConvertFrom-Json) } finally { $reader.Dispose() }
        }
        $manifest = Read-ArchiveJson 'config/install-manifest.json'
        if ([string]$manifest.install_nonce -cne $Nonce) { throw 'Foreign backup owner.' }
        if ($RequireComplete) {
            $record = Read-ArchiveJson 'recovery-set.json'
            if ($record.cold_snapshot -ne $true -or [string]$record.install_nonce -cne $Nonce -or $record.release_revision -cne $manifest.release_revision -or $record.data_contract_version -ne $manifest.data_contract_version -or $record.package_relative_path -cne $manifest.package_relative_path) { throw 'Recovery identity mismatch.' }
            foreach ($property in $record.files.PSObject.Properties) {
                $entry = $zip.GetEntry($property.Name)
                if ($null -eq $entry) { throw 'Incomplete recovery archive.' }
                if ($property.Name.EndsWith('/')) { if ($entry.Length -ne 0) { throw 'Invalid recovery directory.' }; continue }
                $input = $entry.Open(); $sha = [Security.Cryptography.SHA256]::Create()
                try { $hash = [BitConverter]::ToString($sha.ComputeHash($input)).Replace('-','') } finally { $input.Dispose(); $sha.Dispose() }
                if ($hash -cne $property.Value) { throw 'Recovery byte verification failed.' }
            }
            foreach ($required in @('config/secret.dpapi','.agentmemory-install-owner.json')) { if ($null -eq $record.files.PSObject.Properties[$required]) { throw 'Incomplete authentication recovery.' } }
            if (@($record.files.PSObject.Properties | Where-Object Name -like 'data/*').Count -eq 0) { throw 'Incomplete data recovery.' }
        }
        return $manifest
    } finally { $zip.Dispose() }
}

function Invoke-AgentMemoryRetentionRecycle {
    param([string]$Path, [string[]]$ProtectedPaths, [switch]$PackageJunctions)
    Assert-AgentMemoryRetentionPath $Path
    $item = Get-Item -LiteralPath $Path -Force
    $parent = if ($item.PSIsContainer) { $item.Parent.FullName } else { $item.DirectoryName }
    if ($item.PSIsContainer) { $parent = $item.Parent.FullName; [void](Get-AgentMemoryRetentionInventory $Path -PackageJunctions:$PackageJunctions -TopologyOnly) }
    else { $before = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash; $originalBytes = $item.Length }
    foreach ($protected in $ProtectedPaths) {
        $full = [IO.Path]::GetFullPath($protected).TrimEnd('\')
        if ($Path -ieq $full -or $full.StartsWith($Path.TrimEnd('\') + '\',[StringComparison]::OrdinalIgnoreCase) -or $Path.StartsWith($full + '\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Protected retention path.' }
        if (-not (Test-Path -LiteralPath $full)) { throw 'Required protected path is absent.' }
    }
    $destination = Send-CompletedBackupToRecycleBin -Path $Path
    if ((Test-Path -LiteralPath $Path) -or -not (Test-Path -LiteralPath $parent -PathType Container) -or -not (Test-Path -LiteralPath $destination)) { throw 'Recycle disposition is uncertain; stop.' }
    foreach ($protected in $ProtectedPaths) { if (-not (Test-Path -LiteralPath $protected)) { throw 'Protected path disappeared; stop.' } }
    $name = [IO.Path]::GetFileName($destination)
    if (-not $name.StartsWith('$R',[StringComparison]::Ordinal)) { throw 'Missing recoverable recycle payload.' }
    $receiptPath = Join-Path (Split-Path -Parent $destination) ('$I' + $name.Substring(2))
    $receipt = [IO.File]::ReadAllBytes($receiptPath)
    $version = [BitConverter]::ToInt64($receipt,0)
    if ($version -eq 2) { $original = [Text.Encoding]::Unicode.GetString($receipt,28,[BitConverter]::ToInt32($receipt,24)*2).TrimEnd([char]0) }
    elseif ($version -eq 1) { $original = [Text.Encoding]::Unicode.GetString($receipt,24,$receipt.Length-24).TrimEnd([char]0) }
    else { throw 'Unknown recycle receipt.' }
    if ($original -ine [IO.Path]::GetFullPath($Path)) { throw 'Recycle receipt path mismatch.' }
    if ($item.PSIsContainer) {
        if (-not (Test-Path -LiteralPath $destination -PathType Container)) { throw 'Missing recycled directory.' }
    } elseif ((Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -cne $before -or [BitConverter]::ToInt64($receipt,8) -ne $originalBytes) { throw 'Recycled archive bytes differ.' }
    return [pscustomobject]@{ path = $Path; recycle_path = $destination; receipt_path = $receiptPath; verified = $true }
}

function Get-AgentMemoryRecoveryDirectoryFormat {
    param($Record)
    if ($Record -isnot [pscustomobject]) { throw 'Recovery descriptor must be an object.' }
    $properties = $Record.PSObject.Properties
    $modern = $null -ne $properties['schema_version']
    $legacy = $null -ne $properties['schema']
    if ($modern -eq $legacy) { throw 'Unknown or ambiguous recovery descriptor format.' }
    $version = if ($modern) { $properties['schema_version'].Value } else { $properties['schema'].Value }
    if (($version -isnot [int] -and $version -isnot [long]) -or $version -ne 1) { throw 'Unsupported recovery descriptor version or type.' }
    $files = $properties['files']
    if ($null -eq $files) { throw 'Recovery file inventory is missing.' }
    if ($modern) {
        $cold = $properties['cold_snapshot']
        if ($null -eq $cold -or $cold.Value -isnot [bool] -or $cold.Value -ne $true -or $files.Value -isnot [pscustomobject]) { throw 'Invalid modern cold recovery contract.' }
        return 'modern'
    }
    foreach ($name in @('consistent_after_normal_stop','readback_hash_verified')) {
        $flag = $properties[$name]
        if ($null -eq $flag -or $flag.Value -isnot [bool] -or $flag.Value -ne $true) { throw 'Unproven legacy cold snapshot.' }
    }
    if ($files.Value -isnot [array]) { throw 'Invalid legacy recovery inventory type.' }
    return 'legacy'
}

function Assert-AgentMemorySnapshotIdentityObjects {
    param([string]$InstallRoot,[string]$Nonce,$Live,$Owner,$SnapshotManifest,$SnapshotOwner)
    foreach ($object in @($live,$owner,$SnapshotManifest,$snapshotOwner)) {
        if ($object -isnot [pscustomobject] -or $null -eq $object.PSObject.Properties['install_nonce'] -or $object.install_nonce -isnot [string] -or $object.install_nonce -cne $Nonce) { throw 'Recovery installation owner or nonce mismatch.' }
    }
    $current = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
    $allowed = @($current)
    $relocated = $live.PSObject.Properties['relocated_from']
    if ($null -ne $relocated) {
        if ($relocated.Value -isnot [string] -or $relocated.Value -notmatch '^[A-Za-z]:[\\/]' -or $relocated.Value.IndexOfAny([char[]]'*?[]') -ge 0 -or $relocated.Value.Replace('\','/').Split('/') -contains '..') { throw 'Invalid approved relocation identity.' }
        $allowed += [IO.Path]::GetFullPath($relocated.Value).TrimEnd('\')
    }
    foreach ($pair in @(@($live,'install_root'),@($SnapshotManifest,'install_root'),@($owner,'intended_root'),@($snapshotOwner,'intended_root'))) {
        $value = $pair[0].PSObject.Properties[$pair[1]]
        if ($null -eq $value -or $value.Value -isnot [string] -or $value.Value -notmatch '^[A-Za-z]:[\\/]' -or $value.Value.IndexOfAny([char[]]'*?[]') -ge 0 -or $value.Value.Replace('\','/').Split('/') -contains '..') { throw 'Recovery installation root identity is missing or invalid.' }
        $full = [IO.Path]::GetFullPath($value.Value).TrimEnd('\')
        if ($allowed -inotcontains $full) { throw 'Foreign recovery installation root.' }
    }
    if ([IO.Path]::GetFullPath($live.install_root).TrimEnd('\') -ine $current -or
        [IO.Path]::GetFullPath($snapshotOwner.intended_root).TrimEnd('\') -ine [IO.Path]::GetFullPath($owner.intended_root).TrimEnd('\')) { throw 'Recovery root or unchanged owner marker mismatch.' }
}

function Assert-AgentMemorySnapshotInstallIdentity {
    param([string]$Path, [string]$InstallRoot, [string]$Nonce, $SnapshotManifest)
    $live = Get-Content -LiteralPath (Join-Path $InstallRoot 'config/install-manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $owner = Get-Content -LiteralPath (Join-Path $InstallRoot '.agentmemory-install-owner.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $snapshotOwner = Get-Content -LiteralPath (Join-Path $Path '.agentmemory-install-owner.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-AgentMemorySnapshotIdentityObjects -InstallRoot $InstallRoot -Nonce $Nonce -Live $live -Owner $owner -SnapshotManifest $SnapshotManifest -SnapshotOwner $snapshotOwner
}

function Read-AgentMemoryBackupRecoveryDirectory {
    param([string]$Path, [string]$InstallRoot, [string]$Nonce)
    Assert-AgentMemoryRetentionPath $Path
    Assert-AgentMemoryRetentionPath $InstallRoot
    $recordPath = Join-Path $Path 'recovery-set.json'
    Assert-AgentMemoryRetentionPath $recordPath
    $stamp = (Get-FileHash -LiteralPath $recordPath -Algorithm SHA256).Hash
    $record = Get-Content -LiteralPath $recordPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $format = Get-AgentMemoryRecoveryDirectoryFormat -Record $record
    $manifest = if ($format -ceq 'modern') { Read-AgentMemoryColdRecoveryDirectory -Path $Path -Nonce $Nonce } else { Read-AgentMemoryLegacyColdRecovery -Path $Path -Nonce $Nonce }
    Assert-AgentMemorySnapshotInstallIdentity -Path $Path -InstallRoot $InstallRoot -Nonce $Nonce -SnapshotManifest $manifest
    if ((Get-FileHash -LiteralPath $recordPath -Algorithm SHA256).Hash -cne $stamp) { throw 'Recovery descriptor changed during classification.' }
    return $manifest
}

function Read-AgentMemoryLegacyColdRecovery {
    param([string]$Path, [string]$Nonce)
    Assert-AgentMemoryRetentionPath $Path
    $recordPath = Join-Path $Path 'recovery-set.json'
    Assert-AgentMemoryRetentionPath $recordPath
    $record = Get-Content -LiteralPath $recordPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ((Get-AgentMemoryRecoveryDirectoryFormat -Record $record) -cne 'legacy') { throw 'Expected exact legacy recovery descriptor.' }
    $manifest = Get-Content -LiteralPath (Join-Path $Path 'config/install-manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $owner = Get-Content -LiteralPath (Join-Path $Path '.agentmemory-install-owner.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($manifest.install_nonce -cne $Nonce -or $owner.install_nonce -cne $Nonce -or $record.code_revision -cne $manifest.release_revision) { throw 'Foreign or mismatched legacy recovery.' }
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($file in $record.files) {
        if ($file -isnot [pscustomobject] -or $null -eq $file.PSObject.Properties['path'] -or $file.path -isnot [string] -or
            $null -eq $file.PSObject.Properties['bytes'] -or ($file.bytes -isnot [int] -and $file.bytes -isnot [long]) -or $file.bytes -lt 0 -or
            $null -eq $file.PSObject.Properties['sha256'] -or $file.sha256 -isnot [string] -or $file.sha256 -notmatch '^[a-fA-F0-9]{64}$') { throw 'Invalid legacy recovery file record.' }
        $relative = $file.path
        if ([IO.Path]::IsPathRooted($relative) -or $relative.Replace('\','/').Split('/') -contains '..' -or -not $seen.Add($relative)) { throw 'Ambiguous legacy recovery path.' }
        $source = [IO.Path]::GetFullPath((Join-Path $Path $relative))
        if (-not $source.StartsWith($Path.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Legacy recovery path escapes snapshot.' }
        Assert-AgentMemoryRetentionPath $source
        if ((Get-Item -LiteralPath $source).Length -ne $file.bytes -or (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash -ine $file.sha256) { throw 'Legacy recovery byte mismatch.' }
    }
    foreach ($required in @('config\install-manifest.json','config\secret.dpapi')) { if (-not $seen.Contains($required)) { throw 'Legacy recovery authentication is incomplete.' } }
    if (@($record.files | Where-Object { $_.path -like 'data\*' }).Count -eq 0) { throw 'Legacy recovery data is incomplete.' }
    $inventory = Get-AgentMemoryRetentionInventory $Path -TopologyOnly
    $standaloneOwnerCount = if ($seen.Contains('.agentmemory-install-owner.json')) { 0 } else { 1 }
    if (@($inventory.Keys | Where-Object { -not $_.EndsWith('/') }).Count -ne ($seen.Count + 1 + $standaloneOwnerCount)) { throw 'Unrecorded legacy recovery files are protected.' }
    return $manifest
}

function Get-AgentMemoryFailureEvidence {
    param([string]$InstallRoot, $Manifest)
    if (-not $Manifest.PSObject.Properties['cutover_failure']) { return '' }
    $failure = $Manifest.cutover_failure
    if ($null -eq $failure -or $failure.outcome -cne 'automatic_rollback' -or
        $failure.restoration_completed -ne $true -or $failure.runtime_ready -ne $true -or
        $failure.runtime_stopped -ne $false -or $failure.phase -notin @('copy-package','copy-adapter','write-install-config') -or
        [string]::IsNullOrWhiteSpace([string]$failure.original_error) -or
        [string]::IsNullOrWhiteSpace([string]$failure.original_error_id)) { throw 'Unproven failed-cutover evidence.' }
    $raw = [string]$failure.backup_root
    if (-not [IO.Path]::IsPathRooted($raw) -or $raw.Replace('\','/').Split('/') -contains '..') { throw 'Failure evidence path escapes installation.' }
    $path = [IO.Path]::GetFullPath($raw).TrimEnd('\')
    if ((Split-Path -Parent $path) -ine (Join-Path $InstallRoot 'backups/releases') -or
        (Split-Path -Leaf $path) -notmatch '^[0-9]{8}T[0-9]{9}Z$') { throw 'Failure evidence is not a direct release backup.' }
    $snapshot = Read-AgentMemoryColdRecoveryDirectory -Path $path -Nonce $Manifest.install_nonce
    $owner = Get-Content -LiteralPath (Join-Path $path '.agentmemory-install-owner.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($owner.install_nonce -cne $Manifest.install_nonce -or
        [string]::IsNullOrWhiteSpace([string]$snapshot.install_root) -or
        [IO.Path]::GetFullPath([string]$snapshot.install_root).TrimEnd('\') -ine $InstallRoot.TrimEnd('\')) { throw 'Failure evidence installation ownership mismatch.' }
    return $path
}

function Get-AgentMemorySourcePreservationDeclarations {
    param([string]$InstallRoot, $Manifest)
    $declared = @{}
    $property = $Manifest.upgrade_retention.PSObject.Properties['source_preservations']
    if ($null -eq $property) { return ,$declared }
    Assert-AgentMemoryRetentionPath $InstallRoot
    if ([string]$Manifest.install_root -ine [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')) { throw 'Source preservation installation root differs from its manifest.' }
    if ($property.Value -isnot [array] -or $property.Value.Count -gt 128) { throw 'Invalid source preservation registrations.' }
    $backupRoot = [IO.Path]::GetFullPath((Join-Path $InstallRoot 'backups')).TrimEnd('\')
    foreach ($entry in $property.Value) {
        if ($null -eq $entry -or @($entry.PSObject.Properties.Name).Count -ne 2 -or
            $null -eq $entry.PSObject.Properties['path'] -or $null -eq $entry.PSObject.Properties['descriptor_sha256'] -or
            $entry.path -isnot [string] -or $entry.path -notmatch '^[A-Za-z]:[\\/]' -or
            $entry.path -match '(^|[\\/])\.\.?([\\/]|$)' -or $entry.path.IndexOfAny([char[]]'*?[]') -ge 0 -or
            $entry.descriptor_sha256 -isnot [string] -or $entry.descriptor_sha256 -cnotmatch '^[a-fA-F0-9]{64}$') {
            throw 'Invalid source preservation registration.'
        }
        $path = [IO.Path]::GetFullPath($entry.path).TrimEnd('\')
        if ($path -ine $entry.path.TrimEnd('\') -or [IO.Path]::GetDirectoryName($path) -ine $backupRoot -or
            [IO.Path]::GetFileName($path) -in @('releases','rejected') -or $declared.ContainsKey($path)) {
            throw 'Source preservation registration is duplicate or outside its exact backup scope.'
        }
        Assert-AgentMemoryRetentionPath $entry.path
        if (-not (Test-Path -LiteralPath $path -PathType Container)) { throw 'Registered source preservation is missing.' }
        $declared[$path] = $entry
    }
    return ,$declared
}

function Read-AgentMemorySourcePreservation {
    param([string]$Path, [string]$InstallRoot, [string]$Nonce, $Declaration)
    Assert-AgentMemoryRetentionPath $InstallRoot
    Assert-AgentMemoryRetentionPath $Path
    $root = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
    $path = [IO.Path]::GetFullPath($Path).TrimEnd('\')
    if ($path -ine [string]$Declaration.path -or [IO.Path]::GetDirectoryName($path) -ine (Join-Path $root 'backups')) {
        throw 'Source preservation path does not match its registration.'
    }
    if (Test-Path -LiteralPath (Join-Path $path 'recovery-set.json')) { throw 'A recovery set cannot be classified as source-only preservation.' }
    $descriptorPath = Join-Path $path 'source-preservation.json'
    Assert-AgentMemoryRetentionPath $descriptorPath
    $descriptorHeld = [IO.File]::Open($descriptorPath,'Open','Read','Read')
    try {
    if ($descriptorHeld.Length -gt 1MB -or
        (Get-FileHash -LiteralPath $descriptorPath -Algorithm SHA256).Hash -ine $Declaration.descriptor_sha256) {
        throw 'Source preservation descriptor changed or exceeds its limit.'
    }
    $descriptor = Get-Content -LiteralPath $descriptorPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $keys = @($descriptor.PSObject.Properties.Name)
    if ($keys.Count -ne 6 -or @($keys | Where-Object { $_ -notin @('schema_version','kind','install_root','install_nonce','preservation_root','files') }).Count -or
        ($descriptor.schema_version -isnot [int] -and $descriptor.schema_version -isnot [long]) -or
        $descriptor.schema_version -ne 1 -or $descriptor.kind -cne 'source-preservation-only' -or
        $descriptor.install_nonce -cne $Nonce -or [string]$descriptor.install_root -ine $root -or
        [string]$descriptor.preservation_root -ine $path -or $descriptor.files -isnot [array] -or
        $descriptor.files.Count -lt 1 -or $descriptor.files.Count -gt 256) {
        throw 'Source preservation descriptor ownership or schema differs.'
    }
    $expected = @{}; $totalBytes = 0L; $handles = @()
    try {
        foreach ($file in $descriptor.files) {
            if ($null -eq $file -or @($file.PSObject.Properties.Name).Count -ne 3 -or
                $null -eq $file.PSObject.Properties['name'] -or $null -eq $file.PSObject.Properties['bytes'] -or $null -eq $file.PSObject.Properties['sha256'] -or
                $file.name -isnot [string] -or $file.name -notmatch '^[^\\/:*?<>|"\x00-\x1f]+\.jsonl(?:\.zst)?$' -or
                $file.name -cne $file.name.Trim() -or $expected.ContainsKey($file.name) -or
                ($file.bytes -isnot [int] -and $file.bytes -isnot [long]) -or $file.bytes -lt 0 -or
                $file.sha256 -isnot [string] -or $file.sha256 -cnotmatch '^[a-fA-F0-9]{64}$') {
                throw 'Invalid or duplicate source preservation file.'
            }
            $totalBytes += $file.bytes
            if ($totalBytes -gt 20GB) { throw 'Source preservation exceeds the supported byte limit.' }
            $source = Join-Path $path $file.name
            Assert-AgentMemoryRetentionPath $source
            $held = [IO.File]::Open($source,'Open','Read','Read'); $handles += $held
            $sha = [Security.Cryptography.SHA256]::Create()
            try { $digest = [BitConverter]::ToString($sha.ComputeHash($held)).Replace('-','') } finally { $sha.Dispose() }
            if ($held.Length -ne $file.bytes -or $digest -ine $file.sha256) { throw 'Source preservation bytes changed.' }
            $expected[$file.name] = $true
        }
        $inventory = Get-AgentMemoryRetentionInventory -Path $path -TopologyOnly
        if ($inventory.Count -ne ($expected.Count + 1) -or -not $inventory.Contains('source-preservation.json')) { throw 'Source preservation inventory changed.' }
        foreach ($relative in $inventory.Keys) {
            if ($relative -cne 'source-preservation.json' -and (-not $expected.ContainsKey($relative) -or $inventory[$relative] -cne 'file')) {
                throw 'Unregistered source preservation entry.'
            }
        }
        Assert-AgentMemoryRetentionPath $descriptorPath
        if ((Get-FileHash -LiteralPath $descriptorPath -Algorithm SHA256).Hash -ine $Declaration.descriptor_sha256) { throw 'Source preservation descriptor changed during verification.' }
        return [pscustomobject]@{path=$path;disposition='protected_source_preservation';file_count=$expected.Count;size_bytes=$totalBytes;descriptor_sha256=$Declaration.descriptor_sha256}
    } finally { foreach ($held in $handles) { $held.Dispose() } }
    } finally { $descriptorHeld.Dispose() }
}

function Assert-AgentMemoryPreparedOriginal {
    param($Manifest)
    Assert-AgentMemoryCloseoutObjectKeys $Manifest @('schema_version','status','installation_status','install_nonce','owner_sid','install_root','product','product_id','downstream_version','agentmemory_version','release_revision','package_relative_path','data_contract_version','node_path','node_version','release_manifest_sha256','source_hashes','security') @('upstream_adoption')
    foreach($name in @('install_nonce','owner_sid','install_root','product','product_id','downstream_version','agentmemory_version','release_revision','package_relative_path','node_path','node_version','release_manifest_sha256')) {
        if($Manifest.$name -isnot [string] -or [string]::IsNullOrWhiteSpace($Manifest.$name)){throw 'Unsupported prepared original field type.'}
    }
    if(($Manifest.schema_version -isnot [int] -and $Manifest.schema_version -isnot [long]) -or $Manifest.schema_version -ne 3 -or
        ($Manifest.data_contract_version -isnot [int] -and $Manifest.data_contract_version -isnot [long]) -or $Manifest.data_contract_version -lt 1 -or
        $Manifest.status -isnot [string] -or $Manifest.status -cne 'prepared' -or $Manifest.installation_status -isnot [string] -or $Manifest.installation_status -cne 'prepared' -or
        $Manifest.product_id -cne 'agentmemory-codex-windows' -or $Manifest.owner_sid -notmatch '^S-1-\d+(?:-\d+)+$' -or
        $Manifest.agentmemory_version -notmatch '^\d+\.\d+\.\d+$' -or $Manifest.release_revision -notmatch '^r\d+$' -or
        $Manifest.package_relative_path.Replace('\','/') -cne ('runtime/'+$Manifest.agentmemory_version+'-codex-'+$Manifest.release_revision+'/agentmemory') -or
        $Manifest.release_manifest_sha256 -notmatch '^[a-fA-F0-9]{64}$') {throw 'Unsupported prepared original identity.'}
    foreach($name in @('install_root','node_path')) {
        $value=$Manifest.$name
        if($value -notmatch '^[A-Za-z]:[\\/]' -or $value.IndexOfAny([char[]]'*?[]') -ge 0 -or $value.Replace('\','/').Split('/') -contains '..'){throw 'Unsupported prepared original absolute path.'}
    }
    if($null -eq $Manifest.security -or $Manifest.security.GetType().FullName -cne 'System.Management.Automation.PSCustomObject' -or @($Manifest.security.PSObject.Properties).Count -ne 0){throw 'Unknown prepared security fields are protected.'}
    if($Manifest.source_hashes -isnot [pscustomobject]){throw 'Unsupported prepared original source map.'}
    $paths=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach($property in $Manifest.source_hashes.PSObject.Properties) {
        $path=$property.Name.Replace('\','/')
        if($path -notmatch '^[^/:\x00-\x1f]+(?:/[^/:\x00-\x1f]+)+$' -or $path.Split('/') -contains '..' -or $path.Split('/') -contains '.' -or
            $path.IndexOfAny([char[]]'*?[]') -ge 0 -or -not $paths.Add($path) -or $property.Value -isnot [string] -or $property.Value -notmatch '^[a-fA-F0-9]{64}$') {throw 'Unproven prepared original source path or digest.'}
    }
    if($Manifest.PSObject.Properties['upstream_adoption']) {
        $adoption=$Manifest.upstream_adoption
        Assert-AgentMemoryCloseoutObjectKeys $adoption @('source_version','source_package','source_data','original_preserved')
        if($adoption.source_version -isnot [string] -or [string]::IsNullOrWhiteSpace($adoption.source_version) -or
            $adoption.original_preserved -isnot [bool] -or -not $adoption.original_preserved){throw 'Unsupported prepared adoption identity.'}
        foreach($name in @('source_package','source_data')) {
            $value=$adoption.$name
            if($value -isnot [string] -or $value -notmatch '^[A-Za-z]:[\\/]' -or $value.IndexOfAny([char[]]'*?[]') -ge 0 -or $value.Replace('\','/').Split('/') -contains '..'){throw 'Unsupported prepared adoption path.'}
        }
    }
}

function Open-AgentMemoryActivationOriginalEvidence {
    param([string]$InstallRoot)
    $root=[IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
    $mp=Join-Path $root 'config/install-manifest.json'
    if(-not(Test-Path -LiteralPath $mp -PathType Leaf)){return $null}
    $handles=[Collections.Generic.List[object]]::new();$keep=$false
    function Read-OriginalObject($Stream) {
        $Stream.Position=0;$reader=[IO.StreamReader]::new($Stream,[Text.Encoding]::UTF8,$true,4096,$true)
        try{return (ConvertFrom-AgentMemoryCloseoutObjectJson $reader.ReadToEnd())}finally{$reader.Dispose()}
    }
    function Read-OriginalDigest($Stream) {
        $Stream.Position=0;$sha=[Security.Cryptography.SHA256]::Create()
        try{return [BitConverter]::ToString($sha.ComputeHash($Stream)).Replace('-','')}finally{$sha.Dispose()}
    }
    try {
        Assert-AgentMemoryRetentionPath $mp
        $mh=[IO.File]::Open($mp,'Open','Read','Read');$handles.Add($mh)
        $current=Read-OriginalObject $mh
        if(-not $current.PSObject.Properties['activation_manifest_original']){return $null}
        $entry=$current.activation_manifest_original
        Assert-AgentMemoryCloseoutObjectKeys $entry @('schema_version','kind','path','sha256','owner_sha256')
        if(($entry.schema_version -isnot [int] -and $entry.schema_version -isnot [long]) -or $entry.schema_version -ne 1 -or
            $entry.kind -isnot [string] -or $entry.kind -cne 'agentmemory-prepared-manifest-original' -or $entry.path -isnot [string] -or
            $entry.path -notmatch '^config/install-manifest\.activation-[a-f0-9]{32}\.original\.json$' -or
            $entry.sha256 -isnot [string] -or $entry.sha256 -notmatch '^[a-fA-F0-9]{64}$' -or $entry.owner_sha256 -isnot [string] -or $entry.owner_sha256 -notmatch '^[a-fA-F0-9]{64}$') {throw 'Unsupported activation original declaration.'}
        $actor=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        if(($current.schema_version -isnot [int] -and $current.schema_version -isnot [long]) -or $current.schema_version -ne 3 -or
            $current.owner_sid -isnot [string] -or $current.owner_sid -cne $actor -or $current.installation_status -cne 'activated'){throw 'Activation original current owner differs.'}
        $ownerPath=Join-Path $root '.agentmemory-install-owner.json';Assert-AgentMemoryRetentionPath $ownerPath
        $oh=[IO.File]::Open($ownerPath,'Open','Read','Read');$handles.Add($oh)
        if((Read-OriginalDigest $oh) -ine $entry.owner_sha256){throw 'Activation original owner bytes changed.'}
        $owner=Read-OriginalObject $oh
        Assert-AgentMemoryCloseoutObjectKeys $owner @('schema_version','install_nonce','intended_root')
        if(($owner.schema_version -isnot [int] -and $owner.schema_version -isnot [long]) -or $owner.schema_version -ne 1){throw 'Unsupported original owner version.'}
        $path=[IO.Path]::GetFullPath((Join-Path $root $entry.path));Assert-AgentMemoryRetentionPath $path
        $held=[IO.File]::Open($path,'Open','Read','Read');$handles.Add($held)
        if((Read-OriginalDigest $held) -ine $entry.sha256){throw 'Activation original bytes changed.'}
        $snapshot=Read-OriginalObject $held
        Assert-AgentMemoryPreparedOriginal $snapshot
        Assert-AgentMemorySnapshotIdentityObjects -InstallRoot $root -Nonce $current.install_nonce -Live $current -Owner $owner -SnapshotManifest $snapshot -SnapshotOwner $owner
        if($snapshot.owner_sid -cne $actor -or [IO.Path]::GetFullPath($snapshot.install_root).TrimEnd('\') -ine [IO.Path]::GetFullPath($owner.intended_root).TrimEnd('\')) {throw 'Activation original creation identity differs.'}
        $keep=$true
        return [pscustomobject]@{path=$path;manifest_path=$mp;current=$current;snapshot=$snapshot;handles=$handles}
    } finally {if(-not $keep){for($i=$handles.Count-1;$i -ge 0;$i--){$handles[$i].Dispose()}}}
}

function Get-AgentMemoryActivationOriginalConsumerText {
    param($Evidence,[string]$Candidate,$RuntimeEvidence)
    $snapshot=$Evidence.snapshot
    $matching=@($RuntimeEvidence | Where-Object {$_.path -ieq $Candidate -and $_.manifest.package_relative_path.Replace('\','/') -ceq $snapshot.package_relative_path.Replace('\','/')})
    if($matching.Count -ne 1){return ($snapshot|ConvertTo-Json -Depth 32)}
    $proof=$matching[0];$known=$proof.manifest
    foreach($name in @('install_nonce','release_revision','data_contract_version','package_relative_path','product_id','agentmemory_version','downstream_version','release_manifest_sha256')) {
        if(-not $known.PSObject.Properties[$name] -or $known.$name -cne $snapshot.$name){throw 'Historical producer and runtime evidence differ.'}
    }
    $expected=@{}
    foreach($property in $known.source_hashes.PSObject.Properties){$key=$property.Name.Replace('\','/');if($expected.ContainsKey($key)){throw 'Ambiguous historical source path.'};$expected[$key]=$property.Value}
    if($expected.Count -ne @($snapshot.source_hashes.PSObject.Properties).Count){throw 'Historical source map has unknown or missing paths.'}
    $projected=$snapshot|ConvertTo-Json -Depth 32|ConvertFrom-Json
    $prefix=$snapshot.package_relative_path.Replace('\','/')+'/'
    foreach($property in @($snapshot.source_hashes.PSObject.Properties)) {
        $key=$property.Name.Replace('\','/')
        if(-not $expected.ContainsKey($key) -or $expected[$key] -isnot [string] -or $expected[$key] -ine $property.Value){throw 'Historical source path or hash is unproven.'}
        if($key.StartsWith($prefix,[StringComparison]::Ordinal)) {
            $relative='agentmemory/'+$key.Substring($prefix.Length)
            if(-not $proof.inventory.Contains($relative) -or $proof.inventory[$relative] -ine $property.Value){throw 'Actual historical runtime inventory differs.'}
            $projected.source_hashes.PSObject.Properties.Remove($property.Name)
        }
    }
    $projected.package_relative_path=''
    return ($projected|ConvertTo-Json -Depth 32)
}

function Get-AgentMemoryRetentionConsumerIssues {
    param([string]$InstallRoot,$Retention,[string[]]$AllCandidates,$RuntimeEvidence=@())
    $result=[ordered]@{unresolved=@()}
    $processes = @(Get-CimInstance Win32_Process -ErrorAction Stop)
    $tasks = @(Get-ScheduledTask -ErrorAction Stop)
    $configFiles = @(Get-ChildItem -LiteralPath (Join-Path $InstallRoot 'config') -File -Recurse | Where-Object { $_.Extension -in @('.json','.yaml','.toml') })
    $evidence=$null
    try {
    try {$evidence=Open-AgentMemoryActivationOriginalEvidence -InstallRoot $InstallRoot}
    catch {$result.unresolved+=@([pscustomobject]@{path=(Join-Path $InstallRoot 'config/install-manifest.json');reason=$_.Exception.Message})}
    $originalInUse=$false
    if($evidence){
        $tokens=@($evidence.path.Replace('\','/'),$evidence.path.Substring($InstallRoot.TrimEnd('\').Length+1).Replace('\','/'),(Split-Path -Leaf $evidence.path))
        $texts=@($processes|ForEach-Object {[string]$_.CommandLine})
        foreach($task in $tasks){foreach($action in $task.Actions){$texts+=@(($action.PSObject.Properties|Where-Object Name -in @('Execute','Arguments','WorkingDirectory')|ForEach-Object Value)-join ' ')}}
        foreach($file in $configFiles){
            if($file.FullName -ieq $evidence.path){continue}
            if($file.FullName -ieq $evidence.manifest_path){
                $active=$evidence.current|ConvertTo-Json -Depth 32|ConvertFrom-Json
                $active.PSObject.Properties.Remove('activation_manifest_original')
                $texts+=@($active|ConvertTo-Json -Depth 32)
            }else{$texts+=@([IO.File]::ReadAllText($file.FullName))}
        }
        foreach($text in $texts){foreach($token in $tokens){if($text.Replace('\\','\').Replace('\','/').IndexOf($token,[StringComparison]::OrdinalIgnoreCase) -ge 0){$originalInUse=$true}}}
    }
    foreach ($candidate in $allCandidates) {
        $candidateNormalized = $candidate.Replace('\','/')
        $candidateRelative = $candidateNormalized.Substring($InstallRoot.Length).TrimStart('/')
        $referenced = $false
        foreach ($process in $processes) { if ([string]$process.CommandLine -and ([string]$process.CommandLine).Replace('\','/').IndexOf($candidateNormalized,[StringComparison]::OrdinalIgnoreCase) -ge 0) { $referenced = $true } }
        foreach ($task in $tasks) { foreach ($action in $task.Actions) { if ((($action.PSObject.Properties | Where-Object Name -in @('Execute','Arguments','WorkingDirectory') | ForEach-Object Value) -join ' ').Replace('\','/').IndexOf($candidateNormalized,[StringComparison]::OrdinalIgnoreCase) -ge 0) { $referenced = $true } } }
        foreach ($file in $configFiles) {
            $text = [IO.File]::ReadAllText($file.FullName)
            if($evidence -and -not $originalInUse -and $file.FullName -ieq $evidence.path){
                try {$text=Get-AgentMemoryActivationOriginalConsumerText -Evidence $evidence -Candidate $candidate -RuntimeEvidence $RuntimeEvidence}
                catch {$result.unresolved+=@([pscustomobject]@{path=$file.FullName;reason=$_.Exception.Message})}
            }
            if ($text.Replace('\\','\').Replace('\','/').IndexOf($candidateNormalized,[StringComparison]::OrdinalIgnoreCase) -ge 0 -or $text.Replace('\\','\').Replace('\','/').IndexOf($candidateRelative,[StringComparison]::OrdinalIgnoreCase) -ge 0) { $referenced = $true } }
        if ($retention.PSObject.Properties['pinned_paths']) { foreach ($pin in $retention.pinned_paths) { $full = [IO.Path]::GetFullPath([string]$pin).TrimEnd('\'); if ($candidate -ieq $full -or $candidate.StartsWith($full + '\',[StringComparison]::OrdinalIgnoreCase) -or $full.StartsWith($candidate + '\',[StringComparison]::OrdinalIgnoreCase)) { $referenced = $true } } }
        if ($referenced) { $result.unresolved += [pscustomobject]@{path=$candidate;reason='Active process, task, configuration consumer or explicit recovery pin.'} }
    }
    return @($result.unresolved)
    } finally {if($evidence){for($i=$evidence.handles.Count-1;$i -ge 0;$i--){$evidence.handles[$i].Dispose()}}}
}

function Get-AgentMemoryRetentionInventoryPlan {
    param([Parameter(Mandatory)][string]$InstallRoot,[Parameter(Mandatory)]$Live,
          [Parameter(Mandatory)]$Predecessor,[Parameter(Mandatory)][string[]]$RecoveryPaths,
          [string]$TransientBackup = '')
    $result = [ordered]@{ status='incomplete'; retained=@(); unresolved=@(); source_preservations=@(); runtime_evidence=@() }
    $retention = $Live.upgrade_retention
    foreach ($manifest in @($live,$predecessor)) {
        if ([string]$manifest.package_relative_path -notmatch '^runtime[\\/]\d+\.\d+\.\d+-codex-r\d+[\\/]agentmemory$') { throw 'Protected runtime package escapes the direct managed runtime layout.' }
    }
    $currentRuntime = [IO.Path]::GetFullPath((Split-Path -Parent (Join-Path $InstallRoot $live.package_relative_path)))
    $previousRuntime = [IO.Path]::GetFullPath((Split-Path -Parent (Join-Path $InstallRoot $predecessor.package_relative_path)))
    $protected = @($currentRuntime,$previousRuntime) + @($RecoveryPaths) + @((Join-Path $InstallRoot 'data'),(Join-Path $InstallRoot 'config'),(Join-Path $InstallRoot 'home'),(Join-Path $InstallRoot '.agentmemory-install-owner.json'))
    foreach ($path in $protected) { Assert-AgentMemoryRetentionPath $path }
    $failureEvidence = Get-AgentMemoryFailureEvidence -InstallRoot $InstallRoot -Manifest $live
    if ($failureEvidence) {
        if ($TransientBackup -and [IO.Path]::GetFullPath($TransientBackup).TrimEnd('\') -ieq $failureEvidence) { throw 'Failure evidence cannot be transient.' }
        $protected += $failureEvidence
        $result.retained += $failureEvidence
    }
    $sourcePreservations = Get-AgentMemorySourcePreservationDeclarations -InstallRoot $InstallRoot -Manifest $live
    $manifests = @($live,$predecessor)
    $backups = @()
    foreach ($entry in @(Get-ChildItem -LiteralPath (Join-Path $InstallRoot 'backups') -Force | Where-Object Name -ne 'releases')) {
        try {
            Assert-AgentMemoryRetentionPath $entry.FullName
            if ($sourcePreservations.ContainsKey($entry.FullName)) {
                $sourceProof = Read-AgentMemorySourcePreservation -Path $entry.FullName -InstallRoot $InstallRoot -Nonce $live.install_nonce -Declaration $sourcePreservations[$entry.FullName]
                $protected += $sourceProof.path
                $result.retained += $sourceProof.path
                $result.source_preservations += $sourceProof
                continue
            }
            if ($entry.PSIsContainer -and $entry.Name -ceq 'rejected' -and @(Get-ChildItem -LiteralPath $entry.FullName -Force).Count -eq 0) { $result.retained += $entry.FullName; continue }
            if (-not $entry.PSIsContainer) { throw 'Unknown backup is protected.' }
            $old = Read-AgentMemoryBackupRecoveryDirectory -Path $entry.FullName -InstallRoot $InstallRoot -Nonce $live.install_nonce
            $manifests += $old
            $backups += $entry.FullName
        } catch { $result.unresolved += [pscustomobject]@{path=$entry.FullName;reason=$_.Exception.Message} }
    }
    foreach ($entry in @(Get-ChildItem -LiteralPath (Join-Path $InstallRoot 'backups/releases') -Force)) {
        if ($entry.FullName -in $RecoveryPaths -or $entry.FullName -ieq $TransientBackup -or $entry.FullName -ieq $failureEvidence) { continue }
        try {
            if ($entry.PSIsContainer -or $entry.Name -notmatch '^[0-9]{8}T[0-9]{9}Z\.zip$') { throw 'Unknown backup is protected.' }
            $old = Read-AgentMemoryRecoveryArchive -Path $entry.FullName -Nonce $live.install_nonce
            $manifests += $old
            $backups += $entry.FullName
        } catch { $result.unresolved += [pscustomobject]@{path=$entry.FullName;reason=$_.Exception.Message} }
    }
    $candidates = @()
    foreach ($runtime in @(Get-ChildItem -LiteralPath (Join-Path $InstallRoot 'runtime') -Force)) {
        if ($runtime.FullName -in @($currentRuntime,$previousRuntime)) { $result.retained += $runtime.FullName; continue }
        try {
            Assert-AgentMemoryRetentionPath $runtime.FullName
            if (-not $runtime.PSIsContainer -or $runtime.Name -notmatch '^\d+\.\d+\.\d+-codex-r\d+$') { throw 'Unknown runtime is protected.' }
            $relative = 'runtime/' + $runtime.Name + '/agentmemory'
            $known = @($manifests | Where-Object { $_.package_relative_path.Replace('\','/') -ceq $relative -and $_.install_nonce -ceq $live.install_nonce })
            if ($known.Count -eq 0) { throw 'Runtime owner is unproven.' }
            $inventory = Get-AgentMemoryRetentionInventory $runtime.FullName -PackageJunctions
            $expected = [ordered]@{}
            foreach ($property in $known[0].source_hashes.PSObject.Properties) {
                $key = $property.Name.Replace('\','/')
                if ($key.StartsWith($relative + '/', [StringComparison]::Ordinal)) { $expected[$key.Substring(('runtime/' + $runtime.Name + '/').Length)] = $property.Value }
            }
            $actualFiles = @($inventory.Keys | Where-Object { -not $_.EndsWith('/') })
            if ($expected.Count -eq 0 -or $expected.Count -ne $actualFiles.Count) { throw 'Runtime file ownership differs.' }
            foreach ($key in $actualFiles) { if (-not $expected.Contains($key) -or $expected[$key] -ine $inventory[$key]) { throw 'Runtime bytes differ from owned manifest.' } }
            $result.runtime_evidence+=@([pscustomobject]@{path=$runtime.FullName;manifest=$known[0];inventory=$inventory})
            $candidates += $runtime.FullName
        } catch { $result.unresolved += [pscustomobject]@{path=$runtime.FullName;reason=$_.Exception.Message} }
    }
    $allCandidates = @($candidates) + @($backups)
    if ($TransientBackup) { $allCandidates += $TransientBackup }
    if ($result.unresolved.Count) {
        $result.candidates = @($allCandidates); $result.protected = @($protected)
        return [pscustomobject]$result
    }
    $result.status = if ($result.unresolved.Count) { 'incomplete' } else { 'planned' }
    $result.candidates = @($allCandidates)
    $result.protected = @($protected)
    return [pscustomobject]$result
}

function Get-AgentMemoryRetentionPlan {
    param([Parameter(Mandatory)][string]$InstallRoot,[Parameter(Mandatory)]$Live,
          [Parameter(Mandatory)]$Predecessor,[Parameter(Mandatory)][string[]]$RecoveryPaths,
          [string]$TransientBackup = '')
    $plan=Get-AgentMemoryRetentionInventoryPlan -InstallRoot $InstallRoot -Live $Live -Predecessor $Predecessor -RecoveryPaths $RecoveryPaths -TransientBackup $TransientBackup
    if (-not $plan.unresolved.Count) {
        $plan.unresolved+=@(Get-AgentMemoryRetentionConsumerIssues -InstallRoot $InstallRoot -Retention $Live.upgrade_retention -AllCandidates $plan.candidates -RuntimeEvidence $plan.runtime_evidence)
        $plan.status=if($plan.unresolved.Count){'incomplete'}else{'planned'}
    }
    return $plan
}

function Complete-AgentMemoryAutomaticRetention {
    param([string]$InstallRoot, $CurrentManifest, [string]$TransientBackup = '',
          [AllowEmptyCollection()][string[]]$AllowedRetirementPaths,$GeneratedTransientBackup)
    $result = [ordered]@{ status = 'incomplete'; attempted = @(); recycled = @(); retained = @(); unresolved = @(); source_preservations = @() }
    $lock = $null
    try {
        Assert-AgentMemoryRetentionPath $InstallRoot
        $lock = [IO.File]::Open((Join-Path $InstallRoot 'data/startup.lock'),'OpenOrCreate','ReadWrite','None')
        $live = ConvertFrom-AgentMemoryCloseoutObjectJson ([IO.File]::ReadAllText((Join-Path $InstallRoot 'config/install-manifest.json')))
        if ($live.install_nonce -cne $CurrentManifest.install_nonce -or $live.release_revision -cne $CurrentManifest.release_revision) { throw 'Installation changed before retention.' }
        $owner = Get-Content -LiteralPath (Join-Path $InstallRoot '.agentmemory-install-owner.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($owner.install_nonce -cne $live.install_nonce) { throw 'Live retention owner changed.' }
        Assert-AgentMemoryCloseoutMetadata -Manifest $live -InstallRoot $InstallRoot
        $retention = $live.upgrade_retention
        $archive = [IO.Path]::GetFullPath([string]$retention.recovery_archive)
        if ((Split-Path -Parent $archive) -ine (Join-Path $InstallRoot 'backups/releases')) { throw 'Recovery archive escapes installation.' }
        if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ine $retention.recovery_sha256) { throw 'Required recovery archive changed.' }
        $predecessor = Read-AgentMemoryRecoveryArchive -Path $archive -Nonce $live.install_nonce -RequireComplete
        if ($predecessor.release_revision -cne $retention.immediate_predecessor.release_revision -or $predecessor.package_relative_path -cne $retention.immediate_predecessor.package_relative_path -or $predecessor.data_contract_version -ne $retention.immediate_predecessor.data_contract_version -or $predecessor.release_revision -ceq $live.release_revision) { throw 'Actual predecessor recovery is unproven.' }
        $plan = Get-AgentMemoryRetentionPlan -InstallRoot $InstallRoot -Live $live -Predecessor $predecessor -RecoveryPaths @($archive) -TransientBackup $TransientBackup
        $result.retained = @($plan.retained)
        $result.unresolved = @($plan.unresolved)
        $result.source_preservations = @($plan.source_preservations)
        if ($result.unresolved.Count) { return [pscustomobject]$result }
        $protected = $plan.protected
        $allCandidates = $plan.candidates
        if ($PSBoundParameters.ContainsKey('AllowedRetirementPaths')) {
            if ($TransientBackup) { Assert-AgentMemoryGeneratedTransientBackup -InstallRoot $InstallRoot -Path $TransientBackup -Proof $GeneratedTransientBackup -Manifest $live }
            $scopedCandidates=@($allCandidates|Where-Object {-not $TransientBackup -or -not [StringComparer]::OrdinalIgnoreCase.Equals($_,[IO.Path]::GetFullPath($TransientBackup).TrimEnd('\'))})
            Assert-AgentMemoryRetirementSelection -Candidates $scopedCandidates -AllowedPaths $AllowedRetirementPaths
        }
        $candidates = @($allCandidates | Where-Object { $_.StartsWith((Join-Path $InstallRoot 'runtime')+'\',[StringComparison]::OrdinalIgnoreCase) })
        foreach ($candidate in $allCandidates) {
            if ($PSBoundParameters.ContainsKey('AllowedRetirementPaths') -and $TransientBackup -and [StringComparer]::OrdinalIgnoreCase.Equals($candidate,[IO.Path]::GetFullPath($TransientBackup).TrimEnd('\'))) {
                Assert-AgentMemoryGeneratedTransientBackup -InstallRoot $InstallRoot -Path $TransientBackup -Proof $GeneratedTransientBackup -Manifest $live
            }
            $attempt = [pscustomobject]@{path=$candidate;original_present=$true;verified=$false}
            $result.attempted += $attempt
            $result.recycled += Invoke-AgentMemoryRetentionRecycle -Path $candidate -ProtectedPaths $protected -PackageJunctions:($candidates -contains $candidate)
            $attempt.original_present = $false; $attempt.verified = $true
        }
        $result.retained += $archive
        $result.status = if ($result.unresolved.Count) { 'incomplete' } else { 'disposed' }
    } catch { $result.error = $_.Exception.Message; foreach ($attempt in $result.attempted) { $attempt.original_present = Test-Path -LiteralPath $attempt.path } }
    finally { if ($lock) { $lock.Dispose() } }
    return [pscustomobject]$result
}
