import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { makeLogicalBodyBinding } from "../src/capture/body-binding.js";
import type { HookPayload } from "../src/types.js";
import { createCapture } from "../src/capture/client.js";
import { appendSpool, confirmRetainedSpool, confirmedCaptureStore, drainSpool, retainSent, spoolPaths, spoolPolicy } from "../src/capture/spool.js";

const url = "http://127.0.0.1:43392";
const body = { project: "isolated-fixture", sessionId: "session-1", eventId: "isolated-event-12345678",
  data: { tokenCount: 42, text: "synthetic" }, timestamp: "2026-11-29T12:31:00.000Z" };
let dir: string;
const files = () => readdirSync(dir).filter(n => n.endsWith(".jsonl"));
const records = () => files().flatMap(n => readFileSync(join(dir,n),"utf8").trim().split("\n").filter(Boolean).map(row => JSON.parse(row)));
const accepted = (b: Record<string, unknown>) => ({ status: 201, body: { status: "accepted", eventId: b.eventId, bootId: "boot123456", durableAfterMs: 1000 } });
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(),"connector-wal-"));
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR",dir); vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL","true");
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it.each(["sync throw","async rejection","offline response","unmarked acceptance","permanent refusal"])("persists the exact first request before transport: %s", async mode => {
  const post = vi.fn((b: Record<string,unknown>) => {
    expect(records()).toHaveLength(1);
    expect(records()[0].body).toEqual(b);
    if (mode === "sync throw") throw Error("synthetic synchronous transport fault");
    if (mode === "async rejection") return Promise.reject(Error("synthetic response lost"));
    return Promise.resolve(mode === "permanent refusal" ? { status: 422, body: { status: "rejected",eventId:b.eventId } } :
      mode === "unmarked acceptance" ? { status: 202, body: { status:"accepted",eventId:b.eventId } } : {status:503,body:null});
  });
  const first = createCapture(url,post); first.enqueue(body); first.stop(); await first.flush();
  expect(post).toHaveBeenCalledExactlyOnceWith(body);
  if (mode === "permanent refusal") {
    expect(first.status()).toMatchObject({records:0,refused:1}); expect(records()[0].body).toEqual(body);
    const next = createCapture(url,vi.fn(async()=>{throw Error("must not retry a refusal");}));await next.flush();next.stop();
    expect(next.status().refused).toBe(1); return;
  }
  expect(first.status().records).toBe(1);
  const event = records()[0]; expect(event.eventId).toBe(body.eventId);
  const next = createCapture(url,async b=>accepted(b)); await next.flush();next.stop();
  expect(next.status()).toMatchObject({records:0,retained:1}); expect(records()[0].body).toEqual(body);
});

it("keeps new and previous uncertain connector writes past 168 hours, but expires an ordinary legacy row",async()=>{
  expect(appendSpool(url,body.eventId,body,"client-delivery-failed").spooled).toBe(true);
  const other={...body,eventId:"ordinary-12345"};expect(appendSpool(url,other.eventId,other,"offline").spooled).toBe(true);
  const fresh={...body,eventId:"new-event-12345"};
  const c=createCapture(url,async()=>{throw Error("unavailable");}); c.enqueue(fresh); c.stop();await c.flush();
  const original=Date.now();vi.spyOn(Date,"now").mockReturnValue(original+169*3600000);
  const post=vi.fn(async(b:Record<string, unknown>)=>accepted(b));const next=createCapture(url,post);
  await next.flush();next.stop();expect(post.mock.calls.map(([b])=>b.eventId).sort()).toEqual([body.eventId,fresh.eventId].sort());
  expect(next.status()).toMatchObject({records:0,retained:2,stats:{expired:1}});
});

it("does not dispatch on failed persistence or modify the original identity to fit",async()=>{
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES","65536");
  const post=vi.fn(async(b:Record<string,unknown>)=>accepted(b));const c=createCapture(url,post);
  c.enqueue({...body,data:{text:"x".repeat(20000)}}); c.enqueue({...body,sessionId:""});
  await c.flush();c.stop();expect(post).not.toHaveBeenCalled();expect(c.status().error).toMatch(/could not be queued/);
});

