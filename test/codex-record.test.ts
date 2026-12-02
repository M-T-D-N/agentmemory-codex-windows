import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { initialCodexParseState, parseCodexRecord, type CodexParseState } from "../src/replay/codex-record.js";

const at = "2026-09-13T00:00:00Z";
const record = (role: string, id: string | null, text: string, phase?: string) => ({
  type: "response_item", timestamp: at, payload: { type: "message", role, id, phase,
    content: [{ type: role === "user" ? "input_text" : "output_text", text }] },
});
const turn = { type: "event_msg", payload: { type: "task_started", turn_id: "turn-a" } };
function harness() {
  let state: CodexParseState = initialCodexParseState();
  let ordinal = 1;
  return (value: unknown, position?: number) => {
    const result = parseCodexRecord(value, { sessionId: "session-a", ordinal: position ?? ordinal++, byteOffset: (position ?? ordinal) * 100 }, state);
    if (result.status !== "unknown") state = JSON.parse(JSON.stringify(result.state));
    return result;
  };
}

describe("canonical native Codex conversation records", () => {
  it("excludes validated AdditionalTools declarations without changing conversation state", () => {
    const parse = harness(); parse(turn);
    const first = parse(record("user", "before-tools", "Keep the first requirement"));
    const tools = parse({ type: "response_item", timestamp: at, payload: { type: "additional_tools", id: "at_test", role: "developer",
      tools: [{ type: "namespace", name: "synthetic", tools: [{ type: "function", name: "check", parameters: { type: "object", properties: {} } }] }] } });
    expect(tools).toMatchObject({ status: "excluded", reason: "tool_definitions", state: first.state });
    expect(parse(record("user", "after-tools", "Keep the next requirement"))).toMatchObject({ status: "message", message: { nativeMessageId: "after-tools" } });
  });
  it.each([
    { role: "developer", tools: "invalid" },
    { role: "user", tools: [] },
    { role: "developer", tools: [], content: [{ type: "input_text", text: "Never lose this input" }] },
    { role: "developer", tools: [null] },
    { role: "developer", tools: [{ type: "namespace", name: "ns", tools: "invalid" }] },
    { role: "developer", tools: [{ type: "message", role: "user", content: [] }] },
  ])("retains malformed or conversational AdditionalTools variants at the boundary: %j", payload => {
    const parse = harness(); parse(turn); const before = parse(record("user", "before", "Retain me"));
    expect(parse({ type: "response_item", payload: { type: "additional_tools", ...payload } }))
      .toMatchObject({ status: "unknown", reason: "invalid_additional_tools_payload", state: before.state });
  });
  it("excludes an older evaluator request and its fresh internal final", () => {
    const supportedEfforts = ["medium", "high", "xhigh", "max"];
    const text = JSON.stringify({
      instructions: "You are an independent reasoning-effort evaluator, not the task executor. Return only the supplied JSON schema.",
      question: "Which supported effort is sufficient for the NEXT generation? Judge remaining reasoning, not vocabulary.",
      state: { model: "synthetic-model", supportedEfforts, originalTask: "synthetic task", latestUserPrompt: "Continue", publicEvidence: [] },
      outputSchema: { type: "object", additionalProperties: false, properties: {
        action: { type: "string", enum: ["recommend", "abstain"] },
        effort: { anyOf: [{ type: "string", enum: supportedEfforts }, { type: "null" }] },
        reason: { type: "string" },
      }, required: ["action", "effort", "reason"] },
    });
    const parse = harness(); parse(turn);
    expect(parse(record("user", "older-evaluator", text))).toMatchObject({ status: "excluded", reason: "no_eligible_text" });
    expect(parse(record("assistant", "older-evaluator-final", JSON.stringify({ action: "recommend", effort: "medium", reason: "Synthetic evidence" }), "final_answer")))
      .toMatchObject({ status: "excluded", reason: "assistant_without_normal_user" });
    expect(parse(record("user", "normal-after-evaluator", "Preserve the actual user request")))
      .toMatchObject({ status: "message", message: { nativeMessageId: "normal-after-evaluator" } });
  });
  it("continues through configuration updates without importing settings or losing message identity", () => {
    const parse = harness(); parse(turn);
    const user = parse(record("user", "user-1", "Preserve my requirement"));
    const update = parse({ type: "response_item", timestamp: at,
      payload: { type: "configuration_update", reasoning: { effort: "xhigh" } } });
    expect(update).toMatchObject({ status: "excluded", reason: "non_conversation_response", state: user.state });
    expect(parse(record("assistant", "final-1", "Done", "final_answer")))
      .toMatchObject({ status: "message", message: { kind: "assistant_final" } });
    expect(parse({ type: "response_item", payload: { type: "future_unknown_update" } }).status).toBe("unknown");
    const internal = harness(); internal(turn);
    internal({ type: "response_item", payload: { type: "configuration_update", reasoning: { effort: "high" } } });
    expect(internal(record("assistant", "internal", "Settings are not a user request", "final_answer")).status).toBe("excluded");
  });
  it("captures a created task's final without promoting its delegation tool output", () => {
    const parse = harness();
    parse({ type: "session_meta", payload: { id: "session-a", source: "vscode", thread_source: "agent_created_thread" } });
    parse(turn);
    expect(parse({ type: "response_item", payload: { type: "function_call_output", name: "create_thread",
      namespace: "codex_app", output: "<codex_delegation><input>Do the work</input></codex_delegation>" } }))
      .toMatchObject({ status: "excluded" });
    expect(parse(record("assistant", "final-1", "The requested work is complete", "final_answer")))
      .toMatchObject({ status: "message", message: { kind: "assistant_final" } });
  });
  it.each(["user", "subagent", "guardian_review", undefined])("does not authorize a final from thread source %s alone", thread_source => {
    const parse = harness();
    parse({ type: "session_meta", payload: { id: "session-a", source: "vscode", thread_source } });
    parse(turn);
    expect(parse(record("assistant", "final-1", "Internal result", "final_answer")))
      .toMatchObject({ status: "excluded", reason: "assistant_without_normal_user" });
  });
  it("still excludes internal title turns in a created task", () => {
    const parse = harness();
    parse({ type: "session_meta", payload: { id: "session-a", source: "vscode", thread_source: "agent_created_thread" } });
    parse(turn);
    parse(record("user", "title-prompt", "You are a helpful assistant. You will be presented with a user prompt, and your job is to provide a short title for a task that will be created from that prompt."));
    expect(parse(record("assistant", "title-answer", "A short title", "final_answer")))
      .toMatchObject({ status: "excluded", reason: "assistant_without_normal_user" });
  });
  it("captures a request and its final after marked browser context without duplicating its display mirror", () => {
    const parse = harness(); parse(turn);
    const body = '\n<in-app-browser-context source="ambient-ui-state">' + "x".repeat(500) + '</in-app-browser-context>\n\n## My request:\nKeep identifiers\n';
    const result = parse(record("user", "mixed-user", body));
    expect(result).toMatchObject({ status: "message", message: { nativeMessageId: "mixed-user", text: "\n## My request:\nKeep identifiers\n" } });
    expect(parse({ type: "event_msg", timestamp: at, payload: { type: "item_completed", turn_id: "turn-a", item: { type: "UserMessage", id: "display-mixed", content: [{ type: "text", text: body }] } } }).status).toBe("excluded");
    expect(parse(record("assistant", "mixed-final", "Done", "final_answer"))).toMatchObject({ status: "message", message: { kind: "assistant_final" } });
    const internal = harness(); internal(turn);
    expect(internal(record("user", "state-only", '<in-app-browser-context source="ambient-ui-state">state</in-app-browser-context>')).status).toBe("excluded");
    expect(internal(record("assistant", "internal-final", "Internal", "final_answer"))).toMatchObject({ status: "excluded", reason: "assistant_without_normal_user" });
  });

  it("proves historical recovery IDs from the original content-part assembly", () => {
    const parse = harness(); parse(turn);
    const raw = record("user", "image-recovery", "original\n");
    raw.payload.content.push({ type: "input_image", text: "" }, { type: "input_text", text: "\n" });
    const result = parse(raw);
    expect(result.status).toBe("message");
    if (result.status !== "message") throw Error("Expected original message");
    const legacyText = "original\n\n\n\n";
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    expect(result.message).toMatchObject({ text: "original\n", legacyRecovery: {
      observationId: "obs_codex_recovery_" + hash(["session-a", "turn-a", "prompt_submit", at, legacyText].join("\n")).slice(0, 32),
      textDigest: hash(legacyText),
    } });
    const plain = parse(record("user", "plain", "original\n"));
    if (plain.status !== "message") throw Error("Expected plain message");
    expect(plain.message).not.toHaveProperty("legacyRecovery");
  });
  it("fingerprints only actual image wrapper triplets while preserving the ordinary user text", () => {
    const parse = harness(); parse(turn);
    const opening = '<image name="one" path="C:/images/one.png">';
    const user = record("user", "image-user", "본문");
    const result = parse({ ...user, payload: { ...user.payload, content: [
      { type: "input_text", text: "본문" }, { type: "input_text", text: opening },
      { type: "input_image", image_url: "data:image/png;base64,aA==" }, { type: "input_text", text: "</image>" },
      { type: "input_text", text: "추가 요청" },
    ] } });
    expect(result).toMatchObject({ status: "message", message: { text: "본문\n추가 요청",
      legacyImageWrappedDigest: createHash("sha256").update(`본문\n${opening}\n\n</image>\n추가 요청`).digest("hex") } });
    const literal = parse(record("user", "literal", 'Explain <image name="one"> in this example'));
    if (literal.status !== "message") throw Error("Expected ordinary text");
    expect(literal.message).not.toHaveProperty("legacyImageWrappedDigest");
  });
  it.each([
    { type: "ImageView", id: "image-tool", path: "private image path" },
    { type: "DynamicToolCall", id: "dynamic-tool", tool: "call", content_items: ["private tool output"] },
    { type: "CollabAgentToolCall", id: "agent-tool", tool: "send_message", agents_states: { child: "private tool output" } },
    { type: "WebSearch", id: "web-tool", query: "private search query", action: {} },
    { type: "HookPrompt", id: "hook-input", fragments: ["private injected context"] },
  ])("keeps completed $type tool activity out of user conversation capture", item => {
    const parse = harness(); parse(turn);
    const result = parse({ type: "event_msg", timestamp: at, payload: { type: "item_completed", turn_id: "turn-a", item } });
    expect(result).toMatchObject({ status: "excluded", reason: "non_conversation_item" });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(parse(record("user", "user-after-tool", "Continue the actual user task")).status).toBe("message");
  });
  it("preserves distinct identical user messages inside one turn and stable replay identity", () => {
    const parse = harness(); parse(turn);
    const a = parse(record("user", "message-a", "진행"));
    const b = parse(record("user", "message-b", "진행"));
    const replay = parse(record("user", "message-a", "진행"));
    expect(a.status).toBe("message"); expect(b.status).toBe("message");
    if (a.status !== "message" || b.status !== "message" || replay.status !== "message") throw Error("missing message");
    expect(a.message.key).not.toBe(b.message.key);
    expect(replay.message.key).toBe(a.message.key);
  });
  it("keeps the final primary message once while excluding its matching completion mirror", () => {
    const parse = harness(); parse(turn); parse(record("user", "u", "Fix parser"));
    expect(parse(record("assistant", "c", "Working", "commentary"))).toMatchObject({ status: "excluded" });
    expect(parse(record("assistant", "f", "Fixed", "final"))).toMatchObject({ status: "message" });
    expect(parse({ type: "event_msg", payload: { type: "task_complete", turn_id: "turn-a", last_agent_message: "Fixed" } }))
      .toMatchObject({ status: "excluded", reason: "completion_duplicate" });
  });
  it("matches Desktop item mirrors before or after the primary records without merging user messages", () => {
    const parse = harness(); parse(turn);
    const item = (type: string, id: string, text: string, phase?: string) => ({ type: "event_msg", payload: {
      type: "item_completed", turn_id: "turn-a", item: { type, id, phase, content: [{ type: type === "UserMessage" ? "text" : "Text", text }] },
    } });
    expect(parse(item("UserMessage", "ui-user-1", "진행")).status).toBe("excluded");
    expect(parse(record("user", "native-user-1", "진행")).status).toBe("message");
    expect(parse(record("user", "native-user-2", "진행")).status).toBe("message");
    expect(parse(item("UserMessage", "ui-user-2", "진행")).status).toBe("excluded");
    expect(parse(item("AgentMessage", "native-final", "Fixed", "final_answer")).status).toBe("excluded");
    expect(parse(record("assistant", "native-final", "Fixed", "final_answer")).status).toBe("message");
    expect(parse({ type: "event_msg", payload: { type: "task_complete", turn_id: "turn-a", last_agent_message: "Fixed" } }).status).toBe("excluded");
  });
  it("detects a missing repeated primary message from the unmatched mirror at turn completion", () => {
    const parse = harness(); parse(turn); parse(record("user", "u", "진행"));
    for (const id of ["item-1", "item-2"]) parse({ type: "event_msg", payload: {
      type: "item_completed", turn_id: "turn-a", item: { type: "UserMessage", id, content: [{ type: "text", text: "진행" }] },
    } });
    expect(parse({ type: "event_msg", payload: { type: "task_complete", turn_id: "turn-a" } }))
      .toMatchObject({ status: "unknown", reason: "completion_has_unmatched_message_mirrors" });
  });

  it.each([true, false])("matches legacy Desktop aliases without changing primary identity (mirror first: %s)", mirrorFirst => {
    const parse = harness(); parse(turn); parse(record("user", "u", "Fix parser"));
    const mirror = { type: "event_msg", payload: { type: "item_completed", turn_id: "turn-a", item: {
      type: "AgentMessage", id: "item-45", phase: "final_answer", content: [{ type: "Text", text: "Fixed" }],
    } } };
    if (mirrorFirst) expect(parse(mirror).status).toBe("excluded");
    expect(parse(record("assistant", "msg_legacy", "Fixed", "final_answer")))
      .toMatchObject({ status: "message", message: { nativeMessageId: "msg_legacy" } });
    if (!mirrorFirst) expect(parse(mirror).status).toBe("excluded");
    expect(parse({ type: "event_msg", payload: { type: "task_complete", turn_id: "turn-a", last_agent_message: "Fixed" } }).status)
      .toBe("excluded");
  });

  it.each([null, "msg_legacy"])("does not reuse one %s final primary for multiple mirror identities", id => {
    const parse = harness(); parse(turn); parse(record("user", "u", "Fix parser"));
    parse(record("assistant", id, "Fixed", "final_answer"));
    for (const mirrorId of ["item-45", "item-63"]) parse({ type: "event_msg", payload: {
      type: "item_completed", turn_id: "turn-a", item: {
        type: "AgentMessage", id: mirrorId, phase: "final_answer", content: [{ type: "Text", text: "Fixed" }],
      },
    } });
    expect(parse({ type: "event_msg", payload: { type: "task_complete", turn_id: "turn-a" } }))
      .toMatchObject({ status: "unknown", reason: "completion_has_unmatched_message_mirrors" });
  });

  it.each([["item-45", "Different"], ["unrelated-id", "Fixed"]])("keeps unmatched final %s/%s pending across turn boundaries", (id, text) => {
    const parse = harness(); parse(turn); parse(record("user", "u", "Fix parser"));
    parse(record("assistant", "msg_legacy", "Fixed", "final_answer"));
    parse({ type: "event_msg", payload: { type: "item_completed", turn_id: "turn-a", item: {
      type: "AgentMessage", id, phase: "final_answer", content: [{ type: "Text", text }],
    } } });
    expect(parse({ type: "event_msg", payload: { type: "task_started", turn_id: "turn-b" } }))
      .toMatchObject({ status: "unknown", reason: "previous_turn_has_unmatched_message_mirrors" });
  });
  it("recognizes linked question-tool displays and image wrappers without collecting tool output or image bytes", () => {
    const parse = harness(); parse(turn);
    const message = record("user", "u", "Explain this image");
    message.payload.content.push({ type: "input_text", text: '<image name="one" path="C:/image.png">' },
      { type: "input_image", text: "not copied image bytes" }, { type: "input_text", text: "</image>" });
    expect(parse(message)).toMatchObject({ status: "message", message: { text: "Explain this image" } });
    expect(parse({ type: "event_msg", payload: { type: "item_completed", turn_id: "turn-a", item: {
      type: "UserMessage", id: "ui-user", content: [{ type: "text", text: "Explain this image" }, { type: "local_image", path: "C:/image.png" }],
    } } }).status).toBe("excluded");
    parse({ type: "response_item", payload: { type: "function_call", name: "request_user_input_async", call_id: "call-question" } });
    expect(parse({ type: "event_msg", payload: { type: "item_completed", turn_id: "turn-a", item: {
      type: "AgentMessage", id: "call-question", phase: "final_answer", content: [{ type: "Text", text: "Question?" }],
    } } })).toMatchObject({ status: "excluded", reason: "user_input_tool_display" });
    expect(parse({ type: "event_msg", payload: { type: "task_complete", turn_id: "turn-a" } }).status).toBe("excluded");
  });
  it("continues a conversation across tool discovery calls and results", () => {
    const parse = harness(); parse(turn); parse(record("user", "u", "Find the previous decision"));
    for (const type of ["tool_search_call", "tool_search_output"]) {
      expect(parse({ type: "response_item", payload: { type, call_id: "discovery", status: "completed", execution: "client" } }))
        .toMatchObject({ status: "excluded", reason: "non_conversation_response" });
    }
    expect(parse(record("assistant", "f", "Found the decision", "final")))
      .toMatchObject({ status: "message", message: { kind: "assistant_final", text: "Found the decision" } });
    expect(parse({ type: "response_item", payload: { type: "unrecognized_conversation_item" } }).status).toBe("unknown");
  });
  it("reports unsupported or missing primary evidence rather than a false completion", () => {
    const parse = harness(); parse(turn); parse(record("user", "u", "Fix parser"));
    for (const value of [record("assistant", "f", "Fixed"),
      { type: "event_msg", payload: { type: "user_message", message: "Fix parser" } },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "turn-a", last_agent_message: "Fixed" } }]) {
      expect(parse(value).status).toBe("unknown");
    }
  });
  it("filters host blocks per content part without losing the actual user request", () => {
    const parse = harness(); parse(turn);
    const input = record("user", "u", "<environment_context>host</environment_context>");
    input.payload.content.push({ type: "input_text", text: "Fix parser" });
    expect(parse(input)).toMatchObject({ status: "message", message: { text: "Fix parser" } });
  });
  it("does not promote ambient-only assistant output or an explicit internal turn after normal work", () => {
    const parse = harness(); parse(turn);
    expect(parse(record("user", "u", "<heartbeat>internal</heartbeat>")).status).toBe("excluded");
    expect(parse(record("assistant", "f", "internal response", "final")).status).toBe("excluded");
    parse(record("user", "normal", "Fix parser"));
    parse({ type: "event_msg", payload: { type: "task_started", turn_id: "turn-b" } });
    parse(record("user", "ambient", "<heartbeat>internal</heartbeat>"));
    expect(parse(record("assistant", "other", "not verified", "final")).status).toBe("excluded");
  });
  it("keeps the main task's final result from a goal continuation without storing its internal prompt", () => {
    const parse = harness(); parse(turn); parse(record("user", "normal", "Finish implementation"));
    parse({ type: "event_msg", payload: { type: "task_started", turn_id: "goal-continuation" } });
    expect(parse(record("user", "internal", '<codex_internal_context source="goal">Continue working</codex_internal_context>')).status).toBe("excluded");
    expect(parse(record("assistant", "goal-result", "Implementation and verification completed", "final_answer")))
      .toMatchObject({ status: "message", message: { kind: "assistant_final" } });
  });
  it("keeps legacy positions distinct and does not substitute wall-clock timestamps", () => {
    const parse = harness(); parse(turn);
    const a = parse(record("user", null, "진행"), 20), b = parse(record("user", null, "진행"), 21);
    if (a.status !== "message" || b.status !== "message") throw Error("missing legacy message");
    expect(a.message.key).not.toBe(b.message.key);
    expect(parse({ ...record("user", "invalid", "request"), timestamp: null })).toMatchObject({ status: "unknown" });
  });
});


