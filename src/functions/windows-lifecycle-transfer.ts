import { markCaptureEventDeleted, retainedCaptureKeys, type CompletedEvent } from "../capture/event-record.js";
import { indexObservationSession, unindexObservationSession } from "../state/obs-index.js";
import { addSessionToProjectIndex, removeSessionFromProjectIndex } from "../state/session-index.js";
import { budgetImportedObservationSources } from "./observation-source-budget.js";
import { profileCacheKey } from "./profile.js";
import { withObservationRecovery } from "../state/observation-write.js";
import type { IIIClient } from "iii-sdk";
import type {
  Session,
  CompressedObservation,
  Memory,
  SessionSummary,
  ProjectProfile,
  ExportData,
  GraphNode,
  GraphEdge,
  SemanticMemory,
  ProceduralMemory,
  Action,
  ActionEdge,
  Routine,
  Signal,
  Checkpoint,
  Sentinel,
  Sketch,
  Crystal,
  Facet,
  Lesson,
  Insight,
  AccessLogExport,
  CodexCaptureExclusion,
  GraphObservationResult,
} from "../types.js";
import { importOrigin } from "../types.js";
import { normalizeAccessLog } from "./access-tracker.js";
import { KV } from "../state/schema.js";
import { oversizedPayloadError, type OversizedPayload, checkPayloadFrameSize } from "../state/frame-guard.js";
import { StateKV, collectAll } from "../state/kv.js";
import { VERSION, CODEX_LIFECYCLE_EXPORT_VERSION, ARCHIVE_LIFECYCLE_EXPORT_VERSION } from "../version.js";
import { collectArchiveExport, prepareArchiveImport, finishArchiveImport } from "./archive-transfer.js";
import { assertCodexExclusionContent, prepareCodexExclusionImport, validateCodexExclusion } from "./codex-capture-exclusion.js";
import { codexSessionForTransfer, hasNativeCaptureState } from "../replay/codex-capture-state.js";
import { recordAudit } from "./audit.js";
import { flushIndexSave, getSearchIndex, indexRecords, vectorIndexRemove } from "./search.js";
import type { SearchIndexRevision } from "../state/search-index.js";
import { resetLessonIndex } from "./lessons.js";
import { logger } from "../logger.js";
import { isGraphExtractionEnabled } from "../config.js";
import { semanticGraphCursorsAtEnd } from "./semantic-graph-backlog.js";
import { graphObservationComplete, graphObservationDigest, readGraphCompletionContext, validateGraphObservationResult } from "./graph-observation-result.js";
import { parseExportOptions, importRefusal, type ExportOptions, ExportBudget } from "./export-options.js";
import { withoutObservationBodyBinding, hasObservationBodyBinding } from "./observation-source.js";
import { getGraphGeneration, pinGraphState } from "../state/graph-generation.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { MAX_IMPORT_OBS_PER_SESSION } from "../config.js";
import { isVisibleAfterReset } from "./graph-query-index.js";

// Bounded-concurrency chunk size for the import delete/write loops. A
// "replace" or "merge" of a large export (up to MAX_TOTAL_OBSERVATIONS,
// ~500k) would otherwise issue hundreds of thousands of sequential state
// round-trips and blow the 180s function timeout, leaving partial state.
// 20 keeps per-chunk fan-out low enough not to overwhelm the state
// backend while collapsing wallclock by ~20x versus the serial path.
const IMPORT_CHUNK_SIZE = 20;

// Run `fn` over `items` in fixed-size chunks, awaiting each chunk before
// starting the next. Preserves ordering guarantees across chunks (chunk N
// fully settles before chunk N+1 begins) while parallelizing within a
// chunk. Errors propagate — a failing item rejects the whole import, same
// as the original serial loops.
async function runChunked<T>(
  items: readonly T[],
  fn: (item: T) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < items.length; i += IMPORT_CHUNK_SIZE) {
    const chunk = items.slice(i, i + IMPORT_CHUNK_SIZE);
    const results = await Promise.allSettled(chunk.map(fn));
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }
}

const EXPORT_OVERSIZE_HINT =
  "use maxSessions and offset for sessions, or collections, collectionLimit and collectionOffset for other collections";

async function hasDeletedCapture(kv: StateKV, incoming?: Record<string, CompressedObservation[]>): Promise<boolean> {
  const observations = incoming && new Set(Object.values(incoming).flatMap(rows => rows.map(row => row.id)));
  if (observations?.size === 0) return false;
  const keys = incoming && new Set(Object.values(incoming).flatMap(rows => rows.map(row => row.captureKey).filter(Boolean)));
  const matches = (row: CompletedEvent) => row.state === "deleted" &&
    (!observations || observations.has(row.observationId) || keys?.has(row.key));
  for (const scope of await kv.listGroups()) {
    if (!scope.startsWith(KV.captureEvents(""))) continue;
    for await (const rows of kv.iterate<CompletedEvent>(scope)) {
      if (rows.some(matches)) return true;
    }
  }
  return false;
}

