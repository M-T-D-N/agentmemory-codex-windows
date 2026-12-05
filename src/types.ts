export interface ArchiveTarget {
  kind: "memory" | "semantic" | "procedural" | "lesson" | "observation" | "session" | "graph_node" | "graph_edge";
  id: string;
  sessionId?: string;
}

export interface ArchiveState {
  importPendingDigest?: string;
  version: 1;
  id: string;
  target: ArchiveTarget;
  project: string;
  state: "archived" | "restored";
  revision: number;
  changedAt: string;
  reason: string;
  auditId: string;
  targetDigest: string;
}

export interface GraphWritePlan {
  version: 1 | 2;
  generation?: string;
  id: string;
  createdAt: string;
  sources: Array<{ sessionId: string; project: string; observationId: string; sessionDigest: string; observationDigest: string }>;
  writes: Array<{ scope: string; key: string; before: string } & ({ value: unknown; delete?: never } | { delete: true; value?: never })>;
}

export interface GraphWritePlanPages {
  version: 3;
  id: string;
  phase: "preparing" | "ready" | "complete";
  bytes: number;
  pages: string[];
  writes: number;
  checksum: string;
}

export interface GraphObservationResult {
  /** Matches the audit for the extraction that wrote this row. Older rows have no run ID. */
  extractionRunId?: string;
  coverage?: { version: 1; nextOffset: number; totalLength: number };
  version: 1;
  id: string;
  sessionId: string;
  project: string;
  inputDigest: string;
  sourceKeyDigest?: string;
  graphEpoch: string;
  completedAt: string;
  analyzer: string;
  outcome: "extracted" | "excluded";
  importedGraphVerified?: boolean;
}

export interface CodexSourceHold {
  sessionId: string;
  turnId: string;
  itemId: string;
  ordinal: number;
  byteOffset: number;
  recordDigest: string;
  textDigest: string;
  completionOrdinal: number;
  completionByteOffset: number;
  completionDigest: string;
  reason: "unmatched_user_display";
}

export interface CodexUnresolvedCapture {
  observationId: string;
  fingerprint: string;
}

export interface Session {
  id: string;
  project: string;
  cwd: string;
  startedAt: string;
  updatedAt?: string;
  lastActivityAt?: string;
  endedAt?: string;
  status: "active" | "completed" | "abandoned";
  observationCount: number;
  model?: string;
  tags?: string[];
  firstPrompt?: string;
  summary?: string;
  commitShas?: string[];
  agentId?: string;
  codexAgentReconciliation?: {
    version: 1;
    state: "pending" | "complete";
    agentId: string;
    source: import("./functions/codex-source-identity.js").CodexSourceIdentity;
    startedAt: string;
    updatedAt: string;
    auditId: string;
  };
  captureExcluded?: boolean;
  captureExclusionReason?: string | null;
  codexCaptureTurnId?: string | null;
  codexNativeCapture?: {
    version: 1 | 2;
    sourceHolds?: CodexSourceHold[];
    source: import("./functions/codex-source-identity.js").CodexSourceIdentity;
    captureCwd?: string;
    status: "pending" | "caught_up" | "caught_up_with_holds" | "unknown" | "reconcile_required";
    cursor?: import("./replay/codex-window.js").CodexSourceCursor;
    metadataIntent?: {
      version: 1;
      expectedVersion: string;
      previousMetadataDigest: string;
      nextMetadataDigest: string;
      createdAt: string;
      reviewedPendingVersion?: string;
    };
    initializedAt: string;
    checkedAt?: string;
    issue?: string;
    recordDiagnostic?: { ordinal: number; byteOffset: number; recordType?: string; payloadType?: string; itemType?: string };
    capturedAfter?: string;
    indexPending?: boolean;
    snapshotBytes?: number;
    cursorDiagnostic?: import("./replay/codex-window.js").CodexCursorDiagnostic;
    readBudget?: import("./replay/codex-read-budget.js").CodexReadUsage;
    readBudgetReason?: import("./replay/codex-read-budget.js").CodexReadBudgetError["reason"];
    unresolvedCaptures?: CodexUnresolvedCapture[];
    lastFailure?: { reason: string; observedAt: string };
  };
  semanticGraphThroughObservationId?: string;
  semanticGraphCompletionVersion?: 1;
  semanticGraphAnalyzer?: string;
  semanticGraphStatus?: "pending" | "complete" | "deferred" | "rejected";
  semanticGraphLastAttemptAt?: string;
  semanticGraphLastError?: string;
  semanticGraphDeferredReason?: string;
  semanticGraphBootstrapSkipped?: number;
  semanticGraphBackfillThroughObservationId?: string;
}

