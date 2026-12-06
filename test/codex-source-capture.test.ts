import { seedCodexThreadIndex } from "./helpers/codex-index-fixture.js";
import { DatabaseSync } from "node:sqlite";
import { registerApiTriggers } from "../src/triggers/api.js";
import { NativeSourceLifecycle } from "../src/shutdown.js";
import { CodexReadBudget } from "../src/replay/codex-read-budget.js";
import { zstdCompressSync } from "node:zlib";
import { discoverCodexSession } from "../src/functions/codex-source-discovery.js";
import { queryAudit } from "../src/functions/audit.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, writeFile, appendFile, rm, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { initializeCodexSourceCapture, captureCodexSourceWindow } from "../src/functions/codex-source-capture.js";
import { KV } from "../src/state/schema.js";
import { withObservationWrite } from "../src/state/observation-write.js";
import type { CompressedObservation, Session } from "../src/types.js";
import { changeArchiveState, readArchiveVisibility } from "../src/functions/archive.js";
import { readCodexWindow } from "../src/replay/codex-window.js";
import { createHash } from "node:crypto";
import { inspectCodexSource } from "../src/functions/codex-source-inspect.js";
import { codexSessionForTransfer } from "../src/replay/codex-capture-state.js";
import { retainCodexForgetExclusions, codexExclusionId } from "../src/functions/codex-capture-exclusion.js";

