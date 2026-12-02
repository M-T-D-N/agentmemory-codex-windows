[CmdletBinding(DefaultParameterSetName = 'Release')]
param(
    [Parameter(Mandatory = $true, ParameterSetName = 'Release')][string]$OutputDirectory,
    [Parameter(ParameterSetName = 'Release')][switch]$PrivateInstallCandidate,
    [Parameter(ParameterSetName = 'Release')][switch]$PinPrivateInstallCandidate,
    [Parameter(Mandatory = $true, ParameterSetName = 'Release')]
    [Parameter(Mandatory = $true, ParameterSetName = 'Diagnostic')][string]$IiiEnginePath,
    [Parameter(Mandatory = $true, ParameterSetName = 'Release')]
    [Parameter(Mandatory = $true, ParameterSetName = 'Diagnostic')][string]$IiiStatePath,
    [Parameter(Mandatory = $true, ParameterSetName = 'Release')]
    [Parameter(Mandatory = $true, ParameterSetName = 'Diagnostic')][string]$IiiHttpPath,
    [Parameter(Mandatory = $true, ParameterSetName = 'Release')]
    [Parameter(Mandatory = $true, ParameterSetName = 'Diagnostic')][string]$IiiSourceMaterial,
    [string]$NodePath = '',
    [string]$ScratchDirectory = '',
    [string]$ReleaseRevision = 'r32',
    [switch]$SkipTests,
    [switch]$Offline,
    [Parameter(ParameterSetName = 'Release')][string]$UserLibvipsInputDirectory = '',
    [Parameter(ParameterSetName = 'Release')][string]$NativeSourceEvidenceArchive = '',
    [Parameter(Mandatory = $true, ParameterSetName = 'Validation')][switch]$ValidationOnly,
    [Parameter(Mandatory = $true, ParameterSetName = 'Diagnostic')][switch]$DiagnosticOnly,
    [Parameter(Mandatory = $true, ParameterSetName = 'Diagnostic')][string]$QualificationScript,
    [Parameter(Mandatory = $true, ParameterSetName = 'CloseoutPackages')][switch]$CloseoutPackages,
    [Parameter(Mandatory = $true, ParameterSetName = 'CloseoutPackages')][string]$InstallRoot,
    [Parameter(Mandatory = $true, ParameterSetName = 'CloseoutPackages')][string[]]$RetirePackageRoots,
    [Parameter(ParameterSetName = 'CloseoutPackages')][string[]]$ProtectedPackagePaths = @(),
    [Parameter(ParameterSetName = 'CloseoutPackages')][string]$RecycleStagingDirectory = '',
    [Parameter(ParameterSetName = 'CloseoutPackages')][switch]$ConsumersPublicationDiagnosisEnded,
    [Parameter(ParameterSetName = 'CloseoutPackages')][switch]$Execute
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if ($CloseoutPackages) {
    if ([string]::IsNullOrWhiteSpace($ScratchDirectory)) { throw 'Package closeout requires an explicit task ScratchDirectory.' }
    . (Join-Path $PSScriptRoot 'powershell\agentmemory-upgrade-retention.ps1')
    . (Join-Path $PSScriptRoot 'powershell\Complete-ReleaseBackupReview.ps1')
    . (Join-Path $PSScriptRoot 'powershell\Complete-PackageCloseout.ps1')
    $closeout = Complete-AgentMemoryPackageCloseout -ScratchDirectory $ScratchDirectory -InstallRoot $InstallRoot -RetirePackageRoots $RetirePackageRoots -ProtectedPackagePaths $ProtectedPackagePaths -RecycleStagingDirectory $RecycleStagingDirectory -ConsumersPublicationDiagnosisEnded:$ConsumersPublicationDiagnosisEnded -Execute:$Execute
    $closeout | ConvertTo-Json -Depth 100
    if ($closeout.status -eq 'incomplete') { exit 1 }
    return
}

$buildKind = if ($ValidationOnly) { 'validation' } elseif ($DiagnosticOnly) { 'diagnostic' } else { 'release_candidate' }
if ($buildKind -eq 'release_candidate' -and $SkipTests) {
    throw 'Release candidates cannot skip tests. Use ValidationOnly or DiagnosticOnly for unqualified development work.'
}

function Get-BuildSourceSnapshot {
    $snapshotOutput = & $node (Join-Path $PSScriptRoot 'verification\distribution-qualification.mjs') snapshot $sourceRoot
    if ($LASTEXITCODE -ne 0) { throw 'Could not bind qualification to source inputs.' }
    return ($snapshotOutput | Out-String | ConvertFrom-Json)
}

function Get-BuildTestProof {
    param([string]$Name, [object[]]$Lines)
    $logRoot = if ($buildKind -eq 'release_candidate') { $outputRoot } else { $scratchRoot }
    $path = Join-Path $logRoot ("qualification-$Name.log")
    [IO.File]::WriteAllText($path, ($Lines | Out-String), (New-Object Text.UTF8Encoding($false)))
    $proof = & $node (Join-Path $PSScriptRoot 'verification\distribution-qualification.mjs') suite $path $Name
    if ($LASTEXITCODE -ne 0) { throw "Could not qualify $Name test outcomes." }
    return ($proof | Out-String | ConvertFrom-Json)
}

function Assert-PhysicalDirectoryPath {
    param([Parameter(Mandatory = $true)][string]$Path)
    $cursor = [System.IO.Path]::GetFullPath($Path)
    while ($cursor) {
        if (Test-Path -LiteralPath $cursor) {
            $item = Get-Item -Force -LiteralPath $cursor
            if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw "Build scratch path is not a physical directory: $cursor"
            }
        }
        $cursor = [System.IO.Path]::GetDirectoryName($cursor)
    }
}

