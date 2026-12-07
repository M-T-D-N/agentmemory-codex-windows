import { NativeSourceLifecycle, throwIfNativeSourceStopping, waitForShutdownTasks } from "../src/shutdown.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { registerCodexSourceBacklog, startCodexSourceScheduler, codexDiscoveryFailureReason } from "../src/functions/codex-source-backlog.js";
import * as qwenLifecycle from "../src/providers/local-qwen-lifecycle.js";
import { KV } from "../src/state/schema.js";
import { CodexCursorValidationError } from "../src/replay/codex-window.js";
import { CodexMetadataOnlyError } from "../src/functions/codex-source-metadata.js";
import { isCodexDiscoveryReason } from "../src/functions/codex-source-status.js";
import { CodexReadBudget, CodexReadBudgetError } from "../src/replay/codex-read-budget.js";
import type { Session } from "../src/types.js";
import { changeArchiveState } from "../src/functions/archive.js";

const session = (id: string) => ({ id, project: "p", agentId: "mine", status: "active", codexNativeCapture: {
  version: 1, status: "pending", checkedAt: "2026-01-01T00:00:00Z", cursor: { byteOffset: 0 },
} });
const drain = (overrides: object = {}) => ({ unknown: 0, captureUnknown: 0, requiresReconciliation: 0, graphFailures: 0, failures: [],
  discovery: { unknown: 0, reconcileRequired: 0, cycleComplete: false }, ...overrides });
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("bounded native source backlog", () => {
  it("distinguishes confirmed finalization pending without promoting historical unknown outcomes", () => {
    const pending = new CodexMetadataOnlyError(false, "synthetic-private-token", true);
    const reason = codexDiscoveryFailureReason(pending);
    expect(reason).toBe("native_source_metadata_finalization_pending");
    expect(isCodexDiscoveryReason(reason)).toBe(true);
    expect(codexDiscoveryFailureReason(new CodexMetadataOnlyError(true))).toBe("native_source_metadata_outcome_unknown");
    expect(codexDiscoveryFailureReason(new CodexMetadataOnlyError(false))).toBe("native_source_correspondence_unverified");
    expect(codexDiscoveryFailureReason({code:"metadata_only_pending"})).toBe("native_source_discovery_failed");
    expect(pending.message).not.toContain("synthetic-private-token");
    const contradictory = new CodexMetadataOnlyError(true, "synthetic-private-token", true);
    expect(contradictory.code).toBe("metadata_only_unknown");
    expect(contradictory.message).toContain("outcome is unknown");
    expect(codexDiscoveryFailureReason(contradictory)).toBe("native_source_metadata_outcome_unknown");
  });

  it("does not reread a recovered source after its prior issue is cleared during fast continuations", async () => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/synthetic");
    const sdk = mockSdk(), kv = mockKV(), calls: string[] = [];
    await kv.set(KV.sessions, "busy", session("busy"));
    await kv.set(KV.sessions, "recovered", { ...session("recovered"), codexNativeCapture: {
      ...session("recovered").codexNativeCapture, status: "unknown", issue: "native_source_missing",
    } });
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    sdk.registerFunction("mem::codex-source-discover", async () => ({ cycleComplete: true }));
    sdk.registerFunction("mem::codex-source-capture", async input => {
      const id = (input as { sessionId: string }).sessionId; calls.push(id);
      const row = (await kv.get<Session>(KV.sessions, id))!;
      const offset = id === "busy" ? row.codexNativeCapture!.cursor!.byteOffset + 1 : 100;
      const status = id === "busy" ? "pending" : "caught_up";
      await kv.set(KV.sessions, id, { ...row, codexNativeCapture: { ...row.codexNativeCapture!, status,
        issue: undefined, cursor: { ...row.codexNativeCapture!.cursor!, byteOffset: offset } } });
      return { status, inserted: 0, bytesReadThrough: offset, snapshotBytes: id === "busy" ? 1000 : 100 };
    });
    for (let i = 0; i < 5; i++) await sdk.trigger("mem::codex-source-drain", i ? { continueCapture: true } : {});
    expect((await kv.get<Session>(KV.sessions, "recovered"))!.codexNativeCapture!.issue).toBeUndefined();
    expect(calls.filter(id => id === "busy")).toHaveLength(20);
    expect(calls.filter(id => id === "recovered")).toHaveLength(1);
    await sdk.trigger("mem::codex-source-drain", {});
    expect(calls.filter(id => id === "recovered")).toHaveLength(2);
  });
  it("does not reread settled peers during fast continuations and checks them on normal polls", async () => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/synthetic");
    const sdk = mockSdk(), kv = mockKV(), calls: string[] = [];
    await kv.set(KV.sessions, "backlog", session("backlog"));
    await kv.set(KV.sessions, "settled", { ...session("settled"), codexNativeCapture: {
      ...session("settled").codexNativeCapture, status: "caught_up", cursor: { byteOffset: 100 },
    } });
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    sdk.registerFunction("mem::codex-source-discover", async () => ({ cycleComplete: true }));
    sdk.registerFunction("mem::codex-source-capture", async input => {
      const id = (input as { sessionId: string }).sessionId; calls.push(id);
      const row = (await kv.get<Session>(KV.sessions, id))!;
      const offset = id === "backlog" ? Math.min(row.codexNativeCapture!.cursor!.byteOffset + 100, 8000) : 100;
      const status = offset < 8000 && id === "backlog" ? "pending" : "caught_up";
      await kv.set(KV.sessions, id, { ...row, codexNativeCapture: { ...row.codexNativeCapture!, status,
        cursor: { ...row.codexNativeCapture!.cursor!, byteOffset: offset }, checkedAt: new Date().toISOString() } });
      return { status, inserted: 0, bytesReadThrough: offset, snapshotBytes: id === "backlog" ? 8000 : 100 };
    });
    let last;
    for (let i = 0; i < 20; i++) last = await sdk.trigger("mem::codex-source-drain", i ? { continueCapture: true } : {});
    expect(last).toMatchObject({ moreCaptureWork: false });
    expect(calls.filter(id => id === "backlog")).toHaveLength(80);
    expect(calls.filter(id => id === "settled")).toHaveLength(1);
    await sdk.trigger("mem::codex-source-drain", {});
    expect(calls.filter(id => id === "settled")).toHaveLength(2);
  });
  it("does not recapture a settled session while only discovery needs continuation", async () => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/synthetic");
    const sdk = mockSdk(), kv = mockKV(); let rounds = 0;
    await kv.set(KV.sessions, "settled", session("settled"));
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    sdk.registerFunction("mem::codex-source-discover", async () => ({ cycleComplete: ++rounds === 3 }));
    const capture = vi.fn(async () => {
      const row = (await kv.get<Session>(KV.sessions, "settled"))!;
      await kv.set(KV.sessions, row.id, { ...row, codexNativeCapture: { ...row.codexNativeCapture!, status: "caught_up",
        cursor: { ...row.codexNativeCapture!.cursor!, byteOffset: 100 } } });
      return { status: "caught_up", inserted: 0, bytesReadThrough: 100, snapshotBytes: 100 };
    });
    sdk.registerFunction("mem::codex-source-capture", capture);
    for (let i = 0; i < 3; i++) expect(await sdk.trigger("mem::codex-source-drain", i ? { continueCapture: true } : {}))
      .toMatchObject({ moreCaptureWork: i !== 2 });
    expect(capture).toHaveBeenCalledTimes(1);
  });
  it.each(["pending", "unknown"])("keeps a %s source without progress off fast retries but preserves normal recovery", async heldStatus => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/synthetic");
    const sdk = mockSdk(), kv = mockKV(), calls: string[] = [];
    for (const id of ["busy", "held"]) await kv.set(KV.sessions, id, session(id));
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    sdk.registerFunction("mem::codex-source-discover", async () => ({ cycleComplete: true }));
    sdk.registerFunction("mem::codex-source-capture", async input => {
      const id = (input as { sessionId: string }).sessionId; calls.push(id);
      const row = (await kv.get<Session>(KV.sessions, id))!;
      const offset = id === "busy" ? row.codexNativeCapture!.cursor!.byteOffset + 1 : 0;
      const status = id === "busy" ? "pending" : heldStatus;
      await kv.set(KV.sessions, id, { ...row, codexNativeCapture: { ...row.codexNativeCapture!,
        status: status as "pending" | "unknown", cursor: { byteOffset: offset } } });
      return { status, inserted: 0, bytesReadThrough: offset, snapshotBytes: 1000 };
    });
    for (let i = 0; i < 5; i++) await sdk.trigger("mem::codex-source-drain", i ? { continueCapture: true } : {});
    expect(calls.filter(id => id === "busy")).toHaveLength(20);
    expect(calls.filter(id => id === "held")).toHaveLength(1);
    expect((await kv.get<Session>(KV.sessions, "held"))!.codexNativeCapture!.status).toBe(heldStatus);
    await sdk.trigger("mem::codex-source-drain", {});
    expect(calls.filter(id => id === "held")).toHaveLength(2);
  });
  it("rechecks a changed canonical source during fast continuation", async () => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/synthetic");
    const sdk = mockSdk(), kv = mockKV(); await kv.set(KV.sessions, "source", session("source"));
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    sdk.registerFunction("mem::codex-source-discover", async () => ({ cycleComplete: true }));
    const capture = vi.fn(async () => {
      const row = (await kv.get<Session>(KV.sessions, "source"))!;
      await kv.set(KV.sessions, row.id, { ...row, codexNativeCapture: { ...row.codexNativeCapture!,
        status: "caught_up", cursor: { byteOffset: 100, fileIdentity: row.codexNativeCapture!.cursor!.fileIdentity } } });
      return { status: "caught_up", inserted: 0, bytesReadThrough: 100, snapshotBytes: 100 };
    });
    sdk.registerFunction("mem::codex-source-capture", capture);
    await sdk.trigger("mem::codex-source-drain", {});
    await sdk.trigger("mem::codex-source-drain", { continueCapture: true });
    expect(capture).toHaveBeenCalledTimes(1);
    const row = (await kv.get<Session>(KV.sessions, "source"))!;
    await kv.set(KV.sessions, row.id, { ...row, project: "changed-project", codexNativeCapture: {
      ...row.codexNativeCapture!, cursor: { byteOffset: 100, fileIdentity: "replacement" } } });
    await sdk.trigger("mem::codex-source-drain", { continueCapture: true });
    expect(capture).toHaveBeenCalledTimes(2);
  });
  it("preserves a normal poll arriving during an in-flight fast drain without competing work", async () => {
    vi.useFakeTimers(); let finish!: (value: unknown) => void;
    const held = new Promise(resolve => { finish = resolve; });
    const sdk = { trigger: vi.fn().mockResolvedValueOnce(drain({ moreCaptureWork: true }))
      .mockReturnValueOnce(held).mockResolvedValue(drain()) };
    const scheduler = startCodexSourceScheduler(sdk as never);
    try {
      await vi.advanceTimersByTimeAsync(100);
      expect(sdk.trigger).toHaveBeenCalledTimes(2);
      expect(sdk.trigger.mock.calls[1]![0]).toMatchObject({ payload: { continueCapture: true } });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sdk.trigger).toHaveBeenCalledTimes(2);
      finish(drain({ moreCaptureWork: true })); await vi.advanceTimersByTimeAsync(1);
      expect(sdk.trigger).toHaveBeenCalledTimes(3);
      expect(sdk.trigger.mock.calls[2]![0]).toMatchObject({ payload: {} });
      expect(sdk.trigger.mock.calls[2]![0].payload.continueCapture).toBeUndefined();
    } finally { finish(drain()); await scheduler.stop(); }
  });
  it("reports a fresh canonical read deadline without inventing an additional RPC failure", async () => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/native");
    const sdk = mockSdk(), kv = mockKV(); await kv.set(KV.sessions, "s", session("s"));
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    sdk.registerFunction("mem::codex-source-capture", async () => {
      const row = (await kv.get<Session>(KV.sessions, "s"))!;
      await kv.set(KV.sessions, "s", { ...row, codexNativeCapture: { ...row.codexNativeCapture!, status: "unknown",
        issue: "native_source_read_budget_exceeded", checkedAt: new Date().toISOString(),
        readBudget: new CodexReadBudget().usage() } });
      throw Error("Remote function failed: source read budget exceeded");
    });
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ captureUnknown: 1 });
    const failed = (await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture!;
    expect(failed.issue).toBe("native_source_read_budget_exceeded");
    expect(failed.cursor!.byteOffset).toBe(0); expect(failed.readBudget).toBeDefined();
    expect(failed.lastFailure).toBeUndefined();
  });
  it("does not persist shutdown as capture failure or start another source after cancellation", async () => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/synthetic");
    const sdk = mockSdk(), kv = mockKV(), lifecycle = new NativeSourceLifecycle();
    for (const id of ["a", "b"]) await kv.set(KV.sessions, id, session(id));
    const before = structuredClone(await kv.list(KV.sessions));
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine", lifecycle);
    sdk.registerFunction("mem::codex-source-discover", async () => ({ unknown: 0, reconcileRequired: 0, cycleComplete: true, failures: [] }));
    let finish!: () => void; const held = new Promise<void>(resolve => { finish = resolve; });
    const captured: string[] = [];
    sdk.registerFunction("mem::codex-source-capture", input => lifecycle.run(async () => {
      captured.push((input as { sessionId: string }).sessionId); await held; throwIfNativeSourceStopping(lifecycle.signal);
    }));
    const scheduler = startCodexSourceScheduler(sdk as never);
    try {
      await vi.waitFor(() => expect(captured).toEqual(["a"]));
      const stopped = waitForShutdownTasks([lifecycle.stop(), scheduler.stop()]);
      finish(); await stopped; scheduler.wake(); await Promise.resolve();
      expect(captured).toEqual(["a"]); expect(await kv.list(KV.sessions)).toEqual(before);
      expect(scheduler.status().consecutiveFailures).toBe(0);
      await expect(sdk.trigger("mem::codex-source-drain", {})).rejects.toThrow("shutdown requested");
    } finally { finish(); await scheduler.stop(); }
  });

  it("classifies only typed allowlisted cursor reasons and filesystem absence without leaking values", async () => {
    vi.useFakeTimers();
    const keys = ["version", "hold_mode", "file_identity", "source_identity", "byte_offset", "ordinal", "anchor", "parser"] as const;
    const typed = keys.map(reason => new CodexCursorValidationError({ reason, expectedDigest: "private/expected", observedDigest: "private/observed", snapshotBytes: 0 }));
    const invalid = ["private_source_secret", "__proto__", "constructor", null, 1, ["file_identity"], undefined].map(reason =>
      new CodexCursorValidationError({ reason } as never));
    invalid.push(new CodexCursorValidationError(null as never));
    const forged = Object.assign(Error("Codex source cursor is invalid, replaced or truncated; reconciliation is required"),
      { name: "CodexCursorValidationError", diagnostic: { reason: "file_identity" }, privatePath: "private/forged" });
    const missing = Object.assign(Error("private/missing secret text"), { code: "ENOENT", path: "private/missing" });
    const unknown = [forged, Error("private/unknown secret text"), { code: ["ENOENT"], path: "private/coercion" }, null];
    const reasons = [...typed, missing, ...invalid, ...unknown].map(codexDiscoveryFailureReason);
    expect(reasons).toEqual([...keys.map(reason => `native_source_cursor_invalid_${reason}`), "native_source_missing",
      ...[...invalid, ...unknown].map(() => "native_source_discovery_failed")]);
    const sdk = { trigger: vi.fn().mockResolvedValue(drain({ discovery: { unknown: reasons.length, reconcileRequired: 0,
      cycleComplete: true, failures: reasons.map((error, i) => ({ sessionId: `safe-${i}`, error })) } })) };
    const scheduler = startCodexSourceScheduler(sdk as never);
    try {
      await vi.advanceTimersByTimeAsync(0);
      const report = scheduler.status({ limit: 100 });
      expect(report.pipeline.discoveryRecords.map(row => row.reason).sort()).toEqual([...reasons].sort());
      expect(report.pipeline.discoveryDetailsComplete).toBe(false);
      expect(JSON.stringify(report)).not.toMatch(/private|expectedDigest|observedDigest|diagnostic|secret/);
      sdk.trigger.mockResolvedValue(drain({ discovery: { unknown: keys.length + 1, reconcileRequired: 0, cycleComplete: true,
        failures: reasons.slice(0, keys.length + 1).map((error, i) => ({ sessionId: `safe-${i}`, error })) } }));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(scheduler.status().pipeline.discoveryDetailsComplete).toBe(true);
    } finally { await scheduler.stop(); }
  });
  it("keeps exact safe discovery causes through scheduler reporting without leaking raw errors", async () => {
    vi.useFakeTimers();
    const failures = [
      new CodexReadBudgetError("decoded_bytes", new CodexReadBudget().usage()),
      Error("A complete supported native inventory is required before capture initialization"),
      Error("Unresolved capture correspondence or legacy forget provenance prevents initialization"),
      Error("Reviewed source hold no longer matches the native inventory"),
      Error("Source cwd reconciliation requires the same source identity and complete matching current cwd"),
      Error("Native capture cwd does not match the canonical session"),
      Error("private/source: private original text"),
    ];
    const reasons = failures.map(codexDiscoveryFailureReason);
    expect(reasons).toEqual(["native_source_read_budget_exceeded", "native_source_inventory_incomplete",
      "native_source_correspondence_unverified", "native_source_hold_changed", "native_source_scope_mismatch", "native_source_scope_mismatch", "native_source_discovery_failed"]);
    const sdk = { trigger: vi.fn().mockResolvedValue(drain({ discovery: { unknown: failures.length, reconcileRequired: 0,
      cycleComplete: true, failures: reasons.map((error, i) => ({ sessionId: `s${i}`, error })) } })) };
    const scheduler = startCodexSourceScheduler(sdk as never);
    try {
      await vi.advanceTimersByTimeAsync(0);
      const report = scheduler.status();
      expect(report.status).toBe("attention"); expect(report.pipeline.discoveryDetailsComplete).toBe(false);
      expect(report.pipeline.discoveryRecords.map(row => row.reason).sort()).toEqual([...reasons].sort());
      expect(JSON.stringify(report)).not.toContain("private");
      sdk.trigger.mockResolvedValue(drain({ discovery: { unknown: 5, reconcileRequired: 0, cycleComplete: true,
        failures: reasons.slice(0, 5).map((error, i) => ({ sessionId: `s${i}`, error })) } }));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(scheduler.status().pipeline.discoveryDetailsComplete).toBe(true);
    } finally { await scheduler.stop(); }
  });
  it("preserves a completed cycle timestamp while the next batch becomes incomplete", async () => {
    vi.useFakeTimers(); const sdk = { trigger: vi.fn().mockResolvedValue(drain({ captureCycleComplete: true })) };
    const scheduler = startCodexSourceScheduler(sdk as never);
    try {
      await vi.advanceTimersByTimeAsync(0); const first = scheduler.status().captureSnapshot;
      expect(first.lastCycleCompletedAt).not.toBeNull();
      sdk.trigger.mockResolvedValue(drain({ captureCycleComplete: false })); await vi.advanceTimersByTimeAsync(60_000);
      expect(scheduler.status().captureSnapshot).toMatchObject({ cycleComplete: false, lastCycleCompletedAt: first.lastCycleCompletedAt, workerStartedAt: first.workerStartedAt });
    } finally { await scheduler.stop(); }
  });
  it("keeps discovery records through unrelated successful batches and clears only a completed healthy cycle", async () => {
    vi.useFakeTimers();
    const sdk = { trigger: vi.fn().mockResolvedValue(drain({ graphFailures: 1,
      discovery: { unknown: 1, reconcileRequired: 0, cycleComplete: false,
        failures: [{ sessionId: "new-source", error: "unsupported_source" }] } })) };
    const scheduler = startCodexSourceScheduler(sdk as never);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(scheduler.status().pipeline).toMatchObject({ discoveryIssues: 1, graphFailures: 1,
        discoveryTargetCount: 1, discoveryRecords: [{ sessionId: "new-source", reason: "unsupported_source" }] });
      sdk.trigger.mockResolvedValue(drain());
      await vi.advanceTimersByTimeAsync(60_000);
      expect(scheduler.status().pipeline.discoveryRecords).toHaveLength(1);
      sdk.trigger.mockRejectedValue(Error("private transport path"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(scheduler.status().pipeline.schedulerFailures).toBe(1);
      sdk.trigger.mockResolvedValue(drain({ discovery: { unknown: 0, reconcileRequired: 0, cycleComplete: true } }));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(scheduler.status().pipeline.discoveryRecords).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(scheduler.status().pipeline).toMatchObject({ discoveryIssues: 0, schedulerFailures: 0,
        graphFailures: 0, discoveryIssueCount: 0, discoveryRecords: [] });
    } finally { await scheduler.stop(); }
  });

  it("reads the owner once per drain and applies owner changes on the next invocation", async () => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/native");
    const sdk = mockSdk(), kv = mockKV();
    let owner = "mine";
    const getOwner = vi.fn(() => owner);
    const calls: string[] = [];
    for (const id of ["mine-a", "mine-b"]) await kv.set(KV.sessions, id, session(id));
    await kv.set(KV.sessions, "replacement", { ...session("replacement"), agentId: "replacement" });
    registerCodexSourceBacklog(sdk as never, kv as never, getOwner);
    const discover = vi.fn(async () => ({ unknown: 0, reconcileRequired: 0, cycleComplete: true }));
    sdk.registerFunction("mem::codex-source-discover", discover);
    sdk.registerFunction("mem::codex-source-capture", async input => {
      calls.push((input as { sessionId: string }).sessionId);
      return { status: "caught_up", inserted: 0, bytesReadThrough: 100, snapshotBytes: 100 };
    });

    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ initializedSessions: 2, scannedSessions: 2 });
    expect(getOwner).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["mine-a", "mine-b"]);
    owner = "replacement";
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ initializedSessions: 1, scannedSessions: 1 });
    expect(getOwner).toHaveBeenCalledTimes(2);
    expect(calls).toEqual(["mine-a", "mine-b", "replacement"]);
    expect(discover).toHaveBeenCalledTimes(2);
    owner = "";
    expect(await sdk.trigger("mem::codex-source-drain", {})).toEqual({ disabled: true });
    expect(getOwner).toHaveBeenCalledTimes(3);
    expect(discover).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(3);
  });

  it("keeps immediate discovery capture inside the eight-source batch without skipping the ordinary sweep", async () => {
    vi.useFakeTimers(); vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/native");
    const sdk = mockSdk(), kv = mockKV(); const calls: string[] = []; let discoveries = 0;
    for (let i = 0; i < 30; i++) await kv.set(KV.sessions, `s${String(i).padStart(2, "0")}`, session(`s${String(i).padStart(2, "0")}`));
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    sdk.registerFunction("mem::codex-source-discover", async () => {
      discoveries++;
      if (discoveries === 2) await kv.set(KV.sessions, "new", session("new"));
      return { cycleComplete: true, readySessionIds: discoveries === 2 ? ["new"] : [] };
    });
    sdk.registerFunction("mem::codex-source-capture", async input => {
      calls.push((input as { sessionId: string }).sessionId);
      return { status: "caught_up", inserted: 0, bytesReadThrough: 100, snapshotBytes: 100 };
    });
    await sdk.trigger("mem::codex-source-drain", {});
    vi.setSystemTime(Date.now() + 60_000);
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ scannedSessions: 8, captureCycleComplete: false });
    expect(calls.slice(8)).toEqual(["new", "s08", "s09", "s10", "s11", "s12", "s13", "s14"]);
    await sdk.trigger("mem::codex-source-drain", {});
    expect(calls[16]).toBe("s15");
  });
  it("rediscovers changed sources during a slow unfinished capture sweep and captures them immediately", async () => {
    vi.useFakeTimers(); vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/native");
    const sdk = mockSdk(), kv = mockKV(); const calls: string[] = []; let discoveries = 0;
    for (let i = 0; i < 100; i++) await kv.set(KV.sessions, `s${String(i).padStart(3, "0")}`, session(`s${String(i).padStart(3, "0")}`));
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    sdk.registerFunction("mem::codex-source-discover", async () => {
      discoveries++;
      if (discoveries === 2) await kv.set(KV.sessions, "new-before-cursor", session("new-before-cursor"));
      return { unknown: 0, reconcileRequired: 0, cycleComplete: true,
        readySessionIds: discoveries === 2 ? ["new-before-cursor"] : [] };
    });
    sdk.registerFunction("mem::codex-source-capture", async input => {
      const id = (input as { sessionId: string }).sessionId; calls.push(id);
      vi.setSystemTime(Date.now() + 2_100);
      return { status: "caught_up", inserted: 0, bytesReadThrough: 100, snapshotBytes: 100 };
    });
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ captureCycleComplete: false });
    await sdk.trigger("mem::codex-source-drain", {}); expect(discoveries).toBe(1);
    vi.setSystemTime(Date.now() + 60_000);
    await sdk.trigger("mem::codex-source-drain", {});
    expect(discoveries).toBe(2);
    expect(calls).toContain("new-before-cursor");
    await sdk.trigger("mem::codex-source-drain", {});
    expect(calls.filter(id => id.startsWith("s"))).toEqual(["s000", "s001", "s002", "s003"]);
  });
  it("reports pending metadata reconciliation before capture or archived-source retirement", async () => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/synthetic");
    const sdk = mockSdk(), kv = mockKV();
    for (const [id, status] of [["live", "caught_up"], ["archived", "unknown"]]) {
      const row = session(id);
      await kv.set(KV.sessions, id, { ...row, codexNativeCapture: {
        ...row.codexNativeCapture, status, issue: status === "unknown" ? "native_source_missing" : undefined,
        metadataIntent: { version: "pending-synthetic" },
      } });
    }
    const target = { target: { kind: "session" as const, id: "archived" }, project: "p", action: "archive" as const };
    const preview = await changeArchiveState(kv as never, target);
    await changeArchiveState(kv as never, { ...target, dryRun: false, expectedRevision: preview.expectedRevision,
      expectedDigest: preview.expectedDigest, reason: "Synthetic archive" });
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    sdk.registerFunction("mem::codex-source-discover", async () => ({ cycleComplete: true, readySessionIds: ["live", "archived"] }));
    const capture = vi.fn();
    sdk.registerFunction("mem::codex-source-capture", capture);
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({
      initializedSessions: 2, requiresReconciliation: 2, captureUnknown: 0, sourceUnavailable: 0, archivedSourceUnavailable: 0, scannedSessions: 0,
    });
    expect(capture).not.toHaveBeenCalled();
  });

  it("preserves an earlier fast drain when a later prompt is submitted", async () => {
    vi.useFakeTimers();
    const sdk = { trigger: vi.fn().mockResolvedValueOnce(drain({ moreCaptureWork: true }))
      .mockResolvedValue(drain({ captureCycleComplete: true })) };
    const scheduler = startCodexSourceScheduler(sdk as never);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(scheduler.requestPromptCapture({ project: "p", sessionId: "s", promptTurnId: "turn" })).toBe(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(sdk.trigger).toHaveBeenCalledWith({ function_id: "mem::codex-source-drain", payload: { continueCapture: true, naturalCycleToken: expect.any(String) } });
      expect(scheduler.status().pendingPromptCaptures).toBe(1);
      sdk.trigger.mockResolvedValueOnce({ promptCaptured: true, status: "caught_up" });
      await vi.advanceTimersByTimeAsync(150);
      expect(sdk.trigger).toHaveBeenCalledWith({ function_id: "mem::codex-source-capture",
        payload: { project: "p", sessionId: "s", promptTurnId: "turn" } });
      expect(scheduler.status().pendingPromptCaptures).toBe(0);
    } finally { await scheduler.stop(); }
  });

  it("retires only explicitly archived absent sources and re-enables checks on restore", async () => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/native");
    const sdk = mockSdk(), kv = mockKV(), calls: string[] = [];
    for (const [id, issue] of [["absent", "native_source_missing"], ["permission", "native_source_read_failed"], ["readable", undefined]]) {
      const row = session(id!);
      await kv.set(KV.sessions, id!, { ...row, codexNativeCapture: { ...row.codexNativeCapture, status: issue ? "unknown" : "pending", issue } });
      const input = { target: { kind: "session" as const, id: id! }, project: "p", action: "archive" as const };
      const preview = await changeArchiveState(kv as never, input);
      await changeArchiveState(kv as never, { ...input, dryRun: false, expectedRevision: preview.expectedRevision,
        expectedDigest: preview.expectedDigest, reason: "Reviewed test session" });
    }
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    sdk.registerFunction("mem::codex-source-capture", async input => {
      calls.push((input as { sessionId: string }).sessionId);
      return { status: "caught_up", inserted: 0, bytesReadThrough: 100, snapshotBytes: 100 };
    });
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ archivedSourceUnavailable: 1, sourceUnavailable: 0, scannedSessions: 2 });
    expect(calls).toEqual(["permission", "readable"]);
    const input = { target: { kind: "session" as const, id: "absent" }, project: "p", action: "restore" as const };
    const preview = await changeArchiveState(kv as never, input);
    await changeArchiveState(kv as never, { ...input, dryRun: false, expectedRevision: preview.expectedRevision,
      expectedDigest: preview.expectedDigest, reason: "Resume source checks" });
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ archivedSourceUnavailable: 0, sourceUnavailable: 0, scannedSessions: 3 });
    expect(calls).toContain("absent");
  });
  it("reports absent sources from canonical state even when RPC drops the filesystem code, then resumes", async () => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/native");
    const sdk = mockSdk(), kv = mockKV();
    for (const id of ["a", "b"]) await kv.set(KV.sessions, id, session(id));
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    sdk.registerFunction("mem::codex-source-discover", async () => ({ unknown: 0, cycleComplete: true }));
    sdk.registerFunction("mem::codex-source-capture", async input => {
      const id = (input as { sessionId: string }).sessionId;
      if (id === "a") {
        const row = (await kv.get<Session>(KV.sessions, id))!;
        await kv.set(KV.sessions, id, { ...row, codexNativeCapture: { ...row.codexNativeCapture!, status: "unknown", issue: "native_source_missing" } });
        throw Error("Remote function failed");
      }
      return { status: "caught_up", inserted: 0, bytesReadThrough: 100, snapshotBytes: 100 };
    });
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ windows: 1, captureUnknown: 1, sourceUnavailable: 1,
      failures: [{ sessionId: "a", reason: "native_source_missing", error: "Remote function failed" }] });
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ captureUnknown: 1, sourceUnavailable: 1 });
    sdk.registerFunction("mem::codex-source-capture", async () => ({ status: "caught_up", inserted: 0, bytesReadThrough: 100, snapshotBytes: 100 }));
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ captureUnknown: 0, sourceUnavailable: 0, failures: [] });
  });
  it("retains an RPC failure across unrelated batches and scheduler restart until canonical success", async () => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/native");
    const sdk = mockSdk(), kv = mockKV();
    for (let i = 0; i < 10; i++) await kv.set(KV.sessions, `s${i}`, session(`s${i}`));
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    const capture = vi.fn(async input => {
      const id = (input as { sessionId: string }).sessionId;
      if (id === "s0") throw Error("private path and transport details");
      return { status: "caught_up", inserted: 0, bytesReadThrough: 100, snapshotBytes: 100 };
    });
    sdk.registerFunction("mem::codex-source-capture", capture);
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ captureUnknown: 1 });
    const failed = await kv.get<Session>(KV.sessions, "s0");
    expect(failed?.codexNativeCapture).toMatchObject({ status: "unknown", issue: "native_capture_rpc_failed" });
    expect(JSON.stringify(failed)).not.toContain("private path");
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ captureUnknown: 1, failures: [] });
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ captureUnknown: 1 });
    sdk.registerFunction("mem::codex-source-capture", async input => {
      const id = (input as { sessionId: string }).sessionId;
      const current = (await kv.get<Session>(KV.sessions, id))!;
      await kv.set(KV.sessions, id, { ...current, codexNativeCapture: {
        ...current.codexNativeCapture!, status: "caught_up", issue: undefined, lastFailure: undefined, checkedAt: new Date().toISOString() } });
      return { status: "caught_up", inserted: 0, bytesReadThrough: 100, snapshotBytes: 100 };
    });
    await sdk.trigger("mem::codex-source-drain", {});
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ captureUnknown: 0, failures: [] });
  });
  it("does not replace a concurrent proven capture success or resurrect a removed session after RPC failure", async () => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/native");
    const sdk = mockSdk(), kv = mockKV();
    await kv.set(KV.sessions, "new-success", session("new-success"));
    await kv.set(KV.sessions, "removed", session("removed"));
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    sdk.registerFunction("mem::codex-source-capture", async input => {
      const id = (input as { sessionId: string }).sessionId;
      if (id === "removed") await kv.delete(KV.sessions, id);
      else await kv.set(KV.sessions, id, { ...session(id), observationCount: 99,
        codexNativeCapture: { ...session(id).codexNativeCapture, status: "caught_up", checkedAt: new Date().toISOString() } });
      throw Error("acknowledgement failed");
    });
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ captureUnknown: 0 });
    expect(await kv.get(KV.sessions, "removed")).toBeNull();
    expect(await kv.get(KV.sessions, "new-success")).toMatchObject({ observationCount: 99,
      codexNativeCapture: { status: "caught_up" } });
  });
  it("retains absent source counts outside the current batch and does not classify other unknowns as absent", async () => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/native");
    const sdk = mockSdk(), kv = mockKV();
    for (let i = 0; i < 10; i++) await kv.set(KV.sessions, `s${i}`, { ...session(`s${i}`),
      ...(i > 7 ? { codexNativeCapture: { ...session(`s${i}`).codexNativeCapture, status: "unknown",
        issue: i === 8 ? "native_source_missing" : "native_source_read_failed" } } : {}) });
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    sdk.registerFunction("mem::codex-source-capture", async () => ({ status: "caught_up", inserted: 0, bytesReadThrough: 100, snapshotBytes: 100 }));
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ scannedSessions: 8, captureUnknown: 2, sourceUnavailable: 1 });
  });
  it("keeps source absence visible as attention and validates its count", async () => {
    vi.useFakeTimers();
    const sdk = { trigger: vi.fn().mockResolvedValue(drain({ captureUnknown: 1, sourceUnavailable: 1 })) };
    const scheduler = startCodexSourceScheduler(sdk as never);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(scheduler.status()).toMatchObject({ status: "attention", sourceUnavailable: 1, captureIssues: 1 });
      sdk.trigger.mockResolvedValue(drain({ sourceUnavailable: 2 }));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(scheduler.status().consecutiveFailures).toBe(1);
      sdk.trigger.mockResolvedValue(drain());
      await vi.advanceTimersByTimeAsync(60_000);
      expect(scheduler.status()).toMatchObject({ status: "checking", sourceUnavailable: 0, captureIssues: 0 });
    } finally { await scheduler.stop(); }
  });
  it("separates non-unique components and marks the retained snapshot stale after a failed refresh", async () => {
    vi.useFakeTimers();
    const sdk = { trigger: vi.fn().mockResolvedValue(drain({ captureUnknown: 2, requiresReconciliation: 1,
      failures: [{ sessionId: "same-as-unknown" }], captureCycleComplete: false,
      unresolvedCaptures: 9, sourceHolds: 1, archivedSourceUnavailable: 5 })) };
    const scheduler = startCodexSourceScheduler(sdk as never);
    try {
      expect(scheduler.status().captureSnapshot).toMatchObject({ freshness: "unobserved", observedAt: null });
      await vi.advanceTimersByTimeAsync(0);
      const first = scheduler.status();
      expect(first).toMatchObject({ status: "attention", captureIssues: 4, captureSnapshot: {
        counting: "non_unique_component_sum", uniqueSessionCount: null, scope: "latest_drain",
        cycleComplete: false, freshness: "current", components: {
          unknownSessions: 2, reconciliationSessions: 1, batchFailureEvents: 1,
        },
      } });
      first.captureSnapshot.components.unknownSessions = 999;
      expect(scheduler.status().captureSnapshot.components.unknownSessions).toBe(2);
      sdk.trigger.mockRejectedValue(Error("transport unavailable"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(scheduler.status().captureSnapshot).toMatchObject({ observedAt: first.captureSnapshot.observedAt,
        freshness: "stale", components: { unknownSessions: 2, reconciliationSessions: 1, batchFailureEvents: 1 } });
      sdk.trigger.mockResolvedValue(drain({ unresolvedCaptures: 9, sourceHolds: 1, archivedSourceUnavailable: 5,
        captureCycleComplete: true }));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(scheduler.status()).toMatchObject({ status: "checking", captureIssues: 0,
        captureSnapshot: { freshness: "current", cycleComplete: true,
          components: { unknownSessions: 0, reconciliationSessions: 0, batchFailureEvents: 0 } } });
    } finally { await scheduler.stop(); }
  });
  it("finishes a large native sweep without waiting one minute per batch or being reordered by hooks", async () => {
    vi.useFakeTimers(); vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/native");
    const sdk = mockSdk(); const kv = mockKV(); const calls: string[] = [];
    for (let i = 0; i < 400; i++) { const row = session(`s${String(i).padStart(3, "0")}`); await kv.set(KV.sessions, row.id, row); }
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    sdk.registerFunction("mem::codex-source-discover", async () => ({ unknown: 0, reconcileRequired: 0, cycleComplete: true }));
    sdk.registerFunction("mem::codex-source-capture", async input => {
      const id = (input as { sessionId: string }).sessionId; calls.push(id);
      // A hook can update a later source before the scheduler reaches it.
      const later = await kv.get<Session>(KV.sessions, "s399");
      await kv.set(KV.sessions, "s399", { ...later, codexNativeCapture: { ...later!.codexNativeCapture, checkedAt: new Date().toISOString() } });
      return { status: "caught_up", inserted: id === "s399" ? 1 : 0, bytesReadThrough: 100, snapshotBytes: 100 };
    });
    const scheduler = startCodexSourceScheduler(sdk as never);
    try {
      await vi.advanceTimersByTimeAsync(6_000);
      expect(calls).toHaveLength(400); expect(new Set(calls).size).toBe(400);
      expect(calls.at(-1)).toBe("s399");
      expect(scheduler.status().lastCaptureCycleCompletedAt).not.toBeNull();
      await vi.advanceTimersByTimeAsync(5_000); expect(calls).toHaveLength(400);
    } finally { await scheduler.stop(); }
  });

  it("continues progressing large sources across bounded rounds, then returns to idle polling", async () => {
    vi.useFakeTimers(); vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/native");
    const sdk = mockSdk(); const kv = mockKV(); let offset = 0; let calls = 0;
    await kv.set(KV.sessions, "large", session("large"));
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    sdk.registerFunction("mem::codex-source-discover", async () => ({ unknown: 0, reconcileRequired: 0, cycleComplete: true }));
    sdk.registerFunction("mem::codex-source-capture", async () => {
      calls++; offset = Math.min(1000, offset + 100);
      const row = await kv.get<Session>(KV.sessions, "large");
      const status = offset < 1000 ? "pending" : "caught_up";
      await kv.set(KV.sessions, "large", { ...row, codexNativeCapture: { ...row!.codexNativeCapture, status, cursor: { byteOffset: offset } } });
      return { status, inserted: 1, bytesReadThrough: offset, snapshotBytes: 1000 };
    });
    const scheduler = startCodexSourceScheduler(sdk as never);
    try {
      await vi.advanceTimersByTimeAsync(1_000); expect(offset).toBe(1000); expect(calls).toBe(10);
      await vi.advanceTimersByTimeAsync(5_000); expect(calls).toBe(10);
    } finally { await scheduler.stop(); }
  });

  it("does not spin on an unfinished source tail or continue after scheduler stop", async () => {
    vi.useFakeTimers(); vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/native");
    const sdk = mockSdk(); const kv = mockKV(); let calls = 0;
    await kv.set(KV.sessions, "waiting", session("waiting"));
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    sdk.registerFunction("mem::codex-source-discover", async () => ({ unknown: 0, reconcileRequired: 0, cycleComplete: true }));
    sdk.registerFunction("mem::codex-source-capture", async () => {
      calls++; return { status: "pending", inserted: 0, bytesReadThrough: 0, snapshotBytes: 100 };
    });
    const scheduler = startCodexSourceScheduler(sdk as never);
    await vi.advanceTimersByTimeAsync(10_000); expect(calls).toBe(1);
    await scheduler.stop(); await vi.advanceTimersByTimeAsync(120_000); expect(calls).toBe(1);
  });
  it("uses exact existing initialized scope and reports sessions needing reconciliation", async () => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/native");
    const sdk = mockSdk(); const kv = mockKV();
    for (const row of [session("good"), { ...session("other"), agentId: "other-agent" },
      { ...session("excluded"), captureExcluded: true, captureExclusionReason: "codex_internal_prompt" },
      { ...session("restore"), codexNativeCapture: { version: 1, status: "reconcile_required" } }]) await kv.set(KV.sessions, row.id, row);
    const calls: unknown[] = [];
    sdk.registerFunction("mem::codex-source-capture", async input => { calls.push(input); return { status: "caught_up", inserted: 1, bytesReadThrough: 100, snapshotBytes: 100 }; });
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ initializedSessions: 2, requiresReconciliation: 1, scannedSessions: 1, inserted: 1, failures: [] });
    expect(calls).toEqual([{ project: "p", sessionId: "good" }]);
  });
  it("continues native capture while reporting retained unresolved records to health", async () => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/native");
    const sdk = mockSdk(); const kv = mockKV();
    const current = session("partial");
    await kv.set(KV.sessions, current.id, { ...current, codexNativeCapture: { ...current.codexNativeCapture,
      unresolvedCaptures: [{ observationId: "legacy", fingerprint: "a".repeat(64) }] } });
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    sdk.registerFunction("mem::codex-source-capture", async () => ({ status: "caught_up", inserted: 1, bytesReadThrough: 100, snapshotBytes: 100 }));
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ scannedSessions: 1, inserted: 1, unresolvedCaptures: 1, requiresReconciliation: 0 });
    sdk.registerFunction("mem::codex-source-drain", async () => drain({ unresolvedCaptures: 1 }));
    vi.useFakeTimers();
    const scheduler = startCodexSourceScheduler(sdk as never);
    try { await vi.advanceTimersByTimeAsync(0); expect(scheduler.status()).toMatchObject({ status: "checking", captureIssues: 0, unresolvedCaptures: 1 }); }
    finally { await scheduler.stop(); }
  });
  it("advances through source IDs and stops rereading an incomplete tail with no progress", async () => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/native");
    const sdk = mockSdk(); const kv = mockKV();
    for (let i = 0; i < 10; i++) { const row = session(`s${i.toString().padStart(2, "0")}`); await kv.set(KV.sessions, row.id, row); }
    const calls: string[] = [];
    sdk.registerFunction("mem::codex-source-capture", async input => {
      const id = (input as { sessionId: string }).sessionId; calls.push(id);
      const row = await kv.get<Session>(KV.sessions, id);
      await kv.set(KV.sessions, id, { ...row, codexNativeCapture: { ...row!.codexNativeCapture, checkedAt: "2026-09-13T00:00:00Z" } });
      return { status: "pending", inserted: 0, bytesReadThrough: 0, snapshotBytes: 100 };
    });
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ scannedSessions: 8, windows: 8 });
    expect(calls).toHaveLength(8);
    await sdk.trigger("mem::codex-source-drain", {});
    expect(calls.slice(8, 10)).toEqual(["s08", "s09"]);
  });
  it("advances the sweep past a slow failed source and resets its position when the owner changes", async () => {
    vi.useFakeTimers(); vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/native");
    const sdk = mockSdk(); const kv = mockKV(); const calls: string[] = []; let owner = "mine";
    for (const id of ["a", "b"]) await kv.set(KV.sessions, id, session(id));
    registerCodexSourceBacklog(sdk as never, kv as never, () => owner);
    sdk.registerFunction("mem::codex-source-discover", async () => ({ cycleComplete: true }));
    sdk.registerFunction("mem::codex-source-capture", async input => {
      const id = (input as { sessionId: string }).sessionId; calls.push(id);
      vi.setSystemTime(Date.now() + 2_100);
      if (id === "a") throw Error("source inaccessible");
      return { status: "caught_up", inserted: 0, bytesReadThrough: 100, snapshotBytes: 100 };
    });
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ captureCycleComplete: false, moreCaptureWork: true });
    await sdk.trigger("mem::codex-source-drain", {}); expect(calls).toEqual(["a", "b"]);
    await sdk.trigger("mem::codex-source-drain", {});
    owner = "replacement"; await kv.set(KV.sessions, "a", { ...session("a"), agentId: owner });
    await sdk.trigger("mem::codex-source-drain", {}); expect(calls.slice(-2)).toEqual(["a", "a"]);
  });

  it("keeps failures distinct from successful capture and proceeds to another source", async () => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/native");
    const sdk = mockSdk(); const kv = mockKV();
    for (const id of ["a", "b"]) await kv.set(KV.sessions, id, session(id));
    sdk.registerFunction("mem::codex-source-capture", async input => {
      if ((input as { sessionId: string }).sessionId === "a") throw Error("source inaccessible");
      return { status: "caught_up", inserted: 0, bytesReadThrough: 100, snapshotBytes: 100 };
    });
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ scannedSessions: 2, windows: 1,
      failures: [{ sessionId: "a", error: "source inaccessible" }] });
  });
  it("coalesces wakes and waits for the exact in-flight drain on shutdown", async () => {
    vi.useFakeTimers();
    let resolve!: (value: unknown) => void;
    const sdk = { trigger: vi.fn(() => new Promise(done => { resolve = done; })) };
    const scheduler = startCodexSourceScheduler(sdk as never);
    try {
      await Promise.resolve();
      expect(sdk.trigger).toHaveBeenCalledTimes(1);
      scheduler.wake(); await vi.advanceTimersByTimeAsync(60_000);
      expect(sdk.trigger).toHaveBeenCalledTimes(1);
      const stopped = scheduler.stop(); resolve(drain()); await stopped;
      await vi.advanceTimersByTimeAsync(120_000); scheduler.wake();
      expect(sdk.trigger).toHaveBeenCalledTimes(1);
    } finally { resolve?.({}); await scheduler.stop(); }
  });

  it("retains discovery issues until a complete clean cycle, without treating a batch as whole-corpus completion", async () => {
    vi.useFakeTimers();
    const sdk = { trigger: vi.fn().mockResolvedValue(drain({ discovery: { unknown: 1, reconcileRequired: 2 } })) };
    const scheduler = startCodexSourceScheduler(sdk as never);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(scheduler.status()).toMatchObject({ status: "attention", discoveryIssues: 3, lastDiscoveryCompletedAt: null });
      sdk.trigger.mockResolvedValue(drain({ discovery: { cycleComplete: true } }));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(scheduler.status()).toMatchObject({ status: "attention", discoveryIssues: 3 });
      expect(scheduler.status().lastDiscoveryCompletedAt).not.toBeNull();
      sdk.trigger.mockResolvedValue(drain());
      await vi.advanceTimersByTimeAsync(60_000);
      expect(scheduler.status()).toMatchObject({ status: "attention", discoveryIssues: 3 });
      sdk.trigger.mockResolvedValue(drain({ discovery: { cycleComplete: true } }));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(scheduler.status()).toMatchObject({ status: "checking", discoveryIssues: 0 });
    } finally { await scheduler.stop(); }
  });

  it("reports repeated failures, an overdue live drain, and disabled discovery without starting competing work", async () => {
    vi.useFakeTimers();
    const sdk = { trigger: vi.fn().mockRejectedValue(Error("private/path/source")) };
    const scheduler = startCodexSourceScheduler(sdk as never);
    let finish: ((value: unknown) => void) | undefined;
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(scheduler.status()).toMatchObject({ status: "attention", consecutiveFailures: 2, lastCompletedAt: null });
      expect(JSON.stringify(scheduler.status())).not.toContain("private/path");
      sdk.trigger.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
      await vi.advanceTimersByTimeAsync(240_000);
      expect(scheduler.status().status).toBe("stalled");
      expect(sdk.trigger).toHaveBeenCalledTimes(3);
      finish!(drain({ discovery: { disabled: true } })); await vi.advanceTimersByTimeAsync(0);
      expect(scheduler.status()).toMatchObject({ status: "disabled", consecutiveFailures: 0 });
      sdk.trigger.mockResolvedValue({}); await vi.advanceTimersByTimeAsync(60_000);
      expect(scheduler.status().consecutiveFailures).toBe(1);
    } finally { finish?.(drain()); await scheduler.stop(); }
  });

  it("reports unknown sources outside the current eight-session capture batch", async () => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/native");
    const sdk = mockSdk(); const kv = mockKV();
    for (let i = 0; i < 9; i++) await kv.set(KV.sessions, `s${i}`, { ...session(`s${i}`),
      ...(i === 8 ? { codexNativeCapture: { ...session(`s${i}`).codexNativeCapture, status: "unknown" } } : {}) });
    sdk.registerFunction("mem::codex-source-capture", async () => ({ status: "caught_up", inserted: 0, bytesReadThrough: 100, snapshotBytes: 100 }));
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ scannedSessions: 8, captureUnknown: 1 });
  });

  it("counts canonical graph errors across sources but preserves ordinary Qwen yield as waiting", async () => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/native");
    const sdk = mockSdk(); const kv = mockKV();
    for (const [id, error, status] of [["failed", "fetch failed", "deferred"],
      ["yield", "local_qwen_deferred:foreground_requested", "deferred"],
      ["busy", "local_qwen_deferred:slot_busy", "deferred"], ["recovered", "fetch failed", "complete"]]) {
      await kv.set(KV.sessions, id!, { ...session(id!), semanticGraphStatus: status, semanticGraphLastError: error });
    }
    sdk.registerFunction("mem::codex-source-capture", async () => ({ status: "caught_up", inserted: 0, bytesReadThrough: 100, snapshotBytes: 100 }));
    registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ graphFailures: 1 });
  });
});