it("sends and replays the identical sanitized, size-limited representation",async()=>{
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES","65536");
  const input={...body,data:{image_data:"x".repeat(20000),tool_output:JSON.stringify({password:"example-only",keep:"synthetic"})}};
  let saved:Record<string,unknown>|undefined;
  const first=createCapture(url,async b=>{saved=records()[0].body;expect(b).toEqual(saved);throw Error("synthetic response loss");});
  first.enqueue(input);first.stop();await first.flush();
  expect(JSON.stringify(saved)).not.toContain("example-only");expect(JSON.stringify(saved)).toContain("image dropped");
  const seen=vi.fn(async (b:Record<string,unknown>)=>accepted(b));const next=createCapture(url,seen);await next.flush();next.stop();
  expect(seen).toHaveBeenCalledExactlyOnceWith(saved);expect(records()[0].body).toEqual(saved);
});

it("keeps pending data when another drain only reports an unbound legacy success",async()=>{
  const c=createCapture(url,async()=>{throw Error("response lost");});c.enqueue(body);c.stop();await c.flush();
  const result=await drainSpool(url,async()=>"delivered");
  expect(result.delivered).toBe(0);expect(c.status().records).toBe(1);
});

it("preserves same-ID projects appended during a pending POST and will not steal a live drain lease",async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const requests:Record<string,unknown>[]=[];
  const c=createCapture(url,async b=>{requests.push(b);if(requests.length===1) await gate;return accepted(b);});
  c.enqueue(body);expect(requests).toHaveLength(1);
  const lock=spoolPaths(url).drainLock;expect(statSync(lock).isFile()).toBe(true);utimesSync(lock,0,0);
  const observer=createCapture(url,async()=>{throw Error("foreign drainer must not run");});
  await observer.flush();expect(statSync(lock).isFile()).toBe(true);
  const second={...body,project:"other-project",sessionId:"other-session"};c.enqueue(second);release();await c.flush();c.stop();observer.stop();
  expect(requests).toEqual([body,second]);expect(records().map(row=>row.body.project).sort()).toEqual([body.project,second.project].sort());
});

it("uses online-only mode without recording or claiming durability when explicitly disabled",async()=>{
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL","false"); const post=vi.fn(async()=>({status:503,body:null}));
  const c=createCapture(url,post);c.enqueue(body);await c.flush();c.stop();expect(post).toHaveBeenCalledExactlyOnceWith(body);
  expect(readdirSync(dir)).toEqual([]);expect(c.status().error).toContain("spool is disabled");
});

const full = (eventId:string, data:Record<string,unknown>={text:"synthetic"}) =>
  ({...body,eventId,hookType:"post_tool_use",cwd:"/synthetic",data});
const store = "b".repeat(64);
function flushed(b:Record<string,unknown>, changes:Record<string,unknown>={}) {
  return { ...accepted(b), body:{ status:"duplicate",eventId:b.eventId,captureReceipt:{version:1,durability:"file-flush-v1",
    project:b.project,sessionId:b.sessionId,eventId:b.eventId,storeId:store,
    bodyDigest:makeLogicalBodyBinding(b as unknown as HookPayload,b.eventId)?.sha256,...changes} } };
}

it("accepts only a matching receipt and retains held segments after a missing or wrong-store/body/key response",async()=>{
  const b=full("event-file-flush");
  const valid=flushed(b);
  expect(confirmedCaptureStore({body:b,eventId:b.eventId,storeId:"c".repeat(64)},valid.body)).toBeNull();
  for(const changes of [{project:"wrong"},{sessionId:"wrong"},{eventId:"wrong"},{storeId:"malformed"},{bodyDigest:"a".repeat(64)},{durability:"writeback"}]) {
    expect(confirmedCaptureStore({body:b,eventId:b.eventId},flushed(b,changes).body)).toBeNull();
  }
  expect(confirmedCaptureStore({body:b,eventId:b.eventId},valid.body)).toBe(store);
  const c=createCapture(url,async req=>flushed(req));c.enqueue(b);await c.flush();c.stop();
  expect(c.status()).toMatchObject({records:0,retained:0,refused:0});
  expect(retainSent(url,b.eventId,b,{bootId:"sameboot123",durableAfterMs:0},{now:Date.now()-2000})).toBe(true);
  const unsupported=createCapture(url,async req=>flushed(req,{bodyDigest:"a".repeat(64)}));
  const original=records();const filesBefore=files();
  await unsupported.flush();await unsupported.flush();unsupported.stop();
  expect(records()).toEqual(original);expect(files()).toEqual(filesBefore);
  const instant=Date.now();vi.spyOn(Date,"now").mockReturnValue(instant+601_000);
  const supported=createCapture(url,async req=>flushed(req));await supported.flush();supported.stop();
  expect(supported.status()).toMatchObject({records:0,retained:0});
});

