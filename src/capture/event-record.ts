import type { LogicalBodyBinding } from "./body-binding.js";
import { KV } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";

export const EVENT_SHARD_CHARS = 2;
export const EVENT_SHARDS = 16 ** EVENT_SHARD_CHARS;

export interface CompletedEvent {
  key: string;
  eventId: string;
  sessionId: string;
  project: string;
  observationId: string;
  acceptedAt: string;
  completedAt: string;
  attempts: number;
  disposition?: "native_source_managed";
  nativeDispositionOwner?: string;
  nativeSourceRecovery?: {
    sourceProject: string; sourceKey: string; turnId: string;
    previousError?: string; previousDeadAt?: string; previousAttempts: number;
  };
  state?: "deleted";
  deletedAt?: string;
  logicalBodyBinding?: LogicalBodyBinding;
}

export function captureEventShard(key: string): string {
  return key.slice(4, 4 + EVENT_SHARD_CHARS);
}

export function captureEventScope(key: string): string {
  return KV.captureEvents(captureEventShard(key));
}

export function isCaptureKey(value: unknown): value is string {
  return typeof value === "string" && /^cap_[0-9a-f]{40}$/.test(value);
}

// A replace import deletes missing captures but keeps the receipt for a capture
// that is present at the same address in both inventories.
export async function retainedCaptureKeys(
  kv: StateKV,
  previous: ReadonlyArray<{ sessionId: string; obsId: string; captureKey?: string }>,
  incoming: Record<string, ReadonlyArray<{ id: string; captureKey?: string }>>,
  previousSessions: ReadonlyArray<{ id: string; project: string }>,
  incomingSessions: ReadonlyArray<{ id: string; project: string }>,
): Promise<Set<string>> {
  const retained = new Set<string>();
  const byId = new Map<string, { sessionId: string; captureKey?: string }>();
  const byKey = new Map<string, string>();
  const oldProjects = new Map(previousSessions.map(row => [row.id, row.project]));
  const newProjects = new Map(incomingSessions.map(row => [row.id, row.project]));
  for (const [sessionId, rows] of Object.entries(incoming)) {
    for (const row of rows) {
      byId.set(row.id, { sessionId, captureKey: row.captureKey });
      if (!isCaptureKey(row.captureKey)) continue;
      if (byKey.has(row.captureKey)) throw Error("Duplicate imported capture key");
      byKey.set(row.captureKey, row.id);
      const receipt = await kv.get<CompletedEvent>(captureEventScope(row.captureKey), row.captureKey);
      if (receipt && (receipt.state === "deleted" || receipt.key !== row.captureKey ||
          receipt.sessionId !== sessionId || receipt.observationId !== row.id ||
          receipt.project !== newProjects.get(sessionId) || receipt.logicalBodyBinding)) {
        throw Error("Replace import would reassign or overwrite a protected capture");
      }
    }
  }
  for (const { sessionId, obsId, captureKey } of previous) {
    if (!isCaptureKey(captureKey)) continue;
    const next = byId.get(obsId);
    const nextId = byKey.get(captureKey);
    if (!next && !nextId) continue;
    if (next?.sessionId !== sessionId || next.captureKey !== captureKey ||
        nextId !== obsId || oldProjects.get(sessionId) !== newProjects.get(sessionId)) {
      throw Error("Replace import would reassign a capture key or observation");
    }
    retained.add(captureKey);
  }
  return retained;
}

export async function markCaptureEventDeleted(
  kv: StateKV,
  observation: { id: string; sessionId?: string; captureKey?: unknown } | null | undefined,
): Promise<void> {
  const key = observation?.captureKey;
  if (!observation || !isCaptureKey(key)) return;
  const scope = captureEventScope(key);
  const existing = await kv.get<CompletedEvent>(scope, key);
  if (existing?.state === "deleted") return;
  const now = new Date().toISOString();
  const marker: CompletedEvent = {
    key,
    eventId: existing?.eventId ?? "",
    sessionId: existing?.sessionId ?? observation.sessionId ?? "",
    project: existing?.project ?? "",
    observationId: existing?.observationId || observation.id,
    acceptedAt: existing?.acceptedAt ?? now,
    completedAt: existing?.completedAt ?? now,
    attempts: existing?.attempts ?? 0,
    state: "deleted",
    deletedAt: now,
  };
  await kv.set(scope, key, marker);
}