export async function captureExportData(
  state: StateKV, data?: ExportOptions,
  onCollection?: (items: readonly unknown[], field: string) => void,
): Promise<ExportData> {
  const options = parseExportOptions(data, "json");
  if ("error" in options) throw new TypeError(options.error);
  return withObservationRecovery(() => withKeyedLock("graph:persist", async () => {
      const kv = await pinGraphState(state);
      if (await kv.get(KV.graphWritePlan, "current")) throw Error("Graph recovery must finish before export");
      const maxSessions = options.maxSessions === undefined ? undefined : Math.min(options.maxSessions, 1000);
      const offset = options.offset ?? 0;
      const collectionOffset = options.collectionOffset ?? 0;
      const collectionLimit = options.collectionLimit;
      const names = options.collections;
      const selection = names === undefined ? undefined :
        new Set((Array.isArray(names) ? names : names.split(",")).map(name => name.trim()).filter(Boolean));
      const partial = collectionLimit !== undefined || selection !== undefined || collectionOffset > 0;
      const sessionPage = maxSessions !== undefined || offset > 0;
      const totals: Record<string, number> = {};
      const selected = (name: string) => selection === undefined || selection.has(name);
      const slice = <T>(name: string, rows: T[]): T[] => {
        totals[name] = rows.length;
        return selected(name) ? rows.slice(collectionOffset, collectionLimit === undefined ? undefined : collectionOffset + collectionLimit) : [];
      };
      await state.initializeObservationRecovery();
      const allSessions = await kv.list<Session>(KV.sessions);
      const completeInventory = !partial && offset === 0 && (maxSessions === undefined || maxSessions >= allSessions.length);
      if (completeInventory && state.hasObservationRecovery()) {
        throw Error("Full JSON export cannot represent recoverable observation deletion history");
      }
      if (completeInventory && await hasDeletedCapture(kv)) {
        throw Error("Full JSON export cannot represent capture event deletion history");
      }
      const paginatedSessions = selected("sessions")
        ? allSessions.slice(offset, maxSessions === undefined ? undefined : offset + maxSessions) : [];
      const transferSessions = paginatedSessions.map(codexSessionForTransfer);
      onCollection?.(transferSessions, "sessions");
      const memories = slice("memories", await collectAll<Memory>(kv, KV.memories));
      onCollection?.(memories, "memories");
      const summaries = slice("summaries", await kv.list<SessionSummary>(KV.summaries));
      onCollection?.(summaries, "summaries");

      const observations: Record<string, CompressedObservation[]> = {};
      for (const session of paginatedSessions) {
        const sourceRows = await kv.list<CompressedObservation>(KV.observations(session.id));
        if (sourceRows.some(row => row.emptyDeletion !== undefined)) {
          throw Error("JSON export cannot represent observation recovery metadata in this session");
        }
        const obs = sourceRows.map(withoutObservationBodyBinding);
        onCollection?.(obs, "observations");
        if (obs.length > 0) observations[session.id] = obs;
      }

      const profiles: ProjectProfile[] = [];
      const uniqueProjects = new Set(paginatedSessions.map(session => session.project));
      if (uniqueProjects.size && kv.usesManagedState) {
        let offset = 0;
        for (;;) {
          const page = await kv.listPage<ProjectProfile>(KV.profiles, offset);
          const selected = page.entries.map(entry => entry.value).filter(row => uniqueProjects.has(row.project));
          if (selected.length) onCollection?.(selected, "profiles");
          profiles.push(...selected);
          if (page.next_offset === null) break;
          offset = page.next_offset;
        }
        if (!profiles.length) onCollection?.(profiles, "profiles");
      } else {
        if (uniqueProjects.size) profiles.push(...(await kv.list<ProjectProfile>(KV.profiles)).filter(row => uniqueProjects.has(row.project)));
        onCollection?.(profiles, "profiles");
      }

      const graphSnapshot = await kv.get<{ resetAt?: string }>(KV.graphSnapshot, "current");
      const resetAt = (await getGraphGeneration(kv)) === null ? graphSnapshot?.resetAt : undefined;
      if (resetAt !== undefined && (typeof resetAt !== "string" || !Number.isFinite(Date.parse(resetAt)))) throw Error("Invalid graph reset boundary in export");
      const transferGraphRows = <T extends { stale?: boolean; createdAt?: string }>(rows: T[]): T[] =>
        rows.map(row => isVisibleAfterReset(row, resetAt) ? row : { ...row, stale: true });
      const graphNodes = slice("graphNodes", transferGraphRows(await collectAll<GraphNode>(kv, KV.graphNodes)));
      onCollection?.(graphNodes, "graphNodes");
      const graphEdges = slice("graphEdges", transferGraphRows(await collectAll<GraphEdge>(kv, KV.graphEdges)));
      onCollection?.(graphEdges, "graphEdges");
      const semanticMemories = slice("semanticMemories", await collectAll<SemanticMemory>(kv, KV.semantic));
      onCollection?.(semanticMemories, "semanticMemories");
      const proceduralMemories = slice("proceduralMemories", await collectAll<ProceduralMemory>(kv, KV.procedural));
      onCollection?.(proceduralMemories, "proceduralMemories");
      const actions = slice("actions", await kv.list<Action>(KV.actions));
      onCollection?.(actions, "actions");
      const actionEdges = slice("actionEdges", await kv.list<ActionEdge>(KV.actionEdges));
      onCollection?.(actionEdges, "actionEdges");
      const sentinels = slice("sentinels", await kv.list<Sentinel>(KV.sentinels));
      onCollection?.(sentinels, "sentinels");
      const sketches = slice("sketches", await kv.list<Sketch>(KV.sketches));
      onCollection?.(sketches, "sketches");
      const crystals = slice("crystals", await kv.list<Crystal>(KV.crystals));
      onCollection?.(crystals, "crystals");
      const facets = slice("facets", await kv.list<Facet>(KV.facets));
      onCollection?.(facets, "facets");
      const lessons = slice("lessons", await kv.list<Lesson>(KV.lessons));
      onCollection?.(lessons, "lessons");
      const insights = slice("insights", await collectAll<Insight>(kv, KV.insights));
      onCollection?.(insights, "insights");
      const routines = slice("routines", await kv.list<Routine>(KV.routines));
      onCollection?.(routines, "routines");
      const signals = slice("signals", await kv.list<Signal>(KV.signals));
      onCollection?.(signals, "signals");
      const checkpoints = slice("checkpoints", await kv.list<Checkpoint>(KV.checkpoints));
      onCollection?.(checkpoints, "checkpoints");
      const allLogs = await kv.list<AccessLogExport>(KV.accessLog);
      const memoryIds = new Set(memories.map(row => row.id));
      const accessLogs = partial ? (selected("accessLogs") ? allLogs.filter(row => memoryIds.has(row.memoryId)) : []) : allLogs;
      totals.accessLogs = allLogs.length;
      onCollection?.(accessLogs, "accessLogs");

      const codexCaptureExclusions = (await kv.list<CodexCaptureExclusion>(KV.codexCaptureExclusions)).map(validateCodexExclusion);
      onCollection?.(codexCaptureExclusions, "codexCaptureExclusions");
      const graphObservationResults: Record<string, GraphObservationResult[]> = {};
      for (const session of paginatedSessions) {
        const completion = await readGraphCompletionContext(kv, session);
        if (!completion) continue;
        const sources = new Map((observations[session.id] ?? []).map(row => [row.id, row]));
        graphObservationResults[session.id] = [...completion.results.values()].filter(row => sources.has(row.id))
          .map(row => ({ ...row, importedGraphVerified: !partial && !sessionPage && graphObservationComplete(session, sources.get(row.id)!, completion) }));
      }
      for (const [sessionId, rows] of Object.entries(graphObservationResults)) onCollection?.(rows, `graphObservationResults:${sessionId}`);
      const lifecycle = hasNativeCaptureState({ sessions: paginatedSessions, observations, codexCaptureExclusions });
      const exportData: ExportData = {
        version: lifecycle ? CODEX_LIFECYCLE_EXPORT_VERSION : VERSION,
        exportedAt: new Date().toISOString(),
        sessions: transferSessions,
        observations,
        ...(codexCaptureExclusions.length ? { codexCaptureExclusions } : {}),
        ...(Object.keys(graphObservationResults).length ? { graphObservationResults } : {}),
        memories,
        summaries,
        profiles: profiles.length > 0 ? profiles : undefined,
        graphNodes: lifecycle || graphNodes.length > 0 ? graphNodes : undefined,
        graphEdges: lifecycle || graphEdges.length > 0 ? graphEdges : undefined,
        semanticMemories:
          semanticMemories.length > 0 ? semanticMemories : undefined,
        proceduralMemories:
          proceduralMemories.length > 0 ? proceduralMemories : undefined,
        actions: actions.length > 0 ? actions : undefined,
        actionEdges: actionEdges.length > 0 ? actionEdges : undefined,
        sentinels: sentinels.length > 0 ? sentinels : undefined,
        sketches: sketches.length > 0 ? sketches : undefined,
        crystals: crystals.length > 0 ? crystals : undefined,
        facets: facets.length > 0 ? facets : undefined,
        lessons: lessons.length > 0 ? lessons : undefined,
        insights: insights.length > 0 ? insights : undefined,
        routines: routines.length > 0 ? routines : undefined,
        signals: signals.length > 0 ? signals : undefined,
        checkpoints: checkpoints.length > 0 ? checkpoints : undefined,
        accessLogs: accessLogs.length > 0 ? accessLogs : undefined,
      };

      if (partial) {
        exportData.collectionPagination = { offset: collectionOffset, ...(collectionLimit === undefined ? {} : { limit: collectionLimit }),
          ...(selection === undefined ? {} : { collections: [...selection] }), totals,
          hasMore: collectionLimit !== undefined && Object.entries(totals).some(([name, total]) =>
            name !== "accessLogs" && selected(name) && collectionOffset + collectionLimit < total) };
      }
      if (maxSessions !== undefined || offset > 0) {
        exportData.pagination = {
          offset,
          limit: maxSessions ?? allSessions.length,
          total: allSessions.length,
          hasMore: maxSessions !== undefined && offset + maxSessions < allSessions.length,
        };
      }

      if (exportData.pagination) onCollection?.([exportData.pagination], "pagination");
      const totalObs = Object.values(observations).reduce(
        (sum, arr) => sum + arr.length,
        0,
      );
      logger.info("Export complete", {
        sessions: paginatedSessions.length,
        totalSessions: allSessions.length,
        observations: totalObs,
        memories: memories.length,
        summaries: summaries.length,
      });

      validateImportRows(exportData);
      assertCodexExclusionContent(exportData, codexCaptureExclusions);
      const archiveStates = await collectArchiveExport(kv, exportData);
      onCollection?.(archiveStates, "archiveStates");
      if (archiveStates.length) {
        exportData.archiveStates = archiveStates;
        exportData.version = ARCHIVE_LIFECYCLE_EXPORT_VERSION;
      }
      return exportData;
  }));
}

