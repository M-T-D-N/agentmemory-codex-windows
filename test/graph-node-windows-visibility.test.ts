import { expect, it } from "vitest";
import { describeGraphNode } from "../src/functions/graph-node.js";
import { archiveTargetAddress, archiveTargetDigest } from "../src/functions/archive.js";
import { openTransferredArchiveRead } from "../src/functions/archive-keyed-read.js";
import { initializeGraphIndex, reconcileGraphIndexRecord } from "../src/state/graph-retrieval-index.js";
import { indexObservationSession } from "../src/state/obs-index.js";
import { KV } from "../src/state/schema.js";
import type { StateKV } from "../src/state/kv.js";
import type { ArchiveTarget } from "../src/types.js";

function fixture() {
  const data = new Map<string, unknown>();
  const reads: string[] = [];
  const kv = {
    get: async (scope:string, key:string) => { reads.push(scope); return data.get(JSON.stringify([scope,key])) ?? null },
    set: async (scope:string, key:string, value:unknown) => { data.set(JSON.stringify([scope,key]),value); return value },
    delete: async (scope:string, key:string) => { data.delete(JSON.stringify([scope,key])) },
    list: async () => { throw Error("unbounded list forbidden") },
  } as unknown as StateKV;
  return {kv,reads};
}
const stamp = "2026-12-01T00:00:00Z";
const node = (id:string,project:string,sources:string[] = []) => ({id,project,type:"concept" as const,name:id,properties:{},createdAt:stamp,sourceObservationIds:sources});
async function marker(kv: StateKV,target: ArchiveTarget) {
  const {key} = archiveTargetAddress(target);
  const row = {version:1,id:key,state:"archived",project:"p",revision:1,auditId:"audit",target,changedAt:stamp,reason:"synthetic",targetDigest:"0".repeat(64)};
  await kv.set(KV.archiveStates,key,row);
  return {key,row};
}
it("checks source identity, inherited archives and project before returning indexed node detail", async () => {
  const {kv,reads} = fixture();
  await initializeGraphIndex(kv,{status:"ready"});
  for(const n of [node("n","p",["visible","hidden","foreign"]),node("right","p"),node("wrong","q"),node("hidden-neighbor","p",["hidden"])])
    await reconcileGraphIndexRecord(kv,"node",n.id,n);
  for(const neighbor of ["right","wrong","hidden-neighbor"]) {
    const e={id:neighbor+"-edge",sourceNodeId:"n",targetNodeId:neighbor,type:"uses" as const,weight:1,createdAt:stamp,sourceObservationIds:[]};
    await reconcileGraphIndexRecord(kv,"edge",e.id,e);
  }
  await reconcileGraphIndexRecord(kv,"edge","hidden-edge", {id:"hidden-edge",sourceNodeId:"n",targetNodeId:"right",type:"uses",weight:1,
    createdAt:stamp,sourceObservationIds:["hidden"]});
  for (const [id,sid,project] of [["visible","s","p"],["hidden","archived","p"],["foreign","other","q"]]) {
    await kv.set(KV.sessions,sid,{id:sid,project});
    await kv.set(KV.observations(sid),id,{id,sessionId:sid,title:id});
    await indexObservationSession(kv,id,sid);
  }
  const archived = await marker(kv,{kind:"session",id:"archived"});
  const roster = {[archived.key]:archived.row};
  await openTransferredArchiveRead(kv,roster,archiveTargetDigest(roster));
  reads.length=0;
  const detail=await describeGraphNode(kv,"n");
  if (!detail || !("provenance" in detail)) throw Error("expected node detail");
  expect(detail.provenance.observationIds).toEqual(["visible"]);
  expect(detail.node.sourceObservationIds).toEqual(["visible"]);
  expect(detail.provenance.sessions.map(s=>s.id)).toEqual(["s"]);
  expect(detail.relations?.map(e=>e.neighbor?.id)).toEqual(["right"]);
  expect(detail.degree).toBe(1);
  expect(reads).not.toContain(KV.graphSnapshot);
  await kv.delete(KV.archiveStates,archived.key);
  await expect(describeGraphNode(kv,"n")).rejects.toThrow("Retained archive state is missing");
});
it("keeps pre-reset legacy nodes out of both the retrieval listing and detail", async () => {
  const {kv} = fixture();
  await kv.set(KV.graphSnapshot,"current",{version:1,dirty:false,resetAt:stamp});
  await initializeGraphIndex(kv,{status:"ready"});
  await reconcileGraphIndexRecord(kv,"node","old",{...node("old","p"),createdAt:"2026-11-01T00:00:00Z"});
  expect(await describeGraphNode(kv,"old")).toBeNull();
});
