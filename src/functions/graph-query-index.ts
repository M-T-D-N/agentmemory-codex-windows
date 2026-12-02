import { isVisibleAfterReset } from "../state/graph-generation.js";
import { runtimeDiagnosticPhase } from "../telemetry/runtime-diagnostics.js";
import { createHash } from "node:crypto";
import { filterCodexGraphSources } from "./observation-visibility.js";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import { readArchiveVisibility, type ArchiveVisibility } from "./archive.js";
import type {
  GraphEdge,
  GraphNode,
  GraphQueryResult,
  GraphSnapshot,
} from "../types.js";

export const DEFAULT_GRAPH_QUERY_LIMIT = 500;
export const MAX_GRAPH_QUERY_LIMIT = 5000;
export const DEFAULT_GRAPH_EDGE_QUERY_LIMIT = 500;
export const MAX_GRAPH_EDGE_QUERY_LIMIT = 1000;
export const GRAPH_QUERY_INDEX_VERSION = 1;
export const GRAPH_QUERY_INDEX_SHARDS = 64;
export const GRAPH_QUERY_INDEX_MANIFEST_KEY = "current";
export const GRAPH_QUERY_INDEX_IO_BATCH = 16;

export interface GraphQueryIndexDocument {
  id: string;
  type: GraphNode["type"];
  name: string;
  project?: string;
  searchText: string;
  createdAt?: string;
  updatedAt?: string;
  sourceObservationIds: string[];
  sourceSessionIds: string[];
}

export interface GraphQueryEdgeRef {
  id: string;
  type: GraphEdge["type"];
  sourceNodeId: string;
  targetNodeId: string;
  project?: string;
  createdAt?: string;
  sourceObservationIds: string[];
  sourceSessionIds: string[];
}

export interface GraphQueryIndexManifest {
  version: 1;
  // Monotonic within one maintained index. Exact multi-page reads compare
  // both this counter and updatedAt so same-millisecond writes cannot reuse a
  // page revision.
  revision?: number;
  // A complete rebuild restarts revision at 1. Incremental writes retain its lineage.
  publicationId?: string;
  // Present only when every live node/edge reference in the derived index
  // carries exact session + observation provenance. Legacy v1 indexes remain
  // fully usable for reads but fail closed for provenance-aware forget.
  provenanceVersion?: 1;
  reviewRetirementVersion?: 1;
  shardCount: number;
  totalNodes: number;
  totalEdges: number;
  updatedAt: string;
  dirty: boolean;
  resetAt?: string;
}

export function queryIndexMatchesSnapshot(
  manifest: GraphQueryIndexManifest | null,
  snapshot: GraphSnapshot,
): manifest is GraphQueryIndexManifest {
  return Boolean(
    manifest && !snapshot.dirty &&
      manifest.version === GRAPH_QUERY_INDEX_VERSION &&
      manifest.shardCount === GRAPH_QUERY_INDEX_SHARDS &&
      !manifest.dirty &&
      manifest.totalNodes === snapshot.stats.totalNodes &&
      manifest.totalEdges === snapshot.stats.totalEdges &&
      manifest.updatedAt === snapshot.updatedAt &&
      (manifest.resetAt ?? "") === (snapshot.resetAt ?? ""),
  );
}

export async function graphQueryIndexAvailable(kv: StateKV): Promise<boolean> {
  const snapshot = await kv.get<GraphSnapshot>(KV.graphSnapshot, "current");
  const manifest = await kv.get<GraphQueryIndexManifest>(KV.graphQueryManifest, GRAPH_QUERY_INDEX_MANIFEST_KEY);
  return snapshot !== null && queryIndexMatchesSnapshot(manifest, snapshot);
}

export interface GraphQueryInput {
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
}

export function queryIndexShardFor(id: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % GRAPH_QUERY_INDEX_SHARDS;
}

export function queryIndexShardKey(shard: number): string {
  return shard.toString(16).padStart(2, "0");
}

export function graphNodeProject(node: GraphNode): string | undefined {
  if (typeof node.project === "string" && node.project) return node.project;
  const legacyProject = node.properties?.project;
  return typeof legacyProject === "string" && legacyProject
    ? legacyProject
    : undefined;
}

export { isVisibleAfterReset } from "../state/graph-generation.js";

function graphQuerySearchText(node: GraphNode): string {
  return [
    node.name,
    ...Object.values(node.properties ?? {}).filter(
      (value): value is string => typeof value === "string",
    ),
  ].join("\n").toLowerCase();
}