it("reclaims capacity from an already-full ordinary 5 MiB same-boot spool, in bounded confirmations, before future intake",async()=>{
  expect(spoolPolicy().maxBytes).toBe(5*1024*1024);
  const big="Z".repeat(247*1024),oldBodies=new Map<string,unknown>();
  for(let i=0;i<25;i++) {
    const b=full("synthetic-cap-"+i,{text:big});
    if(!retainSent(url,b.eventId,b,{bootId:"sameboot123",durableAfterMs:0},{now:Date.now()-2000}))break;
    oldBodies.set(b.eventId,b);
  }
  expect(oldBodies.size).toBeGreaterThan(8);
  const newEvent=full("synthetic-new-cap",{text:big});const requests:string[]=[];
  const c=createCapture(url,async wire=>{
    const b=(wire.expectedStoreId === store ? wire.capture : wire) as Record<string,unknown>;
    requests.push(String(b.eventId));return flushed(b);
  });
  c.enqueue(newEvent);
  expect(c.status().error).toContain("could not be queued");expect(requests).not.toContain(newEvent.eventId);
  await c.flush();expect(requests.length).toBeLessThanOrEqual(16);
  for(let n=0;n<5 && c.status().retained;n++) await c.flush();
  expect(c.status().retained).toBe(0);expect(new Set(requests)).toEqual(new Set(oldBodies.keys()));
  c.enqueue(newEvent);await c.flush();c.stop();expect(requests.filter(id=>id===newEvent.eventId)).toHaveLength(1);
  expect(c.status()).toMatchObject({records:0,retained:0,refused:0});
});

it("preserves unrelated rows of a legacy multi-row retained segment when only one has exact proof",async()=>{
  const a=full("synthetic-legacy-A"),b=full("synthetic-legacy-B");
  expect(retainSent(url,a.eventId,a,{bootId:"sameboot123",durableAfterMs:0},{now:Date.now()-2500})).toBe(true);
  const final=join(dir,files()[0]!);const first=records()[0];const rest={...first,eventId:b.eventId,body:b};
  writeFileSync(final,JSON.stringify(first)+"\n"+JSON.stringify(rest)+"\n");
  const result=await confirmRetainedSpool(url, async rec=>{
    const proof=confirmedCaptureStore(rec,flushed(rec.body,rec.eventId===b.eventId?{bodyDigest:"a".repeat(64)}:{}).body);
    return proof?{confirmed:"duplicate",storeId:proof}:"defer-record";
  });
  expect(result).toMatchObject({checked:2,released:1});expect(records()).toEqual([rest]);
});

it("resumes inside a historical multi-row segment with a bounded probe", async () => {
  const first = full("synthetic-segment-pending"), second = full("synthetic-segment-confirmed");
  expect(retainSent(url,first.eventId,first,{bootId:"sameboot123",durableAfterMs:0},{now:Date.now()-2500})).toBe(true);
  const path=join(dir,files()[0]!);
  const pending=records()[0], eligible={...pending,eventId:second.eventId,body:second};
  writeFileSync(path,[pending,eligible].map(row=>JSON.stringify(row)).join("\n")+"\n");
  const seen:string[]=[];
  const prove=async(rec:typeof pending)=>{
    seen.push(rec.eventId);
    const store=confirmedCaptureStore(rec,flushed(rec.body).body);
    return rec.eventId===second.eventId && store ? {confirmed:"duplicate" as const,storeId:store} : "defer-record" as const;
  };
  const a=await confirmRetainedSpool(url,prove,{maxRecords:1});
  expect(a).toMatchObject({checked:1,released:0});
  const b=await confirmRetainedSpool(url,prove,{maxRecords:1,cursor:a.cursor});
  expect(b).toMatchObject({checked:1,released:1});
  expect(seen).toEqual([first.eventId,second.eventId]);
  expect(records()).toEqual([pending]);
});

