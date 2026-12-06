import { createHash } from "node:crypto";
import { join, isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AuditEntry, CodexCaptureExclusion, CompressedObservation, Session } from "../types.js";
import type { StateKV } from "../state/kv.js";
import { isDeletedObservation } from "../state/kv.js";
import { KV } from "../state/schema.js";
import { ObservationRecoveryBusyError, withObservationRecovery, withObservationWrite } from "../state/observation-write.js";
import { withKeyedLock, tryWithKeyedLock } from "../state/keyed-mutex.js";
import { sessionLifecycleLockKey } from "./session-lifecycle.js";
import { isExcludedCodexAmbientSession } from "./observation-visibility.js";
import { canonicalCodexCwd, codexSourceIdentityDigest, codexSourceRelativePath, withReadOnlyCodexSource, type CodexSourceIdentity } from "./codex-source-identity.js";
import { readCodexThreadIndex } from "./codex-source-index.js";
import { readCodexInventory } from "../replay/codex-inventory.js";
import { readCodexWindow, readCodexWindowFromFile, validCodexCursorParser } from "../replay/codex-window.js";
import { matchCodexMessages, unmatchedCodexCaptures } from "../replay/codex-match.js";
import { CodexReadBudget } from "../replay/codex-read-budget.js";
import { isNativeSourceShutdown, throwIfNativeSourceStopping } from "../shutdown.js";
import { auditMonthOf, recordAudit } from "./audit.js";
import { METADATA_DIGEST_VERSION, metadataAuditDigest } from "./metadata-audit-digest.js";

export interface CodexSourceMetadataInput {
  project: string; sessionId: string; sourcePath: string; dryRun: boolean; metadataOnly?: boolean;
  metadataOnlyMode?: "finalize-audited";
  expectedVersion?: string; reason?: string; reconcileDuplicates?: boolean; retainUnmatched?: boolean;
  reviewSourceHolds?: boolean; reconcileSourceCwd?: boolean; readTimeoutMilliseconds?: number;
}
type Managed = { sourceRoot: string; agentId: string; maxInventoryWindows?: number; readBudget?: CodexReadBudget; signal?: AbortSignal };
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const exact = (value: unknown): value is string => typeof value === "string" && value.length > 0 &&
  value.length <= 512 && value === value.trim() && value !== "*" && !/[\x00-\x1f]/.test(value);
const sorted = <T extends { id: string }>(rows: T[]) => rows.slice().sort((a, b) => a.id.localeCompare(b.id));
const reject = (): never => { throw new Error("metadata_only_precondition"); };

const empty = (value: unknown) => value === undefined || (Array.isArray(value) && value.length === 0);
function validPhysicalIdentity(identity: unknown, source: CodexSourceIdentity, root: string): boolean {
  if (typeof identity !== "string" || !identity || identity.length > 65536) return false;
  try {
    if (codexSourceRelativePath(root, join(root, source.relativePath)) !== source.relativePath) return false;
    if (source.continuation) return /^[a-f0-9]{64}$/.test(identity);
    const plain = identity.split(":");
    if (plain.length === 2) return plain.every(token => {
      const n = Number(token);
      return Number.isFinite(n) && Number.isInteger(n) && n >= 0 && String(n) === token;
    });
    if (!identity.startsWith("zstd:")) return false;
    const tuple: unknown = JSON.parse(identity.slice(5));
    return Array.isArray(tuple) && tuple.length === 5 && JSON.stringify(tuple) === identity.slice(5) &&
      typeof tuple[0] === "string" && isAbsolute(tuple[0]) &&
      canonicalCodexCwd(tuple[0]) === canonicalCodexCwd(join(root, source.relativePath) + ".zst") &&
      tuple.slice(1, 4).every(n => typeof n === "number" && Number.isFinite(n) && Number.isInteger(n) && n >= 0) &&
      typeof tuple[4] === "number" && Number.isFinite(tuple[4]);
  } catch { return false; }
}
function validDiagnostic(value: unknown, previousIdentity: string): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return Object.keys(row).sort().join(",") === "expectedDigest,observedDigest,reason,snapshotBytes" &&
    row.reason === "file_identity" && row.expectedDigest === hash(previousIdentity) &&
    typeof row.observedDigest === "string" && /^[a-f0-9]{64}$/.test(row.observedDigest) &&
    Number.isSafeInteger(row.snapshotBytes) && (row.snapshotBytes as number) >= 0;
}
function validFailure(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return Object.keys(row).sort().join(",") === "observedAt,reason" &&
    typeof row.reason === "string" && ["native_source_missing", "native_source_cursor_invalid_file_identity"].includes(row.reason) &&
    typeof row.observedAt === "string" && Number.isFinite(Date.parse(row.observedAt));
}