function validateImportRows(data: ExportData): void {
  const record = (value: unknown, label: string): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Error(`Invalid imported ${label} row`);
    return value as Record<string, unknown>;
  };
  const identity = (value: unknown, label: string): string => {
    if (typeof value !== "string" || !value.trim() || value !== value.trim() || value.length > 512 || /[\0]/.test(value)) throw Error(`Invalid imported ${label} identity`);
    return value;
  };
  const searchIds = new Set<string>();
  const collections = ["sessions", "memories", "summaries", "profiles", "graphNodes", "graphEdges", "semanticMemories", "proceduralMemories", "actions", "actionEdges", "routines", "signals", "checkpoints", "sentinels", "sketches", "crystals", "facets", "lessons", "insights", "accessLogs"] as const;
  const rows = (name: string, values: unknown, key: string) => {
    if (!Array.isArray(values) || values.length > 500_000) throw Error(`Invalid imported ${name} collection`);
    const ids = new Set<string>();
    for (const value of values) {
      const row = record(value, name), id = identity(row[key], name);
      const address = name === "profiles" ? profileCacheKey(id, typeof row.agentId === "string" ? row.agentId : undefined) : id;
      if (ids.has(address)) throw Error(`Duplicate imported ${name} identity`);
      ids.add(address);
      if (name === "observations" || name === "memories") {
        if (searchIds.has(id)) throw Error("Imported search ID collision between canonical addresses");
        searchIds.add(id);
      }
      for (const field of ["project", "agentId", "sessionId", "parentId", "sourceNodeId", "targetNodeId"]) {
        if (row[field] !== undefined) identity(row[field], `${name}.${field}`);
      }
      if (row.project === "*" || row.agentId === "*") throw Error("Imported owners cannot use wildcard identities");
      for (const field of ["sessionIds", "sourceSessionIds", "sourceObservationIds", "supersedes", "concepts", "files", "facts", "keyDecisions", "filesModified"]) {
        if (row[field] !== undefined && (!Array.isArray(row[field]) || !(row[field] as unknown[]).every(item => typeof item === "string"))) throw Error(`Invalid imported ${name}.${field}`);
      }
      for (const field of ["title", "content", "narrative", "name", "type", "cwd"]) {
        if (row[field] !== undefined && typeof row[field] !== "string") throw Error(`Invalid imported ${name}.${field}`);
      }
      for (const field of ["isLatest", "stale"]) {
        if (row[field] !== undefined && typeof row[field] !== "boolean") throw Error(`Invalid imported ${name}.${field}`);
      }
      for (const field of ["observationCount", "version", "importance", "strength", "weight"]) {
        if (row[field] !== undefined && (typeof row[field] !== "number" || !Number.isFinite(row[field] as number))) throw Error(`Invalid imported ${name}.${field}`);
      }
      for (const field of ["sessionIds", "sourceSessionIds", "sourceObservationIds", "supersedes"]) {
        for (const id of (row[field] ?? []) as unknown[]) identity(id, `${name}.${field}`);
      }
      if (name === "sessions" || name === "summaries") identity(row.project, `${name}.project`);
      if (name === "sessions" && row.lastActivityAt !== undefined && (typeof row.lastActivityAt !== "string" || !Number.isFinite(Date.parse(row.lastActivityAt)))) throw Error("Invalid imported sessions.lastActivityAt");
      if (name === "memories" && (typeof row.content !== "string" || typeof row.title !== "string")) throw Error("Invalid imported memory content");
      if (name === "memories" && (!Array.isArray(row.concepts) || !Array.isArray(row.files))) throw Error("Imported memories require concepts and files arrays");
      if (name === "observations") {
        const compressedFields = ["type", "title", "narrative", "facts", "concepts", "files", "importance"];
        const raw = Object.hasOwn(row, "raw") && typeof row.hookType === "string" && row.hookType.trim() &&
          !compressedFields.some(field => Object.hasOwn(row, field));
        if (typeof row.timestamp !== "string") throw Error("Invalid imported observations.timestamp");
        if (!raw) {
          if (!["facts", "concepts", "files"].every(field => Array.isArray(row[field]))) {
            throw Error("Imported observations require facts, concepts and files arrays");
          }
          if (!["type", "title", "narrative"].every(field => typeof row[field] === "string") ||
              typeof row.importance !== "number" || !Number.isFinite(row.importance)) {
            throw Error("Invalid imported compressed observation fields");
          }
        }
      }
    }
  };
  for (const name of collections) {
    if (data[name] !== undefined) rows(name, data[name], name === "summaries" ? "sessionId" : name === "profiles" ? "project" : name === "accessLogs" ? "memoryId" : "id");
  }
  for (const [sessionId, observations] of Object.entries(data.observations)) {
    identity(sessionId, "observation bucket"); rows("observations", observations, "id");
    for (const observation of observations) {
      if (observation.sessionId !== sessionId) throw Error("Imported observation does not match its session bucket");
    }
  }
}

const ownedCollections = [["memories", KV.memories], ["graphNodes", KV.graphNodes], ["graphEdges", KV.graphEdges], ["semanticMemories", KV.semantic], ["proceduralMemories", KV.procedural], ["lessons", KV.lessons], ["actions", KV.actions], ["routines", KV.routines], ["signals", KV.signals], ["checkpoints", KV.checkpoints], ["sentinels", KV.sentinels], ["sketches", KV.sketches], ["crystals", KV.crystals], ["facets", KV.facets], ["insights", KV.insights]] as const;

function addImportSessionReferences(row: unknown, touched: Set<string>, observationIds: Set<string>): void {
  if (!row || typeof row !== "object") return;
  const record = row as Record<string, unknown>;
  if (typeof record.sessionId === "string") touched.add(record.sessionId);
  if (Array.isArray(record.sourceObservationIds)) {
    for (const id of record.sourceObservationIds) if (typeof id === "string") observationIds.add(id);
  }
  for (const field of [record.sessionIds, record.sourceSessionIds]) {
    if (Array.isArray(field)) for (const id of field) if (typeof id === "string") touched.add(id);
  }
}

async function* managedImportPages<T extends { id: string }>(kv: StateKV, scope: string) {
  let offset = 0;
  let total: number | undefined;
  const seen = new Set<string>();
  for (;;) {
    const page = await kv.listPage<T>(scope, offset, { includeDeleted: true });
    if (total !== undefined && page.total !== total) throw Error("Import inventory changed during traversal");
    total = page.total;
    for (const { key, value } of page.entries) {
      if (value?.id !== key || seen.has(key)) throw Error("Invalid import inventory identity");
      seen.add(key);
    }
    yield page.entries;
    if (page.next_offset === null) return;
    offset = page.next_offset;
  }
}

async function listImportSessions(kv: StateKV): Promise<Session[]> {
  if (!kv.usesManagedState) return kv.list<Session>(KV.sessions);
  const sessions: Session[] = [];
  for await (const page of managedImportPages<Session>(kv, KV.sessions)) {
    for (const { value } of page) sessions.push(value);
  }
  return sessions;
}

async function bucketContainsImportSource(kv: StateKV, sessionId: string, sources: Set<string>): Promise<boolean> {
  const scope = KV.observations(sessionId);
  if (!kv.usesManagedState) {
    return (await kv.list<CompressedObservation>(scope, { includeDeleted: true })).some(row => sources.has(row.id));
  }
  for await (const page of managedImportPages<CompressedObservation>(kv, scope)) {
    if (page.some(entry => sources.has(entry.key))) return true;
  }
  return false;
}

