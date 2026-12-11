# Changelog

## Windows preview.21 / r306 — 2026-12-11

- The released downstream version is `0.1.0-preview.21` with runtime `r306`, data contract 5 and upstream `v0.9.34` at `edc8b497cbe5ff33bb6d411af77f0ee90d243751`. The payload tag points to `8de2ed9d`. Windows CI #127 verified that exact source using the workflow at `8beb4bf`. [Original CI #125](https://github.com/M-T-D-N/agentmemory-codex-windows/actions/runs/48723989879) remains in the history as a failed run. [preview.21 Release](https://github.com/M-T-D-N/agentmemory-codex-windows/releases/tag/v0.1.0-preview.21) · [Windows CI #127](https://github.com/M-T-D-N/agentmemory-codex-windows/actions/runs/48727063051)
- Source discovery reports the unsupported source category while keeping unrecognized sessions pending. When the current Codex segment is plain and its archived predecessor is Zstandard-compressed, the service can verify both open files and report their formats through an authenticated read-only inspection. The existing cursor stays in place.
- For an audited source move with a pending marker, an operator can preview and apply `metadataOnlyMode: "finalize-audited"` for the exact session. The action checks the saved source, cursor, snapshot and audit, then clears only the marker. Conflicting evidence keeps the session pending. [Operator procedure](packaging/windows-codex/README.md#recovering-a-session-with-a-pending-metadata-update)
- Managed hooks route through the canonical native session owner and project. If the session owner is ambiguous, the hook withholds recall. If native registration identifies a different project during the turn, the hook discards the results it retrieved for the earlier project.
- Desktop fork capture recognizes a verified pre-turn context message when Codex omits its MCP attribution field. The capture still checks the fork parent, message identity and template, then resumes at the next user turn. A malformed attribution field keeps the cursor at the original boundary.
- New semantic graph results and their audit entries share an extraction run ID. The operating verifier uses it to link a sampled observation to the specific local Qwen execution that processed it.
- Graph status now shows how many managed sessions currently have a graph error alongside failures in the most recent processing batch. An older collector that omits the current count shows an unverified status.
- When both plain JSONL segments of a Codex session move into the archive, capture can reconnect the existing cursor after it matches the original messages to their stored observations. It checks both open files again before saving the cursor. If the recheck finds different contents or the read budget runs out, the cursor stays in place.
- The verifier for a selected native chat event can receive its search text through standard input. It checks the text against the search-text SHA-256 recorded for that event, so a verification config can omit the text. Existing configs that include it must match.
- Graph extraction audits record why the XML parser rejected a response and the outcome of any repair. The diagnostic omits model output and observation text. If a response for several observations fails to parse, the local Qwen backlog retries one observation from its original input. It keeps the cursor in place until extraction succeeds. For a single source, local Qwen can regenerate a response with an invalid citation from that original. Parser errors returned through the compatibility route use fixed codes so that a model-generated entity name or citation stays out of the error response, audit and logs.
- The portable capture hook now gives a new event up to two seconds to obtain the local spool lock and retries its space check if a retained file moves during measurement. Synthetic hook tests reproduced and corrected both losses. Windows CI on the earlier r297 source observed 11 of 12 concurrent events and did not record which event transition caused the loss.
- Metadata-only source moves now retry final lock acquisition once after confirming the source and audit writes. Continued contention leaves the affected session pending review. Shutdown before the next storage operation preserves the intent and can finish normally. A failed write, flush or readback still blocks further writes.
- The r296 candidate passed the Windows fresh install, direct managed update, restart and fixed pre-start recovery scenarios. A subsequent operating run stopped accepting writes and reported a shutdown durability failure. Its first failing operation remains unconfirmed. The r298 isolated Windows run passed fresh install, direct r293 update and restart. The recovery slot returned to a ready r293, but the subsequent attempt to install r298 failed while copying the mapped engine executable (Windows error 1224). After the second rollback, 35 predecessor adapter files matched the saved lengths and SHA-256 values, and all eight candidate-only files were absent.
- The r299 installer copies the existing engine through a verified file handle during both update and pre-start rollback. It checks the source and installed bytes, permits a short retry for Windows error 1224, and preserves an engine whose identity or contents changed unexpectedly. The r299 package subsequently passed fresh installation, direct update from r293, normal restart and fixed pre-start failure recovery in isolated Windows installations. On r299, AgentMemory captured the sampled chat input, returned it in search and linked a local Qwen graph node to its source. Automatic recall used the wrong project. The r300 hook change passed 12 synthetic checks. The r300 package passed the four isolated Windows scenarios. The live r299-to-r300 update preserved the selected observations, archive states and encrypted authentication material. The r300 service answered after activation. The installer wrapper exited with code 0. Its child process ended without a recorded numeric exit code.
- The isolated r301 run passed fresh installation, a direct r293 update and a normal restart. After the injected failure, the installer restored r293. The next r301 update failed with Windows sharing violation `0x80070020` during adapter copying. After the second rollback, 35 predecessor files matched their recorded lengths and hashes, and all eight candidate-only paths were absent.
- During a managed update, the installer records the installed engine's file identity before stopping the service and checks it again after backup. It allows up to five seconds of cumulative waiting for Windows file locks. Time spent verifying file contents after a lock clears does not use that allowance. A replaced file or persistent lock stops the copy. Failure records identify the operation, its attempt count and direction, and whether writing had begun.
- The Windows adapter collects ordinary text chats. Discovery reports exec runs and real-time voice chats separately. Existing observations remain available under their original project. An unclassified session waits for identification while verified text sessions can continue graph processing.
- Native recall verification now reads the exact Windows file ID from an open file handle and recognizes a progress display paired with its matching model response. This prevents a rounded file ID or matching progress display from invalidating a genuine recall trace.
- r304 recognizes the Codex reasoning display immediately before its matching response when checking a recall trace. The two records must share an ID and occur after the user input and its recall hook. The check does not inspect reasoning text.
- The preceding r303 passed its four isolated Windows scenarios. Its operating sample was searchable and linked to the Qwen graph, but its formal recall verifier rejected the trace. Its separate native two-turn probe stopped during inspection. Those results belong to r303.
- r304 passed the four Windows installation scenarios and the two-turn native/v2 test. A managed update preserved the selected records. Both messages from a new ordinary chat turn were searchable and linked to their local Qwen graph nodes. The installed recall reader rejected a thread settings notification before the user input, so its operating verifier did not issue a confirmed receipt.
- r305 recognizes a settings snapshot for the same Codex thread before the pinned user input. The user, recall hook and first model response still have to match the same turn. Its four Windows scenarios passed. One native operating conversation was captured, recalled, found by search and linked to its Qwen graph. The distribution verifier held r305 because its global checks did not demonstrate a complete collection cycle.
- The r306 operating verifier observed complete natural discovery and capture cycles, with 9,411 discovery entries and 661 capture sessions and zero failures in those cycles. Isolated Windows tests covered fresh installation, direct r293 → r306 update, restart and pre-start failure recovery. The live cutover was r305 → r306. The scoped preview verifies selected retained observations and authentication, plus recall-hook output, search and Qwen source links for one completed Codex turn.
- Compressed Codex sessions can return from archive or retain an earlier project directory in their original header. Capture reconciles the stored location only after the indexed owner, recorded capture directory, complete source and existing observations agree.
- Native capture now recognizes progress notifications that Codex displays as final-answer items. The tool call and its display must match in the same turn. For an older version-1 checkpoint stalled at turn completion in a regular, uncompressed session file, the reader checks up to 64 MiB before the cursor for the matching call, display and turn boundary. Checkpoints under hold review and ambiguous cases stay pending.
- A supported Codex Desktop user fork can begin with a generated context message before the first user turn. The reader checks the template fingerprints, fork parent, wire position and native metadata before continuing. In a real user turn the same text is retained. Unrecognized records remain pending.
- At the next turn, a regular session with a version-1 checkpoint can resume after a duplicate progress display when the stored checkpoint and the original call and display all match. Diagnostics distinguish a message missing its turn, and distinguish an invalid local Qwen graph response from other extraction failures. After a graph parse failure the worker retries one observation at a time.
- For older Codex turns with no message phase, the Windows reader can match a display, its canonical response and the exact text named by the completion event. When a verified tool round separates two responses, it collects the selected final answer and keeps the earlier source reference for audit. Conflicting prior captures or incomplete evidence leave the cursor at the original boundary.
- Reopening a fork or continued session now computes its source fingerprint with the field order used when its checkpoint was first saved. A field-order change in persisted metadata no longer makes that checkpoint look like a different source. Changed source references and byte boundaries still require reconciliation.
- The earlier r295 build passed fresh installation, a direct r293 update, restart and the fixed pre-start failure recovery test. A later production turn produced a graph node linked to its source. The original selected request yielded no directly linked node. Its full operating test failed during discovery. The six fork cases and one long session stalled at a turn boundary were replayed read-only on the follow-up source. The final r306 release records its own commit and asset hashes.
- The Windows build uses iii 0.25.1, the downstream-patched State 0.22.22, HTTP 0.22.8 and the matching native source archive. Managed Windows MCP remains a separate authenticated loopback entry point alongside upstream's stateless HTTP endpoint. Lesson recall joins the compact core tool list.
- The installer has separate paths for fresh setup, an in-place update of an existing managed installation, and adoption of a stopped, verifiable file-backed upstream installation. Private preview.20 / r293 was the predecessor in the isolated direct-update test. The Release records the live r305 → r306 update and its selected native/Qwen sample. Its operating qualification is limited to the documented sample and preservation checks. Large-scale reindexing runs separately from cutover.
- The bundled hooks and Pi, OMP and DSH persist a filtered event before its first POST and reuse its event ID after a lost response. A replay that already identifies its store stays pending if the receiving store cannot confirm that identity. The managed file store confirms the project, session, event and content after flushing. A running worker retries its ordinary queue after a hook timeout even if no more hooks arrive. For events owned by native capture, a separate durable disposition records the handoff and permits the queued copy to be reclaimed. Older queued events without a recorded source identity continue to occupy queue space. Unconfirmed connector events survive the usual queue age limit. The queue still has a size limit.
- During a pre-start update failure, the installer can remove new adapter files whose identity and contents still match its own copy. If ownership has changed, the installer preserves the file and reports incomplete recovery. Windows status includes State and HTTP worker logs for the current run.
- [preview.21 / r306](https://github.com/M-T-D-N/agentmemory-codex-windows/releases/tag/v0.1.0-preview.21) is the current downloadable Windows technical preview. [preview.19 / r269](https://github.com/M-T-D-N/agentmemory-codex-windows/releases/tag/v0.1.0-preview.19) retains its own assets and historical verification records.

### Upstream release notes

The following section records the upstream changes. References to runtime defaults, supported clients and migrations there describe upstream. The managed Windows behavior, ports and data-preservation checks are documented above and in the installer guide. [Original upstream source](https://github.com/rohitg00/agentmemory/tree/edc8b497cbe5ff33bb6d411af77f0ee90d243751)

## [0.9.34] — 2026-11-28

### Upgrade notes

- `MAX_OBS_PER_SESSION` no longer refuses writes once a session reaches its cap. The lowest-value observations of that session are evicted to make room, so late observations in long sessions are kept (#1174 by @sbynode-ux).
- `POST /agentmemory/graph/import-graphify` reports `truncated`, `limits`, `droppedNodes` and `droppedEdges` when a graph is larger than `AGENTMEMORY_GRAPH_IMPORT_MAX_NODES` (default 5000) or `AGENTMEMORY_GRAPH_IMPORT_MAX_EDGES` (default 20000) (#1757).
- `AUTO_FORGET_INTERVAL_MS` values below 60000 or that are not numbers fall back to the hourly default instead of running the sweep every millisecond (#1744).
- The Hermes plugin manifest declares `provides_hooks: []` and `requires_hermes: ">=0.21.6"`, so `hermes plugins doctor` passes (#1759).
- With `AGENTMEMORY_ALLOW_AGENT_SDK=true`, a provider key such as `OPENAI_API_KEY` and no `AGENTMEMORY_LLM_PROVIDER`, agentmemory now runs zero-LLM instead of starting Claude Agent SDK sessions. Set `AGENTMEMORY_LLM_PROVIDER` to the provider whose key you want to use, or to `agent-sdk` to keep the fallback. Boot, `doctor`, `status` and the viewer name both choices. A key that `EMBEDDING_PROVIDER` reads does not count as a provider key here, so when that is the only key the fallback still starts Agent SDK sessions (#1762).
- The core tool set (`AGENTMEMORY_TOOLS=core`) lists 9 tools instead of 8: `memory_lesson_recall` joins `memory_lesson_save`, so a core-mode client can read the lessons it saves (#1837).
- New graph retrieval indexes are stored in 64 state scopes instead of one. Each scope holds about one 64th of the index, so the 1 GiB limit of a file-backed scope is reached far later; a very large index can still reach it. 0.9.33 and earlier cannot read the new layout, so a downgrade needs a rebuild. An index built by an earlier release keeps its single scope until you run `agentmemory graph-index migrate --allow-legacy-scan`; `/agentmemory/status` reports `graph-index-scope-limit` when that scope grows past 512 MiB. See `docs/reliability/graph-index-migration.md` (#1840).
- A stdio MCP bridge with its own `AGENT_ID` now sends it to the server. On a shared server, memories and actions saved through that bridge carry the bridge agent, and a bridge with `AGENTMEMORY_AGENT_SCOPE=isolated` filters recall, smart search and sessions by its own agent. Memories saved through such a bridge before this release have no bridge agent; pass `agentId: "*"` to read them. A server that runs isolated is unchanged (#1846).

### Added

- **Orca plugin.** `integrations/orca` adds an agentmemory panel to Orca: server status, search and the latest memories of the open project, sending a memory to an agent, opening the viewer, and optional capture of agent tool calls (#1774).
- **README diagrams.** Architecture, pipeline and stack diagrams that `npm run docs:sync` keeps in step with the source (#1800).
- The audit log supports more than one listener; `addAuditListener` returns its unsubscribe (#1788 by @zack-dev-cm, step 1 of #1741).
- `POST /agentmemory/metrics/reset` (optional `functionId`) clears the function counters and records a `metrics_reset` audit entry (#1794).
- `AGENTMEMORY_COMPRESS_TIMEOUT_MS` sets the time budget for one `mem::compress` run, 1000 to 600000, default 60000. Raise it for slow or local models (#1822).
- `/agentmemory/status` returns `index.vectorBackfillReason` when the vector backfill is paused, and the status page shows it (#1820).
- **MCP over Streamable HTTP.** `POST /agentmemory/mcp` is one JSON-RPC endpoint for clients that connect to an MCP server by URL. It serves the same tools, resources and prompts as the stdio bridge, answers each request with one JSON response instead of an event stream, answers notifications with an empty `202`, and keeps no session state. It accepts protocol revisions `2025-03-26` to `2025-11-25` and `2026-07-28` (#1842).
- `AGENTMEMORY_REFLECT_BUDGET_MS` sets the time budget of a scheduled reflect run, default 600000, at least 60000 (#1832 by @MatejZeman02).

### Fixed

- **Search and indexes:** superseded and wiped memories leave the search index (#1704 by @DimitriChrysafis). Flow-compressed and auto-paged memories are indexed, so they are searchable (#1709 by @DimitriChrysafis, #1811). Keyword index sessions that failed to load at boot are retried in the background (#1755). Graph queries keep their bounded matches when the byte budget runs out instead of returning nothing (#1767 by @zack-dev-cm). Compact smart-search uses the indexed `memoryType` instead of reading each memory (#1761 by @reevesc88). Scoped recall skips session reads it does not need (#1723 by @reevesc88). Lesson recall applies its filters before the candidate limit (#1721 by @Mike-Animal-Counseling). `mem::insight-list` keeps only the requested top results while paging (#1783 by @zack-dev-cm).
- **Memory safety:** the governance delete, evict, auto-forget and retention delete paths hold the `mem:remember` lock (#1746). The auto-forget contradiction pass only compares memories in the same project and agent scope, and image references are released only after the memory delete succeeds (#1744). Snapshots fail when a state read fails instead of saving a partial snapshot (#1768 by @DimitriChrysafis). `mem::relate` and the auto-forget supersede step run under the `mem:remember` lock, so related ids and superseded flags are not lost when two writers touch the same memory (#1824 by @orshih6).
- **Capture:** the spool drain keeps files it could not read instead of deleting them (#1748). Empty observations skip compression (#1771 by @DimitriChrysafis). OpenCode sends a stable event ID, so replayed capture events are stored once (#1751 by @gezerui888). Durable capture replays do a point read before listing the session (#1773 by @zack-dev-cm). A `404` from the HTTP worker during a stop or restart no longer deletes the live observation and the spool: only agentmemory's own rejection and 413 are permanent, and 401, 403 and 404 keep the record for a later retry (#1808). Hooks no longer write the spool into a project that has a legacy `data/` folder, and the spool an earlier version left there is still read (#1810). A daemon with a custom data directory drains the folder the hooks write to (#1809). A drain replay keeps a record queued when its durability copy could not be written. Capture clears the pending compression marker when the session cap removes the observation source (#1812). Tool observations keep the subagent id and type that Claude Code hooks send (#1818 by @jtl4098).
- **Providers:** a half-open circuit breaker lets one probe through instead of every caller (#1749). Provider wrappers keep optional vision support (#1798 by @zack-dev-cm). Summary recovery honors the compression opt-in (#1770 by @zack-dev-cm). The Claude Agent SDK fallback no longer overrides a configured provider key; a key that `EMBEDDING_PROVIDER` reads does not count (#1762).
- **MCP:** `memory_save` accepts `concepts` and `files` as arrays and forwards `ttlDays` and `sourceObservationIds` (#1745). The stdio transport treats a stdout `EPIPE` as a client disconnect, not a crash, so normal client shutdowns no longer write `mcp-crash.log` entries (#1797 by @m1l0rdz). The status resource and consolidation status use key counts instead of loading every record (#1789, #1772 by @zack-dev-cm). The `memory_recall` description says that it does not return lessons and names `memory_lesson_recall` and `memory_smart_search` (#1829).
- **Compression:** a raw `&` or `<` that the model did not escape, as in `2>&1`, `git status && npm test` or `Vec<Row>`, no longer makes `parse_failed` permanent. The retry prompt names the escaping rule, the real error is logged, and a timeout is stored as `compression_timeout` (#1822).
- **Reflect:** without a concept graph, reflect builds every cluster instead of stopping at the first word that already joined one (#1833). The scheduled consolidation gives reflect a time budget: reflect starts another LLM call only while it still fits, answers before the pipeline stops waiting, and skips clusters whose evidence has not changed, so a run that was cut short continues on the next one (#1832 by @MatejZeman02).
- **MCP bridge identity:** the stdio bridge sends its `AGENT_ID` and scope to the server, so bridged saves and actions are no longer stored without an agent and an isolated bridge filters its reads. An explicit `agentId` in the call wins, then the agent of a server that runs isolated, then the bridge agent. A configured `AGENT_ID` of `*` is an agent name, not the wildcard (#1846, based on #1830 by @LuckVd).
- **Graph index:** new retrieval index builds spread their data over 64 state scopes and rewrite only the scopes that changed, instead of one scope that the file-backed state worker stops saving near 1 GiB (#1840).
- **Consolidation:** the semantic tier shows the model the known facts with their ids and reinforces a fact the model marks as a restatement, or one that only adds filler words, instead of storing a reworded copy. A changed number, a swapped word or an added negation stores a new fact (#1793).
- **Status:** function health follows the last 10 calls, so a fixed provider clears the warning. The status page and the viewer name that window next to the failure rate (#1794).
- The pi extension keeps the previous working directory when a host omits `ctx.cwd` (#1807). Pi recall injects the narrative of each hit instead of the title only, and saved memories lead the block ahead of raw observations (#1826 by @jmlheureux).
- **Audit:** the recall query stored in a `lesson_recall` or `insight_search` audit row is capped at 500 characters, with the original length kept (#1804 by @b84330808, part of #1792).
- **Index and recall:** `GET /agentmemory/status` reports why the vector backfill is paused (#1820). A supersede that stopped between its two writes is repaired at the next keyword rebuild, for the whole version chain, and each repair writes a `heal` audit row. Memory import rejects a repeated memory id. File history reads the project session index and no longer scans every session (#1725, #1733). `memory_lesson_recall` is part of the core tool set, which now has 9 tools (#1837). (#1841)
- PreToolUse enrichment passes the project to file-context and loads session history concurrently (#1747).
- **CLI:** `agentmemory connect` works on native Windows (#1754). `connect` and `status` say when an agent is connected with MCP only and captures nothing on its own (#1756). `status` explains an iii engine that runs without the agentmemory worker (#1758). `agentmemory demo` waits until seeded observations are searchable (#1760). Generated Compose YAML no longer repeats env-file values, including provider keys, as explicit worker overrides (#1769 by @zack-dev-cm). A stale Compose PID from before a reboot no longer blocks startup when the process identity cannot be read (#1805).

### Infrastructure

- CI typechecks `src/hooks` (`npm run typecheck:hooks`) and runs `docs:check` (#1785 by @zack-dev-cm, #1800). The release gate forces the dead-letter capture failure with `AGENTMEMORY_RELEASE_GATE_FAIL_OBSERVE__` instead of the session cap (#1766).
- The skills references are generated for MCP over HTTP routes, variables without the `AGENTMEMORY_` prefix and the `agentmemory --help` text, so `npm run skills:check` catches drift in them (#1845).
- Website: shorter home page with an agent strip, a walkthrough of how a memory is stored and recalled, and install tabs (#1843).

### Issues closed

#1724, #1726, #1727, #1728, #1729, #1730, #1731, #1732, #1736, #1762, #1763, #1764, #1793, #1794, #1795, #1805, #1807, #1808, #1809, #1810, #1819, #1822, #1825, #1828, #1829, #1831, #1833. Partly addressed and still open: #1733 (#1747), #1735 (#1789, #1772), #1741 (#1788), #1815 (#1840), #1820 (#1836).

## Windows 0.9.33 integration (in development)

- Preserve captured observation receipts and existing graph results during supported transfers.
- Reject exports that would omit deletion history while claiming a complete backup.
- Refresh search indexes from committed records after a snapshot restore, including interrupted restores.

### Upstream changes included in this source

## [0.9.33] — 2026-11-09

### Upgrade notes

- agentmemory now pins iii 0.25.1 (engine, `iii-sdk` and `@iii-dev/helpers`) with state 0.22.22 and http 0.22.8. The first start after the upgrade installs them (#1634, #1694).
- `GET /agentmemory/memories` and `GET /agentmemory/relations` without `limit` return 413 with a paging hint when the full list is larger than the transport limit, as `/semantic` and `/procedural` already did. Use `?limit=N` and `nextCursor`. The viewer and CLI already page (#1636).
- Docker installs: the root and Coolify Compose files now forward `AGENTMEMORY_LLM_PROVIDER`. A provider key alone does not turn on LLM features; set `AGENTMEMORY_LLM_PROVIDER` to the provider whose key you configured. Docker installs that set only a key ran without LLM summaries since 0.9.32 (#1700).

### Added

- **State scopes above 64 MiB keep working.** Whole-scope reads page through `state::list_keys` instead of one frame, and mesh export pages when given `limit` or `cursor` (#1636). The transport cap is 64 MiB, up from 16 MiB (#1634).
- `GET /agentmemory/sessions` filters by `startedAfter`, `startedBefore`, `endedAfter` and `endedBefore` (#1527 by @yxtay).
- `AGENTMEMORY_SUMMARY_TIMEOUT_MS` sets the summary budget for large chunked sessions on slow or local LLMs (default 120 s) (#1689).
- `memory_diagnose` and `memory_heal` have a `facets` category that finds and removes facets whose target was deleted (#1698).

### Fixed

- **Search:** saved memories are no longer capped at three per search (#1696). Evicted memories leave the search indexes (#1601 by @DimitriChrysafis). Boot detects historical gaps in a partially embedded vector index (#1687 by @mvanhorn). CLIP text queries use the CLIP text tower, so text-to-image search returns matching images (#1250 by @anhtahaylove).
- **Hooks:** PreToolUse sends its context in the hook envelope, so the model sees it (#1693). Enrichment is scoped to the current project (#1220 by @devon3000). The Claude Code SessionEnd hook has time to finish (#1692). Captured text is redacted before it is cut to length, and compound secret key names are redacted (#1695, #1701). Cursor subagent stop type and summary fields are mapped (#1684 by @mothieras).
- **Providers:** placeholder keys such as `sk-...` count as unset when agentmemory picks the LLM provider (#1588 by @dmazhukov). A success clears the circuit breaker failure count (#1350 by @redeye1011), and content-filter rejections no longer open the breaker (#1277 by @dKaulig).
- The MCP shim waits 190 s for proxied calls instead of 15 s, past the server's 180 s limit, so long consolidate and reflect calls finish (#1691). `memory_action_create` records the creating agent (#1697).
- Consolidation keeps provenance and version heads across retries, and saved pattern memories reach the procedural tier (#1545, #1690). Reflection bounds its evidence and insight responses and keeps other projects' crystals out of a scoped reflection (#1544).
- `health` reports CPU relative to the machine's cores, not one core (#1286 by @DanielCarmingham).
- `agentmemory demo` stops the Compose workers it started on Windows (#1688 by @Mike-Animal-Counseling). Generated Compose values keep newlines (#1708 by @zhichao-poper).
- Fresh installs retry the iii engine download up to three times within two minutes on network errors, timeouts and HTTP 408, 429 and 5xx responses, and wait as long as `Retry-After` asks (#1719).
- `agentmemory connect` honors `CLAUDE_CONFIG_DIR` for Claude Code detection, MCP configuration and hooks (#1703 by @mothieras).

### Infrastructure

- `@agentmemory/pi` 0.1.1 and `@agentmemory/fs-watcher` 0.2.0 (#1683). GitHub Actions bumps (#967, #1473). Config reference env count regenerated (#1705). The Windows release gate fails when its leftover-process query fails (#1711), and the CLIP tests check both towers (#1712). The release gate runs the packed package on Linux x64 and arm64, macOS arm64 and Intel, and Windows x64 and arm64 (#1716).

## [0.9.32] — 2026-11-04

### Upgrade notes

- **Breaking: an API key alone no longer turns on an outside provider.** LLM summaries, compression, consolidation and reflection run only when `AGENTMEMORY_LLM_PROVIDER` names `anthropic`, `openai`, `gemini`, `openrouter` or `minimax` and that provider's key is set. `AGENTMEMORY_ALLOW_AGENT_SDK=true` stays the other route. Cloud embeddings run only when `EMBEDDING_PROVIDER` names the provider; `EMBEDDING_PROVIDER=local` stays on-device, and unset means BM25 and graph search only. If a key is present without a choice, boot, `doctor`, `status` and the viewer name the exact line to add (#1664).
- `OPENAI_API_KEY_FOR_LLM` is removed. Set `AGENTMEMORY_LLM_PROVIDER` instead (#1664).
- **Hooks send nothing to a remote `http://` server.** A non-loopback `AGENTMEMORY_URL` must use HTTPS; captures for a plain-HTTP remote server are dropped, not spooled. The secret is sent only to loopback or HTTPS addresses (#1664).
- The PreCompact hook prints stored memory only with `AGENTMEMORY_INJECT_CONTEXT=true`, the same gate as SessionStart (#1664).
- The Claude Code plugin asks for the server URL and secret through plugin settings. The secret is kept in the system credential store. The Devin plugin no longer forwards `AGENTMEMORY_SECRET` from the environment (#1664).

### Added

- **iii installs itself on Windows.** A fresh `agentmemory` on win32 downloads the pinned iii zip, checks its SHA-256 and extracts it with the system `tar.exe`, falling back to PowerShell `Expand-Archive` (#1670).
- MCP tools carry `readOnlyHint` and `destructiveHint` annotations, and the plugin README states what the hooks record, where it is kept and how to delete it. Privacy policy: https://agent-memory.dev/privacy (#1664).
- `memory_lesson_save` accepts `sourceIds` (#1661).
- agentmemory is listed in the [OpenAI plugin directory](https://chatgpt.com/plugins/plugins_6ac50a1b89948191906ff15c72357972) for Codex (skills; pair with `agentmemory connect codex`), the Hermes plugin catalog and ClawHub. For Hermes and OpenClaw, install with `hermes plugins install agentmemory` or `openclaw plugins install clawhub:agentmemory`; the README and the Hermes and OpenClaw guides describe both routes beside `agentmemory connect`.
- Each published release builds a `linux/amd64` and `linux/arm64` image and pushes it to Docker Hub as `ghumarerohit/agentmemory:<version>`; `latest` follows the highest stable version (#1677).
- The MCP stdio shim records why it exits in `mcp-crash.log` in the data directory (owner-only, rotated at 1 MiB) and saves its fallback store before writing to stderr (#1662, #1674).

### Fixed

- **Worker Compose starts on native Windows.** Worker commands, the worker PATH and project ownership checks with `\\?\` and 8.3 paths are fixed; `agentmemory stop` waits long enough for every worker (#1641). The launcher retries a slow `iii --version` probe and never waits on a hidden install prompt (#1658). `doctor` does not prompt without a terminal or with `CI` set (#1671). `status` and `stop` output no longer include iii SDK debug lines (#1672).
- **Boot no longer races the state worker.** agentmemory waits up to 120 s for the state worker to register before boot reads, and the keyword rebuild keeps retrying, so a slow start no longer leaves vector recovery paused or the keyword index empty until restart (#1627 by @cbsincool, #1626 by @Tyxiel, #1660).
- A stale Worker Compose PID reused by an unrelated process after a reboot no longer causes a start crash loop (#1622 by @pei711).
- The Docker image keeps the optional dependencies that local embeddings need (#1651 by @mothieras).
- Slot tools are hidden and return 503 when `AGENTMEMORY_SLOTS` is off (#1659).
- Search: CJK queries recall core observations again (#1553 by @akushonkamen); scoped smart-search fills short pages from a deeper window (#1669 by @dmazhukov); project-filtered recall excludes unscoped memories (#1647 by @reevesc88); search responses keep the original memory type (#1646 by @reevesc88).
- An OpenAI reply cut off at `max_tokens` fails over instead of being stored as the result (#1495 by @Rex57).
- Orphaned index generations are reclaimed (#1256 by @inix-x), and the MCP graph stats resource reads a bounded snapshot instead of listing the whole graph (#1260 by @inix-x).
- Facet tags are removed when lessons are deleted or observations forgotten (#1642 by @xh123637). The session sweep skips rows without an id (#1645 by @dmazhukov). Hook truncation keeps surrogate pairs whole (#1598 by @dmazhukov).
- Copilot CLI subagent reports are stored with their reply. The `subagentStop` hook reads Copilot's camelCase fields, so a report is no longer empty and a retry is no longer stored twice. The reply is redacted before it is cut to 4000 characters (#1599 by @dmazhukov).
- The Hermes project git probe no longer inherits the worker's stdin, which could hang on Windows (#1663). The Cline CLI MCP configuration uses its native settings path (#1633).
- A superseded memory gets a strictly later `updatedAt`, so mesh sync carries the change to peers (#1665 by @egantz).
- pi includes recalled lessons in search and can read a full lesson by ID, scoped to its project (#1605 by @YeChenglin8888).
- `npm run build` works under the Windows `cmd.exe` shell (#1362 by @mattamundson).
- `.env.example` names the Agent SDK route and documents `MAX_OBS_PER_SESSION` as a hard per-session cap (#1675, from #1503 by @Rex57).
- The Claude Code plugin passes its URL and secret settings to the MCP server as `CLAUDE_PLUGIN_OPTION_AGENTMEMORY_URL` and `CLAUDE_PLUGIN_OPTION_AGENTMEMORY_SECRET`, the names the plugin directory accepts. An empty URL setting no longer hides `AGENTMEMORY_URL` from the environment, and an empty secret setting still never sends `AGENTMEMORY_SECRET` from the environment.

### Changed

- The Claude Code plugin hooks run in exec form (`command` plus `args`), so the plugin path reaches Node as one argument with no shell quoting. The plugin and `connect claude-code --with-hooks` now need Claude Code 2.1.139 or later.

### Known issues

- On Windows, `agentmemory stop` takes about 60 s and each start opens empty console windows for the engine and workers. Both come from iii (iii-hq/iii#2430).

## [0.9.31] — 2026-10-25
### Upgrade notes

- **The runtime moves to iii 0.25.0 and Worker Compose.** Stop the existing instance with its old CLI before upgrading, then restart with the same instance, port and data directory. File state, the daemon secret and Docker data volumes are preserved. The CLI no longer uses `AGENTMEMORY_USE_DOCKER`, `AGENTMEMORY_III_CONFIG` or custom `iii-config.yaml` files; Docker deployments use the shared deployment image. Follow the [upgrade guide](docs/upgrades/iii-0.25.md) for these installation changes.
- **Viewer updates use authenticated SSE** on the REST port at `/agentmemory/viewer/events`; port 3112 is unused. `agentmemory console` now prints migration guidance and the viewer URL. The viewer remains on port 3113 by default. Status reports the configured engine pin as `service.enginePinnedVersion` instead of `engineVersion`.
- **Narrative recall now returns structured JSON through MCP.** Read the `text` field for the narrative and the accompanying budget metadata for omitted or shortened results. See [recall guidance](docs/recall.md).
- Full historical vector recovery requires `AGENTMEMORY_VECTOR_BACKFILL=all` on each start and processes at most `AGENTMEMORY_VECTOR_BACKFILL_MAX` missing records per start. Keyword search remains available while recovery is paused. See [vector recovery](https://github.com/rohitg00/agentmemory/blob/edc8b497cbe5ff33bb6d411af77f0ee90d243751/docs/reliability/source-and-vector-recovery.md) before rebuilding an old index.
- Re-run `agentmemory connect pi --with-mcp` or `agentmemory connect omp --with-mcp` after upgrading to refresh their bundled paths and skills. Existing DSH hook-bridge installations migrate with `agentmemory connect dsh --with-hooks --force`; the connector backs up configuration and preserves unrelated entries.

### Added

- **Installable Pi package and native OMP integration.** Pi's `@agentmemory/pi` package contains the compiled extension and shared skills. Both connectors install project recall, capture, native memory tools and optional MCP, with bounded offline capture queues. The connector works before the separate Pi package's first npm publication.
- **Native DSH capture** ships inside AgentMemory, with prompt, tool and assistant-reply capture, privacy filtering and offline recovery. No separate capture package is needed (#1609, including instruction-file setup by hejiawow).
- **Cursor workspace resolution** maps lifecycle hooks to the correct project using validated paths and local session metadata, with detached stop/session-end delivery (#1112).
- **Paged exports** support `collectionLimit`, `collectionOffset` and `collections` through REST and MCP. Partial exports cannot be imported with `strategy: "replace"`.
- **Compression recovery** preserves searchable captures after optional model compression fails. `agentmemory compression` inspects failures and supports scoped retries; summary repair resumes after late capture and restart.

### Fixed

- Saved-memory recall preserves project and agent scope, supports memory-only retrieval and retains recovery references when a token budget omits content. Graph retrieval uses bounded shared reads and keeps each observation's best score; optional reranking uses the model's actual paired-query scores.
- Vector recovery retains unfinished work across checkpoints, provider failures and restarts. Redis state mutations serialize per key within a worker, and deletion keeps graph and facet indexes consistent.
- Imports validate collection shapes and row keys before a replace operation deletes stored data. The import observation ceiling no longer changes with the ordinary capture limit.
- Hooks capture final assistant replies and distinguish separate subagent, task and notification events. Structured redaction preserves identifiers and retained custom-event content remains searchable.
- MCP keeps routine logs off stdout and reports when a write only reached its local fallback store. The viewer loads actions beyond the first page.
- **JSONL import keeps real session times and no longer duplicates on re-import.** `parseJsonlText` took `startedAt`/`endedAt` from the first and last line even when it was a timestampless metadata entry (`last-prompt`, `cost-state`), so the session got the import time. It now uses only entries that carry a timestamp. Observation ids are derived from the entry `uuid` (or session id and line position when absent) instead of a random id, so importing the same transcript again overwrites the same rows, and `observationCount` counts only rows that were new. Rows imported by earlier versions keep their random ids, so the first re-import after upgrading adds one last copy.
- **Session summaries cover the whole session again** (#745). 0.9.30 completed a session on the first per-turn Stop and ignored every later end, so summaries and graph extraction stopped at turn 1. `mem::observe` now reopens a completed session when new observations arrive, the Stop hook sends `final: false` so the session stays open, and an idle finalizer completes it once nothing has happened for `AGENTMEMORY_FINALIZE_IDLE_MS` (default 2 minutes). SessionEnd, the CLI and the OpenCode plugin send `final: true` and complete at once; a request without the flag behaves as before. The sweep summarizes a session before marking it abandoned (#737).
- **The Devin plugin captures sessions.** A plugin install loaded `hooks/hooks.json`, whose capitalized Claude Code matchers never match Devin's tool names and whose extra events Devin rejects, so capture never fired. `plugin/hooks.json` now carries the six Devin hooks with lowercase matchers, and Devin loads it first. Verified on Devin CLI 3000.11.3: one session recorded session start, prompt, tool use and session end.
- **Summaries are incremental.** `mem::summarize` keeps a watermark (`coveredThrough`) and summarizes only the observations captured since the last run, merging them into the stored summary with one reduce call. A session end with nothing new costs no LLM call, and the reflect, graph and skill fan-out is skipped for it.

### Changed

- **Publishing verifies the exact gated tarballs.** The workflow checks SHA512 integrity and signed provenance against the source repository, workflow, ref and commit before accepting an existing version or completing publication. Conflicting artifacts fail instead of being skipped.
- Shared agent skills now describe the current runtime, credential discovery, native integrations and capture limits. The README and translations link to current setup, storage and upgrade guidance.
- The Devin plugin manifest adds a display name and logo, says it is for Devin CLI and Devin Desktop only, and runs `@agentmemory/mcp` at the release version instead of the latest one. `npm run docs:sync` moves that pin on each version bump.
- `@agentmemory/mcp` pins the exact matching `@agentmemory/agentmemory` release instead of a `~` range, so an installed shim never resolves a newer runtime than the one it was published with.

This file records public releases and unreleased source changes of **AgentMemory for Codex on Windows**.
The upstream AgentMemory release history remains in the
[upstream repository](https://github.com/rohitg00/agentmemory/blob/main/CHANGELOG.md).

## 0.1.0-preview.20/r292 — source candidate (not published)

This refresh requires its own exact source, build and qualification records. The fixed r291 checkpoint and older public releases remain separate; new Windows/native/operating results and exact-source CI are not asserted.

- Keep the operating verifier's authentication ciphertext comparison, but report a fixed value-free error on mismatch. Synthetic success and refusal regressions check returned and stored evidence for authentication fingerprints. The frozen r291 candidate is preserved; this source change requires a newly bound candidate and does not establish new Windows, native or operating qualification.

## 0.1.0-preview.20/r291 — candidate (not published)

This is a proposed version. Public download assets and exact-source Windows CI remain unconfirmed; qualification requires its matching exact-candidate profile receipt. Historical preview.19/r269 remains unchanged.

- Avoid rereading unchanged completed, stalled or failed native sources during rapid continuation batches; normal recovery wakes and changed source state remain eligible. Preserve a normal wake received during a fast in-flight batch, and classify discovery headers lazily instead of repeatedly preprocessing the unconsumed page. An explicitly cleared issue remains cleared in the fast-sweep signature. Synthetic regression does not establish the operating high-CPU cause or measured resource improvement.
- Record the upstream build-win64-mxe MIT license merged on 2026-11-05 at commit `97ef28577491bcaac72bc7c35f6fb1f760607ff0`. The selected older source tree, native archive and partial reconstruction limits remain distinct; this is not retroactive proof of historical binary provenance.

- Distinguish already-disposed, source-bound package completion records from active cleanup candidates. Preserve earlier uncertain attempts as separate history, require matching identities, strict field types and stable source bytes, and keep unknown or changed records on hold. Compare validated completion instants without treating trailing fractional zeros as a different time or rounding excess precision. This read-only classification never authorizes deletion or rewrites earlier failed records.
- A fixed r289 local installation completed bounded source/search/automatic-Qwen-graph follow-up checks; separate read-only source inspection matched 22 completion records and seven historical uncertain attempts. These remain evidence for their recorded bytes and scopes, not verification of the proposed r291 payload. See the [checkpoint and current limits](docs/PREVIEW_20.md#local-r289-checkpoint-2026-11-05).

- Add the explicitly selected `bounded-native-event-preview-v1` alternative for one ordinary final-assistant work event, independently bound to its native original, automatic canonical capture and compact keyword search. Preserve the existing complete-inventory and full qualification paths; shipped scope states that the whole conversation was not verified. Synthetic regressions do not qualify a candidate or publish assets. Require strict UTF-8 input, pinned native turn times, permitted evidence fields and valid stdout/stderr SHA-256 values. The full verifier code comparison normalizes only Git CRLF-to-LF line endings; it does not skip qualification checks.

- Validate the selected Node executable before a managed update and retain its read handle during installation; update the recorded Node path and validated version together instead of preserving stale predecessor metadata. Fresh preparation and activation share the same version checks. This does not establish operating cutover validation for the candidate.
- Allow managed cutover when an owned Ready watchdog has not produced state, using the existing exclusive watcher lock and task/state rechecks. Keep the watchdog stopped across backup/replacement and pre-start rollback until controlled task restart, and omit only the two root startup/watchdog mutex files from cold data copies while retaining state; bind readiness to the expected installation and actual post-replacement process identities. Preserve held locks, changing state, foreign ownership and normal authenticated active-watchdog stop. This fixes a reproduced isolated managed-update refusal; final candidate/runtime acceptance remains separate.
- Verify legacy installations without a recorded owner SID through both existing owned task registrations, root and nonce before normal stop; preserve failed-update resumption and foreign-owner rejection. Validate the complete cold recovery directory and predecessor identity before ZIP compaction removes that directory. These source regressions do not establish an operating update result.
- Optionally constrain managed-update retirement with PowerShell `-RetirementScopePath`: exact installation-bound paths narrow the existing automatic runtime/backup and private payload batches. An unlisted candidate holds its whole batch before recycling or pending disposal; the two batches are separate, acceptance history and generated temporary-file/cold-compaction lifecycles remain explicit. Existing eligibility and recovery protections remain. See the installation guide for the JSON and limits.
- Classify explicitly registered, descriptor-bound source-only preservation separately from legacy cold recovery sets, retaining all unknown/current/predecessor/cold protections. No operating preservation registration, relocation or cleanup is performed by this source change.
- Allow authenticated exact-ID read-only source inspection through the existing compressed reader and canonical correspondence checks, with index/session rebinding fences and a path-free response. Initialization/capture remain separate; no operating source, DB or service is changed.

- Add strict `metadataOnly: true` source/cursor reconciliation with mode-specific preview and conditional apply. Observation, visibility, graph and activity state remain protected; session/flush/audit writes are not one atomic transaction, and an uncertain outcome must not trigger automatic retry or rollback.
- Retain a flushed session-local metadata intent until source verification and audit completion, so a replacement worker also holds an interrupted reconciliation. Same-session metadata operations stay exclusive through audit and final clearing, without blocking ordinary activity while awaiting audit. Exact authenticated source lookup exposes an opaque pending review version; deliberate review reuses the existing initializer and full correspondence checks. This is not a new database, power-loss guarantee or automatic recovery of unknown results.
- Route same-Zstandard moves into the indexed archive through that strict correspondence-only path instead of rejecting the changed physical path or using broad capture initialization. Preserve observations, deletion state, activity and graph progress; mismatched content, cursors, ownership or a changing index remain blocked. Post-write verification uncertainty retains the managed worker's existing write-recovery fence. This is not a persistent retry journal across restarts, and source regressions do not establish acceptance of a newly built candidate.
- Version metadata audit digests as `canonical-json-v1`, independent of object-key order while preserving JSON array order and value differences. Existing source hashes and preview versions retain their separate contracts.
- Distinguish modern `schema_version` cold snapshots from legacy `schema` descriptors through explicit types, owner/root and complete-inventory checks. Ambiguous or unknown entries keep retention incomplete and protect all retirement candidates.
- Return `starting` / HTTP 503 while a configured shutdown-status callback is not initialized. Real running, stopping, failed and dependency health retain their existing policies; no universal startup-time guarantee is added.
- Add test-only cumulative native RPC and scoped state-read boundaries, including prelude capture. Synthetic injection is not physical isolation or durable once-only proof; post-response row checks do not bound wire reads, worker/scheduler Qwen calls or remote completion. The two new regressions are registered in the mandatory packaging suite; registration alone is not a final-candidate test result.

- Add an explicit opt-in bounded operating-preview packaging profile and deliver the same scope record in ZIP, TGZ and sidecar. The default full qualification remains separate. No newly qualified public candidate has been produced. An earlier targeted conversation check stopped before its text-filter step and second target; that failure remains historical evidence.
- Record the fixed private r288 operating update and automatic four-session metadata relocation with 85 observations preserved, plus actual seven-stage native/Qwen E2E and its confirmed process receipt. The synthetic sample was collected and extracted before verifier capture/drain calls. Windows4 remain not run and the actual full distribution verifier rejected the missing Windows evidence. This local checkpoint does not qualify different future public bytes; see [its exact identity and limits](docs/PREVIEW_20.md#local-r288-checkpoint-2026-11-05).

See [unreleased source maintenance contracts](packaging/windows-codex/README.md#unreleased-source-maintenance-contracts) for usage and failure boundaries.

## 0.1.0-preview.18

- Carry the reviewed r223 implementation with a new public identity; preserve existing preview.17/r216 assets.
- Support structurally validated Codex additional_tools declarations without skipping unknown or malformed records.
- Protect Qwen lease lifecycle with cross-process locking, process-start identity and foreground priority.
- Remove development-only pnpm metadata from installed runtime inputs.
- Publish updated installation/update/recovery requirements and bounded qualification claims. See [preview.18 instructions](docs/PREVIEW_18.md) and the versioned Release for new exact source/manifest/asset identities and actual verification results. Initial failed runs remain failed history.

## 0.1.0-preview.19 / r269 — 2026-11-02

- **Published preview.19/r269.** The [fixed Release](https://github.com/M-T-D-N/agentmemory-codex-windows/releases/tag/v0.1.0-preview.19) contains four assets whose public downloads were verified by size and SHA-256. Payload build source: `7e66cd75702222aece989ac1c6be4c73aa004e7d`; tag source: `0d9ec592c127eb4c93479452d191b67b0baf3576` with [successful Windows CI](https://github.com/M-T-D-N/agentmemory-codex-windows/actions/runs/41381747290). This subsequent documentation-only main update and its own CI are separate; see the Release for the separate follow-up commit and CI status. The frozen tag and payload are not rebuilt.
- Exact Windows fresh installation, managed update, normal restart and fixed pre-start I/O failure recovery passed with synthetic preservation. Native/v2 and actual Qwen automatic capture/search/graph/source checks passed separately; the seven-stage operating result has a confirmed receipt and official consume.
- The final distribution verifier and bounded source/payload/archive audit passed. Initial failed executions, 35 source-suite skips, partial native-source reconstruction and small-sample limits remain explicit. Full identities, four asset hashes and recovery limits are in [r269 local qualification](docs/PREVIEW_19.md#r269-local-qualification-2026-11-02).

- Normalize sentence-final periods on ASCII words, numbers and simple identifiers before keyword stemming. Apply the same normalization while loading existing v2/v3 keyword snapshots, preserving document identities, term frequencies and the snapshot format. Dotted filenames, versions and path tokens retain their existing treatment. Focused synthetic regressions passed. Fixed r267 includes this correction and has separate Windows four-scenario and NATIVE56 isolated native/v2 evidence; that historical checkpoint did not establish final changed-candidate/Qwen qualification; the later r269 result is recorded above. See the [current evidence and limits](docs/PREVIEW_19.md#r269-local-qualification-2026-11-02).

- Preserve explicit current-project search scope through discovery, original expansion, graph queries and source reuse. A scope-only withdrawal retains the concrete topic; only a later explicit all-project request can reopen federation. Bounded Korean/English synthetic regressions cover current-only requests, withdrawal and same-topic continuations, including conflicting/quoted scope. This is not a guarantee for every natural-language paraphrase.
- Align downstream package-manager declaration, Windows CI and source-build guidance with the locally exercised pnpm 11.25.0. The Windows builder rejects a different/failed version probe before dependency installation and never installs or downgrades the selected tool automatically. Product dependency resolutions and the upstream provenance record are unchanged; pnpm 11.19.0 remains unverified.
- Keep source-regression results, disposable diagnostic package checks and full distribution qualification separate. Fixed r262 completed its own Windows four-scenario verifier and a separate limited operating upgrade. Subsequent source changes still require exact-candidate Windows/native/Qwen evidence and final distribution verification; historical failures and skips are not relabeled as release success.
- Preserve canonical assistant memory citations while matching the native display/completion text through a separate display digest. Changed canonical content, unknown formats and unmatched mirrors still stop collection; legacy source reconciliation remains an explicit correspondence-checked operation.
- Use a temporary `source_1` citation only in the existing single-original Qwen regeneration retry, resolving it to the exact source ID before graph persistence. General and multi-source parsing, foreign IDs and invalid aliases remain strict. Synthetic regression is not actual Qwen qualification.

- Local r244 distinguishes different steered inputs sharing one Codex turn by the SHA-256 of privacy-redacted text. The existing bounded scheduler replaces an older pending input with the latest digest; a prior user message alone no longer confirms a different pending input. Canonical source parsing remains the only writer, and the shared privacy transform is unchanged.
- Local r244 classifies common inline Markdown emphasis/code as presentation for continuation matching, retaining the exact request and source digest. Formatted residual questions keep task context; formatted explicit new topics remain independent. A bare confirmation-of-receipt (확인) continues the task; approval replies retain their question context.
- Local r244 reads and decodes compressed native streams in bounded 256 KiB chunks to reduce per-chunk overhead for cold, multi-gigabyte sources. Keep the existing read deadline, byte/window bounds, checksum and cursor validation; no original, cursor or capture outcome is bypassed.

- Local r243 keeps demonstrative/residual follow-ups attached to the concrete user task and intervening corrections, stabilizes repeated status/progress queries, and prioritizes relevant originals from the same conversation. Explicit new topics remain independent.
- Separate bounded candidate/context budgets from failed discovery or missing originals; neither candidates nor a bounded successful read claim complete history.
- When a prompt hook precedes the native file append, request at most four bounded follow-up captures for that exact session/turn through the existing scheduler. Preserve canonical ownership, cursor/deduplication, fair background draining and shutdown; no prompt body or extra persistent queue is introduced. Retry exhaustion returns to normal draining and is not a capture success claim.

- Keep bare status/progress recall anchored to the latest concrete user task when a final answer also contains incidental tool or UI details. A single reply-card status/progress answer continues that task in both transcript and canonical-history lookup; confirmations retain their question context, and explicit references to the previous answer still use that answer as an unverified locator. Local r242 addresses the additional context drift observed in r241 native-input verification; earlier source tests did not establish native E2E success.
- Distinguish an already answered identical follow-up from the current transcript input by message order, preserving the prior task/reuse plan when the user repeats `진행`.

- Recognize joined Korean status follow-ups without treating named new topics as continuations. Recover missing long-transcript context from the newest 48 same-session canonical observations in explicit descending order, preserving intervening user corrections. Subjectless status requests without a recoverable topic remain `needs-query`; they do not search generic status histories. This local r241 correction does not change the published preview.18 assets.

- Normalize complete structured question replies to their explicit answer topic, retaining the question for subjectless continuations/confirmations and preserving captured originals. Select automatic recall candidates by retrieval relevance before presentation ordering; transport IDs, oldest-user promotion and per-project derived quotas no longer override relevance. Retrieved candidates still require source verification.
- Route managed hooks through the canonical native session project after an exact session/owner lookup, so moving a conversation's working directory does not enqueue legacy writes under a different project. Keep canonical project identities and fail closed on unavailable or inconsistent ownership.
- Extend verified compressed-source recovery to the retained base of a continued conversation. Require unchanged logical source identity and complete canonical correspondence before reinitializing; changed content remains blocked. Preserve original files and historical privacy redactions.

- Recognize the capture API’s completed `native_source_managed` outcome in Codex hooks; resume canonical capture and retain independently recalled originals instead of mistaking ownership for an excluded input. Keep excluded, incomplete and rejected skips separate.

- Resolve Windows extended-length native transcript paths (`\\?\C:\...`) with the native realpath API in managed source validation and bounded recall reuse. Preserve exact session metadata, opened-file identity, canonical root and reparse-boundary checks; reject foreign or mismatched sources before HTTP.

- Restrict indexed entity/chunk retrieval hydration to the requested hop neighborhood while retaining canonical visibility, provenance and weighted traversal. Keep existing full-graph fallback behavior when no usable index is available.
- Expose bounded hook exception type/source-boundary reason and adapter source location when automatic recall fails before producing context; never echo the input, credential, full path or arbitrary exception message. This diagnostic is separate from proving the underlying failure resolved.

- Accept the integer types produced by Windows PowerShell 5.1 and PowerShell 7 JSON parsers for managed service ports; retain range, type and distinct-port rejection and cover both actual parsers.
- Allow fresh-install status before an optional upgrade-verification timestamp exists, without manufacturing that timestamp.

- Preserve proved historical privacy redactions for source-linked legacy captures with an absent optional project, separate hook/native timestamps and the existing final-message eligibility transition. Require a validated canonical session binding for an absent project, complete inventory, exact native provenance and matching historical digests; conflicting scopes and changed content remain blocked.
- Prepare preview.19 version and installation/update/recovery guidance separately from immutable published preview.18. Those matching Windows and new native automatic-graph checks subsequently passed for fixed r269 as recorded above; source/mock results alone do not certify a released runtime.

- Add an independently bundled `./diagnostics` metadata API and guarded import regressions. The package root remains the intentional worker entrypoint; diagnostic scripts must not import it or hashed runtime chunks.

- Expose allowlisted cursor diagnostics in read-only status and retain safe native discovery failure categories without source text or paths. Keep cursor protection and explicit correspondence verification unchanged. Add synthetic identity/content/truncation/retry regressions and an isolated host-lifecycle → graph extraction → idle-release test. See [verification scope](docs/CURSOR_AND_QWEN_VERIFICATION.md).

- Separate development/diagnostic builds from release candidates. Reject release `SkipTests`; bind distribution to matching source inputs, manifest/payload, suite logs, Windows matrix results and confirmed native operating evidence. Their fixed r269 local qualification is recorded above; public CI and downloaded-asset verification are separately recorded in the Release.
- Share the Windows packaging test inventory between CI and the builder, including the native capture/evidence and PowerShell 5.1 junction regressions.
- Preserve a structured cursor rejection reason and comparison digests. Account for physical reads and decompression before window parsing, with cooperative time checks and an explicit decoder window bound. Existing cursor/data recovery still requires a proved correspondence plan.
- Remove generated-secret values from the four unsupported cloud example entrypoints; synthetic first-boot/restart checks do not expand the supported Windows platform matrix.
- Historical preview.17/r216 is published and preserved; current installation instructions use only the matching new preview.18 asset set.

- Resolve legacy server-hook project-mismatch jobs only after matching their exact native turn/content/source and an already stored canonical observation. Keep original project identities and preserve prior error, attempt count and native source linkage in the existing completed-event history; unavailable, missing or conflicting originals stay unresolved.
- Keep a native session with proved normal user history visible when its retained first-prompt preview is an approval-review delta. Full source initialization repairs that stale preview from the first actual user request and audits the old preview digest/source key; explicit capture exclusions remain authoritative.
- Avoid individual index-health reads for zero-count sessions whose observation scope is absent from the authoritative StateModule group list. Existing scopes with stale zero counts remain checked, and unsupported group-list adapters retain the existing scan.

- Recover proved source cwd relocations and explicitly referenced prior segments without removing originals; preserve pure host Page context while excluding it from correspondence blockers, and classify invalid native cursors as reconciliation requirements.

### Source-status reporting — local review candidate

- Report current native source collection independently of service, hook inbox and graph health. Preserve the existing technical counters; expose current component counts, unique sessions/events, bounded exact-target reason details and latest-batch observation/cycle freshness.
- Keep an exact archived, retained legacy original out of ordinary reporting only while its existing correspondence fingerprint still matches. Normal importance/facts/concepts/files enrichment does not reopen it. Explicit history includes archive audit/revision evidence; changed correspondence, restored targets and new errors remain visible.
- Retain failed native calls in the existing session capture state under the existing observation writer/session locks. Unrelated successful batches and restart do not clear a failure. A proven capture success clears the marker, including the unchanged-checkpoint path, without overwriting concurrent success or recreating a deleted session.
- Treat failed archive/state verification as unverified, never as zero problems. Reads do not start discovery, capture, repair or Local Qwen; general failure logs omit raw exception strings.

These source-status changes were included in the owner's r210/r211 operating installations. The historical aggregate `captureIssues` is a non-unique component sum, not a count of distinct incidents. Current source-state checks and historical batch identity are separate evidence.

### 0.1.0-preview.17 candidate

- Stop logging complete LocalAI startup responses, including Qwen owner tokens and model paths. Exact ownership tokens remain private lifecycle state and are still supplied on release; borrowed instances are not stopped.
- Remap Rust and native C/C++ compilation paths to neutral prefixes in the qualified iii 0.22.1 engine. Preserve file-flush-v1, assertions and data contract 5. Include the exact qualified Cargo lock alongside the existing patch and record the actual compiler provenance. A new engine requires fresh crash/flush/recovery qualification.
- Route viewer issue drafts to this downstream repository. Include only a validated numeric application version; omit provider, embedding, flags and browser diagnostics. Users can inspect and edit the draft before submitting.
- Replace obsolete no-auth and engine-pin advice with separate Windows managed and portable configuration guidance. Windows authentication remains random and CurrentUser-DPAPI protected.
- Add optional installation-owned local_qwen settings for a loopback HTTP endpoint and the supported LocalAI lifecycle entry point. Preserve the default and update configuration; reject untrusted inherited values, unsupported APIs and mismatched endpoints before invoking a launcher.

### Qualification and limits

The qualified Windows preview.17 payload was installed and exercised through fresh installation, managed update, restart and injected-failure recovery. Source tests: 4,253 passed / 35 existing skips; adapter: 93 passed / 3 existing skips; packaging: 224 passed / zero skips. These local suites total 4,570 passes and 38 explicit skips. Actual Codex capture, discovery, drain, search, status and provenance were verified with an operating Qwen graph extraction sample; 522 selected prior records and authentication were preserved. Three historical source reconciliation cases completed with preserved originals and zero duplicate inserts.

Release-readiness fixes cover shared compressed-reader cache eviction, complete-correspondence checkpoint continuation, relocated plain/Zstandard source transitions, maintenance read-budget accounting, evidence-bound distribution qualification, a shared builder/Windows-CI test inventory, and first-boot cloud secret-output regression. Ordinary source identity and ownership checks remain strict.

See [preview.17 operating and validation notes](docs/PREVIEW_17.md) for exact artifact identities, source mapping, installation/update/removal/recovery, existing skip scope and limits. GitHub CI status must be checked on the actual release commit; local test results do not establish remote CI success. This is an unsigned, AI-generated, user-tested technical preview, not a promise of complete graph coverage, new-machine compatibility, universal secret detection or supported cloud deployment.

## 0.1.0-preview.16

- Exclude pnpm installation metadata from the deployed runtime, removing build-machine patch paths while retaining the applied SDK patch and production dependency checks.

- Keep replacement candidates within the exact project and agent owner, preserving long agent IDs without prefix truncation. Persist a successor before retiring its predecessor; share memory mutation locks and select effective heads consistently after a partial acknowledgement. Forget checks all supplied owners before deletion and does not revive superseded ancestors.
- Validate import row identities, owner consistency and known source references before audit, lifecycle metadata or data writes. Reject source budgeting that would alter an archived original; keep existing lifecycle decision digests and historical missing-reference compatibility.
- Apply project, agent, archive and pending-import visibility before recent/latest limits and session handoffs. Show session summaries only when their existing revision, source digest and count still match visible canonical observations; partial forget clears unproved session aggregates without activating LLM summaries.

- Diagnose stale active sessions using their last recorded activity, falling back to the start time when no activity timestamp exists. Use the same configurable idle threshold as the upstream session sweep, so recently active long-running sessions do not produce abandoned-session warnings. Diagnostics remain read-only.


- Persist slot updates and memory replacement successors under exact owner locks, recover durable partial intents, and preserve foreign ownership on collisions.
- Journal E2E write intents before dispatch, retain ownership through capture/import acknowledgement loss, and require observed server completion before cleanup. Missing completion proof remains UNKNOWN/HOLD; temporary absence is not success.
- Track headers, body interruption/connection failure, parse failure and final request duration separately. Preserve HTTP status without inferring server completion.
- Close only successful invocation-owned build scratch and completed installation backup review units. Preserve failed/recovery evidence and canonical data.

- Return HTTP 409 with a retryable admission result when import or forget is refused because observation writers are active. Return HTTP 403 for an exact forget ownership mismatch. Preserve unknown storage failures, source ownership and the existing recovery budget.

### Qualification and limits

The final preview.16 candidate is undergoing fixed-source, actual-package isolated installation/upgrade/restart/recovery and bounded failure/load qualification. Final results, skips and exact binary identity belong in its release notes. Earlier preview.15 installation results retain their original r186 scope. Local Qwen is not started by this qualification. Unsigned binaries, power-loss and other-host limits remain.

## 0.1.0-preview.15

- Settle intentionally skipped native-managed and excluded captures without creating false dead letters. Preserve real failures and retry limits.
- Report general and graph provider capabilities separately so the graph-only local Qwen profile does not present disabled summaries as active failures.
- Exclude app-generated next-message suggestion requests from capture and retrieval while preserving quoted examples and stored originals.
- Seed the managed viewer stream through bounded key pages instead of transferring all payloads at startup. Use actual stored keys under the existing retention limit; canonical observations and graph data remain separate.
- Integrate AgentMemory 0.9.30 and iii engine/SDK 0.22.1, retaining the downstream file flush barrier, recovery intents, complete graph provenance, exact project filters and graph-only local Qwen capability.
- A single Windows installation entry selects fresh installation, managed upgrade or explicitly identified original upstream adoption. Qualified file-state adoption preserves the original directory, copies data with integrity checks and carries authentication and listener ports into the managed installation. A newer unsupported upstream is not silently downgraded.
- Bring in upstream capture, indexed list pagination, profile derivation, viewer events and client secret discovery. Preserve raw observation sources and verify indexed candidates against canonical state. Export and file import paths reject directory escapes and symbolic-link destinations.
- Separate worker lifecycle metadata by instance. Keep production installation qualification distinct from unit tests and engine data compatibility fixtures; actual fresh installation, managed upgrade, original upstream 0.9.29/0.9.30 adoption, restart and planned adoption failure recovery have been exercised on the owner's Windows host.

- Close only each successful Windows builder invocation's fresh disposable scratch unit and restore the caller environment. Preserve failed units for diagnosis; dependency stores, source outputs, accepted releases and canonical data are outside automatic cleanup. Document one-shot Cargo qualification without incremental targets accumulating between runs.
- Keep bundled YAML files at LF in Windows Git checkouts and limit source-package hardening assertions to shipped native/Docker configurations; excluded upstream cloud deployment directories are not inputs to the public Windows build.
- Use the existing confined atomic file writer for Markdown compression backups and replacements. Refuse symbolic-link destinations before modifying the source, and preserve the source when replacement writing fails.

### Qualification and limits

- Installation documentation follow-up: npm 12 defaults to refusing remote TGZ URLs. The current launcher guide uses command-scoped `--allow-remote=root`; the public TGZ and automatic ZIP download were verified through that entry point. This clarifies npm policy and does not replace immutable preview.15 binaries or their recorded source identity.

- Actual native Windows installation flows on r186 covered a fresh target, an owned managed predecessor, original upstream 0.9.29 and 0.9.30 file-state sources, post-install restart, and deliberate candidate failure with source recovery. Synthetic fixtures are distinct from the owner's live r187 production cutover and viewer-stream qualification. The final public packaging reuses those checks for unchanged installer/runtime inputs; it does not relabel them as a newly repeated installation matrix. A managed-upgrade controller's initial restored-service read failed during startup, with a later actual MCP read succeeding; its configuration hash comparison was not completed.
- The pinned patched iii 0.22.1 binary passed 20 synthetic recovery cases, including forced process-crash boundaries through the real StateModule. Its snapshot compatibility and bounded viewer-stream recovery were checked separately. This does not certify Windows power-loss or disk-failure recovery, Redis/Docker adoption, every upstream operation or other PCs.
- Pre-publication live graph inspection verified current capture progress, no queued/retrying/dead capture items, no pending/deferred graph sessions in the visible session inventory, and source expansion for sampled graph provenance. Canonical totals include archived/retained sources and differ from visible query totals. A sample does not establish whole-graph semantic correctness.
- Local Qwen remains graph-only; general summaries, consolidation, reflection and compression remain disabled. AdGuard/redirect-driver interoperability and the earlier intermittent post-MCP caller delay remain unqualified. Binaries remain unsigned, and no independent security audit is claimed.

## 0.1.0-preview.14

- Skip nonimproving repeated node paths and construct winning context lazily once, preserving the strongest-candidate rule without repeated observation allocations.

- Retain the strongest complete candidate per observation across graph entity and chunk seeds. A weak first path no longer suppresses a later direct match or shorter expansion; context and provenance follow the winning candidate. Input-chunk exclusion and canonical project/visibility guards remain unchanged.
- Add focused regression cases for both seed orders, direct/shorter matches, provenance/context replacement, deduplication and result limits.
- Expand English, Korean and Japanese descriptions of retrieval, filtering, derived indexes, Qwen scope and validation limits. Correct stale prebuilt installation links and Japanese tool/endpoint counts.
- Keep the unresolved post-MCP caller delay separate from graph ranking; no claim that this release resolves that intermittent latency.

## 0.1.0-preview.13

- Read only the required canonical keyword head when no semantic or graph channel and no reranker can change its rank; continue past invalid or out-of-scope candidates.

- Preserve exact watchdog timestamp identity after PowerShell 7 JSON date conversion so authenticated graceful stop remains compatible with Windows PowerShell 5.1.

- Preserve normal sessions without rewriting or auditing an already absent capture turn; retain audited actual clears and response attribution.

- Keep lesson recall read-only instead of rewriting the entire file-backed audit scope for each search; retain mutation audits and existing audit history.

- Store the derived keyword snapshot with numeric document and term references; retain v2 snapshot reads, posting order and scores.
- Avoid repeating canonical completion reads when a freshly locked session is already complete, and read the graph reset epoch once per backlog eligibility scan; retain per-session completion and digest validation and fresh epoch checks before writes.

- Read the agent owner once per native source drain and refresh it on the next invocation; preserve ownership filters, discovery and bounded sweep progress.
- Preserve native source validation while skipping durable session rewrites when the verified capture checkpoint and canonical count are unchanged.

- Run independent keyword, vector and graph candidate reads concurrently within the same request while retaining canonical filtering and fusion order. — 2026-10-07

- Reuse verified compact-search results and update derived Korean vocabulary and
  document lengths incrementally after individual observation changes.
- Fuse word and Hangul syllable-bigram ranks for multi-term Korean queries from
  existing postings; bound prefix-variant rarity by the literal query term's
  document frequency. Preserve canonical tokens and read compatibility with v2 snapshots.
- Scale automatically inferred entity graph weight by query-term coverage;
  explicit entity hints and vector-based graph expansion retain their weight.
- Reuse canonical observations and session metadata within each search request,
  limit final enrichment to returned candidates, and skip edge traversal when
  no eligible graph entity matches. Preserve project, speaker, archive and
  ambient-source filtering.

- Coalesce backlog execution until its server handler finishes, even when the caller times out.
- Defer automatic graph extraction and index repair while the graph writer is busy; preserve pending observations and resume through existing events and timers.
- Retry a deferred index repair on the next health cycle without classifying contention as a failed rebuild.

- Count each query term's strongest prefix match once per document and exclude
  prefix bonuses when that document already matches the exact term. This prevents
  variant-heavy documents from displacing more relevant historical originals.

- Infer missing memory projects only when every cited session resolves to the
  same project. Fail before writes on session-read errors, leave mixed or missing
  provenance ambiguous, and report only safe migration candidates as fixable.

- Permit memory imports to cite live sources in sessions that contain recoverable
  observations while retaining protected-target, deleted-source, recovery-metadata
  and replace-import rejection before writes.

- Derive low-weight Korean syllable-bigram candidates from the existing keyword
  vocabulary without changing canonical tokens. Cap
  partial contributions below existing exact contributions and refresh the derived
  cache after index mutations. This improves inflection coverage; it does not
  translate English identifiers or resolve ambiguous historical-session queries.

- Preserve ambient-looking XML inside Markdown fenced/inline/indented code and
  block quotations in both capture and stored observation visibility. Continue
  excluding actual ambient blocks outside those literal regions.

- Algorithm review considered lexical/hybrid retrieval, filtered ANN, selective
  classification, provenance, temporal graph memory, duplicate resolution, context
  construction and retrieval/factual evaluation. Adopt only the above local changes.
  Korean multi-representation retrieval provides the bigram rationale
  ([NTCIR-5](https://research.nii.ac.jp/ntcir/workshop/OnlineProceedings5/data/CLIR/NTCIR5-CLIR-NaS.pdf));
  its reported combined-system results do not establish this adapter's gains.
  Keep predicate eligibility before limits ([ACORN](https://arxiv.org/abs/2403.04871)),
  originals alongside derived facts ([LongMemEval](https://arxiv.org/abs/2410.10813)),
  and source/current-state distinctions ([Zep](https://arxiv.org/abs/2501.13956)).
  No new embedding/reranking model, graph community store, automatic deletion,
  inferred time filter or evaluation framework is justified by these papers alone.

- Reclaim replay-import test fixtures in their existing teardown and remove the
  stale fixed-count acceptance flag from optional physical recovery evidence.
  Keep the test runner result and per-case process evidence authoritative.

- Match numeric keyword terms exactly so ordinal queries such as `2차` do not
  accumulate unrelated scores from year and timestamp prefixes. Word and
  identifier prefix search remains available.

- Preserve fused retrieval score order instead of applying a three-hit session
  quota. Higher-ranked originals from the same conversation remain eligible in
  manual search and automatic recall.

- Index the displayed spelling of bare Markdown-escaped underscore identifiers
  alongside their original tokens. Literal Windows path queries remain available;
  absolute drive and UNC paths are not joined into identifier aliases.

- Remove the unpublished bulk LLM backfill shell helper, which has no supported
  CLI, CI, documentation or release consumer. Keep the registered import,
  summary and consolidation APIs and portable provider behavior.

- Remove the unused reranker availability getter and its getter-only test.
  Retain actual reranking and unavailable-provider fallback tests.

- Remove the unregistered session-stub migration graph preflight and its
  helper-only assertion, retaining the semantic graph provenance/cursor test
  and supported lifecycle reconciliation. Remove seven private, unreferenced
  type declarations; stored records and exposed tool/REST schemas are unchanged.

- Correct the memory-slots environment example to the boolean value consumed
  by the existing parser, and align the documented full MCP count to 58.

- Reclaim the existing runner's own empty temporary test home at process exit.
  Non-empty or unavailable homes remain in place with their path reported.

- Remove ten unconnected input schemas and the unused context scoring helper,
  along with twelve tests of those unused definitions. Preserve runtime
  compression/summary output validation and scoring; exercise the existing
  generic validator against its actual compression output schema.

- Remove eleven unused internal exports and their private remnants after checking
  source, dynamic imports, adapters, tests and documentation. Quiet startup
  logging no longer retains an unread buffer; verbose output is unchanged.
  Keep actual diagnostic/remove paths, CJK segmentation, metric recording,
  embedding setters and the required test accessors. Remove the environment
  example for the unused standalone-mode flag.

- Remove the unused dotenv production dependency and its lockfile entries.
  Configuration already reads environment files through the existing parser
  in config.ts; retain the parser and its configuration precedence behavior.

- Remove the unused environment-example checker. It is outside CI, package
  scripts and release inputs; it fails on Windows paths and mistakes unrelated
  string-array constants and host variables for user configuration. Keep the
  existing skill/configuration reference generation and supported build checks.

- Remove the unregistered vector migration helper and its helper-only tests.
  The published entry points already rebuild indexes through the canonical
  candidate/publication path in search.ts; retain dimension validation tests.

- Preserve shallower weighted graph routes when a stronger route uses more hops.
  Entity recall and chunk expansion retain every reachable node within the hop
  limit while choosing the lowest-cost valid path for each returned node.

- Resolve shared graph observation provenance through existing indexed session
  locations before scanning source sessions. Verify the canonical observation,
  retain project/agent/speaker visibility and fall back when a hint is stale or
  absent from graph provenance; no graph candidate is accepted from the index alone.

- Cancel local Qwen requests when worker shutdown begins, including streamed
  canary and graph responses. Drain the existing graph handler and release its
  lease while leaving unfinished observation cursors eligible for restart.
  This prevents inference from consuming the Windows graceful-stop deadline.

- Record unpublished index shards in the existing manifest cleanup list before
  writing them. Preserve the current search snapshot and legacy first-save data
  across interruptions, then reclaim incomplete generations on the next save.
  Physical engine crash tests cover interrupted first saves and replacements.

- Read managed audit history through bounded StateModule pages, retaining only
  the newest filtered results. Whole audit history no longer crosses one SDK
  WebSocket frame; the initial row-count cutoff also bounds a growing ledger scan.

- Pin an iii-sdk 0.11.2 disconnect patch: reject interrupted RPCs immediately,
  discard their unsent requests instead of replaying them, and let uncertain
  canonical writes enter the existing durability recovery path. Direct socket
  tests cover cancellation, fresh calls after reconnection and no mutation retry;
  release smoke verifies that both deployed SDK entry points match the tested patch.

- Deploy the validated workspace lockfile instead of re-resolving production
  dependencies through legacy deploy. Release smoke rejects direct dependency
  version or availability differences from the tested source environment.
- Repeat bounded native source discovery independently of long capture sweeps;
  ingest newly created, initialized or relocated sources in the discovery batch
  without resetting the fair capture cursor or continuously rescanning idle sources.
- Relocate an established original after host working-directory changes using
  exact source identity, file identity and cursor anchors. Preserve the original
  project/capture scope; unowned sessions, changed originals and ownership conflicts
  still require reconciliation.
- Distinguish absent native source files from other read failures in canonical
  capture diagnostics and whole-source liveness. Preserve attention, source
  provenance and retry behavior without assuming deletion or data loss.
- Retire explicitly archived sessions with confirmed absent source files from
  automatic capture; keep their originals and archive counts, and resume checks
  on restore. Other archived sessions and read failures retain their behavior.
- Document cloud conversation exports, durable summaries and native session
  identities separately; preserve the actual saving conversation's provenance.

## 0.1.0-preview.12 — 2026-10-01

- Normalize Windows child environment keys before overriding PowerShell module paths,
  preventing duplicate-case inherited keys from hiding native utility commands.

- Coalesce slow index saves into one running and one pending generation; retry
  quiet failures at most three times and preserve required-save error reporting.
- Reconcile restored nonempty search indexes from canonical rows. Publish complete
  rebuild candidates with concurrent additions/deletions merged; retain the live
  generation on failed reads or cancellation. Preserve compatible existing vectors
  during startup reconciliation and report readiness after complete publication.
- Count acknowledged original deletions before ancillary cleanup, continue independent
  cleanup steps, and disclose image/access/index persistence failures separately.
  Keep source, graph, archive and primary-delete failures strict and audited.

- Selectively backport upstream snapshot read-failure protection and pagination
  total floors, weight-zero graph retrieval exclusion, and HTTP 413 export refusal.
  Preserve managed graph locks, provenance and exact query indexes.
- Keep the first five-second index-save reservation under continuous writes; schedule
  completed live additions and late vectors without newly checkpointing unfinished
  bulk rebuild chunks. Preserve existing index generations and strict flush behavior.
- Record all 26 upstream main changes and remaining compatibility candidates in the
  Windows/Codex upstream review; engine, data layout and installed version stay pinned.

- Accept validated plugin mentions in Codex user display mirrors while retaining
  canonical text identity and fail-closed handling of unknown content.
- Apply LocalAI's background hold to every local-Qwen probe/extraction entrypoint
  without launching Qwen. Keep historical transport errors distinct from current
  holds; preserve graph cursors and report unrelated failures normally.
- Resolve demonstrative follow-ups against the preceding final answer as a
  bounded, unverified topic locator; current user requirements remain authoritative.

- Discover automatic recall with compact source metadata, then expand bounded
  original observation/session pairs in their exact source projects. Preserve
  established user constraints and later corrections, whole narratives or
  explicit expansion pointers, and adaptive estimated-token budgets. Missing
  subjects and partial retrieval remain explicit; optional output cannot erase
  successful recall. Conditional automatic hybrid fallback skips vector scans
  above 4,096 entries and graph/provider reranking, reports degraded channels,
  and never starts Qwen. Manual defaults and stored originals remain unchanged.
- Search response budgets skip oversized items and continue to later affordable
  originals without changing their content; compact results include source role.

- Ignore only valid session-end-only legacy rows during timeline enumeration;
  retain their source data and reject conflicting declared identities. Do not
  allow an incomplete historical session marker to disable unrelated recall.

- Preserve the concrete same-conversation subject and intervening latest user
  qualifiers when short follow-up requests ask to proceed, analyze or create a
  goal. Reject stale recall-plan subjects and trim duplicate hook/native prompts.
  Current user corrections continue to take precedence over historical context.
- Ignore the exact empty host page-open event without excluding a real user
  session. Keep unrelated or content-bearing events outside this exception.
- Bound timeline reads by native state pages and serialized response bytes,
  preserving complete originals, stable ordering, exact project boundaries and
  explicit offset/continuation metadata. Report changed sources or an original
  that cannot fit rather than truncating its content or claiming a complete read.
  Local runtime revision r131 retains upstream 0.9.29 and data contract 4.

- Reconcile image-read failure displays without changing canonical source text:
  a separate host diagnostic, attachment header, exact image path and matching
  same-turn display must agree. Consume each primary at most once, including
  source-hold review and restartable cursor reads.
- Recover uniquely corresponding legacy user hooks when hook and native record
  timestamps differ by more than five seconds in either direction. Require the
  complete inventory, proven absence of alternate source files, original hook
  provenance and unique source/capture claims. Preserve IDs, timestamps and
  origin; repeated text, conflicting provenance and protected records remain
  unresolved. Image display recovery restores the exact canonical diagnostic
  through the audited initialization path. No timeout increase or graph wait.
- Require evidence handling on normal user turns, including fresh and projectless
  questions. Retrieve new scope, or validate originals already expanded in the
  same uncompacted conversation through official project-scoped expansion.
  Reuse source references without repeating their bodies; no separate cache.
- Resolve omitted follow-up subjects to the actual recent user task. New details,
  corrections and current-state requests require fresh evidence; latest user
  instructions always take precedence. Do not equate candidate matches with
  verified requirements or source stability with model understanding.
- Avoid unconditional historical searches after sufficient local user-original
  candidates. Preserve local evidence on optional history failure, report the
  missing scope and hold dependent decisions while allowing independent work.
  Preserve explicit per-turn bypass and immediate stop requests.
- Retrieve historical user originals and other source-labelled records across
  projects; match concrete identifiers inside hostnames and exclude attachment
  transport headers from recall queries. Keep the shared deadline and independent
  capture-reconciliation behavior. No graph completion wait or Stop retry loop.

## 0.1.0-preview.11 — 2026-09-25

- Page large graph write intents instead of sending their combined index shards
  in one engine frame. Preserve source/precondition checks, durable commit
  ordering and idempotent recovery across staging, application and cleanup.
  Managed data contract 4 prevents older runtimes from opening the new intent
  format; reverting requires a matching pre-upgrade data backup.
- Use one hook work deadline shared by recall, capture, graph and curation.
  A lightweight graph-statistics read scales the base 12-second prompt budget
  with node-plus-edge count, up to 60 seconds; the registered host timeout is
  65 seconds. Individual retrieval budgets scale with it. This is a ceiling,
  not an added delay. Keep recalled evidence when capture is unconfirmed.
- Run original-text recall and capture before graph/curation work, serialize
  the two heavy graph reads and cap observation-fetch concurrency at four.
  Once the shared deadline expires, do not dispatch more auxiliary requests.
- Bound indexed graph walks before canonical hydration, including high-degree
  roots. Partial walks carry explicit incomplete totals/inventory warnings.
  Dense node pages hydrate at most 1,000 page edges; exact edge inventory
  pagination remains available for complete enumeration.

- Support project registry v4, including registered nested Git repositories.
  Resolve parent ownership independently of entry order and reject conflicting
  cutover states, path traversal, reparse points and noncanonical Git roots.
  This restores both source discovery and prompt/stop hooks on v4 workspaces.
- Treat Codex `configuration_update` response items as non-conversation settings
  so capture continues without importing them as user requirements. Unknown
  record types still stop the cursor for review.
- Recover partially populated `source=unknown` index rows only when their
  nonempty working directory matches the verified original header. Conflicting
  paths and unsupported identities remain unknown; the Codex index is unchanged.

- Keep a successful current-project recall while also looking for original user
  evidence across historical project scopes. Recent assistant summaries no longer
  suppress that lookup. `memory_recall` and REST search accept `sourceKind` to
  select user or assistant observations before candidate limits, while preserving
  archive visibility and project/agent access boundaries.
- Use keyword retrieval for automatic recall instead of repeating hybrid graph
  traversal already covered by graph context. REST `searchMode: "keyword"`
  retains canonical visibility checks; ordinary searches keep hybrid retrieval.
- Label automatic excerpts as user or derived evidence with their source dates
  and IDs. Preserve current evidence, prefer newer user corrections among the
  retrieved originals, and state that the current user request wins. The total
  hook context keeps its 2,300-character normal cap and can use up to 2,800 only
  when distinct relevant user originals need the extra room. No model call or data
  migration is added. Retrieval remains bounded and is not a guarantee of complete history
  or model compliance.

- Close graph query index updates for empty extraction batches and merge-only
  changes outside the top-degree snapshot. Those cases previously left exact
  graph search unavailable until an explicit rebuild.
- Managed health checks detect an unavailable graph index and request one
  bounded, serialized rebuild using the existing recovery operation. Failed
  attempts remain visible and retry after five minutes. Reads stay bounded,
  canonical records and archive decisions are preserved, and no model is needed.
  When a clean snapshot agrees with canonical totals, repair only query shards;
  avoid rewriting every name, degree and relationship lookup on startup. Full
  rebuilds also cap concurrent lookup writes at the existing index I/O bound.
- Mark fallback graph totals as inexact, including empty fallback results.

## 0.1.0-preview.10 — 2026-09-23

- Recognize captured Codex working-directory transitions without changing the
  session's project ownership. Preserve source identity and archive-move checks.
  Recover placeholder index entries only from verified original headers, and
  treat missing sources with no conversation evidence as pending creation.
  Missing used sources and unverified metadata remain visible as issues.
- Allow a bounded 60-second engine cold start when loading persisted state, and
  keep update readiness within a 150-second overall window. Confirm stopped
  partial starts even when no worker identity was created; never restore files
  while a recorded process remains alive.
- Capture final answers from verified agent-created Codex tasks whose initial
  request arrives as a delegation tool result. Preserve internal-turn exclusion
  and let these tasks advance beyond a tool-only first discovery window. Keep
  prior reviewed-final provenance when the same exact source is now eligible.
- Exclude archived memories from the `recall_context` prompt before its
  bounded latest-memory feed, while preserving live results and fail-closed
  archive reads.

## 0.1.0-preview.9 — 2026-09-21

- Separate the engine's caller metadata from archive business inputs so real
  inspect, candidate, list, archive and restore requests reach their handlers.
  Public REST/MCP requests still reject unknown fields and caller-supplied
  metadata; exact-project ownership and preview evidence remain required.

- Rebuild large graph search indexes through bounded pages from the managed
  StateModule, preserving canonical nodes, relationships and source provenance.
  Missing page support, oversized records, inconsistent inventory and interrupted
  writes fail explicitly; a partial derived index cannot claim exact completion.
  Portable engines retain their whole-response safety limit.

- Measure managed Windows health CPU usage against available processor capacity,
  retaining the original core-equivalent measurement in the response. A busy
  core alone no longer rejects startup or MCP readiness on a multicore host;
  event-loop, connection and sustained capacity thresholds remain enforced.

- Measure managed Windows memory pressure against the configured V8 heap
  capacity while preserving the raw `heapUsed`, `heapTotal`, and RSS readings.
  Portable profiles retain the existing committed-heap denominator.

- Resume unfinished native capture sweeps through bounded serial batches instead
  of waiting one minute for every eight sessions. Stable source ordering prevents
  hook checks from postponing a partially read conversation. Progressing large
  sources continue through the existing canonical cursors, while incomplete tails
  and failures return to ordinary polling. Health distinguishes a completed sweep
  from individual batch activity; no separate queue or Qwen launcher is added.

- An explicit, version-checked source review can preserve an unmatched user
  display item as a source hold while collecting later genuine primary messages.
  The held item's source and completion fingerprints remain visible; it never
  becomes a fabricated observation. Future unknown items still block capture.
  Held sessions use capture/cursor version 2, which older readers reject, and
  transfer preserves the hold while requiring local source reconciliation.

- Explicit native initialization can retain unresolved legacy captures without
  blocking confirmed source messages. Existing contents and IDs remain intact,
  health reports unresolved counts, and ambiguous individual forget stays blocked.

- Reconcile supported normal Codex history from the native thread index and
  message identities. Bounded discovery and incremental capture recover missed
  hooks while preserving distinct repeated messages, excluded host/subagent
  traffic, proven ownership, and supported fork/continuation boundaries. Ambiguous,
  missing or unsupported sources remain explicit instead of claiming completion.
  Preserve native source identity across proven in-thread cwd changes. Complete
  source history can verify an existing canonical cwd without moving its project,
  observations or graph provenance. Existing captures omitted from a later native
  source generation can retain an exact earlier source path after same-session,
  full-content and unique-correspondence checks; current replay boundaries and
  existing IDs stay intact. Initialization, restart, source relocation,
  ownership reconciliation and transfer retain the same binding checks.

- Preserve user requests following complete marked browser/UI context blocks.
  Native replay, session visibility and first-prompt summaries now agree on the
  remaining user text; internal-only and incomplete host payloads stay excluded.

- Explicit full-inventory reconciliation can link multiple proven captures of
  one native message while preserving every observation ID and full source body.
  Linked duplicates remain compatible with archive/restore and future capture;
  partial forget refuses to leave a surviving copy or an orphaned source link.
  Managed data contract 3 prevents an older runtime from ignoring these links.

- Recover interrupted raw captures and verified legacy text transformations in
  place, preserving observation IDs, image data, provenance and index retry.
  Exact native evidence can restore a truncated synthetic answer, a missing
  terminal LF or image-wrapper serialization. Legacy prompts that differ only
  by stripped ASCII boundary whitespace, including exact 400-character synthetic
  truncation, can be restored from a unique nearby native source. Internal
  whitespace, competing messages and protected records are not normalized. Existing final answers excluded
  from normal capture can retain their source provenance without collecting new
  internal responses. Preview and inspection preserve ambiguous and protected
  records as unresolved instead of guessing their source.
  Restore legacy timestamps that lost their UTC designation and fractional
  seconds only when native calendar fields, the complete body and unique source
  correspondence prove the original instant.
  Reconcile historical recovery records whose content-part assembly added
  image or blank-part separators only when their deterministic observation ID,
  exact source turn/time and complete stored-body digest prove the old encoding.
  Adopt delayed final-response captures when the exact turn and complete answer
  prove a unique native source, preserving the original collection time. Restore
  user prompts truncated by the upstream 400-character synthetic compressor only
  when its complete encoding, original type/confidence and unique source agree.
  Preserve already deleted, content-free legacy observation rows as lifecycle
  metadata instead of treating them as uncaptured conversations. Surviving
  content, restored rows and source-bound protected rows remain blocked.
  Reconcile historical user imports identified by a displayed message item only
  after complete native history proves its unique primary message, matching
  turn and full unchanged body. Preserve the original observation and collection
  time, and report the adoption separately without collecting display duplicates.

- Track graph completion per source observation, including valid zero-node
  results and older gaps. Recover interrupted canonical graph assignments and
  deletion through the existing StateModule store and writer coordination; do
  not substitute a second graph database or advance failed work as complete.

- Require the pinned downstream iii-engine 0.11.2 durability patch for managed
  writes. Confirm file persistence before recording completion and fence writes
  after uncertain outcomes. The patch and build identity are shipped with the
  engine's Elastic License 2.0; this is not an official upstream engine binary
  or a guarantee against every storage-device or power failure.

- Add reversible, exact-project archive inspection and lifecycle operations in
  the canonical store. Preserve original IDs, relationships and provenance,
  apply shared visibility across ordinary readers and backup/restore, and keep
  explicit forget separate. Retention/TTL candidates are read-only previews;
  this release does not activate automatic archiving. Legacy mesh exchange that
  cannot preserve archive state fails explicitly rather than re-exposing it.

- Preserve capture exclusions, archive state and graph completion provenance
  through supported export/import and snapshots. Managed data contract 2 rejects
  unsafe downgrade and prevents automatic predecessor restart after candidate
  startup or contract transition failure. A compatible data backup is required
  for a deliberate downgrade; the installer's code/config backup is insufficient.

- Apply canonical project/agent scope before search candidate limits, preserve
  durable-memory ownership and compact/expanded lookup, and retain bounded reads.
  Hidden Codex windows no longer imply desktop exit or stop normal capture.

- Search the current project before automatic cross-project recall, preserve
  source IDs/timestamps and deduplicate scoped results. Short follow-ups can
  reuse a recent topic from the same source session within the existing lookup
  budget. Candidate searches use the existing non-reinforcing
  access option so unused results do not affect retention. Local read failures
  do not broaden scope, and fallback queries share the existing retrieval deadline.

- Keep failed native-capture index saves pending for retry, and make repeated
  indexing of the same observation preserve document lengths and search terms.
  Repair legacy relative working directories only when the exact native source
  and thread index agree. Existing protected empty observations remain untouched
  when their ownership is already correct; incomplete legacy session metadata
  no longer interrupts otherwise valid context reads.

- Avoid rewriting an already committed BM25/vector snapshot for unchanged or
  overlapping flush requests. Native capture still requires successful storage,
  failed saves remain retryable, and intervening changes are persisted in order.
  Reindexing unchanged observations preserves snapshot and search tie order.
  Previous-shard cleanup stays sequential with one audit containing every target
  and deletion outcome; persisted formats and canonical data are unchanged.

- Reuse graph traversal adjacency across matching entities and yield between
  traversals to reduce blocking during broad recall, while preserving candidate
  scope, ordering and provenance. Treat incomplete graph snapshots as degraded
  results. Label recalled decision excerpts with their source time and require
  verification before treating historical claims as current facts.

- Surface managed native-reconciliation and known graph-extraction problems in
  the existing health/liveness diagnostics and Codex hook warnings. Retain
  discovery issues across partial passes, distinguish ordinary Qwen yield from
  extraction errors, and keep capture failures visible without blocking the
  user's Codex work. A recent successful batch never claims whole-corpus or
  graph completion. Repeated unchanged diagnostic warnings are suppressed within
  the worker lifetime; status/issue-count changes can notify again. Ordinary
  health checks do not consume notifications, and no second queue or data store
  is created. A notification attempt does not prove human receipt.

## 0.1.0-preview.8 — 2026-09-12

- Preserve forward and bootstrap-backfill progress when explicitly extracting
  older observations. Compare official timestamp/ID order against the current
  cursor under the existing session lock; unsorted inputs cannot rewind it.
  Historical provenance is still extracted, and genuinely unprocessed tails
  remain pending. Unknown cursor positions are preserved for explicit repair.

- Reopen graph processing when an import writes observations beyond an existing
  session's processing cursors. Notify the existing scheduler after exclusive
  import access ends. Preserve capture metadata, graph cursors, complete backup
  restores, duplicate-only imports and count-only repairs. Disabled extraction
  remains disabled; a failed wake notification does not fail a committed import.

- Preserve bounded stall evidence before the existing Windows runtime recovery.
  A diagnostic worker thread records function/state-operation names and timings,
  main-loop heartbeat age, and memory counters without inputs, values, keys,
  credentials or error text. The daemon retains an incident with owned process
  CPU/memory and thread wait states, even when the main loop cannot respond.
  Missing diagnostics never prevent recovery; no additional watchdog is added.
  Reserve completion capacity when admitting diagnostic traces so an overloaded
  queue cannot permanently fill the active list with completed work. Preserve
  fixed MCP handler names and warn once, without sensitive error details, when
  the diagnostic thread or its file output fails.

- Recalculate session observation counts from stored rows after import, including
  skipped existing sessions and empty observation buckets used for count repair.
  Preserve existing metadata with field-only count updates. Run imports under
  the existing exclusive observation lifecycle; refuse active writers before
  mutation and settle every started chunk write before releasing the boundary.
  Failed skip lookups for sessions or observations no longer allow overwrites.

- Recover a live but unresponsive Windows worker after three consecutive
  lightweight checks. Honor authenticated stop requests through bounded,
  identity-checked cleanup. Preserve the existing watchdog, runtime data and
  upstream dependency versions.

- Follow [upstream AgentMemory's dependency version](https://github.com/rohitg00/agentmemory/blob/main/package.json):
  retain iii-sdk 0.11.2. PR #9's proposed 0.23.0 fails type checking because it
  removes the ISdk API used by this source. Review future minor/major SDK
  updates against upstream and bundled-engine compatibility before adoption;
  patch updates and other dependencies remain eligible for Dependabot review.
- Use Dependabot's automatically created default labels instead of custom
  labels that were absent in this repository. No runtime dependency, installed
  release or memory data changes are included.

## 0.1.0-preview.7 — 2026-09-09

- Clear the startup retry restriction after both conditional Qwen startup and
  its provider probe succeed. Newly eligible work after normal idle shutdown can
  start again; failed startup, failed readiness and host refusals keep the
  15-minute backoff. Keep the five-minute idle policy and ownership guards.
- Reject existing-install workspace changes that would disconnect a working
  LocalAI launcher before cutover. Report transport cause codes and loopback
  endpoints, and identify missing automatic-start integration separately.
- Follow canonical decision successors in bounded graph recall, retaining
  source-project boundaries and history; abstain on failed, incomplete or cyclic
  successor expansion instead of presenting an obsolete decision as current.
- Add restart-after-idle and failure-backoff regressions, transport diagnostics,
  installer refusal coverage and successor-recall tests. Preserve compatibility
  version 0.9.29, canonical data, cursors and provenance without migration.

## 0.1.0-preview.6 — 2026-09-09

- Connect eligible graph backlog to the existing Windows LocalAI conditional
  launcher, automatically after observation writes and service recovery probes.
  Reuse the canonical batch selector in read-only mode before cold startup.
- Preserve host manual holds, memory admission, shared GPU ownership and active
  consumer guards. Coalesce startup, back off denied admission for 15 minutes,
  and release only this worker's exact instance after five idle minutes.
- Keep hooks nonblocking and preserve existing graph cursors, fairness, source
  provenance, output-budget blocks and manual curation. No schema migration.
- Add startup, empty backlog, hold, ownership, busy-release and shutdown-race
  coverage. LocalAI remains an optional external host dependency.

## 0.1.0-preview.5 — 2026-09-09

- Require a concrete topic, filename, or identifier before automatically injecting
  recalled memory or graph context. Generic follow-ups and product names alone
  no longer trigger automatic retrieval; explicit MCP search remains available.
- Apply the same relevance condition across projects and graph neighbors while
  retaining source labels, decision replacement history and existing budgets.
- Preserve filenames and digit-leading IDs, handle common Korean particles, and
  avoid substring matches such as RAM/program. Lexical matching can still miss
  synonyms or unfamiliar inflections; it is not a semantic relevance guarantee.
- Add nine adapter regression cases covering relevance, history, source labels,
  identifiers, request bounds and failure behavior. No memory schema or provider
  changes are included.

## 0.1.0-preview.4 — 2026-09-09

- Add an independent, dependency-free npm/npx installer launcher with a pinned
  GitHub release archive, size/SHA-256 and manifest/source identity verification.
- Add empty-root first-install preparation and separate explicit activation,
  preserving CurrentUser DPAPI, existing task ownership, hooks and OAuth setup.
  Existing-install updates continue through the protected cutover/rollback path.
- Package physical hoisted runtime dependencies for ZIP delivery, require clean
  source identity, and retain upstream notices and the iii engine's Elastic
  License 2.0 in both distribution and installation.
- Add launcher, tamper, extraction, and isolated first-install regression tests.
  Preparation is exercised locally; task activation is validated with isolated
  mocks and refusal cases, not an additional live service on the qualification PC.

## 0.1.0-preview.3 — 2026-09-09

Source-only prerelease collecting the changes on main since the published
preview.1 GitHub release, including the preview.2 source line below.

### Added

- New committed observations wake the existing semantic graph backlog scheduler,
  so arrivals while Qwen is already ready need not wait for a readiness event or
  the 15-minute recovery probe. Rejected and duplicate observations do not wake
  it; wake failures preserve successful observation storage.
- Updated English, Korean, and Japanese guides and the agent installation runbook
  with graph timing, verified-decision curation, host-owned Qwen startup boundaries,
  pinned source evaluation, and immutable-revision update instructions.

### Fixed

- Fixed managed hooks rejecting a version 3 project registry that uses
  `relocation_ref`. Resolve exact batch destinations and declared nested Git
  roots while preserving cutover, retained-source, and canonical-path checks.
  This prevents unrelated reference entries from breaking normal turn capture.

- Reconciled the public development branch with the later local recovery and
  provenance fixes. Restored bounded graph queries, strict graph XML parsing,
  neutral MCP retrieval, session lifecycle serialization, and Qwen readiness
  event drains without replacing the canonical iii data store.
- Kept r80 cursor-tail completion, approval-review exclusion, exact capture-turn
  matching, recoverable empty observations, and explicit edge retirement/restore.
  Provenance edits now maintain the restored query index; derived graph writes
  also reject references to recoverably deleted observations.
- Kept the local Qwen JSON fallback, adaptive input budget, 32768 output budget,
  and 1200000 ms timeout, while restoring incomplete SSE stream rejection.
- Excluded the historical one-off session-stub recovery/purge migration from
  this source integration: it predates the current protected recovery and
  reference scopes. No live data migration is performed.
- Retained immutable versioned installation targets; the public same-revision
  package replacement path is not adopted. Publication and runtime installation
  remain separate operations.

### Compatibility and preview limits

- Downstream version is 0.1.0-preview.3; package, CLI, MCP, API, plugins, and
  export compatibility remain on upstream AgentMemory 0.9.29. No data schema
  migration is introduced.
- The source surface remains 57 MCP tools, 6 resources, 3 prompts, and 134 REST
  endpoints. The supported Windows/Codex profile activates four managed hooks.
- Source only: no npm publication, signed installer, or binary release asset.
  Public Windows CI verifies source checks; a locally generated installer has
  its own build manifest and requires separate cutover validation.
- AgentMemory does not auto-start Qwen. Optional host startup policies and
  machine-specific GPU/RAM measurements are outside this public repository.
- AI-generated and user-tested; no owner manual source review or independent
  third-party code/security audit is claimed.

## 0.1.0-preview.2 — 2026-08-30

Second public source preview.

### Added

- Opt-in non-reinforcing retrieval for administrative inspection, evaluation,
  reporting, previews, and other analytical scans. Existing clients continue
  to track access by default.

### Fixed

- Removed a redundant session-activity state trigger. On iii 0.11.2, a session
  write and its matching callback target the same worker, so registering the
  callback deadlocks the originating write even when the callback has no side
  effects. Raw and compressed observation events continue to drive the viewer.
- Kept the upstream context implementation while routing REST context and
  session-start handlers to it directly. Re-entering `mem::context` through
  iii from the same worker could deadlock a new session before recall began.
- Serialized semantic graph persistence with the matching session-forget
  lifecycle. A graph extraction that finishes after its source is deleted is
  now discarded, so background work cannot recreate a partially forgotten
  session or advance its graph cursor.
- Streamed loopback Local Qwen graph completions as SSE and reject responses
  that end without the terminal marker. This keeps generation alive past the
  llama.cpp non-streaming disconnect boundary without accepting truncated graph
  output or advancing its source cursor.
- Prevented unknown or concurrently forgotten session-end requests from
  materializing incomplete session rows in iii's file-backed state store.
  Session start, observation, completion, forget, eviction, migration, and
  graph dispatch now share the same per-session lifecycle boundary.
- Added an exact-match, dry-run-first migration for legacy Codex session-end
  stubs. It restores only caller-supplied task metadata and observations with
  deterministic IDs and source-item provenance, rejects ambiguous or conflicting
  rows, and is safe to resume or repeat.
- Added a separate exact-ID, dry-run-first migration for irrecoverable legacy
  session-end stubs that contain no source observations or task identity. It
  refuses the whole batch unless every candidate is the exact two-field shape
  and has zero session, observation, summary, memory, lesson, commit, crystal,
  and graph references; the official apply path is audited and idempotent.
- Reopened semantic graph backlog work whenever a completed session receives a
  new observation. The existing cursor is preserved, so an abrupt shutdown
  before the matching session-end hook can no longer strand an unprocessed tail
  or force previously processed observations to be extracted again.
- Detached the forgotten session and observation provenance from the canonical
  graph while preserving shared nodes and relationships. Only provenance-free
  orphan relationships and then unreferenced nodes are removed; stale indexes,
  concurrent changes, and project mismatches fail closed.
- Added opt-in exact edge pagination to the existing graph query. Stable edge-ID
  ordering, revision checks, and page hydration make duplicates or omissions
  detectable without changing the existing page-local `edges` response.

### Compatibility

- Based on upstream AgentMemory v0.9.29 at commit 2d38daf.
- Package, API, plugin, CLI, MCP, and export compatibility remain on 0.9.29.
- Internal qualification revision r62 is provenance, not the public version.

### Preview limits

- Source release only. No npm package, signed installer, binary release asset,
  or upstream support is provided.
- Native Windows with Codex is the supported downstream host profile.

## 0.1.0-preview.1 — 2026-08-25

Initial public source preview.

### Included

- Native Windows packaging and an owned-install cutover path for Codex.
- Four managed Codex lifecycle hooks: SessionStart, UserPromptSubmit, Stop,
  and SessionEnd.
- Exact-project writes and source-labelled federated recall.
- Optional credential-free, loopback-only local Qwen graph extraction.
- Official AgentMemory memory, lesson, graph, audit, and provenance stores as
  the canonical data lifecycle.
- Sharded exact graph queries with a bounded snapshot fallback that never
  launches a non-cancellable full graph enumeration when the derived index is
  dirty or unavailable.
- English primary documentation with Korean and Japanese entry guides.

### Compatibility

- Based on upstream AgentMemory v0.9.29 at commit 2d38daf.
- CLI and MCP identifiers remain agentmemory.
- Package, API, plugin, and export compatibility remain on 0.9.29.

### Preview limits

- Source release only. No npm package, signed installer, binary release asset,
  or upstream support is provided.
- Native Windows with Codex is the supported downstream host profile.
- Internal qualification revision r32 is provenance, not the public version.
