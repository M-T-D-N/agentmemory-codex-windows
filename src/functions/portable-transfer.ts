import { parseExportOptions, importRefusal, ExportBudget, type ExportOptions } from "./export-options.js";
import { getGraphGeneration, pinGraphState } from "../state/graph-generation.js";
import { persistGraphRecords, validateGraphRecords } from "../state/graph-ingestion.js";
import { MAX_IMPORT_OBS_PER_SESSION } from "../config.js";
import type { IIIClient } from "iii-sdk";
import { markCaptureEventDeleted, retainedCaptureKeys } from "../capture/event-record.js";
import type {
  Session,
  CompressedObservation,
  Memory,
  SessionSummary,
  ProjectProfile,
  ExportData,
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
} from "../types.js";
import { importOrigin } from "../types.js";
import { normalizeAccessLog } from "./access-tracker.js";
import { KV } from "../state/schema.js";
import { checkPayloadFrameSize, oversizedPayloadError } from "../state/frame-guard.js";
import { StateKV, collectAll } from "../state/kv.js";
import {
  addSessionToProjectIndex,
  removeSessionFromProjectIndex,
} from "../state/session-index.js";
import {
  indexObservationSession,
  unindexObservationSession,
} from "../state/obs-index.js";
import { withObservationRecovery, withObservationWrite } from "../state/observation-write.js";
import { profileCacheKey } from "./profile.js";
import { withKeyedLocks } from "../state/keyed-mutex.js";
import { hasLegacyNativeSessionState, LEGACY_NATIVE_SESSION_HOLD, LEGACY_NATIVE_SESSION_MESSAGE } from "./legacy-native-hold.js";
import { VERSION } from "../version.js";
import { recordAudit } from "./audit.js";
import { indexRecords, getSearchIndex, vectorIndexRemove, flushIndexSave, unindexMemory } from "./search.js";
import { resetLessonIndex } from "./lessons.js";
import { logger } from "../logger.js";
import { hasObservationBodyBinding, withoutObservationBodyBinding } from "./observation-source.js";
import { budgetImportedObservationSources } from "./observation-source-budget.js";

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
// chunk. Settle sibling writes before propagating a failure so mutation
// locks are not released while state writes are still pending.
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
  "narrow the range with ?maxSessions / ?offset, page the rest with ?collectionLimit / ?collectionOffset, or ask for a subset with ?collections=";

const EXPORT_COLLECTIONS: ReadonlyArray<readonly [keyof ExportData, string]> = [
  ["graphNodes", KV.graphNodes],
  ["graphEdges", KV.graphEdges],
  ["semanticMemories", KV.semantic],
  ["proceduralMemories", KV.procedural],
  ["actions", KV.actions],
  ["actionEdges", KV.actionEdges],
  ["sentinels", KV.sentinels],
  ["sketches", KV.sketches],
  ["crystals", KV.crystals],
  ["facets", KV.facets],
  ["lessons", KV.lessons],
  ["insights", KV.insights],
  ["routines", KV.routines],
  ["signals", KV.signals],
  ["checkpoints", KV.checkpoints],
  ["accessLogs", KV.accessLog],
];

const legacyHold = { success: false as const, code: LEGACY_NATIVE_SESSION_HOLD,
  error: "Local lifecycle history is present or could not be verified. Use the Windows lifecycle transfer." };

function nativeSession(row: Session | null): boolean {
  return hasLegacyNativeSessionState(row) || row?.semanticGraphCompletionVersion !== undefined || row?.semanticGraphStatus !== undefined;
}

function nativeObservation(row: CompressedObservation): boolean {
  return !row || typeof row !== "object" || row.codexSource !== undefined || row.emptyDeletion !== undefined;
}

async function canTransferPortable(kv: StateKV, checkedObservations: Set<string>, knownSessions: Set<string>): Promise<boolean> {
  const groups = await kv.listGroups();
  if (await getGraphGeneration(kv) === null && (await kv.get<{ resetAt?: string }>(KV.graphSnapshot, "current"))?.resetAt) return false;
  for (const scope of groups) {
    if (scope === KV.archiveStates || scope === KV.codexCaptureExclusions || scope === KV.graphWritePlan ||
        scope.startsWith(KV.graphObservationResults(""))) {
      if ((await kv.listKeys(scope)).length) return false;
    } else if (scope.startsWith(KV.captureEvents(""))) {
      if ((await kv.list<{ state?: string }>(scope)).some(row => row.state === "deleted")) return false;
    } else if (scope.startsWith(KV.observations("")) && !checkedObservations.has(scope)) {
      const rows = await kv.list<CompressedObservation>(scope, { includeDeleted: true });
      if (rows.some(nativeObservation) || (rows.length && !knownSessions.has(scope.slice(KV.observations("").length)))) return false;
    }
  }
  return true;
}