function Remove-BuildScratch {
    param([Parameter(Mandatory = $true)][string]$Path, [Parameter(Mandatory = $true)][string]$Parent)
    if ([IO.Path]::GetDirectoryName($Path) -ne $Parent) { throw 'Build scratch parent changed.' }
    Assert-PhysicalDirectoryPath -Path $Path
    if (-not (Test-Path -LiteralPath $Path -PathType Container)) { throw "Build scratch directory disappeared: $Path" }
    $pending = New-Object 'System.Collections.Generic.Stack[string]'
    $pending.Push($Path)
    while ($pending.Count -gt 0) {
        foreach ($item in Get-ChildItem -Force -LiteralPath $pending.Pop()) {
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "Build scratch contains a reparse point: $($item.FullName)"
            }
            if ($item.PSIsContainer) { $pending.Push($item.FullName) }
        }
    }
    Remove-Item -LiteralPath $Path -Recurse -Force
    if ((Test-Path -LiteralPath $Path) -or -not (Test-Path -LiteralPath $Parent -PathType Container)) {
        throw "Build scratch cleanup verification failed: $Path"
    }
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

$sourceRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$sourceCommit = (& git -C $sourceRoot rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $sourceCommit -notmatch '^[a-f0-9]{40}$') { throw 'Build requires a Git source commit.' }
$sourceDirty = @(& git -C $sourceRoot status --porcelain --untracked-files=normal)
if ($LASTEXITCODE -ne 0) { throw 'Could not inspect source checkout.' }
if (-not $ValidationOnly -and -not $DiagnosticOnly -and $sourceDirty.Count -gt 0) { throw 'Build requires a clean source checkout.' }
if ($DiagnosticOnly) {
    $QualificationScript = [IO.Path]::GetFullPath($QualificationScript)
    if (-not (Test-Path -LiteralPath $QualificationScript -PathType Leaf) -or [IO.Path]::GetExtension($QualificationScript) -ine '.ps1') {
        throw 'Diagnostic qualification requires an existing PowerShell script.'
    }
    Assert-PhysicalDirectoryPath -Path ([IO.Path]::GetDirectoryName($QualificationScript))
    if ((Get-Item -Force -LiteralPath $QualificationScript).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'Diagnostic qualification script is a reparse point.'
    }
}
if (-not $ValidationOnly -and -not $DiagnosticOnly) {
    $outputRoot = [System.IO.Path]::GetFullPath($OutputDirectory)
    $privateScratch = $null
    if ($ScratchDirectory -match '^D:[\\/]Workspace[\\/]scratch[\\/]agentmemory[\\/][a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}([\\/].*)?$' -and $ScratchDirectory.IndexOfAny([char[]]'*?[]') -lt 0) {
        $declaredScratch = [IO.Path]::GetFullPath($ScratchDirectory).TrimEnd('\')
        if ($outputRoot.StartsWith($declaredScratch + '\',[StringComparison]::OrdinalIgnoreCase)) {
            Assert-PhysicalDirectoryPath -Path $declaredScratch
            Assert-PhysicalDirectoryPath -Path $outputRoot
            $privateScratch = $declaredScratch
        }
    }
    if (($PrivateInstallCandidate -or $PinPrivateInstallCandidate) -and -not $privateScratch) { throw 'Private install candidates require a literal D Workspace scratch/agentmemory/task-UUID boundary and OutputDirectory within it.' }
    if (Test-Path -LiteralPath $outputRoot) {
        throw "OutputDirectory already exists: $outputRoot"
    }
}

$node = $NodePath
if ([string]::IsNullOrWhiteSpace($node)) {
    $node = [string](Get-Command node.exe -ErrorAction Stop).Source
}
$node = [System.IO.Path]::GetFullPath($node)
$pnpm = [string](Get-Command pnpm.cmd -ErrorAction Stop).Source
foreach ($required in @($node, (Join-Path $sourceRoot 'pnpm-lock.yaml'), (Join-Path $sourceRoot 'pnpm-workspace.yaml'), (Join-Path $sourceRoot 'upstream-source.json'))) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
        throw "Required build input is missing: $required"
    }
}

