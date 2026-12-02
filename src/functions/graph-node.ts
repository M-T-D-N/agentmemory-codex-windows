import type { StateKV } from "../state/kv.js";
import { createGraphIndexReader, getGraphIndexStatus, type GraphIndexReader } from "../state/graph-retrieval-index.js";
import { readObservationSession } from "../state/obs-index.js";
import { KV } from "../state/schema.js";
import type { CompressedObservation, GraphEdge, GraphNode, Memory, Session } from "../types.js";
import { getSearchIndex } from "../state/search-index.js";
import { openArchiveRead, type ArchiveRead } from "./archive-keyed-read.js";
import { sanitizeCodexAmbientObservation, isExcludedCodexAmbientSession } from "./observation-visibility.js";

const MAX_RELATIONS = 200;
const MAX_OBSERVATIONS = 40;
const MAX_MEMORIES = 25;

export type GraphNodeRelation = {
  edgeId: string;
  type: string;
  direction: "out" | "in";
  weight: number;
  observationCount: number;
  neighbor: { id: string; name: string; type: string } | null;
};

export type GraphNodeDetail = {
  node: GraphNode;
  degree: number;
  relations: GraphNodeRelation[] | null;
  relationsTotal: number;
  relationsTotalExact: boolean;
  relationsCursor: string | null;
  relationsTruncated: boolean;
  relationsWarning?: string;
  provenance: {
    truncated: boolean;
    observationIds: string[];
    observations: Array<{ id: string; sessionId: string; title?: string; type?: string; timestamp?: string }>;
    sessions: Array<{ id: string; project?: string; agentId?: string; status?: string; startedAt?: string }>;
    projects: string[];
    memories: Array<{ id: string; title?: string; type?: string; project?: string; via: "observation" | "name" }>;
    structural: { source: string; sourceFile?: string } | null;
  };
};

export type GraphNodeUnavailable = { graphIndex: { status: string }; error: string };

function matchesName(values: string[] | undefined, name: string): boolean {
  const lower = name.toLowerCase();
  return (values ?? []).some((value) => {
    const text = String(value).toLowerCase();
    return text === lower || text.endsWith("/" + lower) || lower.endsWith("/" + text);
  });
}

function incomplete(): GraphNodeUnavailable {
  return { graphIndex: {status: "partial"}, error: "Graph visibility could not be verified within the read budget." };
}

type NodeSource = { observation: CompressedObservation; session: Session } | { memory: Memory };

function nodeSourceReader(reader: GraphIndexReader, hidden: ArchiveRead, project?: string) {
  const index = getSearchIndex();
  const read = reader.read.bind(reader);
  const sessions = new Map<string, Session | null>();
  const sources = new Map<string, NodeSource | null>();
  async function resolve(id: string): Promise<NodeSource | null> {
    const layer = index.layerOf(id);
    if (layer === "lesson" || layer === "insight") return null;
    if (layer !== "memory") {
      const sessionId = await readObservationSession({ get: read }, id) ?? index.sessionOf(id);
      if (sessionId) {
        const observation = sanitizeCodexAmbientObservation(await read<CompressedObservation>(KV.observations(sessionId), id));
        if (!sessions.has(sessionId)) sessions.set(sessionId, await read<Session>(KV.sessions, sessionId));
        const session = sessions.get(sessionId);
        if (!observation || observation.id !== id || observation.sessionId !== sessionId || session?.id !== sessionId ||
            (project && session.project !== project) || isExcludedCodexAmbientSession(session) ||
            await hidden({ kind: "observation", id, sessionId }, session.project)) return null;
        return { observation, session };
      }
      if (layer === "observation") return null;
    }
    const memory = await read<Memory>(KV.memories, id);
    if (!memory || memory.id !== id || memory.isLatest === false || (project && memory.project !== project) ||
        await hidden({ kind: "memory", id }, memory.project)) return null;
    return { memory };
  }
  return async (id: string) => {
    if (!sources.has(id)) sources.set(id, await resolve(id));
    return sources.get(id) ?? null;
  };
}

