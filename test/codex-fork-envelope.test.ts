import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readCodexWindow } from "../src/replay/codex-window.js";
import { initialCodexParseState, parseCodexRecord } from "../src/replay/codex-record.js";

const { head, tail } = vi.hoisted(() => ({ head: "H".repeat(1561), tail: "T".repeat(191) }));
// Keep the production matcher and change only its two expected digests in this synthetic suite.
vi.mock("../src/replay/codex-fork-envelope.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/replay/codex-fork-envelope.js")>();
  const { createHash } = await import("node:crypto");
  const fingerprint = (s: string) => createHash("sha256").update(s).digest("hex");
  return { ...actual, matchesCodexDesktopForkEnvelope: (row: Record<string, unknown>, payload: Record<string, unknown>, fork: { parentId: string; wireOrdinal: number }) =>
    actual.matchesCodexDesktopForkEnvelope(row, payload, fork, { head: fingerprint(head), tail: fingerprint(tail) }) };
});

const id = "018fa111-1111-7111-8111-111111111111";
const parent = "018fa222-2222-7222-8222-222222222222";
const other = "018fa333-3333-7333-8333-333333333333";
const timestamp = "2026-10-02T02:00:00.000Z";
const second = "2026-10-02T02:00:01.000Z";
const slot = (hostId = "local", threadId = parent) => JSON.stringify({ threadId, hostId });
const envelope = (middle = slot(), before = head, after = tail) => ({
  type: "response_item", timestamp: second, ordinal: 11,
  metadata: { history_sequence: 2, sampled_through_sequence: 1, client_authored: false, user_input_order: 1,
    retained_source: { id: { role: "user", message_id: "msg_" + id, turn_id: "auto-compact-3" },
      revision: "synthetic-revision", complete: false },
    mcp_attribution: { status: "complete", sources: [{ server_name: "synthetic-server", tool_name: "synthetic-tool", first_turn_id: other }] } },
  payload: { type: "message", id: "msg_" + id, role: "user",
    internal_chat_message_metadata_passthrough: { turn_id: "auto-compact-3", create_time: 1789000000, content_item_kinds: ["unknown"] },
    content: [{ type: "input_text", text: before + middle + after }] },
});
const start = { type: "event_msg", timestamp: second, payload: { type: "task_started", turn_id: other } };
const withoutAttribution = (row = envelope()) => {
  const { mcp_attribution: _, ...metadata } = row.metadata;
  return { ...row, metadata };
};
const user = { type: "response_item", timestamp: second, payload: {
  type: "message", id: "user-test", role: "user", content: [{ type: "input_text", text: "synthetic follow-up" }],
} };
const tempRoots: string[] = [];
afterEach(async () => { for (const root of tempRoots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function fixture(rows: unknown[], options: { fork?: boolean; origin?: string; threadSource?: string; headerId?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), "codex-fork-envelope-"));
  tempRoots.push(root);
  await mkdir(join(root, "sessions"));
  const sourcePath = "sessions/rollout-synthetic.jsonl";
  const header = { type: "session_meta", timestamp, payload: {
    id: options.headerId ?? id, session_id: options.headerId ?? id, cwd: root, timestamp, source: options.origin ?? "vscode", thread_source: options.threadSource ?? "user",
    ...(options.fork === false ? {} : { history_mode: "paginated", forked_from_id: parent, forked_from_ordinal_exclusive: 10,
      history_base: { thread_id: parent, end_byte_offset: 4200, end_ordinal_exclusive: 10 } }),
  } };
  const encode = (row: unknown) => JSON.stringify(row) + "\n";
  await writeFile(join(root, sourcePath), [header, ...rows].map(encode).join(""));
  return { input: { sourceRoot: root, sourcePath, sessionId: id }, headerBytes: Buffer.byteLength(encode(header)) };
}

describe("Codex Desktop fork bootstrap envelope", () => {
  it.each(["local", "remote-control:env_a_" + "b".repeat(32)])("resumes a verified fork without attribution and keeps the next user and final for %s", async host => {
    const row = withoutAttribution(envelope(slot(host)));
    const final = { type: "response_item", timestamp: second, payload: {
      type: "message", id: "final-test", role: "assistant", phase: "final_answer",
      content: [{ type: "output_text", text: "synthetic final" }],
    } };
    const { input, headerBytes } = await fixture([row, start, user, final]);
    const first = await readCodexWindow({ ...input, maxBytes: headerBytes });
    const resumed = await readCodexWindow({ ...input, cursor: JSON.parse(JSON.stringify(first.cursor)) });
    expect(resumed).toMatchObject({ caughtUp: true, issue: null, excluded: { desktop_fork_context: 1 } });
    expect(resumed.messages.map(m => [m.turnId, m.kind, m.nativeMessageId, m.text])).toEqual([
      [other, "user", "user-test", "synthetic follow-up"],
      [other, "assistant_final", "final-test", "synthetic final"],
    ]);
    const restarted = await readCodexWindow({ ...input, cursor: JSON.parse(JSON.stringify(resumed.cursor)) });
    expect(restarted).toMatchObject({ caughtUp: true, issue: null, messages: [] });
    expect(restarted.cursor).toEqual(resumed.cursor);
  });

  it("accepts absent attribution with the supported optional model-search field", () => {
    const row = withoutAttribution();
    const wire = { ...row, metadata: { ...row.metadata, model_search_state: "unused" } };
    expect(parseCodexRecord(wire, { sessionId: id, ordinal: 2, byteOffset: 300,
      desktopUserFork: { parentId: parent, wireOrdinal: 11 } }, initialCodexParseState(true)))
      .toMatchObject({ status: "excluded", reason: "desktop_fork_context" });
  });

  it("rejects an explicitly present invalid attribution instead of treating it as absent", () => {
    const row = withoutAttribution();
    for (const attribution of [null, undefined, "", [], {}, { status: "complete", sources: [] },
      { status: "partial", sources: [{ server_name: "s", tool_name: "t", first_turn_id: other }] },
      { status: "complete", sources: [{ server_name: "s", tool_name: "t", first_turn_id: other, extra: true }] }]) {
      const wire = { ...row, metadata: { ...row.metadata, mcp_attribution: attribution } };
      const state = initialCodexParseState(true);
      expect(parseCodexRecord(wire, { sessionId: id, ordinal: 2, byteOffset: 300,
        desktopUserFork: { parentId: parent, wireOrdinal: 11 } }, state))
        .toEqual({ status: "unknown", reason: "message_without_turn_context", state });
    }
  });

  it("keeps absent-attribution variants bound to the header, wire ordinal, retained turn and parent", async () => {
    const row = withoutAttribution();
    const mismatchedHeader = await fixture([row, start, user], { headerId: other });
    await expect(readCodexWindow(mismatchedHeader.input)).rejects.toThrow("session identity does not match");
    for (const options of [{ fork: false }, { threadSource: "exec" }, { threadSource: "voice" }]) {
      const { input, headerBytes } = await fixture([row, start, user], options);
      expect(await readCodexWindow(input)).toMatchObject({ messages: [], caughtUp: false,
        cursor: { byteOffset: headerBytes }, issue: { reason: "message_without_turn_context" } });
    }
    const invalid = [
      { ...row, ordinal: 12 },
      { ...row, metadata: { ...row.metadata, client_authored: true } },
      { ...row, metadata: { ...row.metadata, unrecognized: true } },
      { ...row, metadata: { ...row.metadata, retained_source: { ...row.metadata.retained_source,
        id: { ...row.metadata.retained_source.id, turn_id: "auto-compact-4" } } } },
      withoutAttribution(envelope(slot("local", other))),
      withoutAttribution(envelope(slot(), "h" + head.slice(1))),
      withoutAttribution(envelope(slot(), head, tail.slice(1) + "t")),
      user,
    ];
    for (const wire of invalid) {
      const state = initialCodexParseState(true);
      expect(parseCodexRecord(wire, { sessionId: id, ordinal: 2, byteOffset: 300,
        desktopUserFork: { parentId: parent, wireOrdinal: 11 } }, state))
        .toEqual({ status: "unknown", reason: "message_without_turn_context", state });
    }
    const { input } = await fixture([start, { ...row, ordinal: 12 }]);
    const normal = await readCodexWindow(input);
    expect(normal.issue).toBeNull();
    expect(normal.messages.map(m => m.nativeMessageId)).toEqual(["msg_" + id]);
    expect(normal.excluded.desktop_fork_context).toBeUndefined();
  });

  it.each(["local", "remote-control:env_a_" + "b".repeat(32)])("excludes the exact synthetic bootstrap and keeps real turn input for %s", async host => {
    const row = envelope(slot(host));
    const wire = host === "local" ? row : { ...row, metadata: { ...row.metadata, model_search_state: "unused" } };
    const { input, headerBytes } = await fixture([wire, start, user]);
    const first = await readCodexWindow({ ...input, maxBytes: headerBytes });
    expect(first.cursor.ordinal).toBe(1);
    const result = await readCodexWindow({ ...input, cursor: first.cursor });
    expect(result).toMatchObject({ caughtUp: true, issue: null, excluded: { desktop_fork_context: 1 } });
    expect(result.messages.map(m => [m.turnId, m.text])).toEqual([[other, "synthetic follow-up"]]);
  });

  it("requires this source to be its own supported paginated user fork", async () => {
    for (const opt of [{ fork: false }, { threadSource: "exec" }, { threadSource: "voice" }]) {
      const { input, headerBytes } = await fixture([envelope()], opt);
      const result = await readCodexWindow(input);
      expect(result).toMatchObject({ issue: { reason: "message_without_turn_context" }, cursor: { byteOffset: headerBytes } });
    }
    const early = { ...envelope(), timestamp: "2026-10-02T01:59:59.000Z" };
    const { input } = await fixture([early]);
    expect((await readCodexWindow(input)).issue?.reason).toBe("fork_record_precedes_or_lacks_own_history_timestamp");
  });

  it("keeps a user-role message in a real turn even if its text is the envelope", async () => {
    const { input } = await fixture([start, { ...envelope(), ordinal: 12 }]);
    const result = await readCodexWindow(input);
    expect(result.issue).toBeNull();
    expect(result.messages.map(m => m.nativeMessageId)).toEqual(["msg_" + id]);
    expect(result.excluded.desktop_fork_context).toBeUndefined();
  });

  it("rejects altered text, unrecognized hosts, changed parent, additional properties and noncanonical JSON", () => {
    const row = envelope(), p = row.payload, meta = p.internal_chat_message_metadata_passthrough;
    const invalid = [
      envelope(slot(), "h" + head.slice(1)), envelope(slot(), head, tail.slice(1) + "t"),
      envelope(slot("other")), envelope(slot("remote-control:env_a_" + "g".repeat(32))),
      envelope(slot("local", other)), envelope(slot() + " "), envelope(slot().replace("{", '{ "unused":0,')),
      envelope(JSON.stringify({ hostId: "local", threadId: parent })), envelope(slot().replace("{", '{"hostId":"local",')),
      { ...row, extra: "synthetic" }, { ...row, payload: { ...p, extra: true } },
      { ...row, payload: { ...p, id: "other_" + id } },
      { ...row, payload: { ...p, content: [{ ...p.content[0], extra: true }] } },
      { ...row, payload: { ...p, content: [...p.content, { type: "input_text", text: "additional" }] } },
      { ...row, payload: { ...p, internal_chat_message_metadata_passthrough: undefined } },
      ...[{ ...meta, turn_id: other }, { ...meta, turn_id: "auto-compact-03" }, { ...meta, create_time: Infinity },
        { ...meta, content_item_kinds: ["user"] }, { ...meta, extra: "unknown" }]
        .map(m => ({ ...row, payload: { ...p, internal_chat_message_metadata_passthrough: m } })),
      user,
    ];
    for (const raw of invalid) {
      const state = initialCodexParseState(true);
      const result = parseCodexRecord(raw, { sessionId: id, ordinal: 2, byteOffset: 300, desktopUserFork: { parentId: parent, wireOrdinal: 11 } }, state);
      expect(result).toEqual({ status: "unknown", reason: "message_without_turn_context", state });
    }
  });

  it("binds the on-disk rollout ordinal and its own retained source; mismatches stop at the original offset", async () => {
    const row = envelope(), m = row.metadata, retained = m.retained_source;
    const invalid = [
      { type: row.type, timestamp: row.timestamp, payload: row.payload },
      { ...row, ordinal: 10 }, { ...row, ordinal: 12 }, { ...row, ordinal: "11" },
      { ...row, metadata: { ...m, client_authored: true } }, { ...row, metadata: { ...m, history_sequence: -1 } },
      { ...row, metadata: { ...m, unknown: true } }, { ...row, metadata: { ...m, mcp_attribution: { extra: 1 } } },
      { ...row, metadata: { ...m, mcp_attribution: { ...m.mcp_attribution, sources: [] } } },
      { ...row, metadata: { ...m, mcp_attribution: { ...m.mcp_attribution, sources: [{ ...m.mcp_attribution.sources[0], extra: true }] } } },
      { ...row, metadata: { ...m, retained_source: { ...retained, complete: true } } },
      { ...row, metadata: { ...m, retained_source: { ...retained, elsewhere: "unexpected" } } },
      { ...row, metadata: { ...m, retained_source: { ...retained, revision: "" } } },
      ...[{ ...retained.id, role: "assistant" }, { ...retained.id, message_id: "msg_" + other },
        { ...retained.id, turn_id: "auto-compact-4" }, { ...retained.id, external: true }]
        .map(ref => ({ ...row, metadata: { ...m, retained_source: { ...retained, id: ref } } })),
      { ...row, metadata: { ...m, model_search_state: "not-a-model-search-state" } },
    ];
    for (const invalidRow of invalid) {
      const { input, headerBytes } = await fixture([invalidRow, start, user]);
      expect(await readCodexWindow(input)).toMatchObject({ messages: [], caughtUp: false, cursor: { ordinal: 1, byteOffset: headerBytes },
        issue: { reason: "message_without_turn_context", ordinal: 2 } });
    }
  });

  it("the actual product fingerprint rejects this synthetic template", async () => {
    const actual = await vi.importActual<typeof import("../src/replay/codex-fork-envelope.js")>("../src/replay/codex-fork-envelope.js");
    const row = envelope();
    expect(actual.matchesCodexDesktopForkEnvelope(row, row.payload, { parentId: parent, wireOrdinal: 11 })).toBe(false);
  });
});
