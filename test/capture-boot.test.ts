
import { test, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { DedupMap } from "../src/functions/dedup.js";
import { physicalSpoolKey,SPOOL_STORE_BINDING_SCOPE,SPOOL_STORE_BINDING_KEY } from "../src/functions/capture.js";
import { registerBootCapture } from "../src/functions/capture-boot.js";
import { retainSent } from "../src/capture/spool.js";

test.each(["correct","wrong-owner","wrong-queue","not-a-server-target"])("startup qualification target: %s",async scenario=>{
 const root=mkdtempSync(join(tmpdir(),"am-capture-qualification-"));
 const dir=join(root,"queue"),other=join(root,"other");
 mkdirSync(dir);mkdirSync(other);
 vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR",dir);
 vi.stubEnv("APPDATA",join(root,"roaming"));
 try {
  const url="http://localhost:4813", storeId="a".repeat(64);
  const payload={hookType:"post_tool_use",sessionId:"cur",project:"p",cwd:"/p",timestamp:new Date().toISOString(),data:{tool_name:"Bash",tool_output:"synthetic"}};
  expect(retainSent(url,"evc_qualify00001",payload,{bootId:"c".repeat(24),durableAfterMs:3500},{dir})).toBe(true);
  const startRows=readdirSync(dir).sort();
  const kv=mockKV();
  await kv.set(SPOOL_STORE_BINDING_SCOPE,SPOOL_STORE_BINDING_KEY,{schema:1,storeId:scenario==="wrong-owner"?"b".repeat(64):storeId});
  const sdk=mockSdk({looseTrigger:true});
  const start=()=>registerBootCapture(sdk as never,kv as never,new DedupMap(),{
   restPort:4813,qualificationTarget:{spoolDirectory:scenario==="not-a-server-target"?other:dir,physicalQueueKey:physicalSpoolKey({url,dir:scenario==="wrong-queue"||scenario==="not-a-server-target"?other:dir})!,storeId}
  });
  if(scenario==="wrong-queue"||scenario==="not-a-server-target") {expect(start).toThrow("CAPTURE_QUALIFICATION_TARGET_CHANGED");expect(readdirSync(dir).sort()).toEqual(startRows);return;}
  const c=start();
  if(scenario==="wrong-owner") {expect(await c.drainLocalSpool()).toEqual([]);expect(readdirSync(dir).sort()).toEqual(startRows);return;}
  expect((await c.drainLocalSpool())[0]).toMatchObject({claimed:1,delivered:1,remaining:0});
  expect(readdirSync(other)).toEqual([]);
 } finally {vi.unstubAllEnvs();}
});
