import { readArchiveVisibility } from "../functions/archive.js";
import { emitLiveEvent } from "../viewer/live-events.js";
import { openArchiveRead } from "../functions/archive-keyed-read.js";
import { getSummaryTriggerTimeoutMs } from "../functions/summary-state.js";
import { isExcludedCodexAmbientSession } from "../functions/observation-visibility.js";
import { publicObservation } from "../functions/observation-source.js";
import { noteSessionChange, noteMemoryChange } from "../state/viewer-counts.js";
import { addSessionToProjectIndex } from "../state/session-index.js";
import { TriggerAction, type IIIClient } from "iii-sdk";
import { readGraphCompletionContext } from "../functions/graph-observation-result.js";
import type { CompressedObservation, HookPayload, Memory, Session } from "../types.js";
import { KV } from "../state/schema.js";
import { StateKV } from "../state/kv.js";
import { isReflectEnabled } from "../functions/slots.js";
import {
  getAgentId,
  isAgentScopeIsolated,
  getConsolidationCooldownMs,
  getGraphBatchSize,
  isConsolidationEnabled,
  isGraphExtractionEnabled,
  isSummaryEnabled,
  hasLLMProviderConfigured,
} from "../config.js";
import { logger } from "../logger.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import {
  completeExistingSession,
  prepareSessionStart,
  sessionLifecycleLockKey,
} from "../functions/session-lifecycle.js";
import type { ContextReader } from "../functions/context.js";
import { orderedSessionObservations, selectSemanticGraphBatch } from "../functions/semantic-graph-backlog.js";

export function isOutOfAgentScope(record: { agentId?: string } | undefined): boolean {
  return isAgentScopeIsolated() && record?.agentId !== getAgentId();
}

export function isStateDelete(payload: { event_type: string; new_value?: unknown }): boolean {
  return payload.event_type === "state:deleted" || !payload.new_value;
}

export async function sendViewerEvent(
  _sdk: IIIClient,
  id: string,
  type: string,
  data: Record<string, unknown>,
): Promise<void> {
  emitLiveEvent({ id, type, data });
}

// Global marker recording when corpus consolidation last ran, used to debounce
// the per-turn session-stop fan-out.
const CONSOLIDATION_MARKER_KEY = "consolidation:lastRun";

async function consolidationDueUnserialized(kv: StateKV): Promise<boolean> {
  const cooldownMs = getConsolidationCooldownMs();
  if (cooldownMs <= 0) return true; // debounce disabled
  const now = Date.now();
  const marker = await kv
    .get<{ at?: number }>(KV.config, CONSOLIDATION_MARKER_KEY)
    .catch(() => null);
  const lastAt = typeof marker?.at === "number" ? marker.at : 0;
  if (now - lastAt < cooldownMs) return false;
  await kv.set(KV.config, CONSOLIDATION_MARKER_KEY, { at: now }).catch(() => {});
  return true;
}

// Concurrent session-stop events would otherwise interleave the marker
// read-check-write above and both pass the cooldown. Serialize the whole
// check through an in-process chain so exactly one concurrent caller wins.
let consolidationCheckChain: Promise<unknown> = Promise.resolve();

function consolidationDue(kv: StateKV): Promise<boolean> {
  const result = consolidationCheckChain.then(() =>
    consolidationDueUnserialized(kv),
  );
  consolidationCheckChain = result.catch(() => false);
  return result;
}