export function graphQueryDocument(node: GraphNode): GraphQueryIndexDocument {
  const project = graphNodeProject(node);
  return {
    id: node.id,
    type: node.type,
    name: node.name,
    ...(project ? { project } : {}),
    searchText: graphQuerySearchText(node),
    ...(node.createdAt ? { createdAt: node.createdAt } : {}),
    ...(node.updatedAt ? { updatedAt: node.updatedAt } : {}),
    sourceObservationIds: [...new Set(node.sourceObservationIds ?? [])],
    sourceSessionIds: [...new Set(node.sourceSessionIds ?? [])],
  };
}

export function graphQueryEdgeRef(edge: GraphEdge): GraphQueryEdgeRef {
  return {
    id: edge.id,
    type: edge.type,
    sourceNodeId: edge.sourceNodeId,
    targetNodeId: edge.targetNodeId,
    ...(edge.project ? { project: edge.project } : {}),
    ...(edge.createdAt ? { createdAt: edge.createdAt } : {}),
    sourceObservationIds: [...new Set(edge.sourceObservationIds ?? [])],
    sourceSessionIds: [...new Set(edge.sourceSessionIds ?? [])],
  };
}

export function resolvePagination(
  rawLimit: number | undefined,
  rawOffset: number | undefined,
): { limit: number; offset: number } {
  const requested = typeof rawLimit === "number" && Number.isFinite(rawLimit)
    ? Math.floor(rawLimit)
    : DEFAULT_GRAPH_QUERY_LIMIT;
  const limit = Math.max(1, Math.min(requested, MAX_GRAPH_QUERY_LIMIT));
  const offset = Math.max(
    0,
    typeof rawOffset === "number" && Number.isFinite(rawOffset)
      ? Math.floor(rawOffset)
      : 0,
  );
  return { limit, offset };
}

export function resolveEdgePagination(
  rawLimit: number | undefined,
  rawOffset: number | undefined,
): { limit: number; offset: number } {
  const requested = typeof rawLimit === "number" && Number.isFinite(rawLimit)
    ? Math.floor(rawLimit)
    : DEFAULT_GRAPH_EDGE_QUERY_LIMIT;
  const limit = Math.max(1, Math.min(requested, MAX_GRAPH_EDGE_QUERY_LIMIT));
  const offset = Math.max(
    0,
    typeof rawOffset === "number" && Number.isFinite(rawOffset)
      ? Math.floor(rawOffset)
      : 0,
  );
  return { limit, offset };
}

function appendWarning(current: string | undefined, next: string): string {
  if (!current) return next;
  return next ? `${current} ${next}` : current;
}

async function exactEdgeInventoryPage(
  kv: StateKV,
  data: GraphQueryInput,
  refs: GraphQueryEdgeRef[],
  resetAt?: string,
): Promise<Partial<GraphQueryResult>> {
  if (data.edgeLimit === undefined && data.edgeOffset === undefined) return {};
  const { limit, offset } = resolveEdgePagination(data.edgeLimit, data.edgeOffset);
  const orderedIds = [...new Set(refs.map((ref) => ref.id))].sort((a, b) =>
    a.localeCompare(b)
  );
  const selectedIds = orderedIds.slice(offset, offset + limit);
  const edgeInventory = await hydrateGraphEdges(kv, selectedIds, resetAt);
  const hydratedIds = new Set(edgeInventory.map((edge) => edge.id));
  const exact =
    edgeInventory.length === selectedIds.length &&
    selectedIds.every((id) => hydratedIds.has(id));
  return {
    edgeInventory,
    edgeLimit: limit,
    edgeOffset: offset,
    edgeTruncated: offset + selectedIds.length < orderedIds.length,
    edgeInventoryExact: exact,
    ...(!exact
      ? { warning: "Graph changed while the exact edge page was being hydrated." }
      : {}),
  };
}

export async function graphQueryVisibilityStable(
  kv: StateKV,
  archived?: ArchiveVisibility,
  sources?: Map<string, boolean>,
): Promise<boolean> {
  if (archived && (await readArchiveVisibility(kv)).graphRevision !== archived.graphRevision) return false;
  if (!sources?.size) return true;
  const current = new Map<string, boolean>();
  await filterCodexGraphSources(kv, [{ sourceSessionIds: [...sources.keys()] }], current);
  return [...sources].every(([id, excluded]) => current.get(id) === excluded);
}

