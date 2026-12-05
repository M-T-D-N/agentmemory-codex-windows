import { pinGraphState, getGraphGeneration } from "../src/state/graph-generation.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../src/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config.js")>();
  return { ...actual, isGraphExtractionEnabled: () => true };
});

import {
  persistGraphDelta,
  registerGraphFunction,
} from "../src/functions/graph.js";
import { registerRememberFunction } from "../src/functions/remember.js";
import { parseGraphXml, graphXmlFailureReason } from "../src/functions/graph-derivation.js";
import { bindExplicitLocalQwenGraph } from "../src/functions/local-qwen-graph-registration.js";
import { LocalQwenDeferred } from "../src/providers/local-qwen-outcome.js";
import { registerSemanticGraphBacklogFunction } from "../src/functions/semantic-graph-backlog.js";
import { logger } from "../src/logger.js";
import type {
  CompressedObservation,
  GraphNode,
  GraphEdge,
  GraphQueryResult,
} from "../src/types.js";

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  return {
    // These fixtures contain no recoverable observations; StateKV guards are covered separately.
    assertRecoveryImportAllowed: () => {},
    get: async <T>(scope: string, key: string): Promise<T | null> => {
      return (store.get(scope)?.get(key) as T) ?? null;
    },
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    },
    delete: async (scope: string, key: string): Promise<void> => {
      store.get(scope)?.delete(key);
    },
    update: async (
      scope: string,
      key: string,
      operations: Array<{ type: string; path: string; value: unknown }>,
    ): Promise<unknown> => {
      const current = { ...((store.get(scope)?.get(key) as Record<string, unknown>) ?? {}) };
      for (const operation of operations) {
        if (operation.type === "set") current[operation.path] = operation.value;
      }
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, current);
      return current;
    },
    list: async <T>(scope: string): Promise<T[]> => {
      const entries = store.get(scope);
      return entries ? (Array.from(entries.values()) as T[]) : [];
    },
  };
}

function mockSdk() {
  const functions = new Map<string, Function>();
  return {
    registerFunction: (idOrOpts: string | { id: string }, handler: Function) => {
      const id = typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id;
      functions.set(id, handler);
    },
    registerTrigger: () => {},
    trigger: async (idOrInput: string | { function_id: string; payload: unknown }, data?: unknown) => {
      const id = typeof idOrInput === "string" ? idOrInput : idOrInput.function_id;
      const payload = typeof idOrInput === "string" ? data : idOrInput.payload;
      const fn = functions.get(id);
      if (!fn) throw new Error(`No function: ${id}`);
      return fn(payload);
    },
  };
}

const mockProvider = {
  name: "test",
  compress: vi.fn().mockResolvedValue(`<entities>
<entity type="file" name="src/index.ts"><property key="path">src/index.ts</property></entity>
<entity type="function" name="main"><property key="lang">typescript</property></entity>
</entities>
<relationships>
<relationship type="uses" source="src/index.ts" target="main" weight="0.9"/>
</relationships>`),
  summarize: vi.fn(),
};

// Structured fields stay empty so the deterministic heuristic pass
// contributes nothing and these tests keep exercising the LLM XML
// parse + persist path in isolation.
const testObs: CompressedObservation = {
  id: "obs_1",
  sessionId: "ses_1",
  timestamp: "2026-02-01T10:00:00Z",
  type: "file_edit",
  title: "Edit index file",
  facts: ["Modified main function"],
  narrative: "Updated index.ts with main function",
  concepts: [],
  files: [],
  importance: 7,
};

