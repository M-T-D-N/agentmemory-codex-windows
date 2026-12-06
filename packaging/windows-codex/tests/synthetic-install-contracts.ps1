param([Parameter(Mandatory=$true)][string]$ScratchRoot)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$product = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
. (Join-Path $product 'powershell\agentmemory-layout.ps1')
. (Join-Path $product 'powershell\agentmemory-upgrade-retention.ps1')
$root = Join-Path ([IO.Path]::GetFullPath($ScratchRoot)) ('i-' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($root)
$started = [DateTime]::UtcNow.ToString('o')
$cases = [Collections.Generic.List[object]]::new()
$childReceipts = [Collections.Generic.List[object]]::new()
function Check([bool]$Value, [string]$Message) { if (-not $Value) { throw $Message } }
function Reject([scriptblock]$Action, [string]$Pattern) {
    $failure = $null
    try { & $Action | Out-Null } catch { $failure = $_.Exception.Message }
    Check ($null -ne $failure -and $failure -match $Pattern) ('Expected rejection: ' + $Pattern)
}
function Case([string]$Name, [scriptblock]$Action) {
    try { & $Action; $cases.Add([ordered]@{name=$Name;status='passed'}) }
    catch { $cases.Add([ordered]@{name=$Name;status='failed';error=$_.Exception.Message}); throw }
}
function Put([string]$Relative, [string]$Value) {
    $path = Join-Path $root $Relative
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $path))
    [IO.File]::WriteAllText($path,$Value,[Text.UTF8Encoding]::new($false))
}
$install = Join-Path $root 'installation'
$backup = Join-Path $root 'cold-copy'
$saved = @{}
foreach ($name in @('AGENTMEMORY_NODE_PATH','AGENTMEMORY_PACKAGE_DIR','AGENTMEMORY_RUNTIME_VERSION','SYNTHETIC_NODE_MODE','SYNTHETIC_NODE_COUNTER')) {
    $saved[$name] = [Environment]::GetEnvironmentVariable($name,'Process')
    [Environment]::SetEnvironmentVariable($name,$null,'Process')
}
try {
    Check ($env:AGENTMEMORY_INTEGRATION -eq '0' -and $env:AGENTMEMORY_CURATE -eq '0') 'Live gates must be disabled'
    [void][IO.Directory]::CreateDirectory($install)
    [void][IO.Directory]::CreateDirectory($backup)
    Case 'empty install uses distinct documented default ports' {
        $ports = Get-AgentMemoryServicePorts -Root $install
        Check ($ports.rest -eq 3111 -and $ports.engine -eq 49134) 'Unexpected default ports'
        Check (@($ports.PSObject.Properties.Value | Select-Object -Unique).Count -eq 5) 'Duplicate defaults'
    }
    Case 'managed update retains configured ports and refuses duplicate endpoints' {
        Put 'installation/config/codex-workspace.json' '{"service_ports":{"rest":3201,"stream":3202,"viewer":3203,"mcp":3204,"engine":49234}}'
        Check ((Get-AgentMemoryServicePorts -Root $install).rest -eq 3201) 'Configured port lost'
        Put 'installation/config/codex-workspace.json' '{"service_ports":{"rest":3201,"stream":3201,"viewer":3203,"mcp":3204,"engine":49234}}'
        Reject { Get-AgentMemoryServicePorts -Root $install } 'must be distinct'
        Put 'installation/config/codex-workspace.json' '{"service_ports":{"rest":3201,"stream":3202,"viewer":3203,"mcp":3204,"engine":49234}}'
    }
    $manifest = [pscustomobject]@{install_nonce='synthetic-owner';release_revision='r701';data_contract_version=5;package_relative_path='runtime/r701/agentmemory';node_path='C:\synthetic\node.exe';agentmemory_version='0.9.30'}
    Put 'installation/config/install-manifest.json' ($manifest | ConvertTo-Json)
    Case 'manifest selects predecessor package; missing runtime identity is rejected' {
        $layout = Resolve-AgentMemoryLayout -Root $install -NodePath 'C:\synthetic\node.exe'
        Check ($layout.PackageRoot -eq (Join-Path $install 'runtime\r701\agentmemory')) 'Manifest package selection lost'
        $empty = Join-Path $root 'empty-install'; [void][IO.Directory]::CreateDirectory($empty)
        Reject { Resolve-AgentMemoryLayout -Root $empty -NodePath 'C:\synthetic\node.exe' } 'version is missing'
    }
    Put 'installation/.agentmemory-install-owner.json' '{"install_nonce":"synthetic-owner"}'
    Put 'installation/config/secret.dpapi' 'synthetic-opaque-bytes-not-real-authentication'
    Put 'installation/data/synthetic-state.txt' 'synthetic state v1'
    Put 'installation/data/startup.lock' 'synthetic lock excluded from recovery'
    Put 'installation/data/watchdog.lock' 'synthetic watcher mutex excluded from recovery'
    Put 'installation/data/nested/watchdog.lock' 'synthetic nested file retained'
    Put 'installation/data/other.lock' 'synthetic unrelated file retained'
    Put 'installation/data/runtime-state.json' '{"status":"synthetic-inactive"}'
    Put 'installation/data/watchdog-state.json' '{"status":"synthetic-inactive"}'
    Put 'installation/home/synthetic-settings.txt' 'synthetic home'
    Put 'installation/scripts/synthetic-code.txt' 'synthetic code'
    Case 'cold recovery preserves data while both cutover mutexes are held and excludes only their exact root files' {
        $directoryProbe=Join-Path $root 'mutex-named-directories'
        foreach($name in @('startup.lock','watchdog.lock')) {Put ('mutex-named-directories/'+$name+'/synthetic-state.txt') 'synthetic directory data retained'}
        $directoryInventory=Get-AgentMemoryRetentionInventory -Path $directoryProbe -ExcludeRuntimeLocks
        Check ($directoryInventory.Contains('startup.lock/synthetic-state.txt') -and $directoryInventory.Contains('watchdog.lock/synthetic-state.txt')) 'Mutex-named data directory omitted'
        $startupMutex=$null;$watchdogMutex=$null
        try {
            $startupMutex=[IO.File]::Open((Join-Path $install 'data/startup.lock'),'Open','ReadWrite','None')
            $watchdogMutex=[IO.File]::Open((Join-Path $install 'data/watchdog.lock'),'Open','ReadWrite','None')
            New-AgentMemoryColdRecovery -InstallRoot $install -BackupRoot $backup -PreviousManifest $manifest -IncludeData
        } finally {if($watchdogMutex){$watchdogMutex.Dispose()};if($startupMutex){$startupMutex.Dispose()}}
        $recovered = Read-AgentMemoryColdRecoveryDirectory -Path $backup -Nonce 'synthetic-owner'
        Check ($null -ne $recovered) 'Cold copy not accepted'
        foreach ($relative in @('data/synthetic-state.txt','data/nested/watchdog.lock','data/other.lock','data/runtime-state.json','data/watchdog-state.json','home/synthetic-settings.txt','scripts/synthetic-code.txt')) {
            Check ([IO.File]::ReadAllText((Join-Path $backup $relative)) -ceq [IO.File]::ReadAllText((Join-Path $install $relative))) 'Recovery bytes differ'
        }
        Check (-not (Test-Path -LiteralPath (Join-Path $backup 'data/startup.lock'))) 'Startup lock copied'
        Check (-not (Test-Path -LiteralPath (Join-Path $backup 'data/watchdog.lock'))) 'Watchdog mutex copied'
    }
    Case 'foreign ownership and later byte corruption cannot qualify as recovery' {
        Reject { Read-AgentMemoryColdRecoveryDirectory -Path $backup -Nonce 'foreign-synthetic-owner' } 'identity mismatch'
        Put 'cold-copy/data/synthetic-state.txt' 'synthetic corrupted state'
        Reject { Read-AgentMemoryColdRecoveryDirectory -Path $backup -Nonce 'synthetic-owner' } 'bytes changed'
        Check ([IO.File]::ReadAllText((Join-Path $install 'data/synthetic-state.txt')) -ceq 'synthetic state v1') 'Source data changed'
    }
    Case 'incomplete cold copy never publishes a completed recovery descriptor' {
        $partial = Join-Path $root 'incomplete'; $partialBackup = Join-Path $root 'incomplete-copy'
        [void][IO.Directory]::CreateDirectory($partial); [void][IO.Directory]::CreateDirectory($partialBackup)
        Put 'incomplete/data/synthetic-state.txt' 'synthetic incomplete'
        Reject { New-AgentMemoryColdRecovery -InstallRoot $partial -BackupRoot $partialBackup -PreviousManifest $manifest -IncludeData } 'Required recovery input is missing'
        Check (-not (Test-Path -LiteralPath (Join-Path $partialBackup 'recovery-set.json'))) 'Incomplete copy published'
    }
    $tokens=$null; $errors=$null
    $ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $product 'Install-WindowsCodex.ps1'),[ref]$tokens,[ref]$errors)
    Check ($errors.Count -eq 0) 'Installer syntax invalid'
    foreach($name in @('ConvertTo-WindowsManifestPath','Copy-FileWhenChanged','Initialize-CutoverAdapterFile','Sync-CutoverEngineFile','Restore-CutoverEngineFile','Copy-CutoverAdapterFile','Undo-CutoverAdapterAdditions','Write-Utf8NoBom','Get-ManagedDataContractVersion','Set-ObjectProperty','Set-InstalledNodeIdentity','Invoke-RollbackRestoration','Write-CutoverOutcome','Get-OwnedInstallSidForCutover','Open-OwnedWatchdogLockForCutover','Stop-OwnedRuntimeForCutover','Wait-OwnedTaskReadyForCutover','Start-OwnedTasks','Get-CutoverProcessRoles','Test-OwnedCutoverCandidateRun','Wait-OwnedCutoverReadiness')) {
        $fn=@($ast.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name},$false))
        Check ($fn.Count -eq 1) 'Rollback helper is ambiguous'
        . ([scriptblock]::Create($fn[0].Extent.Text))
    }
    Case 'stopped engine handles temporary mapping and sharing conflicts without losing file identity' {
        $rel = 'bin/iii.exe'
        $trial = Join-Path $root 'engine-mapping'
        $live = Join-Path $trial 'installed'
        $cold = Join-Path $trial 'backup'
        $payload = Join-Path $trial 'payload'
        $dest = Join-Path $live $rel
        $src = Join-Path $payload $rel
        Put 'engine-mapping/installed/bin/iii.exe' 'original'
        Put 'engine-mapping/payload/bin/iii.exe' 'longer synthetic candidate'
        [void][IO.Directory]::CreateDirectory($cold)
        $before = New-AgentMemoryColdRecovery $live $cold $manifest -PassThru
        $oldHash = $before[$rel]
        $file = [pscustomobject]@{path=$rel;sha256=(Get-FileHash $src).Hash}
        $added = [Collections.Generic.List[object]]::new()
        $script:foreignWriteCode = 0
        function Start-Sleep([int]$Milliseconds) {
            $script:enginePolls++
            if ($mode -in 'held','sharing-held') { [Threading.Thread]::Sleep($Milliseconds); return }
            if ($mode -ne 'source-sharing') {
                try { [IO.File]::WriteAllText($dest,'foreign bytes') } catch { $script:foreignWriteCode = $_.Exception.GetBaseException().HResult -band 65535 }
            }
            if ($mode -eq 'last') { [Threading.Thread]::Sleep(5000) }
            if ($view) { $view.Dispose() }
            if ($map) { $map.Dispose() }
            $stream.Dispose()
            if ($mode -eq 'changed') { [IO.File]::WriteAllText($dest,'changed while waiting') }
        }
        try {
            foreach ($mode in 'release','last','held','sharing','sharing-held','source-sharing','pin-sharing','pin-unproven','changed','restore','restore-sharing','unchanged') {
                [IO.File]::WriteAllText($dest,'original')
                $state = @{}
                $script:enginePolls = 0
                $script:foreignWriteCode = 0
                $failure = $null
                if ($mode -in 'restore','restore-sharing') { Copy-CutoverAdapterFile $live $payload $file $before $added $state }
                $stream = $map = $view = $null
                try {
                    if ($mode -eq 'source-sharing') {
                        $stream = [IO.File]::Open($src,'Open','Read','None')
                    } elseif ($mode -in 'pin-sharing','pin-unproven') {
                        if ($mode -eq 'pin-sharing') {
                            $anchor = [AgentMemoryCutoverAdapterFile]::OpenIdentityPin($dest)
                            try { $state['id'] = [AgentMemoryCutoverAdapterFile]::Identity($anchor,$dest) }
                            finally { $anchor.Dispose() }
                        }
                        $stream = [IO.File]::Open($dest,'Open','Read','None')
                    } elseif ($mode -in 'sharing','sharing-held','changed','restore-sharing','unchanged') {
                        $stream = [IO.File]::Open($dest,'Open','Read','Read')
                    } else {
                        $stream = [IO.File]::Open($dest,'Open','Read','ReadWrite')
                        $map = [IO.MemoryMappedFiles.MemoryMappedFile]::CreateFromFile($stream,[guid]::NewGuid().ToString(),0,'Read','None',$true)
                        $view = $map.CreateViewAccessor(0,0,'Read')
                    }
                    if ($mode -in 'restore','restore-sharing','unchanged') { Restore-CutoverEngineFile $live $cold $before $state }
                    else { Copy-CutoverAdapterFile $live $payload $file $before $added $state }
                } catch {
                    $failure = $_.Exception
                    if ($mode -eq 'sharing-held') { $script:heldEngineError = $_ }
                }
                finally { if ($view) {$view.Dispose()}; if ($map) {$map.Dispose()}; if ($stream) {$stream.Dispose()} }
                if ($mode -in 'held','last','sharing-held') {
                    $errorCode = if ($mode -eq 'sharing-held') { 32 } else { 1224 }
                    Check ($failure -and ($failure.HResult -band 65535) -eq $errorCode -and (Get-FileHash $dest).Hash -eq $oldHash) "Lost Windows error or original engine: $mode"
                    Check ($script:enginePolls -gt 0) 'Temporary contention did not get a chance to clear'
                } elseif ($mode -eq 'pin-unproven') {
                    Check ($failure -and $script:enginePolls -eq 0 -and (Get-FileHash -LiteralPath $dest).Hash -ceq $oldHash) 'Blocked destination was adopted without a baseline'
                } elseif ($mode -eq 'changed') {
                    Check ($failure -and ([IO.File]::ReadAllText($dest) -ceq 'changed while waiting')) 'Unexpected bytes were overwritten'
                } else {
                    if ($failure) { throw $failure }
                    $expected = if ($mode -in 'restore','restore-sharing','unchanged') { $oldHash } else { $file.sha256 }
                    Check ((Get-FileHash $dest).Hash -eq $expected -and $state['hash'] -eq $expected) "Final engine differs: $mode"
                    if ($mode -eq 'unchanged') { Check ($script:enginePolls -eq 0) 'Unchanged engine required a write' }
                    elseif ($mode -eq 'source-sharing') { Check ($script:enginePolls -eq 1) 'Source lock release was missed' }
                    else { Check ($script:enginePolls -eq 1 -and $script:foreignWriteCode -eq 32) 'Concurrent writer entered or map release was missed' }
                }
            }
        } finally { Remove-Item Function:\Start-Sleep }
    }
    Case 'unproven engine input and rollback targets retain their bytes and failure outcome' {
        foreach ($mode in 'source-bytes','source-link','source-junction','backup-bytes','target-bytes','target-link','target-junction','target-replaced','target-missing') {
            $prefix = "engine-refusal/$mode"
            $trial = Join-Path $root $prefix
            $live = Join-Path $trial 'installed'
            $cold = Join-Path $trial 'cold'
            $payload = Join-Path $trial 'payload'
            $rel = 'bin/iii.exe'
            $dest = Join-Path $live $rel
            $src = Join-Path $payload $rel
            Put "$prefix/installed/$rel" 'original'
            Put "$prefix/payload/$rel" 'candidate'
            [void][IO.Directory]::CreateDirectory($cold)
            $before = New-AgentMemoryColdRecovery $live $cold $manifest -PassThru
            $file = [pscustomobject]@{path=$rel;sha256=(Get-FileHash $src).Hash}
            $state = @{}
            $added = [Collections.Generic.List[object]]::new()
            if ($mode -eq 'source-bytes') { [IO.File]::WriteAllText($src,'unexpected source') }
            if ($mode -eq 'source-link') { [void](New-Item -ItemType HardLink -Path ($src+'.link') -Target $src) }
            if ($mode -eq 'source-junction') {
                Move-Item -LiteralPath (Join-Path $payload 'bin') -Destination (Join-Path $trial 'source-elsewhere')
                [void](New-Item -ItemType Junction -Path (Join-Path $payload 'bin') -Target (Join-Path $trial 'source-elsewhere'))
            }
            if ($mode -like 'source-*') {
                Reject { Copy-CutoverAdapterFile $live $payload $file $before $added $state } 'content changed|redirect|reparse'
                Check ((Get-FileHash $dest).Hash -eq $before[$rel]) 'Unverified source changed the predecessor'
                continue
            }
            Copy-CutoverAdapterFile $live $payload $file $before $added $state
            if ($mode -eq 'backup-bytes') { [IO.File]::WriteAllText((Join-Path $cold $rel),'changed backup') }
            if ($mode -eq 'target-bytes') { [IO.File]::WriteAllText($dest,'third party') }
            if ($mode -eq 'target-link') { [void](New-Item -ItemType HardLink -Path ($dest+'.link') -Target $dest) }
            if ($mode -eq 'target-junction') {
                Move-Item -LiteralPath (Join-Path $live 'bin') -Destination (Join-Path $trial 'elsewhere')
                [void](New-Item -ItemType Junction -Path (Join-Path $live 'bin') -Target (Join-Path $trial 'elsewhere'))
            }
            if ($mode -in 'target-replaced','target-missing') {
                Move-Item -LiteralPath $dest -Destination ($dest+'.preserved')
                if ($mode -eq 'target-replaced') { [IO.File]::WriteAllText($dest,'candidate') }
            }
            $expected = if (Test-Path -LiteralPath $dest) { (Get-FileHash $dest).Hash }
            $record = Join-Path $trial 'result.json'
            $status = [pscustomobject]@{installation_status='cutover'}
            try { throw 'synthetic later pre-start failure' } catch { $original = $_ }
            Reject { Invoke-RollbackRestoration -OriginalFailure $original -Phase 'copy-adapter' -BackupRoot $cold -Installed $status -InstallManifestPath $record -Action { Restore-CutoverEngineFile $live $cold $before $state } } 'automatic rollback is incomplete'
            Check ((Get-Content -LiteralPath $record -Raw | ConvertFrom-Json).cutover_failure.outcome -eq 'rollback_failed') 'Refusal marked restored'
            if ($expected) { Check ((Get-FileHash $dest).Hash -eq $expected) 'Rollback overwrote unknown bytes' }
            else { Check (-not (Test-Path -LiteralPath $dest)) 'Rollback recreated an unowned target' }
        }
    }
    Case 'pre-start restores only the manifest adapter additions created by this copy' {
        $trial = Join-Path $root 'adapter-proof'
        $payload = Join-Path $trial 'payload'
        $installedRoot = Join-Path $trial 'root'
        [void][IO.Directory]::CreateDirectory($installedRoot)
        $before = [ordered]@{}
        $added = [Collections.Generic.List[object]]::new()
        foreach ($rel in @('bin/iii-state.exe','bin/iii-http.exe','scripts/new-helper.ps1','src/AgentMemoryNativeWorker.cs','licenses/iii-workers-LICENSE','bin/old.exe')) {
            Put "adapter-proof/payload/$rel" "synthetic $rel"
            if ($rel -ceq 'bin/old.exe') { Put 'adapter-proof/root/bin/old.exe' 'old'; $before[$rel] = 'present' }
            $file = [pscustomobject]@{ path=$rel; sha256=(Get-FileHash -LiteralPath (Join-Path $payload $rel)).Hash }
            Copy-CutoverAdapterFile $installedRoot $payload $file $before $added
        }
        Put 'adapter-proof/root/bin/unrelated.exe' 'unrelated'
        Check ($added.Count -eq 5) 'Incorrect additions claimed'
        Undo-CutoverAdapterAdditions $added
        Check (-not (@($added | Where-Object { Test-Path -LiteralPath $_.path }).Count)) 'Added adapter file remains'
        Check ((Test-Path (Join-Path $installedRoot 'bin/old.exe')) -and (Test-Path (Join-Path $installedRoot 'bin/unrelated.exe'))) 'Existing or unrelated file removed'
    }
    Case 'pre-start restoration preserves changed, replaced and unproven additions' {
        $trial = Join-Path $root 'adapter-hold'
        foreach ($kind in @('changed','replaced','raced','partial')) {
            $rel = "bin/$kind.exe"
            Put "adapter-hold/payload/$rel" 'original synthetic bytes'
            [void][IO.Directory]::CreateDirectory((Join-Path $trial 'root/bin'))
            $before = [ordered]@{}; $added = [Collections.Generic.List[object]]::new()
            $target = Join-Path $trial ('root/' + $rel)
            $file = [pscustomobject]@{ path=$rel; sha256=(Get-FileHash -LiteralPath (Join-Path $trial ('payload/' + $rel))).Hash }
            if ($kind -ceq 'raced') { Put "adapter-hold/root/$rel" 'created by someone else' }
            if ($kind -ceq 'partial') { $file.sha256 = '0' * 64 }
            $copy = { Copy-CutoverAdapterFile (Join-Path $trial 'root') (Join-Path $trial 'payload') $file $before $added }
            if ($kind -in @('raced','partial')) {
                $ioFailure = $null
                try { & $copy } catch { $ioFailure = $_.Exception.GetBaseException() }
                Check ($ioFailure -is [IO.IOException]) 'Expected failed or conflicting file creation'
            }
            else { & $copy }
            if ($kind -ceq 'changed') { [IO.File]::WriteAllText($target,'changed synthetic bytes') }
            if ($kind -ceq 'replaced') { [IO.File]::Move($target,$target+'.held'); [IO.File]::Copy($target+'.held',$target) }
            $digest = (Get-FileHash -LiteralPath $target).Hash
            Reject { Undo-CutoverAdapterAdditions $added } 'ownership|identity|content'
            Check ((Get-FileHash -LiteralPath $target).Hash -ceq $digest) 'Unproven path changed'
        }
    }
    Case 'unknown adapter after a partial copy records incomplete restoration and keeps bytes' {
        $trial = Join-Path $root 'adapter-status'
        Put 'adapter-status/payload/bin/managed-services.mjs' 'synthetic-original'
        [void][IO.Directory]::CreateDirectory((Join-Path $trial 'root'))
        $rel = 'bin/managed-services.mjs'
        $file = [pscustomobject]@{path=$rel;sha256=(Get-FileHash (Join-Path $trial "payload/$rel")).Hash}
        $added = [Collections.Generic.List[object]]::new()
        Copy-CutoverAdapterFile (Join-Path $trial 'root') (Join-Path $trial 'payload') $file ([ordered]@{}) $added
        $path = Join-Path $trial "root/$rel"
        [void](New-Item -ItemType HardLink -Path ($path+'.peer') -Target $path)
        $statePath = Join-Path $trial 'install-result.json'
        $s = [pscustomobject]@{installation_status='cutover'}
        try { throw 'synthetic fixed pre-start error' } catch { $original = $_ }
        Reject { Invoke-RollbackRestoration -OriginalFailure $original -Phase 'copy-adapter' -BackupRoot $trial -Installed $s -InstallManifestPath $statePath -Action { Undo-CutoverAdapterAdditions $added } } 'automatic rollback is incomplete'
        $recorded = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
        Check ($recorded.installation_status -ceq 'rollback_failed' -and $recorded.cutover_failure.restoration_completed -eq $false -and $recorded.cutover_failure.runtime_stopped -eq $true) 'Unknown copy marked restored'
        Check ((Get-FileHash $path).Hash -ceq $file.sha256 -and (Get-FileHash ($path + '.peer')).Hash -ceq $file.sha256) 'Shared files changed'
    }
    Case 'current run status lists real split-worker names and excludes other runs' {
        $statusAst=[Management.Automation.Language.Parser]::ParseFile((Join-Path $product 'powershell/agentmemory-status.ps1'),[ref]$tokens,[ref]$errors)
        Check ($errors.Count -eq 0) 'Status syntax invalid'
        $fn=@($statusAst.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Get-AgentMemoryCurrentRunLogs'},$false))
        Check ($fn.Count -eq 1) 'Current run log function missing'
        . ([scriptblock]::Create($fn[0].Extent.Text))
        $id='20261202T123456789Z'
        Put "status-logs/logs/state-$id.stderr.log" 'synthetic'
        Put "status-logs/logs/http-$id.stdout.log" ''
        Put "status-logs/logs/state-other.stderr.log" 'earlier'
        $logRoot=Join-Path $root 'status-logs'
        $actual=@(Get-AgentMemoryCurrentRunLogs $logRoot $id)
        Check ($actual.Count -eq 8 -and @($actual | Where-Object { $_.present }).Count -eq 2) 'Incorrect stream inventory'
        Check (@($actual | Where-Object { $_.name -ceq "state-$id.stderr.log" -and $_.present -and $_.bytes -eq 9 }).Count -eq 1) 'State stderr missing'
        Check (@($actual | Where-Object { $_.name -ceq "http-$id.stdout.log" -and $_.present -and $_.bytes -eq 0 }).Count -eq 1) 'Empty HTTP output presented as missing'
        Check (@(Get-AgentMemoryCurrentRunLogs $logRoot '../escape').Count -eq 0) 'Run path escaped'
    }
    $sidRoot=Join-Path $root 'legacy-owner'
    [void][IO.Directory]::CreateDirectory($sidRoot)
    $legacyOwner=[pscustomobject]@{schema_version=3;installation_status='activated';install_root=$sidRoot;install_nonce='synthetic-legacy-owner'}
    $sidMarker=[pscustomobject]@{schema_version=1;install_nonce=$legacyOwner.install_nonce;intended_root=$sidRoot}
    $sidMarkerPath=Join-Path $sidRoot '.agentmemory-install-owner.json'
    Write-Utf8NoBom $sidMarkerPath ($sidMarker|ConvertTo-Json)
    $sidRegistrations=@([pscustomobject]@{Name='task-registration.json'},[pscustomobject]@{Name='watchdog-task-registration.json'})
    $actorSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    Case 'legacy owner SID is derived only after both actual task ownership validators accept' {
        $script:sidTaskChecks=0
        function Get-OwnedTaskForCutover {param($Root,$Registration) $script:sidTaskChecks++;[pscustomobject]@{State='Ready'}}
        $verified=Get-OwnedInstallSidForCutover -Root $sidRoot -Installed $legacyOwner -Registrations $sidRegistrations
        Check ($verified -ceq $actorSid -and $script:sidTaskChecks -eq 2) 'Legacy owner bypassed task ownership'
        Check ($null -eq $legacyOwner.PSObject.Properties['owner_sid']) 'Read-only owner proof changed metadata'
    }
    Case 'a valid recorded SID is preserved without adding legacy registration requirements' {
        $row=$legacyOwner|ConvertTo-Json|ConvertFrom-Json
        Set-ObjectProperty $row 'owner_sid' $actorSid
        function Get-OwnedTaskForCutover {throw 'Recorded SID must retain the existing stop ownership path'}
        Check ((Get-OwnedInstallSidForCutover -Root $sidRoot -Installed $row -Registrations @($sidRegistrations[0])) -ceq $actorSid) 'Valid owner SID changed'
    }
    Case 'foreign malformed null or empty recorded SID is never silently repaired' {
        function Get-OwnedTaskForCutover {throw 'Invalid recorded SID reached task lookup'}
        foreach($value in @('S-1-0-0',123,$null,'')) {
            $row=$legacyOwner|ConvertTo-Json|ConvertFrom-Json
            Set-ObjectProperty $row 'owner_sid' $value
            Reject {Get-OwnedInstallSidForCutover -Root $sidRoot -Installed $row -Registrations $sidRegistrations} 'Recorded installation owner SID'
        }
    }
    Case 'legacy owner rejects missing duplicate foreign task proof and foreign owner marker' {
        function Get-OwnedTaskForCutover {throw 'synthetic task owner refusal'}
        Reject {Get-OwnedInstallSidForCutover -Root $sidRoot -Installed $legacyOwner -Registrations @($sidRegistrations[0])} 'Both managed task'
        Reject {Get-OwnedInstallSidForCutover -Root $sidRoot -Installed $legacyOwner -Registrations @($sidRegistrations[0],$sidRegistrations[0])} 'missing or ambiguous'
        Reject {Get-OwnedInstallSidForCutover -Root $sidRoot -Installed $legacyOwner -Registrations $sidRegistrations} 'synthetic task owner refusal'
        $sidMarker.install_nonce='synthetic-foreign-owner'
        Write-Utf8NoBom $sidMarkerPath ($sidMarker|ConvertTo-Json)
        try {
            Reject {Get-OwnedInstallSidForCutover -Root $sidRoot -Installed $legacyOwner -Registrations $sidRegistrations} 'owner or nonce mismatch'
            $recorded=$legacyOwner|ConvertTo-Json|ConvertFrom-Json
            Set-ObjectProperty $recorded 'owner_sid' $actorSid
            Reject {Get-OwnedInstallSidForCutover -Root $sidRoot -Installed $recorded -Registrations $sidRegistrations} 'owner or nonce mismatch'
        }
        finally {$sidMarker.install_nonce=$legacyOwner.install_nonce;Write-Utf8NoBom $sidMarkerPath ($sidMarker|ConvertTo-Json)}
    }
    $ownerWrite=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.CommandAst] -and $n.GetCommandName() -ceq 'Set-ObjectProperty' -and $n.Extent.Text -like "*-Name 'owner_sid' -Value*"},$true))
    Check ($ownerWrite.Count -eq 1) 'Managed owner publication boundary is ambiguous'
    $ownerStatements=@($ownerWrite[0].Parent.Parent.Statements)
    $ownerIndex=[Array]::IndexOf($ownerStatements,$ownerWrite[0].Parent)
    Check ($ownerIndex -ge 0 -and $ownerStatements[$ownerIndex+2].Extent.Text -match '^Write-Utf8NoBom ') 'Owner proof is not published with the cutover manifest'
    $publishOwner=[scriptblock]::Create(($ownerStatements[$ownerIndex..($ownerIndex+2)]|ForEach-Object {$_.Extent.Text}) -join "`n")
    Case 'actual update publication adds the verified SID while preserving the legacy predecessor' {
        function Get-OwnedTaskForCutover {param($Root,$Registration) [pscustomobject]@{State='Ready'}}
        $installed=$legacyOwner|ConvertTo-Json|ConvertFrom-Json
        $cutoverOwnerSid=Get-OwnedInstallSidForCutover -Root $sidRoot -Installed $installed -Registrations $sidRegistrations
        $installManifestPath=Join-Path $sidRoot 'published-manifest.json'
        & $publishOwner
        $published=Get-Content -Raw -LiteralPath $installManifestPath|ConvertFrom-Json
        Check ($published.owner_sid -ceq $actorSid -and $published.install_nonce -ceq $legacyOwner.install_nonce -and $published.installation_status -ceq 'cutover') 'Managed publication lost identity'
        Check ($null -eq $legacyOwner.PSObject.Properties['owner_sid']) 'Predecessor identity was rewritten'
    }
    $compactAssignment=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -ceq '$compaction' -and $n.Right.Extent.Text -match '^Compress-CompletedReleaseBackup '},$true))
    Check ($compactAssignment.Count -eq 1) 'Compaction boundary is ambiguous'
    $compactStatements=@($compactAssignment[0].Parent.Statements)
    $compactIndex=[Array]::IndexOf($compactStatements,$compactAssignment[0])
    Check ($compactIndex -ge 2 -and $compactStatements[$compactIndex-2].Extent.Text -match 'Read-AgentMemoryColdRecoveryDirectory') 'Cold recovery proof must precede compaction'
    $proveThenCompact=[scriptblock]::Create(($compactStatements[($compactIndex-2)..$compactIndex]|ForEach-Object {$_.Extent.Text}) -join "`n")
    foreach($variant in @('valid','corrupt','foreign','predecessor')) {
        Case ('actual pre-compaction boundary validates complete cold predecessor '+$variant) {
            $recoveryBackupRoot=Join-Path $root ('pre-compaction-'+$variant)
            [void][IO.Directory]::CreateDirectory($recoveryBackupRoot)
            New-AgentMemoryColdRecovery -InstallRoot $install -BackupRoot $recoveryBackupRoot -PreviousManifest $manifest -IncludeData
            $installed=[pscustomobject]@{install_nonce=$manifest.install_nonce}
            $previousReleaseManifest=$manifest|ConvertTo-Json|ConvertFrom-Json
            $script:compressionCalls=0
            $root=$install
            function Compress-CompletedReleaseBackup {param($InstallRoot,$BackupRoot,$CreationTicks) Check ($InstallRoot -ceq $install) 'Compaction installation root changed';$script:compressionCalls++;[pscustomobject]@{compacted=$true}}
            if($variant -eq 'corrupt'){[IO.File]::WriteAllText((Join-Path $recoveryBackupRoot 'data/synthetic-state.txt'),'synthetic corrupted copy')}
            elseif($variant -eq 'foreign'){$installed.install_nonce='synthetic-foreign-owner'}
            elseif($variant -eq 'predecessor'){$previousReleaseManifest.release_revision='synthetic-other-revision'}
            if($variant -eq 'valid'){& $proveThenCompact;Check ($script:compressionCalls -eq 1) 'Valid cold predecessor never reached compaction'}
            else{Reject {& $proveThenCompact} 'recovery|predecessor';Check ($script:compressionCalls -eq 0) 'Unproven cold copy reached compaction'}
            Check (Test-Path -LiteralPath $recoveryBackupRoot) 'Original cold directory was removed by proof'
        }
    }
    $resumeIf=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.IfStatementAst] -and $n.Extent.Text.StartsWith("if (`$installed.PSObject.Properties['pending_upgrade_recovery']")},$true))
    $resumeTry=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.TryStatementAst] -and $n.Body.Statements.Count -gt 4 -and $n.Body.Statements[0] -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Body.Statements[0].Left.Extent.Text -ceq '$cutoverLock'},$true))
    Check ($resumeIf.Count -eq 1 -and $resumeTry.Count -eq 1) 'Actual pending recovery boundary is ambiguous'
    $resumePreflight=[scriptblock]::Create($resumeIf[0].Extent.Text)
    $installedEnginePin=$null
    $stopCommand=@($resumeTry[0].Body.Statements | Where-Object {$_.Extent.Text -match '^Stop-OwnedRuntimeForCutover '})
    Check ($stopCommand.Count -eq 1) 'Actual owned-stop boundary is ambiguous'
    $throughStop=$resumeTry[0].Body.Statements | Where-Object {$_.Extent.EndOffset -le $stopCommand[0].Extent.EndOffset}
    $resumeStopBoundary=[scriptblock]::Create(($throughStop | ForEach-Object {$_.Extent.Text}) -join "`n")
    foreach($variant in @('valid','foreign-sid','foreign-marker','corrupt-pending','unsupported-closeout')) {
        Case ('actual failed-update pending resumption before stop '+$variant) {
            $fixture=Join-Path $root ('resume-owner-'+$variant)
            $engineState=@{}
            $installedEnginePin=$null
            if ($variant -eq 'valid') {
                [void][IO.Directory]::CreateDirectory((Join-Path $fixture 'bin'))
                [IO.File]::WriteAllText((Join-Path $fixture 'bin/iii.exe'),'synthetic installed engine')
            }
            foreach($name in @('config','data')){[void][IO.Directory]::CreateDirectory((Join-Path $fixture $name))}
            $owner=[pscustomobject]@{schema_version=1;install_nonce='synthetic-resume-owner';intended_root=$fixture}
            $prior=[pscustomobject]@{schema_version=3;installation_status='activated';install_root=$fixture;install_nonce=$owner.install_nonce;release_revision='r701';data_contract_version=5;package_relative_path='runtime/0.9.30-codex-r701/agentmemory'}
            $path=Join-Path $fixture 'config/install-manifest.json'
            Write-Utf8NoBom $path ($prior|ConvertTo-Json)
            Write-Utf8NoBom (Join-Path $fixture '.agentmemory-install-owner.json') ($owner|ConvertTo-Json)
            Write-Utf8NoBom (Join-Path $fixture 'config/secret.dpapi') 'synthetic-opaque-not-real-authentication'
            Write-Utf8NoBom (Join-Path $fixture 'data/synthetic-state.txt') 'synthetic retained state'
            $pendingRoot=Join-Path $fixture 'backups/releases/20261105T010101001Z'
            [void][IO.Directory]::CreateDirectory($pendingRoot)
            New-AgentMemoryColdRecovery -InstallRoot $fixture -BackupRoot $pendingRoot -PreviousManifest $prior -IncludeData
            $installed=$prior|ConvertTo-Json|ConvertFrom-Json
            $installed.installation_status='cutover_failed';$installed.release_revision='r702';$installed.package_relative_path='runtime/0.9.30-codex-r702/agentmemory'
            Set-ObjectProperty $installed 'pending_upgrade_recovery' ([pscustomobject]@{backup_root=$pendingRoot;release_revision=$prior.release_revision})
            if($variant -eq 'foreign-sid'){Set-ObjectProperty $installed 'owner_sid' 'S-1-0-0'}
            elseif($variant -eq 'foreign-marker'){$owner.install_nonce='synthetic-foreign-owner';Write-Utf8NoBom (Join-Path $fixture '.agentmemory-install-owner.json') ($owner|ConvertTo-Json)}
            elseif($variant -eq 'corrupt-pending'){Write-Utf8NoBom (Join-Path $pendingRoot 'data/synthetic-state.txt') 'synthetic corrupted pending'}
            elseif($variant -eq 'unsupported-closeout'){Set-ObjectProperty $installed 'resource_closeout' ([pscustomobject]@{schema_version=1})}
            Write-Utf8NoBom $path ($installed|ConvertTo-Json -Depth 8)
            $root=$fixture;$installManifestPath=$path;$installedMetadataSha256=(Get-FileHash -LiteralPath $path).Hash
            $taskRegistrations=$sidRegistrations;$cutoverLock=$null;$cutoverWatchdogLease=@{root=$fixture;handle=$null};$resumeUpgrade=$false;$previousReleaseManifest=$installed|ConvertTo-Json|ConvertFrom-Json
            $script:resumeTaskChecks=0;$script:resumeStopCalls=0
            function Get-OwnedTaskForCutover {param($Root,$Registration) $script:resumeTaskChecks++;[pscustomobject]@{State='Ready'}}
            function Stop-OwnedRuntimeForCutover {param($Root,$Registrations,$WatchdogLease) $script:resumeStopCalls++}
            try {
                if($variant -eq 'valid') {
                    . $resumePreflight
                    . $resumeStopBoundary
                    Check ($null -ne $installedEnginePin -and $engineState['id'] -ceq [AgentMemoryCutoverAdapterFile]::Identity($installedEnginePin,(Join-Path $fixture 'bin/iii.exe'))) 'Installed engine identity was not pinned before backup'
                    $statements=$resumeTry[0].Body.Statements
                    $coldBackup=@($statements | Where-Object {$_.Extent.Text -match '^\$generatedBackupFiles\s*=\s*New-AgentMemoryColdRecovery\b'})
                    $afterIdentityCheck=@($statements | Where-Object {$_.Extent.Text.StartsWith('if ($RetirementScopePath -and')})
                    Check ($coldBackup.Count -eq 1 -and $afterIdentityCheck.Count -eq 1) 'Cold backup boundary is ambiguous'
                    $postBackup=$statements | Where-Object {$_.Extent.StartOffset -ge $coldBackup[0].Extent.EndOffset -and $_.Extent.EndOffset -le $afterIdentityCheck[0].Extent.StartOffset}
                    $verifyBackupIdentity=[scriptblock]::Create(($postBackup | ForEach-Object {$_.Extent.Text}) -join "`n")
                    $sourceDigest=(Get-FileHash -LiteralPath $installedEnginePath).Hash
                    $generatedBackupFiles=@{'bin/iii.exe'=$sourceDigest}
                    . $verifyBackupIdentity
                    $movedEngine=$installedEnginePath+'.original'
                    [IO.File]::Move($installedEnginePath,$movedEngine)
                    [IO.File]::Copy($movedEngine,$installedEnginePath)
                    Reject { . $verifyBackupIdentity } 'identity changed|redirected'
                    Check ((Get-FileHash -LiteralPath $installedEnginePath).Hash -ceq $sourceDigest -and (Get-FileHash -LiteralPath $movedEngine).Hash -ceq $sourceDigest) 'The rejected replacement changed either file'
                    Check ($resumeUpgrade -and $previousReleaseManifest.release_revision -ceq 'r701' -and $cutoverOwnerSid -ceq $actorSid -and $script:resumeTaskChecks -eq 2 -and $script:resumeStopCalls -eq 1) 'Supported failed pending update did not reach owned stop'
                } else {
                    Reject {. $resumePreflight;. $resumeStopBoundary} 'owner|SID|recovery|closeout'
                    Check ($script:resumeStopCalls -eq 0) 'Unproven failed update reached stop'
                }
                Check ((Get-FileHash -LiteralPath $path).Hash -ceq $installedMetadataSha256) 'Owner proof changed the synthetic installed manifest'
            } finally {
                if($installedEnginePin){$installedEnginePin.Dispose()}
                if($cutoverLock){$cutoverLock.Dispose()}
            }
        }
    }
    Case 'actual backup allocation follows owned stop and allocation failure restarts only unchanged predecessor' {
        & {
            $outer=$resumeTry[0]
            $stop=@($outer.Body.Statements|Where-Object {$_.Extent.Text -match '^Stop-OwnedRuntimeForCutover '})
            $allocation=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.CommandAst] -and $n.GetCommandName() -ceq 'New-AgentMemoryExclusiveBackupDirectory'},$true))
            Check ($stop.Count -eq 1 -and $allocation.Count -eq 1 -and $allocation[0].Extent.StartOffset -gt $stop[0].Extent.EndOffset -and $allocation[0].Extent.EndOffset -lt $outer.Body.Extent.EndOffset) 'Backup allocation precedes successful owned stop'
            $statements=@($outer.Body.Statements)
            $cold=@($statements|Where-Object {$_.Extent.Text -match '^\$generatedBackupFiles=New-AgentMemoryColdRecovery '})
            Check ($cold.Count -eq 1) 'Cold-copy boundary is ambiguous'
            $prefix=[scriptblock]::Create(($statements[0..([Array]::IndexOf($statements,$cold[0])-1)]|ForEach-Object {$_.Extent.Text}) -join "`n")
            $allocationFinally=[scriptblock]::Create($outer.Finally.Extent.Text.TrimStart('{').TrimEnd('}'))
            $allocationFixtureParent=$root
            $allocationVariants=@('lock','metadata','closeout','owner','stop','allocation','allocation-metadata','missing-state','partial','item-info','proof-missing','proof-blank','state-missing-id','state-blank-id','state-changed-id','state-active','state-reason','restart','readiness','success')
            foreach($field in @('run_id','status','terminal_reason')){foreach($kind in @('number','boolean','array')){$allocationVariants+=('state-type-'+$field+'-'+$kind)}}
            foreach($variant in $allocationVariants) {
                $root=Join-Path $allocationFixtureParent ('allocation-'+[guid]::NewGuid().ToString('N'))
                [void][IO.Directory]::CreateDirectory((Join-Path $root 'data'))
                $installManifestPath=Join-Path $root 'manifest.json';Write-Utf8NoBom $installManifestPath '{"synthetic":true}'
                Write-Utf8NoBom (Join-Path $root 'data/runtime-state.json') '{"run_id":"synthetic-old-run","status":"inactive","terminal_reason":"authenticated_external_stop"}'
                $installedMetadataSha256=(Get-FileHash -LiteralPath $installManifestPath).Hash
                if($variant -eq 'metadata') {$installedMetadataSha256='0'*64}
                $installed=[pscustomobject]@{synthetic=$true};$taskRegistrations=@();$cutoverWatchdogLease=@{root=$root;handle=$null};$cutoverLock=$null
                $backupRoot=Join-Path $root 'backups/releases/20261105T010101001Z';$held=$null
                $script:allocationEvents=[Collections.Generic.List[string]]::new()
                function Assert-AgentMemoryCloseoutMetadata {param($Manifest,$InstallRoot,$Operation) if($variant -eq 'closeout'){throw 'synthetic-closeout'}}
                function Get-OwnedInstallSidForCutover {param($Root,$Installed,$Registrations) if($variant -eq 'owner'){throw 'synthetic-owner'};'synthetic-sid'}
                function Stop-OwnedRuntimeForCutover {
                    param($Root,$Registrations,$WatchdogLease)
                    $script:allocationEvents.Add('stop');if($variant -eq 'stop'){throw 'synthetic-stop'}
                    $WatchdogLease.stopped_run=[pscustomobject]@{root=$Root;run_id='synthetic-old-run';status='inactive';terminal_reason='authenticated_external_stop';exited=$true}
                    if($variant -eq 'proof-missing'){$WatchdogLease.stopped_run=$null}
                    if($variant -eq 'proof-blank'){$WatchdogLease.stopped_run.run_id=' '}
                }
                function New-AgentMemoryExclusiveBackupDirectory {
                    param($Path)
                    $script:allocationEvents.Add('allocate')
                    if($variant -eq 'allocation-metadata'){[IO.File]::WriteAllText($installManifestPath,'SYNTHETIC concurrent metadata')}
                    if($variant -eq 'missing-state'){[IO.File]::Delete((Join-Path $root 'data/runtime-state.json'))}
                    if($variant -in @('partial','item-info')){[void][IO.Directory]::CreateDirectory($Path);[IO.File]::WriteAllText((Join-Path $Path 'partial.txt'),'SYNTHETIC partial allocation preserved')}
                    if($variant -like 'state-*'){
                        $state=Get-Content -Raw -LiteralPath (Join-Path $root 'data/runtime-state.json')|ConvertFrom-Json
                        switch($variant){
                            'state-missing-id'{$state.PSObject.Properties.Remove('run_id')}
                            'state-blank-id'{$state.run_id=' '}
                            'state-changed-id'{$state.run_id='synthetic-different-run'}
                            'state-active'{$state.status='active'}
                            'state-reason'{$state.terminal_reason='synthetic-unconfirmed-stop'}
                        }
                        if($variant -like 'state-type-*') {
                            $parts=$variant.Split('-');$field=$parts[2];$kind=$parts[3]
                            $state.$field=switch($kind){'number'{1};'boolean'{$true};'array'{,@('synthetic-old-run')}}
                            if($field -eq 'run_id'){$WatchdogLease=$cutoverWatchdogLease;$WatchdogLease.stopped_run.run_id=switch($kind){'number'{'1'};'boolean'{'True'};'array'{'synthetic-old-run'}}}
                        }
                        Write-Utf8NoBom (Join-Path $root 'data/runtime-state.json') ($state|ConvertTo-Json)
                    }
                    if($variant -notin @('success','item-info')){throw 'synthetic-allocation'}
                    [void][IO.Directory]::CreateDirectory($Path)
                }
                function Get-Item {param([string]$LiteralPath,[switch]$Force) if($variant -eq 'item-info' -and $LiteralPath -ceq $backupRoot){throw 'synthetic-allocation-info'};Microsoft.PowerShell.Management\Get-Item @PSBoundParameters}
                function Start-OwnedTasks {param($Root,$Registrations,$WatchdogLease) $script:allocationEvents.Add('restart');if($variant -eq 'restart'){throw 'synthetic-restart'};if($WatchdogLease.handle){$WatchdogLease.handle.Dispose();$WatchdogLease.handle=$null}}
                function Wait-OwnedCutoverReadiness {param($Root,$RuntimeStatePath,$PreviousRunId,$StartedAfterUtc,$ExpectedManifest) Check ($PreviousRunId -ceq 'synthetic-old-run' -and $ExpectedManifest.synthetic) 'Wrong predecessor readiness identity';$script:allocationEvents.Add('readiness');if($variant -eq 'readiness'){throw 'synthetic-readiness'}}
                try {
                    $cutoverWatchdogLease.handle=[IO.File]::Open((Join-Path $root 'data/watchdog.lock'),'OpenOrCreate','ReadWrite','None')
                    if($variant -eq 'lock') {$held=[IO.File]::Open((Join-Path $root 'data/startup.lock'),'OpenOrCreate','ReadWrite','None')}
                    $failure=$null;try {. $prefix} catch {$failure=$_.Exception.Message}
                    if($variant -eq 'success') {Check ($null -eq $failure -and (Test-Path -LiteralPath $backupRoot)) 'Owned stopped allocation failed';Check (($script:allocationEvents -join ',') -ceq 'stop,allocate') 'Success ordering changed'}
                    else {
                        Check ($null -ne $failure -and ((Test-Path -LiteralPath $backupRoot) -eq ($variant -in @('partial','item-info')))) ('Allocation preservation differs: '+$variant)
                        if($variant -notin @('lock','metadata','closeout','owner','stop','success')) {
                            Check ($failure -match 'synthetic-allocation') 'Original allocation cause lost'
                            if($variant -in @('allocation','partial','item-info')) {Check ($failure -match 'fresh readiness' -and ($script:allocationEvents -join ',') -ceq 'stop,allocate,restart,readiness') 'Unchanged predecessor was not confirmed ready'}
                            else {
                                Check ($failure -match 'restart is unconfirmed') 'Failed restart incorrectly reported healthy'
                                if($variant -notin @('restart','readiness')) {Check (-not $script:allocationEvents.Contains('restart')) 'Unproven predecessor restarted'}
                                else {Check ($failure -match ('synthetic-'+$variant)) 'Restart cause lost'}
                            }
                            if($variant -eq 'partial'){Check ([IO.File]::ReadAllText((Join-Path $backupRoot 'partial.txt')) -ceq 'SYNTHETIC partial allocation preserved') 'Partial allocation was removed or rewritten'}
                        } else {Check (-not($script:allocationEvents.Contains('allocate')) -and -not($script:allocationEvents.Contains('restart'))) 'Pre-stop failure advanced allocation/restart'}
                    }
                    if($variant -eq 'allocation-metadata'){Check ([IO.File]::ReadAllText($installManifestPath) -ceq 'SYNTHETIC concurrent metadata') 'Concurrent metadata was overwritten'}else{Check ([IO.File]::ReadAllText($installManifestPath) -ceq '{"synthetic":true}') 'Allocation path rewrote predecessor metadata'}
                    if($variant -ne 'missing-state' -and $variant -notlike 'state-*'){Check ([IO.File]::ReadAllText((Join-Path $root 'data/runtime-state.json')) -ceq '{"run_id":"synthetic-old-run","status":"inactive","terminal_reason":"authenticated_external_stop"}') 'Synthetic predecessor data changed'}
                } finally {if($held){$held.Dispose()};. $allocationFinally}
                Check ($null -eq $cutoverWatchdogLease.handle) 'Actual outer finally retained watchdog lock'
                foreach($name in @('startup.lock','watchdog.lock')){$released=[IO.File]::Open((Join-Path $root ('data/'+$name)),'OpenOrCreate','ReadWrite','None');$released.Dispose()}
            }
        }
    }
    $initAst=[Management.Automation.Language.Parser]::ParseFile((Join-Path $product 'Initialize-WindowsCodex.ps1'),[ref]$tokens,[ref]$errors)
    Check ($errors.Count -eq 0) 'Fresh installer syntax invalid'
    foreach($name in @('Assert-LocalInstallPath','Get-PreparedActivationDigest','Read-PreparedActivationBytes','Write-PreparedActivationManifest')){
        $fn=@($initAst.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$true))
        Check ($fn.Count -eq 1) 'Prepared activation helper is ambiguous'
        . ([scriptblock]::Create($fn[0].Extent.Text))
    }
    $preparedAssignment=@($initAst.FindAll({param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$installed' -and $n.Right.Extent.Text -match 'schema_version = 3; status = .prepared.'},$true))
    Check ($preparedAssignment.Count -eq 1) 'Fresh manifest boundary is ambiguous'
    $preparedStatements=@($preparedAssignment[0].Parent.Statements)
    $preparedIndex=[Array]::IndexOf($preparedStatements,$preparedAssignment[0])
    Check ($preparedStatements[$preparedIndex+1].Extent.Text -match '^Set-InstalledNodeIdentity ' -and $preparedStatements[$preparedIndex+2].Extent.Text -match '^Write-Utf8NoBom \$installManifestPath ') 'Fresh write must immediately follow selected Node validation'
    $freshManifestBoundary=[scriptblock]::Create(($preparedStatements[$preparedIndex..($preparedIndex+2)]|ForEach-Object {$_.Extent.Text}) -join "`n")
    $activationTry=@($initAst.FindAll({param($n) $n -is [Management.Automation.Language.TryStatementAst] -and $n.Body.Extent.Text -match 'Register-ScheduledTask -TaskPath'},$true))
    Check ($activationTry.Count -eq 1) 'Activation transaction is ambiguous'
    $activationStatements=@($activationTry[0].Parent.Statements)
    $activationIndex=[Array]::IndexOf($activationStatements,$activationTry[0])
    Check ($activationStatements[$activationIndex-2].Extent.Text -ceq '$created = @()' -and $activationStatements[$activationIndex-1].Extent.Text -ceq '$createdRequirements = $false') 'Activation bookkeeping is ambiguous'
    $activationTransaction=[scriptblock]::Create(($activationStatements[($activationIndex-2)..$activationIndex]|ForEach-Object {$_.Extent.Text}) -join "`n")
    $nodeDir=Join-Path $root 'node-probe';[void][IO.Directory]::CreateDirectory($nodeDir)
    $nodeSource=Join-Path $nodeDir 'node.cs';$fakeNode=Join-Path $nodeDir 'node.exe'
    Write-Utf8NoBom $nodeSource @'
using System;
public static class SyntheticNode {
  public static int Main(string[] args) {
    if(args.Length!=1 || args[0]!="--version") return 91;
    string mode=Environment.GetEnvironmentVariable("SYNTHETIC_NODE_MODE")??"v24.22.2";
    if(mode=="nonzero") return 7;
    if(mode=="empty") return 0;
    if(mode=="stderr") { Console.Error.WriteLine("SYNTHETIC_PRIVATE_ERROR");return 0; }
    if(mode=="multiline") { Console.WriteLine("v24.22.2");Console.WriteLine("v25.0.0");return 0; }
    if(mode=="change-before-stop") {
      string path=Environment.GetEnvironmentVariable("SYNTHETIC_NODE_COUNTER");
      int count=System.IO.File.Exists(path)?int.Parse(System.IO.File.ReadAllText(path)):0;
      System.IO.File.WriteAllText(path,(++count).ToString());
      Console.WriteLine(count<=2?"v24.22.2":"v25.0.0");return 0;
    }
    Console.WriteLine(mode);return 0;
  }
}
'@
    $csc=Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    & $csc /nologo /target:exe ('/out:'+$fakeNode) $nodeSource
    Check ($LASTEXITCODE -eq 0) 'Synthetic Node compilation failed'
    $env:SYNTHETIC_NODE_MODE='v24.22.2'
    Case 'selected Node updates old version metadata using the exact validated path' {
        $identity=Open-AgentMemoryInstallNodeIdentity -NodePath $fakeNode
        try {
            $row=[pscustomobject]@{node_path='C:\synthetic\old-node.exe';node_version='v24.19.0';untouched='synthetic retained'}
            Set-InstalledNodeIdentity -Manifest $row -Identity $identity -NodePath $fakeNode
            $metadataPath=Join-Path $nodeDir 'updated-manifest.json';Write-Utf8NoBom $metadataPath ($row|ConvertTo-Json)
            $row=Get-Content -LiteralPath $metadataPath -Raw|ConvertFrom-Json
            Check ($row.node_path -ceq $fakeNode -and $row.node_version -ceq 'v24.22.2' -and $row.untouched -ceq 'synthetic retained') 'Selected Node metadata pair did not update'
        } finally {$identity.Handle.Dispose()}
    }
    Case 'selected Node metadata adds a missing historical version field' {
        $identity=Open-AgentMemoryInstallNodeIdentity -NodePath $fakeNode
        try {$row=[pscustomobject]@{node_path=$fakeNode};Set-InstalledNodeIdentity -Manifest $row -Identity $identity -NodePath $fakeNode;Check ($row.node_version -ceq 'v24.22.2') 'Missing version field not added'}
        finally {$identity.Handle.Dispose()}
    }
    Case 'selected Node cannot be overwritten or renamed while installer owns its identity' {
        $identity=Open-AgentMemoryInstallNodeIdentity -NodePath $fakeNode
        try {
            $blocked=$false;try{[IO.File]::WriteAllBytes($fakeNode,[byte[]]@(1,2,3))}catch{$blocked=$true};Check $blocked 'Node bytes changed under held identity'
            $blocked=$false;try{[IO.File]::Move($fakeNode,($fakeNode+'.moved'))}catch{$blocked=$true};Check $blocked 'Node path replaced under held identity'
            Assert-AgentMemoryInstallNodeIdentity -Identity $identity -NodePath $fakeNode
        } finally {$identity.Handle.Dispose()}
    }
    Case 'same-path replacement after identity release cannot reuse the old proof' {
        $copy=Join-Path $nodeDir 'replaceable.exe';[IO.File]::Copy($fakeNode,$copy)
        $identity=Open-AgentMemoryInstallNodeIdentity -NodePath $copy;$identity.Handle.Dispose()
        [IO.File]::WriteAllBytes($copy,[byte[]]@(1,2,3))
        Reject {Assert-AgentMemoryInstallNodeIdentity -Identity $identity -NodePath $copy} 'identity changed'
        Check ([IO.File]::ReadAllBytes($copy).Length -eq 3) 'Synthetic replacement did not occur'
    }
    Case 'path or version mismatch is rejected before metadata mutation' {
        $identity=Open-AgentMemoryInstallNodeIdentity -NodePath $fakeNode
        try {
            $row=[pscustomobject]@{node_path='old';node_version='old'}
            Reject {Set-InstalledNodeIdentity -Manifest $row -Identity $identity -NodePath (Join-Path $nodeDir 'other.exe')} 'identity changed'
            $env:SYNTHETIC_NODE_MODE='v25.0.0'
            Reject {Set-InstalledNodeIdentity -Manifest $row -Identity $identity -NodePath $fakeNode} 'bytes or version changed'
            Check ($row.node_path -ceq 'old' -and $row.node_version -ceq 'old') 'Mismatched Node mutated manifest'
        } finally {$env:SYNTHETIC_NODE_MODE='v24.22.2';$identity.Handle.Dispose()}
    }
    function Invoke-SyntheticFreshBoundary([string]$Mode) {
        $root=Join-Path $nodeDir ('fresh-boundary-'+$Mode);[void][IO.Directory]::CreateDirectory((Join-Path $root 'config'))
        $ownerPath=Join-Path $root '.agentmemory-install-owner.json'
        $codePath=Join-Path $root 'synthetic-code.txt';$opaquePath=Join-Path $root 'config\synthetic-auth.txt'
        Write-Utf8NoBom $ownerPath '{"install_nonce":"synthetic-preserved-owner"}'
        Write-Utf8NoBom $codePath 'SYNTHETIC_PREPARED_CODE';Write-Utf8NoBom $opaquePath 'SYNTHETIC_OPAQUE_BYTES_NOT_DPAPI'
        $preserved=@($ownerPath,$codePath,$opaquePath)|ForEach-Object {(Get-FileHash -LiteralPath $_).Hash}
        $releaseManifestPath=Join-Path $root 'synthetic-release.json';Write-Utf8NoBom $releaseManifestPath '{}'
        $releaseManifest=[pscustomobject]@{product='synthetic';product_id='synthetic';downstream_version='synthetic';agentmemory_version='synthetic';release_revision='synthetic';package_relative_path='synthetic'}
        $targetDataContract=5;$nonce='synthetic-preserved-owner';$sid='synthetic-owner';$hashes=[ordered]@{}
        $installManifestPath=Join-Path $root 'config\install-manifest.json';$node=$fakeNode
        $env:SYNTHETIC_NODE_COUNTER=Join-Path $root 'probe-count.txt'
        $env:SYNTHETIC_NODE_MODE=if($Mode -eq 'changed'){'change-before-stop'}else{'v24.22.2'}
        $installNodeIdentity=Open-AgentMemoryInstallNodeIdentity -NodePath $node
        try {
            if($Mode -eq 'nonzero'){$env:SYNTHETIC_NODE_MODE='nonzero'}
            if($Mode -eq 'valid') {
                & $freshManifestBoundary
                $record=Get-Content -LiteralPath $installManifestPath -Raw|ConvertFrom-Json
                Check ($record.installation_status -ceq 'prepared' -and $record.node_path -ceq $node -and $record.node_version -ceq 'v24.22.2') 'Fresh manifest Node pair differs'
            } else {
                Reject {& $freshManifestBoundary} 'Node.js'
                Check (-not(Test-Path -LiteralPath $installManifestPath)) 'Failed fresh validation published stale prepared metadata'
                if($Mode -eq 'changed'){Check ([IO.File]::ReadAllText($env:SYNTHETIC_NODE_COUNTER) -ceq '3') 'Failure was not at the post-preparation probe'}
            }
            $after=@($ownerPath,$codePath,$opaquePath)|ForEach-Object {(Get-FileHash -LiteralPath $_).Hash}
            Check (($preserved -join ',') -ceq ($after -join ',')) 'Fresh validation failure changed owned preparation'
        } finally {$installNodeIdentity.Handle.Dispose();$env:SYNTHETIC_NODE_MODE='v24.22.2';$env:SYNTHETIC_NODE_COUNTER=$null}
    }
    Case 'fresh actual persistence boundary records the revalidated Node pair' {Invoke-SyntheticFreshBoundary 'valid'}
    Case 'fresh post-preparation version change preserves partial ownership without prepared manifest' {Invoke-SyntheticFreshBoundary 'changed'}
    Case 'fresh post-preparation probe failure preserves partial ownership without prepared manifest' {Invoke-SyntheticFreshBoundary 'nonzero'}
    function Invoke-SyntheticActivationTransaction([string]$Mode) {
        $root=Join-Path $nodeDir ('activation-'+$Mode);[void][IO.Directory]::CreateDirectory((Join-Path $root 'config'));[void][IO.Directory]::CreateDirectory((Join-Path $root 'data'))
        $installManifestPath=Join-Path $root 'config\install-manifest.json'
        $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $nonce='SYNTHETIC-ACTIVATION';$targetDataContract=5;$summary=[ordered]@{}
        $releaseManifestPath=Join-Path $root 'synthetic-release-manifest.json';Write-Utf8NoBom $releaseManifestPath '{"synthetic":true}'
        $ownerPath=Join-Path $root '.agentmemory-install-owner.json'
        Write-Utf8NoBom $ownerPath ([ordered]@{schema_version=1;install_nonce=$nonce;intended_root=$root}|ConvertTo-Json)
        $releaseManifest=[pscustomobject]@{immutable_files=@()}
        $installed=[pscustomobject]@{schema_version=3;installation_status='prepared';status='prepared';node_path=$fakeNode;node_version='v24.22.2';install_root=$root;owner_sid=$sid;install_nonce=$nonce;data_contract_version=5;release_manifest_sha256=(Get-FileHash -LiteralPath $releaseManifestPath).Hash;product='SYNTHETIC';product_id='agentmemory-codex-windows';downstream_version='0.1.0-synthetic';agentmemory_version='0.9.30';release_revision='r999';package_relative_path='runtime/0.9.30-codex-r999/agentmemory';source_hashes=[pscustomobject]@{};security=[pscustomobject]@{}}
        Write-Utf8NoBom $installManifestPath ($installed|ConvertTo-Json);$manifestHash=(Get-FileHash -LiteralPath $installManifestPath).Hash
        $activationManifestBytes=[IO.File]::ReadAllBytes($installManifestPath)
        $activationOwnerBytes=[IO.File]::ReadAllBytes($ownerPath)
        $activationManifestDigest=Get-PreparedActivationDigest $activationManifestBytes
        $activationOwnerDigest=Get-PreparedActivationDigest $activationOwnerBytes
        $managedRequirements=Join-Path $root 'synthetic-managed.toml';$hooks=[pscustomobject]@{Toml='SYNTHETIC_REQUIREMENTS'}
        $ownedRequirements=Join-Path $root 'config\managed-requirements.toml';Write-Utf8NoBom $ownedRequirements $hooks.Toml
        $daemon=[pscustomobject]@{task_name='synthetic-daemon';description='synthetic-owner-daemon';execute='synthetic.exe';arguments='task'}
        $watchdog=[pscustomobject]@{task_name='synthetic-watchdog';description='synthetic-owner-watchdog';execute='synthetic.exe';arguments='watch'}
        $node=$fakeNode;$created=@();$createdRequirements=$false
        $tasks=@{};$removed=[Collections.Generic.List[string]]::new();$registrations=[Collections.Generic.List[string]]::new();$triggers=[Collections.Generic.List[string]]::new()
        function New-ScheduledTaskPrincipal {param($UserId,$LogonType,$RunLevel);return 'synthetic-principal'}
        function New-ScheduledTaskSettingsSet {param($MultipleInstances,$ExecutionTimeLimit,$RestartCount,$RestartInterval,[switch]$AllowStartIfOnBatteries,[switch]$DontStopIfGoingOnBatteries);return 'synthetic-settings'}
        function New-ScheduledTaskAction {param($Execute,$Argument,$WorkingDirectory);return 'synthetic-action'}
        function New-ScheduledTaskTrigger {param([switch]$AtLogOn,$User);$triggers.Add($User);return 'synthetic-trigger'}
        function New-ScheduledTask {param($Action,$Principal,$Settings,$Description,$Trigger);if($Mode -eq 'mutation-before-register' -or ($Mode -eq 'mutation-after-first' -and $registrations.Count -eq 1)){Write-Utf8NoBom $installManifestPath '{"synthetic":"unexpected replacement"}'};return [pscustomobject]@{Description=$Description}}
        function Register-ScheduledTask {
            param($TaskPath,$TaskName,$InputObject,$ErrorAction)
            if($Mode -eq 'register-failure' -and $TaskName -eq $watchdog.task_name){throw 'synthetic second registration failure'}
            $registrations.Add($TaskName);$tasks[$TaskName]=[pscustomobject]@{TaskName=$TaskName;Description=$InputObject.Description}
            if($TaskName -eq $watchdog.task_name){
                if($Mode -eq 'identity-failure'){$env:SYNTHETIC_NODE_MODE='v25.0.0'}
                if($Mode -eq 'foreign-task'){$tasks[$daemon.task_name].Description='synthetic-foreign-owner';$env:SYNTHETIC_NODE_MODE='nonzero'}
            }
        }
        function Get-ScheduledTask {param($TaskPath,$TaskName,$ErrorAction);return $tasks[$TaskName]}
        function Unregister-ScheduledTask {param($InputObject,[switch]$Confirm);Check ($InputObject.Description -ne 'synthetic-foreign-owner') 'Foreign synthetic task removed';$removed.Add($InputObject.TaskName);$tasks.Remove($InputObject.TaskName)}
        $env:SYNTHETIC_NODE_MODE='v24.22.2';$installNodeIdentity=Open-AgentMemoryInstallNodeIdentity -NodePath $node;$locked=$null
        try {
            $actualActivationWriter=${function:Write-PreparedActivationManifest}
            function Write-PreparedActivationManifest {
                param([IO.FileStream]$Stream,[byte[]]$OriginalBytes,$Manifest,[string]$OriginalPath,[byte[]]$OwnerBytes)
                if($Mode -eq 'write-failure'){throw 'SYNTHETIC activation publication boundary failure'}
                & $actualActivationWriter @PSBoundParameters
            }
            if($Mode -eq 'metadata-drift'){
                $changed=$installed|ConvertTo-Json|ConvertFrom-Json;$changed|Add-Member -NotePropertyName resource_closeout -NotePropertyValue ([pscustomobject]@{status='SYNTHETIC-NEW-MARKER'})
                Write-Utf8NoBom $installManifestPath ($changed|ConvertTo-Json -Depth 8);$manifestHash=(Get-FileHash -LiteralPath $installManifestPath).Hash
            }
            if($Mode -eq 'lock-conflict'){$locked=[IO.File]::Open((Join-Path $root 'data/startup.lock'),'OpenOrCreate','ReadWrite','None')}
            if($Mode -eq 'existing-requirements'){Write-Utf8NoBom $managedRequirements 'SYNTHETIC_FOREIGN_REQUIREMENTS'}
            if($Mode -eq 'valid') {
                & $activationTransaction
                $record=Get-Content -LiteralPath $installManifestPath -Raw|ConvertFrom-Json
                Check ($record.installation_status -ceq 'activated' -and $record.status -ceq 'active' -and $record.node_version -ceq 'v24.22.2' -and $record.node_path -ceq $node) 'Activation manifest not saved'
                Check ($tasks.Count -eq 2 -and $removed.Count -eq 0 -and (Test-Path -LiteralPath $managedRequirements)) 'Successful transaction cleaned its synthetic registration'
                Check ($triggers.Count -eq 1 -and $triggers[0] -ceq $sid) 'Watchdog logon trigger not requested'
            } else {
                $pattern=switch($Mode){'identity-failure'{'Node.js'};'foreign-task'{'Node.js'};'register-failure'{'synthetic second registration failure'};default{'.'}}
                Reject {& $activationTransaction} $pattern
                Check ((Get-FileHash -LiteralPath $installManifestPath).Hash -ceq $manifestHash) 'Failed activation changed prepared manifest'
                $expectedRemaining=if($Mode -eq 'foreign-task'){1}else{0}
                Check ($tasks.Count -eq $expectedRemaining) 'Owned synthetic registrations not reclaimed'
                $expectedRemoved=if($Mode -in @('metadata-drift','lock-conflict','mutation-before-register')){0}elseif($Mode -in @('register-failure','foreign-task','mutation-after-first')){1}else{2}
                Check ($removed.Count -eq $expectedRemoved) 'Wrong synthetic task cleanup count'
                if($Mode -eq 'existing-requirements'){Check ([IO.File]::ReadAllText($managedRequirements) -ceq 'SYNTHETIC_FOREIGN_REQUIREMENTS') 'Foreign requirements changed'}
                else {Check (-not(Test-Path -LiteralPath $managedRequirements)) 'Created requirements remained after failed activation'}
            }
            Check ([IO.File]::ReadAllText($ownedRequirements) -ceq 'SYNTHETIC_REQUIREMENTS') 'Owned requirements source changed'
        } finally {if($locked){$locked.Dispose()};$installNodeIdentity.Handle.Dispose();$env:SYNTHETIC_NODE_MODE='v24.22.2'}
    }
    foreach($mode in @('valid','identity-failure','write-failure','register-failure','existing-requirements','foreign-task','metadata-drift','lock-conflict','mutation-before-register','mutation-after-first')) {
        Case ('actual activation transaction with fake tasks: '+$mode) {Invoke-SyntheticActivationTransaction $mode}
    }
    $probeRelease=Join-Path $root 'node-probe-release';$probePayload=Join-Path $probeRelease 'payload'
    [void][IO.Directory]::CreateDirectory((Join-Path $probePayload 'scripts'))
    Copy-Item -LiteralPath (Join-Path $product 'powershell\agentmemory-layout.ps1') -Destination (Join-Path $probePayload 'scripts\agentmemory-layout.ps1')
    Copy-Item -LiteralPath (Join-Path $product 'Initialize-WindowsCodex.ps1') -Destination (Join-Path $probeRelease 'Initialize-WindowsCodex.ps1')
    [void][IO.Directory]::CreateDirectory((Join-Path $probePayload 'config'))
    Copy-Item -LiteralPath (Join-Path $product 'config\hook-spec.json') -Destination (Join-Path $probePayload 'config\hook-spec.json')
    Write-Utf8NoBom (Join-Path $probeRelease 'release-manifest.json') ([ordered]@{product_id='agentmemory-codex-windows';downstream_version='0.1.0-synthetic';data_contract_version=5;release_files=@();immutable_files=@([ordered]@{path='scripts/agentmemory-layout.ps1';sha256=(Get-FileHash -LiteralPath (Join-Path $probePayload 'scripts\agentmemory-layout.ps1')).Hash})}|ConvertTo-Json -Depth 6)
    $probeInstall=Join-Path $root 'node-probe-install';[void][IO.Directory]::CreateDirectory((Join-Path $probeInstall 'config'))
    Write-Utf8NoBom (Join-Path $probeInstall '.agentmemory-install-owner.json') '{"install_nonce":"synthetic-node-owner"}'
    $probeManifest=Join-Path $probeInstall 'config\install-manifest.json';Write-Utf8NoBom $probeManifest '{"node_version":"v24.19.0","sentinel":"SYNTHETIC_PRESERVE"}'
    $probeWorkspace=Join-Path $root 'node-probe-workspace';[void][IO.Directory]::CreateDirectory($probeWorkspace)
    $probeRegistry=Join-Path $probeWorkspace 'projects.json';Write-Utf8NoBom $probeRegistry '{"projects":[]}'
    $script:nodeProbeTaskCalls=0
    function Stop-ScheduledTask {$script:nodeProbeTaskCalls++;throw 'Unexpected synthetic stop'}
    function Start-ScheduledTask {$script:nodeProbeTaskCalls++;throw 'Unexpected synthetic start'}
    foreach($mode in @('nonzero','empty','not-a-version','v23.9.0','multiline','stderr')) {
        Case ('Node preflight rejects '+$mode+' before stop and preserves installed bytes') {
            $before=(Get-FileHash -LiteralPath $probeManifest).Hash;$env:SYNTHETIC_NODE_MODE=$mode
            Reject { & (Join-Path $product 'Install-WindowsCodex.ps1') -ReleaseRoot $probeRelease -InstallRoot $probeInstall -WorkspaceRoot $probeWorkspace -ProjectRegistry $probeRegistry -NodePath $fakeNode -ManagedRequirementsPath (Join-Path $root 'unused-managed.toml') -Execute } 'Node.js'
            Check ($script:nodeProbeTaskCalls -eq 0 -and (Get-FileHash -LiteralPath $probeManifest).Hash -ceq $before) 'Node preflight changed tasks or installed bytes'
            $exclusive=[IO.File]::Open($fakeNode,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None);$exclusive.Dispose()
            $env:SYNTHETIC_NODE_MODE='v24.22.2'
            $retry=Open-AgentMemoryInstallNodeIdentity -NodePath $fakeNode;$retry.Handle.Dispose()
        }
    }
    Case 'fresh preview reuses selected Node validation without installation or task effects' {
        $freshRoot=Join-Path $root 'node-probe-fresh'
        $preview=& (Join-Path $product 'Install-WindowsCodex.ps1') -ReleaseRoot $probeRelease -InstallRoot $freshRoot -WorkspaceRoot $probeWorkspace -ProjectRegistry $probeRegistry -NodePath $fakeNode -ManagedRequirementsPath (Join-Path $root 'unused-managed.toml') -Fresh
        $result=($preview|Out-String|ConvertFrom-Json)
        Check ($result.ready -and -not $result.execute -and $result.operation -ceq 'prepare-fresh') 'Fresh preview failed'
        Check ($script:nodeProbeTaskCalls -eq 0 -and -not (Test-Path -LiteralPath $freshRoot)) 'Fresh preview changed tasks or filesystem'
    }
    foreach($name in @('agentmemory-lifecycle.ps1','agentmemory-upgrade-retention.ps1')) {
        Copy-Item -LiteralPath (Join-Path $product ('powershell\'+$name)) -Destination (Join-Path $probePayload ('scripts\'+$name))
    }
    $probeReleaseManifest=Get-Content -LiteralPath (Join-Path $probeRelease 'release-manifest.json') -Raw|ConvertFrom-Json
    $probeReleaseManifest|Add-Member -NotePropertyName agentmemory_version -NotePropertyValue '0.9.30'
    $probeReleaseManifest|Add-Member -NotePropertyName package_relative_path -NotePropertyValue 'runtime/0.9.30-codex-r991/agentmemory'
    $probeReleaseManifest|Add-Member -NotePropertyName adapter_source_hashes -NotePropertyValue @{hidden_launcher=('a'*64);hidden_launcher_normalized=('a'*64)}
    Write-Utf8NoBom (Join-Path $probeRelease 'release-manifest.json') ($probeReleaseManifest|ConvertTo-Json -Depth 6)
    $oldNodeManifest=[ordered]@{install_nonce='synthetic-node-owner';install_root=$probeInstall;node_path=$fakeNode;node_version='v24.19.0';release_revision='r990';agentmemory_version='0.9.30';data_contract_version=5;installation_status='activated';source_hashes=@{'bin\agentmemory-hidden-launcher.exe'=('a'*64)}}
    Write-Utf8NoBom $probeManifest ($oldNodeManifest|ConvertTo-Json -Depth 6)
    Case 'managed update preview preserves old bytes without stopping the fixture' {
        $before=(Get-FileHash -LiteralPath $probeManifest).Hash
        $preview=& (Join-Path $product 'Install-WindowsCodex.ps1') -ReleaseRoot $probeRelease -InstallRoot $probeInstall -WorkspaceRoot $probeWorkspace -ProjectRegistry $probeRegistry -NodePath $fakeNode -ManagedRequirementsPath (Join-Path $root 'unused-managed.toml')
        $result=$preview|Out-String|ConvertFrom-Json
        Check ($result.ready -and -not $result.execute -and $script:nodeProbeTaskCalls -eq 0 -and (Get-FileHash -LiteralPath $probeManifest).Hash -ceq $before) 'Update preview changed fixture'
    }
    Case 'changed version after initial probe fails at the pre-stop boundary with old bytes intact' {
        $before=(Get-FileHash -LiteralPath $probeManifest).Hash
        $env:SYNTHETIC_NODE_COUNTER=Join-Path $nodeDir 'probe-count.txt';$env:SYNTHETIC_NODE_MODE='change-before-stop'
        try {
            Reject {& (Join-Path $product 'Install-WindowsCodex.ps1') -ReleaseRoot $probeRelease -InstallRoot $probeInstall -WorkspaceRoot $probeWorkspace -ProjectRegistry $probeRegistry -NodePath $fakeNode -ManagedRequirementsPath (Join-Path $root 'unused-managed.toml') -Execute} 'bytes or version changed'
            Check (([IO.File]::ReadAllText($env:SYNTHETIC_NODE_COUNTER)) -ceq '3') 'Probe did not reach the exact pre-stop validation'
            Check ($script:nodeProbeTaskCalls -eq 0 -and (Get-FileHash -LiteralPath $probeManifest).Hash -ceq $before -and -not (Test-Path -LiteralPath (Join-Path $probeInstall 'backups'))) 'Pre-stop mismatch mutated the fixture'
        } finally {$env:SYNTHETIC_NODE_MODE='v24.22.2';[Environment]::SetEnvironmentVariable('SYNTHETIC_NODE_COUNTER',$null,'Process')}
    }
    Remove-Item Function:Stop-ScheduledTask,Function:Start-ScheduledTask
    $original=$null;try{throw ('synthetic original copy failure '+[char]0xAC00)}catch{$original=$_}
    Case 'rollback write lock preserves original error restoration error phase and stopped state' {
        Put 'restore-target.txt' 'synthetic predecessor'
        $path=Join-Path $root 'restore-target.txt'
        $locked=[IO.File]::Open($path,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
        $state=[pscustomobject]@{installation_status='cutover'}
        $statePath=Join-Path $root 'failed-install.json'
        try {
            Reject { Invoke-RollbackRestoration -OriginalFailure $original -Phase 'copy-adapter' -BackupRoot $backup -Installed $state -InstallManifestPath $statePath -Action { [IO.File]::WriteAllText($path,'synthetic restored') } } 'Original \(copy-adapter\): synthetic original copy failure.*Restore:'
        } finally {$locked.Dispose()}
        $recorded=Get-Content -Encoding UTF8 -LiteralPath $statePath -Raw|ConvertFrom-Json
        Check ($recorded.installation_status -ceq 'rollback_failed') 'False rollback success'
        Check ($recorded.cutover_failure.original_error -ceq $original.Exception.Message) 'Original failure lost'
        Check ($recorded.cutover_failure.restore_error -and $recorded.cutover_failure.runtime_stopped -and $recorded.cutover_failure.backup_root -ceq $backup) 'Recovery diagnostic incomplete'
        Check ([IO.File]::ReadAllText($path) -ceq 'synthetic predecessor') 'Locked data changed'
    }
    Case 'failure-state write error does not hide either original or restoration error' {
        $state=[pscustomobject]@{installation_status='cutover'}
        Reject { Invoke-RollbackRestoration -OriginalFailure $original -Phase 'copy-adapter' -BackupRoot $backup -Installed $state -InstallManifestPath (Join-Path $root 'absent-parent/install.json') -Action {throw 'synthetic restore failure'} } 'Original.*synthetic original copy failure.*Restore: synthetic restore failure.*Failure-state write also failed:'
    }
    Case 'successful restoration does not publish a failed state' {
        $state=[pscustomobject]@{installation_status='cutover'}
        $statePath=Join-Path $root 'not-created.json'
        Invoke-RollbackRestoration -OriginalFailure $original -Phase 'copy-adapter' -BackupRoot $backup -Installed $state -InstallManifestPath $statePath -Action { [IO.File]::WriteAllText((Join-Path $root 'restored.txt'),'synthetic restored') }
        Check (-not(Test-Path -LiteralPath $statePath)) 'Success wrote a failure descriptor'
    }
    Case 'automatic rollback records original error and preserves predecessor identity only with readiness' {
        $state=[pscustomobject]@{installation_status='activated';release_revision='synthetic-predecessor'}
        $statePath=Join-Path $root 'automatic-rollback.json'
        Write-CutoverOutcome -Installed $state -InstallManifestPath $statePath -OriginalFailure $original -Phase 'copy-adapter' -BackupRoot $backup -Outcome 'automatic_rollback' -RestorationCompleted $true -RuntimeReady $true -RuntimeStopped $false
        $recorded=Get-Content -Encoding UTF8 -LiteralPath $statePath -Raw|ConvertFrom-Json
        Check ($recorded.installation_status -ceq 'activated' -and $recorded.release_revision -ceq 'synthetic-predecessor') 'Predecessor identity changed'
        Check ($recorded.cutover_failure.original_error -ceq $original.Exception.Message -and $recorded.cutover_failure.original_error_id -ceq $original.FullyQualifiedErrorId) 'Original error identity lost'
        Check ($recorded.cutover_failure.runtime_ready -and $recorded.cutover_failure.restoration_completed -and -not $recorded.cutover_failure.runtime_stopped) 'Incorrect automatic rollback outcome'
        Write-CutoverOutcome -Installed $state -InstallManifestPath $statePath -OriginalFailure $script:heldEngineError -Phase 'copy-adapter' -BackupRoot $backup -Outcome 'automatic_rollback' -RestorationCompleted $true -RuntimeReady $true -RuntimeStopped $false
        $detail=(Get-Content -Encoding UTF8 -LiteralPath $statePath -Raw | ConvertFrom-Json).cutover_failure
        Check ($detail.original_error_hresult -eq -2147024864 -and $detail.original_error_id -ceq $script:heldEngineError.FullyQualifiedErrorId) 'Sharing violation identity was lost'
        Check ($detail.engine_copy.direction -ceq 'forward' -and $detail.engine_copy.attempts -gt 1 -and -not $detail.engine_copy.write_started) 'File operation and pre-write state were lost'
    }
    Case 'incomplete automatic rollback cannot publish success' {
        $state=[pscustomobject]@{installation_status='cutover'}
        $statePath=Join-Path $root 'incomplete-automatic.json'
        foreach($flags in @(@($false,$true),@($true,$false))) {
            Reject { Write-CutoverOutcome -Installed $state -InstallManifestPath $statePath -OriginalFailure $original -Phase 'copy-adapter' -BackupRoot $backup -Outcome 'automatic_rollback' -RestorationCompleted $flags[0] -RuntimeReady $flags[1] -RuntimeStopped $false } 'requires restoration and fresh readiness'
        }
        Check (-not [IO.File]::Exists($statePath)) 'Incomplete restoration published success'
    }
    Case 'withheld stop and restored files with failed restart remain different outcomes' {
        foreach($outcome in @('rollback_withheld','rollback_failed')) {
            $state=[pscustomobject]@{installation_status='cutover'}
            $statePath=Join-Path $root ($outcome+'.json')
            Write-CutoverOutcome -Installed $state -InstallManifestPath $statePath -OriginalFailure $original -Phase 'copy-adapter' -BackupRoot $backup -Outcome $outcome -RestorationCompleted ($outcome -eq 'rollback_failed') -RuntimeReady $false -RuntimeStopped $false -RestoreError 'synthetic restart or stop error'
            $recorded=Get-Content -LiteralPath $statePath -Raw|ConvertFrom-Json
            Check ($recorded.cutover_failure.outcome -ceq $outcome -and -not $recorded.cutover_failure.runtime_stopped -and -not $recorded.cutover_failure.runtime_ready) 'Unconfirmed stop/readiness promoted'
            Check ($recorded.cutover_failure.restore_error -ceq 'synthetic restart or stop error') 'Restoration error lost'
        }
    }
    Case 'outcome write failure keeps original and restart error' {
        $state=[pscustomobject]@{installation_status='cutover'}
        Reject { Write-CutoverOutcome -Installed $state -InstallManifestPath (Join-Path $root 'missing-outcome-parent/manifest.json') -OriginalFailure $original -Phase 'copy-adapter' -BackupRoot $backup -Outcome 'rollback_failed' -RestorationCompleted $true -RuntimeReady $false -RuntimeStopped $true -RestoreError 'synthetic restart error' } 'Original.*synthetic original copy failure.*Restore: synthetic restart error.*State:'
    }
    function New-RetentionFixture {
        $base = Join-Path $root ('retention-' + [guid]::NewGuid().ToString('N'))
        foreach ($name in @('config','data','home','scripts','backups/releases','runtime/0.9.30-codex-r701/agentmemory','runtime/0.9.30-codex-r702/agentmemory')) {
            [void][IO.Directory]::CreateDirectory((Join-Path $base $name))
        }
        $state = [pscustomobject]@{install_nonce='synthetic-retention-owner';install_root=$base;release_revision='r701';data_contract_version=5;package_relative_path='runtime/0.9.30-codex-r701/agentmemory';installation_status='activated'}
        $manifestPath = Join-Path $base 'config/install-manifest.json'
        Write-Utf8NoBom $manifestPath ($state | ConvertTo-Json -Depth 12)
        Write-Utf8NoBom (Join-Path $base '.agentmemory-install-owner.json') ([pscustomobject]@{install_nonce='synthetic-retention-owner';intended_root=$base}|ConvertTo-Json)
        Write-Utf8NoBom (Join-Path $base 'config/secret.dpapi') 'synthetic opaque bytes; no DPAPI call or real credential'
        Write-Utf8NoBom (Join-Path $base 'data/memory.txt') 'synthetic memory preserved'
        $code = Join-Path $base 'scripts/code.txt'
        Write-Utf8NoBom $code 'synthetic predecessor code'
        $failed = Join-Path $base 'backups/releases/20260101T010101001Z'
        [void][IO.Directory]::CreateDirectory($failed)
        New-AgentMemoryColdRecovery -InstallRoot $base -BackupRoot $failed -PreviousManifest $state -IncludeData
        $copyFailure = $null
        $handle = [IO.File]::Open($code,'Open','Read','Read')
        try { try { [IO.File]::WriteAllText($code,'synthetic candidate') } catch { $copyFailure = $_ } } finally { $handle.Dispose() }
        Check ($null -ne $copyFailure) 'Synthetic pre-start write unexpectedly succeeded'
        Invoke-RollbackRestoration -OriginalFailure $copyFailure -Phase 'copy-adapter' -BackupRoot $failed -Installed $state -InstallManifestPath $manifestPath -Action { [IO.File]::Copy((Join-Path $failed 'scripts/code.txt'),$code,$true) }
        Write-CutoverOutcome -Installed $state -InstallManifestPath $manifestPath -OriginalFailure $copyFailure -Phase 'copy-adapter' -BackupRoot $failed -Outcome 'automatic_rollback' -RestorationCompleted $true -RuntimeReady $true -RuntimeStopped $false
        $failureBefore = $state.cutover_failure | ConvertTo-Json -Depth 8 -Compress
        $next = Join-Path $base 'new-cold-copy'; [void][IO.Directory]::CreateDirectory($next)
        New-AgentMemoryColdRecovery -InstallRoot $base -BackupRoot $next -PreviousManifest $state -IncludeData
        Add-Type -AssemblyName System.IO.Compression
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $archive = Join-Path $base 'backups/releases/20260101T010102001Z.zip'
        $zip = [IO.Compression.ZipFile]::Open($archive,[IO.Compression.ZipArchiveMode]::Create)
        try {
            $inventory = Get-AgentMemoryRetentionInventory $next
            foreach ($relative in $inventory.Keys) {
                if ($relative.EndsWith('/')) { [void]$zip.CreateEntry($relative) }
                else { [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,(Join-Path $next $relative),$relative) }
            }
        } finally { $zip.Dispose() }
        Set-ObjectProperty $state 'upgrade_retention' ([pscustomobject]@{immediate_predecessor=[pscustomobject]@{release_revision='r701';data_contract_version=5;package_relative_path=$state.package_relative_path};recovery_archive=$archive;recovery_sha256=(Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash})
        $state.release_revision='r702';$state.package_relative_path='runtime/0.9.30-codex-r702/agentmemory'
        Write-Utf8NoBom $code 'synthetic recovered candidate code'
        Write-Utf8NoBom $manifestPath ($state | ConvertTo-Json -Depth 12)
        return [pscustomobject]@{root=$base;manifest=$state;manifest_path=$manifestPath;failed=$failed;failure_before=$failureBefore}
    }
    function Refresh-FailureInventory($Fixture,[string]$Relative) {
        $path=Join-Path $Fixture.failed 'recovery-set.json'
        $record=Get-Content -LiteralPath $path -Raw -Encoding UTF8|ConvertFrom-Json
        $record.files.PSObject.Properties[$Relative].Value=(Get-FileHash -LiteralPath (Join-Path $Fixture.failed $Relative) -Algorithm SHA256).Hash
        Write-Utf8NoBom $path ($record|ConvertTo-Json -Depth 12)
    }
    function Get-CimInstance { @() }
    function Get-ScheduledTask { @() }
    function Invoke-AgentMemoryRetentionRecycle { throw 'Synthetic retention must not recycle any resource' }
    Case 'retirement scope binds exact installation and literal paths including empty deny-all' {
        $path=Join-Path $root 'retirement-scope.json'
        $scope=[pscustomobject]@{schema_version=1;install_root=$install;allowed_paths=@()}
        Write-Utf8NoBom $path ($scope|ConvertTo-Json -Depth 6)
        $read=Read-AgentMemoryRetirementScope -Path $path -InstallRoot $install
        Check ($read.allowed_paths.Count -eq 0) 'Empty scope was not preserved'
        Assert-AgentMemoryRetirementSelection -Candidates @() -AllowedPaths $read.allowed_paths
        Reject { Assert-AgentMemoryRetirementSelection -Candidates @((Join-Path $install 'runtime/old')) -AllowedPaths $read.allowed_paths } 'outside the explicit'
        $scope.allowed_paths=@((Join-Path $install 'runtime/old'))
        Write-Utf8NoBom $path ($scope|ConvertTo-Json -Depth 6)
        $read=Read-AgentMemoryRetirementScope -Path $path -InstallRoot $install
        Assert-AgentMemoryRetirementSelection -Candidates @($scope.allowed_paths[0].ToUpperInvariant()) -AllowedPaths $read.allowed_paths
        Reject { Assert-AgentMemoryRetirementSelection -Candidates @((Join-Path $scope.allowed_paths[0] 'child')) -AllowedPaths $read.allowed_paths } 'outside the explicit'
        Reject { Read-AgentMemoryRetirementScope -Path $path -InstallRoot (Join-Path $root 'other') } 'another installation'
    }
    Case 'retirement scope rejects ambiguous JSON and nonliteral or duplicate paths' {
        $path=Join-Path $root 'invalid-retirement-scope.json'
        foreach($paths in @(@('relative'),@('C:\synthetic\*'),@('C:\synthetic\..\other'),@('C:\synthetic','c:\SYNTHETIC'),@($null))) {
            $scope=[pscustomobject]@{schema_version=1;install_root=$install;allowed_paths=$paths}
            Write-Utf8NoBom $path ($scope|ConvertTo-Json -Depth 6)
            Reject { Read-AgentMemoryRetirementScope -Path $path -InstallRoot $install } 'literal|Duplicate'
        }
        Write-Utf8NoBom $path '{"schema_version":1,"install_root":"C:\\synthetic","allowed_paths":[],"allowed_paths":[]}'
        Reject { Read-AgentMemoryRetirementScope -Path $path -InstallRoot $install } 'JSON'
        $keys=[pscustomobject]@{schema_version=1;install_root=$install;allowed_paths=@()}
        $keys|Add-Member -NotePropertyName ('allowed_paths'+[char]0x00AD) -NotePropertyValue @('C:\synthetic')
        Write-Utf8NoBom $path ($keys|ConvertTo-Json)
        Reject {Read-AgentMemoryRetirementScope -Path $path -InstallRoot $install} 'Unknown or mixed'
    }
    Case 'retirement paths use ordinal comparison for ignorable Unicode characters' {
        $different=$install+[char]0x00AD
        Reject {Assert-AgentMemoryRetirementSelection -Candidates @($different) -AllowedPaths @($install)} 'outside the explicit'
        $path=Join-Path $root 'unicode-scope.json'
        Write-Utf8NoBom $path ([pscustomobject]@{schema_version=1;install_root=$different;allowed_paths=@()}|ConvertTo-Json)
        Reject {Read-AgentMemoryRetirementScope -Path $path -InstallRoot $install} 'another installation'
    }
    $capture=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -ceq '$generatedTransientBackup' -and $n.Right.Extent.Text -match 'creation_ticks'},$true))
    $dispatch=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.IfStatementAst] -and $n.Extent.Text.StartsWith("if (`$installed.PSObject.Properties['upgrade_retention'])") -and $n.Extent.Text.Contains('Complete-AgentMemoryAutomaticRetention')},$true))
    Check ($capture.Count -eq 1 -and $dispatch.Count -eq 1) 'Transient capture or actual retention dispatch is ambiguous'
    $captureStatements=@($capture[0].Parent.Statements)
    Check ($captureStatements.Count -eq 2 -and $captureStatements[1].Extent.Text.StartsWith('Assert-AgentMemoryGeneratedTransientBackup ')) 'Transient proof must be validated immediately'
    $captureTransient=[scriptblock]::Create(($captureStatements|ForEach-Object {$_.Extent.Text}) -join "`n")
    $retentionDispatch=[scriptblock]::Create($dispatch[0].Extent.Text)
    function New-GeneratedRollbackFixture($Fixture=$null,[string]$Stamp='20261105T010101001Z') {
        if($null -eq $Fixture){$Fixture=New-RetentionFixture}
        $backupRoot=Join-Path $Fixture.root ('backups/releases/'+$Stamp)
        New-AgentMemoryExclusiveBackupDirectory -Path $backupRoot
        $backupCreationTicks=(Get-Item -LiteralPath $backupRoot).CreationTimeUtc.Ticks
        $generatedBackupFiles=New-AgentMemoryColdRecovery -InstallRoot $Fixture.root -BackupRoot $backupRoot -PreviousManifest $Fixture.manifest -PassThru
        $root=$Fixture.root;$installed=$Fixture.manifest
        . $captureTransient
        return [pscustomobject]@{fixture=$Fixture;path=$backupRoot;proof=$generatedTransientBackup}
    }
    Case 'exclusive backup creation preserves a competing directory or file after absent precheck' {
        $script:creationConflictRecycleCalls=0
        function Invoke-AgentMemoryRetentionRecycle {$script:creationConflictRecycleCalls++;throw 'Unexpected recycle'}
        $parent=Join-Path $root 'exclusive-backup';[void][IO.Directory]::CreateDirectory($parent)
        $path=Join-Path $parent '20261105T020101001Z'
        Check (-not (Test-Path -LiteralPath $path)) 'Race precondition not absent'
        [void][IO.Directory]::CreateDirectory($path)
        $sentinel=Join-Path $path 'foreign-synthetic.txt';Write-Utf8NoBom $sentinel 'SYNTHETIC competing writer'
        $before=(Get-FileHash -LiteralPath $sentinel).Hash
        Reject {New-AgentMemoryExclusiveBackupDirectory -Path $path} 'exclusively'
        Check ((Get-FileHash -LiteralPath $sentinel).Hash -ceq $before) 'Competing directory adopted or changed'
        $file=Join-Path $parent '20261105T020101002Z';Write-Utf8NoBom $file 'SYNTHETIC competing file'
        Reject {New-AgentMemoryExclusiveBackupDirectory -Path $file} 'exclusively'
        Check ([IO.File]::ReadAllText($file) -ceq 'SYNTHETIC competing file') 'Competing file changed'
        $fresh=Join-Path $parent '20261105T020101003Z';New-AgentMemoryExclusiveBackupDirectory -Path $fresh
        Check ((Test-Path -LiteralPath $fresh -PathType Container) -and @(Get-ChildItem -LiteralPath $fresh -Force).Count -eq 0) 'Exclusive fresh directory not empty'
        $missingParent=Join-Path $parent 'new-backups/releases/20261105T020101004Z'
        New-AgentMemoryExclusiveBackupDirectory -Path $missingParent
        Check ((Test-Path -LiteralPath $missingParent -PathType Container) -and $script:creationConflictRecycleCalls -eq 0) 'Missing release parent not supported or conflict reached recycle'
    }
    Case 'file added between completed copy and proof capture is preserved without recycle' {
        $fixture=New-RetentionFixture;$root=$fixture.root;$installed=$fixture.manifest
        $backupRoot=Join-Path $root 'backups/releases/20261105T020102001Z'
        New-AgentMemoryExclusiveBackupDirectory -Path $backupRoot
        $backupCreationTicks=(Get-Item -LiteralPath $backupRoot).CreationTimeUtc.Ticks
        $generatedBackupFiles=New-AgentMemoryColdRecovery -InstallRoot $root -BackupRoot $backupRoot -PreviousManifest $installed -PassThru
        $sentinel=Join-Path $backupRoot 'foreign-synthetic.txt';Write-Utf8NoBom $sentinel 'SYNTHETIC external post-copy file'
        $stamp=(Get-FileHash -LiteralPath $sentinel).Hash
        $script:injectedRecycleCalls=0
        function Invoke-AgentMemoryRetentionRecycle {$script:injectedRecycleCalls++;throw 'Unexpected recycle'}
        Reject {. $captureTransient} 'bytes changed'
        $proof=[pscustomobject]@{path=$backupRoot;creation_ticks=$backupCreationTicks;inventory=$generatedBackupFiles}
        $result=Complete-AgentMemoryAutomaticRetention -InstallRoot $root -CurrentManifest $installed -TransientBackup $backupRoot -GeneratedTransientBackup $proof -AllowedRetirementPaths @()
        Check ($result.status -ceq 'incomplete' -and $result.attempted.Count -eq 0 -and $script:injectedRecycleCalls -eq 0) 'Unexpected file entered cleanup inventory'
        Check ((Get-FileHash -LiteralPath $sentinel).Hash -ceq $stamp -and (Test-Path -LiteralPath $fixture.failed)) 'Foreign/failure evidence changed'
    }
    foreach($mode in @('same-with-retention','same-without-retention','pending-resume')) {
        Case ('scoped generated rollback dispatch '+$mode) {
            $f=New-GeneratedRollbackFixture;$fixture=$f.fixture
            $root=$fixture.root;$installed=$fixture.manifest;$backupRoot=$f.path;$generatedTransientBackup=$f.proof
            if($mode -ceq 'same-without-retention'){$installed.PSObject.Properties.Remove('upgrade_retention');Write-Utf8NoBom $fixture.manifest_path ($installed|ConvertTo-Json -Depth 15)}
            $distinctRevision=$mode -ceq 'pending-resume';$resumeUpgrade=$distinctRevision
            $RetirementScopePath='synthetic-scope';$MaintenancePlanPath='';$retirementOptions=@{AllowedRetirementPaths=[string[]]@()}
            $newPackageRoot=Join-Path $root $installed.package_relative_path
            $summary=[ordered]@{backup_root=$backupRoot};$script:transientRecycleCalls=@()
            function Get-ReleaseBackupRetentionReview {[pscustomobject]@{status='synthetic_readonly_review'}}
            function Invoke-AgentMemoryRetentionRecycle {param($Path,$ProtectedPaths,[switch]$PackageJunctions) $script:transientRecycleCalls+=@($Path);[pscustomobject]@{path=$Path;synthetic_mock=$true}}
            . $retentionDispatch
            Check ($summary.release_backup_closeout.status -in @('disposed','protected_only') -and $script:transientRecycleCalls.Count -eq 1 -and [StringComparer]::OrdinalIgnoreCase.Equals($script:transientRecycleCalls[0],$f.path)) 'Generated rollback was blocked or another path selected'
            Check (Test-Path -LiteralPath $fixture.failed) 'Original failed recovery lost'
            Check ([IO.File]::ReadAllText((Join-Path $root 'data/memory.txt')) -ceq 'synthetic memory preserved') 'Synthetic canonical memory changed'
        }
    }
    Case 'transient exception rejects missing stale foreign changed cold and failure proof' {
        foreach($variant in @('missing','stale-path','creation','bytes','foreign-owner','cold-data','failure-evidence')) {
            $f=New-GeneratedRollbackFixture;$fixture=$f.fixture;$proof=$f.proof
            switch($variant) {
                'missing' {$proof=$null}
                'stale-path' {$proof.path=Join-Path $fixture.root 'backups/releases/20261105T010100001Z'}
                'creation' {$proof.creation_ticks++}
                'bytes' {Write-Utf8NoBom (Join-Path $f.path 'scripts/code.txt') 'SYNTHETIC changed rollback bytes'}
                'foreign-owner' {Write-Utf8NoBom (Join-Path $f.path '.agentmemory-install-owner.json') '{"install_nonce":"SYNTHETIC-foreign"}';$proof.inventory=Get-AgentMemoryRetentionInventory $f.path}
                'cold-data' {[void][IO.Directory]::CreateDirectory((Join-Path $f.path 'data'));$proof.inventory=Get-AgentMemoryRetentionInventory $f.path}
                'failure-evidence' {$fixture.manifest.cutover_failure.backup_root=$f.path}
            }
            Reject {Assert-AgentMemoryGeneratedTransientBackup -InstallRoot $fixture.root -Path $f.path -Proof $proof -Manifest $fixture.manifest} 'proof|identity|bytes|owner|cold data|Failure evidence'
            Check ((Test-Path -LiteralPath $f.path) -and (Test-Path -LiteralPath $fixture.failed)) ('Rejected evidence lost: '+$variant)
        }
    }
    Case 'synthetic pre-start rollback then recovered candidate retains exact failed cold evidence' {
        $fixture=New-RetentionFixture
        $result=Complete-AgentMemoryAutomaticRetention -InstallRoot $fixture.root -CurrentManifest $fixture.manifest
        Check ($result.status -ceq 'disposed' -and $result.unresolved.Count -eq 0 -and $result.attempted.Count -eq 0) ('Retention incomplete: '+($result|ConvertTo-Json -Depth 5 -Compress))
        Check ($result.retained -contains $fixture.failed -and (Test-Path -LiteralPath $fixture.failed)) 'Failure evidence was not retained'
        $after=Get-Content -LiteralPath $fixture.manifest_path -Raw -Encoding UTF8|ConvertFrom-Json
        Check (($after.cutover_failure|ConvertTo-Json -Depth 8 -Compress) -ceq $fixture.failure_before) 'Original failure record changed'
        Check ([IO.File]::ReadAllText((Join-Path $fixture.root 'data/memory.txt')) -ceq 'synthetic memory preserved') 'Synthetic memory changed'
        [void](Read-AgentMemoryColdRecoveryDirectory -Path $fixture.failed -Nonce $fixture.manifest.install_nonce)
    }
    foreach ($variant in @('foreign-nonce','outside-path','reparse','changed-bytes','missing-file','missing-directory','unreferenced-directory','unproven-outcome','foreign-owner','relocated-snapshot','transient')) {
        Case ('failure evidence remains HOLD for '+$variant) {
            $fixture=New-RetentionFixture; $link=$null; $transient=''
            switch ($variant) {
                'foreign-nonce' {
                    $path=Join-Path $fixture.failed 'recovery-set.json';$record=Get-Content -LiteralPath $path -Raw -Encoding UTF8|ConvertFrom-Json
                    $record.install_nonce='foreign';Write-Utf8NoBom $path ($record|ConvertTo-Json -Depth 12)
                }
                'outside-path' { $fixture.manifest.cutover_failure.backup_root=Join-Path $root 'outside-evidence' }
                'reparse' {
                    $link=Join-Path $fixture.root 'backups/releases/20260101T010103001Z'
                    [void](New-Item -ItemType Junction -Path $link -Target $fixture.failed)
                    $fixture.manifest.cutover_failure.backup_root=$link
                }
                'changed-bytes' { Write-Utf8NoBom (Join-Path $fixture.failed 'data/memory.txt') 'synthetic changed' }
                'missing-file' { [IO.File]::Delete((Join-Path $fixture.failed 'data/memory.txt')) }
                'missing-directory' { $fixture.manifest.cutover_failure.backup_root=Join-Path $fixture.root 'backups/releases/20260101T010104001Z' }
                'unreferenced-directory' { [void][IO.Directory]::CreateDirectory((Join-Path $fixture.root 'backups/releases/20260101T010105001Z')) }
                'unproven-outcome' { $fixture.manifest.cutover_failure.runtime_ready=$false }
                'foreign-owner' { Write-Utf8NoBom (Join-Path $fixture.failed '.agentmemory-install-owner.json') '{"install_nonce":"foreign"}';Refresh-FailureInventory $fixture '.agentmemory-install-owner.json' }
                'relocated-snapshot' {
                    $path=Join-Path $fixture.failed 'config/install-manifest.json';$record=Get-Content -LiteralPath $path -Raw -Encoding UTF8|ConvertFrom-Json
                    $record.install_root=Join-Path $root 'other-install';Write-Utf8NoBom $path ($record|ConvertTo-Json -Depth 12);Refresh-FailureInventory $fixture 'config/install-manifest.json'
                }
                'transient' { $transient=$fixture.failed }
            }
            Write-Utf8NoBom $fixture.manifest_path ($fixture.manifest|ConvertTo-Json -Depth 12)
            try {
                $result=Complete-AgentMemoryAutomaticRetention -InstallRoot $fixture.root -CurrentManifest $fixture.manifest -TransientBackup $transient
                Check ($result.status -ceq 'incomplete' -and $result.attempted.Count -eq 0) ('Unsafe failure evidence accepted: '+$variant)
                Check (Test-Path -LiteralPath $fixture.failed) 'Failure directory removed'
                Check ([IO.File]::ReadAllText((Join-Path $fixture.root 'data/memory.txt')) -ceq 'synthetic memory preserved') 'Live synthetic memory changed'
            } finally {
                if ($link) { Check ((Get-Item -LiteralPath $link -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) 'Expected owned junction changed';[IO.Directory]::Delete($link);Check (Test-Path -LiteralPath $fixture.failed) 'Junction target removed' }
            }
        }
    }
    function New-SourcePreservationFixture {
        $fixture = New-RetentionFixture
        $path = Join-Path $fixture.root 'backups/source-evidence'
        [void][IO.Directory]::CreateDirectory($path)
        $file = Join-Path $path 'native-source.jsonl'
        Write-Utf8NoBom $file '{"type":"synthetic-preserved-source","text":"not an operating conversation"}'
        $descriptor = [pscustomobject]@{schema_version=1;kind='source-preservation-only';install_root=$fixture.root;install_nonce=$fixture.manifest.install_nonce;preservation_root=$path;files=@([pscustomobject]@{name='native-source.jsonl';bytes=(Get-Item -LiteralPath $file).Length;sha256=(Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash})}
        $descriptorPath = Join-Path $path 'source-preservation.json'
        Write-Utf8NoBom $descriptorPath ($descriptor|ConvertTo-Json -Depth 8)
        $registration = [pscustomobject]@{path=$path;descriptor_sha256=(Get-FileHash -LiteralPath $descriptorPath -Algorithm SHA256).Hash}
        $fixture.manifest.upgrade_retention | Add-Member -NotePropertyName source_preservations -NotePropertyValue @($registration)
        Write-Utf8NoBom $fixture.manifest_path ($fixture.manifest|ConvertTo-Json -Depth 12)
        $fixture | Add-Member -NotePropertyName source_path -NotePropertyValue $path
        $fixture | Add-Member -NotePropertyName descriptor -NotePropertyValue $descriptor
        $fixture | Add-Member -NotePropertyName registration -NotePropertyValue $registration
        return $fixture
    }
    function Refresh-SourceDescriptor($Fixture) {
        $descriptorPath=Join-Path $Fixture.source_path 'source-preservation.json'
        Write-Utf8NoBom $descriptorPath ($Fixture.descriptor|ConvertTo-Json -Depth 8)
        $Fixture.registration.descriptor_sha256=(Get-FileHash -LiteralPath $descriptorPath -Algorithm SHA256).Hash
        Write-Utf8NoBom $Fixture.manifest_path ($Fixture.manifest|ConvertTo-Json -Depth 12)
    }
    Case 'registered source-only evidence is retained without being a recovery or recycle candidate' {
        $fixture=New-SourcePreservationFixture
        $sourceBefore=(Get-FileHash -LiteralPath (Join-Path $fixture.source_path 'native-source.jsonl') -Algorithm SHA256).Hash
        $result=Complete-AgentMemoryAutomaticRetention -InstallRoot $fixture.root -CurrentManifest $fixture.manifest
        Check ($result.status -ceq 'disposed' -and $result.unresolved.Count -eq 0 -and $result.attempted.Count -eq 0) 'Registered preservation blocked normal retention'
        Check ($result.source_preservations.Count -eq 1 -and $result.source_preservations[0].disposition -ceq 'protected_source_preservation') 'Missing explicit source classification'
        Check ($result.retained -contains $fixture.source_path) 'Source preservation was not retained'
        Check (-not (Test-Path -LiteralPath (Join-Path $fixture.source_path 'recovery-set.json'))) 'Source evidence was disguised as recovery'
        Check ((Get-FileHash -LiteralPath (Join-Path $fixture.source_path 'native-source.jsonl') -Algorithm SHA256).Hash -ceq $sourceBefore) 'Preserved source changed'
        Check (Test-Path -LiteralPath $fixture.manifest.upgrade_retention.recovery_archive) 'Matching cold archive lost'
        foreach($relative in @('runtime/0.9.30-codex-r701','runtime/0.9.30-codex-r702')) { Check (Test-Path -LiteralPath (Join-Path $fixture.root $relative)) 'Current/predecessor lost' }
    }
    Case 'registered source evidence coexists with legacy recovery classification' {
        $fixture=New-SourcePreservationFixture
        $legacy=Join-Path $fixture.root 'backups/legacy-copy'
        Copy-Item -LiteralPath $fixture.failed -Destination $legacy -Recurse
        $files=@((Get-AgentMemoryRetentionInventory $legacy).Keys|Where-Object {$_ -cne 'recovery-set.json' -and -not $_.EndsWith('/')}|ForEach-Object{[pscustomobject]@{path=$_.Replace('/','\');bytes=(Get-Item -LiteralPath (Join-Path $legacy $_)).Length;sha256=(Get-FileHash -LiteralPath (Join-Path $legacy $_) -Algorithm SHA256).Hash}})
        Write-Utf8NoBom (Join-Path $legacy 'recovery-set.json') ([pscustomobject]@{schema=1;consistent_after_normal_stop=$true;readback_hash_verified=$true;code_revision='r701';files=$files}|ConvertTo-Json -Depth 8)
        $script:preservationRecycleCalls=@()
        $originalRecycle=(Get-Item Function:Invoke-AgentMemoryRetentionRecycle).ScriptBlock
        try {
            function Invoke-AgentMemoryRetentionRecycle { param([string]$Path,[string[]]$ProtectedPaths,[switch]$PackageJunctions) $script:preservationRecycleCalls+=@($Path);[pscustomobject]@{path=$Path;synthetic_mock=$true} }
            $result=Complete-AgentMemoryAutomaticRetention -InstallRoot $fixture.root -CurrentManifest $fixture.manifest
            Check ($result.status -ceq 'disposed' -and $result.source_preservations.Count -eq 1) ('Legacy/source classification failed: '+($result|ConvertTo-Json -Depth 8 -Compress))
            Check ($script:preservationRecycleCalls.Count -eq 1 -and $script:preservationRecycleCalls[0] -ieq $legacy) 'Source entered legacy recycle set'
            Check (Test-Path -LiteralPath (Join-Path $fixture.source_path 'native-source.jsonl')) 'Source disappeared'
        } finally { Set-Item Function:Invoke-AgentMemoryRetentionRecycle $originalRecycle }
    }
    function New-ModernBackupFixture {
        $fixture=New-SourcePreservationFixture
        $path=Join-Path $fixture.root 'backups/modern-cold'
        [void][IO.Directory]::CreateDirectory($path)
        New-AgentMemoryColdRecovery -InstallRoot $fixture.root -BackupRoot $path -PreviousManifest $fixture.manifest -IncludeData
        $fixture|Add-Member -NotePropertyName modern_path -NotePropertyValue $path
        return $fixture
    }
    Case 'automatic retirement rejects the whole candidate batch before any recycle outside scope' {
        $fixture=New-ModernBackupFixture
        $second=Join-Path $fixture.root 'backups/modern-second'
        Copy-Item -LiteralPath $fixture.modern_path -Destination $second -Recurse
        $script:scopeRecycleCalls=@()
        $originalRecycle=(Get-Item Function:Invoke-AgentMemoryRetentionRecycle).ScriptBlock
        try {
            function Invoke-AgentMemoryRetentionRecycle {param($Path,$ProtectedPaths,[switch]$PackageJunctions) $script:scopeRecycleCalls+=@($Path);[pscustomobject]@{path=$Path;synthetic_mock=$true}}
            foreach($allowed in @(@(),@($fixture.modern_path))) {
                $result=Complete-AgentMemoryAutomaticRetention -InstallRoot $fixture.root -CurrentManifest $fixture.manifest -AllowedRetirementPaths $allowed
                Check ($result.status -ceq 'incomplete' -and $result.error -match 'outside the explicit' -and $result.attempted.Count -eq 0 -and $script:scopeRecycleCalls.Count -eq 0) 'Out-of-scope batch reached recycle'
            }
            $result=Complete-AgentMemoryAutomaticRetention -InstallRoot $fixture.root -CurrentManifest $fixture.manifest -AllowedRetirementPaths @($fixture.modern_path,$second)
            Check ($result.status -ceq 'disposed' -and $result.attempted.Count -eq 2 -and $script:scopeRecycleCalls.Count -eq 2) 'Exact allowed batch failed'
            foreach($path in @($fixture.modern_path,$second,$fixture.source_path,$fixture.manifest.upgrade_retention.recovery_archive)) {Check (Test-Path -LiteralPath $path) 'Synthetic mock or scope changed data'}
        } finally { Set-Item Function:Invoke-AgentMemoryRetentionRecycle $originalRecycle }
    }
    Case 'failed scoped cleanup cannot adopt a prior invocation rollback on retry' {
        $fixture=New-ModernBackupFixture
        $first=New-GeneratedRollbackFixture -Fixture $fixture
        $script:retryRecycleCalls=0
        function Invoke-AgentMemoryRetentionRecycle {$script:retryRecycleCalls++;throw 'Unexpected real or synthetic recycle'}
        $held=Complete-AgentMemoryAutomaticRetention -InstallRoot $fixture.root -CurrentManifest $fixture.manifest -TransientBackup $first.path -GeneratedTransientBackup $first.proof -AllowedRetirementPaths @()
        Check ($held.status -ceq 'incomplete' -and $held.attempted.Count -eq 0 -and $script:retryRecycleCalls -eq 0) 'First held scope retired a candidate'
        $next=New-GeneratedRollbackFixture -Fixture $fixture -Stamp '20261105T010101002Z'
        Reject {Assert-AgentMemoryGeneratedTransientBackup -InstallRoot $fixture.root -Path $first.path -Proof $next.proof -Manifest $fixture.manifest} 'proof'
        $retried=Complete-AgentMemoryAutomaticRetention -InstallRoot $fixture.root -CurrentManifest $fixture.manifest -TransientBackup $next.path -GeneratedTransientBackup $next.proof -AllowedRetirementPaths @($fixture.modern_path)
        Check ($retried.status -ceq 'incomplete' -and $retried.attempted.Count -eq 0 -and $script:retryRecycleCalls -eq 0) 'Old uncertain rollback was reclassified as current temporary'
        foreach($path in @($first.path,$next.path,$fixture.failed,$fixture.modern_path)){Check (Test-Path -LiteralPath $path) 'Failure/retry evidence removed'}
    }
    Case 'private retirement checks every eligible payload before publishing a pending disposal' {
        . (Join-Path $product 'powershell/Complete-PackageCloseout.ps1')
        $fixture=New-RetentionFixture
        $entries=@()
        foreach($name in @('first','second')) {
            $path=Join-Path $root ('private-'+$name)
            [void][IO.Directory]::CreateDirectory((Join-Path $path 'payload'))
            $entries+=@([pscustomobject]@{release_root=$path;scratch_directory=$root;release_revision='r699';source_commit=('a'*40);manifest_sha256=('b'*64);pinned=$false;disposition='accepted'})
        }
        $fixture.manifest|Add-Member -NotePropertyName private_package_retention -NotePropertyValue ([pscustomobject]@{schema_version=1;policy='private-install-candidate-rolling-v1';packages=$entries})
        Write-Utf8NoBom $fixture.manifest_path ($fixture.manifest|ConvertTo-Json -Depth 15)
        function Read-AgentMemoryPrivateCandidate {param($Package) [pscustomobject]@{entry=($entries|Where-Object release_root -IEQ $Package);qualification=[pscustomobject]@{}}}
        $script:scopePrivateCalls=0
        function Complete-AgentMemoryPackageCloseout {$script:scopePrivateCalls++;throw 'Unexpected private recycle'}
        $result=Complete-AgentMemoryPrivatePackageCloseout -InstallRoot $fixture.root -ReleaseRoot $fixture.root -AllowedRetirementPaths @((Join-Path $entries[0].release_root 'payload'))
        Check ($result.status -ceq 'incomplete' -and $result.unresolved.Count -eq 1 -and $result.unresolved[0] -match 'outside the explicit' -and $script:scopePrivateCalls -eq 0) 'Private out-of-scope candidate reached disposal'
        $after=Read-AgentMemoryPackageJson $fixture.manifest_path
        Check (@($after.private_package_retention.packages|Where-Object disposition -CNE 'accepted').Count -eq 0) 'Private candidate published pending disposal before scope check'
        foreach($entry in $entries) {Check (Test-Path -LiteralPath (Join-Path $entry.release_root 'payload')) 'Private payload removed'}
    }
    function Read-ModernRecord($Fixture) { return (Get-Content -LiteralPath (Join-Path $Fixture.modern_path 'recovery-set.json') -Raw -Encoding UTF8|ConvertFrom-Json) }
    function Write-ModernRecord($Fixture,$Record) { Write-Utf8NoBom (Join-Path $Fixture.modern_path 'recovery-set.json') ($Record|ConvertTo-Json -Depth 20) }
    function Refresh-ModernFile($Fixture,[string]$Relative) {
        $record=Read-ModernRecord $Fixture
        $record.files.PSObject.Properties[$Relative].Value=(Get-FileHash -LiteralPath (Join-Path $Fixture.modern_path $Relative) -Algorithm SHA256).Hash
        Write-ModernRecord $Fixture $record
    }
    Case 'official modern directory dispatcher coexists with current predecessor cold and source preservation' {
        $fixture=New-ModernBackupFixture
        $manifest=Read-AgentMemoryBackupRecoveryDirectory -Path $fixture.modern_path -InstallRoot $fixture.root -Nonce $fixture.manifest.install_nonce
        Check ($manifest.release_revision -ceq 'r702') 'Modern dispatcher did not read official snapshot'
        $script:modernRecycleCalls=@();$originalRecycle=(Get-Item Function:Invoke-AgentMemoryRetentionRecycle).ScriptBlock
        try {
            function Invoke-AgentMemoryRetentionRecycle { param([string]$Path,[string[]]$ProtectedPaths,[switch]$PackageJunctions) Check ($ProtectedPaths -notcontains $Path) 'Protected candidate';$script:modernRecycleCalls+=@($Path);[pscustomobject]@{path=$Path;synthetic_mock=$true} }
            $result=Complete-AgentMemoryAutomaticRetention -InstallRoot $fixture.root -CurrentManifest $fixture.manifest
            Check ($result.status -ceq 'disposed' -and $result.unresolved.Count -eq 0 -and $result.source_preservations.Count -eq 1) 'Modern/source classification failed'
            Check ($script:modernRecycleCalls.Count -eq 1 -and $script:modernRecycleCalls[0] -ieq $fixture.modern_path) 'Wrong modern candidate set'
            foreach($path in @($fixture.failed,$fixture.source_path,$fixture.manifest.upgrade_retention.recovery_archive,(Join-Path $fixture.root 'runtime/0.9.30-codex-r701'),(Join-Path $fixture.root 'runtime/0.9.30-codex-r702'))) { Check (Test-Path -LiteralPath $path) 'Protected resource missing' }
        } finally { Set-Item Function:Invoke-AgentMemoryRetentionRecycle $originalRecycle }
    }
    Case 'modern dispatcher accepts only the recorded relocation and unchanged owner marker' {
        $fixture=New-ModernBackupFixture;$previous='C:\synthetic-previous-install'
        Set-ObjectProperty $fixture.manifest 'relocated_from' $previous
        Write-Utf8NoBom $fixture.manifest_path ($fixture.manifest|ConvertTo-Json -Depth 20)
        foreach($base in @($fixture.root,$fixture.modern_path)) { Write-Utf8NoBom (Join-Path $base '.agentmemory-install-owner.json') ([pscustomobject]@{install_nonce=$fixture.manifest.install_nonce;intended_root=$previous}|ConvertTo-Json) }
        $snapshot=Get-Content -LiteralPath (Join-Path $fixture.modern_path 'config/install-manifest.json') -Raw|ConvertFrom-Json;$snapshot.install_root=$previous
        Write-Utf8NoBom (Join-Path $fixture.modern_path 'config/install-manifest.json') ($snapshot|ConvertTo-Json -Depth 20)
        Refresh-ModernFile $fixture '.agentmemory-install-owner.json';Refresh-ModernFile $fixture 'config/install-manifest.json'
        $accepted=Read-AgentMemoryBackupRecoveryDirectory -Path $fixture.modern_path -InstallRoot $fixture.root -Nonce $fixture.manifest.install_nonce
        Check ($accepted.install_root -ceq $previous) 'Recorded relocation was rejected'
    }
    foreach($variant in @('mixed-markers','missing-marker','string-version','float-version','future-version','null-version','false-cold','string-cold','array-files','null-files','legacy-string-schema','legacy-string-flags','legacy-object-files','foreign-owner-nonce','foreign-owner-root','foreign-install-root','foreign-record-nonce','wildcard-relocation','tamper','missing','extra','path-escape')) {
        Case ('recovery directory rejects '+$variant+' before any recycle') {
            $fixture=New-ModernBackupFixture;$record=Read-ModernRecord $fixture
            switch($variant) {
                'mixed-markers' { Set-ObjectProperty $record 'schema' 1 }
                'missing-marker' { $record.PSObject.Properties.Remove('schema_version') }
                'string-version' { $record.schema_version='1' }
                'float-version' { $record.schema_version=1 }
                'future-version' { $record.schema_version=2 }
                'null-version' { $record.schema_version=$null }
                'false-cold' { $record.cold_snapshot=$false }
                'string-cold' { $record.cold_snapshot='true' }
                'array-files' { $record.files=@() }
                'null-files' { $record.files=$null }
                {$_ -in @('legacy-string-schema','legacy-string-flags','legacy-object-files')} {
                    $record.PSObject.Properties.Remove('schema_version');Set-ObjectProperty $record 'schema' 1;Set-ObjectProperty $record 'consistent_after_normal_stop' $true;Set-ObjectProperty $record 'readback_hash_verified' $true
                    if($variant -ne 'legacy-object-files'){$record.files=@()}
                    if($variant -eq 'legacy-string-schema'){$record.schema='1'}
                    if($variant -eq 'legacy-string-flags'){$record.consistent_after_normal_stop='true'}
                }
                'foreign-record-nonce' { $record.install_nonce='foreign' }
                'wildcard-relocation' { Set-ObjectProperty $fixture.manifest 'relocated_from' 'C:\unproven-*';Write-Utf8NoBom $fixture.manifest_path ($fixture.manifest|ConvertTo-Json -Depth 20) }
                {$_ -in @('foreign-owner-nonce','foreign-owner-root')} {
                    $owner=Get-Content -LiteralPath (Join-Path $fixture.modern_path '.agentmemory-install-owner.json') -Raw|ConvertFrom-Json
                    if($variant -eq 'foreign-owner-nonce'){$owner.install_nonce='foreign'}else{$owner.intended_root='C:\foreign-install'}
                    Write-Utf8NoBom (Join-Path $fixture.modern_path '.agentmemory-install-owner.json') ($owner|ConvertTo-Json)
                    $record.files.PSObject.Properties['.agentmemory-install-owner.json'].Value=(Get-FileHash -LiteralPath (Join-Path $fixture.modern_path '.agentmemory-install-owner.json') -Algorithm SHA256).Hash
                }
                'foreign-install-root' {
                    $snap=Get-Content -LiteralPath (Join-Path $fixture.modern_path 'config/install-manifest.json') -Raw|ConvertFrom-Json;$snap.install_root='C:\foreign-install'
                    Write-Utf8NoBom (Join-Path $fixture.modern_path 'config/install-manifest.json') ($snap|ConvertTo-Json -Depth 20)
                    $record.files.PSObject.Properties['config/install-manifest.json'].Value=(Get-FileHash -LiteralPath (Join-Path $fixture.modern_path 'config/install-manifest.json') -Algorithm SHA256).Hash
                }
                'tamper' { Write-Utf8NoBom (Join-Path $fixture.modern_path 'data/memory.txt') 'changed synthetic' }
                'missing' { [IO.File]::Delete((Join-Path $fixture.modern_path 'data/memory.txt')) }
                'extra' { Write-Utf8NoBom (Join-Path $fixture.modern_path 'data/extra.txt') 'extra synthetic' }
                'path-escape' { $record.files|Add-Member -NotePropertyName '../escape.txt' -NotePropertyValue ('0'*64) }
            }
            Write-ModernRecord $fixture $record
            if($variant -eq 'float-version') { $recordPath=Join-Path $fixture.modern_path 'recovery-set.json';$json=[IO.File]::ReadAllText($recordPath);Write-Utf8NoBom $recordPath ([regex]::Replace($json,'("schema_version"\s*:\s*)1(?=\s*[,}])','${1}1.0')) }
            $result=Complete-AgentMemoryAutomaticRetention -InstallRoot $fixture.root -CurrentManifest $fixture.manifest
            Check ($result.status -ceq 'incomplete' -and $result.unresolved.Count -gt 0 -and $result.attempted.Count -eq 0) ('Invalid recovery accepted '+$variant)
            Check (Test-Path -LiteralPath $fixture.source_path) 'Source evidence missing'
        }
    }
    Case 'one unknown backup prevents recycling an independently valid modern candidate' {
        $fixture=New-ModernBackupFixture
        $unknown=Join-Path $fixture.root 'backups/zz-unknown';[void][IO.Directory]::CreateDirectory($unknown)
        Write-Utf8NoBom (Join-Path $unknown 'recovery-set.json') '{}'
        $result=Complete-AgentMemoryAutomaticRetention -InstallRoot $fixture.root -CurrentManifest $fixture.manifest
        Check ($result.status -ceq 'incomplete' -and $result.unresolved.Count -gt 0 -and $result.attempted.Count -eq 0) 'Unresolved global barrier allowed partial recycling'
        Check ((Test-Path -LiteralPath $fixture.modern_path) -and (Test-Path -LiteralPath $unknown) -and (Test-Path -LiteralPath $fixture.source_path)) 'Protected candidate or evidence changed'
    }
    foreach($consumerKind in @('process','task','configuration')) {
        Case ('modern directory active '+$consumerKind+' consumer remains protected') {
            $fixture=New-ModernBackupFixture;$script:activeModernPath=$fixture.modern_path
            $cim=(Get-Item Function:Get-CimInstance).ScriptBlock;$tasks=(Get-Item Function:Get-ScheduledTask).ScriptBlock
            try {
                switch($consumerKind) {
                    'process' { function Get-CimInstance { [pscustomobject]@{CommandLine=('synthetic --snapshot '+$script:activeModernPath)} } }
                    'task' { function Get-ScheduledTask { [pscustomobject]@{Actions=@([pscustomobject]@{Execute='synthetic.exe';Arguments=('--snapshot '+$script:activeModernPath);WorkingDirectory='D:\synthetic'})} } }
                    'configuration' { Write-Utf8NoBom (Join-Path $fixture.root 'config/active-consumer.json') ([pscustomobject]@{required=$fixture.modern_path}|ConvertTo-Json) }
                }
                $result=Complete-AgentMemoryAutomaticRetention -InstallRoot $fixture.root -CurrentManifest $fixture.manifest
                Check ($result.status -ceq 'incomplete' -and $result.attempted.Count -eq 0 -and @($result.unresolved|Where-Object reason -like 'Active process*').Count -gt 0) ('Active '+$consumerKind+' consumer ignored')
            } finally { Set-Item Function:Get-CimInstance $cim;Set-Item Function:Get-ScheduledTask $tasks }
        }
    }
    Case 'modern directory reparse child is rejected without following or recycling it' {
        $fixture=New-ModernBackupFixture;$link=Join-Path $fixture.modern_path 'config/linked'
        try {
            [void](New-Item -ItemType Junction -Path $link -Target (Join-Path $fixture.root 'home'))
            $result=Complete-AgentMemoryAutomaticRetention -InstallRoot $fixture.root -CurrentManifest $fixture.manifest
            Check ($result.status -ceq 'incomplete' -and $result.attempted.Count -eq 0) 'Reparse recovery accepted'
        } finally { if(Test-Path -LiteralPath $link){[IO.Directory]::Delete($link)} }
    }
    foreach($variant in @('unregistered','missing-descriptor','descriptor-tamper','source-tamper','foreign-nonce','foreign-install','foreign-preservation-path','path-escape','duplicate-registration','duplicate-files','missing-file','extra-file','recovery-set','missing-root','future-schema','string-schema','foreign-live-install')) {
        Case ('source preservation rejects '+$variant+' and preserves all owned sets') {
            $fixture=New-SourcePreservationFixture
            switch($variant) {
                'unregistered' { $fixture.manifest.upgrade_retention.PSObject.Properties.Remove('source_preservations') }
                'missing-descriptor' { [IO.File]::Delete((Join-Path $fixture.source_path 'source-preservation.json')) }
                'descriptor-tamper' { Write-Utf8NoBom (Join-Path $fixture.source_path 'source-preservation.json') '{}' }
                'source-tamper' { Write-Utf8NoBom (Join-Path $fixture.source_path 'native-source.jsonl') 'changed synthetic source' }
                'foreign-live-install' { $fixture.manifest.install_root=Join-Path $root 'foreign-live-install' }
                'future-schema' { $fixture.descriptor.schema_version=2;Refresh-SourceDescriptor $fixture }
                'string-schema' { $fixture.descriptor.schema_version='1';Refresh-SourceDescriptor $fixture }
                'foreign-nonce' { $fixture.descriptor.install_nonce='foreign';Refresh-SourceDescriptor $fixture }
                'foreign-install' { $fixture.descriptor.install_root=Join-Path $root 'foreign-install';Refresh-SourceDescriptor $fixture }
                'foreign-preservation-path' { $fixture.descriptor.preservation_root=Join-Path $fixture.root 'backups/other';Refresh-SourceDescriptor $fixture }
                'path-escape' { $fixture.registration.path=Join-Path $fixture.root 'outside-backups' }
                'duplicate-registration' { $fixture.manifest.upgrade_retention.source_preservations=@($fixture.registration,$fixture.registration) }
                'duplicate-files' { $fixture.descriptor.files=@($fixture.descriptor.files[0],$fixture.descriptor.files[0]);Refresh-SourceDescriptor $fixture }
                'missing-file' { [IO.File]::Delete((Join-Path $fixture.source_path 'native-source.jsonl')) }
                'extra-file' { Write-Utf8NoBom (Join-Path $fixture.source_path 'unexpected.jsonl') 'synthetic unregistered' }
                'recovery-set' { Write-Utf8NoBom (Join-Path $fixture.source_path 'recovery-set.json') '{}' }
                'missing-root' { $fixture.registration.path=Join-Path $fixture.root 'backups/absent-source' }
            }
            Write-Utf8NoBom $fixture.manifest_path ($fixture.manifest|ConvertTo-Json -Depth 12)
            $result=Complete-AgentMemoryAutomaticRetention -InstallRoot $fixture.root -CurrentManifest $fixture.manifest
            Check ($result.status -ceq 'incomplete' -and $result.attempted.Count -eq 0) ('Invalid preservation accepted: '+$variant)
            Check (Test-Path -LiteralPath $fixture.failed) 'Failure recovery evidence lost'
            Check (Test-Path -LiteralPath $fixture.manifest.upgrade_retention.recovery_archive) 'Matching cold archive lost'
            Check ([IO.File]::ReadAllText((Join-Path $fixture.root 'data/memory.txt')) -ceq 'synthetic memory preserved') 'Canonical synthetic data changed'
        }
    }
    Case 'registered source preservation rejects reparse paths before source access' {
        $fixture=New-SourcePreservationFixture
        $link=Join-Path $fixture.root 'backups/source-link'
        try {
            [void](New-Item -ItemType Junction -Path $link -Target $fixture.source_path)
            $fixture.registration.path=$link
            Write-Utf8NoBom $fixture.manifest_path ($fixture.manifest|ConvertTo-Json -Depth 12)
            $result=Complete-AgentMemoryAutomaticRetention -InstallRoot $fixture.root -CurrentManifest $fixture.manifest
            Check ($result.status -ceq 'incomplete' -and $result.attempted.Count -eq 0) 'Source junction accepted'
        } finally { if(Test-Path -LiteralPath $link){[IO.Directory]::Delete($link)} }
        Check (Test-Path -LiteralPath (Join-Path $fixture.source_path 'native-source.jsonl')) 'Junction target changed'
    }
    Case 'retained process handle captures an actual nonzero synthetic child exit' {
        $exe=(Get-Process -Id $PID).Path
        $child=Start-Process -FilePath $exe -ArgumentList @('-NoProfile','-NonInteractive','-Command','exit 7') -WindowStyle Hidden -RedirectStandardOutput (Join-Path $root 'child.stdout.log') -RedirectStandardError (Join-Path $root 'child.stderr.log') -PassThru
        $receipt=[ordered]@{pid=$child.Id;parent_pid=$PID;created_at_utc=$child.StartTime.ToUniversalTime().ToString('o');command=@($exe,'-NoProfile','-NonInteractive','-Command','exit 7')}
        try {
            $null=$child.Handle
            $child.WaitForExit()
            $code=$child.ExitCode
            $receipt.exit_code=$code
            Check ($null -ne $code -and $code -is [int] -and $code -eq 7) 'Child exit was missing or changed'
        } finally {$childReceipts.Add($receipt);$child.Dispose()}
    }

    function New-CutoverSyntheticFixture([string]$Name,[switch]$MissingWatch,[switch]$FailWatch,[switch]$MissingWatchState) {
        $fixture=Join-Path $root $Name
        foreach($relative in @('data','scripts')) { [void][IO.Directory]::CreateDirectory((Join-Path $fixture $relative)) }
        $runtime=[ordered]@{run_id='synthetic-owned-stop';status='active';terminal_reason='';daemon=@{pid=101;creation_date='2026-10-01T00:00:00Z'}}
        [IO.File]::WriteAllText((Join-Path $fixture 'data\runtime-state.json'),($runtime|ConvertTo-Json -Depth 4),[Text.UTF8Encoding]::new($false))
        if(-not $MissingWatchState) { [IO.File]::WriteAllText((Join-Path $fixture 'data\watchdog-state.json'),'{"status":"inactive"}',[Text.UTF8Encoding]::new($false)) }
        if(-not $MissingWatch) {
            $watch=if($FailWatch){'param([string]$Root,[int]$TimeoutSeconds) throw "synthetic watchdog refusal"'}else{'param([string]$Root,[int]$TimeoutSeconds)'}
            [IO.File]::WriteAllText((Join-Path $fixture 'scripts\agentmemory-watch-stop.ps1'),$watch,[Text.UTF8Encoding]::new($false))
        }
        $daemon='param([string]$Root,[int]$TimeoutSeconds) $path=Join-Path $Root "data\runtime-state.json";$state=Get-Content -Raw -LiteralPath $path|ConvertFrom-Json;$state.status="inactive";$state.terminal_reason="authenticated_external_stop";[IO.File]::WriteAllText($path,($state|ConvertTo-Json),[Text.UTF8Encoding]::new($false));[IO.File]::WriteAllText((Join-Path $Root "daemon-called"),"synthetic")'
        [IO.File]::WriteAllText((Join-Path $fixture 'scripts\agentmemory-stop.ps1'),$daemon,[Text.UTF8Encoding]::new($false))
        return $fixture
    }
    $cutoverRegistrations=@([pscustomobject]@{Name='watchdog-task-registration.json'},[pscustomobject]@{Name='task-registration.json'})

    Case 'owned cutover propagates watchdog stop failure without a force fallback' {
        $script:cutoverForceCalls=0
        function Import-Module {param($Name,$ErrorAction) Check ($Name -eq 'ScheduledTasks') 'Unexpected mock module request'}
        function Stop-ScheduledTask {param($InputObject,$ErrorAction) $script:cutoverForceCalls++;throw 'Unexpected forced task stop'}
        function Test-AgentMemoryRecordedRunExited {param($RuntimeState,$Probe) return $true}

        $fixture=New-CutoverSyntheticFixture 'cutover-watch-failed' -FailWatch
        function Get-OwnedTaskForCutover {param($Root,$Registration) throw 'Task wait should not follow watchdog refusal'}
        Reject { Stop-OwnedRuntimeForCutover -Root $fixture -Registrations $cutoverRegistrations } 'synthetic watchdog refusal'
        Check ($script:cutoverForceCalls -eq 0 -and -not(Test-Path -LiteralPath (Join-Path $fixture 'daemon-called'))) 'Watchdog failure advanced cutover'
    }
    Case 'owned cutover waits for both tasks ready after the authenticated stop' {
        $script:cutoverForceCalls=0
        function Import-Module {param($Name,$ErrorAction) Check ($Name -eq 'ScheduledTasks') 'Unexpected mock module request'}
        function Stop-ScheduledTask {param($InputObject,$ErrorAction) $script:cutoverForceCalls++;throw 'Unexpected forced task stop'}
        function Test-AgentMemoryRecordedRunExited {param($RuntimeState,$Probe) return $true}

        $fixture=New-CutoverSyntheticFixture 'cutover-ready'
        $script:cutoverTaskChecks=0
        function Get-OwnedTaskForCutover {param($Root,$Registration) $script:cutoverTaskChecks++;return [pscustomobject]@{State='Ready'}}
        $proofLease=@{root=$fixture;handle=$null}
        try {Stop-OwnedRuntimeForCutover -Root $fixture -Registrations $cutoverRegistrations -WatchdogLease $proofLease;Check ($proofLease.stopped_run.run_id -ceq 'synthetic-owned-stop' -and $proofLease.stopped_run.exited -eq $true -and $proofLease.stopped_run.status -ceq 'inactive' -and $proofLease.stopped_run.terminal_reason -ceq 'authenticated_external_stop') 'Confirmed stop identity not published'} finally {if($proofLease.handle){$proofLease.handle.Dispose()}}
        Check ($script:cutoverForceCalls -eq 0 -and $script:cutoverTaskChecks -eq 4) 'Cutover did not observe normal task completion'
        foreach($field in @('run_id','status','terminal_reason')) {
            foreach($kind in @('number','boolean','array')) {
                $typed=New-CutoverSyntheticFixture ('typed-stop-'+$field+'-'+$kind)
                $scriptPath=Join-Path $typed 'scripts/agentmemory-stop.ps1'
                $literal=switch($kind){'number'{'1'};'boolean'{'$true'};'array'{"@('synthetic-owned-stop')"}}
                $scriptText=[IO.File]::ReadAllText($scriptPath)+"`n"+'$path=Join-Path $Root "data/runtime-state.json";$state=Get-Content -Raw -LiteralPath $path|ConvertFrom-Json;$state.'+$field+'='+$literal+';[IO.File]::WriteAllText($path,($state|ConvertTo-Json),[Text.UTF8Encoding]::new($false))'
                Write-Utf8NoBom $scriptPath $scriptText
                if($field -eq 'run_id') {
                    $path=Join-Path $typed 'data/runtime-state.json';$before=Get-Content -Raw -LiteralPath $path|ConvertFrom-Json
                    $before.run_id=switch($kind){'number'{'1'};'boolean'{'True'};'array'{'synthetic-owned-stop'}}
                    Write-Utf8NoBom $path ($before|ConvertTo-Json -Depth 4)
                }
                $proofLease=@{root=$typed;handle=$null}
                try {Reject {Stop-OwnedRuntimeForCutover -Root $typed -Registrations $cutoverRegistrations -WatchdogLease $proofLease} 'clean-stop metadata.*incorrectly typed';Check (-not $proofLease.ContainsKey('stopped_run')) 'Malformed terminal state published a proof'}
                finally {if($proofLease.handle){$proofLease.handle.Dispose()}}
            }
        }
        Check (Test-Path -LiteralPath (Join-Path $fixture 'daemon-called')) 'Authenticated daemon stop was omitted'
    }
    Case 'owned cutover propagates task ownership refusal before stopping the daemon' {
        $script:cutoverForceCalls=0
        function Import-Module {param($Name,$ErrorAction) Check ($Name -eq 'ScheduledTasks') 'Unexpected mock module request'}
        function Stop-ScheduledTask {param($InputObject,$ErrorAction) $script:cutoverForceCalls++;throw 'Unexpected forced task stop'}
        function Test-AgentMemoryRecordedRunExited {param($RuntimeState,$Probe) return $true}

        $fixture=New-CutoverSyntheticFixture 'cutover-foreign-task'
        function Get-OwnedTaskForCutover {param($Root,$Registration) throw 'synthetic task ownership refused'}
        Reject { Stop-OwnedRuntimeForCutover -Root $fixture -Registrations $cutoverRegistrations } 'synthetic task ownership refused'
        Check ($script:cutoverForceCalls -eq 0 -and -not(Test-Path -LiteralPath (Join-Path $fixture 'daemon-called'))) 'Foreign task advanced cutover'
    }
    Case 'owned cutover preserves a task still running after the normal stop deadline' {
        $script:cutoverForceCalls=0
        function Import-Module {param($Name,$ErrorAction) Check ($Name -eq 'ScheduledTasks') 'Unexpected mock module request'}
        function Stop-ScheduledTask {param($InputObject,$ErrorAction) $script:cutoverForceCalls++;throw 'Unexpected forced task stop'}
        function Test-AgentMemoryRecordedRunExited {param($RuntimeState,$Probe) return $true}

        $fixture=New-CutoverSyntheticFixture 'cutover-running'
        function Get-OwnedTaskForCutover {param($Root,$Registration) return [pscustomobject]@{State='Running'}}
        Reject { Stop-OwnedRuntimeForCutover -Root $fixture -Registrations $cutoverRegistrations } 'did not finish normally'
        Check ($script:cutoverForceCalls -eq 0 -and -not(Test-Path -LiteralPath (Join-Path $fixture 'daemon-called'))) 'Running task was forced or daemon stop advanced'
    }
    Case 'owned idle watchdog without a state file does not prevent normal daemon stop' {
        $script:cutoverForceCalls=0
        function Import-Module {param($Name,$ErrorAction) Check ($Name -eq 'ScheduledTasks') 'Unexpected mock module request'}
        function Stop-ScheduledTask {param($InputObject,$ErrorAction) $script:cutoverForceCalls++;throw 'Unexpected forced task stop'}
        function Test-AgentMemoryRecordedRunExited {param($RuntimeState,$Probe) return $true}
        $fixture=New-CutoverSyntheticFixture 'cutover-idle-watch' -MissingWatchState -FailWatch
        function Get-OwnedTaskForCutover {param($Root,$Registration) return [pscustomobject]@{State='Ready'}}
        Stop-OwnedRuntimeForCutover -Root $fixture -Registrations $cutoverRegistrations
        Check ($script:cutoverForceCalls -eq 0 -and (Test-Path -LiteralPath (Join-Path $fixture 'daemon-called'))) 'Idle watchdog blocked normal daemon stop'
        Check (-not (Test-Path -LiteralPath (Join-Path $fixture 'data/watchdog-state.json'))) 'Idle check fabricated watchdog state'
        $probe=[IO.File]::Open((Join-Path $fixture 'data/watchdog.lock'),'Open','ReadWrite','None');$probe.Dispose()
    }
    Case 'missing watchdog state cannot bypass foreign task ownership' {
        $script:cutoverForceCalls=0
        function Import-Module {param($Name,$ErrorAction) Check ($Name -eq 'ScheduledTasks') 'Unexpected mock module request'}
        function Stop-ScheduledTask {param($InputObject,$ErrorAction) $script:cutoverForceCalls++;throw 'Unexpected forced task stop'}
        function Test-AgentMemoryRecordedRunExited {param($RuntimeState,$Probe) return $true}
        $fixture=New-CutoverSyntheticFixture 'cutover-idle-foreign' -MissingWatchState
        function Get-OwnedTaskForCutover {param($Root,$Registration) throw 'synthetic task ownership refused'}
        Reject { Stop-OwnedRuntimeForCutover -Root $fixture -Registrations $cutoverRegistrations } 'synthetic task ownership refused'
        Check (-not (Test-Path -LiteralPath (Join-Path $fixture 'daemon-called')) -and -not (Test-Path -LiteralPath (Join-Path $fixture 'data/watchdog.lock')) -and $script:cutoverForceCalls -eq 0) 'Foreign idle task changed state'
    }
    Case 'missing watchdog state with a running task preserves the daemon' {
        $script:cutoverForceCalls=0
        function Import-Module {param($Name,$ErrorAction) Check ($Name -eq 'ScheduledTasks') 'Unexpected mock module request'}
        function Stop-ScheduledTask {param($InputObject,$ErrorAction) $script:cutoverForceCalls++;throw 'Unexpected forced task stop'}
        function Test-AgentMemoryRecordedRunExited {param($RuntimeState,$Probe) return $true}
        $fixture=New-CutoverSyntheticFixture 'cutover-idle-running' -MissingWatchState
        function Get-OwnedTaskForCutover {param($Root,$Registration) return [pscustomobject]@{State='Running'}}
        Reject { Stop-OwnedRuntimeForCutover -Root $fixture -Registrations $cutoverRegistrations } 'watchdog task is not Ready'
        Check (-not (Test-Path -LiteralPath (Join-Path $fixture 'daemon-called')) -and $script:cutoverForceCalls -eq 0) 'Running watchdog advanced daemon stop'
    }
    Case 'missing watchdog state with an occupied watcher lock preserves the daemon' {
        $script:cutoverForceCalls=0
        function Import-Module {param($Name,$ErrorAction) Check ($Name -eq 'ScheduledTasks') 'Unexpected mock module request'}
        function Stop-ScheduledTask {param($InputObject,$ErrorAction) $script:cutoverForceCalls++;throw 'Unexpected forced task stop'}
        function Test-AgentMemoryRecordedRunExited {param($RuntimeState,$Probe) return $true}
        $fixture=New-CutoverSyntheticFixture 'cutover-idle-busy' -MissingWatchState
        function Get-OwnedTaskForCutover {param($Root,$Registration) return [pscustomobject]@{State='Ready'}}
        $held=[IO.File]::Open((Join-Path $fixture 'data/watchdog.lock'),'OpenOrCreate','ReadWrite','None')
        try { Reject { Stop-OwnedRuntimeForCutover -Root $fixture -Registrations $cutoverRegistrations } 'watchdog lock is unavailable' } finally { $held.Dispose() }
        Check (-not (Test-Path -LiteralPath (Join-Path $fixture 'daemon-called')) -and $script:cutoverForceCalls -eq 0) 'Held watcher lock advanced daemon stop'
    }
    Case 'watchdog state appearing during idle ownership recheck preserves the daemon and releases the lock' {
        $script:cutoverForceCalls=0
        function Import-Module {param($Name,$ErrorAction) Check ($Name -eq 'ScheduledTasks') 'Unexpected mock module request'}
        function Stop-ScheduledTask {param($InputObject,$ErrorAction) $script:cutoverForceCalls++;throw 'Unexpected forced task stop'}
        function Test-AgentMemoryRecordedRunExited {param($RuntimeState,$Probe) return $true}
        $fixture=New-CutoverSyntheticFixture 'cutover-idle-state-race' -MissingWatchState
        $script:idleChecks=0
        function Get-OwnedTaskForCutover {
            param($Root,$Registration)
            $script:idleChecks++
            if($script:idleChecks -eq 2) { [IO.File]::WriteAllText((Join-Path $Root 'data/watchdog-state.json'),'synthetic concurrent writer',[Text.UTF8Encoding]::new($false)) }
            return [pscustomobject]@{State='Ready'}
        }
        Reject { Stop-OwnedRuntimeForCutover -Root $fixture -Registrations $cutoverRegistrations } 'changed during the idle check'
        Check (-not (Test-Path -LiteralPath (Join-Path $fixture 'daemon-called')) -and $script:cutoverForceCalls -eq 0) 'Changed watchdog state advanced daemon stop'
        Check ([IO.File]::ReadAllText((Join-Path $fixture 'data/watchdog-state.json')) -ceq 'synthetic concurrent writer') 'Concurrent state was changed'
        $probe=[IO.File]::Open((Join-Path $fixture 'data/watchdog.lock'),'Open','ReadWrite','None');$probe.Dispose()
    }

    function Test-SyntheticLogonCanStartDaemon([string]$Root) {
        $held=$null
        try {
            try {$held=[IO.File]::Open((Join-Path $Root 'data/watchdog.lock'),'OpenOrCreate','ReadWrite','None')} catch {return $false}
            [IO.File]::WriteAllText((Join-Path $Root 'logon-daemon-start'),'synthetic only')
            return $true
        } finally {if($held){$held.Dispose()}}
    }
    $cutoverTry=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.TryStatementAst] -and $n.Body.Statements.Count -gt 4 -and $n.Body.Statements[0] -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Body.Statements[0].Left.Extent.Text -ceq '$cutoverLock'},$true))
    Check ($cutoverTry.Count -eq 1 -and $cutoverTry[0].Finally) 'Outer cutover finally is ambiguous'
    $actualCutoverFinally=[scriptblock]::Create($cutoverTry[0].Finally.Extent.Text.TrimStart('{').TrimEnd('}'))
    foreach($mode in @('idle','active','restore','start-failure')) {
        Case ('watchdog cutover lease protects backup replacement and task handoff '+$mode) {
            function Import-Module {param($Name,$ErrorAction) Check ($Name -eq 'ScheduledTasks') 'Unexpected mock module request'}
            function Test-AgentMemoryRecordedRunExited {param($RuntimeState,$Probe) return $true}
            function Get-OwnedTaskForCutover {param($Root,$Registration) return [pscustomobject]@{State='Ready';Name=$Registration.Name;Root=$Root}}
            $fixture=New-CutoverSyntheticFixture ('cutover-handoff-'+$mode) -MissingWatchState
            if($mode -eq 'active') {
                [IO.File]::WriteAllText((Join-Path $fixture 'data/watchdog-state.json'),'{"status":"active"}')
                [IO.File]::WriteAllText((Join-Path $fixture 'scripts/agentmemory-watch-stop.ps1'),'param([string]$Root,[int]$TimeoutSeconds) [IO.File]::WriteAllText((Join-Path $Root "data/watchdog-state.json"),''{"status":"inactive"}'');[IO.File]::WriteAllText((Join-Path $Root "watch-stop-called"),"synthetic")')
            }
            $cutoverWatchdogLease=@{root=$fixture;handle=$null};$cutoverLock=$null
            $script:handoffMode=$mode;$script:starts=0
            function Start-ScheduledTask {
                param($InputObject,$ErrorAction)
                Check ($null -eq $cutoverWatchdogLease.handle) 'Candidate start retained watcher lock'
                Check (Test-Path -LiteralPath (Join-Path $InputObject.Root 'replacement-complete')) 'Task start preceded replacement'
                Check (Test-SyntheticLogonCanStartDaemon $InputObject.Root) 'New candidate watcher cannot acquire released lock'
                $script:starts++
                if($script:handoffMode -eq 'start-failure'){throw 'synthetic candidate start failure'}
            }
            try {
                Stop-OwnedRuntimeForCutover -Root $fixture -Registrations $cutoverRegistrations -WatchdogLease $cutoverWatchdogLease
                Check ($null -ne $cutoverWatchdogLease.handle) 'Stop did not hand off watcher lock'
                Check (-not (Test-SyntheticLogonCanStartDaemon $fixture)) 'Logon restarted old daemon immediately after stop'
                $handoffManifest=[pscustomobject]@{install_nonce='synthetic-handoff';release_revision='r280';data_contract_version=5;package_relative_path='runtime/r280/agentmemory'}
                Put ('cutover-handoff-'+$mode+'/config/install-manifest.json') ($handoffManifest|ConvertTo-Json)
                Put ('cutover-handoff-'+$mode+'/config/secret.dpapi') 'synthetic-not-real-authentication'
                Put ('cutover-handoff-'+$mode+'/.agentmemory-install-owner.json') '{"install_nonce":"synthetic-handoff"}'
                Put ('cutover-handoff-'+$mode+'/data/synthetic-state.txt') 'synthetic-handoff-state'
                $handoffBackup=Join-Path $root ('cold-handoff-'+$mode);[void][IO.Directory]::CreateDirectory($handoffBackup)
                New-AgentMemoryColdRecovery -InstallRoot $fixture -BackupRoot $handoffBackup -PreviousManifest $handoffManifest -IncludeData
                [void](Read-AgentMemoryColdRecoveryDirectory -Path $handoffBackup -Nonce 'synthetic-handoff')
                Check ([IO.File]::ReadAllText((Join-Path $handoffBackup 'data/synthetic-state.txt')) -ceq 'synthetic-handoff-state') 'Handoff cold copy lost data'
                Check ([IO.File]::ReadAllText((Join-Path $handoffBackup 'data/runtime-state.json')) -ceq [IO.File]::ReadAllText((Join-Path $fixture 'data/runtime-state.json'))) 'Handoff cold copy lost stopped run evidence'
                Check (-not (Test-Path -LiteralPath (Join-Path $handoffBackup 'data/watchdog.lock'))) 'Handoff copied live watcher mutex'
                [IO.File]::WriteAllText((Join-Path $fixture 'replacement-complete'),$(if($mode -eq 'restore'){'restored predecessor'}else{'new candidate'}))
                Check (-not (Test-SyntheticLogonCanStartDaemon $fixture)) 'Logon entered during cold backup or code replacement'
                if($mode -eq 'restore') {
                    # Real failure-path stop reuses the same lease; no self-deadlock or claim reset.
                    Stop-OwnedRuntimeForCutover -Root $fixture -Registrations $cutoverRegistrations -WatchdogLease $cutoverWatchdogLease
                    Check (-not (Test-SyntheticLogonCanStartDaemon $fixture)) 'Rollback lost the held watcher lock'
                }
                if($mode -eq 'start-failure') {
                    Reject {Start-OwnedTasks -Root $fixture -Registrations $cutoverRegistrations -WatchdogLease $cutoverWatchdogLease} 'synthetic candidate start failure'
                    Stop-OwnedRuntimeForCutover -Root $fixture -Registrations $cutoverRegistrations -WatchdogLease $cutoverWatchdogLease
                } else {
                    Start-OwnedTasks -Root $fixture -Registrations $cutoverRegistrations -WatchdogLease $cutoverWatchdogLease
                    Check ($script:starts -eq 2 -and $null -eq $cutoverWatchdogLease.handle) 'Candidate/restored task handoff did not complete'
                }
                if($mode -eq 'active'){Check (Test-Path -LiteralPath (Join-Path $fixture 'watch-stop-called')) 'Existing authenticated watchdog stop was skipped'}
            } finally { . $actualCutoverFinally }
            Check ($null -eq $cutoverWatchdogLease.handle -and (Test-SyntheticLogonCanStartDaemon $fixture)) 'Outer finally leaked watcher lock'
        }
    }
    Case 'cold backup failure preserves partial evidence and outer finally releases retained watcher mutex' {
        function Import-Module {param($Name,$ErrorAction) Check ($Name -eq 'ScheduledTasks') 'Unexpected mock module request'}
        function Test-AgentMemoryRecordedRunExited {param($RuntimeState,$Probe) return $true}
        function Get-OwnedTaskForCutover {param($Root,$Registration) return [pscustomobject]@{State='Ready'}}
        $fixture=New-CutoverSyntheticFixture 'cold-handoff-failed' -MissingWatchState
        Put 'cold-handoff-failed/data/synthetic-state.txt' 'synthetic preserved state'
        $failureManifest=[pscustomobject]@{install_nonce='synthetic-failed-copy';release_revision='r280';data_contract_version=5;package_relative_path='runtime/r280/agentmemory'}
        Put 'cold-handoff-failed/config/install-manifest.json' ($failureManifest|ConvertTo-Json)
        Put 'cold-handoff-failed/config/secret.dpapi' 'synthetic-not-real-authentication'
        Put 'cold-handoff-failed/.agentmemory-install-owner.json' '{"install_nonce":"synthetic-failed-copy"}'
        $partialFiles=@('scripts/agentmemory-stop.ps1','config/install-manifest.json','config/secret.dpapi','.agentmemory-install-owner.json')
        $partialHashes=@{};foreach($relative in $partialFiles){$partialHashes[$relative]=(Get-FileHash -LiteralPath (Join-Path $fixture $relative)).Hash}
        $handoffBackup=Join-Path $root 'cold-handoff-failed-copy';[void][IO.Directory]::CreateDirectory($handoffBackup)
        $cutoverWatchdogLease=@{root=$fixture;handle=$null};$cutoverLock=$null;$dataLock=$null
        try {
            Stop-OwnedRuntimeForCutover -Root $fixture -Registrations $cutoverRegistrations -WatchdogLease $cutoverWatchdogLease
            $controlBackup=Join-Path $root 'cold-handoff-failed-valid-control';[void][IO.Directory]::CreateDirectory($controlBackup)
            New-AgentMemoryColdRecovery -InstallRoot $fixture -BackupRoot $controlBackup -PreviousManifest $failureManifest -IncludeData
            [void](Read-AgentMemoryColdRecoveryDirectory -Path $controlBackup -Nonce 'synthetic-failed-copy')
            $blockedPath=Join-Path $fixture 'data/synthetic-state.txt'
            $dataLock=[IO.File]::Open($blockedPath,'Open','ReadWrite','None')
            $readFailure=$null;$probe=$null
            try {$probe=[IO.File]::OpenRead($blockedPath)} catch {$readFailure=$_} finally {if($probe){$probe.Dispose()}}
            $sharingViolation=$false;$exception=if($readFailure){$readFailure.Exception}else{$null}
            while($null -ne $exception) {if($exception -is [IO.IOException] -and ($exception.HResult -band 0xffff) -eq 32){$sharingViolation=$true};$exception=$exception.InnerException}
            Check $sharingViolation 'Synthetic locked data did not produce Windows sharing violation32'
            $copyFailure=$null
            try {New-AgentMemoryColdRecovery -InstallRoot $fixture -BackupRoot $handoffBackup -PreviousManifest $failureManifest -IncludeData} catch {$copyFailure=$_}
            Check ($null -ne $copyFailure) 'Locked data file unexpectedly copied'
            # WindowsPS Get-FileHash replaces IOException with WriteErrorException; bind its stable error ID and exact target.
            Check ($copyFailure.FullyQualifiedErrorId.Split(',')[0] -ceq 'FileReadError' -and
                [StringComparer]::OrdinalIgnoreCase.Equals([IO.Path]::GetFullPath([string]$copyFailure.TargetObject),[IO.Path]::GetFullPath($blockedPath)) -and
                $copyFailure.Exception.Message.Contains($blockedPath)) 'Cold copy failed for a reason other than reading the exact locked data file'
            foreach($relative in $partialFiles) {
                Check ((Test-Path -LiteralPath (Join-Path $handoffBackup $relative) -PathType Leaf) -and (Get-FileHash -LiteralPath (Join-Path $handoffBackup $relative)).Hash -ceq $partialHashes[$relative]) 'Previously copied partial evidence changed or disappeared'
            }
            Check (-not (Test-SyntheticLogonCanStartDaemon $fixture)) 'Failed backup released watcher before outer finally'
            Check ((Test-Path -LiteralPath $handoffBackup) -and -not (Test-Path -LiteralPath (Join-Path $handoffBackup 'recovery-set.json'))) 'Failed backup was removed or marked complete'
        } finally {if($dataLock){$dataLock.Dispose()};. $actualCutoverFinally}
        Check ((Test-SyntheticLogonCanStartDaemon $fixture) -and $null -eq $cutoverWatchdogLease.handle) 'Failed cold backup leaked watcher mutex'
        Check ([IO.File]::ReadAllText((Join-Path $fixture 'data/synthetic-state.txt')) -ceq 'synthetic preserved state') 'Failed cold copy changed source data'
    }

    foreach($variant in @('valid','typed-time','old-run','pre-copy-daemon','reused-pid','wrong-candidate','wrong-executable','missing-worker','split-valid','split-no-state','split-wrong-http')) {
        Case ('candidate readiness binds current manifest and actual post-copy process identities '+$variant) {
            $fixture=Join-Path $root ('candidate-readiness-'+$variant)
            $expected=[pscustomobject]@{install_nonce='synthetic-owner';release_revision='r283';release_manifest_sha256=('a'*64);package_relative_path='runtime/r283/agentmemory';node_path='C:\synthetic\node.exe'}
            if ($variant -like 'split-*') {
                $expected | Add-Member -NotePropertyName source_hashes -NotePropertyValue ([pscustomobject]@{'bin\agentmemory-native-worker.exe'=('c'*64)})
            }
            $installedNow=$expected|ConvertTo-Json|ConvertFrom-Json
            $epoch=[DateTime]::Parse('2026-11-05T00:00:00Z').ToUniversalTime()
            $state=[pscustomobject]@{root=$fixture;run_id='synthetic-new-run';status='active'}
            $processes=@{};$i=100
            $roles=@('daemon','engine','worker')
            if ($variant -like 'split-*') { $roles+=@('state_worker','http_worker') }
            foreach($role in $roles) {
                $i++;$path=switch($role){'daemon'{Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'} 'engine'{Join-Path $fixture 'bin/iii.exe'} 'worker'{$expected.node_path} 'state_worker'{Join-Path $fixture 'bin/iii-state.exe'} 'http_worker'{Join-Path $fixture 'bin/iii-http.exe'}}
                $record=[pscustomobject]@{pid=$i;creation_date=$epoch.AddSeconds(1).ToString('o');executable_path=$path}
                if($role -eq 'daemon'){$record|Add-Member -NotePropertyName script_path -NotePropertyValue (Join-Path $fixture 'scripts/agentmemory-daemon.ps1')}
                $state|Add-Member -NotePropertyName $role -NotePropertyValue $record
                $processes[$role]=[pscustomobject]@{pid=$i;creation_date=$record.creation_date;executable_path=$path;has_exited=$false}
            }
            switch($variant) {
                'typed-time' {$state.daemon.creation_date=[DateTimeOffset]::Parse($state.daemon.creation_date)}
                'old-run' {$state.run_id='synthetic-previous-run'}
                'pre-copy-daemon' {$state.daemon.creation_date=$epoch.AddSeconds(-1).ToString('o');$processes.daemon.creation_date=$state.daemon.creation_date}
                'reused-pid' {$processes.engine.creation_date=$epoch.AddSeconds(2).ToString('o')}
                'wrong-candidate' {$installedNow.release_revision='r280';$installedNow.release_manifest_sha256=('b'*64)}
                'wrong-executable' {$processes.worker.executable_path='C:\synthetic\foreign-node.exe'}
                'missing-worker' {$processes.Remove('worker')}
                'split-no-state' {$processes.Remove('state_worker')}
                'split-wrong-http' {$processes.http_worker.executable_path=$processes.engine.executable_path}
            }
            $accepted=Test-OwnedCutoverCandidateRun -Root $fixture -State $state -PreviousRunId 'synthetic-previous-run' -StartedAfterUtc $epoch -ExpectedManifest $expected -InstalledManifest $installedNow -Processes $processes
            Check ($accepted -eq ($variant -in @('valid','typed-time','split-valid'))) 'Wrong candidate/process readiness acceptance'
        }
    }

    foreach($dateMode in @('iso-string','typed-date')) {
        Case ('actual readiness polling preserves UTC fractional ticks '+$dateMode) {
            $fixture=Join-Path $root ('polling-'+$dateMode)
            $expected=[pscustomobject]@{install_nonce='synthetic-owner';release_revision='r283';release_manifest_sha256=('a'*64);package_relative_path='runtime/r283/agentmemory';node_path='C:\synthetic\node.exe'}
            $epoch=[DateTime]::Parse('2026-11-05T00:00:00.1234567Z').ToUniversalTime();$created=$epoch.AddTicks(1000)
            $state=[pscustomobject]@{root=$fixture;run_id='synthetic-new';status='active'}
            $script:pollProcesses=@{};$i=100
            foreach($role in @('daemon','engine','worker')) {
                $i++;$path=switch($role){'daemon'{Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'} 'engine'{Join-Path $fixture 'bin/iii.exe'} 'worker'{$expected.node_path}}
                $record=[pscustomobject]@{pid=$i;creation_date=$created.ToString('o');executable_path=$path}
                if($role -eq 'daemon'){$record|Add-Member -NotePropertyName script_path -NotePropertyValue (Join-Path $fixture 'scripts/agentmemory-daemon.ps1')}
                $state|Add-Member -NotePropertyName $role -NotePropertyValue $record
                $process=[pscustomobject]@{Id=$i;HasExited=$false;StartTime=$created;Path=$path}
                $process|Add-Member -MemberType ScriptMethod -Name Dispose -Value {}
                $script:pollProcesses[$i]=$process
            }
            Put ('polling-'+$dateMode+'/data/runtime-state.json') ($state|ConvertTo-Json -Depth 6)
            Put ('polling-'+$dateMode+'/config/install-manifest.json') ($expected|ConvertTo-Json)
            $script:pollSleeps=0
            function Start-Sleep {param($Milliseconds) $script:pollSleeps++;if($script:pollSleeps -gt 1){throw 'Readiness polling did not accept the valid first snapshot'}}
            function Get-Process {param([int]$Id,$ErrorAction) return $script:pollProcesses[$Id]}
            function ConvertFrom-Json {
                param([Parameter(ValueFromPipeline=$true)][string]$InputObject)
                process {
                    $value=Microsoft.PowerShell.Utility\ConvertFrom-Json -InputObject $InputObject
                    if($dateMode -eq 'typed-date' -and $null -ne $value.PSObject.Properties['daemon'] -and $value.daemon.creation_date -isnot [DateTime] -and $value.daemon.creation_date -isnot [DateTimeOffset]) {$value.daemon.creation_date=[DateTime]::Parse([string]$value.daemon.creation_date).ToUniversalTime()}
                    return $value
                }
            }
            Wait-OwnedCutoverReadiness -Root $fixture -RuntimeStatePath (Join-Path $fixture 'data/runtime-state.json') -PreviousRunId 'synthetic-previous' -StartedAfterUtc $epoch -ExpectedManifest $expected
            Check ($script:pollSleeps -eq 1) 'Readiness unexpectedly waited for another run'
        }
    }

    Case 'owned cutover refuses a missing watchdog stop entrypoint' {
        $script:cutoverForceCalls=0
        function Import-Module {param($Name,$ErrorAction) Check ($Name -eq 'ScheduledTasks') 'Unexpected mock module request'}
        function Stop-ScheduledTask {param($InputObject,$ErrorAction) $script:cutoverForceCalls++;throw 'Unexpected forced task stop'}
        function Test-AgentMemoryRecordedRunExited {param($RuntimeState,$Probe) return $true}

        $fixture=New-CutoverSyntheticFixture 'cutover-missing-watch' -MissingWatch
        function Get-OwnedTaskForCutover {param($Root,$Registration) throw 'Task wait should not follow missing entrypoint'}
        Reject { Stop-OwnedRuntimeForCutover -Root $fixture -Registrations $cutoverRegistrations } 'watchdog stop entrypoint is missing'
        Check ($script:cutoverForceCalls -eq 0 -and -not(Test-Path -LiteralPath (Join-Path $fixture 'daemon-called'))) 'Missing entrypoint advanced cutover'
    }

} finally {
    foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name,$saved[$name],'Process') }
    $resolved = (Get-Item -LiteralPath $root).FullName
    Check ([IO.Path]::GetDirectoryName($resolved) -eq [IO.Path]::GetFullPath($ScratchRoot).TrimEnd('\')) 'Cleanup scope changed'
    Assert-AgentMemoryRetentionPath $root
    Remove-Item -LiteralPath $root -Recurse -Force
    Check (-not (Test-Path -LiteralPath $root)) 'Synthetic fixture remains'
    $record = [ordered]@{started=$started;completed=[DateTime]::UtcNow.ToString('o');pid=$PID;executable=(Get-Process -Id $PID).Path;command=[Environment]::CommandLine;cases=@($cases.ToArray());child_processes=@($childReceipts.ToArray());fixture_removed=$true;scope='Product functions only, no service activation, original tests, model or actual authentication';live_gates='0'}
    [IO.File]::WriteAllText((Join-Path $ScratchRoot 'install-contracts-result.json'),($record | ConvertTo-Json -Depth 6),[Text.UTF8Encoding]::new($false))
}
Write-Output ('PASS cases=' + $cases.Count)
