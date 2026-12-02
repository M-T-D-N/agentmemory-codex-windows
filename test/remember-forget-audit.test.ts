import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));


import { KV } from "../src/state/schema.js";
import { codexTextDigest } from "../src/replay/codex-match.js";
import { registerRememberFunction } from "../src/functions/remember.js";
import {
  getSearchIndex,
  setIndexPersistence,
} from "../src/functions/search.js";
import { memoryToObservation } from "../src/state/memory-utils.js";
import type { Memory } from "../src/types.js";

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  return {
    assertRecoveryImportAllowed: () => {},
    hasObservationRecovery: () => false,
    get: async <T>(scope: string, key: string): Promise<T | null> =>
      (store.get(scope)?.get(key) as T) ?? null,
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    },
    delete: async (scope: string, key: string): Promise<void> => {
      store.get(scope)?.delete(key);
    },
    listGroups: async () => [...store.keys()],
    list: async <T>(scope: string): Promise<T[]> => {
      const entries = store.get(scope);
      return entries ? (Array.from(entries.values()) as T[]) : [];
    },
  };
}

function mockSdk() {
  const functions = new Map<string, Function>();
  return {
    registerFunction: (id: string, handler: Function) => {
      functions.set(id, handler);
    },
    registerTrigger: () => {},
    trigger: async (input: { function_id: string; payload: unknown }) => {
      const fn = functions.get(input.function_id);
      if (!fn) throw new Error(`unknown fn ${input.function_id}`);
      return fn(input.payload);
    },
  };
}

