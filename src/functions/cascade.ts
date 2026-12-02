import { createHash } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { getGraphGeneration, pinGraphState, readActiveGraphGeneration } from "../state/graph-generation.js";
import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { collectAll } from "../state/kv.js";
import { KV } from "../state/schema.js";
import { createGraphIndexReader, getGraphIndexStatus, mutateIndexedGraphRecord } from "../state/graph-retrieval-index.js";
import type { Memory, GraphCascadeProgress, GraphNode, GraphEdge, GraphSnapshot, GraphMutationWrite } from "../types.js";
import { safeAudit } from "./audit.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { withoutGraphRecovery } from "../state/graph-consistency.js";

type Cursor = GraphCascadeProgress & {
  build?: string; revision?: number; phase?: "nodes" | "edges";
  page?: string | null; node?: string; adjacent?: string | null;
};
type Row = GraphNode | GraphEdge;
function eligible(row: Row | null): row is Row {
  return row !== null && !row.stale && !(row.sourceSessionIds?.length);
}
async function staleRows(kv: StateKV, rows: Row[], windowsSnapshot: boolean, now: string): Promise<Row[]> {
  if (!rows.length) return [];
  const snapshot = windowsSnapshot ? await kv.get<GraphSnapshot>(KV.graphSnapshot, "current") : null;
  if (windowsSnapshot) await kv.delete(KV.graphQueryManifest, "current");
  if (snapshot && (snapshot.version !== 1 || snapshot.dirty || snapshot.pendingMutation)) throw Error("Graph snapshot requires recovery");
  if (!snapshot) {
    const changed: Row[] = [];
    for (const row of rows) {
      const kind = "sourceNodeId" in row ? "edge" : "node";
      if (await mutateIndexedGraphRecord(kv, kind, row.id, latest =>
        eligible(latest) && JSON.stringify(latest) === JSON.stringify(row)
          ? { ...latest, stale: true, updatedAt: now } : undefined)) changed.push(row);
    }
    return changed;
  }
  const next = structuredClone(snapshot);
  const deadNodes = new Set<string>(), deadEdges = new Set<string>();
  const degrees = new Map<string, number>();
  const writes: GraphMutationWrite[] = rows.map(row => {
    const edge = "sourceNodeId" in row;
    if (edge) {
      deadEdges.add(row.id);
      for (const id of [row.sourceNodeId, row.targetNodeId]) degrees.set(id, (degrees.get(id) ?? 0) + 1);
      next.stats.totalEdges = Math.max(0, next.stats.totalEdges - 1);
      next.stats.edgesByType[row.type] = Math.max(0, (next.stats.edgesByType[row.type] ?? 0) - 1);
    } else {
      deadNodes.add(row.id);
      next.stats.totalNodes = Math.max(0, next.stats.totalNodes - 1);
      next.stats.nodesByType[row.type] = Math.max(0, (next.stats.nodesByType[row.type] ?? 0) - 1);
      delete next.topDegrees[row.id];
    }
    return { scope: edge ? KV.graphEdges : KV.graphNodes, key: row.id, value: { ...row, stale: true, updatedAt: now } };
  });
  for (const [id, delta] of degrees) {
    const saved = Object.hasOwn(next.topDegrees, id) ? next.topDegrees[id]! : await kv.get<number>(KV.graphNodeDegree, id);
    if (typeof saved !== "number") continue;
    const value = Math.max(0, saved - delta);
    if (Object.hasOwn(next.topDegrees, id)) next.topDegrees[id] = value;
    writes.push({ scope: KV.graphNodeDegree, key: id, value });
  }
  next.topNodes = next.topNodes.filter(node => !deadNodes.has(node.id));
  next.topEdges = next.topEdges.filter(edge => !deadEdges.has(edge.id) && !deadNodes.has(edge.sourceNodeId) && !deadNodes.has(edge.targetNodeId));
  next.sampleIncomplete = true;
  next.updatedAt = now;
  const pending = { ...snapshot, dirty: true, pendingMutation: { writes, snapshot: next } };
  if (Buffer.byteLength(JSON.stringify(pending)) > 8 * 1024 * 1024) throw Error("Cascade snapshot journal exceeds storage budget");
  await withoutGraphRecovery(async () => {
    await kv.set(KV.graphSnapshot, "current", pending);
    for (const write of writes) await kv.set(write.scope, write.key, write.value);
    await kv.set(KV.graphSnapshot, "current", next);
  });
  return rows;
}

