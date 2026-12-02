import type { CompressedObservation, GraphNode, GraphEdge, Memory, Session } from "../types.js";
import { matchesSearchLayer, type SearchLayer, type SearchLayerResolver, type SearchResultLayer } from "../state/search-layer.js";
import { KV } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";
import { readObservationSession } from "../state/obs-index.js";
import { openArchiveRead } from "./archive-keyed-read.js";
import {
  isExcludedCodexAmbientSession, observationSourceKind, sanitizeCodexAmbientObservation, visibleMemoryOrigin, MAX_MEMORY_ORIGIN_SESSIONS,
} from "./observation-visibility.js";
import { memoryToObservation } from "../state/memory-utils.js";
import { createGraphIndexReader, getGraphIndexStatus, graphEdgeLookupKey, normalizeGraphIndexText, type GraphIndexReader, GraphValueTooLarge } from "../state/graph-retrieval-index.js";

export interface GraphRetrievalResult {
  obsId: string;
  sessionId: string;
  score: number;
  graphContext: string;
  pathLength: number;
}

export type GraphObservationAuthorization = (
  record: CompressedObservation | Memory,
  sessionId: string,
  read: GraphIndexReader["read"],
) => boolean | Promise<boolean>;

export type GraphQueryDiagnostic = { status: string; truncated: boolean; reason?: string };

type Evidence = { observation: CompressedObservation; layer: SearchResultLayer };
type Path = Array<{ node: GraphNode; edge?: GraphEdge }>;
type SourceAddress = { obsId: string; sessionId: string; layer: SearchResultLayer };
type Candidate = {
  result: Pick<GraphRetrievalResult, "obsId" | "score" | "pathLength">;
  path: Path;
  source?: SourceAddress;
  seedIds?: readonly string[];
};
type ReadReserve = { reads: number; bytes: number };
type RowKind = "node" | "edge" | "history";

export interface GraphRetrievalScope {
  project?: string;
  cwd?: string;
  agentId?: string;
  sourceKind?: "user" | "assistant";
}

class VisibilityBudgetExceeded extends Error {}

function rowProject(row: GraphNode | GraphEdge): string | undefined {
  const project = row.project ?? row.properties?.project;
  return typeof project === "string" && project ? project : undefined;
}

function sourceAddress(evidence: Evidence): SourceAddress {
  return { obsId: evidence.observation.id, sessionId: evidence.observation.sessionId, layer: evidence.layer };
}
const MAX_START_NODES = 25;
const MAX_CANDIDATES = 128;
const MAX_STATES = 512;
const MAX_EDGES = 1024;
const MAX_EVIDENCE = 256;
const MAX_OPERATIONS = 32;
const MAX_RESULTS = 32;
const FINAL_EVIDENCE_READS = 64;

function compareText(a: string, b: string): number { return a === b ? 0 : a < b ? -1 : 1; }
function nodeNames(node: GraphNode): string[] {
  return [node.name, ...(node.aliases ?? [])].map(normalizeGraphIndexText).filter(Boolean);
}

export class GraphRetrieval {
  constructor(
    private kv: StateKV,
    private resolveLayer?: SearchLayerResolver,
    private sessionOf?: (id: string) => string | undefined,
  ) {}

  createQuery(authorize?: GraphObservationAuthorization, scope?: GraphRetrievalScope, revisionCheck: "per-operation" | "after-fusion" = "per-operation"): GraphQuery {
    return new GraphQuery(this.kv, this.resolveLayer, this.sessionOf, authorize, scope, revisionCheck);
  }

  searchByEntities(...args: Parameters<GraphQuery["searchByEntities"]>): Promise<GraphRetrievalResult[]> {
    return this.createQuery().searchByEntities(...args);
  }
  expandFromChunks(...args: Parameters<GraphQuery["expandFromChunks"]>): Promise<GraphRetrievalResult[]> {
    return this.createQuery().expandFromChunks(...args);
  }
  temporalQuery(...args: Parameters<GraphQuery["temporalQuery"]>): ReturnType<GraphQuery["temporalQuery"]> {
    return this.createQuery().temporalQuery(...args);
  }
}

export class GraphQuery {
  private controller = new AbortController();
  private reader?: Promise<GraphIndexReader | null>;
  private evidence = new Map<string, Promise<Evidence | null>>();
  private sessions = new Map<string, Promise<Session | null>>();
  private discoveryMarkers = new Map<string, Promise<unknown>>();
  private canonical = new Map<string, Promise<GraphNode | GraphEdge | null>>();
  private sourceSessions = new WeakMap<GraphNode | GraphEdge, readonly string[]>();
  private operations = new Map<string, Promise<GraphRetrievalResult[]>>();
  private states = 0;
  private edges = 0;
  private examinedEvidence = 0;
  private diagnostic: GraphQueryDiagnostic = { status: "idle", truncated: false };

  constructor(
    private kv: StateKV,
    private resolveLayer?: SearchLayerResolver,
    private sessionOf?: (id: string) => string | undefined,
    private authorize?: GraphObservationAuthorization,
    private scope: GraphRetrievalScope = {},
    private revisionCheck: "per-operation" | "after-fusion" = "per-operation",
  ) {}