describe("mem::forget audit coverage (issue #125)", () => {
  it("refuses partial forget of source-linked copies before touching data or graph provenance", async () => {
    const kv = mockKV(); const sdk = mockSdk(); registerRememberFunction(sdk as never, kv as never);
    const source = { version: 1, key: codexTextDigest("native"), nativeMessageId: "native", kind: "user", timestamp: "2026-09-13T00:00:01Z", textDigest: codexTextDigest("body"), ordinal: 3, byteOffset: 100 };
    const original = { id: "a", sessionId: "linked", project: "p", title: "prompt_submit", narrative: "body", timestamp: source.timestamp, codexSource: source };
    const alias = { ...original, id: "b", codexSource: { ...source, duplicateOfObservationId: "a" } };
    await kv.set("mem:sessions", "linked", { id: "linked", project: "p", observationCount: 2 });
    await kv.set("mem:obs:linked", "a", original); await kv.set("mem:obs:linked", "b", alias);
    await expect(sdk.trigger({ function_id: "mem::forget", payload: { project: "p", sessionId: "linked", observationIds: ["a"] } })).rejects.toThrow("all captures linked");
    expect(await kv.list("mem:obs:linked")).toEqual([original, alias]);
    expect(await kv.list("mem:codex:capture-exclusions")).toEqual([]);
    expect(await kv.list(`mem:audit:${new Date().toISOString().slice(0, 7)}`)).toEqual([]);
    await sdk.trigger({ function_id: "mem::forget", payload: { project: "p", sessionId: "linked", observationIds: ["a", "b"] } });
    expect(await kv.list("mem:obs:linked")).toEqual([]);
  });
  it("retains source exclusion before deletion and refuses deletion if that write fails", async () => {
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", "C:/native");
    try {
      const sdk = mockSdk(); const kv = mockKV(); registerRememberFunction(sdk as never, kv as never);
      await kv.set("mem:sessions", "native", { id: "native", project: "p", status: "active", observationCount: 1 });
      await kv.set("mem:obs:native", "native-o", { id: "native-o", sessionId: "native", title: "prompt_submit", narrative: "do not restore", timestamp: "2026-09-13T00:00:00Z" });
      const set = kv.set;
      kv.set = async (scope, key, data) => { if (scope === "mem:codex:capture-exclusions") throw Error("exclusion write failed"); return set(scope, key, data); };
      await expect(sdk.trigger({ function_id: "mem::forget", payload: { sessionId: "native", observationIds: ["native-o"] } })).rejects.toThrow("exclusion write failed");
      expect(await kv.get("mem:obs:native", "native-o")).not.toBeNull();
      kv.set = set;
      const remove = kv.delete;
      kv.delete = async (scope, key) => { if (scope === "mem:obs:native") throw Error("delete interrupted"); return remove(scope, key); };
      await expect(sdk.trigger({ function_id: "mem::forget", payload: { sessionId: "native", observationIds: ["native-o"] } })).rejects.toThrow("delete interrupted");
      const exclusions = await kv.list("mem:codex:capture-exclusions");
      expect(exclusions).toHaveLength(1);
      expect(JSON.stringify(exclusions)).not.toContain("do not restore");
      kv.delete = remove;
      expect(await sdk.trigger({ function_id: "mem::forget", payload: { sessionId: "native", observationIds: ["native-o"] } })).toMatchObject({ success: true, deleted: 1 });
      expect(await kv.get("mem:obs:native", "native-o")).toBeNull();
      expect(await kv.list("mem:codex:capture-exclusions")).toEqual(exclusions);
    } finally { vi.unstubAllEnvs(); }
  });
  it("previews actual content and history references without changing any data", async () => {
    const sdk = mockSdk(); const kv = mockKV(); registerRememberFunction(sdk as never, kv as never);
    await kv.set("mem:sessions", "s", { id: "s", project: "p", status: "completed", observationCount: 999 });
    await kv.set("mem:obs:s", "blank", { id: "blank", sessionId: "s", title: "assistant_response", narrative: "", facts: [], files: [] });
    await kv.set("mem:obs:s", "raw", { id: "raw", sessionId: "s", title: "assistant_response", narrative: "", raw: { userPrompt: "real input" } });
    await kv.set("mem:graph:edge-history", "history", { id: "history", sourceObservationIds: ["blank"], sourceSessionIds: ["s"] });
    await kv.set("mem:lessons", "retired", { id: "retired", deleted: true, sourceIds: ["blank"] });
    const before = await kv.list("mem:obs:s");
    const result = await sdk.trigger({ function_id: "mem::forget", payload: { project: "p", sessionId: "s", observationIds: ["blank", "raw"], dryRun: true } }) as { success: boolean; targets: Array<{ id: string; empty: boolean }>; referenceCount: number; actualObservationCount: number };
    expect(result).toMatchObject({ success: true, referenceCount: 2, actualObservationCount: 2 });
    expect(result.targets).toEqual(expect.arrayContaining([expect.objectContaining({ id: "blank", empty: true }), expect.objectContaining({ id: "raw", empty: false })]));
    expect(await kv.list("mem:obs:s")).toEqual(before);
    expect(await kv.list(`mem:audit:${new Date().toISOString().slice(0, 7)}`)).toEqual([]);
    expect(await kv.get("mem:sessions", "s")).toMatchObject({ observationCount: 999 });
  });

  it("inspects ID-less and orphan buckets through official scope enumeration", async () => {
    const sdk = mockSdk(); const kv = mockKV(); registerRememberFunction(sdk as never, kv as never);
    await kv.set("mem:sessions", "s", { id: "s", project: "p" });
    await kv.set("mem:sessions", "legacy", { project: "p" });
    await kv.set("mem:sessions", "blank-id", { id: " ", project: "p" });
    await kv.set("mem:obs:s", "blank", { id: "blank", sessionId: "s", title: "assistant_response", narrative: "" });
    const result = await sdk.trigger({ function_id: "mem::forget", payload: { project: "p", sessionId: "s", observationIds: ["blank"], dryRun: true } });
    expect(result).toMatchObject({ success: true, dryRun: true, referenceInventoryComplete: true,
      uninspectableSessionCount: 2, referenceCount: 0, targets: [{ id: "blank", empty: true }] });
    await kv.set("mem:obs:legacy", "derived", { id: "derived", sourceObservationIds: ["blank"] });
    await kv.set("mem:enriched:orphan", "chunk", { id: "chunk", originalObsId: "blank" });
    const referenced = await sdk.trigger({ function_id: "mem::forget", payload: { project: "p", sessionId: "s", observationIds: ["blank"], dryRun: true } });
    expect(referenced).toMatchObject({ success: true, referenceInventoryComplete: true, referenceCount: 2 });
    kv.listGroups = async () => { throw new Error("LIST_GROUPS_ERROR"); };
    const failed = await sdk.trigger({ function_id: "mem::forget", payload: { project: "p", sessionId: "s", observationIds: ["blank"], dryRun: true } });
    expect(failed).toMatchObject({ success: false, error: "LIST_GROUPS_ERROR" });
    expect(await kv.get("mem:obs:s", "blank")).not.toBeNull();
    expect(await kv.list(`mem:audit:${new Date().toISOString().slice(0, 7)}`)).toEqual([]);
  });

  it("never expands empty observationIds to a whole-session deletion", async () => {
    const sdk = mockSdk(); const kv = mockKV(); registerRememberFunction(sdk as never, kv as never);
    await kv.set("mem:sessions", "s", { id: "s", project: "p" });
    await kv.set("mem:obs:s", "o", { id: "o", narrative: "keep" });
    const result = await sdk.trigger({ function_id: "mem::forget", payload: { sessionId: "s", observationIds: [] } }) as { success: boolean };
    expect(result.success).toBe(false);
    expect(await kv.get("mem:obs:s", "o")).toMatchObject({ narrative: "keep" });
    expect(await kv.list(`mem:audit:${new Date().toISOString().slice(0, 7)}`)).toEqual([]);
  });

  it("rejects unscoped previews and propagates incomplete reference reads", async () => {
    const sdk = mockSdk(); const kv = mockKV(); registerRememberFunction(sdk as never, kv as never);
    await kv.set("mem:sessions", "s", { id: "s", project: "p" });
    for (const project of [undefined, "*", " * ", "other"]) {
      const result = await sdk.trigger({ function_id: "mem::forget", payload: { project, sessionId: "s", dryRun: true } }) as { success: boolean };
      expect(result.success).toBe(false);
    }
    const realList = kv.list;
    kv.list = async <T>(scope: string): Promise<T[]> => { if (scope === "mem:graph:edges") throw new Error("reference read failed"); return realList<T>(scope); };
    const result = await sdk.trigger({ function_id: "mem::forget", payload: { project: "p", sessionId: "s", dryRun: true } }) as { success: boolean; error: string };
    expect(result).toMatchObject({ success: false, error: "reference read failed" });
    expect(await kv.get("mem:sessions", "s")).not.toBeNull();
  });

  it("reports image and access cleanup failures after confirmed memory deletion and still removes its index", async () => {
    const kv = mockKV(), sdk = mockSdk(); registerRememberFunction(sdk as never, kv as never);
    const memory = { id: "cleanup", title: "cleanup", content: "original evidence", concepts: [], files: [], sessionIds: [], createdAt: "2026-10-01T00:00:00Z", imageRef: "owned-image" } as unknown as Memory;
    await kv.set("mem:memories", memory.id, memory); getSearchIndex().add(memoryToObservation(memory));
    const get = kv.get.bind(kv), remove = kv.delete.bind(kv);
    kv.get = async <T>(scope: string, key: string): Promise<T | null> => { if (scope === KV.imageRefs) throw Error("image cleanup failed"); return get<T>(scope, key); };
    kv.delete = async (scope, key) => { if (scope === KV.accessLog) throw Error("access cleanup failed"); return remove(scope, key); };
    const result = await sdk.trigger({ function_id: "mem::forget", payload: { memoryId: memory.id } }) as { deleted: number; cleanupFailures: Array<{ step: string }> };
    expect(result.deleted).toBe(1); expect(await get("mem:memories", memory.id)).toBeNull(); expect(getSearchIndex().has(memory.id)).toBe(false);
    expect(result.cleanupFailures.map(x => x.step)).toEqual(["image", "access"]);
    const audit = await kv.list<{ targetIds: string[]; details: { cleanupFailed: number } }>(`mem:audit:${new Date().toISOString().slice(0, 7)}`);
    expect(audit).toHaveLength(1); expect(audit[0].targetIds).toContain(memory.id); expect(audit[0].details.cleanupFailed).toBe(2);
  });

  it("finishes later observations and session deletion when image cleanup fails", async () => {
    const kv = mockKV(), sdk = mockSdk(); registerRememberFunction(sdk as never, kv as never);
    await kv.set("mem:sessions", "cleanup-session", { id: "cleanup-session", project: "p", observationCount: 2 });
    await kv.set("mem:summaries", "cleanup-session", { id: "cleanup-session" });
    await kv.set("mem:obs:cleanup-session", "a", { id: "a", imageRef: "owned-image" }); await kv.set("mem:obs:cleanup-session", "b", { id: "b" });
    const get = kv.get.bind(kv); kv.get = async <T>(scope: string, key: string): Promise<T | null> => { if (scope === KV.imageRefs) throw Error("image cleanup failed"); return get<T>(scope, key); };
    const result = await sdk.trigger({ function_id: "mem::forget", payload: { project: "p", sessionId: "cleanup-session" } }) as { deleted: number; cleanupFailed: number };
    expect(result).toMatchObject({ deleted: 4, cleanupFailed: 1 }); expect(await kv.list("mem:obs:cleanup-session")).toEqual([]);
    expect(await get("mem:sessions", "cleanup-session")).toBeNull(); expect(await get("mem:summaries", "cleanup-session")).toBeNull();
    expect(await kv.list(`mem:audit:${new Date().toISOString().slice(0, 7)}`)).toHaveLength(1);
  });

  it("discloses failed persistence without falsely reporting the confirmed deletion as failed", async () => {
    const kv = mockKV(), sdk = mockSdk(); registerRememberFunction(sdk as never, kv as never);
    await kv.set("mem:memories", "cleanup", { id: "cleanup", content: "original" });
    const save = vi.fn(async () => { throw Error("index storage failed"); }); setIndexPersistence({ scheduleSave: vi.fn(), save });
    try {
      const result = await sdk.trigger({ function_id: "mem::forget", payload: { memoryId: "cleanup" } });
      expect(result).toMatchObject({ success: true, deleted: 1, cleanupFailed: 1, cleanupFailures: [{ step: "persistence" }] });
      expect(save).toHaveBeenCalledOnce(); expect(save).toHaveBeenCalledWith({ requireSuccess: true }); expect(await kv.list(`mem:audit:${new Date().toISOString().slice(0, 7)}`)).toHaveLength(1);
    } finally { setIndexPersistence(null); }
  });

  it("does not count a rejected primary deletion as confirmed", async () => {
    const kv = mockKV(), sdk = mockSdk(); registerRememberFunction(sdk as never, kv as never);
    await kv.set("mem:memories", "cleanup", { id: "cleanup", content: "original" });
    kv.delete = async () => { throw Error("primary deletion failed"); };
    await expect(sdk.trigger({ function_id: "mem::forget", payload: { memoryId: "cleanup" } })).rejects.toThrow("primary deletion failed");
    expect(await kv.get("mem:memories", "cleanup")).not.toBeNull(); expect(await kv.list(`mem:audit:${new Date().toISOString().slice(0, 7)}`)).toHaveLength(0);
  });

  it("emits a single audit row when a memory is forgotten", async () => {
    const sdk = mockSdk();
    const kv = mockKV();
    registerRememberFunction(sdk as never, kv as never);

    await kv.set("mem:memories", "mem_a", { id: "mem_a", content: "x" });

    const result = await sdk.trigger({
      function_id: "mem::forget",
      payload: { memoryId: "mem_a" },
    });
    expect((result as { deleted: number }).deleted).toBe(1);

    const auditRows = await kv.list<{
      operation: string;
      functionId: string;
      targetIds: string[];
      details: Record<string, unknown>;
    }>(`mem:audit:${new Date().toISOString().slice(0, 7)}`);
    expect(auditRows).toHaveLength(1);
    const [row] = auditRows;
    expect(row.operation).toBe("forget");
    expect(row.functionId).toBe("mem::forget");
    expect(row.targetIds).toEqual(["mem_a"]);
    expect(row.details.memoriesDeleted).toBe(1);
    expect(row.details.observationsDeleted).toBe(0);
    expect(row.details.sessionDeleted).toBe(false);
  });

  it("emits one batched audit row when an entire session is forgotten", async () => {
    const sdk = mockSdk();
    const kv = mockKV();
    registerRememberFunction(sdk as never, kv as never);

    await kv.set("mem:sessions", "sess_1", {
      id: "sess_1",
      project: "/project-a",
      cwd: "/project-a",
      startedAt: "2026-02-01T00:00:00Z",
      status: "completed",
      observationCount: 2,
    });
    await kv.set("mem:summaries", "sess_1", { id: "sess_1" });
    await kv.set("mem:obs:sess_1", "obs_a", { id: "obs_a" });
    await kv.set("mem:obs:sess_1", "obs_b", { id: "obs_b" });

    await sdk.trigger({
      function_id: "mem::forget",
      payload: { sessionId: "sess_1" },
    });

    const auditRows = await kv.list<{
      targetIds: string[];
      details: Record<string, unknown>;
    }>(`mem:audit:${new Date().toISOString().slice(0, 7)}`);
    expect(auditRows).toHaveLength(1);
    const [row] = auditRows;
    expect([...row.targetIds].sort()).toEqual(["obs_a", "obs_b"]);
    expect(row.details.memoriesDeleted).toBe(0);
    expect(row.details.observationsDeleted).toBe(2);
    expect(row.details.sessionDeleted).toBe(true);
    expect(row.details.deleted).toBe(4);
  });

  it("does not emit an audit row when nothing is deleted", async () => {
    const sdk = mockSdk();
    const kv = mockKV();
    registerRememberFunction(sdk as never, kv as never);

    await sdk.trigger({
      function_id: "mem::forget",
      payload: { sessionId: undefined, memoryId: undefined },
    });

    const auditRows = await kv.list(`mem:audit:${new Date().toISOString().slice(0, 7)}`);
    expect(auditRows).toHaveLength(0);
  });

  // Regression coverage for issue #1120: mem::forget must not report a
  // deletion for ids it never touches (e.g. lesson ids live in KV.lessons,
  // not KV.memories).
  it("returns deleted: 0 for a nonexistent memoryId (lesson id)", async () => {
    const sdk = mockSdk();
    const kv = mockKV();
    registerRememberFunction(sdk as never, kv as never);

    const deleteSpy = vi.spyOn(kv, "delete");
    const result = await sdk.trigger({
      function_id: "mem::forget",
      payload: { memoryId: "lsn_4f9cb07017a7c8ac" },
    });

    expect(result).toEqual({ success: true, deleted: 0 });
    // No-op path must not touch the memories keyspace or search index.
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(getSearchIndex().has("lsn_4f9cb07017a7c8ac")).toBe(false);
  });

  it("emits no audit row when memoryId does not exist", async () => {
    const sdk = mockSdk();
    const kv = mockKV();
    registerRememberFunction(sdk as never, kv as never);

    await sdk.trigger({
      function_id: "mem::forget",
      payload: { memoryId: "lsn_4f9cb07017a7c8ac" },
    });

    const auditRows = await kv.list(`mem:audit:${new Date().toISOString().slice(0, 7)}`);
    expect(auditRows).toHaveLength(0);
  });

  it("removes facets that point at the forgotten memory", async () => {
    const sdk = mockSdk();
    const kv = mockKV();
    registerRememberFunction(sdk as never, kv as never);

    await kv.set("mem:memories", "mem_a", { id: "mem_a", content: "x" });
    await kv.set("mem:memories", "mem_b", { id: "mem_b", content: "y" });
    await kv.set("mem:facets", "fct_1", {
      id: "fct_1",
      targetId: "mem_a",
      targetType: "memory",
      dimension: "probe",
      value: "value",
      createdAt: "2026-01-01T00:00:00Z",
    });
    await kv.set("mem:facets", "fct_2", {
      id: "fct_2",
      targetId: "mem_b",
      targetType: "memory",
      dimension: "probe",
      value: "value",
      createdAt: "2026-01-01T00:00:00Z",
    });

    const result = await sdk.trigger({
      function_id: "mem::forget",
      payload: { memoryId: "mem_a" },
    });
    expect((result as { deleted: number }).deleted).toBe(1);
    const remaining = await kv.list<{ id: string }>("mem:facets");
    expect(remaining.map((f) => f.id)).toEqual(["fct_2"]);
  });
});

