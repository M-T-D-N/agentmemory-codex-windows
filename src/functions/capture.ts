import { WorkerMutationLifecycle } from "../worker-lifecycle.js";
import { resolveStoredNativeCapture, type NativeRecoveryInventories } from "./capture-native-recovery.js";
import { sessionLifecycleLockKey } from "./session-lifecycle.js";
import { isDelegatedNativeHook, hasLegacyNativeSessionState, LEGACY_NATIVE_SESSION_HOLD, LEGACY_NATIVE_SESSION_MESSAGE } from "./legacy-native-hold.js";
import { CodexCollectionScopeError, isCodexNonTextScope } from "./codex-source-index.js";
import { codexCollectionScopeForCapture } from "./codex-text-scope.js";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import type { IIIClient } from "iii-sdk";
import type { CompressedObservation, HookPayload, Session } from "../types.js";
import { KV, generateId } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { getEnvVar, getStateBackend } from "../config.js";
import { logger } from "../logger.js";
import { makeLogicalBodyBinding, sameLogicalBodyBinding, readObservationBodyBinding, type LogicalBodyBinding } from "../capture/body-binding.js";
import { createCaptureReceiptIssuer, type DurableCaptureReceipt } from "../capture/durable-receipt.js";
import { isValidEventId } from "../capture/event-id.js";
import {
  EVENT_SHARD_CHARS,
  EVENT_SHARDS,
  captureEventScope as eventScope,
  type CompletedEvent,
} from "../capture/event-record.js";
import { restoreIndexEntries } from "./observe.js";
import { prunePromptLedgers } from "../capture/prompt-ledger.js";
import { scrubRecord } from "./privacy.js";
import { runtimeConfigPath } from "../cli/engine-launch.js";
import { captureDurableAfterMs, engineStateConfigPaths } from "../cli/engine-config.js";
import {
  drainSpool,
  reconcileSent,
  retainSent,
  spoolDir,
  spoolReadDirs,
  spoolPolicy,
  spoolHasRecords,
  spoolSummary,
  type DrainResult,
  type DrainSendOutcome,
  confirmedCaptureStore,
  confirmRetainedSpool,
  type RetainedCursor,
  type SentMark,
  type SpoolRecord,
  type SpoolSummary,
} from "../capture/spool.js";

export type InboxState = "pending" | "retrying" | "dead";

export interface InboxRecord {
  key: string;
  eventId: string;
  eventSource: "client" | "server";
  sessionId: string;
  project: string;
  hookType: string;
  observationId: string;
  status: InboxState;
  attempts: number;
  acceptedAt: string;
  updatedAt: string;
  nextAttemptAt?: string;
  deadAt?: string;
  lastError?: string;
  payload: HookPayload;
  logicalBodyBinding?: LogicalBodyBinding;
}

export type { CompletedEvent } from "../capture/event-record.js";
export { captureEventShard } from "../capture/event-record.js";

type CaptureInput = { payload: HookPayload; eventId?: string; expectedStoreId?: string };

type CompletedReceipts = {
  captureReceipt?: DurableCaptureReceipt;
  dispositionReceipt?: DurableCaptureReceipt & { disposition: "native_source_managed" };
};

export type CaptureResult =
  | CompletedReceipts & { status: "accepted"; state: "completed"; eventId: string; observationId: string; attempts: number; skipped?: true; reason?: string }
  | { status: "accepted"; state: "retrying"; eventId: string; observationId: string; attempts: number; nextAttemptAt: string; error: string }
  | CompletedReceipts & { status: "duplicate"; state: "completed" | InboxState; eventId: string; observationId?: string; deduplicated: true; skipped?: true; reason?: string }
  | { status: "rejected"; eventId: string; error: string; retryable: boolean; observationId?: string; code?: typeof LEGACY_NATIVE_SESSION_HOLD };

export interface CapturePolicy {
  maxAttempts: number;
  retryIntervalMs: number;
  dedupRetentionHours: number;
  inboxMax: number;
  deadMax: number;
  eventsMax: number;
}

export interface CaptureStatus {
  policy: CapturePolicy;
  inbox: {
    pending: number;
    retrying: number;
    dead: number;
    oldestAcceptedAt: string | null;
    nextAttemptAt: string | null;
    lastError: string | null;
  } | null;
  sinceStart: {
    accepted: number;
    completed: number;
    duplicates: number;
    retried: number;
    recovered: number;
    deadLettered: number;
    rejected: number;
    pruned: number;
  };
  lastSweepAt: string | null;
  lastPruneAt: string | null;
  lastPruneEvidence: { completedHeld: number; deadHeld: number; scanFailures: number; deleteFailures: number; changedSkipped: number } | null;
  lastBootDrain: (DrainResult & { at: string }) | null;
  spool: SpoolSummary[];
}

const MAX_BACKOFF_MS = 15 * 60_000;
const ERROR_MAX_CHARS = 500;

function positiveInt(key: string, fallback: number): number {
  const raw = getEnvVar(key);
  if (!raw || !/^\d+$/.test(raw.trim())) return fallback;
  const n = parseInt(raw.trim(), 10);
  return n > 0 ? n : fallback;
}

export function capturePolicy(): CapturePolicy {
  return {
    maxAttempts: positiveInt("AGENTMEMORY_CAPTURE_MAX_ATTEMPTS", 5),
    retryIntervalMs: positiveInt("AGENTMEMORY_CAPTURE_RETRY_INTERVAL_MS", 10_000),
    dedupRetentionHours: positiveInt("AGENTMEMORY_CAPTURE_DEDUP_HOURS", 168),
    inboxMax: positiveInt("AGENTMEMORY_CAPTURE_INBOX_MAX", 10_000),
    deadMax: positiveInt("AGENTMEMORY_CAPTURE_DEAD_MAX", 1000),
    eventsMax: positiveInt("AGENTMEMORY_CAPTURE_EVENTS_MAX", 100_000),
  };
}

