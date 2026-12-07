import { CodexReadBudget } from "../replay/codex-read-budget.js";
import { InvocationError } from "iii-sdk";
import { throwIfNativeSourceStopping } from "../shutdown.js";
import { lstat, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { cycleDigest, type CycleInventory } from "./codex-natural-cycle.js";
import type { Session } from "../types.js";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import { metadataAuditDigest } from "./metadata-audit-digest.js";
import { isExcludedCodexAmbientSession } from "./observation-visibility.js";
import { canonicalCodexCwd, codexSourceRelativePath, parseCodexSourceIdentity, rejectLinkedComponents, validateCodexContinuation, withReadOnlyCodexPhysicalSource } from "./codex-source-identity.js";

export class CodexCollectionScopeError extends Error {
  readonly code = "codex_collection_scope_unverified";
}

export type CodexNonTextScope = "voice_not_collected" | "exec_not_collected";
export function isCodexNonTextScope(value: unknown): value is CodexNonTextScope {
  return value === "voice_not_collected" || value === "exec_not_collected";
}

export interface CodexThreadCandidate {
  status: "candidate";
  sessionId: string;
  sourcePath: string;
  cwd: string;
  source: "cli" | "vscode";
  threadSource: string | null;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
  hasConversationEvidence?: boolean;
}

export type CodexThreadIndexEntry = CodexThreadCandidate | {
  sessionId: string;
  status: "excluded" | "unknown";
  reason: string;
  classificationInput?: CodexClassificationInput;
  cwd?: string;
};

export interface CodexClassificationInput {
  source: "cli" | "vscode" | "exec" | "unknown" | "other";
  threadSource: "not_evaluated" | "memory_consolidation" | "other";
  threadSourceTextSha256?: string;
}

// Diagnostic labels describe only the inputs evaluated by these two branches.
// They neither authorize capture/exclusion nor identify an original or its age.
export function projectCodexClassificationInput(value: unknown, reason: unknown): CodexClassificationInput | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const keys = Object.keys(value).sort().join(",");
  const measured = keys === "source,threadSource,threadSourceTextSha256";
  if (keys !== "source,threadSource" && !measured) return undefined;
  const { source, threadSource } = value as Record<string, unknown>;
  if (reason === "unsupported_source" && ["exec", "unknown", "other"].includes(source as string) &&
      threadSource === "not_evaluated" && !measured) {
    return { source: source as CodexClassificationInput["source"], threadSource: "not_evaluated" };
  }
  if (reason === "unsupported_thread_source" && ["cli", "vscode"].includes(source as string) &&
      ["memory_consolidation", "other"].includes(threadSource as string)) {
    const labels = { source: source as "cli" | "vscode", threadSource: threadSource as "memory_consolidation" | "other" };
    if (!measured) return labels;
    const { threadSourceTextSha256 } = value as Record<string, unknown>;
    if (typeof threadSourceTextSha256 !== "string" || threadSourceTextSha256.length !== 64 ||
        !/^[a-f0-9]{64}$/.test(threadSourceTextSha256)) return undefined;
    return { ...labels, threadSourceTextSha256 };
  }
  return undefined;
}

const identifier = (value: unknown): value is string => typeof value === "string" &&
  value.length > 0 && value.length <= 512 && value.trim() === value && value !== "*" && !/[\x00-\x1f]/.test(value);
const timestamp = (value: unknown): value is number => typeof value === "number" &&
  Number.isSafeInteger(value) && value >= 0 && Number.isFinite(new Date(value).getTime());