  cancel(): void { this.controller.abort(); this.diagnostic = { ...this.diagnostic, status: "cancelled", truncated: true }; }
  diagnostics(): GraphQueryDiagnostic { return { ...this.diagnostic }; }

  private async load(): Promise<GraphIndexReader | null> {
    this.reader ??= createGraphIndexReader(this.kv, { signal: this.controller.signal }).then(async (reader) => {
      this.controller.signal.throwIfAborted();
      if (!reader) {
        const status = await getGraphIndexStatus(this.kv);
        this.controller.signal.throwIfAborted();
        this.diagnostic = { status: status?.pending || status?.batchPending ? "dirty" : status?.status ?? "needs-migration", truncated: false, reason: "Graph index is unavailable; run graph-index status for recovery instructions." };
      } else {
        this.diagnostic.status = "ready";
        this.diagnostic.truncated ||= reader.status.incompleteRecords > 0;
      }
      return reader;
    });
    this.controller.signal.throwIfAborted();
    return this.reader;
  }

  private truncated(): void { this.diagnostic.truncated = true; }

  async isCurrent(): Promise<boolean> {
    if (!this.reader || this.controller.signal.aborted) return false;
    const reader = await this.reader;
    if (!reader || this.controller.signal.aborted) return false;
    return await reader.finish() && !this.controller.signal.aborted;
  }

  private checkedRead(reader: GraphIndexReader, discovery = false, reserve?: ReadReserve): GraphIndexReader["read"] {
    return async <T>(scope: string, id: string): Promise<T | null> => {
      this.controller.signal.throwIfAborted();
      if ((discovery && reader.discoveryClosed) || reader.remainingReads <= Math.max(discovery ? FINAL_EVIDENCE_READS : 2, reserve?.reads ?? 0)) {
        this.truncated();
        throw new VisibilityBudgetExceeded("Reserved final graph checks");
      }
      let row = discovery && scope === KV.archiveStates ? this.discoveryMarkers.get(id) : undefined;
      if (!row) {
        row = reader.readFresh<T>(scope, id, Math.max(discovery ? 64 * 1024 : 0, reserve?.bytes ?? 0)).catch(error => {
          if (discovery && scope === KV.archiveStates) this.discoveryMarkers.delete(id);
          if (error instanceof GraphValueTooLarge) this.truncated();
          throw error;
        });
        if (discovery && scope === KV.archiveStates) this.discoveryMarkers.set(id, row);
      }
      const value = await row as T | null;
      this.controller.signal.throwIfAborted();
      if (reader.exhausted) {
        this.truncated();
        throw new VisibilityBudgetExceeded("Graph visibility read budget exhausted");
      }
      return value;
    };
  }

  private session(read: GraphIndexReader["read"], id: string, fresh: boolean): Promise<Session | null> {
    if (fresh) return read<Session>(KV.sessions, id);
    let value = this.sessions.get(id);
    if (!value) {
      value = read<Session>(KV.sessions, id).catch(error => { this.sessions.delete(id); throw error; });
      this.sessions.set(id, value);
    }
    return value;
  }

  private async sourceRecord(
    reader: GraphIndexReader, id: string, hints: readonly string[],
    fresh = false, prior?: SourceAddress, finalRead?: GraphIndexReader["read"],
  ): Promise<Evidence | null> {
    const read = finalRead ?? this.checkedRead(reader, !fresh);
    const hidden = openArchiveRead(this.kv, { get: read });
    const scope = this.scope;
    const indexed = prior ? undefined : await readObservationSession({ get: read }, id);
    const ranked = prior ? undefined : this.sessionOf?.(id);
    const layer = prior?.layer ?? this.resolveLayer?.(id, indexed ?? ranked ?? "");
    if (layer === "lesson" || layer === "insight") return null;

    if (layer !== "memory") {
      const locations = prior ? [prior.sessionId] : [...new Set([indexed, ranked, ...hints])];
      for (const sessionId of locations) {
        if (!sessionId || (hints.length && !hints.includes(sessionId))) continue;
        const record = await read<CompressedObservation>(KV.observations(sessionId), id);
        if (record?.id !== id || record.sessionId !== sessionId) continue;
        const session = await this.session(read, sessionId, fresh);
        if ((session && session.id !== sessionId) || isExcludedCodexAmbientSession(session) ||
            (scope.project && session?.project !== scope.project) ||
            (scope.cwd && session?.cwd !== scope.cwd) ||
            (record.project && session && record.project !== session.project) ||
            (scope.agentId && record.agentId !== scope.agentId) ||
            (scope.sourceKind && observationSourceKind(record) !== scope.sourceKind) ||
            await hidden({ kind: "observation", id, sessionId }, session?.project ?? record.project)) {
          if (prior || sessionId === indexed || sessionId === ranked) return null;
          continue;
        }
        const observation = sanitizeCodexAmbientObservation(record);
        if (!observation || (this.authorize && !await this.authorize(record, sessionId, read))) return null;
        return { observation, layer: "observation" };
      }
      if (layer === "observation") return null;
    }

    const record = await read<Memory>(KV.memories, id);
    if (!record || record.id !== id || record.isLatest === false || scope.sourceKind ||
        (scope.agentId && record.agentId !== scope.agentId)) return null;
    const observation = sanitizeCodexAmbientObservation(memoryToObservation(record));
    if (!observation || (prior && observation.sessionId !== prior.sessionId) ||
        (hints.length && (!record.sessionIds?.length || !hints.includes(observation.sessionId)))) return null;
    if ((record.sessionIds?.length ?? 0) > MAX_MEMORY_ORIGIN_SESSIONS) {
      this.truncated();
      return null;
    }
    const origin = await visibleMemoryOrigin(record, scope.project, id => this.session(read, id, fresh), true);
    if (!origin || (hints.length && !origin.session) || (scope.cwd && origin.session?.cwd !== scope.cwd) ||
        await hidden({ kind: "memory", id }, origin.project) ||
        (this.authorize && !await this.authorize(record, observation.sessionId, read))) return null;
    return { observation, layer: "memory" };
  }