export function registerEventTriggers(
  sdk: IIIClient,
  kv: StateKV,
  readContext?: ContextReader,
): void {
  const hidden = openArchiveRead(kv, kv);
  if (readContext) {
    sdk.registerFunction(
      "event::session::started",
      async (data: {
        sessionId: string;
        project: string;
        cwd: string;
        agentId?: string;
      }) => {
        const requestAgentId =
          typeof data.agentId === "string" && data.agentId.trim().length > 0
            ? data.agentId.trim().slice(0, 128)
            : undefined;
        const agentId = requestAgentId ?? getAgentId();
        const start = await withKeyedLock(
          sessionLifecycleLockKey(data.sessionId),
          async () => {
            const existing = await kv.get<Session>(KV.sessions, data.sessionId);
            const prepared = prepareSessionStart(existing, {
              sessionId: data.sessionId,
              project: data.project,
              cwd: data.cwd,
              ...(agentId ? { agentId } : {}),
            });
            if (!prepared.success) return prepared;
            await kv.set(KV.sessions, data.sessionId, prepared.session);
            await addSessionToProjectIndex(kv, prepared.session.project, {
              id: prepared.session.id, startedAt: prepared.session.startedAt,
              ...(prepared.session.agentId ? { agentId: prepared.session.agentId } : {}),
            }).catch(error => logger.warn("session project index update failed", { error: String(error) }));
            return prepared;
          },
        );
        if (!start.success) return start;
        const session = start.session;
        const contextResult = await readContext({
          sessionId: data.sessionId,
          project: data.project,
          ...(session.agentId ? { agentId: session.agentId } : {}),
        });
        return { session, context: contextResult.context };
      },
    );
  }

  sdk.registerFunction("event::observation", async (data: HookPayload) =>
    sdk.trigger({ function_id: "mem::observe", payload: data }),
  );

  sdk.registerFunction("event::session::stopped", async (data: { sessionId: string; skipConsolidation?: boolean }) => {
    const session = await kv.get<Session>(KV.sessions, data.sessionId);
    if (session && (isOutOfAgentScope(session) || isExcludedCodexAmbientSession(session) ||
        await hidden({ kind: "session", id: session.id }, session.project))) {
      return { success: false, error: "session_hidden" };
    }
    const summary = isSummaryEnabled()
      ? await sdk.trigger<typeof data, { unchanged?: boolean } | undefined>({
          function_id: "mem::summarize", payload: data, timeoutMs: getSummaryTriggerTimeoutMs(),
        })
      : { success: false as const, error: "summary_disabled" };
    const unchanged = summary && "unchanged" in summary && summary.unchanged === true;
    if (unchanged && !isGraphExtractionEnabled()) return summary;
    const fireVoid = (function_id: string, payload: unknown) =>
      sdk
        .trigger({ function_id, payload, action: TriggerAction.Void() })
        .catch((err) =>
          logger.warn(function_id + " trigger failed", {
            sessionId: data.sessionId,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
    const reflect = !unchanged && isReflectEnabled();
    const consolidate = !unchanged && !data.skipConsolidation && isConsolidationEnabled();
    const needsFullSession = reflect || (consolidate && hasLLMProviderConfigured());
    const mixedArchive = session && needsFullSession
      ? (await readArchiveVisibility(kv)).hasArchivedObservations(session.id) : false;
    if (reflect && !mixedArchive) {
      fireVoid("mem::slot-reflect", { sessionId: data.sessionId });
    }
    // Structural extraction stays available without an LLM. When semantic
    // extraction is enabled, send only the unprocessed tail from the exact
    // official session so a per-turn Stop never replays the whole session.
    try {
      const completion = session ? await readGraphCompletionContext(kv, session) : undefined;
      const graphDispatch = await withKeyedLock(
        sessionLifecycleLockKey(data.sessionId),
        async () => {
          const session = await kv.get<Session>(KV.sessions, data.sessionId);
          if (!session || isOutOfAgentScope(session) || isExcludedCodexAmbientSession(session)) return null;
          const archived = await readArchiveVisibility(kv);
          if (archived({ kind: "session", id: session.id })) return null;
          const observations = await kv.list<CompressedObservation>(
            KV.observations(data.sessionId),
          );
          const compressed = orderedSessionObservations(data.sessionId, observations).filter(row =>
            !archived({ kind: "observation", id: row.id, sessionId: session.id }));
          if (compressed.length === 0) return null;
          let selected = compressed;
          let semanticBatch: ReturnType<typeof selectSemanticGraphBatch> = null;
          if (isGraphExtractionEnabled()) {
            const batchSize = Math.max(1, getGraphBatchSize());
            semanticBatch = selectSemanticGraphBatch(session, compressed, batchSize, undefined, completion);
            selected = semanticBatch?.observations ?? [];
            if (selected.length > 0) {
              await kv.update(KV.sessions, data.sessionId, [
                { type: "set", path: "semanticGraphStatus", value: "pending" },
              ]);
            }
          }
          if (selected.length === 0) return null;
          return { session, selected, semanticBatch };
        },
      );
      if (graphDispatch) {
        fireVoid("mem::graph-extract", {
          ...(isGraphExtractionEnabled() && kv.usesManagedState ? { deferIfBusy: true } : {}),
          project: graphDispatch.session.project,
          sessionId: graphDispatch.session.id,
          observations: graphDispatch.selected.map(publicObservation),
          ...(graphDispatch.semanticBatch
            ? {
                cursorMode: graphDispatch.semanticBatch.cursorMode,
                semanticHasMore: graphDispatch.semanticBatch.semanticHasMore,
                semanticBootstrapDone: graphDispatch.semanticBatch.semanticBootstrapDone,
              }
            : {}),
        });
      }
    } catch (err) {
      logger.warn("graph-extract trigger failed", {
        sessionId: data.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // Crystals + lessons consolidation. The stop lifecycle is the single
    // source of truth: event::session::stopped fires for ALL agents (the
    // client-side session-end hook no longer drives consolidation directly).
    // Gated so keyless/zero-LLM users don't fire no-op LLM calls.
    //
    // skipConsolidation suppresses the fan-out when this handler is driven
    // by eviction's stale-session recovery: evict calls session::stopped
    // once per recovered session, then runs ONE final consolidation pass.
    // Without this guard, N recovered sessions launch N concurrent forced
    // full-corpus consolidations plus N crystallizations.
    //
    // Debounce: /session/end is posted by the per-turn Stop hook, so this
    // handler fires on every agent turn. consolidate-pipeline + auto-crystallize
    // are full-corpus LLM work with no internal "nothing changed" guard, so
    // firing them every turn is a cost/latency storm for connected agents.
    // Bound the global corpus consolidation to once per cooldown window.
    if (consolidate) {
      if (await consolidationDue(kv)) {
        fireVoid("mem::consolidate-pipeline", { tier: "all", force: true });
        fireVoid("mem::auto-crystallize", { olderThanDays: 0 });
        if (!mixedArchive && hasLLMProviderConfigured()) {
          fireVoid("mem::skill-extract", { sessionId: data.sessionId });
        }
      }
    }
    return summary;
  });

  sdk.registerFunction(
    "event::session::ended",
    async (data: { sessionId: string }) => {
      const result = await completeExistingSession(kv, data?.sessionId);
      return result.success
        ? { success: true, ended: true }
        : { success: true, ended: false,
            reason: result.error === "already_completed" ? "already_completed" : "not_found" };
    },
  );

  // React to observation count changes and emit a lightweight live event for dashboards/viewer.
  sdk.registerFunction(
    "event::session::observation-count-changed",
    async (payload: {
      key: string;
      event_type: string;
      old_value?: Session;
      new_value?: Session;
    }) => {
      noteSessionChange(payload.old_value, isStateDelete(payload) ? null : payload.new_value);
      const session = payload.new_value ?? payload.old_value;
      if (isOutOfAgentScope(session) || (session && isExcludedCodexAmbientSession(session)) ||
          await hidden({ kind: "session", id: payload.key }, session?.project)) {
        return { emitted: false };
      }
      if (isStateDelete(payload)) {
        await sendViewerEvent(sdk, `session-deleted-${payload.key}-${Date.now()}`, "session.deleted", {
          sessionId: payload.key,
        });
        return { emitted: true };
      }
      if (payload.new_value) {
        await sendViewerEvent(sdk, `session-updated-${payload.key}-${Date.now()}`, "session.updated", {
          session: payload.new_value,
        });
      }
      const oldCount = payload.old_value?.observationCount ?? 0;
      const newCount = payload.new_value?.observationCount ?? 0;
      if (newCount <= oldCount) return { emitted: Boolean(payload.new_value) };

      await sendViewerEvent(sdk, `session-activity-${payload.key}-${Date.now()}`, "session.activity", {
        sessionId: payload.key,
        observationCount: newCount,
        delta: newCount - oldCount,
        updatedAt: payload.new_value?.updatedAt ?? new Date().toISOString(),
      });

      return { emitted: true };
    },
  );
  sdk.registerTrigger({
    type: "state",
    function_id: "event::session::observation-count-changed",
    config: { scope: KV.sessions },
  });

  sdk.registerFunction(
    "event::memory::changed",
    async (payload: {
      key: string;
      event_type: string;
      old_value?: Memory;
      new_value?: Memory;
    }) => {
      const deleted = isStateDelete(payload);
      noteMemoryChange(payload.old_value, deleted ? null : payload.new_value);
      const row = payload.new_value ?? payload.old_value;
      if (isOutOfAgentScope(row) || await hidden({ kind: "memory", id: payload.key }, row?.project)) {
        return { emitted: false };
      }
      const memory = payload.new_value;
      const created = !deleted && !payload.old_value;
      let type = "memory.updated";
      if (deleted) type = "memory.deleted";
      else if (created) type = "memory.created";
      await sendViewerEvent(
        sdk,
        `${type.replace(".", "-")}-${payload.key}-${Date.now()}`,
        type,
        deleted
          ? { memoryId: payload.key, isLatest: payload.old_value?.isLatest }
          : {
              memoryId: payload.key,
              type: memory?.type,
              title: memory?.title,
              isLatest: memory?.isLatest,
              updatedAt: memory?.updatedAt,
              memory,
            },
      );
      return { emitted: true };
    },
  );
  sdk.registerTrigger({
    type: "state",
    function_id: "event::memory::changed",
    config: { scope: KV.memories },
  });
}
