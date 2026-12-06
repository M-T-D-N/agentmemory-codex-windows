import { seedCodexThreadIndex } from "./helpers/codex-index-fixture.js";
import { afterEach, describe, expect, it } from "vitest";
import { appendFile, mkdtemp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { zstdCompressSync } from "node:zlib";
import { withReadOnlyCodexSource } from "../src/functions/codex-source-identity.js";
import { CodexReadBudget } from "../src/replay/codex-read-budget.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCodexWindow } from "../src/replay/codex-window.js";
import { readCodexInventory } from "../src/replay/codex-inventory.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const header = { type: "session_meta", payload: { id: "session-a", cwd: "C:/work/a", source: "vscode", timestamp: "2026-09-13T00:00:00Z" } };
const start = { type: "event_msg", payload: { type: "task_started", turn_id: "turn-a" } };
const user = (id: string, text = "진행") => ({ type: "response_item", timestamp: "2026-09-13T00:00:01Z",
  payload: { type: "message", role: "user", id, content: [{ type: "input_text", text }] } });
const jsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
async function fixture(content = jsonl([header, start, user("u1"), user("u2")])) {
  const sourceRoot = await mkdtemp(join(tmpdir(), "agentmemory-native-window-")); roots.push(sourceRoot);
  await mkdir(join(sourceRoot, "sessions"));
  const sourcePath = "sessions/rollout-session-a.jsonl";
  const path = join(sourceRoot, sourcePath);
  await writeFile(path, content);
  return { path, input: { sourceRoot, sourcePath, sessionId: "session-a" } };
}

describe("bounded restartable native Codex reads", () => {
  it("resumes across a partial AdditionalTools line, append, restart and repeated cursor without duplicates", async () => {
    const tool = JSON.stringify({ type: "response_item", payload: { type: "additional_tools", role: "developer", tools: [{ type: "function", name: "check", parameters: {} }] } });
    const { input, path } = await fixture(jsonl([header, start, user("before-tools")]) + tool.slice(0, 40));
    const first = await readCodexWindow(input); expect(first.messages.map(x => x.nativeMessageId)).toEqual(["before-tools"]);
    expect(first.incompleteTail).toBe(true);
    await appendFile(path, tool.slice(40) + "\n" + jsonl([user("after-tools")]));
    const next = await readCodexWindow({ ...input, cursor: first.cursor });
    expect(next.messages.map(x => x.nativeMessageId)).toEqual(["after-tools"]); expect(next.excluded.tool_definitions).toBe(1);
    expect(next.issue).toBeNull(); expect(next.caughtUp).toBe(true);
    const retry = await readCodexWindow({ ...input, cursor: first.cursor }); expect(retry.messages).toEqual(next.messages); expect(retry.cursor).toEqual(next.cursor);
    const restarted = await readCodexWindow({ ...input, cursor: JSON.parse(JSON.stringify(next.cursor)) });
    expect(restarted.messages).toEqual([]); expect(restarted.cursor).toEqual(next.cursor);
  });
  it.each([
    [{ type: "additional_tools", role: "developer", tools: false }, "invalid_additional_tools_payload"],
    [{ type: "future_unknown", content: [{ type: "input_text", text: "Preserve future input" }] }, "unsupported_response_type"],
  ])("does not advance across unknown or malformed payloads: %j", async (payload, reason) => {
    const prefix = jsonl([header, start, user("before-block")]);
    const { input } = await fixture(prefix + jsonl([{ type: "response_item", payload }, user("after-block")]));
    const result = await readCodexWindow(input); expect(result.messages.map(x => x.nativeMessageId)).toEqual(["before-block"]);
    expect(result.cursor.byteOffset).toBe(Buffer.byteLength(prefix)); expect(result.issue).toMatchObject({ reason, byteOffset: Buffer.byteLength(prefix), payloadType: payload.type });
    const retried = await readCodexWindow({ ...input, cursor: result.cursor }); expect(retried.messages).toEqual([]); expect(retried.cursor).toEqual(result.cursor); expect(retried.issue).toEqual(result.issue);
  });
  it("applies the total physical budget before metadata and window parsing", async () => {
    const { input } = await fixture();
    const budget = new CodexReadBudget({ maxPhysicalBytes: 4 });
    await expect(withReadOnlyCodexSource(input.sourceRoot, input.sourcePath, input.sessionId, async () => true, budget))
      .rejects.toMatchObject({ name: "CodexReadBudgetError", reason: "physical_bytes" });
    expect(budget.usage().physicalBytes).toBe(0);
    expect((await readCodexWindow(input)).caughtUp).toBe(true);
  });
  it("counts decompression needed before the logical window and releases a rejected compressed reader", async () => {
    const content = jsonl([header, start, user("one")]);
    const { input, path } = await fixture(content);
    await writeFile(path + ".zst", zstdCompressSync(Buffer.from(content)));
    await rm(path);
    const budget = new CodexReadBudget({ maxDecodedBytes: 1 });
    await expect(withReadOnlyCodexSource(input.sourceRoot, input.sourcePath, input.sessionId, async () => true, budget))
      .rejects.toMatchObject({ name: "CodexReadBudgetError", reason: "decoded_bytes" });
    expect(budget.usage().decodedBytes).toBeGreaterThan(1);
    expect((await readCodexWindow(input)).caughtUp).toBe(true);
  });
  it("identifies cursor rejection conditions without disclosing source or parser content", async () => {
    const { input } = await fixture();
    const baseline = await readCodexWindow(input);
    const cursor = baseline.cursor;
    const cases = [
      { reason: "version", update: { version: 99 } },
      { reason: "hold_mode", update: { version: 2 } },
      { reason: "file_identity", update: { fileIdentity: "private-source-path" } },
      { reason: "source_identity", update: { sourceIdentity: "private-source-header" } },
      { reason: "byte_offset", update: { byteOffset: baseline.snapshotBytes + 1 } },
      { reason: "ordinal", update: { ordinal: -1 } },
      { reason: "anchor", update: { anchor: "private-anchor" } },
      { reason: "parser", update: { parser: { ...cursor.parser, normalUserSeen: "private-parser-value" } } },
      { reason: "parser", update: { parser: { ...cursor.parser, cwd: "\\\\?\\unsupported" } } },
    ];
    const preserved = JSON.stringify(cursor);
    for (const { reason, update } of cases) {
      const changed = { ...cursor, ...update } as typeof cursor;
      try {
        await readCodexWindow({ ...input, cursor: changed });
        expect.fail(`Cursor ${reason} unexpectedly accepted`);
      } catch (error) {
        expect(error).toMatchObject({ name: "CodexCursorValidationError", diagnostic: { reason,
          snapshotBytes: baseline.snapshotBytes, expectedDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
          observedDigest: expect.stringMatching(/^[a-f0-9]{64}$/) } });
        expect(JSON.stringify(error)).not.toContain("private-");
        expect(JSON.stringify(error)).not.toContain("unsupported");
      }
    }
    expect(JSON.stringify(cursor)).toBe(preserved);
    expect((await readCodexWindow({ ...input, cursor })).caughtUp).toBe(true);
  });
  it("retains verified turn cwd across read windows and rejects an invalid cursor cwd", async () => {
    const context = (turnId: string, cwd: string) => ({ type: "turn_context", payload: { turn_id: turnId, cwd } });
    const { input } = await fixture(jsonl([header, start, context("turn-a", "C:/work/a"), user("one"),
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-b" } }, context("turn-b", "C:/work/b"), user("two")]));
    const first = await readCodexWindow({ ...input, maxMessages: 1 });
    expect(first.cursor.parser.cwd).toBe("c:\\work\\a");
    const last = await readCodexWindow({ ...input, cursor: first.cursor });
    expect(last.caughtUp).toBe(true);
    expect(last.source.cwd).toBe("C:/work/a");
    expect(last.cursor.parser.cwd).toBe("c:\\work\\b");
    await expect(readCodexWindow({ ...input, cursor: { ...first.cursor, parser: { ...first.cursor.parser, cwd: "relative" } } }))
      .rejects.toThrow();
  });
  const userItem = (id: string, text = "진행", turnId = "turn-a") => ({ type: "event_msg", payload: {
    type: "item_completed", turn_id: turnId, item: { type: "UserMessage", id, content: [{ type: "Text", text }] },
  } });
  it.each([true, false])("proves imported user item identity across bounded windows, mirror first=%s", async mirrorFirst => {
    const primary = user("primary", "exact original request");
    const mirror = userItem("display-item", "exact original request");
    const { input } = await fixture(jsonl([header, start, ...(mirrorFirst ? [mirror, primary] : [primary, mirror])]));
    const readOne: typeof readCodexWindow = options => readCodexWindow({ ...options, maxMessages: 1 });
    const result = await readCodexInventory({ ...input, includeExcludedMessages: true }, readOne);
    expect(result.last.caughtUp).toBe(true);
    expect(result.messages).toMatchObject([{ nativeMessageId: "primary", legacyUserItemId: "display-item" }]);
    expect((await readCodexInventory(input)).messages[0]).not.toHaveProperty("legacyUserItemId");
    expect((await readCodexWindow(input))).not.toHaveProperty("legacyUserItems");
  });
  it("does not prove an imported item from incomplete or competing primary history", async () => {
    for (const rows of [[userItem("display-only")], [user("one"), userItem("display"), user("two")]]) {
      const { input } = await fixture(jsonl([header, start, ...rows]));
      const result = await readCodexInventory({ ...input, includeExcludedMessages: true });
      expect(result.messages.every(message => message.legacyUserItemId === undefined)).toBe(true);
    }
    const { input } = await fixture(jsonl([header, start, user("one"), userItem("display")]));
    const result = await readCodexInventory({ ...input, includeExcludedMessages: true },
      options => readCodexWindow({ ...options, maxMessages: 1 }), { maxWindows: 1 });
    expect(result.last.caughtUp).toBe(false);
    expect(result.messages[0]).not.toHaveProperty("legacyUserItemId");
  });
  it("keeps repeated text in different turns attached to each turn's own display item", async () => {
    const { input } = await fixture(jsonl([header, start, user("one"), userItem("display-one"),
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-b" } }, user("two"), userItem("display-two", "진행", "turn-b")]));
    const result = await readCodexInventory({ ...input, includeExcludedMessages: true });
    expect(result.last.caughtUp).toBe(true);
    expect(result.messages.map(message => message.legacyUserItemId)).toEqual(["display-one", "display-two"]);
  });
  it("does not reuse a display item claimed by different turns", async () => {
    const { input } = await fixture(jsonl([header, start, user("one"), userItem("reused-item"),
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-b" } },
      user("two", "other request"), userItem("reused-item", "other request", "turn-b")]));
    const result = await readCodexInventory({ ...input, includeExcludedMessages: true });
    expect(result.last.caughtUp).toBe(true);
    expect(result.messages.every(message => message.legacyUserItemId === undefined)).toBe(true);
  });
  const forkHeader = { ...header, payload: { ...header.payload, session_id: "session-a", history_mode: "paginated",
    forked_from_id: "parent-a", forked_from_ordinal_exclusive: 12,
    history_base: { thread_id: "parent-a", end_ordinal_exclusive: 12, end_byte_offset: 1200 } } };
  const forkStart = { ...start, timestamp: "2026-09-13T00:00:00Z" };
  it("keeps a fork's new final without replaying inherited user input, but excludes internal title turns", async () => {
    const final = { type: "response_item", timestamp: "2026-09-13T00:00:01Z", payload: {
      type: "message", role: "assistant", phase: "final_answer", id: "own-final", content: [{ type: "output_text", text: "Verified the inherited task" }],
    } };
    const normal = await fixture(jsonl([forkHeader, forkStart, user("context", "# AGENTS.md instructions for C:/work/a"), final]));
    expect((await readCodexWindow(normal.input)).messages.map(row => row.nativeMessageId)).toEqual(["own-final"]);
    const internal = await fixture(jsonl([forkHeader, forkStart,
      user("title-instruction", "You are a helpful assistant. You will be presented with a user prompt, and your job is to provide a short title for a task that will be created from that prompt."), final]));
    expect((await readCodexWindow(internal.input)).messages).toEqual([]);
    const standalone = await fixture(jsonl([header, start, final]));
    expect((await readCodexWindow(standalone.input)).messages).toEqual([]);
  });
  it("reads only a paginated fork's own source and resumes with the parent boundary bound to the cursor", async () => {
    const { path, input } = await fixture(jsonl([forkHeader, forkStart, user("own-1", "x".repeat(500)), user("own-2")]));
    const first = await readCodexWindow({ ...input, maxMessages: 1 });
    expect(first.messages.map(row => row.nativeMessageId)).toEqual(["own-1"]);
    expect(first.source.fork).toMatchObject({ parentSessionId: "parent-a", endByteOffset: 1200 });
    const second = await readCodexWindow({ ...input, cursor: first.cursor });
    expect(second.messages.map(row => row.nativeMessageId)).toEqual(["own-2"]);
    expect(second.caughtUp).toBe(true);
    await writeFile(path, jsonl([{ ...forkHeader, payload: { ...forkHeader.payload,
      history_base: { ...forkHeader.payload.history_base, end_byte_offset: 1201 } } }, forkStart, user("own-1", "x".repeat(500)), user("own-2")]));
    await expect(readCodexWindow({ ...input, cursor: first.cursor })).rejects.toThrow("reconciliation");
  });
  it.each([undefined, "2026-09-12T23:59:59Z"])("does not capture a fork record with unproven own-history time %s", async timestamp => {
    const prefix = jsonl([forkHeader, forkStart]);
    const { input } = await fixture(prefix + jsonl([{ ...user("unproven"), timestamp }]));
    const result = await readCodexWindow(input);
    expect(result).toMatchObject({ caughtUp: false, messages: [], issue: { reason: "fork_record_precedes_or_lacks_own_history_timestamp" } });
    expect(result.cursor.byteOffset).toBe(Buffer.byteLength(prefix));
  });
  it("resumes by canonical cursor with distinct identical messages and bounded output", async () => {
    const { input } = await fixture();
    const first = await readCodexWindow({ ...input, maxMessages: 1 });
    expect(first.messages.map(row => row.nativeMessageId)).toEqual(["u1"]);
    expect(first.caughtUp).toBe(false);
    const second = await readCodexWindow({ ...input, cursor: JSON.parse(JSON.stringify(first.cursor)), maxMessages: 1 });
    expect(second.messages.map(row => row.nativeMessageId)).toEqual(["u2"]);
    expect(second.caughtUp).toBe(true);
    expect(second.cursor.byteOffset).toBe(second.snapshotBytes);
    const retryBeforeCommit = await readCodexWindow({ ...input, maxMessages: 1 });
    expect(retryBeforeCommit.messages[0]!.key).toBe(first.messages[0]!.key);
    const done = await readCodexWindow({ ...input, cursor: second.cursor });
    expect(done.messages).toEqual([]); expect(done.caughtUp).toBe(true);
  });
  it("leaves a partial UTF-8 final line uncommitted and reads it after append", async () => {
    const prefix = jsonl([header, start]);
    const line = Buffer.from(JSON.stringify(user("u1", "가나다")) + "\n");
    const split = line.indexOf(Buffer.from("가")) + 1;
    const { path, input } = await fixture(prefix);
    await appendFile(path, line.subarray(0, split));
    const partial = await readCodexWindow(input);
    expect(partial).toMatchObject({ messages: [], incompleteTail: true, caughtUp: false, issue: null });
    expect(partial.cursor.byteOffset).toBe(Buffer.byteLength(prefix));
    await appendFile(path, line.subarray(split));
    const complete = await readCodexWindow({ ...input, cursor: partial.cursor });
    expect(complete.messages[0]!.text).toBe("가나다"); expect(complete.caughtUp).toBe(true);
  });
  it("does not report a display-only final as caught up before its primary message is stored in the source", async () => {
    const display = { type: "event_msg", payload: { type: "item_completed", turn_id: "turn-a", item: {
      type: "AgentMessage", id: "final-a", phase: "final_answer", content: [{ type: "Text", text: "Fixed" }],
    } } };
    const { path, input } = await fixture(jsonl([header, start, user("u1"), display]));
    const pending = await readCodexWindow(input);
    expect(pending).toMatchObject({ caughtUp: false, waitingForPrimary: true, issue: null });
    await appendFile(path, jsonl([{ type: "response_item", timestamp: "2026-09-13T00:00:02Z", payload: {
      type: "message", role: "assistant", id: "final-a", phase: "final_answer", content: [{ type: "output_text", text: "Fixed" }],
    } }, { type: "event_msg", payload: { type: "task_complete", turn_id: "turn-a", last_agent_message: "Fixed" } }]));
    const completed = await readCodexWindow({ ...input, cursor: pending.cursor });
    expect(completed).toMatchObject({ caughtUp: true, waitingForPrimary: false, issue: null });
    expect(completed.messages.map(row => row.nativeMessageId)).toEqual(["final-a"]);
  });
  it("stops at an unknown or malformed record without advancing past it", async () => {
    const prefix = jsonl([header, start, user("u1")]);
    const { input } = await fixture(prefix + '{"type":"new_native_format","payload":{}}\n' + jsonl([user("u2")]));
    const result = await readCodexWindow(input);
    expect(result.messages).toHaveLength(1);
    expect(result.issue).toMatchObject({ reason: "unsupported_record_type", byteOffset: Buffer.byteLength(prefix) });
    expect(result.cursor.byteOffset).toBe(Buffer.byteLength(prefix)); expect(result.caughtUp).toBe(false);
    expect((await readCodexWindow({ ...input, cursor: result.cursor })).messages).toEqual([]);
  });
  it("rejects truncation, file replacement and rewritten cursor boundaries", async () => {
    for (const mode of ["truncate", "replace", "rewrite"]) {
      const { path, input } = await fixture();
      const prior = await readCodexWindow({ ...input, maxMessages: 1 });
      if (mode === "truncate") await writeFile(path, jsonl([header]));
      if (mode === "replace") { await rename(path, path + ".old"); await writeFile(path, jsonl([header, start, user("u1"), user("u2")])); }
      if (mode === "rewrite") await writeFile(path, jsonl([header, start, user("u9"), user("u2")]));
      await expect(readCodexWindow({ ...input, cursor: prior.cursor })).rejects.toThrow("reconciliation is required");
    }
  });
  it("makes progress for a record larger than the byte budget without cutting the event", async () => {
    const { input } = await fixture(jsonl([header, start, user("u1", "a".repeat(200_000))]));
    let result = await readCodexWindow({ ...input, maxBytes: 1000 });
    if (!result.caughtUp) result = await readCodexWindow({ ...input, cursor: result.cursor, maxBytes: 1000 });
    expect(result.messages[0]!.text.length).toBe(200_000); expect(result.caughtUp).toBe(true);
  });
  it("preserves UTF-8 text and exact resume offsets across multiple read chunks", async () => {
    const text = "가나다🙂".repeat(20_000);
    const prefix = jsonl([header, start, user("large", text)]);
    const { input } = await fixture(prefix + jsonl([user("following", "다음 입력")]));
    const first = await readCodexWindow({ ...input, maxMessages: 1 });
    expect(first.messages.map(row => row.text)).toEqual([text]);
    expect(first.cursor.byteOffset).toBe(Buffer.byteLength(prefix));
    expect(first.cursor.ordinal).toBe(3);
    const resumed = await readCodexWindow({ ...input, cursor: JSON.parse(JSON.stringify(first.cursor)) });
    expect(resumed.messages.map(row => row.nativeMessageId)).toEqual(["following"]);
    expect(resumed.cursor.byteOffset).toBe(resumed.snapshotBytes);
    expect(resumed.caughtUp).toBe(true);
  });
  it("reads a 36 MiB compaction record without replaying its replacement history", async () => {
    const compacted = { type: "compacted", payload: { message: "", replacement_history: [
      user("inherited", "x".repeat(36 * 1024 * 1024)),
    ] } };
    const prefix = jsonl([header, start, compacted]);
    const { input } = await fixture(prefix + jsonl([user("following")]));
    const first = await readCodexWindow(input);
    expect(first.issue).toBeNull();
    expect(first.messages).toEqual([]);
    expect(first.cursor.byteOffset).toBe(Buffer.byteLength(prefix));
    expect(first.caughtUp).toBe(false);
    const resumed = await readCodexWindow({ ...input, cursor: first.cursor });
    expect(resumed.messages.map(row => row.nativeMessageId)).toEqual(["following"]);
    expect(resumed.caughtUp).toBe(true);
  });
  it("keeps a record exceeding 64 MiB uncommitted and does not skip its following message", async () => {
    const prefix = jsonl([header, start]);
    const { path, input } = await fixture(prefix);
    await appendFile(path, '{"type":"compacted","payload":{"message":"');
    const chunk = "x".repeat(1024 * 1024);
    for (let i = 0; i < 64; i++) await appendFile(path, chunk);
    await appendFile(path, '"}}\n' + jsonl([user("following")]));
    const result = await readCodexWindow(input);
    expect(result).toMatchObject({ messages: [], caughtUp: false,
      issue: { reason: "record_exceeds_supported_size", byteOffset: Buffer.byteLength(prefix), ordinal: 3 } });
    expect(result.cursor.byteOffset).toBe(Buffer.byteLength(prefix));
  });
});


describe("memory citation cursor continuity", () => {
  it("resumes a saved legacy display mirror through append/restart and keeps stable source identities", async () => {
    const mirror = { type: "event_msg", payload: { type: "item_completed", turn_id: "turn-a", item: {
      type: "AgentMessage", id: "msg_final", phase: "final_answer", content: [{ type: "Text", text: "Synthetic answer" }],
      memory_citation: { entries: [], rolloutIds: ["synthetic"] },
    } } };
    const { input, path } = await fixture(jsonl([header, start, user("u"), mirror]));
    const before = await readCodexWindow(input);
    expect(before.cursor.parser.finalMirrors).toHaveLength(1);
    const text = "Synthetic answer<oai-mem-citation><rollout_ids>synthetic</rollout_ids></oai-mem-citation>";
    const final = { type: "response_item", timestamp: "2026-09-13T00:00:02Z", payload: {
      type: "message", role: "assistant", id: "msg_final", phase: "final_answer", content: [{ type: "output_text", text }],
    } };
    await appendFile(path, jsonl([final, { type: "event_msg", payload: { type: "task_complete", turn_id: "turn-a", last_agent_message: "Synthetic answer" } }]));
    const cursor = JSON.parse(JSON.stringify(before.cursor));
    const resumed = await readCodexWindow({ ...input, cursor });
    expect(resumed.issue).toBeNull(); expect(resumed.caughtUp).toBe(true); expect(resumed.messages).toHaveLength(1);
    expect(resumed.messages[0].text).toBe(text);
    const retry = await readCodexWindow({ ...input, cursor }); expect(retry.messages).toEqual(resumed.messages);
    const after = await readCodexWindow({ ...input, cursor: JSON.parse(JSON.stringify(resumed.cursor)) });
    expect(after.messages).toEqual([]); expect(after.cursor).toEqual(resumed.cursor);
    const invalid = structuredClone(resumed.cursor); invalid.parser.finalMessages[0].displayDigest = "not-a-digest";
    await expect(readCodexWindow({ ...input, cursor: invalid })).rejects.toMatchObject({ diagnostic: { reason: "parser" } });
  });
});

describe("progress displays across a cursor checkpoint", () => {
  it("retains call proof through append/restart, without capturing it a second time", async () => {
    const call={type:"response_item",payload:{type:"function_call",name:"send_message_to_user_async",call_id:"call_progress",arguments:JSON.stringify({message:"Synthetic update"})}};
    const {input,path}=await fixture(jsonl([header,start,user("u","Synthetic question"),call]));
    const first=await readCodexWindow(input);
    expect(first.messages.map(m=>m.nativeMessageId)).toEqual(["u"]);
    const checkpoint=JSON.parse(JSON.stringify(first.cursor));
    expect(JSON.stringify(checkpoint.parser)).not.toContain("Synthetic update");
    const display=(id:string,text:string)=>({type:"event_msg",payload:{type:"item_completed",turn_id:"turn-a",item:{type:"AgentMessage",id,phase:"final_answer",content:[{type:"Text",text}]}}});
    const final={type:"response_item",timestamp:"2026-09-13T00:00:04Z",payload:{type:"message",id:"msg_real",role:"assistant",phase:"final_answer",content:[{type:"output_text",text:"Actual synthetic answer"}]}};
    await appendFile(path,jsonl([display("call_progress","Synthetic update"),final,display("msg_real","Actual synthetic answer"),
      {type:"event_msg",payload:{type:"task_complete",turn_id:"turn-a",last_agent_message:"Actual synthetic answer"}}]));
    const legacy=structuredClone(checkpoint);delete legacy.parser.progressToolCalls;
    expect((await readCodexWindow({...input,cursor:legacy})).issue?.reason).toBe("completion_has_unmatched_message_mirrors");
    const malformed=structuredClone(checkpoint);
    malformed.parser.progressToolCalls=[{id:"call_progress",digest:"not-a-digest"}];
    await expect(readCodexWindow({...input,cursor:malformed})).rejects.toMatchObject({diagnostic:{reason:"parser"}});
    const resumed=await readCodexWindow({...input,cursor:checkpoint});
    expect(resumed).toMatchObject({issue:null,caughtUp:true});
    expect(resumed.messages.map(m=>[m.nativeMessageId,m.text])).toEqual([["msg_real","Actual synthetic answer"]]);
    const replayed=await readCodexWindow({...input,cursor:checkpoint});
    expect(replayed.cursor).toEqual(resumed.cursor); expect(replayed.messages).toEqual(resumed.messages);
    expect((await readCodexWindow({...input,cursor:resumed.cursor})).messages).toEqual([]);
  });
});

describe("legacy assistant phase proved by the same turn completion", () => {
  const id = "msg_" + "a".repeat(32), other = "msg_" + "b".repeat(32), text = "합성 검사 결과 🟡";
  const shown = (s = text, i = id) => ({ type: "event_msg", payload: { type: "item_completed", turn_id: "turn-a",
    item: { type: "AgentMessage", id: i, content: [{ type: "Text", text: s }] } } });
  const written = (s = text, i = id) => ({ type: "response_item", timestamp: "2026-09-13T00:00:02Z",
    payload: { type: "message", role: "assistant", id: i, status: "completed", content: [{ type: "output_text", text: s, annotations: [], logprobs: [] }],
      internal_chat_message_metadata_passthrough: { turn_id: "turn-a", content_item_kinds: ["unknown"] } },
    metadata: { retained_source: { id: { role: "assistant", turn_id: "turn-a", message_id: i } } } });
  const end = (s = text, turn = "turn-a") => ({ type: "event_msg", payload: { type: "task_complete", turn_id: turn, last_agent_message: s } });
  const usage = { type: "token_usage_record", payload: {} }, count = { type: "event_msg", payload: { type: "token_count" } };
  const prefix = jsonl([header, start, user("u1")]), rows = [shown(), written(), usage, count, end()];
  it("emits the original canonical row once from a prior checkpoint and commits through its completed proof", async () => {
    const { path, input } = await fixture(prefix);
    const prior = await readCodexWindow(input);
    await appendFile(path, jsonl(rows));
    const result = await readCodexWindow({ ...input, cursor: JSON.parse(JSON.stringify(prior.cursor)), maxBytes: 1, maxMessages: 1 });
    expect(result.issue).toBeNull(); expect(result.caughtUp).toBe(true);
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]).toMatchObject({ nativeMessageId: id, turnId: "turn-a", kind: "assistant_final",
      text, ordinal: 5, byteOffset: Buffer.byteLength(prefix + jsonl([rows[0]])) });
    expect(result.excluded).toEqual({ final_item_mirror: 1, host_telemetry: 1, non_conversation_event: 1, completion_duplicate: 1 });
    expect((await readCodexWindow({ ...input, cursor: result.cursor })).messages).toEqual([]);
  });
  it("retains the original boundary across a partial last record, append and restart", async () => {
    const partial = Buffer.from(JSON.stringify(end()));
    const { path, input } = await fixture(prefix + jsonl(rows.slice(0, -1)));
    await appendFile(path, partial.subarray(0, -4));
    const first = await readCodexWindow(input);
    expect(first.messages.map(m => m.kind)).toEqual(["user"]);
    expect(first.cursor.byteOffset).toBe(Buffer.byteLength(prefix)); expect(first.incompleteTail).toBe(true);
    expect(first.issue?.reason).toBe("unclassified_assistant_item_phase");
    await appendFile(path, Buffer.concat([partial.subarray(-4), Buffer.from("\n")]));
    const second = await readCodexWindow({ ...input, cursor: first.cursor });
    expect(second.messages.map(m => m.nativeMessageId)).toEqual([id]); expect(second.caughtUp).toBe(true);
  });
  it("holds intermediate output even when a later answer is confirmed for the turn", async () => {
    const intermediate = "별도의 합성 진행 보고";
    const tool = { type: "response_item", payload: { type: "function_call", name: "fake", call_id: "call_fixture" } };
    const { input } = await fixture(prefix + jsonl([shown(intermediate, other), written(intermediate, other), tool, ...rows]));
    const result = await readCodexWindow(input);
    expect(result.cursor.byteOffset).toBe(Buffer.byteLength(prefix)); expect(result.messages.map(m => m.kind)).toEqual(["user"]);
  });
  it.each([
    ["missing canonical", [shown(), count, end()]], ["missing completion", [shown(), written(), count]],
    ["plain primary only", [written(), end()]], ["different id", [shown(), written(text, other), end()]],
    ["different raw text with identical redaction", [shown("fixture <private>a</private>"), written("fixture <private>b</private>"), end("fixture <private>a</private>")]],
    ["different raw completion with identical redaction", [shown("fixture <private>a</private>"), written("fixture <private>a</private>"), end("fixture <private>b</private>")]],
    ["retained role mismatch", [shown(), {...written(),metadata:{retained_source:{id:{...written().metadata.retained_source.id,role:"user"}}}},end()]],
    ["reversed telemetry", [shown(),written(),count,usage,end()]],
    ["duplicate telemetry", [shown(),written(),count,count,end()]],
    ["unsupported display part", [{...shown(),payload:{...shown().payload,item:{...shown().payload.item,content:[{type:"image",text}]}}},written(),end()]],
    ["different text", [shown(), written(text + " "), end()]], ["different final", [shown(), written(), end(text + "!")]],
    ["different completion turn", [shown(), written(), end(text, "turn-b")]],
    ["unknown row", [shown(), written(), { type: "event_msg", payload: { type: "new_future_kind" } }, end()]],
    ["abort before complete", [shown(), written(), {type: "event_msg", payload: {type: "turn_aborted", turn_id:"turn-a"}}, end()]],
    ["new turn", [shown(), written(), {type: "event_msg", payload: {type: "task_started", turn_id:"turn-b"}}, end()]],
    ["explicit null phase", [{...shown(), payload: {...shown().payload, item: {...shown().payload.item, phase:null}}},written(),end()]],
    ["unknown primary phase", [shown(),{...written(),payload:{...written().payload,phase:"future"}},end()]],
    ["routed message", [shown(),{...written(),payload:{...written().payload,recipient:"tools.fixture"}},end()]],
    ["internal kind mismatch", [shown(),{...written(),payload:{...written().payload,internal_chat_message_metadata_passthrough:{turn_id:"turn-a",content_item_kinds:["new_kind"]}}},end()]],
    ["different role", [shown(),{...written(),payload:{...written().payload,role:"user"}},end()]],
    ["retained message mismatch", [shown(), {...written(),metadata:written(text,other).metadata},end()]],
    ["wrong stable id shape", [shown(text, "item-1"),written(text, "item-1"),end()]],
    ["nonempty annotations", [shown(), {...written(), payload: {...written().payload, content: [{type:"output_text", text, annotations:[{type:"fixture"}]}]}}, end()]],
    ["nonempty logprobs", [shown(), {...written(), payload: {...written().payload, content: [{type:"output_text", text, logprobs:[{}]}]}}, end()]],
    ["extra content", [shown(),{...written(),payload:{...written().payload,content:[...written().payload.content,{type:"output_text",text:""}]}},end()]],
    ["ambiguous generation", [shown(),written(),shown(text,other),written(text,other),end()]],
  ] as Array<[string,unknown[]]>)("keeps the pre-display boundary for %s", async (_, records) => {
    const { input } = await fixture(prefix + jsonl(records)); const result = await readCodexWindow(input);
    expect(result.cursor.byteOffset).toBe(Buffer.byteLength(prefix));
    expect(result.messages.map(m => m.kind)).toEqual(["user"]); expect(result.issue).toBeTruthy();
    expect((await readCodexWindow({...input,cursor:result.cursor})).cursor).toEqual(result.cursor);
  });
  it("refuses a group after an abort at a serialized legacy cursor", async () => {
    const { path, input } = await fixture(prefix + jsonl([{type:"event_msg",payload:{type:"turn_aborted",turn_id:"turn-a"}}]));
    const prior=await readCodexWindow(input); await appendFile(path,jsonl(rows));
    const result=await readCodexWindow({...input,cursor:JSON.parse(JSON.stringify(prior.cursor))});
    expect(result.cursor).toEqual(prior.cursor); expect(result.messages).toEqual([]);
  });
  it("uses the same proof for a compressed official inventory and preserves the preceding role", async () => {
    const body = prefix + jsonl(rows);
    const { input, path } = await fixture("");
    await rename(path, path + ".fixture");
    const compressed = input.sourcePath + ".zst";
    await writeFile(join(input.sourceRoot, compressed), zstdCompressSync(Buffer.from(body)));
    const result = await readCodexInventory({ ...input, includeExcludedMessages: true });
    expect(result.last.caughtUp).toBe(true);
    expect(result.messages.map(m => m.kind)).toEqual(["user", "assistant_final"]);
    expect(result.messages.at(-1)?.nativeMessageId).toBe(id);
    expect(result.legacyMessages).toEqual([]);
  });
  it("caps a pending proof and returns no partial cursor or primary", async () => {
    const large = "x".repeat(600_000);
    const { input } = await fixture(prefix + jsonl([shown(large), written(large), end(large)]));
    const result = await readCodexWindow(input);
    expect(result.issue?.reason).toBe("unclassified_assistant_item_phase");
    expect(result.cursor.byteOffset).toBe(Buffer.byteLength(prefix));
    expect(result.messages.map(m => m.kind)).toEqual(["user"]);
  });
  describe("completed selection across one verified MCP round", () => {
    const earlier = "중간 합성 응답", toolId = "call_testProtocol123", tool = "synthetic";
    const internal = { turn_id: "turn-a" };
    const texts = ["synthetic 도구 🌱", "synthetic second", "PRIVATE_FIXTURE_TOOL_OUTPUT"];
    const call = { type: "response_item", payload: { type: "function_call", name: tool, namespace: "mcp__fixture",
      status: "completed", arguments: '{"a":[1],"b":2}', id: "fc_" + "f".repeat(32), call_id: toolId,
      internal_chat_message_metadata_passthrough: internal } };
    const display = { type: "event_msg", payload: { type: "item_completed", turn_id: "turn-a", thread_id: "session-a",
      started_at_ms: 12340, completed_at_ms: 12341, item: { type: "McpToolCall", id: toolId, tool, server: "fixture",
        arguments: { a: [1], b: 2 }, duration: { secs: 0, nanos: 1000000 }, status: "completed",
        result: { _meta: { fixture: "synthetic" }, content: texts.map(text => ({ type: "text", text })), isError: false } } } };
    const output = { type: "response_item", payload: { type: "function_call_output", call_id: toolId, id: "output_fixture",
      internal_chat_message_metadata_passthrough: { ...internal, create_time: 12.341 },
      output: ["Wall time: 0.0020 seconds\nOutput:", ...texts].map(text => ({ type: "input_text", text })) } };
    const bridge = [call, usage, display, output, count];
    const first = [shown(earlier,other), written(earlier,other)];
    const all = [...first,...bridge,...rows];
    it("selects the final once and retains the earlier canonical source reference in both inventory modes", async () => {
      const { input, path } = await fixture(prefix + jsonl([...first,...bridge,...rows.slice(0,-1)]));
      const paused = await readCodexWindow(input);
      expect(paused.issue?.reason).toBe("unclassified_assistant_item_phase"); expect(paused.cursor.byteOffset).toBe(Buffer.byteLength(prefix));
      await appendFile(path, jsonl([end()]));
      const proof = await readCodexWindow({ ...input, cursor: JSON.parse(JSON.stringify(paused.cursor)), maxMessages: 1, maxBytes: 1 });
      expect(proof.caughtUp).toBe(true); expect(proof.messages.map(m => m.text)).toEqual([text]);
      const message = proof.messages[0]!;
      expect(message).toMatchObject({ nativeMessageId: id, ordinal: 12, phaseSelection: {
        unselected: { nativeMessageId: other, ordinal: 5, byteOffset: Buffer.byteLength(prefix+jsonl([first[0]])), displayOrdinal: 4,
          displayByteOffset: Buffer.byteLength(prefix) }, completionOrdinal: 15, completionByteOffset: Buffer.byteLength(prefix+jsonl(all.slice(0,-1))) } });
      expect(JSON.stringify(message.phaseSelection)).not.toContain(earlier);
      expect(JSON.stringify(message.phaseSelection)).not.toContain("PRIVATE_FIXTURE_TOOL_OUTPUT");
      expect(message.phaseSelection!.unselected.textDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(proof.excluded).toMatchObject({ unselected_assistant_display: 1, unselected_assistant_primary: 1, non_conversation_response: 2,
        non_conversation_item: 1, host_telemetry: 2, non_conversation_event: 2, final_item_mirror: 1, completion_duplicate: 1 });
      expect((await readCodexWindow({...input,cursor:proof.cursor})).messages).toEqual([]);
      for (const includeExcludedMessages of [false,true]) {
        const result=await readCodexInventory({...input,includeExcludedMessages});
        expect(result.last.caughtUp).toBe(true); expect(result.messages.map(row=>row.kind)).toEqual(["user","assistant_final"]);
        expect(result.legacyMessages).toEqual([]); expect(result.messages.at(-1)?.phaseSelection).toEqual(message.phaseSelection);
      }
    });
    it.each([false,true])("preserves native bytes, captures one selected answer and audits its source (append=%s)", async late => {
      const {input,path} = await fixture(prefix + (late ? "" : jsonl(all)));
      const {mockKV} = await import("./helpers/mocks.js");
      const {KV} = await import("../src/state/schema.js");
      const {initializeCodexSourceCapture,captureCodexSourceWindow} = await import("../src/functions/codex-source-capture.js");
      const {queryAudit} = await import("../src/functions/audit.js");
      const kv = mockKV();
      const scope = {sessionId:input.sessionId,project:"a"}, managed={sourceRoot:input.sourceRoot,agentId:"codex-global"};
      await kv.set(KV.sessions,scope.sessionId,{id:scope.sessionId,project:scope.project,cwd:"C:/work/a",agentId:managed.agentId,
        startedAt:header.payload.timestamp,observationCount:0,status:"active"});
      seedCodexThreadIndex(input.sourceRoot, { id:scope.sessionId, cwd:"C:/work/a", startedAt:header.payload.timestamp }, input.sourcePath);
      const init = {...scope,sourcePath:input.sourcePath};
      const preview=await initializeCodexSourceCapture(kv as never,{...init,dryRun:true},managed);
      if (!late) expect(preview).toMatchObject({phaseSelections:[{selectedNativeId:id,unselected:{nativeMessageId:other}}]});
      await initializeCodexSourceCapture(kv as never,{...init,dryRun:false,expectedVersion:preview.expectedVersion,reason:"synthetic fixture"},managed);
      if (late) {
        await captureCodexSourceWindow(kv as never,scope,managed);
        await appendFile(path,jsonl(all));
      }
      const result=await captureCodexSourceWindow(kv as never,scope,managed);
      expect(result.status).toBe("caught_up");
      const observations=await kv.list<{narrative:string;codexSource:{nativeMessageId:string}}>(KV.observations(scope.sessionId));
      expect(observations.map(m=>m.narrative).sort()).toEqual(["진행",text].sort());
      expect(observations.map(m=>m.codexSource.nativeMessageId)).not.toContain(other);
      const audit=JSON.stringify((await queryAudit(kv as never)).entries);
      expect(audit).toContain('"selectedNativeId":"' + id + '"');
      expect(audit).toContain('"nativeMessageId":"' + other + '"');
      expect(audit).not.toContain(earlier); expect(audit).not.toContain("PRIVATE_FIXTURE_TOOL_OUTPUT");
      expect((await captureCodexSourceWindow(kv as never,scope,managed)).inserted).toBe(0);
      expect(await (await import("node:fs/promises")).readFile(path,"utf8")).toBe(prefix + jsonl(all));
    });
    it("holds an old same-turn preview that both responses could produce", async () => {
      const prefixText="synthetic shared prefix ".repeat(25);
      const old=prefixText+" A", last=prefixText+" B";
      const {input}=await fixture(prefix+jsonl([shown(old,other),written(old,other),...bridge,shown(last),written(last),end(last)]));
      const selected=(await readCodexInventory(input)).messages.at(-1)!;
      const {matchCodexMessages}=await import("../src/replay/codex-match.js");
      const timestamp=selected.timestamp;
      const row={id:"old-preview",sessionId:input.sessionId,project:"a",agentId:"codex-global",type:"other" as const,
        title:"assistant_response",subtitle:JSON.stringify({turn_id:"turn-a"}),confidence:0.3,
        origin:{channel:"agent" as const,detail:"assistant_response",capturedAt:timestamp},timestamp,
        narrative:(JSON.stringify({turn_id:"turn-a"})+" | "+old).slice(0,399)+"…",files:[],facts:[],concepts:[],importance:5};
      const decision=matchCodexMessages([selected],[row],{sessionId:input.sessionId,project:"a",agentId:"codex-global",completeNativeInventory:true});
      expect(decision[0]).toMatchObject({action:"blocked",observationId:row.id,reason:"existing_capture_of_unselected_assistant_source"});
    });
    it.each([true,false])("blocks conflicting old evidence of the earlier assistant without mutation (native=%s)", async native => {
      const {input}=await fixture(prefix+jsonl(all));
      const inv=await readCodexInventory(input), selected=inv.messages.at(-1)!;
      const earlierRef=selected.phaseSelection!.unselected;
      const {matchCodexMessages}=await import("../src/replay/codex-match.js");
      const row={id:native ? "obs_codex_"+earlierRef.key : "old-assistant",sessionId:input.sessionId,project:"a",agentId:"codex-global",
        title:"assistant_response",type:"other" as const,subtitle:JSON.stringify({turn_id:"turn-a"}),narrative:earlier,
        timestamp:earlierRef.timestamp,files:[],facts:[],concepts:[],importance:5,confidence:0.3,
        ...(native?{codexSource:{version:1 as const,key:earlierRef.key,kind:"assistant_final" as const,nativeMessageId:other,
          timestamp:earlierRef.timestamp,byteOffset:earlierRef.byteOffset,ordinal:earlierRef.ordinal,textDigest:earlierRef.textDigest}}:{})};
      const before=structuredClone(row);
      const decisions=matchCodexMessages([selected],[row],{sessionId:input.sessionId,project:"a",agentId:"codex-global",completeNativeInventory:true});
      expect(decisions).toContainEqual(expect.objectContaining({action:"blocked",reason:native ? "existing_capture_of_unselected_assistant_source" : "legacy_or_canonical_content_mismatch",observationId:row.id}));
      expect(row).toEqual(before);
    });
    const changedCall = (fields: Record<string, unknown>) => ({ ...call, payload: { ...call.payload, ...fields } });
    const changedDisplay = (fields: Record<string, unknown>) => ({ ...display, payload: { ...display.payload, ...fields } });
    const changedItem = (fields: Record<string, unknown>) => changedDisplay({ item: { ...display.payload.item, ...fields } });
    const changedOutput = (fields: Record<string, unknown>) => ({ ...output, payload: { ...output.payload, ...fields } });
    const retained = { retained_source: { id: { role: "assistant", turn_id: "other-turn", message_id: id } } };
    it.each([
      ["unbound call id", changedCall({ id: " " }), display, output],
      ["empty namespace", changedCall({ namespace: " " }), display, output],
      ["extra call internal fields", changedCall({ internal_chat_message_metadata_passthrough: { ...internal, text: "fixture" } }), display, output],
      ["invalid call arguments", changedCall({ arguments: "{" }), display, output],
      ["call argument mismatch", changedCall({ arguments: '{"a":[1],"b":1}' }), display, output],
      ["foreign call reference", { ...call, metadata: retained }, display, output],
      ["foreign display reference", call, { ...display, metadata: retained }, output],
      ["foreign output reference", call, display, { ...output, metadata: retained }],
      ["duplicate argument key", changedCall({ arguments: '{"a":[1],"a":[1],"b":2}' }), display, output],
      ["unrecognized array prefix", call, display, changedOutput({ output: [{type:"input_text",text:"preface"},...output.payload.output] })],
      ["wrong thread", call, changedDisplay({ thread_id: "session-b" }), output],
      ["extra display field", call, changedDisplay({ recipient: "other" }), output],
      ["empty server", call, changedItem({ server: "  " }), output],
      ["unsupported duration", call, changedItem({ duration: 1 }), output],
      ["failed tool", call, changedItem({ result: { ...display.payload.item.result, isError: true } }), output],
      ["unknown metadata", call, changedItem({ result: { ...display.payload.item.result, _meta: { nested: { text: "fixture" } } } }), output],
      ["unsupported result content", call, changedItem({ result: { ...display.payload.item.result, content: [{type:"image",data:"fixture"}] } }), output],
      ["reused call row identity", call, display, changedOutput({ id: call.payload.id })],
      ["empty output identity", call, display, changedOutput({ id: "" })],
      ["wrong output create time", call, display, changedOutput({ internal_chat_message_metadata_passthrough: { ...internal, create_time: "now" } })],
      ["unknown internal output metadata", call, display, changedOutput({ internal_chat_message_metadata_passthrough: { ...output.payload.internal_chat_message_metadata_passthrough, extra: 1 } })],
      ["opaque output", call, display, changedOutput({ output: "PRIVATE_FIXTURE_TOOL_OUTPUT" })],
      ["unsupported output type", call, display, changedOutput({ output: [...output.payload.output.slice(0,-1), { type:"image",text:texts[2] }] })],
      ["hidden output field", call, display, changedOutput({ output: output.payload.output.map(part => ({ ...part, extra: true })) })],
      ["changed result text", call, display, changedOutput({ output: [...output.payload.output.slice(0,-1), { type:"input_text",text:"different" }] })],
      ["reordered output tail", call, display, changedOutput({ output: [output.payload.output[0], ...output.payload.output.slice(1).reverse()] })],
      ["unknown leading text", call, display, changedOutput({ output: [{type:"input_text",text:"not the renderer"}, ...output.payload.output.slice(1)] })],
      ["trailing header newline", call, display, changedOutput({ output: [{type:"input_text",text:output.payload.output[0]!.text+"\n"}, ...output.payload.output.slice(1)] })],
    ] as Array<[string,unknown,unknown,unknown]>)("preserves the cursor on %s", async (_,c,d,o) => {
      const {input} = await fixture(prefix+jsonl([...first,c,usage,d,o,count,...rows]));
      const result = await readCodexWindow(input);
      expect(result.messages.map(m=>m.kind)).toEqual(["user"]); expect(result.cursor.byteOffset).toBe(Buffer.byteLength(prefix));
      expect(result.issue?.reason).toBe("unclassified_assistant_item_phase");
    });
    it("resumes from a byte split in an MCP result and emits only the selected answer", async () => {
      const bytes = Buffer.from(jsonl(all));
      const split = bytes.indexOf(Buffer.from("🌱")) + 2;
      const {input,path} = await fixture(prefix);
      await appendFile(path,bytes.subarray(0,split));
      const held = await readCodexWindow(input);
      expect(held.cursor.byteOffset).toBe(Buffer.byteLength(prefix)); expect(held.messages.map(m=>m.kind)).toEqual(["user"]);
      await appendFile(path,bytes.subarray(split));
      const result = await readCodexWindow({...input,cursor:JSON.parse(JSON.stringify(held.cursor))});
      expect(result.caughtUp).toBe(true); expect(result.messages.map(m=>m.nativeMessageId)).toEqual([id]);
      expect((await readCodexWindow({...input,cursor:result.cursor})).messages).toEqual([]);
    });
    it("holds two different responses with the same privacy-normalized body", async () => {
      const a="visible <private>synthetic A</private>", b="visible <private>synthetic B</private>";
      const {input}=await fixture(prefix+jsonl([shown(a,other),written(a,other),...bridge,shown(b,id),written(b,id),end(b)]));
      const result=await readCodexWindow(input);
      expect(result.cursor.byteOffset).toBe(Buffer.byteLength(prefix)); expect(result.messages.map(m=>m.kind)).toEqual(["user"]);
    });
    it.each([
      ["different call output", [call,usage,display,{...output,payload:{...output.payload,call_id:"call_other"}},count]],
      ["future conversation field", [call,usage,display,{...output,payload:{...output.payload,content:[{type:"input_text",text:"new user data"}]}},count]],
      ["different MCP display", [call,usage,{...display,payload:{...display.payload,item:{...display.payload.item,id:"call_other"}}},output,count]],
      ["different tool", [call,usage,{...display,payload:{...display.payload,item:{...display.payload.item, tool:"different"}}},output,count]],
      ["another display turn", [call,usage,{...display,payload:{...display.payload,turn_id:"turn-b"}},output,count]],
      ["another output turn", [call,usage,display,{...output,payload:{...output.payload,internal_chat_message_metadata_passthrough:{turn_id:"turn-b"}}},count]],
      ["incomplete tool", [call,usage,{...display,payload:{...display.payload,item:{...display.payload.item,status:"failed"}}},output,count]],
      ["unknown event", [call,usage,display,{type:"event_msg",payload:{type:"new_future_event"}},output,count]],
      ["user interaction", [call,usage,display,output,count,user("u2")]],
      ["missing output", [call,usage,display,count]],
      ["repeated output", [call,usage,display,output,output,count]],
      ["abort", [call,usage,display,output,count,{type:"event_msg",payload:{type:"turn_aborted",turn_id:"turn-a"}}]],
    ] as Array<[string,unknown[]]>)("holds a bridge with %s",async(_,bad)=>{
      const {input}=await fixture(prefix+jsonl([...first,...bad,...rows]));const result=await readCodexWindow(input);
      expect(result.messages.map(m=>m.kind)).toEqual(["user"]);expect(result.cursor.byteOffset).toBe(Buffer.byteLength(prefix));
      expect(result.issue?.reason).toBe("unclassified_assistant_item_phase");
    });
    it.each([
      ["foreign selected display thread", [{...shown(),payload:{...shown().payload,thread_id:"other-session"}},written(),end()]],
      ["nonlast completion",[shown(),written(),end(earlier)]],
      ["same raw body", [shown(earlier,id),written(earlier,id),end(earlier)]],
      ["reused native id", [shown(text,other),written(text,other),end()]],
      ["missing later primary",[shown(),end()]],
      ["second tool round",[shown(),written(),...bridge,shown("third",id),written("third",id),end("third")]],
    ] as Array<[string,unknown[]]>)("holds %s",async(_,next)=>{
      const {input}=await fixture(prefix+jsonl([...first,...bridge,...next]));const result=await readCodexWindow(input);
      expect(result.messages.map(m=>m.kind)).toEqual(["user"]);expect(result.cursor.byteOffset).toBe(Buffer.byteLength(prefix));
    });
  });
  it("charges the authenticated handle for reverse reads and rejects conflicting internal turn identity",async() => {
    const {hasOpenUserTurn}=await import("../src/replay/codex-phaseless-final.js");
    const {input}=await fixture(prefix);
    const bytes=Buffer.byteLength(prefix);
    const budget=new CodexReadBudget({maxPhysicalBytes:bytes*2-1});
    let entered=false;
    await expect(withReadOnlyCodexSource(input.sourceRoot,input.sourcePath,input.sessionId,async(_,file)=>{
      entered=true;
      expect(budget.usage().physicalBytes).toBe(bytes);
      await hasOpenUserTurn(file,bytes,"turn-a");
    },budget)).rejects.toMatchObject({name:"CodexReadBudgetError",reason:"physical_bytes"});
    expect(entered).toBe(true);
    for (const conflict of [
      { ...user("u1"),payload:{...user("u1").payload,internal_chat_message_metadata_passthrough:{turn_id:"turn-b"}} },
      { ...user("u1"),metadata:{retained_source:{id:{turn_id:"turn-b"}}} },
    ]) {
      const data=jsonl([header,start,conflict]);
      const {input:other}=await fixture(data);
      const open=await withReadOnlyCodexSource(other.sourceRoot,other.sourcePath,other.sessionId,
        (_,file)=>hasOpenUserTurn(file,Buffer.byteLength(data),"turn-a"));
      expect(open).toBe(false);
    }
  });
  it("rejects a turn that has no eligible user",async()=>{
    const {input}=await fixture(jsonl([header,start,...rows]));const result=await readCodexWindow(input);
    expect(result.messages).toEqual([]);expect(result.issue?.ordinal).toBe(3);
  });
});
