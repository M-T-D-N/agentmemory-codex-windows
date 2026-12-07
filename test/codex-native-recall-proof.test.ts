import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readNativeRecallProof, isNativeRecallProof, NativeRecallProofError, type NativeRecallProofInput } from "../src/functions/codex-native-recall-proof.js";
import { codexSourceIdentityDigest, parseCodexSourceIdentity } from "../src/functions/codex-source-identity.js";
import { parseRecallTranscript } from "../packaging/windows-codex/hooks/codex-recall-evidence.mjs";
import { readNativeRecallFilePin } from "../src/diagnostics.js";

const effects = vi.hoisted(() => ({ afterRead: undefined as undefined | (() => Promise<void>), beforeFinalStat: undefined as undefined | (() => Promise<void>),
  physicalIdentity: undefined as undefined | { dev: string; ino: string } }));
vi.mock("../src/functions/codex-source-identity.js", async importOriginal => {
  const owner = await importOriginal<typeof import("../src/functions/codex-source-identity.js")>();
  return { ...owner, withReadOnlyCodexPhysicalSource: (...args: Parameters<typeof owner.withReadOnlyCodexPhysicalSource>) => {
    const callback = args[3];
    args[3] = async (source, file, headerBytes, physicalIdentity) => {
      let statCalls = 0;
      const guarded = { ...file, stat: async () => {
        if (++statCalls === 2) await effects.beforeFinalStat?.();
        return file.stat();
      } };
      const value = await callback(source, guarded, headerBytes, effects.physicalIdentity ?? physicalIdentity);
      await effects.afterRead?.();
      return value;
    };
    return owner.withReadOnlyCodexPhysicalSource(...args);
  } };
});

const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const sessionId = "synthetic-session", turnId = "synthetic-turn", nativeMessageId = "synthetic-user", project = "synthetic-project", agentId = "synthetic-agent";
const timestamp = "2026-12-01T00:00:01.000Z", prompt = "synthetic question only", cwd = "D:\\synthetic-project";
const metadata = { type: "session_meta", payload: { id: sessionId, source: "cli", cwd, timestamp: "2026-12-01T00:00:00.000Z" } };
const start = { type: "event_msg", payload: { type: "task_started", turn_id: turnId } };
const user = (text = prompt, id = nativeMessageId) => ({ type: "response_item", timestamp, payload: { type: "message", role: "user", id, content: [{ type: "input_text", text }] } });
const model = { type: "response_item", payload: { type: "reasoning", summary: [] } };
const commentaryText = "synthetic commentary only", commentaryId = "synthetic-agent-display";
const appUser = () => ({ type: "event_msg", payload: { type: "item_completed", turn_id: turnId,
  item: { type: "UserMessage", id: "app-user-id", content: [{ type: "text", text: prompt }] } } });
const agentMirror = () => ({ type: "event_msg", payload: { type: "item_completed", turn_id: turnId,
  item: { type: "AgentMessage", id: commentaryId, phase: "commentary", content: [{ type: "Text", text: commentaryText }] } } });
const agentWire = () => ({ type: "response_item", payload: { type: "message", role: "assistant", id: commentaryId,
  phase: "commentary", status: "completed", content: [{ type: "output_text", text: commentaryText, annotations: [], logprobs: [] }],
  internal_chat_message_metadata_passthrough: {} } });
const marker = (overrides: { project?: string; turnId?: string; promptDigest?: string; query?: string; complete?: boolean } = {}) => {
  const p = overrides.project ?? project;
  const plan = JSON.stringify({ version: 1, project: p, query: overrides.query ?? "synthetic query", promptDigest: overrides.promptDigest ?? sha(prompt), complete: overrides.complete ?? true, retainSources: false });
  return `<agentmemory-turn-recall turn_id="${overrides.turnId ?? turnId}" project="${p}" status="candidates" coverage="bounded">bounded candidates only</agentmemory-turn-recall>\n<agentmemory-recall-plan>${plan}</agentmemory-recall-plan>`;
};
const developer = (text = marker(), role = "developer") => ({ type: "response_item", payload: { type: "message", role, content: [{ type: "input_text", text }] } });
const lines = (rows: unknown[]) => rows.map(row => JSON.stringify(row) + "\n");
const fixtureRoots: string[] = [];