export class CodexMetadataOnlyError extends Error {
  readonly code: "metadata_only_rejected" | "metadata_only_unknown" | "metadata_only_pending";
  constructor(unknownOutcome = false, readonly pendingVersion?: string, completionPending = false, prewriteContention = false) {
    super(completionPending && !unknownOutcome ? "Metadata-only source and audit are durably confirmed; exact-session intent remains pending finalization; deliberate review is required" : unknownOutcome ? "Metadata-only source reconciliation outcome is unknown; preserve evidence and do not automatically retry" :
      prewriteContention ? "Metadata-only source reconciliation blocked by lock contention before session work; this request made no changes; existing pending state was not inspected" :
      "Metadata-only source reconciliation rejected; no changes were requested");
    this.name = "CodexMetadataOnlyError";
    this.code = unknownOutcome ? "metadata_only_unknown" : completionPending ? "metadata_only_pending" : "metadata_only_rejected";
  }
}

async function hasScopedContentionDiagnostic(kv: StateKV, input: CodexSourceMetadataInput, managed: Managed): Promise<boolean> {
  try {
    if (![input.project, input.sessionId, managed.agentId].every(exact)) return false;
    const session = await kv.get<Session>(KV.sessions, input.sessionId);
    return !!session && session.id === input.sessionId && session.project === input.project && session.agentId === managed.agentId &&
      typeof session.cwd === "string" && !isExcludedCodexAmbientSession(session);
  } catch { return false; }
}

async function appliedMetadataAudit(kv: StateKV, sessionId: string,
  intent: NonNullable<NonNullable<Session["codexNativeCapture"]>["metadataIntent"]>, budget: CodexReadBudget,
  signal?: AbortSignal,
): Promise<{ scope: string; entry: AuditEntry }> {
  const check = () => { throwIfNativeSourceStopping(signal); budget.check(); };
  check();
  const auditScopes = async () => [...new Set((await kv.listGroups())
    .filter(group => group === KV.audit || /^mem:audit:\d{4}-(?:0[1-9]|1[0-2])$/.test(group)))].sort();
  const scopes = await auditScopes();
  const matching = new Map<string, { scope: string; entry: AuditEntry }>();
  for (const scope of scopes) {
    let offset = 0, total: number | undefined;
    const seen = new Set<string>();
    for (;;) {
      check();
      const page = await kv.listPage<AuditEntry>(scope, offset);
      check();
      if (!page || !Array.isArray(page.entries) || !Number.isSafeInteger(page.total) || page.total < 0 ||
          total !== undefined && page.total !== total || offset + page.entries.length > page.total ||
          (page.next_offset === null ? offset + page.entries.length !== page.total :
            !page.entries.length || page.next_offset !== offset + page.entries.length || page.next_offset >= page.total)) reject();
      total = page.total;
      for (const entry of page.entries) {
        if (!entry || typeof entry.key !== "string" || seen.has(entry.key)) reject();
        seen.add(entry.key);
        const row = entry.value;
        if (row?.details?.expectedVersion !== intent.expectedVersion || !Array.isArray(row.targetIds) || !row.targetIds.includes(sessionId)) continue;
        if (entry.key !== row.id || !exact(row.id) || typeof row.timestamp !== "string" || !Number.isFinite(Date.parse(row.timestamp)) ||
          (scope !== KV.audit && scope !== KV.auditMonth(auditMonthOf(row.timestamp))) ||
          Date.parse(row.timestamp) < Date.parse(intent.createdAt) || row.operation !== "observe" ||
          row.functionId !== "mem::codex-source-initialize" || !isDeepStrictEqual(row.targetIds, [sessionId]) ||
          row.details.phase !== "metadata-only" || row.details.metadataDigestVersion !== METADATA_DIGEST_VERSION ||
          row.details.previousMetadataDigest !== intent.previousMetadataDigest || row.details.nextMetadataDigest !== intent.nextMetadataDigest ||
          row.details.reviewedPendingVersion !== intent.reviewedPendingVersion ||
          matching.has(row.id) && !isDeepStrictEqual(matching.get(row.id)!.entry, row)) reject();
        matching.set(row.id, { scope, entry: structuredClone(row) });
      }
      if (page.next_offset === null) break;
      offset = page.next_offset;
    }
  }
  if (!isDeepStrictEqual(scopes, await auditScopes())) reject();
  check();
  if (matching.size !== 1) reject();
  return matching.values().next().value!;
}

