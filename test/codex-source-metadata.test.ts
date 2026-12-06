import { seedCodexThreadIndex } from "./helpers/codex-index-fixture.js";
import * as lifecycleMutex from "../src/state/keyed-mutex.js";
import * as observationBarrier from "../src/state/observation-write.js";
import { NativeSourceLifecycle, NativeSourceShutdownError, isNativeSourceShutdown } from "../src/shutdown.js";
import { WorkerMutationLifecycle } from "../src/worker-lifecycle.js";
import { createWorkerRuntimeShutdown } from "../src/worker-runtime-shutdown.js";
import { managedShutdownBridge } from "../src/shutdown-bridge.js";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { createHash } from "node:crypto";
import { METADATA_DIGEST_VERSION, canonicalMetadataJson, metadataAuditDigest } from "../src/functions/metadata-audit-digest.js";
import { sessionLifecycleLockKey } from "../src/functions/session-lifecycle.js";
import { withKeyedLock } from "../src/state/keyed-mutex.js";
import { ObservationRecoveryBusyError, withObservationWrite, withObservationRecovery } from "../src/state/observation-write.js";
import { CodexMetadataOnlyError, initializeCodexSourceMetadata } from "../src/functions/codex-source-metadata.js";
import { initializeCodexSourceCapture, captureCodexSourceWindow } from "../src/functions/codex-source-capture.js";
import { discoverCodexSession } from "../src/functions/codex-source-discovery.js";
import { canonicalCodexCwd, codexSourceIdentityDigest } from "../src/functions/codex-source-identity.js";
import type { readCodexThreadIndex } from "../src/functions/codex-source-index.js";
import { readCodexWindow } from "../src/replay/codex-window.js";
import { StateKV, isDeletedObservation } from "../src/state/kv.js";
import { KV } from "../src/state/schema.js";
import { mockKV } from "./helpers/mocks.js";
import type { CompressedObservation } from "../src/types.js";
import type { Session } from "../src/types.js";

type IndexReader = typeof readCodexThreadIndex;
type Transport = "plain" | "zstd";
const scope = { project: "metadata-synthetic-project", sessionId: "metadata-synthetic-session" };
const oldPath = "sessions/rollout-metadata-old.jsonl";
const newPath = "archived_sessions/rollout-metadata-new.jsonl";
const agentId = "metadata-synthetic-owner";
const privateValue = "SYNTHETIC_PRIVATE_METADATA_VALUE";
const contentionMessage = "Metadata-only source reconciliation blocked by lock contention before session work; this request made no changes; existing pending state was not inspected";
const rejectionMessage = "Metadata-only source reconciliation rejected; no changes were requested";
const session: Session = {
  id: scope.sessionId, project: scope.project, agentId, cwd: "C:/synthetic-metadata",
  startedAt: "2026-01-01T00:00:00.000Z", status: "active", observationCount: 0,
};
const user = (id: string, second: number, text: string) => ({
  type: "response_item", timestamp: "2026-01-01T00:00:0" + second + ".000Z",
  payload: { type: "message", role: "user", id, content: [{ type: "input_text", text }] },
});

function fixtureKV() {
  const base = mockKV(), list = base.list;
  let uncertain = false;
  return Object.assign(base, {
    initializeObservationRecovery: vi.fn(async () => {}),
    requiresWriteRecovery: () => uncertain,
    markWriteRecoveryRequired: () => { uncertain = true; },
    flush: vi.fn(async () => {}),
    list: async <T>(group: string, options?: { includeDeleted?: boolean }): Promise<T[]> => {
      const rows = await list<T>(group);
      return group.startsWith("mem:obs:") && !options?.includeDeleted
        ? rows.filter(row => !isDeletedObservation(row)) : rows;
    },
  });
}

