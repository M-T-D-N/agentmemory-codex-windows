import { VectorIndex, base64ToFloat32, float32ToBase64, type VectorEntry } from "./vector-index.js";
import type { StateKV } from "./kv.js";
import { KV } from "./schema.js";
import { logger } from "../logger.js";
import { safeAudit } from "../functions/audit.js";
import { getIndexSaveIntervalMs, getVectorBucketSize } from "../config.js";
import { createHash } from "node:crypto";

const FAILURE_LOG_THROTTLE_MS = 60_000;
const INDEX_PERSISTENCE_FUNCTION_ID = "mem::index-persistence";
const LEGACY_VECTOR_KEY = "vectors";
const LEGACY_VECTOR_MANIFEST_KEY = "vectors:manifest";
const VECTOR_META_KEY = "vectors:meta";
const VECTOR_BUCKET_SCOPE_PREFIX = `${KV.bm25Index}:vec:`;
const WRITE_CONCURRENCY = 32;
const LOAD_CONCURRENCY = 8;
const FIRST_CHECKPOINT_DELAY_MS = 5_000;
const PENDING_CLEAR_KEY = "~clear";
const PENDING_LOG_SAVE_THRESHOLD = 500;
const EARLY_SAVE_MIN_GAP_MS = 5_000;
const BACKFILL_MARKER_KEY = "vectors:backfill";
const MEMORY_ID_PREFIX = "mem_";
const LEGACY_SHARD_SCOPE_PREFIXES = [`${KV.bm25Index}:bm25:`, `${KV.bm25Index}:vectors:`];
const LEGACY_SHARD_KEY = "data";
const LEGACY_SHARD_SUFFIX = /^((?:[0-9a-z]+-[0-9a-f]{32})|(?:idx_[0-9a-z]+_[0-9a-f]{12})):\d{5}$/;
const ORPHAN_SWEEP_KEY = "legacy:sweep";
const LEGACY_BM25_MANIFEST_KEY = "data:manifest";

