# AgentMemory for Codex on Windows installer

This is the Windows x64 launcher for AgentMemory. It verifies its matching ZIP and invokes the included PowerShell installer. The launcher package has no npm install or postinstall lifecycle script. Its own `release.json` records the downstream version, exact download URL, ZIP size and SHA-256, manifest SHA-256 and source commit.

**Candidate preview.21 / r300** (`0.1.0-preview.21`) targets AgentMemory 0.9.34. Its planned Release will list the launcher, ZIP, descriptor, checksums and qualification results after publication. Download the files matching this TGZ's `release.json`. The preceding public build is preview.19 / r269 for AgentMemory 0.9.30. [preview.21 Release after publication](https://github.com/M-T-D-N/agentmemory-codex-windows/releases/tag/v0.1.0-preview.21) · [Published preview.19](https://github.com/M-T-D-N/agentmemory-codex-windows/releases/tag/v0.1.0-preview.19) · [Tagged preview.19 installer instructions](https://github.com/M-T-D-N/agentmemory-codex-windows/blob/v0.1.0-preview.19/packaging/windows-codex/npm/README.md)

## Prerequisites

Use Windows 11 x64, Node.js 24+ and Windows PowerShell 5.1 under the account that will run Codex. Allow space for the ZIP, its extracted contents, the managed runtime and any applicable backups. A fresh installation creates current-user Daemon and Watchdog tasks, a CurrentUser DPAPI-protected backend credential and managed hooks. The account needs permission for the chosen installation and managed requirements paths. The package does not install Node.js, a Qwen model or an external LLM service.

## Preview new installation or managed update

Obtain the matching TGZ and ZIP from the selected Windows Release, compare their SHA-256 hashes with its `SHA256SUMS.txt`, and inspect the Release's validation limits. Assign the actual absolute file paths to `$LauncherTgz` and `$WindowsZip`. Set `$InstallRoot`, `$WorkspaceRoot` and `$ProjectRegistryFile` to the intended installation, workspace and an existing registry in it. This command uses the local TGZ and ZIP and previews the operation:

```powershell
npm exec --offline --yes --package="$LauncherTgz" -- agentmemory-codex-windows --archive "$WindowsZip" --install-root "$InstallRoot" --workspace-root "$WorkspaceRoot" --project-registry "$ProjectRegistryFile"
```

To use a published HTTPS TGZ URL with npm 12, substitute the exact launcher URL from its release for the local TGZ and use `--allow-remote=root` in place of `--offline`. Omitting `--archive` tells the launcher to fetch the ZIP from its fixed descriptor. The installer is dry-run by default. Add `--execute` to the same verified selection when ready to make the described changes.

| Starting state | Choose this path |
|---|---|
| Empty target | Use an empty or absent installation root. The default execution prepares, activates, starts and validates the new instance. To perform these phases separately, use `--fresh` (preparation only), `--activate-prepared` (tasks and managed hooks), then validate the service. |
| Existing managed installation, including private preview.20 / r293 | Select the original owned installation root for a normal update. Inspect the current and target identities. An update preserves canonical data and instance ownership. It must retain the owning user and the actual workspace, registry and DPAPI identity. |
| Original upstream file-backed store | Use a separate empty managed target. Add `--upstream-package-root`, `--upstream-data-dir` and the original `--upstream-home`; add `--upstream-runtime-dir` when it differs. The 0.9.34 source accepts 0.9.29 through 0.9.34 after checks of the original configuration, quiescent source, physical State directory and supported native or Compose layout. Published older versions retain their own limits. |
| Portable package or standalone MCP state only | A package directory or `standalone.json` alone does not identify a full file-backed installation. Keep the originals. A standalone client without the worker cannot produce a full portable backup. |

For a new install the default REST/stream/viewer/MCP ports are 3111–3114 and the default engine port is 49134, all on loopback. `--port` selects the fresh REST base. Adoption validates the source listener configuration. If an owner, writer, port, version, state path or manifest cannot be verified, preserve the original and identify the failing phase. Redis and Docker require a separate migration procedure. An updater can withhold automatic rollback after candidate startup or a data-contract transition; a code/config backup is not equivalent to a copy of canonical state.

## Check the service and connect Codex

First validate the installation under the owning account:

```powershell
& (Join-Path $InstallRoot 'scripts/agentmemory-mcp.ps1') -Root $InstallRoot -ValidateOnly
```

After successful validation, use the installed MCP URL and approve the local OAuth connection. For a fresh default port, these are the Codex commands:

```powershell
codex mcp add AgentMemoryCodex --url http://127.0.0.1:3114/mcp
codex mcp login AgentMemoryCodex
```

Inspect an existing registration before changing it. Reopen Codex when needed to load newly registered hooks. The supported managed profile uses loopback authentication; optional local Qwen provides graph extraction only. Recall or capture can succeed while a new graph sample is pending.

## Verification, support and notices

A packet of files with matching checksums establishes artifact integrity. For installation, update, restart, failure recovery, native Codex and Qwen results use the actual source, payload and scope in the selected Release. A diagnostic build or a sample cannot establish full recovery or complete graph extraction. Earlier public results and their limitations remain in the [preview.19 records](https://github.com/M-T-D-N/agentmemory-codex-windows/blob/v0.1.0-preview.19/docs/PREVIEW_19.md).

For help, report the version, failing phase and exit status with redacted diagnostics. Keep credentials, user data and conversation text local. The package includes `LICENSE`, `NOTICE`, `THIRD-PARTY-NOTICES.md` and `iii-LICENSE_ELv2`. The Windows ZIP includes the runtime's additional component notices and corresponding native source material.
