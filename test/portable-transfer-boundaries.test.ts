import { describe, expect, it } from "vitest";
import { StateKV } from "../src/state/kv.js";
import { KV } from "../src/state/schema.js";
import { registerExportImportFunction } from "../src/functions/export-import.js";

const empty = { version: "0.9.33", exportedAt: "2026-01-01T00:00:00Z", sessions: [], memories: [], summaries: [], observations: {} };

function fixture(entries: Array<[string, string, unknown]>, unreadable?: string) {
  const rows = new Map<string, Map<string, unknown>>();
  for (const [scope, key, value] of entries) {
    const bucket = rows.get(scope) ?? new Map();
    bucket.set(key, value);
    rows.set(scope, bucket);
  }
  const functions = new Map<string, (data: unknown) => Promise<unknown>>();
  const writes: string[] = [];
  const sdk = {
    registerFunction: (id: string, handler: (data: unknown) => Promise<unknown>) => functions.set(id, handler),
    async trigger({ function_id: id, payload: p }: { function_id: string; payload: { scope: string; key: string } }) {
      const bucket = rows.get(p.scope) ?? new Map();
      if (id === "state::list_groups") return { groups: [...rows.keys()] };
      if (id === "state::list_keys") return { keys: [...bucket.keys()] };
      if (id === "state::list") return structuredClone([...bucket.values()]);
      if (id === "state::get") {
        if (p.scope + "/" + p.key === unreadable) throw Error("fixture read failed");
        return structuredClone(bucket.get(p.key) ?? null);
      }
      writes.push(id);
      throw Error("unexpected mutation: " + id);
    },
  };
  registerExportImportFunction(sdk as never, new StateKV(sdk as never), { transfer: "portable", blockReplace: false });
  return { call: (name: string, input: unknown) => functions.get("mem::" + name)!(input), writes };
}

describe("portable transfer with Windows lifecycle records", () => {
  it.each([KV.archiveStates, KV.codexCaptureExclusions, KV.graphObservationResults("orphan")])(
    "refuses both transfer directions for retained scope %s", async scope => {
      const f = fixture([[scope, "retained", { id: "retained" }]]);
      for (const [op, input] of [["export", { collections: "memories" }], ["import", { exportData: empty }]] as const) {
        expect(await f.call(op, input)).toMatchObject({ success: false, code: "LEGACY_NATIVE_SESSION_HOLD" });
      }
      expect(f.writes).toEqual([]);
    });
  it.each([{ collections: "memories" }, { maxSessions: 1, offset: 0 }])("finds native evidence outside selection %j", async selection => {
    const f = fixture([[KV.sessions, "a", { id: "a", project: "p" }], [KV.sessions, "b", { id: "b", project: "p" }],
      [KV.observations("b"), "o", { id: "o", sessionId: "b", codexSource: { kind: "user" } }]]);
    expect(await f.call("export", selection)).toMatchObject({ success: false, code: "LEGACY_NATIVE_SESSION_HOLD" });
    expect(f.writes).toEqual([]);
  });
  it("propagates an unreadable skip target before publishing any row", async () => {
    const f = fixture([], KV.observations("b") + "/o");
    const exportData = { ...empty, sessions: [{ id: "b", project: "p", startedAt: empty.exportedAt, status: "completed" }],
      observations: { b: [{ id: "o", sessionId: "b", timestamp: empty.exportedAt, title: "fixture", type: "discovery",
        facts: [], files: [], concepts: [], importance: 4 }] } };
    await expect(f.call("import", { exportData, strategy: "skip" })).rejects.toThrow("fixture read failed");
    expect(f.writes).toEqual([]);
  });
});