export function scopedGraphQueryRevision(
  project: string, epoch: string, manifest: GraphQueryIndexManifest, archive: ArchiveVisibility,
): string | undefined {
  if (!manifest.publicationId || !Number.isSafeInteger(manifest.revision) || (manifest.revision ?? 0) < 1) return undefined;
  return createHash("sha256").update(JSON.stringify([
    project, epoch, manifest.publicationId, manifest.revision, archive.graphRevision,
  ])).digest("hex");
}

async function validateExactEdgeInventorySnapshot(
  kv: StateKV,
  snapshot: GraphSnapshot,
  inventory: Partial<GraphQueryResult>,
  expectedManifest: GraphQueryIndexManifest,
  archived: ArchiveVisibility | undefined,
  sources: Map<string, boolean> | undefined,
  verifyVisibilityAtEnd: boolean,
): Promise<Partial<GraphQueryResult>> {
  if (!inventory.edgeInventory) return inventory;
  const edgeInventoryRevision = [
    expectedManifest.updatedAt,
    ...(expectedManifest.publicationId ? [expectedManifest.publicationId] : []),
    expectedManifest.revision ?? "legacy",
    snapshot.stats.totalNodes,
    snapshot.stats.totalEdges,
    ...(archived ? [archived.graphRevision] : []),
    ...(sources ? [createHash("sha256").update(JSON.stringify([...sources].sort(([a], [b]) => a.localeCompare(b)))).digest("hex")] : []),
  ].join(":");
  const manifest = await kv.get<GraphQueryIndexManifest>(
    KV.graphQueryManifest,
    GRAPH_QUERY_INDEX_MANIFEST_KEY,
  );
  const stable = Boolean(
    manifest &&
      typeof expectedManifest.revision === "number" &&
      manifest.version === GRAPH_QUERY_INDEX_VERSION &&
      manifest.shardCount === GRAPH_QUERY_INDEX_SHARDS &&
      !manifest.dirty &&
      manifest.publicationId === expectedManifest.publicationId &&
      manifest.revision === expectedManifest.revision &&
      manifest.updatedAt === expectedManifest.updatedAt &&
      manifest.updatedAt === snapshot.updatedAt &&
      manifest.totalNodes === snapshot.stats.totalNodes &&
      manifest.totalEdges === snapshot.stats.totalEdges,
  );
  if (stable && (verifyVisibilityAtEnd || await graphQueryVisibilityStable(kv, archived, sources))) return { ...inventory, edgeInventoryRevision };
  return {
    ...inventory,
    edgeInventoryRevision,
    edgeInventoryExact: false,
    warning: appendWarning(
      inventory.warning,
      "Graph changed during exact edge pagination; retry this edge page.",
    ),
  };
}

export function paginateGraph(
  nodes: GraphNode[],
  allEdges: GraphEdge[],
  depth: number,
  limit: number,
  offset: number,
): GraphQueryResult {
  const totalNodes = nodes.length;
  const pageNodes = nodes.slice(offset, offset + limit);
  const pageNodeIds = new Set(pageNodes.map((node) => node.id));
  const pageEdges = allEdges.filter(
    (edge) =>
      pageNodeIds.has(edge.sourceNodeId) && pageNodeIds.has(edge.targetNodeId),
  );
  const universeIds = new Set(nodes.map((node) => node.id));
  const totalEdges = allEdges.reduce(
    (count, edge) =>
      universeIds.has(edge.sourceNodeId) && universeIds.has(edge.targetNodeId)
        ? count + 1
        : count,
    0,
  );
  return {
    nodes: pageNodes,
    edges: pageEdges,
    depth,
    totalNodes,
    totalEdges,
    truncated: offset + pageNodes.length < totalNodes,
    limit,
    offset,
  };
}

export function paginateFromSnapshot(
  snapshot: GraphSnapshot,
  filterType: string | undefined,
  limit: number,
  offset: number,
): GraphQueryResult {
  const filteredNodes = filterType
    ? snapshot.topNodes.filter((node) => node.type === filterType)
    : snapshot.topNodes;
  const totalRaw = filterType
    ? snapshot.stats.nodesByType[filterType] ?? 0
    : snapshot.stats.totalNodes;
  const total = Math.max(totalRaw, filteredNodes.length);
  const pageNodes = filteredNodes.slice(offset, offset + limit);
  const pageIds = new Set(pageNodes.map((node) => node.id));
  const pageEdges = snapshot.topEdges.filter(
    (edge) =>
      pageIds.has(edge.sourceNodeId) && pageIds.has(edge.targetNodeId),
  );
  return {
    nodes: pageNodes,
    edges: pageEdges,
    depth: 0,
    totalNodes: total,
    totalEdges: snapshot.stats.totalEdges,
    truncated: offset + pageNodes.length < total,
    limit,
    offset,
    fromSnapshot: true,
  };
}

