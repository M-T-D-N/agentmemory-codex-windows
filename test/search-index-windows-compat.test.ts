import { describe, expect, it } from "vitest";
import type { CompressedObservation } from "../src/types.js";
import { SearchIndex } from "../src/state/search-index.js";

const record = (id: string, sessionId = "s", timestamp = "2026-12-01T00:00:00Z") =>
  ({ id, sessionId, timestamp, title: "기록정리 진행상황", narrative: "기록정리 진행상황", type: "decision",
    subtitle: "", facts: [], concepts: [], files: [] } as unknown as CompressedObservation);

describe("Windows keyword index and upstream layers", () => {
  it("applies the caller filter before truncating both Korean ranking passes", () => {
    const index = new SearchIndex();
    index.add(record("private"), "memory");
    index.add(record("visible"), "memory");
    for (const query of ["진행", "기록정리 진행상황"]) {
      expect(index.search(query, 1, "memory", id => id === "visible").map(row => row.obsId)).toEqual(["visible"]);
      expect(index.search(query, 2, "memory", () => false)).toEqual([]);
    }
  });

  it.each(["진행상황", "진행", "행상황", "기록정리 진행상황"])("filters the requested layer before ranking %s", query => {
    const index = new SearchIndex();
    index.add(record("observation-row"), "observation");
    index.add(record("lesson-row"), "lesson");
    index.add(record("arbitrary-memory-id"), "memory");
    expect(index.search(query, 1, "memory").map(row => row.obsId)).toEqual(["arbitrary-memory-id"]);
    expect(index.search(query, 1, "observation").map(row => row.obsId)).toEqual(["observation-row"]);
  });
  it("retains explicit layers and vector-backfill timestamps through compact persistence", () => {
    const index = new SearchIndex();
    index.add(record("ambiguous"), "memory");
    const restored = SearchIndex.deserialize(index.serialize());
    expect(restored.layerOf("ambiguous")).toBe("memory");
    expect(restored.countMissingDocuments(() => false, "2026-11-30T00:00:00Z")).toBe(1);
  });
  it("reads both the r293 compact table and the upstream v3 entry table", () => {
    const old = {v:3,documents:[["mem_old","s",1]],terms:["alpha"],postings:[[0]],docTerms:[[0,[[0,1]]]],totalDocLength:1};
    const upstream = {v:3,entries:[["opaque",{obsId:"opaque",sessionId:"s",termCount:1,layer:"memory"}]],
      inverted:[["alpha",["opaque"]]],docTerms:[["opaque",[["alpha",1]]]],totalDocLength:1};
    for (const [encoded, expected] of [[old,"mem_old"],[upstream,"opaque"]] as const) {
      const index = SearchIndex.deserialize(JSON.stringify(encoded));
      expect(index.search("alpha",1,"memory").map(r=>r.obsId)).toEqual([expected]);
      expect(index.search("alpha",1,"observation")).toEqual([]);
    }
  });
  it("invalidates pending work after semantic rewrites while keeping the unchanged term dictionary", () => {
    const index = new SearchIndex();
    index.add(record("a"));
    const watched = index.watchRevision("a");
    const dictionaryRevision = index.revision;
    index.add(record("a"));
    expect(index.revision).toBe(dictionaryRevision);
    expect(watched.isCurrent()).toBe(false);
    const changed = index.watchRevision("a");
    index.add(record("a"),"memory");
    expect(changed.isCurrent()).toBe(false);
    expect(index.layerOf("a")).toBe("memory");
    index.clear();
    const absent = index.watchRevision("missing");
    index.clear();
    expect(absent.isCurrent()).toBe(false);
    absent.release();
  });
});
