import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/config.js", () => ({
  getEnvVar: (key: string) => process.env[key] ?? (key === "AGENTMEMORY_LOCAL_QWEN_TIMEOUT_MS" ? "180000" : undefined),
  getGraphBatchSize: () => Number(process.env.GRAPH_EXTRACTION_BATCH_SIZE ?? 2),
  isGraphExtractionEnabled: () => true,
}));
vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  isReadySignalWatchFilename,
  registerSemanticGraphBacklogFunction,
  selectSemanticGraphBatch,
  semanticGraphCatchupLimits,
  startSemanticGraphBacklogScheduler,
  subscribeReadySignalFile,
} from "../src/functions/semantic-graph-backlog.js";
import {
  estimateGraphExtractionInputTokens,
  toGraphExtractionObservation,
} from "../src/prompts/graph-extraction.js";
import { graphObservationDigest } from "../src/functions/graph-observation-result.js";
import { logger } from "../src/logger.js";
import { withKeyedLock } from "../src/state/keyed-mutex.js";
import type { CompressedObservation, Session } from "../src/types.js";

function observations(sessionId: string, count: number): CompressedObservation[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `${sessionId}_obs_${index + 1}`,
    sessionId,
    timestamp: `2026-08-24T00:00:${String(index).padStart(2, "0")}.000Z`,
    type: "discovery",
    title: `observation-${index + 1}`,
    narrative: `observation ${index + 1}`,
    concepts: [],
    files: [],
    importance: 5,
  }));
}

function session(id: string, project: string, extra: Partial<Session> = {}): Session {
  return {
    id,
    project,
    cwd: project,
    startedAt: "2026-08-24T00:00:00.000Z",
    status: "completed",
    observationCount: 4,
    ...extra,
  };
}

afterEach(() => vi.useRealTimers());

