import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readCodexThreadIndex, type CodexThreadCandidate } from "./codex-source-index.js";
import type { CodexCaptureExclusion, CompressedObservation, Session } from "../types.js";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import { isExcludedCodexAmbientSession } from "./observation-visibility.js";
import { canonicalCodexCwd, codexSourceIdentityDigest, withReadOnlyCodexSource } from "./codex-source-identity.js";
import { readCodexWindow, readCodexWindowFromFile } from "../replay/codex-window.js";
import { matchCodexMessages, unmatchedCodexCaptures } from "../replay/codex-match.js";
import { readCodexRetainedSources } from "./codex-retained-source.js";
import { readCodexInventory } from "../replay/codex-inventory.js";
import { metadataAuditDigest } from "./metadata-audit-digest.js";

export interface CodexSourceInspectInput {
  project: string;
  sessionId: string;
  sourcePath?: string;
  includeTransports?: boolean;
  verifyEof?: boolean;
  limit?: number;
}

type InspectionScope = { sourceRoot: string; agentId: string };
type InspectionIndexEntry = Awaited<ReturnType<typeof readCodexThreadIndex>>["entries"][number];

function assertIndexedInspectionScope(input: CodexSourceInspectInput, managed: InspectionScope): void {
  if (!input || ![input.project, input.sessionId, managed.agentId].every(value =>
    typeof value === "string" && value.length > 0 && value.length <= 512 && value === value.trim() &&
    value !== "*" && !/[\x00-\x1f]/.test(value)) || !managed.sourceRoot ||
    (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 200))) {
    throw Error("Invalid indexed inspection scope");
  }
}

function exactInspectionOwner(session: Session | null | undefined, input: CodexSourceInspectInput, managed: InspectionScope): session is Session {
  return Boolean(session && session.id === input.sessionId && session.project === input.project &&
    session.agentId === managed.agentId && typeof session.cwd === "string" && !isExcludedCodexAmbientSession(session));
}

function matchingInspectionCandidate(entry: InspectionIndexEntry | undefined, session: Session): entry is CodexThreadCandidate {
  return Boolean(entry?.status === "candidate" && entry.sessionId === session.id && entry.cwd === canonicalCodexCwd(session.cwd!) &&
    (!session.codexNativeCapture?.source || entry.source === session.codexNativeCapture.source.source));
}

