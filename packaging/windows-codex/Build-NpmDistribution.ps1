param(
    [Parameter(Mandatory = $true)][string]$ReleaseRoot,
    [Parameter(Mandatory = $true)][string]$OutputDirectory,
    [Parameter(Mandatory = $true)][string]$QualificationPath,
    [ValidateSet('full','bounded-operating-preview-v1','bounded-native-event-preview-v1')][string]$QualificationProfile = 'full'
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Write-BoundedPreviewScope([string]$Archive, [string]$OutputDirectory, [string]$PackageRoot, [string]$ScopeText) {
    $name = 'PREVIEW-SCOPE.json'
    $destinations = @((Join-Path $OutputDirectory $name), (Join-Path $PackageRoot $name))
    foreach ($destination in $destinations) {
        if (Test-Path -LiteralPath $destination) { throw 'Preview scope destination already exists.' }
    }
    $zip = [IO.Compression.ZipFile]::Open($Archive, [IO.Compression.ZipArchiveMode]::Update)
    try {
        foreach ($item in $zip.Entries) {
            $entryName = $item.FullName.Replace('\', '/')
            if ($entryName.TrimEnd('/').Equals($name, [StringComparison]::OrdinalIgnoreCase) -or
                $entryName.StartsWith($name + '/', [StringComparison]::OrdinalIgnoreCase)) {
                throw 'Preview scope archive entry already exists.'
            }
        }
        $entry = $zip.CreateEntry($name, [IO.Compression.CompressionLevel]::Optimal)
        $stream = $entry.Open()
        try {
            $bytes = [Text.UTF8Encoding]::new($false).GetBytes($ScopeText)
            $stream.Write($bytes, 0, $bytes.Length)
        } finally { $stream.Dispose() }
    } finally { $zip.Dispose() }
    foreach ($destination in $destinations) {
        [IO.File]::WriteAllText($destination, $ScopeText, [Text.UTF8Encoding]::new($false))
    }
}
$sourceRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$release = [IO.Path]::GetFullPath($ReleaseRoot)
$qualification = Get-Content -LiteralPath $QualificationPath -Raw | ConvertFrom-Json
if ($qualification.PSObject.Properties['storage_lifecycle']) { throw 'Private scratch install candidates cannot become public distributions; build a delivery outside owned task scratch.' }
$output = [IO.Path]::GetFullPath($OutputDirectory)
if (Test-Path -LiteralPath $output) { throw 'OutputDirectory already exists.' }
if ($output.StartsWith($release.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Distribution output must be outside ReleaseRoot.' }
$manifestPath = Join-Path $release 'release-manifest.json'
$manifest = Get-Content -Encoding UTF8 -Raw -LiteralPath $manifestPath | ConvertFrom-Json
$version = [string]$manifest.downstream_version
$head = (& git -C $sourceRoot rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $head -ne [string]$manifest.source_commit) { throw 'Release and packaging source commits differ.' }
$dirty = @(& git -C $sourceRoot status --porcelain --untracked-files=normal)
if ($LASTEXITCODE -ne 0 -or $dirty.Count -gt 0) { throw 'Distribution requires a clean source checkout.' }
if ($version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$' -or [string]$manifest.product_id -ne 'agentmemory-codex-windows') { throw 'Invalid downstream release identity.' }
$links = @(Get-ChildItem -Force -Recurse -LiteralPath $release | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint })
if ($links.Count -gt 0) { throw 'Portable ZIP requires a physical hoisted payload without links or junctions.' }
foreach ($file in @($manifest.release_files) + @($manifest.immutable_files)) {
    $base = if ($file -in $manifest.release_files) { $release } else { Join-Path $release 'payload' }
    $target = [IO.Path]::GetFullPath((Join-Path $base ([string]$file.path)))
    if (-not $target.StartsWith($base.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase) -or
        (Get-FileHash -Algorithm SHA256 -LiteralPath $target).Hash -ne [string]$file.sha256) { throw "Invalid release file: $($file.path)" }
}
$expectedCount = @($manifest.release_files).Count + @($manifest.immutable_files).Count + 1
if (@(Get-ChildItem -Force -Recurse -File -LiteralPath $release).Count -ne $expectedCount) { throw 'Release contains unmanifested files.' }
$node = [string](Get-Command node.exe -ErrorAction Stop).Source
$previewAdmission = $null
if ($QualificationProfile -eq 'full') {
& $node (Join-Path $PSScriptRoot 'verification\distribution-qualification.mjs') verify $sourceRoot $release $QualificationPath $head
if ($LASTEXITCODE -ne 0) { throw 'Distribution requires matching successful build, Windows and native operating qualification.' }
} else {
    $previewOutput = @(& $node (Join-Path $PSScriptRoot 'verification\preview-qualification.mjs') verify-bounded-preview $sourceRoot $release $QualificationPath $head)
    if ($LASTEXITCODE -ne 0) { throw 'Bounded preview requires final build and original local operating/conversation evidence.' }
    $previewAdmission = ($previewOutput -join "`n") | ConvertFrom-Json
    if ($previewAdmission.validation -cne $QualificationProfile -or $previewAdmission.production_qualified -ne $false -or $previewAdmission.windows4 -cne 'not_run' -or $previewAdmission.full_native_e2e -cne 'not_run') { throw 'Bounded preview returned an invalid qualification scope.' }
}
[void][IO.Directory]::CreateDirectory($output)
$asset = "agentmemory-codex-windows-$version-win32-x64.zip"
$archive = Join-Path $output $asset
[IO.Compression.ZipFile]::CreateFromDirectory($release, $archive, [IO.Compression.CompressionLevel]::Optimal, $false)
$packageRoot = Join-Path $output 'npm-package'
[void][IO.Directory]::CreateDirectory($packageRoot)
foreach ($name in @('cli.mjs', 'Expand-Release.ps1')) { Copy-Item -LiteralPath (Join-Path $PSScriptRoot "npm\$name") -Destination $packageRoot }
$noticeFiles = @('LICENSE', 'NOTICE', 'iii-LICENSE_ELv2', 'iii-NOTICE', 'iii-PATENTS', 'iii-workers-LICENSE', 'THIRD-PARTY-NOTICES.md')
foreach ($name in $noticeFiles) { Copy-Item -LiteralPath (Join-Path $release $name) -Destination $packageRoot }
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'npm\README.md') -Destination $packageRoot
# Finalize the ZIP scope before computing its descriptor hash.
if ($QualificationProfile -ne 'full') {
    $scope = [ordered]@{ schema_version = 1; profile = $QualificationProfile; source_commit = $head
        manifest_sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $manifestPath).Hash.ToLowerInvariant()
        validation = $previewAdmission.validation; production_qualified = $false
        windows4 = 'not_run'; full_native_e2e = 'not_run'
        evidence_scope = 'Hash-bound build and local-PC operating/conversation records; operator review required'
        conversation_scope = $previewAdmission.conversation_scope
        whole_conversation_verified = $false
        whole_database_or_original_equivalence_verified = $false }
    $scopeText = $scope | ConvertTo-Json -Depth 5
    Write-BoundedPreviewScope -Archive $archive -OutputDirectory $output -PackageRoot $packageRoot -ScopeText $scopeText
}
$descriptor = [ordered]@{ schema_version = 1; product_id = 'agentmemory-codex-windows'; version = $version; source_commit = $head
    url = "https://github.com/M-T-D-N/agentmemory-codex-windows/releases/download/v$version/$asset"
    archive_sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $archive).Hash.ToLowerInvariant()
    archive_bytes = (Get-Item -LiteralPath $archive).Length
    manifest_sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $manifestPath).Hash.ToLowerInvariant() }