export async function describeGraphNode(
  kv: StateKV,
  nodeId: string,
  options: { cursor?: string; limit?: number } = {},
): Promise<GraphNodeDetail | GraphNodeUnavailable | null> {
  const reader = await createGraphIndexReader(kv);
  if (!reader) return { graphIndex: (await getGraphIndexStatus(kv)) ?? { status: "needs-migration" }, error: "Graph index is unavailable; run agentmemory graph-index status." };
  const node = await reader.getNode(nodeId);
  if (!node) return reader.exhausted ? incomplete() : null;
  const read = reader.read.bind(reader);
  const hidden = openArchiveRead(kv, { get: read });
  if (await hidden({kind: "graph_node", id: nodeId}, node.project)) return null;
  const sameProject = (project: string | undefined) => !node.project || project === node.project;
  const resolve = nodeSourceReader(reader, hidden, node.project);
  const nodeSources = node.sourceObservationIds ?? [];
  const visibleIds = new Set<string>();
  for (const id of nodeSources.slice(0, MAX_OBSERVATIONS)) if (await resolve(id)) visibleIds.add(id);
  if (nodeSources.length && !visibleIds.size) {
    return nodeSources.length > MAX_OBSERVATIONS || reader.exhausted || node.indexIncomplete ? incomplete() : null;
  }
  const limit = Math.max(1, Math.min(MAX_RELATIONS, options.limit ?? MAX_RELATIONS));
  const page = await reader.posting("adjacency", nodeId, { cursor: options.cursor, limit });
  const edges: GraphEdge[] = [];
  for (const id of page.ids) {
    const edge = await reader.getEdge(id);
    if (edge && !edge.stale && edge.isLatest !== false &&
        (!edge.project || sameProject(edge.project)) && (edge.sourceNodeId === nodeId || edge.targetNodeId === nodeId) &&
        !await hidden({kind: "graph_edge", id: edge.id}, edge.project)) edges.push(edge);
  }
  edges.sort((a, b) => b.weight - a.weight || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const relations: GraphNodeRelation[] = [];
  let sourcesTruncated = false;
  for (const edge of edges) {
    const out = edge.sourceNodeId === nodeId;
    const neighbor = await reader.getNode(out ? edge.targetNodeId : edge.sourceNodeId);
    if (!neighbor || neighbor.stale || !sameProject(neighbor.project) ||
        await hidden({kind: "graph_node", id: neighbor.id}, neighbor.project)) continue;
    const neighborSources = neighbor.sourceObservationIds ?? [];
    if (neighborSources.length) {
      let visible = false;
      for (const id of neighborSources.slice(0, MAX_OBSERVATIONS)) {
        if (await resolve(id)) { visible = true; break; }
      }
      if (!visible) {
        sourcesTruncated ||= neighborSources.length > MAX_OBSERVATIONS || Boolean(neighbor.indexIncomplete);
        continue;
      }
    }
    const edgeSources = edge.sourceObservationIds ?? [];
    let observationCount = 0;
    for (const id of edgeSources.slice(0, MAX_OBSERVATIONS)) {
      if (!await resolve(id)) continue;
      observationCount++;
      if (visibleIds.size < MAX_OBSERVATIONS) visibleIds.add(id);
    }
    sourcesTruncated ||= edgeSources.length > MAX_OBSERVATIONS;
    if (edgeSources.length && !observationCount) continue;
    relations.push({ edgeId: edge.id, type: edge.type, direction: out ? "out" : "in", weight: edge.weight,
      observationCount,
      neighbor: { id: neighbor.id, name: neighbor.name, type: neighbor.type } });
  }

  const index = getSearchIndex();
  const observationIds: string[] = [];
  const observations: GraphNodeDetail["provenance"]["observations"] = [];
  const sessionsById = new Map<string, Session>();
  const memories: GraphNodeDetail["provenance"]["memories"] = [];
  for (const id of visibleIds) {
    const source = await resolve(id);
    if (!source) continue;
    observationIds.push(id);
    if ("observation" in source) {
      const obs = source.observation;
      observations.push({ id, sessionId: obs.sessionId, title: obs.title, type: obs.type, timestamp: obs.timestamp });
      sessionsById.set(source.session.id, source.session);
    } else {
      const memory = source.memory;
      memories.push({ id, title: memory.title, type: memory.type, project: memory.project, via: "observation" });
    }
  }
  const sessions: GraphNodeDetail["provenance"]["sessions"] = [];
  for (const [id, session] of sessionsById) {
    sessions.push({ id, project: session.project, agentId: session.agentId, status: session.status, startedAt: session.startedAt });
  }
  const projects = [...new Set(sessions.map((session) => session.project).filter((project): project is string => !!project))].sort();
  const sourceSet = new Set(observationIds);
  const basename = node.name.split(/[\/\\]/).filter(Boolean).at(-1) ?? node.name;
  for (const hit of index.search(`${node.name} ${basename.replace(/\.[^.]+$/, "")}`, MAX_MEMORIES, "memory")) {
    if (memories.some((memory) => memory.id === hit.obsId)) continue;
    const memory = await reader.read<Memory>(KV.memories, hit.obsId);
    if (!memory || memory.id !== hit.obsId || memory.isLatest === false || !sameProject(memory.project) ||
        await hidden({kind: "memory", id: hit.obsId}, memory.project)) continue;
    const viaObservation = (memory.sourceObservationIds ?? []).some((id) => sourceSet.has(id));
    if (!viaObservation && !matchesName(memory.concepts, node.name) && !matchesName(memory.files, node.name)) continue;
    memories.push({ id: memory.id, title: memory.title, type: memory.type, project: memory.project, via: viaObservation ? "observation" : "name" });
    if (memories.length >= MAX_MEMORIES) break;
  }
  const props = node.properties ?? {};
  const structural = typeof props.source === "string"
    ? { source: props.source, ...(typeof props.sourceFile === "string" ? { sourceFile: props.sourceFile } : {}) } : null;
  if (reader.exhausted) return incomplete();
  const truncated = Boolean(page.cursor || options.cursor || sourcesTruncated || node.indexIncomplete);
  if (!await reader.finish()) return { graphIndex: { status: "changed" }, error: "Graph changed during retrieval; retry the request." };
  return {
    node: { ...node, sourceObservationIds: observationIds.filter((id) => node.sourceObservationIds.includes(id)) },
    degree: relations.length, relations, relationsTotal: relations.length,
    relationsTotalExact: !truncated, relationsCursor: page.cursor, relationsTruncated: truncated,
    ...(truncated ? { relationsWarning: "Counts cover verified visible relations on this page." } : {}),
    provenance: { truncated: true, observationIds, observations, sessions, projects, memories, structural },
  };
}