export function captureKey(project: string, sessionId: string, eventId: string): string {
  const hash = createHash("sha256").update(`${project}\u0000${sessionId}\u0000${eventId}`).digest("hex");
  return `cap_${hash.slice(0, 40)}`;
}

const MIN_ID_TIME = Date.UTC(2020, 0, 1);
const MAX_ID_TIME = Date.UTC(2100, 0, 1);

export function observationIdFor(key: string, timestamp: string | undefined, acceptedAt: number): string {
  const at = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
  const stamp = Number.isFinite(at) && at >= MIN_ID_TIME && at < MAX_ID_TIME ? at : acceptedAt;
  return `obs_${stamp.toString(36)}_${key.slice(4, 16)}`;
}

function backoffMs(attempts: number, policy: CapturePolicy): number {
  return Math.min(policy.retryIntervalMs * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, ERROR_MAX_CHARS);
}

function serverSpoolTargets(restPort: number): string[] {
  const url = `http://localhost:${restPort}`;
  const dirs = new Set<string>([spoolDir()]);
  try {
    const { AGENTMEMORY_DATA_DIR: _workerDataDir, AGENTMEMORY_CAPTURE_SPOOL_DIR: _spoolDir, ...hookEnv } = process.env;
    for (const dir of spoolReadDirs(hookEnv)) dirs.add(dir);
  } catch {}
  return [...dirs].map((dir) => `${url}|${dir}`);
}

function splitTarget(target: string): { url: string; dir: string } {
  const at = target.indexOf("|");
  return { url: target.slice(0, at), dir: target.slice(at + 1) };
}

type SpoolTarget = { url: string; dir: string };
export const SPOOL_STORE_BINDING_SCOPE = "mem:capture:private-store-binding";
export const SPOOL_STORE_BINDING_KEY = "identity-v1";

export function physicalSpoolKey({ url, dir }: SpoolTarget): string | null {
  try {
    const s = statSync(realpathSync.native(dir), { bigint: true });
    if (!s.isDirectory() || s.ino === 0n) return null;
    return JSON.stringify([url, String(s.dev), String(s.ino)]);
  } catch {
    return null;
  }
}

/** Verify that the physical qualification key is in the actual startup drain set. */
export function hasServerSpoolTarget(restPort: number, key: string): boolean {
  return serverSpoolTargets(restPort).some((raw) => physicalSpoolKey(splitTarget(raw)) === key);
}
export function serverDurableAfterMs(): number {
  let backend: "file" | "redis" = "file";
  try {
    backend = getStateBackend();
  } catch {}
  const configTexts: string[] = [];
  const dataDir = getEnvVar("AGENTMEMORY_DATA_DIR");
  if (dataDir) {
    for (const path of engineStateConfigPaths(dataDir, runtimeConfigPath(dataDir))) {
      try {
        configTexts.push(readFileSync(path, "utf-8"));
      } catch {}
    }
  }
  return captureDurableAfterMs(backend, configTexts);
}

let activeController: CaptureController | null = null;

export function getCaptureController(): CaptureController | null {
  return activeController;
}

export type ManagedCaptureClose =
  | Readonly<{ kind: "capture_callbacks_drained" }>
  | Readonly<{ kind: "hold"; reason: "not_managed" | "invalid_deadline" | "observe_fanout_unqualified" }>
  | Readonly<{ kind: "unknown"; reason: "deadline" | "capture_effect_unconfirmed" }>;

const MANAGED_CAPTURE_REFUSED = "MANAGED_CAPTURE_NOT_ADMITTED";
const MANAGED_CAPTURE_UNKNOWN = "MANAGED_CAPTURE_EFFECT_UNCONFIRMED";


export interface CaptureController {
  sweep(): Promise<{ processed: number; recovered: number; deadLettered: number }>;
  prune(): Promise<number>;
  drainLocalSpool(): Promise<DrainResult[]>;
  status(): Promise<CaptureStatus>;
  durability(): SentMark | null;
  start(): void;
  stop(): Promise<void>;
  stopForManagedClose(deadline: number): Promise<ManagedCaptureClose>;
}