export function registerCascadeFunction(sdk: IIIClient, state: StateKV, windowsSnapshot = false): void {
  sdk.registerFunction("mem::cascade-update", 
    async (data: { supersededMemoryId: string }) => {
      if (!data || !data.supersededMemoryId || typeof data.supersededMemoryId !== "string") {
        return { success: false, error: "supersededMemoryId is required" };
      }

      const kv = await pinGraphState(state);
      const superseded = await kv.get<Memory>(KV.memories, data.supersededMemoryId);
      if (!superseded) {
        return { success: false, error: "superseded memory not found" };
      }

      let flaggedNodes = 0;
      let flaggedEdges = 0;
      let flaggedMemories = 0;

      const sourceIds = [...new Set(superseded.sourceObservationIds ?? [])];
      let graphDeferred = false;
      let graphReason: string | undefined;
      let graphTruncated = false;
      let progressSaved = true;
      const progressKey = `cascade:${createHash("sha256").update(data.supersededMemoryId).digest("hex")}`;
      const fingerprint = (ids: string[]) => createHash("sha256").update(JSON.stringify([...new Set(ids)])).digest("hex");
      const generation = await getGraphGeneration(kv);
      const sourceFingerprint = fingerprint(sourceIds);
      let again = true;
      while (again) {
        again = false;
        try {
          await withKeyedLock("mem:graph-write", () => withKeyedLock("graph:persist", () => withKeyedLock(`graph:retrieval:${generation ?? "legacy"}`, async () => {
            if (await readActiveGraphGeneration(state) !== generation) {
              graphDeferred = true; graphReason = "Active graph generation changed; retry cascade-update."; return;
            }
            const memory = await kv.get<Memory>(KV.memories, data.supersededMemoryId);
            if (!memory || fingerprint(memory.sourceObservationIds ?? []) !== sourceFingerprint) {
              graphDeferred = true; graphReason = "Memory provenance changed; retry cascade-update."; return;
            }
            if (!sourceIds.length) { await kv.delete(KV.graphControl, progressKey); return; }
            const base: Cursor = { schema: 1, generation, sourceFingerprint, offset: 0,
              reason: "Retry cascade-update to continue.", updatedAt: new Date().toISOString() };
            const prior = await kv.get<Cursor>(KV.graphControl, progressKey);
            if (windowsSnapshot) await kv.get<GraphSnapshot>(KV.graphSnapshot, "current");
            const reader = await createGraphIndexReader(kv, { maxReads: 512 });
            if (!reader || reader.status.incompleteRecords > 0) {
              graphDeferred = true;
              graphReason = !reader ? "Graph index is unavailable; recover it and retry cascade-update."
                : "Graph index coverage is partial; repair oversized records and retry cascade-update.";
              if (!prior || prior.generation !== generation || prior.sourceFingerprint !== sourceFingerprint) await kv.set<Cursor>(KV.graphControl, progressKey, { ...base, reason: graphReason });
              return;
            }
            const c: Cursor = prior?.schema === 1 && prior.generation === generation && prior.sourceFingerprint === sourceFingerprint &&
              prior.build === reader.status.buildId && prior.revision === reader.status.revision &&
              Number.isSafeInteger(prior.offset) && prior.offset >= 0 && prior.offset < sourceIds.length ? { ...prior } : base;
            const observationId = sourceIds[c.offset]!;
            if (typeof observationId !== "string" || !observationId || Buffer.byteLength(observationId) > 1024) {
              graphDeferred = true; graphReason = "Invalid source observation ID."; return;
            }
            const rows: Row[] = [];
            if (c.phase !== "nodes") {
              const edges = await reader.posting("edgeObservation", observationId, { cursor: c.page, limit: 32 });
              for (const id of edges.ids) {
                const edge = await reader.readFresh<GraphEdge>(KV.graphEdges, id);
                if (eligible(edge) && edge.sourceObservationIds?.includes(observationId)) rows.push(edge);
              }
              c.page = edges.cursor;
              if (rows.length) c.page = null;
              else if (!edges.cursor) c.phase = "nodes";
            } else {
              let node: GraphNode | null = null;
              if (c.node) node = await reader.readFresh<GraphNode>(KV.graphNodes, c.node);
              if (!c.node) {
                const nodes = await reader.posting("observation", observationId, { cursor: c.page, limit: 32 });
                for (const id of nodes.ids) {
                  const value = await reader.readFresh<GraphNode>(KV.graphNodes, id);
                  if (eligible(value) && value.sourceObservationIds?.includes(observationId)) { node = value; c.node = id; break; }
                }
                if (!c.node) {
                  c.page = nodes.cursor;
                  if (!c.page) { c.offset++; c.phase = "edges"; }
                }
              }
              if (c.node && (!eligible(node) || !node.sourceObservationIds?.includes(observationId))) {
                delete c.node; c.adjacent = null; c.page = null;
              } else if (c.node && node) {
                const edges = await reader.posting("adjacency", c.node, { cursor: c.adjacent, limit: 32 });
                for (const id of edges.ids) {
                  const edge = await reader.readFresh<GraphEdge>(KV.graphEdges, id);
                  if (eligible(edge) && (edge.sourceNodeId === c.node || edge.targetNodeId === c.node)) rows.push(edge);
                }
                c.adjacent = edges.cursor;
                if (rows.length) { c.adjacent = null; c.page = null; }
                else if (!edges.cursor) { rows.push(node); delete c.node; c.adjacent = null; c.page = null; }
              }
            }
            if (reader.exhausted || !await reader.finish()) {
              graphDeferred = true; graphTruncated = reader.exhausted;
              graphReason = "Cascade discovery exceeded its budget or the index changed; retry cascade-update."; return;
            }
            const now = new Date().toISOString();
            for (const row of await staleRows(kv, rows, windowsSnapshot, now)) {
              const edge = "sourceNodeId" in row;
              if (edge) flaggedEdges++; else flaggedNodes++;
              await safeAudit(kv, "consolidate", "mem::cascade-update", [row.id], {
                resourceType: edge ? "GraphEdge" : "GraphNode",
                change: "marked stale from superseded memory", supersededMemoryId: data.supersededMemoryId,
              });
            }
            const status = rows.length ? await getGraphIndexStatus(kv) : reader.status;
            if (!status || status.status !== "ready" || status.pending || status.batchPending ||
                status.buildId !== reader.status.buildId || await readActiveGraphGeneration(state) !== generation) {
              graphDeferred = true; graphReason = "Graph changed during cascade commit; retry cascade-update."; return;
            }
            if (c.offset >= sourceIds.length) await kv.delete(KV.graphControl, progressKey);
            else {
              await kv.set<Cursor>(KV.graphControl, progressKey, { ...c, build: status.buildId, revision: status.revision, updatedAt: now });
              again = true;
            }
          })));
        } catch {
          graphDeferred = true; progressSaved = false;
          graphReason = "Cascade or progress storage failed; recover the index and retry cascade-update.";
        }
        if (again) await yieldToEventLoop();
      }

      const supersededConcepts = new Set(
        (superseded.concepts ?? []).map((c) => c.toLowerCase()),
      );
      if (supersededConcepts.size >= 2) {
        const allMemories = await collectAll<Memory>(kv, KV.memories);
        for (const mem of allMemories) {
          if (mem.id === data.supersededMemoryId) continue;
          if (!mem.isLatest) continue;

          const sharedCount = (mem.concepts ?? []).filter((c) =>
            supersededConcepts.has(c.toLowerCase()),
          ).length;
          if (sharedCount >= 2) {
            flaggedMemories++;
          }
        }
      }

      return {
        success: true,
        graphDeferred,
        graphTruncated,
        ...(graphDeferred ? { graphReason, retryable: true, progressSaved } : {}),
        flagged: {
          nodes: flaggedNodes,
          edges: flaggedEdges,
          siblingMemories: flaggedMemories,
        },
        total: flaggedNodes + flaggedEdges + flaggedMemories,
      };
    },
  );
}