it("pins later attempts to the already confirmed store across restart and preserves the original event on store changes",async()=>{
  const first=full("synthetic-stable-store"),second=full("synthetic-pinned-store");
  let changed = false;
  const c=createCapture(url,async b=>{
    if (!changed) return flushed(b);
    expect(b).toEqual({expectedStoreId:store,capture:second});
    return {status:503,body:{status:"rejected",retryable:true}};
  });
  c.enqueue(first);await c.flush();expect(c.status().records).toBe(0);
  changed=true;c.enqueue(second);await c.flush();c.stop();
  expect(records()).toHaveLength(1);expect(records()[0]).toMatchObject({storeId:store,eventId:second.eventId});
  const next=createCapture(url,async b=>flushed(b.capture as Record<string,unknown>));await next.flush();next.stop();
  expect(next.status()).toMatchObject({records:0,retained:0,refused:0});
});

it("drains a connector through the CLI only with a matching event, body and store", async () => {
  const { runCaptureCommand } = await import("../src/cli/capture.js");
  const source = full("synthetic-cli-provenance"), storeId = "a".repeat(64);
  expect(appendSpool(url, source.eventId, source, "client-write-ahead", {storeId}).spooled).toBe(true);
  let mode: "missing-id" | "wrong-store" | "durable" = "missing-id";
  const fetchMock = vi.fn(async (address: string, options?: RequestInit) => {
    if (!address.endsWith("/observe")) return Response.json({});
    const request = JSON.parse(String(options?.body));
    expect(request).toEqual({expectedStoreId:storeId,capture:source});
    const sent = request.capture;
    if (mode === "missing-id") return Response.json({status:"rejected",error:"missing hookType"},{status:400});
    return Response.json(flushed(sent,{storeId:mode === "durable" ? storeId : "b".repeat(64)}).body);
  });
  vi.stubGlobal("fetch",fetchMock);
  try {
    const drain = () => runCaptureCommand({base:url,args:["--drain","--json"],dirs:[dir],log:()=>{}});
    for (const invalid of ["missing-id", "wrong-store"] as const) {
      mode = invalid; await drain();
      expect(records()).toHaveLength(1); expect(records()[0].body).toEqual(source);
    }
    mode = "durable"; await drain(); expect(records()).toHaveLength(0);
  } finally { vi.unstubAllGlobals(); }
});

it("retains old hooks and DSH whose response could be lost, while ordinary legacy failures expire", async () => {
  const uncertain=["timeout","unreachable","server-error","http-200","http-202","http-408"];
  const ordinary=["offline","http-401","http-403","http-404","http-429","test-only"];
  for (const reason of [...uncertain,...ordinary]) {
    const event={...body,eventId:"legacy-test-"+reason};
    expect(appendSpool(url,event.eventId,event,reason).spooled).toBe(true);
  }
  const instant=Date.now();
  vi.spyOn(Date,"now").mockReturnValue(instant+169*3_600_000);
  const seen:string[]=[];
  const client=createCapture(url,async event=>{
    seen.push(String(event.eventId));return {status:201,body:{status:"accepted",eventId:event.eventId}};
  });
  await client.flush();client.stop();
  expect(new Set(seen)).toEqual(new Set(uncertain.map(reason=>"legacy-test-"+reason)));
  expect(records().map(row=>row.reason).sort()).toEqual(uncertain.sort());
  expect(client.status().stats.expired).toBe(ordinary.length);
});

it("holds a 404 that was retried or left in an interrupted claim past expiry, while an untouched 404 expires", async()=>{
  const age=new Date(Date.now()-169*3_600_000), paths=spoolPaths(url,dir);
  const ids=["never","retried","oldclaim"].map(value=>"legacy-404-"+value);
  const row=(eventId:string,attempts:number)=>({v:1,reason:"http-404",eventId,attempts,spooledAt:age.toISOString(),body:{...body,eventId}});
  writeFileSync(paths.file,[row(ids[0]!,0),row(ids[1]!,1)].map(r=>JSON.stringify(r)).join("\n")+"\n");
  const claim=join(dir,paths.name+".draining-12345-12345678.jsonl");
  writeFileSync(claim,JSON.stringify(row(ids[2]!,0))+"\n");utimesSync(claim,age,age);
  const seen:string[]=[];
  const c=createCapture(url,async b=>{seen.push(String(b.eventId));return {status:201,body:{status:"accepted",eventId:b.eventId}};});
  await c.flush();c.stop();
  expect(seen.sort()).toEqual(ids.slice(1).sort()); expect(records().map(r=>r.eventId).sort()).toEqual(ids.slice(1).sort());
  expect(records().find(r=>r.eventId===ids[2])).toMatchObject({reason:"http-404",legacyReplayUnconfirmed:true});
  expect(c.status().stats.expired).toBe(1);
});