describe("plugin mention mirrors", () => {
  const text = "@app-example\nRecall algorithm research";
  const mention = { type: "mention", name: "Exa", path: "plugin://app-example/Search" };
  const mirror = (part: unknown = mention) => ({ type: "event_msg", payload: { type: "item_completed", turn_id: "turn-a",
    item: { type: "UserMessage", id: "mention-display", content: [{ type: "text", text }, part] } } });
  it.each([true, false])("preserves canonical text and matching identity (primary first: %s)", primaryFirst => {
    const parse = harness(); parse(turn);
    if (primaryFirst) expect(parse(record("user", "primary", text)).status).toBe("message");
    expect(parse(mirror())).toMatchObject({ status: "excluded", reason: "user_item_mirror" });
    if (!primaryFirst) expect(parse(record("user", "primary", text)).status).toBe("message");
    expect(parse({type: "event_msg",payload:{type:"task_complete",turn_id:"turn-a"}}).status).toBe("excluded");
    expect(parse({type: "event_msg",payload:{type:"task_started",turn_id:"turn-b"}}).status).toBe("excluded");
    expect(parse(record("user", "next", "Continue")).status).toBe("message");
  });
  it.each([{...mention,path:"https://example.test"},{...mention,name:""},{...mention,path:"plugin://x\n"},
    {...mention,path:12},{type:"future_unknown"}])("fails closed for invalid or unknown mention content %j", part => {
    const parse = harness();parse(turn);parse(record("user","primary",text));
    expect(parse(mirror(part))).toMatchObject({status:"unknown",reason:"unsupported_item_content"});
  });
  it("does not allow metadata to resolve a missing or mismatched canonical original", () => {
    const parse=harness();parse(turn);parse(mirror());
    parse(record("user","wrong","Different content"));
    expect(parse({type:"event_msg",payload:{type:"task_complete",turn_id:"turn-a"}}).status).toBe("unknown");
  });
});

