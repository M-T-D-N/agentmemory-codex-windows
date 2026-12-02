import { buildRecallResponse, type RecallFormat } from "./recall-response.js";
import { isSearchLayer, type SearchLayer, type SearchResultLayer } from "../state/search-layer.js";
import type { AutomaticRetrievalPolicy, HybridSearchRequest } from "../state/hybrid-search.js";
import type { IndexPersistenceStatus } from "../state/index-persistence.js";
import { withKeyedLock, withReentrantKeyedLock } from "../state/keyed-mutex.js";
import type { IIIClient } from 'iii-sdk'
import type { CompressedObservation, Memory, SearchResult, Session } from '../types.js'
import { KV } from '../state/schema.js'
import { StateKV, collectAll } from '../state/kv.js'
import { SearchIndex, getSearchIndex, type SearchIndexRevision } from '../state/search-index.js'
import { VectorIndex } from '../state/vector-index.js'
import type { EmbeddingProvider } from '../types.js'
import { currentMemoryHeads, memoryToObservation, observationEmbedText, supersededAt } from '../state/memory-utils.js'
import { recordAccessBatch } from './access-tracker.js'
import { logger } from "../logger.js";
import { createSearchCandidateSelection, type SearchCandidateSelection } from "./search-candidates.js";
import { getAgentId, isAgentScopeIsolated, getVectorBackfillMax, isVectorBackfillAllEnabled } from "../config.js";
import { openArchiveRead } from "./archive-keyed-read.js";
import { visibleMemoryOrigin } from "./observation-visibility.js";
import { safeAudit } from "./audit.js";
import { readArchiveVisibility } from "./archive.js";
import { sessionLifecycleLockKey } from "./session-lifecycle.js";
import { runWorkerMutation } from "../worker-lifecycle.js";
import { setTimeout as waitWithSignal } from "node:timers/promises";

export { getSearchIndex };
let vectorIndex: VectorIndex | null = null
let currentEmbeddingProvider: EmbeddingProvider | null = null

// Hybrid ranking hook for mem::search. Wired by index.ts once the
// hybrid searcher exists (it is constructed after this module's
// registration runs). When set and the vector index has entries,
// mem::search ranks candidates through the full BM25+vector+graph
// fusion instead of BM25 alone — previously only mem::smart-search got
// hybrid ranking while the primary recall surface stayed keyword-only.
type HybridRanker = (
  query: string,
  limit: number,
  selection?: SearchCandidateSelection,
  policy?: AutomaticRetrievalPolicy,
  targetLayer?: SearchLayer,
  request?: HybridSearchRequest,
) => Promise<Array<{ observation: CompressedObservation; sessionId: string; combinedScore: number; layer?: SearchResultLayer }>>
let hybridRanker: HybridRanker | null = null

export function setHybridRanker(fn: HybridRanker | null): void {
  hybridRanker = fn
}

// Dedupes the lazy cold-start rebuild kicked off from the mem::search
// request path. A full rebuildIndex walks every observation across every
// session, so N concurrent queries against an empty index would each
// launch their own rebuild and saturate the engine invocation pool. The
// first query with an empty index starts one rebuild and shares its
// promise; concurrent queries await the same rebuild instead of spawning
// duplicates. Boot-time and request rebuilds share the same candidate.
let rebuildPromise: Promise<number> | null = null
const REBUILD_LOCK = "mem:search:rebuild";
let keywordRebuildPending = false;
let keywordRebuildsRunning = 0;
let keywordRebuildEpoch = 0;
let bm25RebuildIncomplete = false;
let pendingVectorBackfill = 0;
export type VectorBackfillState = "idle" | "running" | "paused" | "waiting-for-opt-in";
let vectorBackfillState: VectorBackfillState = "idle";
export const getKeywordRebuildEpoch = () => keywordRebuildEpoch;
export const markKeywordRebuildPending = () => { keywordRebuildPending = true; };
export const isKeywordRebuildInProgress = () => keywordRebuildPending || keywordRebuildsRunning > 0 || retry?.running === true;
export const isBm25RebuildIncomplete = () => bm25RebuildIncomplete;
export const getVectorBackfillState = () => vectorBackfillState;
let vectorBackfillReason: string | null = null
export function getVectorBackfillReason(): string | null {
  return vectorBackfillReason
}
export function setVectorBackfillState(state: VectorBackfillState, reason?: string): void {
  vectorBackfillState = state
  vectorBackfillReason = state === "paused" ? reason ?? null : null
}
export const getPendingVectorBackfillCount = () => pendingVectorBackfill;
export const setPendingVectorBackfillCount = (count: number) => { pendingVectorBackfill = Math.max(0, count); };

let memoryIndexReady = false
export function isMemoryIndexReady(): boolean {
  return memoryIndexReady
}

export function setVectorIndex(idx: VectorIndex | null): void {
  vectorIndex = idx
}

export function getVectorIndex(): VectorIndex | null {
  return vectorIndex
}

export function setEmbeddingProvider(provider: EmbeddingProvider | null): void {
  currentEmbeddingProvider = provider
}

export const getEmbeddingProvider = () => currentEmbeddingProvider;

export async function rankMemoryIds(query: string, limit: number, allowedIds?: ReadonlySet<string>): Promise<{ ids: string[]; mode: "hybrid" | "keyword" }> {
  const eligible = (id: string) => !allowedIds || allowedIds.has(id);
  const depth = Math.max(limit * 4, 50);
  const keyword = getSearchIndex().search(query, getSearchIndex().size, "memory").filter(hit => eligible(hit.obsId)).slice(0, depth);
  let semantic: Array<{ obsId: string }> = [];
  if (vectorIndex && currentEmbeddingProvider && vectorIndex.size > 0) {
    try {
      const embedding = await currentEmbeddingProvider.embed(clipEmbedInput(query));
      if (embedding.length !== currentEmbeddingProvider.dimensions) throw new Error("Memory ranking embedding dimension mismatch");
      semantic = vectorIndex.search(embedding, depth, "memory", id => getSearchIndex().layerOf(id), eligible);
    } catch (error) { logger.warn("memory vector ranking failed, using keyword ranking", { error: String(error) }); }
  }
  const scores = new Map<string, number>();
  for (const hits of [keyword, semantic]) hits.forEach((hit, rank) => scores.set(hit.obsId, (scores.get(hit.obsId) ?? 0) + 1 / (60 + rank + 1)));
  return { ids: [...scores].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id]) => id), mode: semantic.length ? "hybrid" : "keyword" };
}

