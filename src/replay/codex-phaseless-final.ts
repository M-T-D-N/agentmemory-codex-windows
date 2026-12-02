import type { CodexSourceFile } from "../functions/codex-source-segments.js";
import { previousRows } from "./codex-progress-cursor.js";
import { codexTextDigest, parseCodexRecord, type CodexNativeMessage, type CodexParseState } from "./codex-record.js";
import { parseCodexRecordWithHolds } from "./codex-source-hold.js";

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
type Context = Parameters<typeof parseCodexRecord>[1];
type Options = Parameters<typeof parseCodexRecordWithHolds>[3];
export const phaseProofByteLimit = 1024 * 1024;

function singleText(value: unknown, type: string) {
  if (!Array.isArray(value) || value.length !== 1) return;
  const part = record(value[0]);
  if (!part || part.type !== type || typeof part.text !== "string" || !part.text.trim()) return;
  for (const key of Object.keys(part)) {
    if (key === "type" || key === "text") continue;
    if (type !== "output_text" || (key !== "annotations" && key !== "logprobs") ||
        !Array.isArray(part[key]) || part[key].length !== 0) return;
  }
  return part.text;
}

interface PendingFinal {
  start: Context;
  turnId: string;
  id: string;
  text: string;
  state: CodexParseState;
  initial: CodexParseState;
  message?: CodexNativeMessage;
  unselected?: NonNullable<CodexNativeMessage["phaseSelection"]>["unselected"];
  bridge?: ToolBridge;
  lastTelemetry?: "usage" | "count";
  excluded: string[];
}

// A phase-less native display is ambiguous even when its primary matches it.
// The window keeps the original cursor and publishes nothing until the terminal
// record authenticates these same bytes. No proof text enters any checkpoint.
export function beginPhaselessFinal(value: unknown, start: Context, prior: CodexParseState): PendingFinal | undefined {
  if (!prior.turnId || !prior.normalUserSeen || !prior.userMessages.length || prior.internalTurn ||
      prior.finalMessages.length || prior.finalMirrors.length) return;
  const row = record(value), p = record(row?.payload), item = record(p?.item);
  if (row?.type !== "event_msg" || p?.type !== "item_completed" || p.turn_id !== prior.turnId ||
      (Object.hasOwn(p, "thread_id") && p.thread_id !== start.sessionId) || item?.type !== "AgentMessage" ||
      Object.keys(item).length !== 3 || ["phase", "channel", "recipient", "end_turn"].some(key => Object.hasOwn(p, key)) || typeof item.id !== "string" || !/^msg_[a-f0-9]{32}$/.test(item.id)) return;
  const text = singleText(item.content, "Text");
  if (text === undefined) return;
  const mirror = parseCodexRecord({ ...row, payload: { ...p, item: { ...item, phase: "final_answer" } } }, start, prior);
  if (mirror.status !== "excluded" || mirror.reason !== "final_item_mirror") return;
  return { start, turnId: prior.turnId, id: item.id, text, initial: prior, state: mirror.state, excluded: [mirror.reason] };
}

type ToolBridge = {
  callId: string;
  tool: string;
  arguments: string;
  callItemId: string;
  outputId?: string;
  displayTexts?: string[];
  next: "usage" | "display" | "output" | "count" | "assistant";
};

const exactFields = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

const identity = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 512 && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);

function textParts(value: unknown, type: "text" | "input_text"): string[] | undefined {
  if (!Array.isArray(value) || !value.length) return;
  const texts: string[] = [];
  for (const part of value) {
    const p = record(part);
    if (!p || !exactFields(p, ["type", "text"]) || p.type !== type || typeof p.text !== "string") return;
    texts.push(p.text);
  }
  return texts;
}

function noRetainedSource(row: Record<string, unknown>) {
  if (!Object.hasOwn(row, "metadata")) return true;
  const meta = record(row.metadata);
  return !!meta && !Object.hasOwn(meta, "retained_source");
}

function sameArguments(wire: string, shown: unknown) {
  if (!record(shown)) return false;
  try {
    return JSON.stringify(shown) === wire;
  } catch { return false; }
}

function completedToolTexts(item: Record<string, unknown>, args: string) {
  const duration = record(item.duration), result = record(item.result), meta = record(result?._meta);
  if (!identity(item.server) || !sameArguments(args, item.arguments) || !duration ||
      !exactFields(duration, ["secs", "nanos"]) || !whole(duration.secs) || !whole(duration.nanos) || duration.nanos >= 1e9 ||
      !result || !exactFields(result, ["_meta", "content", "isError"]) || result.isError !== false || !meta ||
      Object.keys(meta).length !== 1 || !Object.values(meta).every(v => typeof v === "string")) return;
  return textParts(result.content, "text");
}

const whole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

