import { NativeSourceLifecycle, throwIfNativeSourceStopping, isNativeSourceShutdown } from "../shutdown.js";
import type { IIIClient } from "iii-sdk";
import type { Session } from "../types.js";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { withObservationWrite } from "../state/observation-write.js";
import { sessionLifecycleLockKey } from "./session-lifecycle.js";
import { isExcludedCodexAmbientSession } from "./observation-visibility.js";
import { logger } from "../logger.js";
import { localQwenBackgroundDeferral } from "../providers/local-qwen-lifecycle.js";
import { iterateCodexThreadIndex, lookupCodexSourceIndex, readCodexThreadIndex, readCodexThreadIndexInventory, projectCodexClassificationInput, isCodexNonTextScope, type CodexClassificationInput } from "./codex-source-index.js";
import { cycleInventory, naturalCycleTracker } from "./codex-natural-cycle.js";
import { discoverCodexSession, existingCodexDiscoveryStatus } from "./codex-source-discovery.js";
import { projectFor, readProjectRegistry } from "../../packaging/windows-codex/hooks/codex-project.mjs";
import { readArchiveVisibility } from "./archive.js";
import { archivedUnavailableCodexSource, codexDiscoveryCursorReasons, codexGraphCounts, isCodexDiscoveryReason, readCodexSourceStatus, sourceUnavailable } from "./codex-source-status.js";
import { CodexCursorValidationError } from "../replay/codex-window.js";
import { CodexReadBudgetError } from "../replay/codex-read-budget.js";
import { CodexMetadataOnlyError } from "./codex-source-metadata.js";

// Stable reasons preserve useful diagnostics without returning source text or paths.
export function codexDiscoveryFailureReason(error: unknown): string {
  if (error instanceof CodexMetadataOnlyError && error.code === "metadata_only_pending") return "native_source_metadata_finalization_pending";
  if (error instanceof CodexMetadataOnlyError) return error.code === "metadata_only_unknown"
    ? "native_source_metadata_outcome_unknown" : "native_source_correspondence_unverified";
  if (error instanceof CodexReadBudgetError) return "native_source_read_budget_exceeded";
  if (error instanceof CodexCursorValidationError) {
    const reason = error.diagnostic?.reason;
    return typeof reason === "string" && Object.hasOwn(codexDiscoveryCursorReasons, reason)
      ? codexDiscoveryCursorReasons[reason] : "native_source_discovery_failed";
  }
  if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") return "native_source_missing";
  const message = error instanceof Error ? error.message : "";
  if (message === "A complete supported native inventory is required before capture initialization") return "native_source_inventory_incomplete";
  if (message === "Unresolved capture correspondence or legacy forget provenance prevents initialization") return "native_source_correspondence_unverified";
  if (message === "Reviewed source hold no longer matches the native inventory") return "native_source_hold_changed";
  if (["Source cwd reconciliation requires the same source identity and complete matching current cwd", "Native capture cwd does not match the canonical session"].includes(message)) return "native_source_scope_mismatch";
  return "native_source_discovery_failed";
}