export interface ProjectSessionIndexEntry {
  id: string;
  startedAt: string;
  agentId?: string;
}

export interface CommitLink {
  sha: string;
  shortSha: string;
  branch?: string;
  repo?: string;
  message?: string;
  author?: string;
  authoredAt?: string;
  files?: string[];
  sessionIds: string[];
  linkedAt: string;
}

export interface CodexCaptureExclusion {
  version: 1;
  id: string;
  sessionId: string;
  project: string;
  forgottenAt: string;
  observationId?: string;
  match: { kind: "session" } | { kind: "source"; sourceKey: string }
    | { kind: "legacy"; messageKind: "user" | "assistant_final"; timestamp: string; textDigest: string }
    | { kind: "unresolved" };
}

// Immutable write-time provenance: which trust boundary the content
// crossed, inherited by derived records.
export interface Origin {
  channel: "user" | "agent" | "tool" | "import" | "shared";
  detail?: string;
  capturedAt: string;
}

export function importOrigin(
  existing: Origin | undefined,
  capturedAt: string,
  detail?: string,
): Origin {
  if (existing) return existing;
  return { channel: "import", capturedAt, ...(detail ? { detail } : {}) };
}

export interface RawObservation {
  id: string;
  sessionId: string;
  timestamp: string;
  hookType: HookType;
  toolName?: string;
  toolInput?: unknown;
  toolOutput?: unknown;
  userPrompt?: string;
  assistantResponse?: string;
  assistantResponseBytes?: number;
  raw: unknown;
  modality?: "text" | "image" | "mixed";
  imageData?: string;
  agentId?: string;
  // Hook execution identity is independent of the memory isolation scope above.
  executionAgentId?: string;
  executionAgentType?: string;
  origin?: Origin;
  eventId?: string;
  captureKey?: string;
}

export interface ObservationSource {
  hookType: HookType;
  originalBytes: number;
  truncated: boolean;
  executionAgentId?: string;
  executionAgentType?: string;
  toolName?: string;
  toolInput?: unknown;
  toolOutput?: unknown;
  userPrompt?: string;
  assistantResponse?: string;
  payload?: unknown;
}

export interface ObservationCompression {
  status: "pending" | "failed" | "complete";
  revision: string;
  attempts: number;
  lastAttemptAt?: string;
  error?: "dispatch_failed" | "compression_failed" | "compression_timeout" | "parse_failed" | "validation_failed" | "source_unavailable";
}

export interface CompressedObservation {
  id: string;
  sessionId: string;
  timestamp: string;
  type: ObservationType;
  memoryType?: Memory["type"];
  title: string;
  subtitle?: string;
  facts: string[];
  narrative: string;
  concepts: string[];
  files: string[];
  importance: number;
  confidence?: number;
  source?: ObservationSource;
  imageRef?: string;
  imageData?: string;
  imageDescription?: string;
  modality?: "text" | "image" | "mixed";
  agentId?: string;
  origin?: Origin;
  captureKey?: string;
  sourceObservationIds?: string[];
  project?: string;
  codexSource?: {
    version: 1;
    key: string;
    nativeMessageId: string | null;
    kind: "user" | "assistant_final";
    timestamp: string;
    ordinal: number;
    byteOffset: number;
    textDigest: string;
    legacyExcludedReason?: "assistant_without_normal_user";
    retainedSourcePath?: string;
    duplicateOfObservationId?: string;
  };
  emptyDeletion?: {
    state: "deleted" | "restored";
    version: number;
    changedAt: string;
    reason: string;
    auditId: string;
  };
  compressedAt?: string;
  compression?: ObservationCompression;
}

export type ObservationType =
  | "file_read"
  | "file_write"
  | "file_edit"
  | "command_run"
  | "search"
  | "web_fetch"
  | "conversation"
  | "error"
  | "decision"
  | "discovery"
  | "subagent"
  | "notification"
  | "task"
  | "image"
  | "other";

