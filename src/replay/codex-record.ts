import { createHash } from "node:crypto";
import { isCodexApprovalReviewText, isCodexInternalAmbientText, isIncidentalCodexHostEvent, stripCodexAmbientUiBlocks } from "../functions/observation-visibility.js";
import { stripPrivateData } from "../functions/privacy.js";
import { historicalPrivacyDigest, type HistoricalPrivacyDigest } from "./codex-historical-privacy.js";
import { matchesCodexDesktopForkEnvelope } from "./codex-fork-envelope.js";
import { canonicalCodexCwd } from "../functions/codex-source-identity.js";

export interface CodexParseState {
  turnId: string | null;
  cwd?: string;
  normalUserSeen: boolean;
  normalSessionSeen: boolean;
  internalTurn: boolean;
  finalDigests: string[];
  userMessages: Array<{ key: string; digest: string; imageReadFailureDisplay?: { digest: string; path: string } }>;
  userMirrors: Array<{ id: string; digest: string; localImagePaths?: string[]; sourceLocation?: { ordinal: number; byteOffset: number; recordDigest: string } }>;
  finalMessages: Array<{ id: string | null; digest: string; displayDigest?: string }>;
  finalMirrors: Array<{ id: string; digest: string }>;
  userInputToolIds: string[];
  progressToolCalls?: ProgressDisplay[];
}

export interface CodexNativeMessage {
  key: string;
  sessionId: string;
  nativeMessageId: string | null;
  turnId: string | null;
  kind: "user" | "assistant_final";
  timestamp: string;
  ordinal: number;
  byteOffset: number;
  text: string;
  historicalPrivacy?: HistoricalPrivacyDigest;
  imageReadFailureDisplay?: { digest: string; path: string };
  legacyImageWrappedDigest?: string;
  legacyRecovery?: { observationId: string; textDigest: string };
  legacyExcludedReason?: "assistant_without_normal_user";
  // Reproducible from the original source on audit. The unselected response
  // is a source locator only and never becomes an observation or legacy final.
  phaseSelection?: {
    unselected: { nativeMessageId: string; key: string; textDigest: string; timestamp: string; ordinal: number; byteOffset: number;
      displayOrdinal: number; displayByteOffset: number };
    completionOrdinal: number; completionByteOffset: number;
  };
}

export type CodexRecordResult =
  | { status: "message"; message: CodexNativeMessage; state: CodexParseState }
  | { status: "excluded"; reason: string; state: CodexParseState; legacyMessage?: CodexNativeMessage;
      legacyUserItem?: { turnId: string; id: string; textDigest: string; localImagePaths?: string[] } }
  | { status: "unknown"; reason: string; state: CodexParseState };

