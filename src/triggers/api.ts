import { codexCollectionScopeForCapture } from "../functions/codex-text-scope.js";
import { CodexCollectionScopeError, readCodexCollectionScope } from "../functions/codex-source-index.js";
import { parseExportOptions } from "../functions/export-options.js";
import { isSourceIndexCwdMismatch, SOURCE_INDEX_CWD_MISMATCH_REASON } from "../functions/codex-source-index.js";
import { NativeSourceLifecycle, type WorkerShutdownStatus } from "../shutdown.js";
import {
  attachCodexCaptureBatch,
  readCodexSourceStatus,
  type NativeCaptureReport,
} from "../functions/codex-source-status.js";
import { currentMemoryHeads } from "../state/memory-utils.js";
import { randomBytes } from "node:crypto";
import { LEGACY_NATIVE_SESSION_HOLD, LEGACY_NATIVE_SESSION_MESSAGE } from "../functions/legacy-native-hold.js";
import { InvocationError, TriggerAction, type IIIClient } from "iii-sdk";
import { DEDUP_WINDOW_MS, getDedupSkippedCount } from "../functions/dedup.js";
import { type HttpRequest, type HttpRequest as ApiRequest } from "@iii-dev/helpers/http";
import {
  type Session,
  type CompressedObservation,
  type HookPayload,
  type CommitLink,
  type SessionSummary,
  type HealthSnapshot,
  type AuditQueryResult,
  type AuditMigrationState,
  type Lesson,
} from "../types.js";
import { AUDIT_MIGRATION_STATE_KEY, recordAudit, safeAudit } from "../functions/audit.js";
import { type ResilientProvider } from "../providers/resilient.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { KV } from "../state/schema.js";
import { isSearchLayer, type SearchLayer } from "../state/search-layer.js";
import {
  checkPayloadFrameSize,
  oversizedPayloadError,
  payloadByteLength,
  SAFE_PAYLOAD_BYTES,
} from "../state/frame-guard.js";
import { insightHttpResponse } from "../state/insight-response.js";
import { StateKV, collectAll } from "../state/kv.js";
import { pinGraphState } from "../state/graph-generation.js";
import { addSessionToProjectIndex } from "../state/session-index.js";
import { isValidEventId } from "../capture/event-id.js";
import { getCaptureController, type CaptureResult } from "../functions/capture.js";
import { describeGraphNode } from "../functions/graph-node.js";
import { type GraphCompactScope } from "../functions/graph.js";
import { getGraphCompactBootStatus } from "../functions/graph-compact-boot.js";
import { LESSON_SOURCE_IDS_MAX, normalizeLessonSourceIds } from "../functions/lessons.js";
import {
  CONSOLIDATION_COUNTS_REUSE_MS,
  CONSOLIDATION_LAST_RUN_KEY,
  PROCEDURAL_MIN_SESSIONS_PER_PATTERN,
  describeConsolidation,
  type ConsolidationRunRecord,
  type ConsolidationStatus,
  patternFrequency,
} from "../functions/consolidation-status.js";
import { getLatestHealth } from "../health/monitor.js";
import { type MetricsStore } from "../eval/metrics-store.js";
import { III_PINNED_VERSION, VERSION } from "../version.js";
import {
  UNINDEXED_SCAN_REUSE_MS,
  evaluateStatus,
  prefersHtml,
  renderStatusHtml,
  singleFlight,
  type GraphStatsInput,
  type StatusReport,
} from "../functions/status.js";
import {
  findUnindexedObservations,
  getKeywordRebuildEpoch,
  isKeywordRebuildInProgress,
  getIndexPersistenceStatus,
  getEmbeddingProvider,
  getPendingVectorBackfillCount,
  getVectorBackfillState,
  getVectorBackfillReason,
  getSearchIndex,
  getVectorIndex,
  isBm25RebuildIncomplete,
  getKeywordRetryStatus,
  rankMemoryIds,
  indexRecords,
  flushIndexSave,
} from "../functions/search.js";
import {
  LIST_PAGE_MAX,
  encodeCursor,
  matchesText,
  pageAfterCursor,
  pageByOffset,
  parseListQuery,
  parseTimeBounds,
  inTimeRange,
  sortByKeyDesc,
} from "../state/list-query.js";
import {
  prepareSessionStart,
  sessionLifecycleLockKey,
} from "../functions/session-lifecycle.js";
import { type ContextReader, type ContextRequest, type ContextResult } from "../functions/context.js";
import { readVisibleSessionSummary } from "../functions/summary-visibility.js";
import { resolveReadAgentId } from "../functions/read-agent-scope.js";
import { isSessionCursor, pageSessions, selectSessionPage } from "../functions/session-query.js";
import { openArchiveRead } from "../functions/archive-keyed-read.js";
import { readArchiveVisibility } from "../functions/archive.js";
import { legacyMeshArchiveError } from "../functions/archive-transfer.js";
import { registerObservationWriter } from "../state/observation-write.js";
import { archiveOperationError, parseArchiveToolInput } from "../functions/archive-tools.js";
import { type ObservationSourceInput } from "../functions/provenance.js";
import {
  setHttpOriginPorts,
  asNonEmptyString,
  checkBearerAuth as checkAuth,
  type HttpResponse as Response,
} from "../http.js";
import { isSlotsEnabled, isReflectEnabled } from "../functions/slots.js";
import { renderViewerDocument } from "../viewer/document.js";
import { getBoundViewerPort, getViewerSkipped } from "../viewer/server.js";
import { MAX_FILES_UPPER_BOUND } from "../functions/replay.js";
import { getGraphIndexMigrationStatus } from "../state/graph-index-migration.js";
import { GraphIndexError } from "../state/graph-retrieval-index.js";
import { registerGraphIndexApi } from "./graph-index-api.js";
import { normalizeRememberFields, rememberFieldsError } from "../mcp/remember-arguments.js";
import { logger } from "../logger.js";
import { isNoopProvider } from "../providers/capabilities.js";
import { readCodexSourceIdentity } from "../functions/codex-source-identity.js";
import { readCodexInventory } from "../replay/codex-inventory.js";
import { readCodexThreadIndex } from "../functions/codex-source-index.js";
import {
  reconcileCodexSessionAgent,
  type SessionAgentReconcileInput,
} from "../functions/session-agent-reconcile.js";
import { inspectCodexSource, type CodexSourceInspectInput } from "../functions/codex-source-inspect.js";
import { initializeCodexSourceCapture, captureCodexSourceWindow } from "../functions/codex-source-capture.js";
import { registerCodexSourceBacklog } from "../functions/codex-source-backlog.js";
import {
  isCodexInternalAmbientText,
  isExcludedCodexAmbientSession,
  sanitizeCodexAmbientObservation,
} from "../functions/observation-visibility.js";
import { getLiveEventsStats, emitLiveEvent } from "../viewer/live-events.js";
import { publicObservation } from "../functions/observation-source.js";
import { getSummaryTriggerTimeoutMs } from "../functions/summary-state.js";
import { registerCompressionApi } from "./compression.js";
import {
  getFinalizeIdleMs,
  isGraphExtractionEnabled,
  isConsolidationEnabled,
  isAutoCompressEnabled,
  isContextInjectionEnabled,
  describeLlmRoute,
  detectLlmProviderKind,
  llmOptInHint,
  embeddingOptInHint,
  getAgentId,
  isAgentScopeIsolated,
  getConsolidationIntervalMs,
  getConsolidationCooldownMs,
  getConsolidationDecayDays,
  loadConfig,
} from "../config.js";
import { stripPrivateData } from "../functions/privacy.js";
import { deferSessionFinalize, finishHookSession } from "../functions/session-finalize.js";
export { setHttpOriginPorts as setRestOriginPorts, checkBearerAuth as checkAuth } from "../http.js";

function parseOptionalInt(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : parseInt(String(raw), 10);
  return Number.isFinite(n) ? n : undefined;
}

function normalizeReadProject(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const project = raw.trim();
  return project && project.length <= 512 ? project : null;
}

function requireConfiguredSecret(
  secret: string | undefined,
  feature: string,
): Response | null {
  if (secret) return null;
  return {
    status_code: 503,
    body: { error: `${feature} requires AGENTMEMORY_SECRET` },
  };
}

function flagDisabledResponse(opts: {
  error: string;
  flag: string;
  enableHow: string;
  docsHref: string;
}): Response {
  return {
    status_code: 503,
    body: opts,
  };
}

function graphDisabledResponse(): Response {
  return flagDisabledResponse({
    error: "Knowledge graph not enabled",
    flag: "GRAPH_EXTRACTION_ENABLED",
    enableHow: "Set GRAPH_EXTRACTION_ENABLED=true and restart. Requires an LLM provider key.",
    docsHref: "https://github.com/rohitg00/agentmemory#knowledge-graph",
  });
}

function consolidationDisabledResponse(): Response {
  return flagDisabledResponse({
    error: "Consolidation pipeline not enabled",
    flag: "CONSOLIDATION_ENABLED",
    enableHow: "Set CONSOLIDATION_ENABLED=true and restart. Requires an LLM provider key.",
    docsHref: "https://github.com/rohitg00/agentmemory#consolidation",
  });
}

export function slotsDisabledResponse(): Response {
  return flagDisabledResponse({
    error: "Memory slots not enabled",
    flag: "AGENTMEMORY_SLOTS",
    enableHow: "Set AGENTMEMORY_SLOTS=true (in ~/.agentmemory/.env or the shell) and restart.",
    docsHref: "https://github.com/rohitg00/agentmemory#memory-slots",
  });
}

function reflectDisabledResponse(): Response {
  return flagDisabledResponse({
    error: "Slot reflection not enabled",
    flag: "AGENTMEMORY_REFLECT",
    enableHow: "Set AGENTMEMORY_REFLECT=true (in ~/.agentmemory/.env or the shell) and restart. Requires AGENTMEMORY_SLOTS=true.",
    docsHref: "https://github.com/rohitg00/agentmemory#memory-slots",
  });
}

function legacyNativeSessionHold(): Response {
  return { status_code: 409, body: { success: false, code: LEGACY_NATIVE_SESSION_HOLD, error: LEGACY_NATIVE_SESSION_MESSAGE, retryable: false } };
}


type GraphProvenanceTargetPayload = {
  kind: "node" | "edge";
  id: string;
  sources: Array<{ sessionId: string; observationIds: string[] }>;
  expectedUpdatedAt?: string;
};

function parseGraphProvenanceTargets(
  value: unknown,
): GraphProvenanceTargetPayload[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 100) return null;
  const targets: GraphProvenanceTargetPayload[] = [];
  for (const rawTarget of value) {
    if (!rawTarget || typeof rawTarget !== "object" || Array.isArray(rawTarget)) {
      return null;
    }
    const target = rawTarget as Record<string, unknown>;
    const kind = target.kind;
    const id = asNonEmptyString(target.id);
    if ((kind !== "node" && kind !== "edge") || !id) return null;
    if (!Array.isArray(target.sources) || target.sources.length === 0 || target.sources.length > 50) {
      return null;
    }
    const sources: GraphProvenanceTargetPayload["sources"] = [];
    for (const rawSource of target.sources) {
      if (!rawSource || typeof rawSource !== "object" || Array.isArray(rawSource)) {
        return null;
      }
      const source = rawSource as Record<string, unknown>;
      const sessionId = asNonEmptyString(source.sessionId);
      if (
        !sessionId ||
        !Array.isArray(source.observationIds) ||
        source.observationIds.length === 0 ||
        source.observationIds.length > 200
      ) {
        return null;
      }
      const observationIds = source.observationIds.map(asNonEmptyString);
      if (observationIds.some((observationId) => !observationId)) return null;
      sources.push({ sessionId, observationIds: observationIds as string[] });
    }
    const expectedUpdatedAt = target.expectedUpdatedAt === undefined
      ? undefined
      : asNonEmptyString(target.expectedUpdatedAt);
    if (target.expectedUpdatedAt !== undefined && !expectedUpdatedAt) return null;
    targets.push({
      kind,
      id,
      sources,
      ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
    });
  }
  return targets;
}

function parseOptionalFiniteNumber(value: unknown): number | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function parseOptionalPositiveInt(value: unknown): number | undefined | null {
  const parsed = parseOptionalFiniteNumber(value);
  if (parsed === undefined || parsed === null) return parsed;
  if (!Number.isInteger(parsed) || parsed < 1) return null;
  return parsed;
}

export function captureStatusCode(result: CaptureResult): number {
  if (result.status === "duplicate") return 200;
  if (result.status === "accepted") return result.state === "completed" ? 201 : 202;
  return result.retryable ? 503 : 422;
}

export function captureResponseBody(
  result: CaptureResult,
  durability?: { bootId: string; durableAfterMs: number } | null,
): Record<string, unknown> {
  if (result.status === "rejected") return { ...result, success: false };
  if (!durability) return { ...result };
  return { ...result, bootId: durability.bootId, acceptedAt: new Date().toISOString(), durableAfterMs: durability.durableAfterMs };
}

export function buildConfigFlags() {
  return [
    {
      key: "GRAPH_EXTRACTION_ENABLED",
      label: "Knowledge graph extraction",
      enabled: isGraphExtractionEnabled(),
      default: false,
      affects: ["Graph", "Dashboard"],
      needsLlm: true,
      description: "Extracts entities and relations from observations into a knowledge graph.",
      enableHow: "Set GRAPH_EXTRACTION_ENABLED=true and provide an LLM key, then restart.",
      docsHref: "https://github.com/rohitg00/agentmemory#knowledge-graph",
    },
    {
      key: "CONSOLIDATION_ENABLED",
      label: "Memory consolidation",
      enabled: isConsolidationEnabled(),
      default: false,
      affects: ["Dashboard", "Memories", "Crystals"],
      needsLlm: true,
      description: "Periodically summarizes sessions into semantic facts + procedures.",
      enableHow: "Set CONSOLIDATION_ENABLED=true and provide an LLM key, then restart.",
      docsHref: "https://github.com/rohitg00/agentmemory#consolidation",
    },
    {
      key: "AGENTMEMORY_AUTO_COMPRESS",
      label: "LLM-powered observation compression",
      enabled: isAutoCompressEnabled(),
      default: false,
      affects: ["Memories", "Timeline"],
      needsLlm: true,
      description: "Every observation is compressed by the LLM for richer summaries (costs tokens). OFF uses zero-LLM synthetic compression.",
      enableHow: "Set AGENTMEMORY_AUTO_COMPRESS=true and provide an LLM key.",
      docsHref: "https://github.com/rohitg00/agentmemory#environment-variables",
    },
    {
      key: "AGENTMEMORY_INJECT_CONTEXT",
      label: "In-conversation context injection",
      enabled: isContextInjectionEnabled(),
      default: false,
      affects: ["Hooks"],
      needsLlm: false,
      description: "Hooks write recalled context into Claude Code's conversation. OFF captures in the background without injecting.",
      enableHow: "Set AGENTMEMORY_INJECT_CONTEXT=true and restart.",
      docsHref: "https://github.com/rohitg00/agentmemory#environment-variables",
    },
  ];
}

function memorySortKey(m: { updatedAt?: string; createdAt?: string }): string {
  return m.updatedAt || m.createdAt || "";
}

type FacetCount = { value: string; count: number };

function memoryFacets(
  memories: Array<{ isLatest?: boolean; project?: string; agentId?: string; type?: string }>,
): { projects: FacetCount[]; agents: FacetCount[]; types: FacetCount[] } {
  const tally = (pick: (m: (typeof memories)[number]) => string | undefined) => {
    const counts = new Map<string, number>();
    for (const m of memories) {
      if (m.isLatest === false) continue;
      const value = pick(m);
      if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([value, count]) => ({ value, count }))
      .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  };
  return {
    projects: tally((m) => m.project),
    agents: tally((m) => m.agentId),
    types: tally((m) => m.type),
  };
}

function sessionFacets(
  sessions: Array<{ project?: string; agentId?: string; status?: string }>,
): { projects: FacetCount[]; agents: FacetCount[]; statuses: FacetCount[] } {
  const tally = (pick: (s: (typeof sessions)[number]) => string | undefined) => {
    const counts = new Map<string, number>();
    for (const s of sessions) {
      const value = pick(s);
      if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([value, count]) => ({ value, count }))
      .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  };
  return {
    projects: tally((s) => s.project),
    agents: tally((s) => s.agentId),
    statuses: tally((s) => s.status),
  };
}

function describeEmbeddingProvider(): string {
  const active = getEmbeddingProvider();
  if (active) return `${active.name} (${active.dimensions} dims)`;
  return "none";
}

const STATUS_CHECK_TIMEOUT_MS = 5000;

async function valueWithin<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([work.catch(() => null), expiry]);
  } finally {
    clearTimeout(timer);
  }
}

async function probeStateStore(kv: StateKV): Promise<{ ok: boolean; latencyMs?: number }> {
  const started = performance.now();
  const answered = await valueWithin(
    kv.get(KV.health, "_probe").then(() => true),
    STATUS_CHECK_TIMEOUT_MS,
  );
  if (!answered) return { ok: false };
  return { ok: true, latencyMs: Math.round((performance.now() - started) * 100) / 100 };
}

type UnindexedScan = Awaited<ReturnType<typeof findUnindexedObservations>>;
type UnindexedScanEntry = { epoch: number; run: () => Promise<UnindexedScan>; last: { at: number; value: UnindexedScan } | null };
const unindexedScans = new WeakMap<StateKV, UnindexedScanEntry>();

function unindexedScanFor(kv: StateKV) {
  let entry = unindexedScans.get(kv);
  if (!entry || entry.epoch !== getKeywordRebuildEpoch()) {
    const created: UnindexedScanEntry = {
      epoch: getKeywordRebuildEpoch(),
      run: singleFlight(async () => {
        const value = await findUnindexedObservations(kv);
        created.last = { at: Date.now(), value };
        return value;
      }, UNINDEXED_SCAN_REUSE_MS),
      last: null,
    };
    unindexedScans.set(kv, created);
    entry = created;
  }
  return entry;
}

export interface StatusReporterDeps {
  nativeCapture?: (selection?: Parameters<typeof readCodexSourceStatus>[2]) => Promise<NativeCaptureReport>;
  metricsStore?: MetricsStore;
  provider?: ResilientProvider | { name?: string; circuitState?: unknown };
}

export function createStatusReporter(sdk: IIIClient, kv: StateKV, deps: StatusReporterDeps) {
  return async function statusReport(options: { health?: HealthSnapshot | null; scanMaxAgeMs?: number; nativeSelection?: Parameters<typeof readCodexSourceStatus>[2] } = {}): Promise<StatusReport> {
    const idx = getSearchIndex();
    const keywordRebuildRunning = isKeywordRebuildInProgress();
    const keywordRetry = getKeywordRetryStatus();
    const scan = unindexedScanFor(kv);
    const cached = scan.last && options.scanMaxAgeMs !== undefined && Date.now() - scan.last.at < options.scanMaxAgeMs
      ? scan.last.value
      : null;
    const [health, functionMetrics, graph, unindexed, auditMigrationState, stateStore, capture, nativeCapture, graphIndex] = await Promise.all([
      options.health !== undefined ? Promise.resolve(options.health) : valueWithin(getLatestHealth(kv), STATUS_CHECK_TIMEOUT_MS),
      deps.metricsStore ? valueWithin(deps.metricsStore.getAll(), STATUS_CHECK_TIMEOUT_MS) : Promise.resolve([]),
      valueWithin(
        sdk.trigger({ function_id: "mem::graph-stats", payload: {} }) as Promise<GraphStatsInput>,
        STATUS_CHECK_TIMEOUT_MS,
      ),
      keywordRebuildRunning ? Promise.resolve(null) : cached ? Promise.resolve(cached) : valueWithin(scan.run(), STATUS_CHECK_TIMEOUT_MS),
      valueWithin(
        kv.get<AuditMigrationState>(KV.auditMonths, AUDIT_MIGRATION_STATE_KEY),
        STATUS_CHECK_TIMEOUT_MS,
      ),
      probeStateStore(kv),
      valueWithin(getCaptureController()?.status() ?? Promise.resolve(null), STATUS_CHECK_TIMEOUT_MS),
      deps.nativeCapture ? valueWithin(deps.nativeCapture(options.nativeSelection), STATUS_CHECK_TIMEOUT_MS) : Promise.resolve(undefined),
      valueWithin(getGraphIndexMigrationStatus(kv), STATUS_CHECK_TIMEOUT_MS),
    ]);
    const observationsIndexed = [...idx.observationCountsBySession().values()].reduce((a, n) => a + n, 0);
    const documentKinds = idx.documentKindCounts();
    const circuit =
      deps.provider && "circuitState" in deps.provider
        ? (deps.provider.circuitState as { state?: string; failures?: number } | null)
        : null;
    const config = loadConfig();
    return evaluateStatus({
      now: new Date(),
      version: VERSION,
      enginePinnedVersion: III_PINNED_VERSION,
      uptimeSeconds: Math.round(process.uptime()),
      stateBackend: kv.backend === "redis" ? "redis" : "file",
      ports: {
        rest: config.restPort ?? null,
        viewer: getViewerSkipped() ? null : (getBoundViewerPort() ?? null),
      },
      health: health
        ? {
            status: health.status,
            alerts: health.alerts,
            notes: health.notes,
            connectionState: health.connectionState,
            memory: health.memory,
            eventLoopLagMs: health.eventLoopLagMs,
            cpuPercent: health.cpu?.percent,
          }
        : null,
      circuitBreaker: circuit,
      llmRoute: describeLlmRoute(config.provider),
      functionMetrics: functionMetrics ?? [],
      provider: typeof deps.provider?.name === "string" ? (isNoopProvider({ name: deps.provider.name }) ? "noop" : "llm") : detectLlmProviderKind(),
      graphProvider: config.provider.provider === "local-qwen" ? "llm" : typeof deps.provider?.name === "string" ? (isNoopProvider({ name: deps.provider.name }) ? "noop" : "llm") : detectLlmProviderKind(),
      providerHint: llmOptInHint(),
      embeddingProvider: describeEmbeddingProvider(),
      embeddingHint: embeddingOptInHint(),
      flags: buildConfigFlags(),
      index: {
        bm25Documents: idx.size,
        vectorDocuments: getVectorIndex()?.size ?? null,
        observationsIndexed,
        memoriesIndexed: documentKinds.memories,
        lessonsIndexed: documentKinds.lessons,
        missingObservations: unindexed ? unindexed.missing.length : null,
        sessions: unindexed ? unindexed.sessions : null,
        bm25Incomplete: isBm25RebuildIncomplete(),
        bm25FailedSessions: keywordRetry.failedSessions,
        bm25NextRetryAt: keywordRetry.nextRetryAt,
        keywordRebuildRunning,
        pendingVectorBackfill: getPendingVectorBackfillCount(),
        vectorBackfillState: getVectorBackfillState(),
        vectorBackfillReason: getVectorBackfillReason(),
      },
      graph,
      graphIndex,
      graphCompaction: getGraphCompactBootStatus(),
      graphExtractionEnabled: isGraphExtractionEnabled(),
      auditLegacy: auditMigrationState
        ? { status: auditMigrationState.status, sizeBytes: auditMigrationState.legacySizeBytes }
        : null,
      indexPersistence: getIndexPersistenceStatus(),
      stateStore,
      capture: capture ?? null,
      ...(deps.nativeCapture ? { nativeCapture: nativeCapture ?? null } : {}),
      observeDedup: { skippedSinceStart: getDedupSkippedCount(), windowSeconds: Math.round(DEDUP_WINDOW_MS / 1000) },
    });
  };
}