export interface Memory {
  id: string;
  createdAt: string;
  updatedAt: string;
  type: "pattern" | "preference" | "architecture" | "bug" | "workflow" | "fact";
  title: string;
  content: string;
  concepts: string[];
  files: string[];
  sessionIds: string[];
  strength: number;
  version: number;
  recurrence?: number;
  parentId?: string;
  supersedes?: string[];
  relatedIds?: string[];
  sourceObservationIds?: string[];
  consolidationKeys?: Record<string, string>;
  isLatest: boolean;
  forgetAfter?: string;
  imageRef?: string;
  imageData?: string;
  agentId?: string;
  project?: string;
  origin?: Origin;
}

export interface SessionSummaryRepair {
  sessionId: string;
  token: string;
  dueAt: number;
  attempts: number;
  compressionCursor?: string;
  lastError?: "pending" | "no_provider" | "summary_failed" | "compression_pending" | "source_unavailable" | "recovery_failed";
}

export interface SessionSummary {
  visibilityRevision?: number;
  sourceDigest?: string;
  sessionId: string;
  project: string;
  createdAt: string;
  title: string;
  narrative: string;
  keyDecisions: string[];
  filesModified: string[];
  concepts: string[];
  observationCount: number;
  coveredThrough?: string;
  coveredFingerprint?: string;
}

export type HookType =
  | "session_start"
  | "prompt_submit"
  | "pre_tool_use"
  | "post_tool_use"
  | "post_tool_failure"
  | "pre_compact"
  | "subagent_start"
  | "subagent_stop"
  | "notification"
  | "task_completed"
  | "stop"
  | "session_end";

export interface HookPayload {
  hookType: HookType;
  sessionId: string;
  project: string;
  cwd: string;
  timestamp: string;
  data: unknown;
  eventId?: string;
  observationId?: string;
  captureKey?: string;
}

export interface ProviderConfig {
  provider: ProviderType;
  model: string;
  maxTokens: number;
  /** Optional base URL override (e.g. for Anthropic-compatible APIs or local proxies) */
  baseURL?: string;
}

export type ProviderType = "agent-sdk" | "anthropic" | "gemini" | "openrouter" | "minimax" | "openai" | "local-qwen" | "noop";

export interface ProviderRuntimeInfo {
  provider: string;
  model: string;
  contextTokens: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  fingerprint: string;
  build?: string;
}

export interface MemoryProvider {
  name: string;
  compress(systemPrompt: string, userPrompt: string): Promise<string>;
  summarize(systemPrompt: string, userPrompt: string): Promise<string>;
  describeImage?(imageData: string, mimeType: string, prompt: string): Promise<string>;
  probe?(): Promise<ProviderRuntimeInfo>;
  getRuntimeInfo?(): ProviderRuntimeInfo | null;
}

export interface AgentMemoryConfig {
  engineUrl: string;
  restPort: number;
  viewerPort: number;
  provider: ProviderConfig;
  tokenBudget: number;
  maxObservationsPerSession: number;
  compressionModel: string;
  dataDir: string;
}

export interface SearchResult {
  observation: CompressedObservation;
  score: number;
  sessionId: string;
  project?: string;
  layer?: "memory" | "observation" | "lesson" | "insight";
}

export interface ContextBlock {
  type: "summary" | "observation" | "memory";
  content: string;
  tokens: number;
  recency: number;
  sourceIds?: string[];
}

export interface EvalResult {
  valid: boolean;
  errors: string[];
  qualityScore: number;
  latencyMs: number;
  functionId: string;
}

export interface FunctionMetrics {
  functionId: string;
  totalCalls: number;
  successCount: number;
  failureCount: number;
  avgLatencyMs: number;
  avgQualityScore: number;
  recent?: string;
}

export interface HealthSnapshot {
  connectionState: string;
  workers: Array<{
    id: string;
    name?: string | null;
    status: string;
    runtime?: string | null;
    isolation?: string | null;
  }>;
  memory: {
    heapUsed: number;
    heapTotal: number;
    heapSizeLimit?: number;
    heapLimit?: number;
    rss: number;
    external: number;
  };
  cpu: { userMicros: number; systemMicros: number; percent: number; corePercent?: number; availableParallelism?: number; cores?: number };
  eventLoopLagMs: number;
  uptimeSeconds: number;
  kvConnectivity?: { status: string; latencyMs?: number; error?: string };
  liveEvents?: { subscribers: number; eventsSent: number; dropped: number; lastEventAt: number | null };
  streamRelay?: "ok" | "down" | "unknown";
  status: "healthy" | "degraded" | "critical";
  alerts: string[];
  notes?: string[];
  graphQueryIndex?: {
    status: "ready" | "unavailable" | "recovering" | "error";
    lastError?: string;
    nextRetryAt?: string;
  };
}

