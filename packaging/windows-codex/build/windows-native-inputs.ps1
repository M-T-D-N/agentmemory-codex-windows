# Check the exact native input, then copy from the same open file when staging.
function Read-AgentMemoryNativeInput {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$ExpectedSha256,
        [string]$Destination
    )
    $file = Get-Item -Force -LiteralPath $Path -ErrorAction Stop
    if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Invalid native input file: $Path"
    }
    $source = [IO.File]::Open($file.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $digest = [BitConverter]::ToString($sha.ComputeHash($source)).Replace('-', '') }
        finally { $sha.Dispose() }
        if ($digest -ine $ExpectedSha256) { throw "Native input SHA-256 mismatch: $($file.Name)" }
        if ($Destination) {
            $source.Position = 0
            $output = [IO.File]::Open($Destination, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
            try { $source.CopyTo($output) }
            finally { $output.Dispose() }
        }
    }
    finally { $source.Dispose() }
}
