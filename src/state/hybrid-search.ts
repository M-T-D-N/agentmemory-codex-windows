import { SearchIndex } from "./search-index.js";
import type { SearchLayer } from "./search-layer.js";
import { VectorIndex } from "./vector-index.js";
import type {
  EmbeddingProvider,
  HybridSearchResult,
  CompressedObservation,
  Memory,
  QueryExpansion,
} from "../types.js";
import { memoryToObservation } from "./memory-utils.js";
import type { StateKV } from "./kv.js";
import { KV } from "./schema.js";
import {
  GraphRetrieval,
  type GraphRetrievalResult,
  type GraphQuery,
  type GraphObservationAuthorization,
} from "../functions/graph-retrieval.js";
import { extractEntitiesFromQuery } from "../functions/query-expansion.js";
import { rerank } from "./reranker.js";
import { logger } from "../logger.js";

import type { SearchCandidateSelection } from "../functions/search-candidates.js";

export interface AutomaticRetrievalPolicy {
  maxVectorScan: number;
  channels: Record<string, string>;
}
type SearchArgs =
  | [selection?: SearchCandidateSelection, policy?: AutomaticRetrievalPolicy, targetLayer?: SearchLayer, request?: HybridSearchRequest]
  | [targetLayer?: SearchLayer, authorizeGraph?: GraphObservationAuthorization, request?: HybridSearchRequest];
interface GraphAttempt {
  query: GraphQuery;
  deadline?: number;
  used: boolean;
}
const RRF_K = 60;
const GRAPH_BUDGET_MS = 500;
const MIN_FUSION_POOL = 40;

export interface HybridSearchRequest {
  embedding?: { query: string; value: Promise<Float32Array> };
  candidateCount?: number;
}

export class HybridSearch {
  private graphRetrieval: GraphRetrieval;
  private lastGraphTimeoutWarningAt = -Infinity;

  constructor(
    private bm25: SearchIndex,
    private vector: VectorIndex | null,
    private embeddingProvider: EmbeddingProvider | null,
    private kv: StateKV,
    private bm25Weight = 0.4,
    private vectorWeight = 0.6,
    private graphWeight = 0.3,
    private rerankEnabled = process.env.RERANK_ENABLED === "true",
  ) {
    this.graphRetrieval = new GraphRetrieval(kv, (id) => this.bm25.layerOf(id), (id) => this.bm25.sessionOf(id));
  }

  async search(query: string, limit = 20, ...args: SearchArgs): Promise<HybridSearchResult[]> {
    const [first, second, third, last] = args;
    const selection = typeof first === "object" ? first : undefined;
    const policy = typeof second === "object" ? second : undefined;
    const authorize = typeof second === "function" ? second : undefined;
    const layer = typeof first === "string" ? first : typeof third === "string" ? third : "all";
    const request = (typeof third === "object" ? third : last) ?? {};
    const graph = !policy && this.graphWeight > 0
      ? { query: this.graphRetrieval.createQuery(authorize, selection?.graphScope ?? { project: selection?.project }, "after-fusion"), used: false }
      : undefined;
    const rank = (attempt?: GraphAttempt) =>
      this.tripleStreamSearch(query, limit, layer, attempt, undefined, true, request, selection, policy);
    const rows = await rank(graph);
    return await this.needsGraphFreeRanking(graph) ? rank() : rows;
  }

  private async withinGraphBudget<T>(attempt: GraphAttempt, work: () => Promise<T>, fallback: T): Promise<T> {
    const deadline = attempt.deadline ??= Date.now() + GRAPH_BUDGET_MS;
    const remaining = deadline - Date.now();
    if (remaining <= 0) { attempt.query.cancel(); return fallback; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([work(), new Promise<T>(resolve => {
        timer = setTimeout(() => {
          attempt.query.cancel();
          if (Date.now() - this.lastGraphTimeoutWarningAt >= 60_000) {
            this.lastGraphTimeoutWarningAt = Date.now();
            logger.warn("Graph enrichment exceeded its budget; returning keyword and vector results", { budgetMs: GRAPH_BUDGET_MS });
          }
          resolve(fallback);
        }, remaining);
      })]);
    } catch { return fallback; } finally { clearTimeout(timer); }
  }

  private async needsGraphFreeRanking(attempt?: GraphAttempt): Promise<boolean> {
    return !!attempt?.used && !await this.withinGraphBudget(attempt, () => attempt.query.isCurrent(), false);
  }