async function inspectImportSessions(kv: StateKV, listed: Map<string, Session>, touched: Set<string>, sources: Set<string>, graphChanged: boolean) {
  const candidates = new Set(touched);
  if (graphChanged || sources.size) {
    const observations = KV.observations("");
    const results = KV.graphObservationResults("");
    for (const group of await kv.listGroups()) {
      const id = group.startsWith(observations) ? group.slice(observations.length)
        : graphChanged && group.startsWith(results) ? group.slice(results.length) : undefined;
      if (id && !listed.has(id)) candidates.add(id);
    }
    if (graphChanged) {
      for (const entries of await kv.list<Array<{ id: string }>>(KV.projectSessionsIndex)) {
        for (const entry of entries) if (!listed.has(entry.id)) candidates.add(entry.id);
      }
    }
    if (sources.size) {
      for (const session of listed.values()) {
        if (session.codexNativeCapture !== undefined || session.semanticGraphCompletionVersion !== undefined) candidates.add(session.id);
      }
    }
  }
  let held = false;
  let omitted = false;
  let unsupportedGraph = false;
  await runChunked([...candidates], async id => {
    const unlisted = !listed.has(id);
    const session = listed.get(id) ?? await kv.get<Session>(KV.sessions, id);
    if (!session) return;
    const unsupported = session.semanticGraphCompletionVersion !== undefined && session.semanticGraphCompletionVersion !== 1;
    let nativeHold = false;
    if (session.codexNativeCapture !== undefined) {
      try { codexSessionForTransfer({ ...session, semanticGraphCompletionVersion: undefined }); }
      catch { nativeHold = true; }
    }
    if (!nativeHold && !unsupported && !unlisted) return;
    const directlyAffected = touched.has(id) || graphChanged && unlisted;
    if (!directlyAffected && !(sources.size && await bucketContainsImportSource(kv, id, sources))) return;
    if (nativeHold) held = true;
    if (unsupported) unsupportedGraph = true;
    if (unlisted) omitted = true;
  });
  if (held) return { success: false, code: "LEGACY_NATIVE_SESSION_HOLD",
    error: "Import cannot modify a session with unrecognized native capture state." };
  if (unsupportedGraph) throw Error("Unsupported graph completion transfer version");
  if (omitted) return { success: false, code: "IMPORT_SESSION_INVENTORY_UNVERIFIED",
    error: "Import session inventory omitted an existing session." };
}

async function validateImportOwners(kv: StateKV, data: ExportData, existing: Session[], strategy: string, priorRows: Map<string, Map<string, Record<string, unknown> | null>>) {
  const existingObservations = new Map<string, CompressedObservation[]>();
  const replacementObservations: Array<{ sessionId: string; obsId: string; captureKey?: string }> = [];
  const incomingObservations = new Map(Object.entries(data.observations).flatMap(([sessionId, rows]) => rows.map(row => [row.id, sessionId] as const)));
  const incomingMemories = new Set(data.memories.map(row => row.id));
  const previous = new Map(existing.map(row => [row.id, row]));
  const sessions = new Map((strategy === "replace" ? [] : existing).map(row => [row.id, row]));
  for (const incoming of data.sessions) {
    const prior = previous.get(incoming.id);
    if (prior && (prior.project !== incoming.project || prior.agentId !== incoming.agentId)) throw Error("Import cannot reassign existing session ownership");
    sessions.set(incoming.id, strategy === "skip" && prior ? prior : incoming);
  }
  for (const [sessionId, observations] of Object.entries(data.observations)) {
    const session = sessions.get(sessionId);
    if (!session) throw Error("Imported observation bucket requires its session");
    for (const row of observations) {
      if (row.project !== undefined && row.project !== session.project || row.agentId !== undefined && session.agentId !== undefined && row.agentId !== session.agentId) throw Error("Imported observation owner does not match its session");
    }
  }
  for (const summary of data.summaries) {
    const session = sessions.get(summary.sessionId);
    if (session && summary.project !== session.project) throw Error("Imported summary owner does not match its session");
  }
  const observationOwners = new Map<string, Set<string>>();
  for (const [sessionId, observations] of Object.entries(data.observations)) {
    for (const observation of observations) {
      const owners = observationOwners.get(observation.id) ?? new Set<string>();
      owners.add(sessionId); observationOwners.set(observation.id, owners);
    }
  }
  const referencedObservations = new Set<string>();
  for (const [name] of ownedCollections) {
    for (const row of data[name] ?? []) {
      for (const id of (row as unknown as { sourceObservationIds?: string[] }).sourceObservationIds ?? []) referencedObservations.add(id);
    }
  }
  const removedSources = new Set<string>();
  const inspectRetained = (sessionId: string, rows: CompressedObservation[]) => {
    const session = previous.get(sessionId);
    const deletedByReplace = strategy === "replace" && session !== undefined;
    if (deletedByReplace && rows.some(hasObservationBodyBinding)) throw Error("Import would delete a locally bound capture observation");
    if (deletedByReplace) replacementObservations.push(...rows.map(row => ({ sessionId, obsId: row.id, captureKey: row.captureKey })));
    if (strategy !== "replace" && Object.hasOwn(data.observations, sessionId)) {
      const retained = existingObservations.get(sessionId) ?? [];
      retained.push(...rows.filter(row => row.emptyDeletion?.state !== "deleted"));
      existingObservations.set(sessionId, retained);
    }
    for (const row of rows) {
      const incomingSessionId = incomingObservations.get(row.id);
      if (!deletedByReplace && (incomingMemories.has(row.id) ||
          incomingSessionId !== undefined && (incomingSessionId !== sessionId || !session))) {
        throw Error("Imported search ID collision with a retained canonical observation");
      }
      if (!referencedObservations.has(row.id) && incomingSessionId !== sessionId) continue;
      if (!session || row.sessionId !== session.id || row.project !== undefined && row.project !== session.project ||
          row.agentId !== undefined && session.agentId !== undefined && row.agentId !== session.agentId) throw Error("Canonical source observation owner mismatch");
      if (deletedByReplace) {
        if (!observationOwners.has(row.id)) removedSources.add(row.id);
        continue;
      }
      if (!referencedObservations.has(row.id)) continue;
      const owners = observationOwners.get(row.id) ?? new Set<string>();
      owners.add(session.id); observationOwners.set(row.id, owners);
    }
  };
  if (referencedObservations.size || incomingObservations.size || incomingMemories.size || strategy === "replace") {
    const sessionIds = new Set([...previous.keys(), ...Object.keys(data.observations)]);
    if (kv.usesManagedState) {
      const prefix = KV.observations("");
      for (const scope of await kv.listGroups()) if (scope.startsWith(prefix)) sessionIds.add(scope.slice(prefix.length));
    }
    for (const sessionId of sessionIds) {
      const scope = KV.observations(sessionId);
      if (kv.usesManagedState) {
        let offset = 0;
        for (;;) {
          const page = await kv.listPage<CompressedObservation>(scope, offset, { includeDeleted: true });
          inspectRetained(sessionId, page.entries.map(entry => entry.value));
          if (page.next_offset === null) break;
          offset = page.next_offset;
        }
      } else inspectRetained(sessionId, await kv.list<CompressedObservation>(scope, { includeDeleted: true }));
    }
    if (strategy !== "replace" && incomingObservations.size) {
      if (kv.usesManagedState) {
        let offset = 0;
        for (;;) {
          const page = await kv.listPage<Memory>(KV.memories, offset);
          if (page.entries.some(entry => incomingObservations.has(entry.key))) throw Error("Imported search ID collision with a retained canonical memory");
          if (page.next_offset === null) break;
          offset = page.next_offset;
        }
      } else {
        await runChunked([...incomingObservations.keys()], async id => {
          if (await kv.get(KV.memories, id)) throw Error("Imported search ID collision with a retained canonical memory");
        });
      }
    }
  }
  for (const [name, scope] of ownedCollections) {
    await runChunked<{ id: string }>(data[name] ?? [], async row => {
      const incoming = row as unknown as Record<string, unknown>;
      const preloaded = priorRows.get(scope);
      const prior = preloaded ? preloaded.get(row.id) : await kv.get<Record<string, unknown>>(scope, row.id);
      if (prior && (prior.project !== incoming.project || prior.agentId !== incoming.agentId)) throw Error(`Import cannot reassign existing ${name} ownership`);
      const sourceSessions = [...(Array.isArray(incoming.sessionIds) ? incoming.sessionIds : []), ...(Array.isArray(incoming.sourceSessionIds) ? incoming.sourceSessionIds : [])];
      for (const id of Array.isArray(incoming.sourceObservationIds) ? incoming.sourceObservationIds : []) {
        if (removedSources.has(id)) throw Error(`Imported ${name} source observation is removed by replace`);
        const owners = observationOwners.get(id);
        if (!owners) continue;
        const selected = [...owners].filter(sessionId => !sourceSessions.length || sourceSessions.includes(sessionId));
        if (!selected.length) throw Error(`Imported ${name} source observation/session mismatch`);
        if (typeof incoming.project === "string" && selected.some(sessionId => sessions.get(sessionId)?.project !== incoming.project)) throw Error(`Imported ${name} source observation owner mismatch`);
        if (typeof incoming.agentId === "string" && selected.some(sessionId => sessions.get(sessionId)?.agentId !== undefined && sessions.get(sessionId)?.agentId !== incoming.agentId)) throw Error(`Imported ${name} source observation agent mismatch`);
      }
      if (typeof incoming.project === "string") {
        for (const sessionId of [...(Array.isArray(incoming.sessionIds) ? incoming.sessionIds : []), ...(Array.isArray(incoming.sourceSessionIds) ? incoming.sourceSessionIds : [])]) {
          const source = sessions.get(sessionId);
          if (source && source.project !== incoming.project) throw Error(`Imported ${name} source owner mismatch`);
          if (source && incoming.agentId !== undefined && source.agentId !== undefined && source.agentId !== incoming.agentId) throw Error(`Imported ${name} source agent mismatch`);
        }
      }
    });
  }
  return { existingObservations, replacementObservations };
}

