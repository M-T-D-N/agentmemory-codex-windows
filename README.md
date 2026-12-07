# AgentMemory for Codex on Windows

[한국어](READMEs/README.ko-KR.md) · [日本語](READMEs/README.ja-JP.md) · [Installation and update](INSTALL_FOR_AGENTS.md)

The latest published Windows preview is **preview.19 / r269**, built for AgentMemory 0.9.30. To install it, use the launcher, ZIP, descriptor and checksums from the same Release. The tagged instructions apply to those artifacts. [Download preview.19](https://github.com/M-T-D-N/agentmemory-codex-windows/releases/tag/v0.1.0-preview.19) · [Pinned installation guide](https://github.com/M-T-D-N/agentmemory-codex-windows/blob/v0.1.0-preview.19/packaging/windows-codex/npm/README.md)

**Candidate: preview.21 / r304** (`0.1.0-preview.21`). It targets upstream AgentMemory 0.9.34 and data contract 5. The direct update target is the privately managed preview.20 / r293 installation on AgentMemory 0.9.30. The preview.21 Release will identify the payload source, CI run and downloadable asset hashes once published. [preview.21 Release after publication](https://github.com/M-T-D-N/agentmemory-codex-windows/releases/tag/v0.1.0-preview.21) · [Upstream source](https://github.com/rohitg00/agentmemory/tree/edc8b497cbe5ff33bb6d411af77f0ee90d243751) · [Changes](CHANGELOG.md)

If an existing installation reports HTTP 503 with `shutdown_failed`, preserve the current store and shutdown logs before attempting recovery. [Windows recovery guide](packaging/windows-codex/README.md#recovering-a-session-with-a-pending-metadata-update)

The capture reader can resume a supported Desktop fork after its generated context message and can continue past a proven duplicate progress display at the next turn. It preserves the cursor when the source is ambiguous. A local Qwen graph response that cannot be parsed has a separate diagnostic. [Details and validation scope](CHANGELOG.md)

## Install without building

For the published preview, follow the pinned guide above. The following table describes how the 0.9.34 installer selects an entry point once a matching candidate and its manifest are available.

| Starting point | Route and data handling |
|---|---|
| Empty target | Supply a new installation root and the project registry. A normal execution prepares, activates and verifies the service. `-Fresh` prepares only, followed by `-ActivatePrepared` when separate activation is wanted. |
| Managed Windows install, including r293 | Preview the ordinary update against its **existing installation root**. The installer checks the installed identity, predecessor, data contract and hashes before changing the owned runtime. The same installation owns its canonical data, credentials and tasks. A direct r293 → 0.9.34 operating update still needs exact-candidate evidence. |
| Original upstream native or Compose installation | Identify the released package, original home, runtime and file-backed data separately from the empty managed destination. Supported versions start at 0.9.29 and end at the candidate’s compatibility version (0.9.34 here). Stop the source writers and establish their identity before copying. The installer verifies the original configuration and the `state_store.db` **directory**. Redis, Docker, or ambiguous ownership require a separate migration procedure. |
| Standalone MCP or npm package only | A package directory or a lone `standalone.json` does not establish a complete worker-backed store. Keep the original files. A standalone session without the worker cannot produce a full portable backup. |

Windows 11 x64, Windows PowerShell 5.1 and Node.js 24+ are the reference environment. With the default fresh configuration, REST, stream, viewer and Windows MCP use loopback ports **3111–3114** and the engine uses **49134**. The installer validates the selected ports, existing identity and paths. The current user owns the Daemon and Watchdog tasks and the local DPAPI credential. Local Qwen is optional and used only for graph extraction. Codex Desktop and the Codex CLI use the same managed hooks and loopback MCP registration. [Installer arguments and recovery limits](INSTALL_FOR_AGENTS.md) · [Operating guide](packaging/windows-codex/README.md)

## What 0.9.34 changes

The portable backend adds a stateless MCP endpoint at `POST /agentmemory/mcp` and includes `memory_lesson_recall` among its nine core tools. The managed Codex connection uses its own authenticated loopback `/mcp` endpoint. The source defines 58 MCP tools, 6 resources, 3 prompts and 17 skills. The HTTP trigger inventory contains 153 REST endpoints counted by method and path. The nine HTTP routes for MCP are listed separately in the [API reference](plugin/skills/agentmemory-rest-api/REFERENCE.md). Four managed Windows hooks connect sessions, user prompts and final responses to the original observations. Project and agent scope still govern access. Keyword, stored-graph and optional vector retrieval have independent readiness. A returned observation can be opened through its source reference.

The Windows adapter collects ordinary text chats. It reports Codex `exec` runs and `realtime_voice` chats separately and skips their recall and capture. Existing records keep their original project. Sessions with an unknown source remain pending.

With the local capture queue enabled, the bundled hook clients and the Pi, OMP and DSH connectors save a privacy-filtered event before its first send. If the client stops before the response arrives, the next client can replay the same event ID. The running worker retries pending local events even if no more hooks arrive. It can release a queued copy when the managed file store confirms the observation or confirms that native capture owns that event. The store issues a handoff receipt when the original event and the current registration identify the same capture source. Older queued events without that source identity stay in the queue and count toward its size limit. Use `/agentmemory-status` to check a full queue or a rejected event.

Upstream now shards newly built graph retrieval indexes across 64 state scopes. A previously built single-scope index keeps that layout until an explicit migration; older versions cannot read the new layout. An index is derived data. A successful query or one newly extracted graph sample demonstrates neither full graph coverage nor the integrity of a complete backup. A large graph reindex is a separate maintenance operation after cutover. [Upstream migration notes](docs/reliability/graph-index-migration.md)

## Validation scope and known limitations

The 0.9.34 Windows installer, native Codex and operating Qwen still need receipts bound to the final source and payload. Fresh install, managed update, normal restart and the fixed pre-start failure case are separate results. After engine startup or a data-contract transition the updater can withhold automatic rollback and preserve data for inspection. Earlier partial runs, skips and failures keep their original revision and status. [r269 public qualification](docs/PREVIEW_19.md) · [r288–r292 checkpoints and failures](docs/PREVIEW_20.md) · [Earlier release history](CHANGELOG.md)

For the upgrade under development, builders need the pinned iii 0.25.1 engine, downstream-patched Windows State 0.22.22, HTTP 0.22.8 and matching native source material. The release builder verifies each input. Users of preview.19 should use its own published prebuilt package. [Build procedure and verification](INSTALL_FOR_AGENTS.md#2-verify-the-source-checkout)

## Support, privacy and licensing

For an installation or search issue, report the runtime revision, phase, exit status and redacted diagnostic. Keep original conversations, stores, private workspaces, logs containing user content and credentials out of support submissions. Code for the downstream adapter is developed with Codex. Historical owner testing and automated checks are specific to their recorded inputs. [Support](SUPPORT.md) · [Security reports](SECURITY.md) · [Upstream attribution](NOTICE) · [Apache License](LICENSE)

## Published preview.19 reference

The following details describe the published 0.9.30-based Windows preview. For the 0.9.34 source, use the version-specific changes and qualification status above.

AgentMemory preserves useful context across Codex tasks while keeping the
official AgentMemory memory, lesson, graph, audit, and provenance stores as the
only canonical stores.

- Captures normal main-agent user prompts and final assistant responses through
  four managed Codex hooks: `SessionStart`, `UserPromptSubmit`, `Stop`, and
  `SessionEnd`.
- Excludes ambient UI, title/fork traffic, known internal host prompts, and
  subagent traffic from durable capture.
- Keeps writes, deletion, curation, and provenance exact-project scoped.
- Supports audited, target-scoped live graph provenance correction with dry-run
  previews. Manual graph writes with multiple source groups must map every node
  and edge through zero-based `sourceIndexes`, or explicitly opt into shared
  provenance with `sharedSources: true`.
- Supports audited recovery of proven empty observations through the existing
  REST forget endpoint, with exact IDs, version checks and preserved graph cursors.
- Supports bounded, source-labelled federated recall across projects without
  allowing wildcard writes.
- Can use a credential-free, loopback-only local Qwen worker for typed graph
  extraction. Every other AgentMemory LLM feature receives the noop provider;
  external fallbacks remain disabled.
- Uses an authenticated loopback MCP endpoint for Codex and retains a packaged
  stdio launcher only as a compatibility path.

For audits, MCP `memory_recall`, `memory_smart_search`, and `memory_timeline`
accept `trackAccess: false` to avoid access-count reinforcement. The default
remains true; visibility, project boundaries, and recovery guards still apply.
Graph query shards are rebuildable indexes in the same iii StateModule as the
canonical graph. Missing or dirty indexes use a bounded snapshot with a warning;
only an explicit snapshot rebuild refreshes them.


## How search, filtering, and indexes work

Normal recall searches stored observations and reusable lessons. Keyword retrieval
uses BM25 with Korean inflection and literal identifier handling. Where available,
vector and stored-graph candidates join the same ranked result set. A graph search
reads existing nodes, edges, and source references; it does not ask local Qwen to
answer the query. Qwen is used separately for background graph extraction in the
supported Windows profile.

Search candidates are checked against their canonical observation and session.
Project, speaker, archive, and ambient-source eligibility apply before selecting
the returned result count. Literal code and quoted source text are preserved;
ambient-looking text inside those regions is not automatically discarded. Use
`memory_smart_search` for compact candidates, then `expandIds` to inspect the
original observations and their provenance. Use an exact registered project ID;
`*` is an intentional federated read, not permission for cross-project writes.

The keyword snapshot and graph-query shards are rebuildable derived indexes.
Compacting the keyword representation does not delete conversations, change
observation IDs, or remove their canonical source text. Preview.13 reduced the
measured keyword snapshot text size by 63.6% with preserved posting order and
scores. Graph output is also derived: verify consequential conclusions against
source observations rather than treating an extracted relationship as a fact.

Preview.14 fixes multi-seed graph retrieval: when several matched entities or
source chunks reach the same observation, the strongest candidate wins together
with its context and provenance. A weak path discovered first can no longer hide
a later direct match. Expansion continues excluding the input observations, and
existing project and source-visibility checks remain in place.


A preview.13 investigation reproduced an intermittent roughly six-second caller
response. Native MCP completion took about 1.4 seconds; roughly 4.5 seconds followed
that completion before the calling script resumed. The precise post-completion
cause and any influence from concurrent conversations remain unknown. Qwen
inference is not part of that search path. The graph-ranking fix is a separate
confirmed defect and is not presented as a fix for this intermittent delay.

AdGuard/redirect-driver interoperability remains unqualified. Validation on one
Windows/Codex host is not certification of every host configuration or every
upstream-compatible operation. The binaries remain unsigned; SHA-256 checks
verify artifact integrity, not publisher signing. See the installation guide for
preparation, activation, update, data preservation, and rollback boundaries.


## When the graph updates

1. The managed hooks store eligible conversation turns as observations. A new
   committed observation wakes the existing graph backlog scheduler; rejected or
   duplicate observations do not. A wake failure leaves the observation intact.
2. The current Codex model selects reusable decisions and verified fixes through
   official memory, lesson, and graph curation tools with source provenance.
   Storing a final answer alone does not mark it as a verified decision.
3. If the optional local Qwen graph provider is configured and available, the
   scheduler enriches the graph in bounded batches. Runtime readiness must be
   stable for 15 seconds; an observation wake reuses an already stable runtime
   without restarting that wait. Drains run up to four batches, with a 30-second
   cooldown before continuing full drains. A 15-minute probe covers
   missed wakes and restarts. Foreground Qwen work can defer extraction without
   advancing the cursor.

The Windows adapter now requests conditional Qwen startup automatically when
the configured provider is unavailable and the existing backlog selector finds
processable observations. It uses the workspace's existing LocalAI launcher;
manual holds, GPU/RAM admission and shared-consumer protection stay with that
launcher. Failed admission is retried on the 15-minute recovery cycle. Only an
instance started by this worker is released after five minutes of empty backlog.
No LocalAI installation or universal memory threshold is bundled. Hosts without
that integration continue using an already running provider. Provider-free
manual curation and deterministic structural extraction remain available.

See the [operating guide](packaging/windows-codex/README.md) for readiness
coordination, cursor recovery, and provider limits.