  private source(reader: GraphIndexReader, id: string, row: GraphNode | GraphEdge): Promise<Evidence | null> {
    const hints = this.sourceSessions.get(row) ?? [];
    const key = JSON.stringify([id, hints]);
    let pending = this.evidence.get(key);
    if (!pending) {
      if (++this.examinedEvidence > MAX_EVIDENCE) {
        this.truncated();
        return Promise.resolve(null);
      }
      pending = this.sourceRecord(reader, id, hints).catch(error => {
        if (error instanceof VisibilityBudgetExceeded || error instanceof GraphValueTooLarge) return null;
        throw error;
      });
      this.evidence.set(key, pending);
    }
    return pending;
  }

  private async visibleRow<R extends GraphNode | GraphEdge>(
    reader: GraphIndexReader, kind: RowKind, row: R | null, fresh = false, reserve?: ReadReserve,
  ): Promise<R | null> {
    try {
      return await this.readVisibleRow(reader, kind, row, fresh, reserve);
    } catch (error) {
      if (!fresh && (error instanceof VisibilityBudgetExceeded || error instanceof GraphValueTooLarge)) { this.truncated(); return null; }
      throw error;
    }
  }

  private async readVisibleRow<R extends GraphNode | GraphEdge>(
    reader: GraphIndexReader, kind: RowKind, row: R | null, fresh: boolean, reserve?: ReadReserve,
  ): Promise<R | null> {
    if (!row || row.stale) return null;
    if ((!fresh && reader.remainingReads <= FINAL_EVIDENCE_READS + 3) ||
        !await reader.canReadCanonical(kind, row.id, fresh ? 1024 : 64 * 1024)) {
      this.truncated();
      return null;
    }
    const project = rowProject(row);
    if (this.scope.project && project && project !== this.scope.project) return null;
    if ("indexIncomplete" in row && row.indexIncomplete) this.truncated();
    const read = this.checkedRead(reader, !fresh, reserve);
    const scope = kind === "node" ? KV.graphNodes : kind === "edge" ? KV.graphEdges : KV.graphEdgeHistory;
    const key = JSON.stringify([scope, row.id]);
    let pending = fresh ? undefined : this.canonical.get(key);
    if (!pending) {
      pending = read<GraphNode | GraphEdge>(scope, row.id).catch(error => { this.canonical.delete(key); throw error; });
      if (!fresh) this.canonical.set(key, pending);
    }
    const raw = await pending;
    if (!raw || raw.id !== row.id || raw.stale || raw.type !== row.type || rowProject(raw) !== project ||
        !Array.isArray(raw.sourceObservationIds)) return null;
    if ("sourceNodeId" in row) {
      if (!("sourceNodeId" in raw) || raw.sourceNodeId !== row.sourceNodeId || raw.targetNodeId !== row.targetNodeId ||
          raw.weight !== row.weight || raw.isLatest !== row.isLatest || raw.reviewRetirement?.active) return null;
    } else if ("sourceNodeId" in raw || raw.name !== row.name) return null;
    const hidden = openArchiveRead(this.kv, { get: read });
    if (await hidden({ kind: kind === "node" ? "graph_node" : "graph_edge", id: row.id }, project)) return null;
    const hints = raw.sourceSessionIds ?? [];
    if (!Array.isArray(hints) || hints.some(id => typeof id !== "string" || !id)) return null;
    if (hints.length > MAX_EVIDENCE) this.truncated();
    const canonicalSources = new Set(raw.sourceObservationIds);
    if (!row.sourceObservationIds.every(id => canonicalSources.has(id))) return null;
    const verified = { ...row };
    this.sourceSessions.set(verified, hints.slice(0, MAX_EVIDENCE));
    return verified;
  }

  async visibleIndexedRecord<R extends GraphNode | GraphEdge>(reader: GraphIndexReader, row: R | null, kind: RowKind, reserve?: ReadReserve): Promise<R | null> {
    try {
      const verified = await this.visibleRow<R>(reader, kind, row, true, reserve);
      return verified && await this.backed(reader, verified, true, true, this.checkedRead(reader, false, reserve)) ? verified : null;
    } catch (error) {
      if (!(error instanceof VisibilityBudgetExceeded || error instanceof GraphValueTooLarge)) throw error;
      this.truncated();
      return null;
    }
  }