describe("native source capture checkpoints", () => {
  it("reuses a committed compressed EOF after reader cache loss without reading or decoding source bytes", async () => {
    await writeFile(join(root, sourcePath + ".zst"), zstdCompressSync(await readFile(join(root, sourcePath))));
    await rm(join(root, sourcePath)); await initialize(); await capture();
    const before = structuredClone((await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture!);
    const rows = structuredClone(await kv.list(KV.observations("s")));
    vi.resetModules();
    const fresh = await import("../src/functions/codex-source-capture.js");
    const { CodexReadBudget: FreshBudget } = await import("../src/replay/codex-read-budget.js");
    const budget = new FreshBudget({ maxPhysicalBytes: 1, maxDecodedBytes: 1 });
    expect(await fresh.captureCodexSourceWindow(kv as never, scope, { ...managed(), readBudget: budget })).toMatchObject({ status: "caught_up", inserted: 0 });
    expect(budget.usage()).toMatchObject({ physicalBytes: 0, decodedBytes: 0 });
    expect((await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture!.cursor).toEqual(before.cursor);
    expect(await kv.list(KV.observations("s"))).toEqual(rows);
  });

  it("preserves a nonzero compressed cursor on a real reader deadline and resumes once without duplicates", async () => {
    await writeFile(join(root, sourcePath + ".zst"), zstdCompressSync(await readFile(join(root, sourcePath))));
    await rm(join(root, sourcePath)); await initialize(); await capture();
    const before = structuredClone((await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture!);
    const rows = structuredClone(await kv.list(KV.observations("s")));
    vi.resetModules();
    const fresh = await import("../src/functions/codex-source-capture.js");
    const reader = await import("../src/replay/codex-window.js");
    const { CodexReadBudget: FreshBudget } = await import("../src/replay/codex-read-budget.js");
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const budget = new FreshBudget({ maxMilliseconds: 30_000 });
    const wrap = budget.physical.bind(budget);
    budget.physical = file => wrap({ stat: () => file.stat(), read: async (...args) => {
      const result = await file.read(...args); clock.mockReturnValue(30_001); return result;
    } });
    try {
      await expect(fresh.captureCodexSourceWindow(kv as never, scope, { ...managed(), readBudget: budget },
        { readWindow: reader.readCodexWindow })).rejects.toMatchObject({ reason: "elapsed_time" });
    } finally { clock.mockRestore(); }
    const failed = (await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture!;
    expect(failed).toMatchObject({ status: "unknown", issue: "native_source_read_budget_exceeded", cursor: before.cursor,
      readBudgetReason: "elapsed_time", readBudget: { decodedBytes: 0, elapsedMilliseconds: 30_001 } });
    expect(await kv.list(KV.observations("s"))).toEqual(rows);
    const retryBudget = new FreshBudget({ maxPhysicalBytes: 1, maxDecodedBytes: 1 });
    expect(await fresh.captureCodexSourceWindow(kv as never, scope, { ...managed(), readBudget: retryBudget })).toMatchObject({ inserted: 0, status: "caught_up" });
    expect((await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture!.issue).toBeUndefined();
    expect((await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture!.readBudget).toBeUndefined();
    expect((await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture!.readBudgetReason).toBeUndefined();
    expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await kv.list(KV.observations("s"))).toEqual(rows);
  });

  it.each(["replacement", "plain_return", "missing", "invalid_ordinal", "invalid_parser"])("does not reuse a compressed EOF after %s", async change => {
    const original = await readFile(join(root, sourcePath));
    await writeFile(join(root, sourcePath + ".zst"), zstdCompressSync(original));
    await rm(join(root, sourcePath)); await initialize(); await capture();
    const before = structuredClone((await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture!.cursor);
    const rows = structuredClone(await kv.list(KV.observations("s")));
    if (change === "invalid_ordinal" || change === "invalid_parser") {
      const row = (await kv.get<Session>(KV.sessions, "s"))!;
      if (change === "invalid_ordinal") row.codexNativeCapture!.cursor.ordinal = -1;
      else row.codexNativeCapture!.cursor.parser.normalUserSeen = "invalid" as never;
      Object.assign(before, structuredClone(row.codexNativeCapture!.cursor));
      await kv.set(KV.sessions, "s", row);
    } else if (change === "plain_return") await writeFile(join(root, sourcePath), original);
    else { await rename(join(root, sourcePath + ".zst"), join(root, sourcePath + ".old"));
      if (change === "replacement") await writeFile(join(root, sourcePath + ".zst"), zstdCompressSync(original)); }
    await expect(capture()).rejects.toThrow();
    const after = (await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture!;
    expect(after.status).toBe(change === "missing" ? "unknown" : "reconcile_required");
    expect(after.cursor).toEqual(before); expect(await kv.list(KV.observations("s"))).toEqual(rows);
  });

  it("cancels a source read without persisting failure or a false checkpoint and resumes once", async () => {
    await initialize(); await capture();
    await appendFile(join(root, sourcePath), JSON.stringify(message("shutdown-next", 30, "synthetic next user turn")) + "\n");
    const before = structuredClone(await kv.get(KV.sessions, "s")), rows = await kv.list(KV.observations("s"));
    const controller = new AbortController();
    await expect(captureCodexSourceWindow(kv as never, scope, { ...managed(), signal: controller.signal }, {
      readWindow: async options => { controller.abort(); return readCodexWindow(options); },
    })).rejects.toThrow("shutdown requested");
    expect(await kv.get(KV.sessions, "s")).toEqual(before); expect(await kv.list(KV.observations("s"))).toEqual(rows);
    expect(await capture()).toMatchObject({ inserted: 1, status: "caught_up" });
    expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" });
  });

  it("cancels an ordinary capture's pending physical read through the production reader and leaves its checkpoint unchanged", async () => {
    await initialize(); await capture();
    await appendFile(join(root, sourcePath), JSON.stringify(message("pending-physical", 30, "synthetic pending read")) + "\n");
    const before = structuredClone(await kv.get(KV.sessions, "s")), rows = await kv.list(KV.observations("s"));
    const lifecycle = new NativeSourceLifecycle(), budget = new CodexReadBudget({ maxMilliseconds: 30_000 }, lifecycle.signal);
    let started!: () => void, release!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
    const physical = budget.physical.bind(budget);
    budget.physical = file => physical({ stat: () => file.stat(), read: async (...args) => { started(); await held; return file.read(...args); } });
    const running = lifecycle.run(() => captureCodexSourceWindow(kv as never, scope, { ...managed(), signal: lifecycle.signal, readBudget: budget }));
    const rejected = expect(running).rejects.toThrow("shutdown requested"); await reading;
    let done = false; const stopped = lifecycle.stop().then(() => { done = true; });
    await Promise.resolve(); expect(done).toBe(false); release(); await rejected; await stopped;
    expect(await kv.get(KV.sessions, "s")).toEqual(before); expect(await kv.list(KV.observations("s"))).toEqual(rows);
    expect(await capture()).toMatchObject({ inserted: 1, status: "caught_up" });
  });

  it("propagates cancellation through actual REST and nested SDK capture registrations without a permanent failure", async () => {
    await initialize(); await capture();
    await appendFile(join(root, sourcePath), JSON.stringify(message("nested-cancel", 30, "synthetic nested request")) + "\n");
    const before = structuredClone(await kv.get(KV.sessions, "s")), rows = await kv.list(KV.observations("s"));
    const lifecycle = new NativeSourceLifecycle(), sdk = mockSdk({ looseTrigger: true }), get = kv.get;
    let started!: () => void, release!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", root); vi.stubEnv("AGENT_ID", "codex-global");
    try {
      registerApiTriggers(sdk as never, kv as never, async () => ({ context: "", blocks: 0, tokens: 0 }), "synthetic-secret",
        undefined, undefined, undefined, undefined, lifecycle);
      kv.get = async (scope, key) => { if (scope === KV.sessions && key === "s") { started(); await held; } return get(scope, key); };
      const request = sdk.trigger("api::session::start", { headers: { authorization: "Bearer synthetic-secret" },
        body: { action: "capture-source", sessionId: "s", project: "p" } });
      await reading; const stopping = lifecycle.stop(); release();
      expect(await request).toMatchObject({ status_code: 409, body: { success: false, error: "Native source shutdown requested" } });
      await stopping; kv.get = get;
      expect(await kv.get(KV.sessions, "s")).toEqual(before); expect(await kv.list(KV.observations("s"))).toEqual(rows);
      await expect(sdk.trigger("mem::codex-source-capture", scope)).rejects.toThrow("shutdown requested");
    } finally { kv.get = get; vi.unstubAllEnvs(); }
  });

  it("finishes an initialization already committing when shutdown is requested", async () => {
    const expected = await preview(), controller = new AbortController(), set = kv.set;
    let started = false;
    kv.set = async (scope, key, value) => { if (!started) { started = true; controller.abort(); } return set(scope, key, value); };
    const result = await initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: false,
      expectedVersion: expected.expectedVersion, reason: "synthetic shutdown boundary" }, { ...managed(), signal: controller.signal });
    kv.set = set;
    expect(started).toBe(true); expect(result).toMatchObject({ initialized: true, dryRun: false });
    expect(await capture()).toMatchObject({ status: "caught_up" });
  });

  it("finishes an already-started capture commit and resumes without duplicate observations", async () => {
    await initialize();
    const controller = new AbortController(), set = kv.set;
    let started = false;
    kv.set = async (scope, key, value) => { if (!started) { started = true; controller.abort(); } return set(scope, key, value); };
    const result = await captureCodexSourceWindow(kv as never, scope, { ...managed(), signal: controller.signal });
    kv.set = set;
    expect(started).toBe(true); expect(result.status).toBe("caught_up");
    const rows = await kv.list(KV.observations("s"));
    expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" }); expect(await kv.list(KV.observations("s"))).toEqual(rows);
  });

  it("stores an unknown boundary diagnostic and preserves repeated unknown boundaries without duplicate rows", async () => {
    await initialize(); await capture(); const before = await kv.list(KV.observations("s"));
    await appendFile(join(root, sourcePath), JSON.stringify({ type: "response_item", payload: { type: "future_type" } }) + "\n");
    const blocked = await capture(); expect(blocked.status).toBe("unknown");
    const current = await kv.get<Session>(KV.sessions, "s");
    expect(current!.codexNativeCapture!.recordDiagnostic).toMatchObject({ payloadType: "future_type", recordType: "response_item" });
    delete current!.codexNativeCapture!.recordDiagnostic; await kv.set(KV.sessions, "s", current); await capture();
    expect((await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture!.recordDiagnostic?.payloadType).toBe("future_type");
    expect(await capture()).toMatchObject({ inserted: 0, status: "unknown" }); expect(await kv.list(KV.observations("s"))).toEqual(before);
  });
  it.each([false, true])("preserves historical privacy through inspection, preview and continuation with legacy fields=%s", async legacy => {
    const raw = "identifier_sk-" + "a".repeat(32);
    await appendFile(join(root, sourcePath), JSON.stringify(assistantMessage("historical-final", 25, raw)) + "\n");
    await initialize(); await capture();
    const rows = await kv.list<CompressedObservation>(KV.observations("s"));
    const target = rows.find(row => row.codexSource?.nativeMessageId === "historical-final")!;
    const narrative = "identifier_[REDACTED_SECRET]";
    const stored: CompressedObservation = { ...target, narrative, codexSource: { ...target.codexSource!, textDigest: createHash("sha256").update(narrative).digest("hex") } };
    if (legacy) {
      delete stored.project;
      stored.timestamp = new Date(Date.parse(target.timestamp) + 1500).toISOString();
      stored.codexSource!.legacyExcludedReason = "assistant_without_normal_user";
    }
    await kv.set(KV.observations("s"), target.id, stored);
    const archiveTarget = { kind: "observation" as const, id: target.id, sessionId: "s" };
    const archivePlan = await changeArchiveState(kv as never, { project: "p", target: archiveTarget, action: "archive", dryRun: true });
    await changeArchiveState(kv as never, { project: "p", target: archiveTarget, action: "archive", dryRun: false,
      expectedRevision: (archivePlan as any).expectedRevision, expectedDigest: (archivePlan as any).expectedDigest, reason: "synthetic historical privacy preservation" });
    const before = structuredClone(await kv.list(KV.observations("s")));
    const archive = (await readArchiveVisibility(kv as never))(archiveTarget);
    const inspected = await inspectCodexSource(kv as never, { ...scope, sourcePath }, managed());
    expect(inspected).toMatchObject({ readOnly: true, status: "ready", completeNativeInventory: true, unmatchedCaptureCount: 0 });
    expect(inspected.counts.blocked ?? 0).toBe(0);
    const first = await preview(), retry = await preview();
    expect(first).toMatchObject({ adopt: 0, missing: 0, historicalPrivacyPreserved: [{ observationId: target.id,
      currentTextDigest: createHash("sha256").update(raw).digest("hex"), textDigest: stored.codexSource.textDigest }] });
    expect(retry).toEqual(first);
    expect(await kv.list(KV.observations("s"))).toEqual(before);
    expect((await readArchiveVisibility(kv as never))(archiveTarget)).toEqual(archive);
    expect(JSON.stringify(first)).not.toContain(raw);
    await initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: false,
      expectedVersion: first.expectedVersion, reason: "synthetic historical privacy apply and continuation" }, managed());
    expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await kv.list(KV.observations("s"))).toEqual(before);
    expect((await readArchiveVisibility(kv as never))(archiveTarget)).toEqual(archive);
    const savedSession = JSON.parse(JSON.stringify(await kv.get(KV.sessions, "s")));
    await kv.set(KV.sessions, "s", savedSession);
    await appendFile(join(root, sourcePath), JSON.stringify(message("after-historical-checkpoint-reload", 30, "new incremental content")) + "\n");
    expect(await capture()).toMatchObject({ inserted: 1, status: "caught_up" });
    expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await kv.get(KV.observations("s"), target.id)).toEqual(stored);
  });
  it("rejects existing option and inventory-bound errors before opening a source", async () => {
    const state = structuredClone(await kv.get(KV.sessions, "s"));
    const unavailable = { ...managed(), sourceRoot: join(root, "missing-source-root") };
    await expect(initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: true },
      { ...unavailable, maxInventoryWindows: 2000 })).rejects.toThrow("Invalid native inventory window bound");
    await expect(initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: "invalid" as never },
      unavailable)).rejects.toThrow("Capture initialization requires an explicit preview");
    expect(await kv.get(KV.sessions, "s")).toEqual(state);
  });
  it("bounds an explicit maintenance deadline and binds it to the initialization preview", async () => {
    const unavailable = { ...managed(), sourceRoot: join(root, "missing-source-root") };
    for (const readTimeoutMilliseconds of [29_999, 90_001, 40_000.5, NaN, "90000" as never]) {
      await expect(initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: true,
        readTimeoutMilliseconds }, unavailable)).rejects.toThrow("Invalid capture initialization read timeout");
    }
    const input = { ...scope, sourcePath, dryRun: true, readTimeoutMilliseconds: 90_000 };
    const plan = await initializeCodexSourceCapture(kv as never, input, managed());
    await expect(initializeCodexSourceCapture(kv as never, { ...input, dryRun: false, readTimeoutMilliseconds: 30_000,
      expectedVersion: plan.expectedVersion, reason: "changed maintenance deadline" }, managed())).rejects.toThrow("preview is stale");
    await initializeCodexSourceCapture(kv as never, { ...input, dryRun: false,
      expectedVersion: plan.expectedVersion, reason: "bounded synthetic maintenance initialization" }, managed());
    expect(await capture()).toMatchObject({ inserted: 2, status: "caught_up" });
  });
  it("captures newly appended input in isolated state after a completed checkpoint", async () => {
    await initialize(); await capture();
    const before = await kv.list<CompressedObservation>(KV.observations("s"));
    await appendFile(join(root, sourcePath), JSON.stringify(message("fresh-increment", 33, "new increment")) + "\n");
    expect(await capture()).toMatchObject({ status: "caught_up", inserted: 1, issue: null });
    expect(await kv.list(KV.observations("s"))).toHaveLength(before.length + 1);
    expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" });
  });
  it("resumes a fully captured transfer at its verified end but still captures missing native input", async () => {
    await initialize(); await capture();
    const prior = (await kv.get<Session>(KV.sessions, "s"))!;
    const originals = structuredClone(await kv.list<CompressedObservation>(KV.observations("s")));
    await kv.set(KV.sessions, "s", codexSessionForTransfer(prior));
    const complete = await preview();
    expect(complete).toMatchObject({ missing: 0, adopt: 0, recoverRaw: 0, sourceHoldCount: 0, unresolvedCaptureCount: 0 });
    await initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: false,
      expectedVersion: complete.expectedVersion, reason: "verified complete transferred source" }, managed());
    expect((await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture!.cursor!.byteOffset)
      .toBe(prior.codexNativeCapture!.cursor!.byteOffset);
    expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await kv.list(KV.observations("s"))).toEqual(originals);
    await appendFile(join(root, sourcePath), JSON.stringify(message("missing-after-full-inventory", 35, "new source input")) + "\n");
    const missing = await preview(); expect(missing.missing).toBe(1);
    await initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: false,
      expectedVersion: missing.expectedVersion, reason: "collect actual missing source input" }, managed());
    expect(await capture()).toMatchObject({ inserted: 1, status: "caught_up" });
    expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" });
    for (const row of originals) expect(await kv.get(KV.observations("s"), row.id)).toEqual(row);
  });
  it("requires an explicit complete preview for an identical raw replacement and retries without duplicates", async () => {
    await initialize(); await capture();
    const originals = structuredClone(await kv.list(KV.observations("s")));
    const path = join(root, sourcePath), bytes = await readFile(path);
    await writeFile(path + ".replacement", bytes); await rm(path); await rename(path + ".replacement", path);
    await expect(capture()).rejects.toThrow("reconciliation is required");
    const blocked = structuredClone(await kv.get(KV.sessions, "s"));
    expect(blocked).toMatchObject({ codexNativeCapture: { status: "reconcile_required", cursorDiagnostic: { reason: "file_identity" } } });
    const plan = await preview(); expect(plan).toMatchObject({ missing: 0, adopt: 0 });
    expect(await kv.get(KV.sessions, "s")).toEqual(blocked);
    await initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: false,
      expectedVersion: plan.expectedVersion, reason: "synthetic identical replacement verified" }, managed());
    expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await kv.list(KV.observations("s"))).toEqual(originals);
    const stale = await preview();
    await appendFile(path, JSON.stringify(message("after-preview", 40, "synthetic new input")) + "\n");
    await expect(initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: false,
      expectedVersion: stale.expectedVersion, reason: "stale synthetic plan" }, managed())).rejects.toThrow("preview is stale");
    expect(await kv.list(KV.observations("s"))).toEqual(originals);
  });
  it.each(["content_changed", "truncated"])("keeps a compressed %s replacement blocked with originals unchanged", async change => {
    await initialize(); await capture();
    const originals = structuredClone(await kv.list(KV.observations("s")));
    const path = join(root, sourcePath), rows = (await readFile(path, "utf8")).trimEnd().split("\n");
    if (change === "truncated") rows.pop();
    else {
      const index = rows.findIndex(row => JSON.parse(row).payload?.id === "m1");
      expect(index).toBeGreaterThan(0);
      const changed = JSON.parse(rows[index]); changed.payload.content = [{ type: "input_text", text: "changed original" }]; rows[index] = JSON.stringify(changed);
    }
    await writeFile(path + ".zst", zstdCompressSync(Buffer.from(rows.join("\n") + "\n"))); await rm(path);
    await expect(capture()).rejects.toThrow("reconciliation is required");
    const blocked = structuredClone(await kv.get(KV.sessions, "s"));
    await expect(preview()).rejects.toThrow("correspondence");
    await expect(preview()).rejects.toThrow("correspondence");
    expect(await kv.get(KV.sessions, "s")).toEqual(blocked);
    expect(await kv.list(KV.observations("s"))).toEqual(originals);
  });
  it("automatically verifies an unchanged compressed archive and preserves the completed cursor and originals", async () => {
    await initialize(); await capture();
    const prior = (await kv.get<Session>(KV.sessions, "s"))!;
    const originals = structuredClone(await kv.list(KV.observations("s")));
    const raw = await readFile(join(root, sourcePath));
    await writeFile(join(root, sourcePath + ".zst"), zstdCompressSync(raw)); await rm(join(root, sourcePath));
    await expect(capture()).rejects.toThrow("reconciliation is required");
    const outcome = await discoverCodexSession(kv as never, { status: "candidate", sessionId: "s", sourcePath,
      cwd: prior.cwd, source: prior.codexNativeCapture!.source.source, threadSource: "user",
      createdAt: prior.startedAt, updatedAt: new Date().toISOString(), archived: true },
      { sourceRoot: root, agentId: "codex-global", projectForCwd: () => "p" });
    expect(outcome.status).toBe("initialized");
    const changed = (await kv.get<Session>(KV.sessions, "s"))!;
    expect(changed.codexNativeCapture!.cursor!.fileIdentity).toMatch(/^zstd:/);
    expect(changed.codexNativeCapture!.cursor!.byteOffset).toBe(prior.codexNativeCapture!.cursor!.byteOffset);
    expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await kv.list(KV.observations("s"))).toEqual(originals);
    expect((await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture!.lastFailure).toBeUndefined();
    await writeFile(join(root, sourcePath), raw);
    await expect(capture()).rejects.toThrow("reconciliation is required");
    expect((await discoverCodexSession(kv as never, { status: "candidate", sessionId: "s", sourcePath,
      cwd: prior.cwd, source: prior.codexNativeCapture!.source.source, threadSource: "user",
      createdAt: prior.startedAt, updatedAt: new Date().toISOString(), archived: false },
      { sourceRoot: root, agentId: "codex-global", projectForCwd: () => "p" })).status).toBe("initialized");
    expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await kv.list(KV.observations("s"))).toEqual(originals);
  });
  it("replays a compressed archive when complete verification finds a missing original", async () => {
    await initialize(); await capture();
    const before = await kv.list<CompressedObservation>(KV.observations("s"));
    await kv.delete(KV.observations("s"), before[0].id);
    const raw = await readFile(join(root, sourcePath));
    await writeFile(join(root, sourcePath + ".zst"), zstdCompressSync(raw)); await rm(join(root, sourcePath));
    const plan = await preview(); expect(plan.missing).toBe(1);
    await initialize();
    expect((await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture!.cursor!.byteOffset).toBe(0);
    expect(await capture()).toMatchObject({ status: "caught_up", inserted: 1 });
    expect(await kv.list(KV.observations("s"))).toHaveLength(before.length);
  });
  it("does not promote changed compressed source metadata as an automatic transport transition", async () => {
    await initialize(); await capture();
    const prior = (await kv.get<Session>(KV.sessions, "s"))!;
    const lines = (await readFile(join(root, sourcePath), "utf8")).split("\n");
    const header = JSON.parse(lines[0]); header.payload.timestamp = "2026-10-14T00:00:00.000Z"; lines[0] = JSON.stringify(header);
    await writeFile(join(root, sourcePath + ".zst"), zstdCompressSync(Buffer.from(lines.join("\n")))); await rm(join(root, sourcePath));
    await expect(capture()).rejects.toThrow();
    const before = structuredClone(await kv.get(KV.sessions, "s"));
    const result = await discoverCodexSession(kv as never, { status: "candidate", sessionId: "s", sourcePath,
      cwd: prior.cwd, source: prior.codexNativeCapture!.source.source, threadSource: "user",
      createdAt: prior.startedAt, updatedAt: new Date().toISOString(), archived: true },
      { sourceRoot: root, agentId: "codex-global", projectForCwd: () => "p" });
    expect(result).toMatchObject({ status: "reconcile_required", reason: "source_identity_changed" });
    expect(await kv.get(KV.sessions, "s")).toEqual(before);
  });

  it("repairs a stale approval-review preview from complete normal source history", async () => {
    await initialize(); await capture();
    const current = await kv.get<Session>(KV.sessions, "s");
    await kv.set(KV.sessions, "s", { ...current!, firstPrompt: "The following is the Codex agent history added since your last approval assessment. Continue the same review conversation.",
      codexNativeCapture: { ...current!.codexNativeCapture!, cursor: { ...current!.codexNativeCapture!.cursor!, parser: { ...current!.codexNativeCapture!.cursor!.parser, normalUserSeen: false, internalTurn: true } } } });
    const before = await kv.list(KV.observations("s"));
    expect(await preview()).toHaveProperty("restoredFirstPromptSourceKey");
    await initialize();
    const repaired = await kv.get<Session>(KV.sessions, "s");
    expect(repaired!.firstPrompt).toBeTruthy();
    expect(repaired!.firstPrompt).not.toContain("approval assessment");
    await capture();
    expect(await kv.list(KV.observations("s"))).toEqual(before);
  });

  it("requires a real normal source request and preserves explicit exclusion during approval preview recovery", async () => {
    await initialize(); await capture();
    const current = await kv.get<Session>(KV.sessions, "s");
    const stale = { ...current!, firstPrompt: "The following is the Codex agent history added since your last approval assessment. Continue the same review conversation." };
    await kv.set(KV.sessions, "s", { ...stale, captureExcluded: true });
    await expect(preview()).rejects.toThrow("proven canonical session owner");
    await kv.set(KV.sessions, "s", stale);
    const header = (await readFile(join(root, sourcePath), "utf8")).split("\n")[0];
    await writeFile(join(root, sourcePath), header + "\n");
    await expect(preview()).rejects.toThrow("normal user source message");
    expect(await kv.get(KV.sessions, "s")).toEqual(stale);
  });

  it("reconciles a proved header cwd relocation only through an explicit bound preview", async () => {
    await initialize(); await capture();
    const originals = structuredClone(await kv.list(KV.observations("s")));
    const lines = (await readFile(join(root, sourcePath), "utf8")).trimEnd().split("\n");
    const header = JSON.parse(lines[0]); header.payload.cwd = "D:/relocated/p"; lines[0] = JSON.stringify(header);
    await writeFile(join(root, sourcePath), lines.join("\n") + "\n");
    await expect(capture()).rejects.toThrow("reconciliation is required");
    expect((await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture).toMatchObject({
      status: "reconcile_required", issue: "native_source_cursor_invalid" });
    await expect(preview()).rejects.toThrow("cwd does not match");
    const index = new DatabaseSync(join(root,"state_5.sqlite"));
    try { index.prepare("UPDATE threads SET cwd = ? WHERE id = ?").run("D:/relocated/p","s"); } finally { index.close(); }
    const input = { ...scope, sourcePath, dryRun: true, reconcileSourceCwd: true };
    const plan = await initializeCodexSourceCapture(kv as never, input, managed());
    expect(plan).toMatchObject({ previousCwd: session.cwd, reconciledSourceCwd: "d:\\relocated\\p" });
    await expect(initializeCodexSourceCapture(kv as never, { ...input, reconcileSourceCwd: false,
      dryRun: false, expectedVersion: plan.expectedVersion, reason: "changed request" }, managed())).rejects.toThrow();
    await initializeCodexSourceCapture(kv as never, { ...input, dryRun: false,
      expectedVersion: plan.expectedVersion, reason: "verified same source header relocation" }, managed());
    expect(await kv.get(KV.sessions, "s")).toMatchObject({ cwd: "d:\\relocated\\p", project: "p", agentId: "codex-global" });
    expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await kv.list(KV.observations("s"))).toEqual(originals);
  });
  it("rejects a changed source timestamp even when cwd reconciliation is explicitly requested", async () => {
    await initialize(); await capture();
    const before = structuredClone(await kv.get(KV.sessions, "s"));
    const lines = (await readFile(join(root, sourcePath), "utf8")).trimEnd().split("\n");
    const header = JSON.parse(lines[0]); header.payload.cwd = "D:/changed/p"; header.payload.timestamp = "2026-09-14T00:00:00Z";
    lines[0] = JSON.stringify(header); await writeFile(join(root, sourcePath), lines.join("\n") + "\n");
    await expect(initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: true,
      reconcileSourceCwd: true }, managed())).rejects.toThrow("same source identity");
    expect(await kv.get(KV.sessions, "s")).toEqual(before);
  });
  it("preserves incidental Page metadata without letting it block real source reconciliation", async () => {
    await initialize(); await capture();
    const ambient = { ...legacy("ambient", 1), narrative: '<external_codex_apps_open_page>{"page_id":null}</external_codex_apps_open_page>',
      codexSource: { version: 1 as const, key: "a".repeat(64), nativeMessageId: "incidental-page", kind: "user" as const,
        timestamp: message("ambient", 1).timestamp, ordinal: 1, byteOffset: 1, textDigest: "b".repeat(64) } };
    await kv.set(KV.observations("s"), ambient.id, ambient);
    expect(await preview()).toMatchObject({ unresolvedCaptureCount: 0 });
    await initialize(); await capture();
    expect(await kv.get(KV.observations("s"), ambient.id)).toEqual(ambient);
    const changed = { ...ambient, id: "actual-user", narrative: "A new real user request" };
    await kv.set(KV.observations("s"), changed.id, changed);
    await expect(preview()).rejects.toThrow("Unresolved capture correspondence");
  });

  it("clears an earlier failed-call marker on a real unchanged source success", async () => {
    await initialize(); await capture(async () => {});
    const prior = (await kv.get<Session>(KV.sessions, "s"))!;
    await kv.set(KV.sessions, "s", { ...prior, codexNativeCapture: { ...prior.codexNativeCapture!,
      lastFailure: { reason: "native_capture_rpc_failed", observedAt: new Date().toISOString() } } });
    expect(await capture(async () => {})).toMatchObject({ inserted: 0, status: "caught_up" });
    expect((await kv.get<Session>(KV.sessions, "s"))?.codexNativeCapture?.lastFailure).toBeUndefined();
    const writes = vi.spyOn(kv, "set");
    await capture(async () => {});
    expect(writes).not.toHaveBeenCalled();
  });

  it("does not persist an unchanged checkpoint but still captures an appended original", async () => {
    await initialize();
    await capture(async () => {});
    const before = await kv.get<Session>(KV.sessions, "s");
    const writes = vi.spyOn(kv, "set");
    expect(await capture(async () => {})).toMatchObject({ inserted: 0, status: "caught_up", indexPending: false });
    expect(writes).not.toHaveBeenCalled();
    expect(await kv.get(KV.sessions, "s")).toEqual(before);
    await appendFile(join(root, sourcePath), JSON.stringify(message("appended", 3, "new original")) + "\n");
    expect(await capture(async () => {})).toMatchObject({ inserted: 1, indexPending: false });
    expect(writes).toHaveBeenCalled();
    writes.mockRestore();
  });
  it.each([false, true])("preserves proven duplicate IDs across archive, restore and capture (raw: %s)", async raw => {
    const first = raw ? rawPrompt("a-original", 1) : legacy("a-original", 1);
    const copy = legacy("b-copy", 1);
    await kv.set(KV.observations("s"), first.id, first); await kv.set(KV.observations("s"), copy.id, copy);
    await expect(preview()).rejects.toThrow("Unresolved capture correspondence");
    const input = { ...scope, sourcePath, dryRun: true, reconcileDuplicates: true };
    const plan = await initializeCodexSourceCapture(kv as never, input, managed());
    expect(plan).toMatchObject({ adopt: 2, missing: 1, linkDuplicateCaptures: 1, duplicateCaptures: [{ observationId: "b-copy", duplicateOfObservationId: "a-original" }] });
    await expect(initializeCodexSourceCapture(kv as never, { ...input, dryRun: false, expectedVersion: plan.expectedVersion, reconcileDuplicates: false, reason: "changed option" }, managed())).rejects.toThrow();
    await initializeCodexSourceCapture(kv as never, { ...input, dryRun: false, expectedVersion: plan.expectedVersion, reason: "same physical source" }, managed());
    expect(await kv.get(KV.observations("s"), "b-copy")).toMatchObject({ narrative: copy.narrative, facts: copy.facts, codexSource: { duplicateOfObservationId: "a-original" } });
    const published: CompressedObservation[] = [];
    expect(await capture(async rows => { published.push(...rows); })).toMatchObject({ inserted: 1, status: "caught_up" });
    expect(published.some(row => row.id === "a-original")).toBe(true);
    const target = { kind: "observation" as const, id: "b-copy", sessionId: "s" };
    for (const action of ["archive", "restore"] as const) {
      const preview = await changeArchiveState(kv as never, { target, project: scope.project, action, dryRun: true });
      await changeArchiveState(kv as never, { target, project: scope.project, action, dryRun: false, expectedRevision: (preview as any).expectedRevision, expectedDigest: (preview as any).expectedDigest, reason: "reviewed duplicate lifecycle" });
      expect((await readArchiveVisibility(kv as never))(target)).toBe(action === "archive");
      expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" });
    }
    expect(await kv.list(KV.observations("s"))).toHaveLength(3);
    expect(await initializeCodexSourceCapture(kv as never, { ...input, reconcileDuplicates: false }, managed())).toMatchObject({ adopt: 0, linkDuplicateCaptures: 0 });
  });
  it("retries an interrupted duplicate adoption without changing its established representative", async () => {
    for (const id of ["a-original", "b-copy", "c-copy"]) await kv.set(KV.observations("s"), id, legacy(id, 1));
    const input = { ...scope, sourcePath, dryRun: true, reconcileDuplicates: true };
    const plan = await initializeCodexSourceCapture(kv as never, input, managed());
    const set = kv.set; let failed = false;
    kv.set = async (group, id, value) => { if (id === "c-copy" && !failed) { failed = true; throw Error("injected alias write failure"); } return set(group, id, value); };
    await expect(initializeCodexSourceCapture(kv as never, { ...input, dryRun: false, expectedVersion: plan.expectedVersion, reason: "verified duplicates" }, managed())).rejects.toThrow("injected alias write failure");
    kv.set = set;
    const retry = await initializeCodexSourceCapture(kv as never, input, managed());
    expect(retry).toMatchObject({ linkDuplicateCaptures: 1, duplicateCaptures: expect.arrayContaining([{ observationId: "b-copy", duplicateOfObservationId: "a-original", sourceKey: expect.any(String) }, { observationId: "c-copy", duplicateOfObservationId: "a-original", sourceKey: expect.any(String) }]) });
    await initializeCodexSourceCapture(kv as never, { ...input, dryRun: false, expectedVersion: retry.expectedVersion, reason: "retry remaining alias" }, managed());
    expect(await capture()).toMatchObject({ inserted: 1, status: "caught_up" });
    expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" });
  });
  it("adopts a prior browser-context request in place and captures its final exactly once", async () => {
    const text = "\n## My request:\nKeep identifiers\n";
    const mixed = '\n<in-app-browser-context source="ambient-ui-state">state</in-app-browser-context>\n\n' + text.slice(1);
    const final = assistantMessage("final", 2, "Done");
    await writeFile(join(root, sourcePath), [
      { type: "session_meta", payload: { id: "s", source: "vscode", cwd: session.cwd, timestamp: session.startedAt } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-a" } }, message("mixed", 1, mixed), final,
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    const row = { ...legacy("existing-mixed", 1), narrative: text.trim(), confidence: 0.3 };
    await kv.set(KV.observations("s"), row.id, row);
    expect(await preview()).toMatchObject({ adopt: 1, missing: 1, restoreLegacyPromptWhitespace: 1 });
    await initialize();
    expect(await kv.get(KV.observations("s"), row.id)).toMatchObject({ narrative: text, codexSource: { nativeMessageId: "mixed" } });
    expect(await capture()).toMatchObject({ inserted: 1, status: "caught_up" });
    expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await kv.list(KV.observations("s"))).toHaveLength(2);
  });
  it.each(["short", "truncated", "raw"])("restores a proven boundary-stripped %s prompt in place and retries indexing the same ID", async variant => {
    const text = "\n" + (variant === "truncated" ? "Original request ".repeat(50) : "original request") + " \n\n";
    await writeFile(join(root, sourcePath), [
      { type: "session_meta", payload: { id: "s", source: "vscode", cwd: session.cwd, timestamp: session.startedAt } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-a" } }, message("trimmed", 1, text),
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    const stripped = text.trim();
    const row = { ...legacy("existing-prompt", 1), narrative: variant === "truncated" ? stripped.slice(0, 399) + "…" : stripped,
      confidence: 0.3, facts: ["retained fact"], imageData: "retained image" };
    const raw = { id: row.id, sessionId: "s", timestamp: row.timestamp, agentId: row.agentId,
      hookType: "prompt_submit", userPrompt: stripped, raw: true, imageData: row.imageData };
    const stored = variant === "raw" ? raw : row;
    await kv.set(KV.observations("s"), row.id, stored);
    expect(await preview()).toMatchObject({ adopt: 1, restoreLegacyPromptWhitespace: 1 });
    expect(await kv.get(KV.observations("s"), row.id)).toEqual(stored);
    await initialize();
    const recovered = await kv.get<CompressedObservation>(KV.observations("s"), row.id);
    expect(recovered).toMatchObject({ id: row.id, timestamp: row.timestamp, narrative: text, imageData: row.imageData,
      codexSource: { nativeMessageId: "trimmed" } });
    if (variant !== "raw") expect(recovered?.facts).toEqual(row.facts);
    expect(JSON.stringify((await queryAudit(kv as never)).entries)).toContain('"restoreLegacyPromptWhitespaceObservationIds":["' + row.id + '"]');
    expect(await capture(async () => { throw Error("index temporarily unavailable"); })).toMatchObject({ inserted: 0, indexPending: true });
    expect(await kv.get<Session>(KV.sessions, "s")).toMatchObject({ codexNativeCapture: { indexPending: true } });
    const published: CompressedObservation[] = [];
    expect(await capture(async rows => { published.push(...rows); })).toMatchObject({ inserted: 0, status: "caught_up", indexPending: false });
    expect(published.filter(value => value.id === row.id)).toHaveLength(1);
    expect(published.find(value => value.id === row.id)?.narrative).toBe(text);
    expect(await kv.list(KV.observations("s"))).toHaveLength(1);
    expect(await preview()).toMatchObject({ restoreLegacyPromptWhitespace: 0, missing: 0 });
  });
  it("binds a proven later cwd without moving the canonical project or rewriting the source header", async () => {
    const originalCwd = "C:/work/original";
    await writeFile(join(root, sourcePath), [
      { type: "session_meta", payload: { id: "s", source: "vscode", cwd: originalCwd, timestamp: session.startedAt } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-a" } },
      { type: "turn_context", payload: { turn_id: "turn-a", cwd: originalCwd } }, message("m1", 1),
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-b" } },
      { type: "turn_context", payload: { turn_id: "turn-b", cwd: session.cwd } }, message("m2", 21, "later request"),
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    const row = legacy("original-observation", 1);
    await kv.set(KV.observations("s"), row.id, row);
    expect(await preview()).toMatchObject({ verifiedCurrentCwd: "c:\\work\\p", adopt: 1, missing: 1 });
    await initialize();
    expect(await kv.get(KV.sessions, "s")).toMatchObject({ project: session.project, cwd: session.cwd,
      codexNativeCapture: { source: { cwd: originalCwd }, captureCwd: "c:\\work\\p" } });
    expect(await capture()).toMatchObject({ status: "caught_up", inserted: 1 });
    expect(await capture()).toMatchObject({ status: "caught_up", inserted: 0 });
    expect(await kv.get(KV.observations("s"), row.id)).toMatchObject(row);
    expect(await preview()).toMatchObject({ verifiedCurrentCwd: "c:\\work\\p", missing: 0 });
    await kv.update(KV.sessions, "s", [{ type: "set", path: "cwd", value: "C:/work/unverified" }]);
    await expect(capture()).rejects.toThrow("source identity changed");
    expect(await kv.list(KV.observations("s"))).toHaveLength(2);
  });
  it.each([undefined, "C:/work/other", "relative"])("rejects a moved canonical cwd without a valid last native context: %s", async cwd => {
    await writeFile(join(root, sourcePath), [
      { type: "session_meta", payload: { id: "s", source: "vscode", cwd: "C:/original", timestamp: session.startedAt } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-a" } },
      ...(cwd === undefined ? [] : [{ type: "turn_context", payload: { turn_id: "turn-a", cwd: session.cwd } },
        { type: "turn_context", payload: { turn_id: "turn-a", cwd } }]), message("m1", 1),
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    await expect(preview()).rejects.toThrow();
    await expectUninitialized();
  });
  it("preserves an imported user's ID and collection time after proven display-to-primary reconciliation", async () => {
    await writeFile(join(root, sourcePath), [
      { type: "session_meta", payload: { id: "s", source: "vscode", cwd: session.cwd, timestamp: session.startedAt } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-a" } }, message("primary", 10, "original request"),
      { type: "event_msg", payload: { type: "item_completed", turn_id: "turn-a",
        item: { type: "UserMessage", id: "display-user", content: [{ type: "Text", text: "original request" }] } } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    const row = { ...legacy("imported-user", 0), narrative: "original request", origin: {
      channel: "import" as const, capturedAt: session.startedAt, detail: "codex-task-recovery:prompt_submit:display-user",
    } };
    await kv.set(KV.observations("s"), row.id, row);
    expect(await preview()).toMatchObject({ adoptImportedUserItem: 1, missing: 0 });
    await initialize();
    const saved = await kv.get<CompressedObservation>(KV.observations("s"), row.id);
    expect(saved).toEqual({ ...row, codexSource: expect.objectContaining({ nativeMessageId: "primary", timestamp: message("primary", 10).timestamp }) });
    expect(JSON.stringify(saved)).not.toContain("legacyUserItemId");
    expect(JSON.stringify((await queryAudit(kv as never)).entries)).toContain('"adoptImportedUserItemObservationIds":["imported-user"]');
    expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await preview()).toMatchObject({ adoptImportedUserItem: 0, missing: 0 });
    await appendFile(join(root, sourcePath), JSON.stringify(message("later", 21, "later request")) + "\n");
    expect(await capture()).toMatchObject({ inserted: 1, status: "caught_up" });
    expect(await kv.list(KV.observations("s"))).toHaveLength(2);
  });
  it("preserves unresolved legacy content while capturing the original and future messages exactly once", async () => {
    const row = { ...legacy("unmatched", 0), narrative: "Earlier request without the later link" };
    await kv.set(KV.observations("s"), row.id, row);
    const input = { ...scope, sourcePath, dryRun: true, retainUnmatched: true };
    await expect(preview()).rejects.toThrow("correspondence");
    const plan = await initializeCodexSourceCapture(kv as never, input, managed());
    expect(plan).toMatchObject({ adopt: 0, missing: 2, unresolvedCaptureCount: 1, unresolvedCaptures: [{ observationId: row.id }] });
    expect(await kv.get(KV.observations("s"), row.id)).toEqual(row);
    await expect(initializeCodexSourceCapture(kv as never, { ...input, dryRun: false, retainUnmatched: false,
      expectedVersion: plan.expectedVersion, reason: "changed option" }, managed())).rejects.toThrow();
    await initializeCodexSourceCapture(kv as never, { ...input, dryRun: false, expectedVersion: plan.expectedVersion, reason: "retain exact historical evidence" }, managed());
    expect(await capture()).toMatchObject({ inserted: 2, status: "caught_up", unresolvedCaptureCount: 1 });
    expect(await capture()).toMatchObject({ inserted: 0, unresolvedCaptureCount: 1 });
    expect(await kv.get(KV.observations("s"), row.id)).toEqual(row);
    expect(await inspectCodexSource(kv as never, { ...scope, sourcePath }, managed())).toMatchObject({
      completeNativeInventory: true, unmatchedCaptureCount: 1, retainedUnresolvedCaptureCount: 1, status: "ready_with_unresolved" });
    for (const action of ["archive", "restore"] as const) {
      const target = { kind: "observation" as const, id: row.id, sessionId: "s" };
      const preview = await changeArchiveState(kv as never, { target, project: "p", action, dryRun: true });
      await changeArchiveState(kv as never, { target, project: "p", action, dryRun: false, expectedRevision: (preview as any).expectedRevision,
        expectedDigest: (preview as any).expectedDigest, reason: "preserve source review state" });
      expect(await capture()).toMatchObject({ inserted: 0, unresolvedCaptureCount: 1 });
    }
    await appendFile(join(root, sourcePath), JSON.stringify(message("new", 40, "new request")) + "\n");
    expect(await capture()).toMatchObject({ inserted: 1, unresolvedCaptureCount: 1 });
    expect(await kv.list(KV.observations("s"))).toHaveLength(4);
    const current = (await kv.get<Session>(KV.sessions, "s"))!;
    await expect(retainCodexForgetExclusions(kv as never, current, [row], false)).rejects.toThrow("before individual forget");
    expect(await kv.list(KV.codexCaptureExclusions)).toEqual([]);
    const transfer = codexSessionForTransfer(current);
    expect(transfer.codexNativeCapture).toMatchObject({ status: "reconcile_required" });
    expect(transfer.codexNativeCapture).not.toHaveProperty("cursor");
    expect(transfer.codexNativeCapture).not.toHaveProperty("unresolvedCaptures");
    await kv.set(KV.sessions, "s", transfer);
    await expect(capture()).rejects.toThrow("initialization");
    await expect(preview()).rejects.toThrow("correspondence");
    const again = await initializeCodexSourceCapture(kv as never, input, managed());
    expect(again).toMatchObject({ missing: 0, unresolvedCaptureCount: 1 });
  });
  it("does not assign an ambiguous legacy input to either of two genuine native messages", async () => {
    await appendFile(join(root, sourcePath), JSON.stringify(message("near-copy", 3)) + "\n");
    const row = legacy("ambiguous", 0);
    await kv.set(KV.observations("s"), row.id, row);
    const input = { ...scope, sourcePath, dryRun: true, retainUnmatched: true, reconcileDuplicates: true };
    const plan = await initializeCodexSourceCapture(kv as never, input, managed());
    expect(plan).toMatchObject({ adopt: 0, missing: 3, unresolvedCaptureCount: 1, linkDuplicateCaptures: 0 });
    await initializeCodexSourceCapture(kv as never, { ...input, dryRun: false, expectedVersion: plan.expectedVersion, reason: "do not guess either primary" }, managed());
    expect(await capture()).toMatchObject({ inserted: 3, unresolvedCaptureCount: 1 });
    expect(await capture()).toMatchObject({ inserted: 0 });
    expect(await kv.get(KV.observations("s"), row.id)).toEqual(row);
    expect((await kv.list<CompressedObservation>(KV.observations("s"))).filter(row => row.codexSource)).toHaveLength(3);
  });
  it("rejects changed retained content without advancing capture and requires a new explicit review", async () => {
    const row = { ...legacy("unmatched", 0), narrative: "old body" };
    await kv.set(KV.observations("s"), row.id, row);
    const input = { ...scope, sourcePath, dryRun: true, retainUnmatched: true };
    const plan = await initializeCodexSourceCapture(kv as never, input, managed());
    await initializeCodexSourceCapture(kv as never, { ...input, dryRun: false, expectedVersion: plan.expectedVersion, reason: "review" }, managed());
    await kv.set(KV.observations("s"), row.id, { ...row, narrative: "changed body" });
    await expect(capture()).rejects.toThrow("reconciliation");
    expect((await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture!.cursor!.byteOffset).toBe(0);
    await expect(initializeCodexSourceCapture(kv as never, input, managed())).rejects.toThrow("changed");
  });
  it("reconciles a formerly unresolved observation after exact evidence appears, including interrupted adoption", async () => {
    const row = { ...legacy("unmatched", 40), narrative: "recovered exact body" };
    await kv.set(KV.observations("s"), row.id, row);
    const input = { ...scope, sourcePath, dryRun: true, retainUnmatched: true };
    const plan = await initializeCodexSourceCapture(kv as never, input, managed());
    await initializeCodexSourceCapture(kv as never, { ...input, dryRun: false, expectedVersion: plan.expectedVersion, reason: "review" }, managed());
    await appendFile(join(root, sourcePath), JSON.stringify(message("recovered", 40, row.narrative)) + "\n");
    const recovered = await preview();
    expect(recovered).toMatchObject({ adopt: 1, unresolvedCaptureCount: 0 });
    const set = kv.set;
    kv.set = async (group, id, value) => { if (group === KV.sessions) throw Error("interrupted initialization checkpoint"); return set(group, id, value); };
    await expect(initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: false,
      expectedVersion: recovered.expectedVersion, reason: "now proven" }, managed())).rejects.toThrow("interrupted initialization");
    kv.set = set;
    expect(await kv.get(KV.observations("s"), row.id)).toHaveProperty("codexSource.nativeMessageId", "recovered");
    await initialize();
    expect(await capture()).toMatchObject({ inserted: 2, unresolvedCaptureCount: 0 });
    expect(await capture()).toMatchObject({ inserted: 0 });
  });
  it.each(["raw", "protected", "bound", "owner", "empty"])("never retains an unresolved %s capture", async kind => {
    const row = kind === "raw" ? rawPrompt("unsafe", 40, "not in source") : { ...legacy("unsafe", 40), narrative: "not in source",
      ...(kind === "protected" ? { emptyDeletion: { state: "deleted" } } : {}),
      ...(kind === "bound" ? { codexSource: { key: "a".repeat(64) } } : {}),
      ...(kind === "owner" ? { agentId: "other" } : {}), ...(kind === "empty" ? { narrative: "" } : {}) };
    await kv.set(KV.observations("s"), row.id, row);
    await expect(initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: true, retainUnmatched: true }, managed())).rejects.toThrow();
    expect(await kv.get(KV.observations("s"), row.id)).toEqual(row);
    await expectUninitialized();
  });
  it("never uses partial initialization to bypass ambiguous forget provenance", async () => {
    const row = { ...legacy("unmatched", 40), narrative: "not in source" };
    await kv.set(KV.observations("s"), row.id, row);
    const id = codexExclusionId("s", "forgotten");
    await kv.set(KV.codexCaptureExclusions, id, { version: 1, id, sessionId: "s", project: "p", observationId: "forgotten",
      forgottenAt: "2026-09-13T00:01:00Z", match: { kind: "unresolved" } });
    await expect(initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: true, retainUnmatched: true }, managed())).rejects.toThrow("correspondence");
    await expectUninitialized();
  });
  it('activity regression: initialization and old index rebuild preserve original activity',async()=>{
    await initialize(); await capture(async()=>{});
    const before=(await kv.get<Session>(KV.sessions,'s'))!;
    expect(before.lastActivityAt).toBe(message('m2',21).timestamp);
    expect(await captureCodexSourceWindow(kv as never,scope,managed(),{rebuildIndex:true,publish:async()=>{}})).toMatchObject({inserted:0});
    expect((await kv.get<Session>(KV.sessions,'s'))!.lastActivityAt).toBe(before.lastActivityAt);
  });
  it('activity boundary: initialized recent user reopens abandoned session on first capture',async()=>{
    await kv.set(KV.sessions,'s',{...session,status:'abandoned',endedAt:new Date().toISOString()});
    const timestamp=new Date(Date.now()-1000).toISOString();
    await appendFile(join(root,sourcePath),JSON.stringify({...message('initial-live',3,'recent request before initialization'),timestamp})+'\n');
    await initialize();
    expect(await kv.get(KV.sessions,'s')).toMatchObject({status:'abandoned',lastActivityAt:timestamp});
    expect(await capture()).toMatchObject({inserted:3});
    expect(await kv.get(KV.sessions,'s')).toMatchObject({status:'active',lastActivityAt:timestamp});
    expect(await kv.get(KV.sessions,'s')).not.toHaveProperty('endedAt');
  });
  it.each([undefined,'invalid-end'])('activity boundary: completed with unknown end %s preserves lifecycle on recent replay',async(endedAt)=>{
    await initialize();await capture(async()=>{});
    const before=(await kv.get<Session>(KV.sessions,'s'))!;
    await kv.set(KV.sessions,'s',{...before,status:'completed',endedAt});
    const timestamp=new Date(Date.now()-1000).toISOString();
    await appendFile(join(root,sourcePath),JSON.stringify({...message('recent-replay',3,'recent archived replay'),timestamp})+'\n');
    expect(await capture()).toMatchObject({inserted:1});
    expect(await kv.get(KV.sessions,'s')).toMatchObject({status:'completed',lastActivityAt:before.lastActivityAt});
  });
  it('activity regression: newly appended recent user reopens abandoned session',async()=>{
    await initialize();await capture(async()=>{});
    const before=(await kv.get<Session>(KV.sessions,'s'))!;
    await kv.set(KV.sessions,'s',{...before,status:'abandoned',endedAt:new Date().toISOString()});
    const timestamp=new Date(Date.now()-1000).toISOString();
    await appendFile(join(root,sourcePath),JSON.stringify({...message('live',3,'new live request'),timestamp})+'\n');
    expect(await capture()).toMatchObject({inserted:1});
    expect(await kv.get(KV.sessions,'s')).toMatchObject({status:'active',lastActivityAt:timestamp});
    expect(await kv.get(KV.sessions,'s')).not.toHaveProperty('endedAt');
  });
  it.each(['assistant','future'])('activity regression: %s message preserves completed lifecycle and raw timestamp',async(kind)=>{
    await initialize();await capture(async()=>{});
    const before=(await kv.get<Session>(KV.sessions,'s'))!;
    const endedAt=new Date(Date.now()-30*60*1000).toISOString();
    await kv.set(KV.sessions,'s',{...before,status:'completed',endedAt});
    const timestamp=new Date(Date.now()+(kind==='future'?60*60*1000:-1000)).toISOString();
    const row=kind==='future'?message('future',3,'future request'):assistantMessage('late',3,'late answer');
    await appendFile(join(root,sourcePath),JSON.stringify({...row,timestamp})+'\n');
    expect(await capture()).toMatchObject({inserted:1});
    expect(await kv.get(KV.sessions,'s')).toMatchObject({status:'completed',endedAt,lastActivityAt:before.lastActivityAt});
    expect((await kv.list<CompressedObservation>(KV.observations('s'))).some(o=>o.timestamp===timestamp)).toBe(true);
  });
  it('activity regression: retries activity after a canonical insert and failed final checkpoint',async()=>{
    await initialize();await capture(async()=>{});
    const before=(await kv.get<Session>(KV.sessions,'s'))!;
    await kv.set(KV.sessions,'s',{...before,status:'abandoned',endedAt:new Date().toISOString()});
    const timestamp=new Date(Date.now()-1000).toISOString();
    await appendFile(join(root,sourcePath),JSON.stringify({...message('retry-live',3,'new retry request'),timestamp})+'\n');
    const set=kv.set;let sessionWrites=0;
    kv.set=async(group,id,value)=>{if(group===KV.sessions&&++sessionWrites===2)throw Error('final checkpoint failed');return set(group,id,value);};
    await expect(capture()).rejects.toThrow('final checkpoint failed'); kv.set=set;
    expect(await capture()).toMatchObject({inserted:0});
    expect(await kv.get(KV.sessions,'s')).toMatchObject({status:'active',lastActivityAt:timestamp});
  });
  let root: string; let kv: ReturnType<typeof mockKV>;
  const sourcePath = "sessions/rollout-a.jsonl";
  const scope = { project: "p", sessionId: "s" };
  const session: Session = { id: "s", project: "p", cwd: "C:/work/p", agentId: "codex-global",
    startedAt: "2026-09-13T00:00:00Z", observationCount: 0, status: "active" };
  const managed = () => ({ sourceRoot: root, agentId: "codex-global" });
  const message = (id: string, seconds: number, text = "진행") => ({ type: "response_item", timestamp: `2026-09-13T00:00:${seconds.toString().padStart(2, "0")}Z`,
    payload: { type: "message", role: "user", id, content: [{ type: "input_text", text }] } });
  const assistantMessage = (id: string, seconds: number, text = "완료") => ({ type: "response_item", timestamp: `2026-09-13T00:00:${seconds.toString().padStart(2, "0")}Z`,
    payload: { type: "message", role: "assistant", phase: "final", id, content: [{ type: "output_text", text }] } });
  const legacy = (id: string, seconds: number): CompressedObservation => ({ id, sessionId: "s", timestamp: message(id, seconds).timestamp,
    type: "conversation", title: "prompt_submit", narrative: "진행", facts: ["preserved"], concepts: [], files: [], importance: 7, agentId: "codex-global" });
  const rawPrompt = (id: string, seconds: number, text = "진행") => ({ id, sessionId: "s", timestamp: message(id, seconds, text).timestamp,
    hookType: "prompt_submit", userPrompt: text, raw: { prompt: text }, agentId: "codex-global",
    origin: { channel: "user", capturedAt: message(id, seconds, text).timestamp } });
  const rawAssistant = (id: string, seconds: number, text = "완료") => ({ id, sessionId: "s", timestamp: assistantMessage(id, seconds, text).timestamp,
    hookType: "post_tool_use", toolName: "assistant_response", toolInput: { turn_id: "turn-a" }, toolOutput: text,
    raw: { tool_output: text }, agentId: "codex-global",
    origin: { channel: "agent", detail: "assistant_response", capturedAt: assistantMessage(id, seconds, text).timestamp } });
  const preview = () => initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: true }, managed());
  const initialize = async () => {
    const plan = await preview();
    return initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: false, expectedVersion: plan.expectedVersion, reason: "verified fixture" }, managed());
  };
  const capture = (publish?: (rows: CompressedObservation[]) => Promise<void>) => captureCodexSourceWindow(kv as never, scope, managed(), { publish });
  const expectUninitialized = async () => {
    expect(await kv.get(KV.sessions, "s")).not.toHaveProperty("codexNativeCapture");
    expect((await queryAudit(kv as never)).entries).toEqual([]);
  };
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "agentmemory-native-capture-"));
    await mkdir(join(root, "sessions"));
    await writeFile(join(root, sourcePath), [{ type: "session_meta", payload: { id: "s", source: "vscode", cwd: session.cwd, timestamp: session.startedAt } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-a" } }, message("m1", 1), message("m2", 21)].map(row => JSON.stringify(row)).join("\n") + "\n");
    seedCodexThreadIndex(root, session, sourcePath);
    kv = mockKV(); await kv.set(KV.sessions, "s", structuredClone(session));
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it.each([false, true])("restores full canonical final text from a legacy display without changing identity (long=%s)", long => {
    return (async () => {
      const visible = "Synthetic final result" + (long ? "x".repeat(500) : "");
      const text = visible + "<oai-mem-citation>synthetic source reference</oai-mem-citation>";
      await appendFile(join(root, sourcePath), JSON.stringify(assistantMessage("display-final", 24, text)) + "\n");
      const row = { ...legacy("display-row", 25), type: "other" as const, title: "assistant_response", confidence: 0.3,
        subtitle: JSON.stringify({ turn_id: "turn-a" }), narrative: visible,
        origin: { channel: "tool" as const, detail: "assistant_response", capturedAt: assistantMessage("display-final", 25).timestamp } };
      await kv.set(KV.observations("s"), row.id, row);
      const beforeSource = await readFile(join(root, sourcePath));
      const plan = await preview();
      expect(plan).toMatchObject({ adopt: 1, missing: 2, restoreLegacyFinalDisplay: 1 });
      expect(await kv.get(KV.observations("s"), row.id)).toEqual(row);
      await kv.set(KV.observations("s"), row.id, { ...row, importance: 8 });
      await expect(initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: false,
        expectedVersion: plan.expectedVersion, reason: "stale synthetic preview" }, managed())).rejects.toThrow("stale");
      await expectUninitialized();
      await kv.set(KV.observations("s"), row.id, row);
      await initialize();
      expect(await kv.get(KV.observations("s"), row.id)).toEqual({ ...row, narrative: text,
        codexSource: expect.objectContaining({ nativeMessageId: "display-final", textDigest: createHash("sha256").update(text).digest("hex") }) });
      expect(JSON.stringify((await queryAudit(kv as never)).entries)).toContain('"restoreLegacyFinalDisplayObservationIds":["display-row"]');
      const published: CompressedObservation[] = [];
      expect(await capture(async rows => { published.push(...rows); })).toMatchObject({ inserted: 2, status: "caught_up" });
      expect(published.find(item => item.id === row.id)?.narrative).toBe(text);
      const after = await kv.list(KV.observations("s"));
      expect(await preview()).toMatchObject({ restoreLegacyFinalDisplay: 0, missing: 0 });
      await initialize(); expect(await capture()).toMatchObject({ inserted: 0 });
      expect(await kv.list(KV.observations("s"))).toEqual(after);
      expect(await readFile(join(root, sourcePath))).toEqual(beforeSource);
    })();
  });

  it("does not restore an excluded legacy final display", async () => {
    const visible = "Synthetic excluded final", text = visible + "<oai-mem-citation>synthetic</oai-mem-citation>";
    await appendFile(join(root, sourcePath), JSON.stringify(assistantMessage("excluded-final", 24, text)) + "\n");
    const row = { ...legacy("excluded-display", 25), type: "other" as const, title: "assistant_response", confidence: 0.3,
      subtitle: JSON.stringify({ turn_id: "turn-a" }), narrative: visible,
      origin: { channel: "tool" as const, detail: "assistant_response", capturedAt: assistantMessage("excluded-final", 25).timestamp } };
    await kv.set(KV.observations("s"), row.id, row);
    const id = codexExclusionId("s", row.id);
    await kv.set(KV.codexCaptureExclusions, id, { version: 1, id, sessionId: "s", project: "p", observationId: row.id,
      forgottenAt: "2026-09-13T00:01:00Z", match: { kind: "legacy", messageKind: "assistant_final", timestamp: row.timestamp,
        textDigest: createHash("sha256").update(visible).digest("hex") } });
    await expect(preview()).rejects.toThrow("correspondence");
    expect(await kv.get(KV.observations("s"), row.id)).toEqual(row); await expectUninitialized();
  });

  it("initializes past an already deleted empty row without restoring, rewriting or binding it", async () => {
    const row = { ...legacy("deleted-empty", 10), narrative: "", facts: [], title: "assistant_response", type: "other" as const,
      emptyDeletion: { state: "deleted" as const, version: 1, changedAt: "2026-09-14T00:00:00Z", reason: "Intentional deletion", auditId: "existing-audit" } };
    await kv.set(KV.observations("s"), row.id, row);
    expect(await preview()).toMatchObject({ adopt: 0, recoverRaw: 0, missing: 2 });
    await initialize();
    expect(await kv.get(KV.observations("s"), row.id, { includeDeleted: true })).toEqual(row);
    expect(JSON.stringify((await queryAudit(kv as never)).entries)).not.toContain('"' + row.id + '"');
    expect(await capture()).toMatchObject({ inserted: 2, status: "caught_up" });
    expect(await kv.get(KV.observations("s"), row.id, { includeDeleted: true })).toEqual(row);
  });

  it("restores a verified 400-character user compression in place and republishes the complete original", async () => {
    const text = "Original request ".repeat(50);
    await writeFile(join(root, sourcePath), [
      { type: "session_meta", payload: { id: "s", source: "vscode", cwd: session.cwd, timestamp: session.startedAt } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-a" } }, message("long", 1, text),
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    const row = { ...legacy("truncated-prompt", 1), narrative: text.slice(0, 399) + "…", confidence: 0.3 };
    await kv.set(KV.observations("s"), row.id, row);
    expect(await preview()).toMatchObject({ restoreLegacySynthetic: 1 });
    await initialize();
    expect(await kv.get(KV.observations("s"), row.id)).toEqual({ ...row, narrative: text,
      codexSource: expect.objectContaining({ nativeMessageId: "long" }) });
    const published: CompressedObservation[] = [];
    expect(await capture(async rows => { published.push(...rows); })).toMatchObject({ inserted: 0, indexPending: false });
    expect(published.find(item => item.id === row.id)?.narrative).toBe(text);
    expect(await preview()).toMatchObject({ restoreLegacySynthetic: 0 });
  });

  it("adopts a delayed final while preserving its observed time and publishing canonical source time", async () => {
    await appendFile(join(root, sourcePath), JSON.stringify(assistantMessage("final", 24, "finished")) + "\n");
    const row = { ...legacy("delayed-final", 40), type: "other" as const, title: "assistant_response",
      subtitle: JSON.stringify({ turn_id: "turn-a" }), narrative: "finished" };
    await kv.set(KV.observations("s"), row.id, row);
    expect(await preview()).toMatchObject({ adoptDelayedFinal: 1 });
    await initialize();
    expect(await kv.get(KV.observations("s"), row.id)).toEqual({ ...row,
      codexSource: expect.objectContaining({ timestamp: assistantMessage("final", 24).timestamp, nativeMessageId: "final" }) });
    expect(JSON.stringify((await queryAudit(kv as never)).entries)).toContain('"adoptDelayedFinalObservationIds":["delayed-final"]');
    const published: CompressedObservation[] = [];
    expect(await capture(async rows => { published.push(...rows); })).toMatchObject({ inserted: 2, indexPending: false });
    expect(published.find(item => item.id === row.id)?.timestamp).toBe(row.timestamp);
    expect(await preview()).toMatchObject({ adoptDelayedFinal: 0, missing: 0 });
  });

  it("restores proven recovery content parts in the same row and reindexes without storing helper proof", async () => {
    const native = message("parts", 1, "request\n");
    native.payload.content.push({ type: "input_image", text: "" });
    await writeFile(join(root, sourcePath), [
      { type: "session_meta", payload: { id: "s", source: "vscode", cwd: session.cwd, timestamp: session.startedAt } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-a" } }, native, message("m2", 21),
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    const oldText = "request\n\n";
    const id = "obs_codex_recovery_" + createHash("sha256").update(["s", "turn-a", "prompt_submit", native.timestamp, oldText].join("\n")).digest("hex").slice(0, 32);
    const row = { ...legacy(id, 1), narrative: oldText, origin: {
      channel: "user" as const, detail: "Codex original turn turn-a", capturedAt: native.timestamp } };
    await kv.set(KV.observations("s"), id, row);
    expect(await preview()).toMatchObject({ restoreLegacyRecoveryParts: 1 });
    expect(await kv.get(KV.observations("s"), id)).toEqual(row);
    await initialize();
    expect(await kv.get(KV.observations("s"), id)).toEqual({ ...row, narrative: "request\n",
      codexSource: expect.objectContaining({ nativeMessageId: "parts" }) });
    expect((await kv.get<CompressedObservation>(KV.observations("s"), id))!.codexSource).not.toHaveProperty("legacyRecovery");
    expect(JSON.stringify((await queryAudit(kv as never)).entries)).toContain('"restoreLegacyRecoveryPartsObservationIds":["' + id + '"]');
    const published: CompressedObservation[] = [];
    expect(await capture(async rows => { published.push(...rows); })).toMatchObject({ inserted: 1, indexPending: false });
    expect(published.find(item => item.id === id)?.narrative).toBe("request\n");
    expect(await preview()).toMatchObject({ restoreLegacyRecoveryParts: 0, missing: 0 });
  });

  it("restores a proven UTC timestamp in place and publishes it through the existing retry path", async () => {
    const native = { ...message("m1", 1), timestamp: "2026-09-13T00:00:01.625Z" };
    await writeFile(join(root, sourcePath), [
      { type: "session_meta", payload: { id: "s", source: "vscode", cwd: session.cwd, timestamp: session.startedAt } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-a" } }, native, message("m2", 21),
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    const row = { ...legacy("original-time", 1), timestamp: "09/13/2026 00:00:01" };
    await kv.set(KV.observations("s"), row.id, row);
    expect(await preview()).toMatchObject({ restoreLegacyTimestamp: 1 });
    expect(await kv.get(KV.observations("s"), row.id)).toEqual(row);
    await initialize();
    expect(await kv.get(KV.observations("s"), row.id)).toEqual({ ...row, timestamp: native.timestamp,
      codexSource: expect.objectContaining({ timestamp: native.timestamp, nativeMessageId: "m1" }) });
    expect((await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture!.indexPending).toBe(true);
    expect(JSON.stringify((await queryAudit(kv as never)).entries)).toContain('"restoreLegacyTimestampObservationIds":["original-time"]');
    const published: CompressedObservation[] = [];
    expect(await capture(async rows => { published.push(...rows); })).toMatchObject({ status: "caught_up", inserted: 1, indexPending: false });
    expect(published.filter(item => item.id === row.id)).toMatchObject([{ timestamp: native.timestamp }]);
    expect(await capture()).toMatchObject({ inserted: 0 });
    expect(await preview()).toMatchObject({ restoreLegacyTimestamp: 0, missing: 0 });
  });

  it("accepts engine-reordered source keys but rejects a changed source value", async () => {
    await initialize();
    const current = (await kv.get<Session>(KV.sessions, "s"))!;
    const original = current.codexNativeCapture!.source;
    current.codexNativeCapture!.source = Object.fromEntries(Object.entries(original).sort(([a], [b]) => a.localeCompare(b))) as typeof original;
    expect(JSON.stringify(current.codexNativeCapture!.source)).not.toBe(JSON.stringify(original));
    await kv.set(KV.sessions, "s", current);
    expect(await capture()).toMatchObject({ inserted: 2, status: "caught_up" });
    const altered = (await kv.get<Session>(KV.sessions, "s"))!;
    altered.codexNativeCapture!.source.createdAt = "2026-09-12T00:00:00Z";
    await kv.set(KV.sessions, "s", altered);
    await expect(capture()).rejects.toThrow("Native capture source identity changed");
    expect(await kv.list(KV.observations("s"))).toHaveLength(2);
  });

  it("adopts the exact existing ID and captures repeated messages once across restart and append", async () => {
    const row = legacy("old-id", 1); await kv.set(KV.observations("s"), row.id, row);
    const plan = await preview();
    expect(plan).toMatchObject({ dryRun: true, adopt: 1, missing: 1 });
    expect((await queryAudit(kv as never)).entries).toEqual([]);
    await initialize();
    expect(await kv.get(KV.observations("s"), row.id)).toMatchObject({ ...row, codexSource: { nativeMessageId: "m1" } });
    expect((await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture!.cursor!.byteOffset).toBe(0);
    const published: string[] = [];
    const first = await capture(async rows => { published.push(...rows.map(row => row.id)); });
    expect(first).toMatchObject({ inserted: 1, status: "caught_up", indexPending: false });
    expect(published).toHaveLength(2);
    expect(new Set(published).size).toBe(2);
    expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" });
    await appendFile(join(root, sourcePath), JSON.stringify(message("m3", 41)) + "\n");
    expect(await capture()).toMatchObject({ inserted: 1, status: "caught_up", indexPending: true });
    expect(await kv.get(KV.sessions, "s")).toMatchObject({ observationCount: 3 });
    expect(await kv.get(KV.observations("s"), row.id)).toMatchObject(row);
  });
  it("rejects a stale initialization preview before changing any rows", async () => {
    await kv.set(KV.observations("s"), "old-id", legacy("old-id", 1));
    const plan = await preview();
    await kv.set(KV.observations("s"), "old-id", { ...legacy("old-id", 1), importance: 9 });
    await expect(initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: false,
      expectedVersion: plan.expectedVersion, reason: "fixture" }, managed())).rejects.toThrow("stale");
    expect(await kv.get(KV.observations("s"), "old-id")).not.toHaveProperty("codexSource");
    expect((await queryAudit(kv as never)).entries).toEqual([]);
  });
  it("does not treat a bounded automatic inventory as complete when more original messages remain", async () => {
    let windows = 0;
    await expect(initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: true },
      { ...managed(), maxInventoryWindows: 1 }, async input => { windows++; return readCodexWindow({ ...input, maxMessages: 1 }); }))
      .rejects.toThrow("complete supported native inventory");
    expect(windows).toBe(1);
    expect(await kv.get(KV.sessions, "s")).not.toHaveProperty("codexNativeCapture");
    expect(await kv.list(KV.observations("s"))).toEqual([]);
  });
  it("ignores a source root injected through an internal function input", async () => {
    expect(await initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: true,
      sourceRoot: "C:/untrusted", agentId: "other-agent" } as never, managed())).toMatchObject({ dryRun: true, missing: 2 });
  });
  it("retries an interrupted adoption without replacing existing observations", async () => {
    for (const [id, seconds] of [["old-1", 1], ["old-2", 21]] as const) await kv.set(KV.observations("s"), id, legacy(id, seconds));
    const set = kv.set;
    kv.set = async (scope, key, value) => { if (key === "old-2") throw Error("interrupted adoption"); return set(scope, key, value); };
    await expect(initialize()).rejects.toThrow("interrupted adoption");
    expect(await kv.get(KV.sessions, "s")).not.toHaveProperty("codexNativeCapture");
    expect(await kv.get(KV.observations("s"), "old-1")).toHaveProperty("codexSource");
    kv.set = set;
    await initialize();
    expect(await capture()).toMatchObject({ inserted: 0, status: "caught_up" });
    expect((await kv.list<CompressedObservation>(KV.observations("s"))).map(row => row.id).sort()).toEqual(["old-1", "old-2"]);
  });
  it.each(["observation", "checkpoint"])("recovers from %s write failure without advancing past unstored messages", async failure => {
    await initialize(); const set = kv.set; let writes = 0;
    kv.set = async (scope, key, value) => {
      if (scope === KV.observations("s") && ++writes === 2 && failure === "observation") throw Error("interrupted capture");
      if (scope === KV.sessions && failure === "checkpoint" && (value as Session).codexNativeCapture?.cursor?.byteOffset) throw Error("interrupted capture");
      return set(scope, key, value);
    };
    await expect(capture()).rejects.toThrow("interrupted capture");
    expect((await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture!.cursor!.byteOffset).toBe(0);
    const before = await kv.list<CompressedObservation>(KV.observations("s"));
    kv.set = set;
    expect(await capture()).toMatchObject({ status: "caught_up", inserted: failure === "observation" ? 1 : 0 });
    const after = await kv.list<CompressedObservation>(KV.observations("s"));
    expect(after).toHaveLength(2);
    for (const row of before) expect(after.find(stored => stored.id === row.id)).toEqual(row);
    expect(await kv.get(KV.sessions, "s")).toMatchObject({ observationCount: 2 });
  });
  it("records an unsupported appended record as unknown without skipping it", async () => {
    await initialize(); await capture();
    await appendFile(join(root, sourcePath), JSON.stringify(message("m3", 41)) + "\n" + JSON.stringify({ type: "future_record" }) + "\n");
    const first = await capture();
    expect(first).toMatchObject({ status: "unknown", inserted: 1 });
    expect(await capture()).toMatchObject({ status: "unknown", inserted: 0, bytesReadThrough: first.bytesReadThrough });
  });
  it("captures while an unrelated observation writer is waiting, and keeps index failure separate", async () => {
    await initialize(); let release!: () => void;
    const held = withObservationWrite(() => new Promise<void>(resolve => { release = resolve; }));
    try { expect(await capture(async () => { throw Error("index unavailable"); })).toMatchObject({ status: "caught_up", inserted: 2, indexPending: true }); }
    finally { release(); await held; }
    expect(await kv.get(KV.sessions, "s")).toMatchObject({ observationCount: 2 });
    const indexed: string[] = [];
    expect(await capture(async rows => { indexed.push(...rows.map(row => row.id)); })).toMatchObject({ inserted: 0, indexPending: false });
    expect(indexed).toHaveLength(2);
  });
  it("serializes concurrent catch-up requests for the same session", async () => {
    await initialize();
    const results = await Promise.all([capture(), capture()]);
    expect(results.map(row => row.inserted).sort()).toEqual([0, 2]);
    expect(await kv.list(KV.observations("s"))).toHaveLength(2);
    expect(await kv.get(KV.sessions, "s")).toMatchObject({ observationCount: 2 });
  });
  it("does not leave a stale caught-up status after a source read failure", async () => {
    await initialize(); await capture();
    const before = (await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture!.cursor;
    await expect(captureCodexSourceWindow(kv as never, scope, managed(), { readWindow: async () => { throw Error("source unavailable"); } })).rejects.toThrow("source unavailable");
    expect(await kv.get(KV.sessions, "s")).toMatchObject({ codexNativeCapture: { status: "unknown", issue: "native_source_read_failed", cursor: before } });
  });
  it.each(["ENOENT", "EACCES"])("preserves source data and resumes after a %s read error", async code => {
    await initialize(); await capture();
    const before = (await kv.get<Session>(KV.sessions, "s"))!;
    const observations = await kv.list(KV.observations("s"));
    await expect(captureCodexSourceWindow(kv as never, scope, managed(), {
      readWindow: async () => { throw Object.assign(Error("source unavailable"), { code }); },
    })).rejects.toThrow("source unavailable");
    expect(await kv.get(KV.sessions, "s")).toMatchObject({ codexNativeCapture: { status: "unknown",
      issue: code === "ENOENT" ? "native_source_missing" : "native_source_read_failed", cursor: before.codexNativeCapture!.cursor } });
    expect(await kv.list(KV.observations("s"))).toEqual(observations);
    expect(await capture()).toMatchObject({ status: "caught_up", inserted: 0 });
    expect((await kv.get<Session>(KV.sessions, "s"))!.codexNativeCapture!.issue).toBeUndefined();
    expect(await kv.list(KV.observations("s"))).toEqual(observations);
  });
  it("refuses new unbound hook captures instead of duplicating them", async () => {
    await initialize();
    await kv.set(KV.observations("s"), "late-hook", legacy("late-hook", 1));
    await expect(capture()).rejects.toThrow("correspondence changed");
    expect(await kv.get(KV.sessions, "s")).toMatchObject({ codexNativeCapture: { status: "unknown", cursor: { byteOffset: 0 } } });
    expect(await kv.list(KV.observations("s"))).toHaveLength(1);
  });
  it("recovers raw prompt and assistant rows in place from the actual JSONL inventory", async () => {
    const prompt = message("native-user", 1, "raw prompt");
    const assistant = assistantMessage("native-assistant", 2, "raw answer");
    await writeFile(join(root, sourcePath), [
      { type: "session_meta", payload: { id: "s", source: "vscode", cwd: session.cwd, timestamp: session.startedAt } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-a" } }, prompt, assistant,
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    const promptRow = { ...rawPrompt("raw-prompt", 1, "raw prompt"), project: "p" };
    const assistantRow = rawAssistant("raw-assistant", 2, "raw answer");
    await kv.set(KV.observations("s"), promptRow.id, promptRow);
    await kv.set(KV.observations("s"), assistantRow.id, assistantRow);

    expect(await preview()).toMatchObject({ dryRun: true, adopt: 2, missing: 0, recoverRaw: 2 });
    expect(await kv.get(KV.observations("s"), promptRow.id)).toEqual(promptRow);
    expect(await kv.get(KV.observations("s"), assistantRow.id)).toEqual(assistantRow);
    expect((await queryAudit(kv as never)).entries).toEqual([]);

    expect(await initialize()).toMatchObject({ initialized: true, recoverRaw: 2 });
    const recoveredPrompt = await kv.get<any>(KV.observations("s"), promptRow.id);
    const recoveredAssistant = await kv.get<any>(KV.observations("s"), assistantRow.id);
    expect(recoveredPrompt).toMatchObject({ id: promptRow.id, sessionId: "s", timestamp: promptRow.timestamp,
      project: "p", agentId: "codex-global", type: "conversation", title: "prompt_submit", narrative: "raw prompt",
      origin: promptRow.origin, codexSource: { nativeMessageId: "native-user", kind: "user" } });
    expect(recoveredAssistant).toMatchObject({ id: assistantRow.id, sessionId: "s", timestamp: assistantRow.timestamp,
      project: "p", agentId: "codex-global", title: "assistant_response", narrative: "raw answer",
      origin: assistantRow.origin, codexSource: { nativeMessageId: "native-assistant", kind: "assistant_final" } });
    expect(recoveredPrompt).not.toHaveProperty("hookType");
    expect(recoveredPrompt).not.toHaveProperty("raw");
    expect(recoveredAssistant).not.toHaveProperty("toolName");
    expect(recoveredAssistant).not.toHaveProperty("raw");
    expect(await kv.get<Session>(KV.sessions, "s")).toMatchObject({ codexNativeCapture: { indexPending: true } });
    expect((await queryAudit(kv as never)).entries).toMatchObject([{ functionId: "mem::codex-source-initialize", targetIds: ["s"],
      details: { recoverRaw: 2, recoverRawObservationIds: [promptRow.id, assistantRow.id] } }]);
  });
  it("restores only the missing final LF proven by the full source, retaining the row metadata and retrying idempotently", async () => {
    const row = { ...legacy("legacy-lf", 1), narrative: "진행" };
    await writeFile(join(root, sourcePath), [
      { type: "session_meta", payload: { id: "s", source: "vscode", cwd: session.cwd, timestamp: session.startedAt } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-a" } }, message("m1", 1, "진행\n"),
    ].map(value => JSON.stringify(value)).join("\n") + "\n");
    await kv.set(KV.observations("s"), row.id, row);
    expect(await preview()).toMatchObject({ adopt: 1, restoreTerminalLf: 1 });
    expect(await kv.get(KV.observations("s"), row.id)).toEqual(row);
    expect(await initialize()).toMatchObject({ initialized: true, restoreTerminalLf: 1 });
    const repaired = await kv.get<any>(KV.observations("s"), row.id);
    expect(repaired).toEqual({ ...row, narrative: "진행\n", codexSource: expect.objectContaining({ nativeMessageId: "m1" }) });
    expect((await queryAudit(kv as never)).entries).toMatchObject([{ details: { restoreTerminalLfObservationIds: [row.id] } }]);
    expect(await preview()).toMatchObject({ adopt: 0, restoreTerminalLf: 0 });
    await initialize();
    const indexed: string[] = [];
    expect(await capture(async rows => { indexed.push(...rows.map(item => item.id)); })).toMatchObject({ inserted: 0, indexPending: false });
    expect(indexed).toEqual([row.id]);
    expect(await kv.get(KV.observations("s"), row.id)).toEqual(repaired);
  });
  it.each(["short answer", "complete original answer ".repeat(100)])("restores an exactly re-encoded legacy assistant from actual source bytes (%#)", async text => {
    const input = JSON.stringify({ turn_id: "turn-a" });
    const old = input + " | " + text;
    const row = { ...legacy("old-synthetic", 2), title: "assistant_response", type: "other" as const,
      subtitle: input, confidence: 0.3, narrative: old.length > 400 ? old.slice(0, 399) + "…" : old };
    await writeFile(join(root, sourcePath), [
      { type: "session_meta", payload: { id: "s", source: "vscode", cwd: session.cwd, timestamp: session.startedAt } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-a" } },
      message("m1", 1), assistantMessage("answer", 2, text),
    ].map(value => JSON.stringify(value)).join("\n") + "\n");
    await kv.set(KV.observations("s"), row.id, row);
    expect(await preview()).toMatchObject({ adopt: 1, restoreTerminalLf: 0, restoreLegacySynthetic: 1 });
    expect(await kv.get(KV.observations("s"), row.id)).toEqual(row);
    await initialize();
    expect(await kv.get(KV.observations("s"), row.id)).toEqual({ ...row, narrative: text,
      codexSource: expect.objectContaining({ nativeMessageId: "answer" }) });
    expect((await queryAudit(kv as never)).entries).toMatchObject([{ details: { restoreLegacySyntheticObservationIds: [row.id] } }]);
    expect(await preview()).toMatchObject({ adopt: 0, restoreLegacySynthetic: 0 });
  });
  it("repairs image wrapper serialization from real source without changing identity, metadata or image payloads", async () => {
    const opening = '<image name="one" path="C:/images/one.png">';
    const native = message("image-user", 1, "사진을 확인해줘");
    const row = { ...legacy("image-old", 1), narrative: `사진을 확인해줘\n${opening}\n\n</image>`,
      modality: "mixed" as const, imageRef: "existing-image-ref" };
    await writeFile(join(root, sourcePath), [
      { type: "session_meta", payload: { id: "s", source: "vscode", cwd: session.cwd, timestamp: session.startedAt } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-a" } },
      { ...native, payload: { ...native.payload, content: [...native.payload.content,
        { type: "input_text", text: opening }, { type: "input_image", image_url: "data:image/png;base64,aA==" },
        { type: "input_text", text: "</image>" }] } },
    ].map(value => JSON.stringify(value)).join("\n") + "\n");
    await kv.set(KV.observations("s"), row.id, row);
    expect(await preview()).toMatchObject({ adopt: 1, missing: 0, restoreLegacyImageText: 1 });
    expect(await kv.get(KV.observations("s"), row.id)).toEqual(row);
    await initialize();
    const repaired = await kv.get<CompressedObservation>(KV.observations("s"), row.id);
    expect(repaired).toEqual({ ...row, narrative: "사진을 확인해줘", codexSource: expect.objectContaining({ nativeMessageId: "image-user" }) });
    expect(repaired!.codexSource).not.toHaveProperty("legacyImageWrappedDigest");
    expect((await queryAudit(kv as never)).entries).toMatchObject([{ details: { restoreLegacyImageTextObservationIds: [row.id] } }]);
    const published: string[] = [];
    expect(await capture(async rows => { published.push(...rows.map(value => value.id)); })).toMatchObject({ inserted: 0, indexPending: false });
    expect(published).toEqual([row.id]);
    expect(await preview()).toMatchObject({ adopt: 0, restoreLegacyImageText: 0 });
  });
  it("refuses an oversized full answer before a legacy recovery writes anything", async () => {
    const { SAFE_PAYLOAD_BYTES } = await import("../src/state/frame-guard.js");
    const text = "가".repeat(SAFE_PAYLOAD_BYTES / 3);
    const input = JSON.stringify({ turn_id: "turn-a" });
    const row = { ...legacy("oversized-legacy", 2), title: "assistant_response", type: "other" as const,
      subtitle: input, confidence: 0.3, narrative: (input + " | " + text).slice(0, 399) + "…" };
    await writeFile(join(root, sourcePath), [
      { type: "session_meta", payload: { id: "s", source: "vscode", cwd: session.cwd, timestamp: session.startedAt } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-a" } },
      message("m1", 1), assistantMessage("answer", 2, text),
    ].map(value => JSON.stringify(value)).join("\n") + "\n");
    await kv.set(KV.observations("s"), row.id, row);
    await expect(preview()).rejects.toThrow("frame limit");
    expect(await kv.get(KV.observations("s"), row.id)).toEqual(row);
    await expectUninitialized();
  });
  it("keeps dry-run raw recovery read-only and rejects metadata-only stale apply", async () => {
    const row = rawPrompt("raw-prompt", 1);
    await kv.set(KV.observations("s"), row.id, row);
    const plan = await preview();
    expect(plan).toMatchObject({ dryRun: true, recoverRaw: 1 });
    expect(await kv.get(KV.observations("s"), row.id)).toEqual(row);
    expect((await queryAudit(kv as never)).entries).toEqual([]);
    await kv.set(KV.observations("s"), row.id, { ...row, origin: { ...row.origin, detail: "changed" } });
    await expect(initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: false,
      expectedVersion: plan.expectedVersion, reason: "stale raw recovery" }, managed())).rejects.toThrow("stale");
    expect(await kv.get<any>(KV.observations("s"), row.id)).not.toHaveProperty("codexSource");
    await expectUninitialized();
  });
  it("refuses raw rows carrying protected or derived metadata before any write", async () => {
    const row = { ...rawPrompt("raw-prompt", 1), emptyDeletion: { state: "restored", version: 1,
      reason: "preserve", auditId: "audit-a", changedAt: "2026-09-13T00:00:00Z" } };
    await kv.set(KV.observations("s"), row.id, row);
    await expect(preview()).rejects.toThrow("derived metadata");
    expect(await kv.get(KV.observations("s"), row.id)).toEqual(row);
    await expectUninitialized();
  });
  it("refuses raw rows with the wrong owner before any write", async () => {
    const row = { ...rawPrompt("raw-prompt", 1), agentId: "other-agent" };
    await kv.set(KV.observations("s"), row.id, row);
    await expect(preview()).rejects.toThrow("invalid canonical shape");
    expect(await kv.get(KV.observations("s"), row.id)).toEqual(row);
    await expectUninitialized();
  });
  it("keeps a body mismatch blocked by the existing exact digest gate", async () => {
    const row = rawPrompt("raw-prompt", 1, "different body");
    await kv.set(KV.observations("s"), row.id, row);
    await expect(preview()).rejects.toThrow("correspondence");
    expect(await kv.get(KV.observations("s"), row.id)).toEqual(row);
    await expectUninitialized();
  });
  it.each([
    { project: "other-project" }, { modality: "unknown" }, { imageData: 123 },
  ])("rejects invalid raw ownership or media metadata %j without writes", async patch => {
    const row = { ...rawPrompt("raw-prompt", 1), ...patch };
    await kv.set(KV.observations("s"), row.id, row);
    await expect(preview()).rejects.toThrow("invalid canonical shape");
    expect(await kv.get(KV.observations("s"), row.id)).toEqual(row);
    await expectUninitialized();
  });
  it.each([
    { hookType: "session_end" }, { assistantResponse: "alternate answer" }, { narrative: "already compressed" },
  ])("does not recover an unsupported or already compressed assistant shape %j", async patch => {
    const row = { ...rawAssistant("raw-assistant", 2), ...patch };
    await kv.set(KV.observations("s"), row.id, row);
    await expect(preview()).rejects.toThrow(/invalid canonical shape|derived metadata/);
    expect(await kv.get(KV.observations("s"), row.id)).toEqual(row);
    await expectUninitialized();
  });
  it("keeps competing raw candidates blocked as an ambiguous correspondence", async () => {
    const first = rawPrompt("raw-prompt-a", 1);
    const second = rawPrompt("raw-prompt-b", 1);
    await kv.set(KV.observations("s"), first.id, first);
    await kv.set(KV.observations("s"), second.id, second);
    await expect(preview()).rejects.toThrow("correspondence");
    expect(await kv.get(KV.observations("s"), first.id)).toEqual(first);
    expect(await kv.get(KV.observations("s"), second.id)).toEqual(second);
    await expectUninitialized();
  });
  it("does not report a raw internal notification as recovered without an adopted native source", async () => {
    const row = rawPrompt("raw-internal", 1, "<subagent_notification>internal</subagent_notification>");
    await kv.set(KV.observations("s"), row.id, row);
    await expect(preview()).rejects.toThrow("correspondence");
    expect(await kv.get(KV.observations("s"), row.id)).toEqual(row);
    await expectUninitialized();
  });
  it("blocks raw recovery when another stored observation is unmatched", async () => {
    const row = rawPrompt("raw-prompt", 1);
    await kv.set(KV.observations("s"), row.id, row);
    await kv.set(KV.observations("s"), "unmatched", { ...legacy("unmatched", 21), narrative: "unmatched body" });
    await expect(preview()).rejects.toThrow("correspondence");
    expect(await kv.get(KV.observations("s"), row.id)).toEqual(row);
    expect(await kv.get<any>(KV.observations("s"), "unmatched")).not.toHaveProperty("codexSource");
    await expectUninitialized();
  });
  it("restarts partial raw recovery using present rows without creating duplicate IDs", async () => {
    const first = rawPrompt("raw-prompt-a", 1);
    const second = rawPrompt("raw-prompt-b", 21);
    await kv.set(KV.observations("s"), first.id, first);
    await kv.set(KV.observations("s"), second.id, second);
    const set = kv.set;
    kv.set = async (scope, key, value) => {
      if (scope === KV.observations("s") && key === second.id) throw Error("interrupted raw recovery");
      return set(scope, key, value);
    };
    await expect(initialize()).rejects.toThrow("interrupted raw recovery");
    kv.set = set;
    expect(await kv.get<any>(KV.observations("s"), first.id)).toMatchObject({ codexSource: { nativeMessageId: "m1" } });
    expect(await kv.get<any>(KV.observations("s"), second.id)).toHaveProperty("hookType", "prompt_submit");
    expect(await kv.get(KV.sessions, "s")).not.toHaveProperty("codexNativeCapture");
    expect(await preview()).toMatchObject({ adopt: 1, recoverRaw: 1 });
    await initialize();
    const rows = await kv.list<any>(KV.observations("s"));
    expect(rows.map(row => row.id).sort()).toEqual([first.id, second.id]);
    expect(rows.every(row => row.codexSource)).toBe(true);
    expect(await kv.get<Session>(KV.sessions, "s")).toMatchObject({ codexNativeCapture: { indexPending: true } });
  });
  it("keeps the recovered session index pending until capture publication succeeds", async () => {
    await writeFile(join(root, sourcePath), [
      { type: "session_meta", payload: { id: "s", source: "vscode", cwd: session.cwd, timestamp: session.startedAt } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-a" } }, message("m1", 1),
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    const row = rawPrompt("raw-prompt", 1);
    await kv.set(KV.observations("s"), row.id, row);
    await initialize();
    expect(await capture(async () => { throw Error("index unavailable"); })).toMatchObject({ inserted: 0, indexPending: true });
    expect(await kv.get<Session>(KV.sessions, "s")).toMatchObject({ codexNativeCapture: { indexPending: true } });
    const indexed: string[] = [];
    expect(await capture(async rows => { indexed.push(...rows.map(item => item.id)); })).toMatchObject({ inserted: 0, indexPending: false });
    expect(indexed).toEqual([row.id]);
    expect(await kv.get<Session>(KV.sessions, "s")).toMatchObject({ codexNativeCapture: { indexPending: false } });
  });
});
