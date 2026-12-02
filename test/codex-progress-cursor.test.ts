import { afterEach, expect, it } from "vitest";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCodexWindow, type CodexSourceCursor } from "../src/replay/codex-window.js";
import { proveLegacyProgressDisplay } from "../src/replay/codex-progress-cursor.js";
import { stripPrivateData } from "../src/functions/privacy.js";
import { CodexReadBudget } from "../src/replay/codex-read-budget.js";
import type { CodexSourceFile } from "../src/functions/codex-source-segments.js";

const hash = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");
const rows = (list: unknown[]) => list.map(r => JSON.stringify(r) + "\n").join("");
const turn = "turn-synthetic", id = "call_example", text = "Checking the sample.";
const stamp = "2026-09-13T00:00:00.000Z";
const event = (type: string, fields = {}) => ({ type: "event_msg", payload: { type, turn_id: turn, ...fields } });
const start = event("task_started");
const finish = event("task_complete");
const call = (message = text, extra = {}) => ({ type: "response_item", payload: {
  type: "function_call", name: "send_message_to_user_async", call_id: id, arguments: JSON.stringify({ message }), ...extra } });
const display = (message = text, extra = {}) => event("item_completed", { item: {
  type: "AgentMessage", phase: "final_answer", id, content: [{ type: "text", text: message }], ...extra } });
const message = (role: string, messageId: string, value: string) => ({ type: "response_item", timestamp: stamp,
  payload: { type: "message", phase: role === "assistant" ? "final_answer" : undefined, role, id: messageId,
    content: [{ type: role === "user" ? "input_text" : "output_text", text: value }] } });
const header = { type: "session_meta", payload: { id: "session-proof", cwd: "C:/sample", source: "vscode", timestamp: stamp } };
const before = [header, start, message("user", "u-before", "Original sample question.")];
const later = [event("task_started", { turn_id: "next" }), message("user", "u-after", "Following sample question.")];
const owned: string[] = [];
afterEach(async () => { for (const path of owned.splice(0)) await rm(path, { recursive: true, force: true }); });

async function fixture(history: unknown[], completion = finish, mirrorDigest = hash(text), primary: unknown[] = []) {
  const sourceRoot = await mkdtemp(join(tmpdir(), "am-legacy-progress-")); owned.push(sourceRoot);
  const sourcePath = "sessions/rollout-session-proof.jsonl";
  await mkdir(join(sourceRoot, "sessions"));
  const path = join(sourceRoot, sourcePath);
  const input = { sessionId: "session-proof", sourcePath, sourceRoot };
  const base = rows([...before, ...primary]);
  await writeFile(path, base);
  const initial = await readCodexWindow(input);
  expect(initial.issue).toBeNull();
  const prefix = base + rows(history);
  const bytes = Buffer.from(prefix);
  const cursor: CodexSourceCursor = {
    ...initial.cursor, ordinal: before.length + primary.length + history.length, byteOffset: bytes.length,
    anchor: hash(bytes.subarray(Math.max(0, bytes.length - 256))),
    parser: { ...initial.cursor.parser, finalMirrors: [{ id, digest: mirrorDigest }] },
  };
  await appendFile(path, rows([...history, completion, ...later]));
  return { cursor, input, initial };
}

it("resumes the persisted boundary beyond 16 MiB, preserves the real final, and reads the next primary once", async () => {
  const final = "Answer from the original turn.";
  const padding = event("token_count", { filler: "x".repeat(17 * 1024 * 1024) });
  const { input, cursor } = await fixture([call(), padding, display()], event("task_complete", { last_agent_message: final }),
    hash(text), [message("assistant", "msg_final", final)]);
  const budget = new CodexReadBudget({ maxPhysicalBytes: 18 * 1024 * 1024 });
  const next = await readCodexWindow({ ...input, cursor, readBudget: budget });
  expect(next.issue).toBeNull();
  expect(next.caughtUp).toBe(true);
  expect(next.excluded.completion_duplicate).toBe(1);
  expect(next.messages.map(m => [m.nativeMessageId, m.ordinal])).toEqual([["u-after", cursor.ordinal + 3]]);
  expect(next.cursor.byteOffset).toBe(next.snapshotBytes);
  expect(budget.usage().physicalBytes).toBeLessThan(18 * 1024 * 1024);
  expect(cursor.parser.finalMirrors).toEqual([{ id, digest: hash(text) }]);
  const afterRestart = await readCodexWindow({ ...input, cursor: JSON.parse(JSON.stringify(next.cursor)) });
  expect(afterRestart.messages).toEqual([]);
  expect(afterRestart.cursor).toEqual(next.cursor);
});