export function registerCaptureFunctions(
  sdk: IIIClient,
  kv: StateKV,
  options: { lifecycle?: WorkerMutationLifecycle; verifiedSpoolKeys?: ReadonlySet<string>; verifiedSpoolStoreId?: string; restPort?: number; durableAfterMs?: number; managedClose?: true; captureLocal?: (payload: HookPayload, binding: LogicalBodyBinding) => Promise<unknown> } = {},
): CaptureController {
  const { confirm: confirmReceipt, matchesStore } = createCaptureReceiptIssuer(sdk, kv,
    options.verifiedSpoolStoreId === undefined && options.verifiedSpoolKeys === undefined ? undefined : {
      scope: SPOOL_STORE_BINDING_SCOPE, key: SPOOL_STORE_BINDING_KEY, storeId: options.verifiedSpoolStoreId ?? "",
    });
  const lifecycle = options.lifecycle ?? new WorkerMutationLifecycle();
  const policy = capturePolicy();
  const mark: SentMark = {
    bootId: randomBytes(12).toString("hex"),
    durableAfterMs: options.durableAfterMs ?? (options.managedClose === true ? 0 : serverDurableAfterMs()),
  };
  const counters: CaptureStatus["sinceStart"] = {
    accepted: 0,
    completed: 0,
    duplicates: 0,
    retried: 0,
    recovered: 0,
    deadLettered: 0,
    rejected: 0,
    pruned: 0,
  };
  let lastSweepAt: string | null = null;
  let lastPruneAt: string | null = null;
  let lastPruneEvidence: CaptureStatus["lastPruneEvidence"] = null;
  let lastBootDrain: CaptureStatus["lastBootDrain"] = null;
  let sweeping: Promise<{ processed: number; recovered: number; deadLettered: number }> | null = null;
  let inboxSize: number | null = null;
  const timers: Array<ReturnType<typeof setInterval>> = [];

  // Only a future private app owner may opt into the lane. No environment,
  // SDK input, stock entrypoint or fallback turns it on.
  const managed = options.managedClose === true;
  let sealed = false;
  let deadline: number | undefined;
  let closeResult: Promise<ManagedCaptureClose> | null = null;
  let unknown: Extract<ManagedCaptureClose, { kind: "unknown" }>["reason"] | undefined;
  let issuedObserve = false;
  const active = new Set<Promise<CaptureResult>>();

  function stopTimers() {
    for (const t of timers.splice(0)) clearInterval(t);
  }
  function latch(reason: NonNullable<typeof unknown>) {
    unknown ??= reason;
    sealed = true;
    stopTimers();
  }
  function beforeEffect() {
    if (!managed) return;
    if (deadline !== undefined && !(performance.now() < deadline)) latch("deadline");
    if (unknown) throw new Error(MANAGED_CAPTURE_UNKNOWN);
  }
  function rejectManaged(eventId: unknown, error: string): CaptureResult {
    return { status: "rejected", eventId: isValidEventId(eventId) ? eventId : "", error, retryable: false };
  }
  function captureIngress(input: CaptureInput): Promise<CaptureResult> {
    if (!managed) return lifecycle.run(() => capture(input));
    if (sealed) return Promise.resolve(rejectManaged(input?.eventId, unknown ? MANAGED_CAPTURE_UNKNOWN : MANAGED_CAPTURE_REFUSED));
    const p = input?.payload;
    if (!p || ![p.sessionId, p.project, p.hookType, p.timestamp].every(v => typeof v === "string" && v.length > 0)) {
      return Promise.resolve(rejectManaged(input?.eventId, MANAGED_CAPTURE_REFUSED));
    }
    // Enrol synchronously before the callback or key-lock waiter can run.
    const work = Promise.resolve().then(async () => {
      beforeEffect();
      return capture(input);
    }).catch(() => {
      latch("capture_effect_unconfirmed");
      return rejectManaged(input.eventId, MANAGED_CAPTURE_UNKNOWN);
    }).finally(() => active.delete(work));
    active.add(work);
    return work;
  }

  function stopForManagedClose(until: number): Promise<ManagedCaptureClose> {
    if (!managed) return Promise.resolve({ kind: "hold", reason: "not_managed" });
    if (closeResult) return closeResult;
    sealed = true;
    stopTimers();
    const remaining = until - performance.now();
    if (!Number.isFinite(remaining) || remaining > 60_000) {
      latch("capture_effect_unconfirmed");
      return closeResult = Promise.resolve({ kind: "hold", reason: "invalid_deadline" });
    }
    deadline = until;
    const accepted = [...active];
    closeResult = (async (): Promise<ManagedCaptureClose> => {
      if (!(performance.now() < until)) latch("deadline");
      if (unknown) return { kind: "unknown", reason: unknown };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const cutoff = new Promise<false>(resolve => {
          timer = setTimeout(() => resolve(false), Math.max(0, Math.ceil(until - performance.now())));
        });
        const drained = await Promise.race([Promise.all(accepted).then(() => true), cutoff]);
        if (!drained || !(performance.now() < until)) latch("deadline");
        if (unknown) return { kind: "unknown", reason: unknown };
        // observe.ts can issue detached void work. A returned ID is not a fence.
        if (issuedObserve) return { kind: "hold", reason: "observe_fanout_unqualified" };
        return { kind: "capture_callbacks_drained" };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    })();
    return closeResult;
  }


  // Unqualified filesystem and replay lanes remain explicitly disabled in this mode.
  const spoolTargets = !managed && options.restPort ? serverSpoolTargets(options.restPort) : [];

  async function currentInboxSize(): Promise<number> {
    if (inboxSize === null) inboxSize = (await kv.list<InboxRecord>(KV.captureInbox)).length;
    return inboxSize;
  }

  async function complete(rec: InboxRecord, observationId: string, recovery?: CompletedEvent["nativeSourceRecovery"], disposition?: CompletedEvent["disposition"], nativeOwner?: string): Promise<void> {
    const done: CompletedEvent = {
      key: rec.key,
      eventId: rec.eventId,
      sessionId: rec.sessionId,
      project: rec.project,
      observationId,
      acceptedAt: rec.acceptedAt,
      completedAt: new Date().toISOString(),
      attempts: rec.attempts,
      ...(rec.logicalBodyBinding ? { logicalBodyBinding: rec.logicalBodyBinding } : {}),
      ...(recovery ? { nativeSourceRecovery: recovery } : {}),
      ...(disposition ? { disposition, ...(nativeOwner ? { nativeDispositionOwner: nativeOwner } : {}) } : {}),
    };
    if (rec.eventSource === "client" || recovery) {
      beforeEffect();
      await kv.set(eventScope(rec.key), rec.key, done);
    }
    beforeEffect();
    await kv.delete(KV.captureInbox, rec.key);
    beforeEffect();
    if (inboxSize !== null) inboxSize = Math.max(0, inboxSize - 1);
    counters.completed++;
  }

  async function storedObservation(done: CompletedEvent): Promise<CompressedObservation | null | undefined> {
    if (!done.observationId) return undefined;
    try {
      return (await kv.get<CompressedObservation>(KV.observations(done.sessionId), done.observationId)) ?? null;
    } catch {
      if (managed) throw new Error(MANAGED_CAPTURE_UNKNOWN);
      return undefined;
    }
  }

  async function attempt(rec: InboxRecord): Promise<CaptureResult> {
    rec = { ...rec, attempts: rec.attempts + 1 };
    type ObserveResult = { observationId?: string; deduplicated?: boolean; success?: boolean; error?: string; code?: string; retryable?: boolean; captureBindingMatched?: boolean; skipped?: boolean; nativeSourceManaged?: boolean; nativeOwner?: string; captureExcluded?: boolean; reason?: string };
    let result = null as ObserveResult | null;
    let failure: string | null = null;
    const capacityHold = (response: ObserveResult | null) => response?.success === false &&
      response.code === "SESSION_CAP_PRESERVATION_HOLD" && response.retryable === true;
    beforeEffect();
    if (managed) issuedObserve = true;
    try {
      const observationPayload = {
        ...rec.payload,
        ...(rec.eventSource === "client" ? { eventId: rec.eventId, captureKey: rec.key } : {}),
        observationId: rec.observationId,
      };
      if (rec.logicalBodyBinding) {
        if (managed || !options.captureLocal) throw new Error("Local capture binding unavailable");
        result = (await options.captureLocal(observationPayload, rec.logicalBodyBinding)) as ObserveResult | null;
        const delegated = result?.success === true && result.skipped === true && result.nativeSourceManaged === true;
        if (!capacityHold(result) && (result?.success === false || result?.captureBindingMatched !== true || (!delegated && result.observationId !== rec.observationId))) {
          throw new Error("Capture binding effect could not be verified");
        }
      } else {
        result = (await sdk.trigger({ function_id: "mem::observe", payload: observationPayload })) as ObserveResult | null;
      }
    } catch (err) {
      failure = managed ? MANAGED_CAPTURE_UNKNOWN : errorText(err);
    }
    beforeEffect();
    if (managed && (failure || result?.success === false || result?.observationId !== rec.observationId)) {
      latch("capture_effect_unconfirmed");
      return rejectManaged(rec.eventId, MANAGED_CAPTURE_UNKNOWN);
    }
    const now = new Date();
    if (!failure && result && (result.success === true && result.skipped === true && isCodexNonTextScope(result.reason) ||
        result.success === false && result.code === "codex_collection_scope_unverified" && result.retryable === true)) {
      return { status: "accepted", state: "retrying", eventId: rec.eventId, observationId: rec.observationId,
        attempts: rec.attempts, nextAttemptAt: new Date(now.getTime() + backoffMs(rec.attempts, policy)).toISOString(),
        error: "Codex collection scope is held; existing queued event preserved" };
    }
    if (!failure && result && typeof result.observationId === "string") {
      if (rec.attempts > 1) counters.recovered++;
      await complete(rec, result.observationId);
      return { status: "accepted", state: "completed", eventId: rec.eventId, observationId: result.observationId, attempts: rec.attempts };
    }
    if (!failure && result?.deduplicated) {
      await complete(rec, "");
      counters.duplicates++;
      return { status: "duplicate", state: "completed", eventId: rec.eventId, deduplicated: true };
    }
    if (!managed && !failure && result?.success === true && result.skipped === true &&
        (!rec.logicalBodyBinding || (result.nativeSourceManaged && result.captureBindingMatched))) {
      await complete(rec, "", undefined, result.nativeSourceManaged ? "native_source_managed" : undefined, result.nativeOwner);
      return { status: "accepted", state: "completed", eventId: rec.eventId, observationId: "", attempts: rec.attempts,
        skipped: true, reason: result.nativeSourceManaged ? "native_source_managed" : result.captureExcluded ? "capture_excluded" : result.reason ?? "observation_skipped" };
    }
    const permanent = !failure;
    const message = failure ?? (result && typeof result.error === "string" ? result.error : "mem::observe returned no observation");
    if (!capacityHold(result) && (permanent || rec.attempts >= policy.maxAttempts)) {
      const dead: InboxRecord = { ...rec, status: "dead", updatedAt: now.toISOString(), deadAt: now.toISOString(), lastError: message };
      delete dead.nextAttemptAt;
      await kv.set(KV.captureInbox, rec.key, dead);
      counters.deadLettered++;
      logger.warn("capture moved to dead letters", { eventId: rec.eventId, attempts: rec.attempts, error: message });
      return { status: "rejected", eventId: rec.eventId, error: message, retryable: false, observationId: rec.observationId };
    }
    const nextAttemptAt = new Date(now.getTime() + backoffMs(rec.attempts, policy)).toISOString();
    const retrying: InboxRecord = { ...rec, status: "retrying", updatedAt: now.toISOString(), nextAttemptAt, lastError: message };
    await kv.set(KV.captureInbox, rec.key, retrying);
    counters.retried++;
    logger.warn("capture processing failed, will retry", { eventId: rec.eventId, attempts: rec.attempts, nextAttemptAt, error: message });
    return { status: "accepted", state: "retrying", eventId: rec.eventId, observationId: rec.observationId, attempts: rec.attempts, nextAttemptAt, error: message };
  }

  async function capture(input: CaptureInput): Promise<CaptureResult> {
    const payload = input.payload;
    const clientEventId = isValidEventId(input.eventId) ? input.eventId : undefined;
    const eventId = clientEventId ?? generateId("evs");
    const key = captureKey(payload.project, payload.sessionId, eventId);
    const { eventId: _ignoredEventId, observationId: _ignoredObservationId, captureKey: _ignoredCaptureKey, ...cleanPayload } = payload;
    const normalized = { ...cleanPayload, data: scrubRecord(cleanPayload.data) };
    const binding = clientEventId && !managed && options.captureLocal ? makeLogicalBodyBinding(normalized, clientEventId) : undefined;
    return withKeyedLock(`capture:${key}`, async () => {
      if (input.expectedStoreId !== undefined && !(await matchesStore(input.expectedStoreId))) {
        return { status: "rejected", eventId, error: "Capture store identity is unconfirmed", retryable: true };
      }
      let collectionScope;
      try {
        collectionScope = await codexCollectionScopeForCapture(kv, { ...payload,
          codex: !!payload.data && typeof payload.data === "object" && Object.hasOwn(payload.data, "codex_turn_id"),
          requireInputCwd: !!payload.data && typeof payload.data === "object" && Object.hasOwn(payload.data, "codex_turn_id") });
      } catch (error) {
        if (!(error instanceof CodexCollectionScopeError)) throw error;
        return { status: "rejected", eventId, error: "Codex collection scope is unverified", retryable: true };
      }
      if (collectionScope) return { status: "accepted", state: "completed", eventId, observationId: "", attempts: 0,
        skipped: true, reason: collectionScope };
      const session = await kv.get<Session>(KV.sessions, payload.sessionId);
      if (hasLegacyNativeSessionState(session) && (managed || !isDelegatedNativeHook(session, payload))) {
        return { status: "rejected", eventId, code: LEGACY_NATIVE_SESSION_HOLD, error: LEGACY_NATIVE_SESSION_MESSAGE, retryable: false };
      }
      let storedObservationId: string | undefined;
      if (clientEventId) {
        const done = await kv.get<CompletedEvent>(eventScope(key), key);
        if (done?.state === "deleted") {
          counters.duplicates++;
          return { status: "duplicate", state: "completed", eventId, observationId: done.observationId, deduplicated: true };
        }
        if (done) {
          if (done.logicalBodyBinding && !sameLogicalBodyBinding(done.logicalBodyBinding, binding)) {
            return { status: "rejected", eventId, error: "Capture body identity mismatch", retryable: true };
          }
          if (done.disposition === "native_source_managed" && done.observationId === "" &&
              done.key === key && done.project === payload.project && done.sessionId === payload.sessionId && done.eventId === eventId) {
            counters.duplicates++;
            return confirmReceipt({ status: "duplicate", state: "completed", eventId, observationId: "", deduplicated: true,
              skipped: true, reason: "native_source_managed" }, payload, binding);
          }
          const stored = await storedObservation(done);
          if (stored === undefined && done.observationId) {
            counters.rejected++;
            return {
              status: "rejected", eventId, observationId: done.observationId, retryable: true,
              error: "Completed capture observation could not be verified",
            };
          }
          if (done.logicalBodyBinding && (!stored || stored.id !== done.observationId || stored.captureKey !== key ||
              !sameLogicalBodyBinding(readObservationBodyBinding(stored), done.logicalBodyBinding))) {
            return { status: "rejected", eventId, error: "Stored capture binding unverified", retryable: true };
          }
          if (stored !== null) {
            if (stored && !managed) await restoreIndexEntries(stored).catch(() => {});
            counters.duplicates++;
            return confirmReceipt({ status: "duplicate", state: "completed", eventId, observationId: done.observationId, deduplicated: true }, payload, binding);
          }
          if (managed) throw new Error(MANAGED_CAPTURE_UNKNOWN);
          storedObservationId = done.observationId;
          logger.warn("capture event was marked stored but its observation is missing, storing it again", {
            eventId,
            observationId: done.observationId,
          });
        }
      }
      const queued = await kv.get<InboxRecord>(KV.captureInbox, key);
      if (queued) {
        if (queued.logicalBodyBinding && !sameLogicalBodyBinding(queued.logicalBodyBinding, binding)) {
          return { status: "rejected", eventId, error: "Queued capture body identity mismatch", retryable: true };
        }
        if (managed) throw new Error(MANAGED_CAPTURE_UNKNOWN);
        counters.duplicates++;
        return { status: "duplicate", state: queued.status, eventId, observationId: queued.observationId, deduplicated: true };
      }
      if ((await currentInboxSize()) >= policy.inboxMax) {
        counters.rejected++;
        return { status: "rejected", eventId, error: `capture inbox is full (${policy.inboxMax} unprocessed events)`, retryable: true };
      }
      const acceptedAt = Date.now();
      const rec: InboxRecord = {
        key,
        eventId,
        eventSource: clientEventId ? "client" : "server",
        sessionId: payload.sessionId,
        project: payload.project,
        hookType: payload.hookType,
        observationId: storedObservationId ?? observationIdFor(key, payload.timestamp, acceptedAt),
        status: "pending",
        attempts: 0,
        acceptedAt: new Date(acceptedAt).toISOString(),
        updatedAt: new Date(acceptedAt).toISOString(),
        payload: normalized,
        ...(binding ? { logicalBodyBinding: binding } : {}),
      };
      beforeEffect();
      await kv.set(KV.captureInbox, key, rec);
      beforeEffect();
      if (inboxSize !== null) inboxSize++;
      counters.accepted++;
      return confirmReceipt(await attempt(rec), payload, binding);
    });
  }

  async function retryOne(key: string, force: boolean, inventories?: NativeRecoveryInventories): Promise<"recovered" | "dead" | "waiting" | "gone"> {
    return withKeyedLock(`capture:${key}`, async () => {
      const rec = await kv.get<InboxRecord>(KV.captureInbox, key);
      if (!rec) return "gone";
      const queuedSession = await kv.get<Session>(KV.sessions, rec.sessionId);
      try {
        // Classification uses the canonical owner's scope. The existing recovery
        // proof separately binds an old failed job's different project/cwd.
        const outside = await codexCollectionScopeForCapture(kv, { ...rec.payload,
          project: queuedSession?.project ?? rec.project, cwd: queuedSession?.cwd ?? rec.payload.cwd, checkLegacy: true,
          codex: !!rec.payload.data && typeof rec.payload.data === "object" && Object.hasOwn(rec.payload.data, "codex_turn_id") });
        if (outside) return "waiting";
      } catch (error) {
        if (!(error instanceof CodexCollectionScopeError)) throw error;
        return "waiting";
      }
      if (force && inventories && !rec.logicalBodyBinding && rec.eventSource === "server" && rec.status === "dead") {
        const recovered = await withKeyedLock(sessionLifecycleLockKey(rec.sessionId), async () => {
          let proof;
          try { proof = await resolveStoredNativeCapture(kv, rec, inventories); }
          catch {
            logger.warn("native capture recovery source could not be verified", { eventId: rec.eventId });
            return "unverified" as const;
          }
          if (!proof) return false;
          await complete(rec, proof.observationId, { sourceProject: proof.sourceProject, sourceKey: proof.sourceKey,
            turnId: proof.turnId, previousError: rec.lastError, previousDeadAt: rec.deadAt, previousAttempts: rec.attempts });
          counters.recovered++;
          return true;
        });
        if (recovered === "unverified") return "dead";
        if (recovered === true) return "recovered";
      }
      // Park without dispatching, touching attempts, or deleting the existing inbox row.
      const session = await kv.get<Session>(KV.sessions, rec.sessionId);
      if (hasLegacyNativeSessionState(session) && (managed || !isDelegatedNativeHook(session, rec.payload))) return "waiting";
      if (rec.status === "dead" && !force) return "waiting";
      if (!force && rec.status === "retrying" && rec.nextAttemptAt && Date.parse(rec.nextAttemptAt) > Date.now()) return "waiting";
      if (rec.eventSource === "client" && (await kv.get<CompletedEvent>(eventScope(key), key))?.state === "deleted") {
        await kv.delete(KV.captureInbox, key);
        if (inboxSize !== null) inboxSize = Math.max(0, inboxSize - 1);
        counters.duplicates++;
        return "gone";
      }
      if (force) rec.attempts = 0;
      const outcome = await attempt({ ...rec });
      if (outcome.status === "accepted" && outcome.state === "completed") return "recovered";
      if (outcome.status === "rejected") return "dead";
      return "waiting";
    });
  }

  async function runSweep(): Promise<{ processed: number; recovered: number; deadLettered: number }> {
    const records = await kv.list<InboxRecord>(KV.captureInbox);
    inboxSize = records.length;
    let processed = 0;
    let recovered = 0;
    let deadLettered = 0;
    const now = Date.now();
    const due = records
      .filter((r) => r && r.status !== "dead")
      .filter((r) => r.status === "pending" || !r.nextAttemptAt || Date.parse(r.nextAttemptAt) <= now)
      .sort((a, b) => a.acceptedAt.localeCompare(b.acceptedAt));
    for (const rec of due) {
      const outcome = await retryOne(rec.key, false).catch(() => "waiting" as const);
      if (outcome === "gone") continue;
      processed++;
      if (outcome === "recovered") recovered++;
      if (outcome === "dead") deadLettered++;
    }
    lastSweepAt = new Date().toISOString();
    return { processed, recovered, deadLettered };
  }

  function sweep() {
    if (managed) return Promise.reject(new Error(MANAGED_CAPTURE_REFUSED));
    return lifecycle.run(() => {
      if (!sweeping) {
        sweeping = runSweep().finally(() => {
          sweeping = null;
        });
      }
      return sweeping;
    });
  }

  async function prune(): Promise<number> {
    if (managed) throw new Error(MANAGED_CAPTURE_REFUSED);
    const cutoff = Date.now() - policy.dedupRetentionHours * 3600_000;
    const perShard = Math.max(1, Math.ceil(policy.eventsMax / EVENT_SHARDS));
    let removed = 0;
    const evidence = { completedHeld: 0, deadHeld: 0, scanFailures: 0, deleteFailures: 0, changedSkipped: 0 };
    const listForPrune = async <T>(scope: string): Promise<T[]> => {
      try {
        const data = await kv.list<T>(scope);
        if (Array.isArray(data)) return data;
      } catch {}
      evidence.scanFailures++;
      return [];
    };
    const pruneUnbound = (scope: string, row: CompletedEvent | InboxRecord, kind: "completedHeld" | "deadHeld") =>
      withKeyedLock(`capture:${row.key}`, async () => {
        if (Object.hasOwn(row, "logicalBodyBinding")) { evidence[kind]++; return; }
        try {
          const current = await kv.get<CompletedEvent | InboxRecord>(scope, row.key);
          if (current && Object.hasOwn(current, "logicalBodyBinding")) { evidence[kind]++; return; }
          if (!current || JSON.stringify(current) !== JSON.stringify(row)) { evidence.changedSkipped++; return; }
          await kv.delete(scope, row.key);
          removed++;
        } catch { evidence.deleteFailures++; }
      });
    for (let i = 0; i < EVENT_SHARDS; i++) {
      const scope = KV.captureEvents(i.toString(16).padStart(EVENT_SHARD_CHARS, "0"));
      const events = await listForPrune<CompletedEvent>(scope);
      if (events.length === 0) continue;
      const sorted = events.filter(Boolean).sort((a, b) => b.completedAt.localeCompare(a.completedAt));
      for (let j = 0; j < sorted.length; j++) {
        const ev = sorted[j]!;
        if (j >= perShard || Date.parse(ev.deletedAt ?? ev.completedAt) < cutoff) {
          await pruneUnbound(scope, ev, "completedHeld");
        }
      }
    }
    const inbox = await listForPrune<InboxRecord>(KV.captureInbox);
    const dead = inbox.filter((r) => r && r.status === "dead").sort((a, b) => (b.deadAt ?? "").localeCompare(a.deadAt ?? ""));
    for (let j = 0; j < dead.length; j++) {
      const rec = dead[j]!;
      if (j >= policy.deadMax || Date.parse(rec.deadAt ?? rec.updatedAt) < cutoff) {
        await pruneUnbound(KV.captureInbox, rec, "deadHeld");
      }
    }
    removed += await prunePromptLedgers(kv, cutoff, policy.eventsMax);
    inboxSize = null;
    counters.pruned += removed;
    lastPruneAt = new Date().toISOString();
    lastPruneEvidence = evidence;
    return removed;
  }

  // Prototype opt-in only. The caller must supply independently verified
  // bindings for this private State store. Path identity alone is not proof.
  const verifiedSpoolKeys = options.verifiedSpoolKeys === undefined
    ? undefined : new Set(options.verifiedSpoolKeys);
  const verifiedSpoolStoreId = options.verifiedSpoolStoreId;
  async function isVerifiedSpoolStore(): Promise<boolean> {
    if (verifiedSpoolStoreId === undefined || !/^[0-9a-f]{64}$/.test(verifiedSpoolStoreId)) return false;
    try {
      const rec = await kv.get<{ schema: number; storeId: string }>(SPOOL_STORE_BINDING_SCOPE, SPOOL_STORE_BINDING_KEY);
      return rec?.schema === 1 && rec.storeId === verifiedSpoolStoreId;
    } catch {
      return false;
    }
  }
  const guardedSpool = verifiedSpoolKeys !== undefined || verifiedSpoolStoreId !== undefined;
  function isPermittedPhysicalTarget(target: SpoolTarget, seen: Set<string>): boolean {
    if (!guardedSpool) return true;
    const key = physicalSpoolKey(target);
    if (key === null || !verifiedSpoolKeys?.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  }

  function spoolSender(url: string, dir: string, periodic?: "regular" | "proof") {
    return async (record: SpoolRecord): Promise<DrainSendOutcome> => {
      if (periodic && lifecycle.closing) return "stop-before-send";
      let verifiedQueueKey: string | null = null;
      if (guardedSpool) {
        if (!(await isVerifiedSpoolStore())) return "state-binding-changed";
        if (periodic && lifecycle.closing) return "stop-before-send";
        verifiedQueueKey = physicalSpoolKey({ url, dir });
        if (verifiedQueueKey === null || !verifiedSpoolKeys?.has(verifiedQueueKey)) return "state-binding-changed";
      }
      const body = record.body as Record<string, unknown>;
      const payload = spoolPayload(body);
      if (!payload) return "rejected";
      const outcome = await captureIngress({ payload, eventId: record.eventId, ...(record.storeId ? { expectedStoreId: record.storeId } : {}) });
      if (guardedSpool && (
        !(await isVerifiedSpoolStore()) || physicalSpoolKey({ url, dir }) !== verifiedQueueKey
      )) return "state-binding-changed";
      if (outcome.status === "rejected" && record.storeId) return "defer-record";
      if (outcome.status === "rejected") return outcome.retryable || outcome.code === LEGACY_NATIVE_SESSION_HOLD ? "retry" : "rejected";
      const accepted = outcome.status === "duplicate" ? "duplicate" : "delivered";
      const storeId = confirmedCaptureStore({ ...record, storeId: record.storeId ?? verifiedSpoolStoreId }, outcome);
      if (storeId && (verifiedSpoolStoreId === undefined || verifiedSpoolStoreId === storeId)) return { confirmed: accepted, storeId };
      if (periodic === "proof" || record.storeId) return "defer-record";
      if (outcome.eventId !== record.eventId || !retainSent(url, record.eventId, body, mark, { dir })) return "retry";
      return { retained: accepted };
    };
  }

  const retainedCursors = new Map<string, RetainedCursor>();
  const regularRetries = new Map<string, { failures: number; after: number }>();
  async function settleSpools(): Promise<void> {
    const queuePolicy = spoolPolicy();
    if (!queuePolicy.enabled || lifecycle.closing) return;
    const seen = new Set<string>();
    for (const raw of spoolTargets) {
      const target = splitTarget(raw);
      if (guardedSpool && !(await isVerifiedSpoolStore())) continue;
      if (!isPermittedPhysicalTarget(target, seen)) continue;
      const { url, dir } = target;
      if (lifecycle.closing) return;
      if (kv.usesManagedState) {
        const check = await confirmRetainedSpool(url, spoolSender(url, dir, "proof"), {
          dir, guardPhysicalPath: guardedSpool, cursor: retainedCursors.get(raw),
        });
        if (check.cursor) retainedCursors.set(raw, check.cursor);
      }
      if (lifecycle.closing) return;
      reconcileSent(url, mark.bootId, { dir, policy: queuePolicy });
      const retry = regularRetries.get(raw);
      if (retry && Date.now() < retry.after) continue;
      if (!spoolHasRecords(url, dir)) {
        regularRetries.delete(raw);
        continue;
      }
      const drain = await drainSpool(url, spoolSender(url, dir, "regular"), {
        dir, policy: queuePolicy, guardPhysicalPath: guardedSpool, maxRecords: 100, deadlineMs: 600,
      });
      if (drain.skipped === "locked") continue;
      if (drain.held || (drain.remaining && !drain.delivered && !drain.duplicates && !drain.rejected && !drain.expired)) {
        const failures = (retry?.failures ?? 0) + 1;
        regularRetries.set(raw, { failures, after: Date.now() + backoffMs(failures, policy) });
      } else {
        regularRetries.delete(raw);
      }
    }
  }

  async function drainLocalSpool(): Promise<DrainResult[]> {
    if (managed) throw new Error(MANAGED_CAPTURE_REFUSED);
    const results: DrainResult[] = [];
    const seen = new Set<string>();
    for (const raw of spoolTargets) {
      const target = splitTarget(raw);
      if (guardedSpool && !(await isVerifiedSpoolStore())) continue;
      if (!isPermittedPhysicalTarget(target, seen)) continue;
      const { url, dir } = target;
      reconcileSent(url, mark.bootId, { dir });
      results.push(await drainSpool(url, spoolSender(url, dir), { dir, policy: spoolPolicy(), guardPhysicalPath: guardedSpool }));
    }
    const total = results.reduce<DrainResult>(
      (acc, r) => ({
        claimed: acc.claimed + r.claimed,
        delivered: acc.delivered + r.delivered,
        duplicates: acc.duplicates + r.duplicates,
        rejected: acc.rejected + r.rejected,
        expired: acc.expired + r.expired,
        corrupt: acc.corrupt + r.corrupt,
        unreadable: acc.unreadable + r.unreadable,
        remaining: acc.remaining + r.remaining,
        ...(r.error || acc.error ? { error: r.error ?? acc.error } : {}),
      }),
      { claimed: 0, delivered: 0, duplicates: 0, rejected: 0, expired: 0, corrupt: 0, unreadable: 0, remaining: 0 },
    );
    lastBootDrain = { ...total, at: new Date().toISOString() };
    return results;
  }

  async function status(): Promise<CaptureStatus> {
    let inbox: CaptureStatus["inbox"] = null;
    try {
      const records = (await kv.list<InboxRecord>(KV.captureInbox)).filter(Boolean);
      inboxSize = records.length;
      const live = records.filter((r) => r.status !== "dead");
      const next = live
        .map((r) => r.nextAttemptAt)
        .filter((v): v is string => typeof v === "string")
        .sort()[0];
      const lastFailed = records
        .filter((r) => r.lastError)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      inbox = {
        pending: records.filter((r) => r.status === "pending").length,
        retrying: records.filter((r) => r.status === "retrying").length,
        dead: records.filter((r) => r.status === "dead").length,
        oldestAcceptedAt: live.map((r) => r.acceptedAt).sort()[0] ?? null,
        nextAttemptAt: next ?? null,
        lastError: lastFailed?.lastError ?? null,
      };
    } catch {}
    const seen = new Set<string>();
    const spool: SpoolSummary[] = [];
    for (const target of spoolTargets) {
      const { url, dir } = splitTarget(target);
      const summary = spoolSummary(url, { dir });
      if (seen.has(summary.path)) continue;
      seen.add(summary.path);
      spool.push(summary);
    }
    return { policy, inbox, sinceStart: { ...counters }, lastSweepAt, lastPruneAt, lastPruneEvidence, lastBootDrain, spool };
  }

  sdk.registerFunction("mem::capture", (input: CaptureInput | { expectedStoreId: string; capture: CaptureInput }) =>
    "capture" in input
      ? captureIngress({ ...input.capture, expectedStoreId: input.expectedStoreId ?? "" })
      : captureIngress(input));

  sdk.registerFunction("mem::capture-retry", async (input: { eventId?: string; key?: string; all?: boolean } = {}) => {
    if (managed) return { status: "rejected", error: MANAGED_CAPTURE_REFUSED, retryable: false };
    return lifecycle.run(async () => {
      const records = (await kv.list<InboxRecord>(KV.captureInbox)).filter(Boolean);
      const targets = records.filter((r) => {
        if (input.key) return r.key === input.key;
        if (input.eventId) return r.eventId === input.eventId;
        return input.all === true;
      });
      const outcomes = { recovered: 0, dead: 0, waiting: 0 };
      const inventories: NativeRecoveryInventories = new Map();
      for (const rec of targets) {
        const outcome = await retryOne(rec.key, true, inventories);
        if (outcome === "recovered") outcomes.recovered++;
        else if (outcome === "dead") outcomes.dead++;
        else if (outcome === "waiting") outcomes.waiting++;
      }
      return { matched: targets.length, ...outcomes };
    });
  });

  sdk.registerFunction("mem::capture-list", async (input: { status?: InboxState; limit?: number } = {}) => {
    const limit = Math.min(Math.max(1, Number(input.limit) || 50), 500);
    const records = (await kv.list<InboxRecord>(KV.captureInbox))
      .filter((r) => r && (!input.status || r.status === input.status))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return {
      total: records.length,
      items: records.slice(0, limit).map(({ payload, logicalBodyBinding: _binding, ...rest }) => ({
        ...rest,
        preview: previewPayload(payload),
      })),
    };
  });

  sdk.registerFunction("mem::capture-drain", async () => {
    if (managed) return { status: "rejected", error: MANAGED_CAPTURE_REFUSED, retryable: false };
    const results = await lifecycle.run(drainLocalSpool);
    return { results };
  });

  const controller: CaptureController = {
    sweep,
    prune: () => lifecycle.run(prune),
    drainLocalSpool: () => lifecycle.run(drainLocalSpool),
    status,
    durability: () => managed ? null : ({ ...mark }),
    start() {
      if (managed || timers.length || lifecycle.closing) return;
      let running = false;
      const sweepTimer = lifecycle.interval(async () => {
        if (running) return;
        running = true;
        try {
          await sweep();
          await settleSpools();
        } finally { running = false; }
      }, policy.retryIntervalMs);
      const pruneTimer = lifecycle.interval(prune, 60 * 60 * 1000);
      sweepTimer.unref();
      pruneTimer.unref();
      timers.push(sweepTimer, pruneTimer);
    },
    stop() {
      stopTimers();
      if (managed) sealed = true;
      return lifecycle.stop();
    },
    stopForManagedClose,
  };
  activeController = controller;
  return controller;
}

function spoolPayload(body: Record<string, unknown>): HookPayload | null {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);
  const hookType = str(body["hookType"]);
  const sessionId = str(body["sessionId"]);
  const project = str(body["project"]);
  const cwd = str(body["cwd"]);
  const timestamp = str(body["timestamp"]);
  if (!hookType || !sessionId || !project || !cwd || !timestamp) return null;
  return { hookType: hookType as HookPayload["hookType"], sessionId, project, cwd, timestamp, data: body["data"] };
}

function previewPayload(payload: HookPayload | undefined): string {
  if (!payload) return "";
  const d = payload.data && typeof payload.data === "object" ? (payload.data as Record<string, unknown>) : {};
  const label = typeof d["tool_name"] === "string" ? d["tool_name"] : payload.hookType;
  let text = "";
  try {
    text = JSON.stringify(d["tool_input"] ?? d["prompt"] ?? payload.data ?? "");
  } catch {}
  return `${label}: ${text}`.slice(0, 160);
}
