import { createHash } from "node:crypto";
import { canonicalCodexCwd, codexSourceIdentityDigest, withReadOnlyCodexPhysicalSource } from "./codex-source-identity.js";
import { CodexReadBudget } from "../replay/codex-read-budget.js";
import { initialCodexParseState, parseCodexRecord } from "../replay/codex-record.js";
import { isCodexInternalAmbientText, stripCodexAmbientUiBlocks } from "./observation-visibility.js";
import type { CompressedObservation, Session } from "../types.js";

export interface NativeRecallProofInput {
  sourceRoot: string;
  relativePath: string;
  scope: { sessionId: string; project: string; agentId: string; cwd: string; sourceIdentityDigest: string };
  userPin: { turnId: string; uiItemId: string; observationId: string; bodyDigest: string; promptDigest: string };
  filePin: { dev: string; ino: string };
  session: Session;
  observation: CompressedObservation;
}

export interface NativeRecallFilePinInput {
  sourceRoot: string;
  relativePath: string;
  scope: Pick<NativeRecallProofInput["scope"], "sessionId" | "cwd" | "sourceIdentityDigest">;
}

export interface NativeRecallFilePin {
  readonly kind: "codex-native-recall-file-pin-v1";
  readonly dev: string;
  readonly ino: string;
  readonly sourceIdentityDigest: string;
  readonly measuredAt: string;
}

export type NativeRecallFailure = "invalid_binding" | "canonical_mismatch" | "unsupported_layout" |
  "source_boundary" | "file_changed" | "incomplete_window" | "invalid_record" | "turn_mismatch" |
  "user_mismatch" | "intervening_user" | "compaction" | "missing_hook" | "ambiguous_hook" | "hook_mismatch";

export class NativeRecallProofError extends Error {
  constructor(readonly reason: NativeRecallFailure) {
    super(`Native recall proof unavailable: ${reason}`);
    this.name = "NativeRecallProofError";
  }
}

export interface NativeRecallProof {
  readonly kind: "codex-native-recall-prefix-v1";
  readonly sessionIdSha256: string;
  readonly projectSha256: string;
  readonly agentIdSha256: string;
  readonly turnIdSha256: string;
  readonly uiItemIdSha256: string;
  readonly userMessageIdSha256: string;
  readonly sourceIdentityDigest: string;
  readonly userSourceKey: string;
  readonly userTextDigest: string;
  readonly userBodyDigest: string;
  readonly promptDigest: string;
  readonly querySha256: string;
  readonly hookRecordSha256: string;
  readonly sourceSnapshotSha256: string;
  readonly userOrdinalVerified: boolean;
  readonly coverage: "bounded-pre-model-prefix";
  readonly hookStatus: "candidates";
  readonly wholeTurnVerified: false;
  readonly retrievalExecutionVerified: false;
  readonly semanticVerification: false;
  readonly rawBodyExported: false;
  readonly authenticationExported: false;
}

