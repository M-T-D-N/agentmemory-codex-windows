import { describe, expect, it, vi } from "vitest";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { KV } from "../src/state/schema.js";
import { registerGraphFunction } from "../src/functions/graph.js";
import { changeArchiveState } from "../src/functions/archive.js";
import { GraphIndexMigrationController } from "../src/state/graph-index-migration.js";
import { indexObservationSession } from "../src/state/obs-index.js";
import { GraphRetrieval } from "../src/functions/graph-retrieval.js";
import type { ArchiveTarget, GraphQueryResult } from "../src/types.js";

vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
async function fixture() {
  const kv = mockKV(), sdk = mockSdk({ looseTrigger: true });
  registerGraphFunction(sdk as never, kv as never, { name: "noop" } as never);
  const stamp = "2026-09-13T00:00:00Z";
  for (const id of ["a", "b", "c"]) await kv.set(KV.graphNodes, id, { id, project: "p", type: "concept", name: "Concept " + id,
    properties: {}, sourceSessionIds: ["s"], sourceObservationIds: ["o"], createdAt: stamp });
  for (const [id, sourceNodeId, targetNodeId] of [["ab", "a", "b"], ["bc", "b", "c"]]) await kv.set(KV.graphEdges, id, {
    id, sourceNodeId, targetNodeId, project: "p", type: "related_to", weight: 1, createdAt: stamp,
    sourceSessionIds: ["s"], sourceObservationIds: ["o"], isLatest: true });
  expect(await sdk.trigger("mem::graph-snapshot-rebuild", { force: true })).toMatchObject({ success: true });
  const originalNodes = structuredClone(await kv.list(KV.graphNodes)), originalEdges = structuredClone(await kv.list(KV.graphEdges));
  const change = async (target: ArchiveTarget, action: "archive" | "restore" = "archive") => {
    const preview = await changeArchiveState(kv as never, { target, project: "p", action });
    return changeArchiveState(kv as never, { target, project: "p", action, dryRun: false,
      expectedDigest: preview.expectedDigest, expectedRevision: preview.expectedRevision, reason: "Reviewed graph fixture" });
  };
  const query = (input: object = {}) => sdk.trigger("mem::graph-query", input) as Promise<GraphQueryResult>;
  return { kv, sdk, query, change, originalNodes, originalEdges };
}