describe("semantic graph backlog", () => {
  it('lifecycle regression: backlog waits for source deletion under the canonical session lock',async()=>{
    let current:Session|null=session('a','A',{semanticGraphStatus:'deferred'});
    const handlers=new Map<string,(payload:unknown)=>Promise<any>>();const extract=vi.fn(async()=>({success:true}));handlers.set('mem::graph-extract',extract);
    const sdk={registerFunction:(id:string,fn:(payload:unknown)=>Promise<any>)=>handlers.set(id,fn),trigger:async({function_id,payload}:{function_id:string;payload:unknown})=>handlers.get(function_id)!(payload)};
    const update=vi.fn(async()=>{});
    const kv={list:async(scope:string)=>scope==='mem:sessions'?(current?[current]:[]):observations('a',1),get:async(scope:string,id:string)=>scope==='mem:sessions'?current:(current?{id}:null),update};
    registerSemanticGraphBacklogFunction(sdk as never,kv as never);
    let release!:()=>void;const held=withKeyedLock('obs:a',()=>new Promise<void>(resolve=>{release=resolve;}));
    const step=handlers.get('mem::graph-backlog-step')!({});
    await new Promise(resolve=>setImmediate(resolve));
    current=null;release();await held;
    expect(await step).toMatchObject({skipped:'source_deleted'});expect(update).not.toHaveBeenCalled();expect(extract).not.toHaveBeenCalled();
  });
  it("identifies missing automatic startup separately from an offline Qwen endpoint", async () => {
    const trigger = vi.fn();
    const scheduler = startSemanticGraphBacklogScheduler({ trigger } as never, {
      probe: async () => { throw new Error("local_qwen_transport_failed:ECONNREFUSED:127.0.0.1:8000"); },
    } as never, null);
    try {
      await scheduler.tick();
      expect(logger.info).toHaveBeenCalledWith("Semantic graph backlog deferred", {
        error: "local_qwen_autostart_unconfigured:local_qwen_transport_failed:ECONNREFUSED:127.0.0.1:8000",
      });
      expect(trigger).not.toHaveBeenCalled();
    } finally { await scheduler.stop(); }
  });

  it("checks real eligible input without writing cursors or normalizing empty sessions", async () => {
    let handler: (payload: { checkOnly: boolean }) => Promise<unknown> = async () => null;
    let input = observations("a", 1);
    const sdk = { registerFunction: (_id: string, fn: typeof handler) => { handler = fn; }, trigger: vi.fn() };
    const kv = {
      list: async (scope: string) => scope === "mem:sessions" ? [session("a", "A")] : input,
      get: vi.fn(), update: vi.fn(),
    };
    registerSemanticGraphBacklogFunction(sdk as never, kv as never);
    expect(await handler({ checkOnly: true })).toMatchObject({ eligible: true });
    input = [];
    expect(await handler({ checkOnly: true })).toMatchObject({ skipped: "backlog_empty" });
    expect(kv.get).not.toHaveBeenCalled();
    expect(kv.update).not.toHaveBeenCalled();
    expect(sdk.trigger).not.toHaveBeenCalled();
  });

  it("does not schedule evaluator sessions or advance their existing graph cursor", async () => {
    let handler: (payload: {checkOnly: boolean}) => Promise<unknown> = async () => null;
    const firstPrompt=JSON.stringify({instructions:"You are an independent reasoning-effort evaluator, not the task executor. Return only the supplied JSON schema.", question:"Which reasoning effort is sufficient for the NEXT generation of state.model?", state:{coverage:{source:"native DecisionContext + local projectEvidence"}}}).slice(0,200);
    const sdk={registerFunction: (_id: string, fn: typeof handler) => {handler=fn;},trigger:vi.fn()};
    const held=session("machine","A",{firstPrompt,semanticGraphStatus:"deferred",semanticGraphThroughObservationId:"machine_obs_1"});
    const kv={list:async (scope:string) => scope==="mem:sessions"?[held]:observations("machine",2),get:vi.fn(),update:vi.fn()};
    registerSemanticGraphBacklogFunction(sdk as never,kv as never);
    expect(await handler({checkOnly:true})).toMatchObject({skipped:"backlog_empty"});
    expect(kv.update).not.toHaveBeenCalled(); expect(sdk.trigger).not.toHaveBeenCalled();
    expect(held.semanticGraphThroughObservationId).toBe("machine_obs_1");
  });

  it("automatically cold-starts eligible backlog, drains it, and releases after idle", async () => {
    vi.useFakeTimers();
    let ready = false;
    let pending = true;
    const runtime = { fingerprint: "qwen128k" };
    const lifecycle = {
      start: vi.fn(async () => { ready = true; return { ready: true }; }),
      release: vi.fn(async () => { ready = false; return true; }),
    };
    const trigger = vi.fn(async ({ payload }: { payload: { checkOnly?: boolean } }) => {
      if (payload.checkOnly) return { eligible: pending };
      if (!pending) return { skipped: "backlog_empty" };
      pending = false;
      return { result: { success: true } };
    });
    const scheduler = startSemanticGraphBacklogScheduler({ trigger } as never, {
      probe: async () => { if (!ready) throw Error("offline"); return runtime; },
    } as never, null, { lifecycle, readyGraceMs: 10, idleReleaseMs: 1000, intervalMs: 10000 });
    await vi.advanceTimersByTimeAsync(30);
    expect(lifecycle.start).toHaveBeenCalledOnce();
    expect(pending).toBe(false);
    expect(lifecycle.release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(lifecycle.release).toHaveBeenCalledOnce();
    pending = true;
    scheduler.wake();
    await vi.advanceTimersByTimeAsync(30);
    expect(lifecycle.start).toHaveBeenCalledTimes(2);
    expect(pending).toBe(false);
    await scheduler.stop();
  });

  it.each(["launch_failure", "readiness_failure"])("retains retry backoff after %s", async (failure) => {
    vi.useFakeTimers();
    const lifecycle = {
      start: vi.fn(async () => {
        if (failure === "launch_failure") throw new Error("launcher_failed");
        return { ready: true };
      }),
      release: vi.fn(async () => true),
    };
    const scheduler = startSemanticGraphBacklogScheduler({
      trigger: async () => ({ eligible: true }),
    } as never, { probe: async () => { throw Error("offline"); } } as never, null,
    { lifecycle, readyGraceMs: 0, intervalMs: 10000 });
    try {
      await scheduler.tick();
      scheduler.wake();
      await vi.advanceTimersByTimeAsync(100);
      await scheduler.tick();
      expect(lifecycle.start).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(10000);
      expect(lifecycle.start).toHaveBeenCalledTimes(2);
    } finally { await scheduler.stop(); }
  });

  it("does not cold-start empty backlog and backs off a held host across new observations", async () => {
    vi.useFakeTimers();
    let eligible = false;
    const lifecycle = {
      start: vi.fn(async () => ({ ready: false, reason: "background_held" })),
      release: vi.fn(async () => true),
    };
    const scheduler = startSemanticGraphBacklogScheduler({
      trigger: async () => ({ eligible }),
    } as never, { probe: async () => { throw Error("offline"); } } as never, null,
    { lifecycle, readyGraceMs: 0, intervalMs: 10000 });
    await scheduler.tick();
    expect(lifecycle.start).not.toHaveBeenCalled();
    eligible = true;
    await scheduler.tick();
    await scheduler.tick();
    scheduler.wake();
    await vi.advanceTimersByTimeAsync(1);
    expect(lifecycle.start).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10000);
    expect(lifecycle.start).toHaveBeenCalledTimes(2);
    await scheduler.stop();
  });

  it("waits for an in-flight start on shutdown, then releases without extraction", async () => {
    let finishStart!: (value: { ready: boolean }) => void;
    const lifecycle = {
      start: vi.fn(() => new Promise<{ ready: boolean }>((resolve) => { finishStart = resolve; })),
      release: vi.fn(async () => true),
    };
    const trigger = vi.fn(async () => ({ eligible: true }));
    const scheduler = startSemanticGraphBacklogScheduler({ trigger } as never,
      { probe: async () => { throw Error("offline"); } } as never, null,
      { lifecycle, readyGraceMs: 10000 });
    const tick = scheduler.tick();
    await vi.waitFor(() => expect(lifecycle.start).toHaveBeenCalledOnce());
    const stop = scheduler.stop();
    expect(lifecycle.release).not.toHaveBeenCalled();
    finishStart({ ready: true });
    await Promise.all([tick, stop]);
    expect(trigger).toHaveBeenCalledOnce();
    expect(lifecycle.release).toHaveBeenCalledOnce();
  });

  it("a committed observation interrupts idle release without another cold start", async () => {
    vi.useFakeTimers();
    let pending = false;
    const lifecycle = { start: vi.fn(), release: vi.fn(async () => true) };
    const runtime = { fingerprint: "qwen128k" };
    const trigger = vi.fn(async () => pending
      ? (pending = false, { result: { success: true } })
      : { skipped: "backlog_empty" });
    const scheduler = startSemanticGraphBacklogScheduler({ trigger } as never,
      { probe: async () => runtime } as never, runtime as never,
      { lifecycle, readyGraceMs: 0, idleReleaseMs: 10000 });
    await vi.advanceTimersByTimeAsync(1);
    pending = true;
    scheduler.wake();
    await vi.advanceTimersByTimeAsync(1);
    expect(pending).toBe(false);
    expect(lifecycle.start).not.toHaveBeenCalled();
    expect(lifecycle.release).not.toHaveBeenCalled();
    await scheduler.stop();
  });

  it("recognizes Windows atomic-replace filenames for the ready signal", () => {
    expect(isReadySignalWatchFilename("qwen-ready.json", "qwen-ready.json")).toBe(true);
    expect(
      isReadySignalWatchFilename("QWEN-READY.JSON.tmp-12-token", "qwen-ready.json"),
    ).toBe(true);
    expect(
      isReadySignalWatchFilename("qwen-ready.json.bak-token", "qwen-ready.json"),
    ).toBe(true);
    expect(isReadySignalWatchFilename(null, "qwen-ready.json")).toBe(true);
    expect(
      isReadySignalWatchFilename("qwen-use.lock", "qwen-ready.json"),
    ).toBe(false);
  });

  it("detects a real ready-file change when directory events are unavailable", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentmemory-ready-"));
    const path = join(directory, "qwen-ready.json");
    const onReady = vi.fn();
    writeFileSync(path, JSON.stringify({ published_at_utc: "before" }), "utf8");
    const unsubscribe = subscribeReadySignalFile(path, onReady, {
      pollIntervalMs: 25,
      watchDirectory: false,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      writeFileSync(path, JSON.stringify({ published_at_utc: "after" }), "utf8");
      await expect.poll(() => onReady.mock.calls.length, {
        interval: 25,
        timeout: 1_000,
      }).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(onReady).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("starts a never-processed session at the first bounded batch", () => {
    const batch = selectSemanticGraphBatch(
      session("a", "A"),
      observations("a", 4),
      2,
    );
    expect(batch?.observations.map((item) => item.id)).toEqual(["a_obs_1", "a_obs_2"]);
    expect(batch).toMatchObject({ cursorMode: "forward", semanticHasMore: true });
  });

  it("retains excluded internal observations for cursor completion and strips mixed UI blocks", () => {
    const items = observations("a", 3);
    items[0]!.narrative = "<environment_context>internal only</environment_context>";
    items[1]!.narrative = '<panel source="ambient-ui-state">transient</panel>Useful decision';
    const batch = selectSemanticGraphBatch(session("a", "A"), items, 2);

    expect(batch?.observations.map((item) => item.id)).toEqual(["a_obs_1", "a_obs_2"]);
    expect(batch?.observations[1]?.narrative).toBe("Useful decision");
  });

  it("continues after a legacy cursor that now points to an excluded observation", () => {
    const items = observations("a", 3);
    items[1]!.narrative = "<environment_context>internal only</environment_context>";
    const batch = selectSemanticGraphBatch(
      session("a", "A", { semanticGraphThroughObservationId: "a_obs_2" }),
      items,
      2,
    );

    expect(batch?.observations.map((item) => item.id)).toEqual(["a_obs_3"]);
  });

  it("uses a separate cursor to recover the r30 skipped prefix without rewinding the forward cursor", () => {
    const batch = selectSemanticGraphBatch(
      session("a", "A", {
        semanticGraphThroughObservationId: "a_obs_4",
        semanticGraphBootstrapSkipped: 2,
      }),
      observations("a", 4),
      2,
    );
    expect(batch?.observations.map((item) => item.id)).toEqual(["a_obs_1", "a_obs_2"]);
    expect(batch).toMatchObject({
      cursorMode: "bootstrap_backfill",
      semanticBootstrapDone: true,
      semanticHasMore: false,
    });
  });

  it("expands catch-up batches only through the exact graph prompt input budget", () => {
    const raw = observations("catch-up", 8).map((observation, index) => ({
      ...observation,
      narrative: `${index}:` + "x".repeat(2_000),
    }));
    const budget = estimateGraphExtractionInputTokens(
      raw.slice(0, 5).map(toGraphExtractionObservation),
    );

    const batch = selectSemanticGraphBatch(
      session("catch-up", "A"),
      raw,
      50,
      budget,
    );

    expect(batch?.observations).toHaveLength(5);
    expect(batch).toMatchObject({
      semanticHasMore: true,
      estimatedInputTokens: budget,
      inputTokenBudget: budget,
    });
  });

  it("stays single-item until the local Qwen runtime budget is known", () => {
    expect(semanticGraphCatchupLimits({
      name: "local-qwen",
      getRuntimeInfo: () => null,
    } as never)).toEqual({ batchSize: 1 });
  });

  it("fits an oversized single observation without changing the stored source", () => {
    const raw = observations("oversized", 1);
    raw[0]!.narrative = "x".repeat(100_000);

    const batch = selectSemanticGraphBatch(
      session("oversized", "A"),
      raw,
      50,
      1_024,
    );

    expect(batch?.observations).toHaveLength(1);
    expect(batch?.observations[0]?.id).toBe(raw[0]!.id);
    expect(batch?.observations[0]?.narrative).toContain(
      "[truncated for semantic graph input budget]",
    );
    expect(batch?.observations[0]?.narrative.length).toBeLessThan(
      raw[0]!.narrative.length,
    );
    expect(batch?.estimatedInputTokens).toBeLessThanOrEqual(1_024);
    expect(raw[0]!.narrative).toHaveLength(100_000);
  });

  it("uses two thirds of the discovered local Qwen input capacity", () => {
    const previous = process.env.GRAPH_EXTRACTION_BATCH_SIZE;
    process.env.GRAPH_EXTRACTION_BATCH_SIZE = "50";
    try {
      expect(semanticGraphCatchupLimits({
        name: "local-qwen",
        getRuntimeInfo: () => ({ maxInputTokens: 72_089 }),
      } as never)).toEqual({
        batchSize: 50,
        inputTokenBudget: 48_059,
      });
    } finally {
      if (previous === undefined) {
        delete process.env.GRAPH_EXTRACTION_BATCH_SIZE;
      } else {
        process.env.GRAPH_EXTRACTION_BATCH_SIZE = previous;
      }
    }
  });

  it("ignores raw observations owned by another session", () => {
    const owned = observations("a", 2);
    const foreign = {
      ...observations("foreign", 1)[0]!,
      timestamp: "2026-08-24T00:01:00.000Z",
    };
    const batch = selectSemanticGraphBatch(
      session("a", "A", {
        semanticGraphStatus: "pending",
        semanticGraphThroughObservationId: "a_obs_2",
      }),
      [...owned, foreign],
      2,
    );
    expect(batch).toBeNull();
  });

  it("selects ambient-only observations so official processing can complete them", () => {
    const owned = observations("a", 2);
    const ambient = {
      ...observations("a", 1)[0]!,
      id: "a_obs_3",
      timestamp: "2026-08-24T00:01:00.000Z",
      narrative: "<recommended_plugins>internal host state</recommended_plugins>",
    };
    const batch = selectSemanticGraphBatch(
      session("a", "A", {
        semanticGraphStatus: "pending",
        semanticGraphThroughObservationId: "a_obs_2",
      }),
      [...owned, ambient],
      2,
    );
    expect(batch?.observations.map(o => o.id)).toEqual(["a_obs_3"]);
  });

  it("strips ambient UI blocks before sending an otherwise valid observation", () => {
    const visible = {
      ...observations("a", 1)[0]!,
      narrative:
        '<context source="ambient-ui-state">internal state</context>Keep this user request',
    };
    const batch = selectSemanticGraphBatch(session("a", "A"), [visible], 2);
    expect(batch?.observations).toHaveLength(1);
    expect(batch?.observations[0]?.narrative).toBe("Keep this user request");
  });

  it("normalizes a completed session whose cursor already covers every owned observation", async () => {
    const current = session("a", "A", {
      semanticGraphStatus: "pending",
      semanticGraphLastError: "unknown source observation",
      semanticGraphThroughObservationId: "a_obs_2",
    });
    const rawObservations = [
      ...observations("a", 2),
      {
        ...observations("foreign", 1)[0]!,
        timestamp: "2026-08-24T00:01:00.000Z",
      },
    ];
    const handlers = new Map<string, (payload: unknown) => Promise<unknown>>();
    const graphExtract = vi.fn(async () => ({ success: true }));
    handlers.set("mem::graph-extract", graphExtract);
    const sdk = {
      registerFunction: (id: string, handler: (payload: unknown) => Promise<unknown>) => handlers.set(id, handler),
      trigger: async ({ function_id, payload }: { function_id: string; payload: unknown }) => {
        const handler = handlers.get(function_id);
        if (!handler) throw new Error(`missing ${function_id}`);
        return handler(payload);
      },
    };
    const update = vi.fn(async () => undefined);
    const kv = {
      get: async () => current,
      list: async (scope: string) => scope === "mem:sessions"
        ? [current]
        : rawObservations,
      update,
    };
    registerSemanticGraphBacklogFunction(sdk as never, kv as never);

    const result = await handlers.get("mem::graph-backlog-step")!({}) as {
      normalizedSessions: number;
      skipped: string;
    };

    expect(result).toMatchObject({
      normalizedSessions: 1,
      skipped: "backlog_empty",
    });
    expect(graphExtract).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(
      "mem:sessions",
      "a",
      expect.arrayContaining([
        { type: "set", path: "semanticGraphStatus", value: "complete" },
        { type: "set", path: "semanticGraphLastError", value: "" },
      ]),
    );
  });

  it("validates already-complete version-one sessions once per step without persisting again", async () => {
    const current = session("a", "A", {
      semanticGraphStatus: "complete",
      semanticGraphCompletionVersion: 1,
      semanticGraphBootstrapSkipped: 0,
    });
    const ownedObservations = observations("a", 2);
    const completions = ownedObservations.map((observation) => ({
      version: 1,
      id: observation.id,
      sessionId: current.id,
      project: current.project,
      inputDigest: graphObservationDigest(observation),
      graphEpoch: "",
      completedAt: "2026-08-24T00:01:00.000Z",
      analyzer: "test",
      outcome: "extracted",
    }));
    const handlers = new Map<string, (payload: unknown) => Promise<unknown>>();
    const trigger = vi.fn();
    const sdk = {
      registerFunction: (id: string, handler: (payload: unknown) => Promise<unknown>) => handlers.set(id, handler),
      trigger,
    };
    const get = vi.fn(async (scope: string) => scope === "mem:sessions" ? current : null);
    const list = vi.fn(async (scope: string) => {
      if (scope === "mem:sessions") return [current];
      if (scope === "mem:obs:a") return ownedObservations;
      if (scope === "mem:graph:results:a") return completions;
      return [];
    });
    const update = vi.fn(async () => undefined);
    registerSemanticGraphBacklogFunction(sdk as never, { get, list, update } as never);
    const step = handlers.get("mem::graph-backlog-step")!;

    for (let repeat = 0; repeat < 2; repeat += 1) {
      expect(await step({})).toMatchObject({
        normalizedSessions: 0,
        skipped: "backlog_empty",
      });
    }
    expect(list.mock.calls.filter(([scope]) => scope === "mem:obs:a")).toHaveLength(2);
    expect(list.mock.calls.filter(([scope]) => scope === "mem:graph:results:a")).toHaveLength(2);
    expect(get.mock.calls.filter(([scope]) => scope === "mem:graph:snapshot")).toHaveLength(2);
    expect(get.mock.calls.filter(([scope]) => scope === "mem:sessions")).toHaveLength(2);

    // Completion status must not bypass the first canonical digest validation.
    ownedObservations[0]!.narrative = "Changed canonical observation";
    expect(await step({ checkOnly: true })).toMatchObject({ success: true, eligible: true });
    expect(list.mock.calls.filter(([scope]) => scope === "mem:obs:a")).toHaveLength(3);
    expect(list.mock.calls.filter(([scope]) => scope === "mem:graph:results:a")).toHaveLength(3);
    expect(update).not.toHaveBeenCalled();
    expect(trigger).not.toHaveBeenCalled();
  });

  it.each([
    ["local-qwen", "entity n1 cites an observation outside the input batch: malformed", 1],
    ["local-qwen", "local_qwen_empty_response", 1],
    ["local-qwen", "local_qwen_graph_xml_invalid", 1],
    ["local-qwen", "unknown", 2],
    ["local-qwen", "local_qwen_graph_xml_invalid:untrusted_suffix", 2],
    ["test", "local_qwen_graph_xml_invalid", 2],
    ["local-qwen", "graph response is missing the required XML roots", 1],
    ["local-qwen", "local_qwen_deferred:foreground_requested", 2],
    ["test", "entity contains an invalid key, type, or name", 2],
  ] as const)("bounds only local malformed-output retries: %s %s", async (providerName, error, expectedSize) => {
    const current = session("retry", "A", { semanticGraphStatus: "deferred", semanticGraphLastError: error });
    const handlers = new Map<string, (payload: unknown) => Promise<unknown>>();
    const graphExtract = vi.fn(async (_payload: unknown) => ({ success: true }));
    handlers.set("mem::graph-extract", graphExtract);
    const sdk = {
      registerFunction: (id: string, handler: (payload: unknown) => Promise<unknown>) => handlers.set(id, handler),
      trigger: async ({ function_id, payload }: { function_id: string; payload: unknown }) => handlers.get(function_id)!(payload),
    };
    const kv = { get: async (scope: string, key: string) => scope === "mem:sessions" ? current : observations("retry", 4).find(o => o.id === key), list: async (scope: string) => scope === "mem:sessions" ? [current] : observations("retry", 4), update: vi.fn(async () => undefined) };
    const provider = { name: providerName, getRuntimeInfo: () => ({ maxInputTokens: 72089 }) };
    registerSemanticGraphBacklogFunction(sdk as never, kv as never, provider as never);
    await handlers.get("mem::graph-backlog-step")!({});
    expect(graphExtract).toHaveBeenLastCalledWith(expect.objectContaining({ observations: expect.any(Array) }));
    expect((graphExtract.mock.calls[0]![0] as { observations: unknown[] }).observations).toHaveLength(expectedSize);
    current.semanticGraphLastError = "";
    current.semanticGraphThroughObservationId = "retry_obs_1";
    await handlers.get("mem::graph-backlog-step")!({});
    expect((graphExtract.mock.calls[1]![0] as { observations: CompressedObservation[] }).observations.map(o => o.id)).toEqual(["retry_obs_2", "retry_obs_3"]);
  });

  it("selects one session from the least-recently-attempted project", async () => {
    const sessions = [
      session("a-never", "A", { semanticGraphStatus: "deferred" }),
      session("a-recent", "A", { semanticGraphStatus: "complete", semanticGraphLastAttemptAt: "2026-08-24T00:10:00Z" }),
      session("b", "B", { semanticGraphStatus: "deferred", semanticGraphLastAttemptAt: "2026-08-24T00:01:00Z" }),
    ];
    const updates: unknown[] = [];
    const handlers = new Map<string, (payload: unknown) => Promise<unknown>>();
    const graphExtract = vi.fn(async () => ({ success: true }));
    handlers.set("mem::graph-extract", graphExtract);
    const trigger = vi.fn(async ({ function_id, payload }: { function_id: string; payload: unknown }) => {
      const handler = handlers.get(function_id);
      if (!handler) throw new Error(`missing ${function_id}`);
      return handler(payload);
    });
    const sdk = {
      registerFunction: (id: string, handler: (payload: unknown) => Promise<unknown>) => handlers.set(id, handler),
      trigger,
    };
    const kv = {
      list: async (scope: string) => scope === "mem:sessions"
        ? sessions
        : observations(scope.includes("obs:b") ? "b" : "a-never", 2),
      get: async (_scope: string, key: string) =>
        sessions.find((item) => item.id === key) ?? { id: key },
      update: async (...args: unknown[]) => { updates.push(args); },
    };
    registerSemanticGraphBacklogFunction(sdk as never, kv as never);

    const result = await handlers.get("mem::graph-backlog-step")!({}) as { project: string };

    expect(result.project).toBe("B");
    expect(graphExtract).toHaveBeenCalledWith(expect.objectContaining({ project: "B", sessionId: "b" }));
    expect(trigger).toHaveBeenCalledWith(expect.objectContaining({
      function_id: "mem::graph-extract",
      timeoutMs: 210_000,
    }));
    expect(updates).toHaveLength(1);
  });

  it("does not recreate a source deleted after backlog selection", async () => {
    const sessions = [session("a", "A", { semanticGraphStatus: "deferred" })];
    const graphExtract = vi.fn(async () => ({ success: true }));
    const handlers = new Map<string, (payload: unknown) => Promise<unknown>>([
      ["mem::graph-extract", graphExtract],
    ]);
    const sdk = {
      registerFunction: (
        id: string,
        handler: (payload: unknown) => Promise<unknown>,
      ) => handlers.set(id, handler),
      trigger: vi.fn(async ({ function_id, payload }: {
        function_id: string;
        payload: unknown;
      }) => handlers.get(function_id)!(payload)),
    };
    const kv = {
      list: async (scope: string) => scope === "mem:sessions"
        ? sessions
        : observations("a", 1),
      get: vi.fn(async () => null),
      update: vi.fn(async () => undefined),
    };
    registerSemanticGraphBacklogFunction(sdk as never, kv as never);

    const result = await handlers.get("mem::graph-backlog-step")!({}) as {
      success: boolean;
      skipped: string;
      sessionId: string;
    };

    expect(result).toMatchObject({
      success: true,
      skipped: "source_deleted",
      sessionId: "a",
    });
    expect(kv.update).not.toHaveBeenCalled();
    expect(graphExtract).not.toHaveBeenCalled();
  });

  it("does not record a failed extraction after its source is deleted", async () => {
    const sessions = [session("a", "A", { semanticGraphStatus: "deferred" })];
    const handlers = new Map<string, (payload: unknown) => Promise<unknown>>();
    const graphExtract = vi.fn(async () => {
      sessions.length = 0;
      return { success: false, error: "late provider failure" };
    });
    handlers.set("mem::graph-extract", graphExtract);
    const sdk = {
      registerFunction: (
        id: string,
        handler: (payload: unknown) => Promise<unknown>,
      ) => handlers.set(id, handler),
      trigger: async ({ function_id, payload }: {
        function_id: string;
        payload: unknown;
      }) => handlers.get(function_id)!(payload),
    };
    const updates: unknown[] = [];
    const kv = {
      list: async (scope: string) => scope === "mem:sessions"
        ? sessions
        : observations("a", 1),
      get: async (_scope: string, key: string) =>
        sessions.find((item) => item.id === key) ?? (
          key === "a_obs_1" && sessions.length > 0 ? { id: key } : null
        ),
      update: async (...args: unknown[]) => { updates.push(args); },
    };
    registerSemanticGraphBacklogFunction(sdk as never, kv as never);

    await handlers.get("mem::graph-backlog-step")!({});

    expect(graphExtract).toHaveBeenCalledOnce();
    expect(updates).toHaveLength(1);
    expect(updates[0]).toEqual([
      "mem:sessions",
      "a",
      [{ type: "set", path: "semanticGraphStatus", value: "pending" }],
    ]);
  });

  it.each([
    "relationship references an unknown entity key",
    "relationship n6->n5 cites an observation outside the input batch: obs_other",
  ])("shrinks a repeated parser or provenance failure to one observation without advancing the cursor: %s", async (lastError) => {
    const sessions = [session("a", "A", {
      semanticGraphStatus: "deferred",
      semanticGraphLastError: lastError,
    })];
    const handlers = new Map<string, (payload: unknown) => Promise<unknown>>();
    const graphExtract = vi.fn(async () => ({ success: true }));
    handlers.set("mem::graph-extract", graphExtract);
    const sdk = {
      registerFunction: (id: string, handler: (payload: unknown) => Promise<unknown>) => handlers.set(id, handler),
      trigger: async ({ function_id, payload }: { function_id: string; payload: unknown }) => {
        const handler = handlers.get(function_id);
        if (!handler) throw new Error(`missing ${function_id}`);
        return handler(payload);
      },
    };
    const kv = {
      list: async (scope: string) => scope === "mem:sessions"
        ? sessions
        : observations("a", 4),
      get: async (_scope: string, key: string) =>
        sessions.find((item) => item.id === key) ?? { id: key },
      update: vi.fn(async () => undefined),
    };
    registerSemanticGraphBacklogFunction(sdk as never, kv as never, { name: "local-qwen" } as never);

    await handlers.get("mem::graph-backlog-step")!({});

    expect(graphExtract).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "a",
      observations: [expect.objectContaining({ id: "a_obs_1" })],
      semanticHasMore: true,
    }));
  });

  it("keeps the configured batch size for a transient fetch failure", async () => {
    const sessions = [session("a", "A", {
      semanticGraphStatus: "deferred",
      semanticGraphLastError: "fetch failed",
    })];
    const handlers = new Map<string, (payload: unknown) => Promise<unknown>>();
    const graphExtract = vi.fn(async () => ({ success: true }));
    handlers.set("mem::graph-extract", graphExtract);
    const sdk = {
      registerFunction: (id: string, handler: (payload: unknown) => Promise<unknown>) => handlers.set(id, handler),
      trigger: async ({ function_id, payload }: { function_id: string; payload: unknown }) => {
        const handler = handlers.get(function_id);
        if (!handler) throw new Error(`missing ${function_id}`);
        return handler(payload);
      },
    };
    const kv = {
      list: async (scope: string) => scope === "mem:sessions"
        ? sessions
        : observations("a", 4),
      get: async (_scope: string, key: string) =>
        sessions.find((item) => item.id === key) ?? { id: key },
      update: vi.fn(async () => undefined),
    };
    registerSemanticGraphBacklogFunction(sdk as never, kv as never);

    await handlers.get("mem::graph-backlog-step")!({});

    expect(graphExtract).toHaveBeenCalledWith(expect.objectContaining({
      observations: [
        expect.objectContaining({ id: "a_obs_1" }),
        expect.objectContaining({ id: "a_obs_2" }),
      ],
    }));
  });

  it("records a pre-validation extraction failure so fairness can move on", async () => {
    const sessions = [session("a", "A", { semanticGraphStatus: "pending" })];
    const updates: unknown[] = [];
    const handlers = new Map<string, (payload: unknown) => Promise<unknown>>();
    handlers.set("mem::graph-extract", vi.fn(async () => ({
      success: false,
      error: "unknown source observation: obs_bad",
    })));
    const sdk = {
      registerFunction: (id: string, handler: (payload: unknown) => Promise<unknown>) => handlers.set(id, handler),
      trigger: async ({ function_id, payload }: { function_id: string; payload: unknown }) => {
        const handler = handlers.get(function_id);
        if (!handler) throw new Error(`missing ${function_id}`);
        return handler(payload);
      },
    };
    const kv = {
      list: async (scope: string) => scope === "mem:sessions" ? sessions : observations("a", 1),
      get: async (_scope: string, key: string) =>
        sessions.find((item) => item.id === key) ?? { id: key },
      update: async (...args: unknown[]) => { updates.push(args); },
    };
    registerSemanticGraphBacklogFunction(sdk as never, kv as never);

    await handlers.get("mem::graph-backlog-step")!({});

    expect(updates).toHaveLength(2);
    expect(updates[1]).toEqual([
      "mem:sessions",
      "a",
      expect.arrayContaining([
        { type: "set", path: "semanticGraphStatus", value: "deferred" },
        { type: "set", path: "semanticGraphLastError", value: "unknown source observation: obs_bad" },
      ]),
    ]);
  });

  it("does not rerun a batch that already hit the current deterministic output ceiling", async () => {
    const previous = process.env.AGENTMEMORY_LOCAL_QWEN_MAX_OUTPUT_TOKENS;
    process.env.AGENTMEMORY_LOCAL_QWEN_MAX_OUTPUT_TOKENS = "32768";
    try {
      const current = session("truncated", "A", {
        semanticGraphStatus: "deferred",
        semanticGraphLastError: "local_qwen_output_truncated:32768",
      });
      const handlers = new Map<string, (payload: unknown) => Promise<unknown>>();
      const graphExtract = vi.fn(async () => ({ success: true }));
      handlers.set("mem::graph-extract", graphExtract);
      const sdk = {
        registerFunction: (id: string, handler: (payload: unknown) => Promise<unknown>) => handlers.set(id, handler),
        trigger: async ({ function_id, payload }: { function_id: string; payload: unknown }) => {
          const handler = handlers.get(function_id);
          if (!handler) throw new Error(`missing ${function_id}`);
          return handler(payload);
        },
      };
      const kv = {
        get: async () => current,
        list: async (scope: string) => scope === "mem:sessions"
          ? [current]
          : observations("truncated", 2),
        update: vi.fn(async () => undefined),
      };
      registerSemanticGraphBacklogFunction(sdk as never, kv as never);

      await expect(handlers.get("mem::graph-backlog-step")!({})).resolves.toMatchObject({
        skipped: "backlog_empty",
      });
      expect(graphExtract).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) {
        delete process.env.AGENTMEMORY_LOCAL_QWEN_MAX_OUTPUT_TOKENS;
      } else {
        process.env.AGENTMEMORY_LOCAL_QWEN_MAX_OUTPUT_TOKENS = previous;
      }
    }
  });

  it("requires two stable probes after a model fingerprint change before backlog work", async () => {
    vi.useFakeTimers();
    const trigger = vi.fn(async () => ({ success: true }));
    const provider = {
      name: "local-qwen",
      probe: vi.fn(async () => ({
        provider: "local-qwen",
        model: "qwen",
        contextTokens: 131072,
        maxInputTokens: 100000,
        maxOutputTokens: 2048,
        fingerprint: "qwen|131072|build",
      })),
      compress: vi.fn(),
      summarize: vi.fn(),
    };
    const scheduler = startSemanticGraphBacklogScheduler(
      { trigger } as never,
      provider as never,
      null,
      { intervalMs: 100_000, readyGraceMs: 0 },
    );
    await scheduler.tick();
    expect(trigger).not.toHaveBeenCalled();
    await scheduler.tick();
    expect(trigger).toHaveBeenCalledWith({
      function_id: "mem::graph-backlog-step",
      timeoutMs: 240_000,
      payload: {},
    });
    scheduler.stop();
  });

  it("drains bounded batches after a ready signal and stops at an empty backlog", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-27T00:00:00Z"));
    let onReady: (() => void) | undefined;
    const unsubscribe = vi.fn();
    const trigger = vi
      .fn()
      .mockResolvedValueOnce({ success: true, result: { success: true, semanticCompleted: true } })
      .mockResolvedValueOnce({ success: true, result: { success: true, semanticCompleted: true } })
      .mockResolvedValueOnce({ success: true, skipped: "backlog_empty" });
    const provider = {
      name: "local-qwen",
      probe: vi.fn(async () => ({
        provider: "local-qwen",
        model: "qwen",
        contextTokens: 131072,
        maxInputTokens: 100000,
        maxOutputTokens: 2048,
        fingerprint: "qwen|131072|build",
      })),
      compress: vi.fn(),
      summarize: vi.fn(),
    };
    const scheduler = startSemanticGraphBacklogScheduler(
      { trigger } as never,
      provider as never,
      null,
      {
        intervalMs: 100_000,
        readyGraceMs: 10,
        eventDrainBatches: 4,
        readySignalPath: "C:\\coordination\\qwen-ready.json",
        subscribeReadySignal: (_path, callback) => {
          onReady = callback;
          return unsubscribe;
        },
      },
    );

    onReady?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(trigger).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);

    expect(trigger).toHaveBeenCalledTimes(3);
    expect(trigger).toHaveBeenCalledWith(expect.objectContaining({
      function_id: "mem::graph-backlog-step",
      timeoutMs: 240_000,
    }));
    expect(provider.probe).toHaveBeenCalledTimes(2);
    scheduler.stop();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("restarts the readiness grace when the launcher reuses the same fingerprint", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-27T00:00:00Z"));
    let onReady: (() => void) | undefined;
    const runtime = {
      provider: "local-qwen",
      model: "qwen",
      contextTokens: 131072,
      maxInputTokens: 100000,
      maxOutputTokens: 4096,
      fingerprint: "qwen|131072|build",
    };
    const trigger = vi.fn(async () => ({ success: true, skipped: "backlog_empty" }));
    const provider = {
      name: "local-qwen",
      probe: vi.fn(async () => runtime),
      compress: vi.fn(),
      summarize: vi.fn(),
    };
    const scheduler = startSemanticGraphBacklogScheduler(
      { trigger } as never,
      provider as never,
      runtime,
      {
        intervalMs: 100_000,
        readyGraceMs: 10_000,
        readySignalPath: "C:\\coordination\\qwen-ready.json",
        subscribeReadySignal: (_path, callback) => {
          onReady = callback;
          return () => {};
        },
      },
    );

    await vi.advanceTimersByTimeAsync(1_000);
    onReady?.();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(trigger).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(trigger).toHaveBeenCalledOnce();
    scheduler.stop();
  });

  it("continues an event drain after a successful partial batch", async () => {
    vi.useFakeTimers();
    const trigger = vi
      .fn()
      .mockResolvedValueOnce({
        success: true,
        result: { success: true, semanticCompleted: false },
      })
      .mockResolvedValueOnce({ success: true, skipped: "backlog_empty" });
    const provider = {
      name: "local-qwen",
      probe: vi.fn(async () => ({
        provider: "local-qwen",
        model: "qwen",
        contextTokens: 131072,
        maxInputTokens: 100000,
        maxOutputTokens: 2048,
        fingerprint: "qwen|131072|build",
      })),
      compress: vi.fn(),
      summarize: vi.fn(),
    };
    const scheduler = startSemanticGraphBacklogScheduler(
      { trigger } as never,
      provider as never,
      null,
      { intervalMs: 100_000, readyGraceMs: 0, eventDrainBatches: 4 },
    );

    scheduler.wake();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1);

    expect(trigger).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });

  it("retries a failed event drain after the cooldown", async () => {
    vi.useFakeTimers();
    const trigger = vi
      .fn()
      .mockResolvedValueOnce({
        success: true,
        result: { success: false, semanticCompleted: false },
      })
      .mockResolvedValueOnce({ success: true, skipped: "backlog_empty" });
    const provider = {
      name: "local-qwen",
      probe: vi.fn(async () => ({
        provider: "local-qwen",
        model: "qwen",
        contextTokens: 131072,
        maxInputTokens: 100000,
        maxOutputTokens: 2048,
        fingerprint: "qwen|131072|build",
      })),
      compress: vi.fn(),
      summarize: vi.fn(),
    };
    const scheduler = startSemanticGraphBacklogScheduler(
      { trigger } as never,
      provider as never,
      null,
      {
        intervalMs: 100_000,
        readyGraceMs: 0,
        eventDrainBatches: 4,
        eventDrainCooldownMs: 1_000,
      },
    );

    scheduler.wake();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(trigger).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(trigger).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(trigger).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });
});