export function vectorIndexRemove(id: string): void {
  getSearchIndex().invalidateRevision(id);
  vectorIndex?.remove(id);
}

// Persistence sync hook. Without this, index removals only live in
// memory; a crash/SIGKILL before graceful shutdown reloads a stale
// snapshot at boot and the deleted entry resurrects in the index.
// Wired by src/index.ts after IndexPersistence is constructed; no-op
// until then so unit tests that exercise the delete paths in
// isolation don't need to wire persistence.
let indexPersistence: {
  scheduleSave: () => void;
  save: (options?: { requireSuccess?: boolean }) => Promise<void>;
  status?: () => IndexPersistenceStatus;
} | null = null;

export function setIndexPersistence(
  p: { scheduleSave: () => void; save: (options?: { requireSuccess?: boolean }) => Promise<void>; status?: () => IndexPersistenceStatus } | null,
): void {
  indexPersistence = p;
}

export const getIndexPersistenceStatus = () => indexPersistence?.status?.() ?? null;

export function scheduleIndexSave(): void {
  indexPersistence?.scheduleSave();
}

// Synchronous flush variant for delete paths. The debounced
// scheduleSave is fine for adds (chatty), but a hard process exit
// inside the 5s debounce window would lose deletes and resurrect
// removed entries on next boot. Deletes are infrequent enough that
// awaiting a single write per operation is acceptable. save() catches
// its own errors via IndexPersistence.logFailure, so this resolves
// even when persistence fails — callers must not treat a failed
// flush as a fatal error on the delete itself (the KV delete already
// committed before this is invoked).
export async function flushIndexSave(options: { requireSuccess?: boolean; reportFailure?: boolean } = {}): Promise<void> {
  if (options.requireSuccess && !indexPersistence) throw new Error("Index persistence is not configured");
  await indexPersistence?.save(options.reportFailure ? { requireSuccess: true } : options);
}

// Hard cap on embedding input length. Most providers cap input around
// 8k tokens (~32k chars at ~4 chars/token). Truncate defensively so a
// huge memory.content can't 400 the embed call or blow context budget
// on a single doc. 16k chars ≈ 4k tokens, safely under every provider.
const EMBED_MAX_CHARS = 16_000

export function clipEmbedInput(text: string): string {
  if (text.length <= EMBED_MAX_CHARS) return text
  return text.slice(0, EMBED_MAX_CHARS)
}

export function unindexMemory(id: string): void {
  getSearchIndex().remove(id);
  vectorIndexRemove(id);
  scheduleIndexSave();
}

export async function indexMemory(kv: StateKV, memory: Memory): Promise<void> {
  // Memory writers acquire the shared remember lock before the individual row.
  const locked = <T>(fn: () => Promise<T>) => withReentrantKeyedLock("mem:remember", () =>
    withReentrantKeyedLock("mem:memory:" + memory.id, fn));
  const archive = openArchiveRead(kv, kv);
  const readVisible = async (): Promise<Memory | null> => {
    const row = await kv.get<Memory>(KV.memories, memory.id);
    if (!row || row.id !== memory.id || row.isLatest === false || !row.title || !row.content ||
        await archive({ kind: "memory", id: row.id }, row.project) ||
        !await visibleMemoryOrigin(row, row.project, id => kv.get<Session>(KV.sessions, id), Boolean(row.project))) return null;
    return row;
  };
  const snapshot = await locked(async () => {
    const row = await readVisible();
    if (!row) { unindexMemory(memory.id); return null; }
    getSearchIndex().add(memoryToObservation(row), "memory");
    scheduleIndexSave();
    return row;
  });
  if (!snapshot) return;
  const sessionId = snapshot.sessionIds?.[0] ?? "memory";
  const text = observationEmbedText(memoryToObservation(snapshot));
  await vectorIndexAddGuarded(memory.id, sessionId, text, { kind: "memory", logId: memory.id },
    (embedding, isCurrent) => locked(async () => {
      if (!isCurrent()) return false;
      const current = await readVisible();
      if (!current || current.updatedAt !== snapshot.updatedAt || current.project !== snapshot.project ||
          current.agentId !== snapshot.agentId || (current.sessionIds?.[0] ?? "memory") !== sessionId ||
          observationEmbedText(memoryToObservation(current)) !== text || !isCurrent()) return false;
      vectorIndex!.add(memory.id, sessionId, embedding);
      return true;
    }));
}