const issued = new WeakSet<object>();
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const record = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const exact = (value: unknown): value is string => typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 512 && value !== "*" && !/[\x00-\x1f<>"]/u.test(value);
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const fail = (reason: NativeRecallFailure): never => { throw new NativeRecallProofError(reason); };
const check = (condition: unknown, reason: NativeRecallFailure): void => { if (!condition) fail(reason); };
const sameFile = (actual: { dev: number; ino: number; size: number; mtimeMs: number }, expected: { dev: number; ino: number; size: number; mtimeMs: number }) =>
  actual.dev === expected.dev && actual.ino === expected.ino && actual.size === expected.size && actual.mtimeMs === expected.mtimeMs;

/** A serialized receipt is evidence for a reviewer, never a new runtime proof. */
export function isNativeRecallProof(value: unknown): value is NativeRecallProof {
  return value !== null && typeof value === "object" && issued.has(value);
}

function requestText(text: string): string {
  const visible = stripCodexAmbientUiBlocks(text);
  check(!!visible.trim() && !isCodexInternalAmbientText(visible), "user_mismatch");
  const marker = /^## My request:[ \t]*(?:\r?\n|$)/m.exec(visible);
  return marker && visible.trimStart().startsWith("# Files mentioned by the user:")
    ? visible.slice(marker.index + marker[0].length).replace(/^(?:[ \t]*\r?\n)+/u, "").trimEnd() : visible;
}

function hookQuery(text: string, turnId: string, project: string, promptDigest: string): string {
  check((text.match(/<\/?agentmemory-turn-recall\b/gu) ?? []).length === 2 &&
    (text.match(/<\/?agentmemory-recall-plan\b/gu) ?? []).length === 2, "ambiguous_hook");
  const match = /^\s*<agentmemory-turn-recall\b([^<>]*)>[\s\S]*?<\/agentmemory-turn-recall>\s*<agentmemory-recall-plan>([\s\S]*?)<\/agentmemory-recall-plan>(?:\s|$)/u.exec(text);
  check(match, "hook_mismatch");
  const attributes = new Map<string, string>();
  let remainder = match![1];
  for (const attribute of match![1].matchAll(/\s+([a-z_]+)="([^"<>]*)"/gu)) {
    check(!attributes.has(attribute[1]) && ["turn_id", "project", "status", "coverage", "limits", "channels"].includes(attribute[1]), "ambiguous_hook");
    attributes.set(attribute[1], attribute[2]);
    remainder = remainder.replace(attribute[0], "");
  }
  check(!remainder.trim() && attributes.get("turn_id") === turnId && attributes.get("project") === project &&
    attributes.get("status") === "candidates" && attributes.get("coverage") === "bounded", "hook_mismatch");
  let plan: Record<string, unknown> | null;
  try { plan = record(JSON.parse(match![2])); } catch { return fail("hook_mismatch"); }
  check(JSON.stringify(plan).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e") === match![2], "ambiguous_hook");
  check(plan && Object.keys(plan).every(key => ["version", "project", "query", "promptDigest", "complete", "retainSources", "scopeMode", "scopeProject"].includes(key)) &&
    plan.version === 1 && plan.project === project && plan.promptDigest === promptDigest && plan.complete === true && plan.retainSources === false &&
    typeof plan.query === "string" && !!plan.query.trim() && JSON.stringify(plan.query).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").length <= 400 &&
    (plan.scopeMode === undefined && plan.scopeProject === undefined || plan.scopeMode === "current" && plan.scopeProject === project), "hook_mismatch");
  return hash(plan!.query as string);
}

/** A new current measurement, not a recovery of a historical file identity.
 * Read bigint IDs from the same handle whose path and header the owner verifies;
 * never derive a proof pin from the collection cursor's Number-based identity. */
export async function readNativeRecallFilePin(input: NativeRecallFilePinInput, signal?: AbortSignal): Promise<NativeRecallFilePin> {
  try {
    const scope = { ...input.scope };
    check(exact(scope.sessionId) && digest(scope.sourceIdentityDigest) && typeof scope.cwd === "string", "invalid_binding");
    const budget = new CodexReadBudget({ maxPhysicalBytes: 4 * 1024 ** 2, maxDecodedBytes: 4 * 1024 ** 2, maxMilliseconds: 3000, maxWindowBytes: 1024 ** 2 }, signal);
    const pin = await withReadOnlyCodexPhysicalSource(input.sourceRoot, input.relativePath, scope.sessionId, async (source, file, _headerBytes, identity) => {
      check(!source.fork && !source.continuation && !(await file.stat()).identity, "unsupported_layout");
      check(codexSourceIdentityDigest(source) === scope.sourceIdentityDigest && canonicalCodexCwd(source.cwd) === canonicalCodexCwd(scope.cwd), "canonical_mismatch");
      return { dev: identity.dev, ino: identity.ino, sourceIdentityDigest: scope.sourceIdentityDigest };
    }, budget);
    return Object.freeze({ kind: "codex-native-recall-file-pin-v1", ...pin, measuredAt: new Date().toISOString() });
  } catch (error) {
    if (error instanceof NativeRecallProofError) throw error;
    return fail("source_boundary");
  }
}

/** Inputs must be acquired by the scoped verifier from its approved configuration,
 * independently fixed user/file pins and exact canonical session/observation reads.
 * A developer-role context in that trusted source is not a model execution attestation. */
export async function readNativeRecallProof(input: NativeRecallProofInput, signal?: AbortSignal): Promise<NativeRecallProof> {
  try {
    const { sourceRoot, relativePath } = input;
    const scope = { ...input.scope }, pin = { ...input.userPin }, filePin = { ...input.filePin };
    const session = input.session, observation = input.observation;
    const source = session?.codexNativeCapture?.source;
    const anchor = observation?.codexSource ? { ...observation.codexSource } : undefined;
    const wireId = anchor?.nativeMessageId ?? "";
    check(exact(scope.sessionId) && exact(scope.project) && exact(scope.agentId) && exact(pin.turnId) && exact(pin.uiItemId) && exact(pin.observationId) && exact(wireId) &&
      digest(scope.sourceIdentityDigest) && digest(pin.bodyDigest) && digest(pin.promptDigest) && typeof scope.cwd === "string" &&
      [filePin.dev, filePin.ino].every(value => typeof value === "string" && /^(?:0|[1-9][0-9]{0,39})$/u.test(value)), "invalid_binding");
    check(source && !source.fork && !source.continuation, "unsupported_layout");
    check(session.id === scope.sessionId && session.project === scope.project && session.agentId === scope.agentId && session.captureExcluded !== true &&
      canonicalCodexCwd(session.cwd) === canonicalCodexCwd(scope.cwd) && source!.sessionId === scope.sessionId &&
      source!.relativePath === relativePath && codexSourceIdentityDigest(source!) === scope.sourceIdentityDigest &&
      canonicalCodexCwd(source!.cwd) === canonicalCodexCwd(scope.cwd), "canonical_mismatch");
    const key = hash(JSON.stringify(["codex-native-v1", scope.sessionId, "user", wireId]));
    check(observation.id === pin.observationId && observation.id === "obs_codex_" + key && observation.sessionId === scope.sessionId && observation.project === scope.project &&
      observation.agentId === scope.agentId && !observation.emptyDeletion && anchor?.version === 1 && anchor.kind === "user" && anchor.key === key &&
      !anchor.duplicateOfObservationId && !anchor.legacyExcludedReason &&
      !anchor.retainedSourcePath && digest(anchor.textDigest) && typeof observation.narrative === "string" && hash(observation.narrative) === anchor.textDigest &&
      observation.timestamp === anchor.timestamp && Number.isSafeInteger(anchor.ordinal) && anchor.ordinal > 1 &&
      Number.isSafeInteger(anchor.byteOffset) && anchor.byteOffset > 0, "canonical_mismatch");
    const offset = anchor!.byteOffset, ordinal = anchor!.ordinal, textDigest = anchor!.textDigest, timestamp = anchor!.timestamp;
    const budget = new CodexReadBudget({ maxPhysicalBytes: 4 * 1024 ** 2, maxDecodedBytes: 4 * 1024 ** 2, maxMilliseconds: 3000, maxWindowBytes: 1024 ** 2 }, signal);
    const measured = await withReadOnlyCodexPhysicalSource(sourceRoot, relativePath, scope.sessionId, async (actual, file, headerBytes, physicalIdentity) => {
      check(!actual.fork && !actual.continuation && codexSourceIdentityDigest(actual) === scope.sourceIdentityDigest, "canonical_mismatch");
      const before = await file.stat();
      check(!before.identity, "unsupported_layout");
      check(physicalIdentity.dev === filePin.dev && physicalIdentity.ino === filePin.ino, "file_changed");
      check(Number.isSafeInteger(before.size) && before.size > offset && Number.isFinite(before.mtimeMs), "canonical_mismatch");
      const start = Math.max(headerBytes, offset - 512 * 1024);
      check(offset >= headerBytes, "canonical_mismatch");
      const bytes = Buffer.alloc(Math.min(1024 ** 2, before.size - start));
      let read = 0;
      while (read < bytes.length) {
        const part = await file.read(bytes, read, bytes.length - read, start + read);
        check(part.bytesRead > 0, "incomplete_window"); read += part.bytesRead;
      }
      let cursor = 0;
      if (start > headerBytes) {
        const previous = Buffer.alloc(1); await file.read(previous, 0, 1, start - 1);
        if (previous[0] !== 10) { cursor = bytes.indexOf(10) + 1; check(cursor > 0, "incomplete_window"); }
      }
      let active = false, userSeen = false, hookSeen = false, boundarySeen = false, uiMirrorSeen = false;
      let pendingMirror: { type: "commentary"; id: string; text: string } | { type: "reasoning"; id: string } | undefined;
      let wireOrdinal = 1;
      let querySha256 = "", hookRecordSha256 = "";
      while (cursor < bytes.length) {
        const end = bytes.indexOf(10, cursor);
        check(end >= 0, "incomplete_window");
        const position = start + cursor;
        wireOrdinal++;
        const line = bytes.subarray(cursor, end); cursor = end + 1;
        let row: Record<string, unknown> | null;
        try { row = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line))); } catch { return fail("invalid_record"); }
        check(row, "invalid_record");
        const payload = record(row!.payload);
        if (row!.type === "event_msg" && payload?.type === "task_started") {
          if (active) fail("turn_mismatch");
          active = payload.turn_id === pin.turnId;
          continue;
        }
        if (!active) { check(position !== offset, "turn_mismatch"); continue; }
        if (row!.type === "compacted" || row!.type === "response_item" && payload?.type === "compaction" ||
          payload?.type === "context_compacted" || payload?.type === "compaction" || record(payload?.item)?.type === "ContextCompaction") fail("compaction");
        if (row!.type === "event_msg" && payload?.type === "task_complete") fail("incomplete_window");
        if (pendingMirror) {
          // Only the immediately matching wire completes a desktop display item.
          if (payload?.role === "user" || payload?.type === "user_message" || record(payload?.item)?.type === "UserMessage") fail("intervening_user");
          if (payload && Object.hasOwn(payload, "turn_id") && payload.turn_id !== pin.turnId) fail("turn_mismatch");
          check(row!.type === "response_item" && payload?.id === pendingMirror.id, "invalid_record");
          if (pendingMirror.type === "reasoning") {
            check(payload!.type === "reasoning" && Object.keys(payload!).every(key =>
              ["type", "id", "turn_id", "summary", "encrypted_content", "internal_chat_message_metadata_passthrough"].includes(key)), "invalid_record");
          } else {
            const parts = Array.isArray(payload?.content) ? payload.content.map(record) : [];
            check(payload!.type === "message" && payload!.role === "assistant" && payload!.phase === "commentary" && payload!.status === "completed" &&
              parts.length === 1 && parts[0]?.type === "output_text" && parts[0].text === pendingMirror.text, "invalid_record");
          }
          boundarySeen = true;
          break;
        }
        if (row!.type === "world_state") {
          check(typeof payload?.full === "boolean" && record(payload.state), "invalid_record");
          continue;
        }
        if (row!.type === "event_msg" && payload?.type === "item_completed") {
          const item = record(payload.item);
          if (item?.type === "Reasoning") {
            check(userSeen && hookSeen, "missing_hook");
            check(payload.turn_id === pin.turnId, "turn_mismatch");
            check(exact(item.id) && item.id !== wireId && item.id !== pin.uiItemId && Object.keys(item).every(key =>
              ["type", "id", "summary_text", "raw_content"].includes(key)), "invalid_record");
            pendingMirror = { type: "reasoning", id: item.id as string };
            continue;
          }
          const parts = Array.isArray(item?.content) ? item.content.map(record) : [];
          if (item?.type === "AgentMessage") {
            check(userSeen && hookSeen, "missing_hook");
            check(payload.turn_id === pin.turnId, "turn_mismatch");
            check(exact(item.id) && item.id !== wireId && item.id !== pin.uiItemId && item.phase === "commentary" && parts.length === 1 &&
              parts[0]?.type === "Text" && typeof parts[0].text === "string" && !!parts[0].text.length, "invalid_record");
            pendingMirror = { type: "commentary", id: item.id as string, text: parts[0]!.text as string };
            continue;
          }
          check(userSeen && !uiMirrorSeen && payload.turn_id === pin.turnId && item?.type === "UserMessage" &&
            item.id === pin.uiItemId && parts.length === 1 && parts[0]?.type === "text" &&
            typeof parts[0].text === "string" && hash(parts[0].text) === pin.bodyDigest, "intervening_user");
          uiMirrorSeen = true;
          continue;
        }
        if (row!.type === "event_msg" && payload?.type === "thread_settings_applied") {
          // Codex can record the thread's settings before the ordinary user input.
          check(!userSeen && position < offset && payload.thread_id === scope.sessionId && record(payload.thread_settings) &&
            Object.keys(payload).every(key => ["type", "thread_id", "thread_settings"].includes(key)), "invalid_record");
          continue;
        }
        if (row!.type !== "response_item") {
          check(row!.type === "turn_context" && payload?.turn_id === pin.turnId ||
            row!.type === "event_msg" && ["token_count", "thread_goal_updated", "user_message"].includes(String(payload?.type)), "invalid_record");
          if (row!.type === "event_msg" && payload?.type === "user_message") {
            check(typeof payload.message === "string" && hash(requestText(payload.message).trim()) === pin.promptDigest, "intervening_user");
          }
          continue;
        }
        check(payload, "invalid_record");
        if (payload!.type === "message" && payload!.role === "user") {
          const state = initialCodexParseState(true); state.turnId = pin.turnId;
          const parsed = parseCodexRecord(row, { sessionId: scope.sessionId, ordinal, byteOffset: position }, state);
          if (parsed.status === "excluded") { check(position !== offset, "user_mismatch"); continue; }
          check(parsed.status === "message" && parsed.message.kind === "user", "user_mismatch");
          check(!userSeen && position === offset, "intervening_user");
          if (start === headerBytes) check(wireOrdinal === ordinal, "canonical_mismatch");
          const content = payload!.content as unknown[];
          check(Array.isArray(content) && content.length === 1 && record(content[0])?.type === "input_text" && typeof record(content[0])?.text === "string", "unsupported_layout");
          check(parsed.status === "message" && parsed.message.key === key && parsed.message.nativeMessageId === wireId &&
            parsed.message.turnId === pin.turnId && parsed.message.timestamp === timestamp && hash(parsed.message.text) === textDigest &&
            hash(record(content[0])!.text as string) === pin.bodyDigest &&
            hash(requestText(record(content[0])!.text as string).trim()) === pin.promptDigest, "user_mismatch");
          userSeen = true;
          continue;
        }
        if (payload!.type === "message" && payload!.role === "developer") {
          const content = payload!.content;
          const parts = Array.isArray(content) ? content.map(record) : [];
          const mentionsHook = parts.some(part => typeof part?.text === "string" && /<agentmemory-(?:turn-recall|recall-plan)\b/u.test(part.text));
          if (!mentionsHook) continue;
          check(!hookSeen && parts.length === 1 && ["input_text", "text"].includes(String(parts[0]?.type)) && typeof parts[0]?.text === "string", "ambiguous_hook");
          querySha256 = hookQuery(parts[0]!.text as string, pin.turnId, scope.project, pin.promptDigest);
          hookRecordSha256 = hash(line); hookSeen = true;
          continue;
        }
        if (payload!.type === "message" && payload!.role === "system") continue;
        if (["reasoning", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output", "local_shell_call", "web_search_call"].includes(String(payload!.type)) ||
          payload!.type === "message" && ["assistant", "tool"].includes(String(payload!.role))) {
          check(userSeen && hookSeen, "missing_hook"); boundarySeen = true; break;
        }
        fail("invalid_record");
      }
      check(userSeen && hookSeen && boundarySeen, "incomplete_window");
      check(pin.uiItemId === wireId || uiMirrorSeen, "user_mismatch");
      check(sameFile(await file.stat(), before), "file_changed");
      return { querySha256, hookRecordSha256, userOrdinalVerified: start === headerBytes,
        sourceSnapshotSha256: hash(JSON.stringify([physicalIdentity.dev, physicalIdentity.ino, before.size, before.mtimeMs])) };
    }, budget);
    const proof: NativeRecallProof = Object.freeze({ kind: "codex-native-recall-prefix-v1", sessionIdSha256: hash(scope.sessionId), projectSha256: hash(scope.project),
      agentIdSha256: hash(scope.agentId), turnIdSha256: hash(pin.turnId), uiItemIdSha256: hash(pin.uiItemId),
      userMessageIdSha256: hash(wireId), sourceIdentityDigest: scope.sourceIdentityDigest,
      userSourceKey: key, userTextDigest: textDigest, userBodyDigest: pin.bodyDigest, promptDigest: pin.promptDigest, ...measured, coverage: "bounded-pre-model-prefix", hookStatus: "candidates",
      wholeTurnVerified: false, retrievalExecutionVerified: false, semanticVerification: false, rawBodyExported: false, authenticationExported: false });
    issued.add(proof); return proof;
  } catch (error) {
    if (error instanceof NativeRecallProofError) throw error;
    return fail("source_boundary");
  }
}