export function registerCodexSourceBacklog(sdk: IIIClient, kv: StateKV, agentId: () => string, lifecycle = new NativeSourceLifecycle()) {
  const cycles = naturalCycleTracker(sdk);
  const eligibleCapture = (sessions: Session[]) => sessions.filter(session => session.codexNativeCapture?.metadataIntent === undefined &&
    typeof session.id === "string" && session.id.trim() === session.id && session.id !== "*" && session.id.length > 0 && session.id.length <= 512 &&
    typeof session.project === "string" && session.project.trim() === session.project && session.project !== "*" && session.project.length > 0 && session.project.length <= 512 &&
    session.codexNativeCapture !== undefined && [1, 2].includes(session.codexNativeCapture.version) && session.codexNativeCapture.cursor &&
    ["pending", "caught_up", "caught_up_with_holds", "unknown"].includes(session.codexNativeCapture.status) &&
    (session.codexNativeCapture.checkedAt === undefined || typeof session.codexNativeCapture.checkedAt === "string" && Number.isFinite(Date.parse(session.codexNativeCapture.checkedAt))))
    .sort((a, b) => a.id.localeCompare(b.id));
  const captureInventory = (sessions: Session[], configuration: string) => cycleInventory(sessions.map(session => session.id),
    JSON.stringify([configuration, sessions.map(session => [session.id, session.project, session.codexNativeCapture?.source])]));
  const checkStopping = () => throwIfNativeSourceStopping(lifecycle.signal);
  const readCycleInventory = async (kind: "discovery" | "capture", read: () => Promise<ReturnType<typeof cycleInventory>>) => {
    try { return await read(); }
    catch {
      checkStopping();
      if (!cycles.has(kind)) cycles.start(kind, cycleInventory([], "unverified_inventory"));
      cycles.abort(kind);
      return undefined;
    }
  };
  sdk.registerFunction("mem::codex-source-status", (input: Parameters<typeof readCodexSourceStatus>[2]) => readCodexSourceStatus(kv, agentId(), input));
  let discoveryAfterId: string | undefined;
  let discoveryConfiguration = "";
  let captureAfterId: string | undefined;
  let captureConfiguration = "";
  let captureRoundPending = false;
  let discoveryRoundDone = false;
  let nextDiscoveryAt = 0;
  const settledCaptures = new Map<string, string>();
  const captureSignature = (session: Session, status: string | undefined,
    offset: number | undefined, issue: string | undefined) =>
    JSON.stringify([session.agentId, session.project, session.codexNativeCapture?.version,
      session.codexNativeCapture?.source, session.codexNativeCapture?.metadataIntent,
      session.codexNativeCapture?.cursor?.fileIdentity, status, offset, issue]);
  sdk.registerFunction("mem::codex-source-index", async (input: { afterId?: string; limit?: number; sessionId?: unknown; project?: unknown }) => {
    if (!process.env.AGENTMEMORY_CODEX_SOURCE_ROOT || !agentId()) return { disabled: true };
    checkStopping();
    if (input.sessionId !== undefined || input.project !== undefined) {
      if (input.afterId !== undefined || input.limit !== undefined) throw Error("Exact source lookup does not accept pagination");
      return lifecycle.run(() => lookupCodexSourceIndex(kv, input, {
        sourceRoot: process.env.AGENTMEMORY_CODEX_SOURCE_ROOT!, agentId: agentId()!,
      }, lifecycle.signal));
    }
    return lifecycle.run(() => readCodexThreadIndex(process.env.AGENTMEMORY_CODEX_SOURCE_ROOT!, { afterId: input.afterId, limit: input.limit, signal: lifecycle.signal }));
  });
  sdk.registerFunction("mem::codex-source-discover", (input?: { naturalCycleToken?: string }) => lifecycle.run(() => withKeyedLock("codex-source-discover", async () => {
    const natural = cycles.authorized(input?.naturalCycleToken);
    if (!natural) cycles.interfere();
    const sourceRoot = process.env.AGENTMEMORY_CODEX_SOURCE_ROOT, workspaceRoot = process.env.AGENTMEMORY_WORKSPACE_ROOT;
    const registryPath = process.env.AGENTMEMORY_PROJECT_REGISTRY, owner = agentId();
    if (!sourceRoot || !workspaceRoot || !registryPath || !owner) return { disabled: true };
    const configuration = JSON.stringify([sourceRoot, workspaceRoot, registryPath, owner]);
    if (configuration !== discoveryConfiguration) { discoveryAfterId = undefined; discoveryConfiguration = configuration; }
    const before = discoveryAfterId ?? null, visited: string[] = [];
    if (natural && before === null) {
      const inventory = await readCycleInventory("discovery", () => readCodexThreadIndexInventory(sourceRoot, configuration, lifecycle.signal));
      if (inventory) cycles.start("discovery", inventory);
    }
    const startedAt = Date.now();
    const entries = iterateCodexThreadIndex(sourceRoot, { afterId: discoveryAfterId, limit: 500, signal: lifecycle.signal });
    const sessions = new Map((await kv.list<Session>(KV.sessions)).map(session => [session.id, session]));
    const archived = await readArchiveVisibility(kv);
    let registry: ReturnType<typeof readProjectRegistry> | undefined;
    const projectForCwd = (cwd: string) => projectFor(cwd, registry ??= readProjectRegistry(registryPath, workspaceRoot));
    const result = { scanned: 0, created: 0, initialized: 0, relocated: 0, managed: 0, excluded: 0, pending: 0, reconcileRequired: 0, unknown: 0,
      cycleComplete: false, readySessionIds: [] as string[], reconciliation: [] as Array<{ sessionId: string; reason: string }>,
      failures: [] as Array<{ sessionId: string; error: string; classificationInput?: CodexClassificationInput }> };
    const notCollected = { voice: 0, exec: 0 };
    Object.assign(result, { notCollected });
    let inspected = 0;
    let hasMore = false;
    for await (const next of entries) {
      const entry = next.entry; hasMore = next.hasMore;
      visited.push(entry.sessionId);
      checkStopping();
      result.scanned++;
      try {
        if (entry.status === "excluded") {
          result.excluded++;
          if (entry.reason === "voice_not_collected") notCollected.voice++;
          if (entry.reason === "exec_not_collected") notCollected.exec++;
        }
        else if (entry.status === "unknown") { result.unknown++; result.failures.push({ sessionId: entry.sessionId, error: entry.reason,
          ...(entry.classificationInput ? { classificationInput: entry.classificationInput } : {}) }); }
        else if (entry.status === "candidate") {
          const existing = sessions.get(entry.sessionId);
          const status = existing ? existingCodexDiscoveryStatus(existing, entry, owner) : "inspect";
          const retryArchivedMissing = status === "managed" && existing && sourceUnavailable(existing) && archived({ kind: "session", id: existing.id });
          const retryCompressedTransition = existing && ["native_source_missing", "native_source_cursor_invalid"].includes(existing.codexNativeCapture?.issue ?? "");
          const outcome = status !== "inspect" && status !== "relocate" && !retryArchivedMissing && !retryCompressedTransition ? { status }
            : (++inspected, await discoverCodexSession(kv, entry, { sourceRoot, agentId: owner, projectForCwd, signal: lifecycle.signal }));
          if (outcome.status === "reconcile_required") {
            result.reconcileRequired++;
            result.reconciliation.push({ sessionId: entry.sessionId, reason: "reason" in outcome ? outcome.reason! : "existing_source_requires_reconciliation" });
          }
          else {
            result[outcome.status]++;
            if (["created", "initialized", "relocated"].includes(outcome.status)) result.readySessionIds.push(entry.sessionId);
          }
          if ("reason" in outcome && outcome.status === "unknown") result.failures.push({ sessionId: entry.sessionId, error: outcome.reason! });
        }
      } catch (error) {
        checkStopping();
        result.unknown++;
        result.failures.push({ sessionId: entry.sessionId, error: codexDiscoveryFailureReason(error) });
      }
      discoveryAfterId = entry.sessionId;
      if (result.readySessionIds.length || inspected >= 8 || Date.now() - startedAt >= 2000) break;
    }
    if (!hasMore) {
      discoveryAfterId = undefined; result.cycleComplete = true;
    }
    if (natural) cycles.page("discovery", { before, after: discoveryAfterId ?? null, ids: visited, complete: result.cycleComplete, result,
      ...(result.cycleComplete ? { finalInventory: await readCycleInventory("discovery", () => readCodexThreadIndexInventory(sourceRoot, configuration, lifecycle.signal)) } : {}) });
    return result;
  })).catch(error => { cycles.abort("discovery"); throw error; }));
  sdk.registerFunction("mem::codex-source-drain", (input?: { continueCapture?: boolean; naturalCycleToken?: string }) => lifecycle.run(() => withKeyedLock("codex-source-drain", async () => {
    const natural = cycles.authorized(input?.naturalCycleToken);
    if (!natural) cycles.interfere();
    checkStopping();
    const owner = process.env.AGENTMEMORY_CODEX_SOURCE_ROOT && agentId();
    if (!owner) return { disabled: true };
    const configuration = JSON.stringify([process.env.AGENTMEMORY_CODEX_SOURCE_ROOT, owner,
      process.env.AGENTMEMORY_WORKSPACE_ROOT, process.env.AGENTMEMORY_PROJECT_REGISTRY]);
    if (configuration !== captureConfiguration) {
      captureAfterId = undefined; captureRoundPending = false; discoveryRoundDone = false; nextDiscoveryAt = 0; captureConfiguration = configuration;
      settledCaptures.clear();
    }
    if (input?.continueCapture !== true) settledCaptures.clear();
    if (Date.now() >= nextDiscoveryAt) discoveryRoundDone = false;
    const ranDiscovery = !discoveryRoundDone;
    const discovery = !ranDiscovery ? { unknown: 0, reconcileRequired: 0 } :
      await sdk.trigger({ function_id: "mem::codex-source-discover", payload: natural ? { naturalCycleToken: input!.naturalCycleToken } : {} }).catch(error => {
        checkStopping();
        return { unknown: 1, failures: [{ error: codexDiscoveryFailureReason(error) }] };
      }) as { unknown?: number; failures?: unknown[]; reconcileRequired?: number; cycleComplete?: boolean; readySessionIds?: string[] };
    if (ranDiscovery) {
      discoveryRoundDone = discovery.cycleComplete !== false;
      if (discoveryRoundDone) nextDiscoveryAt = Date.now() + 60_000;
    }
    const startedAt = Date.now();
    const archived = await readArchiveVisibility(kv);
    const ownedSessions = (await kv.list<Session>(KV.sessions)).filter(session => session.agentId === owner &&
      session.codexNativeCapture !== undefined && !isExcludedCodexAmbientSession(session));
    const archivedUnavailable = ownedSessions.filter(session => archivedUnavailableCodexSource(session, archived));
    const retiredIds = new Set(archivedUnavailable.map(session => session.id));
    const sessions = ownedSessions.filter(session => !retiredIds.has(session.id));
    const captureSessions = sessions.filter(session => session.codexNativeCapture?.metadataIntent === undefined);
    const eligible = eligibleCapture(captureSessions);
    const eligibleIds = new Set(eligible.map(session => session.id));
    for (const id of settledCaptures.keys()) if (!eligibleIds.has(id)) settledCaptures.delete(id);
    const readyIds = new Set(discovery.readySessionIds ?? []);
    const before = captureAfterId ?? null, visited: string[] = [];
    if (natural && input?.continueCapture !== true && before === null && readyIds.size === 0 && !cycles.has("capture"))
      cycles.start("capture", captureInventory(eligible, configuration));
    const remaining = eligible.filter(session => (readyIds.has(session.id) ||
      settledCaptures.get(session.id) !== captureSignature(session, session.codexNativeCapture?.status,
        session.codexNativeCapture?.cursor?.byteOffset, session.codexNativeCapture?.issue)) &&
      (captureAfterId === undefined || session.id.localeCompare(captureAfterId) > 0));
    const graph = codexGraphCounts(sessions, localQwenBackgroundDeferral() === "background_held");
    const result = { sourceHolds: sessions.reduce((sum, row) => sum + (row.codexNativeCapture?.sourceHolds?.length ?? 0), 0), unresolvedCaptures: sessions.reduce((sum, row) => sum + (row.codexNativeCapture?.unresolvedCaptures?.length ?? 0), 0), initializedSessions: sessions.length, requiresReconciliation: sessions.length - eligible.length,
      scannedSessions: 0, windows: 0, inserted: 0, unknown: discovery.unknown ?? 0, discovery, captureCycleComplete: false, moreCaptureWork: false,
      captureUnknown: captureSessions.filter(session => session.codexNativeCapture?.status === "unknown").length,
      sourceUnavailable: captureSessions.filter(sourceUnavailable).length,
      archivedSourceUnavailable: archivedUnavailable.length,
      graphFailures: graph.failureSessions,
      graphHeldTransportHistory: graph.heldTransportHistorySessions,
      failures: [] as Array<{ sessionId: string; error: string; reason?: string }> };
    const ready = eligible.filter(session => readyIds.has(session.id));
    const ordinary = remaining.filter(session => !readyIds.has(session.id)).slice(0, 8 - ready.length);
    for (const session of [...ready, ...ordinary]) {
      checkStopping();
      const priority = readyIds.has(session.id);
      visited.push(session.id);
      result.scannedSessions++;
      let priorOffset = session.codexNativeCapture!.cursor!.byteOffset;
      let progressingTail = false;
      let reportedUnknown = session.codexNativeCapture!.status === "unknown";
      let reportedUnavailable = sourceUnavailable(session);
      let lastStatus: string | undefined = session.codexNativeCapture!.status;
      let lastIssue = session.codexNativeCapture!.issue;
      const updateStatus = (status: string | undefined, issue: string | undefined) => {
        lastStatus = status; lastIssue = issue;
        const unknown = status === "unknown", unavailable = unknown && issue === "native_source_missing";
        result.captureUnknown += Number(unknown) - Number(reportedUnknown);
        result.sourceUnavailable += Number(unavailable) - Number(reportedUnavailable);
        reportedUnknown = unknown; reportedUnavailable = unavailable;
      };
      for (let window = 0; window < (priority ? 1 : 4); window++) {
        checkStopping();
        const attemptStartedAt = Date.now();
        try {
          const captured = await sdk.trigger({ function_id: "mem::codex-source-capture", payload: { project: session.project, sessionId: session.id } }) as {
            status?: string; captureScope?: unknown; inserted?: number; bytesReadThrough?: number; snapshotBytes?: number; issue?: { reason?: string };
          };
          if (captured?.status === "not_collected" && isCodexNonTextScope(captured.captureScope) && captured.inserted === 0) break;
          if (!captured || !["pending", "caught_up", "caught_up_with_holds", "unknown"].includes(captured.status ?? "") ||
              !Number.isSafeInteger(captured.inserted) || captured.inserted! < 0 ||
              !Number.isSafeInteger(captured.bytesReadThrough) || captured.bytesReadThrough! < 0 ||
              !Number.isSafeInteger(captured.snapshotBytes) || captured.snapshotBytes! < captured.bytesReadThrough!) throw Error("Invalid native capture result");
          result.windows++; result.inserted += captured.inserted!;
          if (captured.status === "unknown") result.unknown++;
          updateStatus(captured.status, captured.issue?.reason);
          const noProgress = captured.bytesReadThrough === priorOffset;
          progressingTail = captured.status === "pending" && captured.bytesReadThrough! > priorOffset && captured.bytesReadThrough! < captured.snapshotBytes!;
          priorOffset = captured.bytesReadThrough!;
          if (captured.status !== "pending" || noProgress || captured.bytesReadThrough === captured.snapshotBytes || Date.now() - startedAt >= 2000) break;
        } catch (error) {
          checkStopping();
          progressingTail = false;
          // Retain failures in the existing canonical capture state, not a batch-local queue.
          // Use the capture/forget lifecycle lock and merge the current row so concurrent
          // observation writes and a later proven success are never overwritten.
          const current = await withObservationWrite(() => withKeyedLock(sessionLifecycleLockKey(session.id), async () => {
            const latest = await kv.get<Session>(KV.sessions, session.id);
            if (!latest || latest.id !== session.id || latest.project !== session.project || latest.agentId !== owner ||
                !latest.codexNativeCapture || isExcludedCodexAmbientSession(latest)) return latest;
            const state = latest.codexNativeCapture;
            if (state.metadataIntent !== undefined) return latest;
            if (state.status === "reconcile_required" ||
                (["caught_up", "caught_up_with_holds"].includes(state.status) &&
                 Date.parse(state.checkedAt ?? "") >= attemptStartedAt)) return latest;
            // A fresh canonical read failure is the remote function's outcome,
            // not evidence of an additional transport/RPC failure.
            if (state.status === "unknown" && state.issue && state.issue !== "native_capture_rpc_failed" &&
                Date.parse(state.checkedAt ?? "") >= attemptStartedAt) return latest;
            const observedAt = new Date().toISOString();
            const next = { ...latest, codexNativeCapture: { ...state, status: "unknown" as const,
              issue: state.status === "unknown" ? state.issue : "native_capture_rpc_failed", checkedAt: observedAt,
              lastFailure: { reason: "native_capture_rpc_failed", observedAt } } };
            await kv.set(KV.sessions, session.id, next);
            return next;
          }));
          if (current?.codexNativeCapture) updateStatus(current.codexNativeCapture.status, current.codexNativeCapture.issue);
          result.failures.push({ sessionId: session.id, error: error instanceof Error ? error.message.slice(0, 512) : "Native capture failed",
            ...(sourceUnavailable(current ?? session) ? { reason: "native_source_missing" } : {}) });
          break;
        }
      }
      if (!priority) captureAfterId = session.id;
      captureRoundPending ||= progressingTail;
      if (progressingTail) settledCaptures.delete(session.id);
      else settledCaptures.set(session.id, captureSignature(session, lastStatus, priorOffset, lastIssue));
      if (!priority && Date.now() - startedAt >= 2000) break;
    }
    result.captureCycleComplete = remaining.every(session => readyIds.has(session.id) ||
      captureAfterId !== undefined && session.id.localeCompare(captureAfterId) <= 0);
    result.moreCaptureWork = !result.captureCycleComplete || captureRoundPending || !discoveryRoundDone;
    if (result.captureCycleComplete) {
      captureAfterId = undefined; captureRoundPending = false;
    }
    if (natural) {
      let finalInventory;
      if (result.captureCycleComplete) {
        finalInventory = await readCycleInventory("capture", async () => {
          const finalArchived = await readArchiveVisibility(kv);
          const finalSessions = (await kv.list<Session>(KV.sessions)).filter(session => session.agentId === owner && session.codexNativeCapture !== undefined &&
            !isExcludedCodexAmbientSession(session) && !archivedUnavailableCodexSource(session, finalArchived));
          return captureInventory(eligibleCapture(finalSessions), configuration);
        });
      }
      cycles.page("capture", { before, after: captureAfterId ?? null, ids: visited, complete: result.captureCycleComplete, result, finalInventory });
    }
    return result;
  })).catch(error => { cycles.abort("capture"); throw error; }));
}