export interface CircuitBreakerState {
  state: "closed" | "open" | "half-open";
  failures: number;
  lastFailureAt: number | null;
  openedAt: number | null;
}

export interface MemorySlot {
  label: string;
  content: string;
  sizeLimit: number;
  description: string;
  pinned: boolean;
  readOnly: boolean;
  scope: "project" | "global";
  project?: string;
  createdAt: string;
  updatedAt: string;
}

export interface EmbeddingProvider {
  name: string;
  dimensions: number;
  embed(text: string): Promise<Float32Array>;
  embedBatch(texts: string[]): Promise<Float32Array[]>;
  embedImage?(src: string): Promise<Float32Array>;
}

export interface MemoryRelation {
  type: "supersedes" | "extends" | "derives" | "contradicts" | "related";
  sourceId: string;
  targetId: string;
  createdAt: string;
  confidence?: number;
}

export interface HybridSearchResult {
  observation: CompressedObservation;
  layer?: "memory" | "observation" | "lesson" | "insight";
  bm25Score: number;
  vectorScore: number;
  graphScore: number;
  combinedScore: number;
  sessionId: string;
  graphContext?: string;
  rerankScore?: number;
  rerankPosition?: number;
}

export interface CompactSearchResult {
  sourceKind?: "user" | "assistant" | "derived";
  obsId: string;
  sessionId: string;
  title: string;
  type: ObservationType;
  memoryType?: Memory["type"];
  score: number;
  timestamp: string;
  project?: string;
  layer?: "memory" | "observation" | "lesson" | "insight";
}

export interface CompactLessonResult {
  lessonId: string;
  content: string;
  confidence: number;
  score: number;
  createdAt: string;
  project?: string;
  tags: string[];
}

export interface TimelineEntry {
  observation: CompressedObservation;
  sessionId: string;
  relativePosition: number;
}

export interface ProjectProfile {
  project: string;
  updatedAt: string;
  visibilityRevision?: number;
  sourceDigest?: string;
  agentId?: string;
  topConcepts: Array<{ concept: string; frequency: number }>;
  topFiles: Array<{ file: string; frequency: number }>;
  conventions: string[];
  commonErrors: string[];
  recentActivity: string[];
  sessionCount: number;
  totalObservations: number;
  summary?: string;
}

export interface ExportPagination {
  offset: number;
  limit: number;
  total: number;
  hasMore: boolean;
}

export interface ExportCollectionPagination {
  offset: number;
  limit?: number;
  collections?: string[];
  totals: Record<string, number>;
  hasMore: boolean;
}

export interface ExportData {
  archiveStates?: ArchiveState[];
  version: typeof import("./version.js").ARCHIVE_LIFECYCLE_EXPORT_VERSION | "0.3.0" | "0.4.0" | "0.5.0" | "0.6.0" | "0.6.1" | "0.7.0" | "0.7.2" | "0.7.3" | "0.7.4" | "0.7.5" | "0.7.6" | "0.7.7" | "0.7.9" | "0.8.0" | "0.8.1" | "0.8.2" | "0.8.3" | "0.8.4" | "0.8.5" | "0.8.6" | "0.8.7" | "0.8.8" | "0.8.9" | "0.8.10" | "0.8.11" | "0.8.12" | "0.8.13" | "0.9.0" | "0.9.1" | "0.9.2" | "0.9.3" | "0.9.4" | "0.9.5" | "0.9.6" | "0.9.7" | "0.9.8" | "0.9.9" | "0.9.10" | "0.9.11" | "0.9.12" | "0.9.13" | "0.9.14" | "0.9.15" | "0.9.16" | "0.9.17" | "0.9.18" | "0.9.19" | "0.9.20" | "0.9.21" | "0.9.22" | "0.9.23" | "0.9.24" | "0.9.25" | "0.9.26" | "0.9.27" | "0.9.28" | "0.9.29" | "0.9.30" | "0.9.31" | "0.9.32" | "0.9.33" | "0.9.34" | "0.9.29-codex-lifecycle-1";
  exportedAt: string;
  sessions: Session[];
  observations: Record<string, CompressedObservation[]>;
  codexCaptureExclusions?: CodexCaptureExclusion[];
  graphObservationResults?: Record<string, GraphObservationResult[]>;
  memories: Memory[];
  summaries: SessionSummary[];
  profiles?: ProjectProfile[];
  graphNodes?: GraphNode[];
  graphEdges?: GraphEdge[];
  semanticMemories?: SemanticMemory[];
  proceduralMemories?: ProceduralMemory[];
  actions?: Action[];
  actionEdges?: ActionEdge[];
  routines?: Routine[];
  signals?: Signal[];
  checkpoints?: Checkpoint[];
  sentinels?: Sentinel[];
  sketches?: Sketch[];
  crystals?: Crystal[];
  facets?: Facet[];
  lessons?: Lesson[];
  insights?: Insight[];
  accessLogs?: AccessLogExport[];
  pagination?: ExportPagination;
  collectionPagination?: ExportCollectionPagination;
}

