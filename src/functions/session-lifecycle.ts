import { requestSummaryRefresh } from "./summary-state.js";
import { getSessionSweepStaleHours } from "../config.js";
import type { Session } from "../types.js";
import { KV } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";
import { isKeyedLockHeld, withKeyedLock } from "../state/keyed-mutex.js";

export interface SessionStartInput {
  sessionId: string;
  project: string;
  cwd: string;
  title?: string;
  agentId?: string;
}

export type SessionStartResult =
  | { success: true; session: Session; reused: boolean }
  | { success: false; error: string };

export type SessionEndResult =
  | { success: true; session: Session }
  | { success: false; error: "session_not_found" | "session_invalid" | "already_completed" };

export function sessionLifecycleLockKey(sessionId: string): string {
  return `obs:${sessionId}`;
}

export function sessionActivityAt(session: Session): string {
  return session.lastActivityAt ?? session.updatedAt ?? session.startedAt;
}

export function seedSourceSessionActivity(
  session: Session,
  timestamps: Iterable<string>,
  sourceCreatedAt: string,
  observedAt = new Date().toISOString(),
): Session {
  const now = Date.parse(observedAt);
  let latest = new Date(0).toISOString();
  for (const timestamp of [session.lastActivityAt, sourceCreatedAt, session.startedAt, ...timestamps]) {
    if (typeof timestamp !== "string") continue;
    const time = Date.parse(timestamp);
    if (Number.isFinite(time) && time <= now && time > Date.parse(latest)) latest = timestamp;
  }
  return { ...session, lastActivityAt: latest };
}

export function advanceSessionActivity(
  session: Session,
  timestamp: string,
  userPrompt: boolean,
  observedAt = new Date().toISOString(),
): Session {
  const time = Date.parse(timestamp);
  const now = Date.parse(observedAt);
  const previous = Date.parse(sessionActivityAt(session));
  if (!Number.isFinite(time) || time > now || (Number.isFinite(previous) &&
      (time < previous || (time === previous && session.status === "active")))) return session;
  if (session.status !== "active") {
    if (!userPrompt || time < now - getSessionSweepStaleHours() * 60 * 60 * 1000 ||
        (session.status === "completed" && (!session.endedAt || !Number.isFinite(Date.parse(session.endedAt)) ||
          time <= Date.parse(session.endedAt)))) return session;
    const { endedAt: _endedAt, ...active } = session;
    return { ...active, status: "active", lastActivityAt: timestamp };
  }
  return { ...session, lastActivityAt: timestamp };
}

export function isCompleteSessionRecord(
  value: Session | null,
  sessionId: string,
): value is Session {
  return Boolean(
    value &&
      value.id === sessionId &&
      typeof value.project === "string" &&
      value.project.trim().length > 0 &&
      typeof value.cwd === "string" &&
      value.cwd.trim().length > 0 &&
      typeof value.startedAt === "string" &&
      value.startedAt.trim().length > 0 &&
      Number.isInteger(value.observationCount) &&
      value.observationCount >= 0 &&
      ["active", "completed", "abandoned"].includes(value.status),
  );
}

/**
 * Complete only an existing, well-formed session. iii's file KV materializes
 * state::update on a missing key, so the read and update must stay inside the
 * same in-process session lock shared with session start.
 */
export function completeExistingSession(
  kv: StateKV,
  sessionId: string,
  now = new Date().toISOString(),
  options: { refreshSummary?: boolean } = {},
): Promise<SessionEndResult> {
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    return Promise.resolve({ success: false, error: "session_not_found" });
  }
  const key = sessionLifecycleLockKey(sessionId);
  const finish = async (): Promise<SessionEndResult> => {
    const existing = await kv.get<Session>(KV.sessions, sessionId);
    if (!existing) return { success: false, error: "session_not_found" };
    if (!isCompleteSessionRecord(existing, sessionId)) {
      return { success: false, error: "session_invalid" };
    }
    if (existing.status === "completed") return { success: false, error: "already_completed" };
    if (options.refreshSummary) await requestSummaryRefresh(kv, sessionId);
    const session = await kv.update<Session>(KV.sessions, sessionId, [
      { type: "set", path: "endedAt", value: now },
      { type: "set", path: "updatedAt", value: now },
      { type: "set", path: "status", value: "completed" },
    ]);
    return { success: true, session };
  };
  return isKeyedLockHeld(key) ? finish() : withKeyedLock(key, finish);
}

/**
 * Create or resume a session without ever changing its project identity.
 * A repeated start is idempotent for accumulated observations and capture
 * policy, while a completed session can become active again.
 */
export function prepareSessionStart(
  existing: Session | null,
  input: SessionStartInput,
  now = new Date().toISOString(),
): SessionStartResult {
  if (existing) {
    if (existing.id && existing.id !== input.sessionId) {
      return { success: false, error: "Session id mismatch" };
    }
    if (!existing.project && existing.cwd && existing.cwd !== input.cwd) {
      return { success: false, error: "Incomplete session cwd mismatch" };
    }
    if (existing.project && existing.project !== input.project) {
      return {
        success: false,
        error: `Session project mismatch: ${existing.project} != ${input.project}`,
      };
    }
    const { endedAt: _endedAt, ...resumable } = existing;
    return {
      success: true,
      reused: true,
      session: {
        ...resumable,
        id: existing.id || input.sessionId,
        project: existing.project || input.project,
        cwd: existing.cwd || input.cwd,
        startedAt: existing.startedAt || now,
        observationCount: existing.observationCount ?? 0,
        status: "active",
        updatedAt: now,
        lastActivityAt: now,
      },
    };
  }

  const title = input.title?.trim();
  return {
    success: true,
    reused: false,
    session: {
      id: input.sessionId,
      project: input.project,
      cwd: input.cwd,
      startedAt: now,
      updatedAt: now,
      lastActivityAt: now,
      status: "active",
      observationCount: 0,
      ...(title ? { summary: title.slice(0, 200), firstPrompt: title.slice(0, 200) } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
    },
  };
}