$package = [ordered]@{ name = 'agentmemory-codex-windows'; version = $version; description = $(if ($QualificationProfile -eq 'full') { 'Verified Windows/Codex installer for the independent AgentMemory downstream' } else { 'Technical Preview installer with bounded local-PC evidence; Windows/native E2E not qualified' })
    type = 'module'; bin = @{ 'agentmemory-codex-windows' = 'cli.mjs' }; license = 'Apache-2.0'; os = @('win32'); cpu = @('x64'); engines = @{ node = '>=24' }
    repository = @{ type = 'git'; url = 'git+https://github.com/M-T-D-N/agentmemory-codex-windows.git' }
    files = @('cli.mjs', 'Expand-Release.ps1', 'release.json', 'README.md') + $noticeFiles }
$utf8 = New-Object Text.UTF8Encoding($false)
if ($QualificationProfile -ne 'full') {
    $package.files += 'PREVIEW-SCOPE.json'
    $package.agentmemoryQualificationProfile = $QualificationProfile
}
[IO.File]::WriteAllText((Join-Path $packageRoot 'release.json'), ($descriptor | ConvertTo-Json), $utf8)
[IO.File]::WriteAllText((Join-Path $packageRoot 'package.json'), ($package | ConvertTo-Json -Depth 5), $utf8)
Push-Location $packageRoot
try {
    $pnpm = [string](Get-Command pnpm -CommandType Application -ErrorAction Stop).Source
    & $pnpm --config.ignore-scripts=true pack --json --pack-destination $output
    if ($LASTEXITCODE -ne 0) { throw 'pnpm pack failed.' }
} finally { Pop-Location }
$tarball = Join-Path $output "agentmemory-codex-windows-$version.tgz"
if (-not (Test-Path -LiteralPath $tarball -PathType Leaf) -or (Get-Item -LiteralPath $tarball).Length -lt 1) { throw 'Pack did not produce the expected npm tarball.' }
Copy-Item -LiteralPath (Join-Path $packageRoot 'release.json') -Destination (Join-Path $output 'release.json')
$checksumAssets = @($asset, "agentmemory-codex-windows-$version.tgz", 'release.json')
if ($QualificationProfile -ne 'full') { $checksumAssets += 'PREVIEW-SCOPE.json' }
$checksumLines = foreach ($name in $checksumAssets) {
    $digest = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $output $name)).Hash.ToLowerInvariant()
    "$digest  $name"
}
[IO.File]::WriteAllText((Join-Path $output 'SHA256SUMS.txt'), (($checksumLines -join "`n") + "`n"), $utf8)
[ordered]@{ success = $true; source_commit = $head; archive = $archive; archive_sha256 = $descriptor.archive_sha256
    npm_tarball = $tarball; npm_tarball_sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $tarball).Hash.ToLowerInvariant(); package_root = $packageRoot } | ConvertTo-Json