$packageJson = Get-Content -Encoding UTF8 -Raw -LiteralPath (Join-Path $sourceRoot 'package.json') | ConvertFrom-Json
$packageManager = $packageJson.PSObject.Properties['packageManager']
if ($null -eq $packageManager -or [string]$packageManager.Value -notmatch '^pnpm@([0-9]+\.[0-9]+\.[0-9]+)$') {
    throw 'package.json packageManager must pin an exact pnpm version (pnpm@X.Y.Z).'
}
$expectedPnpmVersion = $Matches[1]
$scratchParent = $ScratchDirectory
if ([string]::IsNullOrWhiteSpace($scratchParent)) { $scratchParent = $env:WORKSPACE_TASK_ROOT }
if ([string]::IsNullOrWhiteSpace($scratchParent)) { $scratchParent = [IO.Path]::GetTempPath() }
$scratchParent = [IO.Path]::GetFullPath($scratchParent).TrimEnd([IO.Path]::DirectorySeparatorChar)
if ($scratchParent -match '^[A-Za-z]:$') { $scratchParent += [IO.Path]::DirectorySeparatorChar }
Assert-PhysicalDirectoryPath -Path $scratchParent
Push-Location $sourceRoot
try {
    $pnpmVersionLines = @(& $pnpm --version --config.manage-package-manager-versions=false --config.pm-on-fail=ignore)
    $pnpmVersionExit = $LASTEXITCODE
}
finally { Pop-Location }
if ($pnpmVersionExit -ne 0) { throw "Could not read selected pnpm version (exit $pnpmVersionExit)." }
$pnpmVersion = ($pnpmVersionLines -join [Environment]::NewLine).Trim()
if ($pnpmVersion -cne $expectedPnpmVersion) {
    throw "pnpm version mismatch: package.json requires $expectedPnpmVersion; selected pnpm reported '$pnpmVersion'. No dependency installation or tool replacement was performed."
}

