import { CodexCollectionScopeError } from "./codex-source-index.js";
import { codexCollectionScopeForCapture } from "./codex-text-scope.js";
import { isCaptureKey, markCaptureEventDeleted } from "../capture/event-record.js";
import { claimBackfillPrompt, isBackfillPrompt, recordLivePrompt } from "../capture/prompt-ledger.js";
import { addSessionToProjectIndex } from "../state/session-index.js";
import { indexObservationSession, unindexObservationSession } from "../state/obs-index.js";
import { budgetLiveObservationSource } from "./observation-source-budget.js";
import { publicObservation, hasObservationBodyBinding } from "./observation-source.js";
import { emitLiveEvent } from "../viewer/live-events.js";
import { observationEmbedText } from "../state/memory-utils.js";
import { compressionRaw, markCompressionDispatchFailed, pendingCompression } from "./compression-state.js";
import { requestSummaryRefresh } from "./summary-state.js";
import { scheduleSessionFinalize } from "./session-finalize.js";
import { makeLogicalBodyBinding, sameLogicalBodyBinding, readObservationBodyBinding, type LogicalBodyBinding } from "../capture/body-binding.js";
import { ordinaryObserveExclusionEligibility } from "../state/legacy-codex-exclusion.js";
import { nativeDispositionOwner, isDelegatedNativeHook, hasLegacyNativeSessionState, LEGACY_NATIVE_SESSION_HOLD, LEGACY_NATIVE_SESSION_MESSAGE } from "./legacy-native-hold.js";
import { openArchiveRead } from "./archive-keyed-read.js";
import { isDeletedObservation } from "../state/kv.js";
import { withObservationWrite } from "../state/observation-write.js";
import { TriggerAction, type IIIClient } from "iii-sdk";
import type { RawObservation, CompressedObservation, HookPayload, Origin, Session } from "../types.js";

const TOOL_HOOKS = new Set(["pre_tool_use", "post_tool_use", "post_tool_failure"]);
import { KV, generateId } from "../state/schema.js";
import { StateKV } from "../state/kv.js";
import { scrubCaptureFields } from "./privacy.js";
import { DedupMap, recordDedupSkip } from "./dedup.js";
import { afterKeyedLock, withKeyedLock } from "../state/keyed-mutex.js";
import {
  getAgentId, getFinalizeIdleMs,
  isAutoCompressEnabled,
  isGraphExtractionEnabled,
} from "../config.js";
import { buildSyntheticCompression } from "./compress-synthetic.js";
import { getSearchIndex, getVectorIndex, scheduleIndexSave, vectorIndexAddGuarded, vectorIndexRemove } from "./search.js";
import { logger } from "../logger.js";
import { saveImageToDisk } from "../utils/image-store.js";
import { createHash } from "node:crypto";
import {
  isCodexInternalAmbientText,
  stripCodexAmbientUiBlocks,
  isExcludedCodexAmbientSession,
} from "./observation-visibility.js";
import { safeAudit } from "./audit.js";
import { advanceSessionActivity, sessionActivityAt, sessionLifecycleLockKey } from "./session-lifecycle.js";
import { canonicalCodexCwd } from "./codex-source-identity.js";

function sameCodexCaptureCwd(session: Session, cwd: string): boolean {
  if (session.cwd === cwd) return true;
  if (!session.codexNativeCapture) return false;
  try { return canonicalCodexCwd(session.cwd) === canonicalCodexCwd(cwd); }
  catch { return false; }
}

declare const observeOwner: unique symbol;
export interface OwnerQualifiedObserveCensus {
  readonly [observeOwner]: true;
}

// No issuer in this carrier. A future issuer must bind this factory to a
// separately qualified exclusive writer/store, held keyed census and the
// exact immutable operation. Caller JSON/booleans never populate the map.
interface HeldObserveOperation {
  readonly payload: HookPayload; // custodian-owned deeply immutable payload
  readonly sessionId: string;
  readonly project: string;
  readonly expiresAt: number; // monotonic
  readonly exclusions: unknown; // same immutable keyed snapshot
}
const managedObserveHold = () => ({
  success: false as const,
  code: "MANAGED_OBSERVE_NOT_ADMITTED" as const,
  error: "Archive-qualified observation write unavailable",
  retryable: false as const,
});

const DEFAULT_EVICTION_IMPORTANCE = 5;