export interface AccessLogExport {
  memoryId: string;
  count: number;
  lastAt: string;
  recent: number[];
}

export interface EmbeddingConfig {
  provider?: string;
  bm25Weight: number;
  vectorWeight: number;
}

export interface FallbackConfig {
  providers: ProviderType[];
}

export interface ClaudeBridgeConfig {
  enabled: boolean;
  projectPath: string;
  memoryFilePath: string;
  lineBudget: number;
}

export type GraphNodeType =
  | "file"
  | "function"
  | "concept"
  | "error"
  | "decision"
  | "pattern"
  | "library"
  | "person"
  | "project"
  | "preference"
  | "location"
  | "organization"
  | "event";

export interface GraphNode {
  id: string;
  type: GraphNodeType;
  name: string;
  properties: Record<string, unknown>;
  sourceObservationIds: string[];
  sourceSessionIds?: string[];
  project?: string;
  createdAt: string;
  updatedAt?: string;
  aliases?: string[];
  stale?: boolean;
}

export type GraphEdgeType =
  | "uses"
  | "imports"
  | "modifies"
  | "causes"
  | "fixes"
  | "depends_on"
  | "related_to"
  | "works_at"
  | "prefers"
  | "blocked_by"
  | "caused_by"
  | "optimizes_for"
  | "rejected"
  | "avoids"
  | "located_in"
  | "succeeded_by";

export interface GraphEdge {
  reviewRetirement?: {
    active: boolean;
    reason: string;
    sourceObservationIds: string[];
    sourceSessionIds: string[];
    updatedAt: string;
  };
  id: string;
  type: GraphEdgeType;
  sourceNodeId: string;
  targetNodeId: string;
  weight: number;
  sourceObservationIds: string[];
  sourceSessionIds?: string[];
  project?: string;
  properties?: Record<string, unknown>;
  createdAt: string;
  updatedAt?: string;
  tcommit?: string;
  tvalid?: string;
  tvalidEnd?: string;
  context?: EdgeContext;
  version?: number;
  supersededBy?: string;
  isLatest?: boolean;
  stale?: boolean;
}

export interface EdgeContext {
  reasoning?: string;
  sentiment?: string;
  alternatives?: string[];
  situationalFactors?: string[];
  confidence?: number;
}

export interface GraphQueryResult {
  /** Completion epoch of the pinned graph view used by this indexed project query. */
  graphEpoch?: string;
  /** Shared project index publication and archive visibility across exact page and ID reads. */
  graphRevision?: string;
  // False means totals describe only a fallback subset; zero is inconclusive.
  totalsExact?: boolean;
  nodes: GraphNode[];
  edges: GraphEdge[];
  // Optional independent edge page for exact inventory. `edges` remains the
  // viewer-safe page-local set whose endpoints are both present in `nodes`.
  // Callers opt in with edgeLimit / edgeOffset and paginate this field against
  // totalEdges without changing the existing viewer contract.
  edgeInventory?: GraphEdge[];
  edgeLimit?: number;
  edgeOffset?: number;
  edgeTruncated?: boolean;
  edgeInventoryExact?: boolean;
  // All pages in one exact inventory must report the same revision. A
  // revision change means a writer committed between page requests.
  edgeInventoryRevision?: string;
  depth: number;
  totalNodes?: number;
  totalEdges?: number;
  truncated?: boolean;
  // Echoes back the cap that produced this page so a paged client can
  // detect when the default was applied vs an explicit `limit`.
  limit?: number;
  offset?: number;
  // #814: indicates the response came from the precomputed top-degree
  // snapshot rather than the exact query index. This is also the bounded
  // fail-closed path while the derived index is dirty or unavailable.
  fromSnapshot?: boolean;
  // Downstream large-corpus path: the result was selected from the bounded,
  // rebuildable query shards and then hydrated by exact node / edge IDs. No
  // canonical graph scope enumeration occurred for this request.
  fromIndex?: boolean;
  // True only for the first safe query after upgrading a bounded legacy
  // corpus, when the derived query shards were bootstrapped once.
  queryIndexRebuilt?: boolean;
  // #814: when the exact index is unavailable, expose an explanatory note
  // so clients can distinguish a bounded snapshot from an exact result.
  degrees?: Record<string, number>;
  warning?: string;
}