it("separates held connection-refused history from current graph faults without mutating records", async () => {
  vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT","C:/native");
  const policy=vi.spyOn(qwenLifecycle,"localQwenBackgroundDeferral").mockReturnValue("background_held");
  const sdk=mockSdk(),kv=mockKV();
  for (const [id,error] of [["off","local_qwen_transport_failed:ECONNREFUSED:127.0.0.1:8000"],
    ["reset","local_qwen_transport_failed:ECONNRESET:127.0.0.1:8000"],["xml","invalid_graph_xml"]]) {
    await kv.set(KV.sessions,id!,{...session(id!),semanticGraphStatus:"deferred",semanticGraphLastError:error});
  }
  sdk.registerFunction("mem::codex-source-capture",async()=>({status:"caught_up",inserted:0,bytesReadThrough:100,snapshotBytes:100}));
  registerCodexSourceBacklog(sdk as never,kv as never,()=>"mine");
  expect(await sdk.trigger("mem::codex-source-drain",{})).toMatchObject({graphFailures:2,graphHeldTransportHistory:1});
  expect(await kv.get(KV.sessions,"off")).toMatchObject({semanticGraphLastError:"local_qwen_transport_failed:ECONNREFUSED:127.0.0.1:8000"});
  policy.mockReturnValue(undefined);
  expect(await sdk.trigger("mem::codex-source-drain",{})).toMatchObject({graphFailures:3,graphHeldTransportHistory:0});
});