  async visibleTemporalEdges(reader: GraphIndexReader, entityId: string, kind: "edge" | "history", candidates: GraphEdge[], reserve: ReadReserve): Promise<GraphEdge[]> {
    const visible: GraphEdge[] = [];
    for (const candidate of candidates) {
      if (reader.remainingReads <= reserve.reads || reader.remainingBytes <= reserve.bytes) { this.truncated(); break; }
      const edge = await this.visibleIndexedRecord(reader, candidate, kind, reserve);
      if (!edge || (edge.sourceNodeId !== entityId && edge.targetNodeId !== entityId)) continue;
      const neighborId = edge.sourceNodeId === entityId ? edge.targetNodeId : edge.sourceNodeId;
      if (reader.remainingReads <= reserve.reads || reader.remainingBytes <= reserve.bytes) { this.truncated(); break; }
      if (await this.visibleIndexedRecord(reader, await reader.getNode(neighborId), "node", reserve)) visible.push(edge);
    }
    return visible;
  }

  private async backed(
    reader: GraphIndexReader, row: GraphNode | GraphEdge, fresh = false, allowUnsourced = false, finalRead?: GraphIndexReader["read"],
  ): Promise<boolean> {
    const hints = this.sourceSessions.get(row) ?? [];
    for (const id of row.sourceObservationIds) {
      try {
        if (fresh ? await this.sourceRecord(reader, id, hints, true, undefined, finalRead) : await this.source(reader, id, row)) return true;
      } catch (error) {
        if (!(error instanceof GraphValueTooLarge)) throw error;
        this.truncated();
      }
      if (reader.exhausted || (!fresh && reader.remainingReads <= FINAL_EVIDENCE_READS) || this.controller.signal.aborted) return false;
    }
    if (!allowUnsourced || row.sourceObservationIds.length || this.authorize ||
        this.scope.project || this.scope.cwd || this.scope.agentId || this.scope.sourceKind ||
        ("indexIncomplete" in row && row.indexIncomplete)) return false;
    if (!hints.length) return true;
    const read = finalRead ?? this.checkedRead(reader);
    for (const id of hints) {
      try {
        const session = await this.session(read, id, fresh);
        if (session?.id === id && !isExcludedCodexAmbientSession(session) && !await openArchiveRead(this.kv, { get: read })({ kind: "session", id }, session.project)) return true;
      } catch (error) {
        if (!(error instanceof GraphValueTooLarge)) throw error;
        this.truncated();
      }
    }
    return false;
  }

  private async finish(reader: GraphIndexReader, candidates: Candidate[], limit: number, layer: SearchLayer): Promise<GraphRetrievalResult[]> {
    const current: GraphRetrievalResult[] = [];
    const verified = new Map<string, Promise<GraphNode | GraphEdge | null>>();
    const backing = new Map<string, Promise<boolean>>();
    const sessions = new Map<string, Promise<unknown>>();
    const seeds = new Map<string, Promise<Evidence | null>>();
    const emitted = new Set<string>();
    const freshRead = this.checkedRead(reader);
    const read: GraphIndexReader["read"] = <T>(scope: string, key: string) => {
      if (scope !== KV.sessions) return freshRead<T>(scope, key);
      let row = sessions.get(key);
      if (!row) { row = freshRead(scope, key); sessions.set(key, row); }
      return row as Promise<T | null>;
    };
    const verify = async (kind: RowKind, row: GraphNode | GraphEdge, requireBacking: boolean) => {
      const key = JSON.stringify([kind, row.id]);
      let check = verified.get(key);
      if (!check) { check = this.visibleRow(reader, kind, row, true); verified.set(key, check); }
      const value = await check;
      if (!value || !requireBacking) return value;
      let proof = backing.get(key);
      if (!proof) { proof = this.backed(reader, value, true, false, read); backing.set(key, proof); }
      return await proof ? value : null;
    };
    for (const { result, path, source, seedIds } of candidates) {
      if (current.length >= limit) break;
      if (emitted.has(result.obsId)) continue;
      if (reader.exhausted || reader.remainingReads <= 2) { this.truncated(); break; }
      try {
        let last: GraphNode | GraphEdge | null = null;
        for (const [index, step] of path.entries()) {
          const isEnd = index === path.length - 1;
          const isSeed = index === 0 && seedIds !== undefined;
          const node = await verify("node", step.node, !isEnd && !isSeed);
          if (!node || (step.edge && !await verify("edge", step.edge, true))) {
            last = null;
            break;
          }
          if (isSeed) {
            const hints = this.sourceSessions.get(node) ?? [];
            let visibleSeed = false;
            for (const id of seedIds) {
              if (!node.sourceObservationIds.includes(id)) continue;
              const key = JSON.stringify([id, hints]);
              let proof = seeds.get(key);
              if (!proof) {
                proof = this.sourceRecord(reader, id, hints, true, undefined, read).catch(error => {
                  if (error instanceof GraphValueTooLarge) return null;
                  throw error;
                });
                seeds.set(key, proof);
              }
              if (await proof) { visibleSeed = true; break; }
            }
            if (!visibleSeed) { last = null; break; }
          }
          last = node;
        }
        if (!last?.sourceObservationIds.includes(result.obsId)) continue;
        const evidence = await this.sourceRecord(reader, result.obsId, this.sourceSessions.get(last) ?? [], true, source, read);
        if (evidence && matchesSearchLayer(result.obsId, evidence.observation.sessionId, layer, evidence.layer)) {
          emitted.add(result.obsId);
          current.push({ ...result, sessionId: evidence.observation.sessionId, graphContext: "[graph evidence] " + evidence.observation.title.slice(0, 512) });
        }
      } catch (error) {
        if (error instanceof GraphValueTooLarge) continue;
        if (!(error instanceof VisibilityBudgetExceeded)) throw error;
        break;
      }
    }
    if (candidates.length > MAX_RESULTS) this.truncated();
    if (this.revisionCheck === "per-operation" && !await this.isCurrent()) {
      this.diagnostic = { status: reader.finishReason ?? "cancelled", truncated: true,
        reason: reader.finishReason === "budget" ? "Graph read budget exhausted before revision confirmation." : "Graph changed during retrieval; graph enrichment was skipped." };
      return [];
    }
    return current;
  }

