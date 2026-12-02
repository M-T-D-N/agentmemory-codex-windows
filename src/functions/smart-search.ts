import type { IIIClient } from "iii-sdk";
import type { CompactLessonResult, CompactSearchResult, CompressedObservation, HybridSearchResult, Lesson, Session } from "../types.js";
import { isSearchLayer, type SearchLayer } from "../state/search-layer.js";
import type { AutomaticRetrievalPolicy, HybridSearchRequest } from "../state/hybrid-search.js";
import { KV } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";
import { indexObservationSession, readObservationSession } from "../state/obs-index.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { recordAccessBatch } from "./access-tracker.js";
import { getAgentId, isAgentScopeIsolated, getFollowupWindowSeconds } from "../config.js";
import { logger } from "../logger.js";
import { getCounters } from "../telemetry/setup.js";
import { publicObservation } from "./observation-source.js";
import { openArchiveRead } from "./archive-keyed-read.js";
import { isExcludedCodexAmbientSession, sanitizeCodexAmbientObservation } from "./observation-visibility.js";
import { createSearchCandidateSelection, type ResolvedSearchCandidate, type SearchCandidateSelection } from "./search-candidates.js";
import { getSearchIndex, isMemoryIndexReady } from "./search.js";

export interface RecentSearch {
  sessionId: string;
  query: string;
  resultIds: string[];
  at: number;
}

// Module-scope counter mirror so `mem::diagnostic::followup-stats` can
// read the rate back without going through the OTEL collector. The
// OTEL counter is still the canonical export; this is an in-process
// convenience for `agentmemory status` + tests.
const followupStats = {
  followupWithinWindow: 0,
  agentInitiatedSearches: 0,
};

// Tracks the in-flight detection promises so tests (and shutdown
// flushes) can wait for all queued lock bodies to drain. The Set adds
// when a detection is queued and removes when it settles; size === 0
// means no pending detections.
const pendingFollowups = new Set<Promise<void>>();

export function getFollowupStats(): {
  followupWithinWindow: number;
  agentInitiatedSearches: number;
  rate: number;
} {
  const total = followupStats.agentInitiatedSearches;
  return {
    ...followupStats,
    rate: total > 0 ? followupStats.followupWithinWindow / total : 0,
  };
}

export async function flushPendingFollowups(): Promise<void> {
  // Snapshot the current pending set; new detections queued after the
  // snapshot run in a fresh batch.
  await Promise.all(Array.from(pendingFollowups));
}

export function resetFollowupStatsForTests(): void {
  followupStats.followupWithinWindow = 0;
  followupStats.agentInitiatedSearches = 0;
}

// Compact mode trims each lesson's content for at-a-glance display. The
// full content is fetched via memory_lesson_recall when the caller needs it.
const LESSON_CONTENT_PREVIEW_CHARS = 240;
const SCOPED_RETRY_CANDIDATES = 1000;