  async searchWithExpansion(
    query: string,
    limit: number,
    expansion: QueryExpansion,
    targetLayer: SearchLayer = "all",
    authorizeGraph?: GraphObservationAuthorization,
  ): Promise<HybridSearchResult[]> {
    const allQueries = [
      query,
      ...expansion.reformulations,
      ...expansion.temporalConcretizations,
    ];

    const allEntities = [
      ...expansion.entityExtractions,
      ...extractEntitiesFromQuery(query),
    ];

    const graph = this.graphWeight > 0 ? { query: this.graphRetrieval.createQuery(authorizeGraph, undefined, "after-fusion"), used: false } : undefined;
    const requests: HybridSearchRequest[] = allQueries.map(() => ({}));
    const rank = async (attempt?: GraphAttempt) => {
    const retrievalLimit = this.rerankEnabled ? Math.max(limit, 20) : limit;
    const resultSets = await Promise.all(
      allQueries.map((q, i) => this.tripleStreamSearch(q, retrievalLimit, targetLayer, attempt, allEntities, false,
        requests[i], undefined, undefined, expansion.entityExtractions.length > 0)),
    );

    const merged = new Map<string, HybridSearchResult>();
    for (const results of resultSets) {
      for (const r of results) {
        const existing = merged.get(r.observation.id);
        if (!existing || r.combinedScore > existing.combinedScore) {
          merged.set(r.observation.id, r);
        }
      }
    }

    const combined = Array.from(merged.values())
      .sort(
        (a, b) =>
          b.combinedScore - a.combinedScore ||
          (a.observation.id < b.observation.id ? -1 : a.observation.id > b.observation.id ? 1 : 0),
      );
    return this.rerankResults(query, combined, limit);
    };
    const rows = await rank(graph);
    return await this.needsGraphFreeRanking(graph) ? rank() : rows;
  }