// Codex core tools/context.rs prepends the elapsed wall-time header independently
// of the displayed MCP duration. Remaining input_text parts must match in full.
function matchesRenderedOutput(output: unknown, display: string[] | undefined) {
  const parts = textParts(output, "input_text");
  return !!parts && !!display && parts.length === display.length + 1 &&
    /^Wall time: (?:0|[1-9][0-9]{0,19})\.[0-9]{4} seconds\nOutput:$/.test(parts[0]!) &&
    display.every((text, index) => parts[index + 1] === text);
}

// Only one completed MCP round may separate the two phase-less pairs. Parse
// every tool and telemetry record normally, with no speculative final in state.
function beginToolRound(frame: PendingFinal, row: Record<string, unknown>, p: Record<string, unknown>, context: Context) {
  const internal = record(p.internal_chat_message_metadata_passthrough);
  if (!frame.message || frame.unselected || frame.excluded.length !== 1 || row.type !== "response_item" ||
      !exactFields(p, ["arguments", "call_id", "id", "internal_chat_message_metadata_passthrough", "name", "namespace", "status", "type"]) ||
      p.type !== "function_call" || p.status !== "completed" || !identity(p.namespace) || !identity(p.id) || !/^fc_[0-9a-f]{32}$/.test(p.id) ||
      !identity(p.name) || typeof p.arguments !== "string" ||
      !identity(p.call_id) || !/^call_[A-Za-z0-9_-]+$/.test(p.call_id) ||
      !noRetainedSource(row) || !internal || !exactFields(internal, ["turn_id"]) || internal.turn_id !== frame.turnId) return;
  const parsed = parseCodexRecord(row, context, frame.initial);
  if (parsed.status !== "excluded" || parsed.reason !== "non_conversation_response" ||
      parsed.state.userInputToolIds.includes(p.call_id) || parsed.state.progressToolCalls?.some(proof => proof.id === p.call_id)) return;
  const message = frame.message;
  frame.unselected = { nativeMessageId: frame.id, key: message.key, textDigest: codexTextDigest(message.text),
    timestamp: message.timestamp, ordinal: message.ordinal, byteOffset: message.byteOffset,
    displayOrdinal: frame.start.ordinal, displayByteOffset: frame.start.byteOffset };
  frame.bridge = { callId: p.call_id, tool: p.name, arguments: p.arguments, callItemId: p.id, next: "usage" };
  frame.excluded = ["unselected_assistant_display", "unselected_assistant_primary", parsed.reason];
  frame.state = parsed.state;
  return { done: false } as const;
}

function advanceToolRound(frame: PendingFinal, row: Record<string, unknown>, p: Record<string, unknown>, context: Context) {
  const bridge = frame.bridge!;
  if (bridge.next === "assistant") {
    const next = beginPhaselessFinal(row, context, frame.state);
    if (!next || next.id === frame.id || next.id === bridge.outputId || next.text === frame.text) return;
    frame.id = next.id;
    frame.text = next.text;
    frame.state = next.state;
    frame.message = undefined;
    frame.bridge = undefined;
    frame.excluded.push(...next.excluded);
    return { done: false } as const;
  }
  let expected: string, next: ToolBridge["next"];
  switch (bridge.next) {
    case "usage":
      if (row.type !== "token_usage_record") return;
      expected = "host_telemetry"; next = "display"; break;
    case "display": {
      const item = record(p.item);
      if (row.type !== "event_msg" || p.type !== "item_completed" || p.turn_id !== frame.turnId ||
          !exactFields(p, ["type", "item", "thread_id", "turn_id", "started_at_ms", "completed_at_ms"]) ||
          p.thread_id !== context.sessionId || !whole(p.started_at_ms) || !whole(p.completed_at_ms) || p.completed_at_ms < p.started_at_ms ||
          !noRetainedSource(row) || item?.type !== "McpToolCall" || item.status !== "completed" || item.id !== bridge.callId ||
          item.tool !== bridge.tool || !exactFields(item, ["arguments", "duration", "id", "result", "server", "status", "tool", "type"])) return;
      bridge.displayTexts = completedToolTexts(item, bridge.arguments);
      if (!bridge.displayTexts) return;
      expected = "non_conversation_item"; next = "output"; break;
    }
    case "output": {
      const internal = record(p.internal_chat_message_metadata_passthrough);
      if (row.type !== "response_item" || p.type !== "function_call_output" || p.call_id !== bridge.callId ||
          !exactFields(p, ["call_id", "id", "internal_chat_message_metadata_passthrough", "output", "type"]) ||
          !identity(p.id) || [bridge.callId, bridge.callItemId, frame.id].includes(p.id) || !noRetainedSource(row) ||
          !internal || !exactFields(internal, ["turn_id", "create_time"]) || internal.turn_id !== frame.turnId ||
          !Number.isFinite(internal.create_time) || !matchesRenderedOutput(p.output, bridge.displayTexts)) return;
      bridge.outputId = p.id;
      expected = "non_conversation_response"; next = "count"; break;
    }
    case "count":
      if (row.type !== "event_msg" || p.type !== "token_count") return;
      expected = "non_conversation_event"; next = "assistant"; break;
  }
  const parsed = parseCodexRecord(row, context, frame.state);
  if (parsed.status !== "excluded" || parsed.reason !== expected) return;
  frame.state = parsed.state;
  frame.excluded.push(parsed.reason);
  bridge.next = next;
  return { done: false } as const;
}