describe("prompt append follow-up on the canonical scheduler", () => {
  it("retains prompts while startup indexes load and captures the latest input before regular draining", async () => {
    vi.useFakeTimers();
    const requests: Array<{function_id:string;payload?:{promptTextDigest?:string}}> = [];
    const sdk = { trigger: vi.fn(async (request: typeof requests[number]) => {
      requests.push(request);
      return request.function_id === "mem::codex-source-capture" ? {status:"caught_up",promptCaptured:true} : drain();
    }) };
    const scheduler = startCodexSourceScheduler(sdk as never, {deferStart:true});
    const input = {project:"p",sessionId:"active",promptTurnId:"same",promptTextDigest:"a".repeat(64)};
    try {
      expect(scheduler.requestPromptCapture(input)).toBe(true);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(scheduler.requestPromptCapture({...input,promptTextDigest:"b".repeat(64)})).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);
      scheduler.wake();
      expect(requests).toEqual([]);
      expect(scheduler.status().pendingPromptCaptures).toBe(1);
      scheduler.start(); scheduler.start(); await vi.advanceTimersByTimeAsync(0);
      expect(requests.map(row=>row.function_id)).toEqual(["mem::codex-source-capture","mem::codex-source-drain"]);
      expect(requests[0]?.payload?.promptTextDigest).toBe("b".repeat(64));
      expect(scheduler.status().pendingPromptCaptures).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(requests).toHaveLength(3);
    } finally { await scheduler.stop(); }
  });
  it("can stop before startup completes without capturing or later restarting", async () => {
    vi.useFakeTimers(); const sdk={trigger:vi.fn()};
    const scheduler=startCodexSourceScheduler(sdk as never,{deferStart:true});
    expect(scheduler.requestPromptCapture({project:"p",sessionId:"s",promptTurnId:"t"})).toBe(true);
    await scheduler.stop(); scheduler.start(); scheduler.wake();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sdk.trigger).not.toHaveBeenCalled();
    expect(scheduler.status()).toMatchObject({status:"stopped",pendingPromptCaptures:0});
  });
  it("retries a not-yet-written prompt, coalesces its hook, and drains other sessions between attempts", async () => {
    vi.useFakeTimers(); let available = false;
    const calls: string[] = [];
    const sdk = { trigger: vi.fn(async (request: {function_id: string}) => {
      calls.push(request.function_id);
      return request.function_id === "mem::codex-source-capture" ? {status:"caught_up",promptCaptured:available} : drain();
    }) };
    const scheduler = startCodexSourceScheduler(sdk as never);
    try {
      await vi.advanceTimersByTimeAsync(0);
      const input = {project:"p",sessionId:"active",promptTurnId:"new-turn"};
      expect(scheduler.requestPromptCapture(input)).toBe(true);
      expect(scheduler.requestPromptCapture(input)).toBe(true);
      await vi.advanceTimersByTimeAsync(250);
      expect(calls).toEqual(["mem::codex-source-drain","mem::codex-source-capture","mem::codex-source-drain"]);
      available = true; await vi.advanceTimersByTimeAsync(1000);
      expect(scheduler.status().pendingPromptCaptures).toBe(0);
      expect(calls.slice(-2)).toEqual(["mem::codex-source-capture","mem::codex-source-drain"]);
    } finally { await scheduler.stop(); }
  });
  it("cannot remove a newer turn queued while the older request is in flight, and shutdown waits", async () => {
    vi.useFakeTimers(); let finish!: (value: unknown) => void;
    const captured: string[] = [];
    const sdk = { trigger: vi.fn(async (request: {function_id:string;payload:{promptTurnId:string;promptTextDigest?:string}}) => {
      if (request.function_id !== "mem::codex-source-capture") return drain();
      captured.push(request.payload.promptTextDigest!);
      return new Promise(resolve => {finish=resolve;});
    }) };
    const scheduler = startCodexSourceScheduler(sdk as never);
    const input={project:"p",sessionId:"active",promptTurnId:"same",promptTextDigest:"a".repeat(64)};
    await vi.advanceTimersByTimeAsync(0); scheduler.requestPromptCapture(input);
    await vi.advanceTimersByTimeAsync(250);
    scheduler.requestPromptCapture({...input,promptTextDigest:"b".repeat(64)});
    finish({status:"caught_up",promptCaptured:true}); await vi.advanceTimersByTimeAsync(0);
    expect(scheduler.status().pendingPromptCaptures).toBe(1);
    await vi.advanceTimersByTimeAsync(250); expect(captured).toEqual(["a".repeat(64),"b".repeat(64)]);
    let stopped=false; const stopping=scheduler.stop().then(()=>{stopped=true;});
    await Promise.resolve(); expect(stopped).toBe(false);
    finish({status:"caught_up",promptCaptured:true}); await stopping;
    expect(scheduler.requestPromptCapture(input)).toBe(false);
    await vi.advanceTimersByTimeAsync(120000); expect(captured).toEqual(["a".repeat(64),"b".repeat(64)]);
  });
  it("bounds failed retries and pending sessions without starving regular drains or leaking errors", async () => {
    vi.useFakeTimers(); const sdk={trigger:vi.fn(async (request:{function_id:string})=>{
      if(request.function_id==="mem::codex-source-capture") throw Error("private path or source text");
      return drain();
    })};
    const scheduler=startCodexSourceScheduler(sdk as never);
    try {
      await vi.advanceTimersByTimeAsync(0);
      scheduler.requestPromptCapture({project:"p",sessionId:"active",promptTurnId:"new"});
      await vi.advanceTimersByTimeAsync(14250);
      expect(sdk.trigger.mock.calls.filter(([r])=>r.function_id==="mem::codex-source-capture")).toHaveLength(4);
      expect(sdk.trigger.mock.calls.filter(([r])=>r.function_id==="mem::codex-source-drain")).toHaveLength(5);
      expect(scheduler.status()).toMatchObject({pendingPromptCaptures:0,consecutiveFailures:4});
      expect(JSON.stringify(scheduler.status())).not.toContain("private");
      for(let i=0;i<64;i++) expect(scheduler.requestPromptCapture({project:"p",sessionId:String(i),promptTurnId:"t"})).toBe(true);
      expect(scheduler.requestPromptCapture({project:"p",sessionId:"overflow",promptTurnId:"t"})).toBe(false);
    } finally {await scheduler.stop();}
  });
});