function classifyThread(row: Record<string, unknown>, sourceRoot: string): CodexThreadIndexEntry {
  if (!identifier(row.id)) throw Error("Codex thread index contains an invalid session identifier");
  const sessionId = row.id;
  const unknown = (reason: string, classificationInput?: CodexClassificationInput): CodexThreadIndexEntry =>
    ({ sessionId, status: "unknown", reason, ...(classificationInput ? { classificationInput } : {}) });
  if (row.source === "exec") return { sessionId, status: "excluded", reason: "exec_not_collected" };
  if (row.source !== "cli" && row.source !== "vscode") {
    let source: unknown;
    try { source = typeof row.source === "string" ? JSON.parse(row.source) : null; } catch { /* Unknown host source. */ }
    if (source && typeof source === "object" && !Array.isArray(source) && Object.hasOwn(source, "subagent")) {
      return { sessionId, status: "excluded", reason: "subagent_source" };
    }
    return unknown("unsupported_source", { source: row.source === "exec" ? "exec" : row.source === "unknown" ? "unknown" : "other", threadSource: "not_evaluated" });
  }
  const threadSource = row.thread_source;
  if (threadSource === "realtime_voice") return { sessionId, status: "excluded", reason: "voice_not_collected" };
  if (["subagent", "guardian_review"].includes(String(threadSource))) {
    return { sessionId, status: "excluded", reason: "internal_thread_source" };
  }
  if (threadSource !== null && !["user", "agent_created_thread", "agent_forked_thread"].includes(String(threadSource))) {
    // Only this branch evaluated the subtype. The index supplies no field-change clock.
    const measured = typeof threadSource === "string" && Buffer.byteLength(threadSource, "utf8") <= 4096;
    return unknown("unsupported_thread_source", { source: row.source,
      threadSource: threadSource === "memory_consolidation" ? "memory_consolidation" : "other",
      ...(measured ? { threadSourceTextSha256: metadataAuditDigest(["codex-index-thread-source-v1", sessionId, row.source, ["string", threadSource]]) } : {}) });
  }
  if (!timestamp(row.created_at_ms) || !timestamp(row.updated_at_ms) || row.updated_at_ms < row.created_at_ms ||
      ![0, 1].includes(row.archived as number)) return unknown("invalid_thread_metadata");
  if (typeof row.rollout_path !== "string" || typeof row.cwd !== "string") return unknown("invalid_thread_path");
  let sourcePath: string, cwd: string;
  try { sourcePath = codexSourceRelativePath(sourceRoot, row.rollout_path); cwd = canonicalCodexCwd(row.cwd); }
  catch { return unknown("invalid_thread_path"); }
  return { status: "candidate", sessionId, sourcePath, cwd, source: row.source,
    threadSource: threadSource as string | null, createdAt: new Date(row.created_at_ms).toISOString(),
    updatedAt: new Date(row.updated_at_ms).toISOString(), archived: row.archived === 1,
    ...([0, 1].includes(row.has_conversation_evidence as number) ? { hasConversationEvidence: row.has_conversation_evidence === 1 } : {}) };
}

async function classifyIndexedThread(row: Record<string, unknown>, root: string, signal?: AbortSignal): Promise<CodexThreadIndexEntry> {
  const classified = classifyThread(row, root);
  if (classified.status !== "unknown" || row.source !== "unknown" || typeof row.cwd !== "string" || row.thread_source !== null ||
      ![0, 1].includes(row.archived as number) || !timestamp(row.created_at_ms) || !timestamp(row.updated_at_ms)) return classified;
  try {
    const relativePath = codexSourceRelativePath(root, row.rollout_path as string);
    return await withReadOnlyCodexPhysicalSource(root, relativePath, classified.sessionId, async (source, file, headerBytes) => {
      const bytes = Buffer.alloc(headerBytes);
      const { bytesRead } = await file.read(bytes, 0, headerBytes, 0);
      if (bytesRead !== headerBytes) throw Error("Source metadata changed while reading");
      const header = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, ""));
      if (!isDeepStrictEqual(parseCodexSourceIdentity(header, classified.sessionId, relativePath), source)) throw Error("Source metadata changed while reading");
      if (row.cwd !== "" && canonicalCodexCwd(row.cwd as string) !== canonicalCodexCwd(source.cwd)) return classified;
      const threadSource = header.payload?.thread_source;
      if (threadSource === "realtime_voice") return { sessionId: source.sessionId, status: "excluded",
        reason: "voice_not_collected", cwd: canonicalCodexCwd(source.cwd) };
      if (["subagent", "guardian_review"].includes(threadSource)) return { sessionId: source.sessionId, status: "excluded", reason: "internal_thread_source" };
      if (!["user", "agent_created_thread", "agent_forked_thread"].includes(threadSource)) return classified;
      return { status: "candidate", sessionId: source.sessionId, sourcePath: source.relativePath,
        cwd: canonicalCodexCwd(source.cwd), source: source.source, threadSource, createdAt: source.createdAt,
        updatedAt: new Date(Math.max(Date.parse(source.createdAt), row.updated_at_ms as number)).toISOString(), archived: row.archived === 1 };
    }, new CodexReadBudget({}, signal));
  } catch (error) { throwIfNativeSourceStopping(signal); return classified; }
}