describe("archive-aware graph query and traversal", () => {
  it("binds page and node reads to a maintained index publication and archive revision", async () => {
    const f = await fixture();
    const project = "p";
    const page = await f.query({ project, limit: 1 });
    const point = await f.query({ project, startNodeId: "c", limit: 1 });
    expect(page.graphRevision).toMatch(/^[0-9a-f]{64}$/);
    expect(point.graphRevision).toBe(page.graphRevision);
    expect((await f.query({ project: "unrelated" })).graphRevision).not.toBe(page.graphRevision);
    await f.change({ kind: "graph_node", id: "a" });
    const archived = await f.query({ project });
    expect(archived.graphRevision).toMatch(/^[0-9a-f]{64}$/);
    expect(archived.graphRevision).not.toBe(page.graphRevision);
    expect(archived.graphEpoch).toBe(page.graphEpoch);
  });
  it("cannot combine disjoint nodes from two equal-count index publications in the same epoch", async () => {
    const f = await fixture();
    const project = "p";
    const before = await f.query({ project });
    const oldNode = before.nodes.find(n => n.id === "a")!;
    expect((await f.query({ project, startNodeId: oldNode.id })).graphRevision).toBe(before.graphRevision);
    expect(before.nodes.map(n => n.id)).not.toContain("replacement");
    await f.kv.delete(KV.graphNodes, oldNode.id);
    await f.kv.set(KV.graphNodes, "replacement", { ...oldNode, id: "replacement", name: "Synthetic replacement" });
    await f.sdk.trigger("mem::graph-snapshot-rebuild", { force: true });
    const after = await f.query({ project });
    expect(after.totalNodes).toBe(before.totalNodes);
    expect(after.graphEpoch).toBe(before.graphEpoch);
    expect(after.graphRevision).toMatch(/^[0-9a-f]{64}$/);
    expect(after.graphRevision).not.toBe(before.graphRevision);
    expect(after.nodes.map(n => n.id)).not.toContain(oldNode.id);
    const point = await f.query({ project, startNodeId: "replacement" });
    expect(point.nodes.map(n => n.id)).toContain("replacement");
    expect(point.graphRevision).toBe(after.graphRevision);
  });
  it("withholds the revision for a legacy unbound manifest and for unstable source visibility", async () => {
    const f = await fixture();
    const project = "p";
    const manifest = await f.kv.get<Record<string, unknown>>(KV.graphQueryManifest, "current");
    const { publicationId, ...legacy } = manifest!;
    expect(publicationId).toBeTruthy();
    await f.kv.set(KV.graphQueryManifest, "current", legacy);
    expect((await f.query({ project })).graphRevision).toBeUndefined();
    await f.kv.set(KV.graphQueryManifest, "current", manifest);
    const originalGet = f.kv.get;
    let reads = 0;
    f.kv.get = async (scope, key) => {
      if (scope === KV.sessions && key === "s" && ++reads > 1) return { id: "s", captureExcluded: true } as any;
      return originalGet(scope, key);
    };
    const unstable = await f.query({ project, startNodeId: "a", limit: 1 });
    expect(unstable).toMatchObject({ nodes: [], edges: [], totalsExact: false });
    expect(unstable.graphRevision).toBeUndefined();
  });
  it("bounds a high-degree walk before hydration and never labels its inventory complete", async () => {
    const f = await fixture();
    for (let i = 0; i < 180; i++) {
      const id = `leaf-${i}`;
      await f.kv.set(KV.graphNodes, id, { ...f.originalNodes[0], id, name: id });
      await f.kv.set(KV.graphEdges, id, { ...f.originalEdges[0], id, sourceNodeId: "a", targetNodeId: id });
    }
    await f.sdk.trigger("mem::graph-snapshot-rebuild", { force: true });
    const get = vi.spyOn(f.kv, "get");
    const page = await f.query({ project: "p", startNodeId: "a", maxDepth: 1, limit: 8, edgeLimit: 8 });
    expect(page).toMatchObject({ truncated: true, totalsExact: false, edgeInventoryExact: false, edgeTruncated: true });
    expect(page.warning).toMatch(/work limit/);
    expect(page.nodes).toHaveLength(8);
    expect(get.mock.calls.filter(([scope]) => scope === KV.graphNodes).length).toBeLessThanOrEqual(64);
    expect(get.mock.calls.filter(([scope]) => scope === KV.graphEdges).length).toBeLessThanOrEqual(72);
  });
  it("bounds dense page edge hydration while keeping exact edge pagination available", async () => {
    const f = await fixture();
    for (let i = 0; i < 48; i++) await f.kv.set(KV.graphNodes, `dense-${i}`, { ...f.originalNodes[0], id: `dense-${i}`, name: `Dense ${i}` });
    for (let i = 0; i < 48; i++) for (let j = i + 1; j < 48; j++) {
      const id = `dense-${i}-${j}`;
      await f.kv.set(KV.graphEdges, id, { ...f.originalEdges[0], id, sourceNodeId: `dense-${i}`, targetNodeId: `dense-${j}` });
    }
    await f.sdk.trigger("mem::graph-snapshot-rebuild", { force: true });
    const page = await f.query({ project: "p", query: "Dense", limit: 500, edgeLimit: 1000 });
    expect(page.edges).toHaveLength(1000);
    expect(page).toMatchObject({ totalNodes: 48, totalEdges: 1128, truncated: true, edgeInventoryExact: true, edgeTruncated: true });
    expect(page.warning).toMatch(/response limit/);
    const next = await f.query({ project: "p", query: "Dense", limit: 1, edgeLimit: 1000, edgeOffset: 1000 });
    expect(next.edgeInventory).toHaveLength(128);
    expect(next.edgeTruncated).toBe(false);
  });
  it("filters before paging, counts and traversal while retaining original graph provenance", async () => {
    const f = await fixture();
    await f.change({ kind: "graph_node", id: "b" });
    for (const input of [{}, { project: "p" }, { project: "*", query: "Concept" }]) {
      const first = await f.query({ ...input, limit: 1, edgeLimit: 1 });
      expect(first).toMatchObject({ totalNodes: 2, totalEdges: 0, edgeInventory: [], edgeInventoryExact: true, truncated: true });
      expect(first.nodes.map(row => row.id)).toEqual(["a"]);
      expect((await f.query({ ...input, limit: 1, offset: 1 })).nodes.map(row => row.id)).toEqual(["c"]);
    }
    expect(await f.query()).toMatchObject({ totalNodes: 2, totalEdges: 0 });
    const walk = await f.query({ project: "p", startNodeId: "a", maxDepth: 3, edgeLimit: 10 });
    expect(walk.nodes.map(row => row.id)).toEqual(["a"]);
    expect(walk.edgeInventory).toEqual([]);
    expect((await f.query({ project: "p", startNodeId: "b" })).nodes).toEqual([]);
    expect(await f.kv.list(KV.graphNodes)).toEqual(f.originalNodes);
    expect(await f.kv.list(KV.graphEdges)).toEqual(f.originalEdges);
    expect(await f.sdk.trigger("mem::graph-stats", {})).toMatchObject({ totalNodes: 3, totalEdges: 2, includesArchived: true });
    await f.change({ kind: "graph_node", id: "b" }, "restore");
    expect(await f.query({ project: "p", edgeLimit: 10 })).toMatchObject({ totalNodes: 3, totalEdges: 2, edgeInventoryExact: true });
  });
  it("excludes archived edges from indexed and temporal paths and changes the inventory revision on restore", async () => {
    const f = await fixture();
    const stamp = "2026-09-13T00:00:00Z";
    await f.kv.set(KV.sessions, "s", { id: "s", project: "p", cwd: "/p", status: "completed", startedAt: stamp, observationCount: 1 });
    await f.kv.set(KV.observations("s"), "o", { id: "o", sessionId: "s", project: "p", type: "decision", title: "Synthetic source", timestamp: stamp });
    await indexObservationSession(f.kv as never, "o", "s");
    const migration = new GraphIndexMigrationController(f.kv as never);
    await migration.start({ allowLegacyScan: true });
    await migration.waitForIdle();
    expect(await migration.status()).toMatchObject({ ready: true });
    const temporal = new GraphRetrieval(f.kv as never);
    expect((await temporal.temporalQuery("Concept a")).currentState.map(edge => edge.id)).toEqual(["ab"]);
    const before = await f.query({ project: "p", edgeLimit: 1 });
    await f.change({ kind: "graph_edge", id: "ab" });
    const hidden = await f.query({ project: "p", edgeLimit: 1 });
    expect(hidden.edgeInventory?.map(row => row.id)).toEqual(["bc"]);
    expect(hidden).toMatchObject({ totalEdges: 1, edgeTruncated: false, edgeInventoryExact: true });
    expect(hidden.edgeInventoryRevision).not.toEqual(before.edgeInventoryRevision);
    expect((await f.query({ startNodeId: "a" })).nodes.map(row => row.id)).toEqual(["a"]);
    expect(await temporal.temporalQuery("Concept a")).toMatchObject({ currentState: [], history: [] });
    await f.change({ kind: "graph_edge", id: "ab" }, "restore");
    expect((await temporal.temporalQuery("Concept a")).currentState).toHaveLength(1);
    await f.change({ kind: "graph_node", id: "b" });
    expect((await temporal.temporalQuery("Concept a", "2026-09-14T00:00:00Z")).history).toEqual([]);
    expect((await temporal.temporalQuery("Concept b")).entity).toBeNull();
  });
  it("filters a bounded fallback snapshot and never enumerates original graph collections", async () => {
    const f = await fixture();
    await f.change({ kind: "graph_node", id: "b" });
    await f.kv.delete(KV.graphQueryManifest, "current");
    const list = f.kv.list;
    f.kv.list = async scope => {
      if ([KV.graphNodes, KV.graphEdges].includes(scope)) throw Error("Canonical enumeration forbidden");
      return list(scope);
    };
    for (const input of [{}, { project: "*" }, { query: "Concept" }, { startNodeId: "a" }]) {
      const result = await f.query(input);
      expect(result.fromSnapshot).toBe(true);
      expect(result.totalsExact).toBe(false);
      expect(result.warning).toContain("Zero matches");
      expect(result.nodes.map(row => row.id)).not.toContain("b");
      expect(result.edges).toEqual([]);
    }
  });
  it("marks edge pagination inexact when archive state changes during hydration", async () => {
    const f = await fixture(), get = f.kv.get;
    let changed = false;
    f.kv.get = async (scope, id) => {
      const value = await get(scope, id);
      if (!changed && scope === KV.graphEdges) {
        changed = true;
        await f.change({ kind: "graph_edge", id: "bc" });
      }
      return value;
    };
    const result = await f.query({ project: "p", edgeLimit: 1 });
    expect(result.edgeInventoryExact).toBe(false);
    expect(result.warning).toContain("retry this edge page");
  });
  it("does not use an unfiltered snapshot when reading archive state fails", async () => {
    const f = await fixture(), list = f.kv.list;
    f.kv.list = async scope => { if (scope === KV.archiveStates) throw Error("Archive unavailable"); return list(scope); };
    await expect(f.query()).rejects.toThrow("Archive unavailable");
  });
  it("reads archive metadata again before returning exact scoped results or exact edge pages", async () => {
    const f = await fixture(), list = f.kv.list;
    const scopes: string[] = [];
    f.kv.list = async scope => { scopes.push(scope); return list(scope); };
    await f.query({ project: "p" });
    expect(scopes).toEqual([KV.archiveStates, KV.archiveStates]);
    scopes.length = 0;
    await f.query({ project: "p", edgeLimit: 1 });
    expect(scopes).toEqual([KV.archiveStates, KV.archiveStates]);
  });
});

 it("hides graphs sourced only by internal evaluation across indexed, snapshot, walk and retrieval reads", async () => {
   const f=await fixture();
   const firstPrompt=JSON.stringify({instructions:"You are an independent reasoning-effort evaluator, not the task executor. Return only the supplied JSON schema.", question:"Which reasoning effort is sufficient for the NEXT generation of state.model?", state:{coverage:{source:"native DecisionContext + local projectEvidence"}}}).slice(0,200);
   await f.kv.set(KV.sessions,"internal",{id:"internal",project:"p",firstPrompt});
   const original=await f.kv.get<any>(KV.graphNodes,"b");
   await f.kv.set(KV.graphNodes,"b",{...original,sourceSessionIds:["internal"]});
   const edge=await f.kv.get<any>(KV.graphEdges,"ab");
   await f.kv.set(KV.graphEdges,"ab",{...edge,sourceSessionIds:["internal"]});
   const mixed=await f.kv.get<any>(KV.graphNodes,"c");
   await f.kv.set(KV.graphNodes,"c",{...mixed,sourceSessionIds:["internal","s"]});
   await f.sdk.trigger("mem::graph-snapshot-rebuild",{force:true});
   const before=structuredClone([await f.kv.list(KV.graphNodes),await f.kv.list(KV.graphEdges)]);
   for (const input of [{project:"p"},{project:"p",query:"Concept",edgeLimit:20},{startNodeId:"b",project:"p"},{}]) {
     const result=await f.query(input);
     expect(result.nodes.map(n=>n.id)).not.toContain("b");
     expect(result.edges.some(e=>e.sourceNodeId==="b"||e.targetNodeId==="b")).toBe(false);
     expect(result.edgeInventory?.some(e=>e.sourceNodeId==="b"||e.targetNodeId==="b")).not.toBe(true);
   }
   const indexed=await f.query({project:"p"});
   expect(indexed.totalNodes).toBe(2);expect(indexed.nodes.map(n=>n.id)).toContain("c");
   expect((await new GraphRetrieval(f.kv as never).temporalQuery("Concept b")).entity).toBeNull();
   await f.kv.delete(KV.graphQueryManifest,"current");
   expect((await f.query({project:"p",query:"Concept"})).nodes.map(n=>n.id)).not.toContain("b");
   expect([await f.kv.list(KV.graphNodes),await f.kv.list(KV.graphEdges)]).toEqual(before);
 });

 it("invalidates exact edge inventory when source visibility changes during hydration", async () => {
   const f=await fixture();
   await f.kv.set(KV.sessions,"s",{id:"s",project:"p",firstPrompt:"Normal human request"});
   const originalGet=f.kv.get; let changed=false;
   f.kv.get=async (scope,key) => {
     if (scope===KV.graphEdges) changed=true;
     if (scope===KV.sessions && key==="s" && changed) return {id:"s",project:"p",captureExcluded:true} as any;
     return originalGet(scope,key);
   };
   const result=await f.query({project:"p",query:"Concept",edgeLimit:20});
   expect(result.edgeInventoryExact).toBe(false);
   expect(result.warning).toContain("Graph changed during exact edge pagination");
 });