function auditIndexPersistEnabled(): boolean {
  const raw = process.env.AGENTMEMORY_AUDIT_INDEX_PERSIST;
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

type IndexShardManifest = {
  v: 1;
  generation?: string;
  shards: Array<{ scope: string; key: string; chars: number }>;
  obsoleteShards?: Array<{ scope: string; key: string; chars: number }>;
  chars: number;
};

type VectorMeta = {
  v: 3;
  bucketCount: number;
  savedAt: string;
  count: number;
  backfillSince?: string | null;
};

type PersistedVector = {
  id: string;
  s: string;
  e: string;
};

type PendingVectorRow = {
  q: number;
  id?: string;
  s?: string;
  k?: "memory" | "observation";
  e?: string;
  t?: 1;
  c?: 1;
};

type BackfillMarker = {
  v: 1 | 2;
  since: string | null;
};

export interface PendingReplayResult {
  entries: number;
  added: number;
  removed: number;
  cleared: boolean;
  skipped: number;
}

export type ManagedIndexCheckpoint =
  | Readonly<{ kind: "no_local_index_work" | "index_kv_acks_complete" }>
  | Readonly<{ kind: "hold" | "unknown"; reason:
      "not_managed" | "invalid_deadline" | "not_quiesced" | "recovery_paused" | "prior_uncertainty" |
      "checkpoint_failed" | "interference" | "deadline" }>;


export type VectorPersistenceOptions = {
  managedClose?: true;
  saveIntervalMs?: number;
  bucketSize?: number;
  now?: () => number;
  requireRecoveryPlan?: boolean;
};

export interface IndexLegStatus {
  lastSavedAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  dirtySince: string | null;
}

export interface VectorCountShortfall {
  expected: number;
  loaded: number;
}

export interface IndexPersistenceStatus {
  saveIntervalMs: number;
  firstCheckpointPending?: boolean;
  nextSaveAt?: string | null;
  saving: boolean;
  buckets: number;
  pendingChanges: number;
  vector: IndexLegStatus | null;
  vectorCountShortfall: VectorCountShortfall | null;
  pendingLog?: number;
  pendingLogAcknowledged?: number;
  pendingLogError?: string | null;
}

export type VectorLoadState = "buckets" | "migrated" | "none" | "unavailable";

export interface VectorLoadResult {
  vector: VectorIndex | null;
  state: VectorLoadState;
  savedAt: string | null;
  expectedCount?: number;
  backfillSince?: string | null;
}

export function vectorBucketScope(bucket: number): string {
  return `${VECTOR_BUCKET_SCOPE_PREFIX}${String(bucket).padStart(4, "0")}`;
}

function statePath(scope: string, key: string): string {
  return `${scope}/${key}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function vectorFingerprint(entry: VectorEntry): string {
  return createHash("sha256").update(entry.sessionId).update("\0")
    .update(Buffer.from(entry.embedding.buffer, entry.embedding.byteOffset, entry.embedding.byteLength)).digest("hex");
}

function earliestBackfillSince(...cutoffs: Array<string | null | undefined>): string | null | undefined {
  let earliest: string | undefined;
  for (const cutoff of cutoffs) {
    if (cutoff === null) return null;
    if (cutoff !== undefined && (earliest === undefined || Date.parse(cutoff) < Date.parse(earliest))) earliest = cutoff;
  }
  return earliest;
}

function generationTime(generation: string | undefined): string | null {
  const stamp = generation?.split("_")[1];
  if (!stamp) return null;
  const ms = parseInt(stamp, 36);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

function isValidShardDescriptor(
  shard: unknown,
): shard is IndexShardManifest["shards"][number] {
  if (!shard || typeof shard !== "object") return false;
  const candidate = shard as { scope?: unknown; key?: unknown; chars?: unknown };
  return (
    typeof candidate.scope === "string" &&
    candidate.scope.length > 0 &&
    typeof candidate.key === "string" &&
    candidate.key.length > 0 &&
    Number.isInteger(candidate.chars) &&
    (candidate.chars as number) >= 0
  );
}

function legacyShardGeneration(scope: string): string | null | undefined {
  const prefix = LEGACY_SHARD_SCOPE_PREFIXES.find((candidate) => scope.startsWith(candidate));
  if (!prefix) return undefined;
  return LEGACY_SHARD_SUFFIX.exec(scope.slice(prefix.length))?.[1] ?? null;
}

function isPersistedVector(row: unknown): row is PersistedVector {
  if (!row || typeof row !== "object") return false;
  const candidate = row as Partial<PersistedVector>;
  return typeof candidate.id === "string" && typeof candidate.s === "string" && typeof candidate.e === "string";
}

async function inBatches<T>(items: T[], size: number, run: (item: T) => Promise<void>): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (let offset = 0; offset < items.length; offset += size) {
    const results = await Promise.allSettled(items.slice(offset, offset + size).map(run));
    for (const result of results) {
      if (result.status === "rejected") failures.push(result.reason);
    }
  }
  return failures;
}

function isPendingVectorRow(row: unknown): row is PendingVectorRow {
  if (!row || typeof row !== "object") return false;
  const candidate = row as PendingVectorRow;
  if (typeof candidate.q !== "number" || !Number.isFinite(candidate.q)) return false;
  if (candidate.c === 1) return true;
  if (typeof candidate.id !== "string" || candidate.id.length === 0) return false;
  return candidate.t === 1 || typeof candidate.e === "string";
}

function emptyLegStatus(): IndexLegStatus {
  return { lastSavedAt: null, lastError: null, lastErrorAt: null, dirtySince: null };
}

export class VectorPersistence {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastFailureLogAt = 0;
  private running: Promise<void> | null = null;
  private queued: Promise<void> | null = null;
  private stopped = false;
  private lastSaveAt: number;
  private dirtyEpoch = 0;
  private markedDuringRunAt: number | null = null;
  private metaWritten = false;
  private firstSaveAttempted = false;
  private nextSaveAt: number | null = null;
  private leg: IndexLegStatus = emptyLegStatus();
  private readonly saveIntervalMs: number;
  private readonly bucketSize: number;
  private readonly now: () => number;
  private bucketOfId: Map<string, number> = new Map();
  private bucketCounts: Map<number, number> = new Map();
  private highestBucket = 0;
  private hasOpenBucket = false;
  private vectorCountShortfall: VectorCountShortfall | null = null;
  private seq = 0;
  private pendingLog: Map<string, number> = new Map();
  private acknowledgedLog = new Map<string, number>();
  private logChains: Map<string, Promise<void>> = new Map();
  private logSuppressed = false;
  private pendingLogUnknown = false;
  private pendingLogError: string | null = null;
  private readonly managedCloseEnabled: boolean;
  private earlySaveTimer: ReturnType<typeof setTimeout> | null = null;
  private managedCloseSealed = false;
  private managedCloseInterference = false;
  private managedPriorUncertainty = false;
  private managedCloseResult: Promise<ManagedIndexCheckpoint> | null = null;
  private backfillPending = 0;
  private backfillCompletions = 0;
  private bootPersistenceWork = 0;
  private backfillQueue: Promise<void> = Promise.resolve();
  private recoveryError: string | null = null;
  private backfillRevision = 0;
  private recoveryReady: boolean;
  private backfillSince: string | null | undefined;
  private checkpointBackfillSince: string | null | undefined;
  private completingBackfill = false;
  private persistedFingerprints = new Map<string, string>();

  constructor(
    private kv: StateKV,
    private vector: VectorIndex | null,
    options: VectorPersistenceOptions = {},
  ) {
    this.managedCloseEnabled = options.managedClose === true;
    this.recoveryReady = !options.requireRecoveryPlan || !vector;
    this.vector?.setChangeListener((id, entry) => this.logChange(id, entry));
    this.now = options.now ?? Date.now;
    const interval = options.saveIntervalMs;
    this.saveIntervalMs =
      typeof interval === "number" && Number.isFinite(interval) && interval > 0
        ? interval
        : getIndexSaveIntervalMs();
    const bucketSize = options.bucketSize;
    this.bucketSize =
      typeof bucketSize === "number" && Number.isInteger(bucketSize) && bucketSize > 0
        ? bucketSize
        : getVectorBucketSize();
    this.lastSaveAt = this.now();
  }

  scheduleSave(): void {
    if (this.stopped || this.isRecoveryPaused() || !this.vector?.pendingChanges) return;
    const now = this.now();
    this.dirtyEpoch++;
    if (this.running && this.markedDuringRunAt === null) this.markedDuringRunAt = now;
    if (this.leg.dirtySince === null) this.leg.dirtySince = new Date(now).toISOString();
    this.queueSave();
  }

  private detectMutations(deadline?: number): boolean {
    if (!this.vector) return true;
    for (const [id, entry] of this.vector.entries()) {
      if (deadline !== undefined && performance.now() >= deadline) return false;
      if (!this.vector.hasPendingChange(id) && this.persistedFingerprints.get(id) !== vectorFingerprint(entry)) {
        this.vector.markChanged(id);
      }
    }
    return deadline === undefined || performance.now() < deadline;
  }

  private detectCheckpointMutations(deadline: number): boolean {
    // Fingerprints are scanned synchronously. Mark local dirty entries for the
    // checkpoint without starting another journal RPC after the writer was sealed.
    this.logSuppressed = true;
    try { return this.detectMutations(deadline); }
    finally { this.logSuppressed = false; }
  }

  save(options: { requireSuccess?: boolean; detectMutations?: boolean } = {}): Promise<void> {
    if (this.managedCloseSealed) {
      this.managedCloseInterference = true;
      return Promise.reject(new Error("Managed index checkpoint is sealed"));
    }
    this.clearTimer();
    if (options.detectMutations !== false && !this.running) this.detectMutations();
    const checked = (run: Promise<void>) => options.requireSuccess
      ? run.then(() => { if (this.leg.lastError) throw new Error(this.leg.lastError); })
      : run;
    if (this.queued) return checked(this.queued);
    if (this.running) {
      const queued = this.running.then(() => {
        this.queued = null;
        if (this.managedCloseSealed) return;
        if (options.detectMutations !== false) this.detectMutations();
        return this.startRun();
      });
      this.queued = queued;
      return checked(queued);
    }
    return checked(this.startRun());
  }

  /**
   * Isolated local index close primitive. The future owner must first prove
   * other app producers and SDK callbacks are drained; this method cannot.
   * Completion means only that the expected app-level KV calls acknowledged;
   * it does not attest State persistence, process exit, or a global app stop. No caller reaches this in stock startup/shutdown.
   */
  checkpointForManagedClose(deadline: number): Promise<ManagedIndexCheckpoint> {
    if (!this.managedCloseEnabled) return Promise.resolve({ kind: "hold", reason: "not_managed" });
    if (this.managedCloseResult) return this.managedCloseResult;
    this.managedCloseSealed = true;
    this.stop();
    this.managedCloseResult = Promise.resolve().then(() => this.runManagedCloseCheckpoint(deadline));
    return this.managedCloseResult;
  }

  private async runManagedCloseCheckpoint(deadline: number): Promise<ManagedIndexCheckpoint> {
    const remaining = deadline - performance.now();
    if (!Number.isFinite(remaining) || remaining > 60_000) return { kind: "hold", reason: "invalid_deadline" };
    if (remaining <= 0) return { kind: "unknown", reason: "deadline" };
    if (this.running || this.queued || this.logChains.size || this.backfillPending || this.backfillCompletions || this.bootPersistenceWork) {
      return { kind: "unknown", reason: "not_quiesced" };
    }
    if (this.managedCloseInterference) return { kind: "unknown", reason: "interference" };
    if (this.isRecoveryPaused()) return { kind: "hold", reason: "recovery_paused" };
    if (this.managedPriorUncertainty || this.pendingLogUnknown || this.pendingLogError) {
      return { kind: "unknown", reason: "prior_uncertainty" };
    }
    // Retained Float32Array views can change without firing the index listener.
    if (!this.detectCheckpointMutations(deadline)) return { kind: "unknown", reason: "deadline" };
    if (!this.vector || (!this.vector.pendingChanges && !this.needsRecoveryCheckpoint() && !this.pendingLog.size)) {
      return { kind: "no_local_index_work" };
    }
    if (!this.vector.pendingChanges && !this.needsRecoveryCheckpoint()) {
      // No store write can prove the pending-only state is covered.
      return { kind: "unknown", reason: "prior_uncertainty" };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const expired = new Promise<false>(resolve => {
        timer = setTimeout(() => resolve(false), Math.max(0, Math.ceil(deadline - performance.now())));
      });
      if (!(performance.now() < deadline)) return { kind: "unknown", reason: "deadline" };
      // Check again at every outgoing index KV mutation. Already-issued RPCs
      // cannot be canceled or undone by the deadline.
      const finished = await Promise.race([this.runSave(deadline).then(() => true), expired]);
      if (!finished || !(performance.now() < deadline)) return { kind: "unknown", reason: "deadline" };
      if (!this.detectCheckpointMutations(deadline)) return { kind: "unknown", reason: "deadline" };
      if (this.managedCloseInterference || this.vector.pendingChanges) return { kind: "unknown", reason: "interference" };
      if (this.managedPriorUncertainty || this.leg.lastError || this.pendingLogError ||
          this.pendingLogUnknown || this.logChains.size || this.backfillPending || this.backfillCompletions || this.bootPersistenceWork || this.vector.pendingChanges ||
          this.pendingLog.size || this.needsRecoveryCheckpoint()) {
        return { kind: "unknown", reason: "checkpoint_failed" };
      }
      return { kind: "index_kv_acks_complete" };
    } catch {
      return { kind: "unknown", reason: "checkpoint_failed" };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }


  status(): IndexPersistenceStatus {
    return {
      saveIntervalMs: this.saveIntervalMs,
      firstCheckpointPending: Boolean(this.vector && !this.metaWritten && (this.vector.pendingChanges > 0 || this.running)),
      nextSaveAt: this.nextSaveAt === null ? null : new Date(this.nextSaveAt).toISOString(),
      saving: this.running !== null,
      buckets: this.bucketCountInUse(),
      pendingChanges: this.vector?.pendingChanges ?? 0,
      vector: this.vector ? { ...this.leg } : null,
      vectorCountShortfall: this.vectorCountShortfall,
      pendingLog: this.vector ? this.pendingLog.size : 0,
      pendingLogAcknowledged: this.vector ? this.acknowledgedLog.size : 0,
      pendingLogError: this.pendingLogError,
    };
  }

  async replayPendingLog(expectedDimensions = 0): Promise<PendingReplayResult> {
    if (this.managedCloseSealed) {
      this.managedCloseInterference = true;
      throw new Error("Managed index checkpoint is sealed");
    }
    this.bootPersistenceWork++;
    try { return await this.replayPendingLogWork(expectedDimensions); }
    finally { this.bootPersistenceWork--; }
  }

  private async replayPendingLogWork(expectedDimensions: number): Promise<PendingReplayResult> {
    const result: PendingReplayResult = { entries: 0, added: 0, removed: 0, cleared: false, skipped: 0 };
    const vector = this.vector;
    if (!vector || this.recoveryError) return result;
    let rows: unknown[];
    try {
      rows = await this.kv.list<unknown>(KV.vectorPendingLog);
    } catch (err) {
      if (this.managedCloseEnabled) this.managedPriorUncertainty = true;
      this.pendingLogUnknown = true;
      this.pendingLogError = errorMessage(err);
      logger.warn("index persistence: could not read the pending vector log", { message: this.pendingLogError });
      return result;
    }
    const valid = (Array.isArray(rows) ? rows : []).filter(isPendingVectorRow).sort((a, b) => a.q - b.q);
    if (this.managedCloseEnabled && (!Array.isArray(rows) || valid.length !== rows.length)) this.managedPriorUncertainty = true;
    this.logSuppressed = true;
    try {
      for (const row of valid) {
        result.entries++;
        const key = row.c === 1 ? PENDING_CLEAR_KEY : row.id!;
        if ((this.pendingLog.get(key) ?? -Infinity) < row.q) this.pendingLog.set(key, row.q);
        if (this.pendingLog.get(key) === row.q) this.acknowledgedLog.set(key, row.q);
        if (row.q > this.seq) this.seq = row.q;
        if (row.c === 1) {
          vector.clear();
          result.cleared = true;
          continue;
        }
        const id = row.id!;
        if (row.t === 1) {
          if (vector.has(id)) {
            vector.remove(id);
            result.removed++;
          }
          continue;
        }
        let embedding: Float32Array;
        try {
          embedding = base64ToFloat32(row.e!);
        } catch {
          result.skipped++;
          continue;
        }
        if (embedding.length === 0 || (expectedDimensions > 0 && embedding.length !== expectedDimensions)) {
          result.skipped++;
          continue;
        }
        vector.add(id, typeof row.s === "string" ? row.s : "", embedding);
        result.added++;
      }
    } finally {
      this.logSuppressed = false;
    }
    if (result.skipped > 0) {
      if (this.managedCloseEnabled) this.managedPriorUncertainty = true;
      try { await this.markBackfillSince(null); } catch (err) { this.pauseRecovery(err); }
    }
    if (result.added + result.removed > 0 || result.cleared) this.scheduleSave();
    return result;
  }

  async readBackfillMarker(): Promise<string | null | undefined> {
    if (!this.vector) return undefined;
    const marker = await this.kv.get<BackfillMarker>(KV.bm25Index, BACKFILL_MARKER_KEY);
    if (marker == null) return undefined;
    if (marker.v === 2 && marker.since === null) return null;
    if ((marker.v === 1 || marker.v === 2) && typeof marker.since === "string" && Number.isFinite(Date.parse(marker.since))) return marker.since;
    throw new Error("Invalid persisted vector backfill marker");
  }

  markBackfillSince(since: string | null): Promise<void> {
    this.backfillRevision++;
    return this.queueBackfillChange(async () => {
      if (!this.vector || (since !== null && !Number.isFinite(Date.parse(since)))) return;
      const current = await this.readBackfillMarker();
      const next = earliestBackfillSince(current, this.backfillSince, since)!;
      if (current !== next) await this.kv.set<BackfillMarker>(KV.bm25Index, BACKFILL_MARKER_KEY, { v: 2, since: next });
      this.backfillSince = next;
    });
  }

  private queueBackfillChange(change: () => Promise<void>): Promise<void> {
    if (!this.managedCloseEnabled) {
      const run = this.backfillQueue.then(change);
      this.backfillQueue = run.catch(() => {});
      return run;
    }
    if (this.managedCloseSealed) {
      this.managedCloseInterference = true;
      return Promise.reject(new Error("Managed index checkpoint is sealed"));
    }
    this.backfillPending++;
    const run = this.backfillQueue.then(change).finally(() => { this.backfillPending--; });
    this.backfillQueue = run.catch(() => { if (this.managedCloseEnabled) this.managedPriorUncertainty = true; });
    return run;
  }

  isRecoveryPaused(): boolean {
    return this.recoveryError !== null || !this.recoveryReady;
  }

  recoveryPauseReason(): string | null {
    if (this.recoveryError) return this.recoveryError;
    return this.recoveryReady ? null : "Vector recovery did not start for this run.";
  }

  private pauseRecovery(error: unknown): void {
    this.recoveryReady = false;
    this.recoveryError = `Vector recovery paused until restart: ${errorMessage(error)}`;
    this.leg.lastError = this.recoveryError;
    this.leg.lastErrorAt = new Date(this.now()).toISOString();
    this.clearTimer();
    logger.warn(this.recoveryError);
  }

  async prepareBackfill(loaded: VectorLoadResult | null, forceFull = false): Promise<string | null | undefined> {
    if (!this.vector || this.recoveryError) return undefined;
    if (!loaded || loaded.state === "unavailable") {
      this.pauseRecovery(new Error("Persisted vector checkpoint is unavailable"));
      return undefined;
    }
    const shortfall = loaded.expectedCount !== undefined && (loaded.vector?.size ?? 0) < loaded.expectedCount;
    const since = forceFull || loaded.state === "none" || shortfall || !Number.isFinite(Date.parse(loaded.savedAt ?? "")) ? null : loaded.savedAt;
    try {
      const fallback = loaded.backfillSince;
      if (fallback !== undefined && fallback !== null && (typeof fallback !== "string" || !Number.isFinite(Date.parse(fallback)))) {
        throw new Error("Invalid persisted vector recovery cutoff");
      }
      await this.markBackfillSince(earliestBackfillSince(since, fallback)!);
      const marker = await this.readBackfillMarker();
      this.recoveryReady = true;
      this.scheduleSave();
      return marker;
    } catch (err) {
      this.pauseRecovery(err);
      return undefined;
    }
  }

  async beginBackfill(): Promise<boolean> {
    if (this.isRecoveryPaused()) return false;
    try {
      await this.markBackfillSince(null);
      return true;
    } catch (err) {
      this.pauseRecovery(err);
      return false;
    }
  }

  private checkpointRecoveryCutoff(): string | null | undefined {
    return this.completingBackfill ? null : this.backfillSince;
  }

  private needsRecoveryCheckpoint(): boolean {
    const cutoff = this.checkpointRecoveryCutoff();
    return cutoff !== undefined && cutoff !== this.checkpointBackfillSince;
  }

  async completeBackfill(isCovered: () => boolean = () => true): Promise<boolean> {
    if (this.managedCloseSealed) { this.managedCloseInterference = true; return false; }
    this.backfillCompletions++;
    try { return await this.completeBackfillWork(isCovered); }
    finally { this.backfillCompletions--; }
  }

  private async completeBackfillWork(isCovered: () => boolean): Promise<boolean> {
    if (this.isRecoveryPaused()) return false;
    const revision = this.backfillRevision;
    const since = this.backfillSince;
    this.completingBackfill = since !== undefined;
    await this.save();
    if (this.leg.lastError || this.vector?.pendingChanges || !isCovered()) return false;
    let cleared = false;
    try {
      await this.queueBackfillChange(async () => {
        if (this.recoveryError || this.backfillRevision !== revision || !isCovered()) return;
        await this.kv.delete(KV.bm25Index, BACKFILL_MARKER_KEY);
        cleared = true;
      });
      if (!cleared) return false;
      if (this.backfillRevision !== revision || !isCovered()) {
        if (since !== undefined) await this.markBackfillSince(since);
        return false;
      }
      // The checkpoint retains the cutoff through the delete/crash window. A later
      // ordinary checkpoint can remove it once this recovery has completed.
      this.backfillSince = undefined;
      this.completingBackfill = false;
      return true;
    } catch (err) {
      this.pauseRecovery(err);
      return false;
    }
  }

  clearBackfillMarker(): Promise<void> {
    return this.queueBackfillChange(async () => {
      if (this.vector) await this.kv.delete(KV.bm25Index, BACKFILL_MARKER_KEY);
    });
  }

  async flushPendingLog(): Promise<void> {
    await Promise.all([...this.logChains.values()]);
  }

  private nextSeq(): number {
    this.seq = Math.max(this.seq + 1, this.now() * 1000);
    return this.seq;
  }

  private logChange(id: string | null, entry: VectorEntry | null): void {
    if (this.logSuppressed) return;
    if (this.managedCloseSealed) { this.managedCloseInterference = true; return; }
    if (!this.recoveryReady || this.recoveryError) return;
    const key = id ?? PENDING_CLEAR_KEY;
    const q = this.nextSeq();
    let row: PendingVectorRow;
    if (id === null) {
      row = { q, c: 1 };
    } else if (entry) {
      row = {
        q,
        id,
        s: entry.sessionId,
        k: id.startsWith(MEMORY_ID_PREFIX) ? "memory" : "observation",
        e: float32ToBase64(entry.embedding),
      };
    } else {
      row = { q, id, t: 1 };
    }
    this.pendingLog.set(key, q);
    this.acknowledgedLog.delete(key);
    this.enqueueLog(key, async () => {
      await this.kv.set<PendingVectorRow>(KV.vectorPendingLog, key, row);
      if (this.pendingLog.get(key) === q) this.acknowledgedLog.set(key, q);
    }).then(
      () => {
        this.pendingLogError = null;
      },
      (err) => {
        if (this.managedCloseEnabled) this.managedPriorUncertainty = true;
        this.pendingLogError = errorMessage(err);
        this.logFailure(err);
      },
    );
    this.maybeEarlySave();
  }

  private enqueueLog(key: string, op: () => Promise<void>): Promise<void> {
    const run = (this.logChains.get(key) ?? Promise.resolve()).then(op);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.logChains.set(key, tail);
    void tail.then(() => {
      if (this.logChains.get(key) === tail) this.logChains.delete(key);
    });
    return run;
  }

  private maybeEarlySave(): void {
    if (this.stopped || this.isRecoveryPaused() || this.running || this.earlySaveTimer !== null) return;
    if (this.pendingLog.size < PENDING_LOG_SAVE_THRESHOLD || this.now() - this.lastSaveAt < EARLY_SAVE_MIN_GAP_MS) return;
    this.earlySaveTimer = setTimeout(() => {
      this.earlySaveTimer = null;
      if (!this.stopped) this.save().catch((err) => this.logFailure(err));
    }, 0);
  }

  private deletePendingKey(key: string, q: number | undefined, deadline?: number): Promise<void> {
    return this.enqueueLog(key, async () => {
      if (this.pendingLog.get(key) !== q) return;
      this.checkManagedWrite(deadline);
      await this.kv.delete(KV.vectorPendingLog, key);
      if (this.pendingLog.get(key) === q) {
        this.pendingLog.delete(key);
        this.acknowledgedLog.delete(key);
      }
    });
  }

  private async clearCoveredPendingLog(coveredSeq: number, deadline?: number): Promise<void> {
    const clearSeq = this.pendingLog.get(PENDING_CLEAR_KEY);
    if (clearSeq !== undefined ? clearSeq <= coveredSeq : this.pendingLogUnknown) {
      await this.deletePendingKey(PENDING_CLEAR_KEY, clearSeq, deadline);
    }
    const covered = [...this.pendingLog].filter(([key, q]) => key !== PENDING_CLEAR_KEY && q <= coveredSeq);
    const failures = await inBatches(covered, WRITE_CONCURRENCY, ([key, q]) => this.deletePendingKey(key, q, deadline));
    if (failures.length > 0) {
      throw new Error(`${failures.length} of ${covered.length} pending vector log deletes failed: ${errorMessage(failures[0])}`);
    }
    this.pendingLogUnknown = false;
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer();
    if (this.earlySaveTimer !== null) clearTimeout(this.earlySaveTimer);
    this.earlySaveTimer = null;
  }

  async load(): Promise<VectorLoadResult> {
    if (this.managedCloseSealed) {
      this.managedCloseInterference = true;
      throw new Error("Managed index checkpoint is sealed");
    }
    this.bootPersistenceWork++;
    try {
      const loaded = await this.loadWork();
      if (loaded.state !== "unavailable") await this.sweepOrphanedGenerations();
      if (this.managedCloseEnabled && loaded.state === "unavailable") this.managedPriorUncertainty = true;
      return loaded;
    } catch (error) {
      if (this.managedCloseEnabled) this.managedPriorUncertainty = true;
      throw error;
    } finally { this.bootPersistenceWork--; }
  }

  private async loadWork(): Promise<VectorLoadResult> {
    if (!this.vector) {
      return { vector: null, state: "none", savedAt: null };
    }

    let meta: VectorMeta | null;
    try {
      meta = await this.kv.get<VectorMeta>(KV.bm25Index, VECTOR_META_KEY);
    } catch (err) {
      logger.warn("index persistence: vector metadata read failed", { message: errorMessage(err) });
      return { vector: null, state: "unavailable", savedAt: null };
    }

    if (meta && meta.v === 3 && Number.isInteger(meta.bucketCount) && meta.bucketCount >= 0) {
      const loaded = await this.loadBuckets(meta.bucketCount);
      if (!loaded) return { vector: null, state: "unavailable", savedAt: null };
      this.metaWritten = loaded.size > 0;
      this.checkpointBackfillSince = meta.backfillSince;
      const expectedCount = Number.isInteger(meta.count) ? meta.count : undefined;
      this.vectorCountShortfall =
        expectedCount !== undefined && loaded.size < expectedCount
          ? { expected: expectedCount, loaded: loaded.size }
          : null;
      if (this.vectorCountShortfall) {
        logger.warn("index persistence: loaded fewer vectors than the last save recorded", {
          ...this.vectorCountShortfall,
        });
      }
      if (!this.vectorCountShortfall) await this.removeLegacyVectorSnapshotIfPresent();
      return { vector: loaded, state: "buckets", savedAt: meta.savedAt ?? null, expectedCount, backfillSince: meta.backfillSince };
    }

    return this.migrateLegacy();
  }

  private bucketCountInUse(): number {
    return this.hasOpenBucket ? this.highestBucket + 1 : 0;
  }

  private assignBucket(id: string): number {
    const existing = this.bucketOfId.get(id);
    if (existing !== undefined) return existing;
    if (!this.hasOpenBucket) {
      this.hasOpenBucket = true;
      this.highestBucket = 0;
    } else if ((this.bucketCounts.get(this.highestBucket) ?? 0) >= this.bucketSize) {
      this.highestBucket++;
    }
    this.bucketOfId.set(id, this.highestBucket);
    this.bucketCounts.set(this.highestBucket, (this.bucketCounts.get(this.highestBucket) ?? 0) + 1);
    return this.highestBucket;
  }

  private releaseBucket(id: string): void {
    const bucket = this.bucketOfId.get(id);
    if (bucket === undefined) return;
    this.bucketOfId.delete(id);
    const remaining = (this.bucketCounts.get(bucket) ?? 1) - 1;
    if (remaining > 0) this.bucketCounts.set(bucket, remaining);
    else this.bucketCounts.delete(bucket);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextSaveAt = null;
  }

  private queueSave(): void {
    if (this.stopped || this.isRecoveryPaused() || this.timer || !this.vector?.pendingChanges) return;
    const now = this.now();
    const remaining = Math.max(0, this.lastSaveAt + this.saveIntervalMs - now);
    const delay = !this.metaWritten && !this.firstSaveAttempted
      ? Math.min(FIRST_CHECKPOINT_DELAY_MS, remaining)
      : remaining;
    this.nextSaveAt = now + delay;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.nextSaveAt = null;
      this.save({ detectMutations: false }).catch((err) => this.logFailure(err));
    }, delay);
  }

  private startRun(): Promise<void> {
    const run = this.runSave().finally(() => {
      if (this.running === run) this.running = null;
      if (!this.queued) this.queueSave();
    });
    this.running = run;
    return run;
  }

  private checkManagedWrite(deadline?: number): void {
    if (deadline !== undefined && (!(performance.now() < deadline) || this.managedCloseInterference)) {
      throw new Error("Managed index checkpoint no longer admitted");
    }
  }

  private async runSave(deadline?: number): Promise<void> {
    if (this.logChains.size > 0) await this.flushPendingLog();
    const vector = this.vector;
    if (!vector || this.isRecoveryPaused()) return;
    if (!vector.pendingChanges && !this.needsRecoveryCheckpoint()) return;
    const hasVectorChanges = vector.pendingChanges > 0;
    const epoch = this.dirtyEpoch;
    this.markedDuringRunAt = null;
    if (hasVectorChanges) {
      this.lastSaveAt = this.now();
      this.firstSaveAttempted = true;
    }
    const coveredSeq = this.seq;
    try {
      await this.writeChanges(vector, deadline);
      await this.clearCoveredPendingLog(coveredSeq, deadline).catch((err) => {
        if (this.managedCloseEnabled) this.managedPriorUncertainty = true;
        this.pendingLogError = errorMessage(err);
        this.logFailure(err);
      });
      this.leg.lastSavedAt = new Date(this.now()).toISOString();
      this.leg.lastError = null;
      this.leg.lastErrorAt = null;
      if (this.dirtyEpoch === epoch || vector.pendingChanges === 0) {
        this.leg.dirtySince = null;
      } else if (this.markedDuringRunAt !== null) {
        this.leg.dirtySince = new Date(this.markedDuringRunAt).toISOString();
      }
    } catch (err) {
      if (this.managedCloseEnabled) this.managedPriorUncertainty = true;
      this.leg.lastError = errorMessage(err);
      this.leg.lastErrorAt = new Date(this.now()).toISOString();
      if (this.leg.dirtySince === null) this.leg.dirtySince = this.leg.lastErrorAt;
      if (hasVectorChanges) this.lastSaveAt = this.now();
      this.clearTimer();
      this.logFailure(err);
    }
  }

  private async writeChanges(vector: VectorIndex, deadline?: number): Promise<void> {
    const changes = vector.takeChanges();
    if (changes.size === 0 && !this.needsRecoveryCheckpoint()) return;
    const failed = new Map<string, boolean>();
    const failures = await inBatches([...changes], WRITE_CONCURRENCY, async ([id, present]) => {
      const entry = present ? vector.get(id) : undefined;
      try {
        this.checkManagedWrite(deadline);
        if (entry) {
          const bucket = this.assignBucket(id);
          const fingerprint = vectorFingerprint(entry);
          await this.kv.set<PersistedVector>(vectorBucketScope(bucket), id, {
            id,
            s: entry.sessionId,
            e: float32ToBase64(entry.embedding),
          });
          this.persistedFingerprints.set(id, fingerprint);
        } else {
          const bucket = this.bucketOfId.get(id);
          if (bucket !== undefined) {
            await this.kv.delete(vectorBucketScope(bucket), id);
            this.releaseBucket(id);
          }
          this.persistedFingerprints.delete(id);
        }
      } catch (err) {
        failed.set(id, present);
        throw err;
      }
    });
    if (failures.length > 0) {
      vector.returnChanges(failed);
      throw new Error(
        `${failures.length} of ${changes.size} vector writes failed: ${errorMessage(failures[0])}`,
      );
    }
    const backfillSince = this.checkpointRecoveryCutoff();
    try {
      this.checkManagedWrite(deadline);
      await this.kv.set<VectorMeta>(KV.bm25Index, VECTOR_META_KEY, {
        v: 3,
        bucketCount: this.bucketCountInUse(),
        savedAt: new Date(this.now()).toISOString(),
        count: vector.size,
        ...(backfillSince !== undefined ? { backfillSince } : {}),
      });
      this.checkpointBackfillSince = backfillSince;
    } catch (err) {
      vector.returnChanges(changes);
      throw err;
    }
    this.metaWritten = this.bucketOfId.size > 0;
    if (!this.metaWritten) this.firstSaveAttempted = false;
    if (deadline === undefined && changes.size > 0 && !this.vectorCountShortfall) await this.removeLegacyVectorSnapshotIfPresent();
  }

  private async loadBuckets(bucketCount: number): Promise<VectorIndex | null> {
    const loaded = new VectorIndex();
    const bucketOfId = new Map<string, number>();
    const bucketCounts = new Map<number, number>();
    const bucketIds = Array.from({ length: bucketCount }, (_, bucket) => bucket);
    const failures = await inBatches(bucketIds, LOAD_CONCURRENCY, async (bucket) => {
      const rows = await this.kv.list<unknown>(vectorBucketScope(bucket));
      let count = 0;
      for (const row of rows) {
        if (!isPersistedVector(row)) continue;
        try {
          loaded.loadPersisted(row.id, row.s, base64ToFloat32(row.e));
          this.persistedFingerprints.set(row.id, vectorFingerprint(loaded.get(row.id)!));
        } catch {
          continue;
        }
        bucketOfId.set(row.id, bucket);
        count++;
      }
      if (count > 0) bucketCounts.set(bucket, count);
    });
    if (failures.length > 0) {
      logger.warn("index persistence: vector bucket read failed", {
        failed: failures.length,
        message: errorMessage(failures[0]),
      });
      return null;
    }
    this.bucketOfId = bucketOfId;
    this.bucketCounts = bucketCounts;
    this.highestBucket = bucketCount > 0 ? bucketCount - 1 : 0;
    this.hasOpenBucket = bucketCount > 0;
    return loaded;
  }

  private async migrateLegacy(): Promise<VectorLoadResult> {
    const manifest = await this.readIndexValue<IndexShardManifest>(
      KV.bm25Index,
      LEGACY_VECTOR_MANIFEST_KEY,
      "vector",
      "manifest",
    );
    const legacyKey = await this.readIndexValue<string>(KV.bm25Index, LEGACY_VECTOR_KEY, "vector", "legacy");
    if (!manifest.ok || !legacyKey.ok) return { vector: null, state: "unavailable", savedAt: null };
    const legacyPresent = manifest.value != null || (typeof legacyKey.value === "string" && legacyKey.value.length > 0);
    if (!legacyPresent) {
      return { vector: null, state: "none", savedAt: null };
    }

    const data = await this.loadShardedData(LEGACY_VECTOR_KEY, LEGACY_VECTOR_MANIFEST_KEY, "vector");
    if (typeof data !== "string") {
      logger.warn("index persistence: legacy vector snapshot is unreadable; keeping it and skipping migration");
      return { vector: null, state: "unavailable", savedAt: null };
    }
    const legacy = VectorIndex.deserialize(data);
    const savedAt =
      (manifest.value && typeof manifest.value === "object" ? generationTime(manifest.value.generation) : null) ??
      new Date(this.now()).toISOString();

    const staging = new VectorIndex();
    for (const [id, entry] of legacy.entries()) staging.add(id, entry.sessionId, entry.embedding);
    try {
      await this.writeChanges(staging);
    } catch (err) {
      logger.warn("index persistence: migrating the legacy vector snapshot failed; it stays in place and the next save retries", {
        message: errorMessage(err),
      });
      legacy.markAllChanged();
      return { vector: legacy, state: "unavailable", savedAt };
    }

    await this.removeLegacyVectorSnapshot(manifest.value);
    await this.auditIndexPersistence("migrate", [statePath(KV.bm25Index, VECTOR_META_KEY)], {
      vectors: legacy.size,
      buckets: this.bucketCountInUse(),
    });
    logger.info("index persistence: migrated the vector index to bucketed storage", {
      vectors: legacy.size,
      buckets: this.bucketCountInUse(),
    });
    const migrated = new VectorIndex();
    for (const [id, entry] of legacy.entries()) migrated.loadPersisted(id, entry.sessionId, entry.embedding);
    return { vector: migrated, state: "migrated", savedAt };
  }

  private async removeLegacyVectorSnapshot(manifest: IndexShardManifest | null): Promise<void> {
    if (manifest && Array.isArray(manifest.shards)) {
      const shards = [...manifest.shards, ...(manifest.obsoleteShards ?? [])];
      if (shards.some(shard => !isValidShardDescriptor(shard) ||
          !(shard.scope.startsWith(`${KV.bm25Index}:vector:`) || shard.scope.startsWith(`${KV.bm25Index}:vectors:`)) ||
          shard.key !== "data")) {
        logger.warn("index persistence: invalid legacy vector cleanup descriptor; preserving the manifest");
        return;
      }
      if (!await this.deleteShards(shards, "legacy_vector_cleanup")) return;
    }
    if (!await this.deleteKey(KV.bm25Index, LEGACY_VECTOR_KEY, "legacy_vector_cleanup")) return;
    await this.deleteKey(KV.bm25Index, LEGACY_VECTOR_MANIFEST_KEY, "legacy_vector_cleanup");
  }

  private async removeLegacyVectorSnapshotIfPresent(): Promise<void> {
    const manifest = await this.readIndexValue<IndexShardManifest>(KV.bm25Index, LEGACY_VECTOR_MANIFEST_KEY, "vector", "manifest");
    const legacy = await this.readIndexValue<string>(KV.bm25Index, LEGACY_VECTOR_KEY, "vector", "legacy");
    if (!manifest.ok || !legacy.ok) return;
    if (manifest.value == null && legacy.value == null) return;
    await this.removeLegacyVectorSnapshot(manifest.value ?? null);
  }


  private async sweepOrphanedGenerations(): Promise<void> {
    try {
      if ((await this.kv.get(KV.bm25Index, ORPHAN_SWEEP_KEY)) != null) return;
      const candidates = new Map<string, string>();
      for (const scope of await this.kv.listGroups()) {
        const generation = legacyShardGeneration(scope);
        if (generation === undefined) continue;
        if (generation === null) {
          logger.warn("index persistence: orphan sweep skipped, unrecognized legacy shard scope", { scope });
          return;
        }
        candidates.set(scope, generation);
      }
      const named = await this.namedLegacyGenerations();
      if (!named) return;
      const orphans = [...candidates].filter(([, generation]) => !named.has(generation));
      const failures = await inBatches(orphans, WRITE_CONCURRENCY, async ([scope]) => {
        if (!(await this.deleteKey(scope, LEGACY_SHARD_KEY, "orphan_generation_sweep"))) throw new Error(scope);
      });
      const summary = {
        generations: new Set(orphans.map(([, generation]) => generation)).size,
        shards: orphans.length,
        failed: failures.length,
      };
      if (failures.length > 0) {
        logger.warn("index persistence: orphan sweep left shards behind; the next boot retries", summary);
        return;
      }
      if (candidates.size > orphans.length) {
        if (orphans.length > 0) logger.info("index persistence: swept orphaned legacy index generations", summary);
        return;
      }
      await this.kv.set(KV.bm25Index, ORPHAN_SWEEP_KEY, { v: 1, at: new Date(this.now()).toISOString(), ...summary });
      await this.auditIndexPersistence("sweep", [statePath(KV.bm25Index, ORPHAN_SWEEP_KEY)], summary);
      logger.info("index persistence: swept orphaned legacy index generations", summary);
    } catch (err) {
      logger.warn("index persistence: orphan sweep failed; the next boot retries", { message: errorMessage(err) });
    }
  }

  private async namedLegacyGenerations(): Promise<Set<string> | null> {
    const named = new Set<string>();
    for (const [key, label] of [[LEGACY_BM25_MANIFEST_KEY, "bm25"], [LEGACY_VECTOR_MANIFEST_KEY, "vector"]] as const) {
      const read = await this.readIndexValue<IndexShardManifest>(KV.bm25Index, key, label, "manifest");
      if (!read.ok) return null;
      const manifest = read.value;
      if (manifest == null) continue;
      if (manifest.v !== 1 || !Array.isArray(manifest.shards) ||
          (manifest.obsoleteShards !== undefined && !Array.isArray(manifest.obsoleteShards))) return null;
      const descriptors = [...manifest.shards, ...(manifest.obsoleteShards ?? [])];
      const allowedPrefix = key === LEGACY_BM25_MANIFEST_KEY ? KV.bm25Index + ":bm25:" : KV.bm25Index + ":vectors:";
      for (const shard of descriptors) {
        if (!isValidShardDescriptor(shard) || shard.key !== LEGACY_SHARD_KEY || !shard.scope.startsWith(allowedPrefix)) return null;
        const generation = legacyShardGeneration(shard.scope);
        if (!generation) return null;
        named.add(generation);
      }
      if (typeof manifest.generation === "string" && manifest.generation.length) named.add(manifest.generation);
      else if (descriptors.length === 0) {
        logger.warn("index persistence: orphan sweep skipped, a legacy manifest names no generation", { key });
        return null;
      }
    }
    return named;
  }

  private logFailure(err: unknown): void {
    const now = this.now();
    if (now - this.lastFailureLogAt < FAILURE_LOG_THROTTLE_MS) return;
    this.lastFailureLogAt = now;
    const code = (err as { code?: string })?.code;
    logger.warn("index persistence: failed to save the vector index", {
      code,
      message: errorMessage(err),
      hint:
        code === "TIMEOUT"
          ? "iii-engine state::set timed out; unsaved vectors stay in memory and retry on the next save"
          : undefined,
    });
  }

  private async auditIndexPersistence(
    action: string,
    targetIds: string[],
    details: Record<string, unknown>,
  ): Promise<void> {
    if (!auditIndexPersistEnabled()) return;
    await safeAudit(this.kv, "index_persist", INDEX_PERSISTENCE_FUNCTION_ID, targetIds, {
      action,
      ...details,
    });
  }

  private async deleteKey(scope: string, key: string, reason: string): Promise<boolean> {
    let result = "deleted";
    let error: string | undefined;
    try {
      await this.kv.delete(scope, key);
    } catch (err) {
      result = "failed";
      error = errorMessage(err);
    }
    await this.auditIndexPersistence("delete", [statePath(scope, key)], {
      scope,
      key,
      reason,
      result,
      error,
    });
    return result === "deleted";
  }

  private async deleteShards(shards: IndexShardManifest["shards"], reason: string): Promise<boolean> {
    const failures = await inBatches(shards, WRITE_CONCURRENCY, async shard => {
      if (!await this.deleteKey(shard.scope, shard.key, reason)) throw new Error("Legacy vector shard cleanup failed");
    });
    return failures.length === 0;
  }

  private async loadShardedData(legacyKey: string, manifestKey: string, label: string): Promise<string | null> {
    const manifest = await this.readIndexValue<IndexShardManifest>(KV.bm25Index, manifestKey, label, "manifest");
    if (!manifest.ok) return null;
    if (manifest.value != null && typeof manifest.value === "object") {
      return this.loadManifestData(manifest.value, label);
    }
    const legacy = await this.readIndexValue<string>(KV.bm25Index, legacyKey, label, "legacy");
    if (!legacy.ok) return null;
    if (legacy.value && typeof legacy.value === "string") return legacy.value;
    return null;
  }

  private async readIndexValue<T>(
    scope: string,
    key: string,
    label: string,
    source: "manifest" | "legacy",
  ): Promise<{ ok: true; value: T | null } | { ok: false }> {
    try {
      return { ok: true, value: await this.kv.get<T>(scope, key) };
    } catch (err) {
      logger.warn(`index persistence: ${label} ${source} read failed`, {
        scope,
        key,
        message: errorMessage(err),
      });
      return { ok: false };
    }
  }

  private async loadManifestData(manifest: IndexShardManifest, label: string): Promise<string | null> {
    if (
      manifest.v !== 1 ||
      !Array.isArray(manifest.shards) ||
      manifest.shards.length === 0 ||
      !Number.isInteger(manifest.chars) ||
      manifest.chars < 0
    ) {
      logger.warn(`index persistence: ${label} shard manifest invalid`);
      return null;
    }
    for (const shard of manifest.shards) {
      if (!isValidShardDescriptor(shard)) {
        logger.warn(`index persistence: ${label} shard manifest invalid`);
        return null;
      }
    }
    const loadedShards = await Promise.all(
      manifest.shards.map(async (shard) => ({
        shard,
        chunk: await this.kv.get<string>(shard.scope, shard.key).catch(() => null),
      })),
    );
    const chunks: string[] = [];
    let chars = 0;
    for (const { shard, chunk } of loadedShards) {
      if (typeof chunk !== "string") {
        logger.warn(`index persistence: ${label} shard missing`, { scope: shard.scope, key: shard.key });
        return null;
      }
      if (chunk.length !== shard.chars) {
        logger.warn(`index persistence: ${label} shard length mismatch`, {
          scope: shard.scope,
          key: shard.key,
          expected: shard.chars,
          actual: chunk.length,
        });
        return null;
      }
      chunks.push(chunk);
      chars += chunk.length;
    }
    if (chars !== manifest.chars) {
      logger.warn(`index persistence: ${label} total length mismatch`, { expected: manifest.chars, actual: chars });
      return null;
    }
    return chunks.join("");
  }
}