describe("metadata-only source relocation through the official initializer", () => {
  let parent: string, root: string, transport: Transport;
  let kv: ReturnType<typeof fixtureKV>, readIndex: Mock<IndexReader>;
  let shutdownSignal: AbortSignal | undefined;
  const managed = () => ({ sourceRoot: root, agentId, signal: shutdownSignal });
  const stored = () => kv.store.get(KV.sessions)!.get(scope.sessionId) as Session;
  const observationBucket = () => kv.store.get(KV.observations(scope.sessionId))!;
  const indexPage = (): Awaited<ReturnType<IndexReader>> => ({
    version: 5, checkedAt: "2026-01-01T00:00:09.000Z", nextAfterId: null,
    entries: [{ status: "candidate", sessionId: scope.sessionId, sourcePath: newPath,
      cwd: canonicalCodexCwd(session.cwd), source: "vscode", threadSource: "user",
      createdAt: session.startedAt, updatedAt: "2026-01-01T00:00:02.000Z", archived: true }],
  });
  const metadata = async (
    options: Record<string, unknown> = {}, reader: typeof readCodexWindow = readCodexWindow,
    index: IndexReader = readIndex, state: unknown = kv,
  ) => {
    const result = await initializeCodexSourceCapture(state as never,
      { ...scope, sourcePath: newPath, metadataOnly: true, dryRun: true, ...options } as never,
      managed(), reader, index);
    if (!("expectedVersion" in result) || typeof result.expectedVersion !== "string") throw Error("Synthetic metadata response lacks opaque version");
    return { ...result, expectedVersion: result.expectedVersion };
  };
  const apply = (expectedVersion: string, reader = readCodexWindow, index: IndexReader = readIndex, state: unknown = kv) =>
    metadata({ dryRun: false, expectedVersion, reason: "reviewed synthetic metadata relocation" }, reader, index, state);

  it.each(["voice_not_collected", "exec_not_collected", "inconsistent_voice_candidate"])("rejects %s before metadata-only inventory with existing state intact", async kind => {
    await seed();
    const before=structuredClone(kv.store), reader=vi.fn(async()=>{throw Error("SYNTHETIC_EXCLUDED_INVENTORY_OPENED");});
    const page=indexPage();
    if(kind==="inconsistent_voice_candidate") (page.entries[0] as any).threadSource="realtime_voice";
    else page.entries=[{status:"excluded",sessionId:scope.sessionId,reason:kind}];
    readIndex.mockResolvedValue(page);
    await expect(metadata({},reader as never)).rejects.toBeInstanceOf(CodexMetadataOnlyError);
    expect(readIndex).toHaveBeenCalled();expect(reader).not.toHaveBeenCalled();expect(kv.store).toEqual(before);
  });

  async function seed(format: Transport = "plain") {
    transport = format;
    if (format === "zstd") {
      await writeFile(join(root, oldPath + ".zst"), zstdCompressSync(await readFile(join(root, oldPath))));
      await rm(join(root, oldPath));
    }
    const input = { ...scope, sourcePath: oldPath, dryRun: true };
    const preview = await initializeCodexSourceCapture(kv as never, input, managed());
    await initializeCodexSourceCapture(kv as never, {
      ...input, dryRun: false, expectedVersion: preview.expectedVersion, reason: "seed real synthetic checkpoint",
    }, managed());
    await captureCodexSourceWindow(kv as never, scope, managed(), { publish: async () => {} });
    const row = stored(), state = row.codexNativeCapture!;
    expect(state.cursor!.byteOffset).toBe(state.snapshotBytes); expect(state.status).toBe("caught_up");
    await kv.set(KV.sessions, scope.sessionId, {
      ...row, status: "completed", endedAt: "2026-01-01T01:00:00.000Z",
      lastActivityAt: "2026-01-01T00:00:02.000Z", model: privateValue, summary: privateValue,
      semanticGraphStatus: "complete", semanticGraphCompletionVersion: 1,
      semanticGraphAnalyzer: privateValue, semanticGraphThroughObservationId: "synthetic-graph-anchor",
      codexNativeCapture: { ...state, status: "unknown", issue: "native_source_missing", indexPending: true,
        lastFailure: { reason: "native_source_missing", observedAt: "2026-01-01T00:00:03.000Z" } },
      futureMetadata: { privateValue },
    } as Session);
    kv.flush.mockClear();
  }
  async function relocate(next: Transport = transport) {
    const source = await readFile(join(root, oldPath + (transport === "zstd" ? ".zst" : "")));
    const logical = transport === "zstd" ? zstdDecompressSync(source) : source;
    await writeFile(join(root, newPath + (next === "zstd" ? ".zst" : "")),
      next === "zstd" ? zstdCompressSync(logical) : logical);
    await rm(join(root, oldPath + (transport === "zstd" ? ".zst" : "")));
    transport = next;
  }
  function watchWrites() {
    return { set: vi.spyOn(kv, "set"), update: vi.spyOn(kv, "update"),
      delete: vi.spyOn(kv, "delete"), flush: kv.flush };
  }
  function noWrites(writes: ReturnType<typeof watchWrites>) {
    expect(writes.set).not.toHaveBeenCalled(); expect(writes.update).not.toHaveBeenCalled();
    expect(writes.delete).not.toHaveBeenCalled(); expect(writes.flush).not.toHaveBeenCalled();
  }
  function safe(result: unknown) {
    const text = JSON.stringify(result);
    for (const value of [privateValue, root, oldPath, newPath]) expect(text).not.toContain(value);
    expect(text).not.toMatch(/"(?:sourcePath|fileIdentity|anchor|parser|sourceHolds|unresolvedCaptures|observationId|narrative|cwd)"\s*:/);
    expect(Object.keys(result as object).every(key => [
      "metadataOnly", "expectedVersion", "sessionId", "adopt", "missing", "sourceHoldCount",
      "unresolvedCaptureCount", "excluded", "dryRun", "initialized", "metadataUpdated",
    ].includes(key))).toBe(true);
    expect(result).toMatchObject({ metadataOnly: true, sessionId: scope.sessionId,
      adopt: 0, missing: 0, sourceHoldCount: 0, unresolvedCaptureCount: 0 });
  }
  async function rejected(action: () => Promise<unknown>, code = "metadata_only_rejected") {
    let failure: unknown;
    try { await action(); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error); expect(failure).toMatchObject({ code });
    for (const value of [privateValue, root, oldPath, newPath]) expect((failure as Error).message).not.toContain(value);
  }
  beforeEach(async () => {
    shutdownSignal = undefined;
    parent = await realpath(tmpdir()); root = await mkdtemp(join(parent, "codex-metadata-"));
    await mkdir(join(root, "sessions")); await mkdir(join(root, "archived_sessions"));
    await writeFile(join(root, oldPath), [
      { type: "session_meta", payload: { id: scope.sessionId, source: "vscode", cwd: session.cwd, timestamp: session.startedAt } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "synthetic-metadata-turn" } },
      user("synthetic-one", 1, "synthetic user one"), user("synthetic-two", 2, "synthetic user two"),
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    seedCodexThreadIndex(root, session, oldPath);
    kv = fixtureKV(); await kv.set(KV.sessions, scope.sessionId, structuredClone(session));
    readIndex = vi.fn<IndexReader>(async () => indexPage());
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    const actual = await realpath(root);
    if (!actual.startsWith(parent + sep)) throw Error("Synthetic cleanup escaped owned parent");
    await rm(actual, { recursive: true });
  });

  it.each([["plain", "plain"], ["zstd", "zstd"], ["plain", "zstd"], ["zstd", "plain"]] as const)(
    "previews and applies %s to %s at real committed EOF with only allowed deltas", async (oldFormat, newFormat) => {
      await seed(oldFormat); await relocate(newFormat);
      const before = structuredClone(kv.store), original = structuredClone(stored()), writes = watchWrites();
      const preview = await metadata();
      safe(preview); expect(preview).toMatchObject({ dryRun: true, excluded: 0 });
      expect(preview.expectedVersion).toMatch(/^[a-f0-9]{64}$/); noWrites(writes); expect(kv.store).toEqual(before);
      const result = await apply(preview.expectedVersion);
      safe(result); expect(result).toMatchObject({ dryRun: false, initialized: true });
      const after = structuredClone(stored()), state = after.codexNativeCapture!, old = original.codexNativeCapture!;
      expect(state.source).toEqual({ ...old.source, relativePath: newPath });
      expect(state.cursor).toEqual({ ...old.cursor, fileIdentity: state.cursor!.fileIdentity });
      expect(state.cursor!.fileIdentity).not.toBe(old.cursor!.fileIdentity);
      expect(state.status).toBe("caught_up"); expect(state.snapshotBytes).toBe(old.cursor!.byteOffset);
      expect(state.checkedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/); expect(after.updatedAt).toBe(state.checkedAt);
      expect(state).not.toHaveProperty("issue"); expect(state).not.toHaveProperty("cursorDiagnostic");
      expect(state).not.toHaveProperty("lastFailure");
      after.updatedAt = original.updatedAt;
      after.codexNativeCapture = { ...state, source: old.source, cursor: old.cursor, status: old.status,
        snapshotBytes: old.snapshotBytes, checkedAt: old.checkedAt, issue: old.issue, lastFailure: old.lastFailure };
      if (!Object.hasOwn(old, "checkedAt")) delete after.codexNativeCapture.checkedAt;
      if (!Object.hasOwn(old, "cursorDiagnostic")) delete after.codexNativeCapture.cursorDiagnostic;
      expect(after).toEqual(original);
      for (const [group, rows] of before) {
        if (group !== KV.sessions && !group.startsWith("mem:audit")) expect(kv.store.get(group)).toEqual(rows);
      }
      expect(writes.set.mock.calls.filter(([group, , value]) => group === KV.sessions &&
        !(value as Session)?.codexNativeCapture?.metadataIntent)).toHaveLength(1);
      expect(writes.set.mock.calls.every(([group]) => group === KV.sessions || group.startsWith("mem:audit"))).toBe(true);
      expect(writes.update).not.toHaveBeenCalled(); expect(writes.delete).not.toHaveBeenCalled();
      expect(writes.flush.mock.calls.length).toBeGreaterThanOrEqual(1);
      for (const [, options] of readIndex.mock.calls) expect(options).toMatchObject({
        sessionId: scope.sessionId, limit: 1, metadataOnly: true,
      });
    });

  it.each(["preserve", "sorted"] as const)("binds versioned audit to the %s JSON state roundtrip", async order => {
    await seed(); await relocate();
    const reorder = (value: unknown): unknown => Array.isArray(value) ? value.map(reorder) :
      value !== null && typeof value === "object" ? Object.fromEntries(
        (order === "sorted" ? Object.keys(value).sort() : Object.keys(value))
          .map(key => [key, reorder((value as Record<string, unknown>)[key])])) : value;
    const round = <T>(value: T): T => value === undefined ? value :
      JSON.parse(JSON.stringify(reorder(value))) as T;
    const state = Object.assign({}, kv, {
      get: async <T>(group: string, key: string): Promise<T | null> => round(await kv.get<T>(group, key)),
      set: async <T>(group: string, key: string, value: T): Promise<T> => round(await kv.set(group, key, round(value))),
      list: async <T>(group: string, options?: { includeDeleted?: boolean }): Promise<T[]> => round(await kv.list<T>(group, options)),
    });
    const before = (await state.get<Session>(KV.sessions, scope.sessionId))!.codexNativeCapture!;
    const oldAudit = new Map([...kv.store].filter(([group]) => group.startsWith("mem:audit"))
      .map(([group, rows]) => [group, structuredClone(rows)]));
    const preview = await metadata({}, readCodexWindow, readIndex, state);
    const result = await apply(preview.expectedVersion, readCodexWindow, readIndex, state);
    safe(result);
    const after = (await state.get<Session>(KV.sessions, scope.sessionId))!.codexNativeCapture!;
    const rows = [...kv.store].filter(([group]) => group.startsWith("mem:audit"))
      .flatMap(([, entries]) => [...entries.values()]) as Array<{ details?: Record<string, unknown> }>;
    const audit = rows.filter(row => row.details?.metadataDigestVersion === METADATA_DIGEST_VERSION);
    expect(audit).toHaveLength(1);
    expect(audit[0].details).toMatchObject({ metadataDigestVersion: "canonical-json-v1",
      previousMetadataDigest: metadataAuditDigest(before), nextMetadataDigest: metadataAuditDigest(after) });
    for (const [group, entries] of oldAudit) for (const [key, value] of entries)
      expect(kv.store.get(group)!.get(key)).toEqual(value);
  });

  it("clears only a complete typed file_identity diagnostic", async () => {
    await seed(); await relocate();
    const state = stored().codexNativeCapture!;
    state.issue = "native_source_cursor_invalid"; state.status = "reconcile_required";
    state.cursorDiagnostic = { reason: "file_identity", expectedDigest: createHash("sha256").update(JSON.stringify(state.cursor!.fileIdentity)).digest("hex"),
      observedDigest: "b".repeat(64), snapshotBytes: state.snapshotBytes! };
    state.lastFailure = { reason: "native_source_cursor_invalid_file_identity", observedAt: "2026-01-01T00:00:03.000Z" };
    const preview = await metadata(); await apply(preview.expectedVersion);
    expect(stored().codexNativeCapture).not.toHaveProperty("cursorDiagnostic");
  });
  it.each([
    ["sourceHolds-null", "sourceHolds", null], ["sourceHolds-object", "sourceHolds", {}],
    ["sourceHolds-string", "sourceHolds", ""], ["unresolved-null", "unresolvedCaptures", null],
    ["unresolved-object", "unresolvedCaptures", {}], ["unresolved-string", "unresolvedCaptures", ""],
    ["holds-present", "sourceHolds", [{ reason: "unmatched_user_display" }]],
    ["unresolved-present", "unresolvedCaptures", [{ observationId: privateValue, fingerprint: "c".repeat(64) }]],
    ["record-diagnostic", "recordDiagnostic", {}], ["read-budget", "readBudget", {}],
    ["read-budget-reason", "readBudgetReason", "elapsed_time"], ["unrelated-issue", "issue", "native_source_read_failed"],
    ["unrelated-failure", "lastFailure", { reason: "native_capture_rpc_failed", observedAt: "2026-01-01T00:00:03.000Z" }],
    ["untyped-diagnostic", "cursorDiagnostic", { reason: "file_identity" }],
    ["bad-diagnostic-digest", "cursorDiagnostic", { reason: "file_identity", expectedDigest: privateValue, observedDigest: "b".repeat(64), snapshotBytes: 1 }],
    ["wrong-diagnostic", "cursorDiagnostic", { reason: "parser", expectedDigest: "a".repeat(64), observedDigest: "b".repeat(64), snapshotBytes: 1 }],
  ] as const)("rejects unsafe saved metadata %s before audit or session write", async (_name, field, value) => {
    await seed(); await relocate();
    (stored().codexNativeCapture as unknown as Record<string, unknown>)[field] = structuredClone(value);
    const before = structuredClone(kv.store), writes = watchWrites();
    await rejected(() => metadata()); noWrites(writes); expect(kv.store).toEqual(before);
  });
  it.each([
    ["sourceIdentity", "0".repeat(64)], ["anchor", "0".repeat(64)], ["byteOffset", -1],
    ["ordinal", Number.MAX_SAFE_INTEGER + 1], ["version", 2], ["fileIdentity", ""],
    ["fileIdentity", "7:9007199254740993"], ["fileIdentity", 'zstd:["C:/wrong/rollout.jsonl.zst",1,2,3,4]'],
    ["parser", { normalUserSeen: true }],
  ] as const)("rejects invalid old cursor %s without resetting it", async (field, value) => {
    await seed(); await relocate();
    (stored().codexNativeCapture!.cursor as unknown as Record<string, unknown>)[field] = structuredClone(value);
    const before = structuredClone(kv.store), writes = watchWrites();
    await rejected(() => metadata()); noWrites(writes); expect(kv.store).toEqual(before);
  });
  it.each(["source", "cwd", "createdAt", "fork", "continuation"] as const)(
    "rejects semantic source change %s even with a recomputed stored digest", async field => {
      await seed(); await relocate(); const state = stored().codexNativeCapture!;
      Object.assign(state.source, field === "source" ? { source: "cli" } : field === "cwd" ? { cwd: "C:/other" } :
        field === "createdAt" ? { createdAt: "2026-01-01T00:00:00.001Z" } :
        field === "fork" ? { fork: { parentSessionId: "other-parent", endOrdinalExclusive: 1, endByteOffset: 1 } } :
        { continuation: { endOrdinalExclusive: 1, endByteOffset: 1, sourcePath: "sessions/rollout-other.jsonl" } });
      state.cursor!.sourceIdentity = codexSourceIdentityDigest(state.source);
      const writes = watchWrites(); await rejected(() => metadata()); noWrites(writes);
    });
  it.each(["adopt", "missing", "raw", "repair"] as const)("rejects canonical %s instead of recovering observations", async kind => {
    await seed(); await relocate();
    const [id, value] = [...observationBucket()][0] as [string, Record<string, unknown>];
    if (kind === "missing") observationBucket().delete(id);
    else if (kind === "raw") observationBucket().set("raw-extra", { id: "raw-extra", sessionId: scope.sessionId,
      timestamp: "2026-01-01T00:00:01.000Z", hookType: "prompt_submit", userPrompt: "synthetic user one",
      raw: { privateValue }, agentId, origin: { channel: "user", capturedAt: "2026-01-01T00:00:01.000Z" } });
    else { const row = { ...value }; delete row.codexSource;
      if (kind === "repair") row.narrative = String(row.narrative) + "\n";
      observationBucket().set(id, row);
    }
    const before = structuredClone(kv.store), writes = watchWrites();
    await rejected(() => metadata()); noWrites(writes); expect(kv.store).toEqual(before);
  });
  it.each(["reconcileDuplicates", "retainUnmatched", "reviewSourceHolds", "reconcileSourceCwd"] as const)(
    "refuses metadata-only with %s enabled", async flag => {
      await seed(); await relocate(); const writes = watchWrites();
      await rejected(() => metadata({ [flag]: true })); noWrites(writes);
    });

  it("preserves explicitly empty hold and unresolved arrays without inventing repairs", async () => {
    await seed(); await relocate();
    stored().codexNativeCapture!.sourceHolds = []; stored().codexNativeCapture!.unresolvedCaptures = [];
    const preview = await metadata(); await apply(preview.expectedVersion);
    expect(stored().codexNativeCapture).toMatchObject({ sourceHolds: [], unresolvedCaptures: [] });
  });
  it.each(["owner", "project", "session", "wildcard"] as const)("rejects exact scope mismatch %s before writes", async kind => {
    await seed(); await relocate();
    if (kind === "owner") stored().agentId = "different-owner";
    if (kind === "project") stored().project = "different-project";
    const options = kind === "session" ? { sessionId: "different-session" } : kind === "wildcard" ? { project: "*" } : {};
    const writes = watchWrites(); await rejected(() => metadata(options)); noWrites(writes);
  });
  it.each(["missing", "partial", "scope", "cwd"] as const)("rejects exact index %s before writes", async kind => {
    await seed(); await relocate(); const page = indexPage();
    if (kind === "missing") page.entries = [];
    if (kind === "partial") page.nextAfterId = "more";
    if (page.entries[0]?.status === "candidate") {
      if (kind === "scope") page.entries[0].sessionId = "other-session";
      if (kind === "cwd") page.entries[0].cwd = canonicalCodexCwd("C:/other");
    }
    const index: IndexReader = async () => page, writes = watchWrites();
    await rejected(() => metadata({}, readCodexWindow, index)); noWrites(writes);
  });
  it.each(["byteOffset", "ordinal", "parser"] as const)("rejects a well-typed but different logical checkpoint %s", async field => {
    await seed(); await relocate(); const cursor = stored().codexNativeCapture!.cursor!;
    if (field === "byteOffset") cursor.byteOffset--;
    if (field === "ordinal") cursor.ordinal++;
    if (field === "parser") cursor.parser.normalUserSeen = !cursor.parser.normalUserSeen;
    const writes = watchWrites(); await rejected(() => metadata()); noWrites(writes);
  });

  it("rejects a non-string session ID before constructing its lock key", async () => {
    const writes = watchWrites();
    await expect(metadata({ sessionId: { toString: 1 } })).rejects.toMatchObject({ code: "metadata_only_rejected" });
    noWrites(writes);
  });

  it("rejects a stale preview before audit, session write or flush", async () => {
    await seed(); await relocate(); const preview = await metadata(); stored().model = "changed canonical metadata";
    const before = structuredClone(kv.store), writes = watchWrites();
    await rejected(() => apply(preview.expectedVersion)); noWrites(writes); expect(kv.store).toEqual(before);
  });
  it("rejects an in-place index race with an independent snapshot", async () => {
    await seed(); await relocate(); const preview = await metadata(); const shared = indexPage(); let calls = 0;
    const racing: IndexReader = async () => {
      if (++calls === 2 && shared.entries[0].status === "candidate") shared.entries[0].updatedAt = "2026-01-01T00:00:04.000Z";
      return shared;
    };
    const writes = watchWrites(); await rejected(() => apply(preview.expectedVersion, readCodexWindow, racing)); noWrites(writes);
  });
  it.each(["session", "observation", "exclusion"] as const)("rejects %s mutation during the second full scan", async target => {
    await seed(); await relocate(); let calls = 0, armed = false, triggered = false;
    const reader: typeof readCodexWindow = async input => {
      const result = await readCodexWindow(input);
      if (armed && ++calls === 2) {
        triggered = true;
        if (target === "session") stored().model = "concurrent value retained";
        else if (target === "observation") (observationBucket().values().next().value as Record<string, unknown>).facts = ["concurrent fact retained"];
        else kv.store.set(KV.codexCaptureExclusions, new Map([["synthetic-race", { id: "synthetic-race", sessionId: scope.sessionId, project: scope.project }]]));
      }
      return result;
    };
    const preview = await metadata({}, reader); armed = true; calls = 0;
    const writes = watchWrites(); await rejected(() => apply(preview.expectedVersion, reader));
    expect(triggered).toBe(true); expect(calls).toBe(2); noWrites(writes);
  });
  it("rejects source append between full passes instead of advancing a cursor", async () => {
    await seed(); await relocate(); let calls = 0, armed = false, triggered = false;
    const reader: typeof readCodexWindow = async input => {
      const result = await readCodexWindow(input);
      if (armed && ++calls === 1) {
        triggered = true;
        await appendFile(join(root, newPath), JSON.stringify(user("extra", 3, "new source content")) + "\n");
      }
      return result;
    };
    const preview = await metadata({}, reader); armed = true; calls = 0;
    const before = structuredClone(kv.store), writes = watchWrites();
    await rejected(() => apply(preview.expectedVersion, reader));
    expect(triggered).toBe(true); expect(calls).toBe(2); noWrites(writes); expect(kv.store).toEqual(before);
  });
  it("finishes every reader wrapper before the first audit write", async () => {
    await seed(); await relocate(); let calls = 0, armed = false, triggered = false;
    const reader: typeof readCodexWindow = async input => {
      const result = await readCodexWindow(input);
      if (armed && ++calls === 2) { triggered = true; throw Error(privateValue + root); }
      return result;
    };
    const preview = await metadata({}, reader); armed = true; calls = 0;
    const before = structuredClone(kv.store), writes = watchWrites();
    await rejected(() => apply(preview.expectedVersion, reader));
    expect(triggered).toBe(true); expect(calls).toBe(2); noWrites(writes); expect(kv.store).toEqual(before);
  });
  it.each(["audit-before", "audit-after", "session-before", "session-after", "flush"] as const)(
    "reports unknown without rollback or retry after %s failure", async fault => {
      await seed(); await relocate(); const preview = await metadata(), originalSet = kv.set; let attempts = 0;
      const writes = watchWrites();
      writes.set.mockImplementation(async <T>(group: string, key: string, value: T): Promise<T> => {
        const target = fault.startsWith("audit") ? group.startsWith("mem:audit") && group !== KV.auditMonths : group === KV.sessions;
        if (fault !== "flush" && target) {
          if (group === KV.sessions) kv.markWriteRecoveryRequired();
          attempts++; if (fault.endsWith("after")) await originalSet(group, key, value);
          throw Error(privateValue + root);
        }
        return originalSet(group, key, value);
      });
      if (fault === "flush") kv.flush.mockRejectedValueOnce(Error(privateValue + root));
      await rejected(() => apply(preview.expectedVersion), "metadata_only_unknown");
      expect(kv.requiresWriteRecovery()).toBe(true);
      const attemptCount = writes.set.mock.calls.length;
      await rejected(() => apply(preview.expectedVersion));
      expect(writes.set.mock.calls.length).toBe(attemptCount);
      if (fault !== "flush") expect(attempts).toBe(1);
      expect(writes.set.mock.calls.filter(([group]) => group === KV.observations(scope.sessionId))).toHaveLength(0);
      expect(writes.set.mock.calls.filter(([group, , value]) => group === KV.sessions &&
        (value as Session)?.codexNativeCapture?.source.relativePath === newPath).length).toBeLessThanOrEqual(1);
      expect(writes.update).not.toHaveBeenCalled(); expect(writes.delete).not.toHaveBeenCalled();
      if (fault.startsWith("audit")) expect(stored().codexNativeCapture!.metadataIntent).toBeDefined();
    });
  it("releases the exclusive writer barrier before taking the audit month mutex", async () => {
    await seed(); await relocate(); const preview = await metadata(), originalSet = kv.set;
    let releaseAudit!: () => void, acquired!: () => void, cancel = false;
    const ready = new Promise<void>(resolve => { acquired = resolve; });
    const release = new Promise<void>(resolve => { releaseAudit = resolve; });
    const competing = withKeyedLock(KV.auditMonths, async () => {
      acquired(); await release;
      if (!cancel) await withObservationWrite(() => kv.set(KV.auditMonths, "index", { months: [] }));
    });
    await ready;
    const writes = watchWrites();
    writes.set.mockImplementation(async <T>(group: string, key: string, value: T): Promise<T> => {
      if (group === KV.sessions) releaseAudit();
      return originalSet(group, key, value);
    });
    const running = apply(preview.expectedVersion);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        running,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error("Synthetic audit lock timeout")), 2000); }),
      ]);
      safe(result); expect(result).toMatchObject({ initialized: true, metadataOnly: true });
    } finally {
      if (timer) clearTimeout(timer);
      cancel = true; releaseAudit();
      await Promise.allSettled([competing, running]);
    }
  });

  it("rejects a busy lifecycle mutex before any metadata write instead of deadlocking its normal writer", async () => {
    await seed(); await relocate(); const preview = await metadata(), writes = watchWrites();
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const competing = withKeyedLock(sessionLifecycleLockKey(scope.sessionId), async () => {
      entered(); await held;
      await withObservationWrite(async () => {});
    });
    await ready; const running = apply(preview.expectedVersion);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await rejected(() => Promise.race([
        running,
        new Promise<never>((_, fail) => { timer = setTimeout(() => fail(Error("Synthetic lifecycle lock timeout")), 1000); }),
      ]));
      noWrites(writes);
    } finally {
      if (timer) clearTimeout(timer);
      release(); await Promise.allSettled([running, competing]);
    }
  });
  it.each(["metadata-lock", "session-lock", "writer-barrier", "reentrant-writer"] as const)(
    "distinguishes initial %s contention after only a non-mutating scope check", async kind => {
      await seed(); await relocate(); const preview = await metadata();
      const before = structuredClone(kv.store), writes = watchWrites(), get = vi.spyOn(kv, "get");
      readIndex.mockClear(); kv.initializeObservationRecovery.mockClear();
      const attempt = () => apply(preview.expectedVersion);
      const hold = kind === "metadata-lock" ? () => withKeyedLock(`codex-source-metadata:${scope.sessionId}`, attempt)
        : kind === "session-lock" ? () => withKeyedLock(sessionLifecycleLockKey(scope.sessionId), attempt)
        : kind === "writer-barrier" ? () => withObservationRecovery(attempt) : () => withObservationWrite(attempt);
      await expect(hold()).rejects.toMatchObject({ code: "metadata_only_rejected", message: contentionMessage });
      noWrites(writes); expect(kv.store).toEqual(before); expect(get.mock.calls).toEqual([[KV.sessions, scope.sessionId]]);
      expect(readIndex).not.toHaveBeenCalled(); expect(kv.initializeObservationRecovery).not.toHaveBeenCalled();
      expect(kv.requiresWriteRecovery()).toBe(false);
    });
  it.each(["session-lock", "writer-barrier"] as const)(
    "waits for a real %s during preview while apply rejects before session work", async kind => {
      await seed(); await relocate(); const preview = await metadata(), before = structuredClone(kv.store), writes = watchWrites();
      let ready!: () => void, release!: () => void, requested!: () => void;
      const entered = new Promise<void>(resolve => { ready = resolve; });
      const held = new Promise<void>(resolve => { release = resolve; });
      const waiting = new Promise<void>(resolve => { requested = resolve; });
      const competing = kind === "session-lock"
        ? withKeyedLock(sessionLifecycleLockKey(scope.sessionId), async () => { ready(); await held; })
        : withObservationRecovery(async () => { ready(); await held; });
      let running: Promise<unknown> | undefined, settled = false;
      try {
        await entered;
        await expect(apply(preview.expectedVersion)).rejects.toMatchObject({ code: "metadata_only_rejected", message: contentionMessage });
        noWrites(writes); expect(kv.store).toEqual(before);
        const get = vi.spyOn(kv, "get"); readIndex.mockClear(); kv.initializeObservationRecovery.mockClear();
        if (kind === "session-lock") {
          const lock = lifecycleMutex.withKeyedLock;
          vi.spyOn(lifecycleMutex, "withKeyedLock").mockImplementation(<T>(key: string, work: () => Promise<T>) => {
            const result = lock(key, work);
            if (key === sessionLifecycleLockKey(scope.sessionId)) requested();
            return result;
          });
        } else {
          const write = observationBarrier.withObservationWrite;
          vi.spyOn(observationBarrier, "withObservationWrite").mockImplementation(<T>(work: () => Promise<T>) => {
            const result = write(work); requested(); return result;
          });
        }
        running = metadata().then(value => { settled = true; return value; }, error => { settled = true; throw error; });
        await Promise.race([waiting, running.then(() => { throw Error("Synthetic preview settled before its lock wait"); })]);
        expect(settled).toBe(false); expect(get).not.toHaveBeenCalled(); expect(readIndex).not.toHaveBeenCalled();
        expect(kv.initializeObservationRecovery).not.toHaveBeenCalled(); noWrites(writes); expect(kv.store).toEqual(before);
        release(); await competing;
        const result = await running;
        expect(result).toMatchObject({ dryRun: true, metadataOnly: true, expectedVersion: preview.expectedVersion });
        safe(result); expect(settled).toBe(true); noWrites(writes); expect(kv.store).toEqual(before);
        expect(kv.requiresWriteRecovery()).toBe(false);
      } finally { release(); await Promise.allSettled([competing, running]); }
    });
  it("does not imply retry safety when the outer lock masks an existing pending intent", async () => {
    await seed(); await relocate();
    (stored().codexNativeCapture as unknown as Record<string, unknown>).metadataIntent = { unreviewed: privateValue };
    const before = structuredClone(kv.store), writes = watchWrites(), get = vi.spyOn(kv, "get");
    await expect(withKeyedLock(`codex-source-metadata:${scope.sessionId}`, () => metadata()))
      .rejects.toMatchObject({ code: "metadata_only_rejected", message: contentionMessage, pendingVersion: undefined });
    expect(contentionMessage).not.toMatch(/safe to retry|retry after/i);
    expect(get.mock.calls).toEqual([[KV.sessions, scope.sessionId]]); noWrites(writes); expect(kv.store).toEqual(before);
    await expect(metadata()).rejects.toMatchObject({ code: "metadata_only_unknown" });
    noWrites(writes); expect(kv.store).toEqual(before);
  });
  it.each(["metadata-lock", "session-lock", "writer-barrier"] as const)(
    "keeps foreign-project %s contention indistinguishable from ordinary rejection", async kind => {
      await seed(); await relocate(); const preview = await metadata();
      const before = structuredClone(kv.store), writes = watchWrites();
      const attempt = () => metadata({ project: "foreign-synthetic-project", dryRun: false,
        expectedVersion: preview.expectedVersion, reason: "synthetic foreign contention" });
      const held = kind === "metadata-lock" ? () => withKeyedLock(`codex-source-metadata:${scope.sessionId}`, attempt)
        : kind === "session-lock" ? () => withKeyedLock(sessionLifecycleLockKey(scope.sessionId), attempt)
        : () => withObservationRecovery(attempt);
      await expect(held()).rejects.toMatchObject({ code: "metadata_only_rejected", message: rejectionMessage });
      noWrites(writes); expect(kv.store).toEqual(before);
    });
  it.each(["agent", "session", "missing", "ambient", "cwd", "read-failed", "malformed-scope"] as const)(
    "keeps unconfirmed %s ownership at an outer lock a generic rejection", async fault => {
      await seed(); await relocate();
      if (fault === "agent") stored().agentId = "foreign-synthetic-agent";
      if (fault === "session") stored().id = "foreign-synthetic-session";
      if (fault === "missing") kv.store.get(KV.sessions)!.delete(scope.sessionId);
      if (fault === "ambient") stored().captureExcluded = true;
      if (fault === "cwd") stored().cwd = 42 as never;
      const before = structuredClone(kv.store), writes = watchWrites(), get = vi.spyOn(kv, "get");
      if (fault === "read-failed") get.mockRejectedValueOnce(new ObservationRecoveryBusyError());
      await expect(withKeyedLock(`codex-source-metadata:${scope.sessionId}`, () =>
        metadata(fault === "malformed-scope" ? { project: "*" } : {})))
        .rejects.toMatchObject({ code: "metadata_only_rejected", message: rejectionMessage });
      if (fault === "malformed-scope") expect(get).not.toHaveBeenCalled();
      else expect(get.mock.calls).toEqual([[KV.sessions, scope.sessionId]]);
      noWrites(writes); expect(kv.store).toEqual(before); expect(kv.requiresWriteRecovery()).toBe(false);
    });
  it.each(["typed-busy", "busy-code", "generic", "forged-metadata-contention"] as const)(
    "keeps %s from inside initial session work a sanitized non-lock rejection", async kind => {
      await seed(); await relocate(); const preview = await metadata();
      const failure = kind === "typed-busy" ? new ObservationRecoveryBusyError()
        : kind === "busy-code" ? Object.assign(Error(privateValue + root), { code: "observation_recovery_busy" })
        : kind === "forged-metadata-contention" ? new CodexMetadataOnlyError(false, undefined, false, true)
        : Error(privateValue + root);
      const reader = vi.fn<IndexReader>(async () => { throw failure; });
      const before = structuredClone(kv.store), writes = watchWrites();
      await expect(apply(preview.expectedVersion, readCodexWindow, reader))
        .rejects.toMatchObject({ code: "metadata_only_rejected", message: rejectionMessage });
      expect(reader).toHaveBeenCalledOnce(); noWrites(writes); expect(kv.store).toEqual(before);
      expect(kv.requiresWriteRecovery()).toBe(false);
    });
  it("does not classify a busy error from the first set guard as initial gate contention", async () => {
    await seed(); await relocate(); const preview = await metadata(), before = structuredClone(kv.store);
    const writes = watchWrites(), get = vi.spyOn(kv, "get");
    writes.set.mockImplementationOnce(async () => { get.mockClear(); throw new ObservationRecoveryBusyError(); });
    await expect(apply(preview.expectedVersion))
      .rejects.toMatchObject({ code: "metadata_only_rejected", message: rejectionMessage });
    expect(writes.set).toHaveBeenCalledOnce(); expect(writes.flush).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(kv.requiresWriteRecovery()).toBe(false); expect(kv.store).toEqual(before);
  });
  it("does not classify a typed busy error before the initial gate attempt as contention", async () => {
    await seed(); await relocate(); const preview = await metadata(), before = structuredClone(kv.store), writes = watchWrites();
    const input = { ...scope, sourcePath: newPath, metadataOnly: true, dryRun: false, expectedVersion: preview.expectedVersion,
      get reason(): string { throw new ObservationRecoveryBusyError(); } };
    await expect(initializeCodexSourceMetadata(kv as never, input, managed(), readCodexWindow, readIndex))
      .rejects.toMatchObject({ code: "metadata_only_rejected", message: rejectionMessage });
    noWrites(writes); expect(kv.store).toEqual(before);
  });
  it("preserves unknown outcome and pending intent for busy errors after intent write", async () => {
    await seed(); await relocate(); const preview = await metadata(), writes = watchWrites(), get = vi.spyOn(kv, "get");
    writes.flush.mockImplementationOnce(async () => { get.mockClear(); throw new ObservationRecoveryBusyError(); });
    await expect(apply(preview.expectedVersion)).rejects.toMatchObject({ code: "metadata_only_unknown",
      message: "Metadata-only source reconciliation outcome is unknown; preserve evidence and do not automatically retry" });
    expect(writes.set).toHaveBeenCalledOnce(); expect(writes.flush).toHaveBeenCalledOnce();
    expect(get).not.toHaveBeenCalled();
    expect(stored().codexNativeCapture!.metadataIntent).toBeDefined();
    expect(stored().codexNativeCapture!.source.relativePath).toBe(oldPath);
    expect(kv.requiresWriteRecovery()).toBe(true);
  });
  it("preserves detected pending uncertainty for an injected busy reader", async () => {
    await seed(); await relocate(); const capture = stored().codexNativeCapture!;
    const digest = metadataAuditDigest(capture);
    capture.metadataIntent = { version: 1, expectedVersion: "a".repeat(64), previousMetadataDigest: digest,
      nextMetadataDigest: digest, createdAt: "2026-01-01T00:00:09.000Z" };
    const pendingVersion = metadataAuditDigest(capture.metadataIntent), before = structuredClone(kv.store), writes = watchWrites();
    const get = vi.spyOn(kv, "get");
    const index = vi.fn<IndexReader>(async () => { get.mockClear(); throw new ObservationRecoveryBusyError(); });
    await expect(metadata({ expectedVersion: pendingVersion }, readCodexWindow, index))
      .rejects.toMatchObject({ code: "metadata_only_unknown", pendingVersion,
        message: "Metadata-only source reconciliation outcome is unknown; preserve evidence and do not automatically retry" });
    expect(index).toHaveBeenCalledOnce(); expect(get).not.toHaveBeenCalled(); noWrites(writes); expect(kv.store).toEqual(before);
  });
  it("rejects an existing graph write intent before preview with no mutation", async () => {
    await seed(); await relocate();
    kv.store.set(KV.graphWritePlan, new Map([["current", { syntheticPendingIntent: true }]]));
    const before = structuredClone(kv.store), writes = watchWrites();
    await rejected(() => metadata()); noWrites(writes); expect(kv.store).toEqual(before);
  });
  it("rejects a graph write intent appearing after preview before apply", async () => {
    await seed(); await relocate(); const preview = await metadata();
    kv.store.set(KV.graphWritePlan, new Map([["current", { syntheticPendingIntent: true }]]));
    const before = structuredClone(kv.store), writes = watchWrites();
    await rejected(() => apply(preview.expectedVersion)); noWrites(writes); expect(kv.store).toEqual(before);
  });

  function realState(transport: "clone" | "json" | "sorted" = "clone") {
    const order = (v: any): any => Array.isArray(v) ? v.map(order) : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v).sort().map(key => [key, order(v[key])])) : v;
    const wire = <T>(v: T): T => transport === "clone" ? structuredClone(v) : v === undefined ? v
      : JSON.parse(JSON.stringify(transport === "sorted" ? order(v) : v));
    const trigger = vi.fn(async ({ function_id: id, payload }: { function_id: string; payload: any }): Promise<any> => {
      if (id === "state::flush") return { durability: "file-flush-v1", flushedScopes: kv.store.size };
      if (id === "state::list_groups") return { groups: [...kv.store.keys()] };
      const bucket = kv.store.get(payload.scope) ?? new Map<string, unknown>();
      if (id === "state::get") return wire(bucket.get(payload.key) ?? null);
      if (id === "state::list") return wire([...bucket.values()]);
      if (id === "state::list_page") {
        const { offset, limit } = payload;
        const keys = [...bucket.keys()].sort();
        const entries = keys.slice(offset, offset + limit).map(key => ({ key, value: wire(bucket.get(key)) }));
        const next = offset + entries.length;
        return { entries, total: keys.length, next_offset: next < keys.length ? next : null };
      }
      if (id === "state::set") {
        bucket.set(payload.key, wire(payload.value)); kv.store.set(payload.scope, bucket); return wire(payload.value);
      }
      throw Error("Unexpected synthetic state function");
    });
    return { state: new StateKV({ trigger } as never, { requireDurability: true }), trigger };
  }
  function tombstone() {
    observationBucket().set("synthetic-empty", {
      id: "synthetic-empty", sessionId: scope.sessionId, timestamp: "2025-12-31T00:00:00.000Z",
      type: "other", title: "assistant_response", narrative: "", facts: [], concepts: [], files: [], importance: 1,
      emptyDeletion: { state: "deleted", version: 1 },
    });
    const visible = [...observationBucket().values()].filter(row => !isDeletedObservation(row)) as Array<{ id: string; timestamp: string }>;
    stored().semanticGraphThroughObservationId = visible.sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0].id;
    stored().semanticGraphBootstrapSkipped = 0;
  }
  function interceptAuditFlush(state: StateKV, intercept: (flush: () => Promise<void>) => Promise<void>) {
    const set = state.set.bind(state), flush = state.flush.bind(state);
    let insideSet = 0, audited = false, intercepted = false;
    vi.spyOn(state, "set").mockImplementation(async (...args) => {
      insideSet++;
      try {
        const result = await set(...args);
        if (args[0].startsWith("mem:audit:") && args[0] !== KV.auditMonths) audited = true;
        return result;
      } finally { insideSet--; }
    });
    vi.spyOn(state, "flush").mockImplementation(async () => {
      if (audited && insideSet === 0 && !intercepted) {
        intercepted = true;
        return intercept(flush);
      }
      return flush();
    });
  }
  it("excludes same-session deliberate recovery through audit flush without blocking activity or another session", async () => {
    await seed(); await relocate();
    const { state, trigger } = realState(); await state.initializeObservationRecovery();
    const preview = await metadata({}, readCodexWindow, readIndex, state);
    let ready!: () => void, release!: () => void, auditFlushed = false, prematureClear = false;
    const paused = new Promise<void>(resolve => { ready = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    interceptAuditFlush(state, async flush => {
      ready(); await resume; await flush(); auditFlushed = true;
    });
    const backend = trigger.getMockImplementation()!;
    trigger.mockImplementation(async request => {
      if (request.function_id === "state::set" && request.payload.scope === KV.sessions &&
          !request.payload.value.codexNativeCapture?.metadataIntent && !auditFlushed) prematureClear = true;
      return backend(request);
    });
    const first = apply(preview.expectedVersion, readCodexWindow, readIndex, state)
      .then(value => ({ value }), error => ({ error }));
    await paused;
    try {
      const before = structuredClone(kv.store), writesBefore = trigger.mock.calls.filter(([r]) => r.function_id === "state::set").length;
      const pending = metadataAuditDigest(stored().codexNativeCapture!.metadataIntent!);
      await expect((async () => {
        const review = await metadata({ expectedVersion: pending }, readCodexWindow, readIndex, state);
        return apply(review.expectedVersion, readCodexWindow, readIndex, state);
      })()).rejects.toMatchObject({ code: "metadata_only_rejected" });
      expect(trigger.mock.calls.filter(([r]) => r.function_id === "state::set")).toHaveLength(writesBefore);
      expect(kv.store).toEqual(before);
      const activity = "2026-01-03T00:00:00.000Z";
      await withKeyedLock(sessionLifecycleLockKey(scope.sessionId), () => withObservationWrite(async () => {
        await state.set(KV.sessions, scope.sessionId, { ...stored(), lastActivityAt: activity });
      }));
      expect(stored().lastActivityAt).toBe(activity);
      const otherId = "another-synthetic-session";
      kv.store.get(KV.sessions)!.set(otherId, { ...structuredClone(stored()), id: otherId,
        codexNativeCapture: { ...structuredClone(stored().codexNativeCapture!), metadataIntent: undefined } });
      const otherIndex = vi.fn(async () => { throw Error("synthetic other-session index reached"); });
      await rejected(() => metadata({ sessionId: otherId }, readCodexWindow, otherIndex, state));
      expect(otherIndex).toHaveBeenCalledOnce();
      expect(stored().codexNativeCapture!.metadataIntent).toBeDefined();
    } finally { release(); }
    const outcome = await first;
    expect(outcome).toHaveProperty("value.metadataUpdated", true);
    expect(auditFlushed).toBe(true);
    expect(prematureClear).toBe(false);
    expect(stored().codexNativeCapture!.metadataIntent).toBeUndefined();
  });
  it("durably prepares the session intent before source mutation and clears it only after audit", async () => {
    await seed(); await relocate();
    const { state, trigger } = realState(); await state.initializeObservationRecovery();
    const preview = await metadata({}, readCodexWindow, readIndex, state), backend = trigger.getMockImplementation()!;
    let prepared = false, flushedPreparation = false, audited = false;
    trigger.mockImplementation(async request => {
      if (request.function_id === "state::flush" && prepared) flushedPreparation = true;
      if (request.function_id === "state::set" && request.payload.scope.startsWith("mem:audit:")) {
        expect(stored().codexNativeCapture!.metadataIntent).toBeDefined(); audited = true;
      }
      if (request.function_id === "state::set" && request.payload.scope === KV.sessions) {
        const capture = request.payload.value.codexNativeCapture;
        if (capture.source.relativePath === oldPath) { expect(capture.metadataIntent).toBeDefined(); prepared = true; }
        else { expect(flushedPreparation).toBe(true); if (!capture.metadataIntent) expect(audited).toBe(true); }
      }
      return backend(request);
    });
    await apply(preview.expectedVersion, readCodexWindow, readIndex, state);
    expect(audited).toBe(true); expect(stored().codexNativeCapture!.metadataIntent).toBeUndefined();
  });
  it("preserves pending intent across fresh StateKV and requires an exact deliberate review", async () => {
    await seed(); await relocate(); const originalRows = structuredClone(observationBucket());
    const first = realState(); await first.state.initializeObservationRecovery();
    const preview = await metadata({}, readCodexWindow, readIndex, first.state), backend = first.trigger.getMockImplementation()!;
    first.trigger.mockImplementation(async request => {
      if (request.function_id === "state::set" && request.payload.scope === KV.sessions &&
          request.payload.value.codexNativeCapture.source.relativePath === newPath) throw Error("synthetic source dispatch outcome unknown");
      return backend(request);
    });
    await rejected(() => apply(preview.expectedVersion, readCodexWindow, readIndex, first.state), "metadata_only_unknown");
    const pending = stored().codexNativeCapture!.metadataIntent!;
    expect(pending).toBeDefined(); expect(stored().codexNativeCapture!.source.relativePath).toBe(oldPath);
    const restarted = realState(); await restarted.state.initializeObservationRecovery();
    const writesBefore = restarted.trigger.mock.calls.filter(([r]) => r.function_id === "state::set").length;
    await rejected(() => metadata({}, readCodexWindow, readIndex, restarted.state), "metadata_only_unknown");
    await rejected(() => metadata({ expectedVersion: "0".repeat(64) }, readCodexWindow, readIndex, restarted.state), "metadata_only_unknown");
    await expect(captureCodexSourceWindow(restarted.state, scope, managed())).rejects.toMatchObject({ code: "metadata_only_unknown" });
    expect(restarted.trigger.mock.calls.filter(([r]) => r.function_id === "state::set")).toHaveLength(writesBefore);
    const review = await metadata({ expectedVersion: metadataAuditDigest(pending) }, readCodexWindow, readIndex, restarted.state);
    await apply(review.expectedVersion, readCodexWindow, readIndex, restarted.state);
    expect(stored().codexNativeCapture!.source.relativePath).toBe(newPath);
    expect(stored().codexNativeCapture!.metadataIntent).toBeUndefined();
    expect(observationBucket()).toEqual(originalRows);
  });
  it.each(["source-after", "audit-after", "audit-flush-before", "audit-flush-after"] as const)(
    "permits exact deliberate recovery after %s without changing observations or activity", async fault => {
      await seed(); await relocate();
      const observations = structuredClone(observationBucket()), activity = stored().lastActivityAt;
      const first = realState(); await first.state.initializeObservationRecovery();
      const preview = await metadata({}, readCodexWindow, readIndex, first.state), backend = first.trigger.getMockImplementation()!;
      let injected = false, auditFlush = false;
      interceptAuditFlush(first.state, async flush => {
        auditFlush = true;
        try { await flush(); } finally { auditFlush = false; }
      });
      first.trigger.mockImplementation(async request => {
        const capture = request.payload?.value?.codexNativeCapture;
        const hit = !injected && (
          fault === "source-after" && request.function_id === "state::set" && request.payload.scope === KV.sessions &&
            capture?.source.relativePath === newPath && capture.metadataIntent ||
          fault === "audit-after" && request.function_id === "state::set" && request.payload.scope.startsWith("mem:audit:") ||
          fault.startsWith("audit-flush-") && auditFlush && request.function_id === "state::flush");
        if (hit) {
          injected = true;
          if (fault !== "audit-flush-before") await backend(request);
          throw Error("synthetic interrupted source or audit confirmation");
        }
        return backend(request);
      });
      await rejected(() => apply(preview.expectedVersion, readCodexWindow, readIndex, first.state), "metadata_only_unknown");
      expect(injected).toBe(true); expect(first.state.requiresWriteRecovery()).toBe(true);
      expect(stored().codexNativeCapture!.metadataIntent).toBeDefined();
      expect(stored().codexNativeCapture!.source.relativePath).toBe(newPath);
      const restarted = realState(); await restarted.state.initializeObservationRecovery();
      await rejected(() => metadata({}, readCodexWindow, readIndex, restarted.state), "metadata_only_unknown");
      expect(restarted.trigger.mock.calls.filter(([r]) => r.function_id === "state::set")).toHaveLength(0);
      const pending = metadataAuditDigest(stored().codexNativeCapture!.metadataIntent!);
      const review = await metadata({ expectedVersion: pending }, readCodexWindow, readIndex, restarted.state);
      const outcome = await apply(review.expectedVersion, readCodexWindow, readIndex, restarted.state);
      expect(outcome).toMatchObject({ metadataUpdated: true });
      expect(stored().codexNativeCapture!.metadataIntent).toBeUndefined();
      expect(stored().lastActivityAt).toBe(activity); expect(observationBucket()).toEqual(observations);
    });
  it("holds malformed pending session metadata without clearing or changing canonical state", async () => {
    await seed(); await relocate();
    stored().codexNativeCapture!.metadataIntent = { version: 99 } as never;
    const before = structuredClone(kv.store), writes = watchWrites();
    await rejected(() => metadata(), "metadata_only_unknown");
    noWrites(writes); expect(kv.store).toEqual(before);
  });
  it.each(["intent-after", "intent-flush", "source-after", "audit-after", "clear-before", "clear-after"] as const)(
    "does not automatically repeat source reconciliation after %s and fresh worker construction", async fault => {
      await seed(); await relocate(); const originalObservations = structuredClone(observationBucket());
      const first = realState(); await first.state.initializeObservationRecovery();
      const preview = await metadata({}, readCodexWindow, readIndex, first.state), backend = first.trigger.getMockImplementation()!;
      let injected = false;
      first.trigger.mockImplementation(async request => {
        const capture = request.payload?.value?.codexNativeCapture;
        const sessionWrite = request.function_id === "state::set" && request.payload.scope === KV.sessions;
        const hit = !injected && (
          fault === "intent-after" && sessionWrite && capture.source.relativePath === oldPath && capture.metadataIntent ||
          fault === "intent-flush" && request.function_id === "state::flush" && stored().codexNativeCapture!.source.relativePath === oldPath && stored().codexNativeCapture!.metadataIntent ||
          fault === "source-after" && sessionWrite && capture.source.relativePath === newPath && capture.metadataIntent ||
          fault === "audit-after" && request.function_id === "state::set" && request.payload.scope.startsWith("mem:audit:") ||
          ["clear-before", "clear-after"].includes(fault) && sessionWrite && capture.source.relativePath === newPath && !capture.metadataIntent);
        if (hit) { injected = true; if (fault !== "clear-before") await backend(request); throw Error("synthetic interrupted metadata phase"); }
        return backend(request);
      });
      await rejected(() => apply(preview.expectedVersion, readCodexWindow, readIndex, first.state), "metadata_only_unknown");
      expect(injected).toBe(true);
      const restarted = realState(); await restarted.state.initializeObservationRecovery();
      const entry = indexPage().entries[0]; if (entry.status !== "candidate") throw Error("fixture index");
      const outcome = await discoverCodexSession(restarted.state, entry, { ...managed(), projectForCwd: () => scope.project });
      expect(outcome.status).toBe(fault === "clear-after" ? "managed" : "reconcile_required");
      expect(restarted.trigger.mock.calls.filter(([r]) => r.function_id === "state::set")).toHaveLength(0);
      if (fault !== "clear-after") await rejected(() => metadata({}, readCodexWindow, readIndex, restarted.state), "metadata_only_unknown");
      expect(observationBucket()).toEqual(originalObservations);
    });
  it("preserves intervening session activity when clearing the verified intent after audit", async () => {
    await seed(); await relocate();
    const { state, trigger } = realState(); await state.initializeObservationRecovery();
    const preview = await metadata({}, readCodexWindow, readIndex, state), backend = trigger.getMockImplementation()!;
    const activity = "2026-01-02T00:00:00.000Z";
    trigger.mockImplementation(async request => {
      const result = await backend(request);
      if (request.function_id === "state::set" && request.payload.scope.startsWith("mem:audit:")) stored().lastActivityAt = activity;
      return result;
    });
    await apply(preview.expectedVersion, readCodexWindow, readIndex, state);
    expect(stored().lastActivityAt).toBe(activity);
    expect(stored().codexNativeCapture!.metadataIntent).toBeUndefined();
  });
  it("classifies a real StateKV guard read rejection before session dispatch as rejected", async () => {
    await seed(); await relocate(); tombstone(); const before = structuredClone(kv.store);
    const { state, trigger } = realState(); await state.initializeObservationRecovery();
    const preview = await metadata({}, readCodexWindow, readIndex, state);
    const originalSet = state.set.bind(state), backend = trigger.getMockImplementation()!;
    let inSet = false, injected = false;
    vi.spyOn(state, "set").mockImplementation(async (...args) => {
      inSet = args[0] === KV.sessions; try { return await originalSet(...args); } finally { inSet = false; }
    });
    trigger.mockImplementation(async request => {
      if (inSet && request.function_id === "state::get" && request.payload.scope === KV.sessions) {
        injected = true; throw Error("synthetic pre-dispatch guard read failure");
      }
      return backend(request);
    });
    await rejected(() => apply(preview.expectedVersion, readCodexWindow, readIndex, state));
    expect(injected).toBe(true);
    expect(state.requiresWriteRecovery()).toBe(false);
    expect(trigger.mock.calls.filter(([request]) => request.function_id === "state::set")).toHaveLength(0);
    expect(kv.store).toEqual(before);
  });
  it("fences a post-write verification mismatch and refuses another metadata attempt in the same worker", async () => {
    await seed(); await relocate(); const before = structuredClone(kv.store);
    const { state, trigger } = realState(); await state.initializeObservationRecovery();
    const preview = await metadata({}, readCodexWindow, readIndex, state), backend = trigger.getMockImplementation()!;
    trigger.mockImplementation(async request => request.function_id === "state::set" && request.payload.scope === KV.sessions
      ? structuredClone(request.payload.value) : backend(request));
    await rejected(() => apply(preview.expectedVersion, readCodexWindow, readIndex, state), "metadata_only_unknown");
    expect(state.requiresWriteRecovery()).toBe(true);
    const attempts = trigger.mock.calls.filter(([request]) => request.function_id === "state::set").length;
    await rejected(() => apply(preview.expectedVersion, readCodexWindow, readIndex, state));
    expect(trigger.mock.calls.filter(([request]) => request.function_id === "state::set")).toHaveLength(attempts);
    expect(kv.store).toEqual(before);
  });
  it("demonstrates the real StateKV protected count rewrite without weakening the guard", async () => {
    await seed(); tombstone(); const { state } = realState(); await state.initializeObservationRecovery();
    const row = structuredClone(stored()); row.observationCount = 99; await state.set(KV.sessions, scope.sessionId, row);
    expect(stored().observationCount).toBe(2);
    expect(await state.list(KV.observations(scope.sessionId), { includeDeleted: true })).toHaveLength(3);
  });
  it("rejects protected count mismatch before audit with real StateKV", async () => {
    await seed(); await relocate(); tombstone(); stored().observationCount = 3;
    const { state, trigger } = realState(), before = structuredClone(kv.store);
    await rejected(() => metadata({}, readCodexWindow, readIndex, state)); expect(kv.store).toEqual(before);
    expect(trigger.mock.calls.filter(([call]) => ["state::set", "state::update", "state::delete", "state::flush"].includes(call.function_id))).toHaveLength(0);
  });
  it("preserves tombstones and visibility when protected guard prerequisites hold", async () => {
    await seed(); await relocate(); tombstone(); stored().observationCount = 2;
    const { state, trigger } = realState(), rows = structuredClone(observationBucket());
    const preview = await metadata({}, readCodexWindow, readIndex, state);
    const result = await apply(preview.expectedVersion, readCodexWindow, readIndex, state);
    safe(result); expect(stored().observationCount).toBe(2); expect(observationBucket()).toEqual(rows);
    expect(trigger.mock.calls.filter(([call]) => call.function_id === "state::set" && call.payload.scope === KV.observations(scope.sessionId))).toHaveLength(0);
    expect(await state.list(KV.observations(scope.sessionId))).toHaveLength(2);
    expect(await state.list(KV.observations(scope.sessionId), { includeDeleted: true })).toHaveLength(3);
  });

  it.each(["lifecycle-mutex:clone", "global-barrier:clone", "lifecycle-mutex:json", "global-barrier:json", "lifecycle-mutex:sorted", "global-barrier:sorted"] as const)("incident post-audit %s contention must remain scoped pending without fencing unrelated writes", async scenario => {
    const [kind, transport] = scenario.split(":");
    await seed(); await relocate();
    const { state, trigger } = realState(transport as "clone" | "json" | "sorted"); await state.initializeObservationRecovery();
    const preview = await metadata({}, readCodexWindow, readIndex, state);
    const originalRows = structuredClone(observationBucket());
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    let competing: Promise<unknown> | undefined;
    const retryTimer = vi.spyOn(globalThis, "setTimeout");
    let writesAtContention = -1;
    const writeCount = () => trigger.mock.calls.filter(([r]) => r.function_id === "state::set").length;
    interceptAuditFlush(state, async flush => {
      await flush();
      competing = kind === "lifecycle-mutex"
        ? withKeyedLock(sessionLifecycleLockKey(scope.sessionId), async () => { entered(); await held; })
        : withObservationRecovery(async () => { entered(); await held; });
      await ready;
      writesAtContention = writeCount();
    });
    let outcome: { value?: unknown; error?: unknown };
    try {
      outcome = await apply(preview.expectedVersion, readCodexWindow, readIndex, state)
        .then(value => ({ value }), error => ({ error }));
      const error = outcome.error as {code?: string};
      expect(stored().codexNativeCapture!.metadataIntent).toBeDefined();
      expect(stored().codexNativeCapture!.source.relativePath).toBe(newPath);
      expect(observationBucket()).toEqual(originalRows);
      expect(writeCount()).toBe(writesAtContention);
      expect(error).toMatchObject({ code: "metadata_only_pending",
        message: "Metadata-only source and audit are durably confirmed; exact-session intent remains pending finalization; deliberate review is required",
        pendingVersion: metadataAuditDigest(stored().codexNativeCapture!.metadataIntent!) });
      expect(retryTimer.mock.calls.filter(([, delay]) => delay === 25)).toHaveLength(1);
      expect(state.requiresWriteRecovery()).toBe(false);
    } finally {
      release(); await competing;
    }
    await expect(state.set(KV.config, "unrelated-synthetic-key", { marker: "unrelated-can-progress" })).resolves.toBeDefined();
    const writesBeforeReview = writeCount();
    await rejected(() => metadata({}, readCodexWindow, readIndex, state), "metadata_only_unknown");
    expect(writeCount()).toBe(writesBeforeReview);
    expect(state.requiresWriteRecovery()).toBe(false);
    const pending = metadataAuditDigest(stored().codexNativeCapture!.metadataIntent!);
    const review = await metadata({ expectedVersion: pending }, readCodexWindow, readIndex, state);
    await apply(review.expectedVersion, readCodexWindow, readIndex, state);
    expect(stored().codexNativeCapture!.metadataIntent).toBeUndefined();
    expect(state.requiresWriteRecovery()).toBe(false);
    expect(observationBucket()).toEqual(originalRows);

  });


  it.each(["post-audit", "retry-wait", "callback-entry", "preclear-read", "clear-issued", "clear-flush"] as const)(
    "preserves shutdown admission safety at %s finalization boundary", async phase => {
      await seed(); await relocate();
      const { state, trigger } = realState("json"); await state.initializeObservationRecovery();
      const preview = await metadata({}, readCodexWindow, readIndex, state);
      const observations = structuredClone(observationBucket());
      const native = new NativeSourceLifecycle(), worker = new WorkerMutationLifecycle();
      shutdownSignal = native.signal;
      const exits: number[] = [], failedExit = vi.fn(), order: string[] = [];
      const shutdown = createWorkerRuntimeShutdown({
        managed: true, lifecycle: worker, stopTimers() {}, stopProducers: [() => native.stop()],
        persistIndexes: async () => { order.push("indexes"); },
        flushWrites: async () => { order.push("flush"); if (state.requiresWriteRecovery()) throw Error("synthetic unresolved durability"); await state.flush(); },
        closeTransports: async () => { order.push("transports"); },
        clearPidfile: () => { order.push("clear"); }, exit: code => { exits.push(code); }, markFailedExit: failedExit, warn() {},
      });
      let stopping: Promise<void> | undefined, competing: Promise<unknown> | undefined;
      const stop = () => { stopping ??= shutdown.request(); };
      let ready!: () => void, release!: () => void;
      const entered = new Promise<void>(resolve => { ready = resolve; });
      const held = new Promise<void>(resolve => { release = resolve; });
      let afterAudit = false, clearIssued = false, callsAtAudit = 0;
      const backend = trigger.getMockImplementation()!;
      const tryLock = lifecycleMutex.tryWithKeyedLock;
      vi.spyOn(lifecycleMutex, "tryWithKeyedLock").mockImplementation(<T>(key: string, callback: () => Promise<T>) => tryLock(key, async () => {
        if (afterAudit && phase === "callback-entry" && key === sessionLifecycleLockKey(scope.sessionId)) stop();
        return callback();
      }));
      trigger.mockImplementation(async request => {
        if (afterAudit && phase === "preclear-read" && request.function_id === "state::get") {
          stop(); throw new NativeSourceShutdownError();
        }
        const capture = request.payload?.value?.codexNativeCapture;
        const clear = afterAudit && request.function_id === "state::set" && request.payload.scope === KV.sessions &&
          capture?.source?.relativePath === newPath && !capture.metadataIntent;
        if (clear) {
          clearIssued = true;
          const result = await backend(request);
          if (phase === "clear-issued") { stop(); throw new NativeSourceShutdownError(); }
          return result;
        }
        if (clearIssued && phase === "clear-flush" && request.function_id === "state::flush") {
          stop(); throw new NativeSourceShutdownError();
        }
        return backend(request);
      });
      interceptAuditFlush(state, async flush => {
        await flush(); afterAudit = true; callsAtAudit = trigger.mock.calls.length;
        if (phase === "post-audit") stop();
        if (phase === "retry-wait") {
          competing = withKeyedLock(sessionLifecycleLockKey(scope.sessionId), async () => { ready(); await held; });
          await entered;
        }
      });
      const timer = globalThis.setTimeout;
      const retries = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number, ...args: unknown[]) => {
        if (delay !== 25) return timer(callback, delay, ...args);
        return timer(() => { stop(); release(); void competing!.then(() => callback()); }, delay);
      }) as typeof setTimeout);
      try {
        const result = await worker.run(() => native.run(() => apply(preview.expectedVersion, readCodexWindow, readIndex, state)))
          .then(value => ({value, error:undefined}), error => ({value:undefined, error}));
        await stopping;
        const beforeClear = phase === "post-audit" || phase === "retry-wait" || phase === "callback-entry";
        expect(observationBucket()).toEqual(observations);
        expect(retries.mock.calls.filter(([, delay]) => delay === 25)).toHaveLength(phase === "retry-wait" ? 1 : 0);
        if (beforeClear) {
          expect(stored().codexNativeCapture!.metadataIntent).toBeDefined();
          expect(stored().codexNativeCapture!.source.relativePath).toBe(newPath);
          expect(clearIssued).toBe(false);
          expect(trigger.mock.calls.slice(callsAtAudit).every(([request]) => request.function_id === "state::flush")).toBe(true);
          expect.soft(isNativeSourceShutdown(result.error)).toBe(true);
          expect.soft(state.requiresWriteRecovery()).toBe(false);
          expect.soft(shutdown.status()).toMatchObject({state:"stopped", stage:"complete", failures:[]});
          expect.soft(exits).toEqual([0]); expect.soft(failedExit).not.toHaveBeenCalled();
          expect.soft(order).toEqual(["indexes","flush","transports","clear"]);
        } else {
          expect(result.error).toMatchObject({code:"metadata_only_unknown"});
          expect(state.requiresWriteRecovery()).toBe(true);
          expect(shutdown.status()).toMatchObject({state:"failed"});
          expect(shutdown.status().failures.map(row => row.stage)).toEqual(["producers","producers","durability"]);
          expect(exits).toEqual([]); expect(failedExit).toHaveBeenCalledOnce();
          expect(order).toEqual(["indexes","flush"]);
        }
      } finally {
        release(); await competing; managedShutdownBridge().request = undefined;
      }
    });

  it.each(["lifecycle-mutex", "global-barrier"] as const)(
    "completes on the single bounded retry after confirmed %s contention clears", async kind => {
      await seed(); await relocate();
      const { state, trigger } = realState("json"); await state.initializeObservationRecovery();
      const preview = await metadata({}, readCodexWindow, readIndex, state);
      const rows = structuredClone(observationBucket());
      let ready!: () => void, release!: () => void, competing: Promise<unknown> | undefined;
      const entered = new Promise<void>(resolve => { ready = resolve; });
      const held = new Promise<void>(resolve => { release = resolve; });
      const count = () => trigger.mock.calls.filter(([r]) => r.function_id === "state::set").length;
      let confirmedWrites = -1;
      interceptAuditFlush(state, async flush => {
        await flush();
        competing = kind === "lifecycle-mutex"
          ? withKeyedLock(sessionLifecycleLockKey(scope.sessionId), async () => { ready(); await held; })
          : withObservationRecovery(async () => { ready(); await held; });
        await entered; confirmedWrites = count();
      });
      const timer = globalThis.setTimeout;
      const retryTimer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number, ...args: unknown[]) => {
        if (delay !== 25) return timer(callback, delay, ...args);
        return timer(() => { release(); void competing!.then(() => callback()); }, delay);
      }) as typeof setTimeout);
      try {
        await apply(preview.expectedVersion, readCodexWindow, readIndex, state);
        expect(retryTimer.mock.calls.filter(([, delay]) => delay === 25)).toHaveLength(1);
        expect(count() - confirmedWrites).toBe(1);
        expect(stored().codexNativeCapture!.metadataIntent).toBeUndefined();
        expect(stored().codexNativeCapture!.source.relativePath).toBe(newPath);
        expect(observationBucket()).toEqual(rows);
        expect(state.requiresWriteRecovery()).toBe(false);
      } finally { release(); await competing; }
    });

  it.each(["set-before", "set-after", "flush", "readback", "observation-after", "exclusion-after"] as const)(
    "never retries or hides %s uncertainty during second-attempt finalization", async fault => {
      await seed(); await relocate();
      const { state, trigger } = realState("json"); await state.initializeObservationRecovery();
      const preview = await metadata({}, readCodexWindow, readIndex, state);
      const backend = trigger.getMockImplementation()!;
      let ready!: () => void, release!: () => void, competing: Promise<unknown> | undefined;
      const entered = new Promise<void>(resolve => { ready = resolve; });
      const held = new Promise<void>(resolve => { release = resolve; });
      let armed = false, clearing = false, injected = false, clearCalls = 0;
      trigger.mockImplementation(async request => {
        const capture = request.payload?.value?.codexNativeCapture;
        const cleanSet = armed && request.function_id === "state::set" && request.payload.scope === KV.sessions &&
          capture?.source?.relativePath === newPath && !capture.metadataIntent;
        if (cleanSet) {
          clearing = true; clearCalls++;
          if (fault === "set-before") { injected = true; throw Error("synthetic clear not acknowledged"); }
          const result = await backend(request);
          if (fault === "set-after") { injected = true; throw Error("synthetic clear acknowledgement lost"); }
          if (fault === "observation-after") {
            injected = true; (observationBucket().values().next().value as CompressedObservation).narrative += " changed";
          }
          if (fault === "exclusion-after") {
            injected = true; const bucket = kv.store.get(KV.codexCaptureExclusions) ?? new Map();
            bucket.set("changed-exclusion", {id:"changed-exclusion", sessionId:scope.sessionId});
            kv.store.set(KV.codexCaptureExclusions, bucket);
          }
          return result;
        }
        if (clearing && fault === "flush" && request.function_id === "state::flush") {
          injected = true; throw Error("synthetic clear flush uncertainty");
        }
        if (clearing && fault === "readback" && request.function_id === "state::get" && request.payload.scope === KV.sessions) {
          injected = true; throw Error("synthetic clear readback uncertainty");
        }
        return backend(request);
      });
      interceptAuditFlush(state, async flush => {
        await flush(); armed = true;
        competing = withKeyedLock(sessionLifecycleLockKey(scope.sessionId), async () => { ready(); await held; });
        await entered;
      });
      const timer = globalThis.setTimeout;
      const retryTimer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number, ...args: unknown[]) => {
        if (delay !== 25) return timer(callback, delay, ...args);
        return timer(() => { release(); void competing!.then(() => callback()); }, delay);
      }) as typeof setTimeout);
      try {
        await rejected(() => apply(preview.expectedVersion, readCodexWindow, readIndex, state), "metadata_only_unknown");
        expect(injected).toBe(true);
        expect(clearCalls).toBe(1);
        expect(retryTimer.mock.calls.filter(([, delay]) => delay === 25)).toHaveLength(1);
        expect(state.requiresWriteRecovery()).toBe(true);
        await expect(state.set(KV.config, "unsafe-unrelated-write", {})).rejects.toThrow("uncertain");
      } finally { release(); await competing; }
    });

  it.each(["owner", "project", "native-checkedAt", "observation", "exclusion", "hidden-intent"] as const)(
    "revalidates %s drift before the single retry can clear an intent", async drift => {
      await seed(); await relocate();
      const { state, trigger } = realState("json"); await state.initializeObservationRecovery();
      const preview = await metadata({}, readCodexWindow, readIndex, state);
      let ready!: () => void, release!: () => void, competing: Promise<unknown> | undefined;
      const entered = new Promise<void>(resolve => { ready = resolve; });
      const held = new Promise<void>(resolve => { release = resolve; });
      const count = () => trigger.mock.calls.filter(([r]) => r.function_id === "state::set").length;
      let confirmedWrites = -1;
      interceptAuditFlush(state, async flush => {
        await flush();
        competing = withKeyedLock(sessionLifecycleLockKey(scope.sessionId), async () => { ready(); await held; });
        await entered; confirmedWrites = count();
      });
      const timer = globalThis.setTimeout;
      const retryTimer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number, ...args: unknown[]) => {
        if (delay !== 25) return timer(callback, delay, ...args);
        return timer(() => {
          if (drift === "owner") stored().agentId = "different-owner";
          if (drift === "project") stored().project = "different-project";
          if (drift === "native-checkedAt") stored().codexNativeCapture!.checkedAt = "2026-01-05T00:00:00.000Z";
          if (drift === "observation") (observationBucket().values().next().value as CompressedObservation).narrative += " changed";
          if (drift === "exclusion") {
            const bucket = kv.store.get(KV.codexCaptureExclusions) ?? new Map();
            bucket.set("changed-exclusion", {id:"changed-exclusion", sessionId:scope.sessionId});
            kv.store.set(KV.codexCaptureExclusions, bucket);
          }
          if (drift === "hidden-intent") delete stored().codexNativeCapture!.metadataIntent;
          release(); void competing!.then(() => callback());
        }, delay);
      }) as typeof setTimeout);
      try {
        await rejected(() => apply(preview.expectedVersion, readCodexWindow, readIndex, state), "metadata_only_unknown");
        expect(retryTimer.mock.calls.filter(([, delay]) => delay === 25)).toHaveLength(1);
        expect(count()).toBe(confirmedWrites);
        expect(state.requiresWriteRecovery()).toBe(true);
      } finally { release(); await competing; }
    });

  it.each(["owner", "project", "native-checkedAt", "observation", "exclusion", "hidden-intent"] as const)(
    "incident post-audit %s drift remains uncertain and fenced", async drift => {
      await seed(); await relocate();
      const { state, trigger } = realState(); await state.initializeObservationRecovery();
      const preview = await metadata({}, readCodexWindow, readIndex, state);
      let beforeFinalization = -1;
      const count = () => trigger.mock.calls.filter(([r]) => r.function_id === "state::set").length;
      interceptAuditFlush(state, async flush => {
        await flush();
        if (drift === "owner") stored().agentId = "different-owner";
        if (drift === "project") stored().project = "different-project";
        if (drift === "native-checkedAt") stored().codexNativeCapture!.checkedAt = "2026-01-05T00:00:00.000Z";
        if (drift === "observation") (observationBucket().values().next().value as CompressedObservation).narrative += " changed";
        if (drift === "exclusion") {
          const bucket = kv.store.get(KV.codexCaptureExclusions) ?? new Map();
          bucket.set("synthetic-changed-exclusion", { id: "synthetic-changed-exclusion", sessionId: scope.sessionId });
          kv.store.set(KV.codexCaptureExclusions, bucket);
        }
        if (drift === "hidden-intent") delete stored().codexNativeCapture!.metadataIntent;
        beforeFinalization = count();
      });
      await rejected(() => apply(preview.expectedVersion, readCodexWindow, readIndex, state), "metadata_only_unknown");
      expect(state.requiresWriteRecovery()).toBe(true);
      expect(count()).toBe(beforeFinalization);
      if (drift !== "hidden-intent") expect(stored().codexNativeCapture!.metadataIntent).toBeDefined();
      await expect(state.set(KV.config, "unsafe-unrelated-write", {})).rejects.toThrow("uncertain");
    });

  async function auditedPending() {
    await seed(); await relocate();
    const oldState = structuredClone(stored().codexNativeCapture!);
    const first = realState(); await first.state.initializeObservationRecovery();
    const preview = await metadata({}, readCodexWindow, readIndex, first.state);
    const backend = first.trigger.getMockImplementation()!;
    first.trigger.mockImplementation(async request => {
      const capture = request.payload?.value?.codexNativeCapture;
      if (request.function_id === "state::set" && request.payload.scope === KV.sessions && capture?.source.relativePath === newPath && !capture.metadataIntent)
        throw Error("synthetic clear not dispatched");
      return backend(request);
    });
    await rejected(() => apply(preview.expectedVersion, readCodexWindow, readIndex, first.state), "metadata_only_unknown");
    const intent = stored().codexNativeCapture!.metadataIntent!;
    const unmarked = { ...stored().codexNativeCapture! }; delete unmarked.metadataIntent;
    expect(metadataAuditDigest(unmarked)).toBe(intent.nextMetadataDigest);
    expect(intent.nextMetadataDigest).not.toBe(intent.previousMetadataDigest);
    const audits = () => [...kv.store.entries()].filter(([name]) => /^mem:audit:\d{4}-\d{2}$/.test(name))
      .flatMap(([, rows]) => [...rows.values()]).filter((row: any) => row.details?.phase === "metadata-only") as any[];
    expect(audits()).toHaveLength(1);
    const restarted = realState(); await restarted.state.initializeObservationRecovery();
    return { ...restarted, intent: structuredClone(intent), oldState, audits };
  }
  const finalizePreview = (options: Record<string, unknown>, reader = readCodexWindow, index: IndexReader = readIndex, state: unknown = kv) =>
    metadata({ ...options, metadataOnlyMode: "finalize-audited" }, reader, index, state);
  const finalizeApply = (expectedVersion: string, reader = readCodexWindow, index: IndexReader = readIndex, state: unknown = kv) =>
    finalizePreview({ dryRun: false, expectedVersion, reason: "reviewed synthetic intent finalization" }, reader, index, state);
  it.each(["legacy-to-finalize", "finalize-to-legacy"] as const)("reviewed applied intent rejects %s preview versions without mutation",async direction=>{
    const pending=await auditedPending(),version=metadataAuditDigest(pending.intent);
    const preview=await (direction==="legacy-to-finalize"?metadata:finalizePreview)({expectedVersion:version},readCodexWindow,readIndex,pending.state);
    const before=structuredClone(kv.store),count=pending.trigger.mock.calls.filter(([r])=>r.function_id==="state::set").length;
    await rejected(()=>(direction==="legacy-to-finalize"?finalizeApply:apply)(preview.expectedVersion,readCodexWindow,readIndex,pending.state),"metadata_only_unknown");
    expect(kv.store).toEqual(before);expect(pending.trigger.mock.calls.filter(([r])=>r.function_id==="state::set")).toHaveLength(count);
  });
  it("reviewed applied intent clears once without replaying metadata or audit, and rejects repetition", async () => {
    const pending = await auditedPending(), before = structuredClone(kv.store), audit = structuredClone(pending.audits());
    const review = await finalizePreview({ expectedVersion: metadataAuditDigest(pending.intent) }, readCodexWindow, readIndex, pending.state);
    const calls = pending.trigger.mock.calls.length;
    const result = await finalizeApply(review.expectedVersion, readCodexWindow, readIndex, pending.state);
    expect(result).toMatchObject({ initialized: true, metadataUpdated: false });
    const writes = pending.trigger.mock.calls.slice(calls).filter(([r]) => r.function_id === "state::set");
    expect(writes).toHaveLength(1); expect(writes[0][0].payload.scope).toBe(KV.sessions);
    const expected = structuredClone(before.get(KV.sessions)!.get(scope.sessionId)) as Session;
    delete expected.codexNativeCapture!.metadataIntent;
    expect(stored()).toEqual(expected); expect(pending.audits()).toEqual(audit);
    expect(observationBucket()).toEqual(before.get(KV.observations(scope.sessionId)));
    const after = structuredClone(kv.store), count = pending.trigger.mock.calls.filter(([r]) => r.function_id === "state::set").length;
    await rejected(() => finalizeApply(review.expectedVersion, readCodexWindow, readIndex, pending.state));
    expect(kv.store).toEqual(after);
    expect(pending.trigger.mock.calls.filter(([r]) => r.function_id === "state::set")).toHaveLength(count);
  });
  it("recognizes the same audit entry in the legacy bucket and its recorded month", async () => {
    const pending = await auditedPending(), row = pending.audits()[0];
    kv.store.set(KV.audit, new Map([[row.id, structuredClone(row)]]));
    const review = await finalizePreview({ expectedVersion: metadataAuditDigest(pending.intent) }, readCodexWindow, readIndex, pending.state);
    expect(review).toMatchObject({ dryRun: true, metadataOnlyMode: "finalize-audited" });
  });
  it.each(["absent", "duplicate", "wrong-month-copy", "digest", "version", "target", "old-state", "unreadable"] as const)(
    "reviewed applied intent preserves pending when audit proof is %s", async fault => {
      const pending = await auditedPending(), row = pending.audits()[0];
      const bucket = [...kv.store.entries()].find(([name, rows]) => /^mem:audit:\d{4}-\d{2}$/.test(name) && rows.has(row.id))![1];
      if (fault === "absent") bucket.delete(row.id);
      if (fault === "duplicate") bucket.set("synthetic-second-audit", { ...structuredClone(row), id: "synthetic-second-audit" });
      if (fault === "wrong-month-copy") {
        expect(row.timestamp).not.toMatch(/^1900-01/);
        kv.store.set(KV.auditMonth("1900-01"), new Map([[row.id, structuredClone(row)]]));
      }
      if (fault === "digest") row.details.nextMetadataDigest = "0".repeat(64);
      if (fault === "version") row.details.metadataDigestVersion = "unknown-version";
      if (fault === "target") row.targetIds = [scope.sessionId, "another-session"];
      if (fault === "old-state") stored().codexNativeCapture = { ...pending.oldState, metadataIntent: pending.intent };
      if (fault === "unreadable") {
        const backend = pending.trigger.getMockImplementation()!;
        pending.trigger.mockImplementation(async request => { if (request.function_id === "state::list_groups") throw Error(privateValue); return backend(request); });
      }
      const before = structuredClone(kv.store), count = pending.trigger.mock.calls.filter(([r]) => r.function_id === "state::set").length;
      await rejected(() => finalizePreview({ expectedVersion: metadataAuditDigest(pending.intent) }, readCodexWindow, readIndex, pending.state), "metadata_only_unknown");
      expect(kv.store).toEqual(before);
      expect(pending.trigger.mock.calls.filter(([r]) => r.function_id === "state::set")).toHaveLength(count);
    });
  it.each(["audit", "observation", "exclusion", "intent"] as const)("reviewed applied intent binds %s to preview before clear", async drift => {
    const pending = await auditedPending();
    const review = await finalizePreview({ expectedVersion: metadataAuditDigest(pending.intent) }, readCodexWindow, readIndex, pending.state);
    if (drift === "audit") pending.audits()[0].details.reason = "changed audit after preview";
    if (drift === "observation") (observationBucket().values().next().value as any).importance = 9;
    if (drift === "exclusion") kv.store.set(KV.codexCaptureExclusions, new Map([["new", { id: "new", sessionId: scope.sessionId }]]));
    if (drift === "intent") stored().codexNativeCapture!.metadataIntent!.createdAt = "2026-02-01T00:00:00.000Z";
    const before = structuredClone(kv.store), count = pending.trigger.mock.calls.filter(([r]) => r.function_id === "state::set").length;
    await rejected(() => finalizeApply(review.expectedVersion, readCodexWindow, readIndex, pending.state), "metadata_only_unknown");
    expect(kv.store).toEqual(before);expect(pending.trigger.mock.calls.filter(([r]) => r.function_id === "state::set")).toHaveLength(count);
  });
  it.each(["operation", "session", "writer"] as const)("reviewed applied intent preserves pending under %s contention", async lock => {
    const pending = await auditedPending();
    const review = await finalizePreview({ expectedVersion: metadataAuditDigest(pending.intent) }, readCodexWindow, readIndex, pending.state);
    let ready!:()=>void, release!:()=>void;
    const held=new Promise<void>(resolve=>{ready=resolve;}),resume=new Promise<void>(resolve=>{release=resolve;});
    const holding=lock==="writer" ? withObservationRecovery(async()=>{ready();await resume;}) :
      withKeyedLock(lock==="session"?sessionLifecycleLockKey(scope.sessionId):`codex-source-metadata:${scope.sessionId}`,async()=>{ready();await resume;});
    await held;
    const before=structuredClone(kv.store),count=pending.trigger.mock.calls.filter(([r])=>r.function_id==="state::set").length;
    try {await rejected(()=>finalizeApply(review.expectedVersion,readCodexWindow,readIndex,pending.state));}
    finally {release();await holding;}
    expect(kv.store).toEqual(before);expect(pending.state.requiresWriteRecovery()).toBe(false);
    expect(pending.trigger.mock.calls.filter(([r])=>r.function_id==="state::set")).toHaveLength(count);
  });
  it.each(["recovery-fence", "shutdown"] as const)("reviewed applied intent preserves pending before clear on %s",async fault=>{
    const pending=await auditedPending();
    const review=await finalizePreview({expectedVersion:metadataAuditDigest(pending.intent)},readCodexWindow,readIndex,pending.state);
    if(fault==="recovery-fence")pending.state.markWriteRecoveryRequired();
    else {const controller=new AbortController();controller.abort();shutdownSignal=controller.signal;}
    const before=structuredClone(kv.store),count=pending.trigger.mock.calls.filter(([r])=>r.function_id==="state::set").length;
    await rejected(()=>finalizeApply(review.expectedVersion,readCodexWindow,readIndex,pending.state));
    expect(kv.store).toEqual(before);expect(pending.trigger.mock.calls.filter(([r])=>r.function_id==="state::set")).toHaveLength(count);
  });
  it.each(["clear-before", "clear-after", "readback", "flush"] as const)("reviewed applied intent fences %s uncertainty without replay",async fault=>{
    const pending=await auditedPending();
    const review=await finalizePreview({expectedVersion:metadataAuditDigest(pending.intent)},readCodexWindow,readIndex,pending.state);
    const audits=structuredClone(pending.audits()),backend=pending.trigger.getMockImplementation()!;
    let clearing=false,injected=false;
    pending.trigger.mockImplementation(async request=>{
      const capture=request.payload?.value?.codexNativeCapture;
      const clear=request.function_id==="state::set"&&request.payload.scope===KV.sessions&&capture?.source.relativePath===newPath&&!capture.metadataIntent;
      if(clear)clearing=true;
      const hit=!injected&&((clear&&fault.startsWith("clear-"))||clearing&&fault==="readback"&&request.function_id==="state::get"&&request.payload.scope===KV.sessions||clearing&&fault==="flush"&&request.function_id==="state::flush");
      if(hit){injected=true;if(fault!=="clear-before")await backend(request);throw Error(privateValue);}
      return backend(request);
    });
    const count=pending.trigger.mock.calls.filter(([r])=>r.function_id==="state::set").length;
    await rejected(()=>finalizeApply(review.expectedVersion,readCodexWindow,readIndex,pending.state),"metadata_only_unknown");
    expect(injected).toBe(true);expect(pending.state.requiresWriteRecovery()).toBe(true);expect(pending.audits()).toEqual(audits);
    expect(pending.trigger.mock.calls.filter(([r])=>r.function_id==="state::set")).toHaveLength(count+1);
    if(fault==="clear-before")expect(stored().codexNativeCapture!.metadataIntent).toEqual(pending.intent);
  });
  it("reviewed applied intent confirms existing audit durability before dispatching clear",async()=>{
    const pending=await auditedPending();
    const review=await finalizePreview({expectedVersion:metadataAuditDigest(pending.intent)},readCodexWindow,readIndex,pending.state);
    const backend=pending.trigger.getMockImplementation()!,before=structuredClone(kv.store);
    pending.trigger.mockImplementation(async request=>{if(request.function_id==="state::flush")throw Error(privateValue);return backend(request);});
    const count=pending.trigger.mock.calls.filter(([r])=>r.function_id==="state::set").length;
    await rejected(()=>finalizeApply(review.expectedVersion,readCodexWindow,readIndex,pending.state),"metadata_only_unknown");
    expect(pending.state.requiresWriteRecovery()).toBe(true);expect(kv.store).toEqual(before);
    expect(pending.trigger.mock.calls.filter(([r])=>r.function_id==="state::set")).toHaveLength(count);
  });
  it.each(["complete", "total-drift", "duplicate-key", "row-drift", "group-drift", "shutdown", "timeout"] as const)("reviewed applied intent validates %s across audit pages",async fault=>{
    const pending=await auditedPending(),row=pending.audits()[0];
    const bucket=[...kv.store.entries()].find(([name,rows])=>/^mem:audit:\d{4}-\d{2}$/.test(name)&&rows.has(row.id))!;
    for(let i=0;i<3;i++)bucket[1].set(`unrelated-${i}`,{...structuredClone(row),id:`unrelated-${i}`,targetIds:["another-session"]});
    const backend=pending.trigger.getMockImplementation()!;let pages=0,groups=0;
    const controller=new AbortController();if(fault==="shutdown")shutdownSignal=controller.signal;
    pending.trigger.mockImplementation(async request=>{
      if(request.function_id==="state::list_groups"&&fault==="group-drift")return {groups:[...kv.store.keys(),...((++groups)>1?["mem:audit:2040-01"]:[])]};
      if(request.function_id==="state::list_page"&&request.payload.scope===bucket[0]){
        pages++;const offset=request.payload.offset??0,entries=[...bucket[1]].sort(([a],[b])=>a.localeCompare(b));
        const next=offset+Math.min(2,entries.length-offset);
        const result={entries:entries.slice(offset,next).map(([key,value])=>({key,value:structuredClone(value)})),total:entries.length,next_offset:next<entries.length?next:null};
        if(fault==="row-drift"){const target=result.entries.find(entry=>entry.key===row.id);if(target)(target.value as any).details.reason="synthetic inconsistent page row";}
        if(offset>0){
          if(fault==="total-drift")result.total++;
          if(fault==="duplicate-key")result.entries[0].key=entries[0][0];
          if(fault==="shutdown")controller.abort();
          if(fault==="timeout")vi.spyOn(performance,"now").mockReturnValue(1e12);
        }
        return result;
      }
      return backend(request);
    });
    const before=structuredClone(kv.store),count=pending.trigger.mock.calls.filter(([r])=>r.function_id==="state::set").length;
    if(fault==="complete"){
      const preview=await finalizePreview({expectedVersion:metadataAuditDigest(pending.intent)},readCodexWindow,readIndex,pending.state);
      expect(preview.metadataOnlyMode).toBe("finalize-audited");expect(pages).toBe(Math.ceil(bucket[1].size/2));
    }else await rejected(()=>finalizePreview({expectedVersion:metadataAuditDigest(pending.intent)},readCodexWindow,readIndex,pending.state),"metadata_only_unknown");
    expect(kv.store).toEqual(before);expect(pending.trigger.mock.calls.filter(([r])=>r.function_id==="state::set")).toHaveLength(count);
  });
  it("finalize-only physical binding accepts unchanged proof with equal audit and intent time",async()=>{
    const pending=await auditedPending();pending.audits()[0].timestamp=pending.intent.createdAt;
    const preview=await finalizePreview({expectedVersion:metadataAuditDigest(pending.intent)},readCodexWindow,readIndex,pending.state);
    const before=structuredClone(kv.store),count=pending.trigger.mock.calls.filter(([r])=>r.function_id==="state::set").length;
    const result=await finalizeApply(preview.expectedVersion,readCodexWindow,readIndex,pending.state);
    expect(result).toMatchObject({metadataUpdated:false,metadataOnlyMode:"finalize-audited"});
    const expected=structuredClone(before.get(KV.sessions)!.get(scope.sessionId)) as Session;delete expected.codexNativeCapture!.metadataIntent;
    expect(stored()).toEqual(expected);expect(pending.trigger.mock.calls.filter(([r])=>r.function_id==="state::set")).toHaveLength(count+1);
    expect(pending.audits()).toHaveLength(1);
  });
  it.each(["replaced-file", "moved-again", "audit-before-intent"] as const)(
    "finalize-only physical binding refuses %s without clearing or rewriting",async drift=>{
      const pending=await auditedPending();
      let targetPath=newPath,index:IndexReader=readIndex;
      if(drift==="replaced-file"){
        const bytes=await readFile(join(root,newPath));
        const replacement=join(root,"archived_sessions/rollout-finalize-replacement.jsonl");
        await writeFile(replacement,bytes);await rm(join(root,newPath));await rename(replacement,join(root,newPath));
        const current=await readCodexWindow({sourceRoot:root,sourcePath:newPath,sessionId:scope.sessionId,includeExcludedMessages:true});
        expect(current.cursor.fileIdentity).not.toBe(stored().codexNativeCapture!.cursor!.fileIdentity);
      }
      if(drift==="moved-again"){
        targetPath="archived_sessions/rollout-finalize-moved-again.jsonl";
        await rename(join(root,newPath),join(root,targetPath));
        index=vi.fn(async()=>{const page=indexPage();return {...page,entries:[{...page.entries[0],sourcePath:targetPath}]};}) as IndexReader;
      }
      if(drift==="audit-before-intent")pending.audits()[0].timestamp=new Date(Date.parse(pending.intent.createdAt)-1).toISOString();
      const before=structuredClone(kv.store),count=pending.trigger.mock.calls.filter(([r])=>r.function_id==="state::set").length;
      let failure:unknown;
      try {
        const options={metadataOnlyMode:"finalize-audited",sourcePath:targetPath};
        const preview=await metadata({...options,expectedVersion:metadataAuditDigest(pending.intent)},readCodexWindow,index,pending.state);
        await metadata({...options,dryRun:false,expectedVersion:preview.expectedVersion,reason:"synthetic exact finalization"},readCodexWindow,index,pending.state);
      }catch(error){failure=error;}
      expect(pending.trigger.mock.calls.filter(([r])=>r.function_id==="state::set")).toHaveLength(count);
      expect(failure).toMatchObject({code:"metadata_only_unknown"});expect(kv.store).toEqual(before);
      expect(stored().codexNativeCapture!.metadataIntent).toEqual(pending.intent);
    });
  it.each(["replace", "shutdown", "timeout"] as const)("finalize flush boundary preserves marker on %s before final source read",async fault=>{
    const pending=await auditedPending();
    const preview=await finalizePreview({expectedVersion:metadataAuditDigest(pending.intent)},readCodexWindow,readIndex,pending.state);
    const flush=pending.state.flush.bind(pending.state),before=structuredClone(kv.store);
    const controller=new AbortController();if(fault==="shutdown")shutdownSignal=controller.signal;
    let injected=false;
    vi.spyOn(pending.state,"flush").mockImplementation(async()=>{
      await flush();if(injected)return;injected=true;
      if(fault==="replace"){
        const bytes=await readFile(join(root,newPath)),replacement=join(root,"archived_sessions/rollout-flush-replacement.jsonl");
        await writeFile(replacement,bytes);await rm(join(root,newPath));await rename(replacement,join(root,newPath));
      }
      if(fault==="shutdown")controller.abort();
      if(fault==="timeout")vi.spyOn(performance,"now").mockReturnValue(1e12);
    });
    const count=pending.trigger.mock.calls.filter(([r])=>r.function_id==="state::set").length;
    let failure:unknown;try{await finalizeApply(preview.expectedVersion,readCodexWindow,readIndex,pending.state);}catch(error){failure=error;}
    expect(injected).toBe(true);expect(pending.trigger.mock.calls.filter(([r])=>r.function_id==="state::set")).toHaveLength(count);
    expect(failure).toMatchObject({code:"metadata_only_unknown"});expect(kv.store).toEqual(before);
    expect(stored().codexNativeCapture!.metadataIntent).toEqual(pending.intent);
  });
  it("finalize flush boundary uses one preview scan and exactly two apply scans",async()=>{
    const pending=await auditedPending(),reader=vi.fn(readCodexWindow);
    const preview=await finalizePreview({expectedVersion:metadataAuditDigest(pending.intent)},reader,readIndex,pending.state);
    expect(reader).toHaveBeenCalledOnce();reader.mockClear();
    const flush=pending.state.flush.bind(pending.state);let scansAtFirstFlush:number|undefined;
    vi.spyOn(pending.state,"flush").mockImplementation(async()=>{scansAtFirstFlush??=reader.mock.calls.length;await flush();});
    const result=await finalizeApply(preview.expectedVersion,reader,readIndex,pending.state);
    expect(result).toMatchObject({metadataUpdated:false});expect(reader).toHaveBeenCalledTimes(2);
    expect(scansAtFirstFlush).toBe(1);expect(stored().codexNativeCapture!.metadataIntent).toBeUndefined();expect(pending.audits()).toHaveLength(1);
  });
});

