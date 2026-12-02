import { WorkerMutationLifecycle, bindWorkerMutationLifecycle } from "./worker-lifecycle.js";
import { createWorkerRuntimeShutdown } from "./worker-runtime-shutdown.js";
import { attachRuntimeDiagnostics, executingPackageIdentity } from "./telemetry/runtime-diagnostics.js";
import { registerArchiveFunctions } from "./functions/archive-tools.js";
import { startCodexSourceScheduler } from "./functions/codex-source-backlog.js";
import { resumeGraphWritePlan } from "./state/graph-write-plan.js";
import { registerWorker, TriggerAction } from "iii-sdk";
import {
  hydrateProcessEnvFromFile,
  loadConfig,
  isLocalQwenProfile,
  getEnvVar,
  loadEmbeddingConfig,
  loadFallbackConfig,
  embeddingOptInHint,
  loadClaudeBridgeConfig,
  loadTeamConfig,
  loadSnapshotConfig,
  isGraphExtractionEnabled,
  isAutoCompressEnabled,
  isConsolidationEnabled,
  getConsolidationIntervalMs,
  isContextInjectionEnabled,
  isDropStaleIndexEnabled,
  getVectorBackfillMax,
  isVectorBackfillAllEnabled,
  getAuditRetentionMonths,
  getStateBackend,
  isSessionSweepEnabled,
  isGraphCompactOnBootEnabled,
  getSessionSweepStaleHours,
  getFinalizeIdleMs,
  getAutoForgetIntervalMs,
} from "./config.js";
import {
  createProvider,
  createFallbackProvider,
  createEmbeddingProvider,
  createImageEmbeddingProvider,
} from "./providers/index.js";
import { StateKV } from "./state/kv.js";
import { assertStateReady, waitForStateReady } from "./state/state-readiness.js";
import { VectorIndex } from "./state/vector-index.js";
import { HybridSearch } from "./state/hybrid-search.js";
import { IndexPersistence } from "./state/index-persistence.js";
import { NativeSourceLifecycle, runStartupCleanup, SHUTDOWN_FLUSH_TIMEOUT_MS, settleWithin } from "./shutdown.js";
import { registerPrivacyFunction, withWriteScrubbing } from "./functions/privacy.js";
import { withRegistrationDefaults } from "./runtime/registration.js";

import { registerObserveFunction } from "./functions/observe.js";
import { registerCaptureFunctions } from "./functions/capture.js";
import { registerImageQuotaCleanup } from "./functions/image-quota-cleanup.js";
import { registerVisionSearchFunctions } from "./functions/vision-search.js";
import { registerSlotsFunctions, isSlotsEnabled, isReflectEnabled } from "./functions/slots.js";
import { registerDiskSizeManager } from "./functions/disk-size-manager.js";
import { registerCompressFunction } from "./functions/compress.js";
import {
  registerSearchFunction,
  backfillVectorBacklog,
  isBm25RebuildIncomplete,
  isMemoryIndexReady,
  rebuildKeywordIndex,
  stopKeywordRebuildRetry,
  markKeywordRebuildPending,
  getSearchIndex,
  setVectorIndex,
  setEmbeddingProvider,
  setIndexPersistence,
  setHybridRanker,
  setPendingVectorBackfillCount,
  setVectorBackfillState,
  vectorBacklogPauseReason,
} from "./functions/search.js";
import { registerContextFunction } from "./functions/context.js";
import { registerSessionIndexMaintenanceFunction } from "./functions/session-index-maintenance.js";
import { rebuildSessionIndexIfStale } from "./state/session-index.js";
import { registerSummarizeFunction } from "./functions/summarize.js";
import { registerMigrateFunction } from "./functions/migrate.js";
import { registerFileIndexFunction } from "./functions/file-index.js";
import { registerConsolidateFunction } from "./functions/consolidate.js";
import { registerPatternsFunction } from "./functions/patterns.js";
import { registerRememberFunction } from "./functions/remember.js";
import { registerEvictFunction } from "./functions/evict.js";
import { registerRelationsFunction } from "./functions/relations.js";
import { registerTimelineFunction } from "./functions/timeline.js";
import { registerSmartSearchFunction } from "./functions/smart-search.js";
import { registerRecentSearchesSweepFunction } from "./functions/recent-searches-sweep.js";
import { registerSessionSweepFunction } from "./functions/session-sweep.js";
import { FINALIZE_TICK_MS, registerSessionFinalizeFunction } from "./functions/session-finalize.js";
import { registerProfileFunction } from "./functions/profile.js";
import { registerAutoForgetFunction } from "./functions/auto-forget.js";
import { registerExportImportFunction } from "./functions/export-import.js";
import { registerEnrichFunction } from "./functions/enrich.js";
import { registerClaudeBridgeFunction } from "./functions/claude-bridge.js";
import { registerGraphFunction } from "./functions/graph.js";
import { bindExplicitLocalQwenGraph } from "./functions/local-qwen-graph-registration.js";
import { registerGraphIndexMigrationFunctions } from "./state/graph-index-migration.js";
import { GRAPH_COMPACT_BOOT_DELAY_MS, runGraphCompactOnBoot, setGraphCompactBootDisabled } from "./functions/graph-compact-boot.js";
import { registerGraphImportFunction } from "./functions/graph-import.js";
import { createLocalQwenLifecycle } from "./providers/local-qwen-lifecycle.js";
import {
  registerSemanticGraphBacklogFunction,
  startSemanticGraphBacklogScheduler,
} from "./functions/semantic-graph-backlog.js";
import { registerConsolidationPipelineFunction } from "./functions/consolidation-pipeline.js";
import { registerTeamFunction } from "./functions/team.js";
import { registerGovernanceFunction } from "./functions/governance.js";
import { registerSnapshotFunction } from "./functions/snapshot.js";
import { registerActionsFunction } from "./functions/actions.js";
import { registerFrontierFunction } from "./functions/frontier.js";
import { registerLeasesFunction } from "./functions/leases.js";
import { registerRoutinesFunction } from "./functions/routines.js";
import { registerSignalsFunction } from "./functions/signals.js";
import { registerCheckpointsFunction } from "./functions/checkpoints.js";
import { registerFlowCompressFunction } from "./functions/flow-compress.js";
import { registerMeshFunction } from "./functions/mesh.js";
import { singleFlight } from "./functions/status.js";
import { registerBranchAwareFunction } from "./functions/branch-aware.js";
import { registerSentinelsFunction } from "./functions/sentinels.js";
import { registerSketchesFunction } from "./functions/sketches.js";
import { registerCrystallizeFunction } from "./functions/crystallize.js";
import { registerDiagnosticsFunction } from "./functions/diagnostics.js";
import { registerFacetsFunction } from "./functions/facets.js";
import { registerVerifyFunction } from "./functions/verify.js";
import { registerCascadeFunction } from "./functions/cascade.js";
import { registerLessonsFunctions } from "./functions/lessons.js";
import { registerObsidianExportFunction } from "./functions/obsidian-export.js";
import { registerReflectFunctions } from "./functions/reflect.js";
import { registerWorkingMemoryFunctions } from "./functions/working-memory.js";
import { registerSkillExtractFunctions } from "./functions/skill-extract.js";
import { registerSlidingWindowFunction } from "./functions/sliding-window.js";
import { registerQueryExpansionFunction } from "./functions/query-expansion.js";
import { registerTemporalGraphFunctions } from "./functions/temporal-graph.js";
import { registerRetentionFunctions } from "./functions/retention.js";
import { startAuditMigration } from "./functions/audit.js";
import { registerCompressFileFunction } from "./functions/compress-file.js";
import { registerReplayFunctions } from "./functions/replay.js";
import { registerApiTriggers } from "./triggers/api.js";
import { registerEventTriggers } from "./triggers/events.js";
import { registerViewerStreamTriggers } from "./triggers/viewer-streams.js";
import { registerViewerSse } from "./triggers/viewer-sse.js";
import { registerMcpEndpoints } from "./mcp/server.js";
import { getAllTools } from "./mcp/tools-registry.js";
import { getBoundViewerPort, startViewerServer } from "./viewer/server.js";
import { setHttpOriginPorts } from "./http.js";
import { MetricsStore } from "./eval/metrics-store.js";
import { DedupMap } from "./functions/dedup.js";
import { registerHealthMonitor } from "./health/monitor.js";
import { initMetrics, OTEL_CONFIG } from "./telemetry/setup.js";
import { VERSION } from "./version.js";
import type { ProviderRuntimeInfo } from "./types.js";
import { bootLog, bootWarn } from "./logger.js";
import { ensureServerSecret, explicitSecret, secretFilePath } from "./secret-store.js";
import { clearWorkerPidfile, writeWorkerPidfile } from "./worker-pidfile.js";

