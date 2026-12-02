import { GraphRetrieval, type GraphRetrievalScope } from "./graph-retrieval.js";
import type { StateKV } from "../state/kv.js";
import { createGraphIndexReader, normalizeGraphIndexText } from "../state/graph-retrieval-index.js";
import type { GraphEdge, GraphNode } from "../types.js";

export async function readIndexedEntity(state: StateKV, name: string, includeAliases = true, scope: GraphRetrievalScope = {}): Promise<{
  entity: GraphNode;
  relatedEdges: GraphEdge[];
  entityHistory: GraphEdge[];
  truncated: boolean;
} | { error: string }> {
  if (typeof name !== "string" || !name.trim()) return { error: "Entity name is required" };
  try {
    const reader = await createGraphIndexReader(state, { maxReads: 2048, maxBytes: 4 * 1024 * 1024 });
    if (!reader) return { error: "Graph index unavailable. Run agentmemory graph-index status; legacy stores require an explicit migration." };
    const visibility = new GraphRetrieval(state).createQuery(undefined, scope);
    const normalized = normalizeGraphIndexText(name);
    const matches = await reader.posting("name", normalized, { limit: 64 });
    let entity: GraphNode | null = null;
    let entityReserve = { reads: 2, bytes: 0 };
    for (const id of matches.ids) {
      const before = { reads: reader.remainingReads, bytes: reader.remainingBytes };
      const node = await visibility.visibleIndexedRecord(reader, await reader.getNode(id), "node");
      if (node && !node.stale && (normalizeGraphIndexText(node.name) === normalized ||
        includeAliases && node.aliases?.some(alias => normalizeGraphIndexText(alias) === normalized))) {
        if (!entity || node.id < entity.id) {
          entity = node;
          entityReserve = { reads: before.reads - reader.remainingReads + 2, bytes: before.bytes - reader.remainingBytes };
        }
      }
    }
    const revisionError = () => ({ error: reader.finishReason === "budget" ? "Temporal lookup exceeded the graph read budget" : "Graph changed during temporal lookup; retry the request" });
    if (!entity) {
      if (!await reader.finish()) return revisionError();
      return { error: matches.cursor || reader.exhausted || visibility.diagnostics().truncated
        ? "Entity lookup exceeded the graph read budget" : `Entity "${name}" not found` };
    }
    let truncated = !!matches.cursor || reader.status.incompleteRecords > 0;
    const finalReads = Math.ceil(reader.remainingReads / 2);
    const finalBytes = Math.ceil(reader.remainingBytes / 2);
    const proofReserve = { reads: Math.max(finalReads, entityReserve.reads), bytes: Math.max(finalBytes, entityReserve.bytes) };
    const readEdges = async (history: boolean) => {
      const edges = new Map<string, GraphEdge>();
      let cursor: string | undefined;
      do {
        if (reader.remainingReads <= proofReserve.reads || reader.remainingBytes <= proofReserve.bytes) { truncated = true; break; }
        const page = await reader.posting(history ? "history" : "adjacency", entity!.id, { cursor, limit: 64, reserveReads: proofReserve.reads });
        for (const id of page.ids) {
          if (reader.remainingReads <= proofReserve.reads || reader.remainingBytes <= proofReserve.bytes) { truncated = true; break; }
          const edge = await visibility.visibleIndexedRecord(reader, history ? await reader.getHistoryEdge(id) : await reader.getEdge(id), history ? "history" : "edge", proofReserve);
          if (!edge || edge.stale) continue;
          if (edge.sourceNodeId !== entity!.id && edge.targetNodeId !== entity!.id) continue;
          const other = edge.sourceNodeId === entity!.id ? edge.targetNodeId : edge.sourceNodeId;
          if (reader.remainingReads <= proofReserve.reads || reader.remainingBytes <= proofReserve.bytes) { truncated = true; break; }
          const neighbor = await visibility.visibleIndexedRecord(reader, await reader.getNode(other), "node", proofReserve);
          if (neighbor && !neighbor.stale) edges.set(id, edge);
        }
        cursor = page.cursor ?? undefined;
      } while (cursor && !reader.exhausted && edges.size < 512);
      if (cursor || reader.exhausted) truncated = true;
      return [...edges.values()];
    };
    const activeCandidates = await readEdges(false);
    const historicalCandidates = await readEdges(true);
    const relatedEdges = await visibility.visibleTemporalEdges(reader, entity.id, "edge", activeCandidates, entityReserve);
    const entityHistory = await visibility.visibleTemporalEdges(reader, entity.id, "history", historicalCandidates, entityReserve);
    entity = await visibility.visibleIndexedRecord(reader, entity, "node");
    if (!await reader.finish()) return revisionError();
    if (!entity) return { error: "Entity is no longer visible" };
    return { entity, relatedEdges, entityHistory, truncated: truncated || visibility.diagnostics().truncated };
  } catch {
    return { error: "Graph index could not be read consistently. Run agentmemory graph-index status." };
  }
}