export function registerSmartSearchFunction(
  sdk: IIIClient,
  kv: StateKV,
  searchFn: (
    query: string, limit: number, selection?: SearchCandidateSelection, policy?: AutomaticRetrievalPolicy,
    targetLayer?: SearchLayer, request?: HybridSearchRequest,
  ) => Promise<HybridSearchResult[]>,
  getIndexedSessionId?: (observationId: string) => string | undefined,
): void {
  sdk.registerFunction("mem::smart-search",
    async (data: {
      query?: string;
      expandIds?: Array<string | { obsId: string; sessionId: string }>;
      exactExpansion?: boolean;
      limit?: number;
      project?: string;
      includeLessons?: boolean;
      targetLayer?: SearchLayer;
      // optional per-call agent filter for runtimes routing many
      // roles through one server. "*" opts out of the env-default
      // scope and returns hits from every agent.
      agentId?: string;
      callerAgentId?: string;
      // #771: session anchor for the followup-rate diagnostic. The
      // API trigger fills this from req.body / headers; direct
      // sdk.trigger callers can pass it explicitly.
      sessionId?: string;
      // #771: marks viewer-originated searches so the diagnostic
      // ignores them — only agent-initiated re-queries should count.
      source?: string;
      trackAccess?: boolean;
      retrievalPolicy?: "automatic";
    }) => {
      if (data.project !== undefined && typeof data.project !== "string") throw Error("project must be a string");
      if (data.agentId !== undefined && typeof data.agentId !== "string") throw Error("agentId must be a string");
      if (data.targetLayer !== undefined && !isSearchLayer(data.targetLayer)) {
        throw Error("mem::smart-search: targetLayer must be one of 'all', 'memory', or 'observation'");
      }
      if (data.retrievalPolicy !== undefined && data.retrievalPolicy !== "automatic") {
        throw Error("mem::smart-search: retrievalPolicy must be automatic");
      }
      const targetLayer = data.targetLayer ?? "all";
      const project = data.project?.trim();
      const projectFilter = project && project !== "*" ? project : undefined;
      const retrieval = data.retrievalPolicy === "automatic"
        ? { keyword: getSearchIndex().size && isMemoryIndexReady() ? "available" : "index-not-ready",
            vector: "not-requested", graph: "skipped-automatic" }
        : undefined;
      const policy = retrieval ? { maxVectorScan: 4096, channels: retrieval } : undefined;
      const isolated = isAgentScopeIsolated();
      const explicitAgentId =
        typeof data.agentId === "string" && data.agentId.trim().length > 0
          ? data.agentId.trim()
          : undefined;
      const wildcardAgent = explicitAgentId === "*";
      const envAgentId = isolated ? getAgentId() : undefined;
      const callerAgentId =
        !isolated && typeof data.callerAgentId === "string" && data.callerAgentId.trim().length > 0
          ? data.callerAgentId.trim().slice(0, 128)
          : undefined;
      const filterAgentId = wildcardAgent
        ? undefined
        : explicitAgentId ?? envAgentId ?? callerAgentId;
      if (
        isolated &&
        !wildcardAgent &&
        !explicitAgentId &&
        !envAgentId
      ) {
        throw new Error(
          "mem::smart-search: AGENTMEMORY_AGENT_SCOPE=isolated is set but " +
            "no agent id is available (env AGENT_ID unset and no explicit " +
            "agentId in the call). Refusing to read cross-agent rows. " +
            'Pass agentId: "*" to opt in to a wildcard read.',
        );
      }

      if (data.exactExpansion !== undefined && typeof data.exactExpansion !== "boolean") {
        throw Error("exactExpansion must be a boolean");
      }
      if (data.exactExpansion && (!projectFilter || !Array.isArray(data.expandIds) ||
          data.expandIds.some(item => !item || typeof item !== "object" ||
            typeof item.obsId !== "string" || !item.obsId.trim() || item.obsId.trim() === "*" ||
            typeof item.sessionId !== "string" || !item.sessionId.trim() || item.sessionId.trim() === "*"))) {
        throw Error("exactExpansion requires an exact project and observation/session pairs");
      }

      const selection = createSearchCandidateSelection(kv, { project: projectFilter, agentId: filterAgentId, targetLayer });
      if (data.expandIds !== undefined && !Array.isArray(data.expandIds)) throw Error("expandIds must be an array");
      if (data.expandIds?.length) {
        const raw = data.expandIds.slice(0, 100);
        const items: ExpansionItem[] = [];
        for (const entry of raw) {
          const rawId = typeof entry === "string" ? entry : entry?.obsId;
          const obsId = typeof rawId === "string" ? rawId.trim() : undefined;
          if (!obsId || obsId === "*") continue;
          const sessionId = entry && typeof entry === "object" && typeof entry.sessionId === "string" ? entry.sessionId.trim() : undefined;
          if (sessionId === "*") continue;
          items.push({ obsId, sessionId: sessionId || undefined });
        }
        const { expanded, attempted } = await expandObservations(kv, items, selection, {
          exact: data.exactExpansion === true,
          allowLegacy: !policy,
          targetLayer,
          project: projectFilter,
          agentId: filterAgentId,
          getIndexedSessionId,
        });
        const truncated = data.expandIds.length > raw.length || attempted < items.length;
        if (data.trackAccess !== false) void recordAccessBatch(kv, expanded.map(row => row.obsId));
        logger.info("Smart search expanded", {
          requested: data.expandIds.length, attempted, returned: expanded.length, truncated,
        });
        return { mode: "expanded", results: expanded, truncated };
      }

      if (!data.query || typeof data.query !== "string" || !data.query.trim()) {
        return { mode: "compact", results: [], error: "query is required" };
      }
      const query = data.query.trim();
      const limit = Math.max(1, Math.min(data.limit ?? 20, 100));
      const includeLessons = !filterAgentId && !policy && targetLayer === "all" && data.includeLessons !== false;
      const request: HybridSearchRequest = {};
      const rank = async (depth: number): Promise<CompactSearchResult[]> => {
        request.candidateCount = undefined;
        const results = await searchFn(query, depth, selection, policy, targetLayer, request);
        return compactRankedResults(results, limit, selection);
      };
      let [compact, lessons] = await Promise.all([
        rank(limit),
        includeLessons ? recallLessons(sdk, query, Math.min(limit, 10), projectFilter) : Promise.resolve([]),
      ]);
      const scoped = Boolean(projectFilter || filterAgentId || targetLayer !== "all");
      const rankerMayHaveMore = request.candidateCount === undefined
        ? getSearchIndex().size > Math.max(Math.min(limit * 10, 300), 100)
        : request.candidateCount >= limit;
      if (!policy && scoped && compact.length < limit && rankerMayHaveMore) {
        try {
          const deeper = await rank(SCOPED_RETRY_CANDIDATES);
          const seen = new Set(deeper.map(result => result.obsId));
          compact = [...deeper, ...compact.filter(result => !seen.has(result.obsId))].slice(0, limit);
        } catch (error) {
          logger.warn("Smart search deeper scoped ranking failed; keeping first-pass results", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      if (data.trackAccess !== false) {
        void recordAccessBatch(
          kv,
          compact.map((r) => r.obsId),
        );
      }

      // #771: followup-rate diagnostic. Only fires for agent-initiated
      // searches that carry a sessionId — viewer-originated searches
      // (source === "viewer") and direct-sdk callers without a session
      // anchor are skipped. The result-set comparison uses obsIds: a
      // disjoint set under the window suggests the previous call's
      // results were not used, which is our directional proxy for
      // reader-failure-with-evidence.
      if (
        data.sessionId &&
        typeof data.sessionId === "string" &&
        data.source !== "viewer" &&
        compact.length > 0 && !policy
      ) {
        // Skip detection when retrieval returned nothing: an empty
        // result set is a retrieval failure, not a reader-failure
        // signal. Counting it as "disjoint from prior" would inflate
        // the rate every time search returns no hits.
        followupStats.agentInitiatedSearches++;
        // Off the critical response path. The withKeyedLock(sessionId)
        // call serializes detection per session, so two rapid
        // back-to-back searches from the same agent still see ordered
        // prior-row writes — the second call's lock body queues
        // behind the first's. Other sessions run in parallel.
        const sessionIdForFollowup = data.sessionId;
        const queryForFollowup = query;
        const compactForFollowup = compact;
        const detection = withKeyedLock(
          `recent-searches:${sessionIdForFollowup}`,
          () =>
            detectFollowup(
              kv,
              sessionIdForFollowup,
              queryForFollowup,
              compactForFollowup,
            ),
        )
          .catch((err) => {
            logger.warn("Smart search followup detection failed", {
              sessionId: sessionIdForFollowup,
              error: err instanceof Error ? err.message : String(err),
            });
          })
          .finally(() => {
            pendingFollowups.delete(detection);
          });
        pendingFollowups.add(detection);
      }

      logger.info("Smart search compact", {
        query,
        results: compact.length,
        lessons: lessons.length,
      });
      const response: {
        mode: "compact";
        results: CompactSearchResult[];
        lessons?: CompactLessonResult[];
        retrieval?: Record<string, string>;
      } = { mode: "compact", results: compact };
      if (includeLessons) response.lessons = lessons;
      if (retrieval) response.retrieval = retrieval;
      return response;
    },
  );
}

async function recallLessons(
  sdk: IIIClient,
  query: string,
  limit: number,
  project?: string,
): Promise<CompactLessonResult[]> {
  try {
    const result = (await sdk.trigger({
      function_id: "mem::lesson-recall",
      payload: { query, limit, project },
    })) as { success?: boolean; lessons?: Array<Lesson & { score?: number }> };
    if (!result?.success || !Array.isArray(result.lessons)) return [];
    return result.lessons.map((l) => ({
      lessonId: l.id,
      content:
        l.content.length > LESSON_CONTENT_PREVIEW_CHARS
          ? l.content.slice(0, LESSON_CONTENT_PREVIEW_CHARS) + "…"
          : l.content,
      confidence: l.confidence,
      score: l.score ?? l.confidence,
      createdAt: l.createdAt,
      project: l.project,
      tags: l.tags ?? [],
    }));
  } catch (err) {
    logger.warn("Smart search: mem::lesson-recall failed; returning empty lesson list", {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

async function detectFollowup(
  kv: StateKV,
  sessionId: string,
  query: string,
  compact: CompactSearchResult[],
): Promise<void> {
  const now = Date.now();
  const windowMs = Math.max(1, getFollowupWindowSeconds()) * 1000;
  const currentIds = compact.map((r) => r.obsId);
  const current: RecentSearch = { sessionId, query, resultIds: currentIds, at: now };

  const prior = await kv
    .get<RecentSearch>(KV.recentSearches, sessionId)
    .catch(() => null);

  await kv.set(KV.recentSearches, sessionId, current);

  if (!prior || typeof prior.at !== "number") return;
  if (now - prior.at > windowMs) return;
  // Same query inside the window is a retry, not a follow-up; skip so a
  // duplicate request from a flaky client doesn't inflate the metric.
  if (typeof prior.query === "string" && prior.query === query) return;

  const priorIds = Array.isArray(prior.resultIds) ? prior.resultIds : [];
  const priorSet = new Set(priorIds);
  const hasOverlap = currentIds.some((id) => priorSet.has(id));
  if (hasOverlap) return;

  getCounters().smartSearchFollowupWithinWindow.add(1);
  followupStats.followupWithinWindow++;
  logger.info("Smart search followup detected", {
    sessionId,
    windowSeconds: Math.round(windowMs / 1000),
    priorQuery: prior.query,
    nextQuery: query,
    priorResultCount: priorIds.length,
    nextResultCount: currentIds.length,
  });
}

type CanonicalSelection = ReturnType<typeof createSearchCandidateSelection>;
type ExpansionItem = { obsId: string; sessionId?: string };
type ExpandedResult = {
  obsId: string;
  sessionId: string;
  observation: ReturnType<typeof publicObservation>;
  layer: ResolvedSearchCandidate["layer"];
  project?: string;
};

async function compactRankedResults(
  results: HybridSearchResult[], limit: number, selection: CanonicalSelection,
): Promise<CompactSearchResult[]> {
  const compact: CompactSearchResult[] = [];
  const seen = new Set<string>();
  for (let offset = 0; offset < results.length && compact.length < limit; offset += 8) {
    const batch = results.slice(offset, offset + 8);
    const resolved = await Promise.all(batch.map(result => selection.resolve({
      obsId: result.observation.id, sessionId: result.sessionId, layer: result.layer,
    })));
    for (let index = 0; index < batch.length && compact.length < limit; index++) {
      const row = resolved[index];
      if (!row || seen.has(row.observation.id)) continue;
      const observation = row.observation;
      seen.add(observation.id);
      compact.push({
        obsId: observation.id, sessionId: observation.sessionId, layer: row.layer,
        title: observation.title, type: observation.type, timestamp: observation.timestamp,
        ...(row.layer === "memory" && observation.memoryType !== undefined ? { memoryType: observation.memoryType } : {}),
        ...(row.project ? { project: row.project } : {}),
        score: batch[index].combinedScore,
      });
    }
  }
  return compact;
}

async function expandObservations(
  kv: StateKV, items: ExpansionItem[], selection: CanonicalSelection,
  options: { exact: boolean; allowLegacy: boolean; targetLayer: SearchLayer; project?: string; agentId?: string;
    getIndexedSessionId?: (id: string) => string | undefined },
): Promise<{ expanded: ExpandedResult[]; attempted: number }> {
  const hidden = openArchiveRead(kv, kv);
  const wanted = new Set(items.map(item => item.obsId));
  const located = new Set<string>();
  const sessionMatches = (session: Session | null, sessionId: string) =>
    !(session?.id && session.id !== sessionId) && !isExcludedCodexAmbientSession(session) &&
    (!options.project || session?.project === options.project);

  const validate = async (
    raw: CompressedObservation | null, id: string, sessionId: string, session: Session | null,
  ): Promise<ResolvedSearchCandidate | null> => {
    if (!raw || raw.id !== id || raw.sessionId !== sessionId) return null;
    if (!sessionMatches(session, sessionId) ||
        (raw.project && ((options.project && options.project !== raw.project) || (session && session.project !== raw.project))) ||
        (options.agentId && raw.agentId !== options.agentId) ||
        await hidden({ kind: "observation", id, sessionId }, session?.project)) return null;
    const observation = sanitizeCodexAmbientObservation(raw);
    return observation ? { observation, layer: "observation", project: session?.project } : null;
  };

  const readCandidate = async (id: string, sessionId: string) => {
    const session = await selection.readSession!(sessionId);
    if (!sessionMatches(session, sessionId)) return null;
    const raw = await kv.get<CompressedObservation>(KV.observations(sessionId), id);
    if (raw?.id === id && raw.sessionId === sessionId) located.add(id);
    return validate(raw, id, sessionId, session);
  };

  let legacy: Map<string, ResolvedSearchCandidate> | undefined;
  const readLegacy = async () => {
    const matches = new Map<string, ResolvedSearchCandidate>();
    const missing = new Set([...wanted].filter(id => !located.has(id)));
    if (!missing.size) return matches;
    for (const session of await kv.list<Session>(KV.sessions)) {
      if (!sessionMatches(session, session.id)) continue;
      const observations = missing.size === 1
        ? [await kv.get<CompressedObservation>(KV.observations(session.id), missing.values().next().value!)]
        : await kv.list<CompressedObservation>(KV.observations(session.id));
      for (const raw of observations) {
        if (!raw || !missing.has(raw.id)) continue;
        const row = await validate(raw, raw.id, session.id, session);
        if (!row) continue;
        matches.set(raw.id, row);
        missing.delete(raw.id);
      }
      if (!missing.size) break;
    }
    return matches;
  };

  const expanded: ExpandedResult[] = [];
  let attempted = 0;
  for (const { obsId, sessionId } of items) {
    if (expanded.length === 20) break;
    attempted++;
    let row: ResolvedSearchCandidate | null = null;
    if (options.targetLayer !== "memory") {
      if (sessionId) row = await readCandidate(obsId, sessionId);
      else if (!options.exact) {
        const ranked = options.getIndexedSessionId?.(obsId);
        if (ranked) row = await readCandidate(obsId, ranked);
        if (!row && !located.has(obsId)) {
          const indexed = await readObservationSession(kv, obsId);
          if (indexed && indexed !== ranked) row = await readCandidate(obsId, indexed);
        }
      }
    }
    if (!row && !located.has(obsId) && options.targetLayer !== "observation") {
      const memory = await selection.resolve({ obsId, sessionId: "" });
      if (memory?.layer === "memory" && (!options.exact || memory.observation.sessionId === sessionId)) {
        row = memory;
        located.add(obsId);
      }
    }
    if (!row && !located.has(obsId) && !options.exact && options.allowLegacy && options.targetLayer !== "memory") {
      legacy ??= await readLegacy();
      row = legacy.get(obsId) ?? null;
      if (row) await indexObservationSession(kv, obsId, row.observation.sessionId).catch(() => {});
    }
    if (row) expanded.push({
      obsId: row.observation.id, sessionId: row.observation.sessionId, layer: row.layer,
      observation: publicObservation(row.observation), ...(row.project ? { project: row.project } : {}),
    });
  }
  return { expanded, attempted };
}
