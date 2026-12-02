import { pinGraphState } from "../state/graph-generation.js";
import { persistGraphRecords } from "../state/graph-ingestion.js";
import { registerObservationWriter } from "../state/observation-write.js";
import { GRAPH_WRITE_LOCK, scopedNameIndexKey } from "./graph.js";
import { graphNodeProject } from "./graph-query-index.js";
import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { collectAll } from "../state/kv.js";
import { KV, generateId } from "../state/schema.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { recordAudit } from "./audit.js";
import { legacyMeshArchiveError } from "./archive-transfer.js";
import { indexMemory } from "./search.js";
import type {
  MeshPeer,
  Memory,
  Action,
  SemanticMemory,
  ProceduralMemory,
  MemoryRelation,
  GraphNode,
  GraphEdge,
} from "../types.js";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

function isPrivateIP(ip: string): boolean {
  if (ip === "127.0.0.1" || ip === "::1" || ip === "0.0.0.0") return true;
  if (ip.startsWith("10.") || ip.startsWith("192.168.")) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (ip === "169.254.169.254") return true;
  if (ip.startsWith("fe80:") || ip.startsWith("fc00:") || ip.startsWith("fd")) return true;
  if (ip.startsWith("::ffff:")) {
    const v4 = ip.slice(7);
    return isPrivateIP(v4);
  }
  return false;
}

async function isAllowedUrl(urlStr: string): Promise<boolean> {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();

    if (host === "localhost") return false;
    if (isIP(host) && isPrivateIP(host)) return false;

    if (!isIP(host)) {
      try {
        const resolved = await lookup(host, { all: true });
        if (resolved.some((r) => isPrivateIP(r.address))) return false;
      } catch {
        // DNS resolution failed — allow the URL (the actual fetch will fail if unreachable)
      }
    }

    return true;
  } catch {
    return false;
  }
}

const MESH_PULL_PAGE_LIMIT = 500;
const MESH_PULL_MAX_PAGES = 10_000;
type MeshGraphProfile = "windows" | "portable";

const DEFAULT_SHARED_SCOPES = [
  "memories",
  "actions",
  "semantic",
  "procedural",
  "relations",
  "graph:nodes",
  "graph:edges",
];

interface MeshSyncPayload {
  memories?: Memory[];
  actions?: Action[];
  semantic?: SemanticMemory[];
  procedural?: ProceduralMemory[];
  relations?: MemoryRelation[];
  graphNodes?: GraphNode[];
  graphEdges?: GraphEdge[];
}