export interface GraphIndexMembership {
  ids: string[];
}

export interface GraphRetrievalIndexControl {
  canonicalSizes?: true;
  legacyResetAt?: string | null;
  schema: 2 | 3;
  buildId: string;
  status: "building" | "ready" | "paused";
  revision: number;
  nodes: number;
  edges: number;
  historyEdges: number;
  incompleteRecords: number;
  nodesByType: Record<string, number>;
  edgesByType: Record<string, number>;
  otherTypes: number;
  updatedAt: string;
  pending?: { kind: "node" | "edge" | "history"; id: string };
  batchPending?: boolean;
  error?: string;
}

export interface GraphRetrievalIndexRecord {
  row: (GraphNode | GraphEdge) & { indexIncomplete?: boolean } | null;
  canonicalBytes?: number;
  postings: string[];
  incomplete: boolean;
}

export interface GraphCascadeProgress {
  schema: 1;
  generation: string | null;
  sourceFingerprint: string;
  offset: number;
  reason: string;
  updatedAt: string;
}

export type { GraphIndexMigration, GraphIndexManifestPage } from "./state/graph-index-migration.js";

export interface GraphMutationWrite {
  scope: string;
  key: string;
  value: unknown;
}

export interface GraphMutationJournal {
  writes: GraphMutationWrite[];
  snapshot: GraphSnapshot;
}

export interface GraphSnapshot {
  version: 1;
  topNodes: GraphNode[];
  topEdges: GraphEdge[];
  // Synchronous degree lookup keyed by nodeId. Maintained alongside
  // topNodes so re-ranking after an edge write doesn't require an
  // async kv.get for every top-N entry inside the sort comparator.
  // Keys are limited to the top-N set; non-top nodes track their
  // degree in KV.graphNodeDegree only.
  topDegrees: Record<string, number>;
  stats: {
    totalNodes: number;
    totalEdges: number;
    nodesByType: Record<string, number>;
    edgesByType: Record<string, number>;
  };
  updatedAt: string;
  dirty: boolean;
  resetAt?: string;
  sampleIncomplete?: boolean;
  pendingMutation?: GraphMutationJournal;
}

export interface SemanticMemory {
  id: string;
  fact: string;
  confidence: number;
  sourceSessionIds: string[];
  sourceMemoryIds: string[];
  accessCount: number;
  lastAccessedAt: string;
  strength: number;
  createdAt: string;
  updatedAt: string;
  lastDecayedAt?: string;
}

export interface ProceduralMemory {
  id: string;
  name: string;
  steps: string[];
  triggerCondition: string;
  expectedOutcome?: string;
  frequency: number;
  sourceSessionIds: string[];
  sourceObservationIds?: string[];
  tags?: string[];
  concepts?: string[];
  strength: number;
  createdAt: string;
  updatedAt: string;
  lastDecayedAt?: string;
}

export interface TeamConfig {
  teamId: string;
  userId: string;
  mode: "shared" | "private";
}

export type AgentScopeMode = "shared" | "isolated";
export interface TeamSharedItem {
  id: string;
  sharedBy: string;
  sharedAt: string;
  type: "observation" | "memory" | "pattern";
  content: unknown;
  project: string;
  visibility: "shared" | "private";
}

export interface TeamProfile {
  teamId: string;
  members: string[];
  topConcepts: Array<{ concept: string; frequency: number }>;
  topFiles: Array<{ file: string; frequency: number }>;
  sharedPatterns: string[];
  totalSharedItems: number;
  updatedAt: string;
}