// Delete paths must tear down the BM25 index entry and synchronously
// flush the persisted snapshot. Without this, a deleted memory keeps
// occupying limit-capped search result slots, and an in-memory remove
// would be lost if the process exits before the debounced save fires.
describe("mem::forget search-index cleanup", () => {
  function makeMemory(id: string): Memory {
    return {
      id,
      createdAt: "2026-02-01T00:00:00Z",
      updatedAt: "2026-02-01T00:00:00Z",
      type: "fact",
      title: `title ${id}`,
      content: `content ${id}`,
      concepts: [],
      files: [],
      sessionIds: ["ses_1"],
      strength: 5,
      version: 1,
      isLatest: true,
    };
  }

  beforeEach(() => {
    getSearchIndex().clear();
    setIndexPersistence(null);
  });

  afterEach(() => {
    setIndexPersistence(null);
  });

  it("removes a forgotten memory from the BM25 index", async () => {
    const sdk = mockSdk();
    const kv = mockKV();
    registerRememberFunction(sdk as never, kv as never);

    const mem = makeMemory("mem_a");
    await kv.set("mem:memories", mem.id, mem);
    getSearchIndex().add(memoryToObservation(mem));
    expect(getSearchIndex().has("mem_a")).toBe(true);

    await sdk.trigger({
      function_id: "mem::forget",
      payload: { memoryId: "mem_a" },
    });

    expect(getSearchIndex().has("mem_a")).toBe(false);
  });

  it("removes forgotten observations from the BM25 index", async () => {
    const sdk = mockSdk();
    const kv = mockKV();
    registerRememberFunction(sdk as never, kv as never);

    await kv.set("mem:obs:ses_1", "obs_a", { id: "obs_a" });
    await kv.set("mem:obs:ses_1", "obs_b", { id: "obs_b" });
    await kv.set("mem:sessions", "ses_1", {
      id: "ses_1",
      project: "/project-a",
      cwd: "/project-a",
      startedAt: "2026-02-01T00:00:00Z",
      status: "completed",
      observationCount: 2,
    });
    getSearchIndex().add(memoryToObservation(makeMemory("obs_a")));
    getSearchIndex().add(memoryToObservation(makeMemory("obs_b")));

    await sdk.trigger({
      function_id: "mem::forget",
      payload: { sessionId: "ses_1", observationIds: ["obs_a"] },
    });

    expect(getSearchIndex().has("obs_a")).toBe(false);
    expect(getSearchIndex().has("obs_b")).toBe(true);
  });

  it("flushes persistence immediately when a memory is forgotten", async () => {
    const sdk = mockSdk();
    const kv = mockKV();
    registerRememberFunction(sdk as never, kv as never);
    const persistence = { scheduleSave: vi.fn(), save: vi.fn(async () => {}) };
    setIndexPersistence(persistence);

    await kv.set("mem:memories", "mem_a", makeMemory("mem_a"));

    await sdk.trigger({
      function_id: "mem::forget",
      payload: { memoryId: "mem_a" },
    });

    expect(persistence.save).toHaveBeenCalled();
  });
});