function byEvictionOrder(a: CompressedObservation, b: CompressedObservation): number {
  const ia = a.importance ?? DEFAULT_EVICTION_IMPORTANCE;
  const ib = b.importance ?? DEFAULT_EVICTION_IMPORTANCE;
  if (ia !== ib) return ia - ib;
  return new Date(a.timestamp ?? 0).getTime() - new Date(b.timestamp ?? 0).getTime();
}

function evictionCandidates(existing: CompressedObservation[], incomingId: string): CompressedObservation[] {
  return existing.filter((o) => o?.id && o.id !== incomingId && typeof o.title === "string" &&
    !o.codexSource && !o.captureKey && !o.emptyDeletion && !hasObservationBodyBinding(o) &&
    !o.sourceObservationIds?.length && o.compression?.status !== "pending" && o.compression?.status !== "failed").sort(byEvictionOrder);
}

async function evictForSessionCap(
  sdk: IIIClient,
  kv: StateKV,
  sessionId: string,
  existing: CompressedObservation[],
  cap: number,
  candidates: CompressedObservation[],
): Promise<{ evicted: CompressedObservation[]; needed: number }> {
  const needed = existing.length - cap + 1;
  const evicted: CompressedObservation[] = [];
  for (const victim of candidates) {
    if (evicted.length >= needed) break;
    try {
      await markCaptureEventDeleted(kv, victim);
      await kv.delete(KV.observations(sessionId), victim.id);
    } catch (err) {
      logger.warn("Session cap eviction delete failed", {
        sessionId,
        obsId: victim.id,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    evicted.push(victim);
    getSearchIndex().remove(victim.id);
    vectorIndexRemove(victim.id);
  }
  if (evicted.length === 0) return { evicted, needed };

  scheduleIndexSave();
  const { decrementImageRef } = await import("./image-refs.js");
  for (const victim of evicted) {
    await unindexObservationSession(kv, victim.id).catch(() => {});
    const refs = new Set([victim.imageData, victim.imageRef].filter((r): r is string => typeof r === "string" && r.length > 0));
    for (const ref of refs) {
      await decrementImageRef(kv, sdk, ref).catch((err) => {
        logger.warn("Session cap eviction image ref release failed", {
          sessionId,
          obsId: victim.id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }
  await safeAudit(kv, "delete", "mem::observe", evicted.map((o) => o.id), {
    resource: "observation",
    reason: "session_observation_cap",
    sessionId,
    cap,
    evicted: evicted.length,
  });
  logger.warn("Session observation cap reached, evicted lowest-value observations", {
    sessionId,
    cap,
    evicted: evicted.length,
  });
  return { evicted, needed };
}

export function extractImage(d: unknown): string | undefined {
  if (!d) return undefined;
  if (typeof d === "string") {
    if (d.startsWith("data:image/") || d.startsWith("iVBORw0KGgo") || d.startsWith("/9j/")) {
      return d;
    }
    return undefined;
  }
  if (typeof d === "object" && d !== null) {
    const obj = d as Record<string, unknown>;
    if (typeof obj["image_data"] === "string") return obj["image_data"];
    if (typeof obj["image_path"] === "string") return obj["image_path"];
    if (typeof obj["imageBase64"] === "string") return obj["imageBase64"];
    if (typeof obj["imagePath"] === "string") return obj["imagePath"];

    for (const key of Object.keys(obj)) {
      const match = extractImage(obj[key]);
      if (match) return match;
    }
  }
  return undefined;
}

export async function restoreIndexEntries(obs: CompressedObservation): Promise<void> {
  if (typeof obs.title !== "string" || !obs.sessionId) return;
  const search = getSearchIndex();
  if (!search.has(obs.id)) {
    search.add(obs);
    scheduleIndexSave();
  }
  const vectors = getVectorIndex();
  if (vectors && !vectors.has(obs.id)) {
    await vectorIndexAddGuarded(obs.id, obs.sessionId, observationEmbedText(obs), {
      kind: "synthetic",
      logId: obs.id,
    });
  }
}

export function createObserveHandlers(
  sdk: IIIClient, kv: StateKV, dedupMap?: DedupMap,
  maxObservationsPerSession?: number, onObservationStored?: () => void,
) {
  const retained = new WeakMap<OwnerQualifiedObserveCensus, HeldObserveOperation>();
  const isArchived = openArchiveRead(kv, kv);
  const run = async (payload: HookPayload, stillAdmitted?: () => boolean, binding?: LogicalBodyBinding) => {
    if (
      !payload?.sessionId ||
      typeof payload.sessionId !== "string" ||
      !payload.hookType ||
      typeof payload.hookType !== "string" ||
      !payload.timestamp ||
      typeof payload.timestamp !== "string"
    ) {
      return {
        success: false,
        error:
          "Invalid payload: sessionId, hookType, and timestamp are required",
      };
    }

    if (
      payload.hookType === "prompt_submit" &&
      typeof payload.data === "object" &&
      payload.data !== null &&
      isCodexInternalAmbientText(
        (payload.data as Record<string, unknown>)["prompt"],
      )
    ) {
      return {
        success: true,
        skipped: true,
        captureExcluded: true,
        sessionId: payload.sessionId,
      };
    }

    const captureData = payload.data && typeof payload.data === "object"
      ? payload.data as Record<string, unknown> : {};
    const isCodexCapture = Object.hasOwn(captureData, "codex_turn_id");
    const codexTurnId = typeof captureData.codex_turn_id === "string"
      ? captureData.codex_turn_id.trim() : "";
    if (isCodexCapture && (!codexTurnId || codexTurnId.length > 512)) {
      return { success: true, skipped: true, reason: "missing_codex_turn_id" };
    }
    const durable = typeof payload.observationId === "string" && /^obs_[A-Za-z0-9_]{8,80}$/.test(payload.observationId);
    const obsId = durable ? payload.observationId! : generateId("obs");

    let dedupHash: string | undefined;
    if (dedupMap && typeof payload.eventId !== "string") {
      const dataIsObject =
        typeof payload.data === "object" && payload.data !== null;
      const d = dataIsObject
        ? (payload.data as Record<string, unknown>)
        : {};
      const toolName = (d["tool_name"] as string) || payload.hookType;
      // DedupMap bounds raw inputs to 500 characters. Hash prompt text
      // first so long prompts sharing a prefix still remain distinct;
      // other hook kinds retain the upstream full-payload fallback.
      const dedupInput =
        payload.hookType === "prompt_submit"
          ? createHash("sha256")
              .update(
                typeof d["prompt"] === "string"
                  ? d["prompt"]
                  : JSON.stringify(dataIsObject ? d : payload.data) ?? "",
              )
              .digest("hex")
          : d["tool_input"] !== undefined
          ? d["tool_input"]
          : dataIsObject
            ? d
            : payload.data;
      dedupHash = dedupMap.computeHash(
        payload.sessionId,
        toolName,
        dedupInput,
        d["tool_input"] !== undefined ? d["tool_response"] ?? d["tool_output"] ?? d["output"] ?? d["error"] : undefined,
        { agentId: typeof d["agent_id"] === "string" && d["agent_id"] ? d["agent_id"] : undefined,
          agentType: typeof d["agent_type"] === "string" && d["agent_type"] ? d["agent_type"] : undefined },
      );
    }

    const serializedData = JSON.stringify(payload.data);
    const gateMarker = process.env["AGENTMEMORY_RELEASE_GATE_FAIL_OBSERVE__"];
    if (gateMarker && !kv.usesManagedState && !isCodexCapture && !stillAdmitted && serializedData?.includes(gateMarker)) {
      return { success: false, error: "release gate: observation rejected" };
    }
    const sanitizedRaw = serializedData === undefined ? undefined :
      scrubCaptureFields(JSON.parse(serializedData));

    let originChannel: Origin["channel"] = "agent";
    if (payload.hookType === "prompt_submit") originChannel = "user";
    else if (TOOL_HOOKS.has(payload.hookType)) originChannel = "tool";
    let raw: RawObservation = {
      id: obsId,
      sessionId: payload.sessionId,
      timestamp: payload.timestamp,
      hookType: payload.hookType,
      raw: sanitizedRaw,
      ...(typeof payload.eventId === "string" ? { eventId: payload.eventId } : {}),
      ...(isCaptureKey(payload.captureKey) ? { captureKey: payload.captureKey } : {}),
      origin: {
        channel: originChannel,
        capturedAt: payload.timestamp,
      },
    };

    let extractedImage: string | undefined;

    if (typeof sanitizedRaw === "object" && sanitizedRaw !== null) {
      const d = sanitizedRaw as Record<string, unknown>;
      if (typeof d["agent_id"] === "string" && d["agent_id"]) raw.executionAgentId = d["agent_id"];
      if (typeof d["agent_type"] === "string" && d["agent_type"]) raw.executionAgentType = d["agent_type"];
      if (TOOL_HOOKS.has(payload.hookType)) {
        raw.toolName = d["tool_name"] as string | undefined;
        raw.toolInput = d["tool_input"];
        raw.toolOutput = d["tool_output"] ?? d["error"];
        if (raw.origin && raw.toolName) raw.origin.detail = raw.toolName;
      }
      if (payload.hookType === "prompt_submit") {
        raw.userPrompt = d["prompt"] as string | undefined;
      }

      if (payload.hookType === "stop") {
        const response = d["assistant_response"] ?? d["last_assistant_message"] ?? d["response"];
        if (typeof response === "string") raw.assistantResponse = response;
        const bytes = d["last_assistant_message_bytes"];
        if (typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0) raw.assistantResponseBytes = bytes;
      }
      extractedImage = extractImage(sanitizedRaw);
      if (extractedImage) {
        raw.modality = (raw.toolInput || raw.toolOutput || raw.userPrompt) ? "mixed" : "image";
      }
    } else if (typeof sanitizedRaw === "string") {
      extractedImage = extractImage(sanitizedRaw);
      if (extractedImage) {
        raw.modality = "image";
      }
    }

    const pendingImageData = extractedImage;
    const submittedPrompt = payload.hookType === "prompt_submit" && typeof raw.userPrompt === "string" ? raw.userPrompt : undefined;
    let backfillPrompt = submittedPrompt && isBackfillPrompt(payload.data) ? submittedPrompt : undefined;
    let livePrompt = submittedPrompt && !backfillPrompt ? submittedPrompt : undefined;
    const promptRef = durable || typeof payload.eventId !== "string" ? obsId : payload.eventId;

    return withKeyedLock(sessionLifecycleLockKey(payload.sessionId), async () => {
      // Existing session is the source of truth for agentId (even
      // undefined). Env AGENT_ID only fires when no session row
      // exists yet — otherwise an unscoped session would get
      // retroactively scoped by a later AGENT_ID export.
      if (stillAdmitted && !stillAdmitted()) return managedObserveHold();
      const existingSession = await kv.get<Session>(KV.sessions, payload.sessionId);
      const requestedProject =
        typeof payload.project === "string" ? payload.project.trim() : "";
      if (
        existingSession?.project &&
        requestedProject &&
        existingSession.project !== requestedProject
      ) {
        return {
          success: false,
          error: `Session project mismatch: ${existingSession.project} != ${requestedProject}`,
        };
      }
      if (isCodexCapture && (
        !requestedProject || requestedProject === "*" || requestedProject.length > 512 ||
        typeof payload.cwd !== "string" || !payload.cwd.trim() ||
        (existingSession && (existingSession.project !== requestedProject || !sameCodexCaptureCwd(existingSession, payload.cwd)))
      )) {
        return { success: false, error: "Codex session project or cwd mismatch" };
      }
      if (await isArchived({ kind: "observation", id: obsId, sessionId: payload.sessionId }, requestedProject || undefined)) {
        return { success: true, skipped: true, captureExcluded: true, sessionId: payload.sessionId };
      }
      let collectionScope;
      try { collectionScope = await codexCollectionScopeForCapture(kv, { ...payload, codex: isCodexCapture, requireInputCwd: isCodexCapture }); }
      catch (error) {
        if (!(error instanceof CodexCollectionScopeError)) throw error;
        return { success: false, code: error.code, error: "Codex collection scope is unverified", retryable: true };
      }
      if (collectionScope) return { success: true, skipped: true, reason: collectionScope, sessionId: payload.sessionId };
      const scope = KV.observations(payload.sessionId);
      const protectedSession = kv.usesManagedState || isCodexCapture || Boolean(binding || stillAdmitted) ||
        hasLegacyNativeSessionState(existingSession);
      const canonicalRow = durable
        ? await kv.get<CompressedObservation>(scope, obsId, { includeDeleted: true })
        : null;
      if (isDeletedObservation(canonicalRow)) {
        return { success: true, skipped: true, captureExcluded: true, sessionId: payload.sessionId };
      }
      if (isExcludedCodexAmbientSession(existingSession) && (!isCodexCapture || payload.hookType !== "prompt_submit")) {
        return { success: true, skipped: true, captureExcluded: true, sessionId: payload.sessionId };
      }
      const delegated = isDelegatedNativeHook(existingSession, payload);
      if (hasLegacyNativeSessionState(existingSession) &&
          (stillAdmitted || (!delegated && (binding || !isCodexCapture || existingSession?.codexNativeCapture)))) {
        return { success: false, code: LEGACY_NATIVE_SESSION_HOLD, error: LEGACY_NATIVE_SESSION_MESSAGE, retryable: false };
      }
      if (delegated && existingSession) {
        if (livePrompt && !isExcludedCodexAmbientSession(existingSession)) {
          const active = advanceSessionActivity(existingSession, payload.timestamp, true);
          if (active !== existingSession) await kv.set(KV.sessions, payload.sessionId, { ...active, updatedAt: new Date().toISOString() });
        }
        return { success: true, skipped: true, nativeSourceManaged: true, sessionId: payload.sessionId, ...(binding ? {
          captureBindingMatched: true, nativeOwner: nativeDispositionOwner(existingSession, payload),
        } : {}) };
      }
      if (isCodexCapture && (existingSession?.codexAgentReconciliation ||
          (await kv.list<{ sessionId: string }>(KV.codexCaptureExclusions)).some(row => row?.sessionId === payload.sessionId))) {
        return { success: false, code: LEGACY_NATIVE_SESSION_HOLD, error: LEGACY_NATIVE_SESSION_MESSAGE, retryable: false };
      }
      const normalCodexPrompt = isCodexCapture && payload.hookType === "prompt_submit"
        && typeof raw.userPrompt === "string" && !!raw.userPrompt.trim()
        && !isCodexInternalAmbientText(raw.userPrompt);
      const reactivate = normalCodexPrompt && existingSession?.captureExcluded === true
        && existingSession.captureExclusionReason === "codex_internal_prompt";
      if (isExcludedCodexAmbientSession(existingSession) && !reactivate) {
        return {
          success: true,
          skipped: true,
          captureExcluded: true,
          sessionId: payload.sessionId,
        };
      }
      if (isCodexCapture && !normalCodexPrompt &&
        (raw.toolName !== "assistant_response" || existingSession?.codexCaptureTurnId !== codexTurnId)) {
        return { success: true, skipped: true, reason: "unmatched_codex_turn" };
      }
      const captureUpdates: Array<{ type: "set"; path: string; value: unknown }> = [];
      if (normalCodexPrompt) {
        captureUpdates.push({ type: "set", path: "codexCaptureTurnId", value: codexTurnId });
      }
      if (reactivate) {
        captureUpdates.push(
          { type: "set", path: "captureExcluded", value: false },
          { type: "set", path: "captureExclusionReason", value: null },
        );
        if (reactivate || isCodexInternalAmbientText(existingSession?.firstPrompt)) {
          captureUpdates.push({ type: "set", path: "firstPrompt",
            value: stripCodexAmbientUiBlocks(raw.userPrompt!).replace(/\s+/g, " ").trim().slice(0, 200) });
        }
      }
      const auditReactivation = async () => {
        if (reactivate) await safeAudit(kv, "session_capture_reactivated", "mem::observe",
          [payload.sessionId], { project: requestedProject, turnId: codexTurnId,
            previousReason: "codex_internal_prompt" });
      };
      const stored = canonicalRow;
      if (stored && binding && (stored.captureKey !== binding.key ||
          !sameLogicalBodyBinding(readObservationBodyBinding(stored), binding))) {
        return { success: false, error: "Existing observation has no matching capture binding" };
      }
      if (stored && (stored.id !== obsId || stored.sessionId !== payload.sessionId)) {
        throw new Error("Stored observation session mismatch");
      }
      if (stored && typeof stored.title === "string") {
        await indexObservationSession(kv, obsId, stored.sessionId);
        await restoreIndexEntries(stored);
        if (livePrompt) await recordLivePrompt(kv, payload.sessionId, livePrompt, promptRef);
        const count = existingSession ? (typeof kv.listKeys === "function"
          ? (await kv.listKeys(scope)).length : (await kv.list(scope)).length) : 0;
        if (existingSession && existingSession.observationCount !== count) {
          await kv.update(KV.sessions, stored.sessionId, [
            { type: "set", path: "observationCount", value: count },
          ]);
        }
        if (existingSession?.project) await addSessionToProjectIndex(kv, existingSession.project, {
          id: existingSession.id, startedAt: existingSession.startedAt,
          ...(existingSession.agentId ? { agentId: existingSession.agentId } : {}),
        });
        return { observationId: obsId, deduplicated: true, existing: true, ...(binding ? { captureBindingMatched: true } : {}) };
      }
      if (stored) {
        const { logicalBodyBinding: _binding, ...storedRaw } = stored as unknown as RawObservation & { logicalBodyBinding?: LogicalBodyBinding };
        raw = storedRaw;
        const prompt = raw.hookType === "prompt_submit" && typeof raw.userPrompt === "string" ? raw.userPrompt : undefined;
        backfillPrompt = prompt && isBackfillPrompt(raw.raw) ? prompt : undefined;
        livePrompt = prompt && !backfillPrompt ? prompt : undefined;
      }
      if (!stored && backfillPrompt && await claimBackfillPrompt(kv, payload.sessionId, backfillPrompt, promptRef)) {
        recordDedupSkip();
        return { deduplicated: true, sessionId: payload.sessionId };
      }
      if (!stored && dedupMap && dedupHash && dedupMap.isDuplicate(dedupHash)) {
        recordDedupSkip();
        if (existingSession && captureUpdates.length) {
          await kv.update(KV.sessions, payload.sessionId, [
            ...captureUpdates, { type: "set", path: "lastActivityAt", value: sessionActivityAt(existingSession) },
            { type: "set", path: "updatedAt", value: new Date().toISOString() },
          ]);
          await auditReactivation();
        }
        return { deduplicated: true, sessionId: payload.sessionId };
      }
      const existing = await kv.list<CompressedObservation>(scope);
      const cap = maxObservationsPerSession && maxObservationsPerSession > 0 ? maxObservationsPerSession : 0;
      const needed = !stored && cap > 0 ? Math.max(0, existing.length - cap + 1) : 0;
      const candidates: CompressedObservation[] = [];
      if (needed && !protectedSession) {
        for (const row of evictionCandidates(existing, obsId)) {
          if (row.sessionId === payload.sessionId &&
              !await isArchived({ kind: "observation", id: row.id, sessionId: payload.sessionId }, requestedProject || undefined)) {
            candidates.push(row);
          }
        }
      }
      if (needed > candidates.length) {
        return { success: false, code: "SESSION_CAP_PRESERVATION_HOLD", retryable: true,
          error: `Session observation limit reached (${cap}); existing observations are protected` };
      }
      const planned = new Set(candidates.slice(0, needed).map(row => row.id));
      const inheritedAgentId = existingSession
        ? existingSession.agentId
        : getAgentId();
      if (!stored && inheritedAgentId) {
        raw.agentId = inheritedAgentId;
      }

      if (!stored && pendingImageData && (pendingImageData.startsWith("data:image/") || pendingImageData.startsWith("iVBORw0KGgo") || pendingImageData.startsWith("/9j/"))) {
        const { filePath, bytesWritten } = await saveImageToDisk(pendingImageData);
        raw.imageData = filePath;
        const { incrementImageRef } = await import("./image-refs.js");
        await incrementImageRef(kv, filePath);
        sdk.trigger({
          function_id: "mem::disk-size-delta",
          payload: { deltaBytes: bytesWritten },
          action: TriggerAction.Void(),
        });
        if (process.env["AGENTMEMORY_IMAGE_EMBEDDINGS"] === "true") {
          sdk.trigger({
            function_id: "mem::vision-embed",
            payload: {
              imageRef: filePath,
              sessionId: payload.sessionId,
              observationId: obsId,
            },
            action: TriggerAction.Void(),
          });
        }
      }

      const makeSynthetic = (rows: CompressedObservation[]) => {
        const candidate = buildSyntheticCompression(raw);
        const bodyBinding = binding ?? (stored ? readObservationBodyBinding(stored) : undefined);
        if (bodyBinding) Object.assign(candidate, { logicalBodyBinding: bodyBinding });
        const bounded = budgetLiveObservationSource(candidate, rows);
        if (isAutoCompressEnabled() && compressionRaw(bounded)) bounded.compression = pendingCompression();
        return bounded;
      };
      const early = durable ? undefined : makeSynthetic(existing.filter(row => !planned.has(row.id)));
      try {

        if (!stored) await kv.set(KV.observations(payload.sessionId), obsId,
          early ?? (binding ? { ...raw, logicalBodyBinding: binding } : raw));

      } catch (error) {
        const canonical = await kv.get<RawObservation>(KV.observations(payload.sessionId), obsId).catch(() => undefined);
        if (!stored && raw.imageData && canonical === null) {
          // Roll back the ref taken above. decrementImageRef deletes the file
          // only when no other observation still references it (deduped images
          // survive) and emits the disk-size delta itself — deleting the file
          // directly here would orphan shared images and leave a stale ref.
          // If the rollback itself fails, log it but still surface the
          // original write error (the more useful failure to diagnose).
          try {
            const { decrementImageRef } = await import("./image-refs.js");
            await decrementImageRef(kv, sdk, raw.imageData);
          } catch (rollbackError) {
            logger.error("Failed to roll back image ref after observation write failure", {
              imageRef: raw.imageData,
              error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
            });
          }
        }
        throw error;
      }

      await indexObservationSession(kv, obsId, payload.sessionId);
      if (livePrompt) await recordLivePrompt(kv, payload.sessionId, livePrompt, promptRef);

      emitLiveEvent({ id: 'raw-' + obsId, type: "raw_observation", data: { type: "raw", observation: raw, sessionId: payload.sessionId } });
      const session = existingSession;
      // Managed and durable captures reconcile from canonical rows. Ordinary captures
      // increment the existing session counter and subtract only actual evictions.
      const previousCount = durable || protectedSession ? existing.length : Math.max(existing.length, session?.observationCount || 0);
      const observationCount = previousCount + (stored ? 0 : 1);
      if (session) {
        const activitySession = backfillPrompt ? session : advanceSessionActivity(session, raw.timestamp, Boolean(livePrompt) || (!isCodexCapture && raw.toolName !== "assistant_response"));
        const updates: Array<{ type: "set" | "remove"; path: string; value?: unknown }> = [
          { type: "set", path: "updatedAt", value: new Date().toISOString() },
          {
            type: "set",
            path: "observationCount",
            value: observationCount,
          },
        ];
        updates.push({ type: "set", path: "lastActivityAt", value: activitySession.lastActivityAt ?? sessionActivityAt(session) });
        if (session.status !== "active") {
          const idleMs = getFinalizeIdleMs();
          const dueAt = Date.now() + idleMs;
          await requestSummaryRefresh(kv, payload.sessionId, dueAt);
          if (idleMs > 0) {
            await scheduleSessionFinalize(kv, payload.sessionId, dueAt);
            if (activitySession.status === "active" && (session.status === "completed" || session.status === "abandoned")) {
              updates.push({ type: "set", path: "status", value: "active" }, { type: "remove", path: "endedAt" });
            }
          }
        }
        if (isGraphExtractionEnabled()) {
          updates.push({ type: "set", path: "semanticGraphStatus", value: "pending" });
        }
        if (!session.firstPrompt && typeof raw.userPrompt === "string") {
          const trimmed = stripCodexAmbientUiBlocks(raw.userPrompt).replace(/\s+/g, " ").trim();
          if (trimmed.length > 0) {
            updates.push({
              type: "set",
              path: "firstPrompt",
              value: trimmed.slice(0, 200),
            });
          }
        }
        await kv.update(KV.sessions, payload.sessionId, [...updates, ...captureUpdates]);
        await auditReactivation();
        await addSessionToProjectIndex(kv, session.project, {
          id: session.id, startedAt: session.startedAt,
          ...(session.agentId ? { agentId: session.agentId } : {}),
        });
      } else if (
        typeof payload.project === "string" &&
        payload.project.trim().length > 0 &&
        typeof payload.cwd === "string" &&
        payload.cwd.trim().length > 0
      ) {
        // OpenCode (and any plugin that skips POST /session/start)
        // can fire observations before the session record exists. Without
        // an implicit create, those observations stack up but
        // `memory_sessions` never lists them, and summarize bails with
        // "Session not found for summarize". Create the session now from
        // the observation payload — but only when project + cwd are
        // present (HookPayload contract). Older test payloads without
        // those fields keep their original no-op behaviour.
        const trimmedPrompt =
          typeof raw.userPrompt === "string"
            ? stripCodexAmbientUiBlocks(raw.userPrompt).replace(/\s+/g, " ").trim().slice(0, 200)
            : undefined;
        const ts = new Date().toISOString();
        await kv.set(KV.sessions, payload.sessionId, {
          id: payload.sessionId,
          project: payload.project,
          cwd: payload.cwd,
          startedAt: payload.timestamp ?? ts,
          updatedAt: ts,
          lastActivityAt: Number.isFinite(Date.parse(payload.timestamp)) && Date.parse(payload.timestamp) <= Date.parse(ts) ? payload.timestamp : new Date(0).toISOString(),
          status: "active",
          observationCount,
          ...(normalCodexPrompt ? { codexCaptureTurnId: codexTurnId } : {}),
          ...(inheritedAgentId ? { agentId: inheritedAgentId } : {}),
          ...(trimmedPrompt && trimmedPrompt.length > 0
            ? { firstPrompt: trimmedPrompt }
            : {}),
        });
        await addSessionToProjectIndex(kv, payload.project, {
          id: payload.sessionId, startedAt: payload.timestamp ?? ts,
          ...(inheritedAgentId ? { agentId: inheritedAgentId } : {}),
        });
      }

      let synthetic = early ?? makeSynthetic(existing.filter(row => !planned.has(row.id)));
      if (!early) await kv.set(scope, obsId, synthetic);
      if (needed > 0) {
        const { evicted } = await evictForSessionCap(sdk, kv, payload.sessionId, existing, cap, candidates);
        if (evicted.length > 0 && (session || (requestedProject && typeof payload.cwd === "string" && payload.cwd.trim()))) {
          await kv.update(KV.sessions, payload.sessionId, [
            { type: "set", path: "observationCount", value: observationCount - evicted.length },
          ]);
        }
        const ids = new Set(evicted.map(row => row.id));
        if (ids.size !== planned.size || [...planned].some(id => !ids.has(id))) {
          synthetic = makeSynthetic(existing.filter(row => !ids.has(row.id)));
          await kv.set(scope, obsId, synthetic);
        }
      }
      getSearchIndex().add(synthetic);
      scheduleIndexSave();
      await vectorIndexAddGuarded(obsId, synthetic.sessionId, observationEmbedText(synthetic), {
        kind: "synthetic", logId: obsId,
      });
      const viewerData = { type: "compressed", observation: publicObservation(synthetic), sessionId: payload.sessionId };
      emitLiveEvent({ id: 'compressed-' + obsId, type: "compressed_observation", data: viewerData });
      if (synthetic.compression?.status === "pending") {
        afterKeyedLock(sessionLifecycleLockKey(payload.sessionId), async () => {
          try {
            await sdk.trigger({ function_id: "mem::compress", payload: { observationId: obsId, sessionId: payload.sessionId }, action: TriggerAction.Void() });
          } catch {
            await markCompressionDispatchFailed(kv, synthetic);
          }
        });
      }
      if (dedupMap && dedupHash) dedupMap.record(dedupHash);
      logger.info("Observation captured", {
        obsId,
        sessionId: payload.sessionId,
        hook: payload.hookType,
        compress: isAutoCompressEnabled() ? "llm" : "synthetic",
      });
      try {
        onObservationStored?.();
      } catch (error) {
        logger.warn("Graph wake deferred after observation was stored", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return { observationId: obsId, ...(stored ? { existing: true, deduplicated: true } : {}), ...(binding ? { captureBindingMatched: true } : {}) };
    });
  };

  const write = (payload: HookPayload, stillAdmitted?: () => boolean, binding?: LogicalBodyBinding) =>
    withObservationWrite(() => run(payload, stillAdmitted, binding));

  return {
    stock: (payload: HookPayload) => write(payload),
    // In-process only: never register this closure as a public SDK function.
    captureLocal: (payload: HookPayload, binding: LogicalBodyBinding) => {
      if (!payload.observationId || payload.captureKey !== binding.key ||
          !sameLogicalBodyBinding(makeLogicalBodyBinding(payload, payload.eventId), binding)) {
        return Promise.resolve({ success: false, error: "Unqualified capture body binding" });
      }
      return write(payload, undefined, binding);
    },

    // Not registered and never falls back to SDK transport/stock ingress.
    async ownerLocal(payload: HookPayload, authority?: OwnerQualifiedObserveCensus) {
      const scope = authority && retained.get(authority);
      if (!authority || !scope || scope.payload !== payload) return managedObserveHold();
      const fresh = () => Number.isFinite(scope.expiresAt) && performance.now() < scope.expiresAt;
      if (!fresh()) return managedObserveHold();

      // A plain HookPayload has no verified native source identity. Do not
      // infer it from eventId/captureKey/data or allow a marker for this
      // session via an observation-ID-only or elapsed-time heuristic.
      const eligibility = ordinaryObserveExclusionEligibility(scope.exclusions, {
        sessionId: scope.sessionId, project: scope.project,
      }, Date.now());
      if (eligibility !== "NO_MATCH" || !fresh() ||
          payload.sessionId !== scope.sessionId || payload.project !== scope.project) {
        return managedObserveHold();
      }
      // Single local attempt. Only a future retained issuer could insert it;
      // there is no usage/retry even when the underlying body refuses.
      retained.delete(authority);
      return write(scope.payload, fresh);
    },
  };
}

export function registerObserveFunction(
  sdk: IIIClient,
  kv: StateKV,
  dedupMap?: DedupMap,
  maxObservationsPerSession?: number,
  onObservationStored?: () => void,
) {
  const handlers = createObserveHandlers(sdk, kv, dedupMap, maxObservationsPerSession, onObservationStored);
  sdk.registerFunction("mem::observe", handlers.stock);
  return handlers.captureLocal;
}