async function countConsolidationSummaries(kv: StateKV): Promise<number> {
  return typeof kv.count === "function" ? kv.count(KV.summaries) : (await kv.list(KV.summaries)).length;
}

export function createConsolidationStatusReader(kv: StateKV) {
  const counts = singleFlight(async () => {
    const [summaries, memories, semantic, procedural, relations] = await Promise.all([
      countConsolidationSummaries(kv).catch(() => 0),
      collectAll<import("../types.js").Memory>(kv, KV.memories).catch(() => []),
      collectAll(kv, KV.semantic).catch(() => []),
      collectAll(kv, KV.procedural).catch(() => []),
      collectAll(kv, KV.relations).catch(() => []),
    ]);
    return {
      summaries,
      recurringPatterns: memories.filter(
        (m) =>
          m.isLatest &&
          m.type === "pattern" &&
          patternFrequency(m) >= PROCEDURAL_MIN_SESSIONS_PER_PATTERN,
      ).length,
      semanticFacts: semantic.length,
      procedures: procedural.length,
      relations: relations.length,
    };
  }, CONSOLIDATION_COUNTS_REUSE_MS);
  return async function consolidationStatus(known: { lastRun?: ConsolidationRunRecord | null } = {}): Promise<ConsolidationStatus> {
    const [current, lastRun] = await Promise.all([
      counts(),
      known.lastRun !== undefined
        ? Promise.resolve(known.lastRun)
        : kv.get<ConsolidationRunRecord>(KV.config, CONSOLIDATION_LAST_RUN_KEY).catch(() => null),
    ]);
    return describeConsolidation({
      now: new Date(),
      enabled: isConsolidationEnabled(),
      llmConfigured: detectLlmProviderKind() === "llm",
      ...current,
      lastRun: lastRun ?? null,
      schedule: {
        intervalMs: getConsolidationIntervalMs(),
        cooldownMs: getConsolidationCooldownMs(),
        decayDays: getConsolidationDecayDays(),
      },
    });
  };
}

function statusViewerUrl(req: HttpRequest, viewerPort: number | null): string {
  const hostHeader = req.headers?.["host"] ?? req.headers?.["Host"];
  const host = typeof hostHeader === "string" ? hostHeader.replace(/:\d+$/, "") : "";
  if (viewerPort && host && /^[A-Za-z0-9.\-[\]:]+$/.test(host)) return `http://${host}:${viewerPort}/#health`;
  return "/agentmemory/viewer#health";
}

const RECORD_PAGE_BYTES = SAFE_PAYLOAD_BYTES - 1024 * 1024;

async function listRecordPage<T extends { id: string }>(
  kv: StateKV,
  scope: string,
  params: HttpRequest["query_params"],
): Promise<{ items: T[]; nextCursor?: string }> {
  const query = parseListQuery(params);
  const limit = query.limit ?? LIST_PAGE_MAX;
  let items: T[];
  let more: boolean;
  let storageCursor: string | undefined;
  if (typeof kv.listPage === "function") {
    const page = await kv.listPage<T>(scope, { limit, cursor: query.cursor });
    items = page.items;
    more = page.nextCursor !== undefined;
    storageCursor = page.nextCursor;
  } else {
    const sorted = sortByKeyDesc(await collectAll<T>(kv, scope), (item) => item.id, (item) => item.id);
    const page = pageAfterCursor(sorted, (item) => item.id, (item) => item.id, query.cursor, limit);
    items = page.page;
    more = page.nextCursor !== null;
  }
  let bytes = 0;
  let kept = 0;
  while (kept < items.length) {
    const size = payloadByteLength(items[kept]) + 1;
    if (kept > 0 && bytes + size > RECORD_PAGE_BYTES) break;
    bytes += size;
    kept++;
  }
  if (kept < items.length) {
    items = items.slice(0, kept);
    more = true;
    storageCursor = undefined;
  }
  const last = items[items.length - 1];
  const nextCursor = storageCursor ?? (more && last ? encodeCursor({ key: last.id, id: last.id }) : undefined);
  return { items, ...(nextCursor ? { nextCursor } : {}) };
}

async function visibleRecordPage<T extends { id: string }>(
  kv: StateKV, kind: "semantic" | "procedural", params: HttpRequest["query_params"],
) {
  const page = await listRecordPage<T>(kv, KV[kind], params);
  const hidden = openArchiveRead(kv, kv);
  const visible: T[] = [];
  for (let offset = 0; offset < page.items.length; offset += 8) {
    const batch = page.items.slice(offset, offset + 8);
    const excluded = await Promise.all(batch.map(row => hidden({ kind, id: row.id })));
    visible.push(...batch.filter((_, index) => !excluded[index]));
  }
  return { items: visible, nextCursor: page.nextCursor };
}

type ApiProviderStatus = { name?: string; circuitState?: unknown };
type NativeApiOptions = [
  readContext: ContextReader, secret?: string, metricsStore?: MetricsStore, provider?: ApiProviderStatus,
  onNativeCaptured?: () => void, nativeSourceStatus?: (page?: { limit?: number; offset?: number }) => unknown,
  nativeSourceLifecycle?: NativeSourceLifecycle, shutdownStatus?: () => WorkerShutdownStatus | undefined,
  onNativePromptPending?: (request: { sessionId: string; project: string; promptTurnId: string; promptTextDigest?: string }) => boolean,
];
type StandardApiOptions = [secret?: string, metricsStore?: MetricsStore, provider?: ApiProviderStatus];

function hasLocalContext(options: NativeApiOptions | StandardApiOptions): options is NativeApiOptions {
  return typeof options[0] === "function";
}

export function registerApiTriggers(sdk: IIIClient, kv: StateKV, ...options: NativeApiOptions | StandardApiOptions): void {
  if (hasLocalContext(options)) {
    registerApiRoutes(sdk, kv, ...options);
    return;
  }
  const readContext: ContextReader = payload => sdk.trigger<ContextRequest, ContextResult>({ function_id: "mem::context", payload });
  registerApiRoutes(sdk, kv, readContext, ...options);
}