const ignoredResponseTypes = new Set(["reasoning", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output", "local_shell_call", "web_search_call", "tool_search_call", "tool_search_output", "image_generation_call", "compaction", "agent_message", "configuration_update"]);
const ignoredEvents = new Set(["token_count", "agent_reasoning", "context_compacted", "entered_review_mode", "exited_review_mode", "warning", "error", "session_configured", "thread_settings_applied", "thread_goal_updated"]);
const ignoredItems = new Set(["FunctionCallOutput", "CommandExecution", "Reasoning", "Extension", "McpToolCall", "DynamicToolCall", "ContextCompaction", "SubAgentActivity", "CollabAgentToolCall", "ImageView", "FileChange", "WebSearch", "HookPrompt"]);
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export { digest as codexTextDigest };
const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const identity = (value: unknown): value is string => typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 512;


type ProgressDisplay = { id: string; digest: string };
const progressId = (id: unknown): id is string => identity(id) && /^call_[A-Za-z0-9_-]+$/.test(id);

function progressProof(id: unknown, text: unknown): ProgressDisplay | null {
  // Redaction can collapse distinct private strings. Keep neither a weak match nor a secret fingerprint.
  return progressId(id) && typeof text === "string" && text.trim() && stripPrivateData(text) === text
    ? { id, digest: digest(text) } : null;
}

export function codexProgressToolCall(payload: Record<string, unknown>): ProgressDisplay | null {
  if (payload.type !== "function_call" || payload.name !== "send_message_to_user_async" ||
      payload.namespace != null || !progressId(payload.call_id) || typeof payload.arguments !== "string") return null;
  let args: Record<string, unknown> | null;
  try { args = asRecord(JSON.parse(payload.arguments)); }
  catch { return null; }
  return args && Object.keys(args).length === 1 ? progressProof(payload.call_id, args.message) : null;
}

export function codexProgressDisplay(item: Record<string, unknown>): ProgressDisplay | null {
  if (item.type !== "AgentMessage" || item.phase !== "final_answer" || !progressId(item.id) ||
      !Array.isArray(item.content) || item.content.length !== 1) return null;
  const part = asRecord(item.content[0]);
  return part && (part.type === "Text" || part.type === "text") && Object.keys(part).length === 2
    ? progressProof(item.id, part.text) : null;
}

export function validCodexProgressCalls(value: unknown): boolean {
  if (value === undefined) return true; // Checkpoints predating progress display proofs.
  if (!Array.isArray(value) || value.length > 128) return false;
  const ids = new Set<string>();
  return value.every(entry => {
    const row = asRecord(entry);
    if (!row || !progressId(row.id) || ids.has(row.id) || typeof row.digest !== "string" ||
        !/^[a-f0-9]{64}$/.test(row.digest) || Object.keys(row).length !== 2) return false;
    ids.add(row.id);
    return true;
  });
}

export function initialCodexParseState(normalSessionSeen = false): CodexParseState {
  return { turnId: null, normalUserSeen: false, normalSessionSeen, internalTurn: false,
    finalDigests: [], userMessages: [], userMirrors: [], finalMessages: [], finalMirrors: [], userInputToolIds: [] };
}

function isInternalTurnInstruction(text: string): boolean {
  if (isIncidentalCodexHostEvent(text)) return false;
  if (isCodexApprovalReviewText(text)) return true;
  if (!isCodexInternalAmbientText(text)) return false;
  if (/^\s*<codex_internal_context\b[^>]*\bsource=["']goal["']/i.test(text)) return false;
  return !/^\s*(?:# agents\.md instructions|# response annotations:|<(?:environment_context|recommended_plugins|app-context|skills_instructions|apps_instructions|plugins_instructions|collaboration_mode|permissions instructions|agentmemory-curation|in-app-browser-context|codex_delegation|subagent_notification|turn_aborted)\b)/i.test(text);
}

const eligibleFinal = (state: CodexParseState) => state.normalUserSeen || (state.normalSessionSeen && !state.internalTurn);

export function unmatchedCodexUserMirrors(state: CodexParseState): CodexParseState["userMirrors"] {
  const owners = new Map<number, number>();
  const candidates = state.userMirrors.map(mirror => state.userMessages.flatMap((message, index) =>
    message.digest === mirror.digest ? [index] : []).concat(state.userMessages.flatMap((message, index) =>
    message.digest !== mirror.digest && message.imageReadFailureDisplay?.digest === mirror.digest &&
    mirror.localImagePaths?.includes(message.imageReadFailureDisplay.path) ? [index] : [])));
  const assign = (mirror: number, visited: Set<number>): boolean => {
    for (const index of candidates[mirror]!) {
      if (visited.has(index)) continue;
      visited.add(index);
      const owner = owners.get(index);
      if (owner === undefined || assign(owner, visited)) { owners.set(index, mirror); return true; }
    }
    return false;
  };
  return state.userMirrors.filter((_, index) => !assign(index, new Set()));
}

// Native item_completed/task_complete omit these literal hidden citation blocks.
// Keep the canonical response text and digest intact; compare only the display mirror.
export const codexAssistantDisplayDigest = (text: string) => digest(text.replace(/<oai-mem-citation>[\s\S]*?(?:<\/oai-mem-citation>|$)/g, ""));
const finalDisplayDigest = (message: CodexParseState["finalMessages"][number]) => message.displayDigest ?? message.digest;

function imageReadFailureDisplay(content: unknown[]): { digest: string; path: string } | undefined {
  if (content.length !== 2) return;
  const original = asRecord(content[0]), diagnostic = asRecord(content[1]);
  if (original?.type !== "input_text" || typeof original.text !== "string" ||
      diagnostic?.type !== "input_text" || typeof diagnostic.text !== "string") return;
  const match = /^Codex could not read the local image at `([^`\r\n]{1,2048})`: [^\r\n]+ \(os error \d+\)$/.exec(diagnostic.text);
  if (!match || !original.text.startsWith("\n# Files mentioned by the user:\n") ||
      !original.text.includes("\n## My request:\n")) return;
  const path = match[1]!;
  const lines = original.text.split(/\r?\n/);
  if (!lines.some((line, index) => /^## [^\r\n]+: /.test(line) && line.endsWith(": " + path) && lines[index + 1] === "Image attachment: true")) return;
  const text = codexUserText(original.text);
  return text === null ? undefined : { digest: digest(text), path };
}

export function pendingCodexMirrors(state: CodexParseState): boolean {
  if (unmatchedCodexUserMirrors(state).length) return true;
  const unmatchedMessages = [...state.finalMessages];
  const unmatchedMirrors = state.finalMirrors.filter(mirror => {
    const index = unmatchedMessages.findIndex(message => message.id === mirror.id && finalDisplayDigest(message) === mirror.digest);
    if (index < 0) return true;
    unmatchedMessages.splice(index, 1);
    return false;
  });
  return unmatchedMirrors.some(mirror => {
    const index = unmatchedMessages.findIndex(message => finalDisplayDigest(message) === mirror.digest &&
      (message.id === null || (/^item-\d+$/.test(mirror.id) && /^msg_/.test(message.id))));
    if (index < 0) return true;
    unmatchedMessages.splice(index, 1);
    return false;
  });
}

function codexUserContent(value: string): string | null {
  if (isCodexInternalAmbientText(value) || isCodexApprovalReviewText(value)) return null;
  const text = stripCodexAmbientUiBlocks(value);
  if (!text.trim() || isCodexInternalAmbientText(text) || isCodexApprovalReviewText(text)) return null;
  return text;
}
export function codexUserText(value: string): string | null {
  const text = codexUserContent(value);
  return text === null ? null : stripPrivateData(text);
}

export function parseCodexRecord(
  value: unknown,
  context: { sessionId: string; ordinal: number; byteOffset: number; includeExcludedMessages?: boolean; desktopUserFork?: { parentId: string; wireOrdinal: number } },
  prior: CodexParseState,
): CodexRecordResult {
  const state = { ...prior, finalDigests: [...prior.finalDigests], userMessages: [...prior.userMessages], userMirrors: [...prior.userMirrors],
    finalMessages: [...prior.finalMessages], finalMirrors: [...prior.finalMirrors], userInputToolIds: [...prior.userInputToolIds] };
  const excluded = (reason: string): CodexRecordResult => ({ status: "excluded", reason, state });
  const unknown = (reason: string): CodexRecordResult => ({ status: "unknown", reason, state: prior });
  if (!identity(context.sessionId) || !Number.isSafeInteger(context.ordinal) || context.ordinal < 1 ||
      !Number.isSafeInteger(context.byteOffset) || context.byteOffset < 0) return unknown("invalid_source_location");
  const row = asRecord(value), payload = asRecord(row?.payload);
  if (!row || !payload) return unknown("invalid_record_envelope");
  if (row.type === "session_meta") {
    if (context.ordinal !== 1 || payload.id !== context.sessionId) return unknown("unexpected_session_header");
    // Created tasks receive their initial request as a delegation tool result,
    // rather than a user message. Keep that payload out of conversation text.
    if (payload.thread_source === "agent_created_thread" && ["cli", "vscode"].includes(String(payload.source))) {
      state.normalSessionSeen = true;
    }
    return excluded("verified_session_header");
  }
  if (row.type === "turn_context") {
    if (!identity(payload.turn_id)) return unknown("missing_turn_identity");
    if (state.turnId === null) state.turnId = payload.turn_id;
    if (state.turnId !== payload.turn_id) return unknown("turn_context_mismatch");
    if (payload.cwd !== undefined) {
      if (typeof payload.cwd !== "string") return unknown("invalid_turn_cwd");
      try { state.cwd = canonicalCodexCwd(payload.cwd); }
      catch { return unknown("invalid_turn_cwd"); }
    }
    return excluded("turn_context");
  }
  if (row.type === "compacted") return excluded("compaction_metadata");
  if (row.type === "world_state" && typeof payload.full === "boolean" && asRecord(payload.state)) return excluded("host_world_state");
  if (["token_usage_record", "inter_agent_communication_metadata"].includes(String(row.type))) return excluded("host_telemetry");
  if (row.type === "event_msg") {
    if (payload.type === "task_started") {
      if (!identity(payload.turn_id)) return unknown("missing_turn_identity");
      if (payload.turn_id !== state.turnId) {
        if (pendingCodexMirrors(state)) return unknown("previous_turn_has_unmatched_message_mirrors");
        state.turnId = payload.turn_id; state.normalUserSeen = false; state.finalDigests = [];
        state.internalTurn = false;
        state.userMessages = []; state.userMirrors = [];
        state.finalMessages = []; state.finalMirrors = [];
        state.userInputToolIds = [];
        delete state.progressToolCalls;
      }
      return excluded("turn_started");
    }
    if (payload.type === "task_complete") {
      if (payload.turn_id !== state.turnId) return unknown("completion_turn_mismatch");
      if (pendingCodexMirrors(state)) return unknown("completion_has_unmatched_message_mirrors");
      const completedDigest = typeof payload.last_agent_message === "string" && payload.last_agent_message.trim()
        ? digest(stripPrivateData(payload.last_agent_message)) : null;
      if (eligibleFinal(state) && completedDigest && !state.finalDigests.includes(completedDigest) &&
          !state.finalMessages.some(message => message.displayDigest === completedDigest)) {
        return unknown("completion_without_matching_final_message");
      }
      return excluded("completion_duplicate");
    }
    if (payload.type === "item_completed") {
      const item = asRecord(payload.item);
      if (!item) return unknown("invalid_completed_item");
      if (ignoredItems.has(String(item.type))) return excluded("non_conversation_item");
      if (item.type !== "UserMessage" && item.type !== "AgentMessage") return unknown("unsupported_completed_item");
      if (item.type === "AgentMessage" && typeof item.id === "string" && state.userInputToolIds.includes(item.id)) return excluded("user_input_tool_display");
      if (item.type === "AgentMessage" && ["analysis", "commentary", "summary"].includes(String(item.phase))) return excluded("non_final_assistant_item");
      if (item.type === "AgentMessage" && !["final", "final_answer"].includes(String(item.phase))) return unknown("unclassified_assistant_item_phase");
      if (payload.turn_id !== state.turnId || !identity(item.id) || !Array.isArray(item.content)) return unknown("invalid_conversation_item");
      const parts: string[] = [];
      for (const rawPart of item.content) {
        const part = asRecord(rawPart);
        if (!part) return unknown("invalid_item_content");
        if (["input_image", "image", "image_url", "localImage", "local_image"].includes(String(part.type))) continue;
        if (item.type === "UserMessage" && part.type === "mention" &&
            identity(part.name) && typeof part.path === "string" && part.path.length <= 2048 &&
            /^plugin:\/\/[^\s\u0000-\u001f]+$/u.test(part.path)) continue;
        if (!["Text", "text", "input_text", "output_text"].includes(String(part.type)) || typeof part.text !== "string") return unknown("unsupported_item_content");
        const text = item.type === "UserMessage" ? codexUserText(part.text) : stripPrivateData(part.text);
        if (text !== null && text.trim()) parts.push(text);
      }
      if (parts.length === 0 || (item.type === "AgentMessage" && !eligibleFinal(state))) return excluded("ineligible_conversation_mirror");
      const fingerprint = digest(parts.join("\n"));
      if (item.type === "AgentMessage") {
        const existing = state.finalMirrors.find(mirror => mirror.id === item.id);
        const primary = state.finalMessages.find(message => message.id === item.id);
        if ((existing && existing.digest !== fingerprint) || (primary && finalDisplayDigest(primary) !== fingerprint)) return unknown("conflicting_final_item_identity");
        if (!existing && !primary && state.progressToolCalls?.length) {
          const shown = codexProgressDisplay(item);
          if (shown && state.progressToolCalls.some(call => call.id === shown.id && call.digest === shown.digest)) {
            return excluded("progress_tool_display");
          }
        }
        if (!existing) {
          if (state.finalMirrors.length >= 128) return unknown("excessive_final_items_in_turn");
          state.finalMirrors.push({ id: item.id, digest: fingerprint });
        }
        return excluded("final_item_mirror");
      }
      const existing = state.userMirrors.find(mirror => mirror.id === item.id);
      if (existing) return existing.digest === fingerprint ? excluded("verified_user_item_mirror") : unknown("conflicting_user_item_identity");
      if (state.userMirrors.length >= 256) return unknown("excessive_user_items_in_turn");
      const localImagePaths = item.content.flatMap(raw => {
        const part = asRecord(raw);
        return part?.type === "local_image" && typeof part.path === "string" && part.path.length > 0 &&
          part.path.length <= 2048 && !/[\r\n\0]/.test(part.path) ? [part.path] : [];
      });
      if (localImagePaths.length > 16) return unknown("excessive_local_images_in_item");
      state.userMirrors.push({ id: item.id, digest: fingerprint, ...(localImagePaths.length ? { localImagePaths } : {}) });
      return { ...excluded("user_item_mirror"), ...(context.includeExcludedMessages ? {
        legacyUserItem: { turnId: state.turnId!, id: item.id, textDigest: fingerprint, ...(localImagePaths.length ? { localImagePaths } : {}) },
      } : {}) };
    }
    if (payload.type === "turn_aborted") return excluded("turn_aborted");
    if (ignoredEvents.has(String(payload.type))) return excluded("non_conversation_event");
    // A legacy mirror without a verified canonical message must not silently
    // count as either captured or excluded merely because its text repeats.
    return unknown("unsupported_event_representation");
  }
  if (row.type !== "response_item") return unknown("unsupported_record_type");
  if (payload.type === "additional_tools") {
    const toolDeclaration = (value: unknown): boolean => {
      const pending = [value];
      while (pending.length) {
        const tool = asRecord(pending.pop());
        if (!tool || typeof tool.type !== "string" || !/^[a-z_]{1,64}$/.test(tool.type) ||
            ["message", "input_text", "output_text"].includes(tool.type) ||
            ["role", "content", "text", "user_input"].some(key => Object.hasOwn(tool, key))) return false;
        if (tool.type === "namespace") {
          if (!identity(tool.name) || !Array.isArray(tool.tools)) return false;
          for (const item of tool.tools) pending.push(item);
        }
      }
      return true;
    };
    if (Object.keys(payload).some(key => !["type", "id", "role", "tools"].includes(key)) ||
        payload.id !== undefined && payload.id !== null && !identity(payload.id) ||
        !["developer", "system"].includes(String(payload.role)) || !Array.isArray(payload.tools) ||
        !payload.tools.every(tool => toolDeclaration(tool))) return unknown("invalid_additional_tools_payload");
    return excluded("tool_definitions");
  }
  if (ignoredResponseTypes.has(String(payload.type))) {
    if (state.turnId && payload.type === "function_call" && progressId(payload.call_id)) {
      const proof = codexProgressToolCall(payload);
      const priorCall = state.progressToolCalls?.find(call => call.id === payload.call_id);
      if ((priorCall && priorCall.digest !== proof?.digest) ||
          (proof && state.finalMessages.some(message => message.id === proof.id))) return unknown("conflicting_progress_tool_call_identity");
      if (proof && !priorCall) {
        // Bound the per-turn checkpoint. A delayed display outside this window takes the ordinary final-message path.
        state.progressToolCalls = [...(state.progressToolCalls ?? []).slice(-127), proof];
      }
    }
    if (payload.type === "function_call" && typeof payload.name === "string" &&
        /(?:^|\.)request_user_input(?:_async)?$/.test(payload.name) && identity(payload.call_id)) {
      if (!state.userInputToolIds.includes(payload.call_id)) {
        if (state.userInputToolIds.length >= 128) return unknown("excessive_user_input_tool_calls");
        state.userInputToolIds.push(payload.call_id);
      }
    }
    return excluded("non_conversation_response");
  }
  if (payload.type !== "message") return unknown("unsupported_response_type");
  if (["system", "developer", "tool"].includes(String(payload.role))) return excluded("non_user_role");
  if (payload.role !== "user" && payload.role !== "assistant") return unknown("unsupported_message_role");
  if (payload.role === "assistant" && ["analysis", "commentary", "summary"].includes(String(payload.phase))) return excluded("non_final_assistant");
  if (payload.role === "assistant" && !["final", "final_answer"].includes(String(payload.phase))) return unknown("unclassified_assistant_phase");
  if (state.turnId === null && context.desktopUserFork &&
      matchesCodexDesktopForkEnvelope(row, payload, context.desktopUserFork)) return excluded("desktop_fork_context");
  if (!Array.isArray(payload.content)) return unknown("invalid_message_content");
  const parts: string[] = [];
  const legacyParts: string[] = [];
  const historicalParts: string[] = [];
  let hasImageWrapper = false;
  for (let index = 0; index < payload.content.length; index++) {
    const part = asRecord(payload.content[index]);
    if (!part) return unknown("invalid_content_part");
    if (payload.role === "user" && part.type === "input_text" && typeof part.text === "string" &&
        /^<image\s[^>]*>$/.test(part.text.trim()) &&
        asRecord(payload.content[index + 1])?.type === "input_image" &&
        asRecord(payload.content[index + 2])?.text === "</image>") {
      legacyParts.push(stripPrivateData(part.text), "", "</image>");
      hasImageWrapper = true;
      index += 2;
      continue;
    }
    if (["input_image", "image", "image_url"].includes(String(part.type))) continue;
    if (!["input_text", "output_text", "text"].includes(String(part.type)) || typeof part.text !== "string") return unknown("unsupported_content_part");
    if (payload.role === "user" && isInternalTurnInstruction(part.text)) state.internalTurn = true;
    const content = payload.role === "user" ? codexUserContent(part.text) : part.text;
    const text = content === null ? null : stripPrivateData(content);
    if (text !== null && text.trim()) { parts.push(text); legacyParts.push(text); historicalParts.push(content!); }
  }
  if (parts.length === 0) return excluded("no_eligible_text");
  if (typeof row.timestamp !== "string" || !Number.isFinite(Date.parse(row.timestamp))) return unknown("invalid_message_timestamp");
  if (!state.turnId) return unknown("message_without_turn_context");
  const excludedFinal = payload.role === "assistant" && !eligibleFinal(state);
  if (excludedFinal && context.includeExcludedMessages !== true) return excluded("assistant_without_normal_user");
  if (payload.id !== undefined && payload.id !== null && !identity(payload.id)) return unknown("invalid_native_message_identity");
  const kind = payload.role === "user" ? "user" as const : "assistant_final" as const;
  const nativeMessageId = identity(payload.id) ? payload.id : null;
  const key = digest(JSON.stringify(["codex-native-v1", context.sessionId, kind,
    nativeMessageId ?? ["legacy-position", row.timestamp, context.ordinal, context.byteOffset]]));
  const text = parts.join("\n");
  const historicalPrivacy = historicalPrivacyDigest(historicalParts, text);
  const display = kind === "user" ? imageReadFailureDisplay(payload.content) : undefined;
  const recoveryText = kind === "user" ? codexUserText(payload.content
    .map(part => typeof part.text === "string" ? part.text : "")
    .filter(part => !/^<image name=|^<\/image>$/.test(part.trim())).join("\n")) : null;
  const legacyRecovery = recoveryText !== null && recoveryText !== text ? {
    observationId: "obs_codex_recovery_" + digest([context.sessionId, state.turnId, "prompt_submit", row.timestamp, recoveryText].join("\n")).slice(0, 32),
    textDigest: digest(recoveryText),
  } : undefined;
  const message: CodexNativeMessage = { key, sessionId: context.sessionId, nativeMessageId,
    turnId: state.turnId, kind, timestamp: row.timestamp, ordinal: context.ordinal, byteOffset: context.byteOffset, text,
    ...(historicalPrivacy ? { historicalPrivacy } : {}),
    ...(display ? { imageReadFailureDisplay: display } : {}),
    ...(hasImageWrapper ? { legacyImageWrappedDigest: digest(legacyParts.join("\n")) } : {}),
    ...(legacyRecovery ? { legacyRecovery } : {}) };
  if (excludedFinal) return { status: "excluded", reason: "assistant_without_normal_user", state,
    legacyMessage: { ...message, legacyExcludedReason: "assistant_without_normal_user" } };
  if (kind === "user") {
    state.normalUserSeen = true;
    state.normalSessionSeen = true;
    state.internalTurn = false;
    const existing = state.userMessages.find(message => message.key === key);
    if (existing && existing.digest !== digest(text)) return unknown("conflicting_user_message_identity");
    if (!existing) {
      if (state.userMessages.length >= 256) return unknown("excessive_user_messages_in_turn");
      state.userMessages.push({ key, digest: digest(text), ...(display ? { imageReadFailureDisplay: display } : {}) });
    }
  }
  else {
    if (state.finalDigests.length >= 128) return unknown("excessive_final_messages_in_turn");
    if (nativeMessageId && state.progressToolCalls?.some(call => call.id === nativeMessageId)) return unknown("conflicting_final_message_identity");
    const mirror = nativeMessageId ? state.finalMirrors.find(item => item.id === nativeMessageId) : undefined;
    const existing = nativeMessageId ? state.finalMessages.find(item => item.id === nativeMessageId) : undefined;
    const fingerprint = digest(text), displayDigest = codexAssistantDisplayDigest(text);
    if ((mirror && mirror.digest !== displayDigest) || (existing && existing.digest !== fingerprint)) return unknown("conflicting_final_message_identity");
    state.finalDigests.push(fingerprint);
    if (!existing) state.finalMessages.push({ id: nativeMessageId, digest: fingerprint,
      ...(displayDigest !== fingerprint ? { displayDigest } : {}) });
  }
  return { status: "message", state, message };
}
