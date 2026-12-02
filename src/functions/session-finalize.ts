import { completeExistingSession, isCompleteSessionRecord, sessionActivityAt, sessionLifecycleLockKey } from "./session-lifecycle.js";
import { TriggerAction, type IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import type { Session } from "../types.js";
import { logger } from "../logger.js";
import { getFinalizeIdleMs } from "../config.js";

export const FINALIZE_DUE_KEY = "finalize:due";
export const FINALIZE_TICK_MS = 30_000;
const FINALIZE_BATCH = 50;

type FinalizeDue = Record<string, number>;

export interface SessionFinalizeResult {
  success: boolean;
  due: number;
  finalized: number;
  rescheduled: number;
  dropped: number;
  failed: number;
  error?: string;
}

async function readDue(kv: StateKV): Promise<FinalizeDue> {
  const record = await kv.get<FinalizeDue>(KV.config, FINALIZE_DUE_KEY);
  const due: FinalizeDue = Object.create(null);
  if (record == null) return due;
  if (typeof record !== "object" || Array.isArray(record)) throw new Error("Invalid session finalize schedule");
  for (const [sessionId, at] of Object.entries(record)) {
    if (typeof at !== "number" || !Number.isFinite(at)) throw new Error("Invalid session finalize time");
    due[sessionId] = at;
  }
  return due;
}

export function scheduleSessionFinalize(
  kv: StateKV,
  sessionId: string,
  dueAt: number = Date.now() + getFinalizeIdleMs(),
): Promise<number> {
  return withKeyedLock(FINALIZE_DUE_KEY, async () => {
    const due = await readDue(kv);
    due[sessionId] = dueAt;
    await kv.set(KV.config, FINALIZE_DUE_KEY, due);
    return dueAt;
  });
}

export function clearSessionFinalize(kv: StateKV, sessionId: string): Promise<void> {
  return withKeyedLock(FINALIZE_DUE_KEY, async () => {
    const due = await readDue(kv);
    if (!(sessionId in due)) return;
    delete due[sessionId];
    await kv.set(KV.config, FINALIZE_DUE_KEY, due);
  });
}

export function deferSessionFinalize(kv: StateKV, sessionId: string) {
  return withKeyedLock(sessionLifecycleLockKey(sessionId), async () => {
    const session = await kv.get<Session>(KV.sessions, sessionId);
    if (!isCompleteSessionRecord(session, sessionId)) {
      return { success: true, skipped: true, ended: false, reason: session ? "session_missing_or_incomplete" : "not_found" };
    }
    if (session.status === "completed") return { success: true, ended: false, reason: "already_completed" };
    const now = new Date().toISOString();
    const updates: Array<{ type: "set" | "remove"; path: string; value?: unknown }> = [
      { type: "set", path: "updatedAt", value: now },
      { type: "set", path: "lastActivityAt", value: now },
    ];
    if (session.status === "abandoned") {
      updates.push({ type: "set", path: "status", value: "active" }, { type: "remove", path: "endedAt" });
    }
    await kv.update(KV.sessions, sessionId, updates);
    const dueAt = await scheduleSessionFinalize(kv, sessionId);
    return { success: true, ended: false, reason: "deferred", finalizeAt: new Date(dueAt).toISOString() };
  });
}

export function finishHookSession(kv: StateKV, sessionId: string) {
  return withKeyedLock(sessionLifecycleLockKey(sessionId), async () => {
    const completed = await completeExistingSession(kv, sessionId, undefined, { refreshSummary: true });
    if (completed.success || completed.error === "already_completed") await clearCompletedSchedule(kv, sessionId);
    return completed;
  });
}

async function clearCompletedSchedule(kv: StateKV, sessionId: string): Promise<void> {
  // The session transition is committed. Deliver its stop event even if the
  // scheduler must remove this entry on its next pass.
  try {
    await clearSessionFinalize(kv, sessionId);
  } catch (err) {
    logger.warn("Completed session finalize entry retained for retry", {
      sessionId, error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function registerSessionFinalizeFunction(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction(
    "mem::session-finalize",
    async (data?: { now?: number }): Promise<SessionFinalizeResult> => {
      const now = typeof data?.now === "number" ? data.now : Date.now();
      const idleMs = getFinalizeIdleMs();
      const due = await readDue(kv);
      const dueCount = Object.keys(due).length;
      const ready = Object.entries(due)
        .filter(([, at]) => idleMs > 0 && at <= now)
        .sort((a, b) => a[1] - b[1])
        .slice(0, FINALIZE_BATCH);

      let finalized = 0;
      let rescheduled = 0;
      let dropped = 0;
      let failed = 0;
      for (const [sessionId, expectedAt] of ready) {
        try {
          const outcome = await withKeyedLock(sessionLifecycleLockKey(sessionId), async () => {
            if ((await readDue(kv))[sessionId] !== expectedAt) return "superseded";
            const session = await kv.get<Session>(KV.sessions, sessionId);
            if (session && session.status === "active" && !isCompleteSessionRecord(session, sessionId)) {
              throw new Error("Incomplete session row; finalize schedule retained");
            }
            if (!session || session.status !== "active") {
              await clearSessionFinalize(kv, sessionId);
              return "drop";
            }
            const activity = Date.parse(sessionActivityAt(session));
            if (!Number.isFinite(activity)) throw new Error("Invalid session activity; finalize schedule retained");
            const idleUntil = activity + idleMs;
            if (idleUntil > now) {
              await scheduleSessionFinalize(kv, sessionId, idleUntil);
              return "rescheduled";
            }
            const result = await completeExistingSession(kv, sessionId, new Date(now).toISOString(), { refreshSummary: true });
            if (!result.success) throw new Error("Session changed during finalization");
            await clearCompletedSchedule(kv, sessionId);
            return "ended";
          });
          if (outcome === "superseded") continue;
          if (outcome === "rescheduled") { rescheduled++; continue; }
          if (outcome === "drop") { dropped++; continue; }
          finalized++;
          void sdk
            .trigger({
              function_id: "event::session::stopped",
              payload: { sessionId },
              action: TriggerAction.Void(),
            })
            .catch((err) => {
              logger.warn("event::session::stopped trigger failed", {
                sessionId,
                error: err instanceof Error ? err.message : String(err),
              });
            });
        } catch (err) {
          failed++;
          logger.warn("Session finalize failed", {
            sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (finalized > 0 || failed > 0) {
        logger.info("Idle sessions finalized", {
          due: dueCount,
          finalized,
          rescheduled,
          dropped,
          failed,
        });
      }
      await sdk.trigger({ function_id: "mem::summary-recover", payload: { now } });
      return {
        success: failed === 0,
        due: dueCount,
        finalized,
        rescheduled,
        dropped,
        failed,
        ...(failed > 0 ? { error: `${failed} session finalize(s) failed` } : {}),
      };
    },
  );
}