export interface AuditEntry {
  id: string;
  timestamp: string;
  operation:
    | "archive"
    | "archive_restore"
    | "session_agent_reconcile"
    | "observe"
    | "compress"
    | "remember"
    | "forget"
    | "evolve"
    | "consolidate"
    | "share"
    | "delete"
    | "import"
    | "export"
    | "action_create"
    | "action_update"
    | "lease_acquire"
    | "lease_renew"
    | "lease_release"
    | "routine_run"
    | "signal_send"
    | "checkpoint_resolve"
    | "mesh_sync"
    | "relation_create"
    | "relation_update"
    | "sentinel_create"
    | "sentinel_trigger"
    | "sketch_create"
    | "sketch_promote"
    | "retention_score"
    | "sketch_discard"
    | "crystallize"
    | "diagnose"
    | "heal"
    | "index_persist"
    | "metrics_reset"
    | "facet_tag"
    | "lesson_save"
    | "lesson_recall"
    | "lesson_strengthen"
    | "lesson_delete"
    | "obsidian_export"
    | "reflect"
    | "insight_search"
    | "skill_extract"
    | "core_add"
    | "core_remove"
    | "auto_page"
    | "vision_embed"
    | "slot_append"
    | "slot_replace"
    | "slot_create"
    | "slot_delete"
    | "graph_provenance_reconcile"
    | "session_exclude"
    | "session_capture_reactivated"
    | "slot_reflect"
    | "graph_compact"
    | "graph_index_migrate"
    | "audit_migrate"
    | "session_sweep";
  userId?: string;
  functionId: string;
  targetIds: string[];
  details: Record<string, unknown>;
  qualityScore?: number;
}

export interface AuditMonthIndex {
  months: string[];
}

export interface AuditMigrationState {
  status: "too-large" | "unreadable" | "copied" | "done";
  safeToListLegacy: boolean;
  legacySizeBytes?: number;
  migrated: number;
  purged: number;
  summaryWritten: boolean;
  checkedAt: string;
}

export interface AuditQueryResult {
  entries: AuditEntry[];
  legacyFrozen: boolean;
  legacyFrozenBytes?: number;
}

export interface GovernanceFilter {
  type?: string[];
  dateFrom?: string;
  dateTo?: string;
  project?: string;
  qualityBelow?: number;
}

export interface SnapshotMeta {
  id: string;
  commitHash: string;
  createdAt: string;
  message: string;
  stats: {
    sessions: number;
    observations: number;
    memories: number;
    graphNodes: number;
  };
}

export interface Action {
  id: string;
  title: string;
  description: string;
  status: "pending" | "active" | "done" | "blocked" | "cancelled";
  priority: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  assignedTo?: string;
  project?: string;
  tags: string[];
  sourceObservationIds: string[];
  sourceMemoryIds: string[];
  result?: string;
  parentId?: string;
  metadata?: Record<string, unknown>;
  sketchId?: string;
  crystallizedInto?: string;
}

export type ActionEdgeType =
  | "requires"
  | "unlocks"
  | "spawned_by"
  | "gated_by"
  | "conflicts_with";

export interface ActionEdge {
  id: string;
  type: ActionEdgeType;
  sourceActionId: string;
  targetActionId: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
}

export interface Lease {
  id: string;
  actionId: string;
  agentId: string;
  acquiredAt: string;
  expiresAt: string;
  renewedAt?: string;
  status: "active" | "expired" | "released";
}

export interface Routine {
  id: string;
  name: string;
  description: string;
  steps: RoutineStep[];
  createdAt: string;
  updatedAt: string;
  frozen: boolean;
  tags: string[];
  sourceProceduralIds: string[];
}

export interface RoutineStep {
  order: number;
  title: string;
  description: string;
  actionTemplate: Partial<Action>;
  dependsOn: number[];
}

export interface RoutineRun {
  id: string;
  routineId: string;
  status: "running" | "completed" | "failed" | "paused";
  startedAt: string;
  completedAt?: string;
  actionIds: string[];
  stepStatus: Record<number, "pending" | "active" | "done" | "failed">;
  initiatedBy: string;
}

export interface Signal {
  id: string;
  from: string;
  to?: string;
  threadId?: string;
  replyTo?: string;
  type: "info" | "request" | "response" | "alert" | "handoff";
  content: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
  readAt?: string;
  expiresAt?: string;
}