// Single guarded vector-index write. Returns true on success. Logs and
// no-ops on:
//   - dimension mismatch (mis-configured provider would silently corrupt
//     the index per #248 otherwise — guarded at persistence load there;
//     this is the symmetric guard at the write site)
//   - embed throwing (network, rate limit, provider down)
// Always soft-fails so a downed embedder doesn't break the upstream save.
export async function vectorIndexAddGuarded(
  id: string,
  sessionId: string,
  text: string,
  context: { kind: "memory" | "observation" | "synthetic"; logId: string },
  commit?: (embedding: Float32Array, isCurrent: () => boolean) => Promise<boolean> | boolean,
): Promise<boolean> {
  const vi = vectorIndex
  const ep = currentEmbeddingProvider
  if (!vi || !ep) return false
  const keyword = getSearchIndex()
  const revision = keyword.watchRevision(id)
  const previous = vi.get(id)
  const isCurrent = () => vectorIndex === vi && currentEmbeddingProvider === ep &&
    revision.isCurrent() && vi.get(id) === previous
  try {
    let embedding: Float32Array
    try {
      embedding = await ep.embed(clipEmbedInput(text))
    } catch (err) {
      logger.warn("vector-index add: embed failed — skipping", {
        kind: context.kind,
        id: context.logId,
        provider: ep.name,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
    if (!isCurrent()) return false
    if (embedding.length !== ep.dimensions) {
      logger.warn("vector-index add: dimension mismatch — skipping", {
        kind: context.kind,
        id: context.logId,
        provider: ep.name,
        expected: ep.dimensions,
        received: embedding.length,
      })
      return false
    }
    if (commit) {
      try {
        const committed = await commit(embedding, isCurrent)
        if (committed) scheduleIndexSave()
        return committed
      } catch (err) {
        logger.warn("vector-index add: commit failed — skipping", {
          kind: context.kind,
          id: context.logId,
          provider: ep.name,
          error: err instanceof Error ? err.message : String(err),
        })
        return false
      }
    }
    vi.add(id, sessionId, embedding)
    scheduleIndexSave()
    return true
  } finally {
    revision.release()
  }
}

// Batched variant: calls EmbeddingProvider.embedBatch ONCE for the whole
// batch, then writes each resulting vector. Use this for bulk paths
// (rebuildIndex, future bulk-add APIs) where per-item serial awaits
// dominate wallclock. A batch of N has roughly the latency of a single
// embed (network + GPU setup amortized), so backfilling a 500k-obs
// corpus drops from days to hours on a per-batch endpoint like vLLM.
//
// Per-item failure shape:
//   - whole-batch network/provider error → all skipped, single warn line
//   - per-item dimension mismatch → that item skipped, others continue
export async function vectorIndexAddBatchGuarded(
  items: VectorBackfillJob[],
  target?: IndexTarget,
): Promise<{ ok: number; fail: number; skipped: number }> {
  const vi = target ? target.vector : vectorIndex
  const ep = target ? target.provider : currentEmbeddingProvider
  if (!vi || !ep || items.length === 0) return { ok: 0, fail: 0, skipped: 0 }
  const keyword = target?.keyword ?? getSearchIndex()
  const guarded = items.map((item) => ({ item, revision: item.revision ?? keyword.watchRevision(item.id), previous: vi.get(item.id) }))
  const isCurrent = (job: typeof guarded[number]) => (target !== undefined || (vectorIndex === vi && currentEmbeddingProvider === ep)) &&
    job.revision.isCurrent() && vi.get(job.item.id) === job.previous
  try {
    const active = guarded.filter(isCurrent)
    let skipped = items.length - active.length
    if (!active.length) return { ok: 0, fail: 0, skipped }
    const failedBatch = () => {
      const fail = active.filter(isCurrent).length
      return { ok: 0, fail, skipped: items.length - fail }
    }

    let embeddings: Float32Array[]
    try {
      embeddings = await ep.embedBatch(active.map(({ item }) => clipEmbedInput(item.text)))
    } catch (err) {
      logger.warn("vector-index add batch: embed failed — skipping batch", {
        batchSize: active.length,
        provider: ep.name,
        error: err instanceof Error ? err.message : String(err),
      })
      return failedBatch()
    }
    if (embeddings.length !== active.length) {
      logger.warn("vector-index add batch: provider returned wrong length — skipping batch", {
        batchSize: active.length, returned: embeddings.length, provider: ep.name,
      })
      return failedBatch()
    }

    let ok = 0
    let fail = 0
    for (let i = 0; i < active.length; i++) {
      const job = active[i]
      if (!isCurrent(job)) { skipped++; continue }
      const item = job.item
      const embedding = embeddings[i]
      if (embedding.length !== ep.dimensions) {
        logger.warn("vector-index add batch: dimension mismatch — skipping item", {
          kind: item.context.kind, id: item.context.logId, provider: ep.name,
          expected: ep.dimensions, received: embedding.length,
        })
        fail++
        continue
      }
      try {
        if (item.commit) {
          let written = false;
          const committed = await item.commit(() => {
            if (isCurrent(job)) { vi.add(item.id, item.sessionId, embedding); written = true; }
          });
          if (!committed || !written) { skipped++; continue; }
        } else {
          vi.add(item.id, item.sessionId, embedding);
        }
        ok++
      } catch (err) {
        logger.warn("vector-index add batch: index write failed — skipping item", {
          kind: item.context.kind, id: item.context.logId,
          error: err instanceof Error ? err.message : String(err),
        })
        fail++
      }
    }
    return { ok, fail, skipped }
  } finally {
    for (const job of guarded) if (!job.item.revision) job.revision.release()
  }
}

type IndexTarget = { keyword: SearchIndex; vector: VectorIndex | null; provider: EmbeddingProvider | null };

export type VectorBackfillJob = {
  revision?: SearchIndexRevision;
  id: string;
  sessionId: string;
  text: string;
  context: { kind: "memory" | "observation" | "synthetic"; logId: string };
  commit?: (write: () => void) => Promise<boolean>;
};
type KeywordRebuildResult = { documents: number; vectorJobs: VectorBackfillJob[]; fullBackfillPending: number; historicalVectorGaps: number };
const LIST_RETRY_ATTEMPTS = 8
const LIST_RETRY_BASE_MS = 2500
const LIST_RETRY_BUDGET_MS = 70_000

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isStateNotReadyError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  if (code === "function_not_found" || code === "invocation_timeout" || code === "timeout" || code === "ECONNRESET" || code === "ECONNREFUSED" || code === "EPIPE") return true
  const message = err instanceof Error ? err.message : String(err)
  return /function_not_found|Function state::\w+ not found|timed out|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|connection (?:closed|reset)/i.test(message)
}

async function listWithRetry<T>(kv: StateKV, scope: string, label: string, deadline: number, signal?: AbortSignal): Promise<T[] | null> {
  let lastErr: unknown
  let attempts = 0
  while (attempts < LIST_RETRY_ATTEMPTS) {
    attempts++
    try {
      return await collectAll<T>(kv, scope, signal)
    } catch (err) {
      signal?.throwIfAborted()
      lastErr = err
      if (!isStateNotReadyError(err)) break
      const remaining = deadline - performance.now()
      const wait = LIST_RETRY_BASE_MS * attempts
      if (attempts >= LIST_RETRY_ATTEMPTS || wait >= remaining) break
      if (signal) await waitWithSignal(wait, undefined, { signal })
      else await delay(wait)
    }
  }
  logger.warn(`${label}: failed to load`, {
    attempts,
    error: lastErr instanceof Error ? lastErr.message : String(lastErr),
  })
  return null
}

type KeywordRetry = {
  signal?: AbortSignal;
  kv: StateKV; candidate: SearchIndex; changes: ReturnType<SearchIndex["captureChanges"]>;
  memories: boolean; sessionList: boolean; sessions: Set<string>;
  repair: Memory[]; attempts: number; running: boolean; nextAt?: number; timer?: ReturnType<typeof setTimeout>;
};
let retry: KeywordRetry | undefined;
let rebuildRequest = 0;

export function getKeywordRetryStatus() {
  return { failedSessions: retry?.sessions.size ?? 0, sessionListPending: retry?.sessionList ?? false,
    memoriesPending: retry?.memories ?? false, attempts: retry?.attempts ?? 0, running: retry?.running ?? false,
    nextRetryAt: retry?.nextAt === undefined ? null : new Date(retry.nextAt).toISOString() };
}
export type KeywordRetryStatus = ReturnType<typeof getKeywordRetryStatus>;

export function stopKeywordRebuildRetry(): void {
  rebuildRequest++;
  if (retry?.timer) clearTimeout(retry.timer);
  retry?.changes.stop();
  retry = undefined;
}

function scheduleKeywordRetry(pending: KeywordRetry): void {
  if (retry !== pending || pending.signal?.aborted || pending.running || pending.timer) return;
  const wait = Math.min(30 * 60_000, 30_000 * 2 ** pending.attempts);
  pending.nextAt = Date.now() + wait;
  pending.timer = setTimeout(() => {
    pending.timer = undefined;
    pending.nextAt = undefined;
    void runWorkerMutation(pending.kv, () => retryKeyword(pending)).catch(error =>
      logger.warn("Keyword retry stopped", { error: String(error) }));
  }, wait);
  pending.timer.unref?.();
}

async function retryKeyword(pending: KeywordRetry): Promise<void> {
  if (retry !== pending) return;
  pending.running = true;
  const pageSize = Math.max(25, Math.floor(200 / 2 ** pending.attempts++));
  try {
    if (pending.memories) {
      const memories = await collectAll<Memory>(pending.kv, KV.memories, pending.signal);
      if (retry !== pending) return;
      for (const memory of currentMemoryHeads(memories)) {
        if (memory.title && memory.content) pending.candidate.add(memoryToObservation(memory), "memory");
      }
      pending.repair = memories;
      pending.memories = false;
    }
    if (pending.sessionList) {
      const sessions = await collectAll<Session>(pending.kv, KV.sessions, pending.signal);
      if (retry !== pending) return;
      for (const session of sessions) pending.sessions.add(session.id);
      pending.sessionList = false;
    }
    const ids = [...pending.sessions];
    for (let i = 0; i < ids.length; i += 4) {
      const batch = await Promise.allSettled(ids.slice(i, i + 4).map(async id => {
        const scope = KV.observations(id);
        const rows: CompressedObservation[] = [];
        try {
          if (typeof pending.kv.iterate === "function") {
            for await (const page of pending.kv.iterate<CompressedObservation>(scope, { pageSize })) {
              if (retry !== pending) return;
              for (const row of page) rows.push(row);
            }
          } else {
            for (const row of await pending.kv.list<CompressedObservation>(scope)) rows.push(row);
          }
        } catch { return; }
        if (retry !== pending) return;
        for (const row of rows) if (row.sessionId === id && row.title && row.narrative) pending.candidate.add(row);
        pending.sessions.delete(id);
      }));
      if (retry !== pending) return;
      const failure = batch.find(result => result.status === "rejected");
      if (failure) throw failure.reason;
    }
    if (!pending.sessions.size) {
      pending.changes.applyTo(pending.candidate);
      pending.changes.stop();
      getSearchIndex().restoreFrom(pending.candidate);
      retry = undefined;
      memoryIndexReady = true;
      bm25RebuildIncomplete = false;
      keywordRebuildEpoch++;
      scheduleIndexSave();
      queueSupersedeRepair(pending.kv, pending.repair, pending.signal);
    }
  } catch (error) {
    logger.warn("Keyword retry did not complete", { error: String(error) });
    // A full live reset invalidates captured mutations. Re-read the current store
    // instead of publishing a stale candidate or retrying an empty set forever.
    if (retry === pending && !pending.memories && !pending.sessionList && pending.sessions.size === 0) {
      stopKeywordRebuildRetry();
      await rebuildKeywordIndex(pending.kv, undefined, pending.signal).catch(cause =>
        logger.warn("Keyword rebuild after index reset failed", { error: String(cause) }));
    }
  } finally {
    pending.running = false;
    scheduleKeywordRetry(pending);
  }
}

// An imported or interrupted chain may leave an earlier version marked current.
// Only strictly increasing edges within the same Windows owner can repair a row.
function supersedesInScope(next: Memory, previous: Memory): boolean {
  return next.project === previous.project && next.agentId === previous.agentId &&
    (next.version ?? 1) > (previous.version ?? 1) &&
    ((Array.isArray(next.supersedes) && next.supersedes.includes(previous.id)) || next.parentId === previous.id);
}

function queueSupersedeRepair(kv: StateKV, memories: Memory[], signal?: AbortSignal): void {
  if (signal?.aborted) return;
  const byId = new Map(memories.map(row => [row.id, row]));
  const successors = new Map<string, string[]>();
  for (const row of memories) {
    const parents = new Set(Array.isArray(row.supersedes) ? row.supersedes : []);
    if (row.parentId) parents.add(row.parentId);
    for (const id of parents) {
      const previous = byId.get(id);
      if (!previous || !supersedesInScope(row, previous)) continue;
      const next = successors.get(id);
      if (next) next.push(row.id); else successors.set(id, [row.id]);
    }
  }
  const affected = [...successors.keys()].filter(id => byId.get(id)?.isLatest !== false);
  if (!affected.length) return;
  const archive = openArchiveRead(kv, kv);
  const work = async () => {
    const demoted: string[] = [];
    for (const id of affected) {
      if (signal?.aborted) break;
      const restore = await withReentrantKeyedLock("mem:remember", async () => {
        if (signal?.aborted) return;
        const current = await kv.get<Memory>(KV.memories, id);
        if (signal?.aborted || !current || current.id !== id || current.isLatest === false || await archive({ kind: "memory", id }, current.project)) return;
        const seen = new Set([id]);
        const stack = [current];
        while (stack.length) {
          if (signal?.aborted) return;
          const previous = stack.pop()!;
          for (const nextId of successors.get(previous.id) ?? []) {
            if (signal?.aborted) return;
            if (seen.has(nextId)) continue;
            const next = await kv.get<Memory>(KV.memories, nextId);
            if (signal?.aborted || !next || next.id !== nextId || !supersedesInScope(next, previous) ||
                await archive({ kind: "memory", id: nextId }, next.project)) continue;
            seen.add(nextId);
            if (next.isLatest !== false) {
              if (signal?.aborted) return;
              await kv.set(KV.memories, id, { ...current, isLatest: false, updatedAt: supersededAt(current.updatedAt, new Date().toISOString()) });
              unindexMemory(id);
              demoted.push(id);
              return;
            }
            stack.push(next);
          }
        }
        // The successor may have disappeared since the original scan.
        if (signal?.aborted) return;
        try {
          if (currentMemoryHeads(await collectAll<Memory>(kv, KV.memories, signal)).some(row => row.id === id)) return current;
        } catch (error) {
          if (!signal?.aborted || error !== signal.reason) throw error;
        }
      });
      if (restore && !signal?.aborted) await indexMemory(kv, restore);
    }
    if (demoted.length) await safeAudit(kv, "heal", "mem::rebuild-keyword-index", demoted, { reason: "interrupted_supersede" });
  };
  void runWorkerMutation(kv, work).catch(error => logger.warn("Interrupted memory supersede repair failed", { error: String(error) }));
}

let keywordRebuildPromise: Promise<KeywordRebuildResult> | null = null;

export async function findUnindexedObservations(kv: StateKV): Promise<{ sessions: number; missing: CompressedObservation[] }> {
  const live = getSearchIndex();
  const sessions = await collectAll<Session>(kv, KV.sessions);
  const indexed = live.observationCountsBySession();
  const observationScopes = typeof kv.listGroups === "function" ? new Set(await kv.listGroups()) : null;
  const missing: CompressedObservation[] = [];
  for (const session of sessions) {
    if (session.observationCount > 0 && session.observationCount <= (indexed.get(session.id) ?? 0)) continue;
    if (session.observationCount === 0 && observationScopes && !observationScopes.has(KV.observations(session.id))) continue;
    const rows = await collectAll<CompressedObservation>(kv, KV.observations(session.id));
    missing.push(...rows.filter(row => row.title && row.narrative && !live.has(row.id)));
  }
  return { sessions: sessions.length, missing };
}

export async function reconcileIndex(kv: StateKV): Promise<number> {
  const live = getSearchIndex();
  const { missing } = await findUnindexedObservations(kv);
  let added = 0;
  for (const row of missing) if (!live.has(row.id)) { live.add(row); added++; }
  if (added) scheduleIndexSave();
  return added;
}

export function rebuildKeywordIndex(kv: StateKV, vectorBackfillSince?: string | null, signal?: AbortSignal): Promise<KeywordRebuildResult> {
  if (signal?.aborted) return Promise.resolve({ documents: getSearchIndex().size, vectorJobs: [], fullBackfillPending: 0, historicalVectorGaps: 0 });
  if (!keywordRebuildPromise) {
    stopKeywordRebuildRetry();
    const request = rebuildRequest;
    keywordRebuildPending = true;
    keywordRebuildPromise = withKeyedLock(REBUILD_LOCK, async () => {
      keywordRebuildsRunning++;
      const live = getSearchIndex();
      const changes = live.captureChanges();
      const candidate = new SearchIndex();
      const vectorJobs: VectorBackfillJob[] = [];
      let fullBackfillPending = 0;
      let historicalVectorGaps = 0;
      const vector = vectorIndex;
      const eligible = Boolean(vector && currentEmbeddingProvider) && vectorBackfillSince !== undefined;
      const whole = vectorBackfillSince === null;
      const gated = eligible && whole && !isVectorBackfillAllEnabled();
      const cutoff = typeof vectorBackfillSince === "string" ? Date.parse(vectorBackfillSince) : NaN;
      const cap = whole ? getVectorBackfillMax() : Infinity;
      const consider = (row: Memory | CompressedObservation, kind: "memory" | "observation", session?: Session) => {
        const memory = kind === "memory" ? row as Memory : null;
        const observation = kind === "observation" ? row as CompressedObservation : null;
        const timestamp = memory?.createdAt ?? observation?.timestamp;
        if (!eligible || vector?.has(row.id)) return;
        if (!Number.isNaN(cutoff) && !(Date.parse(timestamp ?? "") > cutoff)) { historicalVectorGaps++; return; }
        if (gated || vectorJobs.length >= cap) { fullBackfillPending++; return; }
        const sessionId = memory?.sessionIds?.[0] ?? observation?.sessionId ?? "memory";
        const text = observationEmbedText(memory ? memoryToObservation(memory) : observation!);
        const expectedProject = memory?.project ?? session?.project;
        const expectedAgent = row.agentId;
        vectorJobs.push({ id: row.id, sessionId, text, context: { kind, logId: row.id },
          commit: write => withKeyedLock(kind === "memory" ? "mem:remember" : sessionLifecycleLockKey(sessionId), async () => {
            const archived = await readArchiveVisibility(kv);
            if (archived(kind === "memory" ? { kind: "memory", id: row.id } : { kind: "observation", id: row.id, sessionId })) return false;
            if (kind === "memory") {
              const current = await kv.get<Memory>(KV.memories, row.id);
              if (!current || current.isLatest === false || current.project !== expectedProject || current.agentId !== expectedAgent || observationEmbedText(memoryToObservation(current)) !== text) return false;
            } else {
              const current = await kv.get<CompressedObservation>(KV.observations(sessionId), row.id);
              const currentSession = await kv.get<Session>(KV.sessions, sessionId);
              if (!current || !currentSession || currentSession.project !== expectedProject || currentSession.captureExcluded || current.agentId !== expectedAgent || observationEmbedText(current) !== text) return false;
            }
            if (vectorIndex !== vector) return false;
            write();
            return true;
          }),
        });
      };
      try {
        const deadline = performance.now() + LIST_RETRY_BUDGET_MS;
        const memories = await listWithRetry<Memory>(kv, KV.memories, "rebuildKeywordIndex: memories", deadline, signal);
        const failedSessions = new Set<string>();
        let incomplete = !memories;
        for (const memory of currentMemoryHeads(memories ?? [])) if (memory.title && memory.content) {
          candidate.add(memoryToObservation(memory), "memory"); consider(memory, "memory");
        }
        const sessions = await listWithRetry<Session>(kv, KV.sessions, "rebuildKeywordIndex: sessions", deadline, signal);
        if (!sessions) incomplete = true;
        const knownSessions = sessions ?? [];
        for (let offset = 0; offset < knownSessions.length; offset += 10) {
          const loaded = await Promise.allSettled(knownSessions.slice(offset, offset + 10).map(async session => ({
            session, rows: await collectAll<CompressedObservation>(kv, KV.observations(session.id), signal),
          })));
          signal?.throwIfAborted();
          for (const [index, result] of loaded.entries()) {
            if (result.status === "rejected") { incomplete = true; failedSessions.add(knownSessions[offset + index]!.id); continue; }
            const { session, rows } = result.value;
            for (const row of rows) if (row.sessionId === session.id && row.title && row.narrative) {
              candidate.add(row);
              consider(row, "observation", session);
            }
          }
        }
        signal?.throwIfAborted();
        if (incomplete) {
          if (request === rebuildRequest) {
            retry = { kv, signal, candidate, changes, sessions: failedSessions, sessionList: !sessions, memories: !memories,
              repair: memories ?? [], attempts: 0, running: false };
            scheduleKeywordRetry(retry);
          }
          if (!live.size) memoryIndexReady = false;
          throw Error("Keyword rebuild could not read every source");
        }
        changes.applyTo(candidate);
        changes.stop();
        live.restoreFrom(candidate);
        memoryIndexReady = true;
        bm25RebuildIncomplete = false;
        queueSupersedeRepair(kv, memories!, signal);
        scheduleIndexSave();
        return { documents: candidate.size, vectorJobs: vectorJobs.filter(job => live.has(job.id)).map(job => ({ ...job, revision: live.watchRevision(job.id) })), fullBackfillPending, historicalVectorGaps };
      } catch (error) {
        if (signal?.aborted) return { documents: live.size, vectorJobs: [], fullBackfillPending: 0, historicalVectorGaps: 0 };
        bm25RebuildIncomplete = true;
        logger.warn("Keyword index rebuild failed; preserving the previous generation", { error: String(error) });
        return { documents: live.size, vectorJobs: [], fullBackfillPending: fullBackfillPending + (whole ? vectorJobs.length : 0), historicalVectorGaps };
      } finally { if (retry?.changes !== changes) changes.stop(); keywordRebuildsRunning--; keywordRebuildPending = false; keywordRebuildEpoch++; }
    }).finally(() => { keywordRebuildPromise = null; });
  }
  return keywordRebuildPromise;
}

async function embedBackfillJobs(jobs: VectorBackfillJob[], remainingAfter: number): Promise<{ ok: number; fail: number; skipped: number }> {
  let ok = 0, fail = 0, batches = 0;
  let persistedThrough = 0;
  let skipped = 0;
  const initialVector = vectorIndex, initialProvider = currentEmbeddingProvider;
  const size = getRebuildEmbedBatchSize();
  setPendingVectorBackfillCount(remainingAfter + jobs.length);
  try { for (let offset = 0; offset < jobs.length; offset += size) {
    if (initialVector !== vectorIndex || initialProvider !== currentEmbeddingProvider) break;
    const result = await vectorIndexAddBatchGuarded(jobs.slice(offset, offset + size));
    skipped += result.skipped;
    ok += result.ok; fail += result.fail;
    setPendingVectorBackfillCount(remainingAfter + fail + Math.max(0, jobs.length - offset - size));
    if (++batches === 10) {
      await flushIndexSave({ reportFailure: true });
      persistedThrough = Math.min(jobs.length, offset + size);
      batches = 0;
    }
  }
  if (ok > 0) await flushIndexSave({ reportFailure: true });
  } catch (error) {
    setPendingVectorBackfillCount(remainingAfter + fail + jobs.length - persistedThrough);
    throw error;
  }
  return { ok, fail, skipped };
}

export async function backfillVectors(jobs: VectorBackfillJob[]): Promise<number> {
  return (await embedBackfillJobs(jobs, 0)).ok;
}

export type VectorBacklogResult = { added: number; failed: number; remaining: number; complete: boolean };
export async function backfillVectorBacklog(
  jobs: VectorBackfillJob[],
  options: { batchSize?: number; pauseMs?: number; remainingAfter?: number; remainingCount?: () => number } = {},
): Promise<VectorBacklogResult> {
  const batchSize = options.batchSize && options.batchSize > 0 ? options.batchSize : getVectorBackfillMax()
  const pauseMs = options.pauseMs ?? 1000
  const deferred = options.remainingAfter ?? 0
  const initialVector = vectorIndex
  const initialProvider = currentEmbeddingProvider
  const replaced = () => vectorIndex !== initialVector || currentEmbeddingProvider !== initialProvider
  const countRemaining = () => options.remainingCount?.() ?? deferred + jobs.filter((job) =>
    !vectorIndex?.has(job.id) && (!job.revision || getSearchIndex().has(job.id))).length
  const interrupted = (): VectorBacklogResult => {
    const remaining = countRemaining()
    setPendingVectorBackfillCount(remaining)
    return { added, failed, remaining, complete: false }
  }
  let added = 0
  let failed = 0
  for (let offset = 0; offset < jobs.length; offset += batchSize) {
    if (offset > 0 && pauseMs > 0) await delay(pauseMs)
    if (replaced()) return interrupted()
    const after = deferred + failed + Math.max(0, jobs.length - offset - batchSize)
    const batch = jobs.slice(offset, offset + batchSize).filter((job) => !vectorIndex?.has(job.id) && (!job.revision || job.revision.isCurrent()))
    if (batch.length === 0) {
      setPendingVectorBackfillCount(after)
      continue
    }
    const result = await embedBackfillJobs(batch, after)
    added += result.ok
    failed += result.fail
    if (replaced()) return interrupted()
    if (result.ok === 0 && (result.fail > 0 || result.skipped === 0)) {
      const remaining = countRemaining()
      setPendingVectorBackfillCount(remaining)
      return { added, failed, remaining, complete: false }
    }
  }
  const remaining = countRemaining()
  setPendingVectorBackfillCount(remaining)
  return { added, failed, remaining, complete: remaining === 0 }
}

// Embed-batch size for rebuild. Each item is one /v1/embeddings call's
// `input` array element; the provider sees the whole batch as one HTTP
// round-trip. 32 fits comfortably under typical per-request token budgets
// (32 × ~110 tok/item ≈ 3.5k tokens) and gets close to per-call
// throughput for GPU-backed endpoints (vLLM, Triton, etc.). Override via
// REBUILD_EMBED_BATCH_SIZE for endpoints that prefer smaller/larger
// batches. Set to 1 to fall back to the legacy per-item path.
const DEFAULT_REBUILD_EMBED_BATCH = 32

function getRebuildEmbedBatchSize(): number {
  const raw = process.env.REBUILD_EMBED_BATCH_SIZE
  if (!raw) return DEFAULT_REBUILD_EMBED_BATCH
  const n = parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_REBUILD_EMBED_BATCH
}

// Shared BM25 + batched-vector indexing for a set of records. The full
// rebuild and every import path (export-import, jsonl replay) funnel
// through this so they index identically and none can silently skip the
// vector side. It does NOT clear the index — callers that rebuild clear
// first; importers add. When no embedding provider is configured it skips
// the vector enqueue entirely, so a keyless install never allocates embed
// jobs it would immediately discard.
export async function indexRecords(
  observations: CompressedObservation[],
  memories: Memory[],
  options: { schedulePersistence?: boolean; target?: IndexTarget } = {},
): Promise<number> {
  const idx = options.target?.keyword ?? getSearchIndex()
  const vectorEnabled = options.target ? Boolean(options.target.vector && options.target.provider) : Boolean(vectorIndex && currentEmbeddingProvider)
  const batchSize = getRebuildEmbedBatchSize()
  const revisions = new Map<Memory | CompressedObservation, SearchIndexRevision>()
  let count = 0
  for (const memory of currentMemoryHeads(memories)) {
    if (memory.isLatest === false || !memory.title || !memory.content) continue
    idx.add(memoryToObservation(memory), "memory")
    if (vectorEnabled) revisions.set(memory, idx.watchRevision(memory.id))
    count++
  }
  for (const obs of observations) {
    if (!obs.title || !obs.narrative) continue
    idx.add(obs)
    if (vectorEnabled) revisions.set(obs, idx.watchRevision(obs.id))
    count++
  }
  if (count > 0 && options.schedulePersistence !== false) scheduleIndexSave()
  const pending: VectorBackfillJob[] = []
  const flush = async (): Promise<void> => {
    if (pending.length === 0) return
    await vectorIndexAddBatchGuarded(pending, options.target)
    pending.length = 0
  }
  const enqueue = async (job: VectorBackfillJob): Promise<void> => {
    pending.push(job)
    if (pending.length >= batchSize) await flush()
  }
  try {
    for (const memory of currentMemoryHeads(memories)) {
      const revision = revisions.get(memory)
      if (!revision?.isCurrent()) continue
      await enqueue({
        id: memory.id, revision,
        sessionId: memory.sessionIds?.[0] ?? 'memory',
        text: observationEmbedText({ title: memory.title, narrative: memory.content, concepts: memory.concepts }),
        context: { kind: "memory", logId: memory.id },
      })
    }
    for (const obs of observations) {
      const revision = revisions.get(obs)
      if (!revision?.isCurrent()) continue
      await enqueue({
        id: obs.id, revision, sessionId: obs.sessionId,
        text: observationEmbedText(obs),
        context: { kind: "observation", logId: obs.id },
      })
    }
    await flush()
    if (count > 0 && vectorEnabled && options.schedulePersistence !== false) scheduleIndexSave()
  } finally {
    for (const revision of revisions.values()) revision.release()
  }
  return count
}

export function rebuildIndex(kv: StateKV, options: { reuseVectors?: boolean; signal?: AbortSignal } = {}): Promise<number> {
  if (!rebuildPromise) {
    rebuildPromise = withKeyedLock(REBUILD_LOCK, () => buildIndexCandidate(kv, options)).finally(() => { rebuildPromise = null });
  }
  return rebuildPromise;
}

async function buildIndexCandidate(kv: StateKV, options: { reuseVectors?: boolean; signal?: AbortSignal }): Promise<number> {
  stopKeywordRebuildRetry();
  const live = getSearchIndex();
  const liveVector = vectorIndex;
  const provider = currentEmbeddingProvider;
  const keyword = new SearchIndex();
  const vector = liveVector ? new VectorIndex() : null;
  const keywordChanges = live.captureChanges();
  let vectorChanges: ReturnType<VectorIndex["captureChanges"]> | undefined;
  try {
    vectorChanges = liveVector?.captureChanges();
    options.signal?.throwIfAborted();
    const memories = await collectAll<Memory>(kv, KV.memories);
    const sessions = await collectAll<Session>(kv, KV.sessions);
    let indexed = 0;
    const target = { keyword, vector, provider: options.reuseVectors ? null : provider };
    for (let batch = 0; batch < sessions.length; batch += 10) {
      const rows = await Promise.all(sessions.slice(batch, batch + 10).map(session =>
        collectAll<CompressedObservation>(kv, KV.observations(session.id))));
      indexed += await indexRecords(rows.flat(), [], { schedulePersistence: false, target });
    }
    indexed += await indexRecords([], memories, { schedulePersistence: false, target });
    options.signal?.throwIfAborted();
    if (vectorIndex !== liveVector || currentEmbeddingProvider !== provider) throw new Error("Search configuration changed during rebuild");
    keywordChanges.applyTo(keyword);
    if (vector && options.reuseVectors) liveVector!.copyMatchingTo(vector, id => keyword.has(id));
    if (vector) vectorChanges?.applyTo(vector, id => keyword.has(id));
    keywordChanges.stop(); vectorChanges?.stop();
    live.restoreFrom(keyword);
    if (liveVector && vector) liveVector.restoreFrom(vector);
    memoryIndexReady = true;
    scheduleIndexSave();
    return indexed;
  } finally { keywordChanges.stop(); vectorChanges?.stop(); }
}

export function vectorBacklogPauseReason(result: VectorBacklogResult, deferred: number): string {
  if (result.complete) return "The finished backfill could not be saved to the vector checkpoint."
  if (result.failed > 0) return `${result.failed} documents did not get a vector in the last run: the embedding provider returned none, or the vector could not be stored. Check the server log.`
  if (deferred > 0) {
    return `This start reached its limit of ${getVectorBackfillMax()} documents (AGENTMEMORY_VECTOR_BACKFILL_MAX) and ${result.remaining} documents are left. ` +
      "Run agentmemory stop, then start it again, to embed the next batch. Starting the CLI while the daemon is running does not restart the worker."
  }
  return `${result.remaining} documents changed or were skipped while the run was in progress.`
}

export function registerSearchFunction(sdk: IIIClient, kv: StateKV, signal?: AbortSignal): void {
  sdk.registerFunction(
    'mem::search',
    async (data: {
      query: string
      targetLayer?: SearchLayer
      limit?: number
      project?: string
      cwd?: string
      format?: string
      token_budget?: number
      agentId?: string
      callerAgentId?: string
      trackAccess?: boolean
      sourceKind?: "user" | "assistant"
      searchMode?: "keyword" | "hybrid"
      retrievalPolicy?: "automatic"
    }) => {
      const idx = getSearchIndex()

      // Input validation / normalization.
      if (typeof data?.query !== 'string' || !data.query.trim()) {
        throw new Error('mem::search: query must be a non-empty string')
      }
      const query = data.query.trim()
      if (data.targetLayer !== undefined && !isSearchLayer(data.targetLayer)) throw Error("mem::search: invalid targetLayer")
      const targetLayer = data.targetLayer ?? "all"
      if (data.retrievalPolicy !== undefined && data.retrievalPolicy !== "automatic") throw new Error("mem::search: retrievalPolicy must be automatic")
      const retrieval: Record<string, string> | undefined = data.retrievalPolicy === "automatic"
        ? { keyword: "available", vector: "not-requested", graph: "skipped-automatic" } : undefined
      if (data.searchMode !== undefined && !["keyword", "hybrid"].includes(data.searchMode)) {
        throw new Error('mem::search: searchMode must be keyword or hybrid')
      }
      if (data.sourceKind !== undefined && !["user", "assistant"].includes(data.sourceKind)) {
        throw new Error('mem::search: sourceKind must be user or assistant')
      }
      const MAX_LIMIT = 100
      let effectiveLimit = 20
      if (data.limit !== undefined) {
        if (!Number.isInteger(data.limit) || data.limit < 1) {
          throw new Error('mem::search: limit must be a positive integer')
        }
        effectiveLimit = Math.min(data.limit, MAX_LIMIT)
      }
      const requestedProject = typeof data.project === 'string' && data.project.trim().length > 0 ? data.project.trim() : undefined
      const projectFilter = requestedProject === '*' ? undefined : requestedProject
      const cwdFilter = typeof data.cwd === 'string' && data.cwd.trim().length > 0 ? data.cwd.trim() : undefined
      // #817: agent-scope isolation. mem::search backs REST /search,
      // memory_recall and recall_context. Without filtering here a
      // worker booted with AGENT_ID=B + AGENTMEMORY_AGENT_SCOPE=isolated
      // could read A's memories — the cross-agent leak the issue
      // documented. Mirrors the smart-search pattern: wildcard "*"
      // bypasses, explicit agentId pins, isolated mode falls back to
      // the worker's own AGENT_ID.
      //
      // Fail-closed: if isolated mode is on AND no explicit agentId
      // is given AND env AGENT_ID is unset, refuse the call rather
      // than silently dropping the filter. Allowing the call through
      // with filterAgentId=undefined is the same leak this fix is
      // supposed to close.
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
          "mem::search: AGENTMEMORY_AGENT_SCOPE=isolated is set but no " +
            "agent id is available (env AGENT_ID unset and no explicit " +
            "agentId in the call). Refusing to read cross-agent rows. " +
            'Pass agentId: "*" to opt in to a wildcard read.',
        );
      }
      const format = typeof data.format === 'string' ? data.format : 'full'
      if (!['full', 'compact', 'narrative'].includes(format)) {
        throw new Error("mem::search: format must be one of 'full', 'compact', or 'narrative'")
      }
      let tokenBudget: number | undefined
      if (data.token_budget !== undefined) {
        if (!Number.isInteger(data.token_budget) || data.token_budget < 1) {
          throw new Error('mem::search: token_budget must be a positive integer')
        }
        tokenBudget = data.token_budget
      }

      if (idx.size === 0 && !retrieval) {
        await rebuildKeywordIndex(kv, undefined, signal).catch(error => logger.warn("Index rebuild failed", {
          error: error instanceof Error ? error.message : String(error),
        }));
      }

      if (retrieval && (idx.size === 0 || !memoryIndexReady)) retrieval.keyword = "index-not-ready"
      const scoped = Boolean(projectFilter || cwdFilter || filterAgentId || data.sourceKind || targetLayer !== "all")
      const boundedManual = scoped && !retrieval
      const selection = createSearchCandidateSelection(kv, { project: projectFilter, cwd: cwdFilter, agentId: filterAgentId, sourceKind: data.sourceKind, targetLayer, candidateBudget: boundedManual ? 1000 : undefined })
      type Hit = { obsId: string; sessionId: string; score: number; layer?: SearchResultLayer }
      let results: Hit[] = []
      const keywordResults = async () => {
        if (!boundedManual) return selection.select(idx.search(query, idx.size, targetLayer), effectiveLimit)
        for (let depth = 100;; depth = Math.min(1000, depth * 2)) {
          const candidates = idx.search(query, depth, targetLayer)
          const selected = await selection.select(candidates, effectiveLimit)
          if (selected.length >= effectiveLimit || candidates.length < depth || depth >= 1000) return selected
        }
      }
      if (retrieval && !hybridRanker && data.searchMode !== "keyword") {
        retrieval.vector = !vectorIndex && !currentEmbeddingProvider ? "disabled" : "unavailable"
      }
      if (hybridRanker && data.searchMode !== "keyword") {
        const request: HybridSearchRequest = {}
        let fallbackOnEmpty = !retrieval
        const policy = retrieval ? { maxVectorScan: 4096, channels: retrieval } : undefined
        // The bounded automatic hook uses a single ranking call. An interactive
        // scoped query can refill its page when foreign or hidden hits used it up.
        for (let depth = boundedManual ? 100 : effectiveLimit;; depth = Math.min(1000, depth * 2)) {
          request.candidateCount = undefined
          let batch: Hit[]
          try {
            const ranked = await hybridRanker(query, depth, selection, policy, targetLayer, request)
            if (ranked.length || (request.candidateCount ?? 0) > 0) fallbackOnEmpty = false
            batch = ranked.slice(0, depth).map(r => ({ obsId: r.observation.id, sessionId: r.sessionId, score: r.combinedScore, layer: r.layer }))
          } catch (error) {
            fallbackOnEmpty = false
            if (retrieval) retrieval.vector = !vectorIndex && !currentEmbeddingProvider ? "disabled" : "failed"
            logger.warn("Hybrid ranking failed", { error: error instanceof Error ? error.message : String(error) })
            if (!results.length) results = await keywordResults()
            break
          }
          results = await selection.select(batch, effectiveLimit)
          if (!scoped || retrieval || results.length >= effectiveLimit || (request.candidateCount ?? batch.length) < depth || depth >= 1000) break
        }
        if (fallbackOnEmpty && !results.length) results = await keywordResults()
      } else {
        results = await keywordResults()
      }

      const enriched: SearchResult[] = []
      for (let offset = 0; offset < results.length && enriched.length < effectiveLimit; offset += 8) {
        const batch = results.slice(offset, offset + 8)
        const resolved = await Promise.all(batch.map(r => selection.resolve(r)))
        for (let i = 0; i < batch.length && enriched.length < effectiveLimit; i++) {
          const canonical = resolved[i]
          if (!canonical) continue
          const layer = canonical.layer;
          if (targetLayer !== "all" && layer !== targetLayer) continue
          enriched.push({
            observation: canonical.observation,
            layer,
            score: batch[i].score,
            sessionId: canonical.observation.sessionId,
            ...(canonical.project ? { project: canonical.project } : {}),
          })
        }
      }

      const response = buildRecallResponse(enriched, format as RecallFormat, tokenBudget)
      if (data.trackAccess !== false) {
        void recordAccessBatch(kv, response.results.map(r => "observation" in r ? r.observation.id : r.obsId))
      }
      return retrieval ? { ...response, retrieval } : response
    }
  )
}