export async function inspectCodexSource(
  kv: StateKV, input: CodexSourceInspectInput,
  managed: InspectionScope,
  readWindow: typeof readCodexWindow = readCodexWindow,
  readIndex: typeof readCodexThreadIndex = readCodexThreadIndex,
) {
  if (input?.includeTransports !== undefined && typeof input.includeTransports !== "boolean") throw Error("includeTransports must be a boolean");
  if (input?.verifyEof !== undefined && (typeof input.verifyEof !== "boolean" || input.verifyEof && input.includeTransports !== true)) {
    throw Error("EOF verification requires a boolean option and continuation transport inspection");
  }
  if (input?.includeTransports === true) {
    if (typeof input.sourcePath !== "string" || readWindow !== readCodexWindow) throw Error("Transport inspection requires an explicit logical path and the original reader");
    return inspectCodexContinuationTransports(kv, input as CodexSourceInspectInput & { sourcePath: string }, managed, readIndex);
  }
  if (input?.sourcePath !== undefined) {
    return inspectCodexSourceAtPath(kv, input as CodexSourceInspectInput & { sourcePath: string }, managed, readWindow);
  }
  try {
    assertIndexedInspectionScope(input, managed);
    const session = await kv.get<Session>(KV.sessions, input.sessionId);
    if (!exactInspectionOwner(session, input, managed)) {
      throw Error("Indexed inspection scope denied");
    }
    const initial = structuredClone(session);
    const page = await readIndex(managed.sourceRoot, { sessionId: input.sessionId, limit: 1, metadataOnly: true });
    const entry = page.entries[0];
    if (page.entries.length !== 1 || !matchingInspectionCandidate(entry, session)) {
      throw Error("Indexed inspection candidate unavailable");
    }
    const indexed = structuredClone(entry);
    const result = await inspectCodexSourceAtPath(kv, { ...input, sourcePath: indexed.sourcePath }, managed, readWindow);
    const after = await readIndex(managed.sourceRoot, { sessionId: input.sessionId, limit: 1, metadataOnly: true });
    if (after.entries.length !== 1 || !isDeepStrictEqual(indexed, after.entries[0]) ||
      !isDeepStrictEqual(initial, await kv.get<Session>(KV.sessions, input.sessionId)) ||
      result.source.source !== indexed.source || canonicalCodexCwd(result.verifiedCurrentCwd ?? result.source.cwd) !== indexed.cwd ||
      (initial.codexNativeCapture?.source && codexSourceIdentityDigest(initial.codexNativeCapture.source) !== codexSourceIdentityDigest(result.source))) {
      throw Error("Indexed inspection binding changed");
    }
    return {
      readOnly: true, sessionId: result.sessionId, project: result.project,
      indexedSource: true, inspectedAt: result.inspectedAt, status: result.status,
      sourceResolution: { evidence: "exact_index_and_source_inventory" as const,
        logicalPathSha256: createHash("sha256").update(indexed.sourcePath).digest("hex"),
        sourceIdentitySha256: codexSourceIdentityDigest(result.source) },
      completeNativeInventory: result.completeNativeInventory, ownerReconciliationRequired: result.ownerReconciliationRequired,
      nativeMessageCount: result.nativeMessageCount, legacyExcludedMessageCount: result.legacyExcludedMessageCount,
      retainedSourceMessageCount: result.retainedSourceMessageCount, observationCount: result.observationCount,
      counts: result.counts, sourceHoldCount: result.sourceHoldCount,
      retainedUnresolvedCaptureCount: result.retainedUnresolvedCaptureCount, unmatchedCaptureCount: result.unmatchedCaptureCount,
      incompleteTail: result.incompleteTail, waitingForPrimary: result.waitingForPrimary,
      bytesReadThrough: result.bytesReadThrough, snapshotBytes: result.snapshotBytes,
      privateDetailsOmitted: true,
    };
  } catch {
    throw Error("Indexed source inspection unavailable, changed or scope denied");
  }
}