  private async append(
    reader: GraphIndexReader, path: Path, results: Map<string, Candidate>, excluded: Set<string>,
    score: number, pathLength: number, layer: SearchLayer, limit: number,
  ): Promise<void> {
    const node = path[path.length - 1].node;
    let accepted = 0;
    for (const id of node.sourceObservationIds) {
      if (accepted >= limit || ((reader.discoveryClosed || reader.remainingReads <= FINAL_EVIDENCE_READS) &&
          !this.evidence.has(JSON.stringify([id, this.sourceSessions.get(node) ?? []])))) {
        this.truncated();
        break;
      }
      if (excluded.has(id)) continue;
      const kept = results.get(id);
      if (kept && kept.result.score >= score) continue;
      const evidence = await this.source(reader, id, node);
      if (!evidence || !matchesSearchLayer(id, evidence.observation.sessionId, layer, evidence.layer)) continue;
      accepted++;
      results.delete(id);
      results.set(id, { path, source: sourceAddress(evidence), result: { obsId: id, score, pathLength } });
    }
  }

  private run(key: string, work: () => Promise<GraphRetrievalResult[]>): Promise<GraphRetrievalResult[]> {
    if (this.controller.signal.aborted) return Promise.reject(this.controller.signal.reason);
    const existing = this.operations.get(key);
    if (existing) return existing;
    if (this.operations.size >= MAX_OPERATIONS) { this.truncated(); return Promise.resolve([]); }
    const pending = work().catch((error) => {
      if (error instanceof VisibilityBudgetExceeded) return [];
      if (!this.controller.signal.aborted) this.diagnostic = { status: "unavailable", truncated: true, reason: "Graph index could not be read; graph enrichment was skipped." };
      throw error;
    });
    this.operations.set(key, pending);
    return pending;
  }

