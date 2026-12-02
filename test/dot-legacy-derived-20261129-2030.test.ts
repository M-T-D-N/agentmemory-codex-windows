import { describe, expect, it, vi } from "vitest";
vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { mockKV } from "./helpers/mocks.js";
import { KV } from "../src/state/schema.js";

const time = "2026-01-01T00:00:00Z";
const row = (id: string) => ({ id, project: "synthetic-project", cwd: "synthetic", startedAt: time, status: "completed", observationCount: 0 });

describe("legacy r293 derived-property preflight, no native writes", () => {
  for (const strategy of ["merge", "skip"] as const) {
    for (const derived of ["summary", "observation"] as const) {
      it(strategy + ": a held session reached only through a " + derived + " prevents writing even an unrelated new session", async () => {
        const held = { ...row("synthetic-legacy"), codexNativeCapture: true };
        const dst = new Map([[held.id, held]]);
        const mutations: unknown[] = [];
        const calls: string[] = [];
        const state = {
          ...mockKV(),
          get: async (scope: string, key: string) => {
            calls.push(scope + ":" + key);
            return scope === KV.sessions ? dst.get(key) ?? null : null;
          },
          list: async () => [],
          set: async (...args: unknown[]) => { mutations.push(["set", ...args]); },
          delete: async (...args: unknown[]) => { mutations.push(["delete", ...args]); },
        };
        const fun = new Map<string, (input: unknown) => Promise<{success: boolean; code?: string}>>();
        registerExportImportFunction({registerFunction: (key: string, fn: never) => fun.set(key, fn)} as never, state as never, {blockReplace: true});
        const current = JSON.stringify([...dst]);
        const response = await fun.get("mem::import")!({strategy, exportData: {
          version: "0.9.30", exportedAt: time, sessions: [row("synthetic-new")], memories: [],
          summaries: derived === "summary" ? [{sessionId: held.id, project: held.project}] : [],
          observations: derived === "observation" ? {[held.id]: [{id: "synthetic-obs", sessionId: held.id, timestamp: time, hookType: "post_tool_use", raw: {}}]} : {},
        }});
        expect(response.success).toBe(false);
        expect(response.code).toMatch(/LEGACY_NATIVE_SESSION/);
        expect(calls).toContain(KV.sessions + ":" + held.id);
        expect(mutations).toEqual([]);
        expect(JSON.stringify([...dst])).toBe(current);
      });
    }
  }
});
