import { describe, expect, it } from "vitest";
import { collectAll, StateKV } from "../src/state/kv.js";

type Observation = { id: string; sessionId: string; emptyDeletion?: {state:string; version:number} };
const scope = "mem:obs:sample";
function fixture(fault?: "duplicate" | "count" | "identity") {
  const rows: Observation[] = Array.from({ length: 270 }, (_, i) => ({ id: "row-" + i, sessionId: "sample" }));
  rows[128]!.emptyDeletion = {state:"deleted",version:1};
  rows[260]!.emptyDeletion = {state:"restored",version:2};
  const calls: string[] = [];
  const sdk = { async trigger(request: {function_id:string;payload: {scope?:string;key?:string;offset?:number;limit?:number}}) {
    const {function_id, payload} = request;
    calls.push(function_id);
    if (function_id === "state::list_groups") return {groups:[scope]};
    if (function_id === "state::list_keys") return {keys:rows.map(row => row.id)};
    if (function_id === "state::get") return rows.find(row => row.id === payload.key) ?? null;
    if (function_id !== "state::list_page" || payload.scope !== scope) throw new Error("Unexpected RPC " + function_id);
    const offset = payload.offset!, limit = payload.limit!;
    const entries = rows.slice(offset,offset+limit).map(value => ({key:value.id,value}));
    if (fault === "duplicate" && offset > 0) entries[0]!.key = rows[0]!.id;
    if (fault === "identity" && offset === 128) entries[0]!.key = "different-native-key";
    const total = rows.length + (fault === "count" && offset === limit ? 1 : 0);
    return {entries,total,next_offset:offset+entries.length<total?offset+entries.length:null};
  }};
  return {kv:new StateKV(sdk as never,{requireDurability:true}),calls,rows};
}
describe("Windows managed state pages", () => {
  it("scans all physical pages, preserves restored rows and hides deleted rows on every public read",async () => {
    const {kv,calls,rows} = fixture();
    await kv.initializeObservationRecovery();
    expect(calls.filter(call => call === "state::list_page")).toHaveLength(3);
    const expected = rows.filter(row=>row.emptyDeletion?.state !== "deleted");
    expect(await kv.list(scope)).toEqual(expected);
    expect(await collectAll(kv,scope)).toEqual(expected);
    expect(await kv.getMany(scope,["row-128","row-260"])).toEqual([null,rows[260]]);
    expect(await kv.listKeys(scope)).toEqual(expected.map(row=>row.id));
    expect((await kv.listPage(scope,128)).entries.some(row=>row.key==="row-128")).toBe(false);
    expect((await kv.listPage(scope,128,{includeDeleted:true})).entries[0]!.key).toBe("row-128");
    expect((await kv.listPage(scope,{limit:400})).total).toBe(269);
    expect(calls).not.toContain("state::list");
  });
  it.each(["duplicate","count","identity"] as const)("fails the recovery scan when a later page has a %s discrepancy",async fault => {
    const {kv} = fixture(fault);
    await expect(kv.initializeObservationRecovery()).rejects.toThrow(/Duplicate native key|State scope changed|Observation recovery identity/);
  });
});