// #640 + #474: the worker process (this file) is spawned by iii-exec
// inside the engine. When `agentmemory stop` kills only the engine pid,
// this worker can survive (detached spawn, signal not propagated, or a
// wrapper script keeps it running) and reconnects to the next engine as
// a duplicate worker. Write the worker pid alongside iii.pid so
// `agentmemory stop` can reap us too.
function hasGetMeter(
  sdk: unknown,
): sdk is { getMeter: (name: string) => unknown } {
  return (
    typeof sdk === "object" &&
    sdk !== null &&
    "getMeter" in sdk &&
    typeof (sdk as { getMeter?: unknown }).getMeter === "function"
  );
}

let lastUnhandledLogAt = 0;
process.on("unhandledRejection", (reason) => {
  const now = Date.now();
  if (now - lastUnhandledLogAt < 60_000) return;
  lastUnhandledLogAt = now;
  const r = reason as { code?: string; function_id?: string; message?: string };
  console.warn(
    `[agentmemory] unhandledRejection (suppressed):`,
    r?.code ? `${r.code} ${r.function_id ?? ""} ${r.message ?? ""}`.trim() : reason,
  );
});

function resolveWorkerSecret(): string {
  try {
    const { secret, source } = ensureServerSecret();
    if (source === "generated") {
      bootLog(`Generated an API secret at ${secretFilePath()} (mode 0600). Local clients read it automatically.`);
    }
    return secret;
  } catch (err) {
    throw new Error(
      `agentmemory could not create its API secret at ${secretFilePath()}: ${err instanceof Error ? err.message : String(err)}. Set AGENTMEMORY_SECRET explicitly or make the directory writable.`,
    );
  }
}

// Revisions whose release failed while superseding an incremental backfill.
// Shutdown retries; failures stay owned here instead of being dropped.
const unreleasedSupersededRevisions: Array<{ id: string; revision: { release(): void } }> = [];