export function queryGraphFromSnapshotFallback(
  data: GraphQueryInput,
  snapshot: GraphSnapshot,
  project: string | undefined,
  maxDepth: number,
  limit: number,
  offset: number,
  archived?: ArchiveVisibility,
): GraphQueryResult {
  runtimeDiagnosticPhase("graph.snapshot_fallback");
  const warning =
    "The exact graph query index is temporarily unavailable. Returned a " +
    "bounded top-degree snapshot without enumerating canonical graph state; " +
    "filtered totals are incomplete. Zero matches in this snapshot do not " +
    "establish that the graph contains no matching records.";
  const queryTerms = [
    ...(typeof data.query === "string" && data.query.trim()
      ? [data.query.trim()]
      : []),
    ...(Array.isArray(data.queries) ? data.queries : []),
  ].map((query) => query.toLowerCase());
  const unavailableEdgeInventory =
    data.edgeLimit !== undefined || data.edgeOffset !== undefined
      ? (() => {
          const edgePage = resolveEdgePagination(data.edgeLimit, data.edgeOffset);
          return {
            edgeInventory: [],
            edgeLimit: edgePage.limit,
            edgeOffset: edgePage.offset,
            edgeTruncated: snapshot.stats.totalEdges > edgePage.offset,
            edgeInventoryExact: false,
          };
        })()
      : {};
  const projectNodes = snapshot.topNodes
    .filter(node => !archived?.({ kind: "graph_node", id: node.id }))
    .filter((node) => isVisibleAfterReset(node, snapshot.resetAt))
    .filter((node) => !project || graphNodeProject(node) === project);
  const projectNodeIds = new Set(projectNodes.map((node) => node.id));
  const projectEdges = snapshot.topEdges
    .filter(edge => !archived?.({ kind: "graph_edge", id: edge.id }))
    .filter((edge) => isVisibleAfterReset(edge, snapshot.resetAt))
    .filter(
      (edge) =>
        projectNodeIds.has(edge.sourceNodeId) &&
        projectNodeIds.has(edge.targetNodeId) &&
        (!project || edge.project === undefined || edge.project === project),
    );

  if (queryTerms.length > 0) {
    const matches = projectNodes
      .filter((node) => !data.nodeType || node.type === data.nodeType)
      .filter((node) =>
        queryTerms.some((term) => graphQuerySearchText(node).includes(term))
      );
    return {
      ...paginateGraph(matches, projectEdges, 0, limit, offset),
      fromSnapshot: true,
      totalsExact: false,
      ...unavailableEdgeInventory,
      warning,
    };
  }

  if (data.startNodeId) {
    const nodesById = new Map(projectNodes.map((node) => [node.id, node]));
    const visited = new Set<string>();
    const visitedEdges = new Map<string, GraphEdge>();
    const resultNodes: GraphNode[] = [];
    const queue: Array<{ nodeId: string; depth: number }> = [
      { nodeId: data.startNodeId, depth: 0 },
    ];
    while (queue.length > 0) {
      const { nodeId, depth } = queue.shift()!;
      if (visited.has(nodeId) || depth > maxDepth) continue;
      visited.add(nodeId);
      const node = nodesById.get(nodeId);
      if (!node) continue;
      if (!data.nodeType || node.type === data.nodeType) resultNodes.push(node);
      for (const edge of projectEdges) {
        if (edge.sourceNodeId !== nodeId && edge.targetNodeId !== nodeId) continue;
        visitedEdges.set(edge.id, edge);
        const nextId = edge.sourceNodeId === nodeId
          ? edge.targetNodeId
          : edge.sourceNodeId;
        if (!visited.has(nextId)) queue.push({ nodeId: nextId, depth: depth + 1 });
      }
    }
    return {
      ...paginateGraph(
        resultNodes,
        [...visitedEdges.values()],
        maxDepth,
        limit,
        offset,
      ),
      fromSnapshot: true,
      totalsExact: false,
      ...unavailableEdgeInventory,
      warning,
    };
  }

  if (!project && !archived?.hasArchivedGraph) {
    return {
      ...paginateFromSnapshot(snapshot, data.nodeType, limit, offset),
      totalsExact: false,
      ...unavailableEdgeInventory,
      warning,
    };
  }
  return {
    ...paginateGraph(
      data.nodeType
        ? projectNodes.filter((node) => node.type === data.nodeType)
        : projectNodes,
      projectEdges,
      0,
      limit,
      offset,
    ),
    fromSnapshot: true,
    totalsExact: false,
    ...unavailableEdgeInventory,
    warning,
  };
}

