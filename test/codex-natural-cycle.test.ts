import { afterEach, describe, expect, it, vi } from "vitest";
import { NaturalCycleTracker, cycleInventory } from "../src/functions/codex-natural-cycle.js";
import { registerCodexSourceBacklog, startCodexSourceScheduler } from "../src/functions/codex-source-backlog.js";
import * as index from "../src/functions/codex-source-index.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { KV } from "../src/state/schema.js";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const result = { unknown: 0, failures: [], reconcileRequired: 0, reconciliation: [] };
const inventory = cycleInventory(["a", "b", "c"], "synthetic-root-owner-registry");
function run(pages: Array<{ before: string | null; after: string | null; ids: string[]; result?: Record<string, unknown> }>, change?: (tracker: NaturalCycleTracker) => void) {
  const tracker = new NaturalCycleTracker(); tracker.start("discovery", inventory);
  for (const [n, page] of pages.entries()) {
    if (n === 1) change?.(tracker);
    tracker.page("discovery", { ...page, result: page.result ?? result, complete: n === pages.length - 1,
      ...(n === pages.length - 1 ? { finalInventory: inventory } : {}) });
  }
  return tracker.snapshot().proofs[0];
}
const pages = [{ before: null, after: "a", ids: ["a"] }, { before: "a", after: null, ids: ["b", "c"] }];
describe("natural source cycle coverage", () => {
  it("binds the entire fixed ordered inventory across bounded pages without exporting identities", () => {
    const proof = run(pages); expect(proof).toMatchObject({ kind: "discovery", visited: 3, pages: 2, coverageComplete: true, scopeStable: true, failureCount: 0 });
    expect(proof.visitedSha256).toBe(inventory.digest);
    expect(JSON.stringify(proof)).not.toContain("synthetic-root-owner-registry");
  });
  for (const [name, changed] of [
    ["missing", [{ before: null, after: null, ids: ["b", "c"] }]],
    ["duplicate", [{ before: null, after: null, ids: ["a", "a", "c"] }]],
    ["reordered", [{ before: null, after: null, ids: ["b", "a", "c"] }]],
    ["boundary gap", [pages[0], { before: "other", after: null, ids: ["b", "c"] }]],
  ] as const) it("retains failure for " + name, () => { expect(run([...changed]).failureCount).toBeGreaterThan(0); });
  it("keeps an intermediate failure when the last page is clean", () => {
    const proof = run([{ ...pages[0], result: { ...result, unknown: 1, failures: [{ error: "private source detail" }] } }, pages[1]]);
    expect(proof.failureCount).toBeGreaterThan(0); expect(proof.result.unknown).toBe(1);
    expect(JSON.stringify(proof)).not.toContain("private source detail");
  });
  it("rejects direct cursor interleaving and keeps authorization server local", () => {
    const tracker = new NaturalCycleTracker(), token = tracker.beginOperation();
    expect(tracker.authorized(token)).toBe(true); expect(tracker.authorized("caller-token")).toBe(false);
    tracker.endOperation(); expect(tracker.authorized(token)).toBe(false);
    expect(run(pages, value => value.interfere()).failureCount).toBeGreaterThan(0);
  });
  it("rejects changed inventory and incomplete shutdown", () => {
    const tracker = new NaturalCycleTracker(); tracker.start("capture", inventory);
    tracker.page("capture", { before: null, after: null, ids: ["a", "b", "c"], complete: true, result,
      finalInventory: cycleInventory(["a", "b", "d"], "synthetic-root-owner-registry") });
    expect(tracker.snapshot().proofs[0].coverageComplete).toBe(false);
    tracker.start("discovery", inventory); tracker.abortAll();
    expect(tracker.snapshot().proofs[1].failureCount).toBeGreaterThan(0);
    expect(new NaturalCycleTracker().snapshot().proofs).toEqual([]);
  });
});

