import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { makeLogicalBodyBinding } from "./body-binding.js";
import type { HookPayload } from "../types.js";
import { resolveDataDir } from "../cli-data-dir.js";
import { scrubCaptureFields, scrubRecord } from "../functions/privacy.js";

export interface SpoolRecord {
  v: 1;
  eventId: string;
  spooledAt: string;
  reason: string;
  attempts: number;
  legacyReplayUnconfirmed?: true;
  body: Record<string, unknown>;
  bootId?: string;
  storeId?: string;
}

export const CLIENT_WRITE_AHEAD = "client-write-ahead";
function isLegacyHttpReason(reason: string): boolean {
  return /^http-[1-4]\d{2}$/.test(reason);
}

export function isClientPending(record: Pick<SpoolRecord, "reason"> & Partial<Pick<SpoolRecord, "attempts" | "legacyReplayUnconfirmed">>): boolean {
  // These historical writers may have lost the reply after the server committed.
  // A first explicit non-acceptance can expire. Older senders did not store the
  // response to subsequent attempts, or the outcome of interrupted drain claims.
  return record.reason === CLIENT_WRITE_AHEAD || record.reason === "client-delivery-failed" ||
    record.reason === "unreachable" || record.reason === "timeout" || record.reason === "server-error" ||
    record.reason === "http-408" || /^http-2\d{2}$/.test(record.reason) ||
    (isLegacyHttpReason(record.reason) && ((record.attempts ?? 0) > 0 || record.legacyReplayUnconfirmed === true));
}

export interface SentMark {
  bootId: string;
  durableAfterMs: number;
}

export interface SentReconcile {
  released: number;
  requeued: number;
  heldDue?: number;
  requeueFailed?: number;
}

export interface SpoolPolicy {
  enabled: boolean;
  maxBytes: number;
  maxAgeMs: number;
  maxRecordBytes: number;
}

export interface SpoolStats {
  spooled: number;
  dropped: number;
  droppedBytes: number;
  expired: number;
  delivered: number;
  duplicates: number;
  rejected: number;
  lastSpooledAt?: string;
  lastSpoolReason?: string;
  lastDropAt?: string;
  lastDropReason?: string;
  lastDrainAt?: string;
  lastDrainDelivered?: number;
  lastDrainDuplicates?: number;
  lastDrainRejected?: number;
  lastDrainRemaining?: number;
  lastDrainUnreadable?: number;
  lastDrainError?: string;
  retainedProgress?: { file: string; nextRow: number; retryAfter: number };
}

export interface SpoolPaths {
  dir: string;
  name: string;
  file: string;
  lock: string;
  drainLock: string;
  stats: string;
}

export interface SpoolSummary {
  enabled: boolean;
  path: string;
  records: number;
  bytes: number;
  oldestAt: string | null;
  retained: number;
  retainedBytes: number;
  refused: number;
  refusedBytes: number;
  unreadable: number;
  maxBytes: number;
  maxAgeHours: number;
  stats: SpoolStats;
}

export type SendOutcome = "delivered" | "duplicate" | "rejected" | "retry" | "state-binding-changed";

export function sendOutcome(status: number, body: unknown, eventId?: string, requireEventEcho = false): Exclude<SendOutcome, "state-binding-changed"> {
  if (status === 413) return "rejected";
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { return "retry"; }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return "retry";
  const reply = body as Record<string, unknown>;
  if (eventId !== undefined && ((requireEventEcho && status >= 200 && status < 300) || Object.hasOwn(reply, "eventId")) && reply.eventId !== eventId) return "retry";
  if (status >= 200 && status < 300) {
    if (reply.success === false) return "retry";
    if (reply.status === "duplicate") return "duplicate";
    if (reply.status === "accepted") return status === 200 ? "duplicate" : "delivered";
    // Older observe handlers returned the stored observation identifier directly.
    if (reply.status === undefined && typeof reply.observationId === "string" && reply.observationId.trim()) {
      return status === 200 ? "duplicate" : "delivered";
    }
    return "retry";
  }
  return (status === 400 || status === 422) && reply.status === "rejected" && reply.retryable !== true ? "rejected" : "retry";
}

export interface DrainResult {
  claimed: number;
  delivered: number;
  duplicates: number;
  rejected: number;
  expired: number;
  corrupt: number;
  unreadable: number;
  remaining: number;
  error?: string;
  held?: "source-invalid" | "body-conflict" | "requeue-failed" | "directory-changed" | "state-binding-changed";
  skipped?: "locked" | "empty" | "disabled";
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const MIN_MAX_BYTES = 64 * 1024;
const DEFAULT_MAX_AGE_HOURS = 168;
const LOCK_STALE_MS = 10_000;
const DRAIN_LOCK_STALE_MS = 120_000;
const ORPHAN_CLAIM_MS = 120_000;
const LOCK_WAIT_MS = 500;
// A new capture has no disk copy yet. Allow other healthy publishers time to fsync.
const WRITE_AHEAD_WAIT_MS = 2_000;
const IMAGE_PLACEHOLDER = "[image dropped from capture spool]";
const BOOT_ID_RE = /^[A-Za-z0-9]{8,64}$/;
const SENT_FILE_RE = /^([A-Za-z0-9]{8,64})-(\d+)(?:-[a-f0-9]{32})?\.jsonl$/;
const SENT_BUCKET_MS = 1000;
// Cover the maximum one-hour state flush interval plus its safety margin.
const MAX_DURABLE_AFTER_MS = 61 * 60_000;

function emptyStats(): SpoolStats {
  return { spooled: 0, dropped: 0, droppedBytes: 0, expired: 0, delivered: 0, duplicates: 0, rejected: 0 };
}

function positiveInt(raw: string | undefined, fallback: number): number {
  if (!raw || !/^\d+$/.test(raw.trim())) return fallback;
  const n = parseInt(raw.trim(), 10);
  return n > 0 ? n : fallback;
}

export function spoolPolicy(env: NodeJS.ProcessEnv = process.env): SpoolPolicy {
  const maxBytes = Math.max(MIN_MAX_BYTES, positiveInt(env["AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES"], DEFAULT_MAX_BYTES));
  const maxAgeHours = positiveInt(env["AGENTMEMORY_CAPTURE_SPOOL_MAX_AGE_HOURS"], DEFAULT_MAX_AGE_HOURS);
  return {
    enabled: env["AGENTMEMORY_CAPTURE_SPOOL"] !== "false",
    maxBytes,
    maxAgeMs: maxAgeHours * 3600_000,
    maxRecordBytes: Math.min(256 * 1024, Math.floor(maxBytes / 4)),
  };
}

export function spoolDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env["AGENTMEMORY_CAPTURE_SPOOL_DIR"];
  if (explicit && explicit.trim()) return resolve(explicit.trim());
  return join(resolveDataDir({ args: [], env, adoptLegacy: false }).dataDir, "capture-spool");
}