export function registerPortableTransfer(sdk: IIIClient, state: StateKV, { blockReplace = false } = {}): void {
  sdk.registerFunction("mem::export", async (input?: ExportOptions) => {
      const data = parseExportOptions(input, "json");
      if ("error" in data) return data;
      return withObservationWrite(async () => {
      const kv = await pinGraphState(state);
      const maxSessions = data.maxSessions === undefined ? undefined : Math.min(1000, data.maxSessions);
      const offset = data.offset ?? 0;
      const collectionLimit = data.collectionLimit;
      const collectionOffset = data.collectionOffset ?? 0;
      const selection = data.collections === undefined ? undefined : new Set(Array.isArray(data.collections) ? data.collections : data.collections.split(",").map(name => name.trim()));
      const isSelected = (name: string): boolean =>
        selection === undefined || selection.has(name);

      const collectionTotals: Record<string, number> = {};
      const sliceCollection = <T>(name: string, rows: T[]): T[] => {
        collectionTotals[name] = rows.length;
        if (!isSelected(name)) return [];
        return rows.slice(collectionOffset, collectionLimit === undefined ? undefined : collectionOffset + collectionLimit);
      };

      const budget = new ExportBudget();
      const refuse = (collection: string) => {
        logger.warn("Export exceeds transport message limit", {
          bytesSoFar: budget.bytes,
          collection,
        });
        return {
          ...oversizedPayloadError(budget.bytes, EXPORT_OVERSIZE_HINT),
          stoppedAt: collection,
        };
      };
      const checkedObservations = new Set<string>();
      const allSessions = await kv.list<Session>(KV.sessions);
      if (allSessions.some(nativeSession)) return legacyHold;
      const sessionWindow = allSessions.slice(offset, maxSessions === undefined ? undefined : offset + maxSessions);
      const paginatedSessions = isSelected("sessions") ? sessionWindow : [];
      if (!budget.fits(paginatedSessions)) return refuse("sessions");

      const memories = sliceCollection("memories", await collectAll<Memory>(kv, KV.memories));
      if (!budget.fits(memories)) return refuse("memories");

      const summaries = sliceCollection(
        "summaries",
        await kv.list<SessionSummary>(KV.summaries),
      );
      if (!budget.fits(summaries)) return refuse("summaries");

      const observations: Record<string, CompressedObservation[]> = {};
      for (const session of paginatedSessions) {
        const scope = KV.observations(session.id);
        const raw = await kv.list<CompressedObservation>(scope, { includeDeleted: true });
        if (raw.some(nativeObservation)) return legacyHold;
        checkedObservations.add(scope);
        const obs = raw.map(withoutObservationBodyBinding);
        if (obs.length === 0) continue;
        if (!budget.fits(obs, session.id)) return refuse("observations");
        observations[session.id] = obs;
      }

      const projects = new Set(paginatedSessions.map(session => session.project));
      const profiles = projects.size ? (await kv.list<ProjectProfile>(KV.profiles)).filter(profile => projects.has(profile.project)) : [];
      if (!budget.fits(profiles)) return refuse("profiles");

      const partial = collectionLimit !== undefined || selection !== undefined || collectionOffset > 0;
      const exportedMemoryIds = new Set(memories.map((m) => m.id));
      const accessLogsFor = (rows: AccessLogExport[]): AccessLogExport[] => {
        collectionTotals["accessLogs"] = rows.length;
        if (!isSelected("accessLogs")) return [];
        return rows.filter((row) => exportedMemoryIds.has(row.memoryId));
      };
      const collections: Partial<ExportData> = {};
      for (const [field, scope] of EXPORT_COLLECTIONS) {
        const rows = await collectAll<unknown>(kv, scope);
        const items =
          field === "accessLogs" && partial
            ? accessLogsFor(rows as AccessLogExport[])
            : sliceCollection(field, rows);
        if (items.length === 0) continue;
        if (!budget.fits(items, field)) return refuse(field);
        (collections as Record<string, unknown>)[field] = items;
      }

      const exportData: ExportData = {
        version: VERSION,
        exportedAt: new Date().toISOString(),
        sessions: paginatedSessions,
        observations,
        memories,
        summaries,
        profiles: profiles.length > 0 ? profiles : undefined,
        ...collections,
      };

      if (maxSessions !== undefined || offset > 0) {
        exportData.pagination = {
          offset,
          limit: maxSessions ?? allSessions.length,
          total: allSessions.length,
          hasMore: maxSessions !== undefined && offset + maxSessions < allSessions.length,
        };
      }

      if (partial) {
        exportData.collectionPagination = {
          offset: collectionOffset,
          ...(collectionLimit !== undefined ? { limit: collectionLimit } : {}),
          ...(selection !== undefined ? { collections: [...selection] } : {}),
          totals: collectionTotals,
          hasMore:
            collectionLimit !== undefined &&
            Object.entries(collectionTotals).some(
              ([name, total]) =>
                name !== "accessLogs" &&
                isSelected(name) &&
                collectionOffset + collectionLimit < total,
            ),
        };
      }

      const oversized = checkPayloadFrameSize(exportData, EXPORT_OVERSIZE_HINT);
      if (oversized) {
        logger.warn("Export exceeds transport message limit", {
          bytes: oversized.bytes,
        });
        return oversized;
      }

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
        collections: selection && [...selection],
      });

      try {
        if (!(await canTransferPortable(kv, checkedObservations, new Set(allSessions.map(row => row.id))))) return legacyHold;
      } catch {
        return legacyHold;
      }
      return exportData;
      });
    },
  );

  sdk.registerFunction("mem::import", 
    async (data: {
      exportData: ExportData;
      strategy?: "merge" | "replace" | "skip";
    }) => {
      if (
        !data?.exportData ||
        typeof data.exportData !== "object" ||
        typeof (data.exportData as { version?: unknown }).version !== "string"
      ) {
        return { success: false, error: "exportData with string version is required" };
      }
      const refusal = importRefusal(data.strategy, data.exportData, blockReplace);
      if (refusal) return refusal;
      const strategy = data.strategy === undefined ? "merge" : data.strategy;
      const execute = async () => {
      const kv = await pinGraphState(state);
      const importData = data.exportData;

      const supportedVersions = new Set(["0.3.0", "0.4.0", "0.5.0", "0.6.0", "0.6.1", "0.7.0", "0.7.2", "0.7.3", "0.7.4", "0.7.5", "0.7.6", "0.7.7", "0.7.9", "0.8.0", "0.8.1", "0.8.2", "0.8.3", "0.8.4", "0.8.5", "0.8.6", "0.8.7", "0.8.8", "0.8.9", "0.8.10", "0.8.11", "0.8.12", "0.8.13", "0.9.0", "0.9.1", "0.9.2", "0.9.3", "0.9.4", "0.9.5", "0.9.6", "0.9.7", "0.9.8", "0.9.9", "0.9.10", "0.9.11", "0.9.12", "0.9.13", "0.9.14", "0.9.15", "0.9.16", "0.9.17", "0.9.18", "0.9.19", "0.9.20", "0.9.21", "0.9.22", "0.9.23", "0.9.24", "0.9.25", "0.9.26", "0.9.27", "0.9.28", "0.9.29", "0.9.30", "0.9.31", "0.9.32", "0.9.33", "0.9.34"]);
      if (!supportedVersions.has(importData.version)) {
        return {
          success: false,
          error: `Unsupported export version: ${importData.version}`,
        };
      }
      const MAX_SESSIONS = 10_000;
      const MAX_MEMORIES = 50_000;
      const MAX_SUMMARIES = 10_000;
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
      for (const [sessionId, obs] of Object.entries(importData.observations)) {
        if (!Array.isArray(obs)) {
          return { success: false, error: "observation values must be arrays" };
        }
        if (obs.length > MAX_IMPORT_OBS_PER_SESSION) {
          return {
            success: false,
            error:
              `Too many observations in session ${sessionId}: ${obs.length} ` +
              `(max ${MAX_IMPORT_OBS_PER_SESSION}). MAX_OBS_PER_SESSION may be ` +
              `configured above this import ceiling; lower it to at most ` +
              `${MAX_IMPORT_OBS_PER_SESSION} or split the session before exporting.`,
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
      try {
        validateGraphRecords(importData.graphNodes ?? [], importData.graphEdges ?? []);
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
      const badRow = (rows: readonly unknown[], key: string) =>
        rows.findIndex((row) => {
          const id = row && typeof row === "object" ? (row as Record<string, unknown>)[key] : undefined;
          return typeof id !== "string" || id.length === 0;
        });
      const observationIds = new Set<string>();
      for (const [sessionId, obs] of Object.entries(importData.observations)) {
        const index = badRow(obs, "id");
        if (index >= 0) {
          return { success: false, error: `observations.${sessionId}[${index}] must be an object with a string id` };
        }
        for (const row of obs) {
          if (row.sessionId !== sessionId || observationIds.has(row.id)) return { success: false, error: "Observation identity or session bucket mismatch" };
          observationIds.add(row.id);
        }
      }
      const rowKeys: Record<string, string> = { summaries: "sessionId", profiles: "project", accessLogs: "memoryId" };
      for (const section of ["sessions", "memories", "summaries", "profiles", ...EXPORT_COLLECTIONS.map(([field]) => field)] as const) {
        const rows = importData[section];
        if (rows !== undefined && !Array.isArray(rows)) {
          return { success: false, error: `${section} must be an array` };
        }
        const key = rowKeys[section] ?? "id";
        const index = badRow(rows ?? [], key);
        if (index >= 0) {
          return { success: false, error: `${section}[${index}] must be an object with a string ${key}` };
        }
      }
      if ((importData.accessLogs?.length ?? 0) > MAX_ACCESS_LOGS) {
        return {
          success: false,
          error: `Too many access logs (max ${MAX_ACCESS_LOGS})`,
        };
      }

      const memoryIds = new Set<string>();
      for (const memory of importData.memories) {
        if (memoryIds.has(memory.id)) return { success: false, error: `Duplicate memory id in import: ${memory.id.slice(0, 128)}` };
        memoryIds.add(memory.id);
      }

      const stats = {
        sessions: 0,
        observations: 0,
        memories: 0,
        summaries: 0,
        skipped: 0,
        sourceTruncated: 0,
        sourceOmitted: 0,
      };

      if (importData.sessions.some(nativeSession) || importData.codexCaptureExclusions !== undefined ||
          importData.archiveStates !== undefined || importData.graphObservationResults !== undefined ||
          Object.values(importData.observations).some(rows => rows.some(nativeObservation))) {
        return { success: false, code: LEGACY_NATIVE_SESSION_HOLD, error: LEGACY_NATIVE_SESSION_MESSAGE };
      }
      const allSessions = await kv.list<Session>(KV.sessions);
      try {
        if (allSessions.some(nativeSession) || !(await canTransferPortable(kv, new Set(), new Set(allSessions.map(row => row.id))))) return legacyHold;
      } catch {
        return legacyHold;
      }
      const replaceSessions = strategy === "replace" ? allSessions : [];
      const sessionKeys = [...obsBuckets, ...importData.sessions.map((session) => session.id),
        ...importData.summaries.map((summary) => summary.sessionId), ...replaceSessions.map((session) => session.id)]
        .map((id) => `obs:${id}`);
      const indexObs: CompressedObservation[] = [];
      const indexMems: Memory[] = [];
      const preflightError = await withKeyedLocks(sessionKeys, async () => {
        // The candidate is not a writer for the legacy native session namespace.
        // Preflight all directly touched sessions before the first mutation.
        const affected = new Set([
          ...obsBuckets,
          ...importData.sessions.map((session) => session.id),
          ...importData.summaries.map((summary) => summary.sessionId),
          ...replaceSessions.map((session) => session.id),
        ]);
        for (const id of affected) {
          if (nativeSession(await kv.get<Session>(KV.sessions, id))) {
            return {
              success: false,
              code: LEGACY_NATIVE_SESSION_HOLD,
              error: LEGACY_NATIVE_SESSION_MESSAGE,
            };
          }
        }
        const skipObservations = new Map<string, Set<string>>();
        const plannedObservations = new Map<string, CompressedObservation[]>();
        for (const [sessionId, observations] of Object.entries(importData.observations)) {
          const scope = KV.observations(sessionId);
          const existing = strategy === "replace" ? [] : await kv.list<CompressedObservation>(scope, { includeDeleted: true });
          if (strategy === "skip") {
            const present = new Set<string>();
            await runChunked(observations, async row => {
              if (await kv.get(scope, row.id, { includeDeleted: true })) present.add(row.id);
            });
            skipObservations.set(sessionId, present);
          }
          if (strategy === "merge") {
            const incomingIds = new Set(observations.map(row => row.id));
            if (existing.some(row => incomingIds.has(row.id) && hasObservationBodyBinding(row))) {
              return { success: false, error: "Import would replace a locally bound observation" };
            }
          }
          const planned = budgetImportedObservationSources(observations.map((row) => ({
            ...withoutObservationBodyBinding(row), origin: importOrigin(row.origin, row.timestamp),
          })), existing, strategy);
          if (!planned.success) return planned;
          plannedObservations.set(sessionId, planned.observations);
          stats.sourceTruncated += planned.sourceTruncated;
          stats.sourceOmitted += planned.sourceOmitted;
        }

        if (strategy === "replace") {
          const existing = replaceSessions;
          const obsBySession: Array<{ session: Session; obs: CompressedObservation[] }> = [];
          for (let i = 0; i < existing.length; i += IMPORT_CHUNK_SIZE) {
            const chunk = existing.slice(i, i + IMPORT_CHUNK_SIZE);
            obsBySession.push(...(await Promise.all(chunk.map(async (session) => ({
              session,
              obs: await collectAll<CompressedObservation>(kv, KV.observations(session.id)),
            })))));
          }
          if (obsBySession.some(({ obs }) => obs.some(hasObservationBodyBinding))) {
            return { success: false, error: "Replace import would remove locally bound observations" };
          }
          const memories = await collectAll<Memory>(kv, KV.memories);
          const summaries = await kv.list<SessionSummary>(KV.summaries);
          const actions = await kv.list<Action>(KV.actions);
          const actionEdges = await kv.list<ActionEdge>(KV.actionEdges);
          const routines = await kv.list<Routine>(KV.routines);
          const signals = await kv.list<Signal>(KV.signals);
          const checkpoints = await kv.list<Checkpoint>(KV.checkpoints);
          const sentinels = await kv.list<Sentinel>(KV.sentinels);
          const sketches = await kv.list<Sketch>(KV.sketches);
          const crystals = await kv.list<Crystal>(KV.crystals);
          const facets = await kv.list<Facet>(KV.facets);
          const lessons = await kv.list<Lesson>(KV.lessons);
          const insights = await collectAll<Insight>(kv, KV.insights);
          const semanticRows = await collectAll<{ id: string }>(kv, KV.semantic);
          const proceduralRows = await collectAll<{ id: string }>(kv, KV.procedural);
          const profiles = await kv.list<ProjectProfile>(KV.profiles);
          const accessLogs = await kv.list<AccessLogExport>(KV.accessLog);
          // Collect observation deletes across all sessions, then run them in
          // one bounded pass: a runChunked nested inside a runChunked callback
          // multiplies in-flight deletes to chunk-size squared.
          const obsDeletes: Array<{ sessionId: string; obsId: string; captureKey?: string }> = [];
          for (const { session, obs } of obsBySession) {
            for (const o of obs) obsDeletes.push({ sessionId: session.id, obsId: o.id, captureKey: o.captureKey });
          }
          const retained = await retainedCaptureKeys(kv, obsDeletes, importData.observations, existing, importData.sessions);
          await runChunked(obsBySession, async ({ session }) => {
            await kv.delete(KV.sessions, session.id);
            await kv.delete(KV.summaryRepairs, session.id);
            await removeSessionFromProjectIndex(
              kv,
              session.project,
              session.id,
            ).catch(() => {});
          });
          await runChunked(obsDeletes, async (d) => {
            if (d.captureKey && retained.has(d.captureKey)) return;
            await markCaptureEventDeleted(kv, { id: d.obsId, sessionId: d.sessionId, captureKey: d.captureKey });
            await kv.delete(KV.observations(d.sessionId), d.obsId);
            await unindexObservationSession(kv, d.obsId);
            getSearchIndex().remove(d.obsId);
            vectorIndexRemove(d.obsId);
          });
          await runChunked(memories, async (memory) => {
            await kv.delete(KV.memories, memory.id);
            unindexMemory(memory.id);
          });
          await flushIndexSave({ reportFailure: true });
          await runChunked(summaries, (s) => kv.delete(KV.summaries, s.sessionId));
          await runChunked(actions, (a) =>
            kv.delete(KV.actions, a.id),
          );
          await runChunked(actionEdges, (e) =>
            kv.delete(KV.actionEdges, e.id),
          );
          await runChunked(routines, (r) =>
            kv.delete(KV.routines, r.id),
          );
          await runChunked(signals, (s) =>
            kv.delete(KV.signals, s.id),
          );
          await runChunked(checkpoints, (c) =>
            kv.delete(KV.checkpoints, c.id),
          );
          await runChunked(sentinels, (s) =>
            kv.delete(KV.sentinels, s.id),
          );
          await runChunked(sketches, (s) =>
            kv.delete(KV.sketches, s.id),
          );
          await runChunked(crystals, (c) =>
            kv.delete(KV.crystals, c.id),
          );
          await runChunked(facets, (f) =>
            kv.delete(KV.facets, f.id),
          );
          await runChunked(lessons, (l) =>
            kv.delete(KV.lessons, l.id),
          );
          resetLessonIndex();
          await runChunked(insights, (i) =>
            kv.delete(KV.insights, i.id),
          );
          await runChunked(semanticRows, (s) =>
            kv.delete(KV.semantic, s.id),
          );
          await runChunked(proceduralRows, (p) =>
            kv.delete(KV.procedural, p.id),
          );
          await runChunked(profiles, (profile) =>
            kv.delete(KV.profiles, profileCacheKey(profile.project, profile.agentId)),
          );
          await runChunked(accessLogs, (a) =>
            kv.delete(KV.accessLog, a.memoryId),
          );
        }

        await runChunked(importData.sessions, async (session) => {
          if (strategy === "skip") {
            const existing = await kv.get<Session>(KV.sessions, session.id);
            if (existing) {
              stats.skipped++;
              return;
            }
          }
          await kv.set(KV.sessions, session.id, session);
          stats.sessions++;
          await addSessionToProjectIndex(kv, session.project, {
            id: session.id,
            startedAt: session.startedAt,
            ...(session.agentId ? { agentId: session.agentId } : {}),
          }).catch(() => {});
        });

        for (const [sessionId, obs] of plannedObservations) {
          await runChunked(obs, async (o) => {
            if (skipObservations.get(sessionId)?.has(o.id)) { stats.skipped++; return; }
            await kv.set(KV.observations(sessionId), o.id, o);
            await indexObservationSession(kv, o.id, sessionId).catch(() => {});
            stats.observations++;
            indexObs.push(o);
          });
        }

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

        return null;
      });
      if (preflightError) return preflightError;

      await runChunked(importData.memories, async (memory) => {
        if (strategy === "skip") {
          const existing = await kv
            .get<Memory>(KV.memories, memory.id);
          if (existing) {
            stats.skipped++;
            return;
          }
        }
        // Older exports + hand-edited dumps can omit this field.
        if (!Array.isArray(memory.sessionIds)) {
          memory.sessionIds = [];
        }
        memory.origin = importOrigin(memory.origin, memory.createdAt);
        await kv.set(KV.memories, memory.id, memory);
        stats.memories++;
        if (memory.isLatest === false) unindexMemory(memory.id);
        else indexMems.push(memory);
      });

      if (strategy === "replace" || importData.graphNodes || importData.graphEdges) {
        const graph = await persistGraphRecords(kv, importData.graphNodes ?? [], importData.graphEdges ?? [], {
          mode: strategy === "skip" ? "skip" : "merge",
          replace: strategy === "replace",
        });
        stats.skipped += graph.nodesSkipped + graph.edgesSkipped;
      }
      if (importData.semanticMemories) {
        await runChunked(importData.semanticMemories, async (sem) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.semantic, sem.id);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.semantic, sem.id, sem);
        });
      }
      if (importData.proceduralMemories) {
        await runChunked(importData.proceduralMemories, async (proc) => {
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

      // Imported rows are now in KV but invisible to search: the boot
      // rebuild gate only fires when BM25 is empty, so on any existing
      // install (non-empty persisted index) imported observations and
      // memories never surface via mem::search / smart-search until a
      // manual rebuild. Add them to BM25 (synchronous) and enqueue the
      // vector embeddings in batches (one embedBatch call per chunk)
      // rather than one giant Promise.all over 500k docs. Indexing
      // failures are logged, not fatal ??the KV writes already committed
      // and the restart rebuild is the backstop.
      try {
        await indexRecords(indexObs, indexMems);
      } catch (err) {
        logger.warn("Import indexing failed; restart rebuild will recover", {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      logger.info("Import complete", { strategy, ...stats });
      await recordAudit(kv, "import", "mem::import", [], {
        strategy,
        stats,
      });
      return { success: true, strategy, ...stats };
      };
      return strategy === "replace" ? withObservationRecovery(execute) : withObservationWrite(execute);
    },
  );
}