it("excludes incidental native host events and retains normal source identity and inherited eligibility", () => {
 for (const event of ['<external_codex_apps_open_page>{"page_id":null}</external_codex_apps_open_page>', "<external_codex_apps_writing_block_edits>The user manually edited these writing blocks. Treat the following snapshots as the current versions of those blocks, superseding the earlier assistant output.\n[]</external_codex_apps_writing_block_edits>"]) {
  const parse = harness(); parse(turn);
  expect(parse(record("user", "incidental", event))).toMatchObject({ status: "excluded", state: { internalTurn: false, normalUserSeen: false } });
  const normal = "Preserve my actual request";
  expect(parse(record("user", "human", normal))).toMatchObject({ status: "message", message: { text: normal, nativeMessageId: "human" } });
  parse({ type: "event_msg", payload: { type: "task_started", turn_id: "turn-b" } });
  expect(parse(record("user", "next-incidental", event))).toMatchObject({ status: "excluded", state: { internalTurn: false, normalUserSeen: false } });
  const final = "Complete the inherited work";
  expect(parse(record("assistant", "final", final, "final_answer"))).toMatchObject({ status: "message", message: { text: final, kind: "assistant_final" } });
 }
});


describe("native memory citation display mirrors", () => {
  const citation = "<oai-mem-citation>\n<citation_entries>\nrollout_summaries/synthetic.md:1-2|note=[synthetic]\n</citation_entries>\n<rollout_ids>\nsynthetic-thread\n</rollout_ids>\n</oai-mem-citation>";
  const mirror = (text: string, id = "msg_final") => ({ type: "event_msg", payload: { type: "item_completed", turn_id: "turn-a",
    item: { type: "AgentMessage", id, phase: "final_answer", content: [{ type: "Text", text }],
      memory_citation: { entries: [{ path: "rollout_summaries/synthetic.md", lineStart: 1, lineEnd: 2, note: "synthetic" }], rolloutIds: ["synthetic-thread"] } } } });
  const complete = (text: string) => ({ type: "event_msg", payload: { type: "task_complete", turn_id: "turn-a", last_agent_message: text } });
  it.each([true, false])("preserves the full primary and matches its hidden-citation display in either order (%s)", mirrorFirst => {
    const parse = harness(); parse(turn); parse(record("user", "u", "Synthetic request"));
    const text = "Synthetic answer\n\n" + citation;
    if (mirrorFirst) expect(parse(mirror("Synthetic answer\n\n")).status).toBe("excluded");
    expect(parse(record("assistant", "msg_final", text, "final_answer"))).toMatchObject({ status: "message", message: { text } });
    if (!mirrorFirst) expect(parse(mirror("Synthetic answer\n\n")).status).toBe("excluded");
    expect(parse(complete("Synthetic answer\n\n"))).toMatchObject({ status: "excluded", reason: "completion_duplicate" });
  });
  it("does not accept a changed canonical citation under the same native message identity", () => {
    const parse = harness(); parse(turn); parse(record("user", "u", "Synthetic request"));
    expect(parse(record("assistant", "msg_final", "Answer" + citation, "final_answer")).status).toBe("message");
    expect(parse(record("assistant", "msg_final", "Answer" + citation.replace("synthetic.md", "other.md"), "final_answer")))
      .toMatchObject({ status: "unknown", reason: "conflicting_final_message_identity" });
  });
  it.each([true, false])("still rejects a changed visible body (%s)", mirrorFirst => {
    const parse = harness(); parse(turn); parse(record("user", "u", "Synthetic request"));
    if (mirrorFirst) parse(mirror("Changed")); else parse(record("assistant", "msg_final", "Answer" + citation, "final_answer"));
    expect(mirrorFirst ? parse(record("assistant", "msg_final", "Answer" + citation, "final_answer")) : parse(mirror("Changed")))
      .toMatchObject({ status: "unknown", reason: mirrorFirst ? "conflicting_final_message_identity" : "conflicting_final_item_identity" });
  });
  it("keeps unmatched mirror multiplicity despite equal display text", () => {
    const parse = harness(); parse(turn); parse(record("user", "u", "Synthetic request"));
    parse(record("assistant", "msg_final", "Answer" + citation, "final_answer"));
    parse(mirror("Answer", "item-1")); parse(mirror("Answer", "item-2"));
    expect(parse(complete("Answer"))).toMatchObject({ status: "unknown", reason: "completion_has_unmatched_message_mirrors" });
  });
  it("uses literal non-nested native citation boundaries without dropping canonical text", () => {
    const parse = harness(); parse(turn); parse(record("user", "u", "Synthetic request"));
    const text = "A<oai-mem-citation>one</oai-mem-citation>B<oai-mem-citation>unfinished";
    parse(mirror("AB"));
    expect(parse(record("assistant", "msg_final", text, "final_answer"))).toMatchObject({ status: "message", message: { text } });
    expect(parse(complete("AB")).status).toBe("excluded");
  });
  it("does not strip an unrelated or partial opening tag", () => {
    const parse = harness(); parse(turn); parse(record("user", "u", "Synthetic request")); parse(mirror("Answer"));
    expect(parse(record("assistant", "msg_final", "Answer<oai-mem-citation", "final_answer")))
      .toMatchObject({ status: "unknown", reason: "conflicting_final_message_identity" });
  });
});

