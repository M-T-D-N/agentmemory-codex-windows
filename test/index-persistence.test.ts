import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { IndexPersistence } from "../src/state/index-persistence.js";
import { SearchIndex } from "../src/state/search-index.js";
import { VectorIndex } from "../src/state/vector-index.js";
import { vectorBucketScope } from "../src/state/vector-persistence.js";
import { queryAudit } from "../src/functions/audit.js";
import { KV } from "../src/state/schema.js";
import { payloadByteLength, SAFE_PAYLOAD_BYTES } from "../src/state/frame-guard.js";
import type { CompressedObservation } from "../src/types.js";

const BM25_SCOPE = "mem:index:bm25";
const BM25_LEGACY_KEY = "data";
const BM25_MANIFEST_KEY = "data:manifest";
const VECTOR_LEGACY_KEY = "vectors";
const VECTOR_MANIFEST_KEY = "vectors:manifest";
const VECTOR_META_KEY = "vectors:meta";
type TestVectorMeta = { v: 3; bucketCount: number; savedAt: string; count: number };

type TestIndexShardManifest = {
  v: 1;
  generation?: string;
  shards: Array<{ scope: string; key: string; chars: number }>;
  chars: number;
};

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  return {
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
    list: async <T>(scope: string): Promise<T[]> => {
      const entries = store.get(scope);
      return entries ? (Array.from(entries.values()) as T[]) : [];
    },
    listGroups: async (): Promise<string[]> =>
      [...store].filter(([, entries]) => entries.size > 0).map(([scope]) => scope).sort(),
  };
}

type MockKV = ReturnType<typeof mockKV>;

function makeObs(
  overrides: Partial<CompressedObservation> = {},
): CompressedObservation {
  return {
    id: "obs_1",
    sessionId: "ses_1",
    timestamp: new Date().toISOString(),
    type: "file_edit",
    title: "Edit auth middleware",
    subtitle: "JWT validation",
    facts: ["Added token check"],
    narrative: "Modified the auth middleware to validate JWT tokens",
    concepts: ["authentication", "jwt"],
    files: ["src/middleware/auth.ts"],
    importance: 7,
    ...overrides,
  };
}

function makeBm25(id: string, title: string): SearchIndex {
  const bm25 = new SearchIndex();
  bm25.add(makeObs({ id, title, narrative: `${title} narrative` }));
  return bm25;
}

function makeVector(id = "obs_1"): VectorIndex {
  const vector = new VectorIndex();
  vector.add(id, "ses_1", new Float32Array([0.1, 0.2, 0.3]));
  return vector;
}

async function getBm25Manifest(kv: MockKV): Promise<TestIndexShardManifest> {
  const manifest = await kv.get<TestIndexShardManifest>(
    BM25_SCOPE,
    BM25_MANIFEST_KEY,
  );
  expect(manifest).not.toBeNull();
  return manifest!;
}