export async function readAllGraphQueryDocuments(
  kv: StateKV,
): Promise<GraphQueryIndexDocument[]> {
  const documents: GraphQueryIndexDocument[] = [];
  for (
    let start = 0;
    start < GRAPH_QUERY_INDEX_SHARDS;
    start += GRAPH_QUERY_INDEX_IO_BATCH
  ) {
    const shardIds = Array.from(
      {
        length: Math.min(
          GRAPH_QUERY_INDEX_IO_BATCH,
          GRAPH_QUERY_INDEX_SHARDS - start,
        ),
      },
      (_, index) => start + index,
    );
    const shards = await Promise.all(
      shardIds.map((shard) =>
        kv.get<GraphQueryIndexDocument[]>(
          KV.graphQueryDocuments,
          queryIndexShardKey(shard),
        )
      ),
    );
    for (const shard of shards) documents.push(...(shard ?? []));
  }
  runtimeDiagnosticPhase("graph.documents", { shards: GRAPH_QUERY_INDEX_SHARDS, documents: documents.length });
  return documents;
}

export const retiredGraphAdjacencyKey = (shard: number) => `review-retired:${queryIndexShardKey(shard)}`;
export async function readGraphReviewRetiredEdgeRefs(kv: StateKV, nodeIds: Iterable<string>) {
  return readGraphQueryEdgeRefs(kv, nodeIds, undefined, retiredGraphAdjacencyKey);
}

export async function readGraphQueryEdgeRefs(
  kv: StateKV,
  nodeIds: Iterable<string>,
  cache = new Map<number, Record<string, GraphQueryEdgeRef[]>>(),
  shardKey: (shard: number) => string = queryIndexShardKey,
): Promise<{
  refs: GraphQueryEdgeRef[];
  cache: Map<number, Record<string, GraphQueryEdgeRef[]>>;
}> {
  const ids = [...new Set(nodeIds)];
  const missingShards = [
    ...new Set(ids.map((id) => queryIndexShardFor(id))),
  ].filter((shard) => !cache.has(shard));
  for (
    let start = 0;
    start < missingShards.length;
    start += GRAPH_QUERY_INDEX_IO_BATCH
  ) {
    const shardIds = missingShards.slice(
      start,
      start + GRAPH_QUERY_INDEX_IO_BATCH,
    );
    const values = await Promise.all(
      shardIds.map((shard) =>
        kv.get<Record<string, GraphQueryEdgeRef[]>>(
          KV.graphQueryAdjacency,
          shardKey(shard),
        )
      ),
    );
    shardIds.forEach((shard, index) => cache.set(shard, values[index] ?? {}));
  }
  const byId = new Map<string, GraphQueryEdgeRef>();
  for (const nodeId of ids) {
    const shard = cache.get(queryIndexShardFor(nodeId)) ?? {};
    for (const ref of shard[nodeId] ?? []) byId.set(ref.id, ref);
  }
  return { refs: [...byId.values()], cache };
}

export async function hydrateGraphNodes(
  kv: StateKV,
  ids: string[],
  resetAt?: string,
): Promise<GraphNode[]> {
  const byId = new Map<string, GraphNode>();
  for (let start = 0; start < ids.length; start += 100) {
    const batch = ids.slice(start, start + 100);
    const values = await Promise.all(
      batch.map((id) => kv.get<GraphNode>(KV.graphNodes, id)),
    );
    for (const node of values) {
      if (node && isVisibleAfterReset(node, resetAt)) byId.set(node.id, node);
    }
  }
  return ids
    .map((id) => byId.get(id))
    .filter((node): node is GraphNode => Boolean(node));
}