const PROJECT_MESH_SCOPES = new Set(["memories", "actions"]);
const MESH_COLLECTIONS: Record<keyof MeshSyncPayload, string> = {
  memories: "memories", actions: "actions", semantic: "semantic", procedural: "procedural",
  relations: "relations", graphNodes: "graph:nodes", graphEdges: "graph:edges",
};
function meshProject(peer: MeshPeer): string | undefined {
  const project = peer.syncFilter?.project;
  if (project === undefined) return undefined;
  if (typeof project !== "string" || !project.trim() || project !== project.trim() || project === "*") {
    throw Error("Mesh project filter must be one exact project");
  }
  return project;
}
function exactProjectRows<T extends { project?: string }>(rows: T[], project?: string): T[] {
  return project ? rows.filter(row => row.project === project) : rows;
}
function scopedMeshScopes(peer: MeshPeer, requested: string[] | undefined, project?: string): string[] {
  const scopes = requested ?? peer.sharedScopes;
  if (!project) return scopes;
  if (!Array.isArray(scopes) || scopes.some(scope => typeof scope !== "string")) throw Error("Invalid mesh scopes");
  if (requested?.some(scope => !peer.sharedScopes.includes(scope) || !PROJECT_MESH_SCOPES.has(scope))) {
    throw Error("Mesh scopes override exceeds this peer's exact-project boundary");
  }
  const effective = scopes.filter(scope => PROJECT_MESH_SCOPES.has(scope));
  if (!effective.length) throw Error("Project-scoped mesh requires memories or actions");
  return effective;
}
function validateScopedPayload(data: unknown, scopes: string[], project: string): asserts data is MeshSyncPayload {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw Error("Invalid scoped mesh payload");
  const payload = data as Record<string, unknown>;
  if (payload.success === false || payload.error || payload.partial === true || payload.complete === false || Array.isArray(payload.errors) && payload.errors.length > 0) throw Error("Incomplete scoped mesh response");
  if (scopes.some(scope => !Object.entries(MESH_COLLECTIONS).some(([key, value]) => value === scope && Object.hasOwn(payload, key)))) {
    throw Error("Scoped mesh response omitted a requested collection");
  }
  for (const [key, scope] of Object.entries(MESH_COLLECTIONS)) {
    if (!Object.hasOwn(payload, key)) continue;
    const rows = payload[key];
    if (!Array.isArray(rows)) throw Error(`Invalid scoped mesh collection: ${key}`);
    if (!PROJECT_MESH_SCOPES.has(scope)) {
      if (rows.length) throw Error(`Global mesh collection cannot be verified for project ${project}: ${key}`);
      continue;
    }
    for (const row of rows) {
      if (!row || typeof row !== "object" || Array.isArray(row) || row.project !== project) throw Error(`Mesh project mismatch in ${key}`);
      if (scopes.includes(scope) && (typeof row.id !== "string" || !row.id.trim() || typeof row.updatedAt !== "string" || !Number.isFinite(Date.parse(row.updatedAt)))) {
        throw Error(`Invalid scoped mesh row in ${key}`);
      }
    }
  }
}

async function lwwMergeList<T extends { id: string }>(
  kv: StateKV,
  scope: string,
  items: T[] | undefined,
  lockPrefix: string,
  tsField: "updatedAt" | "createdAt",
  project?: string,
  onWrite?: (item: T) => Promise<void>,
): Promise<number> {
  if (!items || !Array.isArray(items)) return 0;
  let count = 0;
  for (const item of items) {
    if (!item.id || typeof item.id !== "string") continue;
    const ts = (item as Record<string, unknown>)[tsField];
    if (typeof ts !== "string" || Number.isNaN(new Date(ts).getTime())) continue;
    const merge = () => withKeyedLock(`${lockPrefix}:${item.id}`, async () => {
      const existing = await kv.get<T>(scope, item.id);
      if (project && ((item as { project?: string }).project !== project || existing && (existing as { project?: string }).project !== project)) {
        throw Error("Mesh row ownership changed before write");
      }
      if (!existing) {
        await kv.set(scope, item.id, item);
        return true;
      }
      const existingTs = (existing as Record<string, unknown>)[tsField] as string;
      if (new Date(ts) > new Date(existingTs)) {
        await kv.set(scope, item.id, item);
        return true;
      }
      return false;
    });
    const wrote = scope === KV.memories ? await withKeyedLock("mem:remember", merge) : await merge();
    if (wrote) {
      count++;
      if (onWrite) await onWrite(item);
    }
  }
  return count;
}

function graphEdgeTs(edge: GraphEdge, profile: MeshGraphProfile): string {
  return profile === "windows" ? edge.updatedAt || edge.createdAt : edge.createdAt;
}

async function mergeGraphDelta(
  kv: StateKV, nodes: GraphNode[], edges: GraphEdge[], profile: MeshGraphProfile,
): Promise<number> {
  if (!nodes.length && !edges.length) return 0;
  return withKeyedLock(GRAPH_WRITE_LOCK, () => withKeyedLock("graph:persist", async () => {
    const graph = await persistGraphRecords(kv, nodes, edges, {
      mode: "lww",
      ...(profile === "windows" ? {
        preserveSourceIds: true,
        windowsLww: { nodeKey: (node: GraphNode) => {
          const project = graphNodeProject(node);
          return project ? scopedNameIndexKey(project, node.type, node.name) : node.type + "|" + node.name;
        } },
      } : {}),
    });
    return graph.nodesWritten + graph.edgesWritten;
  }));
}

