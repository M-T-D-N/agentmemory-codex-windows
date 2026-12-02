import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { spawnSync } from "node:child_process";
import { KV } from "../src/state/schema.js";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

type Kv = ReturnType<typeof mockKV>;

function payload(marker: string, sessionId = "ses_capture") {
  return {
    hookType: "post_tool_use",
    sessionId,
    project: "proj",
    cwd: "/work/proj",
    timestamp: new Date().toISOString(),
    data: { tool_name: "Bash", tool_input: { command: `echo ${marker}` }, tool_output: marker },
  };
}

async function boot(kv: Kv, options: { restPort?: number; durableAfterMs?: number; verifiedSpoolKeys?: ReadonlySet<string>; verifiedSpoolStoreId?: string } = {}) {
  const { registerObserveFunction } = await import("../src/functions/observe.js");
  const { registerCaptureFunctions } = await import("../src/functions/capture.js");
  const { DedupMap } = await import("../src/functions/dedup.js");
  const sdk = mockSdk({ looseTrigger: true });
  const dedup = new DedupMap();
  registerObserveFunction(sdk as never, kv as never, dedup);
  const controller = registerCaptureFunctions(sdk as never, kv as never, options);
  const capture = (p: unknown, eventId?: string) =>
    sdk.trigger("mem::capture", { payload: p, eventId }) as Promise<Record<string, unknown>>;
  return { sdk, controller, capture, dedup };
}

function observations(kv: Kv, sessionId = "ses_capture") {
  return [...(kv.store.get(KV.observations(sessionId))?.values() ?? [])] as Array<{ id: string; eventId?: string }>;
}

function inbox(kv: Kv) {
  return [...(kv.store.get(KV.captureInbox)?.values() ?? [])] as Array<Record<string, unknown>>;
}

it("resumes an original claim without a second observation after temporary path replacement",async()=>{
 const root=mkdtempSync(join(tmpdir(),"am-receipt-root-"));
 const dir=join(root,"queue"),other=join(root,"other"),old=join(root,"old");
 mkdirSync(dir);mkdirSync(other);
 vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR",dir);
 vi.stubEnv("APPDATA",join(root,"roaming"));
 try {
  const url="http://localhost:4813", id="evc_storebound001",id2="evc_storebound002";
  const mark={bootId:"cccccccccccccccccccccccc",durableAfterMs:3500}, storeId="a".repeat(64);
  const {retainSent}=await import("../src/capture/spool.js");
  const {physicalSpoolKey,SPOOL_STORE_BINDING_SCOPE:scope,SPOOL_STORE_BINDING_KEY:key}=await import("../src/functions/capture.js");
  expect(retainSent(url,id,payload("owner"),mark,{dir})).toBe(true);
  expect(retainSent(url,id2,payload("other"),mark,{dir:other})).toBe(true);
  const before=readdirSync(other).sort();
  const kv=mockKV();
  await kv.set(scope,key,{schema:1,storeId});
  const oldSet=kv.set;
  let swapped=false;
  kv.set=async(s,k,v)=>{
    const result=await oldSet(s,k,v);
    if(s.startsWith("mem:capture:events:") && !swapped) {
      swapped=true;
      renameSync(dir,old);
      renameSync(other,dir);
    }
    return result;
  };
  const options={restPort:4813,durableAfterMs:3500,verifiedSpoolKeys:new Set([physicalSpoolKey({url,dir})!]),verifiedSpoolStoreId:storeId}; const {controller}=await boot(kv,options);
  const [report]=await controller.drainLocalSpool();
  expect(swapped).toBe(true);
  expect(observations(kv)).toHaveLength(1);
  expect(report.held).toBe("directory-changed");
  expect(report.delivered).toBe(0);
  expect(readdirSync(dir).sort()).toEqual(before);
  const observationId=observations(kv)[0].id;
  expect(await controller.drainLocalSpool()).toEqual([]);
  renameSync(dir,other);
  renameSync(old,dir);
  const restart=await boot(kv,options);
  expect(restart.controller.durability().bootId).not.toBe(controller.durability().bootId);
  vi.setSystemTime(Date.now()+121500);
  const [expiredLock]=await restart.controller.drainLocalSpool(); expect(expiredLock).toMatchObject({skipped:"locked",claimed:0}); expect(observations(kv)).toHaveLength(1); // A controller constructed in the same test process is not evidence that a prior PID exited.
  // Keep its lease while it is live, then exercise a real, already exited test process owner.
  const dead = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
  expect(dead.status).toBe(0);
  const lease = join(dir, readdirSync(dir).find(name => name.endsWith(".drain.lock"))!);
  writeFileSync(lease, String(dead.pid)+"\n");
  const expired = new Date(Date.now()-125_000);
  utimesSync(lease, expired, expired);
  const [recovered]=await restart.controller.drainLocalSpool();
  expect(recovered).toMatchObject({claimed:1,duplicates:1,delivered:0,remaining:0});
  expect(observations(kv).map(x=>x.id)).toEqual([observationId]);
  expect(readdirSync(other).sort()).toEqual(before);
 } finally {vi.unstubAllEnvs();vi.useRealTimers();}
});

it("retains exact original claim when the verified State marker changes after capture",async()=>{
 const root=mkdtempSync(join(tmpdir(),"am-binding-change-"));
 const dir=join(root,"queue");
 mkdirSync(dir);
 vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR",dir);
 vi.stubEnv("APPDATA",join(root,"roaming"));
 try {
  const url="http://localhost:4813", id="evc_storebound001", storeId="a".repeat(64);
  const {retainSent}=await import("../src/capture/spool.js");
  const {physicalSpoolKey,SPOOL_STORE_BINDING_SCOPE:scope,SPOOL_STORE_BINDING_KEY:key}=await import("../src/functions/capture.js");
  expect(retainSent(url,id,payload("owner"),{bootId:"cccccccccccccccccccccccc",durableAfterMs:3500},{dir})).toBe(true);
  const original=readFileSync(join(dir,readdirSync(dir).find(n=>n.endsWith(".jsonl"))!));
  const kv=mockKV(); await kv.set(scope,key,{schema:1,storeId});
  const put=kv.set;
  kv.set=async(s,k,v)=>{
   const result=await put(s,k,v);
   if(s.startsWith("mem:capture:events:")) await put(scope,key,{schema:1,storeId:"b".repeat(64)});
   return result;
  };
  const {controller}=await boot(kv,{restPort:4813,durableAfterMs:3500,verifiedSpoolKeys:new Set([physicalSpoolKey({url,dir})!]),verifiedSpoolStoreId:storeId});
  const [report]=await controller.drainLocalSpool();
  const fileNames=readdirSync(dir);
  expect(observations(kv)).toHaveLength(1);
  expect(await controller.drainLocalSpool()).toEqual([]);
  expect(report).toMatchObject({held:"state-binding-changed",claimed:1,delivered:0,remaining:1});
  expect(fileNames).toHaveLength(1);
  expect(fileNames[0]).toContain(".draining-");
  expect(readFileSync(join(dir,fileNames[0]))).toEqual(original);
 } finally {vi.unstubAllEnvs();}
});