describe("progress tool display provenance", () => {
  const call = (id: string, text: string, extra = {}) => ({type:"response_item", payload:{
    type:"function_call", name:"send_message_to_user_async", call_id:id, arguments:JSON.stringify({message:text}), ...extra,
  }});
  const display = (id: string, text: string, extra = {}) => ({type:"event_msg",payload:{type:"item_completed",turn_id:"turn-a",
    item:{type:"AgentMessage",phase:"final_answer",id,content:[{type:"Text",text}],...extra}}});
  const done = (last: string) => ({type:"event_msg",payload:{type:"task_complete",turn_id:"turn-a",last_agent_message:last}});
  function normal() {const parse=harness();parse(turn);parse(record("user","u","A synthetic request."));return parse;}

  it("excludes only the progress item and preserves a genuine final even with identical words", () => {
    const parse=normal(), text="Synthetic progress.";
    const prior=parse(call("call_A",text)).state;
    expect(JSON.stringify(prior)).not.toContain(text);
    expect(parse(display("call_A",text))).toMatchObject({status:"excluded",reason:"progress_tool_display"});
    parse({type:"response_item",payload:{type:"function_call_output",call_id:"call_A",output:"ok"}});
    expect(parse(record("assistant","msg_real",text,"final_answer"))).toMatchObject({status:"message",message:{nativeMessageId:"msg_real",text}});
    expect(parse(display("msg_real",text))).toMatchObject({reason:"final_item_mirror"});
    expect(parse(done(text))).toMatchObject({status:"excluded",reason:"completion_duplicate"});
    expect(prior.finalMirrors).toEqual([]);
  });
  it.each([
    ["another call",call("call_B","Working"),display("call_A","Working")],
    ["another tool",call("call_A","Working",{name:"another_tool"}),display("call_A","Working")],
    ["another namespace",call("call_A","Working",{namespace:"another"}),display("call_A","Working")],
    ["changed text",call("call_A","Working"),display("call_A","Working ")],
    ["malformed arguments",call("call_A","Working",{arguments:"{"}),display("call_A","Working")],
    ["extra arguments",call("call_A","Working",{arguments:'{"message":"Working","extra":true}'}),display("call_A","Working")],
    ["private text with same redaction",call("call_A","<private>fixture A</private>"),display("call_A","<private>fixture B</private>")],
    ["mixed content",call("call_A","Working"),display("call_A","Working",{content:[{type:"Text",text:"Working"},{type:"image"}]})],
  ])("keeps the original missing-primary check for %s", (_name, fn, item) => {
    const parse=normal();parse(fn);expect(parse(item)).toMatchObject({reason:"final_item_mirror"});
    expect(parse(done(""))).toMatchObject({status:"unknown",reason:"completion_has_unmatched_message_mirrors"});
  });
  it("keeps one proof on an identical retry and stops before a conflicting reuse of that call ID", () => {
    const parse=normal(), first=parse(call("call_A","First")).state;
    const repeat=parse(call("call_A","First")).state;
    expect(repeat).toEqual(first);
    expect(parse(call("call_A","Changed"))).toMatchObject({status:"unknown",reason:"conflicting_progress_tool_call_identity",state:repeat});
  });
  it("preserves a final display conflict when a later tool reuses its ID", () => {
    const parse = normal();
    parse(display("call_A", "Real final"));
    parse(call("call_A", "Progress"));
    expect(parse(display("call_A", "Progress"))).toMatchObject({
      status: "unknown", reason: "conflicting_final_item_identity",
    });
  });

  it("detects a canonical final and progress call sharing an ID in either order", () => {
    const parse = normal();
    parse(call("call_A", "Progress"));
    parse(display("call_A", "Progress"));
    expect(parse(record("assistant", "call_A", "Real final", "final_answer"))).toMatchObject({
      status: "unknown", reason: "conflicting_final_message_identity",
    });
    const reverse = normal();
    reverse(record("assistant", "call_A", "Real final", "final_answer"));
    expect(reverse(call("call_A", "Progress"))).toMatchObject({
      status: "unknown", reason: "conflicting_progress_tool_call_identity",
    });
  });

  it("keeps evidence scoped to the turn and leaves earlier unmatched items pending", () => {
    const parse=normal();
    parse(display("call_early","Synthetic progress."));parse(call("call_early","Synthetic progress."));
    expect(parse(done(""))).toMatchObject({status:"unknown",reason:"completion_has_unmatched_message_mirrors"});
    const next=normal();next(call("call_A","Previous"));
    next({type:"event_msg",payload:{type:"task_started",turn_id:"turn-b"}});
    const later=display("call_A","Previous");later.payload.turn_id="turn-b";
    expect(next(later)).toMatchObject({reason:"final_item_mirror"});
  });
});