async function inspectCodexContinuationTransports(
  kv: StateKV, input: CodexSourceInspectInput & { sourcePath: string }, managed: InspectionScope,
  readIndex: typeof readCodexThreadIndex,
) {
  try {
    assertIndexedInspectionScope(input, managed);
    const session = await kv.get<Session>(KV.sessions, input.sessionId), initial = structuredClone(session);
    if (!exactInspectionOwner(session, input, managed) || !session.codexNativeCapture?.source.continuation) throw Error("Owner mismatch");
    const index = async () => {
      const page = await readIndex(managed.sourceRoot, { sessionId: input.sessionId, limit: 1, metadataOnly: true });
      const entry = page.entries[0];
      if (page.version !== 5 || page.nextAfterId !== null || page.entries.length !== 1 ||
          !matchingInspectionCandidate(entry, session) || entry.sourcePath !== input.sourcePath) throw Error("Index mismatch");
      return structuredClone(entry);
    };
    const indexed = await index();
    const result = await withReadOnlyCodexSource(managed.sourceRoot, input.sourcePath, session.id, async (source, file) => {
      const previous = session.codexNativeCapture!.source;
      if (!source.continuation || !isDeepStrictEqual(source, { ...previous, relativePath: source.relativePath,
          continuation: { ...previous.continuation!, sourcePath: source.continuation.sourcePath } })) throw Error("Source identity mismatch");
      const transports = file.sourceTransports;
      if (!transports || !["plain", "zstd"].includes(transports.current) || !transports.prior ||
          !["plain", "zstd"].includes(transports.prior)) throw Error("Opened transport unavailable");
      const reader: typeof readCodexWindow = options => options.sourcePath === input.sourcePath && options.sessionId === input.sessionId
        ? readCodexWindowFromFile(options, source, file) : readCodexWindow(options);
      const inspected = await inspectCodexSourceAtPath(kv, input, managed, reader);
      if (inspected.source.source !== indexed.source || canonicalCodexCwd(inspected.verifiedCurrentCwd ?? inspected.source.cwd) !== indexed.cwd) throw Error("Source scope mismatch");
      let eofProof;
      if (inspected.status === "ready" && inspected.verifiedCursorSha256) {
        const hashes = await file.readPhysicalHashes?.();
        if (!hashes?.prior) throw Error("Physical source bytes unavailable");
        const stored = session.codexNativeCapture!.cursor;
        eofProof = { currentSha256: hashes.current, priorSha256: hashes.prior, cursorSha256: inspected.verifiedCursorSha256,
          matchesStoredCursor: stored !== undefined && metadataAuditDigest(stored) === inspected.verifiedCursorSha256 };
      }
      return { ...inspected, eofProof, sourceTransports: { current: transports.current, prior: transports.prior },
        transportEvidence: "opened_current_and_prior" as const };
    });
    if (!isDeepStrictEqual(indexed, await index()) || !isDeepStrictEqual(initial, await kv.get(KV.sessions, session.id))) throw Error("Inspection binding changed");
    return {
      readOnly: true, indexedSource: true, privateDetailsOmitted: true, sessionId: result.sessionId, project: result.project,
      inspectedAt: result.inspectedAt, status: result.status, completeNativeInventory: result.completeNativeInventory,
      ownerReconciliationRequired: result.ownerReconciliationRequired, nativeMessageCount: result.nativeMessageCount,
      observationCount: result.observationCount, counts: result.counts, unmatchedCaptureCount: result.unmatchedCaptureCount,
      sourceHoldCount: result.sourceHoldCount, retainedUnresolvedCaptureCount: result.retainedUnresolvedCaptureCount,
      incompleteTail: result.incompleteTail, waitingForPrimary: result.waitingForPrimary,
      bytesReadThrough: result.bytesReadThrough, snapshotBytes: result.snapshotBytes,
      sourceResolution: { evidence: "exact_index_and_opened_source_inventory" as const,
        logicalPathSha256: createHash("sha256").update(indexed.sourcePath).digest("hex"),
        sourceIdentitySha256: codexSourceIdentityDigest(result.source),
        sourceIdentityMatchesStored: codexSourceIdentityDigest(session.codexNativeCapture!.source) === codexSourceIdentityDigest(result.source) },
      sourceTransports: result.sourceTransports, transportEvidence: result.transportEvidence,
      ...(result.eofProof ? { eofProof: result.eofProof } : {}),
    };
  } catch { throw Error("Continuation transport inspection unavailable, changed or scope denied"); }
}