if (-not $ValidationOnly) {
    $thirdParty = Get-Content -Encoding UTF8 -Raw -LiteralPath (Join-Path $PSScriptRoot 'config\third-party-inputs.json') | ConvertFrom-Json
    . (Join-Path $PSScriptRoot 'build\windows-native-inputs.ps1')
    $statePatch = Join-Path $PSScriptRoot $thirdParty.iii_state.patch
    if ($thirdParty.iii_state.state_durability -ne 'file-flush-v1' -or $thirdParty.iii_state.build_profile -ne 'release' -or
        (Get-NormalizedTextSha256 -Path $statePatch) -ne $thirdParty.iii_state.patch_sha256) {
        throw 'State worker release provenance or durability patch mismatch.'
    }
    $nativeInputs = @(
        @{ path = $IiiEnginePath; hash = $thirdParty.iii_engine.sha256; target = 'payload\bin\iii.exe' }
        @{ path = $IiiStatePath; hash = $thirdParty.iii_state.sha256; target = 'payload\bin\iii-state.exe' }
        @{ path = $IiiHttpPath; hash = $thirdParty.iii_http.sha256; target = 'payload\bin\iii-http.exe' }
        @{ path = $IiiSourceMaterial; hash = $thirdParty.iii_sources.sha256; target = 'III-WINDOWS-SOURCES.zip' }
    )
    foreach ($inputRow in $nativeInputs) {
        Assert-PhysicalDirectoryPath -Path ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($inputRow.path)))
        Read-AgentMemoryNativeInput -Path $inputRow.path -ExpectedSha256 $inputRow.hash
    }
    foreach ($notice in @(@{ file='iii-LICENSE_ELv2'; hash=$thirdParty.iii_engine.license_sha256 },
                            @{ file='iii-workers-LICENSE'; hash=$thirdParty.iii_state.license_sha256 })) {
        if ((Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $PSScriptRoot ('licenses\' + $notice.file))).Hash -ne $notice.hash) {
            throw "Native component license mismatch: $($notice.file)"
        }
    }
}

$version = [string]$packageJson.version
$downstreamVersion = [string]$packageJson.agentmemoryDownstream.version
if ($packageJson.agentmemoryDownstream.dataContractVersion -ne 5) {
    throw 'This managed runtime requires data contract version 5.'
}
if ($downstreamVersion -notmatch '^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$') {
    throw 'package.json agentmemoryDownstream.version must be a semantic version.'
}
if ($ReleaseRevision -notmatch '^r[1-9][0-9]*$') {
    throw 'ReleaseRevision must use the form r1, r2, and so on.'
}
if (-not $ValidationOnly -and -not $DiagnosticOnly) {
    $runtimeRelease = "$version-codex-$ReleaseRevision"
    $releaseRoot = Join-Path $outputRoot "agentmemory-codex-windows-$downstreamVersion"
    $payloadRoot = Join-Path $releaseRoot 'payload'
    $runtimePackageRoot = Join-Path $payloadRoot "runtime\$runtimeRelease\agentmemory"
    [void][System.IO.Directory]::CreateDirectory($releaseRoot)

}

[void][IO.Directory]::CreateDirectory($scratchParent)
$scratchRoot = Join-Path $scratchParent ("agentmemory-build-" + [Guid]::NewGuid().ToString('N'))
[void](New-Item -ItemType Directory -Path $scratchRoot -ErrorAction Stop)
$buildSucceeded = $false
$priorEnvironment = @{}
foreach ($name in @('NODE_OPTIONS', 'CI', 'TEMP', 'TMP', 'TMPDIR', 'NODE_COMPILE_CACHE', 'AGENTMEMORY_INTEGRATION', 'AGENTMEMORY_CURATE', 'AGENTMEMORY_SYNTHETIC_TEST_ROOT')) {
    $priorEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}
try {
if ($DiagnosticOnly) {
    $runtimeRelease = "$version-codex-$ReleaseRevision"
    $releaseRoot = Join-Path $scratchRoot "agentmemory-codex-windows-$downstreamVersion"
    $payloadRoot = Join-Path $releaseRoot 'payload'
    $runtimePackageRoot = Join-Path $payloadRoot "runtime\$runtimeRelease\agentmemory"
    [void][IO.Directory]::CreateDirectory($releaseRoot)
}
$priorNodeOptions = $priorEnvironment['NODE_OPTIONS']
foreach ($name in @('TEMP', 'TMP', 'TMPDIR')) { [Environment]::SetEnvironmentVariable($name, $scratchRoot, 'Process') }
$env:NODE_COMPILE_CACHE = Join-Path $scratchRoot 'node-compile-cache'
$env:CI = 'true'
$env:AGENTMEMORY_INTEGRATION = '0'
$env:AGENTMEMORY_CURATE = '0'
$env:AGENTMEMORY_SYNTHETIC_TEST_ROOT = $scratchRoot
$nodeHeapOption = '--max-old-space-size=12288'
if ([string]::IsNullOrWhiteSpace($priorNodeOptions)) {
    $env:NODE_OPTIONS = $nodeHeapOption
}
elseif ($priorNodeOptions -notmatch '(?:^|\s)--max-old-space-size(?:=|\s)') {
    $env:NODE_OPTIONS = "$priorNodeOptions $nodeHeapOption"
}

if ($buildKind -eq 'release_candidate') { $sourceInputBefore = Get-BuildSourceSnapshot }
$suiteProofs = [ordered]@{}
$userLibraryBinding = $null

$pnpmLayout = '--config.node-linker=hoisted'
$priorDepsCheck = $env:pnpm_config_verify_deps_before_run
Push-Location $sourceRoot
try {
    # pnpm reads this child-process setting after CLI options (including inside a parent pnpm script).
    $env:pnpm_config_verify_deps_before_run = 'error'
    [string[]]$networkArguments = if ($Offline) { @('--offline') } else { @() }
    & $pnpm --config.confirmModulesPurge=false $pnpmLayout install --frozen-lockfile @networkArguments
    if ($LASTEXITCODE -ne 0) { throw "pnpm install failed with exit code $LASTEXITCODE" }

    & $pnpm $pnpmLayout run skills:check
    if ($LASTEXITCODE -ne 0) { throw "skills check failed with exit code $LASTEXITCODE" }

    & $pnpm $pnpmLayout run typecheck
    if ($LASTEXITCODE -ne 0) { throw "typecheck failed with exit code $LASTEXITCODE" }

    & $pnpm $pnpmLayout run build
    if ($LASTEXITCODE -ne 0) { throw "build failed with exit code $LASTEXITCODE" }

    if (-not $SkipTests) {
        $testSuites = Get-Content -Encoding UTF8 -Raw -LiteralPath (Join-Path $PSScriptRoot 'test-suites.json') | ConvertFrom-Json
        & $pnpm $pnpmLayout test | Tee-Object -Variable sourceTestLines | Out-Host
        if ($LASTEXITCODE -ne 0) { throw "test suite failed with exit code $LASTEXITCODE" }
        $suiteProofs.source = Get-BuildTestProof -Name source -Lines $sourceTestLines
        & $node --test --test-reporter=tap @($testSuites.adapter) | Tee-Object -Variable adapterTestLines | Out-Host
        if ($LASTEXITCODE -ne 0) { throw "Codex adapter tests failed with exit code $LASTEXITCODE" }
        $suiteProofs.adapter = Get-BuildTestProof -Name adapter -Lines $adapterTestLines
        & $node --test --test-reporter=tap @($testSuites.packaging) | Tee-Object -Variable packagingTestLines | Out-Host
        if ($LASTEXITCODE -ne 0) { throw "npm distribution tests failed with exit code $LASTEXITCODE" }
        $suiteProofs.packaging = Get-BuildTestProof -Name packaging -Lines $packagingTestLines
    }

    if (-not $ValidationOnly) {
    & $pnpm --config.inject-workspace-packages=true $pnpmLayout --filter '@agentmemory/agentmemory' deploy @networkArguments --prod $runtimePackageRoot
    if ($LASTEXITCODE -ne 0) { throw "pnpm deploy failed with exit code $LASTEXITCODE" }
    Get-ChildItem -Recurse -Directory -Filter '.bin' -LiteralPath (Join-Path $runtimePackageRoot 'node_modules') |
        Sort-Object { $_.FullName.Length } -Descending |
        Remove-Item -Recurse -Force
    foreach ($metadataName in @('.modules.yaml', '.pnpm-workspace-state-v1.json')) {
        $modulesMetadata = Join-Path $runtimePackageRoot ('node_modules\' + $metadataName)
        if (Test-Path -LiteralPath $modulesMetadata -PathType Leaf) {
            Remove-Item -LiteralPath $modulesMetadata -Force
        }
    }
    foreach ($metadataName in @('pnpm-lock.yaml', 'pnpm-workspace.yaml')) {
        $metadata = Join-Path $runtimePackageRoot $metadataName
        if (Test-Path -LiteralPath $metadata -PathType Leaf) { Remove-Item -LiteralPath $metadata -Force }
    }
    & $node (Join-Path $PSScriptRoot 'build\windows-node-payload.mjs') $runtimePackageRoot $releaseRoot
    if ($LASTEXITCODE -ne 0) { throw "Windows Node payload preparation failed with exit code $LASTEXITCODE" }
    if ($UserLibvipsInputDirectory) {
        . (Join-Path $PSScriptRoot 'build\Stage-UserLibvips.ps1')
        $userLibraryBinding = Stage-AgentMemoryUserLibvips -InputDirectory $UserLibvipsInputDirectory -RuntimePackageRoot $runtimePackageRoot
    }
    & $node (Join-Path $PSScriptRoot 'verification\payload-import-smoke.mjs') $runtimePackageRoot $sourceRoot
    if ($LASTEXITCODE -ne 0) { throw "release smoke failed with exit code $LASTEXITCODE" }
    }
}
finally {
    $env:pnpm_config_verify_deps_before_run = $priorDepsCheck
    Pop-Location
}

if ($ValidationOnly) {
    $result = [ordered]@{ success = $true; validation_only = $true; pnpm = $pnpmVersion; source_commit = $sourceCommit; source_dirty = ($sourceDirty.Count -gt 0); tests_skipped = [bool]$SkipTests; release_created = $false }
}
else {
$scriptsOut = Join-Path $payloadRoot 'scripts'
$binOut = Join-Path $payloadRoot 'bin'
$configOut = Join-Path $payloadRoot 'config'
$srcOut = Join-Path $payloadRoot 'src'
foreach ($directory in @($scriptsOut, $binOut, $configOut, $srcOut)) {
    [void][System.IO.Directory]::CreateDirectory($directory)
}

Copy-Item -Path (Join-Path $PSScriptRoot 'powershell\*.ps1') -Destination $scriptsOut
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'hooks\codex-turn.mjs') -Destination $scriptsOut
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'hooks\codex-visibility.mjs') -Destination $scriptsOut
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'hooks\codex-privacy.mjs') -Destination $scriptsOut
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'hooks\codex-project.mjs') -Destination $scriptsOut
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'hooks\codex-recall-evidence.mjs') -Destination $scriptsOut
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'hooks\codex-recall-scope.mjs') -Destination $scriptsOut
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'node\agentmemory-worker.mjs') -Destination $binOut
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'node\managed-services.mjs') -Destination $binOut
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'node\read-compose-source.mjs') -Destination $binOut
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'config\iii-config.yaml') -Destination $configOut
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'config\hook-spec.json') -Destination $configOut
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'config\third-party-inputs.json') -Destination $configOut
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'config\mcp-launcher-environment.json') -Destination $configOut
Copy-Item -LiteralPath (Join-Path $sourceRoot 'upstream-source.json') -Destination $configOut
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'launcher\AgentMemoryHiddenLauncher.cs') -Destination $srcOut
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'launcher\AgentMemoryNativeWorker.cs') -Destination $srcOut
Copy-Item -LiteralPath $statePatch -Destination $srcOut
foreach ($inputRow in $nativeInputs) {
    Read-AgentMemoryNativeInput -Path $inputRow.path -ExpectedSha256 $inputRow.hash -Destination (Join-Path $releaseRoot $inputRow.target)
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Install-WindowsCodex.ps1') -Destination $releaseRoot
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Initialize-WindowsCodex.ps1') -Destination $releaseRoot
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Adopt-WindowsCodex.ps1') -Destination $releaseRoot
foreach ($name in @('LICENSE', 'NOTICE')) { Copy-Item -LiteralPath (Join-Path $sourceRoot $name) -Destination $releaseRoot }
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'licenses\iii-LICENSE_ELv2') -Destination (Join-Path $releaseRoot 'iii-LICENSE_ELv2')
foreach ($name in @('iii-NOTICE', 'iii-PATENTS', 'iii-workers-LICENSE')) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "licenses\$name") -Destination (Join-Path $releaseRoot $name)
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'licenses\THIRD-PARTY-NOTICES.md') -Destination $releaseRoot
$licensesOut = Join-Path $payloadRoot 'licenses'
[void][IO.Directory]::CreateDirectory($licensesOut)
foreach ($name in @('LICENSE', 'NOTICE', 'iii-LICENSE_ELv2', 'iii-NOTICE', 'iii-PATENTS', 'iii-workers-LICENSE', 'THIRD-PARTY-NOTICES.md')) {
    Copy-Item -LiteralPath (Join-Path $releaseRoot $name) -Destination $licensesOut
}