type CodexThreadIndexInput = { afterId?: string; sessionId?: string; limit?: number; signal?: AbortSignal; metadataOnly?: boolean; collectionScope?: boolean; idsOnly?: boolean };

async function readCodexThreadIndexRows(sourceRoot: string, input: CodexThreadIndexInput) {
  throwIfNativeSourceStopping(input.signal);
  if (!sourceRoot || !isAbsolute(sourceRoot)) throw Error("Codex source root is not configured");
  const limit = input.limit ?? 200;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
      (input.afterId !== undefined && !identifier(input.afterId)) ||
      (input.sessionId !== undefined && (!identifier(input.sessionId) || input.afterId !== undefined))) throw Error("Invalid Codex thread index bounds");
  const root = resolve(sourceRoot);
  await rejectLinkedComponents(root);
  const versions = (await readdir(root)).flatMap(name => {
    const match = /^state_(\d+)\.sqlite$/i.exec(name);
    return match ? [Number(match[1])] : [];
  });
  if (!versions.includes(5) || versions.some(version => version > 5)) throw Error("Unsupported or missing Codex thread index version");
  const path = join(root, "state_5.sqlite");
  await rejectLinkedComponents(path);
  const before = await lstat(path);
  if (!before.isFile()) throw Error("Codex thread index is not a regular file");
  const verifyPath = async () => {
    await rejectLinkedComponents(path);
    if (canonicalCodexCwd(await realpath(path)) !== canonicalCodexCwd(path)) throw Error("Codex thread index path changed");
    const after = await lstat(path);
    if (before.dev !== after.dev || before.ino !== after.ino) throw Error("Codex thread index was replaced");
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const sidecar = await lstat(path + suffix).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (sidecar && (!sidecar.isFile() || sidecar.isSymbolicLink())) throw Error("Linked or non-file Codex index sidecar");
    }
  };
  await verifyPath();
  const { DatabaseSync } = await import("node:sqlite").catch(() => {
    throw Error("Native Codex discovery requires a Node.js runtime with node:sqlite");
  });
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false, timeout: 250 });
  let rows: Record<string, unknown>[];
  try {
    db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF");
    const table = db.prepare("SELECT type FROM sqlite_schema WHERE name = 'threads'").get();
    if (table?.type !== "table") throw Error("Unsupported Codex thread index schema");
    const columns = db.prepare("PRAGMA table_info(threads)").all();
    if (!columns.some(column => column.name === "id" && column.type === "TEXT" && column.pk === 1) ||
        columns.some(column => column.name !== "id" && column.pk !== 0)) throw Error("Unsupported Codex thread index identity schema");
    const hasEvidenceColumns = !input.metadataOnly && ["has_user_event", "tokens_used", "first_user_message"].every(name => columns.some(column => column.name === name));
    const evidence = hasEvidenceColumns ? ", CASE WHEN has_user_event = 0 AND tokens_used = 0 AND first_user_message = '' THEN 0 WHEN has_user_event = 1 OR tokens_used > 0 OR length(first_user_message) > 0 THEN 1 ELSE NULL END AS has_conversation_evidence" : "";
    const projection = input.idsOnly ? "id" : "id, rollout_path, cwd, source, thread_source, created_at_ms, updated_at_ms, archived" + evidence;
    rows = input.sessionId !== undefined
      ? db.prepare("SELECT " + projection +
          " FROM threads WHERE id = ? ORDER BY id LIMIT ?").all(input.sessionId, limit + 1)
      : db.prepare(`SELECT ${projection}
      FROM threads WHERE (? IS NULL OR id > ?) ORDER BY id LIMIT ?`)
      .all(input.afterId ?? null, input.afterId ?? null, limit + 1);
  } finally { db.close(); }
  await verifyPath();
  return { root, rows, limit };
}