function registerApiRoutes(
  sdk: IIIClient,
  kv: StateKV,
  readContext: ContextReader,
  secret?: string,
  metricsStore?: MetricsStore,
  provider?: { name?: string; circuitState?: unknown },
  onNativeCaptured?: () => void,
  nativeSourceStatus?: (page?: { limit?: number; offset?: number }) => unknown,
  nativeSourceLifecycle = new NativeSourceLifecycle(),
  shutdownStatus?: () => WorkerShutdownStatus | undefined,
  onNativePromptPending?: (request: { sessionId: string; project: string; promptTurnId: string; promptTextDigest?: string }) => boolean,
): void {
  registerGraphIndexApi(sdk, secret, checkAuth);
  sdk.registerTrigger({ type: "http", function_id: "api::graph-index-status", config: { api_path: "/agentmemory/graph/index", http_method: "GET" } });
  sdk.registerTrigger({ type: "http", function_id: "api::graph-index-migrate", config: { api_path: "/agentmemory/graph/index/migrate", http_method: "POST" } });
  sdk.registerTrigger({ type: "http", function_id: "api::graph-index-resume", config: { api_path: "/agentmemory/graph/index/resume", http_method: "POST" } });
  sdk.registerFunction(
    "middleware::api-auth",
    async (input: { request?: ApiRequest }) => {
      const rejected = checkAuth(input?.request ?? {} as ApiRequest, secret);
      return rejected
        ? { action: "respond", response: rejected }
        : { action: "continue" };
    },
  );

  // Config is boot-static, so read it once rather than rebuilding the merged env per request.
  const bootConfig = loadConfig();
  setHttpOriginPorts(() => [bootConfig.restPort, bootConfig.viewerPort, getBoundViewerPort()]);
  const instanceMetadata = () => ({
    service: "agentmemory",
    viewerPort: getBoundViewerPort(),
    viewerSkipped: getViewerSkipped(),
    ...(nativeSourceStatus ? { nativeCapture: nativeSourceStatus() } : {}),
  });
  const instanceInfo = () => ({
    ...instanceMetadata(),
    ...(shutdownStatus?.() ? { shutdown: shutdownStatus() } : {}),
  });

  let lastNotificationState: string | undefined;
  sdk.registerFunction("api::liveness",
    async (req?: ApiRequest): Promise<Response> => {
      const notify = req?.query_params?.["notify"] === "true";
      if (notify) {
        const denied = checkAuth(req!, secret);
        if (denied) return denied;
      }
      const body = { status: "ok", ...instanceInfo(), writeRecoveryRequired: kv.requiresWriteRecovery() };
      if (!notify) return { status_code: 200, body };
      const source = (body.nativeCapture ?? {}) as Record<string, unknown>;
      const state = JSON.stringify([body.writeRecoveryRequired, source.status ?? "unknown",
        source.discoveryIssues ?? 0, source.captureIssues ?? 0, source.sourceUnavailable ?? 0, source.graphFailures ?? 0,
        Number(source.consecutiveFailures) > 0]);
      const notificationChanged = state !== lastNotificationState;
      lastNotificationState = state;
      return { status_code: 200, body: { ...body, notificationChanged } };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::liveness",
    config: { api_path: "/agentmemory/livez", http_method: "GET" },
  });

  sdk.registerFunction("api::config-flags",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const providerKind = detectLlmProviderKind();
      const embeddingProvider = describeEmbeddingProvider();
      const flags = buildConfigFlags();
      return {
        status_code: 200,
        body: {
          version: VERSION,
          provider: providerKind,
          providerHint: llmOptInHint(),
          embeddingProvider,
          embeddingHint: embeddingOptInHint(),
          flags,
        },
      };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::config-flags",
    config: {
      api_path: "/agentmemory/config/flags",
      http_method: "GET",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::health", 
    async (_req: ApiRequest): Promise<Response> => {
      const health = await getLatestHealth(kv);
      const functionMetrics = metricsStore ? await metricsStore.getAll() : [];
      const circuitBreaker =
        provider && "circuitState" in provider ? provider.circuitState : null;

      const shutdown = shutdownStatus?.();
      const status = shutdownStatus !== undefined && shutdown === undefined ? "starting"
        : shutdown && shutdown.state !== "running" ? (shutdown.state === "failed" ? "shutdown_failed" : "stopping") : health?.status || "healthy";
      const statusCode = ["starting", "critical", "stopping", "shutdown_failed"].includes(status) ? 503 : 200;

      return {
        status_code: statusCode,
        body: {
          status,
          version: VERSION,
          health: health || null,
          functionMetrics,
          circuitBreaker,
          ...instanceMetadata(),
          ...(shutdown ? { shutdown } : {}),
        },
      };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::health",
    config: {
      api_path: "/agentmemory/health",
      http_method: "GET",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::metrics-reset",
    async (req: HttpRequest<{ functionId?: unknown }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const raw = req.body?.functionId;
      const functionId = raw === undefined ? undefined : asNonEmptyString(raw);
      if (functionId === null || (functionId && functionId.length > 256)) {
        return { status_code: 400, body: { error: "functionId must be a non-empty string" } };
      }
      if (!metricsStore) return { status_code: 503, body: { error: "metrics unavailable" } };
      let outcome: { reset: string[]; failed: string[] };
      try {
        outcome = await metricsStore.reset(functionId);
      } catch {
        return { status_code: 503, body: { error: "metrics could not be listed; nothing was reset" } };
      }
      const { reset, failed } = outcome;
      if (reset.length > 0 || failed.length > 0) {
        await recordAudit(kv, "metrics_reset", "api::metrics-reset", reset, { scope: functionId ? "function" : "all", failed });
      }
      if (failed.length > 0) {
        return { status_code: 503, body: { success: false, error: "some metrics could not be reset", reset, failed } };
      }
      return { status_code: 200, body: { success: true, reset } };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::metrics-reset",
    config: {
      api_path: "/agentmemory/metrics/reset",
      http_method: "POST",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  const statusReport = createStatusReporter(sdk, kv, { metricsStore, provider,
    ...(nativeSourceStatus ? { nativeCapture: async (selection: Parameters<typeof readCodexSourceStatus>[2]) => attachCodexCaptureBatch(await readCodexSourceStatus(kv, getAgentId() ?? "", selection), nativeSourceStatus(selection)) } : {}),
  });

  sdk.registerFunction("api::status",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const query = req.query_params ?? {};
      const selection = {
        ...(query.nativeProject !== undefined ? { project: String(query.nativeProject) } : {}),
        ...(query.nativeLimit !== undefined ? { limit: Number(query.nativeLimit) } : {}),
        ...(query.nativeOffset !== undefined ? { offset: Number(query.nativeOffset) } : {}),
        ...(query.nativeHistory !== undefined ? { includeHistory: query.nativeHistory === "true" } : {}),
      };
      if (selection.project !== undefined && (!selection.project.trim() || selection.project !== selection.project.trim() || selection.project === "*" || selection.project.length > 512) ||
          selection.limit !== undefined && (!Number.isSafeInteger(selection.limit) || selection.limit < 1 || selection.limit > 100) ||
          selection.offset !== undefined && (!Number.isSafeInteger(selection.offset) || selection.offset < 0) ||
          query.nativeHistory !== undefined && !["true", "false"].includes(String(query.nativeHistory))) {
        return { status_code: 400, body: { error: "Invalid native capture selection" } };
      }
      const report = { ...await statusReport({ nativeSelection: selection }), ...(shutdownStatus?.() ? { shutdown: shutdownStatus() } : {}) };
      const accept = req.headers?.["accept"] ?? req.headers?.["Accept"];
      const format = req.query_params?.["format"];
      if (prefersHtml(typeof accept === "string" ? accept : undefined, typeof format === "string" ? format : undefined)) {
        const nonce = randomBytes(16).toString("base64");
        return {
          status_code: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
            "Cache-Control": "no-store",
          },
          body: renderStatusHtml(report, nonce, { viewerUrl: statusViewerUrl(req, report.service.ports.viewer) }),
        };
      }
      return { status_code: 200, headers: { "Cache-Control": "no-store" }, body: { ...report, liveEvents: getLiveEventsStats() } };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::status",
    config: { api_path: "/agentmemory/status", http_method: "GET" },
  });

  sdk.registerFunction("api::observe",
    async (req: HttpRequest<Record<string, unknown>>): Promise<Response> => {
      const wire = req.body ?? {};
      const addressed = Object.hasOwn(wire, "expectedStoreId");
      if (addressed && (typeof wire.expectedStoreId !== "string" || !/^[0-9a-f]{64}$/.test(wire.expectedStoreId) ||
          !wire.capture || typeof wire.capture !== "object" || Array.isArray(wire.capture) ||
          Object.keys(wire).some(key => key !== "expectedStoreId" && key !== "capture"))) {
        return { status_code: 400, body: { status: "rejected", error: "Invalid store-addressed capture" } };
      }
      // Older receivers require these fields at the top level. They reject the
      // envelope before writing instead of silently ignoring a store condition.
      const body = addressed ? wire.capture as Record<string, unknown> : wire;
      const hookType = asNonEmptyString(body.hookType);
      const sessionId = asNonEmptyString(body.sessionId);
      const project = asNonEmptyString(body.project);
      const cwd = asNonEmptyString(body.cwd);
      const timestamp = asNonEmptyString(body.timestamp);
      if (!hookType || !sessionId || !project || !cwd || !timestamp) {
        return {
          status_code: 400,
          body: {
            status: "rejected",
            error:
              "hookType, sessionId, project, cwd, and timestamp are required strings",
          },
        };
      }
      const eventId = body.eventId;
      if ((addressed || eventId !== undefined) && !isValidEventId(eventId)) {
        return {
          status_code: 400,
          body: {
            status: "rejected",
            error: "eventId must be 8 to 128 characters of letters, digits, '_', '.', ':' or '-'",
          },
        };
      }
      const payload: HookPayload = {
        hookType: hookType as HookPayload["hookType"],
        sessionId,
        project,
        cwd,
        timestamp,
        data: body.data,
      };
      let result: CaptureResult;
      try {
        result = await sdk.trigger<unknown, CaptureResult>({
          function_id: "mem::capture",
          payload: addressed ? { expectedStoreId: wire.expectedStoreId, capture: { payload, eventId } } : { payload, eventId },
        });
      } catch (error) {
        if (!addressed) throw error;
        return {
          status_code: 503,
          body: { status: "rejected", eventId, retryable: true, error: "Store-addressed capture outcome is unconfirmed" },
        };
      }
      if (result.status === "rejected" && result.code === LEGACY_NATIVE_SESSION_HOLD) return legacyNativeSessionHold();
      return {
        status_code: captureStatusCode(result),
        body: captureResponseBody(result, getCaptureController()?.durability() ?? null),
      };
    },
  );

  sdk.registerFunction("api::capture",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const status = req.query_params?.["status"];
      const limit = Number(req.query_params?.["limit"]) || 50;
      const [summary, list] = await Promise.all([
        getCaptureController()?.status() ?? Promise.resolve(null),
        sdk.trigger({
          function_id: "mem::capture-list",
          payload: {
            ...(status === "pending" || status === "retrying" || status === "dead" ? { status } : {}),
            limit,
          },
        }),
      ]);
      return { status_code: 200, headers: { "Cache-Control": "no-store" }, body: { capture: summary, ...(list as object) } };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::capture",
    config: { api_path: "/agentmemory/capture", http_method: "GET" },
  });

  sdk.registerFunction("api::capture-retry",
    async (req: HttpRequest<{ eventId?: string; all?: boolean }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const body = (req.body ?? {}) as { eventId?: unknown; all?: unknown };
      const eventId = asNonEmptyString(body.eventId);
      if (!eventId && body.all !== true) {
        return { status_code: 400, body: { error: "pass an eventId, or all: true to retry every dead or waiting capture" } };
      }
      const result = await sdk.trigger({
        function_id: "mem::capture-retry",
        payload: eventId ? { eventId } : { all: true },
      });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::capture-retry",
    config: { api_path: "/agentmemory/capture/retry", http_method: "POST" },
  });

  sdk.registerFunction("api::capture-drain",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::capture-drain", payload: {} });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::capture-drain",
    config: { api_path: "/agentmemory/capture/drain", http_method: "POST" },
  });
  sdk.registerTrigger({
    type: "http",
    function_id: "api::observe",
    config: {
      api_path: "/agentmemory/observe",
      http_method: "POST",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::context",
    async (
      req: ApiRequest<{
        sessionId: string;
        project: string;
        budget?: number;
        agentId?: string;
      }>,
    ): Promise<Response> => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const sessionId = asNonEmptyString(body.sessionId);
      const project = asNonEmptyString(body.project);
      if (!sessionId || !project) {
        return {
          status_code: 400,
          body: { error: "sessionId and project are required strings" },
        };
      }
      const budget = parseOptionalPositiveInt(body.budget);
      if (budget === null) {
        return {
          status_code: 400,
          body: { error: "budget must be a positive integer" },
        };
      }
      // Propagate agentId so mem::context applies the same cross-agent
      // isolation filter as mem::search. Honors body.agentId, ?agentId=,
      // or the worker's AGENT_ID fallback under AGENTMEMORY_AGENT_SCOPE=isolated.
      const queryAgentId =
        typeof (req as { query_params?: Record<string, string> })
          .query_params?.["agentId"] === "string"
          ? (req as { query_params: Record<string, string> })
              .query_params["agentId"]
          : undefined;
      const bodyAgentId =
        typeof body.agentId === "string" && body.agentId.trim().length > 0
          ? (body.agentId as string).trim()
          : undefined;
      const payload: {
        sessionId: string;
        project: string;
        budget?: number;
        agentId?: string;
      } = {
        sessionId,
        project,
      };
      if (budget !== undefined) payload.budget = budget;
      const agentId = bodyAgentId ?? queryAgentId;
      if (agentId !== undefined) payload.agentId = agentId;
      const result = await readContext(payload);
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::context",
    config: {
      api_path: "/agentmemory/context",
      http_method: "POST",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::search",
    async (
      req: ApiRequest<{
        query: string;
        limit?: number;
        project?: string;
        cwd?: string;
        format?: string;
        token_budget?: number;
        targetLayer?: SearchLayer;
        agentId?: string;
        trackAccess?: boolean;
      }>,
    ): Promise<Response> => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body.sourceKind !== undefined && body.sourceKind !== "user" && body.sourceKind !== "assistant") {
        return { status_code: 400, body: { error: "sourceKind must be user or assistant" } };
      }
      if (body.retrievalPolicy !== undefined && body.retrievalPolicy !== "automatic") {
        return { status_code: 400, body: { error: "retrievalPolicy must be automatic" } };
      }
      if (body.searchMode !== undefined && body.searchMode !== "keyword" && body.searchMode !== "hybrid") {
        return { status_code: 400, body: { error: "searchMode must be keyword or hybrid" } };
      }
      if (body.targetLayer !== undefined && !isSearchLayer(body.targetLayer)) {
        return { status_code: 400, body: { error: "targetLayer must be one of: all, memory, observation" } };
      }
      const queryAgentId =
        typeof (req as { query_params?: Record<string, string> })
          .query_params?.["agentId"] === "string"
          ? (req as { query_params: Record<string, string> })
              .query_params["agentId"]
          : undefined;
      if (typeof body.query !== "string" || !body.query.trim()) {
        return { status_code: 400, body: { error: "query is required and must be a non-empty string" } };
      }
      const project = normalizeReadProject(body.project);
      if (!project) {
        return {
          status_code: 400,
          body: { error: "project is required; use '*' only for a deliberate cross-project read" },
        };
      }
      if (
        body.limit !== undefined &&
        (!Number.isInteger(body.limit) || (body.limit as number) < 1)
      ) {
        return { status_code: 400, body: { error: "limit must be a positive integer" } };
      }
      for (const field of ["project", "cwd", "agentId"] as const) {
        if (body[field] !== undefined && typeof body[field] !== "string") {
          return { status_code: 400, body: { error: `${field} must be a string` } };
        }
      }
      if (
        body.format !== undefined &&
        (typeof body.format !== "string" ||
          !["full", "compact", "narrative"].includes(body.format.trim().toLowerCase()))
      ) {
        return {
          status_code: 400,
          body: { error: "format must be one of: full, compact, narrative" },
        };
      }
      if (
        body.token_budget !== undefined &&
        (!Number.isInteger(body.token_budget) || (body.token_budget as number) < 1)
      ) {
        return {
          status_code: 400,
          body: { error: "token_budget must be a positive integer" },
        };
      }
      // #817: propagate agentId so the upstream isolation filter
      // applies. Honors body.agentId (POST body), ?agentId=... query
      // param, or implicit fallback to the worker's AGENT_ID when
      // AGENTMEMORY_AGENT_SCOPE=isolated.
      if (body.trackAccess !== undefined && typeof body.trackAccess !== "boolean") {
        return { status_code: 400, body: { error: "trackAccess must be a boolean" } };
      }
      const bodyAgentId =
        typeof body.agentId === "string" && body.agentId.trim().length > 0
          ? (body.agentId as string).trim()
          : undefined;
      const payload = {
        query: body.query.trim(),
        sourceKind: body.sourceKind as "user" | "assistant" | undefined,
        searchMode: body.searchMode as "keyword" | "hybrid" | undefined,
        retrievalPolicy: body.retrievalPolicy as "automatic" | undefined,
        limit: body.limit as number | undefined,
        project,
        cwd: body.cwd as string | undefined,
        format:
          typeof body.format === "string"
            ? body.format.trim().toLowerCase()
            : undefined,
        token_budget: body.token_budget as number | undefined,
        agentId: bodyAgentId ?? queryAgentId,
        trackAccess: body.trackAccess as boolean | undefined,
        callerAgentId: typeof body.callerAgentId === "string" ? body.callerAgentId : undefined,
        targetLayer: body.targetLayer ?? "all",
      };
      const result = await sdk.trigger({ function_id: "mem::search", payload: payload });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::search",
    config: {
      api_path: "/agentmemory/search",
      http_method: "POST",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  registerCompressionApi(sdk, secret);
  sdk.registerTrigger({
    type: "http",
    function_id: "api::compression-status",
    config: {
      http_method: "GET",
      api_path: "/agentmemory/compression",
    },
  });
  sdk.registerTrigger({
    type: "http",
    function_id: "api::compression-retry",
    config: {
      http_method: "POST",
      api_path: "/agentmemory/compression/retry",
    },
  });

  sdk.registerFunction("api::compress-file", 
    async (req: ApiRequest<{ filePath: string }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const filePath = asNonEmptyString(body.filePath);
      if (!filePath) {
        return {
          status_code: 400,
          body: { error: "filePath is required and must be a non-empty string" },
        };
      }
      const result = await sdk.trigger({
        function_id: "mem::compress-file",
        payload: { filePath },
      });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::compress-file",
    config: { api_path: "/agentmemory/compress-file", http_method: "POST" },
  });

  sdk.registerFunction("api::replay::load",
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const sessionId = asNonEmptyString(req.query_params?.["sessionId"]);
      if (!sessionId) {
        return { status_code: 400, body: { error: "sessionId is required" } };
      }
      const result = await sdk.trigger({
        function_id: "mem::replay::load",
        payload: { sessionId },
      });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::replay::load",
    config: { api_path: "/agentmemory/replay/load", http_method: "GET" },
  });

  sdk.registerFunction("api::replay::sessions",
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const sessions = await kv.list<Session>(KV.sessions);
      sessions.sort((a, b) =>
        (b.startedAt || "").localeCompare(a.startedAt || ""),
      );
      return { status_code: 200, body: { success: true, sessions } };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::replay::sessions",
    config: { api_path: "/agentmemory/replay/sessions", http_method: "GET" },
  });

  sdk.registerFunction("api::replay::import",
    async (
      req: ApiRequest<{ path?: string; maxFiles?: number }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const payload: { path?: string; maxFiles?: number } = {};
      if (body.path !== undefined) {
        if (typeof body.path !== "string" || body.path.trim().length === 0) {
          return {
            status_code: 400,
            body: { error: "path must be a non-empty string" },
          };
        }
        payload.path = body.path.trim();
      }
      if (body.maxFiles !== undefined) {
        const n = body.maxFiles as number;
        if (
          !Number.isInteger(n) ||
          n < 1 ||
          n > MAX_FILES_UPPER_BOUND
        ) {
          return {
            status_code: 400,
            body: {
              error: `maxFiles must be an integer between 1 and ${MAX_FILES_UPPER_BOUND}`,
            },
          };
        }
        payload.maxFiles = n;
      }
      const result = await sdk.trigger({
        function_id: "mem::replay::import-jsonl",
        payload,
      });
      return { status_code: 202, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::replay::import",
    config: { api_path: "/agentmemory/replay/import-jsonl", http_method: "POST" },
  });

  sdk.registerFunction("mem::session-owner-reconcile", async (input: SessionAgentReconcileInput) => {
    const sourceRoot = process.env["AGENTMEMORY_CODEX_SOURCE_ROOT"];
    if (!sourceRoot) throw new Error("Managed Codex source root is not configured");
    return reconcileCodexSessionAgent(kv, input, getAgentId() ?? "", (sourcePath, sessionId) =>
      readCodexSourceIdentity(sourceRoot, sourcePath, sessionId), async sessionId =>
      (await readCodexThreadIndex(sourceRoot, { sessionId, limit: 1 })).entries[0], async (sourcePath, sessionId) => {
        const { last } = await readCodexInventory({ sourceRoot, sourcePath, sessionId });
        return { source: last.source, complete: last.caughtUp, cwd: last.cursor.parser.cwd };
      });
  });
  sdk.registerFunction("mem::codex-source-inspect", async (input: CodexSourceInspectInput) => {
    return inspectCodexSource(kv, input, { sourceRoot: process.env["AGENTMEMORY_CODEX_SOURCE_ROOT"] ?? "", agentId: getAgentId() ?? "" });
  });
  const nativeIndexReady = new Set<string>();
  const managedNativeSource = () => ({ sourceRoot: process.env["AGENTMEMORY_CODEX_SOURCE_ROOT"] ?? "", agentId: getAgentId() ?? "", signal: nativeSourceLifecycle.signal });
  sdk.registerFunction("mem::codex-source-initialize", (input: Parameters<typeof initializeCodexSourceCapture>[1]) => nativeSourceLifecycle.run(async () => {
    const result = await initializeCodexSourceCapture(kv, input, managedNativeSource());
    if (!result.dryRun && input.metadataOnly !== true) nativeIndexReady.delete(input.sessionId);
    return result;
  }));
  sdk.registerFunction("mem::codex-source-capture", (input: { sessionId: string; project: string; promptTurnId?: string; promptTextDigest?: string }) => nativeSourceLifecycle.run(async () => {
    if (input.promptTurnId !== undefined && (typeof input.promptTurnId !== "string" || !input.promptTurnId.trim() || input.promptTurnId.length > 512)) throw Error("Invalid prompt turn identity");
    if (input.promptTextDigest !== undefined && (input.promptTurnId === undefined || typeof input.promptTextDigest !== "string" || !/^[a-f0-9]{64}$/.test(input.promptTextDigest))) throw Error("Invalid prompt text digest");
    const result = await captureCodexSourceWindow(kv, input, managedNativeSource(), {
      rebuildIndex: !nativeIndexReady.has(input.sessionId),
      publish: async (rows, eventRows) => {
        await indexRecords(rows, []); await flushIndexSave({ requireSuccess: true });
        for (const observation of eventRows) {
          emitLiveEvent({ id: "compressed-" + observation.id, type: "compressed_observation",
            data: { type: "compressed", observation: publicObservation(observation), sessionId: observation.sessionId } });
        }
      },
    });
    if (result.status === "not_collected") return result;
    if (!result.indexPending) nativeIndexReady.add(input.sessionId);
    if (result.captured > 0) {
      try { onNativeCaptured?.(); } catch { logger.warn("Graph wake deferred after native capture was stored"); }
    }
    if (input.promptTurnId !== undefined) {
      const session = await kv.get<Session>(KV.sessions, input.sessionId);
      const parser = session?.codexNativeCapture?.cursor?.parser;
      return { ...result, promptCaptured: parser?.turnId === input.promptTurnId && parser.normalUserSeen === true
        && (input.promptTextDigest === undefined || parser.userMessages.some(message => message.digest === input.promptTextDigest)) };
    }
    return result;
  }));
  registerCodexSourceBacklog(sdk, kv, () => getAgentId() ?? "", nativeSourceLifecycle);

  sdk.registerFunction("api::session::start",
    async (
      req: ApiRequest<{ sessionId: string; project: string; cwd: string }>,
    ): Promise<Response> => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body.action !== undefined) {
        if (typeof body.action !== "string" || !["reconcile-owner", "inspect-source", "initialize-source", "capture-source", "locate-source"].includes(body.action)) return { status_code: 400, body: { error: "Unsupported session action" } };
        const configurationError = requireConfiguredSecret(secret, "Codex owner reconciliation");
        if (configurationError) return configurationError;
        const authError = checkAuth(req, secret);
        if (authError) return authError;
        if (!process.env["AGENTMEMORY_CODEX_SOURCE_ROOT"]) {
          return { status_code: 503, body: { error: "Managed Codex source root is not configured" } };
        }
        try {
          if (body.action === "locate-source") {
            if (Object.keys(body).some(key => !["action", "project", "sessionId"].includes(key)) ||
                ![body.project, body.sessionId].every(value => typeof value === "string" && value.length > 0 &&
                  value.length <= 512 && value === value.trim() && value !== "*" && !/[\x00-\x1f]/.test(value))) {
              return { status_code: 400, body: { error: "Exact project and sessionId only are required" } };
            }
            const result = await sdk.trigger({ function_id: "mem::codex-source-index", payload: {
              project: body.project, sessionId: body.sessionId,
            } });
            return { status_code: 200, body: result };
          }
          if (body.action === "initialize-source") {
            if (body.metadataOnly !== undefined && typeof body.metadataOnly !== "boolean") return { status_code: 400, body: { error: "metadataOnly must be a boolean" } };
            if (body.metadataOnlyMode !== undefined && (body.metadataOnly !== true || body.metadataOnlyMode !== "finalize-audited")) return { status_code: 400, body: { error: "Unsupported metadata-only mode" } };
            if (body.metadataOnly === true && Object.keys(body).some(key => !["action", "project", "sessionId", "sourcePath", "dryRun", "metadataOnly", "metadataOnlyMode", "expectedVersion", "reason", "reconcileDuplicates", "retainUnmatched", "reviewSourceHolds", "reconcileSourceCwd"].includes(key))) return { status_code: 400, body: { error: "Unsupported metadata-only initialization option" } };
            const result = await sdk.trigger({ function_id: "mem::codex-source-initialize", payload: {
              project: body.project, sessionId: body.sessionId, sourcePath: body.sourcePath,
              dryRun: body.dryRun, metadataOnly: body.metadataOnly, metadataOnlyMode: body.metadataOnlyMode, expectedVersion: body.expectedVersion, reason: body.reason, reconcileDuplicates: body.reconcileDuplicates, retainUnmatched: body.retainUnmatched, reviewSourceHolds: body.reviewSourceHolds, reconcileSourceCwd: body.reconcileSourceCwd,
            } });
            return { status_code: 200, body: result };
          }
          if (body.action === "capture-source") {
            if (body.promptTurnId !== undefined && (typeof body.promptTurnId !== "string" || !body.promptTurnId.trim() || body.promptTurnId.length > 512)) {
              return { status_code: 400, body: { error: "Invalid prompt turn identity" } };
            }
            if (body.promptTextDigest !== undefined && (body.promptTurnId === undefined || typeof body.promptTextDigest !== "string" || !/^[a-f0-9]{64}$/.test(body.promptTextDigest))) {
              return { status_code: 400, body: { error: "Invalid prompt text digest" } };
            }
            const result = await sdk.trigger({ function_id: "mem::codex-source-capture", payload: {
              project: body.project, sessionId: body.sessionId,
              ...(body.promptTurnId !== undefined ? { promptTurnId: body.promptTurnId } : {}),
              ...(body.promptTextDigest !== undefined ? { promptTextDigest: body.promptTextDigest } : {}),
            } }) as { promptCaptured?: boolean; status?: string };
            // Capture has already authenticated and checked canonical source ownership.
            if (result.promptCaptured === false && ["pending", "caught_up", "caught_up_with_holds"].includes(result.status ?? "")) {
              const promptRetryQueued = onNativePromptPending?.({ project: body.project as string,
                sessionId: body.sessionId as string, promptTurnId: body.promptTurnId as string,
                ...(body.promptTextDigest !== undefined ? {promptTextDigest: body.promptTextDigest as string} : {}) }) ?? false;
              return { status_code: 200, body: { ...result, promptRetryQueued } };
            }
            return { status_code: 200, body: result };
          }
          if (body.action === "inspect-source") {
            if (body.verifyEof !== undefined && (typeof body.verifyEof !== "boolean" || body.verifyEof && body.includeTransports !== true)) {
              return { status_code: 400, body: { error: "EOF verification requires a boolean option and includeTransports" } };
            }
            if (body.includeTransports !== undefined && (typeof body.includeTransports !== "boolean" ||
                body.includeTransports && typeof body.sourcePath !== "string")) return { status_code: 400, body: { error: "Transport inspection requires a boolean option and explicit logical sourcePath" } };
            if ((body.sourcePath === undefined || body.includeTransports !== undefined || body.verifyEof !== undefined) && Object.keys(body).some(key => !["action", "project", "sessionId", "sourcePath", "limit", "includeTransports", "verifyEof"].includes(key))) {
              return { status_code: 400, body: { error: "Source inspection accepts only exact scope, optional logical sourcePath and limit" } };
            }
            const result = await sdk.trigger({ function_id: "mem::codex-source-inspect", payload: {
              project: body.project, sessionId: body.sessionId, sourcePath: body.sourcePath, limit: body.limit,
              ...(body.includeTransports !== undefined ? { includeTransports: body.includeTransports } : {}),
              ...(body.verifyEof !== undefined ? { verifyEof: body.verifyEof } : {}),
            } });
            return { status_code: 200, body: result };
          }
          const result = await sdk.trigger({ function_id: "mem::session-owner-reconcile", payload: {
            project: body.project, sessionId: body.sessionId, sourcePath: body.sourcePath,
            dryRun: body.dryRun, expectedVersion: body.expectedVersion, reason: body.reason,
          } });
          return { status_code: 200, body: result };
        } catch (error) {
          if (body.action === "locate-source") return { status_code: 409, body: { success: false, error: "Source index lookup unavailable or scope denied",
            ...(isSourceIndexCwdMismatch(error) ? { reason: SOURCE_INDEX_CWD_MISMATCH_REASON } : {}) } };
          return { status_code: 409, body: { success: false, error: error instanceof Error ? error.message : "Owner reconciliation failed" } };
        }
      }
      const sessionId = asNonEmptyString(body.sessionId);
      const project = asNonEmptyString(body.project);
      const cwd = asNonEmptyString(body.cwd);
      if (!sessionId || !project || !cwd) {
        return {
          status_code: 400,
          body: {
            error: "sessionId, project, and cwd are required non-empty strings",
          },
        };
      }
      const title = typeof body.title === "string" ? stripPrivateData(body.title.trim()) : undefined;
      // allow session/start to override AGENT_ID from request body
      // (multi-agent runtimes that route many roles through one server
      // process). Falls back to the AGENT_ID env on the server.
      const requestAgentId =
        typeof body.agentId === "string" && body.agentId.trim().length > 0
          ? body.agentId.trim().slice(0, 128)
          : undefined;
      const agentId = requestAgentId ?? getAgentId();
      if (body.collectionScope === "codex-text") {
        if (agentId !== getAgentId()) return { status_code: 409, body: { error: "Codex collection scope is unavailable" } };
        try {
          const collectionScope = await codexCollectionScopeForCapture(kv, { sessionId, project, cwd, codex: true },
            { sourceRoot: process.env.AGENTMEMORY_CODEX_SOURCE_ROOT, agentId });
          if (collectionScope) return { status_code: 200, body: { skipped: true, captureScope: collectionScope } };
        } catch (error) {
          if (!(error instanceof CodexCollectionScopeError)) throw error;
          return { status_code: 409, body: { error: "Codex collection scope is unavailable" } };
        }
      }
      const start = await withKeyedLock(sessionLifecycleLockKey(sessionId), async () => {
        const existing = await kv.get<Session>(KV.sessions, sessionId);
        const prepared = prepareSessionStart(existing, {
          sessionId,
          project,
          cwd,
          ...(title ? { title } : {}),
          ...(agentId ? { agentId } : {}),
        });
        if (!prepared.success) return prepared;
          await kv.set(KV.sessions, sessionId, prepared.session);
          await addSessionToProjectIndex(kv, prepared.session.project, {
            id: prepared.session.id, startedAt: prepared.session.startedAt,
            ...(prepared.session.agentId ? { agentId: prepared.session.agentId } : {}),
          }).catch(error => logger.warn("session project index update failed", { error: String(error) }));
          return prepared;
      });
      if (!start.success) {
        return { status_code: 409, body: start };
      }
      const session = start.session;
      const contextResult = await readContext({
        sessionId,
        project,
        ...(session.agentId ? { agentId: session.agentId } : {}),
      });
      return {
        status_code: 200,
        body: { session, context: contextResult.context },
      };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::session::start",
    config: {
      api_path: "/agentmemory/session/start",
      http_method: "POST",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::session::exclude",
    async (
      req: ApiRequest<{
        sessionId: string;
        project: string;
        cwd: string;
        reason: string;
      }>,
    ): Promise<Response> => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const sessionId = asNonEmptyString(body.sessionId);
      const project = asNonEmptyString(body.project);
      const cwd = asNonEmptyString(body.cwd);
      const reason = asNonEmptyString(body.reason);
      if (!sessionId || !project || !cwd || !reason) {
        return {
          status_code: 400,
          body: {
            error: "sessionId, project, cwd, and reason are required non-empty strings",
          },
        };
      }

      const result = await withKeyedLock(sessionLifecycleLockKey(sessionId), async () => {
        const existing = await kv.get<Session>(KV.sessions, sessionId);
        if (!existing) {
          return { status_code: 404, body: { error: "session not found" } };
        }
        if (existing.project !== project || existing.cwd !== cwd) {
          return {
            status_code: 409,
            body: { error: "session project or cwd mismatch" },
          };
        }
        if (existing.captureExcluded &&
          !(existing.captureExclusionReason === "codex_internal_prompt" && reason !== "codex_internal_prompt")) {
          return {
            status_code: 200,
            body: {
              success: true,
              captureExcluded: true,
              sessionId,
              alreadyExcluded: true,
            },
          };
        }

        const hasNormalCapture = !isExcludedCodexAmbientSession(existing) &&
          (existing.observationCount > 0 ||
            (!!existing.firstPrompt?.trim() && !isCodexInternalAmbientText(existing.firstPrompt)));
        if (reason === "codex_internal_prompt" && hasNormalCapture) {
          const internalTurnId = asNonEmptyString(body.turnId);
          if (existing.codexCaptureTurnId != null && (!internalTurnId || internalTurnId === existing.codexCaptureTurnId)) {
            await kv.update(KV.sessions, sessionId, [
              { type: "set", path: "codexCaptureTurnId", value: null },
              { type: "set", path: "updatedAt", value: new Date().toISOString() },
            ]);
            await safeAudit(kv, "session_exclude", "api::session::exclude", [sessionId],
              { project, reason, preservedActiveSession: true, turnId: internalTurnId });
          }
          return { status_code: 200, body: { success: true, preservedActiveSession: true, sessionId } };
        }
        const captureExclusionReason = reason.slice(0, 128);
        const updatedAt = new Date().toISOString();
        await kv.update<Session>(KV.sessions, sessionId, [
          { type: "set", path: "captureExcluded", value: true },
          { type: "set", path: "codexCaptureTurnId", value: null },
          {
            type: "set",
            path: "captureExclusionReason",
            value: captureExclusionReason,
          },
          { type: "set", path: "updatedAt", value: updatedAt },
        ]);
        await safeAudit(
          kv,
          "session_exclude",
          "api::session::exclude",
          [sessionId],
          { project, reason: captureExclusionReason },
        );
        return {
          status_code: 200,
          body: { success: true, captureExcluded: true, sessionId },
        };
      });

      return result;
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::session::exclude",
    config: {
      api_path: "/agentmemory/session/exclude",
      http_method: "POST",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::session::end",
    async (req: ApiRequest<{ sessionId: string; final?: boolean }>): Promise<Response> => {
      const sessionId = asNonEmptyString((req.body as Record<string, unknown>)?.sessionId);
      if (!sessionId) {
        return {
          status_code: 400,
          body: { error: "sessionId is required and must be a non-empty string" },
        };
      }
      if (req.body?.final !== undefined && typeof req.body.final !== "boolean") {
        return { status_code: 400, body: { error: "final must be a boolean" } };
      }
      if (req.body?.final === false && getFinalizeIdleMs() > 0) {
        const deferred = await deferSessionFinalize(kv, sessionId);
        return { status_code: 200, body: deferred };
      }
      const completed = await finishHookSession(kv, sessionId);
      if (!completed.success) {
        if (completed.error === "already_completed") return { status_code: 200, body: { success: true, ended: false, reason: "already_completed" } };
        return { status_code: 200, body: { success: true, skipped: true, reason: "session_missing_or_incomplete" } };
      }
      // Fan out session-stopped lifecycle (non-blocking).
      try {
        sdk.trigger({
          function_id: "event::session::stopped",
          payload: { sessionId },
          action: TriggerAction.Void(),
        }).catch(err => logger.warn("event::session::stopped trigger failed", { sessionId, error: String(err) }));
      } catch (err) {
        logger.warn("event::session::stopped trigger failed", {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return { status_code: 200, body: { success: true, ended: true } };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::session::end",
    config: {
      api_path: "/agentmemory/session/end",
      http_method: "POST",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::summarize", 
    async (req: ApiRequest<{ sessionId: string }>): Promise<Response> => {
      const sessionId = asNonEmptyString((req.body as Record<string, unknown>)?.sessionId);
      if (!sessionId) {
        return { status_code: 400, body: { error: "sessionId is required" } };
      }
      const result = await sdk.trigger({
        function_id: "mem::summarize",
        payload: { sessionId },
        timeoutMs: getSummaryTriggerTimeoutMs(),
      });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::summarize",
    config: {
      api_path: "/agentmemory/summarize",
      http_method: "POST",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::session::commit",
    async (req: ApiRequest): Promise<Response> => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const sha = asNonEmptyString(body.sha);
      if (!sha) {
        return {
          status_code: 400,
          body: { error: "sha is required and must be a non-empty string" },
        };
      }
      const sessionId = asNonEmptyString(body.sessionId) ?? undefined;
      const branch = asNonEmptyString(body.branch) ?? undefined;
      const repo = asNonEmptyString(body.repo) ?? undefined;
      const rawMessage = asNonEmptyString(body.message);
      const message = rawMessage ? stripPrivateData(rawMessage) : undefined;
      const author = asNonEmptyString(body.author) ?? undefined;
      const authoredAt = asNonEmptyString(body.authoredAt) ?? undefined;
      const files = Array.isArray(body.files)
        ? (body.files as unknown[]).filter(
            (f): f is string => typeof f === "string" && f.length > 0,
          )
        : undefined;

      const link = await withKeyedLock(`commit:${sha}`, async () => {
        const existing = await kv.get<CommitLink>(KV.commits, sha);
        const sessionSet = new Set<string>(existing?.sessionIds ?? []);
        if (sessionId) sessionSet.add(sessionId);
        const merged: CommitLink = {
          sha,
          shortSha: existing?.shortSha ?? sha.slice(0, 7),
          branch: branch ?? existing?.branch,
          repo: repo ?? existing?.repo,
          message: message ?? existing?.message,
          author: author ?? existing?.author,
          authoredAt: authoredAt ?? existing?.authoredAt,
          files: files ?? existing?.files,
          sessionIds: Array.from(sessionSet),
          linkedAt: existing?.linkedAt ?? new Date().toISOString(),
        };
        await kv.set(KV.commits, sha, merged);
        return merged;
      });

      if (sessionId) {
        await withKeyedLock(sessionLifecycleLockKey(sessionId), async () => {
          const session = await kv.get<Session>(KV.sessions, sessionId);
          if (!session) return;
          const shaSet = new Set<string>(session.commitShas ?? []);
          shaSet.add(sha);
          session.commitShas = Array.from(shaSet);
          await kv.set(KV.sessions, sessionId, session);
        });
      }

      return { status_code: 200, body: { commit: link } };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::session::commit",
    config: {
      api_path: "/agentmemory/session/commit",
      http_method: "POST",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::session::by-commit",
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const sha = asNonEmptyString(req.query_params?.["sha"]);
      if (!sha) {
        return {
          status_code: 400,
          body: { error: "sha is required and must be a non-empty string" },
        };
      }
      const link = await kv.get<CommitLink>(KV.commits, sha);
      if (!link) {
        return {
          status_code: 404,
          body: { error: "no sessions linked to this commit" },
        };
      }
      const fetched = await Promise.all(
        (link.sessionIds ?? []).map((sid) => kv.get<Session>(KV.sessions, sid)),
      );
      const sessions = fetched.filter(
        (session): session is Session =>
          session !== null && !isExcludedCodexAmbientSession(session),
      );
      return {
        status_code: 200,
        body: {
          commit: { ...link, sessionIds: sessions.map((session) => session.id) },
          sessions,
        },
      };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::session::by-commit",
    config: {
      api_path: "/agentmemory/session/by-commit",
      http_method: "GET",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::commits",
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const branch = asNonEmptyString(req.query_params?.["branch"]);
      const repo = asNonEmptyString(req.query_params?.["repo"]);
      const rawLimit = parseOptionalInt(req.query_params?.["limit"]);
      const limit = Math.max(1, Math.min(500, rawLimit ?? 100));
      const all = await kv.list<CommitLink>(KV.commits);
      const visibleSessionIds = new Set(
        (await kv.list<Session>(KV.sessions))
          .filter((session) => !isExcludedCodexAmbientSession(session))
          .map((session) => session.id),
      );
      const filtered = all
        .filter((c) => !branch || c.branch === branch)
        .filter((c) => !repo || c.repo === repo)
        .sort((a, b) => ((a.linkedAt ?? "") < (b.linkedAt ?? "") ? 1 : -1))
        .slice(0, limit)
        .map((commit) => ({
          ...commit,
          sessionIds: (commit.sessionIds ?? []).filter((sessionId) =>
            visibleSessionIds.has(sessionId),
          ),
        }));
      return { status_code: 200, body: { commits: filtered } };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::commits",
    config: {
      api_path: "/agentmemory/commits",
      http_method: "GET",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::sessions",
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const sessions = await kv.list<Session>(KV.sessions);
      const project = normalizeReadProject(req.query_params?.["project"]);
      if (!project) {
        return {
          status_code: 400,
          body: {
            error:
              "project is required; use '*' only for a deliberate cross-project read",
          },
        };
      }
      const includeExcluded = req.query_params?.["includeExcluded"] === "true";
      const sessionId = asNonEmptyString(req.query_params?.["sessionId"]);
      if (includeExcluded && (project === "*" || !sessionId)) {
        return {
          status_code: 400,
          body: {
            error: "includeExcluded requires an exact project and sessionId",
          },
        };
      }
      const limit = Math.max(
        1,
        Math.min(500, parseOptionalInt(req.query_params?.["limit"]) ?? 100),
      );
      const offset = Math.max(
        0,
        parseOptionalInt(req.query_params?.["offset"]) ?? 0,
      );
      const archived = await readArchiveVisibility(kv);
      const listQuery = parseListQuery(req.query_params);
      const time = parseTimeBounds(req.query_params);
      if ("error" in time) return { status_code: 400, body: { error: time.error } };
      const eligible: Session[] = selectSessionPage(sessions, {
        project, sessionId: sessionId ?? undefined, includeExcluded,
        limit: sessions.length, offset: 0,
        order: req.query_params?.["order"] === "asc" ? "asc" : "desc",
        agentId: requestReadOwner(req.query_params?.["agentId"], req.query_params?.["callerAgentId"]),
      }, archived).sessions;
      const facets = req.query_params?.["facets"] === "true" ? sessionFacets(eligible) : undefined;
      const filtered = eligible.filter(s => inTimeRange(s.startedAt, time.bounds.startedAfter, time.bounds.startedBefore) &&
        inTimeRange(s.endedAt, time.bounds.endedAfter, time.bounds.endedBefore)).filter(s => !listQuery.status || s.status === listQuery.status)
        .filter(s => matchesText(listQuery.q, typeof s.summary === "string" ? s.summary : undefined, s.firstPrompt, s.cwd, s.id, s.project, s.agentId));
      if (listQuery.cursor && !isSessionCursor(listQuery.cursor)) return { status_code: 400, body: { error: "Invalid session cursor" } };
      const paged = pageSessions(filtered, listQuery.cursor, limit, offset, req.query_params?.["order"] === "asc" ? "asc" : "desc");
      const page = paged.page;
      // Bounded fan-out: each kv.get is a full engine invocation, so
      // Promise.all over hundreds of sessions saturates the invocation
      // pool. Batch in chunks of 10 (parallel within a chunk, sequential
      // across chunks); the summaries array stays index-aligned with
      // the requested page.
      const summaries: Array<SessionSummary | null> = [];
      for (let batch = 0; batch < page.length; batch += 10) {
        const chunk = page.slice(batch, batch + 10);
        const results = await Promise.all(
          chunk.map((s) =>
            readVisibleSessionSummary(kv, s, archived, resolveReadAgentId(req.query_params?.["agentId"], "api::sessions")),
          ),
        );
        summaries.push(...results);
      }
      // Only the authenticated exact managed-session lookup exposes a fixed scope label.
      const owner = getAgentId(), sourceRoot = process.env.AGENTMEMORY_CODEX_SOURCE_ROOT;
      const scopedOwner = requestReadOwner(req.query_params?.["agentId"], req.query_params?.["callerAgentId"]);
      const exactOwned = sessions.find(s => s.id === sessionId);
      const collectionRequested = req.query_params?.["collectionScope"] === "codex-text";
      if (collectionRequested) {
        const configured = requireConfiguredSecret(secret, "Codex collection scope");
        if (configured) return configured;
      }
      if (collectionRequested && (!sessionId || !owner || scopedOwner && scopedOwner !== owner ||
          exactOwned && (exactOwned.agentId !== owner || !eligible.some(s => s.id === sessionId)) ||
          !exactOwned && project !== "*"))
        return { status_code: 409, body: { error: "Codex collection scope is unavailable" } };
      let captureScope;
      if (collectionRequested && sessionId && owner && sourceRoot) {
        try { captureScope = await readCodexCollectionScope(sourceRoot, sessionId, exactOwned?.cwd); }
        catch { return { status_code: 409, body: { error: "Codex collection scope is unavailable" } }; }
      }
      const withSummary = page.map((s, i) =>
        summaries[i] ? { ...s, summary: summaries[i] } : s,
      );
      return {
        status_code: 200,
        body: {
          sessions: withSummary,
          ...(collectionRequested && sourceRoot ? { collectionScopeChecked: true } : {}),
          ...(captureScope ? { captureScope } : {}),
          total: filtered.length,
          limit,
          offset: paged.offset,
          nextOffset: paged.nextOffset,
          nextCursor: paged.nextCursor,
          ...(facets ? { facets } : {}),
        },
      };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::sessions",
    config: { api_path: "/agentmemory/sessions", http_method: "GET" },
  });

  sdk.registerFunction("api::observations",
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const sessionId = asNonEmptyString(req.query_params?.["sessionId"]);
      if (!sessionId)
        return { status_code: 400, body: { error: "sessionId required" } };
      const observations = await kv.list<CompressedObservation>(
        KV.observations(sessionId),
      );
      const session = await kv.get<Session>(KV.sessions, sessionId);
      const archived = await readArchiveVisibility(kv);
      const project = normalizeReadProject(req.query_params?.["project"]);
      if (!project) {
        return {
          status_code: 400,
          body: { error: "project is required; use '*' only for a deliberate cross-project read" },
        };
      }
      if (
        !session ||
        isExcludedCodexAmbientSession(session) ||
        archived({ kind: "session", id: sessionId }) ||
        (project !== "*" && session.project !== project)
      ) {
        return { status_code: 404, body: { error: "session not found in project" } };
      }
      const filterAgentId = resolveReadAgentId(req.query_params?.["agentId"], "api::observations");
      const limit = Math.max(1, Math.min(500, parseOptionalInt(req.query_params?.["limit"]) ?? 100));
      const offset = Math.max(0, parseOptionalInt(req.query_params?.["offset"]) ?? 0);
      const listQuery = parseListQuery(req.query_params);
      const minImportance = parseOptionalFiniteNumber(req.query_params?.["minImportance"]);
      if (minImportance === null) return { status_code: 400, body: { error: "minImportance must be a finite number" } };
      const filtered = observations
        .filter((observation) => observation.sessionId === sessionId)
        .filter((observation) => !archived({ kind: "observation", id: observation.id, sessionId }))
        .map((observation) => sanitizeCodexAmbientObservation(observation))
        .filter((observation): observation is CompressedObservation => !!observation)
        .filter((observation) => !filterAgentId || observation.agentId === filterAgentId)
        .filter(o => !listQuery.type || o.type === listQuery.type)
        .filter(o => matchesText(listQuery.q, o.title, o.subtitle, o.narrative, o.id, ...(o.facts ?? []), ...(o.files ?? [])))
        .filter(o => minImportance === undefined || (o.importance ?? 0) >= minImportance)
        .sort((a, b) => {
          const comparison = String(a.timestamp ?? "").localeCompare(String(b.timestamp ?? "")) || a.id.localeCompare(b.id);
          return req.query_params?.["order"] === "asc" ? comparison : -comparison;
        });
      const paged = pageByOffset(filtered, listQuery.cursor, limit, offset);
      const page = paged.page;
      return {
        status_code: 200,
        body: {
          observations: page.map(publicObservation),
          nextCursor: paged.nextCursor,
          total: filtered.length,
          limit,
          offset: paged.offset,
          nextOffset: paged.nextOffset,
        },
      };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::observations",
    config: { api_path: "/agentmemory/observations", http_method: "GET" },
  });

  sdk.registerFunction("api::observations-locate",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const project = normalizeReadProject(req.query_params?.["project"]);
      if (!project) return { status_code: 400, body: { error: "project is required; use '*' only for a deliberate cross-project read" } };
      const archived = await readArchiveVisibility(kv);
      const filterAgent = resolveReadAgentId(req.query_params?.["agentId"], "api::observations-locate");
      const raw = req.query_params?.["ids"];
      const ids = (Array.isArray(raw) ? raw.join(",") : String(raw ?? ""))
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
        .slice(0, 200);
      if (ids.length === 0) return { status_code: 400, body: { error: "ids required" } };
      const index = getSearchIndex();
      const sessions: Record<string, string> = {};
      for (const id of ids) {
        const sessionId = index.sessionOf(id);
        if (!sessionId || id.startsWith("mem_") || sessionId === "lesson") continue;
        const session = await kv.get<Session>(KV.sessions, sessionId);
        if (!session || isExcludedCodexAmbientSession(session) || archived({ kind: "session", id: sessionId })
          || (project !== "*" && session.project !== project) || (filterAgent && session.agentId !== filterAgent)) continue;
        const observation = await kv.get<CompressedObservation>(KV.observations(sessionId), id);
        if (!observation || observation.id !== id || observation.sessionId !== sessionId
          || archived({ kind: "observation", id, sessionId }) || !sanitizeCodexAmbientObservation(observation)
          || (filterAgent && observation.agentId !== filterAgent)) continue;
        sessions[id] = sessionId;
      }
      return { status_code: 200, body: { sessions } };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::observations-locate",
    config: { api_path: "/agentmemory/observations/locate", http_method: "GET" },
  });

  sdk.registerFunction("api::file-context", 
    async (
      req: ApiRequest<{ sessionId: string; files: string[]; project?: string; agentId?: string }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::file-context", payload: { sessionId: req.body?.sessionId, files: req.body?.files, project: req.body?.project, agentId: req.body?.agentId } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::file-context",
    config: { api_path: "/agentmemory/file-context", http_method: "POST" },
  });

  sdk.registerFunction("api::enrich",
    async (
      req: ApiRequest<{
        sessionId: string;
        files: string[];
        terms?: string[];
        toolName?: string;
        project?: string;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (
        !req.body?.sessionId ||
        typeof req.body.sessionId !== "string" ||
        !Array.isArray(req.body?.files) ||
        req.body.files.length === 0 ||
        !req.body.files.every((f: unknown) => typeof f === "string")
      ) {
        return {
          status_code: 400,
          body: {
            error: "sessionId (string) and files (string[]) are required",
          },
        };
      }
      if (
        req.body.terms !== undefined &&
        (!Array.isArray(req.body.terms) ||
          !req.body.terms.every((t: unknown) => typeof t === "string"))
      ) {
        return {
          status_code: 400,
          body: { error: "terms must be an array of strings" },
        };
      }
      if (
        req.body.project !== undefined &&
        (typeof req.body.project !== "string" || !req.body.project.trim())
      ) {
        return {
          status_code: 400,
          body: { error: "project must be a non-empty string" },
        };
      }
      const result = await sdk.trigger({
        function_id: "mem::enrich",
        payload: {
          sessionId: req.body.sessionId,
          files: req.body.files,
          ...(req.body.terms !== undefined && { terms: req.body.terms }),
          ...(req.body.toolName !== undefined && { toolName: req.body.toolName }),
          ...(req.body.project !== undefined && { project: req.body.project }),
        },
      });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::enrich",
    config: { api_path: "/agentmemory/enrich", http_method: "POST" },
  });

  sdk.registerFunction("api::remember",
    async (
      req: ApiRequest<{
        content: string;
        type?: string;
        concepts?: string[];
        files?: string[];
        ttlDays?: number;
        sourceObservationIds?: string[];
        sources?: ObservationSourceInput[];
        project?: string;
        agentId?: string;
        callerAgentId?: string;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (
        !req.body?.content ||
        typeof req.body.content !== "string" ||
        !req.body.content.trim()
      ) {
        return { status_code: 400, body: { error: "content is required" } };
      }
      if (
        typeof req.body.project !== "string" ||
        !req.body.project.trim() ||
        req.body.project.trim() === "*"
      ) {
        return {
          status_code: 400,
          body: { error: "exact project is required and '*' is read-only" },
        };
      }
      const fieldError = rememberFieldsError(req.body);
      if (fieldError) return { status_code: 400, body: { error: fieldError } };
      const result = await sdk.trigger({
        function_id: "mem::remember",
        payload: {
          content: req.body.content,
          ...(req.body.type !== undefined && { type: req.body.type }),
          ...normalizeRememberFields(req.body),
          ...(req.body.sources !== undefined && { sources: req.body.sources }),
          ...(req.body.project !== undefined && { project: req.body.project }),
          ...(typeof req.body.agentId === "string" && req.body.agentId.trim()
            ? { agentId: req.body.agentId.trim() }
            : {}),
          ...(typeof req.body.callerAgentId === "string" && req.body.callerAgentId.trim()
            ? { callerAgentId: req.body.callerAgentId.trim() }
            : {}),
        },
      });
      if (
        result &&
        typeof result === "object" &&
        (result as { success?: boolean }).success === false
      ) {
        return { status_code: 422, body: result };
      }
      return { status_code: 201, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::remember",
    config: { api_path: "/agentmemory/remember", http_method: "POST" },
  });

  sdk.registerFunction("api::forget", 
    async (
      req: ApiRequest<{
        sessionId?: string;
        observationIds?: string[];
        memoryId?: string;
        project?: string;
        dryRun?: boolean;
        action?: string;
        expectedVersion?: number;
        reason?: string;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.sessionId && !req.body?.memoryId) {
        return {
          status_code: 400,
          body: { error: "sessionId or memoryId is required" },
        };
      }
      try {
        const result = await sdk.trigger({ function_id: "mem::forget", payload: {
          sessionId: req.body.sessionId,
          observationIds: req.body.observationIds,
          memoryId: req.body.memoryId,
          project: req.body.project,
          dryRun: req.body.dryRun,
          action: req.body.action,
          expectedVersion: req.body.expectedVersion,
          reason: req.body.reason,
        } });
        return { status_code: 200, body: result };
      } catch (error) {
        const result = archiveOperationError(error);
        if (result.retryable) return { status_code: 409, body: result };
        if (/^(?:invocation_failed: )?Forget ownership mismatch$/.test(result.error)) {
          return { status_code: 403, body: { success: false, error: "Forget ownership mismatch", code: "ownership_mismatch", retryable: false } };
        }
        throw error;
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::forget",
    config: { api_path: "/agentmemory/forget", http_method: "POST" },
  });

  sdk.registerFunction("api::consolidate", 
    async (
      req: ApiRequest<{ project?: string; minObservations?: number }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::consolidate", payload: req.body });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::consolidate",
    config: { api_path: "/agentmemory/consolidate", http_method: "POST" },
  });

  sdk.registerFunction("api::patterns", 
    async (req: ApiRequest<{ project?: string; agentId?: string; limit?: number }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::patterns", payload: {
        project: req.body?.project, ...(req.body?.agentId !== undefined ? { agentId: req.body.agentId } : {}),
        ...(req.body?.limit !== undefined ? { limit: req.body.limit } : {}),
      } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::patterns",
    config: { api_path: "/agentmemory/patterns", http_method: "POST" },
  });

  sdk.registerFunction("api::generate-rules", 
    async (req: ApiRequest<{ project?: string; agentId?: string }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::generate-rules", payload: { project: req.body?.project, agentId: req.body?.agentId } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::generate-rules",
    config: { api_path: "/agentmemory/generate-rules", http_method: "POST" },
  });

  sdk.registerFunction("api::migrate",
    async (
      req: ApiRequest<{ dbPath?: string; step?: string; dryRun?: boolean }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const hasStep =
        typeof req.body?.step === "string" && req.body.step.trim().length > 0;
      const hasDbPath =
        typeof req.body?.dbPath === "string" && req.body.dbPath.trim().length > 0;
      if (!hasStep && !hasDbPath) {
        return {
          status_code: 400,
          body: { error: "Either step (string) or dbPath (string) is required" },
        };
      }
      const result = await sdk.trigger({
        function_id: "mem::migrate",
        payload: {
          ...(req.body.step !== undefined && { step: req.body.step }),
          ...(req.body.dbPath !== undefined && { dbPath: req.body.dbPath }),
          ...(req.body.dryRun !== undefined && { dryRun: req.body.dryRun }),
        },
      });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::migrate",
    config: { api_path: "/agentmemory/migrate", http_method: "POST" },
  });

  sdk.registerFunction("api::evict", 
    async (req: ApiRequest<{ dryRun?: boolean }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const dryRun =
        req.query_params?.["dryRun"] === "true" || req.body?.dryRun === true;
      const result = await sdk.trigger({ function_id: "mem::evict", payload: { dryRun } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::evict",
    config: { api_path: "/agentmemory/evict", http_method: "POST" },
  });

  sdk.registerFunction("api::smart-search",
    async (
      req: ApiRequest<{
        query?: string;
        expandIds?: Array<string | { obsId: string; sessionId?: string }>;
        exactExpansion?: boolean;
        trackAccess?: boolean;
        limit?: number;
        project?: string;
        includeLessons?: boolean;
        targetLayer?: SearchLayer;
        agentId?: string;
        callerAgentId?: string;
        sessionId?: string;
        source?: string;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (req.body?.exactExpansion !== undefined && typeof req.body.exactExpansion !== "boolean") return {status_code: 400, body: {error: "exactExpansion must be a boolean"}};
      if (req.body?.trackAccess !== undefined && typeof req.body.trackAccess !== "boolean") return {status_code: 400, body: {error: "trackAccess must be a boolean"}};
      if (req.body?.targetLayer !== undefined && !isSearchLayer(req.body.targetLayer)) {
        return { status_code: 400, body: { error: "targetLayer must be one of: all, memory, observation" } };
      }
      const body = req.body ?? {};
      for (const field of ["query", "project", "agentId", "callerAgentId", "sessionId", "source"] as const) {
        if (body[field] !== undefined && typeof body[field] !== "string") {
          return { status_code: 400, body: { error: `${field} must be a string` } };
        }
      }
      if (body.includeLessons !== undefined && typeof body.includeLessons !== "boolean") {
        return { status_code: 400, body: { error: "includeLessons must be a boolean" } };
      }
      if (body.expandIds !== undefined && (
        !Array.isArray(body.expandIds) || !body.expandIds.every((entry) => {
          if (typeof entry === "string") return entry.trim().length > 0;
          return entry && typeof entry === "object" &&
            typeof entry.obsId === "string" && entry.obsId.trim().length > 0 &&
            (entry.sessionId === undefined || (typeof entry.sessionId === "string" && entry.sessionId.trim().length > 0));
        })
      )) {
        return { status_code: 400, body: { error: "expandIds must be an array of non-empty IDs or objects with obsId and optional sessionId strings" } };
      }
      const expandIds = body.expandIds?.map((entry) => {
        if (typeof entry === "string") return entry.trim();
        if (entry.sessionId !== undefined) return { obsId: entry.obsId.trim(), sessionId: entry.sessionId.trim() };
        return entry.obsId.trim();
      });
      if (!body.query?.trim() && !expandIds?.length) {
        return {
          status_code: 400,
          body: { error: "query or expandIds is required" },
        };
      }
      const project = normalizeReadProject(req.body?.project);
      if (!project) {
        return {
          status_code: 400,
          body: { error: "project is required; use '*' only for a deliberate cross-project read" },
        };
      }
      // #771: route the X-Agentmemory-Source header into the payload so
      // the followup-rate diagnostic can skip viewer-originated calls.
      // Body wins if both are set (advanced callers explicitly override).
      const headers = (req.headers || {}) as Record<string, string | string[] | undefined>;
      const sourceHeader = headers["x-agentmemory-source"] ?? headers["X-Agentmemory-Source"];
      const sourceFromHeader = Array.isArray(sourceHeader) ? sourceHeader[0] : sourceHeader;
      // Whitelist payload fields explicitly ??REST endpoints never pass
      // the raw request body through to sdk.trigger (AGENTS.md security
      // section). Drops unknown fields so a misbehaving client can't
      // inject downstream-only options.
      const payload = {
        query: body.query?.trim() || undefined,
        expandIds,
        exactExpansion: body.exactExpansion,
        trackAccess: body.trackAccess,
        limit: req.body?.limit,
        project,
        includeLessons: req.body?.includeLessons,
        targetLayer: req.body?.targetLayer ?? "all",
        agentId: req.body?.agentId,
        callerAgentId: req.body?.callerAgentId,
        sessionId: req.body?.sessionId,
        source: req.body?.source ?? sourceFromHeader,
      };
      const result = await sdk.trigger({ function_id: "mem::smart-search", payload });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::smart-search",
    config: { api_path: "/agentmemory/smart-search", http_method: "POST" },
  });

  // #771: read-back endpoint for the followup-rate diagnostic. Returns
  // a directional signal — overcounts on legitimate query refinement —
  // so help text + the CLI status line carry the same caveat.
  sdk.registerFunction("api::diagnostic-followup",
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({
        function_id: "mem::diagnostic::followup-stats",
        payload: {},
      });
      return {
        status_code: 200,
        body: {
          ...(result as Record<string, unknown>),
          caveat:
            "Directional signal: overcounts on legitimate query refinement. " +
            "Tune via AGENTMEMORY_FOLLOWUP_WINDOW_SECONDS.",
        },
      };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::diagnostic-followup",
    config: {
      api_path: "/agentmemory/diagnostics/followup",
      http_method: "GET",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::timeline", 
    async (
      req: ApiRequest<{
        anchor: string;
        project?: string;
        agentId?: string;
        before?: number;
        after?: number;
        offset?: number;
        trackAccess?: boolean;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const body = req.body;
      if (!body || typeof body.anchor !== "string" || !body.anchor.trim()) {
        return { status_code: 400, body: { error: "anchor is required" } };
      }
      for (const name of ["before", "after", "offset"] as const) {
        const value = body[name];
        if (value !== undefined && (typeof value !== "number"
          || !Number.isSafeInteger(value) || value < 0)) {
          return { status_code: 400, body: { error: name + " must be a non-negative safe integer" } };
        }
      }
      if (body.project !== undefined && (typeof body.project !== "string" || !body.project.trim())) {
        return { status_code: 400, body: { error: "project must be a non-empty string" } };
      }
      if (body.trackAccess !== undefined && typeof body.trackAccess !== "boolean") {
        return { status_code: 400, body: { error: "trackAccess must be a boolean" } };
      }
      const result = await sdk.trigger({ function_id: "mem::timeline", payload: {
        anchor: body.anchor,
        project: body.project?.trim(),
        agentId: body.agentId,
        before: body.before,
        after: body.after,
        offset: body.offset,
        trackAccess: body.trackAccess,
      } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::timeline",
    config: { api_path: "/agentmemory/timeline", http_method: "POST" },
  });

  sdk.registerFunction("api::profile", 
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const project = req.query_params["project"] as string;
      if (!project) {
        return {
          status_code: 400,
          body: { error: "project query param is required" },
        };
      }
      const result = await sdk.trigger({ function_id: "mem::profile", payload: { project, agentId: req.query_params["agentId"] } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::profile",
    config: { api_path: "/agentmemory/profile", http_method: "GET" },
  });

  sdk.registerFunction("api::export",
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const payload = parseExportOptions(req.query_params, "query");
      if ("error" in payload) return { status_code: 400, body: payload };
      const result = await sdk.trigger({
        function_id: "mem::export",
        payload,
      });
      const resp = result as { success?: boolean; oversized?: boolean; code?: string };
      if (resp?.success === false && resp.code === "LEGACY_NATIVE_SESSION_HOLD") return { status_code: 409, body: result };
      if (resp?.success === false && resp?.oversized === true) {
        return { status_code: 413, body: result };
      }
      if (resp?.success === false) return { status_code: 400, body: result };
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::export",
    config: { api_path: "/agentmemory/export", http_method: "GET" },
  });

  sdk.registerFunction("api::import", 
    async (
      req: ApiRequest<{
        exportData: unknown;
        strategy?: "merge" | "replace" | "skip";
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.exportData) {
        return { status_code: 400, body: { error: "exportData is required" } };
      }
      try {
        const result = await sdk.trigger({ function_id: "mem::import", payload: req.body });
        return { status_code: 200, body: result };
      } catch (error) {
        const result = archiveOperationError(error);
        if (result.retryable) return { status_code: 409, body: result };
        throw error;
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::import",
    config: { api_path: "/agentmemory/import", http_method: "POST" },
  });

  sdk.registerFunction("api::relations", 
    async (
      req: ApiRequest<{ sourceId: string; targetId: string; type: string }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.sourceId || !req.body?.targetId || !req.body?.type) {
        return {
          status_code: 400,
          body: { error: "sourceId, targetId, and type are required" },
        };
      }
      const result = await sdk.trigger({ function_id: "mem::relate", payload: req.body });
      return { status_code: 201, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::relations",
    config: { api_path: "/agentmemory/relations", http_method: "POST" },
  });

  sdk.registerFunction("api::evolve", 
    async (
      req: ApiRequest<{
        memoryId: string;
        newContent: string;
        newTitle?: string;
        newType?: string;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.memoryId || !req.body?.newContent) {
        return {
          status_code: 400,
          body: { error: "memoryId and newContent are required" },
        };
      }
        const result = await sdk.trigger({ function_id: "mem::evolve", payload: {
          memoryId: req.body.memoryId, newContent: req.body.newContent,
          ...(req.body.newTitle !== undefined ? { newTitle: req.body.newTitle } : {}),
          ...(req.body.newType !== undefined ? { newType: req.body.newType } : {}),
        } });
      if (result?.success === false) return { status_code: result.code === "not_found" ? 404 : result.code === "not_latest" ? 409 : 400, body: result };
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::evolve",
    config: { api_path: "/agentmemory/evolve", http_method: "POST" },
  });

  sdk.registerFunction("api::auto-forget", 
    async (req: ApiRequest<{ dryRun?: boolean }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const dryRun =
        req.query_params?.["dryRun"] === "true" || req.body?.dryRun === true;
      const result = await sdk.trigger({ function_id: "mem::auto-forget", payload: { dryRun } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::auto-forget",
    config: { api_path: "/agentmemory/auto-forget", http_method: "POST" },
  });

  sdk.registerFunction("api::claude-bridge-read", 
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      try {
        const result = await sdk.trigger({ function_id: "mem::claude-bridge-read", payload: {} });
        return { status_code: 200, body: result };
      } catch {
        return {
          status_code: 404,
          body: { error: "Claude bridge not enabled" },
        };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::claude-bridge-read",
    config: { api_path: "/agentmemory/claude-bridge/read", http_method: "GET" },
  });

  sdk.registerFunction("api::claude-bridge-sync", 
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      try {
        const result = await sdk.trigger({ function_id: "mem::claude-bridge-sync", payload: {} });
        return { status_code: 200, body: result };
      } catch {
        return {
          status_code: 404,
          body: { error: "Claude bridge not enabled" },
        };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::claude-bridge-sync",
    config: {
      api_path: "/agentmemory/claude-bridge/sync",
      http_method: "POST",
    },
  });

  sdk.registerFunction("api::graph-query",
    async (
      req: ApiRequest<{
        startNodeId?: string;
        nodeType?: string;
        maxDepth?: number;
        query?: string;
        queries?: string[];
        project?: string;
        limit?: number;
        offset?: number;
        edgeLimit?: number;
        edgeOffset?: number;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const project = asNonEmptyString(req.body?.project);
      if (!project) {
        return {
          status_code: 400,
          body: { error: "project is required for graph query" },
        };
      }
      const queries = req.body?.queries;
      if (queries !== undefined && (
        !Array.isArray(queries)
        || queries.length < 1
        || queries.length > 8
        || queries.some((query) => typeof query !== "string" || !query.trim() || query.length > 128)
      )) {
        return {
          status_code: 400,
          body: { error: "queries must contain 1-8 non-empty strings up to 128 characters" },
        };
      }
      // Whitelist payload fields explicitly; AGENTS.md security rule:
      // REST endpoints never pass raw req.body through to sdk.trigger.
      const payload = {
        startNodeId: req.body?.startNodeId,
        nodeType: req.body?.nodeType,
        maxDepth: req.body?.maxDepth,
        query: req.body?.query,
        queries: queries?.map((query) => query.trim()),
        project,
        limit: req.body?.limit,
        offset: req.body?.offset,
        edgeLimit: req.body?.edgeLimit,
        edgeOffset: req.body?.edgeOffset,
      };
      try {
        const result = await sdk.trigger({ function_id: "mem::graph-query", payload });
        return { status_code: 200, body: result };
      } catch (error) {
        return {
          status_code: 503,
          body: {
            error:
              error instanceof Error ? error.message : "Knowledge graph query failed",
          },
        };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-query",
    config: { api_path: "/agentmemory/graph/query", http_method: "POST" },
  });

  sdk.registerFunction("api::graph-upsert",
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const body = (req.body ?? {}) as unknown as Record<string, unknown>;
      const project = asNonEmptyString(body.project);
      if (!project || project === "*") {
        return {
          status_code: 400,
          body: { error: "exact project is required for graph upsert" },
        };
      }
      if (!Array.isArray(body.sources) || !Array.isArray(body.nodes)) {
        return {
          status_code: 400,
          body: { error: "sources and nodes must be arrays" },
        };
      }
      if (body.edges !== undefined && !Array.isArray(body.edges)) {
        return { status_code: 400, body: { error: "edges must be an array" } };
      }
      const result = await sdk.trigger({
        function_id: "mem::graph-upsert",
        payload: {
          project,
          sources: body.sources,
          sharedSources: body.sharedSources,
          nodes: body.nodes,
          edges: body.edges,
        },
      });
      const failed =
        result &&
        typeof result === "object" &&
        (result as { success?: boolean }).success === false;
      return { status_code: failed ? 422 : 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-upsert",
    config: { api_path: "/agentmemory/graph/upsert", http_method: "POST" },
  });

  sdk.registerFunction("api::graph-provenance-reconcile",
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const body = (req.body ?? {}) as unknown as Record<string, unknown>;
      const project = asNonEmptyString(body.project);
      const reason = asNonEmptyString(body.reason);
      const targets = parseGraphProvenanceTargets(body.targets);
      if (!project || project === "*" || !reason || !targets) {
        return {
          status_code: 400,
          body: { error: "exact project, non-empty reason, and valid targets are required" },
        };
      }
      if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") {
        return { status_code: 400, body: { error: "dryRun must be a boolean" } };
      }
      const result = await sdk.trigger({
        function_id: "mem::graph-provenance-reconcile",
        payload: {
          project,
          targets,
          reason,
          dryRun: body.dryRun,
          action: body.action,
        },
      });
      const failed =
        result &&
        typeof result === "object" &&
        (result as { success?: boolean }).success === false;
      return { status_code: failed ? 422 : 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-provenance-reconcile",
    config: {
      api_path: "/agentmemory/graph/provenance/reconcile",
      http_method: "POST",
    },
  });

  sdk.registerFunction("api::graph-project-purge",
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const body = (req.body ?? {}) as unknown as Record<string, unknown>;
      const project = asNonEmptyString(body.project);
      const reason = asNonEmptyString(body.reason);
      if (!project || project === "*" || !reason) {
        return {
          status_code: 400,
          body: { error: "exact project and non-empty reason are required" },
        };
      }
      if (!Array.isArray(body.nodeIds) || !Array.isArray(body.edgeIds)) {
        return {
          status_code: 400,
          body: { error: "nodeIds and edgeIds must be arrays" },
        };
      }
      const result = await sdk.trigger({
        function_id: "mem::graph-project-purge",
        payload: {
          project,
          nodeIds: body.nodeIds,
          edgeIds: body.edgeIds,
          reason,
        },
      });
      const failed =
        result &&
        typeof result === "object" &&
        (result as { success?: boolean }).success === false;
      return { status_code: failed ? 422 : 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-project-purge",
    config: {
      api_path: "/agentmemory/graph/project-purge",
      http_method: "POST",
    },
  });

  sdk.registerFunction("api::archive", async (req: ApiRequest): Promise<Response> => {
    const authErr = checkAuth(req, secret);
    if (authErr) return authErr;
    let payload;
    try { payload = parseArchiveToolInput(req.body); }
    catch (error) { return { status_code: 400, body: { error: error instanceof Error ? error.message : "Invalid archive request" } }; }
    try {
      const result = await sdk.trigger({ function_id: "mem::archive", payload });
      return { status_code: result && typeof result === "object" && (result as { success?: boolean }).success === false ? 422 : 200, body: result };
    } catch (error) {
      const result = archiveOperationError(error);
      return { status_code: result.retryable ? 409 : 422, body: result };
    }
  });
  sdk.registerTrigger({ type: "http", function_id: "api::archive",
    config: { api_path: "/agentmemory/archive", http_method: "POST" } });

  sdk.registerFunction("api::graph-stats", 
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      try {
        const result = await sdk.trigger({ function_id: "mem::graph-stats", payload: {} });
        return { status_code: 200, body: result };
      } catch {
        return graphDisabledResponse();
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-stats",
    config: { api_path: "/agentmemory/graph/stats", http_method: "GET" },
  });

  // #814: explicit snapshot rebuild endpoint. Pays the full graph
  // enumeration once and persists a top-degree subgraph + aggregate
  // counts so subsequent /graph/query and /graph/stats calls skip the
  // unbounded kv.list. Operator-grade endpoint exposed for the viewer
  // banner action and CLI repair.
  sdk.registerFunction("api::graph-snapshot-rebuild",
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      try {
        const result = await sdk.trigger({
          function_id: "mem::graph-snapshot-rebuild",
          payload: {},
        });
        return { status_code: 200, body: result };
      } catch {
        return graphDisabledResponse();
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-snapshot-rebuild",
    config: { api_path: "/agentmemory/graph/snapshot-rebuild", http_method: "POST" },
  });

  // #814 v2: clean-restart endpoint for legacy corpora too large for
  // safe rebuild. Wipes graph state without touching observations, so
  // recall + history stay intact while the graph rebuilds incrementally
  // from new extracts (or a one-shot /graph/build replay).
  sdk.registerFunction("api::graph-reset",
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      try {
        const result = await sdk.trigger({
          function_id: "mem::graph-reset",
          payload: {},
        });
        return { status_code: 200, body: result };
      } catch {
        return graphDisabledResponse();
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-reset",
    config: { api_path: "/agentmemory/graph/reset", http_method: "POST" },
  });

  sdk.registerFunction("api::graph-node",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const id = asNonEmptyString(req.query_params?.["id"]);
      if (!id) return { status_code: 400, body: { error: "id required" } };
      const cursor = req.query_params?.["cursor"];
      const limit = parseOptionalPositiveInt(req.query_params?.["limit"]);
      if (cursor !== undefined && typeof cursor !== "string") return { status_code: 400, body: { error: "cursor must be a string" } };
      if (limit === null || (limit !== undefined && limit > 200)) return { status_code: 400, body: { error: "limit must be an integer between 1 and 200" } };
      try {
        const detail = await describeGraphNode(kv, id, { cursor: cursor || undefined, limit });
        if (!detail) return { status_code: 404, body: { error: "graph node not found", id } };
        if ("error" in detail) return { status_code: 503, body: detail };
        return { status_code: 200, body: detail };
      } catch (error) {
        if (error instanceof GraphIndexError && error.message === "Invalid or expired graph posting cursor") {
          return { status_code: 400, body: { error: "Invalid or expired graph cursor" } };
        }
        return { status_code: 503, body: { error: "Graph node index is unavailable" } };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-node",
    config: { api_path: "/agentmemory/graph/node", http_method: "GET" },
  });

  sdk.registerFunction("api::graph-compact",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const { scope, offset, limit } = body;
      if (scope !== undefined && !(await import("../functions/graph.js")).COMPACT_SCOPES.includes(scope as GraphCompactScope)) {
        return { status_code: 400, body: { error: "scope must be nodes, edges, history or snapshot" } };
      }
      if (offset !== undefined && !(Number.isInteger(offset) && (offset as number) >= 0)) {
        return { status_code: 400, body: { error: "offset must be a non-negative integer" } };
      }
      if (limit !== undefined && !(Number.isInteger(limit) && (limit as number) >= 1)) {
        return { status_code: 400, body: { error: "limit must be a positive integer" } };
      }
      try {
        const result = await sdk.trigger({
          function_id: "mem::graph-compact",
          payload: { scope, offset, limit },
        });
        if ((result as { success?: boolean } | null)?.success === false) {
          return { status_code: 500, body: { error: "Graph compaction failed" } };
        }
        return { status_code: 200, body: result };
      } catch (err) {
        if (err instanceof InvocationError && err.code === "TIMEOUT") {
          return {
            status_code: 504,
            body: { error: "Graph compaction timed out; pass scope, offset and limit to run it in slices" },
          };
        }
        return { status_code: 500, body: { error: "Graph compaction failed" } };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-compact",
    config: { api_path: "/agentmemory/graph/compact", http_method: "POST" },
  });

  sdk.registerFunction("api::graph-extract",
    async (req: ApiRequest<{
      project?: unknown;
      sessionId?: unknown;
      observations: unknown[];
    }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (
        !Array.isArray(req.body?.observations) ||
        req.body.observations.length === 0
      ) {
        return {
          status_code: 400,
          body: { error: "observations array is required" },
        };
      }
      const project = typeof req.body?.project === "string"
        ? req.body.project.trim()
        : "";
      const sessionId = typeof req.body?.sessionId === "string"
        ? req.body.sessionId.trim()
        : "";
      if ((project && !sessionId) || (!project && sessionId)) {
        return {
          status_code: 400,
          body: { error: "project and sessionId must be supplied together" },
        };
      }
      try {
        const result = await sdk.trigger({
          function_id: "mem::graph-extract",
          payload: {
            observations: req.body.observations,
            ...(project ? { project, sessionId } : {}),
          },
        });
        return { status_code: 200, body: result };
      } catch {
        return graphDisabledResponse();
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-extract",
    config: { api_path: "/agentmemory/graph/extract", http_method: "POST" },
  });

  // Backfill the knowledge graph from existing compressed observations.
  // Viewer calls this when the graph is empty (#666). Iterates every
  // session, collects observations that have a `title` (compressed only),
  // and feeds them through `mem::graph-extract` in batches.
  sdk.registerFunction("api::graph-build",
    async (req: ApiRequest<{ batchSize?: number }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const batchSize = Math.max(
        1,
        Math.min(100, Number((req.body as { batchSize?: number })?.batchSize) || 25),
      );
      try {
        const sessions = (await kv.list<Session>(KV.sessions)).filter(
          (session) => !isExcludedCodexAmbientSession(session),
        );
        let totalNodes = 0;
        let totalEdges = 0;
        let batchesRun = 0;
        for (const session of sessions) {
          const sid = session?.id;
          if (typeof sid !== "string" || sid.length === 0) continue;
          const observations = await kv.list<CompressedObservation>(KV.observations(sid));
          const compressed = observations
            .map((observation) => sanitizeCodexAmbientObservation(observation))
            .filter(
              (o): o is CompressedObservation =>
                o !== null && typeof o.title === "string" && o.title.length > 0,
            );
          if (compressed.length === 0) continue;
          for (let i = 0; i < compressed.length; i += batchSize) {
            const batch = compressed.slice(i, i + batchSize);
            try {
              const result = (await sdk.trigger({
                function_id: "mem::graph-extract",
                payload: {
                  project: session.project,
                  sessionId: sid,
                  observations: batch,
                },
              })) as { success?: boolean; nodesAdded?: number; edgesAdded?: number };
              if (result?.success) {
                totalNodes += Number(result.nodesAdded) || 0;
                totalEdges += Number(result.edgesAdded) || 0;
              }
              batchesRun++;
            } catch (err) {
              logger.warn("graph-build batch failed", {
                sessionId: sid,
                batchIndex: Math.floor(i / batchSize),
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }
        return {
          status_code: 200,
          body: {
            success: true,
            sessions: sessions.length,
            batches: batchesRun,
            nodes: totalNodes,
            edges: totalEdges,
          },
        };
      } catch {
        return graphDisabledResponse();
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-build",
    config: { api_path: "/agentmemory/graph/build", http_method: "POST" },
  });

  // Import graphify's structural graph (graphify-out/graph.json) into the
  // memory graph. Deterministic, no LLM call; idempotent via the graph
  // name-index upsert.
  sdk.registerFunction("api::graph-import-graphify",
    async (req: ApiRequest<{ path?: string; cwd?: string }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const { path, cwd } = req.body ?? {};
      if (
        (path !== undefined && typeof path !== "string") ||
        (cwd !== undefined && typeof cwd !== "string")
      ) {
        return {
          status_code: 400,
          body: { error: "path and cwd must be strings when provided" },
        };
      }
      try {
        const result = await sdk.trigger({
          function_id: "mem::graph::import-graphify",
          payload: {
            ...(path !== undefined ? { path } : {}),
            ...(cwd !== undefined ? { cwd } : {}),
          },
        });
        return { status_code: 200, body: result };
      } catch {
        return graphDisabledResponse();
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-import-graphify",
    config: { api_path: "/agentmemory/graph/import-graphify", http_method: "POST" },
  });

  const consolidationStatus = createConsolidationStatusReader(kv);
  sdk.registerFunction("api::consolidation-status",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      return { status_code: 200, body: await consolidationStatus() };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::consolidation-status",
    config: { api_path: "/agentmemory/consolidation/status", http_method: "GET" },
  });

  sdk.registerFunction("api::consolidate-pipeline",
    async (req: ApiRequest<{ tier?: string }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      try {
        const result = await sdk.trigger({ function_id: "mem::consolidate-pipeline", payload: req.body || {},
         });
        return { status_code: 200, body: result };
      } catch {
        return consolidationDisabledResponse();
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::consolidate-pipeline",
    config: {
      api_path: "/agentmemory/consolidate-pipeline",
      http_method: "POST",
    },
  });

  sdk.registerFunction("api::team-share", 
    async (
      req: ApiRequest<{ itemId: string; itemType: string; project?: string }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.itemId || !req.body?.itemType) {
        return {
          status_code: 400,
          body: { error: "itemId and itemType are required" },
        };
      }
      try {
        const result = await sdk.trigger({ function_id: "mem::team-share", payload: req.body });
        return { status_code: 201, body: result };
      } catch {
        return { status_code: 404, body: { error: "Team memory not enabled" } };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::team-share",
    config: { api_path: "/agentmemory/team/share", http_method: "POST" },
  });

  sdk.registerFunction("api::team-feed", 
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      try {
        const parsedLimit = parseOptionalInt(req.query_params?.["limit"]);
        const limit = parsedLimit ?? 20;
        const result = await sdk.trigger({ function_id: "mem::team-feed", payload: { limit } });
        return { status_code: 200, body: result };
      } catch {
        return { status_code: 404, body: { error: "Team memory not enabled" } };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::team-feed",
    config: { api_path: "/agentmemory/team/feed", http_method: "GET" },
  });

  sdk.registerFunction("api::team-profile", 
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      try {
        const result = await sdk.trigger({ function_id: "mem::team-profile", payload: {} });
        return { status_code: 200, body: result };
      } catch {
        return { status_code: 404, body: { error: "Team memory not enabled" } };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::team-profile",
    config: { api_path: "/agentmemory/team/profile", http_method: "GET" },
  });

  sdk.registerFunction("api::audit",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const params = req.query_params || {};
      const parsedLimit = parseOptionalInt(params["limit"]);
      const dateFrom = asNonEmptyString(params["dateFrom"]);
      const dateTo = asNonEmptyString(params["dateTo"]);
      for (const [name, value] of [["dateFrom", dateFrom], ["dateTo", dateTo]] as const) {
        if (value && Number.isNaN(new Date(value).getTime())) {
          return { status_code: 400, body: { error: `invalid date: ${name}` } };
        }
      }
      const result = await sdk.trigger<unknown, AuditQueryResult>({ function_id: "mem::audit-query", payload: {
        operation: asNonEmptyString(params["operation"]),
        dateFrom,
        dateTo,
        query: asNonEmptyString(params["q"]),
        limit: Math.min(Math.max(parsedLimit ?? 50, 1), 1000),
      } });
      return {
        status_code: 200,
        body: {
          entries: result.entries,
          legacyFrozen: result.legacyFrozen,
          legacyFrozenBytes: result.legacyFrozenBytes,
          success: true,
        },
      };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::audit",
    config: { api_path: "/agentmemory/audit", http_method: "GET" },
  });

  sdk.registerFunction("api::governance-delete", 
    async (
      req: ApiRequest<{ memoryIds: string[]; reason?: string; project?: string }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.memoryIds || !Array.isArray(req.body.memoryIds)) {
        return {
          status_code: 400,
          body: { error: "memoryIds array is required" },
        };
      }
      const result = await sdk.trigger({ function_id: "mem::governance-delete", payload: {
        memoryIds: req.body.memoryIds, reason: req.body.reason, project: req.body.project,
      } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::governance-delete",
    config: {
      api_path: "/agentmemory/governance/memories",
      http_method: "DELETE",
    },
  });

  sdk.registerFunction("api::governance-bulk", 
    async (
      req: ApiRequest<{
        type?: string[];
        dateFrom?: string;
        dateTo?: string;
        qualityBelow?: number;
        dryRun?: boolean;
        project?: string;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::governance-bulk", payload: {
        type: req.body?.type, dateFrom: req.body?.dateFrom, dateTo: req.body?.dateTo,
        qualityBelow: req.body?.qualityBelow, dryRun: req.body?.dryRun, project: req.body?.project,
      } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::governance-bulk",
    config: {
      api_path: "/agentmemory/governance/bulk-delete",
      http_method: "POST",
    },
  });

  sdk.registerFunction("api::snapshots", 
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      try {
        const result = await sdk.trigger({ function_id: "mem::snapshot-list", payload: {} });
        return { status_code: 200, body: result };
      } catch {
        return { status_code: 404, body: { error: "Snapshots not enabled" } };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::snapshots",
    config: { api_path: "/agentmemory/snapshots", http_method: "GET" },
  });

  sdk.registerFunction("api::snapshot-create", 
    async (req: ApiRequest<{ message?: string }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      try {
        const result = await sdk.trigger({ function_id: "mem::snapshot-create", payload: req.body || {},
         });
        return { status_code: 201, body: result };
      } catch {
        return { status_code: 404, body: { error: "Snapshots not enabled" } };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::snapshot-create",
    config: { api_path: "/agentmemory/snapshot/create", http_method: "POST" },
  });

  sdk.registerFunction("api::snapshot-restore", 
    async (req: ApiRequest<{ commitHash: string }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.commitHash) {
        return { status_code: 400, body: { error: "commitHash is required" } };
      }
      try {
        const result = await sdk.trigger({ function_id: "mem::snapshot-restore", payload: req.body });
        return { status_code: 200, body: result };
      } catch {
        return { status_code: 404, body: { error: "Snapshots not enabled" } };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::snapshot-restore",
    config: { api_path: "/agentmemory/snapshot/restore", http_method: "POST" },
  });

  sdk.registerFunction("api::memories",
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const project = normalizeReadProject(req.query_params?.["project"]);
      if (!project) {
        return {
          status_code: 400,
          body: { error: "project is required; use '*' only for a deliberate cross-project read" },
        };
      }
      const memories = await collectAll<import("../types.js").Memory>(kv, KV.memories);
      const latest = req.query_params?.["latest"] === "true";
      // agentId filter. Request param wins, env AGENT_ID (when
      // scope=isolated) is the fallback. Shared mode keeps the tag but
      // does not restrict the list endpoint. Pass agentId=* to opt out
      // of the env scope entirely. includeOrphans=true surfaces
      // pre-AGENT_ID memories whose agentId is undefined.
      const filterAgentId = resolveReadAgentId(requestReadOwner(req.query_params?.["agentId"],
        req.query_params?.["callerAgentId"]), "api::memories");
      const includeOrphans = req.query_params?.["includeOrphans"] === "true";
      let filtered = latest ? currentMemoryHeads(memories) : memories;
      const archived = await readArchiveVisibility(kv);
      filtered = filtered.filter(memory => !archived({ kind: "memory", id: memory.id }));
      if (project !== "*") {
        filtered = filtered.filter((memory) => memory.project === project);
      }
      if (filterAgentId) {
        filtered = filtered.filter(
          (m) =>
            m.agentId === filterAgentId ||
            (includeOrphans && m.agentId === undefined),
        );
      }

      const facets = req.query_params?.["facets"] === "true" ? memoryFacets(filtered) : undefined;
      const listQuery = parseListQuery(req.query_params);
      if (listQuery.project && listQuery.project !== "*") filtered = filtered.filter((m) => m.project === listQuery.project);
      if (listQuery.type) filtered = filtered.filter((m) => m.type === listQuery.type);
      const fromSession = asNonEmptyString(req.query_params?.["sessionId"]);
      if (fromSession) {
        const needsObservations = filtered.some(
          (m) => !(m.sessionIds ?? []).includes(fromSession) && (m.sourceObservationIds?.length ?? 0) > 0,
        );
        const sessionObsIds = needsObservations
          ? new Set(
              (await kv.list<CompressedObservation>(KV.observations(fromSession)).catch(() => []))
                .map((o) => o.id),
            )
          : new Set<string>();
        filtered = filtered.filter(
          (m) =>
            (m.sessionIds ?? []).includes(fromSession) ||
            (m.sourceObservationIds ?? []).some((id) => sessionObsIds.has(id)),
        );
      }
      let searchMode: "hybrid" | "keyword" | undefined;
      if (listQuery.q) {
        const ranked = await rankMemoryIds(listQuery.q, LIST_PAGE_MAX, new Set(filtered.map(memory => memory.id)));
        searchMode = ranked.mode;
        const byId = new Map(filtered.map((m) => [m.id, m]));
        filtered = ranked.ids
          .map((id: string) => byId.get(id))
          .filter((m): m is import("../types.js").Memory => m !== undefined);
      }

      // viewer + `agentmemory status` were hitting this endpoint to
      // count memories. On a real corpus (8K+ memories) the unbounded
      // response either timed out at the iii engine boundary ("Invocation
      // stopped") or arrived too large for the viewer to render ??so the
      // UI showed 0 memories despite a healthy store. Two opt-in modes:
      //   ?count=true       ??totals only, no payload
      //   ?limit=N&offset=M ??page slice (default unlimited for back-compat)
      if (req.query_params?.["count"] === "true") {
        // Match the SAME scope that the list path applies ??returning
        // unfiltered totals here would leak cross-agent counts to a
        // caller that's blocked from the underlying rows.
        return {
          status_code: 200,
          body: {
            total: filtered.length,
            latestCount: currentMemoryHeads(filtered).length,
          },
        };
      }

      const rawLimit = req.query_params?.["limit"];
      const rawOffset = req.query_params?.["offset"];
      const parsedLimit =
        typeof rawLimit === "string" ? Number(rawLimit) : Number.NaN;
      const parsedOffset =
        typeof rawOffset === "string" ? Number(rawOffset) : Number.NaN;
      const limit =
        Number.isInteger(parsedLimit) && parsedLimit > 0
          ? Math.min(parsedLimit, 5000)
          : undefined;
      const offset =
        Number.isInteger(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;
      let sliced = filtered;
      let nextCursor: string | null = null;
      if (listQuery.q) {
        if (limit !== undefined || listQuery.cursor) {
          const paged = pageByOffset(
            filtered,
            listQuery.cursor ?? (offset > 0 ? encodeCursor({ offset }) : undefined),
            limit ?? LIST_PAGE_MAX,
          );
          sliced = paged.page;
          nextCursor = paged.nextCursor;
        }
      } else {
        sortByKeyDesc(filtered, memorySortKey, (m) => m.id);
        if (listQuery.cursor) {
          const paged = pageAfterCursor(
            filtered,
            memorySortKey,
            (m) => m.id,
            listQuery.cursor,
            limit ?? LIST_PAGE_MAX,
          );
          sliced = paged.page;
          nextCursor = paged.nextCursor;
        } else if (limit !== undefined) {
          sliced = filtered.slice(offset, offset + limit);
          const last = sliced[sliced.length - 1];
          nextCursor =
            last && offset + limit < filtered.length
              ? encodeCursor({ key: memorySortKey(last), id: last.id })
              : null;
        }
      }

      const body = {
        memories: sliced,
        total: filtered.length,
        offset,
        limit: limit ?? null,
        nextCursor,
        ...(searchMode ? { search: { query: listQuery.q, mode: searchMode } } : {}),
        ...(facets ? { facets } : {}),
      };
      const oversized = checkPayloadFrameSize(body, "use ?limit and ?cursor to page");
      if (oversized) return { status_code: 413, body: oversized };
      return { status_code: 200, body };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::memories",
    config: { api_path: "/agentmemory/memories", http_method: "GET" },
  });

  sdk.registerFunction("api::memory-by-id",
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const id = req.path_params?.["id"];
      if (!id || typeof id !== "string") {
        return { status_code: 400, body: { error: "id path parameter is required" } };
      }
      const project = normalizeReadProject(req.query_params?.["project"]);
      if (!project) {
        return {
          status_code: 400,
          body: { error: "project is required; use '*' only for a deliberate cross-project read" },
        };
      }
      const memory = await kv.get<import("../types.js").Memory>(KV.memories, id);
      const archived = await readArchiveVisibility(kv);
      if (!memory || archived({ kind: "memory", id }) || (project !== "*" && memory.project !== project)) {
        return { status_code: 404, body: { error: `memory not found: ${id}` } };
      }
      return { status_code: 200, body: { memory } };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::memory-by-id",
    config: { api_path: "/agentmemory/memories/:id", http_method: "GET" },
  });

  sdk.registerFunction("api::semantic-list",
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const page = await visibleRecordPage<import("../types.js").SemanticMemory>(kv, "semantic", req.query_params);
      const body = { semantic: page.items, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
      const oversized = checkPayloadFrameSize(body, "use ?limit and ?cursor to page");
      if (oversized) return { status_code: 413, body: oversized };
      return { status_code: 200, body };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::semantic-list",
    config: { api_path: "/agentmemory/semantic", http_method: "GET" },
  });

  sdk.registerFunction("api::procedural-list",
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const page = await visibleRecordPage<import("../types.js").ProceduralMemory>(kv, "procedural", req.query_params);
      const body = { procedural: page.items, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
      const oversized = checkPayloadFrameSize(body, "use ?limit and ?cursor to page");
      if (oversized) return { status_code: 413, body: oversized };
      return { status_code: 200, body };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::procedural-list",
    config: { api_path: "/agentmemory/procedural", http_method: "GET" },
  });

  sdk.registerFunction("api::relations-list",
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const relations = await collectAll<import("../types.js").MemoryRelation>(kv, KV.relations);
      const body = { relations };
      const oversized = checkPayloadFrameSize(body, "export relations with /mesh/export, which pages");
      if (oversized) return { status_code: 413, body: oversized };
      return { status_code: 200, body };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::relations-list",
    config: { api_path: "/agentmemory/relations", http_method: "GET" },
  });

  sdk.registerFunction("api::vision-search",
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const queryText = asNonEmptyString(body["queryText"]);
      const queryImageRef = asNonEmptyString(body["queryImageRef"]);
      const queryImageBase64 = asNonEmptyString(body["queryImageBase64"]);
      const sessionId = asNonEmptyString(body["sessionId"]);
      if (!queryText && !queryImageRef && !queryImageBase64) {
        return {
          status_code: 400,
          body: { error: "queryText, queryImageRef, or queryImageBase64 required" },
        };
      }
      const topKParsed = parseOptionalPositiveInt(body["topK"]);
      if (topKParsed === null) {
        return { status_code: 400, body: { error: "topK must be a positive integer" } };
      }
      const payload: Record<string, unknown> = {};
      if (queryText) payload["queryText"] = queryText;
      if (queryImageRef) payload["queryImageRef"] = queryImageRef;
      if (queryImageBase64) payload["queryImageBase64"] = queryImageBase64;
      if (sessionId) payload["sessionId"] = sessionId;
      if (topKParsed !== undefined) payload["topK"] = Math.min(50, topKParsed);
      const result = await sdk.trigger({ function_id: "mem::vision-search", payload });
      const resp = result as { success?: boolean; error?: string };
      if (resp?.success === false) {
        return { status_code: resp.error?.includes("disabled") ? 503 : 400, body: resp };
      }
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::vision-search",
    config: { api_path: "/agentmemory/vision-search", http_method: "POST" },
  });

  sdk.registerFunction("api::vision-embed",
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const imageRef = asNonEmptyString(body["imageRef"]);
      const sessionId = asNonEmptyString(body["sessionId"]);
      const observationId = asNonEmptyString(body["observationId"]);
      if (!imageRef) {
        return { status_code: 400, body: { error: "imageRef is required" } };
      }
      const payload: Record<string, unknown> = { imageRef };
      if (sessionId) payload["sessionId"] = sessionId;
      if (observationId) payload["observationId"] = observationId;
      const result = await sdk.trigger({ function_id: "mem::vision-embed", payload });
      const resp = result as { success?: boolean; error?: string };
      if (resp?.success === false) {
        return { status_code: resp.error?.includes("disabled") ? 503 : 400, body: resp };
      }
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::vision-embed",
    config: { api_path: "/agentmemory/vision-embed", http_method: "POST" },
  });

  sdk.registerFunction("api::slot-list", async (req: ApiRequest): Promise<Response> => {
    const authErr = checkAuth(req, secret);
    if (authErr) return authErr;
    if (!isSlotsEnabled()) return slotsDisabledResponse();
    const result = await sdk.trigger({ function_id: "mem::slot-list", payload: { project: req.query_params?.["project"], scope: req.query_params?.["scope"] } });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({
    type: "http",
    function_id: "api::slot-list",
    config: { api_path: "/agentmemory/slots", http_method: "GET" },
  });

  sdk.registerFunction("api::slot-get", async (req: ApiRequest): Promise<Response> => {
    const authErr = checkAuth(req, secret);
    if (authErr) return authErr;
    if (!isSlotsEnabled()) return slotsDisabledResponse();
    const label = asNonEmptyString(req.query_params?.["label"]);
    if (!label) return { status_code: 400, body: { error: "label query param required" } };
    const result = await sdk.trigger({ function_id: "mem::slot-get", payload: { label, project: req.query_params?.["project"], scope: req.query_params?.["scope"] } });
    const resp = result as { success?: boolean; error?: string };
    if (resp?.success === false) {
      return { status_code: resp.error?.includes("not found") ? 404 : 400, body: resp };
    }
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({
    type: "http",
    function_id: "api::slot-get",
    config: { api_path: "/agentmemory/slot", http_method: "GET" },
  });

  sdk.registerFunction("api::slot-create", async (req: ApiRequest): Promise<Response> => {
    const authErr = checkAuth(req, secret);
    if (authErr) return authErr;
    if (!isSlotsEnabled()) return slotsDisabledResponse();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const label = asNonEmptyString(body["label"]);
    if (!label) return { status_code: 400, body: { error: "label required" } };
    // Reject malformed inputs instead of silently dropping them.
    if (body["content"] !== undefined && typeof body["content"] !== "string") {
      return { status_code: 400, body: { error: "content must be a string" } };
    }
    if (body["description"] !== undefined && typeof body["description"] !== "string") {
      return { status_code: 400, body: { error: "description must be a string" } };
    }
    if (body["pinned"] !== undefined && typeof body["pinned"] !== "boolean") {
      return { status_code: 400, body: { error: "pinned must be a boolean" } };
    }
    if (
      body["scope"] !== undefined &&
      body["scope"] !== "project" &&
      body["scope"] !== "global"
    ) {
      return { status_code: 400, body: { error: "scope must be 'project' or 'global'" } };
    }
    const sizeLimit = parseOptionalPositiveInt(body["sizeLimit"]);
    if (sizeLimit === null) {
      return { status_code: 400, body: { error: "sizeLimit must be a positive integer" } };
    }
    if (sizeLimit !== undefined && sizeLimit > 20000) {
      return { status_code: 400, body: { error: "sizeLimit must be <= 20000" } };
    }
    const payload: Record<string, unknown> = { label, project: body["project"] };
    if (typeof body["content"] === "string") payload["content"] = body["content"];
    if (typeof body["description"] === "string") payload["description"] = body["description"];
    if (sizeLimit !== undefined) payload["sizeLimit"] = sizeLimit;
    if (typeof body["pinned"] === "boolean") payload["pinned"] = body["pinned"];
    if (body["scope"] === "project" || body["scope"] === "global") payload["scope"] = body["scope"];
    const result = await sdk.trigger({ function_id: "mem::slot-create", payload });
    const resp = result as { success?: boolean; error?: string };
    if (resp?.success === false) {
      return { status_code: resp.error?.includes("exists") ? 409 : 400, body: resp };
    }
    return { status_code: 201, body: result };
  });
  sdk.registerTrigger({
    type: "http",
    function_id: "api::slot-create",
    config: { api_path: "/agentmemory/slot", http_method: "POST" },
  });

  sdk.registerFunction("api::slot-append", async (req: ApiRequest): Promise<Response> => {
    const authErr = checkAuth(req, secret);
    if (authErr) return authErr;
    if (!isSlotsEnabled()) return slotsDisabledResponse();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const label = asNonEmptyString(body["label"]);
    const text = typeof body["text"] === "string" ? body["text"] : null;
    if (!label || !text) return { status_code: 400, body: { error: "label and text required" } };
    const result = await sdk.trigger({ function_id: "mem::slot-append", payload: { label, text, project: body["project"], scope: body["scope"] } });
    const resp = result as { success?: boolean; error?: string };
    if (resp?.success === false) {
      const notFound = resp.error?.includes("not found");
      const overLimit = resp.error?.includes("exceed");
      return { status_code: notFound ? 404 : overLimit ? 413 : 400, body: resp };
    }
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({
    type: "http",
    function_id: "api::slot-append",
    config: { api_path: "/agentmemory/slot/append", http_method: "POST" },
  });

  sdk.registerFunction("api::slot-replace", async (req: ApiRequest): Promise<Response> => {
    const authErr = checkAuth(req, secret);
    if (authErr) return authErr;
    if (!isSlotsEnabled()) return slotsDisabledResponse();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const label = asNonEmptyString(body["label"]);
    const content = body["content"];
    if (!label || typeof content !== "string") {
      return { status_code: 400, body: { error: "label and content (string) required" } };
    }
    const result = await sdk.trigger({ function_id: "mem::slot-replace", payload: { label, content, project: body["project"], scope: body["scope"] } });
    const resp = result as { success?: boolean; error?: string };
    if (resp?.success === false) {
      const notFound = resp.error?.includes("not found");
      const overLimit = resp.error?.includes("exceed");
      return { status_code: notFound ? 404 : overLimit ? 413 : 400, body: resp };
    }
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({
    type: "http",
    function_id: "api::slot-replace",
    config: { api_path: "/agentmemory/slot/replace", http_method: "POST" },
  });

  sdk.registerFunction("api::slot-delete", async (req: ApiRequest): Promise<Response> => {
    const authErr = checkAuth(req, secret);
    if (authErr) return authErr;
    if (!isSlotsEnabled()) return slotsDisabledResponse();
    const label = asNonEmptyString(req.query_params?.["label"]);
    if (!label) return { status_code: 400, body: { error: "label query param required" } };
    const result = await sdk.trigger({ function_id: "mem::slot-delete", payload: { label, project: req.query_params?.["project"], scope: req.query_params?.["scope"] } });
    const resp = result as { success?: boolean; error?: string };
    if (resp?.success === false) {
      return { status_code: resp.error?.includes("not found") ? 404 : 400, body: resp };
    }
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({
    type: "http",
    function_id: "api::slot-delete",
    config: { api_path: "/agentmemory/slot", http_method: "DELETE" },
  });

  sdk.registerFunction("api::slot-reflect", async (req: ApiRequest): Promise<Response> => {
    const authErr = checkAuth(req, secret);
    if (authErr) return authErr;
    if (!isSlotsEnabled()) return slotsDisabledResponse();
    if (!isReflectEnabled()) return reflectDisabledResponse();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const sessionId = asNonEmptyString(body["sessionId"]);
    if (!sessionId) return { status_code: 400, body: { error: "sessionId required" } };
    const maxObservations = parseOptionalPositiveInt(body["maxObservations"]);
    if (maxObservations === null) return { status_code: 400, body: { error: "maxObservations must be a positive integer" } };
    const payload: Record<string, unknown> = { sessionId, project: body["project"] };
    if (maxObservations !== undefined) payload["maxObservations"] = maxObservations;
    const result = await sdk.trigger({ function_id: "mem::slot-reflect", payload });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({
    type: "http",
    function_id: "api::slot-reflect",
    config: { api_path: "/agentmemory/slot/reflect", http_method: "POST" },
  });

  sdk.registerFunction("api::action-create",
    async (
      req: ApiRequest<{
        title: string;
        description?: string;
        priority?: number;
        createdBy?: string;
        project?: string;
        tags?: string[];
        parentId?: string;
        edges?: Array<{ type: string; targetActionId: string }>;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.title) {
        return { status_code: 400, body: { error: "title is required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::action-create", payload: req.body });
      return { status_code: 201, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::action-create",
    config: { api_path: "/agentmemory/actions", http_method: "POST" },
  });

  sdk.registerFunction("api::action-update", 
    async (
      req: ApiRequest<{
        actionId: string;
        status?: string;
        title?: string;
        description?: string;
        priority?: number;
        result?: string;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.actionId) {
        return { status_code: 400, body: { error: "actionId is required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::action-update", payload: req.body });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::action-update",
    config: { api_path: "/agentmemory/actions/update", http_method: "POST" },
  });

  sdk.registerFunction("api::action-list", 
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const listQuery = parseListQuery(req.query_params);
      const result = await sdk.trigger({ function_id: "mem::action-list", payload: {
        status: req.query_params?.["status"],
        project: listQuery.project === "*" ? undefined : listQuery.project,
        parentId: req.query_params?.["parentId"],
        limit: listQuery.limit,
        cursor: listQuery.cursor,
      } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::action-list",
    config: { api_path: "/agentmemory/actions", http_method: "GET" },
  });

  sdk.registerFunction("api::action-get", 
    async (req: ApiRequest<{ actionId: string }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const actionId = req.query_params?.["actionId"] as string;
      if (!actionId) {
        return { status_code: 400, body: { error: "actionId required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::action-get", payload: { actionId } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::action-get",
    config: { api_path: "/agentmemory/actions/get", http_method: "GET" },
  });

  sdk.registerFunction("api::action-edge", 
    async (
      req: ApiRequest<{
        sourceActionId: string;
        targetActionId: string;
        type: string;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.sourceActionId || !req.body?.targetActionId || !req.body?.type) {
        return { status_code: 400, body: { error: "sourceActionId, targetActionId, and type are required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::action-edge-create", payload: req.body });
      return { status_code: 201, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::action-edge",
    config: { api_path: "/agentmemory/actions/edges", http_method: "POST" },
  });

  sdk.registerFunction("api::frontier", 
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const parsedLimit = parseOptionalInt(req.query_params?.["limit"]);
      const result = await sdk.trigger({ function_id: "mem::frontier", payload: {
        project: req.query_params?.["project"],
        agentId: req.query_params?.["agentId"],
        limit: parsedLimit,
      } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::frontier",
    config: { api_path: "/agentmemory/frontier", http_method: "GET" },
  });

  sdk.registerFunction("api::next", 
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::next", payload: {
        project: req.query_params?.["project"],
        agentId: req.query_params?.["agentId"],
      } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::next",
    config: { api_path: "/agentmemory/next", http_method: "GET" },
  });

  sdk.registerFunction("api::lease-acquire", 
    async (
      req: ApiRequest<{ actionId: string; agentId: string; ttlMs?: number }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.actionId || !req.body?.agentId) {
        return { status_code: 400, body: { error: "actionId and agentId are required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::lease-acquire", payload: req.body });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::lease-acquire",
    config: { api_path: "/agentmemory/leases/acquire", http_method: "POST" },
  });

  sdk.registerFunction("api::lease-release", 
    async (
      req: ApiRequest<{ actionId: string; agentId: string; result?: string }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.actionId || !req.body?.agentId) {
        return { status_code: 400, body: { error: "actionId and agentId are required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::lease-release", payload: req.body });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::lease-release",
    config: { api_path: "/agentmemory/leases/release", http_method: "POST" },
  });

  sdk.registerFunction("api::lease-renew", 
    async (
      req: ApiRequest<{ actionId: string; agentId: string; ttlMs?: number }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.actionId || !req.body?.agentId) {
        return { status_code: 400, body: { error: "actionId and agentId are required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::lease-renew", payload: req.body });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::lease-renew",
    config: { api_path: "/agentmemory/leases/renew", http_method: "POST" },
  });

  sdk.registerFunction("api::routine-create",
    async (req: HttpRequest<{ name?: unknown; steps?: unknown }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.name || !req.body?.steps) {
        return {
          status_code: 400,
          body: { error: "name and steps are required" },
        };
      }
      const result = await sdk.trigger({ function_id: "mem::routine-create", payload: req.body });
      return { status_code: 201, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::routine-create",
    config: { api_path: "/agentmemory/routines", http_method: "POST" },
  });

  sdk.registerFunction("api::routine-list", 
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::routine-list", payload: {
        frozen: req.query_params?.["frozen"] === "true" ? true : undefined,
      } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::routine-list",
    config: { api_path: "/agentmemory/routines", http_method: "GET" },
  });

  sdk.registerFunction("api::routine-run", 
    async (
      req: ApiRequest<{ routineId: string; project?: string; initiatedBy?: string }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.routineId) {
        return { status_code: 400, body: { error: "routineId is required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::routine-run", payload: req.body });
      return { status_code: 201, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::routine-run",
    config: { api_path: "/agentmemory/routines/run", http_method: "POST" },
  });

  sdk.registerFunction("api::routine-status", 
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const runId = req.query_params?.["runId"] as string;
      if (!runId) {
        return { status_code: 400, body: { error: "runId query param required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::routine-status", payload: { runId } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::routine-status",
    config: { api_path: "/agentmemory/routines/status", http_method: "GET" },
  });

  sdk.registerFunction("api::signal-send", 
    async (
      req: ApiRequest<{
        from: string;
        to?: string;
        content: string;
        type?: string;
        replyTo?: string;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.from || !req.body?.content) {
        return { status_code: 400, body: { error: "from and content are required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::signal-send", payload: req.body });
      return { status_code: 201, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::signal-send",
    config: { api_path: "/agentmemory/signals/send", http_method: "POST" },
  });

  sdk.registerFunction("api::signal-read", 
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const agentId = req.query_params?.["agentId"] as string;
      if (!agentId) {
        return { status_code: 400, body: { error: "agentId query param required" } };
      }
      const parsedLimit = parseOptionalInt(req.query_params?.["limit"]);
      const result = await sdk.trigger({ function_id: "mem::signal-read", payload: {
        agentId,
        unreadOnly: req.query_params?.["unreadOnly"] === "true",
        threadId: req.query_params?.["threadId"],
        limit: parsedLimit,
      } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::signal-read",
    config: { api_path: "/agentmemory/signals", http_method: "GET" },
  });

  sdk.registerFunction("api::checkpoint-create", 
    async (
      req: ApiRequest<{
        name: string;
        description?: string;
        type?: string;
        linkedActionIds?: string[];
        expiresInMs?: number;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.name) {
        return { status_code: 400, body: { error: "name is required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::checkpoint-create", payload: req.body });
      return { status_code: 201, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::checkpoint-create",
    config: { api_path: "/agentmemory/checkpoints", http_method: "POST" },
  });

  sdk.registerFunction("api::checkpoint-resolve", 
    async (
      req: ApiRequest<{
        checkpointId: string;
        status: string;
        resolvedBy?: string;
        result?: unknown;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.checkpointId || !req.body?.status) {
        return { status_code: 400, body: { error: "checkpointId and status are required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::checkpoint-resolve", payload: req.body });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::checkpoint-resolve",
    config: { api_path: "/agentmemory/checkpoints/resolve", http_method: "POST" },
  });

  sdk.registerFunction("api::checkpoint-list", 
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::checkpoint-list", payload: {
        status: req.query_params?.["status"],
        type: req.query_params?.["type"],
      } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::checkpoint-list",
    config: { api_path: "/agentmemory/checkpoints", http_method: "GET" },
  });

  sdk.registerFunction("api::mesh-register", 
    async (
      req: ApiRequest<{ url: string; name: string; sharedScopes?: string[] }>,
    ): Promise<Response> => {
      const secretErr = requireConfiguredSecret(secret, "mesh");
      if (secretErr) return secretErr;
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.url || !req.body?.name) {
        return { status_code: 400, body: { error: "url and name are required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::mesh-register", payload: req.body });
      return { status_code: 201, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::mesh-register",
    config: { api_path: "/agentmemory/mesh/peers", http_method: "POST" },
  });

  sdk.registerFunction("api::mesh-list", 
    async (req: ApiRequest): Promise<Response> => {
      const secretErr = requireConfiguredSecret(secret, "mesh");
      if (secretErr) return secretErr;
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::mesh-list", payload: {} });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::mesh-list",
    config: { api_path: "/agentmemory/mesh/peers", http_method: "GET" },
  });

  sdk.registerFunction("api::mesh-sync", 
    async (
      req: ApiRequest<{ peerId?: string; direction?: string }>,
    ): Promise<Response> => {
      const secretErr = requireConfiguredSecret(secret, "mesh");
      if (secretErr) return secretErr;
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::mesh-sync", payload: req.body || {} });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::mesh-sync",
    config: { api_path: "/agentmemory/mesh/sync", http_method: "POST" },
  });

  sdk.registerFunction("api::mesh-receive", 
    async (req: ApiRequest): Promise<Response> => {
      const secretErr = requireConfiguredSecret(secret, "mesh");
      if (secretErr) return secretErr;
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::mesh-receive", payload: req.body || {} }) as { success?: boolean };
      return { status_code: result.success === false ? 409 : 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::mesh-receive",
    config: { api_path: "/agentmemory/mesh/receive", http_method: "POST" },
  });

  registerObservationWriter(sdk, "api::mesh-export",
    async (req: ApiRequest): Promise<Response> => {
      const secretErr = requireConfiguredSecret(secret, "mesh");
      if (secretErr) return secretErr;
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const since = req.query_params?.["since"] as string;
      const archiveError = await legacyMeshArchiveError(kv);
      if (archiveError) return { status_code: 409, body: { error: archiveError } };
      if (since) {
        const parsed = new Date(since).getTime();
        if (Number.isNaN(parsed)) {
          return { status_code: 400, body: { error: "Invalid 'since' date format" } };
        }
      }
      const project = req.query_params?.["project"] as string | undefined;
      const rawLimit = Number(req.query_params?.["limit"]);
      const pageLimit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(Math.floor(rawLimit), 5000) : 500;
      const cursorRaw = req.query_params?.["cursor"] as string | undefined;
      const paged = req.query_params?.["limit"] !== undefined || cursorRaw !== undefined;
      const sinceTime = since ? new Date(since).getTime() : 0;
      const df = <T>(items: T[], field: "updatedAt" | "createdAt") =>
        items.filter((i) => new Date((i as Record<string, unknown>)[field] as string).getTime() > sinceTime);
      let memories = await collectAll<import("../types.js").Memory>(kv, KV.memories);
      let actions = await kv.list<import("../types.js").Action>(KV.actions);
      if (project) {
        memories = memories.filter((m) => m.project === project);
        actions = actions.filter((a) => a.project === project);
      }
      const collections: Array<[string, unknown[]]> = [
        ["memories", df(memories, "updatedAt")],
        ["actions", df(actions, "updatedAt")],
      ];
      if (!project) {
        const graphState = await pinGraphState(kv);
        const semantic = await collectAll<import("../types.js").SemanticMemory>(kv, KV.semantic);
        const procedural = await collectAll<import("../types.js").ProceduralMemory>(kv, KV.procedural);
        const relations = await collectAll<import("../types.js").MemoryRelation>(kv, KV.relations);
        const graphNodes = await collectAll<import("../types.js").GraphNode>(graphState, KV.graphNodes);
        const graphEdges = await collectAll<import("../types.js").GraphEdge>(graphState, KV.graphEdges);
        collections.push(
          ["semantic", df(semantic, "updatedAt")],
          ["procedural", df(procedural, "updatedAt")],
          ["relations", df(relations, "createdAt")],
          ["graphNodes", graphNodes.filter(
            (n) => new Date(n.updatedAt || n.createdAt).getTime() > sinceTime,
          )],
          ["graphEdges", process.platform === "win32"
            ? graphEdges.filter(edge => new Date(edge.updatedAt || edge.createdAt).getTime() > sinceTime)
            : df(graphEdges, "createdAt")],
        );
      }
      const rowId = (row: unknown) => {
        const r = row as { id?: unknown; sourceId?: unknown; targetId?: unknown; type?: unknown };
        if (r.id !== undefined && r.id !== null) return String(r.id);
        if (r.sourceId !== undefined) return `${String(r.sourceId)}:${String(r.targetId)}:${String(r.type)}`;
        return "";
      };
      for (const [, rows] of collections) {
        rows.sort((a, b) => (rowId(a) < rowId(b) ? -1 : rowId(a) > rowId(b) ? 1 : 0));
      }
      let cursorPos: { c: number; after?: string } | null = null;
      if (cursorRaw) {
        try {
          const parsed = JSON.parse(Buffer.from(cursorRaw, "base64url").toString("utf8"));
          if (
            parsed && typeof parsed === "object" &&
            Number.isInteger(parsed.c) && parsed.c >= 0 && parsed.c < collections.length &&
            (parsed.after === undefined || typeof parsed.after === "string")
          ) {
            cursorPos = { c: parsed.c, ...(parsed.after !== undefined ? { after: parsed.after } : {}) };
          }
        } catch {}
        if (!cursorPos) return { status_code: 400, body: { error: "invalid_cursor" } };
      }
      for (const [name, rows] of collections) {
        const unexportable = rows.some((row) => payloadByteLength(row) > SAFE_PAYLOAD_BYTES);
        if (unexportable) {
          return { status_code: 413, body: oversizedPayloadError(SAFE_PAYLOAD_BYTES + 1, `use ?since, ?project, or ?collections to exclude the oversized ${name} record`) };
        }
      }
      if (!paged) {
        const full = Object.fromEntries(collections);
        const oversized = checkPayloadFrameSize(
          full,
          "use ?limit and ?cursor to page, ?since to fetch only changes after a timestamp, or ?project to scope the export",
        );
        if (oversized) return { status_code: 413, body: oversized };
        return { status_code: 200, body: full };
      }
      let limit = pageLimit;
      let body: Record<string, unknown> = {};
      let nextCursor: string | undefined;
      for (;;) {
        body = Object.fromEntries(collections.map(([name]) => [name, []]));
        nextCursor = undefined;
        let remaining = limit;
        let ci = cursorPos ? cursorPos.c : 0;
        let after = cursorPos?.after;
        for (; ci < collections.length && remaining > 0; ci++) {
          const [name, rows] = collections[ci]!;
          let start = 0;
          if (after !== undefined) {
            const resumeAfter = after;
            start = rows.findIndex((row) => rowId(row) > resumeAfter);
            if (start < 0) { after = undefined; continue; }
          }
          const take = Math.min(remaining, rows.length - start);
          const slice = take > 0 ? rows.slice(start, start + take) : [];
          body[name] = slice;
          remaining -= take;
          after = undefined;
          if (start + take < rows.length) {
            nextCursor = Buffer.from(JSON.stringify({ c: ci, after: rowId(slice[slice.length - 1]) })).toString("base64url");
            break;
          }
        }
        if (!nextCursor && remaining === 0) {
          for (let c = ci; c < collections.length; c++) {
            if (collections[c]![1].length > 0) {
              nextCursor = Buffer.from(JSON.stringify({ c })).toString("base64url");
              break;
            }
          }
        }
        const oversized = checkPayloadFrameSize(
          body,
          "use ?since to fetch only changes after a timestamp, ?cursor to page, or ?project to scope the export",
        );
        if (!oversized) break;
        if (limit <= 1) return { status_code: 413, body: oversized };
        limit = Math.max(1, Math.floor(limit / 2));
      }
      if (nextCursor) body.nextCursor = nextCursor;
      return { status_code: 200, body };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::mesh-export",
    config: { api_path: "/agentmemory/mesh/export", http_method: "GET" },
  });

  sdk.registerFunction("api::flow-compress", 
    async (
      req: ApiRequest<{
        runId?: string;
        actionIds?: string[];
        project?: string;
        agentId?: string;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const body = req.body ?? {};
      try {
        const result = await sdk.trigger({
          function_id: "mem::flow-compress",
          payload: { runId: body.runId, actionIds: body.actionIds, project: body.project, agentId: body.agentId },
        });
        return { status_code: 200, body: result };
      } catch {
        return {
          status_code: 404,
          body: { error: "Flow compression requires a provider" },
        };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::flow-compress",
    config: { api_path: "/agentmemory/flow/compress", http_method: "POST" },
  });

  sdk.registerFunction("api::branch-detect", 
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const cwd = (req.query_params?.["cwd"] as string) || process.cwd();
      const result = await sdk.trigger({ function_id: "mem::detect-worktree", payload: { cwd } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::branch-detect",
    config: { api_path: "/agentmemory/branch/detect", http_method: "GET" },
  });

  sdk.registerFunction("api::branch-worktrees", 
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const cwd = (req.query_params?.["cwd"] as string) || process.cwd();
      const result = await sdk.trigger({ function_id: "mem::list-worktrees", payload: { cwd } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::branch-worktrees",
    config: { api_path: "/agentmemory/branch/worktrees", http_method: "GET" },
  });

  sdk.registerFunction("api::branch-sessions", 
    async (req: ApiRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const cwd = (req.query_params?.["cwd"] as string) || process.cwd();
      const result = await sdk.trigger({ function_id: "mem::branch-sessions", payload: { cwd } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::branch-sessions",
    config: { api_path: "/agentmemory/branch/sessions", http_method: "GET" },
  });

  sdk.registerFunction("api::viewer", 
    async (req: ApiRequest): Promise<Response> => {
      const denied = checkAuth(req, secret);
      if (denied) return denied;
      const rendered = renderViewerDocument();
      if (rendered.found) {
        return {
          status_code: 200,
          headers: {
            "Content-Type": "text/html",
            "Content-Security-Policy": rendered.csp,
          },
          body: rendered.html,
        };
      }
      return {
        status_code: 404,
        headers: {
          "Content-Type": "text/html",
        },
        body: "<!DOCTYPE html><html><body><h1>agentmemory</h1><p>viewer not found</p></body></html>",
      };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::viewer",
    config: { api_path: "/agentmemory/viewer", http_method: "GET" },
  });

  sdk.registerFunction("api::sentinel-create",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.name) return { status_code: 400, body: { error: "name is required" } };
    const result = await sdk.trigger({ function_id: "mem::sentinel-create", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sentinel-create", config: { api_path: "/agentmemory/sentinels", http_method: "POST" } });

  sdk.registerFunction("api::sentinel-trigger",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.sentinelId) return { status_code: 400, body: { error: "sentinelId is required" } };
    const result = await sdk.trigger({ function_id: "mem::sentinel-trigger", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sentinel-trigger", config: { api_path: "/agentmemory/sentinels/trigger", http_method: "POST" } });

  sdk.registerFunction("api::sentinel-check",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const result = await sdk.trigger({ function_id: "mem::sentinel-check", payload: {} });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sentinel-check", config: { api_path: "/agentmemory/sentinels/check", http_method: "POST" } });

  sdk.registerFunction("api::sentinel-cancel",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.sentinelId) return { status_code: 400, body: { error: "sentinelId is required" } };
    const result = await sdk.trigger({ function_id: "mem::sentinel-cancel", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sentinel-cancel", config: { api_path: "/agentmemory/sentinels/cancel", http_method: "POST" } });

  sdk.registerFunction("api::sentinel-list",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const params = req.query_params || {};
    const result = await sdk.trigger({ function_id: "mem::sentinel-list", payload: { status: params.status, type: params.type } });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sentinel-list", config: { api_path: "/agentmemory/sentinels", http_method: "GET" } });

  sdk.registerFunction("api::sketch-create",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.title) return { status_code: 400, body: { error: "title is required" } };
    const result = await sdk.trigger({ function_id: "mem::sketch-create", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sketch-create", config: { api_path: "/agentmemory/sketches", http_method: "POST" } });

  sdk.registerFunction("api::sketch-add",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.sketchId || !body?.title) return { status_code: 400, body: { error: "sketchId and title are required" } };
    const result = await sdk.trigger({ function_id: "mem::sketch-add", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sketch-add", config: { api_path: "/agentmemory/sketches/add", http_method: "POST" } });

  sdk.registerFunction("api::sketch-promote",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.sketchId) return { status_code: 400, body: { error: "sketchId is required" } };
    const result = await sdk.trigger({ function_id: "mem::sketch-promote", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sketch-promote", config: { api_path: "/agentmemory/sketches/promote", http_method: "POST" } });

  sdk.registerFunction("api::sketch-discard",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.sketchId) return { status_code: 400, body: { error: "sketchId is required" } };
    const result = await sdk.trigger({ function_id: "mem::sketch-discard", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sketch-discard", config: { api_path: "/agentmemory/sketches/discard", http_method: "POST" } });

  sdk.registerFunction("api::sketch-list",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const params = req.query_params || {};
    const result = await sdk.trigger({ function_id: "mem::sketch-list", payload: { status: params.status, project: params.project } });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sketch-list", config: { api_path: "/agentmemory/sketches", http_method: "GET" } });

  sdk.registerFunction("api::sketch-gc",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const result = await sdk.trigger({ function_id: "mem::sketch-gc", payload: {} });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sketch-gc", config: { api_path: "/agentmemory/sketches/gc", http_method: "POST" } });

  sdk.registerFunction("api::crystallize",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.actionIds) return { status_code: 400, body: { error: "actionIds is required" } };
    const result = await sdk.trigger({ function_id: "mem::crystallize", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::crystallize", config: { api_path: "/agentmemory/crystals/create", http_method: "POST" } });

  sdk.registerFunction("api::crystal-list",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const params = req.query_params || {};
    const limit = parseOptionalPositiveInt(params.limit);
    if (limit === null) {
      return {
        status_code: 400,
        body: { error: "invalid numeric parameter: limit" },
      };
    }
    const result = await sdk.trigger({ function_id: "mem::crystal-list", payload: { project: params.project, sessionId: params.sessionId, limit } });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::crystal-list", config: { api_path: "/agentmemory/crystals", http_method: "GET" } });

  sdk.registerFunction("api::auto-crystallize",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    const result = await sdk.trigger({ function_id: "mem::auto-crystallize", payload: body || {} });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::auto-crystallize", config: { api_path: "/agentmemory/crystals/auto", http_method: "POST" } });

  sdk.registerFunction("api::diagnose",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    const result = await sdk.trigger({ function_id: "mem::diagnose", payload: body || {} });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::diagnose", config: { api_path: "/agentmemory/diagnostics", http_method: "POST" } });

  sdk.registerFunction("api::heal",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    const result = await sdk.trigger({ function_id: "mem::heal", payload: body || {} });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::heal", config: { api_path: "/agentmemory/diagnostics/heal", http_method: "POST" } });

  sdk.registerFunction("api::facet-tag",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.targetId || !body?.dimension || !body?.value) return { status_code: 400, body: { error: "targetId, dimension, and value are required" } };
    const result = await sdk.trigger({ function_id: "mem::facet-tag", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::facet-tag", config: { api_path: "/agentmemory/facets", http_method: "POST" } });

  sdk.registerFunction("api::facet-untag",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.targetId || !body?.dimension) return { status_code: 400, body: { error: "targetId and dimension are required" } };
    const result = await sdk.trigger({ function_id: "mem::facet-untag", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::facet-untag", config: { api_path: "/agentmemory/facets/remove", http_method: "POST" } });

  sdk.registerFunction("api::facet-query",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    const result = await sdk.trigger({ function_id: "mem::facet-query", payload: body || {} });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::facet-query", config: { api_path: "/agentmemory/facets/query", http_method: "POST" } });

  sdk.registerFunction("api::facet-get",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const params = req.query_params || {};
    if (!params.targetId) return { status_code: 400, body: { error: "targetId query param is required" } };
    const result = await sdk.trigger({ function_id: "mem::facet-get", payload: { targetId: params.targetId } });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::facet-get", config: { api_path: "/agentmemory/facets", http_method: "GET" } });

  sdk.registerFunction("api::facet-stats",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const params = req.query_params || {};
    const result = await sdk.trigger({ function_id: "mem::facet-stats", payload: { targetType: params.targetType } });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::facet-stats", config: { api_path: "/agentmemory/facets/stats", http_method: "GET" } });

  sdk.registerFunction("api::verify",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.id || typeof body.id !== "string") return { status_code: 400, body: { error: "id is required" } };
    const project = typeof body.project === "string" ? body.project.trim() : "";
    if (!project) return { status_code: 400, body: { error: "project is required" } };
    const result = await sdk.trigger({ function_id: "mem::verify", payload: { id: body.id, project } });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::verify", config: { api_path: "/agentmemory/verify", http_method: "POST" } });

  sdk.registerFunction("api::cascade-update",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.supersededMemoryId || typeof body.supersededMemoryId !== "string") {
      return { status_code: 400, body: { error: "supersededMemoryId is required" } };
    }
    const result = await sdk.trigger({ function_id: "mem::cascade-update", payload: { supersededMemoryId: body.supersededMemoryId } });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::cascade-update", config: { api_path: "/agentmemory/cascade-update", http_method: "POST" } });

  sdk.registerFunction("api::lesson-save",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.content || typeof body.content !== "string") return { status_code: 400, body: { error: "content is required" } };
    const project = asNonEmptyString(body.project);
    if (!project || project === "*") {
      return {
        status_code: 400,
        body: { error: "exact project is required and '*' is read-only" },
      };
    }
    const tags = typeof body.tags === "string" ? (body.tags as string).split(",").map((t: string) => t.trim()).filter(Boolean) : Array.isArray(body.tags) ? body.tags : [];
    if (body.sourceIds !== undefined && !Array.isArray(body.sourceIds)) {
      return { status_code: 400, body: { error: "sourceIds must be an array" } };
    }
    if (body.sources !== undefined && !Array.isArray(body.sources)) {
      return { status_code: 400, body: { error: "sources must be an array" } };
    }
    const normalizedSourceIds = normalizeLessonSourceIds(body.sourceIds);
    if (normalizedSourceIds === null) return { status_code: 400, body: { error: "sourceIds must contain at most " + LESSON_SOURCE_IDS_MAX + " valid IDs" } };
    const result = (await sdk.trigger({
      function_id: "mem::lesson-save",
      payload: {
        content: body.content,
        context: body.context || "",
        confidence: typeof body.confidence === "number" ? body.confidence : undefined,
        project,
        tags,
        source: "manual",
        ...(body.sourceIds !== undefined && { sourceIds: normalizedSourceIds }),
        ...(body.sources !== undefined && { sources: body.sources }),
      },
    })) as { success?: boolean; action?: string };
    if (result?.success === false) {
      return { status_code: 422, body: result };
    }
    const statusCode = result?.action === "created" ? 201 : 200;
    return { status_code: statusCode, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::lesson-save", config: { api_path: "/agentmemory/lessons", http_method: "POST" } });

  sdk.registerFunction("api::lesson-list",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const params = req.query_params || {};
    const project = normalizeReadProject(params.project);
    if (!project) {
      return {
        status_code: 400,
        body: { error: "project is required; use '*' only for a deliberate cross-project read" },
      };
    }
    const minConfidence = parseOptionalFiniteNumber(params.minConfidence);
    if (minConfidence === null) {
      return {
        status_code: 400,
        body: { error: "invalid numeric parameter: minConfidence" },
      };
    }
    const limit = parseOptionalPositiveInt(params.limit);
    if (limit === null) {
      return {
        status_code: 400,
        body: { error: "invalid numeric parameter: limit" },
      };
    }
    const result = await sdk.trigger({ function_id: "mem::lesson-list", payload: {
      project,
      source: params.source,
      minConfidence,
      limit,
    } });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::lesson-list", config: { api_path: "/agentmemory/lessons", http_method: "GET" } });

  sdk.registerFunction("api::lesson-search",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.query || typeof body.query !== "string") return { status_code: 400, body: { error: "query is required" } };
    const project = normalizeReadProject(body.project);
    if (!project) {
      return {
        status_code: 400,
        body: { error: "project is required; use '*' only for a deliberate cross-project read" },
      };
    }
    const result = await sdk.trigger({ function_id: "mem::lesson-recall", payload: {
      query: body.query,
      project,
      minConfidence: body.minConfidence,
      limit: body.limit,
    } });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::lesson-search", config: { api_path: "/agentmemory/lessons/search", http_method: "POST" } });

  sdk.registerFunction("api::lesson-get", async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    const lessonId = typeof body?.lessonId === "string" ? body.lessonId.trim() : "";
    if (!lessonId) return { status_code: 400, body: { error: "lessonId is required" } };
    if (body.project !== undefined && typeof body.project !== "string") {
      return { status_code: 400, body: { error: "project must be a string" } };
    }
    const project = typeof body.project === "string" ? body.project.trim() : "";
    const lesson = await kv.get<Lesson>(KV.lessons, lessonId);
    if (!lesson || lesson.deleted || (await readArchiveVisibility(kv))({ kind: "lesson", id: lessonId })) return { status_code: 404, body: { error: "lesson not found" } };
    if (lesson.project !== undefined && lesson.project !== project) {
      return { status_code: 404, body: { error: "lesson not found" } };
    }
    return { status_code: 200, body: { success: true, lesson } };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::lesson-get", config: { api_path: "/agentmemory/lessons/get", http_method: "POST" } });

  sdk.registerFunction("api::lesson-strengthen",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.lessonId || typeof body.lessonId !== "string") return { status_code: 400, body: { error: "lessonId is required" } };
    const result = await sdk.trigger({ function_id: "mem::lesson-strengthen", payload: { lessonId: body.lessonId } });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::lesson-strengthen", config: { api_path: "/agentmemory/lessons/strengthen", http_method: "POST" } });

  sdk.registerFunction("api::lesson-delete",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    const lessonId = typeof body?.lessonId === "string" ? body.lessonId.trim() : "";
    if (!lessonId) return { status_code: 400, body: { error: "lessonId is required" } };
    const result = await sdk.trigger({ function_id: "mem::lesson-delete", payload: { lessonId, project: body.project } });
    const resp = result as { success?: boolean; error?: string };
    if (resp?.success === false && resp.error === "lesson not found") {
      return { status_code: 404, body: { error: "lesson not found" } };
    }
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::lesson-delete", config: { api_path: "/agentmemory/lessons/delete", http_method: "POST" } });

  sdk.registerFunction("api::obsidian-export", async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = (req.body as Record<string, unknown>) || {};
    const vaultDir = asNonEmptyString(body.vaultDir);
    if (!vaultDir) {
      return {
        status_code: 400,
        body: { error: "vaultDir must be a non-empty string" },
      };
    }
    const types = typeof body.types === "string" ? body.types.split(",").map((t: string) => t.trim()).filter(Boolean) : undefined;
    const result = await sdk.trigger({ function_id: "mem::obsidian-export", payload: { vaultDir, types } });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::obsidian-export", config: { api_path: "/agentmemory/obsidian/export", http_method: "POST" } });

  sdk.registerFunction("api::reflect",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = (req.body as Record<string, unknown>) || {};
    const result = await sdk.trigger({ function_id: "mem::reflect", payload: {
      project: typeof body.project === "string" ? body.project : undefined,
      maxClusters: body.maxClusters,
    } });
    return insightHttpResponse(result);
  });
  sdk.registerTrigger({ type: "http", function_id: "api::reflect", config: { api_path: "/agentmemory/reflect", http_method: "POST" } });

  sdk.registerFunction("api::insight-list",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const params = req.query_params || {};
    const minConfidence = parseOptionalFiniteNumber(params.minConfidence);
    if (minConfidence === null) {
      return {
        status_code: 400,
        body: { error: "invalid numeric parameter: minConfidence" },
      };
    }
    const limit = parseOptionalPositiveInt(params.limit);
    if (limit === null) {
      return {
        status_code: 400,
        body: { error: "invalid numeric parameter: limit" },
      };
    }
    const result = await sdk.trigger({ function_id: "mem::insight-list", payload: {
      project: params.project,
      minConfidence,
      limit,
    } });
    return insightHttpResponse(result);
  });
  sdk.registerTrigger({ type: "http", function_id: "api::insight-list", config: { api_path: "/agentmemory/insights", http_method: "GET" } });

  sdk.registerFunction("api::insight-search",  async (req: ApiRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.query || typeof body.query !== "string") return { status_code: 400, body: { error: "query is required" } };
    const result = await sdk.trigger({ function_id: "mem::insight-search", payload: {
      query: body.query,
      project: typeof body.project === "string" ? body.project : undefined,
      minConfidence: body.minConfidence,
      limit: body.limit,
    } });
    return insightHttpResponse(result);
  });
  sdk.registerTrigger({ type: "http", function_id: "api::insight-search", config: { api_path: "/agentmemory/insights/search", http_method: "POST" } });
}

function requestReadOwner(explicit: unknown, caller: unknown): string | undefined {
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
  if (isAgentScopeIsolated() || caller === undefined) return undefined;
  if (typeof caller !== "string" || !caller.trim() || caller.length > 512 || caller.trim() === "*") {
    throw new Error("callerAgentId must identify one agent");
  }
  return caller.trim();
}