export interface Checkpoint {
  id: string;
  name: string;
  description: string;
  status: "pending" | "passed" | "failed" | "expired";
  type: "ci" | "approval" | "deploy" | "external" | "timer";
  createdAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  result?: unknown;
  expiresAt?: string;
  linkedActionIds: string[];
}

export interface Sketch {
  id: string;
  title: string;
  description: string;
  status: "active" | "promoted" | "discarded";
  actionIds: string[];
  project?: string;
  createdAt: string;
  expiresAt: string;
  promotedAt?: string;
  discardedAt?: string;
}

export interface Facet {
  id: string;
  targetId: string;
  targetType: "action" | "memory" | "observation";
  dimension: string;
  value: string;
  createdAt: string;
}

export interface Sentinel {
  id: string;
  name: string;
  type: "webhook" | "timer" | "threshold" | "pattern" | "approval" | "custom";
  status: "watching" | "triggered" | "cancelled" | "expired";
  config: Record<string, unknown>;
  result?: unknown;
  createdAt: string;
  triggeredAt?: string;
  expiresAt?: string;
  linkedActionIds: string[];
  escalatedAt?: string;
}

export interface Crystal {
  id: string;
  narrative: string;
  keyOutcomes: string[];
  filesAffected: string[];
  lessons: string[];
  sourceActionIds: string[];
  sessionId?: string;
  project?: string;
  createdAt: string;
}

export interface Lesson {
  id: string;
  content: string;
  context: string;
  confidence: number;
  reinforcements: number;
  source: "crystal" | "manual" | "consolidation";
  sourceIds: string[];
  sourceObservationIds?: string[];
  sourceSessionIds?: string[];
  project?: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  lastReinforcedAt?: string;
  lastDecayedAt?: string;
  decayRate: number;
  deleted?: boolean;
}

export interface Insight {
  id: string;
  title: string;
  content: string;
  confidence: number;
  reinforcements: number;
  sourceConceptCluster: string[];
  sourceMemoryIds: string[];
  sourceLessonIds: string[];
  sourceCrystalIds: string[];
  evidenceVersion?: 1;
  project?: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  lastReinforcedAt?: string;
  lastDecayedAt?: string;
  decayRate: number;
  deleted?: boolean;
}

export interface ReflectedCluster {
  id: string;
  project: string | null;
  concepts: string[];
  evidence: string;
  reflectedAt: string;
}

export interface DiagnosticCheck {
  name: string;
  category: string;
  status: "pass" | "warn" | "fail";
  message: string;
  fixable: boolean;
}

export interface MeshPeer {
  id: string;
  url: string;
  name: string;
  lastSyncAt?: string;
  status: "connected" | "disconnected" | "syncing" | "error";
  sharedScopes: string[];
  syncFilter?: { project?: string };
}


export interface EnrichedChunk {
  id: string;
  originalObsId: string;
  sessionId: string;
  content: string;
  resolvedEntities: Record<string, string>;
  preferences: string[];
  contextBridges: string[];
  windowStart: number;
  windowEnd: number;
  createdAt: string;
}

export interface QueryExpansion {
  original: string;
  reformulations: string[];
  temporalConcretizations: string[];
  entityExtractions: string[];
}

export interface TemporalState {
  entity: GraphNode;
  currentEdges: GraphEdge[];
  historicalEdges: GraphEdge[];
  timeline: Array<{
    edge: GraphEdge;
    validFrom: string;
    validTo?: string;
    context?: EdgeContext;
  }>;
}

export interface RetentionScore {
  memoryId: string;
  source?: "episodic" | "semantic";
  score: number;
  salience: number;
  temporalDecay: number;
  reinforcementBoost: number;
  lastAccessed: string;
  accessCount: number;
}

export interface DecayConfig {
  lambda: number;
  sigma: number;
  tierThresholds: {
    hot: number;
    warm: number;
    cold: number;
  };
}

/**
 * KV.state scope ??long-lived system counters + flags keyed by string.
 * Keep keys/types in sync with the state-scope callers (e.g.,
 * disk-size-manager) so TypeScript enforces consistent value shapes
 * instead of every caller using ad-hoc `<number>` generics.
 */
export interface StateScope {
  "system:currentDiskSize": number;
}

export type StateScopeKey = keyof StateScope;