const invalidHistories: Array<[string, unknown[]]> = [
  ["wrong declaration", [call(text, { name: "another_tool" }), display()]],
  ["namespace", [call(text, { namespace: "unrelated" }), display()]],
  ["other call ID", [call(text, { call_id: "call_other" }), display()]],
  ["text mismatch", [call("Other."), display()]],
  ["different final ID", [call(), display(text, { id: "call_other" })]],
  ["repeated start hides an earlier declaration", [call(), start, call(), display()]],
  ["ignored item from another turn before repeated start", [
    call("Earlier."), event("item_completed", { turn_id: "other", item: { type: "Reasoning" } }), start, call(), display(),
  ]],
  ["abort marker from another turn before repeated start", [
    call("Earlier."), event("turn_aborted", { turn_id: "other" }), start, call(), display(),
  ]],
  ["duplicate declaration", [call(), call(), display()]],
  ["duplicate display", [call(), display(), display()]],
  ["reversed order", [display(), call()]],
  ["prior turn", [call(), event("task_complete"), event("task_started"), display()]],
  ["different turn", [call(), event("task_started", { turn_id: "unrelated" }), display()]],
  ["non-final item", [call(), display(text, { phase: "commentary" })]],
  ["real primary with same ID", [call(), message("assistant", id, text), display()]],
];
it.each(invalidHistories)("leaves the stored boundary intact for %s", async (_reason, history) => {
  const { input, cursor } = await fixture(history);
  const result = await readCodexWindow({ ...input, cursor });
  expect(result.issue).toMatchObject({ reason: "completion_has_unmatched_message_mirrors", byteOffset: cursor.byteOffset });
  expect(result.cursor).toEqual(cursor);
  expect(result.messages).toEqual([]);
});

it("proves a legacy progress display at a different task_started boundary without losing either primary", async () => {
  const final = "Real prior final remains original evidence.";
  const padding = event("token_count", { filler: "x".repeat(17 * 1024 * 1024) });
  const nextStart = event("task_started", { turn_id: "next" });
  const { input, cursor, initial } = await fixture([call(), padding, display()], nextStart,
    hash(text), [message("assistant", "msg_real_final", final)]);
  expect(initial.messages.map(row => row.nativeMessageId)).toEqual(["u-before", "msg_real_final"]);
  const originalCursor = structuredClone(cursor);
  const budget = new CodexReadBudget({ maxPhysicalBytes: 18 * 1024 * 1024 });
  const result = await readCodexWindow({ ...input, cursor, readBudget: budget });
  expect(result.issue).toBeNull();
  expect(result.caughtUp).toBe(true);
  expect(result.messages.map(row => [row.nativeMessageId, row.ordinal])).toEqual([["u-after", cursor.ordinal + 3]]);
  expect(result.cursor.byteOffset).toBe(result.snapshotBytes);
  expect(cursor).toEqual(originalCursor);
  expect(budget.usage().physicalBytes).toBeLessThan(18 * 1024 * 1024);
  const restarted = await readCodexWindow({ ...input, cursor: JSON.parse(JSON.stringify(result.cursor)) });
  expect(restarted.messages).toEqual([]);
  expect(restarted.cursor).toEqual(result.cursor);
});

it.each(invalidHistories)("does not bypass next-turn proof for %s", async (_reason, history) => {
  const { input, cursor } = await fixture(history, event("task_started", { turn_id: "next" }));
  const result = await readCodexWindow({ ...input, cursor });
  expect(result.issue).toMatchObject({ reason: "previous_turn_has_unmatched_message_mirrors", byteOffset: cursor.byteOffset });
  expect(result.cursor).toEqual(cursor);
  expect(result.messages).toEqual([]);
});

it.each([1, 2] as const)("does not reinterpret v%s next-turn checkpoints during hold review", async version => {
  const { input, cursor } = await fixture([call(), display()], event("task_started", { turn_id: "next" }));
  const previous = { ...cursor, version };
  const result = await readCodexWindow({ ...input, cursor: previous, discoverSourceHolds: true });
  expect(result.issue?.reason).toBe("previous_turn_has_unmatched_message_mirrors");
  expect(result.cursor).toEqual({ ...previous, version: 2 });
  expect(result.messages).toEqual([]);
});

it.each([
  ["typed progress checkpoint", (cursor: CodexSourceCursor) => { cursor.parser.progressToolCalls = []; }],
  ["unmatched user", (cursor: CodexSourceCursor) => { cursor.parser.userMirrors.push({ id: "other-user", digest: hash("Missing primary.") }); }],
  ["second final", (cursor: CodexSourceCursor) => { cursor.parser.finalMirrors.push({ id: "other-final", digest: hash("Other final.") }); }],
] as const)("preserves unresolved next-turn state for %s", async (_label, mutate) => {
  const { input, cursor } = await fixture([call(), display()], event("task_started", { turn_id: "next" }));
  mutate(cursor);
  const result = await readCodexWindow({ ...input, cursor });
  expect(result.issue?.reason).toBe("previous_turn_has_unmatched_message_mirrors");
  expect(result.cursor).toEqual(cursor);
  expect(result.messages).toEqual([]);
});