/** Exact, bounded classification. Only the existing verified self-header fallback may open a header. */
export async function readCodexCollectionScope(sourceRoot: string, sessionId: string, cwd?: string, signal?: AbortSignal,
  options: { readIndex?: typeof readCodexThreadIndex; allowMissing?: boolean } = {}): Promise<CodexNonTextScope | undefined> {
  if (!identifier(sessionId)) throw new CodexCollectionScopeError("Exact collection scope session is required");
  const page = await (options.readIndex ?? readCodexThreadIndex)(sourceRoot,
    { sessionId, limit: 1, metadataOnly: true, collectionScope: true, signal });
  if (page.version !== 5 || page.nextAfterId !== null || !Array.isArray(page.entries) || page.entries.length > 1)
    throw Error("Collection scope selection changed");
  const entry = page.entries[0];
  if (!entry) {
    if (options.allowMissing) return undefined;
    throw new CodexCollectionScopeError("Codex collection classification is unverified");
  }
  if (entry.sessionId !== sessionId) throw Error("Collection scope selection changed");
  if (entry.status === "unknown") throw new CodexCollectionScopeError("Codex collection classification is unverified");
  // Text cwd reconciliation remains owned by the existing full source identity/inventory checks.
  if (entry.status !== "excluded" || !isCodexNonTextScope(entry.reason)) return undefined;
  if (cwd !== undefined && (typeof entry.cwd !== "string" || !entry.cwd.trim() || canonicalCodexCwd(entry.cwd) !== canonicalCodexCwd(cwd)))
    throw new CodexCollectionScopeError("Collection source cwd does not match capture scope");
  return entry.reason;
}

export async function* iterateCodexThreadIndex(sourceRoot: string, input: CodexThreadIndexInput = {}) {
  const { root, rows, limit } = await readCodexThreadIndexRows(sourceRoot, input);
  for (let index = 0; index < Math.min(rows.length, limit); index++) {
    throwIfNativeSourceStopping(input.signal);
    const row = rows[index]!;
    let entry = input.metadataOnly && !input.collectionScope ? classifyThread(row, root) : await classifyIndexedThread(row, root, input.signal);
    if (entry.status === "excluded") {
      const { cwd, ...publicEntry } = entry;
      entry = input.collectionScope && isCodexNonTextScope(entry.reason)
        ? { ...publicEntry, ...(typeof (cwd ?? row.cwd) === "string" ? { cwd: (cwd ?? row.cwd) as string } : {}) }
        : publicEntry;
    }
    yield { entry, hasMore: index + 1 < rows.length };
  }
}

/** A bounded view of Codex's source index; candidates are not ownership or capture authorization. */
export async function readCodexThreadIndex(sourceRoot: string, input: CodexThreadIndexInput = {}) {
  const entries: CodexThreadIndexEntry[] = [];
  let hasMore = false;
  for await (const next of iterateCodexThreadIndex(sourceRoot, input)) {
    entries.push(next.entry); hasMore = next.hasMore;
  }
  return { version: 5 as const, checkedAt: new Date().toISOString(), entries,
    nextAfterId: hasMore ? entries.at(-1)!.sessionId : null };
}

export async function readCodexThreadIndexInventory(sourceRoot: string, scope: string, signal?: AbortSignal): Promise<CycleInventory> {
  const hash = createHash("sha256"); let count = 0, afterId: string | undefined;
  for (;;) {
    const { rows, limit } = await readCodexThreadIndexRows(sourceRoot, { afterId, limit: 500, metadataOnly: true, idsOnly: true, signal });
    for (const row of rows.slice(0, limit)) {
      if (!identifier(row.id) || afterId !== undefined && row.id <= afterId) throw Error("Invalid natural cycle index order");
      afterId = row.id; hash.update(JSON.stringify(row.id) + "\n"); count++;
    }
    if (rows.length <= limit) return { count, digest: hash.digest("hex"), scope: cycleDigest(scope) };
  }
}

export const SOURCE_INDEX_CWD_MISMATCH_REASON = "native_source_index_cwd_mismatch";
const cwdMismatchErrors = new WeakSet<object>();
const localCwdMismatch = (error: unknown) => typeof error === "object" && error !== null && cwdMismatchErrors.has(error);
export function isSourceIndexCwdMismatch(error: unknown): boolean {
  if (localCwdMismatch(error)) return true;
  try {
    return error instanceof InvocationError &&
      Object.getOwnPropertyDescriptor(error, "code")?.value === "invocation_failed" &&
      Object.getOwnPropertyDescriptor(error, "function_id")?.value === "mem::codex-source-index" &&
      Object.getOwnPropertyDescriptor(error, "message")?.value === `invocation_failed: ${SOURCE_INDEX_CWD_MISMATCH_REASON}`;
  } catch { return false; }
}