describe("Graph Functions", () => {
  let sdk: ReturnType<typeof mockSdk>;
  let kv: ReturnType<typeof mockKV>;
  const ORIG_GRAPH_FLAG = process.env["GRAPH_EXTRACTION_ENABLED"];

  beforeEach(() => {
    sdk = mockSdk();
    kv = mockKV();
    vi.clearAllMocks();
    process.env["GRAPH_EXTRACTION_ENABLED"] = "true";
    registerGraphFunction(sdk as never, kv as never, mockProvider as never);
  });

  afterEach(() => {
    if (ORIG_GRAPH_FLAG === undefined) delete process.env["GRAPH_EXTRACTION_ENABLED"];
    else process.env["GRAPH_EXTRACTION_ENABLED"] = ORIG_GRAPH_FLAG;
  });

  it.each(["citation", "entity", "duplicate key before foreign citation", "missing root before foreign citation"] as const)("citation repair regression: multi-source %s text cannot request generic repair", async injection => {
    const localSdk = mockSdk(), localKv = mockKV();
    const token = "SYNTHETIC_PRIVATE_GRAPH_ID_8fc291a6";
    const inputs = [testObs, { ...testObs, id: "obs_2", timestamp: "2026-02-01T11:00:00Z" }]
      .map(row => ({ ...row, narrative: "Retain the current location until review.", title: "Synthetic input", facts: [], files: [], concepts: [] }));
    const citation = injection === "citation" ? `${token} malformed XML` : `${token}_foreign`;
    const name = injection === "entity" ? `${token} source_observation_ids` : "Synthetic decision";
    const foreign = `<entity key="decision" type="decision" name="${name}" source_observation_ids="${citation}"/>`;
    const first = injection === "duplicate key before foreign citation"
      ? '<entity key="decision" type="concept" name="First" source_observation_ids="obs_2"/>'
      : "";
    const relationships = injection === "missing root before foreign citation" ? "" : "<relationships></relationships>";
    const malformed = `<entities>${first}${foreign}</entities>${relationships}`;
    const guessed = '<entities><entity key="guess" type="decision" name="Synthetic repaired guess" source_observation_ids="obs_1"/></entities><relationships></relationships>';
    const provider = { name: "local-qwen", compress: vi.fn(), summarize: vi.fn() };
    const transport = { compress: vi.fn().mockResolvedValueOnce(malformed).mockResolvedValueOnce(guessed) };
    await localKv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/project-a", status: "completed", observationCount: 2, semanticGraphCompletionVersion: 1 });
    for (const row of inputs) await localKv.set("mem:obs:ses_1", row.id, row);
    const writes = vi.spyOn(localKv, "set");
    registerGraphFunction(localSdk as never, localKv as never, provider as never,
      bindExplicitLocalQwenGraph({ provider: "local-qwen", capabilities: ["graph"] }, transport));
    const result = await localSdk.trigger("mem::graph-extract", { project: "/project-a", sessionId: "ses_1", observations: inputs });
    expect.soft(transport.compress.mock.calls.length).toBe(1);
    expect.soft(result).toMatchObject({ success: false, processingCompleted: false, semanticCompleted: false,
      semanticRepairAttempted: false, semanticError: "local_qwen_graph_xml_invalid" });
    const session = await localKv.get<Record<string, unknown>>("mem:sessions", "ses_1");
    expect.soft(session?.semanticGraphThroughObservationId).toBeUndefined();
    expect.soft(await localKv.list("mem:graph:results:ses_1")).toEqual([]);
    expect.soft(await localKv.list("mem:graph:nodes")).toEqual([]);
    expect.soft(await localKv.list("mem:graph:edges")).toEqual([]);
    const audits = await localKv.list<{ details: Record<string, unknown> }>(`mem:audit:${new Date().toISOString().slice(0, 7)}`);
    expect.soft(audits.some(row => (row.details.semanticParserDiagnostic as any)?.repairDisposition === "not_supported")).toBe(true);
    expect.soft(JSON.stringify([result, session, audits, writes.mock.calls, vi.mocked(logger.error).mock.calls]).includes(token)).toBe(false);
    expect(provider.compress).not.toHaveBeenCalled();
  });

  it.each(["ordinary", "newline"] as const)("citation repair regression: single-source %s uses only original-source regeneration", async kind => {
    const localSdk = mockSdk(), localKv = mockKV(), token = "SYNTHETIC_PRIVATE_SINGLE_ID_7af902cd";
    const observation = { ...testObs, narrative: "Retain the current location until review.", title: "Synthetic input", facts: [], files: [], concepts: [] };
    const invalid = kind === "newline" ? `${token}\nmalformed XML` : token;
    const xml = (citation: string) => `<entities><entity key="n" type="decision" name="Retain current location" source_observation_ids="${citation}"/></entities><relationships></relationships>`;
    const provider = { name: "local-qwen", compress: vi.fn(), summarize: vi.fn() };
    const transport = { compress: vi.fn().mockResolvedValueOnce(xml(invalid)).mockResolvedValueOnce(xml("source_1")) };
    await localKv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/project-a", status: "completed", observationCount: 1 });
    await localKv.set("mem:obs:ses_1", observation.id, observation);
    registerGraphFunction(localSdk as never, localKv as never, provider as never,
      bindExplicitLocalQwenGraph({ provider: "local-qwen", capabilities: ["graph"] }, transport));
    const result = await localSdk.trigger("mem::graph-extract", { project: "/project-a", sessionId: "ses_1", observations: [observation] });
    expect(result).toMatchObject({ processingCompleted: true, semanticCompleted: true, semanticRepairAttempted: true });
    expect(transport.compress).toHaveBeenCalledTimes(2);
    const regeneration = String(transport.compress.mock.calls[1]![1]);
    expect(regeneration).toContain("Regenerate a fresh result"); expect(regeneration).toContain(observation.narrative);
    expect(regeneration.includes(token)).toBe(false);
    const nodes = await localKv.list<GraphNode>("mem:graph:nodes");
    expect(nodes).toHaveLength(1); expect(nodes[0].sourceObservationIds).toEqual([observation.id]);
    expect(await localKv.get("mem:sessions", "ses_1")).toMatchObject({ semanticGraphThroughObservationId: observation.id });
  });

  it.each([
    ["local-qwen", "duplicate_entity_key"], ["local-qwen", "foreign_citation"],
    ["synthetic-provider", "duplicate_entity_key"], ["synthetic-provider", "foreign_citation"],
  ] as const)("parser diagnostic compatibility: %s %s does not disclose model identifiers", async (name, reason) => {
    const localSdk = mockSdk(), localKv = mockKV(), token = "SYNTHETIC_PRIVATE_PARSER_ID_52c891ef";
    const inputs = [testObs, { ...testObs, id: "obs_2", timestamp: "2026-02-01T11:00:00Z" }]
      .map(row => ({ ...row, narrative: "Retain the current location until review.", title: "Synthetic input", facts: [], files: [], concepts: [] }));
    const xml = reason === "duplicate_entity_key"
      ? `<entities><entity key="${token}" type="concept" name="First" source_observation_ids="obs_1"/><entity key="${token}" type="concept" name="Second" source_observation_ids="obs_2"/></entities><relationships></relationships>`
      : `<entities><entity type="concept" name="${token}" source_observation_ids="${token}_foreign"/></entities><relationships></relationships>`;
    const provider = { name, compress: vi.fn().mockResolvedValue(xml), summarize: vi.fn() };
    await localKv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/project-a", status: "completed", observationCount: 2 });
    for (const row of inputs) await localKv.set("mem:obs:ses_1", row.id, row);
    const writes = vi.spyOn(localKv, "set"), updates = vi.spyOn(localKv, "update");
    registerGraphFunction(localSdk as never, localKv as never, provider as never);
    const result = await localSdk.trigger("mem::graph-extract", { project: "/project-a", sessionId: "ses_1", observations: inputs });
    const safeError = name === "local-qwen" ? "local_qwen_graph_xml_invalid" : `graph_xml_invalid:${reason}`;
    expect.soft(result.semanticError === safeError).toBe(true);
    expect.soft(provider.compress.mock.calls.length).toBe(1);
    const session = await localKv.get<Record<string, unknown>>("mem:sessions", "ses_1");
    const audits = await localKv.list(`mem:audit:${new Date().toISOString().slice(0, 7)}`);
    expect.soft(JSON.stringify([result, session, audits, writes.mock.calls, updates.mock.calls,
      vi.mocked(logger.error).mock.calls, vi.mocked(logger.warn).mock.calls]).includes(token)).toBe(false);
    expect(session?.semanticGraphThroughObservationId).toBeUndefined();
    expect(await localKv.list("mem:graph:nodes")).toEqual([]); expect(await localKv.list("mem:graph:edges")).toEqual([]);
  });

  it.each(["local-qwen", "synthetic-provider"])("parser diagnostic compatibility: %s transport mimic retains its existing outcome", async name => {
    const localSdk = mockSdk(), localKv = mockKV();
    const message = "entity transport_fixture contains malformed XML";
    const failure = Object.assign(new Error(message), { parserReason: "foreign_citation" });
    const provider = { name, compress: vi.fn().mockRejectedValue(failure), summarize: vi.fn() };
    await localKv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/project-a", status: "completed", observationCount: 1 });
    await localKv.set("mem:obs:ses_1", testObs.id, testObs);
    registerGraphFunction(localSdk as never, localKv as never, provider as never);
    const result = await localSdk.trigger("mem::graph-extract", { project: "/project-a", sessionId: "ses_1", observations: [testObs] });
    expect(result).toMatchObject({ semanticError: message, semanticCompleted: false, semanticRepairAttempted: false });
    expect(provider.compress).toHaveBeenCalledTimes(1);
    const audits = await localKv.list<{ details: Record<string, unknown> }>(`mem:audit:${new Date().toISOString().slice(0, 7)}`);
    expect(audits.every(row => row.details.semanticParserDiagnostic === undefined)).toBe(true);
  });

  it("keeps an exact index usable after an empty extraction batch", async () => {
    await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });
    await persistGraphDelta(kv as never, [], [], []);
    expect(await kv.get("mem:graph:query-manifest", "current")).toMatchObject({ dirty: false });
  });

  it("repairs a dirty index under the existing rebuild lock and skips a now-current request", async () => {
    await sdk.trigger("mem::graph-extract", { observations: [testObs] });
    await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });
    const nodes = structuredClone(await kv.list("mem:graph:nodes"));
    const edges = structuredClone(await kv.list("mem:graph:edges"));
    const manifest = await kv.get<Record<string, unknown>>("mem:graph:query-manifest", "current");
    await kv.set("mem:graph:query-manifest", "current", { ...manifest, dirty: true });
    expect(await sdk.trigger("mem::graph-query", { query: "absent" })).toMatchObject({
      nodes: [], totalsExact: false, fromSnapshot: true,
    });
    const writes = vi.spyOn(kv, "set");
    expect(await sdk.trigger("mem::graph-snapshot-rebuild", { onlyIfIndexUnavailable: true })).toMatchObject({ success: true, queryIndexOnly: true });
    expect(writes.mock.calls.every(([scope]) => scope.startsWith("mem:graph:query-"))).toBe(true);
    expect(await sdk.trigger("mem::graph-query", { query: "src/index.ts" })).toMatchObject({ fromIndex: true });
    expect(await kv.list("mem:graph:nodes")).toEqual(nodes);
    expect(await kv.list("mem:graph:edges")).toEqual(edges);
    writes.mockClear();
    expect(await sdk.trigger("mem::graph-snapshot-rebuild", { onlyIfIndexUnavailable: true })).toEqual({ success: true, skipped: true });
    expect(writes).not.toHaveBeenCalled();
  });

  it("indexes merge-only changes outside the top-degree snapshot", async () => {
    const rows: GraphNode[] = Array.from({ length: 501 }, (_, i) => ({
      id: `merge_${i}`, name: `merge-${i}`, type: "concept", project: "memory",
      properties: {}, sourceObservationIds: [], createdAt: "2026-01-01T00:00:00Z", stale: false,
    }));
    for (const row of rows) await kv.set("mem:graph:nodes", row.id, row);
    await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });
    const snapshot = await kv.get<{ topNodes: GraphNode[] }>("mem:graph:snapshot", "current");
    const omitted = rows.find(row => !snapshot!.topNodes.some(top => top.id === row.id))!;
    await persistGraphDelta(kv as never, [{ ...omitted, properties: { detail: "merge-only-index-proof" } }], [], [], { project: "memory" });
    const query = await sdk.trigger("mem::graph-query", { project: "memory", query: "merge-only-index-proof" });
    expect(query.fromIndex).toBe(true);
    expect(query.nodes.map((row: GraphNode) => row.id)).toEqual([omitted.id]);
    expect(await kv.get("mem:graph:query-manifest", "current")).toMatchObject({ dirty: false });
  });

  it("graph-extract creates nodes and edges from XML response", async () => {
    const result = (await sdk.trigger("mem::graph-extract", {
      observations: [testObs],
    })) as { success: boolean; nodesAdded: number; edgesAdded: number };

    expect(result.success).toBe(true);
    expect(result.nodesAdded).toBe(2);
    expect(result.edgesAdded).toBe(1);

    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    expect(nodes.length).toBe(2);
    expect(nodes.find((n) => n.name === "src/index.ts")).toBeDefined();
    expect(nodes.find((n) => n.name === "main")).toBeDefined();

    const edges = await kv.list<GraphEdge>("mem:graph:edges");
    expect(edges.length).toBe(1);
    expect(edges[0].type).toBe("uses");
  });

  it("scopes automatic graph rows and preserves per-record official provenance", async () => {
    const secondObs: CompressedObservation = {
      ...testObs,
      id: "obs_2",
      sessionId: "ses_1",
      timestamp: "2026-02-01T10:01:00Z",
      title: "Choose parser",
      narrative: "Selected the strict parser",
    };
    await kv.set("mem:sessions", "ses_1", {
      id: "ses_1",
      project: "/project-a",
      cwd: "/project-a",
      startedAt: "2026-02-01T10:00:00Z",
      status: "completed",
      observationCount: 2,
    });
    await kv.set("mem:obs:ses_1", "obs_1", testObs);
    await kv.set("mem:obs:ses_1", "obs_2", secondObs);
    mockProvider.compress.mockResolvedValueOnce(`<entities>
<entity key="file" type="file" name="src/index.ts" source_observation_ids="obs_1"/>
<entity key="decision" type="decision" name="Strict parser" source_observation_ids="obs_2"/>
</entities>
<relationships>
<relationship type="uses" source="file" target="decision" source_observation_ids="obs_2" weight="0.9"/>
</relationships>`);

    const result = await sdk.trigger("mem::graph-extract", {
      project: "/project-a",
      sessionId: "ses_1",
      observations: [testObs, secondObs],
    }) as { success: boolean; semanticCompleted: boolean };

    expect(result).toMatchObject({ success: true, semanticCompleted: true });
    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    expect(nodes.find((node) => node.name === "src/index.ts")).toMatchObject({
      project: "/project-a",
      sourceObservationIds: ["obs_1"],
      sourceSessionIds: ["ses_1"],
    });
    expect(nodes.find((node) => node.name === "Strict parser")).toMatchObject({
      project: "/project-a",
      sourceObservationIds: ["obs_2"],
      sourceSessionIds: ["ses_1"],
      properties: {
        curation_lane: "provider_graph",
        curation_claim: false,
      },
    });
    expect((await kv.list<GraphEdge>("mem:graph:edges"))[0]).toMatchObject({
      project: "/project-a",
      sourceObservationIds: ["obs_2"],
      sourceSessionIds: ["ses_1"],
    });
    expect(await kv.get<Record<string, unknown>>("mem:sessions", "ses_1"))
      .toMatchObject({
        semanticGraphThroughObservationId: "obs_2",
        semanticGraphAnalyzer: "test",
        semanticGraphStatus: "complete",
      });
  });

  it("keeps a newly captured tail pending when an earlier extraction finishes", async () => {
    const { registerObserveFunction } = await import("../src/functions/observe.js");
    const localSdk = mockSdk(); const localKv = mockKV();
    for (const id of ["stream::set", "stream::send"]) localSdk.registerFunction(id, async () => null);
    registerObserveFunction(localSdk as never, localKv as never);
    await localKv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/project-a", cwd: "/project-a",
      status: "completed", observationCount: 1, semanticGraphStatus: "complete" });
    await localKv.set("mem:obs:ses_1", "obs_1", testObs);
    let capturedId: string | undefined;
    const provider = { name: "test", compress: vi.fn(async () => {
      const captured = await localSdk.trigger("mem::observe", { sessionId: "ses_1", project: "/project-a",
        cwd: "/project-a", hookType: "prompt_submit", timestamp: "2026-02-01T10:01:00Z",
        data: { prompt: "new observation while provider was running" } });
      capturedId = captured.observationId;
      expect(capturedId).toBeTruthy();
      return "<entities></entities><relationships></relationships>";
    }) };
    registerGraphFunction(localSdk as never, localKv as never, provider as never);
    const result = await localSdk.trigger("mem::graph-extract", { project: "/project-a", sessionId: "ses_1",
      observations: [testObs], semanticHasMore: false });
    expect(result).toMatchObject({ success: true, semanticCompleted: true });
    expect(await localKv.get("mem:sessions", "ses_1")).toMatchObject({
      semanticGraphStatus: "pending", semanticGraphThroughObservationId: "obs_1", observationCount: 2 });
    expect(await localKv.get("mem:obs:ses_1", capturedId!)).not.toBeNull();
  });

  it.each(["forward", "bootstrap_backfill"])("derives completion from current official cursors for %s", async (mode) => {
    const second = { ...testObs, id: "obs_2", timestamp: "2026-02-01T10:01:00Z" };
    await kv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/project-a", status: "completed",
      ...(mode === "bootstrap_backfill" ? { semanticGraphThroughObservationId: "obs_2", semanticGraphBootstrapSkipped: 1 } : {}) });
    await kv.set("mem:obs:ses_1", "obs_1", testObs); await kv.set("mem:obs:ses_1", "obs_2", second);
    mockProvider.compress.mockImplementationOnce(async () => {
      await kv.set("mem:obs:ses_1", "obs_3", { ...testObs, id: "obs_3", timestamp: "2026-02-01T10:02:00Z" });
      return "<entities></entities><relationships></relationships>";
    });
    expect(await sdk.trigger("mem::graph-extract", { project: "/project-a", sessionId: "ses_1",
      observations: [testObs], cursorMode: mode, semanticBootstrapDone: true, semanticHasMore: false }))
      .toMatchObject({ success: true });
    expect(await kv.get("mem:sessions", "ses_1")).toMatchObject({ semanticGraphStatus: "pending",
      ...(mode === "bootstrap_backfill" ? { semanticGraphThroughObservationId: "obs_2",
        semanticGraphBackfillThroughObservationId: "obs_1", semanticGraphBootstrapSkipped: 0 }
        : { semanticGraphThroughObservationId: "obs_1" }) });
  });

  it.each([
    ["forward", false], ["forward", true],
    ["bootstrap_backfill", false], ["bootstrap_backfill", true],
  ])("extracts historical provenance without rewinding %s (equal timestamp: %s)", async (mode, sameTime) => {
    const second = { ...testObs, id: "obs_2", timestamp: sameTime ? testObs.timestamp : "2026-02-01T10:01:00Z" };
    const cursorField = mode === "bootstrap_backfill" ? "semanticGraphBackfillThroughObservationId" : "semanticGraphThroughObservationId";
    await kv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/project-a", observationCount: 2,
      semanticGraphStatus: "complete", semanticGraphThroughObservationId: "obs_2", [cursorField]: "obs_2" });
    await kv.set("mem:obs:ses_1", "obs_2", second);
    await kv.set("mem:obs:ses_1", "obs_1", testObs);
    mockProvider.compress.mockResolvedValueOnce('<entities><entity type="decision" name="Historical choice" source_observation_ids="obs_1"/></entities><relationships></relationships>');
    expect(await sdk.trigger("mem::graph-extract", { project: "/project-a", sessionId: "ses_1",
      observations: [testObs], cursorMode: mode })).toMatchObject({ success: true, semanticCompleted: true });
    expect(await kv.get("mem:sessions", "ses_1")).toMatchObject({
      semanticGraphStatus: "complete", semanticGraphThroughObservationId: "obs_2", [cursorField]: "obs_2" });
    expect((await kv.list<GraphNode>("mem:graph:nodes")).find(node => node.name === "Historical choice"))
      .toMatchObject({ sourceObservationIds: ["obs_1"], sourceSessionIds: ["ses_1"] });
  });

  it.each(["forward", "bootstrap_backfill"])("uses canonical order for an unsorted %s extraction", async mode => {
    const second = { ...testObs, id: "obs_2", timestamp: "2026-02-01T10:01:00Z" };
    const third = { ...testObs, id: "obs_3", timestamp: second.timestamp };
    const cursorField = mode === "bootstrap_backfill" ? "semanticGraphBackfillThroughObservationId" : "semanticGraphThroughObservationId";
    await kv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/project-a", [cursorField]: "obs_1",
      ...(mode === "bootstrap_backfill" ? { semanticGraphThroughObservationId: "obs_3" } : {}) });
    for (const obs of [third, testObs, second]) await kv.set("mem:obs:ses_1", obs.id, obs);
    mockProvider.compress.mockResolvedValueOnce('<entities></entities><relationships></relationships>');
    expect(await sdk.trigger("mem::graph-extract", { project: "/project-a", sessionId: "ses_1",
      observations: [third, second], cursorMode: mode })).toMatchObject({ success: true, semanticCompleted: true });
    expect(await kv.get("mem:sessions", "ses_1")).toMatchObject({ [cursorField]: "obs_3", semanticGraphStatus: "complete" });
  });

  it.each(["forward", "bootstrap_backfill"])("compares the current %s cursor after provider inference", async mode => {
    const second = { ...testObs, id: "obs_2", timestamp: "2026-02-01T10:01:00Z" };
    const third = { ...testObs, id: "obs_3", timestamp: "2026-02-01T10:02:00Z" };
    const cursorField = mode === "bootstrap_backfill" ? "semanticGraphBackfillThroughObservationId" : "semanticGraphThroughObservationId";
    await kv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/project-a", [cursorField]: "obs_1",
      ...(mode === "bootstrap_backfill" ? { semanticGraphThroughObservationId: "obs_3" } : {}) });
    for (const obs of [testObs, second, third]) await kv.set("mem:obs:ses_1", obs.id, obs);
    mockProvider.compress.mockImplementationOnce(async () => {
      await kv.update("mem:sessions", "ses_1", [{ type: "set", path: cursorField, value: "obs_3" }]);
      return '<entities></entities><relationships></relationships>';
    });
    expect(await sdk.trigger("mem::graph-extract", { project: "/project-a", sessionId: "ses_1",
      observations: [second], cursorMode: mode })).toMatchObject({ success: true });
    expect(await kv.get("mem:sessions", "ses_1")).toMatchObject({ [cursorField]: "obs_3", semanticGraphStatus: "complete" });
  });

  it("keeps an unprocessed tail pending after historical extraction", async () => {
    await kv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/project-a",
      semanticGraphThroughObservationId: "obs_2", semanticGraphStatus: "pending" });
    for (const [id, timestamp] of [["obs_1", "10:00"], ["obs_2", "10:01"], ["obs_3", "10:02"]]) {
      await kv.set("mem:obs:ses_1", id, { ...testObs, id, timestamp: `2026-02-01T${timestamp}:00Z` });
    }
    mockProvider.compress.mockResolvedValueOnce('<entities></entities><relationships></relationships>');
    expect(await sdk.trigger("mem::graph-extract", { project: "/project-a", sessionId: "ses_1", observations: [testObs] }))
      .toMatchObject({ success: true });
    expect(await kv.get("mem:sessions", "ses_1")).toMatchObject({ semanticGraphThroughObservationId: "obs_2", semanticGraphStatus: "pending" });
  });

  it("does not replace an unknown cursor with an arbitrary historical position", async () => {
    await kv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/project-a", semanticGraphThroughObservationId: "missing_cursor" });
    await kv.set("mem:obs:ses_1", "obs_1", testObs);
    mockProvider.compress.mockResolvedValueOnce('<entities></entities><relationships></relationships>');
    expect(await sdk.trigger("mem::graph-extract", { project: "/project-a", sessionId: "ses_1", observations: [testObs] }))
      .toMatchObject({ success: true, semanticCompleted: true });
    expect(await kv.get("mem:sessions", "ses_1")).toMatchObject({ semanticGraphThroughObservationId: "missing_cursor", semanticGraphStatus: "pending" });
  });

  it.each(["missing", "changed_project"])("does not update postflight session metadata when it is %s", async (mode) => {
    await kv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/project-a" });
    await kv.set("mem:obs:ses_1", "obs_1", testObs);
    const update = vi.spyOn(kv, "update");
    mockProvider.compress.mockImplementationOnce(async () => {
      if (mode === "missing") await kv.delete("mem:sessions", "ses_1");
      else await kv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/other" });
      update.mockClear();
      return "<entities></entities><relationships></relationships>";
    });
    expect(await sdk.trigger("mem::graph-extract", { project: "/project-a", sessionId: "ses_1", observations: [testObs] }))
      .toMatchObject({ success: false });
    expect(update.mock.calls.filter(([scope]) => scope === "mem:sessions")).toEqual([]);
    expect(await kv.get("mem:sessions", "ses_1")).toEqual(mode === "missing" ? null : { id: "ses_1", project: "/other" });
  });

  it("does not resurrect a session forgotten during provider inference", async () => {
    const localSdk = mockSdk();
    const localKv = mockKV();
    let signalProviderStarted: () => void = () => {};
    let releaseProvider: () => void = () => {};
    const providerStarted = new Promise<void>((resolve) => {
      signalProviderStarted = resolve;
    });
    const providerRelease = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    const provider = {
      name: "test",
      compress: vi.fn(async () => {
        signalProviderStarted();
        await providerRelease;
        return `<entities>
<entity key="decision" type="decision" name="Keep lifecycle atomic" source_observation_ids="obs_1"/>
</entities>
<relationships></relationships>`;
      }),
      summarize: vi.fn(),
    };
    await localKv.set("mem:sessions", "ses_1", {
      id: "ses_1",
      project: "/project-a",
      cwd: "/project-a",
      startedAt: "2026-02-01T10:00:00Z",
      status: "completed",
      observationCount: 1,
    });
    await localKv.set("mem:obs:ses_1", "obs_1", testObs);
    registerGraphFunction(localSdk as never, localKv as never, provider as never);
    registerRememberFunction(localSdk as never, localKv as never);

    const extraction = localSdk.trigger("mem::graph-extract", {
      project: "/project-a",
      sessionId: "ses_1",
      observations: [testObs],
    }) as Promise<Record<string, unknown>>;
    await providerStarted;

    let forgetSettled = false;
    const forgetting = localSdk.trigger("mem::forget", {
      sessionId: "ses_1",
    }).then((value) => {
      forgetSettled = true;
      return value as Record<string, unknown>;
    });
    await Promise.resolve();
    expect(forgetSettled).toBe(false);
    releaseProvider();
    const [forgotten, result] = await Promise.all([forgetting, extraction]);

    expect(forgotten).toMatchObject({
      success: true,
      deleted: 2,
      graphNodesDeleted: 1,
      graphEdgesDeleted: 0,
    });
    expect(result).toMatchObject({
      success: true,
      nodesAdded: 1,
      edgesAdded: 0,
      semanticCompleted: true,
    });
    expect(await localKv.get("mem:sessions", "ses_1")).toBeNull();
    expect(await localKv.list("mem:obs:ses_1")).toEqual([]);
    expect(await localKv.list("mem:graph:nodes")).toEqual([]);
    expect(await localKv.list("mem:graph:edges")).toEqual([]);
    const audits = await localKv.list<{ functionId?: string }>("mem:audit");
    expect(audits.some((row) => row.functionId === "mem::forget")).toBe(true);
  });

  it("forgets only exact graph provenance, removes orphans, and is idempotent", async () => {
    const localSdk = mockSdk();
    const localKv = mockKV();
    registerGraphFunction(localSdk as never, localKv as never, mockProvider as never);
    registerRememberFunction(localSdk as never, localKv as never);
    const createdAt = "2026-02-01T10:00:00Z";
    await localKv.set("mem:sessions", "ses_a", {
      id: "ses_a",
      project: "/project-a",
      cwd: "/project-a",
      startedAt: createdAt,
      status: "completed",
      observationCount: 1,
      semanticGraphThroughObservationId: "obs_a",
      semanticGraphStatus: "complete",
    });
    await localKv.set("mem:sessions", "ses_b", {
      id: "ses_b",
      project: "/project-a",
      cwd: "/project-a",
      startedAt: createdAt,
      status: "completed",
      observationCount: 1,
    });
    await localKv.set("mem:obs:ses_a", "obs_a", {
      id: "obs_a",
      sessionId: "ses_a",
      timestamp: createdAt,
      raw: {},
    });
    await localKv.set("mem:obs:ses_b", "obs_b", {
      id: "obs_b",
      sessionId: "ses_b",
      timestamp: createdAt,
      raw: {},
    });
    await localKv.set("mem:summaries", "ses_a", { sessionId: "ses_a" });

    const nodes: GraphNode[] = [
      {
        id: "gn_exclusive",
        type: "concept",
        name: "Exclusive",
        project: "/project-a",
        properties: {},
        sourceObservationIds: ["obs_a"],
        sourceSessionIds: ["ses_a"],
        createdAt,
      },
      {
        id: "gn_shared",
        type: "concept",
        name: "Shared",
        project: "/project-a",
        properties: {},
        sourceObservationIds: ["obs_a", "obs_b"],
        sourceSessionIds: ["ses_a", "ses_b"],
        createdAt,
      },
      {
        id: "gn_other",
        type: "concept",
        name: "Other",
        project: "/project-a",
        properties: {},
        sourceObservationIds: ["obs_b"],
        sourceSessionIds: ["ses_b"],
        createdAt,
      },
    ];
    const edges: GraphEdge[] = [
      {
        id: "ge_exclusive",
        type: "related_to",
        sourceNodeId: "gn_exclusive",
        targetNodeId: "gn_shared",
        weight: 1,
        project: "/project-a",
        sourceObservationIds: ["obs_a"],
        sourceSessionIds: ["ses_a"],
        createdAt,
      },
      {
        id: "ge_shared",
        type: "related_to",
        sourceNodeId: "gn_shared",
        targetNodeId: "gn_other",
        weight: 1,
        project: "/project-a",
        sourceObservationIds: ["obs_a", "obs_b"],
        sourceSessionIds: ["ses_a", "ses_b"],
        createdAt,
      },
    ];
    for (const node of nodes) await localKv.set("mem:graph:nodes", node.id, node);
    for (const edge of edges) await localKv.set("mem:graph:edges", edge.id, edge);
    await localKv.set("mem:memories", "mem_keep", {
      id: "mem_keep",
      sessionIds: ["ses_a"],
      sourceObservationIds: ["obs_a"],
    });
    await localKv.set("mem:lessons", "lsn_keep", {
      id: "lsn_keep",
      sessionIds: ["ses_a"],
      sourceObservationIds: ["obs_a"],
    });
    await localKv.set("mem:commits", "commit_keep", {
      sha: "commit_keep",
      sessionIds: ["ses_a"],
    });
    await localSdk.trigger("mem::graph-snapshot-rebuild", { force: true });
    const listSpy = vi.spyOn(localKv, "list");
    const getSpy = vi.spyOn(localKv, "get");

    const first = await localSdk.trigger("mem::forget", {
      sessionId: "ses_a",
    }) as Record<string, unknown>;
    expect(first).toMatchObject({
      success: true,
      deleted: 3,
      graphNodesDeleted: 1,
      graphNodesDetached: 1,
      graphEdgesDeleted: 1,
      graphEdgesDetached: 1,
    });
    expect(await localKv.get("mem:graph:nodes", "gn_exclusive")).toBeNull();
    expect(await localKv.get("mem:graph:edges", "ge_exclusive")).toBeNull();
    expect(await localKv.get("mem:graph:nodes", "gn_shared")).toMatchObject({
      sourceObservationIds: ["obs_b"],
      sourceSessionIds: ["ses_b"],
    });
    expect(await localKv.get("mem:graph:edges", "ge_shared")).toMatchObject({
      sourceObservationIds: ["obs_b"],
      sourceSessionIds: ["ses_b"],
    });
    expect(await localKv.get("mem:graph:nodes", "gn_other")).toMatchObject({
      sourceObservationIds: ["obs_b"],
      sourceSessionIds: ["ses_b"],
    });
    expect(await localKv.get("mem:memories", "mem_keep")).not.toBeNull();
    expect(await localKv.get("mem:lessons", "lsn_keep")).not.toBeNull();
    expect(await localKv.get("mem:commits", "commit_keep")).not.toBeNull();
    expect(
      listSpy.mock.calls.some(([scope]) =>
        scope === "mem:graph:nodes" || scope === "mem:graph:edges"
      ),
    ).toBe(false);
    expect(
      getSpy.mock.calls.some(
        ([scope, key]) =>
          scope === "mem:graph:query-documents" &&
          String(key).startsWith("provenance-"),
      ),
    ).toBe(true);

    const second = await localSdk.trigger("mem::forget", {
      sessionId: "ses_a",
    }) as Record<string, unknown>;
    expect(second).toMatchObject({
      success: true,
      deleted: 0,
      alreadyAbsent: true,
    });
    expect(await localKv.get("mem:graph:nodes", "gn_shared")).toMatchObject({
      sourceObservationIds: ["obs_b"],
      sourceSessionIds: ["ses_b"],
    });
  });

  it("rewinds a deleted observation cursor and keeps same-session graph provenance", async () => {
    const localSdk = mockSdk();
    const localKv = mockKV();
    registerGraphFunction(localSdk as never, localKv as never, mockProvider as never);
    registerRememberFunction(localSdk as never, localKv as never);
    const createdAt = "2026-02-01T10:00:00Z";
    await localKv.set("mem:sessions", "ses_partial", {
      id: "ses_partial",
      project: "/project-a",
      cwd: "/project-a",
      startedAt: createdAt,
      status: "completed",
      observationCount: 2,
      semanticGraphThroughObservationId: "obs_2",
      semanticGraphStatus: "complete",
    });
    await localKv.set("mem:obs:ses_partial", "obs_1", {
      id: "obs_1",
      sessionId: "ses_partial",
      timestamp: "2026-02-01T10:00:00Z",
      raw: {},
    });
    await localKv.set("mem:obs:ses_partial", "obs_2", {
      id: "obs_2",
      sessionId: "ses_partial",
      timestamp: "2026-02-01T10:01:00Z",
      raw: {},
    });
    await localKv.set("mem:graph:nodes", "gn_partial", {
      id: "gn_partial",
      type: "concept",
      name: "Partial",
      project: "/project-a",
      properties: {},
      sourceObservationIds: ["obs_1", "obs_2"],
      sourceSessionIds: ["ses_partial"],
      createdAt,
    } satisfies GraphNode);
    await localSdk.trigger("mem::graph-snapshot-rebuild", { force: true });

    const result = await localSdk.trigger("mem::forget", {
      sessionId: "ses_partial",
      observationIds: ["obs_2"],
    }) as Record<string, unknown>;
    expect(result).toMatchObject({
      success: true,
      deleted: 1,
      graphNodesDetached: 1,
      graphNodesDeleted: 0,
    });
    expect(await localKv.get("mem:graph:nodes", "gn_partial")).toMatchObject({
      sourceObservationIds: ["obs_1"],
      sourceSessionIds: ["ses_partial"],
    });
    expect(await localKv.get("mem:sessions", "ses_partial")).toMatchObject({
      observationCount: 1,
      semanticGraphThroughObservationId: "obs_1",
      semanticGraphStatus: "complete",
    });
    expect(await localKv.get("mem:obs:ses_partial", "obs_2")).toBeNull();

    const replay = await localSdk.trigger("mem::forget", {
      sessionId: "ses_partial",
      observationIds: ["obs_2"],
    }) as Record<string, unknown>;
    expect(replay).toMatchObject({ success: true, deleted: 0, alreadyAbsent: true });
  });

  it("blocks forget when an exclusive node is still protected by another source edge", async () => {
    const localSdk = mockSdk();
    const localKv = mockKV();
    registerGraphFunction(localSdk as never, localKv as never, mockProvider as never);
    registerRememberFunction(localSdk as never, localKv as never);
    const createdAt = "2026-02-01T10:00:00Z";
    await localKv.set("mem:sessions", "ses_a", {
      id: "ses_a",
      project: "/project-a",
      cwd: "/project-a",
      startedAt: createdAt,
      status: "completed",
      observationCount: 1,
    });
    await localKv.set("mem:obs:ses_a", "obs_a", {
      id: "obs_a",
      sessionId: "ses_a",
      timestamp: createdAt,
      raw: {},
    });
    await localKv.set("mem:graph:nodes", "gn_a", {
      id: "gn_a",
      type: "concept",
      name: "A",
      project: "/project-a",
      properties: {},
      sourceObservationIds: ["obs_a"],
      sourceSessionIds: ["ses_a"],
      createdAt,
    } satisfies GraphNode);
    await localKv.set("mem:graph:nodes", "gn_b", {
      id: "gn_b",
      type: "concept",
      name: "B",
      project: "/project-a",
      properties: {},
      sourceObservationIds: ["obs_b"],
      sourceSessionIds: ["ses_b"],
      createdAt,
    } satisfies GraphNode);
    await localKv.set("mem:graph:edges", "ge_b", {
      id: "ge_b",
      type: "related_to",
      sourceNodeId: "gn_a",
      targetNodeId: "gn_b",
      weight: 1,
      project: "/project-a",
      sourceObservationIds: ["obs_b"],
      sourceSessionIds: ["ses_b"],
      createdAt,
    } satisfies GraphEdge);
    await localSdk.trigger("mem::graph-snapshot-rebuild", { force: true });

    await expect(localSdk.trigger("mem::forget", { sessionId: "ses_a" }))
      .rejects.toThrow("would lose all provenance while a referenced edge remains");
    expect(await localKv.get("mem:sessions", "ses_a")).not.toBeNull();
    expect(await localKv.get("mem:obs:ses_a", "obs_a")).not.toBeNull();
    expect(await localKv.get("mem:graph:nodes", "gn_a")).not.toBeNull();
    expect(await localKv.get("mem:graph:edges", "ge_b")).not.toBeNull();
  });

  it("fails closed before source deletion when the provenance index is legacy", async () => {
    const localSdk = mockSdk();
    const localKv = mockKV();
    registerGraphFunction(localSdk as never, localKv as never, mockProvider as never);
    registerRememberFunction(localSdk as never, localKv as never);
    const createdAt = "2026-02-01T10:00:00Z";
    await localKv.set("mem:sessions", "ses_a", {
      id: "ses_a",
      project: "/project-a",
      cwd: "/project-a",
      startedAt: createdAt,
      status: "completed",
      observationCount: 1,
    });
    await localKv.set("mem:obs:ses_a", "obs_a", {
      id: "obs_a",
      sessionId: "ses_a",
      timestamp: createdAt,
      raw: {},
    });
    await localKv.set("mem:graph:nodes", "gn_a", {
      id: "gn_a",
      type: "concept",
      name: "A",
      project: "/project-a",
      properties: {},
      sourceObservationIds: ["obs_a"],
      sourceSessionIds: ["ses_a"],
      createdAt,
    } satisfies GraphNode);
    await localSdk.trigger("mem::graph-snapshot-rebuild", { force: true });
    const manifest = await localKv.get<Record<string, unknown>>(
      "mem:graph:query-manifest",
      "current",
    );
    const { provenanceVersion: _ignored, ...legacyManifest } = manifest ?? {};
    await localKv.set("mem:graph:query-manifest", "current", legacyManifest);

    await expect(localSdk.trigger("mem::forget", { sessionId: "ses_a" }))
      .rejects.toThrow("exact graph provenance index is unavailable");
    expect(await localKv.get("mem:sessions", "ses_a")).not.toBeNull();
    expect(await localKv.get("mem:obs:ses_a", "obs_a")).not.toBeNull();
    expect(await localKv.get("mem:graph:nodes", "gn_a")).not.toBeNull();
  });

  it("sends only sanitized official narrative to the graph provider", async () => {
    const ambientObs: CompressedObservation = {
      ...testObs,
      narrative: '<panel source="ambient-ui-state">transient UI secret</panel>Kept user decision',
    };
    await kv.set("mem:sessions", "ses_1", {
      id: "ses_1",
      project: "/project-a",
      cwd: "/project-a",
      startedAt: "2026-02-01T10:00:00Z",
      status: "completed",
      observationCount: 1,
    });
    await kv.set("mem:obs:ses_1", "obs_1", ambientObs);
    mockProvider.compress.mockResolvedValueOnce(
      "<entities></entities><relationships></relationships>",
    );

    const result = await sdk.trigger("mem::graph-extract", {
      project: "/project-a",
      sessionId: "ses_1",
      observations: [ambientObs],
    }) as { success: boolean; semanticCompleted: boolean };

    expect(result).toMatchObject({ success: true, semanticCompleted: true });
    const prompt = String(mockProvider.compress.mock.calls[0]?.[1]);
    expect(prompt).toContain("Kept user decision");
    expect(prompt).not.toContain("transient UI secret");
    expect(await kv.get<Record<string, unknown>>("mem:sessions", "ses_1"))
      .toMatchObject({ semanticGraphThroughObservationId: "obs_1" });
  });

  it.each([
    ["missing roots", "sensitive_model_text", 1],
    ["foreign citation", '<entities><entity key="n" type="concept" name="n" source_observation_ids="sensitive_model_text"/></entities><relationships></relationships>', 1],
    ["duplicate attributes", '<entities><entity type="concept" type="error" name="sensitive_model_text"/></entities><relationships></relationships>', 1],
    ["entity limit", '<entities>' + Array.from({ length: 25 }, (_, i) => '<entity key="n' + i + '" type="concept" name="n' + i + '" source_observation_ids="obs_1"/>').join('') + '</entities><relationships></relationships>', 1],
    ["transport", null, 2],
    ["transport mimics parser", null, 2],
    ["transport mimics diagnostic", null, 2],
    ["transport undefined", null, 2],
    ["transport null", null, 2],
    ["invalid batch before transport error", "sensitive_model_text", 1],
    ["aggregate transport", null, 2],
    ["foreground defer", null, 2],
    ["cancelled", null, 2],
    ["valid", null, 2],
    ["invalid batch before valid response", "sensitive_model_text", 1],
  ] as const)("keeps graph-only parse provenance private and retries the actual backlog: %s", async (kind, malformed, expectedNextSize) => {
    vi.stubEnv("GRAPH_EXTRACTION_BATCH_SIZE", "2");
    const localSdk = mockSdk(), localKv = mockKV();
    const valid = "<entities></entities><relationships></relationships>";
    const transport = { compress: vi.fn().mockResolvedValue(valid) };
    const provider = { name: "local-qwen", compress: vi.fn(), summarize: vi.fn(),
      getRuntimeInfo: () => ({ fingerprint: "synthetic-local-qwen", maxInputTokens: 72089 }) };
    const input = Array.from({ length: 4 }, (_, index) => ({ ...testObs, id: "obs_" + (index + 1),
      timestamp: "2026-02-01T10:00:0" + index + "Z", facts: [] }));
    const batches: string[][] = [];
    const trigger = localSdk.trigger;
    localSdk.trigger = async (request, data) => {
      const id = typeof request === "string" ? request : request.function_id;
      const payload = (typeof request === "string" ? data : request.payload) as { observations?: CompressedObservation[] };
      if (id === "mem::graph-extract") batches.push(payload.observations!.map(row => row.id));
      return trigger(request, data);
    };
    try {
      await localKv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/project-a", cwd: "/project-a",
        startedAt: testObs.timestamp, status: "completed", observationCount: input.length, semanticGraphCompletionVersion: 1 });
      for (const row of input) await localKv.set("mem:obs:ses_1", row.id, row);
      const writes = vi.spyOn(localKv, "set");
      if (malformed) transport.compress.mockResolvedValueOnce(malformed);
      if (kind === "invalid batch before transport error") transport.compress.mockRejectedValueOnce(new Error("entity sensitive_model_text contains malformed XML"));
      else if (kind === "aggregate transport") transport.compress.mockRejectedValueOnce(new AggregateError([
        new LocalQwenDeferred("cancelled"), new Error("sensitive_model_text")], "sensitive_model_text"));
      else if (kind === "foreground defer" || kind === "cancelled") transport.compress.mockRejectedValueOnce(
        new LocalQwenDeferred(kind === "cancelled" ? "cancelled" : "foreground_deferred"));
      else if (kind === "transport undefined" || kind === "transport null") transport.compress.mockRejectedValueOnce(kind === "transport undefined" ? undefined : null);
      else if (kind.startsWith("transport")) transport.compress.mockRejectedValueOnce(new Error(
        kind === "transport mimics parser" ? "entity sensitive_model_text contains malformed XML"
          : kind === "transport mimics diagnostic" ? "local_qwen_graph_xml_invalid" : "sensitive_model_text"));
      registerGraphFunction(localSdk as never, localKv as never, provider as never,
        bindExplicitLocalQwenGraph({ provider: "local-qwen", capabilities: ["graph"] }, transport));
      registerSemanticGraphBacklogFunction(localSdk as never, localKv as never, provider as never);
      const first = await localSdk.trigger("mem::graph-backlog-step", {});
      expect(batches).toEqual([["obs_1", "obs_2"]]);
      if (kind === "valid") {
        expect(first.result).toMatchObject({ processingCompleted: true, semanticCompleted: true, semanticStatus: "completed" });
        expect(await localKv.get("mem:sessions", "ses_1")).toMatchObject({ semanticGraphLastError: "", semanticGraphThroughObservationId: "obs_2" });
      } else {
        const status = kind === "foreground defer" ? "foreground_deferred" : kind === "cancelled" ? "cancelled" : "unknown";
        const error = malformed ? "local_qwen_graph_xml_invalid" : status;
        expect(first.result).toMatchObject({ success: false, processingCompleted: false, semanticCompleted: false,
          semanticStatus: status, semanticError: error });
        const current = await localKv.get<Record<string, unknown>>("mem:sessions", "ses_1");
        expect(current).toMatchObject({ semanticGraphStatus: "deferred", semanticGraphLastError: error });
        expect(current?.semanticGraphThroughObservationId).toBeUndefined();
        expect(await localKv.list("mem:graph:results:ses_1")).toEqual([]);
      }
      const audit = (await localKv.list<{ functionId: string; details: Record<string, unknown> }>(`mem:audit:${new Date().toISOString().slice(0, 7)}`))
        .find(row => row.functionId === "mem::graph-extract" && typeof row.details.semanticRepairAttempted === "boolean")!;
      if (kind === "valid") {
        expect(audit.details.extractionRunId).toEqual(expect.stringMatching(/^[a-f0-9-]{36}$/));
        const stored = await localKv.list<{ extractionRunId: string }>("mem:graph:results:ses_1");
        expect(stored.map(row => row.extractionRunId)).toEqual([audit.details.extractionRunId, audit.details.extractionRunId]);
      }
      const parserReason = ({ "missing roots": "missing_roots", "invalid batch before transport error": "missing_roots",
        "invalid batch before valid response": "missing_roots", "foreign citation": "foreign_citation",
        "duplicate attributes": "duplicate_attribute", "entity limit": "entity_limit" } as Record<string, string>)[kind];
      if (parserReason) {
        expect(audit.details.semanticParserDiagnostic).toMatchObject({ parserReason, sourceObservationCount: 2,
          repairDisposition: "not_supported" });
        expect(audit.details.semanticParserDiagnostic).not.toHaveProperty("repairParserReason");
      } else expect(audit.details).not.toHaveProperty("semanticParserDiagnostic");
      expect(JSON.stringify([first, await localKv.get("mem:sessions", "ses_1"), writes.mock.calls,
        vi.mocked(logger.error).mock.calls, vi.mocked(logger.warn).mock.calls])).not.toContain("sensitive_model_text");
      expect(provider.compress).not.toHaveBeenCalled();
      expect(transport.compress).toHaveBeenCalledTimes(1);
      transport.compress.mockReset().mockResolvedValue(valid);
      const second = await localSdk.trigger("mem::graph-backlog-step", {});
      expect(batches[1]).toEqual(kind === "valid" ? ["obs_3", "obs_4"] : input.slice(0, expectedNextSize).map(row => row.id));
      expect(second.result).toMatchObject({ processingCompleted: true, semanticCompleted: true });
      expect(await localKv.get("mem:sessions", "ses_1")).toMatchObject({ semanticGraphLastError: "" });
      if (malformed) {
        await localSdk.trigger("mem::graph-backlog-step", {});
        expect(batches[2]).toEqual(["obs_2", "obs_3"]);
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it("records repair input exhaustion without another model request or source text", async () => {
    const localSdk = mockSdk(), localKv = mockKV();
    const provider = { name: "local-qwen", compress: vi.fn(), summarize: vi.fn() };
    const transport = { compress: vi.fn().mockResolvedValue("PRIVATE_MODEL_TEXT".repeat(1000)) };
    await localKv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/project-a", status: "completed", observationCount: 1 });
    await localKv.set("mem:obs:ses_1", testObs.id, testObs);
    const writes = vi.spyOn(localKv, "set");
    registerGraphFunction(localSdk as never, localKv as never, provider as never,
      bindExplicitLocalQwenGraph({ provider: "local-qwen", capabilities: ["graph"] }, transport));
    const result = await localSdk.trigger("mem::graph-extract", {
      project: "/project-a", sessionId: "ses_1", observations: [testObs], inputTokenBudget: 3000,
    });
    expect(result).toMatchObject({ semanticError: "local_qwen_graph_xml_invalid", semanticCompleted: false, semanticRepairAttempted: false });
    expect(transport.compress).toHaveBeenCalledTimes(1);
    const audit = (await localKv.list<{ functionId: string; details: Record<string, any> }>(`mem:audit:${new Date().toISOString().slice(0, 7)}`))
      .find(row => row.functionId === "mem::graph-extract" && typeof row.details.semanticRepairAttempted === "boolean")!;
    expect(audit.details.semanticParserDiagnostic).toMatchObject({ parserReason: "missing_roots",
      repairDisposition: "input_budget_exceeded", sourceObservationCount: 1, inputTokenBudget: 3000 });
    expect(audit.details.semanticParserDiagnostic.repairInputTokens).toBeGreaterThan(3000);
    expect(JSON.stringify([result, audit, writes.mock.calls])).not.toContain("PRIVATE_MODEL_TEXT");
    expect((await localKv.get<Record<string, unknown>>("mem:sessions", "ses_1"))?.semanticGraphStatus).toBe("deferred");
  });

  it("does not label even a parser-branded transport rejection as a repaired parse rejection", async () => {
    const localSdk = mockSdk(), localKv = mockKV();
    let transportError: unknown;
    try { parseGraphXml("PRIVATE_TRANSPORT_TEXT", [testObs.id]); } catch (error) { transportError = error; }
    const provider = { name: "local-qwen", compress: vi.fn(), summarize: vi.fn() };
    const transport = { compress: vi.fn().mockResolvedValueOnce("PRIVATE_INITIAL_XML").mockRejectedValueOnce(transportError) };
    await localKv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/project-a", status: "completed", observationCount: 1 });
    await localKv.set("mem:obs:ses_1", testObs.id, testObs);
    registerGraphFunction(localSdk as never, localKv as never, provider as never,
      bindExplicitLocalQwenGraph({ provider: "local-qwen", capabilities: ["graph"] }, transport));
    const result = await localSdk.trigger("mem::graph-extract", { project: "/project-a", sessionId: "ses_1", observations: [testObs] });
    expect(result).toMatchObject({ semanticError: "unknown", semanticCompleted: false, semanticRepairAttempted: true });
    const audit = (await localKv.list<{ functionId: string; details: Record<string, any> }>(`mem:audit:${new Date().toISOString().slice(0, 7)}`))
      .find(row => row.functionId === "mem::graph-extract" && typeof row.details.semanticRepairAttempted === "boolean")!;
    expect(audit.details.semanticParserDiagnostic).toEqual({ parserReason: "missing_roots", repairDisposition: "repair_failed_non_parser", sourceObservationCount: 1 });
    expect(transport.compress).toHaveBeenCalledTimes(2);
    expect(JSON.stringify([result, audit])).not.toMatch(/PRIVATE_INITIAL_XML|PRIVATE_TRANSPORT_TEXT/);
  });

  it("classifies actual parser failures without trusting messages or external properties", () => {
    const maliciousId = "unknown\nentity contains malformed XML";
    try {
      parseGraphXml(`<entities><entity key="n" type="concept" name="Synthetic" source_observation_ids="${maliciousId}"/></entities><relationships></relationships>`, ["obs_1", "obs_2"]);
      expect.fail("Expected a foreign citation rejection");
    } catch (error) {
      expect(graphXmlFailureReason(error)).toBe("foreign_citation");
    }
    expect(graphXmlFailureReason(Object.assign(new Error("graph response is missing the required XML roots"),
      { parserReason: "missing_roots" }))).toBeUndefined();
    expect(graphXmlFailureReason({ message: "malformed XML", parserReason: "malformed_xml" })).toBeUndefined();
    expect(graphXmlFailureReason(new Proxy({}, {
      get: () => { throw Error("PRIVATE_PROXY_DETAIL"); },
      getPrototypeOf: () => { throw Error("PRIVATE_PROXY_DETAIL"); },
    }))).toBeUndefined();
  });

  it("repairs one malformed local-Qwen XML response and advances only after valid provenance", async () => {
    const localSdk = mockSdk();
    const localKv = mockKV();
    const provider = {
      name: "local-qwen",
      compress: vi.fn()
        .mockResolvedValueOnce("I found a decision but omitted the XML envelope")
        .mockResolvedValueOnce(`<entities>
<entity key="decision" type="decision" name="Repaired decision" source_observation_ids="obs_1"/>
</entities>
<relationships></relationships>`),
      summarize: vi.fn(),
      getRuntimeInfo: () => null,
    };
    await localKv.set("mem:sessions", "ses_1", {
      id: "ses_1",
      project: "/project-a",
      cwd: "/project-a",
      startedAt: "2026-02-01T10:00:00Z",
      status: "completed",
      observationCount: 1,
    });
    await localKv.set("mem:obs:ses_1", "obs_1", testObs);
    registerGraphFunction(localSdk as never, localKv as never, provider as never);

    const result = await localSdk.trigger("mem::graph-extract", {
      project: "/project-a",
      sessionId: "ses_1",
      observations: [testObs],
    }) as { semanticCompleted: boolean; semanticRepairAttempted: boolean };

    expect(result).toMatchObject({
      semanticCompleted: true,
      semanticRepairAttempted: true,
    });
    expect(provider.compress).toHaveBeenCalledTimes(2);
    expect(String(provider.compress.mock.calls[1]?.[1]))
      .toContain("at most 12 entities and 16 relationships");
    expect(await localKv.get<Record<string, unknown>>("mem:sessions", "ses_1"))
      .toMatchObject({
        semanticGraphThroughObservationId: "obs_1",
        semanticGraphStatus: "complete",
      });
  });

  it("repairs relationships whose endpoints are absent from the repaired entity set", async () => {
    const localSdk = mockSdk();
    const localKv = mockKV();
    const provider = {
      name: "local-qwen",
      compress: vi.fn()
        .mockResolvedValueOnce(`<entities>
<entity key="decision" type="decision" name="Grounded decision" source_observation_ids="obs_1"/>
</entities>
<relationships>
<relationship type="depends_on" source="decision" target="missing" source_observation_ids="obs_1"/>
</relationships>`)
        .mockResolvedValueOnce(`<entities>
<entity key="decision" type="decision" name="Grounded decision" source_observation_ids="obs_1"/>
</entities>
<relationships>
<relationship type="depends_on" source="decision" target="missing" source_observation_ids="obs_1"/>
</relationships>`),
      summarize: vi.fn(),
      getRuntimeInfo: () => null,
    };
    await localKv.set("mem:sessions", "ses_1", {
      id: "ses_1",
      project: "/project-a",
      cwd: "/project-a",
      startedAt: "2026-02-01T10:00:00Z",
      status: "completed",
      observationCount: 1,
    });
    await localKv.set("mem:obs:ses_1", "obs_1", testObs);
    registerGraphFunction(localSdk as never, localKv as never, provider as never);

    const result = await localSdk.trigger("mem::graph-extract", {
      project: "/project-a",
      sessionId: "ses_1",
      observations: [testObs],
    }) as { semanticCompleted: boolean; semanticRepairAttempted: boolean };

    expect(result).toMatchObject({
      semanticCompleted: true,
      semanticRepairAttempted: true,
    });
    expect(provider.compress).toHaveBeenCalledTimes(2);
    expect(String(provider.compress.mock.calls[1]?.[1]))
      .toContain("Every relationship source and target must exactly match an entity key");
    expect(await localKv.list<GraphEdge>("mem:graph:edges")).toEqual([]);
    expect(await localKv.get<Record<string, unknown>>("mem:sessions", "ses_1"))
      .toMatchObject({
        semanticGraphThroughObservationId: "obs_1",
        semanticGraphStatus: "complete",
      });
  });

  it("keeps repaired entity provenance fail-closed while omitting orphan relationships", async () => {
    const localSdk = mockSdk();
    const localKv = mockKV();
    const provider = {
      name: "local-qwen",
      compress: vi.fn()
        .mockResolvedValueOnce("invalid graph envelope")
        .mockResolvedValueOnce(`<entities>
<entity key="decision" type="decision" name="Ungrounded decision" source_observation_ids="obs_outside"/>
</entities>
<relationships>
<relationship type="depends_on" source="decision" target="missing" source_observation_ids="obs_outside"/>
</relationships>`),
      summarize: vi.fn(),
      getRuntimeInfo: () => null,
    };
    await localKv.set("mem:sessions", "ses_1", {
      id: "ses_1",
      project: "/project-a",
      cwd: "/project-a",
      startedAt: "2026-02-01T10:00:00Z",
      status: "completed",
      observationCount: 1,
    });
    await localKv.set("mem:obs:ses_1", "obs_1", testObs);
    registerGraphFunction(localSdk as never, localKv as never, provider as never);

    const result = await localSdk.trigger("mem::graph-extract", {
      project: "/project-a",
      sessionId: "ses_1",
      observations: [testObs],
    }) as { semanticCompleted: boolean; semanticError: string };

    expect(result.semanticCompleted).toBe(false);
    expect(result.semanticError).toBe("local_qwen_graph_xml_invalid");
    expect(await localKv.list<GraphNode>("mem:graph:nodes")).toEqual([]);
    expect((await localKv.get<Record<string, unknown>>("mem:sessions", "ses_1"))
      ?.semanticGraphThroughObservationId).toBeUndefined();
  });

  it.each([
    [
      "prose outside the two roots",
      `answer follows\n<entities><entity key="n1" type="concept" name="Graph" source_observation_ids="obs_1"/></entities><relationships></relationships>`,
    ],
    [
      "an unparsed malformed property",
      `<entities><entity key="n1" type="concept" name="Graph" source_observation_ids="obs_1"><property key="valid">kept</property><property key="broken">unterminated</entity></entities><relationships></relationships>`,
    ],
    [
      "duplicate attributes",
      `<entities><entity key="n1" type="concept" type="error" name="Graph" source_observation_ids="obs_1"/></entities><relationships></relationships>`,
    ],
    [
      "an unparsed attribute fragment",
      `<entities><entity key="n1" type="concept" ignored-fragment name="Graph" source_observation_ids="obs_1"/></entities><relationships></relationships>`,
    ],
    [
      "an unknown XML entity",
      `<entities><entity key="n1" type="concept" name="Graph &unknown; value" source_observation_ids="obs_1"/></entities><relationships></relationships>`,
    ],
  ])("fails closed when repaired graph XML contains %s", async (_label, malformedXml) => {
    const localSdk = mockSdk();
    const localKv = mockKV();
    const provider = {
      name: "local-qwen",
      compress: vi.fn().mockResolvedValue(malformedXml),
      summarize: vi.fn(),
      getRuntimeInfo: () => null,
    };
    await localKv.set("mem:sessions", "ses_1", {
      id: "ses_1",
      project: "/project-a",
      cwd: "/project-a",
      startedAt: "2026-02-01T10:00:00Z",
      status: "completed",
      observationCount: 1,
    });
    await localKv.set("mem:obs:ses_1", "obs_1", testObs);
    registerGraphFunction(localSdk as never, localKv as never, provider as never);

    const result = await localSdk.trigger("mem::graph-extract", {
      project: "/project-a",
      sessionId: "ses_1",
      observations: [testObs],
    }) as { semanticCompleted: boolean; semanticError: string };

    expect(result.semanticCompleted).toBe(false);
    expect(result.semanticError).toBe("local_qwen_graph_xml_invalid");
    expect(provider.compress).toHaveBeenCalledTimes(2);
    expect(await localKv.list<GraphNode>("mem:graph:nodes")).toEqual([]);
    expect((await localKv.get<Record<string, unknown>>("mem:sessions", "ses_1"))
      ?.semanticGraphThroughObservationId).toBeUndefined();
  });

  it("keeps the repaired total relationship bound when every endpoint is orphaned", async () => {
    const localSdk = mockSdk();
    const localKv = mockKV();
    const orphanRelationships = Array.from({ length: 33 }, (_, index) =>
      `<relationship type="related_to" source="missing_${index}" target="also_missing_${index}" source_observation_ids="obs_1"/>`,
    ).join("\n");
    const provider = {
      name: "local-qwen",
      compress: vi.fn()
        .mockResolvedValueOnce("invalid graph envelope")
        .mockResolvedValueOnce(`<entities></entities><relationships>${orphanRelationships}</relationships>`),
      summarize: vi.fn(),
      getRuntimeInfo: () => null,
    };
    await localKv.set("mem:sessions", "ses_1", {
      id: "ses_1",
      project: "/project-a",
      cwd: "/project-a",
      startedAt: "2026-02-01T10:00:00Z",
      status: "completed",
      observationCount: 1,
    });
    await localKv.set("mem:obs:ses_1", "obs_1", testObs);
    registerGraphFunction(localSdk as never, localKv as never, provider as never);

    const result = await localSdk.trigger("mem::graph-extract", {
      project: "/project-a",
      sessionId: "ses_1",
      observations: [testObs],
    }) as { semanticCompleted: boolean; semanticError: string };

    expect(result.semanticCompleted).toBe(false);
    expect(result.semanticError).toBe("local_qwen_graph_xml_invalid");
    expect(await localKv.list<GraphEdge>("mem:graph:edges")).toEqual([]);
    expect((await localKv.get<Record<string, unknown>>("mem:sessions", "ses_1"))
      ?.semanticGraphThroughObservationId).toBeUndefined();
  });

  it("repairs raw XML metacharacters and decodes escaped graph values", async () => {
    const localSdk = mockSdk();
    const localKv = mockKV();
    const provider = {
      name: "local-qwen",
      compress: vi.fn()
        .mockResolvedValueOnce(`<entities>
<entity key="location" type="location" name="%TEMP%\\Pilot-<timestamp>" source_observation_ids="obs_1"/>
</entities>
<relationships></relationships>`)
        .mockResolvedValueOnce(`<entities>
<entity key="location" type="location" name="%TEMP%\\Pilot-&lt;timestamp&gt; &amp; evidence" source_observation_ids="obs_1">
<property key="comparison">A &lt; B &amp; C</property>
</entity>
</entities>
<relationships></relationships>`),
      summarize: vi.fn(),
      getRuntimeInfo: () => null,
    };
    await localKv.set("mem:sessions", "ses_1", {
      id: "ses_1",
      project: "/project-a",
      cwd: "/project-a",
      startedAt: "2026-02-01T10:00:00Z",
      status: "completed",
      observationCount: 1,
    });
    await localKv.set("mem:obs:ses_1", "obs_1", testObs);
    registerGraphFunction(localSdk as never, localKv as never, provider as never);

    const result = await localSdk.trigger("mem::graph-extract", {
      project: "/project-a",
      sessionId: "ses_1",
      observations: [testObs],
    }) as { semanticCompleted: boolean; semanticRepairAttempted: boolean };

    expect(result).toMatchObject({
      semanticCompleted: true,
      semanticRepairAttempted: true,
    });
    expect(String(provider.compress.mock.calls[1]?.[1]))
      .toContain("XML-escape attribute and property values");
    expect(await localKv.list<GraphNode>("mem:graph:nodes"))
      .toContainEqual(expect.objectContaining({
        name: "%TEMP%\\Pilot-<timestamp> & evidence",
        properties: expect.objectContaining({ comparison: "A < B & C" }),
      }));
  });

  it("fails closed and repairs when the provider exceeds the bounded graph size", async () => {
    const localSdk = mockSdk();
    const localKv = mockKV();
    const oversizedEntities = Array.from({ length: 25 }, (_, index) =>
      `<entity key="n${index}" type="concept" name="Concept ${index}" source_observation_ids="obs_1"/>`,
    ).join("\n");
    const provider = {
      name: "local-qwen",
      compress: vi.fn()
        .mockResolvedValueOnce(`<entities>${oversizedEntities}</entities><relationships></relationships>`)
        .mockResolvedValueOnce("<entities></entities><relationships></relationships>"),
      summarize: vi.fn(),
      getRuntimeInfo: () => null,
    };
    await localKv.set("mem:sessions", "ses_1", {
      id: "ses_1",
      project: "/project-a",
      cwd: "/project-a",
      startedAt: "2026-02-01T10:00:00Z",
      status: "completed",
      observationCount: 1,
    });
    await localKv.set("mem:obs:ses_1", "obs_1", testObs);
    registerGraphFunction(localSdk as never, localKv as never, provider as never);

    const result = await localSdk.trigger("mem::graph-extract", {
      project: "/project-a",
      sessionId: "ses_1",
      observations: [testObs],
    }) as { semanticCompleted: boolean; semanticRepairAttempted: boolean };

    expect(result).toMatchObject({
      semanticCompleted: true,
      semanticRepairAttempted: true,
    });
    expect(provider.compress).toHaveBeenCalledTimes(2);
    expect(await localKv.list<GraphNode>("mem:graph:nodes")).toEqual([]);
  });

  it.each(["valid", "alias", "alias_and_exact", "unknown_alias", "invalid_again", "multiple_sources"])("regenerates only an exact single-source citation failure once: %s", async (outcome) => {
    const localSdk = mockSdk();
    const localKv = mockKV();
    const sourceId = "obs_codex_" + "1234567890abcdef".repeat(4);
    const invalidId = sourceId.slice(0, 23) + sourceId.slice(29);
    const succeeds = ["valid", "alias", "alias_and_exact"].includes(outcome);
    const regeneratedId = outcome === "alias" ? "source_1" : outcome === "alias_and_exact" ? `source_1,${sourceId}`
      : outcome === "valid" ? sourceId : outcome === "unknown_alias" ? "source_2" : "obs_foreign";
    const observation = { ...testObs, id: sourceId, narrative: "Keep the current local root until the user approves relocation.", concepts: [], files: [] };
    const second = { ...observation, id: "obs_second", timestamp: "2026-02-01T11:00:00Z" };
    const xml = (id: string) => `<entities><entity key="n1" type="decision" name="Keep current root" source_observation_ids="${id}"/></entities><relationships></relationships>`;
    const provider = {
      name: "local-qwen",
      compress: vi.fn().mockResolvedValueOnce(xml(invalidId)).mockResolvedValueOnce(xml(regeneratedId)),
      summarize: vi.fn(),
      getRuntimeInfo: () => null,
    };
    await localKv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/project-a", cwd: "/project-a", startedAt: "2026-02-01T10:00:00Z", status: "completed", observationCount: outcome === "multiple_sources" ? 2 : 1 });
    await localKv.set("mem:obs:ses_1", sourceId, observation);
    if (outcome === "multiple_sources") await localKv.set("mem:obs:ses_1", second.id, second);
    await localKv.set("mem:sessions", "foreign_session", { id: "foreign_session", project: "/other" });
    await localKv.set("mem:obs:foreign_session", "obs_foreign", { ...observation, id: "obs_foreign", sessionId: "foreign_session" });
    registerGraphFunction(localSdk as never, localKv as never, provider as never);
    const result = await localSdk.trigger("mem::graph-extract", { project: "/project-a", sessionId: "ses_1", observations: outcome === "multiple_sources" ? [observation, second] : [observation] });
    expect(result.semanticCompleted).toBe(succeeds);
    expect(provider.compress).toHaveBeenCalledTimes(outcome === "multiple_sources" ? 1 : 2);
    if (outcome !== "multiple_sources") {
      const regeneration = provider.compress.mock.calls[1]![1];
      expect(regeneration).toContain(observation.narrative);
      expect(regeneration).toContain(`Observation ID: ${sourceId}`);
      expect(regeneration).toContain("Regenerate a fresh result");
      expect(regeneration).toContain('source_observation_ids="source_1"');
      expect(regeneration).not.toContain(`source_observation_ids="${invalidId}"`);
      const audit = await localKv.list<{ details: Record<string, unknown> }>(`mem:audit:${new Date().toISOString().slice(0, 7)}`);
      expect(audit.map(entry => entry.details.semanticParserDiagnostic)).toContainEqual(expect.objectContaining({
        parserReason: "foreign_citation", sourceObservationCount: 1,
        repairDisposition: succeeds ? "repair_completed" : "repair_rejected",
        ...(succeeds ? {} : { repairParserReason: "foreign_citation" }),
      }));
    }
    const session = await localKv.get<Record<string, unknown>>("mem:sessions", "ses_1");
    const providerNodes = (await localKv.list<GraphNode>("mem:graph:nodes")).filter(node => node.properties?.curation_lane === "provider_graph");
    if (succeeds) {
      expect(session).toMatchObject({ semanticGraphStatus: "complete", semanticGraphThroughObservationId: sourceId });
      expect(providerNodes).toHaveLength(1);
      expect(providerNodes[0]!.sourceObservationIds).toEqual([sourceId]);
    } else {
      expect(session).toMatchObject({ semanticGraphStatus: "deferred" });
      expect(session?.semanticGraphThroughObservationId).toBeUndefined();
      expect(providerNodes).toEqual([]);
    }
  });

  it.each(["source_1", "source_2"])("binds a regenerated relationship to the sole source or rejects it: %s", async citation => {
    const localSdk = mockSdk(), localKv = mockKV();
    const observation = { ...testObs, id: "obs_codex_" + "abcdef1234567890".repeat(4), narrative: "Synthetic runner uses synthetic parser.", concepts: [], files: [] };
    const initial = '<entities><entity key="n1" type="function" name="runner" source_observation_ids="truncated_id"/></entities><relationships></relationships>';
    const regenerated = `<entities><entity key="n1" type="function" name="runner" source_observation_ids="source_1"/><entity key="n2" type="function" name="parser" source_observation_ids="source_1"/></entities><relationships><relationship type="uses" source="n1" target="n2" source_observation_ids="${citation}"/></relationships>`;
    const provider = { name: "local-qwen", compress: vi.fn().mockResolvedValueOnce(initial).mockResolvedValueOnce(regenerated), summarize: vi.fn() };
    await localKv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/project-a", status: "completed", observationCount: 1 });
    await localKv.set("mem:obs:ses_1", observation.id, observation);
    registerGraphFunction(localSdk as never, localKv as never, provider as never);
    const result = await localSdk.trigger("mem::graph-extract", { project: "/project-a", sessionId: "ses_1", observations: [observation] });
    expect(result.semanticCompleted).toBe(citation === "source_1");
    expect(provider.compress).toHaveBeenCalledTimes(2);
    const nodes = await localKv.list<GraphNode>("mem:graph:nodes"), edges = await localKv.list<GraphEdge>("mem:graph:edges");
    if (citation === "source_1") {
      expect(nodes).toHaveLength(2); expect(edges).toHaveLength(1);
      for (const record of [...nodes, ...edges]) expect(record.sourceObservationIds).toEqual([observation.id]);
    } else {
      expect(nodes).toEqual([]); expect(edges).toEqual([]);
      expect((await localKv.get<Record<string, unknown>>("mem:sessions", "ses_1"))?.semanticGraphThroughObservationId).toBeUndefined();
    }
    expect(await localKv.get("mem:obs:ses_1", observation.id)).toEqual(observation);
  });

  it("does not enable temporary citations for ordinary or multiple-source parsing", () => {
    const xml = '<entities><entity key="n1" type="concept" name="Synthetic" source_observation_ids="source_1"/></entities><relationships></relationships>';
    expect(() => parseGraphXml(xml, ["obs_original"])).toThrow("outside the input batch");
    expect(() => parseGraphXml(xml, ["obs_a", "obs_b"], false, "source_1")).toThrow("exactly one original observation");
  });

  it("discards parsed provider nodes when a regenerated relationship still cites a foreign observation", async () => {
    const localSdk = mockSdk();
    const localKv = mockKV();
    const observation = { ...testObs, narrative: "The runner uses the parser.", concepts: [], files: [] };
    const xml = `<entities>
<entity key="n1" type="function" name="runner" source_observation_ids="obs_1"/>
<entity key="n2" type="function" name="parser" source_observation_ids="obs_1"/>
</entities><relationships><relationship type="uses" source="n1" target="n2" source_observation_ids="obs_foreign"/></relationships>`;
    const provider = { name: "local-qwen", compress: vi.fn().mockResolvedValue(xml), summarize: vi.fn() };
    await localKv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/project-a", cwd: "/project-a", status: "completed", observationCount: 1 });
    await localKv.set("mem:obs:ses_1", observation.id, observation);
    registerGraphFunction(localSdk as never, localKv as never, provider as never);
    const result = await localSdk.trigger("mem::graph-extract", { project: "/project-a", sessionId: "ses_1", observations: [observation] });
    expect(result).toMatchObject({ semanticCompleted: false, semanticRepairAttempted: true });
    expect(provider.compress).toHaveBeenCalledTimes(2);
    expect(provider.compress.mock.calls[1]![1]).toContain(observation.narrative);
    const session = await localKv.get<Record<string, unknown>>("mem:sessions", "ses_1");
    expect(session?.semanticGraphThroughObservationId).toBeUndefined();
    expect(session?.semanticGraphStatus).toBe("deferred");
    expect((await localKv.list<GraphNode>("mem:graph:nodes")).filter(n => n.properties?.curation_lane === "provider_graph")).toEqual([]);
    expect((await localKv.list<GraphEdge>("mem:graph:edges")).filter(e => e.properties?.curation_lane === "provider_graph")).toEqual([]);
  });


  it.each(["initial", "delta", "noop", "page_event", "ui_only"])("consumes internal approval input without deriving graph content or deleting the source: %s", async (mode) => {
    const localSdk = mockSdk(), localKv = mockKV();
    const prefix = mode === "initial"
      ? "The following is the Codex agent history whose request action you are assessing."
      : "The following is the Codex agent history added since your last approval assessment.";
    const narrative = mode === "page_event" ? '<external_codex_apps_open_page>{"page_id":null}</external_codex_apps_open_page>' : mode === "ui_only" ? '<agentmemory-ambient-ui-state>state</agentmemory-ambient-ui-state>' : prefix + " Synthetic internal review.";
    const observation = { ...testObs, narrative, concepts: ["must not derive"], files: ["internal-only.ts"] };
    const provider = { name: mode === "noop" ? "noop" : "local-qwen", compress: vi.fn(), summarize: vi.fn() };
    const session = { id: "ses_1", project: "/project-a", status: "completed", observationCount: 1, semanticGraphLastError: "entity contains an invalid key, type, or name" };
    await localKv.set("mem:sessions", "ses_1", session);
    await localKv.set("mem:obs:ses_1", observation.id, observation);
    registerGraphFunction(localSdk as never, localKv as never, provider as never);
    const result = await localSdk.trigger("mem::graph-extract", { project: "/project-a", sessionId: "ses_1", observations: [observation] });
    expect(result).toMatchObject({ success: true, processingCompleted: true, semanticCompleted: false, semanticRepairAttempted: false, excludedObservationIds: [observation.id], nodesAdded: 0, edgesAdded: 0 });
    expect(provider.compress).not.toHaveBeenCalled();
    expect(await localKv.get("mem:obs:ses_1", observation.id)).toEqual(observation);
    expect(await localKv.get("mem:sessions", "ses_1")).toMatchObject({ semanticGraphStatus: "complete", semanticGraphThroughObservationId: observation.id, semanticGraphLastError: "", observationCount: 1 });
    expect(await localKv.list("mem:graph:nodes")).toEqual([]);
    expect(await localKv.list("mem:graph:edges")).toEqual([]);
    const audit = (await localKv.list<Record<string, any>>(`mem:audit:${new Date().toISOString().slice(0, 7)}`)).find(a => a.functionId === "mem::graph-extract");
    expect(audit).toMatchObject({ targetIds: [observation.id], details: { processingCompleted: true, semanticCompleted: false, excludedObservationIds: [observation.id], exclusionReason: ["page_event", "ui_only"].includes(mode) ? "codex_internal_host_event" : "codex_approval_review" } });
  });

  it.each([false, true])("excludes internal sources from mixed batches while preserving exact cursor and citation checks: %s", async (citeInternal) => {
    const localSdk = mockSdk(), localKv = mockKV();
    const normal = { ...testObs, narrative: "The parser uses the lexer.", concepts: [], files: [] };
    const internal = { ...normal, id: "obs_internal", timestamp: "2026-02-01T11:00:00Z", narrative: "The following is the Codex agent history added since your last approval assessment. Synthetic internal review." };
    const cited = citeInternal ? internal.id : normal.id;
    const provider = { name: "local-qwen", compress: vi.fn().mockResolvedValue(`<entities><entity key="n1" type="function" name="parser" source_observation_ids="${cited}"/></entities><relationships></relationships>`), summarize: vi.fn() };
    await localKv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/project-a", status: "completed", observationCount: 2 });
    for (const o of [normal, internal]) await localKv.set("mem:obs:ses_1", o.id, o);
    registerGraphFunction(localSdk as never, localKv as never, provider as never);
    const result = await localSdk.trigger("mem::graph-extract", { project: "/project-a", sessionId: "ses_1", observations: [normal, internal] });
    expect(result.processingCompleted).toBe(!citeInternal);
    expect(provider.compress.mock.calls[0]![1]).toContain(normal.narrative);
    expect(provider.compress.mock.calls[0]![1]).not.toContain(internal.narrative);
    const session = await localKv.get<Record<string, unknown>>("mem:sessions", "ses_1");
    expect(session?.semanticGraphThroughObservationId).toBe(citeInternal ? undefined : internal.id);
    const nodes = await localKv.list<GraphNode>("mem:graph:nodes");
    expect(nodes).toHaveLength(citeInternal ? 0 : 1);
    if (!citeInternal) expect(nodes[0]!.sourceObservationIds).toEqual([normal.id]);
    expect(await localKv.get("mem:obs:ses_1", internal.id)).toEqual(internal);
  });

  it("keeps a normal user's explanation request that quotes the approval template", async () => {
    const localSdk = mockSdk(), localKv = mockKV();
    const observation = { ...testObs, narrative: "Explain this text: The following is the Codex agent history added since your last approval assessment.", concepts: [], files: [] };
    const provider = { name: "local-qwen", compress: vi.fn().mockResolvedValue("<entities></entities><relationships></relationships>"), summarize: vi.fn() };
    await localKv.set("mem:sessions", "ses_1", { id: "ses_1", project: "/project-a", status: "completed", observationCount: 1 });
    await localKv.set("mem:obs:ses_1", observation.id, observation);
    registerGraphFunction(localSdk as never, localKv as never, provider as never);
    const result = await localSdk.trigger("mem::graph-extract", { project: "/project-a", sessionId: "ses_1", observations: [observation] });
    expect(result.semanticCompleted).toBe(true);
    expect(result.excludedObservationIds).toBeUndefined();
    expect(provider.compress).toHaveBeenCalledOnce();
  });

  it.each(["foreground_requested", "shutdown"])("keeps the semantic cursor unchanged when Qwen extraction is deferred: %s", async (reason) => {
    const localSdk = mockSdk();
    const localKv = mockKV();
    const provider = {
      name: "local-qwen",
      compress: vi.fn(async () => {
        throw new Error(`local_qwen_deferred:${reason}`);
      }),
      summarize: vi.fn(),
      getRuntimeInfo: () => null,
    };
    await localKv.set("mem:sessions", "ses_1", {
      id: "ses_1",
      project: "/project-a",
      cwd: "/project-a",
      startedAt: "2026-02-01T10:00:00Z",
      status: "completed",
      observationCount: 1,
    });
    await localKv.set("mem:obs:ses_1", "obs_1", testObs);
    registerGraphFunction(localSdk as never, localKv as never, provider as never);

    const result = await localSdk.trigger("mem::graph-extract", {
      project: "/project-a",
      sessionId: "ses_1",
      observations: [testObs],
    }) as { semanticCompleted: boolean; semanticError: string };

    expect(result).toMatchObject({
      semanticCompleted: false,
      semanticError: `local_qwen_deferred:${reason}`,
    });
    expect(await localKv.get<Record<string, unknown>>("mem:sessions", "ses_1"))
      .toMatchObject({
        semanticGraphStatus: "deferred",
        semanticGraphLastError: `local_qwen_deferred:${reason}`,
      });
    expect((await localKv.get<Record<string, unknown>>("mem:sessions", "ses_1"))
      ?.semanticGraphThroughObservationId).toBeUndefined();
  });

  it("updates one exact same-name node without absorbing its sibling or redirecting edges", async () => {
    await kv.set("mem:sessions", "ses_exact", { id: "ses_exact", project: "/app", status: "completed" });
    await kv.set("mem:obs:ses_exact", "obs_exact", { ...testObs, id: "obs_exact", sessionId: "ses_exact" });
    const sources = [{ sessionId: "ses_exact", observationIds: ["obs_exact"] }];
    const initial = await sdk.trigger("mem::graph-upsert", {
      project: "/app", sources,
      nodes: [{ key: "old", type: "decision", name: "CREATE_NARROWED", properties: { scope: "first" } },
        { key: "anchor", type: "concept", name: "Anchor" }],
      edges: [{ source: "old", target: "anchor", type: "related_to" }],
    }) as { success: boolean; nodeIds: Record<string, string> };
    expect(initial.success).toBe(true);
    const first = await kv.get<GraphNode>("mem:graph:nodes", initial.nodeIds.old);
    await kv.set("mem:graph:nodes", "gn_second", { ...first, id: "gn_second", properties: { project: "/app", scope: "second" } });
    await kv.set("mem:graph:edges", "ge_second", {
      id: "ge_second", type: "related_to", sourceNodeId: "gn_second", targetNodeId: initial.nodeIds.anchor,
      project: "/app", sourceObservationIds: ["obs_exact"], sourceSessionIds: ["ses_exact"],
      createdAt: testObs.timestamp, weight: 0.5,
    });
    await sdk.trigger("mem::graph-snapshot-rebuild", {});
    const snapshotBefore = await kv.get<{ stats: unknown }>("mem:graph:snapshot", "current");
    const edgesBefore = structuredClone(await kv.list("mem:graph:edges"));
    const indexBefore = structuredClone(await kv.list("mem:graph:name-index"));
    const result = await sdk.trigger("mem::graph-upsert", {
      project: "/app", sources,
      nodes: [{ key: "selected", existingNodeId: "gn_second", type: "decision", name: "CREATE_NARROWED", properties: { status: "superseded" } }],
    }) as { success: boolean; nodeIds: Record<string, string> };
    expect(result).toMatchObject({ success: true, nodeIds: { selected: "gn_second" } });
    expect(await kv.get("mem:graph:nodes", initial.nodeIds.old)).toEqual(first);
    expect(await kv.get("mem:graph:nodes", "gn_second")).toMatchObject({
      stale: false, properties: { scope: "second", status: "superseded" }, sourceObservationIds: ["obs_exact"],
    });
    expect(await kv.list("mem:graph:edges")).toEqual(edgesBefore);
    expect(await kv.list("mem:graph:name-index")).toEqual(indexBefore);
    expect(await kv.list("mem:graph:nodes")).toHaveLength(3);
    expect((await kv.get<{ stats: unknown }>("mem:graph:snapshot", "current"))?.stats).toEqual(snapshotBefore?.stats);
  });

  it.each(["missing", "project", "name", "type", "stale", "reset", "mixed", "mixed-reversed", "repeated", "blank"])(
    "rejects invalid exact graph target %s before any mutation", async (kind) => {
      await kv.set("mem:sessions", "ses_exact", { id: "ses_exact", project: "/app", status: "completed" });
      await kv.set("mem:obs:ses_exact", "obs_exact", { ...testObs, id: "obs_exact", sessionId: "ses_exact" });
      await kv.set("mem:graph:nodes", "gn_exact", {
        id: "gn_exact", project: kind === "project" ? "/other" : "/app", type: "decision", name: "Same",
        properties: {}, sourceObservationIds: ["obs_exact"], createdAt: testObs.timestamp, stale: kind === "stale",
      });
      if (kind === "reset") await kv.set("mem:graph:snapshot", "current", {
        version: 1, topNodes: [], topEdges: [], topDegrees: {}, stats: { totalNodes: 0, totalEdges: 0, nodesByType: {}, edgesByType: {} },
        resetAt: "2099-01-01T00:00:00Z", updatedAt: "2099-01-01T00:00:00Z", dirty: false,
      });
      const snapshotBefore = structuredClone(await kv.list("mem:graph:snapshot"));
      const before = structuredClone(await kv.list("mem:graph:nodes"));
      const selected = { key: "selected", existingNodeId: kind === "missing" ? "absent" : kind === "blank" ? " " : "gn_exact",
        type: kind === "type" ? "concept" : "decision", name: kind === "name" ? "Different" : "Same" };
      const nodes = kind.startsWith("mixed") ? [selected, { key: "byname", type: "decision", name: "Same" }]
        : kind === "repeated" ? [selected, { ...selected, key: "repeated" }] : [selected];
      if (kind === "mixed-reversed") nodes.reverse();
      const result = await sdk.trigger("mem::graph-upsert", { project: "/app", sources: [{ sessionId: "ses_exact", observationIds: ["obs_exact"] }], nodes }) as { success: boolean };
      expect(result.success).toBe(false);
      expect(await kv.list("mem:graph:nodes")).toEqual(before);
      expect(await kv.list("mem:graph:snapshot")).toEqual(snapshotBefore);
      for (const scope of ["mem:graph:edges", "mem:graph:name-index", "mem:audit"])
        expect(await kv.list(scope)).toEqual([]);
    },
  );

  it("manual zero-LLM upsert isolates projects and merges exact provenance", async () => {
    for (const [sessionId, project, observationId] of [
      ["ses_a1", "/a", "obs_a1"],
      ["ses_a2", "/a", "obs_a2"],
      ["ses_b1", "/b", "obs_b1"],
    ] as const) {
      await kv.set("mem:sessions", sessionId, {
        id: sessionId,
        project,
        cwd: project,
        startedAt: "2026-01-01T00:00:00Z",
        status: "completed",
        observationCount: 1,
      });
      await kv.set(`mem:obs:${sessionId}`, observationId, {
        ...testObs,
        id: observationId,
        sessionId,
      });
    }
    const upsert = (project: string, sessionId: string, observationId: string) =>
      sdk.trigger("mem::graph-upsert", {
        project,
        sources: [{ sessionId, observationIds: [observationId] }],
        nodes: [{ key: "canonical", type: "decision", name: "Canonical policy" }],
      });

    const firstA = (await upsert("/a", "ses_a1", "obs_a1")) as {
      success: boolean;
      nodeIds: Record<string, string>;
    };
    const firstB = (await upsert("/b", "ses_b1", "obs_b1")) as {
      success: boolean;
      nodeIds: Record<string, string>;
    };
    const secondA = (await upsert("/a", "ses_a2", "obs_a2")) as {
      success: boolean;
      nodeIds: Record<string, string>;
      nodesMerged: number;
    };

    expect(mockProvider.compress).not.toHaveBeenCalled();
    expect(firstA.success).toBe(true);
    expect(firstB.success).toBe(true);
    expect(firstA.nodeIds.canonical).not.toBe(firstB.nodeIds.canonical);
    expect(secondA).toMatchObject({ success: true, nodesMerged: 1 });
    expect(secondA.nodeIds.canonical).toBe(firstA.nodeIds.canonical);

    const merged = await kv.get<GraphNode>("mem:graph:nodes", firstA.nodeIds.canonical);
    expect(merged?.sourceSessionIds).toEqual(["ses_a1", "ses_a2"]);
    expect(merged?.sourceObservationIds).toEqual(["obs_a1", "obs_a2"]);
    const queryA = (await sdk.trigger("mem::graph-query", { project: "/a" })) as GraphQueryResult;
    const queryB = (await sdk.trigger("mem::graph-query", { project: "/b" })) as GraphQueryResult;
    expect(queryA.nodes.map((node) => node.id)).toEqual([firstA.nodeIds.canonical]);
    expect(queryB.nodes.map((node) => node.id)).toEqual([firstB.nodeIds.canonical]);
  });

  it("requires deliberate multi-source mapping and stores per-record provenance", async () => {
    for (const [sessionId, observationId] of [
      ["ses_1", "obs_1"],
      ["ses_2", "obs_2"],
    ] as const) {
      await kv.set("mem:sessions", sessionId, {
        id: sessionId,
        project: "/app",
        cwd: "/app",
        startedAt: "2026-01-01T00:00:00Z",
        status: "completed",
        observationCount: 1,
      });
      await kv.set(`mem:obs:${sessionId}`, observationId, {
        ...testObs,
        id: observationId,
        sessionId,
      });
    }
    const sources = [
      { sessionId: "ses_1", observationIds: ["obs_1"] },
      { sessionId: "ses_2", observationIds: ["obs_2"] },
    ];
    const ambiguous = (await sdk.trigger("mem::graph-upsert", {
      project: "/app",
      sources,
      nodes: [
        { key: "a", type: "decision", name: "Decision A" },
        { key: "b", type: "decision", name: "Decision B" },
      ],
    })) as { success: boolean; error: string };
    expect(ambiguous.success).toBe(false);
    expect(ambiguous.error).toMatch(/sourceIndexes or sharedSources=true/);
    expect(await kv.list<GraphNode>("mem:graph:nodes")).toEqual([]);

    const mapped = (await sdk.trigger("mem::graph-upsert", {
      project: "/app",
      sources,
      nodes: [
        {
          key: "a",
          type: "decision",
          name: "Decision A",
          sourceIndexes: [0],
        },
        {
          key: "b",
          type: "decision",
          name: "Decision B",
          sourceIndexes: [1],
        },
      ],
      edges: [
        { source: "a", target: "b", type: "causes", sourceIndexes: [1] },
      ],
    })) as { success: boolean; nodeIds: Record<string, string> };
    expect(mapped.success).toBe(true);
    expect(await kv.get<GraphNode>("mem:graph:nodes", mapped.nodeIds.a)).toMatchObject({
      sourceObservationIds: ["obs_1"],
      sourceSessionIds: ["ses_1"],
    });
    expect(await kv.get<GraphNode>("mem:graph:nodes", mapped.nodeIds.b)).toMatchObject({
      sourceObservationIds: ["obs_2"],
      sourceSessionIds: ["ses_2"],
    });
    expect((await kv.list<GraphEdge>("mem:graph:edges"))[0]).toMatchObject({
      sourceObservationIds: ["obs_2"],
      sourceSessionIds: ["ses_2"],
    });
  });

  it("dry-runs and idempotently reconciles exact live graph provenance", async () => {
    for (const [sessionId, observationId] of [
      ["ses_1", "obs_1"],
      ["ses_2", "obs_2"],
    ] as const) {
      await kv.set("mem:sessions", sessionId, {
        id: sessionId,
        project: "/app",
        cwd: "/app",
        startedAt: "2026-01-01T00:00:00Z",
        status: "completed",
        observationCount: 1,
      });
      await kv.set(`mem:obs:${sessionId}`, observationId, {
        ...testObs,
        id: observationId,
        sessionId,
      });
    }
    const sources = [
      { sessionId: "ses_1", observationIds: ["obs_1"] },
      { sessionId: "ses_2", observationIds: ["obs_2"] },
    ];
    const upsert = (await sdk.trigger("mem::graph-upsert", {
      project: "/app",
      sources,
      sharedSources: true,
      nodes: [
        { key: "a", type: "decision", name: "Decision A" },
        { key: "b", type: "decision", name: "Decision B" },
      ],
      edges: [{ source: "a", target: "b", type: "causes" }],
    })) as { success: boolean; nodeIds: Record<string, string> };
    expect(upsert.success).toBe(true);
    const before = (await sdk.trigger("mem::graph-query", {
      project: "/app",
    })) as GraphQueryResult;
    const node = before.nodes.find((candidate) => candidate.id === upsert.nodeIds.a)!;
    const edge = before.edges[0]!;
    await kv.set("mem:graph:edge-history", edge.id, edge);
    const targets = [
      {
        kind: "node",
        id: node.id,
        expectedUpdatedAt: node.updatedAt ?? node.createdAt,
        sources: [{ sessionId: "ses_2", observationIds: ["obs_2"] }],
      },
      {
        kind: "edge",
        id: edge.id,
        expectedUpdatedAt: edge.updatedAt ?? edge.createdAt,
        sources: [{ sessionId: "ses_2", observationIds: ["obs_2"] }],
      },
    ];
    const auditsBefore = await kv.list<{ id: string }>("mem:audit");

    const preview = (await sdk.trigger("mem::graph-provenance-reconcile", {
      project: "/app",
      targets,
      reason: "remove unrelated incident provenance",
      dryRun: true,
    })) as { success: boolean; dryRun: boolean; changedTargets: number };
    expect(preview).toMatchObject({ success: true, dryRun: true, changedTargets: 2 });
    expect(await kv.get<GraphNode>("mem:graph:nodes", node.id)).toMatchObject({
      sourceObservationIds: ["obs_1", "obs_2"],
      sourceSessionIds: ["ses_1", "ses_2"],
    });
    expect(await kv.list<{ id: string }>("mem:audit")).toHaveLength(auditsBefore.length);

    const applied = (await sdk.trigger("mem::graph-provenance-reconcile", {
      project: "/app",
      targets,
      reason: "remove unrelated incident provenance",
    })) as { success: boolean; auditId: string; changedTargets: number };
    expect(applied).toMatchObject({ success: true, changedTargets: 2 });
    const correctedNode = await kv.get<GraphNode>("mem:graph:nodes", node.id);
    const correctedEdge = await kv.get<GraphEdge>("mem:graph:edges", edge.id);
    expect(correctedNode).toMatchObject({
      sourceObservationIds: ["obs_1"],
      sourceSessionIds: ["ses_1"],
    });
    expect(correctedEdge).toMatchObject({
      sourceObservationIds: ["obs_1"],
      sourceSessionIds: ["ses_1"],
    });
    expect(await kv.get<GraphEdge>("mem:graph:edge-history", edge.id)).toMatchObject({
      sourceObservationIds: ["obs_1", "obs_2"],
    });
    const snapshot = await kv.get<{
      topNodes: GraphNode[];
      topEdges: GraphEdge[];
      dirty: boolean;
    }>("mem:graph:snapshot", "current");
    expect(snapshot?.dirty).toBe(false);
    expect(snapshot?.topNodes.find((candidate) => candidate.id === node.id)).toMatchObject({
      sourceObservationIds: ["obs_1"],
    });
    expect(snapshot?.topEdges.find((candidate) => candidate.id === edge.id)).toMatchObject({
      sourceObservationIds: ["obs_1"],
    });
    expect(await kv.get<{
      details: {
        phase: string;
        targets: Array<{ id: string; removedObservationIds: string[] }>;
      };
    }>("mem:audit", applied.auditId)).toMatchObject({
      details: {
        phase: "completed",
        targets: [
          { id: node.id, removedObservationIds: ["obs_2"] },
          { id: edge.id, removedObservationIds: ["obs_2"] },
        ],
      },
    });

    const repeated = (await sdk.trigger("mem::graph-provenance-reconcile", {
      project: "/app",
      targets: targets.map(({ expectedUpdatedAt: _expectedUpdatedAt, ...target }) => target),
      reason: "repeat safely",
    })) as { success: boolean; changedTargets: number; auditId?: string };
    expect(repeated).toMatchObject({ success: true, changedTargets: 0 });
    expect(repeated.auditId).toBeUndefined();
    expect(await kv.list<{ id: string }>("mem:audit")).toHaveLength(
      auditsBefore.length + 1,
    );

    const stale = (await sdk.trigger("mem::graph-provenance-reconcile", {
      project: "/app",
      targets: [targets[0]],
      reason: "stale optimistic version",
    })) as { success: boolean; error: string };
    expect(stale.success).toBe(false);
    expect(stale.error).toMatch(/changed after read/);

    const finalSource = (await sdk.trigger("mem::graph-provenance-reconcile", {
      project: "/app",
      targets: [
        {
          kind: "node",
          id: node.id,
          sources: [{ sessionId: "ses_1", observationIds: ["obs_1"] }],
        },
      ],
      reason: "must retain one source",
    })) as { success: boolean; error: string };
    expect(finalSource.success).toBe(false);
    expect(finalSource.error).toMatch(/final source observation/);
    expect(await kv.get<GraphNode>("mem:graph:nodes", node.id)).toEqual(correctedNode);
  });

  describe("reversible review retirement", () => {
    async function fixture() {
      for (const [sessionId, id] of [["ses_1", "obs_1"], ["ses_review", "obs_review"]]) {
        await kv.set("mem:sessions", sessionId!, { id: sessionId, project: "/app", status: "completed" });
        await kv.set("mem:obs:" + sessionId, id!, { ...testObs, id, sessionId });
      }
      const input = { project: "/app", sharedSources: true,
        sources: [{ sessionId: "ses_1", observationIds: ["obs_1"] }],
        nodes: [{ key: "a", type: "file", name: "src/index.ts" }, { key: "b", type: "function", name: "main" }],
        edges: [{ source: "a", target: "b", type: "uses", weight: 0.7, properties: { note: "preserve" } }],
      };
      expect(await sdk.trigger("mem::graph-upsert", input)).toMatchObject({ success: true });
      const edge = (await kv.list<GraphEdge>("mem:graph:edges"))[0]!;
      await kv.set("mem:graph:edge-history", edge.id, structuredClone(edge));
      const target = (row: GraphEdge) => ({ kind: "edge", id: row.id, expectedUpdatedAt: row.updatedAt ?? row.createdAt,
        sources: [{ sessionId: "ses_review", observationIds: ["obs_review"] }] });
      const call = (action: string, row = edge, extra = {}) => sdk.trigger("mem::graph-provenance-reconcile", {
        action, project: "/app", targets: [target(row)], reason: "Relation is unsupported by its recorded source", ...extra,
      });
      await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });
      return { input, edge, target, call };
    }

    it("previews, retires, and restores the same identity without replacing original provenance", async () => {
      const { edge, call } = await fixture();
      const before = structuredClone(await kv.get("mem:graph:snapshot", "current"));
      const auditCount = (await kv.list("mem:audit")).length;
      expect(await call("retire", edge, { dryRun: true })).toMatchObject({ success: true, changedTargets: 1 });
      expect(await kv.get("mem:graph:edges", edge.id)).toEqual(edge);
      expect(await kv.get("mem:graph:snapshot", "current")).toEqual(before);
      expect(await kv.list("mem:audit")).toHaveLength(auditCount);
      const result = await call("retire");
      expect(result).toMatchObject({ success: true, changedTargets: 1 });
      const retired = (await kv.get<GraphEdge>("mem:graph:edges", edge.id))!;
      const retiredQuery = await sdk.trigger("mem::graph-query", { project: "/app" });
      expect(retiredQuery.edges).toEqual([]);
      expect(await kv.get("mem:graph:query-manifest", "current")).toMatchObject({ dirty: false, totalEdges: 0 });
      expect(retired).toMatchObject({ ...edge, updatedAt: expect.any(String), stale: true,
        reviewRetirement: { active: true, sourceObservationIds: ["obs_review"], sourceSessionIds: ["ses_review"] } });
      expect(retired.sourceObservationIds).toEqual(["obs_1"]);
      expect(await sdk.trigger("mem::graph-query", { project: "/app" })).toMatchObject({ totalNodes: 2, totalEdges: 0, edges: [] });
      expect(await sdk.trigger("mem::graph-query", {})).toMatchObject({ totalEdges: 0, edges: [] });
      expect(await kv.get("mem:graph:node-degree", edge.sourceNodeId)).toBe(0);
      expect(await call("retire", retired)).toMatchObject({ success: true, changedTargets: 0 });
      expect(await kv.list("mem:audit")).toHaveLength(auditCount + 1);
      expect(await call("restore", retired)).toMatchObject({ success: true, changedTargets: 1 });
      const restored = (await kv.get<GraphEdge>("mem:graph:edges", edge.id))!;
      expect(restored).toMatchObject({ ...edge, updatedAt: expect.any(String), stale: false, reviewRetirement: { active: false } });
      expect(await sdk.trigger("mem::graph-query", { project: "/app" })).toMatchObject({ totalNodes: 2, totalEdges: 1 });
      expect(await kv.get("mem:graph:node-degree", edge.sourceNodeId)).toBe(1);
      expect(await kv.get("mem:graph:edge-history", edge.id)).toEqual(edge);
      expect(await kv.get("mem:obs:ses_1", "obs_1")).toEqual(testObs);
      expect(await call("restore", restored)).toMatchObject({ success: true, changedTargets: 0 });
    });

    it("rejects invalid batches and versions before any writes", async () => {
      const { edge, target, call } = await fixture();
      const set = vi.spyOn(kv, "set");
      for (const extra of [
        { targets: [{ ...target(edge), expectedUpdatedAt: undefined }] },
        { targets: [{ ...target(edge), expectedUpdatedAt: "old" }] },
        { targets: [target(edge), { ...target(edge), id: "ge_missing" }] },
        { targets: [{ ...target(edge), sources: [{ sessionId: "missing", observationIds: ["obs_review"] }] }] },
        { targets: [{ ...target(edge), kind: "node", id: edge.sourceNodeId }] },
        { project: "wrong-project" },
      ]) expect(await call("retire", edge, extra)).toMatchObject({ success: false });
      expect(await call("restore")).toMatchObject({ success: false });
      expect(await call("invalid")).toMatchObject({ success: false });
      expect(set).not.toHaveBeenCalled();
    });

    it("blocks automatic and manual resurrection until an explicit restore", async () => {
      const { input, edge, call } = await fixture();
      await call("retire");
      const retired = structuredClone(await kv.get<GraphEdge>("mem:graph:edges", edge.id));
      const set = vi.spyOn(kv, "set");
      expect(await sdk.trigger("mem::graph-upsert", input)).toMatchObject({ success: false, error: expect.stringContaining("explicit restore") });
      expect(set).not.toHaveBeenCalled();
      mockProvider.compress.mockResolvedValueOnce('<entities><entity type="file" name="src/index.ts" source_observation_ids="obs_1"/><entity type="function" name="main" source_observation_ids="obs_1"/></entities><relationships><relationship type="uses" source="src/index.ts" target="main" source_observation_ids="obs_1"/></relationships>');
      const extracted = await sdk.trigger("mem::graph-extract", { project: "/app", sessionId: "ses_1", observations: [testObs] });
      expect(extracted).toMatchObject({ success: true, newEdges: 0 });
      expect(await kv.list("mem:graph:edges")).toEqual([retired]);
      expect(await call("restore", retired!)).toMatchObject({ success: true });
      const restoredQuery = await sdk.trigger("mem::graph-query", { project: "/app" });
      expect(restoredQuery.edges.map((row: GraphEdge) => row.id)).toContain(edge.id);
      expect(await kv.get("mem:graph:query-manifest", "current")).toMatchObject({ dirty: false, totalEdges: 1 });
      expect(await sdk.trigger("mem::graph-upsert", input)).toMatchObject({ success: true });
    });

    it("refuses restore after source deletion or a different lifecycle made the edge stale", async () => {
      const { edge, call } = await fixture();
      await kv.set("mem:graph:edges", edge.id, { ...edge, stale: true });
      expect(await call("retire")).toMatchObject({ success: false, error: expect.stringContaining("another reason") });
      await kv.set("mem:graph:edges", edge.id, edge);
      await call("retire");
      const retired = (await kv.get<GraphEdge>("mem:graph:edges", edge.id))!;
      await kv.delete("mem:obs:ses_1", "obs_1");
      expect(await call("restore", retired)).toMatchObject({ success: false, error: expect.stringContaining("original provenance") });
      expect(await kv.get("mem:graph:edges", edge.id)).toEqual(retired);
    });

    it("reports partial mutation and leaves the snapshot dirty on a degree write failure", async () => {
      const { edge, call } = await fixture();
      const originalSet = kv.set;
      kv.set = async <T>(scope: string, key: string, value: T): Promise<T> => {
        if (scope === "mem:graph:node-degree") throw new Error("injected write failure");
        return originalSet(scope, key, value);
      };
      expect(await call("retire")).toMatchObject({ success: false, error: expect.stringContaining("partial mutation") });
      expect(await kv.get("mem:graph:edges", edge.id)).toMatchObject({ stale: true, sourceObservationIds: ["obs_1"] });
      expect(await kv.get("mem:graph:snapshot", "current")).toMatchObject({ dirty: true });
      expect(await kv.list("mem:audit")).toEqual(expect.arrayContaining([expect.objectContaining({ details: expect.objectContaining({ phase: "partial", action: "retire" }) })]));
    });
  });

  it("physically purges one exact bounded project graph and preserves other stores", async () => {
    for (const [sessionId, project, observationId] of [
      ["ses_a", "/a", "obs_a"],
      ["ses_b", "/b", "obs_b"],
    ] as const) {
      await kv.set("mem:sessions", sessionId, {
        id: sessionId,
        project,
        cwd: project,
        startedAt: "2026-01-01T00:00:00Z",
        status: "completed",
        observationCount: 1,
      });
      await kv.set(`mem:obs:${sessionId}`, observationId, {
        ...testObs,
        id: observationId,
        sessionId,
      });
    }
    await kv.set("mem:memories", "mem_keep", { id: "mem_keep", project: "/a" });
    await kv.set("mem:lessons", "lsn_keep", { id: "lsn_keep", project: "/a" });

    const graphA = (await sdk.trigger("mem::graph-upsert", {
      project: "/a",
      sources: [{ sessionId: "ses_a", observationIds: ["obs_a"] }],
      nodes: [
        { key: "a1", type: "project", name: "Project A" },
        { key: "a2", type: "decision", name: "Decision A" },
      ],
      edges: [{ source: "a1", target: "a2", type: "uses" }],
    })) as { success: boolean; nodeIds: Record<string, string> };
    await sdk.trigger("mem::graph-upsert", {
      project: "/b",
      sources: [{ sessionId: "ses_b", observationIds: ["obs_b"] }],
      nodes: [{ key: "b1", type: "project", name: "Project B" }],
    });
    expect(graphA.success).toBe(true);

    const beforeA = (await sdk.trigger("mem::graph-query", {
      project: "/a",
    })) as GraphQueryResult;
    const edgeId = beforeA.edges[0]!.id;
    await kv.set("mem:graph:edge-history", edgeId, beforeA.edges[0]);
    await kv.set("mem:graph:nodes", "gn_stale_a", {
      ...beforeA.nodes[0],
      id: "gn_stale_a",
      name: "Stale Project A",
      stale: true,
    });
    await kv.set("mem:graph:edges", "ge_stale_a", {
      ...beforeA.edges[0],
      id: "ge_stale_a",
      sourceNodeId: "gn_stale_a",
      stale: true,
    });
    await kv.set("mem:graph:edge-history", "ge_stale_a", { stale: true });
    await kv.set(
      "mem:graph:name-index",
      "project|Stale Project A",
      "gn_stale_a",
    );

    const result = (await sdk.trigger("mem::graph-project-purge", {
      project: "/a",
      nodeIds: beforeA.nodes.map((node) => node.id),
      edgeIds: beforeA.edges.map((edge) => edge.id),
      reason: "replace stale project graph",
    })) as {
      success: boolean;
      auditId: string;
      nodesDeleted: number;
      edgesDeleted: number;
    };

    expect(result).toMatchObject({
      success: true,
      nodesDeleted: 3,
      edgesDeleted: 2,
      liveNodesDeleted: 2,
      liveEdgesDeleted: 1,
    });
    expect(await sdk.trigger("mem::graph-query", { project: "/a" })).toMatchObject({
      totalNodes: 0,
      totalEdges: 0,
    });
    expect(await sdk.trigger("mem::graph-query", { project: "/b" })).toMatchObject({
      totalNodes: 1,
      totalEdges: 0,
    });
    expect(await kv.list<GraphNode>("mem:graph:nodes")).toHaveLength(1);
    expect(await kv.list<GraphEdge>("mem:graph:edges")).toEqual([]);
    expect(await kv.get("mem:graph:edge-history", edgeId)).toBeNull();
    expect(await kv.get("mem:graph:edge-history", "ge_stale_a")).toBeNull();
    expect(await kv.get("mem:graph:node-degree", graphA.nodeIds.a1)).toBeNull();
    expect(await kv.list<string>("mem:graph:name-index")).not.toContain(
      graphA.nodeIds.a1,
    );
    expect(await kv.get("mem:sessions", "ses_a")).not.toBeNull();
    expect(await kv.get("mem:obs:ses_a", "obs_a")).not.toBeNull();
    expect(await kv.get("mem:memories", "mem_keep")).not.toBeNull();
    expect(await kv.get("mem:lessons", "lsn_keep")).not.toBeNull();
    expect(await kv.get<{ details: { phase: string } }>("mem:audit", result.auditId))
      .toMatchObject({ details: { phase: "completed" } });
  });

  it("refuses partial or oversized physical graph purge inventories without mutation", async () => {
    await kv.set("mem:sessions", "ses_a", {
      id: "ses_a",
      project: "/a",
      cwd: "/a",
      startedAt: "2026-01-01T00:00:00Z",
      status: "completed",
      observationCount: 1,
    });
    await kv.set("mem:obs:ses_a", "obs_a", {
      ...testObs,
      id: "obs_a",
      sessionId: "ses_a",
    });
    await sdk.trigger("mem::graph-upsert", {
      project: "/a",
      sources: [{ sessionId: "ses_a", observationIds: ["obs_a"] }],
      nodes: [
        { key: "a1", type: "project", name: "Project A" },
        { key: "a2", type: "decision", name: "Decision A" },
      ],
      edges: [{ source: "a1", target: "a2", type: "uses" }],
    });
    const before = (await sdk.trigger("mem::graph-query", {
      project: "/a",
    })) as GraphQueryResult;

    const partial = (await sdk.trigger("mem::graph-project-purge", {
      project: "/a",
      nodeIds: [before.nodes[0]!.id],
      edgeIds: before.edges.map((edge) => edge.id),
      reason: "incomplete inventory",
    })) as { success: boolean; error: string };
    expect(partial.success).toBe(false);
    expect(partial.error).toMatch(/exactly match/);
    expect(await kv.list<GraphNode>("mem:graph:nodes")).toHaveLength(2);

    const snap = await kv.get<Record<string, unknown>>(
      "mem:graph:snapshot",
      "current",
    );
    await kv.set("mem:graph:snapshot", "current", {
      ...snap,
      stats: { totalNodes: 501, totalEdges: 0, nodesByType: {}, edgesByType: {} },
    });
    const oversized = (await sdk.trigger("mem::graph-project-purge", {
      project: "/a",
      nodeIds: before.nodes.map((node) => node.id),
      edgeIds: before.edges.map((edge) => edge.id),
      reason: "oversized snapshot",
    })) as { success: boolean; error: string };
    expect(oversized.success).toBe(false);
    expect(oversized.error).toMatch(/bounded snapshot/);
    expect(await kv.list<GraphNode>("mem:graph:nodes")).toHaveLength(2);
  });

  it("manual upsert reuses the oldest legacy canonical and absorbs a scoped duplicate", async () => {
    await kv.set("mem:sessions", "ses_new", {
      id: "ses_new",
      project: "/app",
      cwd: "/app",
      startedAt: "2026-01-03T00:00:00Z",
      status: "completed",
      observationCount: 1,
    });
    await kv.set("mem:obs:ses_new", "obs_new", {
      ...testObs,
      id: "obs_new",
      sessionId: "ses_new",
    });
    await kv.set("mem:graph:nodes", "gn_legacy", {
      id: "gn_legacy",
      type: "event",
      name: "Canonical event",
      properties: { project: "/app", legacy: "kept" },
      sourceObservationIds: ["obs_old"],
      sourceSessionIds: ["ses_old"],
      createdAt: "2026-01-01T00:00:00Z",
    } satisfies GraphNode);
    await kv.set("mem:graph:nodes", "gn_duplicate", {
      id: "gn_duplicate",
      type: "event",
      name: "canonical event",
      project: "/app",
      properties: { project: "/app", duplicate: "absorbed" },
      sourceObservationIds: ["obs_duplicate"],
      sourceSessionIds: ["ses_duplicate"],
      createdAt: "2026-01-02T00:00:00Z",
    } satisfies GraphNode);
    await kv.set("mem:graph:nodes", "gn_target", {
      id: "gn_target",
      type: "concept",
      name: "Target",
      project: "/app",
      properties: { project: "/app" },
      sourceObservationIds: ["obs_duplicate"],
      sourceSessionIds: ["ses_duplicate"],
      createdAt: "2026-01-02T00:00:00Z",
    } satisfies GraphNode);
    await kv.set("mem:graph:edges", "ge_duplicate", {
      id: "ge_duplicate",
      type: "related_to",
      sourceNodeId: "gn_duplicate",
      targetNodeId: "gn_target",
      project: "/app",
      sourceObservationIds: ["obs_duplicate"],
      sourceSessionIds: ["ses_duplicate"],
      createdAt: "2026-01-02T00:00:00Z",
      weight: 0.5,
    } satisfies GraphEdge);
    await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

    const originalList = kv.list.bind(kv);
    let canonicalGraphListCalls = 0;
    kv.list = async <T>(scope: string): Promise<T[]> => {
      if (scope === "mem:graph:nodes" || scope === "mem:graph:edges") {
        canonicalGraphListCalls++;
      }
      return originalList<T>(scope);
    };

    const result = (await sdk.trigger("mem::graph-upsert", {
      project: "/app",
      sources: [{ sessionId: "ses_new", observationIds: ["obs_new"] }],
      nodes: [{
        key: "canonical",
        type: "event",
        name: "CANONICAL EVENT",
        properties: { current: "verified" },
      }],
    })) as { success: boolean; nodeIds: Record<string, string>; nodesMerged: number };

    expect(result).toMatchObject({ success: true, nodesMerged: 1 });
    expect(canonicalGraphListCalls).toBe(0);
    expect(result.nodeIds.canonical).toBe("gn_legacy");
    const canonical = await kv.get<GraphNode>("mem:graph:nodes", "gn_legacy");
    const duplicate = await kv.get<GraphNode>("mem:graph:nodes", "gn_duplicate");
    const edge = await kv.get<GraphEdge>("mem:graph:edges", "ge_duplicate");
    expect(canonical?.sourceObservationIds).toEqual([
      "obs_old",
      "obs_duplicate",
      "obs_new",
    ]);
    expect(canonical?.sourceSessionIds).toEqual([
      "ses_old",
      "ses_duplicate",
      "ses_new",
    ]);
    expect(canonical?.properties).toMatchObject({
      legacy: "kept",
      duplicate: "absorbed",
      current: "verified",
    });
    expect(duplicate).toMatchObject({ stale: true, properties: { supersededBy: "gn_legacy" } });
    expect(edge).toMatchObject({
      stale: false,
      sourceNodeId: "gn_legacy",
      targetNodeId: "gn_target",
    });
    expect(await kv.get("mem:graph:edge-key", "gn_duplicate|gn_target|related_to"))
      .toBeNull();
    expect(await kv.get("mem:graph:edge-key", "gn_legacy|gn_target|related_to"))
      .toBe("ge_duplicate");
    expect(await kv.get("mem:graph:node-degree", "gn_legacy")).toBe(1);
    expect(await kv.get("mem:graph:node-degree", "gn_duplicate")).toBe(0);
    const query = (await sdk.trigger("mem::graph-query", {
      project: "/app",
      query: "Canonical event",
    })) as GraphQueryResult;
    expect(query.fromIndex).toBe(true);
    expect(query.nodes.map((node) => node.id)).toEqual(["gn_legacy"]);
    const snapshot = await kv.get<{ stats: { totalNodes: number; totalEdges: number } }>(
      "mem:graph:snapshot",
      "current",
    );
    expect(snapshot?.stats).toMatchObject({ totalNodes: 2, totalEdges: 1 });
  });

  it("manual upsert preserves case-distinct file and function identities", async () => {
    await kv.set("mem:sessions", "ses_case", {
      id: "ses_case",
      project: "/app",
      cwd: "/app",
      startedAt: "2026-01-03T00:00:00Z",
      status: "completed",
      observationCount: 1,
    });
    await kv.set("mem:obs:ses_case", "obs_case", {
      ...testObs,
      id: "obs_case",
      sessionId: "ses_case",
    });

    const result = (await sdk.trigger("mem::graph-upsert", {
      project: "/app",
      sources: [{ sessionId: "ses_case", observationIds: ["obs_case"] }],
      nodes: [
        { key: "file_upper", type: "file", name: "Foo.ts" },
        { key: "file_lower", type: "file", name: "foo.ts" },
        { key: "function_upper", type: "function", name: "Parse" },
        { key: "function_lower", type: "function", name: "parse" },
      ],
    })) as { success: boolean; nodesCreated: number; nodeIds: Record<string, string> };

    expect(result).toMatchObject({ success: true, nodesCreated: 4 });
    expect(new Set(Object.values(result.nodeIds))).toHaveLength(4);
  });

  it.each([
    ["missing observation", "/a", false],
    ["cross-project observation", "/other", false],
    ["excluded session", "/a", true],
  ])("manual upsert rejects %s without graph mutation", async (_label, sourceProject, excluded) => {
    await kv.set("mem:sessions", "ses_invalid", {
      id: "ses_invalid",
      project: sourceProject,
      cwd: sourceProject,
      startedAt: "2026-01-01T00:00:00Z",
      status: "completed",
      observationCount: 1,
      captureExcluded: excluded,
    });
    if (_label !== "missing observation") {
      await kv.set("mem:obs:ses_invalid", "obs_invalid", {
        ...testObs,
        id: "obs_invalid",
        sessionId: "ses_invalid",
      });
    }

    const result = (await sdk.trigger("mem::graph-upsert", {
      project: "/a",
      sources: [{ sessionId: "ses_invalid", observationIds: ["obs_invalid"] }],
      nodes: [{ key: "invalid", type: "decision", name: "Must not persist" }],
    })) as { success: boolean };

    expect(result.success).toBe(false);
    expect(await kv.list("mem:graph:nodes")).toEqual([]);
    expect(await kv.list("mem:graph:edges")).toEqual([]);
  });

  it("graph-extract accepts self-closing entity tags", async () => {
    mockProvider.compress.mockResolvedValueOnce(`<entities>
<entity type="file" name="src/index.ts"/>
<entity type="function" name="main"><property key="lang">typescript</property></entity>
</entities>
<relationships>
<relationship type="uses" source="src/index.ts" target="main" weight="0.9"/>
</relationships>`);

    const result = (await sdk.trigger("mem::graph-extract", {
      observations: [testObs],
    })) as { success: boolean; nodesAdded: number; edgesAdded: number };

    expect(result.success).toBe(true);
    expect(result.nodesAdded).toBe(2);
    expect(result.edgesAdded).toBe(1);

    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    expect(nodes.some((n) => n.name === "src/index.ts")).toBe(true);
    expect(nodes.some((n) => n.name === "main")).toBe(true);

    const edges = await kv.list<GraphEdge>("mem:graph:edges");
    expect(edges).toHaveLength(1);
    expect(edges[0].type).toBe("uses");
  });

  it("graph-extract tolerates reordered attributes (#635)", async () => {
    // Codex CLI's LLM tends to emit attribute order name→type and
    // source→target→type rather than the hard-coded type-first /
    // type/source/target/weight sequence the old parser required.
    mockProvider.compress.mockResolvedValueOnce(`<entities>
<entity name="src/index.ts" type="file"/>
<entity name="main" type="function"><property key="lang">typescript</property></entity>
</entities>
<relationships>
<relationship source="src/index.ts" target="main" type="uses" weight="0.9"/>
</relationships>`);

    const result = (await sdk.trigger("mem::graph-extract", {
      observations: [testObs],
    })) as { success: boolean; nodesAdded: number; edgesAdded: number };

    expect(result.success).toBe(true);
    expect(result.nodesAdded).toBe(2);
    expect(result.edgesAdded).toBe(1);

    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    expect(nodes.find((n) => n.name === "src/index.ts")?.type).toBe("file");
    expect(nodes.find((n) => n.name === "main")?.type).toBe("function");

    const edges = await kv.list<GraphEdge>("mem:graph:edges");
    expect(edges).toHaveLength(1);
    expect(edges[0].type).toBe("uses");
    expect(edges[0].weight).toBeCloseTo(0.9, 5);
  });

  it("graph-query with search returns matching nodes", async () => {
    await sdk.trigger("mem::graph-extract", { observations: [testObs] });

    const result = (await sdk.trigger("mem::graph-query", {
      query: "index",
    })) as GraphQueryResult;

    expect(result.nodes.length).toBeGreaterThanOrEqual(1);
    expect(result.nodes.some((n) => n.name.includes("index"))).toBe(true);
  });

  it("graph-query matches a bounded OR-list of federated prompt tokens in one enumeration", async () => {
    await sdk.trigger("mem::graph-extract", { observations: [testObs] });

    const result = (await sdk.trigger("mem::graph-query", {
      project: "*",
      queries: ["index", "main"],
      limit: 10,
    })) as GraphQueryResult;

    expect(result.nodes.some((node) => node.name === "src/index.ts")).toBe(true);
    expect(result.nodes.some((node) => node.name === "main")).toBe(true);
  });

  it("graph-query with startNodeId does BFS traversal", async () => {
    await sdk.trigger("mem::graph-extract", { observations: [testObs] });

    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    const fileNode = nodes.find((n) => n.name === "src/index.ts")!;

    const result = (await sdk.trigger("mem::graph-query", {
      startNodeId: fileNode.id,
      maxDepth: 2,
    })) as GraphQueryResult;

    expect(result.nodes.length).toBeGreaterThanOrEqual(1);
    expect(result.edges.length).toBeGreaterThanOrEqual(1);
    expect(result.depth).toBe(2);
  });

  it("graph-stats returns counts by type", async () => {
    await sdk.trigger("mem::graph-extract", { observations: [testObs] });

    const result = (await sdk.trigger("mem::graph-stats", {})) as {
      totalNodes: number;
      totalEdges: number;
      nodesByType: Record<string, number>;
      edgesByType: Record<string, number>;
    };

    expect(result.totalNodes).toBe(2);
    expect(result.totalEdges).toBe(1);
    expect(result.nodesByType.file).toBe(1);
    expect(result.nodesByType.function).toBe(1);
    expect(result.edgesByType.uses).toBe(1);
  });

  it("graph-extract returns error for empty observations", async () => {
    const result = (await sdk.trigger("mem::graph-extract", {
      observations: [],
    })) as { success: boolean; error: string };

    expect(result.success).toBe(false);
    expect(result.error).toContain("No observations");
  });

  // #753: an unbounded {} body used to materialize every node+edge in
  // one payload, which exceeded the iii state response channel on
  // large corpora (11k+ nodes) and returned HTTP 500 "Invocation
  // stopped". The fix caps the page at DEFAULT_GRAPH_QUERY_LIMIT (500)
  // and surfaces totalNodes / totalEdges so callers know it was
  // truncated.
  it("caps an unbounded graph-query body to a default page and reports totals", async () => {
    // Seed a graph with more nodes than the default page size.
    const NODE_COUNT = 1200;
    for (let i = 0; i < NODE_COUNT; i++) {
      const node: GraphNode = {
        id: `n_${i.toString().padStart(4, "0")}`,
        type: "concept",
        name: `node-${i}`,
        properties: {},
        firstSeen: "2026-01-01T00:00:00Z",
        lastSeen: "2026-01-01T00:00:00Z",
        observationCount: 1,
      } as GraphNode;
      await kv.set("mem:graph:nodes", node.id, node);
    }
    // A few edges among the first 50 nodes so high-degree ranking has
    // something to grade.
    for (let i = 0; i < 50; i++) {
      const edge: GraphEdge = {
        id: `e_${i}`,
        type: "related_to",
        sourceNodeId: `n_${i.toString().padStart(4, "0")}`,
        targetNodeId: `n_${((i + 1) % 50).toString().padStart(4, "0")}`,
        weight: 1,
        evidence: [],
        firstSeen: "2026-01-01T00:00:00Z",
        lastSeen: "2026-01-01T00:00:00Z",
      } as GraphEdge;
      await kv.set("mem:graph:edges", edge.id, edge);
    }

    // Post-#814 the empty-body path reads the snapshot exclusively.
    // Backfill the snapshot from the seeded data first.
    await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

    const unbounded = (await sdk.trigger(
      "mem::graph-query",
      {},
    )) as GraphQueryResult;

    expect(unbounded.totalNodes).toBe(NODE_COUNT);
    expect(unbounded.nodes.length).toBe(500);
    expect(unbounded.truncated).toBe(true);
    expect(unbounded.limit).toBe(500);
    expect(unbounded.offset).toBe(0);
    // The 50 connected nodes should be on the first page since the
    // default ranks by degree.
    const connectedOnPage = unbounded.nodes.filter((n) => /^n_00[0-4]\d$/.test(n.id));
    expect(connectedOnPage.length).toBe(50);
  });

  it("honors limit and offset for paged graph-query traversal", async () => {
    for (let i = 0; i < 50; i++) {
      const node: GraphNode = {
        id: `p_${i.toString().padStart(3, "0")}`,
        type: "concept",
        name: `node-${i}`,
        properties: {},
        firstSeen: "2026-01-01T00:00:00Z",
        lastSeen: "2026-01-01T00:00:00Z",
        observationCount: 1,
      } as GraphNode;
      await kv.set("mem:graph:nodes", node.id, node);
    }

    await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

    const page1 = (await sdk.trigger("mem::graph-query", {
      limit: 10,
      offset: 0,
    })) as GraphQueryResult;
    const page2 = (await sdk.trigger("mem::graph-query", {
      limit: 10,
      offset: 10,
    })) as GraphQueryResult;

    expect(page1.nodes.length).toBe(10);
    expect(page2.nodes.length).toBe(10);
    expect(page1.totalNodes).toBe(50);
    expect(page2.totalNodes).toBe(50);
    expect(page1.truncated).toBe(true);
    // The two pages must not overlap.
    const overlap = page1.nodes.filter((n) =>
      page2.nodes.some((p) => p.id === n.id),
    );
    expect(overlap.length).toBe(0);
  });

  it("clamps an explicit limit above the cap to the cap value", async () => {
    for (let i = 0; i < 10; i++) {
      await kv.set("mem:graph:nodes", `c_${i}`, {
        id: `c_${i}`,
        type: "concept",
        name: `n-${i}`,
        properties: {},
        firstSeen: "2026-01-01T00:00:00Z",
        lastSeen: "2026-01-01T00:00:00Z",
        observationCount: 1,
      });
    }

    await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

    const huge = (await sdk.trigger("mem::graph-query", {
      limit: 999999,
    })) as GraphQueryResult;
    expect(huge.limit).toBeLessThanOrEqual(5000);
    expect(huge.nodes.length).toBe(10);
    expect(huge.truncated).toBe(false);
  });

  it("paginate excludes edges whose endpoints fall outside the page", async () => {
    for (let i = 0; i < 60; i++) {
      await kv.set("mem:graph:nodes", `x_${i.toString().padStart(3, "0")}`, {
        id: `x_${i.toString().padStart(3, "0")}`,
        type: "concept",
        name: `n-${i}`,
        properties: {},
        firstSeen: "2026-01-01T00:00:00Z",
        lastSeen: "2026-01-01T00:00:00Z",
        observationCount: 1,
      });
    }
    // Make the first 10 nodes a tightly connected cluster so they
    // rank highest by degree and land on the page deterministically.
    for (let i = 0; i < 10; i++) {
      const next = (i + 1) % 10;
      await kv.set("mem:graph:edges", `cluster_${i}`, {
        id: `cluster_${i}`,
        type: "related_to",
        sourceNodeId: `x_${i.toString().padStart(3, "0")}`,
        targetNodeId: `x_${next.toString().padStart(3, "0")}`,
        weight: 1,
        evidence: [],
        firstSeen: "2026-01-01T00:00:00Z",
        lastSeen: "2026-01-01T00:00:00Z",
      });
    }
    // Cross-page edge: source in the high-degree cluster (on page),
    // target is an isolated node (degree 1; cluster nodes have
    // degree 2 so the target ranks below the cap).
    await kv.set("mem:graph:edges", "cross", {
      id: "cross",
      type: "related_to",
      sourceNodeId: "x_005",
      targetNodeId: "x_055",
      weight: 1,
      evidence: [],
      firstSeen: "2026-01-01T00:00:00Z",
      lastSeen: "2026-01-01T00:00:00Z",
    });

    await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

    const page = (await sdk.trigger("mem::graph-query", {
      limit: 10,
      offset: 0,
    })) as GraphQueryResult;
    // The cross-page edge should not appear in the page response —
    // otherwise the viewer renders a dangling line to a node it
    // doesn't have.
    expect(page.edges.find((e) => e.id === "cross")).toBeUndefined();
    // Cluster edges among page nodes ARE present.
    expect(page.edges.filter((e) => e.id.startsWith("cluster_")).length).toBe(10);
    // totalEdges counts every edge in the full result universe.
    expect(page.totalEdges).toBe(11);

    const inventoryIds: string[] = [];
    const inventoryRevisions = new Set<string>();
    for (let edgeOffset = 0; edgeOffset < 11; edgeOffset += 4) {
      const inventoryPage = (await sdk.trigger("mem::graph-query", {
        project: "*",
        limit: 1,
        offset: 0,
        edgeLimit: 4,
        edgeOffset,
      })) as GraphQueryResult & { edgeInventory?: GraphEdge[] };
      expect(inventoryPage.edgeInventoryExact).toBe(true);
      expect(inventoryPage.edgeLimit).toBe(4);
      expect(inventoryPage.edgeOffset).toBe(edgeOffset);
      expect(inventoryPage.edgeInventoryRevision).toBeTruthy();
      inventoryRevisions.add(inventoryPage.edgeInventoryRevision!);
      inventoryIds.push(...(inventoryPage.edgeInventory ?? []).map((edge) => edge.id));
    }
    expect(new Set(inventoryIds).size).toBe(11);
    expect(inventoryIds).toHaveLength(11);
    expect(inventoryIds).toContain("cross");
    expect(inventoryRevisions.size).toBe(1);
  });

  it("marks an opted-in edge inventory inexact when the query index is dirty", async () => {
    await kv.set("mem:graph:nodes", "gn_a", {
      id: "gn_a",
      type: "concept",
      name: "A",
      project: "/project-a",
      properties: {},
      sourceObservationIds: ["obs_a"],
      sourceSessionIds: ["ses_a"],
      createdAt: "2026-02-01T10:00:00Z",
    } satisfies GraphNode);
    await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });
    const manifest = await kv.get<Record<string, unknown>>(
      "mem:graph:query-manifest",
      "current",
    );
    await kv.set("mem:graph:query-manifest", "current", {
      ...manifest,
      dirty: true,
    });

    const result = await sdk.trigger("mem::graph-query", {
      project: "*",
      edgeLimit: 10,
      edgeOffset: 0,
    }) as GraphQueryResult;
    expect(result).toMatchObject({
      fromSnapshot: true,
      edgeInventory: [],
      edgeInventoryExact: false,
      edgeLimit: 10,
      edgeOffset: 0,
    });
    expect(result.warning).toContain("exact graph query index is temporarily unavailable");
  });

  // #814: precomputed snapshot path. The viewer-tab default-cap query
  // and graph-stats both have to work at 75K-node scale where the
  // full kv.list enumeration exceeds the iii invocation budget.
  describe("snapshot cache (#814)", () => {
    async function seed(nodeCount: number, edgeCount: number) {
      for (let i = 0; i < nodeCount; i++) {
        await kv.set("mem:graph:nodes", `n_${i}`, {
          id: `n_${i}`,
          type: i % 3 === 0 ? "file" : "function",
          name: `node-${i}`,
          properties: {},
          sourceObservationIds: [`obs_${i}`],
          firstSeen: "2026-01-01T00:00:00Z",
          lastSeen: "2026-01-01T00:00:00Z",
          observationCount: 1,
          stale: false,
        });
      }
      for (let i = 0; i < edgeCount; i++) {
        const src = `n_${i % nodeCount}`;
        const dst = `n_${(i + 1) % nodeCount}`;
        await kv.set("mem:graph:edges", `e_${i}`, {
          id: `e_${i}`,
          type: i % 2 === 0 ? "uses" : "imports",
          sourceNodeId: src,
          targetNodeId: dst,
          weight: 1,
          evidence: [],
          sourceObservationIds: [`obs_${i}`],
          firstSeen: "2026-01-01T00:00:00Z",
          lastSeen: "2026-01-01T00:00:00Z",
          stale: false,
        });
      }
    }

    async function seedProject(nodeCount: number, project = "/large") {
      for (let i = 0; i < nodeCount; i++) {
        await kv.set("mem:graph:nodes", `pn_${i}`, {
          id: `pn_${i}`,
          type: "concept",
          name: `project-node-${i}`,
          project,
          properties: { project, ordinal: String(i) },
          sourceObservationIds: [`obs_${i}`],
          sourceSessionIds: [`ses_${i}`],
          createdAt: `2026-01-01T00:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
          stale: false,
        } satisfies GraphNode);
      }
    }

    it("snapshot-rebuild persists top-degree subgraph + aggregate stats", async () => {
      await seed(50, 100);
      const result = (await sdk.trigger("mem::graph-snapshot-rebuild", { force: true })) as {
        success: boolean;
        totalNodes: number;
        totalEdges: number;
        topNodes: number;
        topEdges: number;
      };
      expect(result.success).toBe(true);
      expect(result.totalNodes).toBe(50);
      expect(result.totalEdges).toBe(100);
      // 50 nodes is below the SNAPSHOT_TOP_NODES cap, so every node
      // lands in the snapshot.
      expect(result.topNodes).toBe(50);

      const snap = await kv.get<{
        version: number;
        topNodes: unknown[];
        stats: { totalNodes: number; nodesByType: Record<string, number> };
      }>("mem:graph:snapshot", "current");
      expect(snap).not.toBeNull();
      expect(snap!.version).toBe(1);
      expect(snap!.stats.totalNodes).toBe(50);
      // nodesByType reflects every type seen.
      expect(snap!.stats.nodesByType["file"]).toBeGreaterThan(0);
      expect(snap!.stats.nodesByType["function"]).toBeGreaterThan(0);
    });

    it("rebuild restores project-scoped canonical lookup for manual upsert", async () => {
      const createdAt = "2026-01-01T00:00:00Z";
      await kv.set("mem:graph:nodes", "gn_existing", {
        id: "gn_existing",
        type: "file",
        name: "src/canonical.ts",
        project: "/app",
        properties: { project: "/app" },
        sourceObservationIds: ["obs_old"],
        sourceSessionIds: ["ses_old"],
        createdAt,
        stale: false,
      } satisfies GraphNode);
      await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });
      await kv.set("mem:sessions", "ses_new", {
        id: "ses_new",
        project: "/app",
        cwd: "/app",
        startedAt: createdAt,
        status: "completed",
        observationCount: 1,
      });
      await kv.set("mem:obs:ses_new", "obs_new", {
        ...testObs,
        id: "obs_new",
        sessionId: "ses_new",
      });

      const result = (await sdk.trigger("mem::graph-upsert", {
        project: "/app",
        sources: [{ sessionId: "ses_new", observationIds: ["obs_new"] }],
        nodes: [{ key: "canonical", type: "file", name: "src/canonical.ts" }],
      })) as { success: boolean; nodesCreated: number; nodesMerged: number };

      expect(result).toMatchObject({ success: true, nodesCreated: 0, nodesMerged: 1 });
      const nodes = await kv.list<GraphNode>("mem:graph:nodes");
      expect(nodes).toHaveLength(1);
      expect(nodes[0].sourceObservationIds).toEqual(["obs_old", "obs_new"]);
    });

    it("graph-query empty-body branch serves from snapshot once it exists", async () => {
      await seed(20, 30);
      await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

      const result = (await sdk.trigger("mem::graph-query", {})) as GraphQueryResult;
      expect(result.fromSnapshot).toBe(true);
      expect(result.totalNodes).toBe(20);
      expect(result.totalEdges).toBe(30);
    });

    it("graph-query nodeType filter respects snapshot type counts", async () => {
      await seed(30, 0);
      await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

      const fileQuery = (await sdk.trigger("mem::graph-query", {
        nodeType: "file",
      })) as GraphQueryResult;
      expect(fileQuery.fromSnapshot).toBe(true);
      // 30 nodes, every 3rd is "file" → 10 files.
      expect(fileQuery.totalNodes).toBe(10);
      for (const n of fileQuery.nodes) {
        expect(n.type).toBe("file");
      }
    });

    it("project query pages beyond 500 from shards without graph enumeration", async () => {
      await seedProject(1201);
      await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });
      let listCalls = 0;
      const baseList = kv.list;
      kv.list = async <T,>(scope: string): Promise<T[]> => {
        if (scope !== "mem:archive:states") listCalls += 1;
        return baseList.call(kv, scope) as Promise<T[]>;
      };

      const page = (await sdk.trigger("mem::graph-query", {
        project: "/large",
        limit: 500,
        offset: 1000,
      })) as GraphQueryResult;
      expect(page).toMatchObject({
        fromIndex: true,
        totalNodes: 1201,
        limit: 500,
        offset: 1000,
        truncated: false,
      });
      expect(page.nodes).toHaveLength(201);

      const searched = (await sdk.trigger("mem::graph-query", {
        project: "/large",
        query: "project-node-1199",
      })) as GraphQueryResult;
      expect(searched.fromIndex).toBe(true);
      expect(searched.nodes.map((node) => node.id)).toEqual(["pn_1199"]);
      expect(listCalls).toBe(0);
    });

    it("missing query index falls back without bootstrapping from canonical scopes", async () => {
      await seedProject(40, "/missing-index");
      await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });
      await kv.delete("mem:graph:query-manifest", "current");
      let listCalls = 0;
      const baseList = kv.list;
      kv.list = async <T,>(scope: string): Promise<T[]> => {
        if (scope !== "mem:archive:states") listCalls += 1;
        return baseList.call(kv, scope) as Promise<T[]>;
      };

      const result = (await sdk.trigger("mem::graph-query", {
        project: "/missing-index",
        query: "project-node-3",
      })) as GraphQueryResult;
      expect(result.fromSnapshot).toBe(true);
      expect(result.fromIndex).toBeUndefined();
      expect(result.queryIndexRebuilt).toBeUndefined();
      expect(result.nodes.map((node) => node.id)).toContain("pn_3");
      expect(result.warning).toMatch(/without enumerating canonical graph state/);
      expect(listCalls).toBe(0);
    });

    it("indexed BFS uses adjacency shards and preserves bounded traversal", async () => {
      await seed(12, 11);
      await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });
      let listCalls = 0;
      const baseList = kv.list;
      kv.list = async <T,>(scope: string): Promise<T[]> => {
        if (scope !== "mem:archive:states") listCalls += 1;
        return baseList.call(kv, scope) as Promise<T[]>;
      };
      const walked = (await sdk.trigger("mem::graph-query", {
        project: "*",
        startNodeId: "n_0",
        maxDepth: 2,
      })) as GraphQueryResult;
      expect(walked.fromIndex).toBe(true);
      expect(walked.nodes.map((node) => node.id)).toEqual(["n_0", "n_1", "n_2"]);
      expect(walked.edges).toHaveLength(2);
      expect(listCalls).toBe(0);
    });

    it("dirty query index falls back to the bounded snapshot without enumeration", async () => {
      await seedProject(40, "/dirty-index");
      await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });
      const snapshot = await kv.get<GraphSnapshot>("mem:graph:snapshot", "current");
      expect(snapshot).not.toBeNull();
      await kv.set("mem:graph:snapshot", "current", {
        ...snapshot!,
        dirty: true,
      });
      const manifest = await kv.get<Record<string, unknown>>(
        "mem:graph:query-manifest",
        "current",
      );
      expect(manifest).not.toBeNull();
      await kv.set("mem:graph:query-manifest", "current", {
        ...manifest!,
        dirty: true,
      });
      let listCalls = 0;
      const baseList = kv.list;
      kv.list = async <T,>(scope: string): Promise<T[]> => {
        if (scope !== "mem:archive:states") listCalls += 1;
        return baseList.call(kv, scope) as Promise<T[]>;
      };

      const result = (await sdk.trigger("mem::graph-query", {
        project: "/dirty-index",
        query: "project-node-3",
      })) as GraphQueryResult;

      expect(result.fromSnapshot).toBe(true);
      expect(result.nodes.map((node) => node.id)).toContain("pn_3");
      expect(result.warning).toMatch(/without enumerating canonical graph state/);
      expect(listCalls).toBe(0);
    });

    it("missing snapshot refuses canonical graph enumeration", async () => {
      await seedProject(5, "/legacy-query");
      let listCalls = 0;
      const baseList = kv.list;
      kv.list = async <T,>(scope: string): Promise<T[]> => {
        if (scope !== "mem:archive:states") listCalls += 1;
        return baseList.call(kv, scope) as Promise<T[]>;
      };

      const result = (await sdk.trigger("mem::graph-query", {
        project: "/legacy-query",
        query: "project-node",
      })) as GraphQueryResult;

      expect(result).toMatchObject({
        nodes: [],
        edges: [],
        totalNodes: 0,
        totalEdges: 0,
      });
      expect(result.warning).toMatch(/canonical graph enumeration/);
      expect(listCalls).toBe(0);
    });

    it("graph-stats returns from snapshot when not dirty", async () => {
      await seed(15, 25);
      await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

      const stats = (await sdk.trigger("mem::graph-stats", {})) as {
        totalNodes: number;
        totalEdges: number;
        fromSnapshot: boolean;
      };
      expect(stats.fromSnapshot).toBe(true);
      expect(stats.totalNodes).toBe(15);
      expect(stats.totalEdges).toBe(25);
    });

    it("graph-extract updates snapshot inline (no kv.list, dirty stays false)", async () => {
      // Post-#814 v2 the snapshot is updated incrementally on every
      // extract — no dirty flag bounces. Test asserts that after an
      // extract the snapshot reflects the new nodes/edges.
      await sdk.trigger("mem::graph-extract", { observations: [testObs] });

      const snap = await kv.get<{
        dirty: boolean;
        stats: { totalNodes: number };
      }>("mem:graph:snapshot", "current");
      expect(snap?.dirty).toBe(false);
      // testObs produces 2 nodes (src/index.ts, main) + 1 edge.
      expect(snap?.stats.totalNodes).toBeGreaterThanOrEqual(1);
    });

    it("graph-extract maintains name-index for O(1) dedup on re-extract", async () => {
      // First extract creates nodes.
      await sdk.trigger("mem::graph-extract", { observations: [testObs] });
      const nameIndex = await kv.get<string>(
        "mem:graph:name-index",
        "file|src/index.ts",
      );
      expect(typeof nameIndex).toBe("string");

      // Re-extract the same observation. With name-index lookup the
      // existing node merges; no duplicates.
      await sdk.trigger("mem::graph-extract", { observations: [testObs] });
      const nodes = await kv.list<{ name: string; type: string }>(
        "mem:graph:nodes",
      );
      const fileNodes = nodes.filter(
        (n) => n.name === "src/index.ts" && n.type === "file",
      );
      expect(fileNodes.length).toBe(1);
    });

    it("graph-stats reports unknown counts for legacy rows without a ready index or snapshot", async () => {
      // Seed nodes but never rebuild the snapshot — simulates a legacy
      // corpus on a post-#814 upgrade.
      await seed(5, 5);

      const stats = (await sdk.trigger("mem::graph-stats", {})) as {
        totalNodes: number | null;
        totalEdges: number | null;
        fromSnapshot: boolean;
        warning?: string;
      };
      expect(stats).toMatchObject({ totalNodes: null, totalEdges: null, fromSnapshot: false, fromIndex: false, available: false, coverage: "unknown" });
      expect(stats.warning).toMatch(/graph-index status/);
    });

    it("graph-reset clears state and writes empty snapshot", async () => {
      await sdk.trigger("mem::graph-extract", { observations: [testObs] });
      const result = (await sdk.trigger("mem::graph-reset", {})) as {
        success: boolean;
        cleared: Record<string, number>;
      };
      expect(result.success).toBe(true);

      const snap = await (await pinGraphState(kv as never)).get<{
        stats: { totalNodes: number };
      }>("mem:graph:snapshot", "current");
      expect(snap?.stats.totalNodes).toBe(0);
    });

    it("keeps routine session forget available after an empty graph reset", async () => {
      registerRememberFunction(sdk as never, kv as never);
      await kv.set("mem:sessions", "ses_after_reset", {
        id: "ses_after_reset",
        project: "/reset",
        cwd: "/reset",
        startedAt: "2026-02-01T00:00:00Z",
        status: "completed",
        observationCount: 1,
      });
      await kv.set("mem:obs:ses_after_reset", "obs_after_reset", {
        id: "obs_after_reset",
        sessionId: "ses_after_reset",
        timestamp: "2026-02-01T00:00:01Z",
        raw: {},
      });
      await sdk.trigger("mem::graph-reset", {});

      const forgotten = await sdk.trigger("mem::forget", {
        sessionId: "ses_after_reset",
      }) as Record<string, unknown>;
      expect(forgotten).toMatchObject({
        success: true,
        deleted: 2,
        graphNodesDeleted: 0,
        graphEdgesDeleted: 0,
      });
      expect(await kv.get("mem:sessions", "ses_after_reset")).toBeNull();
      expect(await kv.get("mem:obs:ses_after_reset", "obs_after_reset")).toBeNull();
    });

    it("graph-reset writes empty snapshot; legacy rows stay as orphans (#825)", async () => {
      await sdk.trigger("mem::graph-extract", { observations: [testObs] });
      // Index entries exist after the extract.
      const nameBefore = await kv.get(
        "mem:graph:name-index",
        "file|src/index.ts",
      );
      expect(nameBefore).not.toBeNull();

      await sdk.trigger("mem::graph-reset", {});

      // Post-#825: reset is enumeration-free. It writes an empty
      // snapshot; the legacy index rows remain on disk as orphans
      // but are never read by any post-#816 code path (hot path
      // reads only the snapshot, which is now empty). Asserting the
      // visible behavior: snapshot empty, hot path returns empty.
      const snap = await (await pinGraphState(kv as never)).get<{
        stats: { totalNodes: number; totalEdges: number };
      }>("mem:graph:snapshot", "current");
      expect(snap?.stats.totalNodes).toBe(0);
      expect(snap?.stats.totalEdges).toBe(0);
    });

    it("reset barrier hides pre-reset rows from project and cross-project queries and rebuild", async () => {
      await kv.set("mem:sessions", "ses_reset", {
        id: "ses_reset",
        project: "/reset",
        cwd: "/reset",
        startedAt: "2026-01-01T00:00:00Z",
        status: "completed",
        observationCount: 1,
      });
      await kv.set("mem:obs:ses_reset", "obs_reset", {
        ...testObs,
        id: "obs_reset",
        sessionId: "ses_reset",
      });
      const before = (await sdk.trigger("mem::graph-upsert", {
        project: "/reset",
        sources: [{ sessionId: "ses_reset", observationIds: ["obs_reset"] }],
        nodes: [{ key: "old", type: "decision", name: "Reset decision" }],
      })) as { success: boolean; nodeIds: Record<string, string> };
      expect(before.success).toBe(true);
      const oldNode = await kv.get<GraphNode>(
        "mem:graph:nodes",
        before.nodeIds.old,
      );
      expect(oldNode).not.toBeNull();
      await kv.set("mem:graph:nodes", before.nodeIds.old, {
        ...oldNode!,
        createdAt: "2026-01-01T00:00:00Z",
      });

      await sdk.trigger("mem::graph-reset", {});
      const projectQuery = (await sdk.trigger("mem::graph-query", {
        project: "/reset",
      })) as GraphQueryResult;
      const crossProjectQuery = (await sdk.trigger("mem::graph-query", {
        project: "*",
      })) as GraphQueryResult;
      expect(projectQuery).toMatchObject({ totalNodes: 0, totalEdges: 0 });
      expect(crossProjectQuery).toMatchObject({ totalNodes: 0, totalEdges: 0 });

      const rebuilt = (await sdk.trigger("mem::graph-snapshot-rebuild", {
        force: true,
      })) as { success: boolean; totalNodes: number; totalEdges: number };
      expect(rebuilt).toMatchObject({ success: true, totalNodes: 0, totalEdges: 0 });
      const active = await pinGraphState(kv as never);
      expect(await getGraphGeneration(active)).toMatch(/^[0-9a-f-]{36}$/);
      const rebuiltSnapshot = await active.get<{ stats: { totalNodes: number } }>(
        "mem:graph:snapshot",
        "current",
      );
      expect(rebuiltSnapshot?.stats.totalNodes).toBe(0);

      const purgeAfterReset = (await sdk.trigger("mem::graph-project-purge", {
        project: "/reset",
        nodeIds: [],
        edgeIds: [],
        reason: "must not enumerate hidden pre-reset rows",
      })) as { success: boolean; error: string };
      expect(purgeAfterReset.success).toBe(false);
      expect(purgeAfterReset.error).toMatch(/unavailable after a logical reset/);

      const after = (await sdk.trigger("mem::graph-upsert", {
        project: "/reset",
        sources: [{ sessionId: "ses_reset", observationIds: ["obs_reset"] }],
        nodes: [{ key: "new", type: "decision", name: "Reset decision" }],
      })) as { success: boolean; nodeIds: Record<string, string> };
      expect(after.success).toBe(true);
      expect(after.nodeIds.new).not.toBe(before.nodeIds.old);
      const visible = (await sdk.trigger("mem::graph-query", {
        project: "/reset",
      })) as GraphQueryResult;
      expect(visible.nodes.map((node) => node.id)).toEqual([after.nodeIds.new]);
      expect((await kv.list<GraphNode>("mem:graph:nodes")).map(node => node.id)).toEqual([before.nodeIds.old]);
      expect((await active.list<GraphNode>("mem:graph:nodes")).map(node => node.id)).toEqual([after.nodeIds.new]);
    });
  });

  it("automatic scoped extraction merges case-only semantic node variants", async () => {
    const firstObs = {
      ...testObs,
      id: "obs_case_1",
      sessionId: "ses_case_1",
      narrative: "Qwen is the selected local model",
    };
    const secondObs = {
      ...testObs,
      id: "obs_case_2",
      sessionId: "ses_case_2",
      narrative: "QWEN completed the bounded task",
    };
    for (const [sessionId, observation] of [
      ["ses_case_1", firstObs],
      ["ses_case_2", secondObs],
    ] as const) {
      await kv.set("mem:sessions", sessionId, {
        id: sessionId,
        project: "/project-a",
        cwd: "/project-a",
        startedAt: "2026-02-01T10:00:00Z",
        status: "completed",
        observationCount: 1,
      });
      await kv.set(`mem:obs:${sessionId}`, observation.id, observation);
    }
    await kv.set("mem:graph:nodes", "gn_legacy_qwen", {
      id: "gn_legacy_qwen",
      type: "concept",
      name: "Qwen",
      project: "/project-a",
      properties: { project: "/project-a" },
      sourceObservationIds: [],
      sourceSessionIds: [],
      createdAt: "2026-01-01T00:00:00Z",
    } satisfies GraphNode);
    await kv.set(
      "mem:graph:name-index",
      `concept|${JSON.stringify(["/project-a", "Qwen"])}`,
      "gn_legacy_qwen",
    );
    mockProvider.compress
      .mockResolvedValueOnce(`<entities>
<entity key="qwen" type="concept" name="Qwen" source_observation_ids="obs_case_1"/>
</entities>
<relationships></relationships>`)
      .mockResolvedValueOnce(`<entities>
<entity key="qwen" type="concept" name="QWEN" source_observation_ids="obs_case_2"/>
</entities>
<relationships></relationships>`);

    await sdk.trigger("mem::graph-extract", {
      project: "/project-a",
      sessionId: "ses_case_1",
      observations: [firstObs],
    });
    await sdk.trigger("mem::graph-extract", {
      project: "/project-a",
      sessionId: "ses_case_2",
      observations: [secondObs],
    });

    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      id: "gn_legacy_qwen",
      name: "Qwen",
      project: "/project-a",
      sourceObservationIds: ["obs_case_1", "obs_case_2"],
      sourceSessionIds: ["ses_case_1", "ses_case_2"],
    });
  });

  // The hot query path must never enumerate canonical graph scopes. Only the
  // explicit snapshot rebuild endpoint may do so, behind its size guards.
  describe("bounded managed graph rebuild", () => {
    it("rebuilds more than 25K nodes through bounded pages without changing originals", async () => {
      const rows = Array.from({ length: 25001 }, (_, i) => ({
        id: `paged_${i}`, type: "concept", name: `paged-${i}`, project: "memory", properties: {},
        sourceObservationIds: [`obs_${i}`], sourceSessionIds: ["session"],
        createdAt: "2026-01-01T00:00:00Z", stale: false,
      }));
      const base = mockKV();
      for (const row of rows) await base.set("mem:graph:nodes", row.id, row);
      let pages = 0;
      const pageKv = {
        ...base, usesManagedState: true,
        list: async (scope: string) => {
          if (["mem:graph:nodes", "mem:graph:edges"].includes(scope)) throw Error("unsafe full enumeration");
          return base.list(scope);
        },
        listPage: async (scope: string, offset: number) => {
          pages++;
          const source = scope === "mem:graph:nodes" ? rows : [];
          const page = source.slice(offset, offset + 128);
          return { entries: page.map(value => ({ key: value.id, value })), total: source.length,
            next_offset: offset + page.length < source.length ? offset + page.length : null };
        },
      };
      const localSdk = mockSdk();
      const set = vi.spyOn(pageKv, "set");
      registerGraphFunction(localSdk as never, pageKv as never, mockProvider as never);
      const result = await localSdk.trigger("mem::graph-snapshot-rebuild", {});
      expect(result).toMatchObject({ success: true, totalNodes: 25001, totalEdges: 0, enumeration: "paged" });
      expect(pages).toBe(197);
      expect(set.mock.calls.every(([scope]) => !["mem:graph:nodes", "mem:graph:edges"].includes(scope))).toBe(true);
      expect(await base.get("mem:graph:query-manifest", "current")).toMatchObject({ dirty: false, totalNodes: 25001 });
      const query = await localSdk.trigger("mem::graph-query", { project: "memory", queries: ["paged-25000"], limit: 10 });
      expect(query.warning).toBeUndefined();
      expect(query.fromSnapshot).not.toBe(true);
      expect(query.nodes.map((node: GraphNode) => node.id)).toContain("paged_25000");
    });

    it("keeps a partial rebuild visibly dirty and preserves canonical records", async () => {
      const base = mockKV();
      const node = { id: "n", type: "concept", name: "exact", project: "memory", properties: {}, sourceObservationIds: [], createdAt: "2026-01-01T00:00:00Z", stale: false };
      await base.set("mem:graph:query-manifest", "current", { version: 1, dirty: false });
      await base.set("mem:graph:nodes", "n", node);
      const pageKv = { ...base, usesManagedState: true,
        listPage: async (scope: string) => scope === "mem:graph:nodes" ? { entries: [{ key: "n", value: node }], total: 1, next_offset: null } : { entries: [], total: 0, next_offset: null },
        set: async (scope: string, key: string, value: unknown) => {
          if (scope === "mem:graph:query-documents") throw Error("derived write failed");
          return base.set(scope, key, value);
        },
      };
      const localSdk = mockSdk();
      registerGraphFunction(localSdk as never, pageKv as never, mockProvider as never);
      expect(await localSdk.trigger("mem::graph-snapshot-rebuild", {})).toMatchObject({ success: false, error: "derived write failed" });
      expect(await base.get("mem:graph:query-manifest", "current")).toMatchObject({ dirty: true });
      expect(await base.get("mem:graph:nodes", "n")).toEqual(node);
    });

    it("rejects a known oversized portable graph before requesting a whole scope", async () => {
      const base = mockKV();
      await base.set("mem:graph:snapshot", "current", { version: 1, stats: { totalNodes: 25001, totalEdges: 0 }, topNodes: [], topEdges: [], updatedAt: "2026-01-01T00:00:00Z" });
      const list = vi.fn().mockRejectedValue(Error("unsafe enumeration"));
      const localSdk = mockSdk();
      registerGraphFunction(localSdk as never, { ...base, list } as never, mockProvider as never);
      expect(await localSdk.trigger("mem::graph-snapshot-rebuild", { force: true })).toMatchObject({ success: false, tooLarge: true });
      expect(list).not.toHaveBeenCalled();
    });

    it("refuses changed totals before writing derived records", async () => {
      const base = mockKV();
      const pageKv = { ...base, usesManagedState: true, listPage: vi.fn()
        .mockResolvedValueOnce({ entries: [{ key: "n", value: { id: "n" } }], total: 2, next_offset: 1 })
        .mockResolvedValueOnce({ entries: [{ key: "m", value: { id: "m" } }], total: 3, next_offset: 2 }) };
      const set = vi.spyOn(pageKv, "set");
      const localSdk = mockSdk();
      registerGraphFunction(localSdk as never, pageKv as never, mockProvider as never);
      expect(await localSdk.trigger("mem::graph-snapshot-rebuild", {})).toMatchObject({ success: false, error: expect.stringMatching(/changed/) });
      expect(set).not.toHaveBeenCalled();
    });
  });

  describe("budget + tooLarge guards (#814 v2)", () => {
    it("graph-query startNodeId refuses enumeration when no index exists", async () => {
      const base = mockKV();
      let listCalls = 0;
      const guarded = {
        ...base,
        list: async <T>(scope: string): Promise<T[]> => {
          if (scope !== "mem:archive:states") listCalls += 1;
          return base.list<T>(scope);
        },
      };
      const localSdk = mockSdk();
      registerGraphFunction(
        localSdk as never,
        guarded as never,
        mockProvider as never,
      );

      const result = (await localSdk.trigger("mem::graph-query", {
        startNodeId: "n_missing",
      })) as GraphQueryResult;

      expect(result.warning).toBeTruthy();
      expect(result.warning).toMatch(/enumeration/i);
      expect(result.nodes).toEqual([]);
      expect(listCalls).toBe(0);
    });

    it("graph-snapshot-rebuild refuses corpora past REBUILD_SAFE_NODE_CEILING", async () => {
      // Direct-poke the mock store with > 25K node values so kv.list
      // returns them without paying the per-set cost. Each node only
      // needs id/type/name/stale=false for the rebuild path.
      const localKv = mockKV();
      // Walk the implementation detail: mockKV stores entries in a
      // Map under the scope key. Push directly to that map via the
      // public `set` API in a tight loop.
      const COUNT = 25001;
      const sets: Array<Promise<unknown>> = [];
      for (let i = 0; i < COUNT; i++) {
        sets.push(
          localKv.set("mem:graph:nodes", `bn_${i}`, {
            id: `bn_${i}`,
            type: "concept",
            name: `bulk-${i}`,
            properties: {},
            sourceObservationIds: [],
            createdAt: "2026-01-01T00:00:00Z",
            stale: false,
          }),
        );
      }
      await Promise.all(sets);

      const localSdk = mockSdk();
      registerGraphFunction(localSdk as never, localKv as never, mockProvider as never);

      const result = (await localSdk.trigger(
        "mem::graph-snapshot-rebuild",
        { force: true },
      )) as { success: boolean; tooLarge?: boolean; totalNodes?: number };
      expect(result.success).toBe(false);
      expect(result.tooLarge).toBe(true);
      expect(result.totalNodes).toBeGreaterThanOrEqual(25001);
    });

    // #825: new pre-flight refusal when no snapshot exists (signals
    // legacy corpus that would crash on kv.list). force=true bypasses.
    it("graph-snapshot-rebuild refuses on legacy corpus (no snapshot) without force", async () => {
      const localKv = mockKV();
      // Seed nodes but never persist a snapshot → simulates a corpus
      // built on a pre-#814 agentmemory.
      await localKv.set("mem:graph:nodes", "legacy_n", {
        id: "legacy_n",
        type: "concept",
        name: "legacy",
        properties: {},
        sourceObservationIds: [],
        createdAt: "2026-01-01T00:00:00Z",
        stale: false,
      });
      const localSdk = mockSdk();
      registerGraphFunction(localSdk as never, localKv as never, mockProvider as never);

      const result = (await localSdk.trigger(
        "mem::graph-snapshot-rebuild",
        {},
      )) as { success: boolean; legacyCorpus?: boolean; error?: string };
      expect(result.success).toBe(false);
      expect(result.legacyCorpus).toBe(true);
      expect(result.error).toMatch(/graph\/reset|force/);
    });

    it("graph-reset is enumeration-free (does not call kv.list)", async () => {
      // Wrap the mock kv.list with a counter; assert it stays at 0
      // across a full reset cycle.
      const localKv = mockKV();
      let listCalls = 0;
      const baseList = localKv.list;
      localKv.list = async <T,>(scope: string): Promise<T[]> => {
        listCalls += 1;
        return baseList.call(localKv, scope) as Promise<T[]>;
      };
      const localSdk = mockSdk();
      registerGraphFunction(localSdk as never, localKv as never, mockProvider as never);

      const result = (await localSdk.trigger("mem::graph-reset", {})) as {
        success: boolean;
      };
      expect(result.success).toBe(true);
      expect(listCalls).toBe(0);
    });
  });
});


it("preserves historical faults separately when direct extraction yields to a current hold", async () => {
  const sdk=mockSdk(),kv=mockKV();
  await kv.set("mem:sessions","ses_1",{id:"ses_1",project:"/project-a",status:"completed",semanticGraphThroughObservationId:"old",
    semanticGraphLastError:"local_qwen_transport_failed:ECONNREFUSED:127.0.0.1:8000"});
  await kv.set("mem:obs:ses_1","obs_1",testObs);
  const compress=vi.fn(async()=>{throw Error("local_qwen_deferred:background_held");});
  registerGraphFunction(sdk as never,kv as never,{name:"local-qwen",compress,summarize:vi.fn()} as never);
  const result=await sdk.trigger("mem::graph-extract",{project:"/project-a",sessionId:"ses_1",observations:[testObs]});
  expect(result).toMatchObject({semanticCompleted:false,processingCompleted:false});
  expect(await kv.get("mem:sessions","ses_1")).toMatchObject({semanticGraphStatus:"deferred",semanticGraphThroughObservationId:"old",
    semanticGraphLastError:"local_qwen_transport_failed:ECONNREFUSED:127.0.0.1:8000",semanticGraphDeferredReason:"local_qwen_deferred:background_held"});
});


describe("dot F6 canonical retirement boundaries",()=>{
 async function fixture(sourceName="Alpha"){
  const kv=mockKV(),sdk=mockSdk();registerGraphFunction(sdk as never,kv as never,mockProvider as never);
  for(const [sessionId,id]of [["original","original-obs"],["review","review-obs"]]){await kv.set("mem:sessions",sessionId,{id:sessionId,project:"/app",status:"completed"});await kv.set("mem:obs:"+sessionId,id,{...testObs,id,sessionId});}
  const sources=[{sessionId:"original",observationIds:["original-obs"]}];
  const input={project:"/app",sources,sharedSources:true,nodes:[{key:"a",type:"concept",name:sourceName},{key:"b",type:"concept",name:"Beta"}],edges:[{source:"a",target:"b",type:"related_to"}]};
  const created=await sdk.trigger("mem::graph-upsert",input);expect(created.success).toBe(true);
  const edge=(await kv.list<GraphEdge>("mem:graph:edges"))[0]!;
  const retirement=await sdk.trigger("mem::graph-provenance-reconcile",{action:"retire",project:"/app",reason:"relation rejected",targets:[{kind:"edge",id:edge.id,expectedUpdatedAt:edge.updatedAt??edge.createdAt,sources:[{sessionId:"review",observationIds:["review-obs"]}]}]});expect(retirement.success).toBe(true);
  return{kv,sdk,input,created,edge};
 }
 it.each(["exact","lowercase","nfkc","whitespace","alias","duplicate","redirect","mixed-exact"])("rejects %s retired relation before node writes",async kind=>{
  const f=await fixture(kind==="whitespace"?"Alpha Beta":"Alpha");
  if(kind==="redirect"){const prior=await f.kv.get<GraphNode>("mem:graph:nodes",f.created.nodeIds.a);await f.kv.set("mem:graph:nodes","duplicate-alpha",{...prior,id:"duplicate-alpha",name:"alpha"});await f.sdk.trigger("mem::graph-snapshot-rebuild",{force:true});}
  const name=kind==="exact"?"Alpha":kind==="nfkc"?"Ａｌｐｈａ":kind==="whitespace"?"alpha   beta":"alpha";
  const nodes=[{key:"alias-source",type:"concept",name,properties:{mustNotPersist:"yes"}},{key:"alias-target",type:"concept",name:"Beta"}];
  if(kind==="duplicate")nodes.unshift({key:"a",type:"concept",name:"Alpha",properties:{mustNotPersist:"yes"}});
  const request={...f.input,nodes,edges:[{source:"alias-source",target:"alias-target",type:"related_to"}]};
  if(kind==="mixed-exact")request.nodes.unshift({key:"exact",type:"concept",name:"Alpha",existingNodeId:f.created.nodeIds.a} as never);
  const beforeNodes=structuredClone(await f.kv.list("mem:graph:nodes")),beforeEdges=structuredClone(await f.kv.list("mem:graph:edges"));
  const set=vi.spyOn(f.kv,"set");expect(await f.sdk.trigger("mem::graph-upsert",request)).toMatchObject({success:false,error:expect.stringMatching(/review-retired|cannot share/)});expect(set).not.toHaveBeenCalled();expect(await f.kv.list("mem:graph:nodes")).toEqual(beforeNodes);expect(await f.kv.list("mem:graph:edges")).toEqual(beforeEdges);
 });
 it("explicit restore still permits canonical alias updates on the same edge",async()=>{
  const f=await fixture();const retired=(await f.kv.get<GraphEdge>("mem:graph:edges",f.edge.id))!;
  expect(await f.sdk.trigger("mem::graph-provenance-reconcile",{action:"restore",project:"/app",reason:"relation restored",targets:[{kind:"edge",id:retired.id,expectedUpdatedAt:retired.updatedAt??retired.createdAt,sources:[{sessionId:"review",observationIds:["review-obs"]}]}]})).toMatchObject({success:true});
  const result=await f.sdk.trigger("mem::graph-upsert",{...f.input,nodes:f.input.nodes.map(n=>({...n,name:n.name.toLowerCase()}))});expect(result.success).toBe(true);expect(await f.kv.list("mem:graph:edges")).toHaveLength(1);expect((await f.kv.list<GraphEdge>("mem:graph:edges"))[0]?.id).toBe(f.edge.id);
 });
 it.each(["shadowed-key","old-redirect","legacy-index","retirement-index-failure"])("preserves retirement for %s without any node writes",async mode=>{
  const f=await fixture();
  if(mode==="shadowed-key"){
   await f.kv.set("mem:graph:edges","prior-live-copy",{...f.edge,id:"prior-live-copy",stale:false,reviewRetirement:undefined});
   await f.kv.set("mem:graph:edge-key",`${f.edge.sourceNodeId}|${f.edge.targetNodeId}|${f.edge.type}`,"prior-live-copy");
   await f.sdk.trigger("mem::graph-snapshot-rebuild",{force:true});
  }
  if(mode==="old-redirect"){
   const original=(await f.kv.get<GraphNode>("mem:graph:nodes",f.created.nodeIds.a))!;
   await f.kv.set("mem:graph:nodes",original.id,{...original,stale:true,properties:{...original.properties,supersededBy:"current-alpha"}});
   await f.kv.set("mem:graph:nodes","current-alpha",{...original,id:"current-alpha",stale:false});
   await f.sdk.trigger("mem::graph-snapshot-rebuild",{force:true});
  }
  if(mode==="legacy-index"){
   const manifest=await f.kv.get<Record<string,unknown>>("mem:graph:query-manifest","current");
   await f.kv.set("mem:graph:query-manifest","current",{...manifest,reviewRetirementVersion:undefined});
  }
  if(mode==="retirement-index-failure"){
   const get=f.kv.get.bind(f.kv);vi.spyOn(f.kv,"get").mockImplementation(async(scope,key)=>{if(scope==="mem:graph:query-adjacency"&&key.startsWith("review-retired:"))throw Error("injected retirement index failure");return get(scope,key);});
  }
  const nodesBefore=structuredClone(await f.kv.list("mem:graph:nodes")),edgesBefore=structuredClone(await f.kv.list("mem:graph:edges"));const set=vi.spyOn(f.kv,"set");
  const request={...f.input,nodes:f.input.nodes.map(n=>({...n,name:n.name.toLowerCase(),properties:{mustNotPersist:"yes"}}))};
  expect(await f.sdk.trigger("mem::graph-upsert",request)).toMatchObject({success:false,error:expect.stringMatching(/review-retired|injected retirement index failure/)});
  expect(set).not.toHaveBeenCalled();expect(await f.kv.list("mem:graph:nodes")).toEqual(nodesBefore);expect(await f.kv.list("mem:graph:edges")).toEqual(edgesBefore);
 });

});