it("does not widen interrupted-turn or same-turn proof", async () => {
  const { input, cursor } = await fixture([call(), display(), event("turn_aborted")], event("task_started", { turn_id: "next" }));
  const result = await readCodexWindow({ ...input, cursor });
  expect(result.issue?.reason).toBe("previous_turn_has_unmatched_message_mirrors");
  expect(result.cursor).toEqual(cursor);
  expect(result.messages).toEqual([]);
  const file: CodexSourceFile = {
    stat: async () => ({ size: 1, mtimeMs: 1, dev: 1, ino: 1 }),
    read: async () => { throw Error("No read outside a proven boundary"); },
  };
  for (const boundary of [event("turn_aborted"), start, event("task_started", { turn_id: "" }),
    event("task_started", { turn_id: " next " }), event("task_started", { turn_id: "x".repeat(513) })]) {
    expect(await proveLegacyProgressDisplay(file, cursor.byteOffset, cursor.ordinal, cursor.parser, boundary, 64 * 1024 * 1024, "session-proof")).toBeUndefined();
  }
});

it.each([1, 2] as const)("preserves v%s checkpoints in hold review", async version => {
  const { input, cursor } = await fixture([call(), display()]);
  const previous = { ...cursor, version };
  const result = await readCodexWindow({ ...input, cursor: previous, discoverSourceHolds: true });
  expect(result.issue?.reason).toBe("completion_has_unmatched_message_mirrors");
  expect(result.cursor.ordinal).toBe(previous.ordinal);
  expect(result.cursor.byteOffset).toBe(previous.byteOffset);
  expect(result.cursor.parser).toEqual(previous.parser);
});

it("preserves a second unresolved final and still validates last_agent_message", async () => {
  const { input, cursor } = await fixture([call(), display()], event("task_complete", { last_agent_message: "Missing real answer." }));
  const invalidFinal = await readCodexWindow({ ...input, cursor });
  expect(invalidFinal.issue?.reason).toBe("completion_without_matching_final_message");
  expect(invalidFinal.cursor).toEqual(cursor);
  cursor.parser.finalMirrors.push({ id: "actual-final", digest: hash("Another final.") });
  const unresolved = await readCodexWindow({ ...input, cursor });
  expect(unresolved.issue?.reason).toBe("completion_has_unmatched_message_mirrors");
  expect(unresolved.cursor).toEqual(cursor);
});

it("refuses redacted text even when the two stored display digests would be equal", async () => {
  const raw = "<private>synthetic fixture</private>";
  const { input, cursor } = await fixture([call(raw), display(raw)], finish, hash(stripPrivateData(raw)));
  expect(stripPrivateData(raw)).not.toBe(raw);
  const result = await readCodexWindow({ ...input, cursor });
  expect(result.issue?.reason).toBe("completion_has_unmatched_message_mirrors");
  expect(result.cursor).toEqual(cursor);
});

it("honours the supplied lookback on a sparse 4-GiB logical file and rejects unaligned and partial proof", async () => {
  const { cursor } = await fixture([call(), display()]);
  const prefix = Buffer.from("\n" + rows([event("task_complete", { turn_id: "previous" }), start, call(), display()]));
  const offset = 4 * 1024 ** 3;
  const positions: number[] = [];
  const file: CodexSourceFile = {
    stat: async () => ({ size: offset + 1000, mtimeMs: 1, dev: 1, ino: 1 }),
    read: async (buffer, dest, length, pos) => {
      positions.push(pos);
      if (pos < offset - prefix.length || pos + length > offset) throw Error("unexpected read outside fixture");
      prefix.copy(buffer, dest, pos - offset + prefix.length, pos - offset + prefix.length + length);
      return { buffer, bytesRead: length };
    },
  };
  expect((await proveLegacyProgressDisplay(file, offset, 4000, cursor.parser, finish, prefix.length, "session-proof"))?.finalMirrors).toEqual([]);
  expect(await proveLegacyProgressDisplay(file, offset, 4000, cursor.parser, finish, prefix.length - 1, "session-proof")).toBeUndefined();
  expect(await proveLegacyProgressDisplay(file, offset - 1, 4000, cursor.parser, finish, prefix.length - 1, "session-proof")).toBeUndefined();
  expect(await proveLegacyProgressDisplay(file, offset, 2, cursor.parser, finish, prefix.length, "session-proof")).toBeUndefined();
  expect(Math.min(...positions)).toBe(offset - prefix.length);
  const budget = new CodexReadBudget({ maxPhysicalBytes: prefix.length - 1 });
  await expect(proveLegacyProgressDisplay(budget.physical(file), offset, 4000, cursor.parser, finish, prefix.length, "session-proof"))
    .rejects.toMatchObject({ name: "CodexReadBudgetError", reason: "physical_bytes" });
});