describe("canonical-json-v1 metadata audit digest", () => {
  it("sorts nested and numeric-looking object keys while retaining array order", () => {
    const a = { z: { b: 2, a: 1 }, "2": "two", "10": "ten", a: [{ y: true, x: null }] };
    const b = { a: [{ x: null, y: true }], "10": "ten", "2": "two", z: { a: 1, b: 2 } };
    expect(canonicalMetadataJson(a)).toBe('{"10":"ten","2":"two","a":[{"x":null,"y":true}],"z":{"a":1,"b":2}}');
    expect(metadataAuditDigest(a)).toBe(metadataAuditDigest(b));
    expect(metadataAuditDigest([1, 2])).not.toBe(metadataAuditDigest([2, 1]));
    expect(metadataAuditDigest({ value: 1 })).not.toBe(metadataAuditDigest({ value: 2 }));
    expect(metadataAuditDigest("1")).not.toBe(metadataAuditDigest(1));
  });
  it("uses JSON omission, null-array and finite-number serialization consistently across a JSON roundtrip", () => {
    const value = { omitted: undefined, nested: { missing: undefined, text: "\n\u0000한글", negativeZero: -0 },
      array: [undefined, , null, 1e30, Number.MAX_VALUE] };
    expect(metadataAuditDigest(value)).toBe(metadataAuditDigest(JSON.parse(JSON.stringify(value))));
    expect(canonicalMetadataJson({ x: undefined })).toBe("{}");
    expect(canonicalMetadataJson([undefined, , -0])).toBe("[null,null,0]");
    const nullPrototype = Object.assign(Object.create(null), { b: 2, a: 1 });
    expect(metadataAuditDigest(nullPrototype)).toBe(metadataAuditDigest({ a: 1, b: 2 }));
    const shared = { value: true };
    expect(metadataAuditDigest({ b: shared, a: shared })).toBe(metadataAuditDigest({ a: { value: true }, b: { value: true } }));
    const hidden = Object.defineProperty({ visible: true }, "hidden", { value: privateValue });
    expect(canonicalMetadataJson(hidden)).toBe('{"visible":true}');
  });
  it.each([undefined, NaN, Infinity, -Infinity, 1n, Symbol("private"), () => privateValue,
    new Date(0), new Map(), Object.create({ privateValue }), { toJSON: () => privateValue },
    { value: NaN }, { value: () => privateValue }, [Symbol("private")]])("rejects unsupported JSON domain case %# with a fixed safe error", value => {
    expect(() => metadataAuditDigest(value)).toThrowError("Unsupported metadata audit JSON value");
  });
  it("rejects accessors, symbols, array extras, cycles and resource-limit inputs without executing hooks", () => {
    const getter = vi.fn(() => privateValue), toJSON = vi.fn(() => privateValue);
    const accessor = Object.defineProperty({}, "secret", { enumerable: true, get: getter });
    const hiddenAccessor = Object.defineProperty({}, "secret", { get: getter });
    const arrayExtra = Object.assign([1], { privateValue });
    const hiddenArrayExtra = Object.defineProperty([1], "hidden", { value: privateValue });
    const symbolObject = { [Symbol("secret")]: privateValue };
    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    let depth: unknown = null; for (let i = 0; i < 66; i++) depth = { next: depth };
    const sparse = new Array(100000);
    for (const value of [accessor, hiddenAccessor, { toJSON }, arrayExtra, hiddenArrayExtra, symbolObject, cycle,
      depth, { a: sparse, b: sparse }]) {
      expect(() => metadataAuditDigest(value)).toThrowError("Unsupported metadata audit JSON value");
    }
    expect(getter).not.toHaveBeenCalled(); expect(toJSON).not.toHaveBeenCalled();
  });
});