export interface NativePromptCaptureRequest { sessionId: string; project: string; promptTurnId: string; promptTextDigest?: string }

export function startCodexSourceScheduler(sdk: IIIClient, options: { deferStart?: boolean } = {}) {
  const cycles = naturalCycleTracker(sdk);
  let stopped = false;
  let started = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  let continuation: ReturnType<typeof setTimeout> | undefined;
  let continuationDueAt = Infinity;
  let normalDrainRequested = false;
  let runningFast = false;
  // A hook may arrive before Codex appends its user row. Retry only that exact
  // turn via the canonical capture function; regular fair draining still runs.
  const promptRetryDelays = [250, 1000, 3000, 10000];
  const pendingPrompts = new Map<string, NativePromptCaptureRequest & { dueAt: number; attempt: number }>();
  const startedAt = Date.parse(cycles.workerStartedAt);
  let lastAttemptAt: number | undefined, lastCompletedAt: number | undefined, lastDiscoveryCompletedAt: number | undefined;
  let lastCaptureCycleCompletedAt: number | undefined;
  let captureComponents = { unknownSessions: 0, reconciliationSessions: 0, batchFailureEvents: 0 };
  let captureCycleComplete: boolean | null = null;
  let consecutiveFailures = 0, disabled = false;
  let discoveryIssues = 0, completedDiscoveryIssues = 0, captureIssues = 0, sourceUnavailableCount = 0, archivedUnavailableCount = 0, graphFailures = 0, unresolvedCaptures = 0, sourceHolds = 0;
  let notCollectedCycle = { voice: 0, exec: 0 }, notCollectedComplete = true;
  let completedNotCollected: { voice: number; exec: number } | null = null;
  const discoveryRecords = new Map<string, { sessionId: string | null; category: string; reason: string; observedAt: string; classificationInput?: CodexClassificationInput }>();
  let completedDiscoveryRecords: Array<{ sessionId: string | null; category: string; reason: string; observedAt: string; classificationInput?: CodexClassificationInput }> = [];

  const recordDiscovery = (rows: unknown[] | undefined, category: string) => {
    for (const raw of rows ?? []) {
      const row = raw as { sessionId?: unknown; reason?: unknown; error?: unknown; classificationInput?: unknown } | null;
      const sessionId = typeof row?.sessionId === "string" && /^[\w.-]{1,512}$/.test(row.sessionId) ? row.sessionId : null;
      const candidate = row?.reason ?? row?.error;
      const reason = isCodexDiscoveryReason(candidate) ? candidate : "discovery_issue_unclassified";
      const classificationInput = projectCodexClassificationInput(row?.classificationInput, reason);
      discoveryRecords.set(JSON.stringify([sessionId, category, reason]), { sessionId, category, reason, observedAt: new Date().toISOString(),
        ...(classificationInput ? { classificationInput } : {}) });
    }
  };
  const status = (page: { limit?: number; offset?: number } = {}) => {
    const records = [...completedDiscoveryRecords, ...discoveryRecords.values()];
    const unique = new Map(records.map(row => [JSON.stringify([row.sessionId, row.category, row.reason]), row]));
    const all = [...unique.values()].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const limit = page.limit ?? 10, offset = page.offset ?? 0;
    return ({
    status: stopped ? "stopped" : disabled && !consecutiveFailures ? "disabled" : Date.now() - (lastCompletedAt ?? startedAt) > 180_000 ? "stalled"
      : consecutiveFailures || discoveryIssues || completedDiscoveryIssues || captureIssues || graphFailures ? "attention"
      : lastCompletedAt === undefined ? "starting" : "checking",
    startedAt: new Date(startedAt).toISOString(),
    lastAttemptAt: lastAttemptAt === undefined ? null : new Date(lastAttemptAt).toISOString(),
    lastCompletedAt: lastCompletedAt === undefined ? null : new Date(lastCompletedAt).toISOString(),
    lastDiscoveryCompletedAt: lastDiscoveryCompletedAt === undefined ? null : new Date(lastDiscoveryCompletedAt).toISOString(),
    lastCaptureCycleCompletedAt: lastCaptureCycleCompletedAt === undefined ? null : new Date(lastCaptureCycleCompletedAt).toISOString(),
    captureSnapshot: {
      observedAt: lastCompletedAt === undefined ? null : new Date(lastCompletedAt).toISOString(),
      freshness: lastCompletedAt === undefined ? "unobserved" : consecutiveFailures || Date.now() - lastCompletedAt > 180_000 ? "stale" : "current",
      scope: "latest_drain",
      cycleComplete: captureCycleComplete,
      workerStartedAt: new Date(startedAt).toISOString(),
      lastCycleCompletedAt: lastCaptureCycleCompletedAt === undefined ? null : new Date(lastCaptureCycleCompletedAt).toISOString(),
      components: { ...captureComponents },
      counting: "non_unique_component_sum",
      uniqueSessionCount: null,
    },
    pipeline: {
      scope: "server_discovery_and_graph", discoveryIssues: Math.max(discoveryIssues, completedDiscoveryIssues),
      schedulerFailures: consecutiveFailures, graphFailures,
      collectionScope: { policy: "text_chats_only", voiceNotCollected: completedNotCollected?.voice ?? null,
        execNotCollected: completedNotCollected?.exec ?? null },
      observedAt: lastCompletedAt === undefined ? null : new Date(lastCompletedAt).toISOString(),
      discoveryCycleCompletedAt: lastDiscoveryCompletedAt === undefined ? null : new Date(lastDiscoveryCompletedAt).toISOString(),
      discoveryIssueCount: all.length, discoveryTargetCount: new Set(all.flatMap(row => row.sessionId ? [row.sessionId] : [])).size,
      discoveryDetailsComplete: all.length >= Math.max(discoveryIssues, completedDiscoveryIssues) && all.every(row => row.sessionId !== null && !["discovery_issue_unclassified", "native_source_discovery_failed"].includes(row.reason)),
      discoveryRecords: all.slice(offset, offset + limit),
      nextOffset: offset + limit < all.length ? offset + limit : null,
    },
    pendingPromptCaptures: pendingPrompts.size,
    naturalCycles: cycles.snapshot(),
    consecutiveFailures, discoveryIssues: Math.max(discoveryIssues, completedDiscoveryIssues), captureIssues, sourceUnavailable: sourceUnavailableCount, archivedSourceUnavailable: archivedUnavailableCount, graphFailures, unresolvedCaptures, sourceHolds,
  });
  };
  const wake = (continueCapture = false) => {
    if (stopped || !started) return;
    if (running) {
      if (continueCapture !== true && runningFast) normalDrainRequested = true;
      return;
    }
    if (continueCapture !== true) normalDrainRequested = true;
    const fastDrain = continueCapture === true && !normalDrainRequested;
    normalDrainRequested = false;
    runningFast = fastDrain;
    clearTimeout(continuation); continuation = undefined;
    let moreCaptureWork = false;
    running = Promise.resolve().then(async () => {
      lastAttemptAt = Date.now();
      let promptFailure = false;
      const due = [...pendingPrompts.values()].filter(row => row.dueAt <= Date.now())
        .sort((a, b) => a.dueAt - b.dueAt).slice(0, 2);
      for (const request of due) {
        if (stopped) return;
        let completed = false;
        try {
          const captured = await sdk.trigger({ function_id: "mem::codex-source-capture", payload: {
            sessionId: request.sessionId, project: request.project, promptTurnId: request.promptTurnId,
            ...(request.promptTextDigest !== undefined ? {promptTextDigest: request.promptTextDigest} : {}),
          } }) as { promptCaptured?: boolean; status?: string; captureScope?: unknown };
          if (captured?.status === "not_collected" && isCodexNonTextScope(captured.captureScope)) completed = true;
          else {
            if (!captured || typeof captured.promptCaptured !== "boolean") throw Error("Invalid prompt capture response");
            completed = captured.promptCaptured || !["pending", "caught_up", "caught_up_with_holds"].includes(captured.status ?? "");
          }
        } catch (error) {
          if (stopped && isNativeSourceShutdown(error)) return;
          promptFailure = true;
          logger.warn("Native Codex prompt follow-up failed", { reason: "native_prompt_capture_failed" });
        }
        if (pendingPrompts.get(request.sessionId) !== request) continue;
        request.attempt++;
        if (completed || request.attempt >= promptRetryDelays.length) pendingPrompts.delete(request.sessionId);
        else request.dueAt = Date.now() + promptRetryDelays[request.attempt]!;
      }
      if (stopped) return;
      const naturalCycleToken = cycles.beginOperation();
      const result = await sdk.trigger({ function_id: "mem::codex-source-drain", payload: { ...(fastDrain ? { continueCapture: true } : {}), naturalCycleToken } }) as {
        disabled?: boolean; unknown?: number; failures?: unknown[]; captureUnknown?: number; sourceUnavailable?: number; archivedSourceUnavailable?: number; requiresReconciliation?: number; graphFailures?: number; unresolvedCaptures?: number; sourceHolds?: number;
        captureCycleComplete?: boolean; moreCaptureWork?: boolean;
        discovery?: { notCollected?: { voice: number; exec: number }; disabled?: boolean; unknown?: number; reconcileRequired?: number; cycleComplete?: boolean; failures?: unknown[]; reconciliation?: unknown[] };
      };
      if (!result || typeof result !== "object" || (result.disabled !== true &&
          (![result.captureUnknown, result.sourceUnavailable ?? 0, result.archivedSourceUnavailable ?? 0, result.requiresReconciliation, result.unknown, result.graphFailures, result.unresolvedCaptures ?? 0].every(value => Number.isSafeInteger(value) && value! >= 0) ||
           (result.sourceUnavailable ?? 0) > (result.captureUnknown ?? 0) ||
           (result.captureCycleComplete !== undefined && typeof result.captureCycleComplete !== "boolean") ||
           (result.moreCaptureWork !== undefined && typeof result.moreCaptureWork !== "boolean") ||
           !Array.isArray(result.failures) || !result.discovery || typeof result.discovery !== "object"))) throw Error("Invalid native source drain response");
      disabled = result.disabled === true || result.discovery?.disabled === true;
      captureComponents = {
        unknownSessions: result.captureUnknown ?? 0,
        reconciliationSessions: result.requiresReconciliation ?? 0,
        batchFailureEvents: result.failures?.length ?? 0,
      };
      captureCycleComplete = result.captureCycleComplete ?? null;
      captureIssues = captureComponents.unknownSessions + captureComponents.reconciliationSessions + captureComponents.batchFailureEvents;
      sourceUnavailableCount = result.sourceUnavailable ?? 0;
      archivedUnavailableCount = result.archivedSourceUnavailable ?? 0;
      unresolvedCaptures = result.unresolvedCaptures ?? 0;
      sourceHolds = result.sourceHolds ?? 0;
      graphFailures = result.graphFailures ?? 0;
      recordDiscovery(result.discovery?.failures, "discovery_unknown");
      recordDiscovery(result.discovery?.reconciliation, "discovery_reconciliation");
      discoveryIssues += (result.discovery?.unknown ?? 0) + (result.discovery?.reconcileRequired ?? 0);
      const excluded = result.discovery?.notCollected;
      if (excluded && [excluded.voice, excluded.exec].every(v => Number.isSafeInteger(v) && v >= 0)) {
        notCollectedCycle.voice += excluded.voice; notCollectedCycle.exec += excluded.exec;
      } else if (result.discovery?.cycleComplete !== undefined) notCollectedComplete = false;
      if (result.discovery?.cycleComplete === true) {
        completedNotCollected = notCollectedComplete ? { ...notCollectedCycle } : null;
        notCollectedCycle = { voice: 0, exec: 0 }; notCollectedComplete = true;
        completedDiscoveryRecords = [...discoveryRecords.values()]; discoveryRecords.clear();
        completedDiscoveryIssues = discoveryIssues; discoveryIssues = 0; lastDiscoveryCompletedAt = Date.now();
      }
      if (result.captureCycleComplete === true) lastCaptureCycleCompletedAt = Date.now();
      moreCaptureWork = result.disabled !== true && result.moreCaptureWork === true;
      consecutiveFailures = promptFailure ? consecutiveFailures + 1 : 0; lastCompletedAt = Date.now();
      if (result?.unknown || result?.failures?.length) logger.warn("Native Codex source reconciliation needs attention", {
        unknown: result.unknown ?? 0, failures: result.failures?.length ?? 0,
        sourceUnavailable: sourceUnavailableCount,
      });
    }).catch(error => {
      cycles.abortAll();
      if (stopped && isNativeSourceShutdown(error)) return;
      consecutiveFailures++;
      logger.warn("Native Codex source reconciliation failed", { reason: error instanceof Error && error.message === "Invalid native source drain response" ? "invalid_native_drain_response" : "native_drain_failed" });
    })
      .finally(() => {
        cycles.endOperation();
        running = undefined;
        runningFast = false;
        schedule(normalDrainRequested ? 0 : moreCaptureWork ? 100 : undefined);
      });
  };
  const schedule = (normalDelay?: number) => {
    if (stopped || !started || running) return;
    const due = Math.min(...[...pendingPrompts.values()].map(row => row.dueAt));
    const now = Date.now();
    const next = Math.min(due, now + (normalDelay ?? Infinity));
    if (continuation && continuationDueAt <= next) return;
    clearTimeout(continuation);
    continuation = undefined;
    if (Number.isFinite(next)) {
      continuationDueAt = next;
      continuation = setTimeout(() => wake(normalDelay !== undefined), Math.max(0, next - now));
      continuation.unref();
    }
  };
  const requestPromptCapture = (input: NativePromptCaptureRequest) => {
    if (stopped || !input || ![input.sessionId, input.project, input.promptTurnId]
      .every(value => typeof value === "string" && value.trim().length > 0 && value.length <= 512)) return false;
    if (input.promptTextDigest !== undefined && (typeof input.promptTextDigest !== "string" || !/^[a-f0-9]{64}$/.test(input.promptTextDigest))) return false;
    const previous = pendingPrompts.get(input.sessionId);
    if (previous?.project === input.project && previous.promptTurnId === input.promptTurnId && previous.promptTextDigest === input.promptTextDigest) return true;
    if (!previous && pendingPrompts.size >= 64) return false;
    pendingPrompts.set(input.sessionId, { ...input, attempt: 0, dueAt: Date.now() + promptRetryDelays[0]! });
    schedule();
    return true;
  };
  const start = () => {
    if (stopped || started) return;
    started = true;
    timer = setInterval(wake, 60_000);
    timer.unref();
    wake();
  };
  if (!options.deferStart) start();
  return { start, wake, status, requestPromptCapture, async stop() { stopped = true; pendingPrompts.clear(); clearInterval(timer); clearTimeout(continuation); await running; } };
}