it("does not call lifecycle startup or dispatch during an explicit provider background hold", async () => {
  const trigger=vi.fn(), start=vi.fn(), release=vi.fn();
  const scheduler=startSemanticGraphBacklogScheduler({trigger} as never,
    {probe:async()=>{throw Error("local_qwen_deferred:background_held");}} as never,null,
    {lifecycle:{start,release},readyGraceMs:60000});
  try { await scheduler.tick();expect(start).not.toHaveBeenCalled();expect(trigger).not.toHaveBeenCalled(); }
  finally { await scheduler.stop(); }
});

it("requires renewed stable readiness after a hold even when the model fingerprint is unchanged", async () => {
  vi.useFakeTimers();
  const runtime={fingerprint:"same",maxInputTokens:100000};let held=true;
  const trigger=vi.fn(async()=>({success:true,skipped:"backlog_empty"}));
  const scheduler=startSemanticGraphBacklogScheduler({trigger} as never,
    {probe:async()=>{if(held)throw Error("local_qwen_deferred:background_held");return runtime;}} as never,runtime as never,
    {readyGraceMs:0});
  try {
    await scheduler.tick();held=false;
    await scheduler.tick();expect(trigger).not.toHaveBeenCalled();
    await scheduler.tick();expect(trigger).toHaveBeenCalledOnce();
  } finally {await scheduler.stop();vi.useRealTimers();}
});
it("coalesces backlog calls until the server handler actually finishes", async () => {
  let handler!: (request: { checkOnly?: boolean }) => Promise<unknown>;
  let finish!: (rows: Session[]) => void;
  const list = vi.fn(() => new Promise<Session[]>(resolve => { finish = resolve; }));
  const sdk = { registerFunction: (_id: string, fn: typeof handler) => { handler = fn; } };
  registerSemanticGraphBacklogFunction(sdk as never, { list } as never);
  const first = handler({}); await Promise.resolve(); await Promise.resolve();
  try {
    await expect(Promise.race([first, Promise.reject(Error("caller timeout"))])).rejects.toThrow("caller timeout");
    expect(await handler({})).toEqual({ success: true, skipped: "backlog_running" });
    expect(list).toHaveBeenCalledTimes(1);
  } finally { finish([]); await first; }
  const next = handler({}); await Promise.resolve(); await Promise.resolve();
  finish([]); expect(await next).toMatchObject({ skipped: "backlog_empty" });
});