  async searchByEntities(entityNames: string[], maxDepth = 2, maxResults = 20, targetLayer: SearchLayer = "all"): Promise<GraphRetrievalResult[]> {
    if (entityNames.length > MAX_START_NODES || entityNames.some((name) => name.length > 512)) this.truncated();
    const names = [...new Set(entityNames.slice(0, MAX_START_NODES).map((name) => normalizeGraphIndexText(name.slice(0, 512).trim())).filter(Boolean))];
    maxResults = Number.isFinite(maxResults) ? Math.min(Math.trunc(maxResults), MAX_RESULTS) : 0;
    if (!names.length || maxResults <= 0) return [];
    return this.run(JSON.stringify(["entities", names, maxDepth, maxResults, targetLayer]), async () => {
      const reader = await this.load();
      if (!reader) return [];
      const selected = new Map<string, GraphNode>();
      const exactNames = new Set(names);
      const results = new Map<string, Candidate>();
      const excluded = new Set<string>();
      for (const name of names) {
        if (reader.remainingReads <= FINAL_EVIDENCE_READS) { this.truncated(); break; }
        const page = await reader.posting("name", name, { limit: MAX_START_NODES, reserveReads: FINAL_EVIDENCE_READS });
        if (page.cursor) this.truncated();
        for (const id of page.ids) {
          if (selected.size >= MAX_START_NODES || reader.remainingReads <= FINAL_EVIDENCE_READS) { this.truncated(); break; }
          const indexed = await reader.getNode(id);
          if (!indexed || !nodeNames(indexed).some(value => exactNames.has(value))) continue;
          const node = await this.visibleRow(reader, "node", indexed);
          if (node && await this.backed(reader, node)) selected.set(id, node);
        }
      }
      const order = (a: GraphNode, b: GraphNode) => compareText(normalizeGraphIndexText(a.name), normalizeGraphIndexText(b.name)) || compareText(a.id, b.id);
      const exactNodes = [...selected.values()].sort(order);
      for (const node of exactNodes) await this.append(reader, [{ node }], results, excluded, 1, 0, targetLayer, maxResults);
      const partialCandidates = new Map<string, GraphNode>();
      const examined = new Set<string>();
      for (const name of names) {
        if (selected.size >= MAX_START_NODES || reader.exhausted || reader.remainingReads <= FINAL_EVIDENCE_READS) break;
        const characters = [...new Set([...name].filter((value) => value.trim()))];
        if (characters.length > 16) this.truncated();
        for (const [position, character] of characters.slice(0, 16).entries()) {
          if (reader.remainingReads <= FINAL_EVIDENCE_READS || selected.size >= MAX_START_NODES) { this.truncated(); break; }
          const page = await reader.posting("character", character, { limit: position === 0 ? 2 * MAX_START_NODES : 16, reserveReads: FINAL_EVIDENCE_READS });
          if (page.cursor) this.truncated();
          for (const id of page.ids) {
            if (selected.has(id) || examined.has(id)) continue;
            if (examined.size >= MAX_CANDIDATES || reader.remainingReads <= FINAL_EVIDENCE_READS) { this.truncated(); break; }
            examined.add(id);
            const indexed = await reader.getNode(id);
            if (!indexed || !nodeNames(indexed).some(value => value.includes(name) || name.includes(value))) continue;
            partialCandidates.set(id, indexed);
          }
        }
      }
      const orderedPartials = [...partialCandidates.values()].sort(order);
      for (const indexed of orderedPartials) {
        if (selected.size >= MAX_START_NODES || reader.remainingReads <= FINAL_EVIDENCE_READS) { this.truncated(); break; }
        const node = await this.visibleRow(reader, "node", indexed);
        if (node && await this.backed(reader, node)) {
          selected.set(node.id, node);
          await this.append(reader, [{ node }], results, excluded, 1, 0, targetLayer, maxResults);
        }
      }
      const nodes = [...exactNodes, ...orderedPartials.map(node => selected.get(node.id)).filter((node): node is GraphNode => !!node)];
      for (const node of nodes) for (const id of node.sourceObservationIds) excluded.add(id);
      const paths: Array<{ path: Path; score: number }> = [];
      for (const node of nodes) {
        for (const path of await this.traverse(reader, node, maxDepth)) {
          const weights = path.slice(1).map((step) => step.edge!.weight);
          const score = weights.reduce((sum, weight) => sum + weight, 0) / weights.length / path.length;
          paths.push({ path, score });
        }
      }
      paths.sort((a, b) => b.score - a.score);
      for (const { path, score } of paths) {
        await this.append(reader, path, results, excluded, score, path.length, targetLayer, maxResults);
      }
      const ranked = [...results.values()].sort((a, b) => b.result.score - a.result.score);
      return this.finish(reader, ranked, maxResults, targetLayer);
    });
  }

  async expandFromChunks(obsIds: string[], maxDepth = 1, maxResults = 10, targetLayer: SearchLayer = "all"): Promise<GraphRetrievalResult[]> {
    maxResults = Number.isFinite(maxResults) ? Math.min(Math.trunc(maxResults), MAX_RESULTS) : 0;
    if (!obsIds.length || maxResults <= 0) return [];
    const ids = [...new Set(obsIds.slice(0, MAX_START_NODES))];
    return this.run(JSON.stringify(["chunks", ids, maxDepth, maxResults, targetLayer]), async () => {
      const reader = await this.load();
      if (!reader) return [];
      const nodes = new Map<string, GraphNode>();
      for (const id of ids) {
        if (reader.remainingReads <= FINAL_EVIDENCE_READS) { this.truncated(); break; }
        const page = await reader.posting("observation", id, { limit: MAX_START_NODES, reserveReads: FINAL_EVIDENCE_READS });
        if (page.cursor) this.truncated();
        for (const nodeId of page.ids) {
          if (reader.remainingReads <= FINAL_EVIDENCE_READS) { this.truncated(); break; }
          if (nodes.has(nodeId)) continue;
          const node = await reader.getNode(nodeId);
          if (!node?.sourceObservationIds.includes(id) || (this.scope.project && rowProject(node) && rowProject(node) !== this.scope.project)) continue;
          nodes.set(nodeId, node);
          if (nodes.size >= MAX_START_NODES) { this.truncated(); break; }
        }
        if (nodes.size >= MAX_START_NODES) break;
      }
      const results: Candidate[] = [];
      const excluded = new Set(ids);
      const paths: Array<{ path: Path; seedIds: string[] }> = [];
      for (const node of [...nodes.values()].sort((a, b) => compareText(a.id, b.id))) {
        const seedIds = ids.filter(id => node.sourceObservationIds.includes(id));
        for (const path of await this.traverse(reader, node, maxDepth, true)) {
          paths.push({ path, seedIds });
        }
      }
      paths.sort((a, b) => a.path.length - b.path.length);
      for (const { path, seedIds } of paths) {
        for (const obsId of path[path.length - 1].node.sourceObservationIds) {
          if (results.length >= MAX_EVIDENCE) { this.truncated(); break; }
          if (!excluded.has(obsId)) results.push({ seedIds, path, result: { obsId, score: 0.5 / (path.length + 1), pathLength: path.length } });
        }
        if (results.length >= MAX_EVIDENCE) break;
      }
      return this.finish(reader, results, maxResults, targetLayer);
    });
  }