async function fixture(rows: unknown[] = [start, user(), developer(), model], options: { prompt?: string; anchorIndex?: number; suffix?: string } = {}) {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "recall-proof-fixture-"));
  fixtureRoots.push(fixtureRoot);
  const root = join(fixtureRoot, "profile");
  const relativePath = "sessions/2026/12/01/rollout-synthetic.jsonl", path = join(root, relativePath);
  await mkdir(join(root, "sessions/2026/12/01"), { recursive: true });
  const serialized = lines([metadata, ...rows]);
  const anchorIndex = options.anchorIndex ?? rows.findIndex(row => (row as { payload?: { id?: string } })?.payload?.id === nativeMessageId);
  const offset = serialized.slice(0, anchorIndex + 1).reduce((total, line) => total + Buffer.byteLength(line), 0);
  await writeFile(path, serialized.join("") + (options.suffix ?? ""), { flag: "wx" });
  const file = await stat(path, { bigint: true }), source = parseCodexSourceIdentity(metadata, sessionId, relativePath);
  const text = options.prompt ?? prompt, key = sha(JSON.stringify(["codex-native-v1", sessionId, "user", nativeMessageId]));
  const input: NativeRecallProofInput = {
    sourceRoot: root, relativePath,
    scope: { sessionId, project, agentId, cwd, sourceIdentityDigest: codexSourceIdentityDigest(source) },
    userPin: { turnId, uiItemId: nativeMessageId, observationId: "obs_codex_" + key, bodyDigest: sha(text), promptDigest: sha(text.trim()) },
    filePin: { dev: file.dev.toString(), ino: file.ino.toString() },
    session: { id: sessionId, project, agentId, cwd, startedAt: timestamp, status: "active", observationCount: 1,
      codexNativeCapture: { version: 2, source, status: "caught_up", initializedAt: timestamp } },
    observation: { id: "obs_codex_" + key, sessionId, project, agentId, timestamp, type: "conversation", title: "prompt_submit", facts: [], concepts: [], files: [], importance: 5, narrative: text,
      codexSource: { version: 1, kind: "user", key, nativeMessageId, timestamp, ordinal: anchorIndex + 2, byteOffset: offset, textDigest: sha(text) } },
  };
  return { input, path, rows, root };
}