/** Exact, scoped metadata lookup. It never opens a rollout or authorizes capture/repair. */
export async function lookupCodexSourceIndex(kv: StateKV, input: { project?: unknown; sessionId?: unknown },
  managed: { sourceRoot: string; agentId: string }, signal?: AbortSignal, readIndex: typeof readCodexThreadIndex = readCodexThreadIndex) {
  let ownedMismatch: Error | undefined;
  try {
    return await lookupScopedSourceIndex(kv, input, managed, signal, readIndex, () => {
      ownedMismatch = Error(SOURCE_INDEX_CWD_MISMATCH_REASON);
      ownedMismatch.stack = undefined;
      return ownedMismatch;
    });
  } catch (error) {
    if (ownedMismatch && error === ownedMismatch) cwdMismatchErrors.add(ownedMismatch);
    else {
      // This SDK preserves only a fixed invocation_failed message. An unrelated
      // dependency error (including a prior call's error) must not mimic it.
      try {
        if (!(error instanceof Error)) throw Error("Source index scope denied");
        const message = Object.getOwnPropertyDescriptor(error, "message");
        if (!message || !("value" in message) || typeof message.value !== "string" ||
            [SOURCE_INDEX_CWD_MISMATCH_REASON, `invocation_failed: ${SOURCE_INDEX_CWD_MISMATCH_REASON}`].includes(message.value)) {
          throw Error("Source index scope denied");
        }
      } catch { throw Error("Source index scope denied"); }
    }
    throw error;
  }
}