# Optional opaque reviewed source evidence: explicit input, no fetch/unpack/execute.
$nativeSourceEvidence = $null
if ($NativeSourceEvidenceArchive) {
    $sourceEvidenceOutput = & $node (Join-Path $PSScriptRoot 'verification\native-source-evidence.mjs') $NativeSourceEvidenceArchive $releaseRoot
    if ($LASTEXITCODE -ne 0) { throw 'Native source evidence staging failed; candidate is unqualified.' }
    $nativeSourceEvidence = $sourceEvidenceOutput | ConvertFrom-Json
}

$cscCandidates = @(
    (Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
    (Join-Path $env:SystemRoot 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
)
$csc = $cscCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (-not $csc) { throw 'A .NET Framework C# compiler was not found.' }
$launcherOut = Join-Path $binOut 'agentmemory-hidden-launcher.exe'
$compilerOut = if ($DiagnosticOnly) { Join-Path $scratchRoot 'launcher.exe' } else { $launcherOut }
& $csc /nologo /target:winexe /optimize+ /r:System.Security.dll /r:System.Runtime.Serialization.dll "/out:$compilerOut" (Join-Path $PSScriptRoot 'launcher\AgentMemoryHiddenLauncher.cs')
if ($LASTEXITCODE -ne 0) { throw "launcher compilation failed with exit code $LASTEXITCODE" }
if ($DiagnosticOnly) { Copy-Item -LiteralPath $compilerOut -Destination $launcherOut }

$nativeWorkerOut = Join-Path $binOut 'agentmemory-native-worker.exe'
$nativeCompilerOut = if ($DiagnosticOnly) { Join-Path $scratchRoot 'native-worker.exe' } else { $nativeWorkerOut }
& $csc /nologo /target:winexe /optimize+ "/out:$nativeCompilerOut" (Join-Path $PSScriptRoot 'launcher\AgentMemoryNativeWorker.cs')
if ($LASTEXITCODE -ne 0) { throw "Native worker supervisor compilation failed with exit code $LASTEXITCODE" }
if ($DiagnosticOnly) { Copy-Item -LiteralPath $nativeCompilerOut -Destination $nativeWorkerOut }

$unexpectedBackups = @(Get-ChildItem -Recurse -File -LiteralPath $payloadRoot | Where-Object { $_.Name -match '\.bak(?:-|$)' })
if ($unexpectedBackups.Count -gt 0) {
    throw "Release payload contains backup artifacts: $($unexpectedBackups.FullName -join ', ')"
}

$upstream = Get-Content -Encoding UTF8 -Raw -LiteralPath (Join-Path $sourceRoot 'upstream-source.json') | ConvertFrom-Json
$files = @(
    Get-ChildItem -Force -Recurse -File -LiteralPath $payloadRoot |
        Sort-Object FullName |
        ForEach-Object {
            $relative = $_.FullName.Substring($payloadRoot.Length).TrimStart('\').Replace('\', '/')
            [ordered]@{
                path = $relative
                size_bytes = $_.Length
                sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $_.FullName).Hash
            }
        }
)
$releaseFiles = @(
    Get-ChildItem -File -LiteralPath $releaseRoot |
        Where-Object { $_.Name -ne 'release-manifest.json' } |
        Sort-Object FullName |
        ForEach-Object {
            [ordered]@{
                path = $_.Name
                size_bytes = $_.Length
                sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $_.FullName).Hash
            }
        }
)
$manifest = [ordered]@{
    schema_version = 1
    build_kind = $buildKind
    tests_skipped = [bool]$SkipTests
    source_input_digest = if ($buildKind -eq 'release_candidate') { [string]$sourceInputBefore.sha256 } else { $null }
    source_commit = $sourceCommit
    product = 'AgentMemory for Codex on Windows'
    product_id = 'agentmemory-codex-windows'
    downstream_version = $downstreamVersion
    agentmemory_version = $version
    data_contract_version = [int]$packageJson.agentmemoryDownstream.dataContractVersion
    release_revision = $ReleaseRevision
    package_relative_path = "runtime/$runtimeRelease/agentmemory"
    upstream = [ordered]@{
        tag = [string]$upstream.tag
        commit = [string]$upstream.commit
        tree = [string]$upstream.tree
        pristine_npm_sha256 = [string]$upstream.npm_artifact.sha256
    }
    build_runtime = [ordered]@{
        node = (& $node --version).Trim()
        pnpm = $pnpmVersion
        iii = [string]$thirdParty.iii_engine.version
        iii_source_commit = [string]$thirdParty.iii_engine.source_commit
        iii_http = [string]$thirdParty.iii_http.version
        iii_state = [string]$thirdParty.iii_state.version
        iii_workers_source_commit = [string]$thirdParty.iii_state.source_commit
        iii_state_patch_sha256 = [string]$thirdParty.iii_state.patch_sha256
        iii_state_durability = [string]$thirdParty.iii_state.state_durability
        iii_state_build_profile = [string]$thirdParty.iii_state.build_profile
        iii_sources_sha256 = [string]$thirdParty.iii_sources.sha256
    }
    adapter_source_hashes = [ordered]@{
        hidden_launcher = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $PSScriptRoot 'launcher\AgentMemoryHiddenLauncher.cs')).Hash
        hidden_launcher_normalized = Get-NormalizedTextSha256 -Path (Join-Path $PSScriptRoot 'launcher\AgentMemoryHiddenLauncher.cs')
    }
    release_files = $releaseFiles
    immutable_files = $files
}
if ($nativeSourceEvidence) { $manifest['native_source_evidence'] = $nativeSourceEvidence }
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
if ($userLibraryBinding) {
    $manifest['distribution_variant'] = 'user-libvips'
    $manifest['custom_libraries'] = [ordered]@{
        schema_version=1; kind='user-built-libvips'; input_digest=$userLibraryBinding.input_digest
        descriptor_path="$($manifest.package_relative_path)/user-libvips-input.json"
        provenance_path="$($manifest.package_relative_path)/user-libvips-provenance.json"
        provenance_sha256=$userLibraryBinding.provenance_sha256
    }
}
[System.IO.File]::WriteAllText(
    (Join-Path $releaseRoot 'release-manifest.json'),
    ($manifest | ConvertTo-Json -Depth 8),
    $utf8NoBom
)