export function spoolReadDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const current = spoolDir(env);
  const explicit = env["AGENTMEMORY_CAPTURE_SPOOL_DIR"];
  if (explicit && explicit.trim()) return [current];
  const legacy = join(resolveDataDir({ args: [], env }).dataDir, "capture-spool");
  return legacy !== current && existsSync(legacy) ? [current, legacy] : [current];
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);

export function spoolTargetName(url: string): string {
  try {
    const u = new URL(url);
    const host = LOOPBACK.has(u.hostname) ? "local" : u.hostname.toLowerCase().replace(/[^a-z0-9.-]/g, "_");
    const port = u.port || (u.protocol === "https:" ? "443" : "80");
    return `${host}-${port}`;
  } catch {
    return "local-3111";
  }
}

export function spoolPaths(url: string, dir: string = spoolDir()): SpoolPaths {
  const name = spoolTargetName(url);
  return {
    dir,
    name,
    file: join(dir, `${name}.jsonl`),
    lock: join(dir, `${name}.lock`),
    drainLock: join(dir, `${name}.drain.lock`),
    stats: join(dir, `${name}.stats.json`),
  };
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {}
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function createLock(path: string): void {
  const fd = openSync(path, "wx", 0o600);
  try { writeSync(fd, `${process.pid}\n`); } finally { closeSync(fd); }
}

function tryLock(path: string, staleMs: number): boolean {
  try { createLock(path); return true; }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false; }
  try {
    if (Date.now() - statSync(path).mtimeMs <= staleMs) return false;
    // A second cleaner must recheck the holder under the same exclusive guard.
    const guard = path + ".reap";
    const gate = openSync(guard, "wx", 0o600);
    try {
      if (Date.now() - statSync(path).mtimeMs <= staleMs) return false;
      const owner = Number(readFileSync(path, "utf8").trim());
      if (!Number.isSafeInteger(owner) || owner <= 0) return false;
      try { process.kill(owner, 0); return false; }
      catch (probe) { if ((probe as NodeJS.ErrnoException).code !== "ESRCH") return false; }
      unlinkSync(path);
      // A normal writer can win the gap. Its wx claim wins; never unlink it.
      createLock(path);
      return true;
    } finally { closeSync(gate); unlinkSync(guard); }
  } catch { return false; }
}

function releaseLock(path: string): void {
  try {
    unlinkSync(path);
  } catch {}
}

function withLock<T>(path: string, fn: (locked: boolean) => T, waitMs = LOCK_WAIT_MS): T {
  const deadline = Date.now() + waitMs;
  let locked = tryLock(path, LOCK_STALE_MS);
  while (!locked && Date.now() < deadline) {
    sleepSync(5);
    locked = tryLock(path, LOCK_STALE_MS);
  }
  try {
    return fn(locked);
  } finally {
    if (locked) releaseLock(path);
  }
}

export function readSpoolStats(paths: SpoolPaths): SpoolStats {
  try {
    const parsed = JSON.parse(readFileSync(paths.stats, "utf-8")) as Partial<SpoolStats>;
    return { ...emptyStats(), ...parsed };
  } catch {
    return emptyStats();
  }
}

function writeStats(paths: SpoolPaths, patch: (stats: SpoolStats) => void): void {
  const tmp = `${paths.stats}.${process.pid}.tmp`;
  try {
    const stats = readSpoolStats(paths);
    patch(stats);
    writeFileSync(tmp, JSON.stringify(stats), { mode: 0o600 });
    renameSync(tmp, paths.stats);
  } catch {
    rmSync(tmp, { force: true });
  }
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function withoutImage(body: Record<string, unknown>): Record<string, unknown> {
  const data = body["data"];
  if (!data || typeof data !== "object" || Array.isArray(data)) return body;
  const d = data as Record<string, unknown>;
  if (d["image_data"] === undefined) return body;
  return { ...body, data: { ...d, image_data: IMAGE_PLACEHOLDER } };
}

function parseLines(text: string): { records: SpoolRecord[]; corrupt: number } {
  const records: SpoolRecord[] = [];
  let corrupt = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as SpoolRecord;
      if (rec && typeof rec.eventId === "string" && rec.body && typeof rec.body === "object") records.push(rec);
      else corrupt++;
    } catch {
      corrupt++;
    }
  }
  return { records, corrupt };
}