async function backlogFixture(count = 660, inventoryFails = false) {
  vi.useFakeTimers();
  for (const [key,value] of Object.entries({ AGENTMEMORY_CODEX_SOURCE_ROOT: "X:/synthetic", AGENTMEMORY_WORKSPACE_ROOT: "X:/workspace", AGENTMEMORY_PROJECT_REGISTRY: "X:/registry" })) vi.stubEnv(key,value);
  const ids = Array.from({ length: count }, (_, n) => "session-" + String(n).padStart(4,"0"));
  const inventoryRead = vi.spyOn(index,"readCodexThreadIndexInventory").mockImplementation(async (_root,scope) => {
    if (inventoryFails) throw Error("synthetic inventory read failure");
    return cycleInventory(ids,scope);
  });
  const indexRead = vi.spyOn(index,"iterateCodexThreadIndex").mockImplementation(async function* (_root,input = {}) {
    const remaining = ids.filter(id => input.afterId === undefined || id > input.afterId);
    for (const [n,id] of remaining.slice(0,input.limit ?? 200).entries()) yield { entry: { sessionId:id,status:"excluded" as const,reason:"exec_not_collected" },hasMore:n+1<remaining.length };
  });
  const sdk = mockSdk(), kv = mockKV(), calls: string[] = [];
  for (const id of ids) await kv.set(KV.sessions,id,{ id,project:"p",agentId:"owner",status:"active",codexNativeCapture:{version:1,status:"caught_up",cursor:{byteOffset:1}} });
  registerCodexSourceBacklog(sdk as never,kv as never,()=>"owner");
  sdk.registerFunction("mem::codex-source-capture",async input => {
    calls.push((input as {sessionId:string}).sessionId);
    return {status:"caught_up",inserted:0,bytesReadThrough:1,snapshotBytes:1};
  });
  const scheduler = startCodexSourceScheduler(sdk as never);
  return {ids,sdk,kv,calls,scheduler,inventoryRead,indexRead};
}
describe("natural scheduler integration",()=>{
  it("reads only IDs from a synthetic index without conversation metadata columns",async()=>{
    const root=await mkdtemp(join(process.env.AGENTMEMORY_SYNTHETIC_TEST_ROOT!,"id-inventory-"));
    const {DatabaseSync}=await import("node:sqlite");
    const db=new DatabaseSync(join(root,"state_5.sqlite"));
    try {
      db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY)");
      const add=db.prepare("INSERT INTO threads VALUES (?)");
      const ids=Array.from({length:660},(_,n)=>"id-"+String(n).padStart(4,"0"));
      for(const id of ids)add.run(id);
      db.close();
      expect(await index.readCodexThreadIndexInventory(root,"synthetic scope")).toEqual(cycleInventory(ids,"synthetic scope"));
    } finally {if(db.isOpen)db.close();await rm(root,{recursive:true});}
  });
  it("covers 660 sessions, retains the complete ordered cycle, and does not certify settled fast rounds",async()=>{
    const f=await backlogFixture();
    try {
      await vi.advanceTimersByTimeAsync(20000);
      const proofs=f.scheduler.status().naturalCycles.proofs;
      expect(proofs.find(proof=>proof.kind==="discovery")).toMatchObject({visited:660,pages:2,failureCount:0,coverageComplete:true});
      expect(proofs.filter(proof=>proof.kind==="capture")).toHaveLength(1);
      expect(proofs.find(proof=>proof.kind==="capture")).toMatchObject({visited:660,pages:83,failureCount:0,coverageComplete:true});
      expect(new Set(f.calls).size).toBe(660); expect(f.calls).toHaveLength(660);
      expect(f.inventoryRead).toHaveBeenCalledTimes(2);
    } finally {await f.scheduler.stop();}
  });
  it("keeps collection running when evidence-only index inventory reads fail",async()=>{
    const f=await backlogFixture(20,true);
    try {
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.indexRead).toHaveBeenCalled(); expect(f.calls).toHaveLength(20);
      expect(f.scheduler.status().naturalCycles.proofs.find(proof=>proof.kind==="discovery")?.failureCount).toBeGreaterThan(0);
      expect(f.scheduler.status().consecutiveFailures).toBe(0);
    } finally {await f.scheduler.stop();}
  });
  it("retains shared-cursor interference instead of certifying a clean final page",async()=>{
    const f=await backlogFixture(20);
    try {
      await vi.advanceTimersByTimeAsync(0);
      await f.sdk.trigger("mem::codex-source-drain",{continueCapture:true});
      await vi.advanceTimersByTimeAsync(1000);
      const proof=f.scheduler.status().naturalCycles.proofs.find(proof=>proof.kind==="capture");
      expect(proof?.failureCount).toBeGreaterThan(0);
      expect(f.calls.length).toBeGreaterThanOrEqual(20);
    } finally {await f.scheduler.stop();}
  });
  it("keeps collection running when the added final capture inventory read fails",async()=>{
    const f=await backlogFixture(2), read=f.kv.list.bind(f.kv); let sessionReads=0;
    vi.spyOn(f.kv,"list").mockImplementation(async scope=>{
      if(scope===KV.sessions && ++sessionReads===3) throw Error("synthetic final inventory failure");
      return read(scope);
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(f.calls).toHaveLength(2); expect(f.scheduler.status().consecutiveFailures).toBe(0);
      expect(f.scheduler.status().naturalCycles.proofs.find(proof=>proof.kind==="capture")?.failureCount).toBeGreaterThan(0);
    } finally {await f.scheduler.stop();}
  });
  it("invalidates membership changes, then permits a later independently stable natural cycle",async()=>{
    const f=await backlogFixture(20);
    try {
      await vi.advanceTimersByTimeAsync(0);
      f.ids.push("session-0020");
      await f.kv.set(KV.sessions,"session-0020",{id:"session-0020",project:"p",agentId:"owner",status:"active",codexNativeCapture:{version:1,status:"caught_up",cursor:{byteOffset:1}}});
      await vi.advanceTimersByTimeAsync(1000);
      const first=f.scheduler.status().naturalCycles.proofs.find(proof=>proof.kind==="capture");
      expect(first?.scopeStable).toBe(false); expect(first?.failureCount).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(60000);
      const capture=f.scheduler.status().naturalCycles.proofs.filter(proof=>proof.kind==="capture");
      expect(capture[0]).toEqual(first); expect(capture.at(-1)).toMatchObject({visited:21,coverageComplete:true,failureCount:0});
    } finally {await f.scheduler.stop();}
  });
});