  private async tripleStreamSearch(
    query: string,
    limit: number,
    targetLayer: SearchLayer,
    attempt?: GraphAttempt,
    entityHints?: string[],
    applyReranking = true,
    request?: HybridSearchRequest,
    selection?: SearchCandidateSelection,
    policy?: AutomaticRetrievalPolicy,
    hasExplicitEntityHints = false,
  ): Promise<HybridSearchResult[]> {
    const retrievalLimit = this.rerankEnabled ? Math.max(limit, 20) : limit;
    const poolLimit = Math.max(retrievalLimit * 2, MIN_FUSION_POOL);
    const fetchDepth = Math.max(poolLimit, limit * 5, 50);
    const candidates = this.bm25.search(query, selection ? this.bm25.size : poolLimit, targetLayer);
    const vectorEligible = !!(this.vector && this.embeddingProvider && this.vector.size > 0);
    const entities = entityHints?.length ? entityHints : extractEntitiesFromQuery(query);
    const keywordDepth = selection?.resolve && !vectorEligible && (!attempt || entities.length === 0) && (policy || !this.rerankEnabled)
      ? limit : fetchDepth;
    const bm25Results = selection ? await selection.select(candidates, keywordDepth) : candidates;
    if (policy) {
      policy.channels.graph = "skipped-automatic";
      policy.channels.vector = !this.vector && !this.embeddingProvider ? "disabled" : !vectorEligible ? "unavailable"
        : this.vector!.size > policy.maxVectorScan ? "skipped-scan-bound" : "available";
    }

    let vectorResults: Array<{
      obsId: string;
      sessionId: string;
      score: number;
    }> = [];
    let queryEmbedding: Float32Array | null = null;

    if (this.vector && this.embeddingProvider && this.vector.size > 0 && (!policy || this.vector.size <= policy.maxVectorScan)) {
      try {
        if (request) {
          if (!request.embedding || request.embedding.query !== query) {
            request.embedding = { query, value: this.embeddingProvider.embed(query) };
          }
          const embedding = request.embedding;
          try {
            queryEmbedding = await embedding.value;
          } catch (error) {
            if (request.embedding === embedding) request.embedding = undefined;
            throw error;
          }
        } else {
          queryEmbedding = await this.embeddingProvider.embed(query);
        }
        vectorResults = this.vector.search(queryEmbedding, selection ? this.vector.size : poolLimit, targetLayer, (id) => this.bm25.layerOf(id));
      } catch {
        if (policy) policy.channels.vector = "failed";
      }
    }

    if (selection) vectorResults = await selection.select(vectorResults, fetchDepth);
    const seeds = vectorResults.slice(0, 5).map(row => row.obsId);
    const [entityHits, expansionHits] = attempt && (entities.length || seeds.length)
      ? await this.withinGraphBudget(attempt, () => Promise.all([
          entities.length ? attempt.query.searchByEntities(entities, 2, retrievalLimit, targetLayer) : Promise.resolve([]),
          seeds.length ? attempt.query.expandFromChunks(seeds, 1, 5, targetLayer) : Promise.resolve([]),
        ]), [[], []] as [GraphRetrievalResult[], GraphRetrievalResult[]])
      : [[], []];
    const direct = selection ? await selection.select(entityHits, retrievalLimit) : entityHits;
    const expanded = selection ? await selection.select(expansionHits, 5) : expansionHits;
    const queryTerms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}_./\\-]+/gu) ?? [])];
    const entityTerms = new Set(entities.flatMap(entity =>
      entity.toLowerCase().match(/[\p{L}\p{N}_./\\-]+/gu) ?? []));
    const entityCoverage = queryTerms.length > 0
      ? queryTerms.filter(term => entityTerms.has(term)).length / queryTerms.length : 0;
    const graphQueryWeight = this.graphWeight * (
      expanded.length > 0 || hasExplicitEntityHints ? 1 : entityCoverage
    );
    const graphResults = graphQueryWeight > 0 ? [...direct, ...expanded] : [];
    if (attempt && graphResults.length) attempt.used = true;
    const scores = new Map<
      string,
      {
        bm25Rank: number;
        vectorRank: number;
        graphRank: number;
        sessionId: string;
        bm25Score: number;
        vectorScore: number;
        graphScore: number;
        graphContext?: string;
      }
    >();

    bm25Results.forEach((r, i) => {
      scores.set(r.obsId, {
        bm25Rank: i + 1,
        vectorRank: Infinity,
        graphRank: Infinity,
        sessionId: r.sessionId,
        bm25Score: r.score,
        vectorScore: 0,
        graphScore: 0,
      });
    });

    vectorResults.forEach((r, i) => {
      const existing = scores.get(r.obsId);
      if (existing) {
        existing.vectorRank = i + 1;
        existing.vectorScore = r.score;
      } else {
        scores.set(r.obsId, {
          bm25Rank: Infinity,
          vectorRank: i + 1,
          graphRank: Infinity,
          sessionId: r.sessionId,
          bm25Score: 0,
          vectorScore: r.score,
          graphScore: 0,
        });
      }
    });

    graphResults.forEach((r, i) => {
      const existing = scores.get(r.obsId);
      if (existing) {
        existing.graphRank = Math.min(existing.graphRank, i + 1);
        existing.graphScore = Math.max(existing.graphScore, r.score);
        if (r.graphContext && !existing.graphContext) {
          existing.graphContext = r.graphContext;
        }
      } else {
        scores.set(r.obsId, {
          bm25Rank: Infinity,
          vectorRank: Infinity,
          graphRank: i + 1,
          sessionId: r.sessionId || this.bm25.sessionOf(r.obsId) || "",
          bm25Score: 0,
          vectorScore: 0,
          graphScore: r.score,
          graphContext: r.graphContext,
        });
      }
    });

    // Normalize once per query by the best attainable weighted score over
    // the streams that produced results, so configured stream weights
    // survive for single-stream hits and a silent stream carries no penalty.
    const AGREEMENT_BONUS = 0.05;
    const activeWeight =
      (bm25Results.length > 0 ? this.bm25Weight : 0) +
      (vectorResults.length > 0 ? this.vectorWeight : 0) +
      (graphResults.length > 0 ? graphQueryWeight : 0);
    const maxAttainable = activeWeight * (1 / (RRF_K + 1));
    const ranked = Array.from(scores.entries()).map(([obsId, s]) => {
      const wB = Number.isFinite(s.bm25Rank) ? this.bm25Weight : 0;
      const wV = Number.isFinite(s.vectorRank) ? this.vectorWeight : 0;
      const wG = Number.isFinite(s.graphRank) ? graphQueryWeight : 0;
      const matchedStreams =
        (wB > 0 ? 1 : 0) + (wV > 0 ? 1 : 0) + (wG > 0 ? 1 : 0);
      const weighted =
        wB * (1 / (RRF_K + s.bm25Rank)) +
        wV * (1 / (RRF_K + s.vectorRank)) +
        wG * (1 / (RRF_K + s.graphRank));
      const rrf = maxAttainable > 0 ? weighted / maxAttainable : 0;
      return {
        obsId,
        s,
        combinedScore: rrf * (1 + AGREEMENT_BONUS * (matchedStreams - 1)),
        minRank: Math.min(s.bm25Rank, s.vectorRank, s.graphRank),
      };
    });

    ranked.sort(
      (a, b) =>
        b.combinedScore - a.combinedScore ||
        a.minRank - b.minRank ||
        (a.obsId < b.obsId ? -1 : a.obsId > b.obsId ? 1 : 0),
    );
    const combined = ranked.map(({ obsId, s, combinedScore }) => ({
      obsId,
      sessionId: s.sessionId,
      bm25Score: s.bm25Score,
      vectorScore: s.vectorScore,
      graphScore: s.graphScore,
      graphContext: s.graphContext,
      combinedScore,
    }));

    if (request) request.candidateCount = combined.length;
    const retrievalDepth = Math.max(limit, 20);
    const enriched = await this.enrichResults(combined, policy || selection && !this.rerankEnabled ? limit : retrievalDepth, selection);

    return applyReranking && !policy ? this.rerankResults(query, enriched, limit) : enriched.slice(0, limit);
  }

  private async rerankResults(query: string, results: HybridSearchResult[], limit: number): Promise<HybridSearchResult[]> {
    if (this.rerankEnabled && results.length > 1) {
      try {
        const head = await rerank(query, results.slice(0, 20), 20);
        return [...head, ...results.slice(20)].slice(0, limit);
      } catch {
        return results.slice(0, limit);
      }
    }
    return results.slice(0, limit);
  }

  private async enrichResults(
    results: Array<{
      obsId: string;
      sessionId: string;
      bm25Score: number;
      vectorScore: number;
      graphScore: number;
      combinedScore: number;
      graphContext?: string;
    }>,
    limit: number,
    selection?: SearchCandidateSelection,
  ): Promise<HybridSearchResult[]> {
    const enriched: HybridSearchResult[] = [];
    let next = 0;
    while (next < results.length && enriched.length < limit) {
      const batch = results.slice(next, next + Math.min(8, limit - enriched.length));
      next += batch.length;
      enriched.push(...(await this.enrichBatch(batch, selection)));
    }
    return enriched.slice(0, limit);
  }

  private async enrichBatch(
    sliced: Array<{
      obsId: string;
      sessionId: string;
      bm25Score: number;
      vectorScore: number;
      graphScore: number;
      combinedScore: number;
      graphContext?: string;
    }>,
    selection?: SearchCandidateSelection,
  ): Promise<HybridSearchResult[]> {
    const observations = await Promise.all(
      sliced.map(async (r) => {
        if (selection?.resolve) return selection.resolve(r);
        const obs = await this.kv
          .get<CompressedObservation>(KV.observations(r.sessionId), r.obsId)
          .catch(() => null);
        if (obs) return { observation: obs, layer: "observation" as const };
        // Fallback: indexed entry may originate from mem::remember, which
        // writes to KV.memories with a synthetic sessionId ("memory" or the
        // memory's first associated session). Coerce the Memory record into
        // a CompressedObservation so search/recall surface saved memories.
        const mem = await this.kv
          .get<Memory>(KV.memories, r.obsId)
          .catch(() => null);
        return mem && mem.isLatest !== false ? { observation: memoryToObservation(mem), layer: "memory" as const } : null;
      }),
    );
    const enriched: HybridSearchResult[] = [];
    for (let i = 0; i < sliced.length; i++) {
      const resolved = observations[i];
      if (resolved) {
        enriched.push({
          observation: resolved.observation,
          layer: resolved.layer,
          bm25Score: sliced[i].bm25Score,
          vectorScore: sliced[i].vectorScore,
          graphScore: sliced[i].graphScore,
          combinedScore: sliced[i].combinedScore,
          sessionId: resolved.observation.sessionId,
          graphContext: sliced[i].graphContext,
        });
      }
    }
    return enriched;
  }
}