async function rejected(input: NativeRecallProofInput, reason: string) {
  let failure: unknown;
  try { await readNativeRecallProof(input); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(NativeRecallProofError);
  expect((failure as NativeRecallProofError).reason).toBe(reason);
  expect(String(failure)).not.toContain("SENSITIVE_SYNTHETIC");
  expect(isNativeRecallProof(failure)).toBe(false);
}

afterEach(async () => {
  effects.afterRead = undefined;
  effects.beforeFinalStat = undefined;
  effects.physicalIdentity = undefined;
  for (const root of fixtureRoots.splice(0)) await rm(root, { recursive: true });
});

describe("bounded actual-source recall proof", () => {
  it("produces exact large file pins through the public diagnostic without using the rounded cursor", async () => {
    const f = await fixture(), ino = "9007199254740993";
    effects.physicalIdentity = { dev: "3271495041", ino };
    const pin = await readNativeRecallFilePin({ sourceRoot: f.root, relativePath: f.input.relativePath, scope: f.input.scope });
    expect(String(Number(ino))).toBe("9007199254740992");
    expect(pin).toMatchObject({ kind: "codex-native-recall-file-pin-v1", dev: "3271495041", ino, sourceIdentityDigest: f.input.scope.sourceIdentityDigest });
    expect(Number.isFinite(Date.parse(pin.measuredAt))).toBe(true);
    expect(isNativeRecallProof(pin)).toBe(false);
    f.input.filePin = { dev: pin.dev, ino: pin.ino };
    expect(isNativeRecallProof(await readNativeRecallProof(f.input))).toBe(true);
    for (const value of [prompt, f.root, cwd, sessionId]) expect(JSON.stringify(pin)).not.toContain(value);
  });
  it("does not approve a rounded existing pin or a different large ID that rounds to the same Number", async () => {
    const f = await fixture();
    effects.physicalIdentity = { dev: "3271495041", ino: "9007199254740993" };
    const pin = await readNativeRecallFilePin({ sourceRoot: f.root, relativePath: f.input.relativePath, scope: f.input.scope });
    f.input.filePin = { dev: pin.dev, ino: String(Number(pin.ino)) };
    await rejected(f.input, "file_changed");
    f.input.filePin = { dev: pin.dev, ino: pin.ino };
    effects.physicalIdentity = { dev: pin.dev, ino: "9007199254740992" };
    expect(Number(effects.physicalIdentity.ino)).toBe(Number(pin.ino));
    await rejected(f.input, "file_changed");
  });
  it("fresh pin production verifies the same physical owner/header and never issues historical proof", async () => {
    const f = await fixture();
    const input = { sourceRoot: f.root, relativePath: f.input.relativePath, scope: { ...f.input.scope } };
    const pin = await readNativeRecallFilePin(input);
    expect({ dev: pin.dev, ino: pin.ino }).toEqual(f.input.filePin);
    input.scope.sourceIdentityDigest = sha("another original");
    await expect(readNativeRecallFilePin(input)).rejects.toMatchObject({ reason: "canonical_mismatch" });
    input.scope.sourceIdentityDigest = f.input.scope.sourceIdentityDigest;
    effects.afterRead = async () => { await rename(f.path, f.path + ".preserved"); await writeFile(f.path, lines([metadata, ...f.rows]).join(""), { flag: "wx" }); };
    await expect(readNativeRecallFilePin(input)).rejects.toMatchObject({ reason: "source_boundary" });
  });
  const reasoningId = "reasoning-display";
  const reasoningDisplay = (id: string | undefined = reasoningId, turn = turnId) => ({
    type: "event_msg", payload: { type: "item_completed", turn_id: turn, item: { type: "Reasoning", id, summary_text: [], raw_content: [] } },
  });
  const reasoningWire = (id: string | undefined = reasoningId, turn?: string) => ({
    type: "response_item", payload: { type: "reasoning", id, ...(turn ? { turn_id: turn } : {}), summary: [], encrypted_content: null, internal_chat_message_metadata_passthrough: {} },
  });
  it.each([undefined, turnId])("issues bounded proof for an adjacent same-item Reasoning pair (wire turn %s)", async turn => {
    const f = await fixture([start, user(), appUser(), developer(), reasoningDisplay(), reasoningWire(reasoningId, turn)]);
    f.input.userPin.uiItemId = "app-user-id";
    const proof = await readNativeRecallProof(f.input);
    expect(isNativeRecallProof(proof)).toBe(true);
    expect(proof).toMatchObject({ wholeTurnVerified: false, retrievalExecutionVerified: false, semanticVerification: false, rawBodyExported: false });
  });
  it.each([
    ["display missing wire", [developer(), reasoningDisplay()], "incomplete_window"],
    ["different wire ID", [developer(), reasoningDisplay(), reasoningWire("other-id")], "invalid_record"],
    ["absent wire ID", [developer(), reasoningDisplay(), model], "invalid_record"],
    ["absent display ID", [developer(), { type: "event_msg", payload: { type: "item_completed", turn_id: turnId, item: { type: "Reasoning" } } }, reasoningWire()], "invalid_record"],
    ["reused user ID", [developer(), reasoningDisplay(nativeMessageId), reasoningWire(nativeMessageId)], "invalid_record"],
    ["reused user display ID", [developer(), reasoningDisplay("app-user-id"), reasoningWire("app-user-id")], "invalid_record"],
    ["different display turn", [developer(), reasoningDisplay(reasoningId, "other-turn"), reasoningWire()], "turn_mismatch"],
    ["different wire turn", [developer(), reasoningDisplay(), reasoningWire(reasoningId, "other-turn")], "turn_mismatch"],
    ["intervening metadata", [developer(), reasoningDisplay(), { type: "world_state", payload: { full: true, state: {} } }, reasoningWire()], "invalid_record"],
    ["second display", [developer(), reasoningDisplay(), reasoningDisplay(), reasoningWire()], "invalid_record"],
    ["other model event", [developer(), reasoningDisplay(), agentWire(), reasoningWire()], "invalid_record"],
    ["compaction", [developer(), reasoningDisplay(), { type: "compacted", payload: {} }, reasoningWire()], "compaction"],
    ["another user", [developer(), reasoningDisplay(), user("other", "other-user"), reasoningWire()], "intervening_user"],
    ["no hook", [reasoningDisplay(), reasoningWire()], "missing_hook"],
    ["invalid hook", [developer(marker({ complete: false })), reasoningDisplay(), reasoningWire()], "hook_mismatch"],
    ["unknown wire field", [developer(), reasoningDisplay(), { type: "response_item", payload: { ...reasoningWire().payload, phase: "final_answer" } }], "invalid_record"],
    ["unrecognized display", [developer(), { type: "event_msg", payload: { type: "item_completed", turn_id: turnId, item: { type: "Unknown", id: reasoningId } } }, reasoningWire()], "intervening_user"],
    ["unknown display field", [developer(), { type: "event_msg", payload: { type: "item_completed", turn_id: turnId, item: { type: "Reasoning", id: reasoningId, role: "assistant" } } }, reasoningWire()], "invalid_record"],
  ] as Array<[string, unknown[], string]>)("rejects incomplete or mismatched reasoning mirror: %s", async (_name, tail, reason) => {
    const f = await fixture([start, user(), appUser(), ...tail]);
    f.input.userPin.uiItemId = "app-user-id";
    await rejected(f.input, reason);
  });
  it("accepts a commentary AgentMessage followed by its exact wire boundary", async () => {
    const f = await fixture([start, user(), appUser(), developer(), agentMirror(), agentWire()]);
    f.input.userPin.uiItemId = "app-user-id";
    const proof = await readNativeRecallProof(f.input);
    expect(isNativeRecallProof(proof)).toBe(true);
    expect(proof).toMatchObject({ coverage: "bounded-pre-model-prefix", wholeTurnVerified: false, retrievalExecutionVerified: false, semanticVerification: false });
    expect(JSON.stringify(proof)).not.toContain(commentaryText);
  });
  it.each(["wrong turn", "wrong phase", "user ID reused", "wrong Text type", "non-string text", "extra part", "missing phase", "external Text tag"])("rejects unsupported AgentMessage mirror: %s", async variant => {
    const m = agentMirror();
    if (variant === "wrong turn") m.payload.turn_id = "other-turn";
    if (variant === "wrong phase") m.payload.item.phase = "final_answer";
    if (variant === "user ID reused") m.payload.item.id = nativeMessageId;
    if (variant === "wrong Text type") m.payload.item.content[0].type = "text";
    if (variant === "non-string text") Object.assign(m.payload.item.content[0], { text: [] });
    if (variant === "extra part") m.payload.item.content.push({ type: "Text", text: "extra" });
    if (variant === "missing phase") Reflect.deleteProperty(m.payload.item, "phase");
    if (variant === "external Text tag") Object.assign(m.payload.item, { content: [{ Text: { text: commentaryText } }] });
    const f = await fixture([start, user(), developer(), m, agentWire()]);
    await rejected(f.input, variant === "wrong turn" ? "turn_mismatch" : "invalid_record");
  });
  it.each(["ID", "text", "trim-only match", "phase", "status", "role", "part type", "extra part", "turn ID"])("requires exact adjacent commentary model wire: %s", async variant => {
    const w = agentWire(), p = w.payload;
    if (variant === "ID") p.id = "other-assistant";
    if (variant === "text") p.content[0].text = "other synthetic commentary";
    if (variant === "trim-only match") p.content[0].text += " ";
    if (variant === "phase") p.phase = "final_answer";
    if (variant === "status") p.status = "in_progress";
    if (variant === "role") p.role = "tool";
    if (variant === "part type") p.content[0].type = "Text";
    if (variant === "extra part") p.content.push({ ...p.content[0] });
    if (variant === "turn ID") Object.assign(p, { turn_id: "other-turn" });
    await rejected((await fixture([start, user(), developer(), agentMirror(), w])).input, variant === "turn ID" ? "turn_mismatch" : "invalid_record");
  });
  it.each(["metadata omitted", "metadata added", "same explicit turn"])("preserves the same bound commentary meaning with %s", async variant => {
    const m = agentMirror(), w = agentWire();
    if (variant === "metadata omitted") {
      Reflect.deleteProperty(w.payload, "internal_chat_message_metadata_passthrough");
      Reflect.deleteProperty(w.payload.content[0], "annotations");
      Reflect.deleteProperty(w.payload.content[0], "logprobs");
    }
    if (variant === "metadata added") {
      Object.assign(m.payload.item, { rendererMetadata: { synthetic: true } });
      Object.assign(m.payload.item.content[0], { annotations: [] });
      Object.assign(w.payload, { rendererMetadata: { synthetic: true } });
      Object.assign(w.payload.content[0], { rendererMetadata: { synthetic: true } });
    }
    if (variant === "same explicit turn") Object.assign(w.payload, { turn_id: turnId });
    expect(isNativeRecallProof(await readNativeRecallProof((await fixture([start, user(), developer(), m, w])).input))).toBe(true);
  });
  it.each([
    { label: "no wire", next: undefined, reason: "incomplete_window" },
    { label: "duplicate mirror", next: agentMirror(), reason: "invalid_record" },
    { label: "reasoning only", next: model, reason: "invalid_record" },
    { label: "metadata gap", next: { type: "world_state", payload: { full: true, state: {} } }, reason: "invalid_record" },
    { label: "user", next: user("other synthetic question", "another-user"), reason: "intervening_user" },
    { label: "user mirror", next: appUser(), reason: "intervening_user" },
    { label: "compaction", next: { type: "compacted", payload: {} }, reason: "compaction" },
    { label: "different turn", next: { ...start, payload: { type: "task_started", turn_id: "other-turn" } }, reason: "turn_mismatch" },
  ])("does not use a display mirror alone or across another record: $label", async ({ next, reason }) => {
    const rows: unknown[] = [start, user(), developer(), agentMirror()];
    if (next) rows.push(next, agentWire());
    await rejected((await fixture(rows)).input, reason);
  });
  it("does not replace a missing trusted hook with an AgentMessage", async () => {
    await rejected((await fixture([start, user(), agentMirror(), agentWire()])).input, "missing_hook");
  });
  it("does not ignore other completed item types", async () => {
    const item = agentMirror(); item.payload.item.type = "ToolCall";
    await rejected((await fixture([start, user(), developer(), item, agentWire()])).input, "intervening_user");
  });
  it.each(["valid", "other item", "other turn", "other text", "duplicate mirror", "invalid world", "other context"])("reads desktop user item and intervening metadata (%s)", async variant => {
    const mirror = { type: "event_msg", payload: { type: "item_completed", turn_id: variant === "other turn" ? "another-turn" : turnId,
      item: { type: "UserMessage", id: variant === "other item" ? "other-app-item" : "app-user-id",
        content: [{ type: "text", text: variant === "other text" ? "different" : prompt }] } } };
    const rows = [start, { type: "world_state", payload: { full: true, state: variant === "invalid world" ? [] : {} } },
      { type: "turn_context", payload: { turn_id: variant === "other context" ? "another-turn" : turnId } },
      { type: "event_msg", payload: { type: "thread_goal_updated" } }, user(), mirror,
      ...(variant === "duplicate mirror" ? [mirror] : []), developer(), model];
    const f = await fixture(rows);
    f.input.userPin.uiItemId = "app-user-id";
    if (variant === "valid") {
      const proof = await readNativeRecallProof(f.input);
      expect(isNativeRecallProof(proof)).toBe(true);
      expect(proof.uiItemIdSha256).toBe(sha("app-user-id"));
      expect(proof.userMessageIdSha256).toBe(sha(nativeMessageId));
    } else await rejected(f.input, ["invalid world", "other context"].includes(variant) ? "invalid_record" : "intervening_user");
  });
  const settingsEvent = { type: "event_msg", payload: { type: "thread_settings_applied", thread_id: sessionId, thread_settings: { model: "synthetic" } } };
  it("reads the settings snapshot before a desktop user and its recall hook", async () => {
    const context = { type: "turn_context", payload: { turn_id: turnId } };
    const f = await fixture([start, context, settingsEvent, { type: "event_msg", payload: { type: "thread_goal_updated" } },
      user(), appUser(), developer(), reasoningDisplay(), reasoningWire()]);
    f.input.userPin.uiItemId = "app-user-id";
    expect(isNativeRecallProof(await readNativeRecallProof(f.input))).toBe(true);
  });

  it.each([
    { ...settingsEvent.payload, thread_id: "another-session" },
    { ...settingsEvent.payload, thread_settings: [] },
    { ...settingsEvent.payload, message: "synthetic extra content" },
    { ...settingsEvent.payload, type: "unrecognized_settings_event" },
  ])("rejects a foreign, malformed or unknown settings snapshot", async payload => {
    const f = await fixture([start, { type: "event_msg", payload }, user(), developer(), model]);
    await rejected(f.input, "invalid_record");
  });

  it("rejects a settings snapshot after the pinned user", async () => {
    const f = await fixture([start, user(), settingsEvent, developer(), model]);
    await rejected(f.input, "invalid_record");
  });

  it.each([false, true])("reads actual physical boundary; developer before user=%s", async before => {
    const f = await fixture(before ? [start, developer(), user(), model] : undefined);
    const proof = await readNativeRecallProof(f.input);
    expect(isNativeRecallProof(proof)).toBe(true);
    expect(Object.isFrozen(proof)).toBe(true);
    expect(proof).toMatchObject({ promptDigest: sha(prompt), querySha256: sha("synthetic query"), hookStatus: "candidates", coverage: "bounded-pre-model-prefix", wholeTurnVerified: false, retrievalExecutionVerified: false, semanticVerification: false });
    const output = JSON.stringify(proof);
    for (const value of [prompt, "synthetic query", sessionId, project, turnId, nativeMessageId, f.path, cwd]) expect(output).not.toContain(value);
    expect(isNativeRecallProof({ ...proof })).toBe(false);
    expect(isNativeRecallProof(JSON.parse(output))).toBe(false);
    expect(isNativeRecallProof({ records: f.rows, success: true })).toBe(false);
  });

  it("reproduces the wrong-project plan accepted by the tail parser, rejects identical turn and prompt digest", async () => {
    const f = await fixture([start, user(), developer(marker({ project: "new-chat-2" })), model]);
    const parsed = parseRecallTranscript((await readFile(f.path, "utf8")).split("\n"), (text: string) => text);
    expect(parsed.plan).toMatchObject({ project: "new-chat-2", promptDigest: sha(prompt) });
    await rejected(f.input, "hook_mismatch");
  });

  it("counts actual UTF8 wire byte offsets and header-relative ordinals in native order", async () => {
    const text = "한글 합성 질문 🧪", f = await fixture([start, developer(marker({ promptDigest: sha(text) })), user(text), model], { prompt: text });
    const bytes = await readFile(f.path), at = f.input.observation.codexSource!.byteOffset;
    expect(bytes[at - 1]).toBe(10);
    expect(JSON.parse(bytes.subarray(at, bytes.indexOf(10, at)).toString()).payload.id).toBe(nativeMessageId);
    const proof = await readNativeRecallProof(f.input);
    expect(proof.userOrdinalVerified).toBe(true);
    f.input.observation.codexSource!.ordinal++;
    await rejected(f.input, "canonical_mismatch");
  });

  it("allows append before measurement without pinning an old EOF", async () => {
    const f = await fixture(), original = await readNativeRecallProof(f.input);
    await writeFile(f.path, JSON.stringify({ type: "event_msg", payload: { type: "token_count" } }) + "\n", { flag: "a" });
    const appended = await readNativeRecallProof(f.input);
    expect(isNativeRecallProof(appended)).toBe(true);
    expect(appended.sourceSnapshotSha256).not.toBe(original.sourceSnapshotSha256);
    expect(appended.promptDigest).toBe(original.promptDigest);
  });

  it("reports ordinal coverage honestly when the bounded prefix starts after the header", async () => {
    const padding = { type: "event_msg", payload: { type: "token_count", padding: "x".repeat(550 * 1024) } };
    const f = await fixture([padding, start, user(), developer(), model]);
    expect((await readNativeRecallProof(f.input)).userOrdinalVerified).toBe(false);
  });

  it("uses the hook's normal request normalization for Files mentioned wrappers", async () => {
    const text = "# Files mentioned by the user:\n\nfixture.ts\n\n## My request:\n\n" + prompt;
    const f = await fixture([start, user(text), developer(), model], { prompt: text });
    f.input.userPin.promptDigest = sha(prompt);
    expect((await readNativeRecallProof(f.input)).promptDigest).toBe(sha(prompt));
  });

  it("requires independently fixed complete user bytes as well as the normalized question digest", async () => {
    const text = "  " + prompt + "  ", f = await fixture([start, user(text), developer(), model], { prompt: text });
    expect((await readNativeRecallProof(f.input)).userBodyDigest).toBe(sha(text));
    f.input.userPin.bodyDigest = sha(prompt);
    await rejected(f.input, "user_mismatch");
  });

  it.each(["user", "assistant", "tool"])("does not trust %s-role hook text", async role => {
    const f = await fixture(role === "user" ? [start, user(marker()), model] : [start, user(), developer(marker(), role), model], role === "user" ? { prompt: marker() } : {});
    await rejected(f.input, "missing_hook");
  });

  it.each([
    ["wrong turn", { turnId: "other-turn" }], ["wrong prompt digest", { promptDigest: sha("other question") }],
    ["incomplete plan", { complete: false }],
  ])("rejects %s", async (_label, change) => {
    const f = await fixture([start, user(), developer(marker(change as {})), model]);
    await rejected(f.input, "hook_mismatch");
  });

  it("does not attach a hook from a prior turn", async () => {
    const f = await fixture([{ ...start, payload: { type: "task_started", turn_id: "old-turn" } }, developer(), start, user(), model]);
    await rejected(f.input, "missing_hook");
  });

  it.each(["before", "after", "mirror"])("rejects another user %s the hook", async order => {
    const foreign = user("SENSITIVE_SYNTHETIC_OTHER_QUESTION", "other-user");
    const rows = order === "before" ? [start, user(), foreign, developer(), model] : order === "after" ? [start, user(), developer(), foreign, model]
      : [start, user(), developer(), { type: "event_msg", payload: { type: "user_message", message: "SENSITIVE_SYNTHETIC_OTHER_QUESTION" } }, model];
    await rejected((await fixture(rows)).input, "intervening_user");
  });

  it("accepts only an exact matching user mirror", async () => {
    const f = await fixture([start, user(), { type: "event_msg", payload: { type: "user_message", message: prompt } }, developer(), model]);
    expect(isNativeRecallProof(await readNativeRecallProof(f.input))).toBe(true);
  });

  it.each(["rows", "same-content", "multiple-parts"])("rejects duplicate/ambiguous markers: %s", async kind => {
    const d = kind === "multiple-parts" ? { type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: marker() }, { type: "input_text", text: "extra" }] } } : developer(kind === "same-content" ? marker() + "\n" + marker() : marker());
    const f = await fixture([start, user(), d, ...(kind === "rows" ? [developer()] : []), model]);
    await rejected(f.input, "ambiguous_hook");
  });

  it.each([
    { type: "compacted", payload: {} },
    { type: "event_msg", payload: { type: "context_compacted" } },
    { type: "response_item", payload: { type: "compaction" } },
    { type: "event_msg", payload: { type: "item_completed", item: { type: "ContextCompaction" } } },
  ])("rejects compaction inside the proved prefix: %j", async compacted => {
    await rejected((await fixture([start, user(), compacted, developer(), model])).input, "compaction");
  });

  it("rejects an unterminated record before the model boundary", async () => {
    const f = await fixture([start, user(), developer()], { suffix: '{"type":"SENSITIVE_SYNTHETIC' });
    await rejected(f.input, "incomplete_window");
  });

  it("rejects a complete-looking prefix without a model boundary", async () => {
    await rejected((await fixture([start, user(), developer()])).input, "incomplete_window");
  });

  it("requires the task start and hook within the 1MiB window", async () => {
    const padding = { type: "event_msg", payload: { type: "token_count", padding: "x".repeat(550 * 1024) } };
    await rejected((await fixture([start, padding, user(), developer(), model])).input, "turn_mismatch");
  });

  it.each(["project", "agent", "session", "user-id", "body", "offset", "source-header"])("rejects changed independent/canonical binding: %s", async field => {
    const f = await fixture();
    if (field === "project") f.input.scope.project = "other-project";
    if (field === "agent") f.input.scope.agentId = "other-agent";
    if (field === "session") f.input.scope.sessionId = "other-session";
    if (field === "user-id") f.input.observation.codexSource!.nativeMessageId = "other-wire-user";
    if (field === "body") f.input.observation.narrative = "other text";
    if (field === "offset") f.input.observation.codexSource!.byteOffset++;
    if (field === "source-header") f.input.scope.sourceIdentityDigest = sha("different source identity");
    await rejected(f.input, field === "offset" ? "intervening_user" : "canonical_mismatch");
  });

  it.each(["fork", "continuation"])("holds unsupported logical source layout: %s", async field => {
    const f = await fixture();
    Object.assign(f.input.session.codexNativeCapture!.source, field === "fork" ? { fork: { parentSessionId: "parent", endOrdinalExclusive: 1, endByteOffset: 1 } } : { continuation: { endOrdinalExclusive: 1, endByteOffset: 1 } });
    await rejected(f.input, "unsupported_layout");
  });

  it("rejects a file replaced before reading even when all bytes are identical", async () => {
    const f = await fixture(), bytes = await readFile(f.path);
    await rename(f.path, f.path + ".preserved"); await writeFile(f.path, bytes, { flag: "wx" });
    await rejected(f.input, "file_changed");
  });

  it("uses the actual owner's final path identity check before issuing proof", async () => {
    const f = await fixture(), bytes = await readFile(f.path);
    effects.afterRead = async () => { await rename(f.path, f.path + ".preserved"); await writeFile(f.path, bytes, { flag: "wx" }); };
    await rejected(f.input, "source_boundary");
  });

  it("rejects mutation during the bounded read", async () => {
    const f = await fixture();
    effects.beforeFinalStat = async () => { await writeFile(f.path, "\n", { flag: "a" }); };
    await rejected(f.input, "file_changed");
  });

  it("rejects traversal even when caller edits the locator in canonical input", async () => {
    const f = await fixture(); f.input.relativePath = "sessions/../outside/rollout-synthetic.jsonl";
    f.input.session.codexNativeCapture!.source.relativePath = f.input.relativePath;
    await rejected(f.input, "source_boundary");
  });

  it("rejects a linked configured root through the real source boundary", async () => {
    const f = await fixture(), linked = f.root + ".linked";
    await symlink(f.root, linked, "junction"); f.input.sourceRoot = linked;
    await rejected(f.input, "source_boundary");
  });

  it("checks the actual file header rather than only its supplied canonical identity", async () => {
    const f = await fixture(), bytes = await readFile(f.path, "utf8");
    await writeFile(f.path, bytes.replace('"id":"synthetic-session"', '"id":"synthetic-foreign"'));
    await rejected(f.input, "source_boundary");
  });

  it.each(["absent", "after model"])("requires a pre-model app item when its ID differs from the rollout ID (%s)", async variant => {
    const mirror = { type: "event_msg", payload: { type: "item_completed", turn_id: turnId,
      item: { type: "UserMessage", id: "app-user-id", content: [{ type: "text", text: prompt }] } } };
    const f = await fixture([start, user(), developer(), model, ...(variant === "after model" ? [mirror] : [])]);
    f.input.userPin.uiItemId = "app-user-id";
    await rejected(f.input, "user_mismatch");
  });

  it("fails without exposing malicious parser/path values", async () => {
    const f = await fixture([start, user(), developer(marker({ project: "SENSITIVE_SYNTHETIC_FOREIGN" })), model]);
    let failure: unknown; try { await readNativeRecallProof(f.input); } catch (error) { failure = error; }
    expect(String(failure)).toBe("NativeRecallProofError: Native recall proof unavailable: hook_mismatch");
    expect(JSON.stringify(failure)).not.toContain("SENSITIVE_SYNTHETIC");
    expect(JSON.stringify(failure)).not.toContain(f.root);
  });
});
