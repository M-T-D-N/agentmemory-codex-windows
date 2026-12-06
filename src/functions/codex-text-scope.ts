import { getAgentId } from "../config.js";
import type { Session } from "../types.js";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import { canonicalCodexCwd } from "./codex-source-identity.js";
import { CodexCollectionScopeError, readCodexCollectionScope, type readCodexThreadIndex } from "./codex-source-index.js";
import { projectFor, readProjectRegistry } from "../../packaging/windows-codex/hooks/codex-project.mjs";

/** A collection boundary, not permission to change or delete any existing record. */
export async function codexCollectionScopeForCapture(kv: StateKV,
  input: { sessionId: string; project: string; cwd?: string; codex?: boolean; requireInputCwd?: boolean; checkLegacy?: boolean; signal?: AbortSignal },
  managed?: { sourceRoot?: string; agentId?: string; readIndex?: typeof readCodexThreadIndex }) {
  const sourceRoot = managed ? managed.sourceRoot : process.env.AGENTMEMORY_CODEX_SOURCE_ROOT;
  if (!sourceRoot) {
    if (managed) throw new CodexCollectionScopeError("Codex collection source is unverified");
    return undefined;
  }
  const agentId = managed ? managed.agentId : getAgentId();
  const explicit = input.codex === true || managed !== undefined;
  if (!agentId) {
    if (explicit) throw new CodexCollectionScopeError("Codex collection owner is unverified");
    return undefined;
  }
  const session = await kv.get<Session>(KV.sessions, input.sessionId);
  if (session && (session.id !== input.sessionId || session.agentId !== agentId || session.project !== input.project)) {
    if (explicit) throw new CodexCollectionScopeError("Codex collection owner is unverified");
    return undefined;
  }
  if (!session && !explicit) return undefined; // Existing provenance validation owns absent generic sessions.
  const marked = !!session?.codexNativeCapture || !!session?.codexCaptureTurnId;
  const required = explicit || marked;
  if (!required && !input.checkLegacy) return undefined;
  if (input.requireInputCwd && (typeof input.cwd !== "string" || !input.cwd.trim()))
    throw new CodexCollectionScopeError("Codex collection cwd is unverified");
  const cwd = input.cwd ?? session?.cwd;
  const validCwd = typeof cwd === "string" && !!cwd.trim() && (!session || typeof session.cwd === "string" && !!session.cwd.trim()) &&
    (!session || input.cwd === undefined || canonicalCodexCwd(session.cwd) === canonicalCodexCwd(input.cwd));
  if (required && !validCwd) throw new CodexCollectionScopeError("Codex collection cwd is unverified");
  // Optional exact membership is only used for owned legacy graph inputs; absence is not an I/O failure.
  const scope = await readCodexCollectionScope(sourceRoot, input.sessionId, validCwd ? cwd : undefined, input.signal,
    { readIndex: managed?.readIndex, allowMissing: !required });
  if (!scope) return undefined;
  if (!validCwd) throw new CodexCollectionScopeError("Codex collection cwd is unverified");
  if (!session) {
    const workspace = process.env.AGENTMEMORY_WORKSPACE_ROOT, registry = process.env.AGENTMEMORY_PROJECT_REGISTRY;
    if (!workspace || !registry || projectFor(cwd!, readProjectRegistry(registry, workspace)) !== input.project)
      throw new CodexCollectionScopeError("Non-text collection project scope is unverified");
  }
  return scope;
}