async function main() {
  // Fold ~/.agentmemory/.env into process.env before anything reads config
  // or raw process.env. Only-if-unset, so real process.env still wins.
  hydrateProcessEnvFromFile();

  const stateDurability = getEnvVar("AGENTMEMORY_STATE_DURABILITY");
  if (stateDurability !== undefined && stateDurability !== "file-flush-v1") {
    throw new Error("Unsupported AGENTMEMORY_STATE_DURABILITY mode");
  }
  const workerLifecycle = new WorkerMutationLifecycle({ managed: stateDurability === "file-flush-v1" });
  return workerLifecycle.run(async () => {
  const config = loadConfig();
  setHttpOriginPorts(() => [config.restPort, getBoundViewerPort()]);
  const embeddingConfig = loadEmbeddingConfig();
  const fallbackConfig = loadFallbackConfig();

  const localQwenGraphOnly = isLocalQwenProfile();
  const capabilities = (getEnvVar("AGENTMEMORY_PROVIDER_CAPABILITIES") ?? "")
    .split(",").map(value => value.trim().toLowerCase());
  const generalProviderConfig = localQwenGraphOnly
    ? { provider: "noop" as const, model: "noop", maxTokens: 0 }
    : config.provider;
  const provider =
    !localQwenGraphOnly && generalProviderConfig.provider !== "noop" && fallbackConfig.providers.length > 0
      ? createFallbackProvider(generalProviderConfig, fallbackConfig)
      : createProvider(generalProviderConfig);
  const graphShutdown = new AbortController();
  const nativeSourceLifecycle = new NativeSourceLifecycle();
  const graphProvider = localQwenGraphOnly
    ? createProvider({
        provider: "local-qwen",
        model: getEnvVar("AGENTMEMORY_LOCAL_QWEN_MODEL") || "auto",
        maxTokens: 2048,
      }, graphShutdown.signal)
    : provider;
  const graphPolicy = localQwenGraphOnly
    ? bindExplicitLocalQwenGraph({ provider: "local-qwen", capabilities }, graphProvider)
    : undefined;

  const embeddingProvider = createEmbeddingProvider();
  const imageEmbeddingProvider = createImageEmbeddingProvider();

  bootLog(`Starting worker v${VERSION}...`);
  bootLog(`Engine: ${config.engineUrl}`);
  bootLog(`Provider: ${config.provider.provider} (${config.provider.model})`);
  if (localQwenGraphOnly) {
    bootLog("Provider capabilities: graph=local-qwen; all other LLM features=noop");
  }
  if (embeddingProvider) {
    bootLog(
      `Embedding provider: ${embeddingProvider.name} (${embeddingProvider.dimensions} dims)`,
    );
  } else {
    bootLog(`Embedding provider: none (BM25-only mode)`);
    const embeddingHint = embeddingOptInHint();
    if (embeddingHint) bootLog(embeddingHint);
  }
  if (imageEmbeddingProvider) {
    bootLog(
      `Image embedding provider: ${imageEmbeddingProvider.name} (${imageEmbeddingProvider.dimensions} dims) — vision-search active`,
    );
  }
  bootLog(
    `REST API: 153 endpoints declared at http://localhost:${config.restPort}/agentmemory/*`,
  );

  const rawSdk = withWriteScrubbing(withRegistrationDefaults(registerWorker(config.engineUrl, {
    workerName: "agentmemory",
    // The adapter's 32K output ceiling is an emergency runaway fuse, not a
    // normal generation target. Keep the invocation layer above Qwen's 20m
    // bound so it never becomes the lower, hidden cutoff that repeats a batch.
    invocationTimeoutMs: 1500000,
    otel: {
      serviceName: OTEL_CONFIG.serviceName,
      serviceVersion: OTEL_CONFIG.serviceVersion,
      metricsExportIntervalMs: OTEL_CONFIG.metricsExportIntervalMs,
    },
    // Explicit worker telemetry metadata. iii-sdk falls back to
    // auto-detection (cwd / package.json name / hostname) when this
    // is omitted, which produces inconsistent values per host —
    // `agentmemory`, `node`, `npm`, occasionally the user's home
    // directory basename. Pinning the value here gives every install
    // the same stable project identifier for downstream attribution
    // and grouping in the engine's metrics + traces output.
    telemetry: {
      project_name: "agentmemory",
      language: "node",
      framework: "iii-sdk",
    },
  })));

  const runtimeDiagnostics = attachRuntimeDiagnostics(rawSdk, {
    file: process.env.AGENTMEMORY_DIAGNOSTICS_FILE,
    runId: process.env.AGENTMEMORY_DIAGNOSTICS_RUN_ID,
    packageIdentity: executingPackageIdentity(import.meta.url),
  });
  const sdk = workerLifecycle.wrap(rawSdk);
  bindWorkerMutationLifecycle(sdk, workerLifecycle);
  if (!process.env["III_COMPOSE_FILE"]) writeWorkerPidfile();

  const stateReadiness = await waitForStateReady(sdk, {
    onWaiting: (error) =>
      bootWarn(`Waiting for the state worker to register state::get and state::list (${error})`),
  });
  assertStateReady(stateReadiness);
  if (stateReadiness.attempts > 1) {
    bootLog(
      `State worker ready after ${stateReadiness.waitedMs}ms (${stateReadiness.attempts} attempts)`,
    );
  }
  const kv = new StateKV(sdk, { backend: getStateBackend(), requireDurability: stateDurability === "file-flush-v1" });
  bindWorkerMutationLifecycle(kv, workerLifecycle);
  await kv.flush();
  await kv.initializeObservationRecovery();
  await resumeGraphWritePlan(kv);
  const secret = resolveWorkerSecret();
  const metricsStore = new MetricsStore(kv);
  const dedupMap = new DedupMap();

  const vectorIndex = embeddingProvider ? new VectorIndex() : null;

  setVectorIndex(vectorIndex);
  setEmbeddingProvider(embeddingProvider);

  const meterAccessor = hasGetMeter(sdk)
    ? (sdk.getMeter.bind(sdk) as (name: string) => unknown)
    : undefined;

  initMetrics(meterAccessor as Parameters<typeof initMetrics>[0]);

  registerPrivacyFunction(sdk);
  const captureLocal = registerObserveFunction(
    sdk, kv, dedupMap, config.maxObservationsPerSession,
    () => semanticGraphBacklogScheduler?.wake(),
  );
  const capture = registerCaptureFunctions(sdk, kv, {
    lifecycle: workerLifecycle,
    restPort: config.restPort,
    captureLocal,
  });
  const bm25Index = getSearchIndex();
  const indexPersistence = new IndexPersistence(kv, bm25Index, vectorIndex, { requireRecoveryPlan: true });
  setIndexPersistence(indexPersistence);

  const loaded = await indexPersistence.load().catch((err) => {
    console.warn(`[agentmemory] Failed to load persisted vector index:`, err);
    return null;
  });
  if (loaded?.bm25) bm25Index.restoreFrom(loaded.bm25);
  let vectorBackfillSince = await indexPersistence.prepareBackfill(loaded, isVectorBackfillAllEnabled());
  if (loaded?.vector && vectorIndex && loaded.vector.size > 0) {
    // Persisted vectors carry whatever dimension the provider had when
    // they were written. If the active provider declares a different
    // dimension — or if the on-disk index contains a mix of dimensions
    // (legacy indexes written before the live-API guard in this PR) —
    // restoring would silently corrupt search: cosineSimilarity returns
    // 0 on cross-dim pairs, so affected observations stop matching
    // anything and recall degrades without an error. Walk every stored
    // vector instead of trusting the first; refuse to load if anything
    // is off.
    const activeDim = embeddingProvider?.dimensions ?? 0;
    const { mismatches, seenDimensions } =
      activeDim > 0
        ? loaded.vector.validateDimensions(activeDim)
        : { mismatches: [], seenDimensions: new Set<number>() };

    if (mismatches.length > 0) {
      const sample = mismatches
        .slice(0, 5)
        .map((m) => `${m.obsId} (dim=${m.dim})`)
        .join(", ");
      const distinct = Array.from(seenDimensions).sort((a, b) => a - b).join(", ");
      const dropStale = isDropStaleIndexEnabled();
      if (dropStale) {
        vectorBackfillSince = await indexPersistence.prepareBackfill(loaded, true);
        for (const [obsId] of loaded.vector.entries()) vectorIndex.markRemoved(obsId);
        if (kv.usesManagedState) await indexPersistence.save({ requireSuccess: true });
        console.warn(
          `[agentmemory] Persisted vector index has ${mismatches.length} of ` +
            `${loaded.vector.size} vectors with the wrong dimension. Active ` +
            `provider (${embeddingProvider?.name}) declares ${activeDim}; ` +
            `dimensions seen on disk: ${distinct}. ` +
            `AGENTMEMORY_DROP_STALE_INDEX=true is set — discarding the persisted ` +
            `vectors. Live observations will rebuild the index over time.`,
        );
      } else {
        throw new Error(
          `[agentmemory] Refusing to start: persisted vector index has ` +
            `${mismatches.length} of ${loaded.vector.size} vectors with the ` +
            `wrong dimension. Active provider (${embeddingProvider?.name}) ` +
            `declares ${activeDim}; dimensions seen on disk: ${distinct}. ` +
            `First mismatched obsIds: ${sample}. Loading would silently corrupt ` +
            `search (cross-dimension cosine returns 0). Choose one:\n` +
            `  - Re-embed the existing index against the new provider, then start.\n` +
            `  - Set AGENTMEMORY_DROP_STALE_INDEX=true to discard the persisted ` +
            `vectors and rebuild from live observations.\n` +
            `  - Switch the embedding provider back to the one that wrote the index.`,
        );
      }
    } else {
      vectorIndex.restoreFrom(loaded.vector, { persisted: true });
      bootLog(
        `Loaded persisted vector index (${vectorIndex.size} vectors)`,
      );
    }
  }

  if (vectorIndex && loaded && loaded.state !== "unavailable") {
    const replay = await indexPersistence.replayPendingLog(embeddingProvider?.dimensions ?? 0);
    if (replay.skipped > 0) vectorBackfillSince = null;
    if (indexPersistence.isRecoveryPaused()) vectorBackfillSince = undefined;
    if (replay.entries > 0) {
      bootLog(
        `Recovered ${replay.added} vectors and ${replay.removed} removals written after the last index save, without calling the embedding provider` +
          (replay.skipped > 0 ? ` (${replay.skipped} entries skipped)` : ""),
      );
    }
  }

  let graphProviderRuntime: ProviderRuntimeInfo | null = null;
  if (localQwenGraphOnly && graphProvider.probe) {
    try {
      graphProviderRuntime = await graphProvider.probe();
      bootLog(
        `Local Qwen runtime: model=${graphProviderRuntime.model}, context=${graphProviderRuntime.contextTokens}, input-cap=${graphProviderRuntime.maxInputTokens}`,
      );
    } catch (error) {
      bootLog(
        `Local Qwen capability probe deferred: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  registerImageQuotaCleanup(sdk, kv);
  registerVisionSearchFunctions(sdk, kv, imageEmbeddingProvider);
  if (isSlotsEnabled()) {
    registerSlotsFunctions(sdk, kv);
  }
  registerDiskSizeManager(sdk, kv);
  registerCompressFunction(sdk, kv, provider, metricsStore);
  registerSearchFunction(sdk, kv, graphShutdown.signal);
  const readContext = registerContextFunction(sdk, kv, config.tokenBudget);
  registerSessionIndexMaintenanceFunction(sdk, kv);
  workerLifecycle.spawn(() => rebuildSessionIndexIfStale(kv).catch(error => bootWarn(`Session index rebuild failed: ${error instanceof Error ? error.message : String(error)}`)));
  registerSummarizeFunction(sdk, kv, provider, metricsStore);
  registerMigrateFunction(sdk, kv);
  registerFileIndexFunction(sdk, kv);
  registerConsolidateFunction(sdk, kv, provider);
  registerPatternsFunction(sdk, kv);
  registerRememberFunction(sdk, kv);
  registerEvictFunction(sdk, kv);
  registerSessionSweepFunction(sdk, kv);
  registerSessionFinalizeFunction(sdk, kv);

  registerRelationsFunction(sdk, kv);
  registerTimelineFunction(sdk, kv);
  registerProfileFunction(sdk, kv);
  registerAutoForgetFunction(sdk, kv);
  registerExportImportFunction(sdk, kv, {
    transfer: process.platform === "win32" ? "windows-lifecycle" : "portable",
    blockReplace: process.platform === "win32",
    onObservationsImported: () => semanticGraphBacklogScheduler?.wake(),
  });
  registerEnrichFunction(sdk, kv);

  const claudeBridgeConfig = loadClaudeBridgeConfig();
  if (claudeBridgeConfig.enabled) {
    registerClaudeBridgeFunction(sdk, kv, claudeBridgeConfig);
    bootLog(
      `Claude bridge: syncing to ${claudeBridgeConfig.memoryFilePath}`,
    );
  }

  registerGraphFunction(sdk, kv, graphProvider, graphPolicy);
  const graphIndexMigration = registerGraphIndexMigrationFunctions(sdk, kv);
  registerSemanticGraphBacklogFunction(sdk, kv, graphProvider);
  const semanticGraphBacklogScheduler = localQwenGraphOnly
    ? startSemanticGraphBacklogScheduler(sdk, graphProvider, graphProviderRuntime, {
        lifecycle: createLocalQwenLifecycle(),
      })
    : null;
  registerGraphImportFunction(sdk, kv);
  bootLog(
    `Knowledge graph: structural extraction on (LLM relations ${isGraphExtractionEnabled() ? "enabled" : "off"})`,
  );
  if (semanticGraphBacklogScheduler) {
    bootLog("Semantic graph backlog: bounded fair batches with a 30s cooldown after a 15s Qwen readiness grace");
  }

  registerConsolidationPipelineFunction(sdk, kv, provider);
  bootLog(`Consolidation pipeline: registered (CONSOLIDATION_ENABLED=${isConsolidationEnabled() ? "true" : "false"})`);

  if (isAutoCompressEnabled()) {
    bootLog(
      `WARNING: AGENTMEMORY_AUTO_COMPRESS=true — every PostToolUse observation will be sent to your LLM provider for compression. This spends API tokens proportional to your session tool-use frequency. Set AGENTMEMORY_AUTO_COMPRESS=false to disable.`,
    );
  } else {
    bootLog(
      `Auto-compress: OFF (default) — observations indexed via zero-LLM synthetic compression. Set AGENTMEMORY_AUTO_COMPRESS=true to opt-in to LLM-powered summaries (uses your API key).`,
    );
  }

  if (isContextInjectionEnabled()) {
    bootLog(
      `WARNING: AGENTMEMORY_INJECT_CONTEXT=true — the PreToolUse and SessionStart hooks will inject up to ~4000 chars of memory context into every tool turn. On Claude Pro this burns session tokens proportional to your tool-call frequency. Set AGENTMEMORY_INJECT_CONTEXT=false to disable.`,
    );
  } else {
    bootLog(
      `Context injection: OFF (default) — hooks capture observations but do not inject context into Claude Code's conversation. Set AGENTMEMORY_INJECT_CONTEXT=true to opt-in (warning: expect your Claude Pro allocation to drain faster).`,
    );
  }

  const teamConfig = loadTeamConfig();
  if (teamConfig) {
    registerTeamFunction(sdk, kv, teamConfig);
    bootLog(
      `Team memory: ${teamConfig.teamId} (${teamConfig.mode})`,
    );
  }

  registerGovernanceFunction(sdk, kv);

  registerActionsFunction(sdk, kv);
  registerFrontierFunction(sdk, kv);
  registerLeasesFunction(sdk, kv);
  registerRoutinesFunction(sdk, kv);
  registerSignalsFunction(sdk, kv);
  registerCheckpointsFunction(sdk, kv);
  registerMeshFunction(sdk, kv, explicitSecret() || undefined, process.platform === "win32" ? "windows" : "portable");
  registerBranchAwareFunction(sdk, kv);
  registerFlowCompressFunction(sdk, kv, provider);
  registerSentinelsFunction(sdk, kv);
  registerSketchesFunction(sdk, kv);
  registerCrystallizeFunction(sdk, kv, provider);
  registerDiagnosticsFunction(sdk, kv);
  registerFacetsFunction(sdk, kv);
  registerVerifyFunction(sdk, kv);
  registerLessonsFunctions(sdk, kv);
  registerArchiveFunctions(sdk, kv);
  registerObsidianExportFunction(sdk, kv);
  registerReflectFunctions(sdk, kv, provider);
  registerWorkingMemoryFunctions(sdk, kv, config.tokenBudget);
  registerSkillExtractFunctions(sdk, kv, provider);
  registerCascadeFunction(sdk, kv, process.platform === "win32");

  registerSlidingWindowFunction(sdk, kv, provider);
  registerQueryExpansionFunction(sdk, provider);
  registerTemporalGraphFunctions(sdk, kv, provider);
  registerRetentionFunctions(sdk, kv);
  registerCompressFileFunction(sdk, kv, provider);
  registerReplayFunctions(sdk, kv);
  bootLog(
    `v0.6 advanced retrieval: sliding-window, query-expansion, temporal-graph, retention-scoring`,
  );
  bootLog(
    `Orchestration layer: actions, frontier, leases, routines, signals, checkpoints, flow-compress, mesh, branch-aware, sentinels, sketches, crystallize, diagnostics, facets`,
  );
  if (isSlotsEnabled()) {
    bootLog(
      `Slots: enabled (pinned editable memory). Reflect on Stop hook: ${isReflectEnabled() ? "on" : "off"}`,
    );
  }

  const snapshotConfig = loadSnapshotConfig();
  if (snapshotConfig.enabled) {
    registerSnapshotFunction(sdk, kv, snapshotConfig.dir,
      () => semanticGraphBacklogScheduler?.wake());
    // The boot line promised "every <interval>s" but nothing ever fired
    // mem::snapshot-create. Drive it on a periodic timer (unref'd so it
    // never keeps the process alive), mirroring the auto-forget timer.
    // mem::snapshot-create serializes overlapping runs internally (git-lock
    // safety), so the timer can stay a simple fire-and-forget tick.
    const snapshotTimer = workerLifecycle.interval(() => {
      sdk
        .trigger({
          function_id: "mem::snapshot-create",
          payload: {},
          action: TriggerAction.Void(),
        })
        .catch(() => {});
    }, snapshotConfig.interval * 1000);
    snapshotTimer.unref();
    bootLog(
      `Git snapshots: ${snapshotConfig.dir} (every ${snapshotConfig.interval}s)`,
    );
  }

  const graphWeight = parseFloat(getEnvVar("AGENTMEMORY_GRAPH_WEIGHT") || "0.3");
  const hybridSearch = new HybridSearch(
    bm25Index,
    vectorIndex,
    embeddingProvider,
    kv,
    embeddingConfig.bm25Weight,
    embeddingConfig.vectorWeight,
    graphWeight,
  );

  const hybridRanker = hybridSearch.search.bind(hybridSearch);
  registerSmartSearchFunction(sdk, kv, hybridRanker, id => bm25Index.getSessionId(id));
  setHybridRanker(hybridRanker);
  registerRecentSearchesSweepFunction(sdk, kv);

  const nativeSourceScheduler = process.env.AGENTMEMORY_CODEX_SOURCE_ROOT
    ? startCodexSourceScheduler(sdk, { deferStart: true }) : null;
  let shutdownController: ReturnType<typeof createWorkerRuntimeShutdown> | undefined;
  registerApiTriggers(sdk, kv, readContext, secret, metricsStore, provider, () => semanticGraphBacklogScheduler?.wake(),
    process.env.AGENTMEMORY_CODEX_SOURCE_ROOT ? page => nativeSourceScheduler?.status(page) ?? { status: "starting" } : undefined, nativeSourceLifecycle, () => shutdownController?.status(), input => nativeSourceScheduler?.requestPromptCapture(input) ?? false);
  registerEventTriggers(sdk, kv, readContext);
  markKeywordRebuildPending();
  registerViewerStreamTriggers(sdk, kv, { secret, metricsStore,
    provider: "circuitState" in provider ? provider : undefined });
  registerViewerSse(sdk);
  registerMcpEndpoints(sdk, kv, secret, process.env.AGENTMEMORY_CODEX_SOURCE_ROOT ? page => nativeSourceScheduler?.status(page) : undefined);

  const healthMonitor = registerHealthMonitor(sdk, kv, {
    lifecycle: workerLifecycle,
    maintainGraphQueryIndex: true,
  });

  const auditMigration = workerLifecycle.run(() => startAuditMigration(kv)).catch(() => {});

  const keywordStart = Date.now();
  try {
    let keyword = await rebuildKeywordIndex(kv, vectorBackfillSince, graphShutdown.signal);
    let supersededReleaseFailed = false;
    if (typeof vectorBackfillSince === "string" && !indexPersistence.isRecoveryPaused() && keyword.historicalVectorGaps > 0) {
      for (const job of keyword.vectorJobs) {
        const revision = job.revision;
        if (!revision) continue;
        try {
          revision.release();
        } catch (err) {
          supersededReleaseFailed = true;
          unreleasedSupersededRevisions.push({ id: job.id, revision });
          bootWarn(`Failed to release superseded vector revision ${job.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // Jobs are superseded only after every watch is released. A failed release
      // stays in unreleasedSupersededRevisions; do not rebuild or embed over it.
      keyword.vectorJobs = [];
      if (!supersededReleaseFailed) {
        vectorBackfillSince = await indexPersistence.prepareBackfill(loaded, true);
        if (vectorBackfillSince === null) keyword = await rebuildKeywordIndex(kv, vectorBackfillSince, graphShutdown.signal);
      }
    }
    if (isBm25RebuildIncomplete()) {
      bootWarn(`BM25 rebuild incomplete; kept the previous index (${keyword.documents} searchable documents).`);
    } else {
      bootLog(`Rebuilt BM25 index from stored content (${keyword.documents} docs in ${Date.now() - keywordStart} ms)`);
    }
    const pending = keyword.vectorJobs.length + keyword.fullBackfillPending;
    const backlogScanComplete = !isBm25RebuildIncomplete() && isMemoryIndexReady();
    const optedIn = isVectorBackfillAllEnabled();
    const activeIds = new Set(keyword.vectorJobs.map((job) => job.id));
    const hasVector = (id: string) => Boolean(vectorIndex?.has(id));
    const countRemaining = () => bm25Index.countMissingDocuments(hasVector, vectorBackfillSince, activeIds);
    setPendingVectorBackfillCount(indexPersistence.isRecoveryPaused() || supersededReleaseFailed ? countRemaining() : pending);
    const scanIncomplete = "The keyword index rebuild did not finish, so the list of documents that need vectors is incomplete.";
    if (supersededReleaseFailed || indexPersistence.isRecoveryPaused()) {
      setVectorBackfillState("paused", supersededReleaseFailed
        ? "A superseded vector revision could not be released."
        : indexPersistence.recoveryPauseReason() ?? undefined);
    } else if (vectorBackfillSince !== undefined) {
      if (!backlogScanComplete) setVectorBackfillState("paused", scanIncomplete);
      else setVectorBackfillState(keyword.fullBackfillPending > 0 && !optedIn ? "waiting-for-opt-in" : "idle");
    }
    if (keyword.fullBackfillPending > 0) {
      bootLog(optedIn
        ? `Vector backfill has ${keyword.fullBackfillPending} additional documents beyond this start's limit; run agentmemory stop, then start it again, to resume.`
        : `Vector backfill needs ${keyword.fullBackfillPending} embeddings (set AGENTMEMORY_VECTOR_BACKFILL=all to opt in). See /agentmemory/status.`);
    }
    if (!supersededReleaseFailed && vectorBackfillSince !== undefined && backlogScanComplete && pending === 0) {
      if (!(await indexPersistence.completeBackfill(() => countRemaining() === 0))) {
        setPendingVectorBackfillCount(countRemaining());
        setVectorBackfillState("paused", indexPersistence.recoveryPauseReason() ?? "The finished backfill could not be saved to the vector checkpoint.");
      }
    }
    if (keyword.vectorJobs.length > 0 && (!backlogScanComplete || !(await indexPersistence.beginBackfill()))) {
      setVectorBackfillState("paused", !backlogScanComplete
        ? scanIncomplete
        : indexPersistence.recoveryPauseReason() ?? "The backfill could not be marked as started.");
      activeIds.clear();
      for (const job of keyword.vectorJobs) job.revision?.release();
    } else if (keyword.vectorJobs.length > 0) {
      setVectorBackfillState("running");
      bootLog(`Backfilling ${keyword.vectorJobs.length} missing vectors, ${getVectorBackfillMax()} per batch in the background`);
      workerLifecycle.spawn(() => backfillVectorBacklog(keyword.vectorJobs, {
        remainingAfter: keyword.fullBackfillPending,
        remainingCount: countRemaining,
      })
        .then(async (result) => {
          const complete = result.complete && backlogScanComplete && await indexPersistence.completeBackfill(() => countRemaining() === 0);
          const remaining = countRemaining();
          setPendingVectorBackfillCount(remaining);
          if (result.added > 0) bootLog(`Vector index backfilled: ${result.added} entries`);
          if (complete) {
            setVectorBackfillState("idle");
            return;
          }
          const reason = indexPersistence.recoveryPauseReason() ?? vectorBacklogPauseReason({ ...result, remaining }, keyword.fullBackfillPending);
          setVectorBackfillState("paused", reason);
          bootWarn(`Vector recovery remains incomplete (${remaining} documents pending). ${reason}`);
        })
        .catch((err) => {
          setVectorBackfillState("paused", `The backfill run failed: ${err instanceof Error ? err.message : String(err)}`);
          console.warn(`[agentmemory] Failed to backfill vectors:`, err);
        })
        .finally(() => {
          activeIds.clear();
          for (const job of keyword.vectorJobs) job.revision?.release();
        }));
    }
  } catch (err) {
    setVectorBackfillState("paused", `The keyword index rebuild failed: ${err instanceof Error ? err.message : String(err)}`);
    console.warn(`[agentmemory] Failed to rebuild the BM25 index:`, err);
  }

  // Ready / Endpoints lines are emitted via `bootLog` so they're
  // buffered in quiet mode and printed verbatim under --verbose. The
  // CLI surfaces a compact summary when it sees the worker reach
  // ready state.
  bootLog(
    `Ready. ${embeddingProvider ? "Triple-stream (BM25+Vector+Graph)" : "BM25+Graph"} search active.`,
  );
  bootLog(
    `REST API registered at http://localhost:${config.restPort}/agentmemory/*`,
  );
  bootLog(
    `MCP surface (opt-in via \`npx @agentmemory/mcp\`): ${getAllTools().length} tools · 6 resources · 3 prompts`,
  );

  workerLifecycle.spawn(async () => {
    try {
      const drained = await capture.drainLocalSpool();
      const delivered = drained.reduce((n, r) => n + r.delivered, 0);
      const duplicates = drained.reduce((n, r) => n + r.duplicates, 0);
      const remaining = drained.reduce((n, r) => n + r.remaining, 0);
      if (delivered + duplicates + remaining > 0) {
        bootLog(`Capture spool: ${delivered} recovered, ${duplicates} already stored, ${remaining} still waiting`);
      }
      const swept = await capture.sweep();
      if (swept.processed > 0) {
        bootLog(`Capture inbox: ${swept.recovered} of ${swept.processed} unfinished observations stored after restart`);
      }
      await capture.prune();
    } catch (err) {
      bootWarn(`Capture recovery at boot failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    capture.start();
  });

  const viewerServer = startViewerServer(
    config.viewerPort,
    kv,
    sdk,
    secret,
    config.restPort,
  );

  nativeSourceScheduler?.start();
  workerLifecycle.spawn(() => graphIndexMigration.resumeOnBoot().catch(() => {
    bootWarn("Graph index migration could not resume. Run agentmemory graph-index status for recovery instructions.");
  }));
  if (isGraphCompactOnBootEnabled()) {
    const timer = workerLifecycle.timeout(() => {
      return runGraphCompactOnBoot(kv, { log: bootLog, warn: bootWarn }).catch(error =>
        bootWarn(`Graph compaction failed: ${error instanceof Error ? error.message : String(error)}`));
    }, GRAPH_COMPACT_BOOT_DELAY_MS);
    timer.unref();
  } else {
    setGraphCompactBootDisabled();
  }

  const autoForgetIntervalMs = getAutoForgetIntervalMs();
  const consolidationIntervalMs = getConsolidationIntervalMs();

  if (process.env.AUTO_FORGET_ENABLED !== "false") {
    const runAutoForget = singleFlight(
      () => sdk.trigger({ function_id: "mem::auto-forget", payload: { dryRun: false } }),
      0,
    );
    const autoForgetTimer = workerLifecycle.interval(async () => {
      try {
        await runAutoForget();
      } catch {}
    }, autoForgetIntervalMs);
    autoForgetTimer.unref();
    bootLog(`Auto-forget: enabled (every ${autoForgetIntervalMs / 60000}m)`);
  }

  const auditRetentionMonths = getAuditRetentionMonths();
  if (auditRetentionMonths > 0) {
    const runAuditSweep = async () => {
      try {
        await auditMigration;
        await sdk.trigger({ function_id: "mem::audit-retention-sweep", payload: {} });
      } catch {}
    };
    workerLifecycle.spawn(runAuditSweep);
    const auditRetentionTimer = workerLifecycle.interval(runAuditSweep, 86400000);
    auditRetentionTimer.unref();
    bootLog(
      `Audit retention sweep: enabled (drop month scopes older than ${auditRetentionMonths}mo, every 24h)`,
    );
  }

  if (process.env.LESSON_DECAY_ENABLED !== "false") {
    const runLessonDecay = async () => {
      try {
        await sdk.trigger({ function_id: "mem::lesson-decay-sweep", payload: {} });
      } catch {}
    };
    workerLifecycle.spawn(runLessonDecay);
    const lessonDecayTimer = workerLifecycle.interval(runLessonDecay, 86400000);
    lessonDecayTimer.unref();
    bootLog(`Lesson decay sweep: enabled (every 24h)`);
  }

  if (process.env.INSIGHT_DECAY_ENABLED !== "false") {
    const runInsightDecay = async () => {
      try {
        await sdk.trigger({ function_id: "mem::insight-decay-sweep", payload: {} });
      } catch {}
    };
    workerLifecycle.spawn(runInsightDecay);
    const insightDecayTimer = workerLifecycle.interval(runInsightDecay, 86400000);
    insightDecayTimer.unref();
  }

  if (process.env.RETENTION_SCORING_ENABLED !== "false") {
    const retentionIntervalMs = Math.max(
      60000,
      parseInt(process.env.RETENTION_SCORING_INTERVAL_MS || "3600000", 10) ||
        3600000,
    );
    const runRetentionScoring = async () => {
      try {
        await sdk.trigger({ function_id: "mem::retention-score", payload: {} });
      } catch {}
    };
    workerLifecycle.spawn(runRetentionScoring);
    const retentionScoringTimer = workerLifecycle.interval(
      runRetentionScoring,
      retentionIntervalMs,
    );
    retentionScoringTimer.unref();
    bootLog(
      `Retention scoring: enabled (startup + every ${retentionIntervalMs / 60000}m; eviction remains explicit)`,
    );
  }

  // #771: hourly TTL sweep for the followup-rate diagnostic. The
  // recent-searches scope only needs the last entry per session;
  // sweeping anything older than the retention window keeps the scope
  // from growing unbounded across long-lived deployments.
  const recentSearchesSweepTimer = workerLifecycle.interval(async () => {
    try {
      await sdk.trigger({
        function_id: "mem::diagnostic::recent-searches-sweep",
        payload: {},
      });
    } catch {}
  }, 60 * 60 * 1000);
  recentSearchesSweepTimer.unref();


  if (isSessionSweepEnabled()) {
    const sessionSweepTimer = workerLifecycle.interval(async () => {
      try {
        await sdk.trigger({ function_id: "mem::session-sweep", payload: {} });
      } catch (err) {
        bootLog(`Session sweep failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, 60 * 60 * 1000);
    sessionSweepTimer.unref();
    bootLog(`Session sweep: enabled (hourly, stale after ${getSessionSweepStaleHours()}h)`);
  }

  const finalizeIdleMs = getFinalizeIdleMs();
  let finalizeRunning = false;
  const runSessionFinalize = async () => {
    if (finalizeRunning) return;
    finalizeRunning = true;
    try {
      await sdk.trigger({ function_id: "mem::session-finalize", payload: {} });
    } catch (err) {
      bootLog(`Session finalize failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      finalizeRunning = false;
    }
  };
  const sessionFinalizeTimer = workerLifecycle.interval(runSessionFinalize, FINALIZE_TICK_MS);
  sessionFinalizeTimer.unref();
  workerLifecycle.spawn(runSessionFinalize);
  bootLog(`Session finalize: ${finalizeIdleMs > 0 ? `idle sessions complete after ${Math.round(finalizeIdleMs / 1000)}s` : "idle finalization disabled"}; pending summaries recover at startup and every ${FINALIZE_TICK_MS / 1000}s`);

  if (isConsolidationEnabled()) {
    const consolidationTimer = workerLifecycle.interval(async () => {
      try {
        await sdk.trigger({ function_id: "mem::consolidate-pipeline", payload: {} });
      } catch {}
    }, consolidationIntervalMs);
    consolidationTimer.unref();
    bootLog(`Auto-consolidation: enabled (every ${consolidationIntervalMs / 60000}m)`);
  }

  const managedShutdown = stateDurability === "file-flush-v1";
  shutdownController = createWorkerRuntimeShutdown({
    lifecycle: workerLifecycle,
    managed: managedShutdown,
    stopTimers: () => { graphShutdown.abort(); stopKeywordRebuildRetry(); dedupMap.stop(); indexPersistence.stop(); },
    stopProducers: [
      () => capture.stop(),
      () => healthMonitor.stop(),
      () => nativeSourceLifecycle.stop(),
      () => nativeSourceScheduler?.stop(),
      () => semanticGraphBacklogScheduler?.stop(),
      () => graphIndexMigration.stop(),
    ],
    persistIndexes: async () => {
      for (let i = 0; i < unreleasedSupersededRevisions.length;) {
        const held = unreleasedSupersededRevisions[i];
        try {
          held.revision.release();
          unreleasedSupersededRevisions.splice(i, 1);
        } catch (error) {
          bootWarn(`Failed to release superseded vector revision ${held.id}: ${String(error)}`);
          i++;
        }
      }
      if (managedShutdown) {
        await indexPersistence.save({ requireSuccess: true });
        if (unreleasedSupersededRevisions.length) throw new Error("Vector revision release remains incomplete");
      } else if (!await settleWithin(indexPersistence.save(), SHUTDOWN_FLUSH_TIMEOUT_MS)) {
        console.warn("[agentmemory] Search index flush did not finish. The index reconciles canonical observations on the next boot.");
      }
    },
    flushWrites: async () => { if (managedShutdown) await kv.closeWrites(); },
    closeTransports: async () => {
      const viewerClosed = new Promise<void>(resolve => viewerServer.close(() => resolve()));
      viewerServer.closeAllConnections();
      await viewerClosed;
      if (managedShutdown) await sdk.shutdown();
      else await settleWithin(sdk.shutdown(), SHUTDOWN_FLUSH_TIMEOUT_MS)
        .catch(() => console.warn("[agentmemory] SDK shutdown failed"));
      await runtimeDiagnostics?.stop();
    },
    clearPidfile: () => { if (!process.env["III_COMPOSE_FILE"]) clearWorkerPidfile(); },
    exit: code => { void runStartupCleanup(code).then(result => process.exit(result), () => process.exit(1)); },
    report: status => console.warn("[agentmemory] shutdown " + JSON.stringify(status)),
  });
  process.on("SIGINT", shutdownController.request);
  process.on("SIGTERM", shutdownController.request);
  });
}

main().catch(async (err) => {
  console.error(`[agentmemory] Fatal:`, err);
  process.exit(await runStartupCleanup(1).catch(() => 1));
});