async function lookupScopedSourceIndex(kv: StateKV, input: { project?: unknown; sessionId?: unknown },
  managed: { sourceRoot: string; agentId: string }, signal: AbortSignal | undefined,
  readIndex: typeof readCodexThreadIndex, cwdMismatch: () => Error) {
  if (!identifier(input.project) || !identifier(input.sessionId) || !identifier(managed.agentId)) {
    throw Error("Exact project, session and managed agent are required");
  }
  const { project, sessionId } = input;
  const scope = (session: Session | null) => {
    if (!session || session.id !== sessionId || session.project !== project || session.agentId !== managed.agentId ||
        typeof session.cwd !== "string" || isExcludedCodexAmbientSession(session)) throw Error("Source index scope denied");
    const state = session.codexNativeCapture, source = state?.source;
    return structuredClone({ cwd: canonicalCodexCwd(session.cwd),
      source: source && { sessionId: source.sessionId, relativePath: source.relativePath, continuation: source.continuation },
      cursor: state?.cursor && { version: state.cursor.version, fileIdentity: state.cursor.fileIdentity },
      cursorReason: state?.cursorDiagnostic?.reason,
      ...(state?.metadataIntent !== undefined ? { pendingMetadataVersion: metadataAuditDigest(state.metadataIntent) } : {}) });
  };
  const initial = await kv.get<Session>(KV.sessions, sessionId);
  const before = scope(initial), initialSession = structuredClone(initial);
  const page = await readIndex(managed.sourceRoot, { sessionId, limit: 1, metadataOnly: true, signal });
  const indexed = structuredClone({ version: page.version, entries: page.entries, nextAfterId: page.nextAfterId });
  const entry = page.entries[0];
  const base = { readOnly: true as const, sessionId, project, checkedAt: page.checkedAt,
    evidence: "index_and_file_metadata_only" as const, contentIdentityVerified: false as const };
  const unchanged = async (entireSession = false) => {
    throwIfNativeSourceStopping(signal);
    const after = await readIndex(managed.sourceRoot, { sessionId, limit: 1, metadataOnly: true, signal });
    if (!isDeepStrictEqual(indexed, { version: after.version, entries: after.entries, nextAfterId: after.nextAfterId })) throw Error("Source index binding changed");
    const current = await kv.get<Session>(KV.sessions, sessionId);
    throwIfNativeSourceStopping(signal);
    if (!isDeepStrictEqual(before, scope(current)) || entireSession && !isDeepStrictEqual(initialSession, current)) throw Error("Source index scope changed");
  };
  const captureMetadata = (files?: { jsonl: boolean; zstd: boolean }, recordedPath?: string, indexedPath?: string) => {
    let hasContinuation: boolean | null = null;
    let storedCursorRepresentation: "zstd" | "plain_file" | "continuation" | "unknown" = "unknown";
    if (before.source?.sessionId === sessionId) {
      if (before.source.continuation === undefined) hasContinuation = false;
      else {
        try { validateCodexContinuation(before.source.continuation); hasContinuation = true; }
        catch { /* Malformed saved metadata stays unknown. */ }
      }
      const cursor = before.cursor, identity = cursor?.fileIdentity;
      if (cursor && [1, 2].includes(cursor.version) && typeof identity === "string") {
        if (hasContinuation === true && /^[a-f0-9]{64}$/.test(identity)) storedCursorRepresentation = "continuation";
        else if (hasContinuation === false) {
          const plain = /^((?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?):((?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?)$/.exec(identity);
          const zstd = /^zstd:\["(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))+",((?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?),((?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?),((?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?),(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?)\]$/.exec(identity);
          const canonicalInteger = (token: string, serialize: (value: number) => string | undefined) => {
            const value = Number(token);
            return Number.isFinite(value) && Number.isInteger(value) && value >= 0 && serialize(value) === token;
          };
          const mtime = zstd ? Number(zstd[4]) : Number.NaN;
          if (plain && plain.slice(1).every(value => canonicalInteger(value, String))) storedCursorRepresentation = "plain_file";
          else if (zstd && zstd.slice(1, 4).every(value => canonicalInteger(value, JSON.stringify)) &&
              Number.isFinite(mtime) && JSON.stringify(mtime) === zstd[4]) storedCursorRepresentation = "zstd";
        }
      }
    }
    const savedCursorReason = ["version", "hold_mode", "file_identity", "source_identity", "byte_offset", "ordinal", "anchor", "parser"].includes(before.cursorReason ?? "")
      ? before.cursorReason : null;
    return { ...(before.pendingMetadataVersion ? { pendingMetadataVersion: before.pendingMetadataVersion } : {}),
      recordedPathMatchesIndexed: recordedPath !== undefined && indexedPath !== undefined ? recordedPath === indexedPath : null,
      storedCursorRepresentation, indexedTransport: !files ? "unknown" : files.jsonl ? files.zstd ? "both" : "plain" : files.zstd ? "zstd" : "none",
      hasContinuation, savedCursorReason };
  };
  if (!entry || entry.status !== "candidate") {
    await unchanged();
    return { ...base, status: entry?.status ?? "not_indexed", ...(entry && { reason: entry.reason }), captureMetadata: captureMetadata() };
  }
  if (entry.sessionId !== sessionId) throw Error("Source index scope denied");
  if (entry.cwd !== before.cwd) {
    if (page.entries.length !== 1 || page.nextAfterId !== null || typeof entry.cwd !== "string" ||
        canonicalCodexCwd(entry.cwd) !== entry.cwd) throw Error("Source index scope denied");
    await unchanged(true);
    throw cwdMismatch();
  }
  const present = async (suffix: string) => {
    throwIfNativeSourceStopping(signal);
    const path = join(managed.sourceRoot, entry.sourcePath + suffix);
    try {
      await rejectLinkedComponents(path);
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || canonicalCodexCwd(await realpath(path)) !== canonicalCodexCwd(path)) {
        throw Error("Unsafe indexed source path");
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  };
  const files = { jsonl: await present(""), zstd: await present(".zst") };
  let recordedPath: string | undefined;
  if (before.source?.sessionId === sessionId) {
    try { recordedPath = codexSourceRelativePath(managed.sourceRoot, join(managed.sourceRoot, before.source.relativePath)); }
    catch { /* Invalid previous provenance cannot support a path comparison. */ }
  }
  await unchanged();
  return { ...base, status: "indexed", indexedArchived: entry.archived,
    location: entry.sourcePath.startsWith("archived_sessions/") ? "archived_sessions" : "sessions",
    logicalPathSha256: createHash("sha256").update(entry.sourcePath).digest("hex"),
    differsFromRecordedPath: recordedPath === undefined ? null : recordedPath !== entry.sourcePath,
    files, captureMetadata: captureMetadata(files, recordedPath, entry.sourcePath) };
}
