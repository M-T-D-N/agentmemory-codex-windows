import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { KV } from "../src/state/schema.js";
import * as config from "../src/config.js";
import { readCodexThreadIndex, readCodexCollectionScope } from "../src/functions/codex-source-index.js";
import { codexCollectionScopeForCapture } from "../src/functions/codex-text-scope.js";
import { registerCodexSourceBacklog, startCodexSourceScheduler } from "../src/functions/codex-source-backlog.js";
import { attachCodexCaptureBatch, readCodexSourceStatus } from "../src/functions/codex-source-status.js";
import { captureKey, registerCaptureFunctions } from "../src/functions/capture.js";
import { createObserveHandlers } from "../src/functions/observe.js";
import { initializeCodexSourceCapture, captureCodexSourceWindow } from "../src/functions/codex-source-capture.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { registerGraphFunction } from "../src/functions/graph.js";
import { registerSemanticGraphBacklogFunction } from "../src/functions/semantic-graph-backlog.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.useRealTimers();
  for (const root of roots.splice(0)) {
    const actual = await realpath(root);
    if (actual !== root || dirname(actual) !== await realpath(tmpdir())) throw Error("Owned scope test root changed");
    await rm(actual, { recursive: true });
  }
});
async function fixture(rows: Array<[string, string | null | Uint8Array, string?]> = [["vscode","realtime_voice"],["exec","user"]]) {
  const root = await mkdtemp(join(await realpath(tmpdir()),"codex-text-scope-")); roots.push(root);
  await mkdir(join(root,"sessions"));
  const path=join(root,"state_5.sqlite"), db=new DatabaseSync(path);
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,cwd TEXT,source TEXT,thread_source TEXT,created_at_ms INTEGER,updated_at_ms INTEGER,archived INTEGER)");
  try { rows.forEach(([source,sub,cwd],i)=>db.prepare("INSERT INTO threads VALUES(?,?,?,?,?,?,?,?)")
    .run("s"+i,join(root,"sessions","rollout-"+i+".jsonl"),cwd??root,source,sub,1000,2000,0)); } finally {db.close();}
  vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT",root); vi.stubEnv("AGENTMEMORY_WORKSPACE_ROOT",dirname(root));
  vi.stubEnv("AGENTMEMORY_PROJECT_REGISTRY",join(root,"registry.json"));
  await writeFile(join(root,"registry.json"),JSON.stringify({schema_version:2,projects:[{id:"p",path:basename(root)}]}));
  vi.spyOn(config,"getAgentId").mockReturnValue("mine");
  return {root,path};
}
const session=(root:string,id="s0")=>({id,project:"p",cwd:root,agentId:"mine",status:"active",observationCount:1,
  startedAt:"2026-01-01T00:00:00Z",codexNativeCapture:{version:1,status:"unknown",issue:"native_source_missing",source:{sessionId:id}}});
const payload=(root:string,id="s0")=>({sessionId:id,project:"p",cwd:root,timestamp:"2026-01-01T00:00:00Z",
  hookType:"prompt_submit",data:{userPrompt:"SYNTHETIC_SCOPE_PRIVATE_TEXT",prompt:"SYNTHETIC_SCOPE_PRIVATE_TEXT",codex_turn_id:"synthetic-turn"}});