  async temporalQuery(entityName: string, asOf?: string): Promise<{ entity: GraphNode | null; currentState: GraphEdge[]; history: GraphEdge[] }> {
    const empty = { entity: null, currentState: [], history: [] };
    const at = asOf === undefined ? undefined : Date.parse(asOf);
    if (at !== undefined && !Number.isFinite(at)) return empty;
    try {
      const reader = await this.load();
      if (!reader) return empty;
      const page = await reader.posting("name", normalizeGraphIndexText(entityName), { limit: MAX_START_NODES });
      if (page.cursor) this.truncated();
      let entity: GraphNode | null = null;
      const entityReserve = { reads: 2, bytes: 0 };
      for (const id of page.ids) {
        const before = { reads: reader.remainingReads, bytes: reader.remainingBytes };
        const node = await this.visibleIndexedRecord(reader, await reader.getNode(id), "node");
        if (!node) continue;
        entity = node;
        entityReserve.reads += before.reads - reader.remainingReads;
        entityReserve.bytes = before.bytes - reader.remainingBytes;
        break;
      }
      if (!entity) { await this.confirmTemporalRevision(reader); return empty; }
      const postingOptions = { limit: MAX_CANDIDATES, reserveReads: entityReserve.reads };
      const adjacent = await reader.posting("adjacency", entity.id, postingOptions);
      const historyPage = await reader.posting("history", entity.id, postingOptions);
      if (adjacent.cursor || historyPage.cursor) this.truncated();
      const edges = new Map<string, GraphEdge>();
      const finalReads = Math.ceil(reader.remainingReads / 2);
      const finalBytes = Math.ceil(reader.remainingBytes / 2);
      const proofReserve = { reads: Math.max(finalReads, entityReserve.reads), bytes: Math.max(finalBytes, entityReserve.bytes) };
      const kinds = new Map<string, "edge" | "history">();
      const keepEdge = async (kind: "edge" | "history", indexed: GraphEdge | null) => {
        if (!indexed || (at !== undefined && !(Date.parse(indexed.tcommit || indexed.createdAt) <= at &&
            (!indexed.tvalid || Date.parse(indexed.tvalid) <= at) && (!indexed.tvalidEnd || Date.parse(indexed.tvalidEnd) >= at)))) return;
        const edge = await this.visibleIndexedRecord(reader, indexed, kind, proofReserve);
        if (!edge || (edge.sourceNodeId !== entity!.id && edge.targetNodeId !== entity!.id)) return;
        const neighborId = edge.sourceNodeId === entity!.id ? edge.targetNodeId : edge.sourceNodeId;
        if (reader.remainingReads <= proofReserve.reads || reader.remainingBytes <= proofReserve.bytes) { this.truncated(); return; }
        const neighbor = await this.visibleIndexedRecord(reader, await reader.getNode(neighborId), "node", proofReserve);
        if (neighbor && !edges.has(edge.id)) {
          edges.set(edge.id, edge);
          kinds.set(edge.id, kind);
        }
      };
      for (const [kind, ids] of [["edge", adjacent.ids], ["history", historyPage.ids]] as const) {
        for (const id of ids) {
          if (reader.remainingReads <= proofReserve.reads || reader.remainingBytes <= proofReserve.bytes) { this.truncated(); break; }
          await keepEdge(kind, kind === "edge" ? await reader.getEdge(id) : await reader.getHistoryEdge(id));
        }
      }
      const rechecked: GraphEdge[] = [];
      for (const kind of ["edge", "history"] as const) {
        const candidates = [...edges.values()].filter(edge => kinds.get(edge.id) === kind);
        rechecked.push(...await this.visibleTemporalEdges(reader, entity.id, kind, candidates, entityReserve));
      }
      const valid = rechecked;
      const latest = new Map<string, GraphEdge>();
      for (const edge of valid) {
        if (at === undefined && edge.isLatest === false) continue;
        const key = graphEdgeLookupKey(edge);
        const prior = latest.get(key);
        if (!prior || Date.parse(edge.tcommit || edge.createdAt) > Date.parse(prior.tcommit || prior.createdAt)) latest.set(key, edge);
      }
      entity = await this.visibleIndexedRecord(reader, entity, "node");
      if (!await this.confirmTemporalRevision(reader) || !entity) return empty;
      const currentState = [...latest.values()];
      return { entity, currentState, history: at === undefined ? valid.filter((edge) => !currentState.includes(edge)) : valid };
    } catch (error) {
      if (error instanceof VisibilityBudgetExceeded || error instanceof GraphValueTooLarge) return empty;
      throw error;
    }
  }

  private async confirmTemporalRevision(reader: GraphIndexReader): Promise<boolean> {
    if (await reader.finish()) return true;
    this.diagnostic = { status: reader.finishReason ?? "cancelled", truncated: true,
      reason: "Temporal lookup could not confirm the original graph revision." };
    return false;
  }