it("preserves pending backlog while another graph writer owns the graph", async () => {
  let handler!: (request: { checkOnly?: boolean }) => Promise<unknown>;
  const list = vi.fn();
  registerSemanticGraphBacklogFunction({ registerFunction: (_id: string, fn: typeof handler) => { handler = fn; } } as never, { list } as never);
  let release!: () => void;
  const held = withKeyedLock("mem:graph-write", () => new Promise<void>(resolve => { release = resolve; }));
  await Promise.resolve();
  try {
    expect(await handler({})).toEqual({ success: true, skipped: "graph_writer_busy" });
    expect(list).not.toHaveBeenCalled();
  } finally { release(); await held; }
});

it.each([{ skipped: "backlog_running" }, { skipped: "graph_writer_busy" },
  { result: { success: true, skipped: "graph_writer_busy" } }])(
  "resumes deferred graph work without releasing Qwen or waiting for a user request: %j", async busy => {
    vi.useFakeTimers();
    const runtime = { fingerprint: "resume-fixture" };
    const trigger = vi.fn().mockResolvedValueOnce(busy).mockResolvedValue({ skipped: "backlog_empty" });
    const release = vi.fn(async () => true);
    const scheduler = startSemanticGraphBacklogScheduler({ trigger } as never,
      { probe: async () => runtime } as never, runtime as never,
      { readyGraceMs: 0, eventDrainCooldownMs: 100, idleReleaseMs: 1000,
        lifecycle: { start: vi.fn(), release } });
    try {
      await scheduler.tick();
      expect(trigger).toHaveBeenCalledTimes(1); expect(release).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(trigger).toHaveBeenCalledTimes(2); expect(release).not.toHaveBeenCalled();
    } finally { await scheduler.stop(); }
  },
);