if ($buildKind -eq 'release_candidate') {
    $sourceInputAfter = Get-BuildSourceSnapshot
    if ([string]$sourceInputAfter.sha256 -ne [string]$sourceInputBefore.sha256) { throw 'Source inputs changed during build qualification.' }
    $payloadDigestOutput = & $node (Join-Path $PSScriptRoot 'verification\distribution-qualification.mjs') payload $releaseRoot
    if ($LASTEXITCODE -ne 0) { throw 'Could not bind qualification to payload.' }
    $payloadDigest = $payloadDigestOutput | Out-String | ConvertFrom-Json
    $manifestDigest = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $releaseRoot 'release-manifest.json')).Hash.ToLowerInvariant()
    $qualification = [ordered]@{ schema_version = 1; tests_skipped = [bool]$SkipTests; source_commit = $sourceCommit
        source_input_digest = [string]$sourceInputBefore.sha256; manifest_sha256 = $manifestDigest; payload_digest = [string]$payloadDigest.sha256
        environment = [ordered]@{ node = $manifest.build_runtime.node; pnpm = $manifest.build_runtime.pnpm; platform = [Environment]::OSVersion.VersionString; powershell = $PSVersionTable.PSVersion.ToString() }
        suites = $suiteProofs
        windows_e2e = [ordered]@{ source_commit = $sourceCommit; manifest_sha256 = $manifestDigest; fresh_install = 'not-run'; managed_update = 'not-run'; restart = 'not-run'; failure_recovery = 'not-run' }
        operating_e2e = $null }
    if ($userLibraryBinding) { $qualification['library_input_digest'] = $userLibraryBinding.input_digest }
    if ($privateScratch) {
        $qualification.storage_lifecycle = [ordered]@{ schema_version=1; policy='private-install-candidate-rolling-v1'; scratch_directory=$privateScratch; release_root=$releaseRoot; private_not_published=$true; pinned=[bool]$PinPrivateInstallCandidate }
    }
    [IO.File]::WriteAllText((Join-Path $outputRoot 'qualification.json'), ($qualification | ConvertTo-Json -Depth 12), $utf8NoBom)
}