async function inspectCodexSourceAtPath(
  kv: StateKV, input: CodexSourceInspectInput & { sourcePath: string },
  managed: InspectionScope, readWindow: typeof readCodexWindow,
) {
  if (!input || ![input.project, input.sessionId, input.sourcePath].every(value =>
    typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 2048) ||
    input.project === "*" || input.project.length > 512 || input.sessionId.length > 512 ||
    !managed.sourceRoot || !managed.agentId || managed.agentId === "*") throw Error("Exact source inspection scope is required");
  const limit = input.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw Error("Inspection limit must be between 1 and 200");
  const session = await kv.get<Session>(KV.sessions, input.sessionId);
  if (!session || session.id !== input.sessionId || session.project !== input.project ||
      typeof session.cwd !== "string" || isExcludedCodexAmbientSession(session)) throw Error("Canonical session does not permit source inspection");
  if (session.agentId && session.agentId !== managed.agentId) throw Error("Session belongs to a different agent");
  const canonicalSession = { id: session.id, project: session.project, agentId: session.agentId };
  const { messages, legacyMessages, last, exclusions } = await readCodexInventory({ sourceRoot: managed.sourceRoot,
    sourcePath: input.sourcePath, sessionId: input.sessionId, includeExcludedMessages: true, sourceHolds: session.codexNativeCapture?.sourceHolds }, readWindow);
  const canonicalCwd = canonicalCodexCwd(session.cwd);
  const transitioned = canonicalCodexCwd(last.source.cwd) !== canonicalCwd;
  if (transitioned && (!last.caughtUp || last.cursor.parser.cwd !== canonicalCwd)) throw Error("Native source and canonical session do not match");
  const observations = await kv.list<CompressedObservation>(KV.observations(input.sessionId), { includeDeleted: true });
  const captureExclusions = await kv.list<CodexCaptureExclusion>(KV.codexCaptureExclusions);
  const unresolvedCaptures = session.codexNativeCapture?.unresolvedCaptures;
  let compared = [...messages, ...legacyMessages];
  let decisions = matchCodexMessages(compared, observations, { ...input, agentId: managed.agentId, canonicalSession,
    completeNativeInventory: last.caughtUp, exclusions: captureExclusions, unresolvedCaptures });
  const unresolved = new Set(unmatchedCodexCaptures(observations, decisions).map(row => row.observationId));
  const retained = last.caughtUp ? await readCodexRetainedSources({ sourceRoot: managed.sourceRoot, sourcePath: input.sourcePath, sessionId: input.sessionId },
    compared, observations.filter(row => unresolved.has(row.id)), readWindow) : { messages: [], singlePhysicalSource: false };
  compared = [...compared, ...retained.messages];
  decisions = matchCodexMessages(compared, observations, { ...input, agentId: managed.agentId, canonicalSession,
    completeNativeInventory: last.caughtUp, exclusions: captureExclusions, unresolvedCaptures,
    singlePhysicalSource: retained.singlePhysicalSource, sourceCreatedAt: last.source.createdAt });
  const unmatched = unmatchedCodexCaptures(observations, decisions);
  const counts: Record<string, number> = {};
  const reasons: Record<string, number> = {};
  for (const decision of decisions) {
    counts[decision.action] = (counts[decision.action] ?? 0) + 1;
    if (decision.reason) reasons[decision.reason] = (reasons[decision.reason] ?? 0) + 1;
  }
  const current = await kv.get<Session>(KV.sessions, input.sessionId);
  if (!current || current.id !== session.id || isExcludedCodexAmbientSession(current) || current.project !== session.project || current.cwd !== session.cwd ||
      current.agentId !== session.agentId || current.observationCount !== session.observationCount || current.updatedAt !== session.updatedAt) {
    throw Error("Canonical session changed during inspection; retry the read-only comparison");
  }
  const ownerReconciliationRequired = session.agentId !== managed.agentId;
  const retainedIds = new Set(unresolvedCaptures?.map(row => row.observationId));
  const unreviewed = unmatched.some(row => !retainedIds.has(row.observationId));
  return {
    readOnly: true, sessionId: session.id, project: session.project, source: last.source,
    ...(transitioned ? { verifiedCurrentCwd: canonicalCwd } : {}),
    inspectedAt: new Date().toISOString(), completeNativeInventory: last.caughtUp,
    ...(input.verifyEof && last.caughtUp ? { verifiedCursorSha256: metadataAuditDigest(last.cursor) } : {}),
    ownerReconciliationRequired,
    status: last.issue || counts.blocked || ownerReconciliationRequired || (last.caughtUp && unreviewed) ? "blocked"
      : !last.caughtUp ? "incomplete" : session.codexNativeCapture?.sourceHolds?.length ? "ready_with_source_holds" : unmatched.length ? "ready_with_unresolved" : "ready",
    nativeMessageCount: messages.length, legacyExcludedMessageCount: legacyMessages.length, retainedSourceMessageCount: retained.messages.length,
    observationCount: observations.length, counts, reasons, exclusions,
    sourceHoldCount: session.codexNativeCapture?.sourceHolds?.length ?? 0, sourceHolds: session.codexNativeCapture?.sourceHolds ?? [],
    retainedUnresolvedCaptureCount: unresolvedCaptures?.length ?? 0,
    unmatchedCaptureCount: unmatched.length, unmatchedCaptures: unmatched.slice(0, limit),
    unmatchedCapturesTruncated: unmatched.length > limit,
    issue: last.issue, incompleteTail: last.incompleteTail, waitingForPrimary: last.waitingForPrimary,
    bytesReadThrough: last.cursor.byteOffset, snapshotBytes: last.snapshotBytes,
    details: decisions.slice(0, limit), detailsTruncated: decisions.length > limit,
  };
}
