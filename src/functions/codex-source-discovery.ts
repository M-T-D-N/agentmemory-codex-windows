import { throwIfNativeSourceStopping } from "../shutdown.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { join, posix } from "node:path";
import { lstat } from "node:fs/promises";
import type { CodexCaptureExclusion, Session } from "../types.js";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import { withObservationWrite } from "../state/observation-write.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { prepareSessionStart, seedSourceSessionActivity, sessionLifecycleLockKey } from "./session-lifecycle.js";
import { canonicalCodexCwd, codexSourceIdentityDigest, readCodexSourceIdentity, validateCodexContinuation, withReadOnlyCodexSource } from "./codex-source-identity.js";
import { isExcludedCodexAmbientSession } from "./observation-visibility.js";
import { recordAudit } from "./audit.js";
import { readCodexWindow, readCodexWindowFromFile } from "../replay/codex-window.js";
import { initialCodexParseState } from "../replay/codex-record.js";
import { CodexReadBudget } from "../replay/codex-read-budget.js";
import { readCodexThreadIndex, type CodexThreadCandidate } from "./codex-source-index.js";
import { readArchiveVisibility } from "./archive.js";
import { initializeCodexSourceCapture, relocateCodexSourceCapture } from "./codex-source-capture.js";

const exact = (value: unknown): value is string => typeof value === "string" && value.length > 0 &&
  value.length <= 512 && value.trim() === value && value !== "*";

function matchesCaptureScope(session: Session, candidate: CodexThreadCandidate) {
  const canonical = canonicalCodexCwd(session.cwd!);
  const capture = session.codexNativeCapture;
  if (!capture) return canonical === candidate.cwd;
  return Boolean(capture &&
    capture.source.sessionId === session.id && capture.source.source === candidate.source &&
    canonicalCodexCwd(capture.captureCwd ?? capture.source.cwd) === canonical);
}

export function existingCodexDiscoveryStatus(session: Session, candidate: CodexThreadCandidate, agentId: string) {
  if (isExcludedCodexAmbientSession(session)) return "excluded" as const;
  if (session.id !== candidate.sessionId || session.agentId !== agentId || !exact(session.project) || typeof session.cwd !== "string") return "reconcile_required" as const;
  try { if (!matchesCaptureScope(session, candidate)) return "reconcile_required" as const; }
  catch { return "reconcile_required" as const; }
  if (!session.codexNativeCapture) return "inspect" as const;
  if (session.codexNativeCapture.metadataIntent !== undefined) return "reconcile_required" as const;
  if (session.codexNativeCapture.source?.sessionId !== session.id || session.codexNativeCapture.source?.source !== candidate.source) return "reconcile_required" as const;
  return session.semanticGraphCompletionVersion === 1 &&
    [1, 2].includes(session.codexNativeCapture?.version ?? 0) && session.codexNativeCapture.cursor &&
    ["pending", "caught_up", "caught_up_with_holds", "unknown"].includes(session.codexNativeCapture.status)
    ? session.codexNativeCapture.source.relativePath === candidate.sourcePath ? "managed" as const : "relocate" as const
    : "reconcile_required" as const;
}