function qualifiedIdentity(rec: SpoolRecord): string | null {
  const nonempty = (v: unknown): v is string => typeof v === "string" && !!v.trim() && !v.includes("\0");
  const { project, sessionId, eventId } = rec.body;
  if (rec.v !== 1 || !nonempty(project) || !nonempty(sessionId) || !nonempty(rec.eventId) ||
      (eventId !== undefined && eventId !== rec.eventId) || !Number.isFinite(Date.parse(rec.spooledAt)) ||
      (rec.bootId !== undefined && !BOOT_ID_RE.test(rec.bootId)) ||
      (rec.storeId !== undefined && (typeof rec.storeId !== "string" || !/^[0-9a-f]{64}$/.test(rec.storeId)))) return null;
  return JSON.stringify([project, sessionId, rec.eventId]);
}

// Old observe routes reject the envelope before calling capture because it has no top-level
// session or hook. The logical body and its digest remain unchanged in the local record.
export function captureWireBody(record: Pick<SpoolRecord, "eventId" | "body" | "storeId">): Record<string, unknown> {
  const body = record.body.eventId === undefined ? { ...record.body, eventId: record.eventId } : record.body;
  return record.storeId ? { expectedStoreId: record.storeId, capture: body } : body;
}

export function confirmedCaptureStore(record: Pick<SpoolRecord, "eventId" | "body" | "storeId">, reply: unknown): string | null {
  if (!reply || typeof reply !== "object") return null;
  const outer = reply as Record<string, unknown>;
  const disposition = outer.dispositionReceipt !== undefined;
  if (disposition) {
    if (outer.captureReceipt !== undefined || outer.state !== "completed" || outer.skipped !== true ||
        (outer.status !== "accepted" && outer.status !== "duplicate") || outer.observationId !== "" ||
        outer.reason !== "native_source_managed") return null;
    const fields = record.body.data as Record<string,unknown> | null;
    if (!fields || typeof fields.codex_turn_id !== "string" || !fields.codex_turn_id.trim() || fields.codex_turn_id.length > 512 ||
        !(record.body.hookType === "prompt_submit" && typeof fields.prompt === "string" ||
          record.body.hookType === "post_tool_use" && fields.tool_name === "assistant_response")) return null;
  } else if (outer.skipped === true || outer.observationId === "" || outer.reason === "native_source_managed") return null;
  const proof = (disposition ? outer.dispositionReceipt : outer.captureReceipt) as Record<string, unknown> | null | undefined;
  if (disposition && proof?.disposition !== "native_source_managed") return null;
  if (outer.eventId !== record.eventId || !proof || typeof proof !== "object" ||
      proof.version !== 1 || proof.durability !== "file-flush-v1" ||
      typeof proof.storeId !== "string" || !/^[0-9a-f]{64}$/.test(proof.storeId) ||
      (record.storeId !== undefined && proof.storeId !== record.storeId) ||
      proof.project !== record.body.project || proof.sessionId !== record.body.sessionId ||
      proof.eventId !== record.eventId || (record.body.eventId !== undefined && record.body.eventId !== record.eventId)) return null;
  const payload = { ...record.body, data: scrubRecord(record.body.data) } as unknown as HookPayload;
  const binding = makeLogicalBodyBinding(payload, record.eventId);
  return binding && proof.bodyDigest === binding.sha256 ? proof.storeId : null;
}

