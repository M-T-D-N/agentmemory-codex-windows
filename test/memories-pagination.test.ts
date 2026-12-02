import { describe, it, expect, vi } from "vitest";
import { registerApiTriggers } from "../src/triggers/api.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { readFileSync } from "node:fs";

// /memories and /export must support count + pagination so the
// viewer and `agentmemory status` work on large corpora (8K+ memories)
// without timing out at the iii engine boundary.
describe("memories + export pagination (#544)", () => {
  const api = readFileSync("src/triggers/api.ts", "utf-8");

  it("api::memories accepts count=true and returns total + latestCount", () => {
    expect(api).toMatch(/req\.query_params\?\.\["count"\]\s*===\s*"true"/);
    // count must report the SAME scope as the list path (#554 follow-up).
    expect(api).toMatch(/total:\s*filtered\.length/);
    expect(api).toMatch(/latestCount:\s*currentMemoryHeads\(filtered\)\.length/);
  });

  it("api::memories accepts limit + offset query params", () => {
    expect(api).toMatch(/query_params\?\.\["limit"\]/);
    expect(api).toMatch(/query_params\?\.\["offset"\]/);
    expect(api).toMatch(/filtered\.slice\(offset/);
    expect(api).toMatch(/total:\s*filtered\.length/);
  });

  it("api::memories caps limit at 5000 to bound response size", () => {
    expect(api).toMatch(/Math\.min\(parsedLimit,\s*5000\)/);
  });

  it("api::export passes through validated session pagination and rejects invalid input before dispatch", async () => {
    const sdk = mockSdk();
    registerApiTriggers(sdk as never, mockKV() as never, "test-auth");
    const exported = vi.fn(async () => ({ success: true }));
    sdk.registerFunction("mem::export", exported);
    const headers = { authorization: "Bearer test-auth" };
    expect(await sdk.trigger("api::export", { headers, query_params: { maxSessions: "2", offset: "3" } })).toMatchObject({ status_code: 200 });
    expect(exported).toHaveBeenCalledExactlyOnceWith({ maxSessions: 2, offset: 3 });
    expect(await sdk.trigger("api::export", { headers, query_params: { maxSessions: "0", offset: "-1" } })).toMatchObject({ status_code: 400 });
    expect(exported).toHaveBeenCalledTimes(1);
  });

  it("viewer dashboard caps memories?latest fetch with limit", () => {
    const viewer = readFileSync("src/viewer/index.html", "utf-8");
    expect(viewer).toMatch(/memories\?project=\*&latest=true&limit=100/);
    expect(viewer).toContain("loadMoreMemories");
    expect(viewer).toContain("memoryQueryPath('&cursor='");
  });
});