export function advancePhaselessFinal(frame: PendingFinal, value: unknown, context: Context, options: Options) {
  const row = record(value), p = record(row?.payload);
  if (!row || !p || (p.turn_id !== undefined && p.turn_id !== frame.turnId)) return;
  if (frame.bridge) return advanceToolRound(frame, row, p, context);
  if (p.type === "function_call") return beginToolRound(frame, row, p, context);
  if (!frame.message) {
    const retained = record(record(record(row.metadata)?.retained_source)?.id);
    const internal = record(p.internal_chat_message_metadata_passthrough);
    if (row.type !== "response_item" || p.type !== "message" || p.role !== "assistant" || p.id !== frame.id ||
        p.status !== "completed" || Object.keys(p).length !== 6 || !internal || Object.keys(internal).length !== 2 ||
        !Array.isArray(internal.content_item_kinds) || internal.content_item_kinds.length !== 1 ||
        internal.content_item_kinds[0] !== "unknown" || retained?.role !== "assistant" ||
        retained.message_id !== frame.id || retained.turn_id !== frame.turnId || internal.turn_id !== frame.turnId ||
        singleText(p.content, "output_text") !== frame.text) return;
    const canonical = parseCodexRecord({ ...row, payload: { ...p, phase: "final_answer" } }, context, frame.state);
    if (canonical.status !== "message" || canonical.message.kind !== "assistant_final" || canonical.message.nativeMessageId !== frame.id) return;
    if (frame.unselected && frame.unselected.textDigest === codexTextDigest(canonical.message.text)) return;
    frame.state = canonical.state;
    frame.message = canonical.message;
    return { done: false } as const;
  }
  if (row.type === "event_msg" && p.type === "task_complete") {
    if (p.turn_id !== frame.turnId || p.last_agent_message !== frame.text) return;
    const complete = parseCodexRecordWithHolds(value, context, frame.state, options);
    if (complete.result.status !== "excluded" || complete.result.reason !== "completion_duplicate") return;
    if (frame.unselected) frame.message.phaseSelection = {
      unselected: frame.unselected, completionOrdinal: context.ordinal, completionByteOffset: context.byteOffset,
    };
    frame.excluded.push(complete.result.reason);
    return { done: true, state: complete.result.state, message: frame.message, holds: complete.holds } as const;
  }
  // Only these two known inert records may intervene, at most once in wire order.
  if (!(row.type === "token_usage_record" && !frame.lastTelemetry) &&
      !(row.type === "event_msg" && p.type === "token_count" && frame.lastTelemetry !== "count")) return;
  const ignored = parseCodexRecord(value, context, frame.state);
  if (ignored.status !== "excluded" || ignored.reason !== (row.type === "token_usage_record" ? "host_telemetry" : "non_conversation_event")) return;
  frame.lastTelemetry = row.type === "token_usage_record" ? "usage" : "count";
  frame.excluded.push(ignored.reason);
  frame.state = ignored.state;
  return { done: false } as const;
}

// Old checkpoints retain turnId/normalUserSeen across aborts and completions.
// Reuse the bounded, same-handle reverse reader to prove an unclosed user turn.
export async function hasOpenUserTurn(file: CodexSourceFile, offset: number, turnId: string) {
  let sawUser = false, scanned = 0;
  for await (const value of previousRows(file, offset, 8 * 1024 * 1024)) {
    const row = record(value), p = record(row?.payload);
    if (!row || !p || ++scanned > 512 || (p.turn_id !== undefined && p.turn_id !== turnId)) return false;
    if (row.type === "response_item") {
      const internal = record(p.internal_chat_message_metadata_passthrough);
      const retained = record(record(record(row.metadata)?.retained_source)?.id);
      if ((Object.hasOwn(p, "internal_chat_message_metadata_passthrough") && !internal) ||
          (internal?.turn_id !== undefined && internal.turn_id !== turnId) ||
          (retained?.turn_id !== undefined && retained.turn_id !== turnId)) return false;
      if (p.type === "message" && p.role === "user") sawUser = true;
    }
    if (row.type === "event_msg" && p.type === "task_started") return sawUser && p.turn_id === turnId;
    if (row.type === "session_meta" || (row.type === "event_msg" && (p.type === "turn_aborted" || p.type === "task_complete"))) return false;
  }
  return false;
}