function canonicalBody(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalBody).join(",") + "]";
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return "{" + Object.keys(object).sort().map(key => JSON.stringify(key) + ":" + canonicalBody(object[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function readDrainSource(file: string): { records: SpoolRecord[]; corrupt: number } {
  return decodeDrainSource(readFileSync(file));
}

function decodeDrainSource(bytes: Buffer): { records: SpoolRecord[]; corrupt: number } {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (text && !text.endsWith("\n")) return { records: [], corrupt: 1 };
  const out = parseLines(text);
  // Writer uses exactly one JSON.stringify per line. In particular, a duplicate
  // property, noncanonical container or malformed source cannot silently normalize.
  const raw = text.split("\n").filter(line => line.trim());
  if (out.corrupt || raw.length !== out.records.length ||
      out.records.some((record, i) => Array.isArray(record.body) || JSON.stringify(record) !== raw[i] || !qualifiedIdentity(record))) {
    return { records: out.records, corrupt: Math.max(1, out.corrupt) };
  }
  return out;
}

function isExpired(rec: SpoolRecord, policy: SpoolPolicy, now: number): boolean {
  // A prior acceptance without durable proof must survive replay age limits.
  if (rec.bootId !== undefined || isClientPending(rec)) return false;
  const at = Date.parse(rec.spooledAt);
  return Number.isFinite(at) && now - at > policy.maxAgeMs;
}

function serialize(records: SpoolRecord[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + (records.length ? "\n" : "");
}

function rewriteLocked(paths: SpoolPaths, records: SpoolRecord[], target = paths.file): void {
  const tmp = `${target}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    const text = serialize(records);
    if (writeSync(fd, text) !== Buffer.byteLength(text)) throw Error("SPOOL_SHORT_WRITE");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function pruneExpiredLocked(paths: SpoolPaths, policy: SpoolPolicy): number {
  if (!existsSync(paths.file)) return 0;
  const { records, corrupt } = readDrainSource(paths.file);
  if (corrupt) return 0;
  const now = Date.now();
  const kept = records.filter((r) => !isExpired(r, policy, now));
  const expired = records.length - kept.length;
  if (expired > 0) rewriteLocked(paths, kept);
  return expired;
}

export interface AppendResult {
  spooled: boolean;
  claim?: string;
  dropped?: "disabled" | "too-large" | "full" | "error";
}

export function scrubSpoolBody(body: Record<string, unknown>): Record<string, unknown> {
  const serialized = JSON.parse(JSON.stringify(body)) as Record<string, unknown>;
  const { data, ...metadata } = serialized;
  const clean = scrubRecord(metadata, { scrubKeys: true });
  if (Object.hasOwn(serialized, "data")) clean.data = scrubCaptureFields(data);
  return clean;
}

export function appendSpool(
  url: string,
  eventId: string,
  body: Record<string, unknown>,
  reason: string,
  options: { policy?: SpoolPolicy; dir?: string; attempts?: number; storeId?: string } = {},
): AppendResult {
  const policy = options.policy ?? spoolPolicy();
  if (!policy.enabled) return { spooled: false, dropped: "disabled" };
  const paths = spoolPaths(url, options.dir);
  const note = (dropReason: NonNullable<AppendResult["dropped"]>, bytes: number) => {
    writeStats(paths, (s) => {
      s.dropped++;
      s.droppedBytes += bytes;
      s.lastDropAt = new Date().toISOString();
      s.lastDropReason = dropReason;
    });
    return { spooled: false, dropped: dropReason } as AppendResult;
  };
  try {
    ensureDir(paths.dir);
    const record: SpoolRecord = {
      v: 1,
      eventId,
      spooledAt: new Date().toISOString(),
      reason,
      attempts: options.attempts ?? 0,
      ...(options.storeId ? { storeId: options.storeId } : {}),
      body: scrubSpoolBody(body),
    };
    if (reason === CLIENT_WRITE_AHEAD && (!qualifiedIdentity(record) || record.body.eventId !== eventId)) return note("error", 0);
    let line = JSON.stringify(record) + "\n";
    if (Buffer.byteLength(line) > policy.maxRecordBytes) {
      record.body = withoutImage(record.body);
      line = JSON.stringify(record) + "\n";
    }
    const bytes = Buffer.byteLength(line);
    if (bytes > policy.maxRecordBytes) return note("too-large", bytes);
    return withLock(paths.lock, (locked) => {
      if (!locked) return note("error", bytes);
      let expired = 0;
      if (heldBytes(paths) + bytes > policy.maxBytes) {
        expired = pruneExpiredLocked(paths, policy);
        // Refuse the incoming append rather than evict an unproven acceptance.
        if (heldBytes(paths) + bytes > policy.maxBytes) {
          if (expired) writeStats(paths, (s) => void (s.expired += expired));
          return note("full", bytes);
        }
      }
      let claim: string | undefined;
      if (reason === CLIENT_WRITE_AHEAD) {
        // A partial append or a lost client must not damage another event or expose half a record.
        claim = publishRequeue(paths, [record]);
      } else {
        const fd = openSync(paths.file, "a", 0o600);
        try {
          if (writeSync(fd, line) !== bytes) throw new Error("SPOOL_SHORT_WRITE");
          fsyncSync(fd);
        } finally { closeSync(fd); }
      }
      writeStats(paths, (s) => {
        s.spooled++;
        s.expired += expired;
        s.lastSpooledAt = record.spooledAt;
        s.lastSpoolReason = reason;
      });
      return { spooled: true, ...(claim ? { claim } : {}) } as AppendResult;
    }, reason === CLIENT_WRITE_AHEAD ? WRITE_AHEAD_WAIT_MS : LOCK_WAIT_MS);
  } catch {
    return { spooled: false, dropped: "error" };
  }
}

interface SentSegment {
  file: string;
  bootId: string;
  dueAt: number;
  bytes: number;
}

function listSent(paths: SpoolPaths): SentSegment[] {
  const segments: SentSegment[] = [];
  let entries: string[];
  try {
    entries = readdirSync(paths.dir);
  } catch {
    return segments;
  }
  const prefix = `${paths.name}.sent-`;
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const match = entry.slice(prefix.length).match(SENT_FILE_RE);
    if (!match) continue;
    const file = join(paths.dir, entry);
    segments.push({ file, bootId: match[1]!, dueAt: Number(match[2]), bytes: fileSize(file) });
  }
  return segments;
}

interface ClaimFile {
  file: string;
  bytes: number;
  mtimeMs: number;
}

function listClaims(paths: SpoolPaths): ClaimFile[] {
  const claims: ClaimFile[] = [];
  let entries: string[];
  try {
    entries = readdirSync(paths.dir);
  } catch {
    return claims;
  }
  const prefix = `${paths.name}.draining-`;
  for (const entry of entries) {
    if (!entry.startsWith(prefix) || !entry.endsWith(".jsonl")) continue;
    const file = join(paths.dir, entry);
    try {
      const stat = statSync(file);
      claims.push({ file, bytes: stat.size, mtimeMs: stat.mtimeMs });
    } catch {}
  }
  return claims;
}

const drainingClaims = new Map<string, ReadonlySet<string>>();

function refusedFiles(paths: SpoolPaths): string[] {
  const prefix = paths.name + ".refused-";
  return readdirSync(paths.dir).filter(name => name.startsWith(prefix) && name.endsWith(".jsonl")).map(name => join(paths.dir, name));
}

function heldBytes(paths: SpoolPaths, transferring?: ReadonlySet<string>): number {
  const prefix = paths.name + ".";
  // Drains can publish a hard link and remove its old name during our census.
  // Restart the whole sum so the new name is charged. Persistent churn fails closed.
  for (let attempt = 0; ; attempt++) {
    const entries = readdirSync(paths.dir);
    let total = 0;
    try {
      for (const entry of entries) {
        if (!entry.startsWith(prefix)) continue;
        const suffix = entry.slice(prefix.length);
        const claim = suffix.startsWith("draining-") && suffix.endsWith(".jsonl");
        const pending = /^retained-pending-[a-f0-9]{32}\.bin$/.test(suffix);
        const sent = suffix.startsWith("sent-") && SENT_FILE_RE.test(suffix.slice(5));
        const refused = suffix.startsWith("refused-") && suffix.endsWith(".jsonl");
        if (suffix !== "jsonl" && !claim && !pending && !sent && !refused) continue;
        const file = join(paths.dir, entry);
        if (claim && transferring?.has(file)) continue;
        const stat = statSync(file);
        if (!stat.isFile()) throw new Error("SPOOL_INVALID_CAPACITY_ENTRY");
        total += stat.size;
      }
      return total;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" || attempt >= 2) throw err;
    }
  }
}

export function parseSentMark(body: unknown): SentMark | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const bootId = (body as Record<string, unknown>)["bootId"];
  const after = (body as Record<string, unknown>)["durableAfterMs"];
  if (typeof bootId !== "string" || !BOOT_ID_RE.test(bootId)) return null;
  if (typeof after !== "number" || !Number.isFinite(after) || after < 0) return null;
  return { bootId, durableAfterMs: Math.min(Math.ceil(after), MAX_DURABLE_AFTER_MS) };
}

// An absent mark on a legacy 200/201 remains compatible; 202 is only an
// acceptance, and an invalid advertised mark never authorizes removal.
export function shouldRetryMissingSentMark(status: number, body: unknown): boolean {
  if (status === 202 || !body || typeof body !== "object" || Array.isArray(body)) return true;
  return ["bootId", "durableAfterMs", "acceptedAt"].some(key => Object.hasOwn(body, key));
}

export type DrainSendOutcome = SendOutcome | "defer-record" | "stop-before-send" | { retained: "delivered" | "duplicate" } | { confirmed: "delivered" | "duplicate"; storeId: string };

export type RetainOutcome = "retained" | "skipped" | "failed";

export function retainSentOutcome(
  url: string,
  eventId: string,
  body: Record<string, unknown>,
  mark: SentMark,
  options: { policy?: SpoolPolicy; dir?: string; now?: number } = {},
): RetainOutcome {
  const policy = options.policy ?? spoolPolicy();
  if (!policy.enabled || !BOOT_ID_RE.test(mark.bootId)) return "skipped";
  const paths = spoolPaths(url, options.dir);
  const now = options.now ?? Date.now();
  try {
    ensureDir(paths.dir);
    const record: SpoolRecord = {
      v: 1,
      eventId,
      spooledAt: new Date(now).toISOString(),
      reason: "sent",
      attempts: 0,
      body: scrubSpoolBody(body),
      bootId: mark.bootId,
    };
    let line = JSON.stringify(record) + "\n";
    if (Buffer.byteLength(line) > policy.maxRecordBytes) {
      record.body = withoutImage(record.body);
      line = JSON.stringify(record) + "\n";
    }
    const bytes = Buffer.byteLength(line);
    if (bytes > policy.maxRecordBytes) return "skipped";
    const dueAt = Math.ceil((now + mark.durableAfterMs) / SENT_BUCKET_MS) * SENT_BUCKET_MS;
    return withLock(paths.lock, (locked) => {
      if (!locked || heldBytes(paths, drainingClaims.get(paths.file)) + bytes > policy.maxBytes) return "failed";
      const id = randomUUID().replace(/-/g, "");
      const pending = join(paths.dir, `${paths.name}.retained-pending-${id}.bin`);
      const file = join(paths.dir, `${paths.name}.sent-${mark.bootId}-${dueAt}-${id}.jsonl`);
      const fd = openSync(pending, "wx", 0o600);
      try {
        if (writeSync(fd, line) !== bytes) return "failed";
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      // Same-directory hard-link publication is no-replace. Never fall back to
      // rename/append here: a collision or unsupported link leaves pending evidence.
      linkSync(pending, file);
      try { unlinkSync(pending); } catch {
        // Publication committed. A retained alias is diagnostic, not another record.
      }
      return "retained";
    });
  } catch {
    return "failed";
  }
}

// A record that exceeds the retention limit stays queued while later, smaller records can drain.
export function retainReplay(
  url: string, eventId: string, body: Record<string, unknown>, mark: SentMark,
  outcome: "duplicate" | "delivered", dir?: string,
): DrainSendOutcome {
  const policy = spoolPolicy();
  if (!policy.enabled) return "retry";
  const retained = retainSentOutcome(url, eventId, body, mark, { dir, policy });
  if (retained === "retained") return { retained: outcome };
  return retained === "skipped" ? "defer-record" : "retry";
}

export function retainSent(
  url: string,
  eventId: string,
  body: Record<string, unknown>,
  mark: SentMark,
  options: { policy?: SpoolPolicy; dir?: string; now?: number } = {},
): boolean {
  return retainSentOutcome(url, eventId, body, mark, options) === "retained";
}

export function reconcileSent(
  url: string,
  bootId: string,
  options: { policy?: SpoolPolicy; dir?: string; now?: number } = {},
): SentReconcile {
  const result: SentReconcile = { released: 0, requeued: 0 };
  const policy = options.policy ?? spoolPolicy();
  if (!policy.enabled) return result;
  const paths = spoolPaths(url, options.dir);
  const now = options.now ?? Date.now();
  for (const seg of listSent(paths)) {
    if (seg.bootId === bootId) {
      // A boot ID plus an interval is not proof that the record reached storage.
      if (seg.dueAt <= now) result.heldDue = (result.heldDue ?? 0) + 1;
      continue;
    }
    const target = join(paths.dir, `${paths.name}.draining-${process.pid}-${now}-${randomUUID()}.jsonl`);
    try {
      withLock(paths.lock, locked => {
        if (!locked) throw Error("SPOOL_LOCK_BUSY");
        renameSync(seg.file, target);
      });
    } catch {
      result.requeueFailed = (result.requeueFailed ?? 0) + 1;
      continue;
    }
    try {
      utimesSync(target, 0, 0);
    } catch {}
    result.requeued++;
  }
  return result;
}

function claimFiles(paths: SpoolPaths, recovered: Set<string>, only?: string): string[] {
  const claimed: string[] = [];
  for (const { file } of eligibleClaims(paths)) {
    if (only && file !== only) continue;
    if (file.endsWith("-ready-requeue.jsonl")) {
      // Once this name changes, recovery must allow for a POST whose reply was lost.
      const acquired = join(paths.dir, `${paths.name}.draining-${process.pid}-${Date.now()}-${randomUUID()}.jsonl`);
      renameSync(file, acquired);
      claimed.push(acquired);
    } else {
      // Older requeue names may already have been used for an interrupted POST.
      recovered.add(file);
      claimed.push(file);
    }
  }
  if (only) return claimed;
  if (fileSize(paths.file) > 0) {
    const target = join(paths.dir, `${paths.name}.draining-${process.pid}-${Date.now()}.jsonl`);
    withLock(paths.lock, (locked) => {
      if (!locked) return;
      try {
        renameSync(paths.file, target);
        claimed.push(target);
      } catch {}
    });
  }
  return claimed;
}

function publishRequeue(paths: SpoolPaths, leftover: SpoolRecord[], refused = false): string | undefined {
  if (leftover.length === 0) return;
  const id = randomUUID().replace(/-/g, "");
  const pending = join(paths.dir, `${paths.name}.retained-pending-${id}.bin`);
  // Only untouched explicit HTTP refusals depend on knowing whether a drain has adopted them.
  const tag = leftover.some(row => isLegacyHttpReason(row.reason) && !isClientPending(row)) ? "-ready" : "";
  const target = join(paths.dir, refused ? `${paths.name}.refused-${id}.jsonl` : `${paths.name}.draining-${process.pid}-${Date.now()}-${id}${tag}-requeue.jsonl`);
  const fd = openSync(pending, "wx", 0o600);
  try {
    const bytes = serialize(leftover);
    if (writeSync(fd, bytes) !== Buffer.byteLength(bytes)) throw new Error("REQUEUE_SHORT_WRITE");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  // Mark the isolated file ready for adoption before publishing its name.
  utimesSync(pending, 0, 0);
  linkSync(pending, target);
  try { unlinkSync(pending); } catch {}
  return target;
}

function eligibleClaims(paths: SpoolPaths, now = Date.now()): ClaimFile[] {
  return listClaims(paths).filter((claim) => now - claim.mtimeMs > ORPHAN_CLAIM_MS);
}

// Re-submit bounded retained bodies to the same target. Time controls eligibility only.
export interface RetainedCursor {
  file: string;
  nextRow: number;
}

export async function confirmRetainedSpool(
  url: string, prove: (record: SpoolRecord) => Promise<DrainSendOutcome>,
  options: { dir?: string; cursor?: RetainedCursor; useSavedProgress?: boolean; ignoreBackoff?: boolean; guardPhysicalPath?: boolean; maxRecords?: number; deadlineMs?: number } = {},
): Promise<{ checked: number; released: number; cursor?: RetainedCursor; held?: boolean }> {
  const result = { checked: 0, released: 0, cursor: options.cursor, held: false };
  const paths = spoolPaths(url, options.dir);
  if (!spoolPolicy().enabled || !existsSync(paths.dir)) return result;
  const identity = options.guardPhysicalPath ? spoolDirectoryIdentity(paths.dir) : null;
  const sameDirectory = () => !options.guardPhysicalPath || (identity !== null && spoolDirectoryIdentity(paths.dir) === identity);
  if (!sameDirectory() || !tryLock(paths.drainLock, DRAIN_LOCK_STALE_MS)) return result;
  const now = Date.now(), until = now + (options.deadlineMs ?? 600);
  const limit = options.maxRecords ?? 8;
  try {
    const due = listSent(paths).filter(seg => seg.dueAt <= now).sort((a,b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
    const saved = options.useSavedProgress ? readSpoolStats(paths).retainedProgress : undefined;
    if (saved && !options.ignoreBackoff && saved.retryAfter > now) return result;
    const cursor = options.cursor ?? (saved && typeof saved.file === "string" && basename(saved.file) === saved.file &&
      Number.isSafeInteger(saved.nextRow) && saved.nextRow >= 0
      ? { file: join(paths.dir, saved.file), nextRow: saved.nextRow } : undefined);
    const next = cursor ? due.findIndex(seg => seg.file > cursor.file || (seg.file === cursor.file && cursor.nextRow > 0)) : 0;
    const ordered = next > 0 ? [...due.slice(next), ...due.slice(0,next)] : due;
    for (const seg of ordered) {
      if (result.checked >= limit || Date.now() > until) break;
      result.cursor = { file: seg.file, nextRow: 0 };
      if (!sameDirectory()) { result.held = true; break; }
      const bytes = readFileSync(seg.file);
      const { records, corrupt } = decodeDrainSource(bytes);
      if (corrupt || !records.length || records.some(rec => rec.bootId !== seg.bootId)) { result.held = true; continue; }
      const first = cursor?.file === seg.file ? Math.min(cursor.nextRow, records.length) : 0;
      const remaining = records.slice(0, first);
      let index = first;
      for (; index < records.length && result.checked < limit && Date.now() <= until; index++) {
        const rec = records[index]!;
        result.checked++;
        const proof = await prove(rec);
        if (typeof proof !== "object" || !("confirmed" in proof) || !sameDirectory()) remaining.push(rec);
      }
      // A permanently unconfirmed first row must not hide later rows or other files.
      const partial = index < records.length;
      const nextAfterCompaction = remaining.length;
      if (partial) result.cursor.nextRow = index;
      for (let i = index; i < records.length; i++) remaining.push(records[i]!);
      if (remaining.length === records.length) { result.held = true; continue; }
      const changed = withLock(paths.lock, locked => {
        if (!locked || !sameDirectory() || !readFileSync(seg.file).equals(bytes)) return false;
        if (remaining.length) rewriteLocked(paths, remaining, seg.file);
        else unlinkSync(seg.file);
        return true;
      });
      if (changed) {
        result.released += records.length - remaining.length;
        if (partial) result.cursor.nextRow = nextAfterCompaction;
      }
      else result.held = true;
    }
    return result;
  } catch { result.held = true; return result; }
  finally {
    if (sameDirectory()) {
      try {
        const cursor = result.cursor;
        if (options.useSavedProgress && cursor && (result.checked || result.held)) {
          withLock(paths.lock, locked => {
            if (locked) writeStats(paths, stats => {
              stats.retainedProgress = { file: basename(cursor.file), nextRow: cursor.nextRow,
                retryAfter: result.held && !result.released ? Date.now()+600_000 : 0 };
            });
          });
        }
      } finally { releaseLock(paths.drainLock); }
    }
  }
}

export function spoolHasDueRetained(url: string, dir?: string): boolean {
  const paths = spoolPaths(url, dir);
  const now = Date.now();
  if ((readSpoolStats(paths).retainedProgress?.retryAfter ?? 0) > now) return false;
  return listSent(paths).some(segment => segment.dueAt <= now);
}

export function spoolHasRecords(url: string, dir?: string): boolean {
  const paths = spoolPaths(url, dir);
  return fileSize(paths.file) > 0 || eligibleClaims(paths).length > 0;
}

export function drainInProgress(url: string, dir?: string): boolean {
  const paths = spoolPaths(url, dir);
  try {
    return Date.now() - statSync(paths.drainLock).mtimeMs < DRAIN_LOCK_STALE_MS;
  } catch {
    return false;
  }
}

function spoolDirectoryIdentity(path: string): string | null {
  try {
    const s = statSync(path, { bigint: true });
    return s.isDirectory() && s.ino !== 0n ? `${s.dev}:${s.ino}` : null;
  } catch { return null; }
}

export async function drainSpool(
  url: string,
  send: (record: SpoolRecord) => Promise<DrainSendOutcome>,
  options: { policy?: SpoolPolicy; dir?: string; maxRecords?: number; deadlineMs?: number; guardPhysicalPath?: boolean; claim?: string } = {},
): Promise<DrainResult> {
  const policy = options.policy ?? spoolPolicy();
  const result: DrainResult = { claimed: 0, delivered: 0, duplicates: 0, rejected: 0, expired: 0, corrupt: 0, unreadable: 0, remaining: 0 };
  if (!policy.enabled) return { ...result, skipped: "disabled" };
  const paths = spoolPaths(url, options.dir);
  if (!existsSync(paths.dir)) return { ...result, skipped: "empty" };
  const identity = options.guardPhysicalPath ? spoolDirectoryIdentity(paths.dir) : null;
  const sameDirectory = () => !options.guardPhysicalPath
    || (identity !== null && spoolDirectoryIdentity(paths.dir) === identity);
  const holdDirectory = () => ({ ...result, held: "directory-changed" as const, error: "directory-changed" });
  if (!sameDirectory()) return holdDirectory();
  try {
    ensureDir(paths.dir);
  } catch {}
  if (!tryLock(paths.drainLock, DRAIN_LOCK_STALE_MS)) return { ...result, skipped: "locked" };
  try {
    // Direct callers can select only a ready claim in this exact queue. Do not adopt
    // concurrent events that another session is still preparing to deliver.
    const recovered = new Set<string>();
    const records: SpoolRecord[] = [];
    const hold = (code: NonNullable<DrainResult["held"]>) => {
      result.held = code;
      result.error = code;
      writeStats(paths, (s) => {
        s.lastDrainAt = new Date().toISOString();
        s.lastDrainRemaining = result.remaining;
        s.lastDrainError = code;
        s.lastDrainUnreadable = result.unreadable;
      });
      return result;
    };
    let files: string[];
    try { files = claimFiles(paths, recovered, options.claim); }
    catch { result.unreadable++; return hold("source-invalid"); }
    if (files.length === 0) return { ...result, skipped: "empty" };
    for (const file of files) {
      try {
        const parsed = readDrainSource(file);
        for (const row of parsed.records) {
          if (recovered.has(file) && isLegacyHttpReason(row.reason)) row.legacyReplayUnconfirmed = true;
          records.push(row);
        }
        result.corrupt += parsed.corrupt;
      } catch { result.unreadable++; }
    }
    result.claimed = records.length;
    result.remaining = records.length;
    if (result.unreadable || result.corrupt) return hold("source-invalid");
    drainingClaims.set(paths.file, new Set(files));
    const bodies = new Map<string, string>();
    const stores = new Map<string, string>();
    for (const rec of records) {
      const key = qualifiedIdentity(rec)!;
      try {
        const body = canonicalBody(rec.body);
        if (bodies.has(key) && bodies.get(key) !== body) return hold("body-conflict");
        if (rec.storeId) {
          if (stores.has(key) && stores.get(key) !== rec.storeId) return hold("body-conflict");
          stores.set(key, rec.storeId);
        }
        bodies.set(key, body);
      } catch { result.corrupt++; return hold("source-invalid"); }
    }
    // A same-body ordinary row must never stand in for a retained replay:
    // ordinary delivery allows legacy replies without a replacement receipt.
    const protectedKeys = new Set(records.filter(rec => rec.bootId !== undefined || isClientPending(rec)).map(rec => qualifiedIdentity(rec)!));
    const seen = new Set<string>();
    const now = Date.now();
    const deadline = options.deadlineMs ? now + options.deadlineMs : Number.POSITIVE_INFINITY;
    const maxRecords = options.maxRecords ?? Number.POSITIVE_INFINITY;
    const leftover: SpoolRecord[] = [];
    const refused: SpoolRecord[] = [];
    let stopped = false;
    let processed = 0;
    for (const rec of records) {
      if (isExpired(rec, policy, now)) {
        result.expired++;
        continue;
      }
      const key = qualifiedIdentity(rec)!;
      if (seen.has(key) || (!rec.storeId && stores.has(key)) || (rec.bootId === undefined && !isClientPending(rec) && protectedKeys.has(key))) {
        result.duplicates++;
        continue;
      }
      seen.add(key);
      if (stopped || processed >= maxRecords || Date.now() > deadline) {
        leftover.push(rec);
        continue;
      }
      processed++;
      let outcome: DrainSendOutcome;
      try {
        outcome = await send(rec);
      } catch (err) {
        outcome = "retry";
        result.error = err instanceof Error ? err.message : String(err);
      }
      if (!sameDirectory()) {
        // The claim belongs to the original directory. Leave its bytes in
        // place and do not publish a retry or unlock the replacement.
        return holdDirectory();
      }
      if (outcome === "stop-before-send") {
        // The dispatcher closed before issuing this POST. Preserve its attempt history.
        stopped = true;
        leftover.push(rec);
        continue;
      }
      if (outcome === "state-binding-changed") {
        // Preserve the claimed bodies and attempt counters for a verified owner.
        return { ...result, held: outcome, error: outcome };
      }
      if (typeof outcome === "object") {
        if (("confirmed" in outcome ? outcome.confirmed : outcome.retained) === "delivered") result.delivered++;
        else result.duplicates++;
      } else if (outcome === "delivered" && !isClientPending(rec)) result.delivered++;
      else if (outcome === "duplicate" && !isClientPending(rec)) result.duplicates++;
      else if (outcome === "rejected" && rec.bootId === undefined) {
        // A refusal cannot prove that an earlier attempt was never accepted.
        // Preserve it for inspection and remove it from automatic retries.
        if (isClientPending(rec)) refused.push(rec);
        result.rejected++;
      }
      else {
        stopped = outcome !== "defer-record";
        leftover.push({ ...rec, attempts: (rec.attempts ?? 0) + 1 });
      }
    }
    result.remaining = leftover.length;
    try { publishRequeue(paths, refused, true); publishRequeue(paths, leftover); }
    catch {
      result.remaining = records.length;
      return hold("requeue-failed");
    }
    for (const file of files) {
      try {
        unlinkSync(file);
      } catch {}
    }
    writeStats(paths, (s) => {
      s.delivered += result.delivered;
      s.duplicates += result.duplicates;
      s.rejected += result.rejected;
      s.expired += result.expired;
      s.lastDrainAt = new Date().toISOString();
      s.lastDrainDelivered = result.delivered;
      s.lastDrainDuplicates = result.duplicates;
      s.lastDrainRejected = result.rejected;
      s.lastDrainRemaining = result.remaining;
      s.lastDrainUnreadable = result.unreadable;
      if (result.error) s.lastDrainError = result.error;
      else delete s.lastDrainError;
    });
    return result;
  } finally {
    drainingClaims.delete(paths.file);
    if (sameDirectory()) releaseLock(paths.drainLock);
  }
}

export function spoolSummary(url: string, options: { policy?: SpoolPolicy; dir?: string } = {}): SpoolSummary {
  const policy = options.policy ?? spoolPolicy();
  const paths = spoolPaths(url, options.dir);
  let records = 0;
  let bytes = 0;
  let oldestAt: string | null = null;
  let unreadable = 0;
  const noteError = (err: unknown) => {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") unreadable++;
  };
  try {
    readdirSync(paths.dir);
  } catch (err) {
    noteError(err);
  }
  const files = [paths.file, ...listClaims(paths).map((claim) => claim.file)];
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, "utf-8");
    } catch (err) {
      noteError(err);
      continue;
    }
    bytes += Buffer.byteLength(text);
    for (const rec of parseLines(text).records) {
      records++;
      if (!oldestAt || rec.spooledAt < oldestAt) oldestAt = rec.spooledAt;
    }
  }
  let retained = 0;
  let retainedBytes = 0;
  for (const seg of listSent(paths)) {
    try {
      const text = readFileSync(seg.file, "utf-8");
      retainedBytes += Buffer.byteLength(text);
      retained += parseLines(text).records.length;
    } catch {}
  }
  let refused = 0, heldRefusedBytes = 0;
  try {
    for (const file of refusedFiles(paths)) {
      const text = readFileSync(file, "utf8");
      refused += parseLines(text).records.length;
      heldRefusedBytes += Buffer.byteLength(text);
    }
  } catch (err) { noteError(err); }
  return {
    enabled: policy.enabled,
    path: paths.file,
    refused,
    refusedBytes: heldRefusedBytes,
    records,
    bytes,
    oldestAt,
    retained,
    retainedBytes,
    unreadable,
    maxBytes: policy.maxBytes,
    maxAgeHours: Math.round(policy.maxAgeMs / 3600_000),
    stats: readSpoolStats(paths),
  };
}
