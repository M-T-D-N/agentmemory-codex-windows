import { describe, it, expect, vi } from "vitest";
vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import { mockKV } from "./helpers/mocks.js";
import { registerExportImportFunction } from "../src/functions/export-import.js";
const data = {version: "0.9.30", exportedAt: "2026-01-01T00:00:00Z", sessions: [], memories: [], summaries: [], observations: {}};
function handler(transfer: "portable" | "windows-lifecycle") {
  const handlers = new Map<string, (d: unknown) => Promise<{success: boolean; code?: string}>>();
  const accessed: string[] = [];
  const kv = mockKV();
  const state = { ...kv, get: async (scope: string, key: string) => { accessed.push("get"); return kv.get(scope, key); } };
  registerExportImportFunction({registerFunction: (id: string, f: never) => handlers.set(id, f)} as never, state as never, {transfer, blockReplace: true});
  return { call: handlers.get("mem::import")!, accessed };
}
describe.each(["portable", "windows-lifecycle"] as const)("%s validates import mode before store access", transfer => {
  for (const strategy of ["typo", "", null, false, 0, []]) it("rejects " + JSON.stringify(strategy), async () => {
    const {call, accessed} = handler(transfer);
    await expect(call({strategy, exportData: data})).resolves.toMatchObject({success: false, code: "IMPORT_STRATEGY_INVALID"});
    expect(accessed).toEqual([]);
  });
  for (const strategy of [undefined, "merge", "skip"]) it("retains " + String(strategy), async () => {
    const {call} = handler(transfer);
    await expect(call({strategy, exportData: data})).resolves.toMatchObject({success: true});
  });
  it("retains the Windows replace hold", async () => {
    const {call, accessed} = handler(transfer);
    await expect(call({strategy: "replace", exportData: data})).resolves.toMatchObject({success: false, code: "IMPORT_REPLACE_INVENTORY_UNVERIFIED"});
    expect(accessed).toEqual([]);
  });
});