export async function hydrateGraphEdges(
  kv: StateKV,
  ids: string[],
  resetAt?: string,
): Promise<GraphEdge[]> {
  const edges: GraphEdge[] = [];
  for (let start = 0; start < ids.length; start += 100) {
    const batch = ids.slice(start, start + 100);
    const values = await Promise.all(
      batch.map((id) => kv.get<GraphEdge>(KV.graphEdges, id)),
    );
    for (const edge of values) {
      if (edge && isVisibleAfterReset(edge, resetAt)) edges.push(edge);
    }
  }
  return edges;
}

export function graphQueryDocumentOrder(
  a: GraphQueryIndexDocument,
  b: GraphQueryIndexDocument,
): number {
  return String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")) ||
    a.id.localeCompare(b.id);
}

export async function queryGraphFromIndex(
  kv: StateKV,
  data: GraphQueryInput,
  snapshot: GraphSnapshot,
  manifest: GraphQueryIndexManifest,
  project: string | undefined,
  maxDepth: number,
  limit: number,
  offset: number,
  queryIndexRebuilt: boolean,
  visibility?: ArchiveVisibility,
  sourceCache = new Map<string, boolean>(),
  verifyVisibilityAtEnd = false,
): Promise<GraphQueryResult> {
  const archived = visibility ?? await readArchiveVisibility(kv);
  const visibleEdge = (edge: GraphQueryEdgeRef) => !archived({ kind: "graph_edge", id: edge.id }) &&
    !archived({ kind: "graph_node", id: edge.sourceNodeId }) && !archived({ kind: "graph_node", id: edge.targetNodeId });
  if (data.startNodeId) {
    const nodeBudget = Math.min(MAX_GRAPH_QUERY_LIMIT, Math.max(64, offset + limit));
    const edgeBudget = MAX_GRAPH_EDGE_QUERY_LIMIT;
    let bounded = false;
    const visited = new Set<string>();
    const queued = new Set([data.startNodeId]);
    const visitedEdges = new Map<string, GraphQueryEdgeRef>();
    const resultNodes: GraphNode[] = [];
    const queue: Array<{ nodeId: string; depth: number }> = [
      { nodeId: data.startNodeId, depth: 0 },
    ];
    const adjacencyCache = new Map<
      number,
      Record<string, GraphQueryEdgeRef[]>
    >();
    while (queue.length > 0) {
      const { nodeId, depth } = queue.shift()!;
      if (visited.has(nodeId) || depth > maxDepth || archived({ kind: "graph_node", id: nodeId })) continue;
      visited.add(nodeId);
      const node = await kv.get<GraphNode>(KV.graphNodes, nodeId);
      if (!node || !isVisibleAfterReset(node, snapshot.resetAt)) continue;
      if (!(await filterCodexGraphSources(kv, [node], sourceCache)).length) continue;
      if (project && graphNodeProject(node) !== project) continue;
      if (!data.nodeType || node.type === data.nodeType) resultNodes.push(node);
      const adjacency = await readGraphQueryEdgeRefs(
        kv,
        [nodeId],
        adjacencyCache,
      );
      for (const ref of await filterCodexGraphSources(kv, adjacency.refs, sourceCache)) {
        if (!visibleEdge(ref)) continue;
        if (project && ref.project !== undefined && ref.project !== project) {
          continue;
        }
        if (!visitedEdges.has(ref.id) && visitedEdges.size >= edgeBudget) { bounded = true; continue; }
        visitedEdges.set(ref.id, ref);
        const nextId = ref.sourceNodeId === nodeId
          ? ref.targetNodeId
          : ref.sourceNodeId;
        if (depth < maxDepth && !queued.has(nextId)) {
          if (queued.size >= nodeBudget) { bounded = true; continue; }
          queued.add(nextId);
          queue.push({ nodeId: nextId, depth: depth + 1 });
        }
      }
    }
    const resultIds = new Set(resultNodes.map(node => node.id));
    const resultRefs = [...visitedEdges.values()].filter(edge => resultIds.has(edge.sourceNodeId) && resultIds.has(edge.targetNodeId));
    const resultEdges = await hydrateGraphEdges(
      kv,
      resultRefs.map(edge => edge.id),
      snapshot.resetAt,
    );
    const inventory = await validateExactEdgeInventorySnapshot(
      kv,
      snapshot,
      await exactEdgeInventoryPage(
        kv,
        data,
        resultRefs,
        snapshot.resetAt,
      ),
      manifest,
      archived,
      sourceCache,
      verifyVisibilityAtEnd,
    );
    return {
      ...paginateGraph(resultNodes, resultEdges, maxDepth, limit, offset),
      fromIndex: true,
      ...(queryIndexRebuilt ? { queryIndexRebuilt: true } : {}),
      ...inventory,
      ...(bounded ? { truncated: true, totalsExact: false,
        ...(inventory.edgeInventory ? { edgeInventoryExact: false, edgeTruncated: true } : {}),
        warning: appendWarning(inventory.warning, "Graph traversal reached its node or edge work limit; this is a partial view.") } : {}),
    };
  }

  const queryTerms = [
    ...(typeof data.query === "string" && data.query.trim()
      ? [data.query.trim()]
      : []),
    ...(Array.isArray(data.queries) ? data.queries : []),
  ].map((query) => query.toLowerCase());
  const documents = (await filterCodexGraphSources(kv, (await readAllGraphQueryDocuments(kv))
    .filter(document => !archived({ kind: "graph_node", id: document.id }))
    .filter(document => isVisibleAfterReset(document, snapshot.resetAt))
    .filter((document) => !project || document.project === project)
    .filter((document) => !data.nodeType || document.type === data.nodeType)
    .filter(
      (document) =>
        queryTerms.length === 0 ||
        queryTerms.some((term) => document.searchText.includes(term)),
    ), sourceCache)).sort(graphQueryDocumentOrder);
  runtimeDiagnosticPhase("graph.visible_documents", { documents: documents.length, sessionsChecked: sourceCache.size });
  const totalNodes = documents.length;
  const pageDocuments = documents.slice(offset, offset + limit);
  const pageNodes = await hydrateGraphNodes(
    kv,
    pageDocuments.map((document) => document.id),
    snapshot.resetAt,
  );
  const universeIds = new Set(documents.map((document) => document.id));
  const pageIds = new Set(pageNodes.map((node) => node.id));
  const { refs } = await readGraphQueryEdgeRefs(kv, universeIds);
  runtimeDiagnosticPhase("graph.edge_refs", { refs: refs.length, universeNodes: universeIds.size });
  const universeEdges = (await filterCodexGraphSources(kv, refs, sourceCache)).filter(
    (ref) =>
      visibleEdge(ref) &&
      isVisibleAfterReset(ref, snapshot.resetAt) &&
      universeIds.has(ref.sourceNodeId) &&
      universeIds.has(ref.targetNodeId) &&
      (!project || ref.project === undefined || ref.project === project),
  );
  const inventory = await validateExactEdgeInventorySnapshot(
    kv,
    snapshot,
    await exactEdgeInventoryPage(
      kv,
      data,
      universeEdges,
      snapshot.resetAt,
    ),
    manifest,
    archived,
    sourceCache,
    verifyVisibilityAtEnd,
  );
  runtimeDiagnosticPhase("graph.edge_inventory", { edges: universeEdges.length, sessionsChecked: sourceCache.size });
  const pageEdgeIds = universeEdges
    .filter(
      (ref) =>
        pageIds.has(ref.sourceNodeId) && pageIds.has(ref.targetNodeId),
    )
    .map((ref) => ref.id);
  const pageEdges = await hydrateGraphEdges(kv, pageEdgeIds.slice(0, MAX_GRAPH_EDGE_QUERY_LIMIT), snapshot.resetAt);
  const nodeWarning = pageNodes.length !== pageDocuments.length
    ? "Graph changed while the indexed page was being hydrated."
    : undefined;
  const edgeWarning = pageEdgeIds.length > MAX_GRAPH_EDGE_QUERY_LIMIT
    ? "Graph page edges reached the response limit; use exact edge inventory pagination for complete edges." : undefined;
  const warning = inventory.warning || nodeWarning || edgeWarning
    ? appendWarning(appendWarning(nodeWarning, inventory.warning ?? ""), edgeWarning ?? "")
    : undefined;
  return {
    nodes: pageNodes,
    edges: pageEdges,
    depth: 0,
    totalNodes,
    totalEdges: universeEdges.length,
    truncated: offset + pageDocuments.length < totalNodes || pageEdgeIds.length > MAX_GRAPH_EDGE_QUERY_LIMIT,
    limit,
    offset,
    fromIndex: true,
    ...(queryIndexRebuilt ? { queryIndexRebuilt: true } : {}),
    ...inventory,
    ...(warning ? { warning } : {}),
  };
}
