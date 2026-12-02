import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeLogicalBodyBinding } from "../src/capture/body-binding.js";
import { retainSent, spoolSummary } from "../src/capture/spool.js";
import { runCaptureCommand } from "../src/cli/capture.js";
import { apply } from "../src/integrations/dsh.js";
import type { HookPayload } from "../src/types.js";

const url = "http://127.0.0.1:43941";
const store = "b".repeat(64);
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(),"am-entry-retain-"));
  vi.stubEnv("AGENTMEMORY_CAPTURE_DRAIN_CHILD","1"); // exercise the child function explicitly
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR",dir);
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL","true");
  vi.stubEnv("AGENTMEMORY_URL",url);
  vi.stubEnv("AGENTMEMORY_SECRET","");
  vi.resetModules();
});
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();});
function body(id: string) {
  return {eventId:id, project:"synthetic-project", sessionId:"synthetic-session", cwd:"/synthetic", hookType:"notification",
    timestamp:"2026-01-01T00:00:00Z",data:{message:"ordinary synthetic notification"}};
}
function reply(wire: ReturnType<typeof body>, wrongBody=false) {
  const digest=makeLogicalBodyBinding(wire as HookPayload,wire.eventId);
  expect(digest).toBeDefined();
  return Response.json({eventId:wire.eventId,status:"accepted",state:"completed",captureReceipt:{
    version:1,durability:"file-flush-v1",storeId:store,project:wire.project,sessionId:wire.sessionId,
    eventId:wire.eventId,bodyDigest:wrongBody?"0".repeat(64):digest!.sha256,
  }},{status:201});
}
it.each(["hook","cli","dsh"] as const)("settles a due .sent-only spool through %s alone", async kind=>{
  const record=body("synthetic-held-"+kind);
  expect(retainSent(url,record.eventId,record,{bootId:"oldboot123",durableAfterMs:0},{dir,now:Date.now()-3000})).toBe(true);
  expect(spoolSummary(url,{dir})).toMatchObject({records:0,retained:1});
  const observed:string[]=[];
  let wrong=true;
  vi.stubGlobal("fetch",async (target:string,options:RequestInit)=>{
    if(!target.endsWith("/observe"))return Response.json({});
    const wire=JSON.parse(String(options.body)); observed.push(wire.eventId);
    return reply(wire,wrong);
  });
  async function run() {
    if(kind==="hook"){const {runDrainChild}=await import("../src/hooks/_capture.js");await runDrainChild();}
    else if(kind==="cli"){await runCaptureCommand({base:url,args:["--drain"],dirs:[dir],log:()=>{}});}
    else {
      let stop!:()=>Promise<void>;
      apply({on:()=>{},effect:callback=>{stop=callback();},logger:{warn:()=>{}}},{url});
      await stop();
    }
  }
  await run(); expect(spoolSummary(url,{dir}).retained).toBe(1);
  if(kind==="cli"){
    const text:string[]=[];
    await runCaptureCommand({base:url,args:[],dirs:[dir],log:t=>text.push(t)});
    expect(text.join("\n")).toMatch(/1 retained \(\d+ bytes\), 0 refused/);
  }
  wrong=false;
  // A failed proof backs off across short-lived background hook processes.
  const original=Date.now();vi.spyOn(Date,"now").mockReturnValue(original+601_000);
  try {await run();} finally {vi.restoreAllMocks();}
  expect(spoolSummary(url,{dir})).toMatchObject({records:0,retained:0});
  expect(observed).toEqual([record.eventId,record.eventId]);
});
it("uses the actual scrubbed JSON bytes of a hook with optional undefined fields",async()=>{
  const {captureObservation}=await import("../src/hooks/_capture.js");
  const event=body("synthetic-json-binding");
  const sentinel="syntheticMarkerForSecretStrippingOnly123";
  const data={tool_input:undefined, title:undefined, message:"Bearer "+sentinel};
  let wire: Record<string,unknown>|undefined;
  vi.stubGlobal("fetch",async (_:string,options:RequestInit)=>{
    wire=JSON.parse(String(options.body));
    const files=readdirSync(dir).filter(name=>name.endsWith(".jsonl"));
    expect(files).toHaveLength(1);
    const bytes=readFileSync(join(dir,files[0]!),"utf8");
    expect(JSON.parse(bytes).body).toEqual(wire);
    expect(bytes).not.toContain(sentinel);
    return reply(wire as ReturnType<typeof body>);
  });
  const status=await captureObservation({...event,data},1000);
  expect(status).toBe("delivered");
  expect(wire?.data).toMatchObject({message:expect.any(String)});
  expect(wire?.data).not.toHaveProperty("title");
  expect(wire?.data).not.toHaveProperty("tool_input");
  expect(String(JSON.stringify(wire))).not.toContain(sentinel);
  expect(spoolSummary(url,{dir})).toMatchObject({records:0,retained:0});
});

it("scrubs optional fields and credential-style text for an explicitly online-only hook without writing a spool",async()=>{
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL","false");
  const {captureObservation}=await import("../src/hooks/_capture.js");
  const event=body("synthetic-privacy-online"), secret="syntheticForOnlinePrivacyOnly123456";
  let posted:string|undefined;
  vi.stubGlobal("fetch",async (_target:string,options:RequestInit)=>{
    posted=String(options.body);
    expect(JSON.parse(posted).data).not.toHaveProperty("title");
    expect(posted).not.toContain(secret);
    expect(readdirSync(dir)).toEqual([]);
    return Response.json({status:"accepted",eventId:event.eventId},{status:201});
  });
  expect(await captureObservation({...event,data:{title:undefined,message:"Bearer "+secret}},1000)).toBe("delivered");
  expect(posted).toBeDefined();
  expect(readdirSync(dir)).toEqual([]);
});