async function reconcileImportedSearch(kv: StateKV, addresses: ReadonlyMap<string, string>): Promise<void> {
  if (!addresses.size) return;
  const revisions: SearchIndexRevision[] = [];
  const memories: Array<{ record: Memory; revision: SearchIndexRevision }> = [];
  const observations: Array<{ record: CompressedObservation; revision: SearchIndexRevision }> = [];
  try {
    for (const [id, scope] of addresses) {
      const revision = getSearchIndex().watchRevision(id);
      revisions.push(revision);
      if (scope === KV.memories) {
        const record = await kv.get<Memory>(scope, id);
        if (record && record.isLatest !== false) memories.push({ record, revision });
      } else {
        const record = await kv.get<CompressedObservation>(scope, id);
        if (record) observations.push({ record, revision });
      }
    }
    await indexRecords(
      observations.filter(row => row.revision.isCurrent()).map(row => row.record),
      memories.filter(row => row.revision.isCurrent()).map(row => row.record),
      { schedulePersistence: false },
    );
  } finally {
    for (const revision of revisions) revision.release();
    await flushIndexSave({ reportFailure: true });
  }
}

export async function importExportData(
  state: StateKV, data: {
      exportData: ExportData;
      strategy?: "merge" | "replace" | "skip";
  }, onObservationsImported?: () => void, blockReplace = true,
) {
      if (
        !data?.exportData ||
        typeof data.exportData !== "object" ||
        typeof (data.exportData as { version?: unknown }).version !== "string"
      ) {
        return { success: false, error: "exportData with string version is required" };
      }
      const refusal = importRefusal(data.strategy, data.exportData, blockReplace);
      if (refusal) return refusal;
      let wakeGraph = false;
      const result = await withObservationRecovery(() => withKeyedLock("graph:persist", async () => {
      const kv = await pinGraphState(state);
      if (await kv.get(KV.graphWritePlan, "current")) throw Error("Graph recovery must finish before import");
      const strategy = data.strategy === undefined ? "merge" : data.strategy;
      let importData = structuredClone(data.exportData);

      const supportedVersions = new Set(["0.3.0", "0.4.0", "0.5.0", "0.6.0", "0.6.1", "0.7.0", "0.7.2", "0.7.3", "0.7.4", "0.7.5", "0.7.6", "0.7.7", "0.7.9", "0.8.0", "0.8.1", "0.8.2", "0.8.3", "0.8.4", "0.8.5", "0.8.6", "0.8.7", "0.8.8", "0.8.9", "0.8.10", "0.8.11", "0.8.12", "0.8.13", "0.9.0", "0.9.1", "0.9.2", "0.9.3", "0.9.4", "0.9.5", "0.9.6", "0.9.7", "0.9.8", "0.9.9", "0.9.10", "0.9.11", "0.9.12", "0.9.13", "0.9.14", "0.9.15", "0.9.16", "0.9.17", "0.9.18", "0.9.19", "0.9.20", "0.9.21", "0.9.22", "0.9.23", "0.9.24", "0.9.25", "0.9.26", "0.9.27", "0.9.28", "0.9.29"]);
      supportedVersions.add(CODEX_LIFECYCLE_EXPORT_VERSION);
      supportedVersions.add(ARCHIVE_LIFECYCLE_EXPORT_VERSION);
      for (const version of ["0.9.30", "0.9.31", "0.9.32", "0.9.33", VERSION]) supportedVersions.add(version);
      if (!supportedVersions.has(importData.version)) {
        return {
          success: false,
          error: `Unsupported export version: ${importData.version}`,
        };
      }

      const MAX_SESSIONS = 10_000;
      const MAX_MEMORIES = 50_000;
      const MAX_SUMMARIES = 10_000;
      const MAX_OBS_PER_SESSION = MAX_IMPORT_OBS_PER_SESSION;
      const MAX_TOTAL_OBSERVATIONS = 500_000;
      const MAX_ACCESS_LOGS = 50_000;

      if (!Array.isArray(importData.sessions)) {
        return { success: false, error: "sessions must be an array" };
      }
      if (!Array.isArray(importData.memories)) {
        return { success: false, error: "memories must be an array" };
      }
      if (!Array.isArray(importData.summaries)) {
        return { success: false, error: "summaries must be an array" };
      }
      if (
        typeof importData.observations !== "object" ||
        importData.observations === null ||
        Array.isArray(importData.observations)
      ) {
        return { success: false, error: "observations must be an object" };
      }

      if (importData.sessions.length > MAX_SESSIONS) {
        return {
          success: false,
          error: `Too many sessions (max ${MAX_SESSIONS})`,
        };
      }
      if (importData.memories.length > MAX_MEMORIES) {
        return {
          success: false,
          error: `Too many memories (max ${MAX_MEMORIES})`,
        };
      }
      if (importData.summaries.length > MAX_SUMMARIES) {
        return {
          success: false,
          error: `Too many summaries (max ${MAX_SUMMARIES})`,
        };
      }
      const MAX_OBS_BUCKETS = 10_000;
      const obsBuckets = Object.keys(importData.observations);
      if (obsBuckets.length > MAX_OBS_BUCKETS) {
        return {
          success: false,
          error: `Too many observation buckets (max ${MAX_OBS_BUCKETS})`,
        };
      }

      let totalObservations = 0;
      for (const [, obs] of Object.entries(importData.observations)) {
        if (!Array.isArray(obs)) {
          return { success: false, error: "observation values must be arrays" };
        }
        if (obs.length > MAX_OBS_PER_SESSION) {
          return {
            success: false,
            error: `Too many observations per session (max ${MAX_OBS_PER_SESSION})`,
          };
        }
        totalObservations += obs.length;
      }
      if (totalObservations > MAX_TOTAL_OBSERVATIONS) {
        return {
          success: false,
          error: `Too many total observations (max ${MAX_TOTAL_OBSERVATIONS})`,
        };
      }

      validateImportRows(importData);

      if (importData.version === ARCHIVE_LIFECYCLE_EXPORT_VERSION ? !Array.isArray(importData.archiveStates) : importData.archiveStates !== undefined) {
        return { success: false, error: "Archive state requires the archive lifecycle export format" };
      }
      if (hasNativeCaptureState(importData) && importData.version !== CODEX_LIFECYCLE_EXPORT_VERSION && importData.version !== ARCHIVE_LIFECYCLE_EXPORT_VERSION) {
        return { success: false, error: "Native Codex capture state requires the lifecycle export format" };
      }
      importData = { ...importData, sessions: importData.sessions.map(codexSessionForTransfer) };
      await state.initializeObservationRecovery();
      kv.assertRecoveryImportAllowed(importData, strategy === "replace");
      if (await hasDeletedCapture(kv, importData.observations)) throw Error("Import targets a deleted capture event");
      const exclusionsToImport = await prepareCodexExclusionImport(kv, importData);
      for (const name of ["graphNodes", "graphEdges", "accessLogs"] as const) {
        if (importData[name] !== undefined && !Array.isArray(importData[name])) throw Error(`${name} must be an array`);
      }
      if ((importData.accessLogs?.length ?? 0) > MAX_ACCESS_LOGS) throw Error(`Too many access logs (max ${MAX_ACCESS_LOGS})`);
      for (const node of importData.graphNodes ?? []) {
        if (!node || typeof node.id !== "string" || !node.id || typeof node.type !== "string" || typeof node.name !== "string") throw Error("Invalid imported graph node");
      }
      for (const edge of importData.graphEdges ?? []) {
        if (!edge || typeof edge.id !== "string" || !edge.id || typeof edge.type !== "string" ||
            typeof edge.sourceNodeId !== "string" || typeof edge.targetNodeId !== "string") throw Error("Invalid imported graph edge");
      }
      const incomingResults = importData.graphObservationResults === undefined ? {} : importData.graphObservationResults;
      if (!incomingResults || typeof incomingResults !== "object" || Array.isArray(incomingResults) ||
          Object.keys(incomingResults).length > MAX_SESSIONS) throw Error("Invalid graph completion transfer buckets");
      const incomingSessions = new Map(importData.sessions.map(session => [session.id, session]));
      if (incomingSessions.size !== importData.sessions.length) throw Error("Duplicate imported session identity");
      for (const [sessionId, rows] of Object.entries(incomingResults)) {
        const session = incomingSessions.get(sessionId);
        if (!session || session.semanticGraphCompletionVersion !== 1 || !Array.isArray(rows) || rows.length > MAX_OBS_PER_SESSION) {
          throw Error("Graph completion transfer requires its matching session");
        }
        const ids = new Set<string>();
        const observations = new Map((importData.observations[sessionId] ?? []).map(row => [row.id, row]));
        if (observations.size !== (importData.observations[sessionId]?.length ?? 0)) throw Error("Duplicate graph source observation identity");
        for (const row of rows) {
          validateGraphObservationResult(row, session);
          if (ids.has(row.id) || observations.get(row.id)?.sessionId !== sessionId) throw Error("Graph completion transfer requires a unique source observation");
          ids.add(row.id);
        }
      }
      const existingSessions = await listImportSessions(kv);
      const listedSessions = new Map(existingSessions.map(session => [session.id, session]));
      const touchedSessions = new Set([...incomingSessions.keys(), ...obsBuckets, ...importData.summaries.map(row => row.sessionId)]);
      const sourceObservationIds = new Set<string>();
      for (const [name] of ownedCollections) {
        for (const row of importData[name] ?? []) addImportSessionReferences(row, touchedSessions, sourceObservationIds);
      }
      for (const row of importData.codexCaptureExclusions ?? []) addImportSessionReferences(row, touchedSessions, sourceObservationIds);
      if (strategy === "replace") for (const id of listedSessions.keys()) touchedSessions.add(id);
      const requestedGraph = strategy === "replace" || Boolean(importData.graphNodes?.length || importData.graphEdges?.length);
      const graphBefore = requestedGraph ? {
        nodes: await collectAll<GraphNode>(kv, KV.graphNodes), edges: await collectAll<GraphEdge>(kv, KV.graphEdges),
      } : undefined;
      const archivePlan = await prepareArchiveImport(kv, importData, strategy);
      const changesGraph = (scope: string, incoming: { id: string }[] = [], previous: { id: string }[] = []) => {
        const retained = strategy === "skip" ? new Set(previous.map(row => row.id)) : undefined;
        return incoming.some(row => !retained?.has(row.id) && !archivePlan.protects(scope, row.id));
      };
      const graphChanged = strategy === "replace" || changesGraph(KV.graphNodes, importData.graphNodes, graphBefore?.nodes)
        || changesGraph(KV.graphEdges, importData.graphEdges, graphBefore?.edges);
      if (graphChanged) {
        for (const row of graphBefore!.nodes) addImportSessionReferences(row, touchedSessions, sourceObservationIds);
        for (const row of graphBefore!.edges) addImportSessionReferences(row, touchedSessions, sourceObservationIds);
        for (const session of existingSessions) if (session.semanticGraphCompletionVersion !== undefined) touchedSessions.add(session.id);
      }
      const replacementCollections: Array<{ scope: string; keys: string[] }> | undefined = strategy === "replace" ? [] : undefined;
      if (replacementCollections) {
        const scopes = [
          [KV.memories, "id"], [KV.summaries, "sessionId"], [KV.summaryRepairs, "sessionId"], [KV.actions, "id"], [KV.actionEdges, "id"],
          [KV.routines, "id"], [KV.signals, "id"], [KV.checkpoints, "id"], [KV.sentinels, "id"],
          [KV.sketches, "id"], [KV.crystals, "id"], [KV.facets, "id"], [KV.lessons, "id"],
          [KV.insights, "id"], [KV.graphNodes, "id"], [KV.graphEdges, "id"],
          [KV.semantic, "id"], [KV.procedural, "id"], [KV.profiles, "project"], [KV.accessLog, "memoryId"],
        ] as const;
        for (const [scope, key] of scopes) {
          if (scope === KV.profiles) {
            const profiles = await kv.list<ProjectProfile>(scope);
            replacementCollections.push({ scope, keys: profiles.map(row => profileCacheKey(row.project, row.agentId)) });
            continue;
          }
          const rows = scope === KV.graphNodes ? graphBefore!.nodes : scope === KV.graphEdges ? graphBefore!.edges :
            await kv.list<Record<string, string>>(scope);
          for (const row of rows) addImportSessionReferences(row, touchedSessions, sourceObservationIds);
          replacementCollections.push({ scope, keys: rows.map(row => row[key as keyof typeof row] as string) });
        }
      }
      const priorRows = new Map<string, Map<string, Record<string, unknown> | null>>();
      if (strategy === "merge") {
        for (const [name, scope] of ownedCollections) {
          const rows = new Map<string, Record<string, unknown> | null>();
          priorRows.set(scope, rows);
          await runChunked<{ id: string }>(importData[name] ?? [], async row => {
            const prior = await kv.get<Record<string, unknown>>(scope, row.id);
            rows.set(row.id, prior);
            if (!archivePlan.protects(scope, row.id)) addImportSessionReferences(prior, touchedSessions, sourceObservationIds);
          });
        }
      }
      const hold = await inspectImportSessions(kv, listedSessions, touchedSessions, sourceObservationIds, graphChanged);
      if (hold) return hold;
      for (const existing of existingSessions) {
        const incoming = incomingSessions.get(existing.id);
        if (incoming && (incoming.semanticGraphCompletionVersion !== undefined || existing.semanticGraphCompletionVersion !== undefined ||
            incoming.codexNativeCapture || existing.codexNativeCapture) &&
            (incoming.project !== existing.project || incoming.agentId !== existing.agentId || incoming.cwd !== existing.cwd)) {
          throw Error("Import cannot reassign an existing native or graph-tracked session");
        }
        if (incoming && existing.semanticGraphCompletionVersion === 1 && incoming.semanticGraphCompletionVersion !== 1) {
          throw Error("Import cannot downgrade observation-specific graph completion");
        }
        if (incoming && existing.codexNativeCapture && !incoming.codexNativeCapture) throw Error("Import cannot remove native capture identity");
      }
      const inventory = await validateImportOwners(kv, importData, existingSessions, strategy, priorRows);
      const existingResults: GraphObservationResult[] = [];
      if (graphChanged) {
        for (const session of existingSessions) {
          const context = await readGraphCompletionContext(kv, session);
          if (context) existingResults.push(...context.results.values());
        }
      }
      const retainedSessions = new Map(existingSessions.map(session => [session.id, session]));
      for (const id of Object.keys(incomingResults)) {
        const prior = retainedSessions.get(id);
        const effective = prior && (strategy === "skip" || archivePlan.protects(KV.sessions, id)) ? prior : incomingSessions.get(id);
        if (effective?.semanticGraphCompletionVersion !== 1) throw Error("Retained session does not support the imported graph completion");
      }
      let sourceTruncated = 0, sourceOmitted = 0;
      for (const [sessionId, incoming] of Object.entries(importData.observations)) {
        const existing = strategy === "replace" ? [] : inventory.existingObservations.get(sessionId) ?? await kv.list<CompressedObservation>(KV.observations(sessionId));
        const writable = incoming.filter(row => !archivePlan.protects(KV.observations(sessionId), row.id));
        const incomingIds = new Set(writable.map(row => row.id));
        if (strategy !== "skip" && existing.some(row => incomingIds.has(row.id) && hasObservationBodyBinding(row))) {
          return { success: false, error: "Import would overwrite a locally bound capture observation" };
        }
        const planned = budgetImportedObservationSources(writable.map(withoutObservationBodyBinding), existing, strategy);
        if (!planned.success) return planned;
        const plannedById = new Map(planned.observations.map(row => [row.id, row]));
        importData.observations[sessionId] = incoming.map(row => plannedById.get(row.id) ?? row);
        sourceTruncated += planned.sourceTruncated;
        sourceOmitted += planned.sourceOmitted;
      }

      archivePlan.validateOriginals();

      const replacement = replacementCollections ? {
        observations: inventory.replacementObservations,
        retained: await retainedCaptureKeys(kv, inventory.replacementObservations, importData.observations, existingSessions, importData.sessions),
        collections: replacementCollections,
      } : undefined;

      if (archivePlan.pending.length) await recordAudit(kv, "import", "mem::import", archivePlan.pending.map(row => row.id), {
        phase: "retain-archive-state", count: archivePlan.pending.length,
      });
      for (const state of archivePlan.pending) await kv.set(KV.archiveStates, state.id, state);
      if (exclusionsToImport.length) await recordAudit(kv, "import", "mem::import", exclusionsToImport.map(row => row.id), {
        phase: "retain-capture-exclusions", count: exclusionsToImport.length,
      });
      for (const exclusion of exclusionsToImport) await kv.set(KV.codexCaptureExclusions, exclusion.id, exclusion);
      if (existingResults.length) {
        await recordAudit(kv, "import", "mem::import", [], { phase: "invalidate-graph-completion", count: existingResults.length });
        await runChunked(existingResults, async row => { await kv.set(KV.graphObservationResults(row.sessionId), row.id, { ...row, importedGraphVerified: false }); });
        wakeGraph = true;
      }
      if (graphChanged) {
        for (const session of existingSessions) {
          if (session.semanticGraphCompletionVersion === 1) {
            await kv.update(KV.sessions, session.id, [{ type: "set", path: "semanticGraphStatus", value: "pending" }]);
            wakeGraph = true;
          }
        }
      }

      const stats = {
        sessions: 0,
        observations: 0,
        memories: 0,
        summaries: 0,
        skipped: 0,
        reconciledSessions: 0,
        sourceTruncated,
        sourceOmitted,
      };

      const committedSearchRows = new Map<string, string>();
      const searchRowChanged = (scope: string, id: string) => {
        committedSearchRows.set(id, scope);
        getSearchIndex().remove(id);
        vectorIndexRemove(id);
      };
      let writeFailed = false;
      try {
      if (replacement) {
        await runChunked(existingResults, row => kv.delete(KV.graphObservationResults(row.sessionId), row.id));
        await runChunked(existingSessions, async session => {
          await kv.delete(KV.sessions, session.id);
          await removeSessionFromProjectIndex(kv, session.project, session.id);
        });
        await runChunked(replacement.observations, async row => {
          if (row.captureKey && replacement.retained.has(row.captureKey)) return;
          await markCaptureEventDeleted(kv, { id: row.obsId, sessionId: row.sessionId, captureKey: row.captureKey });
          await kv.delete(KV.observations(row.sessionId), row.obsId);
          searchRowChanged(KV.observations(row.sessionId), row.obsId);
          await unindexObservationSession(kv, row.obsId);
        });
        for (const { scope, keys } of replacement.collections) {
          await runChunked(keys, async key => {
            await kv.delete(scope, key);
            if (scope === KV.memories) searchRowChanged(scope, key);
          });
        }
        resetLessonIndex();
      }
      const changedObservationSessions = new Set<string>();

      await runChunked(importData.sessions, async (session) => {
        if (archivePlan.protects(KV.sessions, session.id)) { stats.skipped++; return; }
        if (strategy === "skip") {
          const existing = await kv
            .get<Session>(KV.sessions, session.id);
          if (existing) {
            stats.skipped++;
            return;
          }
        }
        await kv.set(KV.sessions, session.id, session);
        await addSessionToProjectIndex(kv, session.project, session);
        stats.sessions++;
      });

      for (const [sessionId, obs] of Object.entries(importData.observations)) {
        await runChunked(obs, async (o) => {
          if (archivePlan.protects(KV.observations(sessionId), o.id)) { stats.skipped++; return; }
          if (strategy === "skip") {
            const existing = await kv
              .get<CompressedObservation>(KV.observations(sessionId), o.id);
            if (existing) {
              stats.skipped++;
              return;
            }
          }
          const imported = { ...o, origin: importOrigin(o.origin, o.timestamp) };
          await kv.set(KV.observations(sessionId), o.id, imported);
          searchRowChanged(KV.observations(sessionId), o.id);
          await indexObservationSession(kv, o.id, sessionId);
          changedObservationSessions.add(sessionId);
          stats.observations++;
        });
      }

      const countSessionIds = new Set([
        ...importData.sessions.map((session) => session.id),
        ...Object.keys(importData.observations),
      ]);
      await runChunked([...countSessionIds], async (sessionId) => {
        const session = await kv.get<Session>(KV.sessions, sessionId);
        if (!session) return;
        const observations = await kv.list<CompressedObservation>(KV.observations(sessionId));
        const updates: Array<{ type: "set"; path: string; value: unknown }> = [];
        if (session.observationCount !== observations.length) {
          updates.push({ type: "set", path: "observationCount", value: observations.length });
          stats.reconciledSessions++;
        }
        if (changedObservationSessions.has(sessionId) && session.codexNativeCapture && !archivePlan.protects(KV.sessions, sessionId)) {
          updates.push({ type: "set", path: "codexNativeCapture", value: codexSessionForTransfer(session).codexNativeCapture });
        }
        if (changedObservationSessions.has(sessionId) && isGraphExtractionEnabled()
          && !semanticGraphCursorsAtEnd(session, observations)) {
          updates.push({ type: "set", path: "semanticGraphStatus", value: "pending" });
          wakeGraph = true;
        }
        if (updates.length) await kv.update(KV.sessions, sessionId, updates);
      });

      await runChunked(importData.memories, async (memory) => {
        if (archivePlan.protects(KV.memories, memory.id)) { stats.skipped++; return; }
        if (strategy === "skip") {
          const existing = await kv
            .get<Memory>(KV.memories, memory.id);
          if (existing) {
            stats.skipped++;
            return;
          }
        }
        const imported = { ...memory, sessionIds: Array.isArray(memory.sessionIds) ? memory.sessionIds : [],
          origin: importOrigin(memory.origin, memory.createdAt) };
        await kv.set(KV.memories, memory.id, imported);
        stats.memories++;
        searchRowChanged(KV.memories, memory.id);
      });

      await runChunked(importData.summaries, async (summary) => {
        if (strategy === "skip") {
          const existing = await kv
            .get<SessionSummary>(KV.summaries, summary.sessionId);
          if (existing) {
            stats.skipped++;
            return;
          }
        }
        await kv.set(KV.summaries, summary.sessionId, summary);
        stats.summaries++;
      });

      if (importData.graphNodes) {
        await runChunked(importData.graphNodes, async (node) => {
          if (archivePlan.protects(KV.graphNodes, node.id)) { stats.skipped++; return; }
          if (strategy === "skip") {
            const existing = await kv.get(KV.graphNodes, node.id);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.graphNodes, node.id, node);
        });
      }
      if (importData.graphEdges) {
        await runChunked(importData.graphEdges, async (edge) => {
          if (archivePlan.protects(KV.graphEdges, edge.id)) { stats.skipped++; return; }
          if (strategy === "skip") {
            const existing = await kv.get(KV.graphEdges, edge.id);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.graphEdges, edge.id, edge);
        });
      }
      if (importData.semanticMemories) {
        await runChunked(importData.semanticMemories, async (sem) => {
          if (archivePlan.protects(KV.semantic, sem.id)) { stats.skipped++; return; }
          if (strategy === "skip") {
            const existing = await kv.get(KV.semantic, sem.id);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.semantic, sem.id, sem);
        });
      }
      if (importData.proceduralMemories) {
        await runChunked(importData.proceduralMemories, async (proc) => {
          if (archivePlan.protects(KV.procedural, proc.id)) { stats.skipped++; return; }
          if (strategy === "skip") {
            const existing = await kv.get(KV.procedural, proc.id);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.procedural, proc.id, proc);
        });
      }
      if (importData.profiles) {
        await runChunked(importData.profiles, async (profile) => {
          if (strategy === "skip") {
            const existing = await kv
              .get<ProjectProfile>(KV.profiles, profileCacheKey(profile.project, profile.agentId));
            if (existing) {
              stats.skipped++;
              return;
            }
          }
          await kv.set(KV.profiles, profileCacheKey(profile.project, profile.agentId), profile);
        });
      }

      if (importData.actions) {
        await runChunked(importData.actions, async (action) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.actions, action.id);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.actions, action.id, action);
        });
      }
      if (importData.actionEdges) {
        await runChunked(importData.actionEdges, async (edge) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.actionEdges, edge.id);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.actionEdges, edge.id, edge);
        });
      }
      if (importData.routines) {
        await runChunked(importData.routines, async (routine) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.routines, routine.id);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.routines, routine.id, routine);
        });
      }
      if (importData.signals) {
        await runChunked(importData.signals, async (signal) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.signals, signal.id);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.signals, signal.id, signal);
        });
      }
      if (importData.checkpoints) {
        await runChunked(importData.checkpoints, async (checkpoint) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.checkpoints, checkpoint.id);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.checkpoints, checkpoint.id, checkpoint);
        });
      }
      if (importData.sentinels) {
        await runChunked(importData.sentinels, async (sentinel) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.sentinels, sentinel.id);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.sentinels, sentinel.id, sentinel);
        });
      }
      if (importData.sketches) {
        await runChunked(importData.sketches, async (sketch) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.sketches, sketch.id);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.sketches, sketch.id, sketch);
        });
      }
      if (importData.crystals) {
        await runChunked(importData.crystals, async (crystal) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.crystals, crystal.id);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.crystals, crystal.id, crystal);
        });
      }
      if (importData.facets) {
        await runChunked(importData.facets, async (facet) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.facets, facet.id);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.facets, facet.id, facet);
        });
      }
      if (importData.lessons) {
        await runChunked(importData.lessons, async (lesson) => {
          if (archivePlan.protects(KV.lessons, lesson.id)) { stats.skipped++; return; }
          if (strategy === "skip") {
            const existing = await kv.get(KV.lessons, lesson.id);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.lessons, lesson.id, lesson);
        });
        resetLessonIndex();
      }
      if (importData.insights) {
        await runChunked(importData.insights, async (insight) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.insights, insight.id);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.insights, insight.id, insight);
        });
      }
      if (importData.accessLogs) {
        if (!Array.isArray(importData.accessLogs)) {
          return { success: false, error: "accessLogs must be an array" };
        }
        if (importData.accessLogs.length > MAX_ACCESS_LOGS) {
          return {
            success: false,
            error: `Too many access logs (max ${MAX_ACCESS_LOGS})`,
          };
        }
        const memoryIds = new Set<string>(
          importData.memories.map((m) => m.id),
        );
        await runChunked(importData.accessLogs, async (raw) => {
          const log = normalizeAccessLog(raw);
          if (!log.memoryId || !memoryIds.has(log.memoryId)) return;
          if (strategy === "skip") {
            const existing = await kv
              .get(KV.accessLog, log.memoryId);
            if (existing) {
              stats.skipped++;
              return;
            }
          }
          await kv.set(KV.accessLog, log.memoryId, log);
        });
      }

      if (graphChanged) {
        await kv.delete(KV.graphQueryManifest, "current");
        const mergeRows = <T extends { id: string }>(scope: string, previous: T[], incoming: T[] = []): T[] => {
          const rows = new Map((strategy === "replace" ? [] : previous).map(row => [row.id, row]));
          for (const row of incoming) if (!archivePlan.protects(scope, row.id) && (strategy !== "skip" || !rows.has(row.id))) rows.set(row.id, row);
          return [...rows.values()];
        };
        const { refreshImportedGraphIndexes } = await import("./graph.js");
        await refreshImportedGraphIndexes(kv,
          mergeRows(KV.graphNodes, graphBefore!.nodes, importData.graphNodes), mergeRows(KV.graphEdges, graphBefore!.edges, importData.graphEdges),
          graphBefore!.nodes, graphBefore!.edges);
      }

      for (const [sessionId, rows] of Object.entries(incomingResults)) {
        const session = await kv.get<Session>(KV.sessions, sessionId);
        if (!session || session.semanticGraphCompletionVersion !== 1) throw Error("Imported graph completion lost its session");
        const context = await readGraphCompletionContext(kv, session);
        const observations = new Map((await kv.list<CompressedObservation>(KV.observations(sessionId))).map(row => [row.id, row]));
        let wroteResult = false;
        for (const row of rows) {
          if (strategy === "skip" && context!.results.has(row.id)) {
            stats.skipped++;
            continue;
          }
          const observation = observations.get(row.id);
          const importedGraphVerified = strategy !== "skip" && !importData.collectionPagination && !importData.pagination && Array.isArray(importData.graphNodes) && Array.isArray(importData.graphEdges) &&
            row.importedGraphVerified !== false && row.graphEpoch === context!.epoch && row.project === session.project &&
            Boolean(observation && observation.sessionId === sessionId && row.inputDigest === graphObservationDigest(observation));
          await kv.set(KV.graphObservationResults(sessionId), row.id, { ...row, importedGraphVerified });
          wroteResult = true;
        }
        if (!wroteResult) continue;
        await kv.update(KV.sessions, sessionId, [{ type: "set", path: "semanticGraphStatus", value: "pending" }]);
        wakeGraph = true;
      }

      await finishArchiveImport(kv, importData, archivePlan.completed);
      logger.info("Import complete", { strategy, ...stats });
      await recordAudit(kv, "import", "mem::import", [], {
        strategy,
        stats,
      });
      return { success: true, strategy, ...stats };
      } catch (error) {
        writeFailed = true;
        throw error;
      } finally {
        try {
          await reconcileImportedSearch(kv, committedSearchRows);
        } catch (error) {
          if (!writeFailed) throw error;
          logger.warn("Search reconciliation also failed after an interrupted import", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      }));
      if (wakeGraph) {
        try { onObservationsImported?.(); }
        catch { logger.warn("Graph wake deferred after import was stored"); }
      }
      return result;
}

export function registerWindowsTransfer(
  sdk: IIIClient, kv: StateKV, onObservationsImported?: () => void, blockReplace = true,
): void {
  sdk.registerFunction("mem::export", async (input?: ExportOptions) => {
    const data = parseExportOptions(input, "json");
    if ("error" in data) return data;
    const budget = new ExportBudget();
    let refused: (OversizedPayload & { stoppedAt: string }) | undefined;
    try {
      const exported = await captureExportData(kv, data, (items, field) => {
        if (budget.fits(items, field)) return;
        refused = { ...oversizedPayloadError(budget.bytes, EXPORT_OVERSIZE_HINT), stoppedAt: field };
        logger.warn("Export exceeds transport frame limit", { bytesSoFar: budget.bytes, collection: field });
        throw refused;
      });
      const oversized = checkPayloadFrameSize(exported, EXPORT_OVERSIZE_HINT);
      if (oversized) logger.warn("Export exceeds transport frame limit", { bytes: oversized.bytes });
      return oversized ?? exported;
    } catch (error) {
      if (refused && error === refused) return refused;
      throw error;
    }
  });
  sdk.registerFunction("mem::import", (data: Parameters<typeof importExportData>[1]) => importExportData(kv, data, onObservationsImported, blockReplace));
}