$result = [ordered]@{
    success = $true
    build_kind = $buildKind
    tests_skipped = [bool]$SkipTests
    release_root = $releaseRoot
    payload_files = $files.Count
    private_install_candidate = ($buildKind -eq 'release_candidate' -and [bool]$privateScratch)
    source_payload_disposition = if ($buildKind -eq 'release_candidate' -and $privateScratch) { 'pending_acceptance' } else { 'retained_unclassified' }
    version = $downstreamVersion
    agentmemory_version = $version
    qualification_path = if ($buildKind -eq 'release_candidate') { Join-Path $outputRoot 'qualification.json' } else { $null }
}
if ($DiagnosticOnly) {
    # The trusted callback owns synchronous qualification and must finish its
    # exact child consumers before returning. It may write only in this unit.
    $LASTEXITCODE = 0
    & $QualificationScript -ReleaseRoot $releaseRoot -ScratchRoot $scratchRoot | Out-Host
    if (-not $?) { throw 'Diagnostic qualification failed.' }
    if ($LASTEXITCODE -ne 0) { throw "Diagnostic qualification failed with exit code $LASTEXITCODE" }
    $result = [ordered]@{ success = $true; diagnostic_only = $true; source_commit = $sourceCommit; source_dirty = ($sourceDirty.Count -gt 0); tests_skipped = [bool]$SkipTests; qualification_completed = $true; release_retained = $false }
}
}
$buildSucceeded = $true
}
finally {
    foreach ($name in $priorEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($name, $priorEnvironment[$name], 'Process')
    }
    if ($buildSucceeded) {
        try { Remove-BuildScratch -Path $scratchRoot -Parent $scratchParent }
        catch {
            [Console]::Error.WriteLine("Build scratch cleanup failed; retained for inspection: $scratchRoot")
            throw
        }
        [Console]::Error.WriteLine("Build scratch removed: $scratchRoot")
    }
    else {
        [Console]::Error.WriteLine("Build scratch retained after failure or interruption: $scratchRoot")
    }
}
$result | ConvertTo-Json