/** A strict source relocation, never observation recovery or capture progress. */
export async function initializeCodexSourceMetadata(
  kv: StateKV, input: CodexSourceMetadataInput, managed: Managed,
  readWindow: typeof readCodexWindow = readCodexWindow,
  readIndex: typeof readCodexThreadIndex = readCodexThreadIndex,
) {
  if (!exact(input?.sessionId)) throw new CodexMetadataOnlyError();
  // Keep metadata recovery exclusive through audit without holding the ordinary
  // session mutex or the global writer barrier across audit's month mutex.
  const operation = await tryWithKeyedLock(`codex-source-metadata:${input.sessionId}`, () =>
    reconcileCodexSourceMetadata(kv, input, managed, readWindow, readIndex));
  if (!operation.acquired) throw new CodexMetadataOnlyError(false, undefined, false, await hasScopedContentionDiagnostic(kv, input, managed));
  return operation.value;
}

async function reconcileCodexSourceMetadata(
  kv: StateKV, input: CodexSourceMetadataInput, managed: Managed,
  readWindow: typeof readCodexWindow, readIndex: typeof readCodexThreadIndex,
) {
  let mutationStarted = false;
  let initialGateAttempted = false;
  let initialGateEntered = false;
  let initialSessionLockBusy = false;
  let shutdownPending = false;
  let pendingDetected = false;
  let pendingVersion: string | undefined;
  let finalizedReviewedIntent = false;
  let committedState: NonNullable<Session["codexNativeCapture"]> | undefined;
  let committedIntent: NonNullable<NonNullable<Session["codexNativeCapture"]>["metadataIntent"]> | undefined;
  let auditDetails: Record<string, unknown> | undefined;
  let committedScope: Pick<Session, "id" | "project" | "agentId" | "cwd"> | undefined;
  let committedObservations: CompressedObservation[] | undefined;
  let committedExclusions: CodexCaptureExclusion[] | undefined;
  try {
    const finalizeAudited = input.metadataOnlyMode === "finalize-audited";
    if (input.metadataOnly !== true || typeof input.dryRun !== "boolean" ||
        (input.metadataOnlyMode !== undefined && !finalizeAudited) ||
        ![input.project, managed.agentId].every(exact) ||
        !managed.sourceRoot || typeof input.sourcePath !== "string" || !input.sourcePath || input.sourcePath.length > 2048 ||
        [input.reconcileDuplicates, input.retainUnmatched, input.reviewSourceHolds, input.reconcileSourceCwd].some(v => v !== undefined && v !== false) ||
        (input.readTimeoutMilliseconds !== undefined && (!Number.isSafeInteger(input.readTimeoutMilliseconds) || input.readTimeoutMilliseconds < 30_000 || input.readTimeoutMilliseconds > 90_000)) ||
        (!input.dryRun && (!/^[a-f0-9]{64}$/.test(input.expectedVersion ?? "") ||
          typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 512))) reject();
    // Recovery is acquired outside the shared writer context, so it does not self-reject.
    const gate = input.dryRun ? withObservationWrite : withObservationRecovery;
    initialGateAttempted = true;
    const result = await gate(async () => {
      initialGateEntered = true;
      const work = async () => {
      throwIfNativeSourceStopping(managed.signal);
      await kv.initializeObservationRecovery();
      if (kv.requiresWriteRecovery() || await kv.get(KV.graphWritePlan, "current")) reject();
      const session = structuredClone(await kv.get<Session>(KV.sessions, input.sessionId));
      if (!session || session.id !== input.sessionId || session.project !== input.project || session.agentId !== managed.agentId ||
          typeof session.cwd !== "string" || isExcludedCodexAmbientSession(session)) reject();
      const initial = session!;
      const state = initial.codexNativeCapture;
      if (finalizeAudited && state?.metadataIntent === undefined) reject();
      if (state?.metadataIntent !== undefined) {
        pendingDetected = true;
        const intent = state.metadataIntent;
        if (!intent || typeof intent !== "object" || intent.version !== 1 ||
            Object.keys(intent).some(k => !["version", "expectedVersion", "previousMetadataDigest", "nextMetadataDigest", "createdAt", "reviewedPendingVersion"].includes(k)) ||
            ![intent.expectedVersion, intent.previousMetadataDigest, intent.nextMetadataDigest].every(v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)) ||
            typeof intent.createdAt !== "string" || !Number.isFinite(Date.parse(intent.createdAt)) ||
            (intent.reviewedPendingVersion !== undefined && !/^[a-f0-9]{64}$/.test(intent.reviewedPendingVersion))) reject();
        pendingVersion = metadataAuditDigest(intent);
        const unmarked = { ...state }; delete unmarked.metadataIntent;
        if (![intent.previousMetadataDigest, intent.nextMetadataDigest].includes(metadataAuditDigest(unmarked))) reject();
        // Automatic discovery never supplies an acknowledgment to its preview.
        // A deliberate preview must name the exact pending version; its returned
        // opaque version then binds the full canonical/native proof for apply.
        if (input.dryRun && input.expectedVersion !== pendingVersion) reject();
      }
      const previous = state?.cursor;
      if (!state || !previous || state.version !== 1 || previous.version !== 1 ||
          !empty(state.sourceHolds) || !empty(state.unresolvedCaptures) ||
          state.recordDiagnostic !== undefined || state.readBudget !== undefined || state.readBudgetReason !== undefined ||
          (state.issue !== undefined && !["native_source_missing", "native_source_cursor_invalid"].includes(state.issue)) ||
          !validDiagnostic(state.cursorDiagnostic, previous.fileIdentity) ||
          (state.issue === "native_source_cursor_invalid" && state.cursorDiagnostic?.reason !== "file_identity") ||
          !validFailure(state.lastFailure) ||
          !["caught_up", "unknown", "reconcile_required"].includes(state.status) ||
          !validPhysicalIdentity(previous.fileIdentity, state.source, managed.sourceRoot) ||
          !validCodexCursorParser(previous.parser) || !/^[a-f0-9]{64}$/.test(previous.anchor) ||
          previous.sourceIdentity !== codexSourceIdentityDigest(state.source)) reject();
      const oldState = state!;
      const oldCursor = previous!;
      const cwd = canonicalCodexCwd(initial.cwd);
      if ((oldState.captureCwd !== undefined && typeof oldState.captureCwd !== "string") ||
          canonicalCodexCwd(oldState.captureCwd ?? oldState.source.cwd) !== cwd ||
          canonicalCodexCwd(oldCursor.parser.cwd ?? oldState.source.cwd) !== cwd) reject();
      const observations = structuredClone(await kv.list<CompressedObservation>(KV.observations(initial.id), { includeDeleted: true }));
      if (observations.some(row => row.emptyDeletion === undefined && (Object.hasOwn(row, "raw") || Object.hasOwn(row, "hookType")))) reject();
      const exclusions = structuredClone((await kv.list<CodexCaptureExclusion>(KV.codexCaptureExclusions)).filter(row => row.sessionId === initial.id));
      const indexSnapshot = async () => {
        const page = await readIndex(managed.sourceRoot, { sessionId: initial.id, limit: 1, metadataOnly: true, signal: managed.signal });
        const entry = page.entries[0];
        if (page.version !== 5 || page.nextAfterId !== null || page.entries.length !== 1 || !entry || entry.status !== "candidate" ||
            entry.sessionId !== initial.id || entry.cwd !== cwd || entry.sourcePath !== input.sourcePath || entry.source !== oldState.source.source ||
            !["cli", "vscode"].includes(entry.source) || entry.threadSource === "realtime_voice") reject();
        return structuredClone({ version: page.version, entries: page.entries, nextAfterId: page.nextAfterId });
      };
      const indexed = await indexSnapshot();
      const budget = managed.readBudget ?? new CodexReadBudget({ maxMilliseconds: input.readTimeoutMilliseconds ?? 30_000 }, managed.signal);
      const inventory = async () => {
        // The existing held source reader AND its final path checks return before any write.
        const options = { sourceRoot: managed.sourceRoot, sourcePath: input.sourcePath,
          sessionId: initial.id, includeExcludedMessages: true, signal: managed.signal, readBudget: budget };
        const scan = (reader: typeof readCodexWindow) => readCodexInventory(options, reader, { maxWindows: managed.maxInventoryWindows });
        const read = readWindow === readCodexWindow ? await withReadOnlyCodexSource(managed.sourceRoot, input.sourcePath, initial.id,
          async (source, file) => {
            const physical = async () => { const stat = await file.stat(); return {
              dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, identity: stat.identity ?? null,
            }; };
            const before = await physical();
            const full = await scan(value => readCodexWindowFromFile(value, source, file));
            if (!isDeepStrictEqual(before, await physical())) reject();
            return { full, physical: before };
          }, budget) : { full: await scan(readWindow), physical: null };
        const full = read.full;
        const last = full.last;
        if (!last.caughtUp || last.issue || last.incompleteTail || last.waitingForPrimary || full.sourceHolds.length ||
            last.source.sessionId !== initial.id || last.source.relativePath !== input.sourcePath ||
            canonicalCodexCwd(last.cursor.parser.cwd ?? last.source.cwd) !== cwd ||
            !isDeepStrictEqual({ ...oldState.source, relativePath: last.source.relativePath }, last.source) ||
            last.cursor.sourceIdentity !== oldCursor.sourceIdentity || last.cursor.version !== 1 ||
            last.cursor.byteOffset !== last.snapshotBytes || !Number.isSafeInteger(last.snapshotBytes) ||
            !isDeepStrictEqual({ ...oldCursor, fileIdentity: last.cursor.fileIdentity }, last.cursor)) reject();
        // Finalization is not another relocation. The intent's completed
        // source, physical cursor and EOF size must still be the current proof.
        if (finalizeAudited && (!isDeepStrictEqual(oldState.source, last.source) ||
            !isDeepStrictEqual(oldCursor, last.cursor) || oldState.snapshotBytes !== last.snapshotBytes)) reject();
        const messages = [...full.messages, ...full.legacyMessages];
        const decisions = matchCodexMessages(messages, observations, { sessionId: initial.id, project: initial.project,
          agentId: managed.agentId, canonicalSession: { id: initial.id, project: initial.project, agentId: managed.agentId },
          completeNativeInventory: true, exclusions });
        if (unmatchedCodexCaptures(observations, decisions).length ||
            decisions.some(row => !["present", "excluded"].includes(row.action) || row.contentRepair || row.timestampRepair ||
              row.duplicateOfObservationId) || messages.some(row => row.retainedSourcePath)) reject();
        return { source: structuredClone(last.source), cursor: structuredClone(last.cursor), snapshotBytes: last.snapshotBytes, physical: read.physical,
          messages: structuredClone(messages), exclusions: structuredClone(full.exclusions),
          excluded: decisions.filter(row => row.action === "excluded").length };
      };
      const proof = await inventory();
      const unmarked = { ...oldState }; delete unmarked.metadataIntent;
      const pendingIntent = oldState.metadataIntent;
      if (finalizeAudited && (!pendingIntent || pendingIntent.previousMetadataDigest === pendingIntent.nextMetadataDigest ||
          metadataAuditDigest(unmarked) !== pendingIntent.nextMetadataDigest)) reject();
      const completedAudit = finalizeAudited ? await appliedMetadataAudit(kv, initial.id, pendingIntent!, budget, managed.signal) : undefined;
      const verifyCanonical = async (expectedSession: Session = initial) => {
        throwIfNativeSourceStopping(managed.signal);
        if (!isDeepStrictEqual(expectedSession, await kv.get(KV.sessions, initial.id)) ||
            !isDeepStrictEqual(sorted(observations), sorted(await kv.list<CompressedObservation>(KV.observations(initial.id), { includeDeleted: true }))) ||
            !isDeepStrictEqual(sorted(exclusions), sorted((await kv.list<CodexCaptureExclusion>(KV.codexCaptureExclusions)).filter(row => row.sessionId === initial.id))) ||
            !isDeepStrictEqual(indexed, await indexSnapshot())) reject();
        if (kv.requiresWriteRecovery() || await kv.get(KV.graphWritePlan, "current")) reject();
        // One complete scan per call. This exact row is rechecked while apply
        // holds the existing exclusive StateKV writer barrier; no audit is
        // written in this mode and the same-session metadata lock is retained.
        if (completedAudit && !isDeepStrictEqual(completedAudit.entry, await kv.get(completedAudit.scope, completedAudit.entry.id))) reject();
        // Respect StateKV's protected-session rules, including its automatic visible count.
        if (kv.hasObservationRecovery(initial.id)) {
          const visible = await kv.list<CompressedObservation>(KV.observations(initial.id));
          const anchor = visible.find(row => row.id === initial.semanticGraphThroughObservationId);
          const protectedRows = observations.filter(row => row.emptyDeletion !== undefined);
          if (initial.observationCount !== visible.length || (initial.semanticGraphBootstrapSkipped ?? 0) !== 0 ||
              initial.semanticGraphBackfillThroughObservationId || !anchor || isDeletedObservation(anchor) ||
              protectedRows.some(row => anchor.timestamp.localeCompare(row.timestamp) < 0 ||
                (anchor.timestamp === row.timestamp && anchor.id.localeCompare(row.id) <= 0))) reject();
        }
      };
      await verifyCanonical();
      const expectedVersion = hash(["codex-metadata-only-v1", canonicalCodexCwd(managed.sourceRoot),
        input.readTimeoutMilliseconds ?? 30_000, managed.maxInventoryWindows ?? 256,
        initial, sorted(observations), sorted(exclusions), indexed, proof,
        ...(completedAudit ? ["finalize-audited", pendingVersion, metadataAuditDigest(completedAudit)] : [])]);
      const safe = { metadataOnly: true as const, expectedVersion, sessionId: initial.id,
        ...(finalizeAudited ? { metadataOnlyMode: "finalize-audited" as const } : {}),
        adopt: 0, missing: 0, sourceHoldCount: 0, unresolvedCaptureCount: 0, excluded: proof.excluded };
      if (input.dryRun) return { ...safe, dryRun: true as const };
      if (input.expectedVersion !== expectedVersion) reject();
      // Ordinary relocation keeps its existing second full pass here.
      if (!completedAudit && !isDeepStrictEqual(proof, await inventory())) reject();
      await verifyCanonical();
      throwIfNativeSourceStopping(managed.signal);
      budget.check();
      if (completedAudit) {
        // The original relocation and its exact audit already exist. Preserve
        // every current field; confirm their durability before clearing intent.
        await kv.flush();
        await verifyCanonical();
        // Finalize-only's second full pass belongs after the durability flush,
        // immediately before stop/budget checks and the intent-removal write.
        if (!isDeepStrictEqual(proof, await inventory())) reject();
        throwIfNativeSourceStopping(managed.signal);
        budget.finishReading();
        const clean: Session = { ...initial, codexNativeCapture: unmarked };
        mutationStarted = true;
        await kv.set(KV.sessions, initial.id, clean); await kv.flush();
        await verifyCanonical(clean);
        finalizedReviewedIntent = true;
        return { ...safe, dryRun: false as const, initialized: true as const, metadataUpdated: false as const };
      }
      budget.finishReading();
      const checkedAt = new Date().toISOString();
      const nextState = { ...oldState, source: proof.source, cursor: proof.cursor, snapshotBytes: proof.snapshotBytes,
        checkedAt, status: "caught_up" as const };
      delete nextState.metadataIntent;
      // Only diagnostics whose source/path precondition was just disproved may be removed.
      delete nextState.issue; delete nextState.cursorDiagnostic; delete nextState.lastFailure;
      const next: Session = { ...initial, codexNativeCapture: nextState, updatedAt: checkedAt };
      const previousState = { ...oldState }; delete previousState.metadataIntent;
      const intent = { version: 1 as const, expectedVersion, previousMetadataDigest: metadataAuditDigest(previousState),
        nextMetadataDigest: metadataAuditDigest(nextState), createdAt: checkedAt,
        ...(pendingVersion ? { reviewedPendingVersion: pendingVersion } : {}) };
      auditDetails = { phase: "metadata-only", metadataDigestVersion: METADATA_DIGEST_VERSION, expectedVersion, previousMetadataDigest: intent.previousMetadataDigest, nextMetadataDigest: intent.nextMetadataDigest, reason: input.reason,
        ...(pendingVersion ? { reviewedPendingVersion: pendingVersion } : {}) };
      // Session/flush/audit is NOT a multi-key transaction. No automatic retry/rollback.
      mutationStarted = true;
      let intentSetReturned = false;
      try {
        const prepared: Session = { ...initial, codexNativeCapture: { ...oldState, metadataIntent: intent } };
        await kv.set(KV.sessions, initial.id, prepared);
        intentSetReturned = true;
        await kv.flush();
        if (!isDeepStrictEqual(prepared, await kv.get(KV.sessions, initial.id))) reject();
      } catch (error) {
        mutationStarted = intentSetReturned || kv.requiresWriteRecovery();
        throw error;
      }
      // No source/cursor mutation is dispatched before the intent's durable
      // confirmation. Keep it through source verification AND the audit flush.
      next.codexNativeCapture = { ...nextState, metadataIntent: intent };
      committedState = nextState; committedIntent = intent;
      committedScope = { id: initial.id, project: initial.project, agentId: initial.agentId, cwd: initial.cwd };
      committedObservations = observations; committedExclusions = exclusions;
      await kv.set(KV.sessions, initial.id, next);
      await kv.flush();
      if (!isDeepStrictEqual(next, await kv.get(KV.sessions, initial.id)) ||
          !isDeepStrictEqual(sorted(observations), sorted(await kv.list<CompressedObservation>(KV.observations(initial.id), { includeDeleted: true }))) ||
          !isDeepStrictEqual(sorted(exclusions), sorted((await kv.list<CodexCaptureExclusion>(KV.codexCaptureExclusions)).filter(row => row.sessionId === initial.id)))) reject();
      return { ...safe, dryRun: false as const, initialized: true as const, metadataUpdated: true as const };
      };
      if (input.dryRun) return withKeyedLock(sessionLifecycleLockKey(input.sessionId), work);
      // Do not wait on a session mutex while excluding the holder's normal KV writer.
      const locked = await tryWithKeyedLock(sessionLifecycleLockKey(input.sessionId), work);
      if (locked.acquired) return locked.value;
      initialSessionLockBusy = true;
      return reject();
    });
    if (!input.dryRun && !finalizedReviewedIntent) {
      // Leave the exclusive writer barrier before taking audit's month-index mutex.
      // Otherwise an ordinary audit holding that mutex while waiting to write could deadlock.
      await recordAudit(kv, "observe", "mem::codex-source-initialize", [input.sessionId], auditDetails!);
      await kv.flush();
      const stopBeforeFinalizationIO = () => {
        if (!managed.signal?.aborted) return;
        if (kv.requiresWriteRecovery()) reject();
        shutdownPending = true;
        throwIfNativeSourceStopping(managed.signal);
      };
      stopBeforeFinalizationIO();
      const finalizationOnce = async (): Promise<boolean> => {
        let entered = false;
        try {
          return await withObservationRecovery(async () => {
            const cleared = await tryWithKeyedLock(sessionLifecycleLockKey(input.sessionId), async () => {
              entered = true;
              stopBeforeFinalizationIO();
              if (kv.requiresWriteRecovery() || await kv.get(KV.graphWritePlan, "current")) reject();
              const current = await kv.get<Session>(KV.sessions, input.sessionId);
              if (!current?.codexNativeCapture || !isDeepStrictEqual(current.codexNativeCapture.metadataIntent, committedIntent)) return reject();
              const rowsUnchanged = async () =>
                isDeepStrictEqual(sorted(committedObservations!), sorted(await kv.list<CompressedObservation>(KV.observations(input.sessionId), { includeDeleted: true }))) &&
                isDeepStrictEqual(sorted(committedExclusions!), sorted((await kv.list<CodexCaptureExclusion>(KV.codexCaptureExclusions)).filter(row => row.sessionId === input.sessionId)));
              if (!isDeepStrictEqual({ id: current.id, project: current.project, agentId: current.agentId, cwd: current.cwd }, committedScope) ||
                  isExcludedCodexAmbientSession(current) || !await rowsUnchanged()) reject();
              const state = { ...current.codexNativeCapture }; delete state.metadataIntent;
              if (!isDeepStrictEqual(state, committedState)) reject();
              const clean = { ...current, codexNativeCapture: state };
              await kv.set(KV.sessions, input.sessionId, clean); await kv.flush();
              if (!isDeepStrictEqual(clean, await kv.get(KV.sessions, input.sessionId)) || !await rowsUnchanged()) reject();
            });
            return cleared.acquired;
          }, 0);
        } catch (error) {
          if (!(error instanceof ObservationRecoveryBusyError) || entered || kv.requiresWriteRecovery()) throw error;
          return false;
        }
      };
      if (!await finalizationOnce()) {
        if (kv.requiresWriteRecovery()) reject();
        stopBeforeFinalizationIO();
        await new Promise<void>(resolve => setTimeout(resolve, 25));
        stopBeforeFinalizationIO();
        if (!await finalizationOnce()) {
          if (kv.requiresWriteRecovery()) reject();
          throw new CodexMetadataOnlyError(false, metadataAuditDigest(committedIntent!), true);
        }
      }
    }
    return result;
  } catch (error) {
    if (shutdownPending && isNativeSourceShutdown(error)) throw error;
    if (error instanceof CodexMetadataOnlyError && error.code === "metadata_only_pending") throw error;
    if (mutationStarted) kv.markWriteRecoveryRequired();
    const prewriteContention = !mutationStarted && !pendingDetected &&
      (initialSessionLockBusy || (initialGateAttempted && !initialGateEntered && error instanceof ObservationRecoveryBusyError));
    throw new CodexMetadataOnlyError(mutationStarted || pendingDetected, pendingVersion, false,
      prewriteContention && await hasScopedContentionDiagnostic(kv, input, managed));
  }
}