describe("IndexPersistence", () => {
  let kv: ReturnType<typeof mockKV>;

  it("does not publish when the previous manifest cannot be read", async () => {
    const guardedKv = {
      ...kv,
      get: async <T>(scope: string, key: string): Promise<T | null> => {
        if (scope === BM25_SCOPE && key === BM25_MANIFEST_KEY) throw new Error("manifest read unavailable");
        return kv.get<T>(scope, key);
      },
      set: vi.fn(kv.set),
      delete: vi.fn(kv.delete),
    };
    const persistence = new IndexPersistence(guardedKv as never, makeBm25("kept", "preserved original"), null);
    await expect(persistence.save({ requireSuccess: true })).rejects.toThrow("manifest read unavailable");
    expect(guardedKv.set).not.toHaveBeenCalled();
    expect(guardedKv.delete).not.toHaveBeenCalled();
    persistence.stop();
  });

  it("cleans the previous generation when manifest publication committed before its response failed", async () => {
    await new IndexPersistence(kv as never, makeBm25("old", "previous generation"), null).save({ requireSuccess: true });
    const previous = await getBm25Manifest(kv);
    const guardedKv = {
      ...kv,
      set: async <T>(scope: string, key: string, value: T): Promise<T> => {
        const result = await kv.set(scope, key, value);
        if (scope === BM25_SCOPE && key === BM25_MANIFEST_KEY && (value as TestIndexShardManifest).shards[0]?.scope !== previous.shards[0].scope) throw new Error("publication response lost");
        return result;
      },
    };
    const persistence = new IndexPersistence(guardedKv as never, makeBm25("new", "current searchable generation"), null);
    await expect(persistence.save({ requireSuccess: true })).rejects.toThrow("publication response lost");
    const loaded = await new IndexPersistence(kv as never, new SearchIndex(), null).load();
    expect(loaded.bm25?.search("searchable")[0]?.obsId).toBe("new");
    for (const shard of previous.shards) expect(await kv.get(shard.scope, shard.key)).toBeNull();
    persistence.stop();
  });

  it("preserves published shards when publication outcome verification is unavailable", async () => {
    await new IndexPersistence(kv as never, makeBm25("old", "previous generation"), null).save({ requireSuccess: true });
    const previous = await getBm25Manifest(kv);
    let verificationUnavailable = false;
    const guardedKv = {
      ...kv,
      get: async <T>(scope: string, key: string): Promise<T | null> => {
        if (verificationUnavailable && scope === BM25_SCOPE && key === BM25_MANIFEST_KEY) throw new Error("outcome check unavailable");
        return kv.get<T>(scope, key);
      },
      set: async <T>(scope: string, key: string, value: T): Promise<T> => {
        const result = await kv.set(scope, key, value);
        if (scope === BM25_SCOPE && key === BM25_MANIFEST_KEY && (value as TestIndexShardManifest).shards[0]?.scope !== previous.shards[0].scope) {
          verificationUnavailable = true;
          throw new Error("publication response lost");
        }
        return result;
      },
      delete: vi.fn(kv.delete),
    };
    const persistence = new IndexPersistence(guardedKv as never, makeBm25("new", "current searchable generation"), null);
    await expect(persistence.save({ requireSuccess: true })).rejects.toThrow();
    expect(guardedKv.delete).not.toHaveBeenCalled();
    const loaded = await new IndexPersistence(kv as never, new SearchIndex(), null).load();
    expect(loaded.bm25?.search("searchable")[0]?.obsId).toBe("new");
    persistence.stop();
  });

  it.each([false, true])("preserves the prior snapshot when preparation acknowledgement fails (published=%s)", async published => {
    const old = makeBm25("old", "historical original");
    if (published) await new IndexPersistence(kv as never, old, null).save({ requireSuccess: true });
    else await kv.set(BM25_SCOPE, BM25_LEGACY_KEY, old.serialize());
    const guardedKv = { ...kv, set: vi.fn(async <T>(scope: string, key: string, value: T): Promise<T> => {
      await kv.set(scope, key, value);
      if (scope === BM25_SCOPE && key === BM25_MANIFEST_KEY) throw Error("preparation acknowledgement lost");
      return value;
    }), delete: vi.fn(kv.delete) };
    const next = makeBm25("new", "new searchable addition"), writer = new IndexPersistence(guardedKv as never, next, null);
    await expect(writer.save({ requireSuccess: true })).rejects.toThrow("preparation acknowledgement lost");
    writer.stop();
    expect(guardedKv.set.mock.calls.filter(([scope]) => scope.startsWith(BM25_SCOPE + ":bm25:"))).toHaveLength(0);
    expect(guardedKv.delete).not.toHaveBeenCalled();
    expect((await new IndexPersistence(kv as never, new SearchIndex(), null).load()).bm25?.search("historical")[0]?.obsId).toBe("old");
    await new IndexPersistence(kv as never, next, null).save({ requireSuccess: true });
    expect((await new IndexPersistence(kv as never, new SearchIndex(), null).load()).bm25?.search("searchable")[0]?.obsId).toBe("new");
  });

  it("fails closed on a malformed empty pending manifest instead of loading legacy data", async () => {
    await kv.set(BM25_SCOPE, BM25_LEGACY_KEY, makeBm25("old", "historical original").serialize());
    await kv.set(BM25_SCOPE, BM25_MANIFEST_KEY, { v: 1, generation: "pending", chars: 0, shards: [],
      obsoleteShards: [{ scope: "mem:observations:protected", key: "data", chars: 1 }] });
    const guardedKv = { ...kv, delete: vi.fn(kv.delete) };
    expect((await new IndexPersistence(guardedKv as never, new SearchIndex(), null).load()).bm25).toBeNull();
    expect(guardedKv.delete).not.toHaveBeenCalled();
  });
  it("reuses verified persisted content after a new persistence instance loads it", async () => {
    const bm25 = makeBm25("restart-reuse", "durable restart search"), vector = makeVector();
    await new IndexPersistence(kv as never, bm25, vector).save({ requireSuccess: true });
    const guardedKv = { ...kv, set: vi.fn(kv.set) };
    const restartedBm25 = new SearchIndex(), restartedVector = new VectorIndex();
    const restarted = new IndexPersistence(guardedKv as never, restartedBm25, restartedVector);
    const loaded = await restarted.load();
    expect(loaded.bm25?.search("restart")[0]?.obsId).toBe("restart-reuse");
    expect(loaded.vector?.size).toBe(1);
    restartedBm25.restoreFrom(loaded.bm25!);
    restartedVector.restoreFrom(loaded.vector!, { persisted: true });
    await restarted.save({ requireSuccess: true });
    expect(guardedKv.set).not.toHaveBeenCalled();
  });

  it("bounds shard reads while loading the complete search snapshot", async () => {
    const bm25 = makeBm25("bounded-load", "preserved searchable narrative ".repeat(30));
    await new IndexPersistence(kv as never, bm25, null, { shardChars: 40 }).save({ requireSuccess: true });
    expect((await getBm25Manifest(kv)).shards.length).toBeGreaterThan(4);
    let active = 0, peak = 0;
    const guardedKv = { ...kv, get: async <T>(scope: string, key: string): Promise<T | null> => {
      if (!scope.startsWith("mem:index:bm25:bm25:")) return kv.get<T>(scope, key);
      active++; peak = Math.max(peak, active);
      try { await Promise.resolve(); return await kv.get<T>(scope, key); }
      finally { active--; }
    } };
    const loaded = await new IndexPersistence(guardedKv as never, new SearchIndex(), null).load();
    expect(loaded.bm25?.search("searchable")[0]?.obsId).toBe("bounded-load");
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
  });

  beforeEach(() => {
    vi.useFakeTimers();
    kv = mockKV();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("skips BM25 serialization after an unchanged revision and manifest are confirmed", async () => {
    const bm25 = new SearchIndex(), observation = makeObs();
    bm25.add(observation);
    const serialize = vi.spyOn(bm25, "serialize");
    const guardedKv = { ...kv, get: vi.fn(kv.get), set: vi.fn(kv.set) };
    const persistence = new IndexPersistence(guardedKv as never, bm25, null);
    await persistence.save({ requireSuccess: true });
    guardedKv.get.mockClear(); guardedKv.set.mockClear();
    bm25.add(observation); bm25.remove("missing");
    await persistence.save({ requireSuccess: true });
    expect(serialize).toHaveBeenCalledTimes(1);
    expect(guardedKv.get).toHaveBeenCalledWith(BM25_SCOPE, BM25_MANIFEST_KEY);
    expect(guardedKv.set).not.toHaveBeenCalled();
  });

  it("persists captured direct insertions and later removals and clears", async () => {
    const bm25 = makeBm25("original", "original snapshot");
    const serialize = vi.spyOn(bm25, "serialize");
    const persistence = new IndexPersistence(kv as never, bm25, null);
    await persistence.save({ requireSuccess: true });
    const source = new SearchIndex(), changes = source.captureChanges();
    source.add(makeObs({ id: "captured", title: "capturedrevision" }));
    changes.applyTo(bm25); changes.stop();
    await persistence.save({ requireSuccess: true });
    expect(serialize).toHaveBeenCalledTimes(2);
    expect((await persistence.load()).bm25?.search("capturedrevision")[0]?.obsId).toBe("captured");
    bm25.remove("captured");
    await persistence.save({ requireSuccess: true });
    bm25.clear();
    await persistence.save({ requireSuccess: true });
    expect(serialize).toHaveBeenCalledTimes(4);
    expect((await persistence.load()).bm25?.size).toBe(0);
  });

  it("persists changes made while the unchanged manifest check is pending", async () => {
    const bm25 = makeBm25("original", "original snapshot");
    const serialize = vi.spyOn(bm25, "serialize");
    let release!: () => void, started!: () => void, hold = false;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const checking = new Promise<void>(resolve => { started = resolve; });
    const guardedKv = { ...kv, get: async <T>(scope: string, key: string): Promise<T | null> => {
      if (hold && scope === BM25_SCOPE && key === BM25_MANIFEST_KEY) {
        hold = false; started(); await barrier;
      }
      return kv.get<T>(scope, key);
    } };
    const persistence = new IndexPersistence(guardedKv as never, bm25, null);
    await persistence.save({ requireSuccess: true });
    hold = true;
    const saving = persistence.save({ requireSuccess: true });
    await checking;
    bm25.add(makeObs({ id: "during-check", title: "checkmutation" }));
    release(); await saving;
    await persistence.save({ requireSuccess: true });
    expect(serialize).toHaveBeenCalledTimes(2);
    expect((await persistence.load()).bm25?.search("checkmutation")[0]?.obsId).toBe("during-check");
  });

  it("keeps mutations made during a save dirty until a follow-up flush", async () => {
    const bm25 = makeBm25("original", "original snapshot");
    const serialize = vi.spyOn(bm25, "serialize");
    let release!: () => void, started!: () => void, blocked = false;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const writing = new Promise<void>(resolve => { started = resolve; });
    const guardedKv = { ...kv, set: async <T>(scope: string, key: string, value: T): Promise<T> => {
      if (!blocked && scope.startsWith(BM25_SCOPE + ":bm25:")) {
        blocked = true; started(); await barrier;
      }
      return kv.set(scope, key, value);
    } };
    const persistence = new IndexPersistence(guardedKv as never, bm25, null);
    const first = persistence.save({ requireSuccess: true });
    await writing;
    bm25.add(makeObs({ id: "during-save", title: "savemutation" }));
    release(); await first;
    await persistence.save({ requireSuccess: true });
    await persistence.save({ requireSuccess: true });
    expect(serialize).toHaveBeenCalledTimes(2);
    expect((await persistence.load()).bm25?.search("savemutation")[0]?.obsId).toBe("during-save");
  });

  it.each([false, true])("does not mark rejected manifest writes clean (committed=%s)", async committed => {
    const bm25 = makeBm25("original", "retry snapshot");
    const serialize = vi.spyOn(bm25, "serialize");
    let fail = true;
    const guardedKv = { ...kv, set: async <T>(scope: string, key: string, value: T): Promise<T> => {
      if (fail && scope === BM25_SCOPE && key === BM25_MANIFEST_KEY) {
        if (committed) await kv.set(scope, key, value);
        throw new Error("manifest save failed");
      }
      return kv.set(scope, key, value);
    } };
    const persistence = new IndexPersistence(guardedKv as never, bm25, null);
    await expect(persistence.save({ requireSuccess: true })).rejects.toThrow("manifest save failed");
    fail = false;
    await persistence.save({ requireSuccess: true });
    await persistence.save({ requireSuccess: true });
    expect(serialize).toHaveBeenCalledTimes(2);
    expect((await persistence.load()).bm25?.search("retry")[0]?.obsId).toBe("original");
  });

  it("rewrites a replaced manifest instead of skipping an unchanged revision", async () => {
    const bm25 = makeBm25("original", "originalsnapshot");
    const serialize = vi.spyOn(bm25, "serialize");
    const persistence = new IndexPersistence(kv as never, bm25, null);
    await persistence.save({ requireSuccess: true });
    await new IndexPersistence(kv as never, makeBm25("foreign", "foreignsnapshot"), null).save({ requireSuccess: true });
    await persistence.save({ requireSuccess: true });
    expect(serialize).toHaveBeenCalledTimes(2);
    const restored = (await persistence.load()).bm25!;
    expect(restored.search("originalsnapshot")[0]?.obsId).toBe("original");
    expect(restored.search("foreignsnapshot")).toEqual([]);
  });

  it("does not associate a newly loaded manifest with the unchanged live revision", async () => {
    const bm25 = makeBm25("original", "originalsnapshot");
    const persistence = new IndexPersistence(kv as never, bm25, null);
    await persistence.save({ requireSuccess: true });
    await new IndexPersistence(kv as never, makeBm25("foreign", "foreignsnapshot"), null).save({ requireSuccess: true });
    expect((await persistence.load()).bm25?.search("foreignsnapshot")[0]?.obsId).toBe("foreign");
    await persistence.save({ requireSuccess: true });
    expect((await persistence.load()).bm25?.search("originalsnapshot")[0]?.obsId).toBe("original");
  });

  it("invalidates a save revision when an overlapping load later replaces its cached manifest", async () => {
    const bm25 = makeBm25("original", "originalsnapshot");
    const serialize = vi.spyOn(bm25, "serialize");
    let release!: () => void, started!: () => void, hold = false;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { started = resolve; });
    const guardedKv = { ...kv, get: async <T>(scope: string, key: string): Promise<T | null> => {
      if (hold && scope === BM25_SCOPE && key === BM25_MANIFEST_KEY) {
        hold = false; started(); await barrier;
      }
      return kv.get<T>(scope, key);
    } };
    const persistence = new IndexPersistence(guardedKv as never, bm25, null);
    await persistence.save({ requireSuccess: true });
    hold = true;
    const loading = persistence.load();
    await reading;
    await persistence.save({ requireSuccess: true });
    await new IndexPersistence(kv as never, makeBm25("foreign", "foreignsnapshot"), null).save({ requireSuccess: true });
    release();
    expect((await loading).bm25?.search("foreignsnapshot")[0]?.obsId).toBe("foreign");
    await persistence.save({ requireSuccess: true });
    expect(serialize).toHaveBeenCalledTimes(3);
    expect((await persistence.load()).bm25?.search("originalsnapshot")[0]?.obsId).toBe("original");
  });

  it("saves and loads BM25 index round-trip", async () => {
    const bm25 = new SearchIndex();
    bm25.add(makeObs({ id: "obs_1", title: "auth handler" }));

    const persistence = new IndexPersistence(kv as never, bm25, null);
    await persistence.save();

    const loaded = await persistence.load();
    expect(loaded.bm25).not.toBeNull();
    expect(loaded.bm25!.size).toBe(1);
    const results = loaded.bm25!.search("auth");
    expect(results.length).toBe(1);
  });

  it("saves BM25 index shards outside the BM25 metadata scope", async () => {
    const bm25 = new SearchIndex();
    bm25.add(
      makeObs({
        id: "obs_1",
        title: "auth handler ".repeat(40),
        narrative: "JWT middleware validation ".repeat(40),
      }),
    );

    const persistence = new IndexPersistence(kv as never, bm25, null, {
      shardChars: 80,
      createGeneration: () => "gen_bm25",
    });
    await persistence.save();

    const manifest = await getBm25Manifest(kv);
    expect(manifest.generation).toBe("gen_bm25");
    expect(manifest.shards.length).toBeGreaterThan(1);
    expect(manifest.shards[0].scope).toContain(":gen_bm25:");
    await expect(kv.get(BM25_SCOPE, BM25_LEGACY_KEY)).resolves.toBeNull();
    await expect(
      kv.get(manifest.shards[0].scope, manifest.shards[0].key),
    ).resolves.toEqual(expect.any(String));

    const loaded = await persistence.load();
    expect(loaded.bm25).not.toBeNull();
    expect(loaded.bm25!.search("auth").length).toBe(1);
  });

  it("loads legacy monolithic BM25 and vector snapshots", async () => {
    const bm25 = makeBm25("obs_1", "legacy auth handler");
    const vector = makeVector("obs_1");
    await kv.set(BM25_SCOPE, BM25_LEGACY_KEY, bm25.serialize());
    await kv.set(BM25_SCOPE, VECTOR_LEGACY_KEY, vector.serialize());

    const loaded = await new IndexPersistence(
      kv as never,
      new SearchIndex(),
      new VectorIndex(),
    ).load();

    expect(loaded.bm25).not.toBeNull();
    expect(loaded.bm25!.search("legacy").length).toBe(1);
    expect(loaded.vector).not.toBeNull();
    expect(loaded.vector!.size).toBe(1);
    expect(loaded.state).toBe("migrated");
    expect(await kv.get(BM25_SCOPE, VECTOR_META_KEY)).toMatchObject({ v: 3, count: 1 });
    expect(await kv.get(BM25_SCOPE, VECTOR_LEGACY_KEY)).toBeNull();
    expect(await kv.get(BM25_SCOPE, BM25_LEGACY_KEY)).not.toBeNull();
  });

  it("fails closed instead of falling back when manifest reads fail", async () => {
    const legacy = makeBm25("obs_legacy", "legacy stale snapshot");
    await kv.set(BM25_SCOPE, BM25_LEGACY_KEY, legacy.serialize());
    const failingKv = {
      ...kv,
      get: vi.fn(async <T>(scope: string, key: string): Promise<T | null> => {
        if (scope === BM25_SCOPE && key === BM25_MANIFEST_KEY) {
          throw new Error("manifest backend unavailable");
        }
        return kv.get(scope, key);
      }),
    };

    const loaded = await new IndexPersistence(
      failingKv as never,
      new SearchIndex(),
      null,
    ).load();

    expect(loaded.bm25).toBeNull();
  });

  it("fails closed when legacy snapshot reads fail", async () => {
    const failingKv = {
      ...kv,
      get: vi.fn(async <T>(scope: string, key: string): Promise<T | null> => {
        if (scope === BM25_SCOPE && key === BM25_LEGACY_KEY) {
          throw new Error("legacy backend unavailable");
        }
        return kv.get(scope, key);
      }),
    };

    const loaded = await new IndexPersistence(
      failingKv as never,
      new SearchIndex(),
      null,
    ).load();

    expect(loaded.bm25).toBeNull();
  });

  it("loads sharded manifests that omit optional generation metadata", async () => {
    const bm25 = makeBm25("obs_1", "deterministic shard auth");
    const serialized = bm25.serialize();
    const chunks = [serialized.slice(0, 50), serialized.slice(50)];
    await kv.set("mem:index:bm25:bm25:00000", "data", chunks[0]);
    await kv.set("mem:index:bm25:bm25:00001", "data", chunks[1]);
    await kv.set<TestIndexShardManifest>(BM25_SCOPE, BM25_MANIFEST_KEY, {
      v: 1,
      chars: serialized.length,
      shards: [
        {
          scope: "mem:index:bm25:bm25:00000",
          key: "data",
          chars: chunks[0].length,
        },
        {
          scope: "mem:index:bm25:bm25:00001",
          key: "data",
          chars: chunks[1].length,
        },
      ],
    });

    const loaded = await new IndexPersistence(
      kv as never,
      new SearchIndex(),
      null,
    ).load();

    expect(loaded.bm25).not.toBeNull();
    expect(loaded.bm25!.search("deterministic").length).toBe(1);
  });

  it("saves and loads vector index round-trip", async () => {
    const bm25 = new SearchIndex();
    const vector = makeVector();

    const persistence = new IndexPersistence(kv as never, bm25, vector);
    await persistence.save();

    const loaded = await persistence.load();
    expect(loaded.vector).not.toBeNull();
    expect(loaded.vector!.size).toBe(1);
  });

  it("saves vector index shards outside the BM25 scope", async () => {
    const bm25 = new SearchIndex();
    const vector = new VectorIndex();
    vector.add(
      "obs_1",
      "ses_1",
      new Float32Array(Array.from({ length: 32 }, (_, i) => i)),
    );

    const persistence = new IndexPersistence(kv as never, bm25, vector, {
      shardChars: 40,
      createGeneration: () => "gen_vector",
    });
    await persistence.save();

    const meta = await kv.get<TestVectorMeta>(BM25_SCOPE, VECTOR_META_KEY);
    expect(meta).toMatchObject({ v: 3, count: 1, bucketCount: 1 });
    expect(vectorBucketScope(0)).not.toBe(BM25_SCOPE);
    expect(await kv.get(vectorBucketScope(0), "obs_1")).toMatchObject({ id: "obs_1", s: "ses_1", e: expect.any(String) });
    expect(await kv.get(BM25_SCOPE, VECTOR_MANIFEST_KEY)).toBeNull();
    expect(await kv.get(BM25_SCOPE, VECTOR_LEGACY_KEY)).toBeNull();
    const loaded = await persistence.load();
    expect(loaded.vector).not.toBeNull();
    expect(loaded.vector!.size).toBe(1);
  });

  it("persists empty vector snapshots so cleared vectors do not reload", async () => {
    const previousBm25 = makeBm25("obs_old", "alpha previous snapshot");
    const previousVector = makeVector("obs_old");
    await new IndexPersistence(kv as never, previousBm25, previousVector, {
      shardChars: 80,
      createGeneration: () => "gen_old",
    }).save();

    const nextBm25 = makeBm25("obs_new", "bravo new snapshot");
    const target = new VectorIndex();
    const writer = new IndexPersistence(kv as never, nextBm25, target);
    const previous = await writer.load();
    target.restoreFrom(previous.vector!, { persisted: true });
    target.clear();
    await writer.save({ requireSuccess: true });
    writer.stop();
    const meta = await kv.get<TestVectorMeta>(BM25_SCOPE, VECTOR_META_KEY);
    expect(meta).toMatchObject({ v: 3, count: 0 });
    for (let bucket = 0; bucket < meta!.bucketCount; bucket++) expect(await kv.list(vectorBucketScope(bucket))).toEqual([]);
    const reader = new IndexPersistence(kv as never, new SearchIndex(), new VectorIndex());
    const loaded = await reader.load();
    expect(loaded.bm25!.search("bravo")).toHaveLength(1);
    expect(loaded.vector!.size).toBe(0);
    expect(loaded.vector!.has("obs_old")).toBe(false);
    reader.stop();
  });

  it("avoids one oversized state::set string payload for persisted indexes", async () => {
    const maxStringPayloadChars = 80;
    const bm25 = new SearchIndex();
    bm25.add(
      makeObs({
        id: "obs_1",
        title: "large persisted snapshot ".repeat(40),
        narrative: "oversized state set reproduction ".repeat(40),
      }),
    );
    const vector = new VectorIndex();
    vector.add(
      "obs_1",
      "ses_1",
      new Float32Array(Array.from({ length: 64 }, (_, i) => i / 10)),
    );
    const guardedKv = {
      ...kv,
      set: vi.fn(async <T>(scope: string, key: string, data: T): Promise<T> => {
        if (payloadByteLength({ scope, key, data }) > SAFE_PAYLOAD_BYTES) throw Error("oversized vector frame");
        if (
          typeof data === "string" &&
          data.length > maxStringPayloadChars
        ) {
          throw new Error(`oversized state::set payload: ${scope}/${key}`);
        }
        return kv.set(scope, key, data);
      }),
    };

    await new IndexPersistence(guardedKv as never, bm25, vector, {
      shardChars: maxStringPayloadChars,
      createGeneration: () => "gen_payload_limit",
    }).save();

    const loaded = await new IndexPersistence(
      kv as never,
      new SearchIndex(),
      new VectorIndex(),
    ).load();
    expect(loaded.bm25!.search("oversized").length).toBe(1);
    expect(loaded.vector!.size).toBe(1);
  });

  it("writes large index shards sequentially to protect foreground state calls", async () => {
    const bm25 = new SearchIndex();
    bm25.add(
      makeObs({
        id: "obs_sequential",
        title: "sequential persisted snapshot ".repeat(40),
        narrative: "foreground MCP protection ".repeat(40),
      }),
    );
    let activeShardWrites = 0;
    let maxActiveShardWrites = 0;
    const guardedKv = {
      ...kv,
      set: vi.fn(async <T>(scope: string, key: string, data: T): Promise<T> => {
        if (scope.includes(":gen_sequential:")) {
          activeShardWrites += 1;
          maxActiveShardWrites = Math.max(
            maxActiveShardWrites,
            activeShardWrites,
          );
          await Promise.resolve();
          const result = await kv.set(scope, key, data);
          activeShardWrites -= 1;
          return result;
        }
        return kv.set(scope, key, data);
      }),
    };

    await new IndexPersistence(guardedKv as never, bm25, null, {
      shardChars: 80,
      createGeneration: () => "gen_sequential",
    }).save();

    const manifest = await getBm25Manifest(kv);
    expect(manifest.shards.length).toBeGreaterThan(1);
    expect(maxActiveShardWrites).toBe(1);
  });

  it("serializes overlapping scheduled and foreground snapshot saves", async () => {
    const bm25 = makeBm25("obs_serialized_save", "serialized snapshot save");
    let activeManifestWrites = 0;
    let maxActiveManifestWrites = 0;
    const guardedKv = {
      ...kv,
      set: vi.fn(async <T>(scope: string, key: string, data: T): Promise<T> => {
        if (scope === BM25_SCOPE && key === BM25_MANIFEST_KEY) {
          activeManifestWrites += 1;
          maxActiveManifestWrites = Math.max(
            maxActiveManifestWrites,
            activeManifestWrites,
          );
          await Promise.resolve();
          const result = await kv.set(scope, key, data);
          activeManifestWrites -= 1;
          return result;
        }
        return kv.set(scope, key, data);
      }),
    };
    let generation = 0;
    const persistence = new IndexPersistence(guardedKv as never, bm25, null, {
      shardChars: 80,
      createGeneration: () => `gen_queued_${++generation}`,
    });

    await Promise.all([persistence.save(), persistence.save()]);

    expect(generation).toBe(1);
    expect(maxActiveManifestWrites).toBe(1);
  });


  it("persists intervening changes once for queued strict flushes", async () => {
    const bm25 = makeBm25("original", "first snapshot");
    let release!: () => void;
    let started!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const firstWrite = new Promise<void>(resolve => { started = resolve; });
    let blocked = false, generation = 0;
    const guardedKv = { ...kv,
      set: async <T>(scope: string, key: string, data: T): Promise<T> => {
        if (!blocked && scope.includes(":bm25:gen_burst_1:")) {
          blocked = true; started(); await barrier;
        }
        return kv.set(scope, key, data);
      },
    };
    const persistence = new IndexPersistence(guardedKv as never, bm25, null, {
      createGeneration: () => "gen_burst_" + (++generation),
    });
    const first = persistence.save({ requireSuccess: true });
    await firstWrite;
    bm25.add(makeObs({ id: "intervening", title: "intervening change" }));
    let settled = false;
    const pending = Promise.all(Array.from({ length: 12 }, () =>
      persistence.save({ requireSuccess: true }))).then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await Promise.all([first, pending]);
    expect(generation).toBe(2);
    const restored = (await persistence.load()).bm25!;
    expect(restored.search("intervening")[0]?.obsId).toBe("intervening");
    expect(restored.size).toBe(2);
    await persistence.save({ requireSuccess: true });
    expect(generation).toBe(2);
  });

  it("detects vector-only changes including a retained embedding buffer", async () => {
    const bm25 = makeBm25("original", "unchanged text");
    const vector = new VectorIndex(), embedding = new Float32Array([1, 0]);
    vector.add("vector-only", "ses_1", embedding);
    const guardedKv = { ...kv, set: vi.fn(kv.set) };
    const persistence = new IndexPersistence(guardedKv as never, bm25, vector);
    await persistence.save({ requireSuccess: true });
    guardedKv.set.mockClear();
    embedding[0] = 0; embedding[1] = 1;
    await persistence.save({ requireSuccess: true });
    const writes = guardedKv.set.mock.calls;
    expect(writes.some(([scope, key]) => scope === BM25_SCOPE && key === BM25_MANIFEST_KEY)).toBe(false);
    expect(writes.some(([scope, key]) => scope === BM25_SCOPE && key === VECTOR_META_KEY)).toBe(true);
    expect(writes.some(([scope, key]) => scope === vectorBucketScope(0) && key === "vector-only")).toBe(true);
    const reader = new IndexPersistence(kv as never, new SearchIndex(), new VectorIndex());
    expect((await reader.load()).vector!.search(new Float32Array([0, 1]))[0]?.score).toBe(1);
    reader.stop();
    guardedKv.set.mockClear();
    await persistence.save({ requireSuccess: true });
    expect(guardedKv.set).not.toHaveBeenCalled();
  });

  it("retries vector failure without rewriting committed BM25", async () => {
    const bm25 = makeBm25("original", "durable text"), vector = makeVector();
    let failVector = true;
    const guardedKv = { ...kv,
      set: vi.fn(async <T>(scope: string, key: string, data: T): Promise<T> => {
        if (failVector && scope === BM25_SCOPE && key === VECTOR_META_KEY) throw new Error("vector save failed");
        return kv.set(scope, key, data);
      }),
    };
    const persistence = new IndexPersistence(guardedKv as never, bm25, vector);
    await expect(persistence.save({ requireSuccess: true })).rejects.toThrow("vector save failed");
    const committed = await getBm25Manifest(kv);
    guardedKv.set.mockClear(); failVector = false;
    await persistence.save({ requireSuccess: true });
    expect(await getBm25Manifest(kv)).toEqual(committed);
    expect(guardedKv.set.mock.calls.some(([scope, key]) => scope === BM25_SCOPE && key === BM25_MANIFEST_KEY)).toBe(false);
    expect((await persistence.load()).vector?.size).toBe(1);
  });

  it("audits sequential old-shard cleanup once with all deletion outcomes", async () => {
    const bm25 = makeBm25("original", "old snapshot ".repeat(20));
    let generation = 0, failedPath = "", active = 0, maxActive = 0;
    const guardedKv = { ...kv,
      delete: async (scope: string, key: string): Promise<void> => {
        active++; maxActive = Math.max(maxActive, active);
        try {
          await Promise.resolve();
          if (scope + "/" + key === failedPath) throw new Error("retained old shard");
          await kv.delete(scope, key);
        } finally { active--; }
      },
    };
    const persistence = new IndexPersistence(guardedKv as never, bm25, null, {
      shardChars: 80, createGeneration: () => "gen_cleanup_" + (++generation),
    });
    await persistence.save({ requireSuccess: true });
    const old = await getBm25Manifest(kv);
    expect(old.shards.length).toBeGreaterThan(2);
    failedPath = old.shards[1].scope + "/" + old.shards[1].key;
    bm25.add(makeObs({ id: "new", title: "latest snapshot" }));
    await persistence.save({ requireSuccess: true });
    const { entries } = await queryAudit(kv as never, { operation: "index_persist", limit: 100 });
    const audits = entries.filter(row => row.details?.reason === "previous_generation_cleanup");
    expect(audits).toHaveLength(1);
    expect(audits[0].targetIds).toEqual(old.shards.map(row => row.scope + "/" + row.key));
    expect(audits[0].details.result).toBe("partial_failure");
    expect(audits[0].details.results).toHaveLength(old.shards.length);
    expect(audits[0].details.results.filter((row: any) => row.result === "failed")).toEqual([
      { scope: old.shards[1].scope, key: old.shards[1].key, result: "failed", error: "retained old shard" },
    ]);
    for (const shard of old.shards) {
      const value = await kv.get(shard.scope, shard.key);
      if (shard.scope + "/" + shard.key === failedPath) expect(value).not.toBeNull();
      else expect(value).toBeNull();
    }
    expect(maxActive).toBe(1);
    expect((await persistence.load()).bm25?.search("latest")[0]?.obsId).toBe("new");
  });


  it("republishes unchanged content after its persisted manifest is reset", async () => {
    const bm25 = makeBm25("original", "restorable text");
    const persistence = new IndexPersistence(kv as never, bm25, null);
    await persistence.save({ requireSuccess: true });
    const old = await getBm25Manifest(kv);
    await kv.delete(BM25_SCOPE, BM25_MANIFEST_KEY);
    for (const shard of old.shards) await kv.delete(shard.scope, shard.key);
    await persistence.save({ requireSuccess: true });
    expect((await persistence.load()).bm25?.search("restorable")[0]?.obsId).toBe("original");
    expect((await getBm25Manifest(kv)).generation).not.toBe(old.generation);
  });

  it("retries failed old-shard cleanup after restarting without losing the current index", async () => {
    const bm25 = makeBm25("old", "old generation");
    const initial = new IndexPersistence(kv as never, bm25, null);
    await initial.save({ requireSuccess: true });
    const old = await getBm25Manifest(kv);
    const failed = old.shards[0];
    const guardedKv = { ...kv, delete: async (scope: string, key: string) => {
      if (scope === failed.scope && key === failed.key) throw new Error("cleanup unavailable");
      await kv.delete(scope, key);
    }};
    bm25.add(makeObs({ id: "new", title: "restart searchable evidence" }));
    const writer = new IndexPersistence(guardedKv as never, bm25, null);
    await writer.save({ requireSuccess: true });
    writer.stop(); initial.stop();
    expect(await kv.get(failed.scope, failed.key)).not.toBeNull();
    const loader = new IndexPersistence(kv as never, new SearchIndex(), null);
    const restored = (await loader.load()).bm25!;
    expect(restored.search("searchable")[0]?.obsId).toBe("new");
    const restarted = new IndexPersistence(kv as never, restored, null);
    await restarted.save({ requireSuccess: true });
    expect(await kv.get(failed.scope, failed.key)).toBeNull();
    expect((await restarted.load()).bm25?.search("searchable")[0]?.obsId).toBe("new");
    restarted.stop(); loader.stop();
  });

  it.each(["active", "foreign"])("preserves %s state when obsolete descriptors are invalid", async kind => {
    const initial = new IndexPersistence(kv as never, makeBm25("kept", "protected content"), null);
    await initial.save({ requireSuccess: true }); initial.stop();
    const manifest = await getBm25Manifest(kv);
    const protectedShard = kind === "active" ? manifest.shards[0] : { scope: "user:original", key: "data", chars: 8 };
    if (kind === "foreign") await kv.set(protectedShard.scope, protectedShard.key, "original");
    const protectedValue = await kv.get(protectedShard.scope, protectedShard.key);
    await kv.set(BM25_SCOPE, BM25_MANIFEST_KEY, { ...manifest, obsoleteShards: [protectedShard] });
    const restarted = new IndexPersistence(kv as never, new SearchIndex(), null);
    const loaded = (await restarted.load()).bm25!;
    const writer = new IndexPersistence(kv as never, loaded, null);
    await expect(writer.save({ requireSuccess: true })).rejects.toThrow("Invalid obsolete index shard descriptor");
    expect(await kv.get(protectedShard.scope, protectedShard.key)).toEqual(protectedValue);
    restarted.stop(); writer.stop();
  });

  it("performs the first requested save after loading in a new persistence instance", async () => {
    const bm25 = makeBm25("original", "restart evidence");
    const first = new IndexPersistence(kv as never, bm25, null);
    await first.save({ requireSuccess: true });
    const old = await getBm25Manifest(kv);
    const loaded = (await first.load()).bm25!;
    const restarted = new IndexPersistence(kv as never, loaded, null);
    await restarted.save({ requireSuccess: true });
    expect((await getBm25Manifest(kv)).generation).not.toBe(old.generation);
    expect((await restarted.load()).bm25?.serialize()).toBe(loaded.serialize());
  });

  it("falls back to the default shard size for fractional values below one", async () => {
    const bm25 = makeBm25("obs_fraction", "fractional shard config");
    let newShardWrites = 0;
    const guardedKv = {
      ...kv,
      set: vi.fn(async <T>(scope: string, key: string, data: T): Promise<T> => {
        if (scope.includes(":gen_fraction:")) {
          newShardWrites += 1;
          if (newShardWrites > 3) {
            throw new Error("fractional shard size caused zero-width shards");
          }
        }
        return kv.set(scope, key, data);
      }),
    };

    await new IndexPersistence(guardedKv as never, bm25, null, {
      shardChars: 0.5,
      createGeneration: () => "gen_fraction",
    }).save();

    const manifest = await getBm25Manifest(kv);
    expect(manifest.generation).toBe("gen_fraction");
    expect(manifest.shards.length).toBe(1);
    expect(newShardWrites).toBe(1);
  });

  it("keeps the previous generation when a shard write fails before manifest commit", async () => {
    const previous = makeBm25("obs_old", "alpha previous snapshot");
    await new IndexPersistence(kv as never, previous, null, {
      shardChars: 80,
      createGeneration: () => "gen_old",
    }).save();
    const previousManifest = await getBm25Manifest(kv);

    let newShardWrites = 0;
    const failingKv = {
      ...kv,
      set: vi.fn(async <T>(scope: string, key: string, data: T): Promise<T> => {
        if (scope.includes(":gen_new:")) {
          newShardWrites += 1;
          if (newShardWrites === 2) throw new Error("shard write failed");
        }
        return kv.set(scope, key, data);
      }),
    };

    const next = makeBm25("obs_new", "bravo new snapshot");
    await new IndexPersistence(failingKv as never, next, null, {
      shardChars: 80,
      createGeneration: () => "gen_new",
    }).save();

    await expect(kv.get(BM25_SCOPE, BM25_MANIFEST_KEY)).resolves.toMatchObject(
      previousManifest,
    );
    await expect(
      kv.get("mem:index:bm25:bm25:gen_new:00000", "data"),
    ).resolves.toBeNull();
    const loaded = await new IndexPersistence(
      kv as never,
      new SearchIndex(),
      null,
    ).load();
    expect(loaded.bm25!.search("alpha").length).toBe(1);
    expect(loaded.bm25!.search("bravo").length).toBe(0);
  });

  it("keeps the previous generation when manifest set rejects before commit", async () => {
    const previous = makeBm25("obs_old", "alpha previous snapshot");
    await new IndexPersistence(kv as never, previous, null, {
      shardChars: 80,
      createGeneration: () => "gen_old",
    }).save();
    const previousManifest = await getBm25Manifest(kv);

    const failingKv = {
      ...kv,
      set: vi.fn(async <T>(scope: string, key: string, data: T): Promise<T> => {
        if (scope === BM25_SCOPE && key === BM25_MANIFEST_KEY && (data as TestIndexShardManifest).generation === "gen_new") {
          throw new Error("manifest write failed");
        }
        return kv.set(scope, key, data);
      }),
    };

    const next = makeBm25("obs_new", "bravo new snapshot");
    await new IndexPersistence(failingKv as never, next, null, {
      shardChars: 80,
      createGeneration: () => "gen_new",
    }).save();

    await expect(kv.get(BM25_SCOPE, BM25_MANIFEST_KEY)).resolves.toMatchObject(
      previousManifest,
    );
    await expect(
      kv.get("mem:index:bm25:bm25:gen_new:00000", "data"),
    ).resolves.toBeNull();
    const loaded = await new IndexPersistence(
      kv as never,
      new SearchIndex(),
      null,
    ).load();
    expect(loaded.bm25!.search("alpha").length).toBe(1);
    expect(loaded.bm25!.search("bravo").length).toBe(0);
  });

  it("keeps a generation loadable when manifest set commits before rejecting", async () => {
    const previous = makeBm25("obs_old", "alpha previous snapshot");
    await new IndexPersistence(kv as never, previous, null, {
      shardChars: 80,
      createGeneration: () => "gen_old",
    }).save();

    const failingKv = {
      ...kv,
      set: vi.fn(async <T>(scope: string, key: string, data: T): Promise<T> => {
        if (scope === BM25_SCOPE && key === BM25_MANIFEST_KEY && (data as TestIndexShardManifest).generation === "gen_new") {
          await kv.set(scope, key, data);
          throw new Error("manifest write timed out after commit");
        }
        return kv.set(scope, key, data);
      }),
    };

    const next = makeBm25("obs_new", "bravo new snapshot");
    await new IndexPersistence(failingKv as never, next, null, {
      shardChars: 80,
      createGeneration: () => "gen_new",
    }).save();

    const manifest = await getBm25Manifest(kv);
    expect(manifest.generation).toBe("gen_new");
    await expect(
      kv.get("mem:index:bm25:bm25:gen_new:00000", "data"),
    ).resolves.toEqual(expect.any(String));
    const loaded = await new IndexPersistence(
      kv as never,
      new SearchIndex(),
      null,
    ).load();
    expect(loaded.bm25!.search("bravo").length).toBe(1);
  });

  it("deletes a shard that committed before set rejected", async () => {
    const previous = makeBm25("obs_old", "alpha previous snapshot");
    await new IndexPersistence(kv as never, previous, null, {
      shardChars: 80,
      createGeneration: () => "gen_old",
    }).save();
    const previousManifest = await getBm25Manifest(kv);

    const failingKv = {
      ...kv,
      set: vi.fn(async <T>(scope: string, key: string, data: T): Promise<T> => {
        if (scope === "mem:index:bm25:bm25:gen_new:00000") {
          await kv.set(scope, key, data);
          throw new Error("state::set timed out after commit");
        }
        return kv.set(scope, key, data);
      }),
    };

    const next = makeBm25("obs_new", "bravo new snapshot");
    await new IndexPersistence(failingKv as never, next, null, {
      shardChars: 80,
      createGeneration: () => "gen_new",
    }).save();

    await expect(kv.get(BM25_SCOPE, BM25_MANIFEST_KEY)).resolves.toMatchObject(
      previousManifest,
    );
    await expect(
      kv.get("mem:index:bm25:bm25:gen_new:00000", "data"),
    ).resolves.toBeNull();
    const loaded = await new IndexPersistence(
      kv as never,
      new SearchIndex(),
      null,
    ).load();
    expect(loaded.bm25!.search("alpha").length).toBe(1);
    expect(loaded.bm25!.search("bravo").length).toBe(0);
  });

  it("loads the new generation even when old generation cleanup fails", async () => {
    const previous = makeBm25("obs_old", "alpha previous snapshot");
    await new IndexPersistence(kv as never, previous, null, {
      shardChars: 80,
      createGeneration: () => "gen_old",
    }).save();

    const cleanupKv = {
      ...kv,
      delete: vi.fn(async () => {
        throw new Error("cleanup failed");
      }),
    };
    const next = makeBm25("obs_new", "bravo new snapshot");
    await new IndexPersistence(cleanupKv as never, next, null, {
      shardChars: 80,
      createGeneration: () => "gen_new",
    }).save();

    const manifest = await getBm25Manifest(kv);
    expect(manifest.generation).toBe("gen_new");
    expect(cleanupKv.delete).toHaveBeenCalled();
    const loaded = await new IndexPersistence(
      kv as never,
      new SearchIndex(),
      null,
    ).load();
    expect(loaded.bm25!.search("bravo").length).toBe(1);
    expect(loaded.bm25!.search("alpha").length).toBe(0);
  });

  it.each(["bucket", "meta"] as const)("recovers durable vector changes after %s checkpoint failure while BM25 publishes", async failurePoint => {
    const initial = new IndexPersistence(kv as never, makeBm25("obs_old", "alpha previous snapshot"), makeVector("obs_old"));
    await initial.save({ requireSuccess: true });
    initial.stop();
    const failingKv = { ...kv, set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (failurePoint === "meta" ? scope === BM25_SCOPE && key === VECTOR_META_KEY : scope.startsWith(`${BM25_SCOPE}:vec:`)) throw Error("vector checkpoint failed");
      return kv.set(scope, key, data);
    }};
    const target = new VectorIndex();
    const writer = new IndexPersistence(failingKv as never, makeBm25("obs_new", "bravo new snapshot"), target);
    const before = await writer.load();
    target.restoreFrom(before.vector!, { persisted: true });
    target.remove("obs_old");
    target.add("obs_new", "ses_1", new Float32Array([0.4, 0.5, 0.6]));
    await expect(writer.save({ requireSuccess: true })).rejects.toThrow("vector checkpoint failed");
    writer.stop();
    expect(await kv.get(KV.vectorPendingLog, "obs_old")).toMatchObject({ id: "obs_old", t: 1 });
    expect(await kv.get(KV.vectorPendingLog, "obs_new")).toMatchObject({ id: "obs_new", e: expect.any(String) });
    const restartedTarget = new VectorIndex();
    const restarted = new IndexPersistence(kv as never, new SearchIndex(), restartedTarget);
    const checkpoint = await restarted.load();
    expect(checkpoint.bm25!.search("bravo")).toHaveLength(1);
    restartedTarget.restoreFrom(checkpoint.vector!, { persisted: true });
    const replay = await restarted.replayPendingLog(3);
    expect(replay).toMatchObject({ entries: 2, added: 1, skipped: 0 });
    expect(restartedTarget.has("obs_old")).toBe(false);
    expect(restartedTarget.has("obs_new")).toBe(true);
    expect(restartedTarget.size).toBe(1);
    restarted.stop();
  });

  it("fails closed when a manifest shard is missing", async () => {
    const bm25 = makeBm25("obs_1", "alpha sharded snapshot");
    await new IndexPersistence(kv as never, bm25, null, {
      shardChars: 80,
      createGeneration: () => "gen_missing",
    }).save();
    const manifest = await getBm25Manifest(kv);
    await kv.delete(manifest.shards[0].scope, manifest.shards[0].key);

    const loaded = await new IndexPersistence(
      kv as never,
      new SearchIndex(),
      null,
    ).load();

    expect(loaded.bm25).toBeNull();
  });

  it("fails closed when a manifest shard length mismatches", async () => {
    const bm25 = makeBm25("obs_1", "alpha sharded snapshot");
    await new IndexPersistence(kv as never, bm25, null, {
      shardChars: 80,
      createGeneration: () => "gen_mismatch",
    }).save();
    const manifest = await getBm25Manifest(kv);
    const firstShard = manifest.shards[0];
    const chunk = await kv.get<string>(firstShard.scope, firstShard.key);
    await kv.set(firstShard.scope, firstShard.key, `${chunk}x`);

    const loaded = await new IndexPersistence(
      kv as never,
      new SearchIndex(),
      null,
    ).load();

    expect(loaded.bm25).toBeNull();
  });

  it("fails closed before reading invalid shard descriptors", async () => {
    await kv.set<TestIndexShardManifest>(BM25_SCOPE, BM25_MANIFEST_KEY, {
      v: 1,
      chars: 10,
      shards: [{ scope: "", key: "data", chars: 10 }],
    });
    const guardedKv = {
      ...kv,
      get: vi.fn(async <T>(scope: string, key: string): Promise<T | null> => {
        if (scope === "") {
          throw new Error("invalid shard descriptor was read");
        }
        return kv.get(scope, key);
      }),
    };

    const loaded = await new IndexPersistence(
      guardedKv as never,
      new SearchIndex(),
      null,
    ).load();

    expect(loaded.bm25).toBeNull();
    expect(guardedKv.get).not.toHaveBeenCalledWith("", "data");
  });

  it("scheduleSave coalesces multiple calls", async () => {
    const bm25 = new SearchIndex();
    const persistence = new IndexPersistence(kv as never, bm25, null);

    persistence.scheduleSave();
    persistence.scheduleSave();
    persistence.scheduleSave();

    await expect(kv.get(BM25_SCOPE, BM25_MANIFEST_KEY)).resolves.toBeNull();

    vi.advanceTimersByTime(5000);
    await vi.runAllTimersAsync();

    const saved = await kv.get<string>(BM25_SCOPE, BM25_MANIFEST_KEY);
    expect(saved).not.toBeNull();
  });

  it("does not postpone the first checkpoint during sustained writes", async () => {
    const bm25 = new SearchIndex();
    bm25.add(makeObs({ id: "obs_first", title: "first write" }));
    const persistence = new IndexPersistence(kv as never, bm25, null);
    persistence.scheduleSave();
    for (let i = 1; i <= 4; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      bm25.add(makeObs({ id: `obs_${i}`, title: `write ${i}` }));
      persistence.scheduleSave();
    }
    await expect(kv.get(BM25_SCOPE, BM25_MANIFEST_KEY)).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await kv.get(BM25_SCOPE, BM25_MANIFEST_KEY)).not.toBeNull();
    const loaded = await persistence.load();
    expect(loaded.bm25?.size).toBe(5);
    bm25.add(makeObs({ id: "obs_later", title: "later write" }));
    persistence.scheduleSave();
    await vi.advanceTimersByTimeAsync(5000);
    expect((await persistence.load()).bm25?.size).toBe(6);
  });

  it("stop clears the pending timer", async () => {
    const bm25 = new SearchIndex();
    bm25.add(makeObs({ id: "obs_1", title: "auth handler" }));
    const persistence = new IndexPersistence(kv as never, bm25, null);

    persistence.scheduleSave();
    persistence.stop();

    vi.advanceTimersByTime(10000);
    const saved = await kv.get<string>(BM25_SCOPE, BM25_MANIFEST_KEY);
    expect(saved).toBeNull();
  });

  it("returns null indexes when nothing has been saved", async () => {
    const bm25 = new SearchIndex();
    const persistence = new IndexPersistence(kv as never, bm25, null);

    const loaded = await persistence.load();
    expect(loaded.bm25).toBeNull();
    expect(loaded.vector).toBeNull();
  });

  it("coalesces slow writes while every required caller waits for its covering snapshot", async () => {
    const bm25 = makeBm25("first", "first evidence");
    const serialize = vi.spyOn(bm25, "serialize"); let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(ok => { release = ok; }); const started = new Promise<void>(ok => { entered = ok; });
    const originalSet = kv.set.bind(kv); let blocked = false;
    kv.set = vi.fn(async (scope, key, value) => { if (!blocked) { blocked = true; entered(); await gate; } return originalSet(scope, key, value); }) as typeof kv.set;
    const persistence = new IndexPersistence(kv as never, bm25, null);
    const first = persistence.save({ requireSuccess: true }); await started;
    bm25.add(makeObs({ id: "last", title: "latest evidence" }));
    let completed = false; const calls = Promise.all(Array.from({ length: 20 }, () => persistence.save({ requireSuccess: true }))).then(() => { completed = true; });
    expect(completed).toBe(false); release(); await first; await calls;
    expect(serialize).toHaveBeenCalledTimes(2);
    expect((await persistence.load()).bm25?.has("last")).toBe(true); persistence.stop();
  });

  it("retries a quiet scheduled outage with a bounded budget and stops retrying after stop", async () => {
    vi.useFakeTimers(); const bm25 = makeBm25("retry", "retry evidence");
    const originalSet = kv.set.bind(kv); let offline = true;
    kv.set = vi.fn(async (scope, key, value) => { if (offline) throw Error("offline"); return originalSet(scope, key, value); }) as typeof kv.set;
    const persistence = new IndexPersistence(kv as never, bm25, null);
    persistence.scheduleSave(); await vi.advanceTimersByTimeAsync(5000); const initialCalls = vi.mocked(kv.set).mock.calls.length;
    offline = false; await vi.advanceTimersByTimeAsync(5000);
    expect(vi.mocked(kv.set).mock.calls.length).toBeGreaterThan(initialCalls);
    expect((await persistence.load()).bm25?.has("retry")).toBe(true);
    bm25.add(makeObs({ id: "pending", title: "pending" })); offline = true; persistence.scheduleSave(); await vi.advanceTimersByTimeAsync(5000);
    persistence.stop(); const stoppedCalls = vi.mocked(kv.set).mock.calls.length; await vi.advanceTimersByTimeAsync(60000);
    expect(vi.mocked(kv.set).mock.calls.length).toBe(stoppedCalls); vi.useRealTimers();
  });

  it("does not spin indefinitely during a persistent scheduled outage", async () => {
    vi.useFakeTimers(); const bm25 = makeBm25("outage", "evidence"); const set = vi.fn(async (_scope: string, _key: string, _value: unknown) => { throw Error("offline"); });
    const persistence = new IndexPersistence({ ...kv, set } as never, bm25, null);
    persistence.scheduleSave(); await vi.runAllTimersAsync();
    expect(set.mock.calls.filter(([scope, key]) => scope === BM25_SCOPE && key === BM25_MANIFEST_KEY)).toHaveLength(4); expect(set.mock.calls.filter(([scope]) => String(scope).startsWith("mem:index:bm25:bm25:"))).toHaveLength(0); expect(vi.getTimerCount()).toBe(0); persistence.stop(); vi.useRealTimers();
  });

  it("scheduled save swallows kv.set rejection without unhandledRejection (#204)", async () => {
    const failingKv = {
      ...mockKV(),
      set: vi.fn(async () => {
        const err = new Error(
          "TIMEOUT: invocation timed out after 30000ms",
        ) as Error & { code?: string; function_id?: string };
        err.code = "TIMEOUT";
        err.function_id = "state::set";
        throw err;
      }),
    };
    const bm25 = new SearchIndex();
    bm25.add(makeObs({ id: "obs_1", title: "auth handler" }));
    const persistence = new IndexPersistence(failingKv as never, bm25, null);

    let unhandled = false;
    const onUnhandled = () => {
      unhandled = true;
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      persistence.scheduleSave();
      vi.advanceTimersByTime(5000);
      await vi.runAllTimersAsync();
      // give microtasks a chance to flush
      await Promise.resolve();
      expect(failingKv.set).toHaveBeenCalled();
      expect(unhandled).toBe(false);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("save() does not throw when kv.set rejects (#204)", async () => {
    const failingKv = {
      ...mockKV(),
      set: vi.fn(async () => {
        throw new Error("TIMEOUT");
      }),
    };
    const bm25 = new SearchIndex();
    bm25.add(makeObs({ id: "obs_1", title: "auth handler" }));
    const persistence = new IndexPersistence(failingKv as never, bm25, null);

    await expect(persistence.save()).resolves.toBeUndefined();
  });

  it("reports required save failure without poisoning the queue or changing best-effort callers", async () => {
    const originalSet = kv.set.bind(kv);
    kv.set = vi.fn(async () => { throw new Error("injected storage outage"); }) as typeof kv.set;
    const bm25 = makeBm25("required-save", "persisted evidence");
    const persistence = new IndexPersistence(kv as never, bm25, null);
    await expect(persistence.save({ requireSuccess: true })).rejects.toThrow("injected storage outage");
    await expect(persistence.save()).resolves.toBeUndefined();
    kv.set = originalSet;
    await expect(persistence.save({ requireSuccess: true })).resolves.toBeUndefined();
    expect((await persistence.load()).bm25?.search("evidence")[0]?.obsId).toBe("required-save");
  });

  // #797: first run after upgrading to 0.9.25 crashed with
  // 'TypeError: Cannot read properties of undefined (reading "v")'
  // because some iii-state adapters return `undefined` (not `null`)
  // for a missing key. The load path's `value !== null` check passed
  // undefined to loadManifestData, which then read `undefined.v`.
  it("load() returns null instead of crashing when kv.get returns undefined for the manifest (#797)", async () => {
    const undefinedKv = {
      ...mockKV(),
      get: vi.fn(async () => undefined),
    };
    const persistence = new IndexPersistence(
      undefinedKv as never,
      new SearchIndex(),
      null,
    );

    const loaded = await persistence.load();
    expect(loaded.bm25).toBeNull();
    expect(loaded.vector).toBeNull();
  });

  it("load() does not crash when a manifest row value is the wrong shape (#797)", async () => {
    const wrongShapeKv = {
      ...mockKV(),
      get: vi.fn(async () => "not-a-manifest"),
    };
    const persistence = new IndexPersistence(
      wrongShapeKv as never,
      new SearchIndex(),
      null,
    );

    await expect(persistence.load()).resolves.toBeDefined();
  });
});

describe("managed Windows index checkpoint", () => {
  it("requires an unsaved keyword revision to be flushed before the writer can close", async () => {
    const kv = mockKV();
    const keywords = makeBm25("first", "first keyword generation");
    const persistence = new IndexPersistence(kv as never, keywords, null, { managedClose: true });
    await persistence.save({ requireSuccess: true });
    keywords.add(makeObs({ id: "second", title: "unflushed keyword generation" }));
    expect(await persistence.checkpointForManagedClose(performance.now() + 5000)).toMatchObject({ kind: "unknown" });
  });

  it("checkpoints a retained embedding buffer and verifies its bytes on a cold read", async () => {
    const kv = mockKV();
    const vectors = new VectorIndex();
    const persistence = new IndexPersistence(kv as never, vectors, { managedClose: true });
    const values = new Float32Array([1, 2, 3]);
    vectors.add("retained", "session", values);
    await persistence.save({ requireSuccess: true });
    values[0] = 7;
    expect(await persistence.checkpointForManagedClose(performance.now() + 5000)).toEqual({ kind: "index_kv_acks_complete" });
    const boot = new IndexPersistence(kv as never, new VectorIndex());
    try { expect([...(await boot.load()).vector!.get("retained")!.embedding]).toEqual([7, 2, 3]); }
    finally { boot.stop(); }
  });

  it("holds acknowledgement when an embedding changes in place during the last write", async () => {
    const kv = mockKV();
    const vectors = new VectorIndex();
    const values = new Float32Array([1, 2, 3]);
    const persistence = new IndexPersistence(kv as never, vectors, { managedClose: true });
    vectors.add("retained", "session", values);
    await persistence.flushPendingLog();
    const set = kv.set;
    kv.set = async (scope, key, row) => {
      const result = await set(scope, key, row);
      if (key === "vectors:meta") values[0] = 9;
      return result;
    };
    expect(await persistence.checkpointForManagedClose(performance.now() + 5000)).toMatchObject({ kind: "unknown" });
  });
});
