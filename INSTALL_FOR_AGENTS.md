# Installing AgentMemory for Codex on Windows

**Candidate preview.21 / r305** (`0.1.0-preview.21`) targets upstream AgentMemory 0.9.34 and data contract 5. Its designated predecessor is the privately managed preview.20 / r293 on AgentMemory 0.9.30. Until preview.21 is published, the downloadable Windows build is preview.19 / r269. Use the assets and guide for the version you install. The planned preview.21 distribution includes a PREVIEW-SCOPE.json file describing its verification coverage. [preview.21 Release after publication](https://github.com/M-T-D-N/agentmemory-codex-windows/releases/tag/v0.1.0-preview.21) · [Published Release](https://github.com/M-T-D-N/agentmemory-codex-windows/releases/tag/v0.1.0-preview.19) · [Install the published build](https://github.com/M-T-D-N/agentmemory-codex-windows/blob/v0.1.0-preview.19/packaging/windows-codex/npm/README.md) · [Upstream 0.9.34](https://github.com/rohitg00/agentmemory/tree/edc8b497cbe5ff33bb6d411af77f0ee90d243751)

For an existing installation reporting HTTP 503 and `shutdown_failed`, preserve the active store and the logs for that run. Confirm the shutdown failure stage and the state of pending writes before attempting a managed update. [Windows recovery guide](packaging/windows-codex/README.md#recovering-a-session-with-a-pending-metadata-update)

## 1. Choose the installation and its owner

Use Windows 11 x64, Windows PowerShell 5.1 and Node.js 24+ under the account that owns the installation. Node 24.22.2 is the reference executable used during development. Use the verified local Node path for the installer. The source builder also uses pnpm 11.25.0 and Python 3 for the HTTP tests. Installed users do not need the Rust build toolchain.

| Input you have | Entry point |
|---|---|
| Empty directory | A new managed install uses an empty, independently owned installation root with a workspace and project registry. The default execute path prepares, activates and verifies. `-Fresh` stages only; activate later with `-ActivatePrepared`. |
| Existing managed preview.20 / r293 | Select the existing `-InstallRoot` for the ordinary **direct managed update** to preview.21 / r305. Reuse its account, registry and instance identity. Inspect both data contracts and the installer plan. The final candidate requires an exact-payload receipt for this path. |
| Original file-backed upstream installation | Select an empty destination and pass `-UpstreamPackageRoot` and `-UpstreamDataDir`. Supply `-UpstreamHome` and `-UpstreamRuntimeDir` when the original home or runtime metadata lives elsewhere. The installer reads the released package metadata, selected engine configuration and physical file-backed store. It accepts upstream 0.9.29 through the candidate’s compatibility version. |
| Standalone MCP state only | Preserve any `standalone.json`. A standalone client or npm package alone cannot identify a complete worker store; the portable backup operation requires the worker. |

Original-upstream adoption verifies the original `state_store.db` **directory**, source quiescence and the absence of overlapping paths or reparse entries. For a Compose source, the installer resolves its project, namespace, worker configuration, authentication and spool location. It copies eligible canonical state and associated source files into the new managed store while keeping the original installation separate. A live or ambiguously owned source, unsupported storage, Redis, Docker or a source newer than the candidate cannot enter this route. Preserve the source if checks fail. [Adoption implementation](packaging/windows-codex/Adopt-WindowsCodex.ps1)

Default fresh loopback listeners are REST 3111, stream 3112, viewer 3113, Windows MCP 3114 and iii engine 49134. For a different fresh REST choice, check the selected port and offsets +1, +2, +3 and +46023. An adopted installation's verified configuration can supply existing ports. Current-user Daemon and Watchdog tasks own the service lifecycle. The Watchdog runs at sign-in. Protected credentials use Windows CurrentUser DPAPI. Keep the same owner and preserve existing originals, registry, secrets and canonical data. The registry identifies projects; a wildcard read does not authorize a wildcard write.

## 2. Verify the source checkout

Start from the candidate's identified source checkout. Record `git rev-parse HEAD` and `git status --short`. A packaged distribution needs the clean source commit specified by its manifest. Published preview.19 used payload source `7e66cd75` and tag `0d9ec592`. The upstream 0.9.34 tag identifies upstream code, not this downstream build.

Run the independent checks from the repository root using a project-owned synthetic directory. Each command must succeed before accepting its result. If working offline, use a populated project cache and `pnpm install --offline --frozen-lockfile`. Substitute an actual absolute synthetic directory for `$TestRoot`.

```powershell
$env:AGENTMEMORY_INTEGRATION = '0'
$env:AGENTMEMORY_CURATE = '0'
$env:AGENTMEMORY_SYNTHETIC_TEST_ROOT = $TestRoot
New-Item -ItemType Directory -Force -Path $TestRoot | Out-Null
pnpm install --frozen-lockfile
if ($LASTEXITCODE) { throw 'Dependency preparation failed' }
pnpm run skills:check
if ($LASTEXITCODE) { throw 'Skill content differs' }
pnpm run typecheck
if ($LASTEXITCODE) { throw 'Typecheck failed' }
pnpm run build
if ($LASTEXITCODE) { throw 'Build failed' }
pnpm test
if ($LASTEXITCODE) { throw 'Source tests failed' }
$suites = Get-Content -Raw packaging/windows-codex/test-suites.json | ConvertFrom-Json
$adapter = @($suites.adapter)
$packaging = @($suites.packaging)
node --test @adapter
if ($LASTEXITCODE) { throw 'Adapter checks failed' }
node --test @packaging
if ($LASTEXITCODE) { throw 'Packaging checks failed' }
```

## 3. Build the candidate

The expected native inputs are iii engine **0.25.1** (official x64 MSVC executable), State **0.22.22** (downstream Windows durability patch), HTTP **0.22.8** (official x64 MSVC executable), and the corresponding **III-WINDOWS-SOURCES.zip**. State's release tag is 0.22.22 but its pinned Cargo package reports 0.22.21. The source patch, Cargo lock and required PE hash identify the expected build. The stock State PE has a different hash. The manifest records the license for each component. [Pinned inputs](packaging/windows-codex/config/third-party-inputs.json)

Set the variables below to verified input paths, a new output directory, the build's project-owned scratch directory, and the candidate's allocated revision `r305`. Use a new output location to preserve any existing candidate. Public version, runtime revision, source commit and payload hashes identify different things. The normal release builder runs its checks. Cache-only builders may add `-Offline` if the frozen dependencies are already present.

```powershell
$build = @{
    OutputDirectory = $NewOutputDirectory
    ScratchDirectory = $BuildScratch
    ReleaseRevision = "r305"
    NodePath = $NodeExecutable
    IiiEnginePath = $EngineExecutable
    IiiStatePath = $PatchedStateExecutable
    IiiHttpPath = $HttpExecutable
    IiiSourceMaterial = $CorrespondingSourcesZip
}
& ./packaging/windows-codex/Build-WindowsCodex.ps1 @build
```

Read the emitted release root and `release-manifest.json`. Verify its source, downstream version, AgentMemory compatibility, revision and file digests against the actual candidate. A build or dry-run alone does not qualify it for release.

## 4. Preview installation or update

Bind the values to the actual candidate output and owned installation. The installer reports a plan when `-Execute` is omitted. For upstream adoption add the original source arguments described above. For a managed update use the existing installation without `-Fresh` or upstream adoption arguments.

```powershell
$install = @{
    ReleaseRoot = $CandidateReleaseRoot
    InstallRoot = $OwnedInstallRoot
    WorkspaceRoot = $WorkspaceRoot
    ProjectRegistry = $ProjectRegistryFile
    NodePath = $NodeExecutable
}
& (Join-Path $CandidateReleaseRoot 'Install-WindowsCodex.ps1') @install
```

Inspect the returned plan, including the resolved target and data action where applicable. On a managed update, compare the reported current and target versions with the installed and candidate manifests. If ownership, hashes, ports or contracts do not agree, preserve the source and the failure. Use the same verified invocation with `-Execute` for an authorized installation or cutover. Connect Codex only after the authenticated health check succeeds.

## 5. Verify preservation and recovery

For the full profile, bind the separate Windows fresh, managed update, normal restart and fixed pre-start I/O failure results to the exact source and manifest. Compare canonical observation IDs, content, project and origin after restart. Check stored memories, archived and deleted states, and a queued event delivered exactly once. Run a large graph reindex separately from the update. Native/v2 capture, retrieval and deduplication require their own evidence. For an operating Qwen result, trace one newly submitted input from the normal Codex path to a new observation, an actual search hit, a newly generated graph sample and that sample's source. A synthetic fixture result or historical receipt does not prove those steps on a new build.

On a managed update the installer can restore owned predecessor files after a confirmed stop and eligible pre-start failure. If a stop is unconfirmed, the candidate may have started, or the data contract changed, automatic rollback can be withheld. Preserve source files, canonical data and the recorded failure phase; a package backup alone does not reconstruct later user writes. A worker-backed portable export and a verified cold filesystem copy have different coverage. [Operating and recovery guide](packaging/windows-codex/README.md) · [Earlier verified scope and remaining limits](docs/PREVIEW_20.md)

## 6. Understand the tool surface

The 9 core tools cover save, recall, consolidate, smart search, sessions, diagnose, lesson save, lesson recall, and reflect.

The source defines 58 MCP tools. The managed Codex profile uses its authenticated loopback `/mcp` and four managed hooks. Upstream's stateless backend `POST /agentmemory/mcp` is a separate route. Managed project and agent boundaries still apply. The optional local Qwen provider enriches graphs. A source capture can complete while extraction remains pending.

Report failures with the source and candidate hashes, phase, exit status and a redacted error. Keep conversation text, credentials, databases, exports and personal paths out of public issues. [Support](SUPPORT.md) · [Security](SECURITY.md)
