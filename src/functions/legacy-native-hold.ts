import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { getAgentId } from "../config.js";
import { validCodexCursorParser } from "../replay/codex-window.js";
import { validateCodexSourceHolds } from "../replay/codex-source-hold.js";
import { isCompleteSessionRecord } from "./session-lifecycle.js";
import { isExcludedCodexAmbientSession } from "./observation-visibility.js";
import type { HookPayload, Session } from "../types.js";
import { canonicalCodexCwd, codexSourceIdentityDigest, codexSourceRelativePath } from "./codex-source-identity.js";

/** A hook delegated to the native reader has no observation receipt of its own. */
export function isDelegatedNativeHook(session: Session | null, payload: HookPayload): boolean {
  const state = session?.codexNativeCapture;
  if (!session || !state || (state.version !== 1 && state.version !== 2) ||
      session.id !== payload.sessionId || session.project !== payload.project ||
      state.source?.sessionId !== session.id || !state.source.relativePath ||
      !payload.data || typeof payload.data !== "object") return false;
  const fields = payload.data as Record<string, unknown>;
  if (typeof fields.codex_turn_id !== "string" || !fields.codex_turn_id.trim() || fields.codex_turn_id.length > 512 ||
      !(payload.hookType === "prompt_submit" && typeof fields.prompt === "string" ||
        payload.hookType === "post_tool_use" && fields.tool_name === "assistant_response")) return false;
  try { return canonicalCodexCwd(payload.cwd) === canonicalCodexCwd(session.cwd); }
  catch { return false; }
}

/** A checkpoint identifies the reader responsible for this projection, not a stored message. */
export function nativeDispositionOwner(session: Session | null, payload: HookPayload): string | undefined {
  const root = process.env.AGENTMEMORY_CODEX_SOURCE_ROOT;
  const state = session?.codexNativeCapture;
  if (!root || !session || !state || !isCompleteSessionRecord(session, payload.sessionId) || !isDelegatedNativeHook(session, payload) ||
      isExcludedCodexAmbientSession(session) || state.metadataIntent || state.issue ||
      !["pending", "caught_up", "caught_up_with_holds"].includes(state.status)) return;
  try {
    const source = state.source, cursor = state.cursor;
    if (!session.agentId || session.agentId !== getAgentId() || !cursor || cursor.version !== state.version ||
        !["cli", "vscode"].includes(source.source) || !Number.isFinite(Date.parse(source.createdAt)) ||
        !Number.isFinite(Date.parse(state.initializedAt)) ||
        canonicalCodexCwd(state.captureCwd ?? source.cwd) !== canonicalCodexCwd(session.cwd) ||
        codexSourceRelativePath(root, resolve(root, source.relativePath)) !== source.relativePath ||
        (state.version === 2) !== (validateCodexSourceHolds(state.sourceHolds, session.id).length > 0) ||
        typeof cursor.fileIdentity !== "string" || !cursor.fileIdentity || !Number.isSafeInteger(cursor.byteOffset) || cursor.byteOffset < 0 ||
        !Number.isSafeInteger(cursor.ordinal) || cursor.ordinal < 0 || !/^[a-f0-9]{64}$/.test(cursor.anchor) ||
        !validCodexCursorParser(cursor.parser) || cursor.sourceIdentity !== codexSourceIdentityDigest(source)) return;
    return createHash("sha256").update(JSON.stringify([session.agentId, cursor.sourceIdentity])).digest("hex");
  } catch { return undefined; }
}

export const LEGACY_NATIVE_SESSION_HOLD = "LEGACY_NATIVE_SESSION_HOLD" as const;
export const LEGACY_NATIVE_SESSION_MESSAGE = "Native Codex session writes are unavailable in this build.";

const markers = ["codexNativeCapture", "codexAgentReconciliation", "codexCaptureTurnId", "captureExcluded", "captureExclusionReason"] as const;
const sourceActions: ReadonlySet<unknown> = new Set([
  "reconcile-owner", "inspect-source", "initialize-source", "capture-source", "locate-source",
]);

export function hasLegacyNativeSessionState(row: unknown): boolean {
  return typeof row === "object" && row !== null && markers.some((key) => Object.hasOwn(row, key));
}

export function isLegacyNativeSourceAction(action: unknown): boolean {
  return sourceActions.has(action);
}
