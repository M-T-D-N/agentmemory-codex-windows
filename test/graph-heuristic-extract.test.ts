import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { loadConfig, loadFallbackConfig, detectLlmProviderKind, isAutoCompressEnabled, isConsolidationEnabled } from "../src/config.js";
import { registerWorkerGraph } from "../src/functions/local-qwen-graph-registration.js";
import { LocalQwenProvider } from "../src/providers/local-qwen.js";
import { LocalQwenDeferred } from "../src/providers/local-qwen-outcome.js";
import { createProvider } from "../src/providers/index.js";
import { createGraphIndexState } from "./helpers/graph-index-state.js";
import { mockSdk } from "./helpers/mocks.js";
import { readFileSync } from "node:fs";
import { extractGraphHeuristics, registerGraphFunction } from "../src/functions/graph.js";
import type { CompressedObservation } from "../src/types.js";

function obs(
  id: string,
  files: string[],
  concepts: string[],
): CompressedObservation {
  return {
    id,
    sessionId: "ses_1",
    timestamp: new Date().toISOString(),
    type: "file_edit",
    title: `obs ${id}`,
    facts: [],
    narrative: "",
    concepts,
    files,
    importance: 0.5,
  };
}

describe("extractGraphHeuristics", () => {
  it("builds file and concept nodes from structured fields", () => {
    const { nodes } = extractGraphHeuristics([
      obs("o1", ["src/auth.ts"], ["authentication", "jwt"]),
    ]);
    const byType = new Map(nodes.map((n) => [`${n.type}:${n.name}`, n]));
    expect(byType.has("file:src/auth.ts")).toBe(true);
    expect(byType.has("concept:authentication")).toBe(true);
    expect(byType.has("concept:jwt")).toBe(true);
  });

  it("links concepts to files and consecutive siblings as related_to", () => {
    const { nodes, edges } = extractGraphHeuristics([
      obs("o1", ["a.ts", "b.ts"], ["caching"]),
    ]);
    expect(edges.every((e) => e.type === "related_to")).toBe(true);
    const names = new Map(nodes.map((n) => [n.id, n.name]));
    const pairs = edges.map(
      (e) => `${names.get(e.sourceNodeId)}|${names.get(e.targetNodeId)}`,
    );
    expect(pairs).toContain("caching|a.ts");
    expect(pairs).toContain("caching|b.ts");
    expect(pairs).toContain("a.ts|b.ts");
  });

  it("merges repeated entities across observations instead of duplicating", () => {
    const { nodes } = extractGraphHeuristics([
      obs("o1", ["src/auth.ts"], []),
      obs("o2", ["src/auth.ts"], []),
    ]);
    expect(nodes).toHaveLength(1);
    expect(nodes[0].sourceObservationIds).toEqual(["o1", "o2"]);
  });

  it("dedupes case-insensitively and skips blank names", () => {
    const { nodes } = extractGraphHeuristics([
      obs("o1", [], ["JWT", "jwt", "  "]),
    ]);
    expect(nodes).toHaveLength(1);
  });

  it("caps edges per observation", () => {
    const many = obs(
      "o1",
      Array.from({ length: 10 }, (_, i) => `f${i}.ts`),
      Array.from({ length: 10 }, (_, i) => `c${i}`),
    );
    const { edges } = extractGraphHeuristics([many]);
    expect(edges.length).toBeLessThanOrEqual(12);
  });

  it("never emits self edges or duplicate pairs", () => {
    const { edges } = extractGraphHeuristics([
      obs("o1", ["a.ts"], ["a"]),
      obs("o2", ["a.ts"], ["a"]),
    ]);
    const seen = new Set<string>();
    for (const e of edges) {
      expect(e.sourceNodeId).not.toBe(e.targetNodeId);
      const key = [e.sourceNodeId, e.targetNodeId].sort().join("|");
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
  });
});

// The structural pass must run keyless: session end always fires
// mem::graph-extract, and the function itself gates only the LLM pass
// on the flag plus a real provider.
describe("keyless graph extraction wiring", () => {
  it("event::session::stopped fires graph-extract without the flag gate", () => {
    const events = readFileSync("src/triggers/events.ts", "utf-8");
    const stopped = events.slice(events.indexOf("event::session::stopped"));
    const fire = stopped.indexOf('fireVoid("mem::graph-extract"');
    expect(fire).toBeGreaterThan(-1);
    expect(stopped).toContain("let selected = compressed");
    expect(stopped).toContain("project: graphDispatch.session.project");
    expect(stopped).toContain("sessionId: graphDispatch.session.id");
  });

  it("graph functions register unconditionally so the trigger always resolves", () => {
    const index = readFileSync("src/index.ts", "utf-8");
    const reg = index.indexOf("registerGraphFunction(sdk, kv, graphProvider, graphPolicy)");
    expect(reg).toBeGreaterThan(-1);
    const before = index.slice(Math.max(0, reg - 200), reg);
    expect(before).not.toContain("isGraphExtractionEnabled()");
  });

  it.each([
    ["false", "fixture-model", undefined, 0],
    ["true", "fixture-noop", undefined, 0],
    ["true", "fixture-model", { kind: "unavailable" }, 0],
    ["true", "fixture-model", undefined, 1],
  ] as const)("mem::graph-extract keeps heuristics with flag %s / provider %s (fake)", async (enabled, name, policy, calls) => {
    vi.stubEnv("GRAPH_EXTRACTION_ENABLED", enabled);
    try {
      const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
      const data = new Map<string, Map<string, unknown>>();
      const kv = {
        get: async (scope: string, key: string) => data.get(scope)?.get(key) ?? null,
        set: async (scope: string, key: string, value: unknown) => {
          let entries = data.get(scope);
          if (!entries) data.set(scope, entries = new Map());
          entries.set(key, value);
          return value;
        },
        list: async (scope: string) => [...(data.get(scope)?.values() ?? [])],
      };
      const sdk = { registerFunction: (id: string, fn: (input: unknown) => Promise<unknown>) => handlers.set(id, fn) };
      const compress = vi.fn().mockResolvedValue("<entities></entities><relationships></relationships>");
      registerGraphFunction(sdk as never, kv as never, { name, compress } as never, policy);
      const result = await handlers.get("mem::graph-extract")!({
        observations: [obs("obs-synthetic-1", ["src/synthetic.ts"], [])],
      });
      expect(result).toMatchObject({ success: true, nodesAdded: 1 });
      expect(compress).toHaveBeenCalledTimes(calls);
      if (policy) expect(result).toMatchObject({ semanticStatus: "not_available" });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("worker graph registration", () => {
  const modelResult = '<entities><entity type="file" name="semantic.ts" source_observation_ids="synthetic-graph-source"/></entities><relationships></relationships>';
  const project = "fixture";
  const sessionId = "ses_1";
  const input = { project, sessionId, observations: [obs("synthetic-graph-source", [], [])] };

  async function seededState() {
    const { kv } = createGraphIndexState();
    await kv.set("mem:sessions", sessionId, { id: sessionId, project, status: "active", observationCount: 1 });
    for (const row of input.observations) await kv.set(`mem:obs:${sessionId}`, row.id, row);
    return kv;
  }

  beforeEach(() => {
    vi.stubEnv("AGENTMEMORY_PROVIDER", "local-qwen");
    vi.stubEnv("AGENTMEMORY_PROVIDER_CAPABILITIES", "graph");
    vi.stubEnv("AGENTMEMORY_LOCAL_QWEN_BASE_URL", "http://127.0.0.1:8000");
    vi.stubEnv("AGENTMEMORY_LOCAL_QWEN_COORDINATION_DIR", "synthetic-unused");
    vi.stubEnv("GRAPH_EXTRACTION_ENABLED", "true");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("routes only graph requests to the local transport even with conflicting cloud settings", async () => {
    vi.stubEnv("AGENTMEMORY_LLM_PROVIDER", "openai");
    vi.stubEnv("OPENAI_API_KEY", "synthetic-fixture");
    vi.stubEnv("AGENTMEMORY_ALLOW_AGENT_SDK", "true");
    vi.stubEnv("FALLBACK_PROVIDERS", "openai,agent-sdk");
    vi.stubEnv("AGENTMEMORY_AUTO_COMPRESS", "true");
    vi.stubEnv("CONSOLIDATION_ENABLED", "true");

    const general = createProvider(loadConfig().provider);
    expect(general.name).toBe("resilient(noop)");
    expect(loadFallbackConfig().providers).toEqual([]);
    expect(detectLlmProviderKind()).toBe("noop");
    expect(isAutoCompressEnabled()).toBe(false);
    expect(isConsolidationEnabled()).toBe(false);

    const graphCall = vi.spyOn(LocalQwenProvider.prototype, "compress").mockResolvedValue(modelResult);
    const sdk = mockSdk();
    const kv = await seededState();
    registerWorkerGraph(sdk as never, kv, general, new AbortController().signal);
    expect(await general.summarize("fixture", "summary")).toBe("");
    expect(graphCall).not.toHaveBeenCalled();
    expect(await sdk.trigger("mem::graph-extract", input)).toMatchObject({ success: true, semanticStatus: "completed" });
    expect(await kv.list("mem:graph:nodes")).toEqual([
      expect.objectContaining({ name: "semantic.ts", sourceObservationIds: ["synthetic-graph-source"] }),
    ]);
    expect(graphCall).toHaveBeenCalledTimes(1);
  });

  it.each([
    [new LocalQwenDeferred("foreground_deferred"), "foreground_deferred"],
    [new LocalQwenDeferred("cancelled"), "cancelled"],
    [new Error("synthetic transport failure"), "unknown"],
  ])("preserves the transport failure class without cloud fallback", async (error, status) => {
    const general = {name: "fixture", summarize: vi.fn(), compress: vi.fn()};
    vi.spyOn(LocalQwenProvider.prototype, "compress").mockRejectedValue(error);
    const sdk = mockSdk();
    registerWorkerGraph(sdk as never, await seededState(), general, new AbortController().signal);
    expect(await sdk.trigger("mem::graph-extract", input)).toMatchObject({ semanticStatus: status, nodesAdded: 0 });
    expect(general.compress).not.toHaveBeenCalled();
  });

  it.each(["", "graph,summarize", "summarize"])("refuses non-explicit or additional capabilities (%s)", capabilities => {
    vi.stubEnv("AGENTMEMORY_PROVIDER_CAPABILITIES", capabilities);
    const sdk = mockSdk();
    expect(() => registerWorkerGraph(sdk as never, createGraphIndexState().kv, createProvider(loadConfig().provider), new AbortController().signal))
      .toThrow("exactly the explicit graph capability");
    expect(sdk.fns.has("mem::graph-extract")).toBe(false);
  });

  it.each(["https://example.invalid", "http://name:synthetic@127.0.0.1", "http://[bad"])("rejects an unsafe endpoint before dispatch", baseUrl => {
    vi.stubEnv("AGENTMEMORY_LOCAL_QWEN_BASE_URL", baseUrl);
    const sdk = mockSdk();
    expect(() => registerWorkerGraph(sdk as never, createGraphIndexState().kv, createProvider(loadConfig().provider), new AbortController().signal))
      .toThrow(/^local_qwen_invalid_base_url: only credential-free loopback HTTP URLs are allowed$/);
    expect(sdk.fns.has("mem::graph-extract")).toBe(false);
  });

  it.each([["fixture-model", 1], ["noop", 0]] as const)("retains portable %s routing", async (name, calls) => {
    vi.stubEnv("AGENTMEMORY_PROVIDER", "");
    vi.stubEnv("AGENTMEMORY_LOCAL_QWEN_BASE_URL", "invalid");
    const general = { name, compress: vi.fn().mockResolvedValue(modelResult), summarize: vi.fn() };
    const sdk = mockSdk();
    registerWorkerGraph(sdk as never, await seededState(), general, new AbortController().signal);
    const result = await sdk.trigger("mem::graph-extract", input);
    expect(result).toMatchObject({ success: true });
    expect(result).not.toHaveProperty("semanticStatus");
    expect(general.compress).toHaveBeenCalledTimes(calls);
  });
});
