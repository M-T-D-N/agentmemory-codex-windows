import { test, expect } from "vitest";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendSpool, drainSpool, spoolPaths, spoolPolicy, spoolSummary } from "../src/capture/spool.js";

test("redacted key-order ambiguity preserves both queued bodies without attempting delivery", async () => {
  const url="http://localhost:48192", eventId="evc_syntheticredact1";
  const policy=spoolPolicy({}), dir=mkdtempSync(join(tmpdir(),"am-redacted-key-"));
  const key1="sk-abcdefghijklmnopqrstuvwxyz", key2="pk-abcdefghijklmnopqrstuvwxyz";
  const base={ hookType:"post_tool_use", project:"synthetic", sessionId:"synthetic", cwd:"/synthetic",
    timestamp:"2026-11-29T08:59:00Z" };
  for (const data of [{[key1]:"first",[key2]:"second"},{[key2]:"second",[key1]:"first"}]) {
    expect(appendSpool(url,eventId,{...base,data},"timeout",{dir,policy})).toMatchObject({spooled:true});
  }
  const path=spoolPaths(url,dir);
  const before=readFileSync(path.file,"utf8");
  expect(before).not.toContain(key1);
  expect(before).not.toContain(key2);
  let attempts=0;
  const result=await drainSpool(url, async () => { attempts++; return "delivered"; },{dir,policy});
  expect(result).toMatchObject({held:"body-conflict",claimed:2,remaining:2,delivered:0});
  expect(attempts).toBe(0);
  const segments=readdirSync(dir).filter(n=>n.endsWith(".jsonl"));
  expect(segments).toHaveLength(1);
  expect(readFileSync(join(dir,segments[0]!),"utf8")).toBe(before);
  expect(spoolSummary(url,{dir,policy}).records).toBe(2);
});