  private async traverse(reader: GraphIndexReader, start: GraphNode, maxDepth: number, deferLeafEvidence = false): Promise<Path[]> {
    const depthLimit = Math.max(0, Math.min(8, Math.floor(maxDepth)));
    if (!depthLimit || this.states >= MAX_STATES) return [];
    const stateKey = (id: string, depth: number) => JSON.stringify([id, depth]);
    const initial = stateKey(start.id, 0);
    const distance = new Map<string, number>([[initial, 0]]);
    const paths = new Map<string, Path>([[initial, [{ node: start }]]]);
    const best = new Map<string, { cost: number; path: Path }>();
    const deferredLeaves: Path[] = [];
    const heap = new MinHeap<{ id: string; depth: number; cost: number }>((a, b) => a.cost - b.cost || a.depth - b.depth || compareText(a.id, b.id));
    heap.push({ id: start.id, depth: 0, cost: 0 });
    this.states++;
    while (heap.size() && this.edges < MAX_EDGES && !reader.exhausted && reader.remainingReads > FINAL_EVIDENCE_READS) {
      this.controller.signal.throwIfAborted();
      const current = heap.pop()!;
      const key = stateKey(current.id, current.depth);
      if (current.cost > (distance.get(key) ?? Infinity) || current.depth >= depthLimit) continue;
      // An adjacency ID still needs its edge, endpoint, canonical sources and a final check.
      const affordable = Math.max(1, Math.floor((reader.remainingReads - FINAL_EVIDENCE_READS) / 12));
      const page = await reader.posting("adjacency", current.id, { limit: Math.min(MAX_CANDIDATES, affordable), reserveReads: FINAL_EVIDENCE_READS });
      if (page.cursor) this.truncated();
      const defer = deferLeafEvidence && current.depth + 1 === depthLimit;
      const adjacent: GraphEdge[] = [];
      for (const id of page.ids) {
        if (reader.remainingReads <= FINAL_EVIDENCE_READS) { this.truncated(); break; }
        if (++this.edges > MAX_EDGES) { this.truncated(); break; }
        const indexed = await reader.getEdge(id);
        if (!indexed || indexed.isLatest === false || !Number.isFinite(indexed.weight)) continue;
        const edge = defer ? indexed : await this.visibleRow(reader, "edge", indexed);
        if (edge) adjacent.push(edge);
      }
      adjacent.sort((a, b) => b.weight - a.weight || compareText(a.id, b.id));
      for (const edge of adjacent) {
        if (reader.remainingReads <= FINAL_EVIDENCE_READS) { this.truncated(); break; }
        if (edge.sourceNodeId !== current.id && edge.targetNodeId !== current.id) continue;
        const id = edge.sourceNodeId === current.id ? edge.targetNodeId : edge.sourceNodeId;
        const path = paths.get(key)!;
        if (path.some((step) => step.node.id === id)) continue;
        const indexed = await reader.getNode(id);
        const node = defer ? indexed : await this.visibleRow(reader, "node", indexed);
        if (!node || (!defer && (!await this.backed(reader, edge) || !await this.backed(reader, node)))) continue;
        // A stronger leaf edge can lose its evidence before final verification.
        if (defer) { deferredLeaves.push([...path, { node, edge }]); continue; }
        const cost = current.cost + 1 / Math.max(edge.weight, 0.01);
        const nextKey = stateKey(id, current.depth + 1);
        if (cost >= (distance.get(nextKey) ?? Infinity)) continue;
        if (!distance.has(nextKey) && ++this.states > MAX_STATES) { this.truncated(); continue; }
        const nextPath = [...path, { node, edge }];
        distance.set(nextKey, cost);
        paths.set(nextKey, nextPath);
        if (cost < (best.get(id)?.cost ?? Infinity)) best.set(id, { cost, path: nextPath });
        heap.push({ id, depth: current.depth + 1, cost });
      }
    }
    if (reader.exhausted || heap.size()) this.truncated();
    return [...best.values()].map((entry) => entry.path).concat(deferredLeaves);
  }
}

class MinHeap<T> {
  private heap: T[] = [];

  constructor(private compare: (a: T, b: T) => number) {}

  size(): number {
    return this.heap.length;
  }

  push(value: T): void {
    this.heap.push(value);
    this.bubbleUp(this.heap.length - 1);
  }

  pop(): T | undefined {
    if (this.heap.length === 0) return undefined;
    const top = this.heap[0];
    const last = this.heap.pop()!;
    if (this.heap.length > 0) {
      this.heap[0] = last;
      this.sinkDown(0);
    }
    return top;
  }

  private bubbleUp(i: number): void {
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.compare(this.heap[i], this.heap[parent]) < 0) {
        [this.heap[i], this.heap[parent]] = [this.heap[parent], this.heap[i]];
        i = parent;
      } else break;
    }
  }

  private sinkDown(i: number): void {
    const n = this.heap.length;
    while (true) {
      const left = 2 * i + 1;
      const right = 2 * i + 2;
      let smallest = i;
      if (left < n && this.compare(this.heap[left], this.heap[smallest]) < 0) {
        smallest = left;
      }
      if (right < n && this.compare(this.heap[right], this.heap[smallest]) < 0) {
        smallest = right;
      }
      if (smallest === i) break;
      [this.heap[i], this.heap[smallest]] = [this.heap[smallest], this.heap[i]];
      i = smallest;
    }
  }
}
