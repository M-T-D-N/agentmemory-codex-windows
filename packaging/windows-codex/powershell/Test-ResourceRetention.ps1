param([Parameter(Mandatory)][string]$InstallRoot,
      [Parameter(Mandatory)][string]$ExpectedManifestSha256)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
try {
    . (Join-Path $PSScriptRoot 'agentmemory-deferred-closeout.ps1')
    $result=Test-AgentMemoryResourceRetention -InstallRoot $InstallRoot -ExpectedManifestSha256 $ExpectedManifestSha256
    $result|ConvertTo-Json -Depth 6
    if($result.status -cne 'VERIFIED_READ_ONLY'){exit 2}
    exit 0
} catch {
    [ordered]@{schema_version=1;kind='agentmemory-read-only-resource-verification';status='HOLD';reason_codes=@('verifier_unavailable');read_only=$true;disposal_authorized=$false;atomic_snapshot=$false}|ConvertTo-Json -Compress
    exit 2
}
