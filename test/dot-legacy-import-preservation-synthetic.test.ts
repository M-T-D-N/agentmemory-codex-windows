import { describe, it, expect, vi } from "vitest";
vi.mock("../src/logger.js", () => ({logger: {info: vi.fn(), warn: vi.fn(), error: vi.fn()}}));
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { mockKV } from "./helpers/mocks.js";
import { KV } from "../src/state/schema.js";

const input = { id: "synthetic-s1", project: "test-only", cwd: "synthetic", startedAt: "2026-01-01T00:00:00Z", status: "completed", observationCount: 0 };
describe("synthetic legacy import preservation", () => {
  for (const strategy of ["merge", "replace"] as const) {
    it(strategy + " must not mutate a held legacy session", async () => {
      const key = (scope: string, id: string) => JSON.stringify([scope, id]);
      const held = {...input, codexNativeCapture: true};
      const store = new Map<string, unknown>([[key(KV.sessions,input.id),held]]);
      const calls: string[] = [];
      const kv = {
        ...mockKV(),
        get: async (scope: string, id: string) => store.get(key(scope,id)) ?? null,
        list: async (scope: string) => [...store].filter(([k]) => JSON.parse(k)[0] === scope).map(([,v]) => v),
        set: async (scope: string, id: string, data: unknown) => { calls.push("set "+scope); store.set(key(scope,id),data); return data; },
        delete: async (scope: string, id: string) => { calls.push("delete "+scope); store.delete(key(scope,id)); },
      };
      const fns = new Map<string, (x: unknown) => Promise<{success:boolean}>>();
      registerExportImportFunction({registerFunction: (id: string, fn: never) => fns.set(id,fn)} as never, kv as never);
      const result = await fns.get("mem::import")!({strategy, exportData:{version:"0.9.33",exportedAt:input.startedAt,sessions:[input],observations:{},memories:[],summaries:[]}});
      expect({success:result.success,preserved:store.get(key(KV.sessions,input.id))===held,sessionMutations:calls.filter(c=>c.endsWith(KV.sessions))}).toEqual({success:false,preserved:true,sessionMutations:[]});
    });
  }
});
it("incomplete replace inventory must not delete other records or report success", async () => {
  const held = {...input, codexNativeCapture:true};
  const ordinary = {...input, id:"synthetic-other"};
  const sessions = new Map([[held.id,held],[ordinary.id,ordinary]]);
  const calls: string[] = [];
  const kv = {
    get: async (scope: string, id: string) => scope === KV.sessions ? sessions.get(id) ?? null : null,
    list: async (scope: string) => scope === KV.sessions ? [ordinary] : [],
    set: async (scope: string) => { calls.push("set "+scope); },
    delete: async (scope: string, id: string) => { calls.push("delete "+scope); if(scope===KV.sessions) sessions.delete(id); },
  };
  const fns = new Map<string, (x: unknown) => Promise<{success:boolean;code?:string}>>();
  registerExportImportFunction({registerFunction: (id: string, fn: never) => fns.set(id,fn)} as never, kv as never, { blockReplace: true });
  const result = await fns.get("mem::import")!({strategy:"replace",exportData:{version:"0.9.33",exportedAt:input.startedAt,sessions:[],observations:{},memories:[],summaries:[]}});
  expect({success:result.success,code:result.code,remaining:sessions.size,sessionWrites:calls.filter(x=>x.endsWith(KV.sessions))}).toEqual({success:false,code:"IMPORT_REPLACE_INVENTORY_UNVERIFIED",remaining:2,sessionWrites:[]});
});