// A continuation's logical identity contains its prior segment's path. Full
// correspondence alone cannot authorize replacing the original physical cursor.
async function relocateArchivedContinuation(kv: StateKV, session: Session, candidate: CodexThreadCandidate,
  managed: Parameters<typeof discoverCodexSession>[2],
) {
  const state = session.codexNativeCapture!, previous = state.cursor!;
  const oldBase = validateCodexContinuation(state.source.continuation).sourcePath;
  const archivedMove = (before: string, after: string) => before.startsWith("sessions/") &&
    posix.dirname(after) === "archived_sessions" && posix.basename(before) === posix.basename(after);
  if (!oldBase || !candidate.archived || !archivedMove(state.source.relativePath, candidate.sourcePath) ||
      state.version !== 1 || previous.version !== 1 || state.source.fork || state.metadataIntent !== undefined ||
      state.sourceHolds?.length || state.unresolvedCaptures?.length || state.captureCwd !== undefined ||
      !matchesCaptureScope(session, candidate) || candidate.cwd !== canonicalCodexCwd(session.cwd!) ||
      canonicalCodexCwd(state.source.cwd) !== candidate.cwd || session.semanticGraphCompletionVersion !== 1 ||
      !["pending", "caught_up", "unknown", "reconcile_required"].includes(state.status) ||
      state.issue !== undefined && !["native_source_missing", "native_source_cursor_invalid"].includes(state.issue) ||
      state.issue === "native_source_cursor_invalid" && state.cursorDiagnostic?.reason !== "file_identity") {
    return { status: "reconcile_required" as const, reason: "relocated_source_identity_changed" };
  }
  const reject = (): never => { throw Error("Unresolved capture correspondence or legacy forget provenance prevents initialization"); };
  const absent = async (path: string) => {
    try { await lstat(join(managed.sourceRoot, path)); reject(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  };
  const verifyIndex = async () => {
    const page = await readCodexThreadIndex(managed.sourceRoot, { sessionId: session.id, limit: 1, metadataOnly: true, signal: managed.signal });
    const indexed = page.entries[0];
    const identity = (entry: CodexThreadCandidate) => { const fields = { ...entry }; delete fields.hasConversationEvidence; return fields; };
    if (page.entries.length !== 1 || page.nextAfterId || indexed?.status !== "candidate" ||
        !isDeepStrictEqual(identity(indexed), identity(candidate))) reject();
    if (!isDeepStrictEqual(await kv.get(KV.sessions, session.id), session)) reject();
  };
  const scope = { sessionId: session.id, project: session.project, sourcePath: candidate.sourcePath };
  const budget = new CodexReadBudget({}, managed.signal);
  const initializeManaged = { ...managed, readBudget: budget };
  return withReadOnlyCodexSource(managed.sourceRoot, candidate.sourcePath, session.id, async (source, file) => {
    const newBase = source.continuation && validateCodexContinuation(source.continuation).sourcePath;
    if (!newBase || !archivedMove(oldBase, newBase) || source.fork || !file.continuationIdentityAt || !file.continuationContentDigest ||
        !isDeepStrictEqual(source, { ...state.source, relativePath: candidate.sourcePath,
          continuation: { ...state.source.continuation!, sourcePath: newBase } })) reject();
    if (file.sourceTransports?.current !== "plain") {
      return { status: "reconcile_required" as const, reason: "relocated_source_identity_changed" };
    }
    if (file.sourceTransports.prior === "zstd") {
      return { status: "reconcile_required" as const, reason: "archived_continuation_transport_requires_reconciliation" };
    }
    const snapshot = await file.stat();
    const physicalPaths = await Promise.all([source.relativePath, newBase!].map(async path => ({
      path, stat: await lstat(join(managed.sourceRoot, path)),
    })));
    const verifyWindow = async () => {
      budget.check();
      const current = await file.stat();
      if (!isDeepStrictEqual(current, snapshot)) reject();
      for (const { path, stat: before } of physicalPaths) {
        const after = await lstat(join(managed.sourceRoot, path));
        if (!after.isFile() || after.isSymbolicLink() || after.dev !== before.dev || after.ino !== before.ino ||
            after.size !== before.size || after.mtimeMs !== before.mtimeMs) reject();
      }
    };
    const verifyOrigin = async (fresh: boolean) => {
      await verifyIndex();
      for (const path of [state.source.relativePath, oldBase]) { await absent(path); await absent(path + ".zst"); }
      for (const path of [source.relativePath, newBase!]) {
        const stat = await lstat(join(managed.sourceRoot, path));
        if (!stat.isFile() || stat.isSymbolicLink()) reject();
        await absent(path + ".zst");
      }
      const originIdentity = await file.continuationIdentityAt!(oldBase);
      if (originIdentity !== previous.fileIdentity || previous.sourceIdentity !== codexSourceIdentityDigest(state.source)) reject();
      const opened = await file.stat();
      if (fresh) await withReadOnlyCodexSource(managed.sourceRoot, candidate.sourcePath, session.id, async (currentSource, currentFile) => {
        const current = await currentFile.stat();
        if (!isDeepStrictEqual(currentSource, source) || current.identity !== opened.identity ||
            current.size !== opened.size || current.mtimeMs !== opened.mtimeMs) reject();
      }, budget);
      const originFile = { ...file, stat: async () => ({ ...await file.stat(), identity: originIdentity }) };
      const tail = await readCodexWindowFromFile({ sourceRoot: managed.sourceRoot, sourcePath: candidate.sourcePath,
        sessionId: session.id, cursor: previous, maxBytes: 16 * 1024 * 1024, maxMessages: 1, includeExcludedMessages: true }, state.source, originFile);
      const metadata = new Set(["non_conversation_event", "turn_context", "compaction_metadata", "host_world_state", "host_telemetry"]);
      if (!tail.caughtUp || tail.issue || tail.messages.length || tail.legacyMessages?.length || tail.legacyUserItems?.length ||
          Object.keys(tail.excluded).some(reason => !metadata.has(reason)) || !isDeepStrictEqual(tail.cursor.parser, previous.parser)) reject();
      const physical = await file.stat();
      return { ...tail.cursor, fileIdentity: physical.identity!, sourceIdentity: codexSourceIdentityDigest(source) };
    };
    const expectedCursor = await verifyOrigin(false);
    const contentDigest = await file.continuationContentDigest!();
    const readWindow: typeof readCodexWindow = async options => {
      if (options.sourcePath !== candidate.sourcePath || options.sessionId !== session.id) reject();
      await verifyWindow();
      const result = await readCodexWindowFromFile(options, source, file);
      if (result.caughtUp && !isDeepStrictEqual(result.cursor, expectedCursor)) reject();
      await verifyWindow();
      return result;
    };
    const preview = await initializeCodexSourceCapture(kv, { ...scope, dryRun: true }, initializeManaged, readWindow);
    const zeroCounts = ["missing", "adopt", "linkDuplicateCaptures", "sourceHoldCount", "unresolvedCaptureCount", "recoverRaw", "excluded",
      "restoreTerminalLf", "retainedSourceMessageCount", "adoptRetainedSource", "restoreLegacyPromptWhitespace", "restoreLegacyFinalDisplay",
      "restoreLegacySynthetic", "adoptExcludedFinal", "restoreLegacyTimestamp", "adoptDelayedFinal", "adoptImportedUserItem",
      "adoptDelayedHook", "restoreImageReadDiagnostic", "restoreLegacyRecoveryParts", "restoreLegacyImageText"] as const;
    if (!("expectedVersion" in preview) || !("duplicateCaptures" in preview)) return reject();
    if (zeroCounts.some(key => preview[key] !== 0) || preview.duplicateCaptures.length ||
        preview.verifiedCurrentCwd || "restoredFirstPromptSourceKey" in preview) reject();
    await relocateCodexSourceCapture(kv, { ...scope, expectedVersion: preview.expectedVersion }, initializeManaged, readWindow,
      { session, cursor: expectedCursor, verify: async final => {
        if (final) {
          if (!isDeepStrictEqual(await verifyOrigin(true), expectedCursor) ||
              await file.continuationContentDigest!() !== contentDigest) reject();
          await verifyWindow();
        }
        else { await verifyIndex(); await verifyWindow(); }
      } });
    return { status: "relocated" as const, project: session.project };
  }, budget);
}

async function relocateCodexSource(kv: StateKV, candidate: CodexThreadCandidate,
  managed: { sourceRoot: string; agentId: string; signal?: AbortSignal },
) {
  return withObservationWrite(() => withKeyedLock(sessionLifecycleLockKey(candidate.sessionId), async () => {
    const session = await kv.get<Session>(KV.sessions, candidate.sessionId);
    if (!session) return { status: "reconcile_required" as const };
    const status = existingCodexDiscoveryStatus(session, candidate, managed.agentId);
    if (status !== "relocate") return { status: status === "inspect" ? "reconcile_required" as const : status };
    const state = session.codexNativeCapture!;
    const verified = await readCodexWindow({ sourceRoot: managed.sourceRoot, signal: managed.signal, sourcePath: candidate.sourcePath,
      sessionId: session.id, cursor: state.cursor, sourceHolds: state.sourceHolds, maxBytes: 1, maxMessages: 1 });
    if (verified.source.source !== candidate.source ||
        (state.captureCwd !== undefined && typeof state.captureCwd !== "string") ||
        !matchesCaptureScope(session, candidate) ||
        !isDeepStrictEqual({ ...state.source, relativePath: verified.source.relativePath }, verified.source)) {
      return { status: "reconcile_required" as const, reason: "relocated_source_identity_changed" };
    }
    throwIfNativeSourceStopping(managed.signal);
    await recordAudit(kv, "observe", "mem::codex-source-discover", [session.id], { phase: "source-relocation", project: session.project });
    await kv.set(KV.sessions, session.id, { ...session, codexNativeCapture: {
      ...state, source: verified.source, status: "pending", issue: undefined,
    } });
    return { status: "relocated" as const, project: session.project };
  }));
}

async function rediscoverArchivedMissingSource(kv: StateKV, candidate: CodexThreadCandidate,
  managed: { sourceRoot: string; agentId: string; signal?: AbortSignal },
) {
  return withObservationWrite(() => withKeyedLock(sessionLifecycleLockKey(candidate.sessionId), async () => {
    const session = await kv.get<Session>(KV.sessions, candidate.sessionId);
    if (!session || existingCodexDiscoveryStatus(session, candidate, managed.agentId) !== "managed") return { status: "reconcile_required" as const };
    const state = session.codexNativeCapture!;
    if (state.status !== "unknown" || state.issue !== "native_source_missing" ||
        !(await readArchiveVisibility(kv))({ kind: "session", id: session.id })) return { status: "managed" as const };
    let verified: Awaited<ReturnType<typeof readCodexWindow>>;
    try {
      verified = await readCodexWindow({ sourceRoot: managed.sourceRoot, signal: managed.signal, sourcePath: candidate.sourcePath,
        sessionId: session.id, cursor: state.cursor, sourceHolds: state.sourceHolds, maxBytes: 1, maxMessages: 1 });
    } catch (error) {
      throwIfNativeSourceStopping(managed.signal);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "managed" as const };
      const replaced = error instanceof Error && error.message === "Codex source cursor is invalid, replaced or truncated; reconciliation is required";
      const reason = replaced ? "returned_source_requires_reconciliation" : "native_source_read_failed";
      const status = replaced ? "reconcile_required" as const : "unknown" as const;
      await kv.set(KV.sessions, session.id, { ...session, codexNativeCapture: { ...state,
        status, issue: reason, checkedAt: new Date().toISOString() } });
      return { status, reason };
    }
    if (!isDeepStrictEqual(state.source, verified.source)) {
      await kv.set(KV.sessions, session.id, { ...session, codexNativeCapture: { ...state,
        status: "reconcile_required", issue: "returned_source_identity_changed", checkedAt: new Date().toISOString() } });
      return { status: "reconcile_required" as const, reason: "returned_source_identity_changed" };
    }
    throwIfNativeSourceStopping(managed.signal);
    await recordAudit(kv, "observe", "mem::codex-source-discover", [session.id], {
      phase: "archived-source-return-verified", project: session.project,
    });
    await kv.set(KV.sessions, session.id, { ...session, codexNativeCapture: { ...state, status: "pending", issue: undefined } });
    return { status: "relocated" as const, project: session.project };
  }));
}

export async function discoverCodexSession(kv: StateKV, candidate: CodexThreadCandidate,
  managed: { sourceRoot: string; agentId: string; signal?: AbortSignal; projectForCwd: (cwd: string) => string },
) {
  throwIfNativeSourceStopping(managed.signal);
  if (candidate.status !== "candidate" || !exact(candidate.sessionId) || !exact(managed.agentId)) throw Error("Exact native discovery identity is required");
  const existing = await kv.get<Session>(KV.sessions, candidate.sessionId);
  if (existing) {
    const status = existingCodexDiscoveryStatus(existing, candidate, managed.agentId);
    if (status !== "excluded" && existing.agentId === managed.agentId && existing.codexNativeCapture &&
        (["native_source_missing", "native_source_cursor_invalid"].includes(existing.codexNativeCapture.issue ?? "") ||
          status === "relocate" && existing.codexNativeCapture.cursor?.fileIdentity.startsWith("zstd:")) &&
        existing.codexNativeCapture.cursor) {
      const plain = await lstat(join(managed.sourceRoot, candidate.sourcePath)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      const previousCompressed = existing.codexNativeCapture.cursor.fileIdentity.startsWith("zstd:");
      const compressed = !plain ? await lstat(join(managed.sourceRoot, candidate.sourcePath + ".zst")).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        }) : null;
      const continuation = existing.codexNativeCapture.source.continuation;
      const basePath = continuation ? validateCodexContinuation(continuation).sourcePath : undefined;
      const archiveReturn = candidate.archived === false && candidate.sourcePath.startsWith("sessions/") &&
        posix.dirname(existing.codexNativeCapture.source.relativePath) === "archived_sessions" &&
        posix.basename(candidate.sourcePath) === posix.basename(existing.codexNativeCapture.source.relativePath);
      if (status === "relocate" && (candidate.archived && candidate.sourcePath.startsWith("archived_sessions/") || archiveReturn) &&
          previousCompressed && !basePath && !plain && compressed?.isFile() && !compressed.isSymbolicLink()) {
        const scope = { sessionId: candidate.sessionId, project: existing.project, sourcePath: candidate.sourcePath, metadataOnly: true as const };
        const expectedArchived = candidate.archived;
        const readTransitionIndex: typeof readCodexThreadIndex = async (...args) => {
          const page = await readCodexThreadIndex(...args);
          if (page.entries.length !== 1 || page.entries[0]?.status !== "candidate" || page.entries[0].archived !== expectedArchived) {
            throw Error("Indexed compressed relocation archive status changed");
          }
          return page;
        };
        const preview = await initializeCodexSourceCapture(kv, { ...scope, dryRun: true }, managed, undefined, readTransitionIndex);
        if (!("expectedVersion" in preview)) throw Error("Archived compressed relocation did not produce a correspondence preview");
        await initializeCodexSourceCapture(kv, { ...scope, dryRun: false, expectedVersion: preview.expectedVersion,
          reason: "Compressed source archive transition after strict full correspondence verification" }, managed, undefined, readTransitionIndex);
        return { status: "relocated" as const, project: existing.project };
      }
      let compressedBase = false;
      if (basePath && existing.codexNativeCapture.cursorDiagnostic?.reason === "file_identity") {
        const stat = (path: string) => lstat(join(managed.sourceRoot, path)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (!await stat(basePath)) {
          const base = await stat(basePath + ".zst");
          compressedBase = Boolean(base?.isFile() && !base.isSymbolicLink());
        }
      }
      if (compressedBase || (plain ? previousCompressed && plain.isFile() && !plain.isSymbolicLink()
          : !previousCompressed && compressed?.isFile() && !compressed.isSymbolicLink())) {
          const source = await readCodexSourceIdentity(managed.sourceRoot, candidate.sourcePath, candidate.sessionId, managed.signal);
          if (!isDeepStrictEqual(source, { ...existing.codexNativeCapture.source, relativePath: source.relativePath })) return { status: "reconcile_required" as const,
            reason: "source_identity_changed" };
          const scope = { sessionId: candidate.sessionId, project: existing.project, sourcePath: candidate.sourcePath };
          const preview = await initializeCodexSourceCapture(kv, { ...scope, dryRun: true }, managed);
          if (!("expectedVersion" in preview)) throw Error("Compressed source transition did not produce a correspondence preview");
          await initializeCodexSourceCapture(kv, { ...scope, dryRun: false, expectedVersion: preview.expectedVersion,
            reason: "Compressed archive transition after complete native correspondence verification" }, managed);
          return { status: "initialized" as const, project: existing.project };
      }
    }
    if (existing.agentId === managed.agentId && exact(existing.project) && typeof existing.cwd === "string" &&
        existing.codexNativeCapture?.source.continuation && existing.codexNativeCapture.cursor &&
        existing.codexNativeCapture.source.relativePath !== candidate.sourcePath && candidate.archived && status !== "excluded") {
      const plain = await lstat(join(managed.sourceRoot, candidate.sourcePath)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null; throw error;
      });
      if (plain?.isFile() && !plain.isSymbolicLink()) {
        const oldBase = validateCodexContinuation(existing.codexNativeCapture.source.continuation).sourcePath;
        const exists = async (path: string) => lstat(join(managed.sourceRoot, path)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null; throw error;
        });
        if (oldBase && !await exists(oldBase) && !await exists(oldBase + ".zst")) {
          return relocateArchivedContinuation(kv, structuredClone(existing), candidate, managed);
        }
      }
    }
    if (status === "relocate") return relocateCodexSource(kv, candidate, managed);
    if (status === "managed" && existing.codexNativeCapture?.status === "unknown" && existing.codexNativeCapture.issue === "native_source_missing") {
      return rediscoverArchivedMissingSource(kv, candidate, managed);
    }
    if (status !== "inspect") return { status };
  }
  let first: Awaited<ReturnType<typeof readCodexWindow>>;
  try {
    first = await readCodexWindow({ sourceRoot: managed.sourceRoot, signal: managed.signal, sourcePath: candidate.sourcePath,
      sessionId: candidate.sessionId, maxBytes: 16 * 1024 * 1024, maxMessages: 1 });
  } catch (error) {
    if (!existing && candidate.hasConversationEvidence === false && (error as NodeJS.ErrnoException).code === "ENOENT" &&
        !(await kv.list(KV.observations(candidate.sessionId), { includeDeleted: true })).length &&
        !await kv.get(KV.summaries, candidate.sessionId) &&
        !(await kv.list<CodexCaptureExclusion>(KV.codexCaptureExclusions)).some(row => row.sessionId === candidate.sessionId)) {
      return { status: "pending" as const, reason: "source_not_created" };
    }
    throw error;
  }
  if (first.source.source !== candidate.source || (!existing && canonicalCodexCwd(first.source.cwd) !== candidate.cwd)) {
    return { status: "reconcile_required" as const, reason: "indexed_source_identity_changed" };
  }
  if (first.issue) return { status: "unknown" as const, reason: first.issue.reason };
  if (!first.messages.length && !first.cursor.parser.normalSessionSeen) {
    return { status: "pending" as const, reason: first.caughtUp ? "no_conversation_messages" : "first_message_not_yet_verified" };
  }
  const discoveryCwd = existing?.cwd ?? first.source.cwd;
  const directory = await lstat(discoveryCwd).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  if (directory ? !directory.isDirectory() || directory.isSymbolicLink() : !existing) {
    return { status: "unknown" as const, reason: "project_directory_unavailable" };
  }
  const project = directory ? managed.projectForCwd(discoveryCwd) : existing!.project;
  if (!exact(project)) throw Error("Native discovery requires an exact project");
  if (existing) {
    if (existing.project !== project) return { status: "reconcile_required" as const, reason: "existing_project_does_not_match_source" };
    const scope = { sessionId: candidate.sessionId, project, sourcePath: candidate.sourcePath };
    const bounded = { sourceRoot: managed.sourceRoot, agentId: managed.agentId, maxInventoryWindows: 4, signal: managed.signal };
    const preview = await initializeCodexSourceCapture(kv, { ...scope, dryRun: true }, bounded);
    if (!("expectedVersion" in preview)) throw Error("Native initialization did not produce a correspondence preview");
    await initializeCodexSourceCapture(kv, { ...scope, dryRun: false, expectedVersion: preview.expectedVersion,
      reason: "Automatic native transition after exact existing observation correspondence" }, bounded);
    return { status: "initialized" as const, project };
  }
  return withObservationWrite(() => withKeyedLock(sessionLifecycleLockKey(candidate.sessionId), async () => {
    const current = await kv.get<Session>(KV.sessions, candidate.sessionId);
    if (current) {
      const status = existingCodexDiscoveryStatus(current, candidate, managed.agentId);
      return { status: status === "inspect" || status === "relocate" ? "reconcile_required" as const : status };
    }
    const exclusions = await kv.list<CodexCaptureExclusion>(KV.codexCaptureExclusions);
    if (exclusions.some(row => row.sessionId === candidate.sessionId) ||
        (await kv.list(KV.observations(candidate.sessionId), { includeDeleted: true })).length ||
        await kv.get(KV.summaries, candidate.sessionId)) {
      return { status: "reconcile_required" as const, reason: "prior_source_lifecycle_exists" };
    }
    const now = new Date().toISOString();
    const prepared = prepareSessionStart(null, { sessionId: candidate.sessionId, project,
      cwd: first.source.cwd, agentId: managed.agentId }, first.source.createdAt);
    if (!prepared.success) throw Error(prepared.error);
    const activitySession = seedSourceSessionActivity(prepared.session, first.messages.filter(message => !message.legacyExcludedReason).map(message => message.timestamp), first.source.createdAt, now);
    const session: Session = { ...activitySession, status: candidate.archived ? "completed" : "active", updatedAt: now,
      semanticGraphCompletionVersion: 1, semanticGraphStatus: "pending", codexNativeCapture: {
        version: 1, source: first.source, initializedAt: now, status: "pending", snapshotBytes: first.snapshotBytes,
        cursor: { ...first.cursor, byteOffset: 0, ordinal: 0,
          anchor: createHash("sha256").update("").digest("hex"), parser: initialCodexParseState(Boolean(first.source.fork)) },
      } };
    throwIfNativeSourceStopping(managed.signal);
    await recordAudit(kv, "observe", "mem::codex-source-discover", [session.id], { phase: "new-source", project });
    await kv.set(KV.sessions, session.id, session);
    return { status: "created" as const, project };
  }));
}