function graphNodeTs(node: GraphNode): string {
  return node.updatedAt || node.createdAt;
}

export function registerMeshFunction(
  sdk: IIIClient,
  state: StateKV,
  meshAuthToken?: string,
  graphProfile: MeshGraphProfile = "windows",
): void {
  const kv = state;
  sdk.registerFunction("mem::mesh-register",
    async (data: {
      url: string;
      name: string;
      sharedScopes?: string[];
      syncFilter?: { project?: string };
    }) => {
      if (!data || typeof data !== "object") {
        return { success: false, error: "payload required" };
      }
      if (!data.url || !data.name) {
        return { success: false, error: "url and name are required" };
      }

      if (!(await isAllowedUrl(data.url))) {
        return { success: false, error: "URL blocked: private/local address not allowed" };
      }

      const existing = await kv.list<MeshPeer>(KV.mesh);
      const duplicate = existing.find((p) => p.url === data.url);
      if (duplicate) {
        return { success: false, error: "peer already registered", peerId: duplicate.id };
      }

      const peer: MeshPeer = {
        id: generateId("peer"),
        url: data.url,
        name: data.name,
        status: "disconnected",
        sharedScopes: data.sharedScopes || DEFAULT_SHARED_SCOPES,
        syncFilter: data.syncFilter,
      };

      await kv.set(KV.mesh, peer.id, peer);
      await recordAudit(kv, "mesh_sync", "mem::mesh-register", [peer.id], {
        action: "mesh.register",
        peerId: peer.id,
        name: peer.name,
        url: peer.url,
        sharedScopes: peer.sharedScopes,
      });
      return { success: true, peer };
    },
  );

  sdk.registerFunction("mem::mesh-list", 
    async () => {
      const peers = await kv.list<MeshPeer>(KV.mesh);
      return { success: true, peers };
    },
  );

  registerObservationWriter(sdk, "mem::mesh-sync",
    async (data: { peerId?: string; scopes?: string[]; direction?: "push" | "pull" | "both" }) => {
      const kv = await pinGraphState(state);
      if (!meshAuthToken) {
        return {
          success: false,
          error: "mesh sync requires AGENTMEMORY_SECRET",
        };
      }
      if (!data || typeof data !== "object") {
        data = {};
      }

      const direction = data.direction || "both";
      const archiveError = await legacyMeshArchiveError(kv);
      if (archiveError) return { success: false, error: archiveError };
      let peers: MeshPeer[];

      if (data.peerId) {
        const peer = await kv.get<MeshPeer>(KV.mesh, data.peerId);
        if (!peer) return { success: false, error: "peer not found" };
        peers = [peer];
      } else {
        peers = await kv.list<MeshPeer>(KV.mesh);
      }

      const results: Array<{
        peerId: string;
        peerName: string;
        pushed: number;
        pulled: number;
        errors: string[];
        retryable?: boolean;
        partial?: boolean;
      }> = [];

      for (const peer of peers) {
        const result = {
          peerId: peer.id,
          peerName: peer.name,
          pushed: 0,
          pulled: 0,
          errors: [] as string[],
        };

        peer.status = "syncing";
        await kv.set(KV.mesh, peer.id, peer);
        await recordAudit(kv, "mesh_sync", "mem::mesh-sync", [peer.id], {
          action: "mesh.sync.start",
          direction,
          scopes: data.scopes || peer.sharedScopes,
        });

        let scopes = data.scopes || peer.sharedScopes;
        let project: string | undefined;
        let subset = false;
        try {
          project = meshProject(peer);
          scopes = scopedMeshScopes(peer, data.scopes, project);
          const configuredScopes = scopedMeshScopes(peer, undefined, project);
          subset = configuredScopes.some(scope => !scopes.includes(scope));
          if (!(await isAllowedUrl(peer.url))) {
            result.errors.push("peer URL blocked: private/local address not allowed");
            peer.status = "error";
            await kv.set(KV.mesh, peer.id, peer);
            await recordAudit(kv, "mesh_sync", "mem::mesh-sync", [peer.id], {
              action: "mesh.sync.error",
              error: "peer URL blocked: private/local address not allowed",
            });
            results.push(result);
            continue;
          }

          const syncStartedAt = new Date().toISOString();
          if (direction === "push" || direction === "both") {
            const pushData = await collectSyncData(kv, scopes, graphProfile, peer.lastSyncAt, project ? { project } : undefined);
            if (project) validateScopedPayload(pushData, scopes, project);
            try {
              const response = await fetch(`${peer.url}/agentmemory/mesh/receive`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${meshAuthToken}`,
                },
                body: JSON.stringify(pushData),
                signal: AbortSignal.timeout(30000),
                redirect: "error",
              });
              if (response.ok) {
                const body = (await response.json()) as { accepted: number; success?: boolean; error?: string; errors?: unknown[]; partial?: boolean; complete?: boolean };
                if (body.success === false) result.errors.push(`push rejected: ${body.error || "peer refused the payload"}`);
                else if (project && (!Number.isInteger(body.accepted) || body.accepted < 0 || body.partial === true || body.complete === false || Boolean(body.error) || Array.isArray(body.errors) && body.errors.length > 0)) result.errors.push("push returned an incomplete acknowledgement");
                else result.pushed = body.accepted || 0;
              } else {
                result.errors.push(`push failed: HTTP ${response.status}`);
              }
            } catch (err) {
              result.errors.push(`push failed: ${String(err)}`);
            }
          }

          if (direction === "pull" || direction === "both") {
            try {
              const url = new URL(peer.url + "/agentmemory/mesh/export");
              url.searchParams.set("since", peer.lastSyncAt || "");
              url.searchParams.set("limit", String(MESH_PULL_PAGE_LIMIT));
              if (project) url.searchParams.set("project", project);
              let cursor: string | undefined;
              let pulled = 0;
              const cursors = new Set<string>();
              for (let page = 0; page < MESH_PULL_MAX_PAGES; page++) {
                if (cursor) url.searchParams.set("cursor", cursor);
                const response = await fetch(url.toString(), {
                  headers: { Authorization: "Bearer " + meshAuthToken },
                  signal: AbortSignal.timeout(30000),
                  redirect: "error",
                });
                if (!response.ok) throw Error("HTTP " + response.status);
                const body: unknown = await response.json();
                if (!body || typeof body !== "object" || Array.isArray(body)) throw Error("Invalid mesh payload");
                const payload = body as Record<string, unknown>;
                if (payload.success === false || payload.error || payload.partial === true ||
                    payload.complete === false || (Array.isArray(payload.errors) && payload.errors.length)) {
                  throw Error("Incomplete mesh response");
                }
                const next = payload.nextCursor;
                if (next !== undefined && (typeof next !== "string" || !next.trim())) throw Error("Invalid mesh cursor");
                if (next && cursors.has(next)) throw Error("cursor did not advance");
                if (next && page + 1 === MESH_PULL_MAX_PAGES) throw Error("page limit reached");
                for (const [key, scope] of Object.entries(MESH_COLLECTIONS)) {
                  if (Object.hasOwn(payload, key)) {
                    if (!Array.isArray(payload[key])) throw Error("Invalid mesh collection: " + key);
                  } else if ((project || cursor || next) && scopes.includes(scope)) {
                    throw Error("Paged mesh response omitted a requested collection");
                  }
                }
                pulled += await applySyncData(kv, payload as MeshSyncPayload, scopes, graphProfile, project);
                if (!next) {
                  result.pulled = pulled;
                  break;
                }
                cursors.add(next);
                cursor = next;
              }
            } catch (err) {
              result.errors.push("pull failed: " + String(err));
            }
          }

          peer.status = result.errors.length > 0 ? "error" : "connected";
          if (result.errors.length === 0 && !subset) {
            peer.lastSyncAt = syncStartedAt;
          }
        } catch (err) {
          peer.status = "disconnected";
          result.errors.push(String(err));
        }

        await kv.set(KV.mesh, peer.id, peer);
        await recordAudit(kv, "mesh_sync", "mem::mesh-sync", [peer.id], {
          action: result.errors.length > 0 ? "mesh.sync.error" : "mesh.sync.complete",
          direction,
          scopes,
          pushed: result.pushed,
          pulled: result.pulled,
          errors: result.errors,
          lastSyncAt: peer.lastSyncAt,
        });
        results.push({ ...result, ...(project ? { retryable: result.errors.length > 0, ...(subset ? { partial: true } : {}) } : {}) });
      }

      return { success: true, results };
    },
  );

  registerObservationWriter(sdk, "mem::mesh-receive",
    async (data: MeshSyncPayload) => {
      const kv = await pinGraphState(state);
      if (!data || typeof data !== "object") {
        return { success: false, error: "payload required" };
      }
      const archiveError = await legacyMeshArchiveError(kv, data);
      if (archiveError) return { success: false, error: archiveError };
      kv.assertRecoveryImportAllowed(data);
      let accepted = 0;

      accepted += await lwwMergeList(kv, KV.memories, data.memories, "mem:memory", "updatedAt", undefined, (memory) => indexMemory(kv, memory));
      accepted += await lwwMergeList(kv, KV.actions, data.actions, "mem:action", "updatedAt");
      accepted += await lwwMergeList(kv, KV.semantic, data.semantic, "mem:semantic", "updatedAt");
      accepted += await lwwMergeList(kv, KV.procedural, data.procedural, "mem:procedural", "updatedAt");
      if (data.relations && Array.isArray(data.relations)) {
        for (const rel of data.relations) {
          if (!rel.sourceId || !rel.targetId || !rel.type) continue;
          const relKey = `${rel.sourceId}:${rel.targetId}:${rel.type}`;
          await withKeyedLock(`mem:relation:${relKey}`, async () => {
            const existing = await kv.get<MemoryRelation>(KV.relations, relKey);
            if (!existing) {
              await kv.set(KV.relations, relKey, rel);
              await recordAudit(kv, "mesh_sync", "mem::mesh-receive", [relKey], {
                action: "mesh.receive.relation",
                accepted: true,
              });
              accepted++;
            }
          });
        }
      }
      accepted += await mergeGraphDelta(
        kv,
        Array.isArray(data.graphNodes) ? data.graphNodes : [],
        Array.isArray(data.graphEdges) ? data.graphEdges : [],
        graphProfile,
      );
      await recordAudit(kv, "mesh_sync", "mem::mesh-receive", [], {
        action: "mesh.receive",
        accepted,
      });

      return { success: true, accepted };
    },
  );

  sdk.registerFunction("mem::mesh-remove",
    async (data: { peerId: string }) => {
      if (!data || typeof data !== "object" || !data.peerId) {
        return { success: false, error: "peerId is required" };
      }
      await kv.delete(KV.mesh, data.peerId);
      await recordAudit(kv, "mesh_sync", "mem::mesh-remove", [data.peerId], {
        action: "mesh.remove",
      });
      return { success: true };
    },
  );
}

function deltaFilter<T>(
  items: T[],
  sinceTime: number,
  tsField: "updatedAt" | "createdAt",
): T[] {
  return items.filter(
    (item) => new Date((item as Record<string, unknown>)[tsField] as string).getTime() > sinceTime,
  );
}

async function collectSyncData(
  kv: StateKV,
  scopes: string[],
  graphProfile: MeshGraphProfile,
  since?: string,
  syncFilter?: { project?: string },
): Promise<MeshSyncPayload> {
  const result: MeshSyncPayload = {};
  const parsed = since ? new Date(since).getTime() : 0;
  const sinceTime = Number.isNaN(parsed) ? 0 : parsed;

  if (scopes.includes("memories")) {
    const all = await collectAll<Memory>(kv, KV.memories);
    result.memories = deltaFilter(exactProjectRows(all, syncFilter?.project), sinceTime, "updatedAt");
  }

  if (scopes.includes("actions")) {
    const all = exactProjectRows(await collectAll<Action>(kv, KV.actions), syncFilter?.project);
    result.actions = deltaFilter(all, sinceTime, "updatedAt");
  }

  const projectScoped = !!syncFilter?.project;

  if (scopes.includes("semantic") && !projectScoped) {
    const all = await collectAll<SemanticMemory>(kv, KV.semantic);
    result.semantic = deltaFilter(all, sinceTime, "updatedAt");
  }

  if (scopes.includes("procedural") && !projectScoped) {
    const all = await collectAll<ProceduralMemory>(kv, KV.procedural);
    result.procedural = deltaFilter(all, sinceTime, "updatedAt");
  }

  if (scopes.includes("relations") && !projectScoped) {
    const all = await collectAll<MemoryRelation>(kv, KV.relations);
    result.relations = deltaFilter(all, sinceTime, "createdAt");
  }

  if (scopes.includes("graph:nodes") && !projectScoped) {
    const all = await collectAll<GraphNode>(kv, KV.graphNodes);
    result.graphNodes = all.filter(
      (n) => new Date(graphNodeTs(n)).getTime() > sinceTime,
    );
  }

  if (scopes.includes("graph:edges") && !projectScoped) {
    const all = await collectAll<GraphEdge>(kv, KV.graphEdges);
    result.graphEdges = all.filter(
      (edge) => new Date(graphEdgeTs(edge, graphProfile)).getTime() > sinceTime,
    );
  }

  return result;
}

async function applySyncData(
  kv: StateKV,
  data: MeshSyncPayload,
  scopes: string[],
  graphProfile: MeshGraphProfile,
  project?: string,
): Promise<number> {
  if (project) {
    validateScopedPayload(data, scopes, project);
    for (const [key, scope] of Object.entries(MESH_COLLECTIONS)) {
      if (!scopes.includes(scope) || !PROJECT_MESH_SCOPES.has(scope)) continue;
      for (const row of (data as Record<string, Array<{ id: string }>>)[key] ?? []) {
        const existing = await kv.get<{ project?: string }>(scope === "memories" ? KV.memories : KV.actions, row.id);
        if (existing && existing.project !== project) throw Error("Mesh incoming ID belongs to another or unknown project");
      }
    }
  }
  const archiveError = await legacyMeshArchiveError(kv, data);
  if (archiveError) throw new Error(archiveError);
  kv.assertRecoveryImportAllowed(data);
  let applied = 0;

  if (scopes.includes("memories")) {
    applied += await lwwMergeList(kv, KV.memories, data.memories, "mem:memory", "updatedAt", project, (memory) => indexMemory(kv, memory));
  }
  if (scopes.includes("actions")) {
    applied += await lwwMergeList(kv, KV.actions, data.actions, "mem:action", "updatedAt", project);
  }
  if (scopes.includes("semantic")) {
    applied += await lwwMergeList(kv, KV.semantic, data.semantic, "mem:semantic", "updatedAt");
  }
  if (scopes.includes("procedural")) {
    applied += await lwwMergeList(kv, KV.procedural, data.procedural, "mem:procedural", "updatedAt");
  }
  if (scopes.includes("relations") && data.relations) {
    for (const rel of data.relations) {
      if (!rel.sourceId || !rel.targetId || !rel.type) continue;
      const relKey = `${rel.sourceId}:${rel.targetId}:${rel.type}`;
      const wrote = await withKeyedLock(`mem:relation:${relKey}`, async () => {
        const existing = await kv.get<MemoryRelation>(KV.relations, relKey);
        if (!existing) {
          await kv.set(KV.relations, relKey, rel);
          return true;
        }
        return false;
      });
      if (wrote) applied++;
    }
  }
  applied += await mergeGraphDelta(
    kv,
    scopes.includes("graph:nodes") && Array.isArray(data.graphNodes) ? data.graphNodes : [],
    scopes.includes("graph:edges") && Array.isArray(data.graphEdges) ? data.graphEdges : [],
    graphProfile,
  );

  return applied;
}
