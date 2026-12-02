import type { CompressedObservation, Memory, Session } from "../types.js";
import type { StateKV } from "../state/kv.js";
import { collectAll } from "../state/kv.js";
import { KV } from "../state/schema.js";
import type { SearchLayer, SearchResultLayer } from "../state/search-layer.js";
import { currentMemoryHeads, memoryToObservation } from "../state/memory-utils.js";
import { openArchiveRead } from "./archive-keyed-read.js";
import { isExcludedCodexAmbientSession, sanitizeCodexAmbientObservation, observationSourceKind, visibleMemoryOrigin } from "./observation-visibility.js";

export interface SearchCandidate { obsId: string; sessionId: string; sourceSessionIds?: string[]; layer?: SearchResultLayer }
export interface ResolvedSearchCandidate {
  observation: CompressedObservation;
  layer: "memory" | "observation";
  session?: Session;
  project?: string;
}
export interface SearchCandidateSelection {
  project?: string;
  graphScope?: { project?: string; cwd?: string; agentId?: string; sourceKind?: "user" | "assistant" };
  readSession?(id: string): Promise<Session | null>;
  resolve?(candidate: SearchCandidate, indexedSession?: (obsId: string) => string | undefined): Promise<ResolvedSearchCandidate | null>;
  select<T extends SearchCandidate>(candidates: T[], limit: number, indexedSession?: (obsId: string) => string | undefined): Promise<T[]>;
}

export function createSearchCandidateSelection(kv: StateKV, scope: { project?: string; cwd?: string; agentId?: string; sourceKind?: "user" | "assistant"; targetLayer?: SearchLayer; candidateBudget?: number }): SearchCandidateSelection & { resolve: NonNullable<SearchCandidateSelection["resolve"]> } {
  let heads: Promise<Set<string>> | undefined;
  const sessions = new Map<string, Promise<Session | null>>();
  function readSession(id: string) {
    let row = sessions.get(id);
    if (!row) { row = kv.get<Session>(KV.sessions, id); sessions.set(id, row); }
    return row;
  }
  const archived = openArchiveRead(kv, kv);
  let remaining = scope.candidateBudget ?? Infinity;
  const cache = new Map<string, Promise<ResolvedSearchCandidate | null>>();
  const resolve = (candidate: SearchCandidate, indexedSession?: (obsId: string) => string | undefined) => {
    const key = JSON.stringify([candidate.obsId, candidate.sessionId, candidate.sourceSessionIds, candidate.layer]);
    let result = cache.get(key);
    if (!result) {
      if (remaining <= 0) return Promise.resolve(null);
      remaining--;
      result = (async () => {
        if (candidate.layer && (candidate.layer === "lesson" || candidate.layer === "insight" ||
            (scope.targetLayer && scope.targetLayer !== "all" && candidate.layer !== scope.targetLayer))) return null;
        const memory = scope.targetLayer === "observation" || scope.sourceKind || candidate.layer === "observation"
          ? null : await kv.get<Memory>(KV.memories, candidate.obsId);
        if (memory && (!candidate.sessionId || candidate.sessionId === (memory.sessionIds?.[0] ?? "memory"))) {
          if (memory.id !== candidate.obsId || scope.targetLayer === "observation" || scope.sourceKind || memory.isLatest === false ||
              (scope.project && memory.project && scope.project !== memory.project) ||
              (scope.agentId && scope.agentId !== memory.agentId)) return null;
          const origin = await visibleMemoryOrigin(memory, scope.project, readSession);
          if (!origin || (scope.cwd && origin.session?.cwd !== scope.cwd) ||
              await archived({ kind: "memory", id: memory.id }, origin.project)) return null;
          heads ??= collectAll<Memory>(kv, KV.memories).then(rows => new Set(currentMemoryHeads(rows).map(row => row.id)));
          if (!(await heads).has(memory.id)) return null;
          const observation = sanitizeCodexAmbientObservation(memoryToObservation(memory));
          return observation ? { observation, ...origin, layer: "memory" as const } : null;
        }
        if (scope.targetLayer === "memory" || candidate.layer === "memory") return null;
        const sessionIds = candidate.sessionId ? [candidate.sessionId] : candidate.sourceSessionIds ?? [];
        const indexed = !candidate.sessionId ? indexedSession?.(candidate.obsId) : undefined;
        const hint = indexed && sessionIds.includes(indexed) ? indexed : undefined;
        const orderedSessionIds = hint ? [hint, ...sessionIds.filter(id => id !== hint)] : sessionIds;
        for (const sessionId of orderedSessionIds) {
          const session = await readSession(sessionId) ?? undefined;
          if ((session && session.id !== sessionId) || isExcludedCodexAmbientSession(session) || (scope.project && session?.project !== scope.project) ||
              (scope.cwd && session?.cwd !== scope.cwd)) continue;
          const observation = sanitizeCodexAmbientObservation(await kv.get<CompressedObservation>(KV.observations(sessionId), candidate.obsId));
          if (observation?.id === candidate.obsId && observation.sessionId === sessionId &&
              await archived({ kind: "observation", id: candidate.obsId, sessionId }, session?.project ?? observation.project)) continue;
          if (observation?.project && ((session && observation.project !== session.project) || (scope.project && observation.project !== scope.project))) continue;
          if (observation?.id === candidate.obsId && observation.sessionId === sessionId && (!scope.agentId || observation.agentId === scope.agentId)
              && (!scope.sourceKind || observationSourceKind(observation) === scope.sourceKind)) return { observation, session, project: session?.project, layer: "observation" as const };
          if (sessionId === hint && observation?.id === candidate.obsId && observation.sessionId === sessionId) return null;
        }
        return null;
      })().then(resolved => {
        if (resolved) {
          if (candidate.layer === undefined) {
            cache.set(JSON.stringify([candidate.obsId, resolved.observation.sessionId, undefined, undefined]), Promise.resolve(resolved));
          }
          cache.set(JSON.stringify([candidate.obsId, resolved.observation.sessionId, undefined, resolved.layer]), Promise.resolve(resolved));
        }
        return resolved;
      });
      cache.set(key, result);
    }
    return result;
  };
  return { project: scope.project, graphScope: { project: scope.project, cwd: scope.cwd, agentId: scope.agentId, sourceKind: scope.sourceKind }, resolve,
    readSession,
    async select(candidates, limit, indexedSession) {
    const selected: typeof candidates = [];
    let batchSize = Math.min(8, limit);
    for (let offset = 0; offset < candidates.length && selected.length < limit;) {
      const batch = candidates.slice(offset, offset + batchSize);
      offset += batch.length;
      batchSize = Math.min(8, batchSize * 2);
      const matches = await Promise.all(batch.map(candidate => resolve(candidate, indexedSession)));
      for (let index = 0; index < batch.length && selected.length < limit; index++) {
        if (matches[index] !== null) selected.push({ ...batch[index], sessionId: matches[index]!.observation.sessionId, layer: matches[index]!.layer });
      }
    }
    return selected;
  } };
}