const req=(query_params={},body={})=>({query_params,body,headers:{authorization:"Bearer synthetic-secret"}});
describe("managed Codex text-only collection scope",()=>{
  it("uses exact typed values only, without opening voice/exec originals or writing the index",async()=>{
    const f=await fixture([["vscode","realtime_voice"],["cli","realtime_voice"],["exec",null],
      ["vscode","Realtime_voice"],["vscode","realtime_voice "],["vscode",Buffer.from("realtime_voice")],
      ["Exec","user"],["vscode","user"],["unknown",null]]);
    const before=await readFile(f.path), entries=(await readCodexThreadIndex(f.root)).entries;
    expect(entries.map(e=>e.status)).toEqual(["excluded","excluded","excluded","unknown","unknown","unknown","unknown","candidate","unknown"]);
    expect(entries.slice(0,3).map(e=>"reason"in e?e.reason:null)).toEqual(["voice_not_collected","voice_not_collected","exec_not_collected"]);
    expect(await readCodexCollectionScope(f.root,"s0",f.root)).toBe("voice_not_collected");
    await expect(readCodexCollectionScope(f.root,"s0",join(f.root,"foreign"))).rejects.toThrow("cwd");
    for(const id of ["s3","s4","s5","s6","s8","missing"]) await expect(readCodexCollectionScope(f.root,id)).rejects.toThrow("unverified");
    expect(await readCodexCollectionScope(f.root,"s7")).toBeUndefined();
    expect(await readFile(f.path)).toEqual(before);
  });
  it("reuses only the existing self-header-bound unknown/null fallback and rejects mismatched headers",async()=>{
    const f=await fixture([["unknown",null,""],["unknown",null,""]]);
    for(let i=0;i<2;i++)await writeFile(join(f.root,"sessions","rollout-"+i+".jsonl"),
      JSON.stringify({type:"session_meta",payload:{id:i===0?"s0":"foreign",cwd:f.root,source:"vscode",
        thread_source:"realtime_voice",timestamp:"1970-01-01T00:00:01.000Z"}})+"\nUNREAD_TRANSCRIPT_SENTINEL\n");
    expect(await readCodexCollectionScope(f.root,"s0",f.root)).toBe("voice_not_collected");
    await expect(readCodexCollectionScope(f.root,"s1",f.root)).rejects.toThrow("unverified");
  });
  it.each([["s0","voice_not_collected"],["s1","exec_not_collected"]])("blocks fresh and existing %s capture/observe/native/graph without altering stored/archive records",async(id,scope)=>{
    const f=await fixture(),kv=mockKV(),sdk=mockSdk({looseTrigger:true});
    await kv.set(KV.sessions,id,session(f.root,id));
    await kv.set(KV.observations(id),"previous",{id:"previous",sessionId:id,project:"p",narrative:"SYNTHETIC_EXISTING"});
    await kv.set(KV.archiveStates,"existing",{kind:"session",id:"old",revision:1,archived:true});
    const before=structuredClone(kv.store),writes=vi.spyOn(kv,"set");
    registerCaptureFunctions(sdk as never,kv as never);
    expect(await sdk.trigger("mem::capture",{payload:payload(f.root,id),eventId:"scope-event"})).toMatchObject({skipped:true,reason:scope,observationId:""});
    expect(await createObserveHandlers(sdk as never,kv as never).stock(payload(f.root,id) as never)).toMatchObject({skipped:true,reason:scope});
    const reader=vi.fn(()=>{throw Error("original must not open")}),publish=vi.fn();
    expect(await captureCodexSourceWindow(kv as never,{sessionId:id,project:"p"},{sourceRoot:f.root,agentId:"mine"},
      {readWindow:reader as never,publish})).toMatchObject({status:"not_collected",captureScope:scope,inserted:0});
    registerGraphFunction(sdk as never,kv as never,{name:"noop",generate:vi.fn()} as never);
    expect(await sdk.trigger("mem::graph-extract",{project:"p",sessionId:id,observations:[{id:"previous"}]})).toMatchObject({success:true,skipped:scope});
    vi.spyOn(config,"isGraphExtractionEnabled").mockReturnValue(true);
    registerSemanticGraphBacklogFunction(sdk as never,kv as never,{name:"noop"} as never);
    expect(await sdk.trigger("mem::graph-backlog-step",{checkOnly:true})).not.toMatchObject({eligible:true});
    expect(reader).not.toHaveBeenCalled();expect(publish).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();expect(kv.store).toEqual(before);
    const fresh=mockKV();
    expect(await codexCollectionScopeForCapture(fresh as never,{sessionId:id,project:"p",cwd:f.root,codex:true})).toBe(scope);
    await expect(codexCollectionScopeForCapture(fresh as never,{sessionId:id,project:"foreign",cwd:f.root,codex:true})).rejects.toThrow("project");
    expect(fresh.store.size).toBe(0);
  });
  it("exposes only the fixed scope on authenticated exact metadata lookup and avoids session-start/context writes",async()=>{
    const f=await fixture(),kv=mockKV(),sdk=mockSdk({looseTrigger:true}),context=vi.fn();
    registerApiTriggers(sdk as never,kv as never,context,"synthetic-secret");
    for(const [id,scope]of [["s0","voice_not_collected"],["s1","exec_not_collected"]]){
      const meta:any=await sdk.trigger("api::sessions",req({project:"*",sessionId:id,limit:"2",collectionScope:"codex-text"}));
      expect(meta).toMatchObject({status_code:200,body:{sessions:[],total:0,captureScope:scope}});
      expect(await sdk.trigger("api::session::start",req({}, {sessionId:id,project:"p",cwd:f.root,collectionScope:"codex-text"})))
        .toMatchObject({status_code:200,body:{skipped:true,captureScope:scope}});
      expect(JSON.stringify(meta)).not.toContain(f.root);
    }
    expect(await sdk.trigger("api::sessions",req({project:"*",sessionId:"s0",agentId:"foreign"}))).not.toHaveProperty("body.captureScope");
    expect(context).not.toHaveBeenCalled();expect(kv.store.size).toBe(0);
    const unauth:any=await sdk.trigger("api::sessions",{query_params:{project:"*",sessionId:"s0"},headers:{}});
    expect(unauth.status_code).toBe(401);
  });
  it("reports complete-cycle voice/exec counts separately from unknowns, and never turns absent old counters into zero",async()=>{
    const f=await fixture([["vscode","realtime_voice"],["exec","user"],["unknown","other"]]),kv=mockKV(),sdk=mockSdk();
    registerCodexSourceBacklog(sdk as never,kv as never,()=>"mine");
    const result:any=await sdk.trigger("mem::codex-source-discover",{});
    expect(result).toMatchObject({excluded:2,notCollected:{voice:1,exec:1},unknown:1});
    vi.useFakeTimers();
    const drain={unknown:1,captureUnknown:0,requiresReconciliation:0,graphFailures:0,failures:[],captureCycleComplete:true,discovery:result};
    const source={trigger:vi.fn().mockResolvedValue(drain)},scheduler=startCodexSourceScheduler(source as never);
    try{
      expect(scheduler.status().pipeline.collectionScope).toEqual({policy:"text_chats_only",voiceNotCollected:null,execNotCollected:null});
      await vi.advanceTimersByTimeAsync(0);
      const report=attachCodexCaptureBatch(await readCodexSourceStatus(kv as never,"mine"),scheduler.status());
      expect(report.pipeline).toMatchObject({discoveryIssues:1,collectionScope:{policy:"text_chats_only",voiceNotCollected:1,execNotCollected:1}});
      const old={...scheduler.status().pipeline};delete (old as any).collectionScope;
      expect(attachCodexCaptureBatch(await readCodexSourceStatus(kv as never,"mine"),{pipeline:old}).pipeline?.collectionScope)
        .toEqual({policy:"text_chats_only",voiceNotCollected:null,execNotCollected:null});
    }finally{await scheduler.stop();vi.useRealTimers();}
  });
  it("keeps ordinary empty/legacy/unknown reads and non-Codex writes separate, and leaks no hidden-scope label",async()=>{
    const f=await fixture([["unknown","unrecognized"],["vscode","realtime_voice"]]),kv=mockKV(),sdk=mockSdk({looseTrigger:true});
    const context=vi.fn().mockResolvedValue({context:"",blocks:0,tokens:0});
    registerApiTriggers(sdk as never,kv as never,context,"synthetic-secret");
    for(const id of ["absent","legacy","s0"]) {
      const normal:any=await sdk.trigger("api::sessions",req({project:"*",sessionId:id}));
      expect(normal).toMatchObject({status_code:200,body:{sessions:[]}});
      expect(normal.body).not.toHaveProperty("captureScope");
      expect(await sdk.trigger("api::sessions",req({project:"*",sessionId:id,collectionScope:"codex-text"})))
        .toMatchObject({status_code:409,body:{error:"Codex collection scope is unavailable"}});
    }
    expect(await sdk.trigger("api::session::start",req({}, {sessionId:"generic",project:"p",cwd:f.root})))
      .toMatchObject({status_code:200,body:{session:{id:"generic"}}});
    expect(await createObserveHandlers(sdk as never,kv as never).stock({...payload(f.root,"generic"),data:{prompt:"SYNTHETIC_GENERIC_TEXT"}} as never))
      .toHaveProperty("observationId");
    for(const hidden of [
      {...session(f.root,"s1"),agentId:"foreign"},
      {...session(f.root,"s1"),captureExcluded:true,captureExclusionReason:"codex_internal_prompt"},
    ]) {
      await kv.set(KV.sessions,"s1",hidden);
      const before=structuredClone(kv.store);
      const result:any=await sdk.trigger("api::sessions",req({project:"*",sessionId:"s1",collectionScope:"codex-text"}));
      expect(result).toMatchObject({status_code:409});
      expect(result.body).not.toHaveProperty("captureScope");
      expect(kv.store).toEqual(before);
    }
    await kv.set(KV.sessions,"s1",session(f.root,"s1"));
    const {changeArchiveState}=await import("../src/functions/archive.js");
    const input={project:"p",target:{kind:"session" as const,id:"s1"},action:"archive" as const};
    const preview=await changeArchiveState(kv as never,input);
    await changeArchiveState(kv as never,{...input,dryRun:false,expectedRevision:preview.expectedRevision,expectedDigest:preview.expectedDigest,reason:"synthetic privacy"});
    const archived:any=await sdk.trigger("api::sessions",req({project:"*",sessionId:"s1",collectionScope:"codex-text"}));
    expect(archived).toMatchObject({status_code:409});expect(archived.body).not.toHaveProperty("captureScope");
  });
  it("holds a first unindexed Codex prompt without writing it, then lets existing discovery capture the later normal text original",async()=>{
    const f=await fixture([]),kv=mockKV(),sdk=mockSdk({looseTrigger:true});
    registerApiTriggers(sdk as never,kv as never,vi.fn(),"synthetic-secret");
    expect(await sdk.trigger("api::sessions",req({project:"*",sessionId:"late",collectionScope:"codex-text"})))
      .toMatchObject({status_code:409});
    expect(await createObserveHandlers(sdk as never,kv as never).stock(payload(f.root,"late") as never)).toMatchObject({success:false,retryable:true});
    expect(kv.store.size).toBe(0);
    const stamp="1970-01-01T00:00:01.000Z",path=join(f.root,"sessions","rollout-late.jsonl");
    const message=(role:string,id:string,text:string)=>({type:"response_item",timestamp:stamp,payload:{
      type:"message",role,id,...(role==="assistant"?{phase:"final"}:{}),content:[{type:role==="user"?"input_text":"output_text",text}]}});
    await writeFile(path,[
      {type:"session_meta",payload:{id:"late",cwd:f.root,source:"vscode",timestamp:stamp}},
      {type:"event_msg",payload:{type:"task_started",turn_id:"late-turn"}},
      message("user","u","SYNTHETIC_NORMAL_TEXT"),message("assistant","a","SYNTHETIC_NORMAL_FINAL")
    ].map(row=>JSON.stringify(row)).join("\n")+"\n");
    const db=new DatabaseSync(f.path);
    try{db.prepare("INSERT INTO threads VALUES(?,?,?,?,?,?,?,?)").run("late",path,f.root,"vscode","user",1000,2000,0);}finally{db.close();}
    expect(await sdk.trigger("mem::codex-source-discover",{})).toMatchObject({created:1,unknown:0});
    const result=await captureCodexSourceWindow(kv as never,{sessionId:"late",project:"p"},{sourceRoot:f.root,agentId:"mine"});
    expect(result).toMatchObject({status:"caught_up",inserted:2});
    const rows:any[]=await kv.list(KV.observations("late"));
    expect(rows.map(r=>r.codexSource.kind)).toEqual(["user","assistant_final"]);
    expect(rows.map(r=>r.narrative)).toEqual(["SYNTHETIC_NORMAL_TEXT","SYNTHETIC_NORMAL_FINAL"]);
  });

  it("keeps per-session unverified graph input held while a verified text neighbor progresses, and propagates backend errors",async()=>{
    const f=await fixture([["vscode","unknown-subtype"],["vscode","user"]]),kv=mockKV(),sdk=mockSdk();
    vi.spyOn(config,"isGraphExtractionEnabled").mockReturnValue(true);
    for(const id of ["s0","s1"]) {
      await kv.set(KV.sessions,id,{...session(f.root,id),status:"completed",semanticGraphStatus:"pending"});
      await kv.set(KV.observations(id),"o-"+id,{id:"o-"+id,sessionId:id,project:"p",timestamp:"2026-01-01T00:00:00Z",
        title:"Synthetic discovery",type:"discovery",narrative:"SYNTHETIC_GRAPH_TEXT",concepts:[],files:[],importance:5});
    }
    const extract=vi.fn().mockResolvedValue({success:true});
    sdk.registerFunction("mem::graph-extract",extract);
    registerSemanticGraphBacklogFunction(sdk as never,kv as never,{name:"noop"} as never);
    const held=structuredClone(await kv.get(KV.sessions,"s0"));
    expect(await sdk.trigger("mem::graph-backlog-step",{})).toMatchObject({success:true,sessionId:"s1",collectionScopeHeldSessions:1});
    expect(extract).toHaveBeenCalledTimes(1);
    expect(extract.mock.calls[0][0].sessionId).toBe("s1");
    expect(await kv.get(KV.sessions,"s0")).toEqual(held);
    const second=mockKV();await second.set(KV.sessions,"s0",held);
    const sdk2=mockSdk();registerSemanticGraphBacklogFunction(sdk2 as never,second as never,{name:"noop"} as never);
    expect(await sdk2.trigger("mem::graph-backlog-step",{})).toMatchObject({success:true,skipped:"collection_scope_unverified",collectionScopeHeldSessions:1});
    const get=second.get,boom=Error("SYNTHETIC_BACKEND_ERROR");
    second.get=async()=>{throw boom;};
    await expect(sdk2.trigger("mem::graph-backlog-step",{})).rejects.toBe(boom);
    second.get=get;
  });

  it.each([["s0","voice_not_collected"],["s1","exec_not_collected"]])("keeps unmarked owned legacy %s out of direct/backlog graph work",async(id,reason)=>{
    const f=await fixture(),kv=mockKV(),sdk=mockSdk();
    const legacy={...session(f.root,id),status:"completed",semanticGraphStatus:"pending"};delete (legacy as any).codexNativeCapture;
    await kv.set(KV.sessions,id,legacy);
    await kv.set(KV.observations(id),"legacy",{id:"legacy",sessionId:id,project:"p",title:"Synthetic legacy",
      type:"discovery",timestamp:legacy.startedAt,narrative:"SYNTHETIC_OLD_BODY",concepts:[],files:[],importance:5});
    const before=structuredClone(kv.store),provider={name:"noop",generate:vi.fn()};
    registerGraphFunction(sdk as never,kv as never,provider as never);
    expect(await sdk.trigger("mem::graph-extract",{project:"p",sessionId:id,observations:[{id:"legacy"}]}))
      .toMatchObject({success:true,skipped:reason});
    vi.spyOn(config,"isGraphExtractionEnabled").mockReturnValue(true);
    registerSemanticGraphBacklogFunction(sdk as never,kv as never,provider as never);
    expect(await sdk.trigger("mem::graph-backlog-step",{})).toMatchObject({skipped:"backlog_empty"});
    expect(provider.generate).not.toHaveBeenCalled();expect(kv.store).toEqual(before);
  });
  it("distinguishes optional legacy non-membership from denied lookup without looking up generic ingress",async()=>{
    const f=await fixture([]),kv=mockKV();
    await kv.set(KV.sessions,"generic",{id:"generic",project:"p",agentId:"mine",cwd:"",status:"completed",observationCount:1,startedAt:"2026-01-01T00:00:00Z"});
    expect(await codexCollectionScopeForCapture(kv as never,{sessionId:"generic",project:"p",checkLegacy:true})).toBeUndefined();
    const denied=Object.assign(Error("SYNTHETIC_INDEX_DENIED"),{code:"EACCES"});
    const query=vi.spyOn(DatabaseSync.prototype,"prepare").mockImplementation(()=>{throw denied;});
    await expect(codexCollectionScopeForCapture(kv as never,{sessionId:"generic",project:"p",checkLegacy:true})).rejects.toBe(denied);
    query.mockClear();
    expect(await codexCollectionScopeForCapture(kv as never,{sessionId:"generic",project:"p"})).toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });
  it.each(["absent-cwd","empty-cwd","different-cwd","missing-stored-cwd","different-owner","different-project"])("holds explicit writes for %s without new records or false success",async(mode)=>{
    const f=await fixture(),kv=mockKV(),sdk=mockSdk();
    const existing:any=session(f.root);
    if(mode==="missing-stored-cwd")delete existing.cwd;
    if(mode==="different-owner")existing.agentId="foreign";
    if(mode==="different-project")existing.project="foreign";
    await kv.set(KV.sessions,"s0",existing);const before=structuredClone(kv.store);
    const input:any=payload(f.root);
    if(mode==="absent-cwd")delete input.cwd;
    if(mode==="empty-cwd")input.cwd="";
    if(mode==="different-cwd")input.cwd=join(f.root,"sub");
    if(mode==="absent-cwd"||mode==="empty-cwd")kv.store.get(KV.sessions)!.delete("s0");
    const fixed=structuredClone(kv.store);
    registerCaptureFunctions(sdk as never,kv as never);
    expect(await sdk.trigger("mem::capture",{payload:input,eventId:"same-held-event"})).toMatchObject({status:"rejected",retryable:true});
    expect(kv.store).toEqual(fixed);
    registerApiTriggers(sdk as never,kv as never,vi.fn(),"synthetic-secret");
    const body={sessionId:"s0",project:"p",...(input.cwd!==undefined?{cwd:input.cwd}:{}),collectionScope:"codex-text",
      ...(mode==="different-owner"?{agentId:"foreign"}:{})};
    const result:any=await sdk.trigger("api::session::start",req({},body));
    expect([400,409]).toContain(result.status_code);expect(kv.store).toEqual(fixed);
  });
  it.each([["s0","voice_not_collected"],["s1","exec_not_collected"]])("uses explicit managed owner/index for %s when ambient config is absent or foreign",async(id,scope)=>{
    const f=await fixture(),kv=mockKV();
    await kv.set(KV.sessions,id,session(f.root,id));
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT",undefined);vi.mocked(config.getAgentId).mockReturnValue("foreign");
    const reader=vi.fn(()=>{throw Error("excluded inventory opened")}),publish=vi.fn();
    const index=vi.fn().mockResolvedValue({version:5,checkedAt:"2026-01-01T00:00:00Z",nextAfterId:null,
      entries:[{sessionId:id,status:"excluded",reason:scope,cwd:f.root}]});
    const managed={sourceRoot:f.root,agentId:"mine"},before=structuredClone(kv.store);
    expect(await captureCodexSourceWindow(kv as never,{sessionId:id,project:"p"},managed,{readWindow:reader as never,readIndex:index,publish}))
      .toMatchObject({status:"not_collected",captureScope:scope});
    await expect(initializeCodexSourceCapture(kv as never,{sessionId:id,project:"p",sourcePath:"sessions/rollout-synthetic.jsonl",dryRun:true},
      managed,reader as never,index)).rejects.toThrow(scope);
    expect(index).toHaveBeenCalledTimes(2);expect(reader).not.toHaveBeenCalled();expect(publish).not.toHaveBeenCalled();
    expect(kv.store).toEqual(before);
  });
  it("uses an exact indexed SQL search, retains paging, and keeps private exclusion cwd out of normal index results",async()=>{
    const f=await fixture(),prepare=vi.spyOn(DatabaseSync.prototype,"prepare");
    expect(await readCodexCollectionScope(f.root,"s0",f.root)).toBe("voice_not_collected");
    const exact=prepare.mock.calls.map(args=>args[0]).filter(sql=>sql.includes("FROM threads"));
    expect(exact).toHaveLength(1);expect(exact[0]).toContain("WHERE id = ?");
    expect(exact[0]).not.toMatch(/first_user_message|OR id/);
    prepare.mockClear();
    const page=await readCodexThreadIndex(f.root,{limit:1,metadataOnly:true});
    expect(page.nextAfterId).toBe("s0");expect(page.entries[0]).not.toHaveProperty("cwd");
    expect((await readCodexThreadIndex(f.root,{afterId:"s0",limit:1,metadataOnly:true})).entries[0]?.sessionId).toBe("s1");
  });

  it.each([["s0","voice_not_collected"],["s1","exec_not_collected"]])("preserves existing pending/retrying/dead inbox bytes and attempts for %s on sweep and explicit retry",async(id)=>{
    const f=await fixture(),kv=mockKV(),sdk=mockSdk(),now=new Date().toISOString();
    const legacy:any=session(f.root,id);delete legacy.codexNativeCapture;
    await kv.set(KV.sessions,id,legacy);
    for(const state of ["pending","retrying","dead"]) {
      const eventId="held-"+state,key=captureKey("p",id,eventId);
      await kv.set(KV.captureInbox,key,{key,eventId,eventSource:"server",sessionId:id,project:"p",hookType:"prompt_submit",
        observationId:"obs_synthetic_"+state,status:state,attempts:7,acceptedAt:now,updatedAt:now,payload:payload(f.root,id)});
    }
    const before=structuredClone(kv.store),observe=vi.fn(()=>{throw Error("non-text inbox dispatched");});
    sdk.registerFunction("mem::observe",observe);
    const controller=registerCaptureFunctions(sdk as never,kv as never);
    expect(await controller.sweep()).toMatchObject({recovered:0,deadLettered:0});
    expect(await sdk.trigger("mem::capture-retry",{all:true})).toMatchObject({matched:3,recovered:0,dead:0,waiting:3});
    expect(observe).not.toHaveBeenCalled();expect(kv.store).toEqual(before);
  });

  it("keeps an existing unverified inbox row intact and retries it normally only after text classification becomes available",async()=>{
    const f=await fixture([["vscode","unrecognized"]]),kv=mockKV(),sdk=mockSdk({looseTrigger:true}),id="s0";
    const legacy:any=session(f.root);delete legacy.codexNativeCapture;await kv.set(KV.sessions,id,legacy);
    const eventId="existing-unverified",key=captureKey("p",id,eventId),at=new Date().toISOString();
    await kv.set(KV.captureInbox,key,{key,eventId,eventSource:"server",sessionId:id,project:"p",hookType:"prompt_submit",
      observationId:"obs_synthetic_pending",status:"pending",attempts:2,acceptedAt:at,updatedAt:at,payload:payload(f.root)});
    const before=structuredClone(kv.store),handlers=createObserveHandlers(sdk as never,kv as never),observe=vi.fn(handlers.stock);
    sdk.registerFunction("mem::observe",observe);registerCaptureFunctions(sdk as never,kv as never);
    expect(await sdk.trigger("mem::capture-retry",{key})).toMatchObject({matched:1,waiting:1,recovered:0});
    expect(observe).not.toHaveBeenCalled();expect(kv.store).toEqual(before);
    const db=new DatabaseSync(f.path);try{db.prepare("UPDATE threads SET thread_source='user' WHERE id=?").run(id);}finally{db.close();}
    expect(await sdk.trigger("mem::capture-retry",{key})).toMatchObject({matched:1,waiting:0,recovered:1});
    expect(observe).toHaveBeenCalledTimes(1);
    expect(await kv.get(KV.captureInbox,key)).toBeNull();expect(await kv.list(KV.observations(id))).toHaveLength(1);
  });
  it("does not complete or delete a newly queued event if classification changes between admission and observe",async()=>{
    const f=await fixture([["vscode","user"]]),kv=mockKV(),sdk=mockSdk({looseTrigger:true}),id="s0";
    const legacy:any=session(f.root);delete legacy.codexNativeCapture;await kv.set(KV.sessions,id,legacy);
    const handlers=createObserveHandlers(sdk as never,kv as never);
    sdk.registerFunction("mem::observe",async input=>{
      const db=new DatabaseSync(f.path);try{db.prepare("UPDATE threads SET thread_source='realtime_voice' WHERE id=?").run(id);}finally{db.close();}
      return handlers.stock(input as never);
    });
    registerCaptureFunctions(sdk as never,kv as never);
    expect(await sdk.trigger("mem::capture",{payload:payload(f.root),eventId:"changing-scope"})).toMatchObject({status:"accepted",state:"retrying"});
    const rows:any[]=await kv.list(KV.captureInbox);expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({status:"pending",attempts:0,eventId:"changing-scope"});
    expect(await kv.list(KV.observations(id))).toHaveLength(0);
    const before=structuredClone(kv.store);
    expect(await sdk.trigger("mem::capture-retry",{key:rows[0].key})).toMatchObject({waiting:1,recovered:0});
    expect(kv.store).toEqual(before);
  });

});
