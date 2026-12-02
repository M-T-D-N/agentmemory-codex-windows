import { test, expect } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendSpool, drainSpool, reconcileSent, retainSent, spoolSummary, spoolPolicy, spoolPaths } from "../src/capture/spool.js";

const url = "http://localhost:48191";
const policy = { ...spoolPolicy({}), maxBytes: 1400 };
const body = (label: string, timestamp = "2026-11-29T07:50:00.000Z") => ({
  hookType: "post_tool_use", sessionId: "s-proof", project: "p-proof",
  timestamp, data: { tool_name: "Bash", tool_output: label },
});
const a = "evc_proofevent01", b = "evc_proofevent02";
test("Windows retry segment is readable and can drain on the next call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "am-queue-proof-"));
  expect(appendSpool(url, a, body("a"), "offline", { dir, policy })).toMatchObject({spooled:true});
  expect(appendSpool(url, b, body("b"), "offline", { dir, policy })).toMatchObject({spooled:true});
  expect(await drainSpool(url, async r => r.eventId === a ? "delivered" : "retry", { dir, policy }))
    .toMatchObject({ delivered: 1, remaining: 1 });
  const seg = readdirSync(dir).filter(n => n.endsWith("-requeue.jsonl"));
  expect(seg).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(dir, seg[0]!), "utf8"))).toMatchObject({eventId:b, attempts:1});
  expect(spoolSummary(url,{dir,policy}).records).toBe(1);
  expect(await drainSpool(url, async () => "delivered", {dir,policy})).toMatchObject({claimed:1, delivered:1, remaining:0});
});
test.each([false,true])("ordinary replay with different occurrence timestamp=%s", async (changed) => {
  const dir = mkdtempSync(join(tmpdir(), "am-queue-proof-"));
  expect(appendSpool(url, a, body("a"), "offline", {dir,policy})).toMatchObject({spooled:true});
  expect(appendSpool(url, a, body("a",changed ? "2026-11-29T07:50:10.000Z" : undefined), "offline", {dir,policy})).toMatchObject({spooled:true});
  let deliveries=0;
  const r=await drainSpool(url, async () => { deliveries++; return "delivered"; },{dir,policy});
  expect(deliveries).toBe(changed ? 0 : 1);
  expect(r).toMatchObject(changed ? {held:"body-conflict",remaining:2} : {duplicates:1,remaining:0});
  expect(spoolSummary(url,{dir,policy}).records).toBe(changed ? 2 : 0);
});
test("elapsed age alone holds the receipt and capacity cannot evict it", () => {
  const dir = mkdtempSync(join(tmpdir(), "am-queue-proof-")), bootId="a".repeat(24), now=Date.now();
  const small = {...policy,maxBytes:600};
  expect(retainSent(url,a,body("a"+"x".repeat(100)),{bootId,durableAfterMs:3500},{dir,policy:small,now})).toBe(true);
  expect(reconcileSent(url,bootId,{dir,policy:small,now:now+6000})).toMatchObject({released:0,heldDue:1});
  const before=spoolSummary(url,{dir,policy:small});
  expect(appendSpool(url,b,body("b"+"x".repeat(100)),"timeout",{dir,policy:small,now:now+6001})).toMatchObject({spooled:false});
  expect(spoolSummary(url,{dir,policy:small})).toMatchObject({retained:1,retainedBytes:before.retainedBytes,records:0});
});
test("an untouched HTTP refusal behind the record limit keeps its ordinary delivery policy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "am-ordinary-limit-"));
  expect(appendSpool(url, a, body("a"), "offline", {dir, policy}).spooled).toBe(true);
  expect(appendSpool(url, b, body("b"), "http-429", {dir, policy}).spooled).toBe(true);
  const sent: string[] = [];
  const send = async (r: {eventId: string}) => { sent.push(r.eventId); return "delivered" as const; };
  expect(await drainSpool(url, send, {dir, policy, maxRecords: 1})).toMatchObject({delivered: 1, remaining: 1});
  expect(sent).toEqual([a]);
  expect(await drainSpool(url, send, {dir, policy})).toMatchObject({delivered: 1, remaining: 0});
  expect(sent).toEqual([a, b]);
});

test.each(["unreachable", "timeout", "client-write-ahead"])("ambiguous %s survives age and bare duplicate replies", async reason => {
  const dir = mkdtempSync(join(tmpdir(), "am-unconfirmed-duplicate-"));
  expect(appendSpool(url, a, {...body("a"), eventId: a}, reason, {dir, policy}).spooled).toBe(true);
  // A fresh write-ahead row is already a ready segment; the legacy rows still share the live file.
  const [name] = readdirSync(dir).filter(name => name.endsWith(".jsonl"));
  const path = join(dir, name!);
  const row = JSON.parse(readFileSync(path, "utf8"));
  row.spooledAt = "2000-01-01T00:00:00.000Z";
  writeFileSync(path, JSON.stringify(row) + "\n");
  utimesSync(path, 0, 0);
  let calls = 0;
  const result = await drainSpool(url, async () => { calls++; return "duplicate"; }, {dir, policy});
  expect(calls).toBe(1);
  expect(result).toMatchObject({expired: 0, duplicates: 0, remaining: 1});
  expect(spoolSummary(url, {dir, policy}).records).toBe(1);
});

test("an acquired explicit refusal survives interruption like a historical requeue", async () => {
  const dir = mkdtempSync(join(tmpdir(), "am-acquire-refusal-"));
  const saved = mkdtempSync(join(tmpdir(), "am-interrupted-refusal-"));
  appendSpool(url, a, body("a"), "offline", {dir, policy});
  appendSpool(url, b, body("b"), "http-429", {dir, policy});
  await drainSpool(url, async () => "delivered", {dir, policy, maxRecords: 1});
  const [waiting] = readdirSync(dir).filter(name => name.endsWith("-requeue.jsonl"));
  // Snapshot the on-disk claim at the dispatch boundary before acknowledging this test request.
  let acquired = "";
  await drainSpool(url, async () => {
    acquired = readdirSync(dir).find(name => name.endsWith(".jsonl"))!;
    const record = JSON.parse(readFileSync(join(dir, acquired), "utf8"));
    record.spooledAt = "2000-01-01T00:00:00.000Z";
    writeFileSync(join(saved, acquired), JSON.stringify(record) + "\n");
    return "delivered";
  }, {dir, policy});
  expect(acquired).toBeTruthy();
  expect(acquired).not.toBe(waiting);
  utimesSync(join(saved, acquired), 0, 0);
  const seen: string[] = [];
  const interrupted = await drainSpool(url, async r => { seen.push(r.eventId); return "delivered"; }, {dir: saved, policy});
  expect(seen).toEqual([b]);
  expect(interrupted).toMatchObject({delivered: 0, expired: 0, remaining: 1});
});

test("an old-format requeue cannot prove that an explicit refusal was never retried", async () => {
  const dir = mkdtempSync(join(tmpdir(), "am-historical-requeue-"));
  appendSpool(url, a, body("a"), "http-429", {dir, policy});
  const paths = spoolPaths(url, dir);
  const old = join(dir, `${paths.name}.draining-1-1-${"a".repeat(32)}-requeue.jsonl`);
  renameSync(paths.file, old);
  utimesSync(old, 0, 0);
  let calls = 0;
  const result = await drainSpool(url, async () => { calls++; return "delivered"; }, {dir, policy});
  expect(calls).toBe(1);
  expect(result).toMatchObject({delivered: 0, expired: 0, remaining: 1});
});
