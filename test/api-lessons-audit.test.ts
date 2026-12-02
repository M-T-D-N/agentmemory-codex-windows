import { describe, it, expect, vi } from "vitest";
import { registerApiTriggers } from "../src/triggers/api.js";

type Handler = (req: unknown) => Promise<{ status_code: number; body: Record<string, unknown> }>;

function setup() {
  const kv = {
    get: vi.fn(async (): Promise<unknown> => null),
    set: vi.fn(async (_scope: string, _key: string, value: unknown) => value),
    delete: vi.fn(async () => {}),
    list: vi.fn(async () => []),
  };
  const handlers = new Map<string, Handler>();
  const trigger = vi.fn(async (input: { function_id: string; payload: unknown }) => {
    if (input.function_id === "mem::lesson-save") return { success: true, action: "created", lesson: input.payload };
    return [];
  });
  const sdk = {
    registerFunction: (id: string, fn: Handler) => handlers.set(id, fn),
    registerTrigger: () => {},
    trigger,
    on: () => {},
  };
  registerApiTriggers(sdk as never, kv as never);
  const call = (id: string, req: { body?: unknown; query_params?: Record<string, string> }) =>
    handlers.get(id)!({ headers: {}, query_params: {}, body: {}, ...req });
  return { call, trigger, kv };
}

describe("POST /agentmemory/lessons/get", () => {
  it("returns a full lesson by ID within its project", async () => {
    const { call, kv } = setup();
    const lesson = { id: "lsn_1", project: "app", content: "A".repeat(350) };

    kv.get.mockResolvedValueOnce(lesson);

    const res = await call("api::lesson-get", { body: { lessonId: "lsn_1", project: "app" } });

    expect(res).toEqual({ status_code: 200, body: { success: true, lesson } });
    expect(kv.get).toHaveBeenCalledWith("mem:lessons", "lsn_1");
  });

  it("does not return another project's lesson when the caller names no project", async () => {
    const { call, kv } = setup();
    kv.get.mockResolvedValueOnce({ id: "lsn_1", project: "other", content: "private" });

    expect((await call("api::lesson-get", { body: { lessonId: "lsn_1" } })).status_code).toBe(404);
    expect((await call("api::lesson-get", { body: { lessonId: "lsn_1", project: "app" } })).status_code).toBe(404);
  });

  it("returns a project-less lesson and hides a deleted one", async () => {
    const { call, kv } = setup();
    kv.get.mockResolvedValueOnce({ id: "lsn_global", content: "shared" });
    kv.get.mockResolvedValueOnce({ id: "lsn_1", project: "app", deleted: true });

    expect((await call("api::lesson-get", { body: { lessonId: "lsn_global" } })).status_code).toBe(200);
    expect((await call("api::lesson-get", { body: { lessonId: "lsn_1", project: "app" } })).status_code).toBe(404);
  });

  it("rejects a missing lessonId and a non-string project", async () => {
    const { call } = setup();

    expect((await call("api::lesson-get", { body: {} })).status_code).toBe(400);
    expect((await call("api::lesson-get", { body: { lessonId: "   " } })).status_code).toBe(400);
    expect((await call("api::lesson-get", { body: { lessonId: "lsn_1", project: 7 } })).status_code).toBe(400);
  });
});

describe("POST /agentmemory/lessons sourceIds", () => {
  it("stores validated sourceIds so a lesson can link to sessions and memories", async () => {
    const { call, trigger } = setup();
    const res = await call("api::lesson-save", {
      body: { project: "infra", content: "Snapshot RDS before upgrades", sourceIds: [" ses_infra_1 ", "mem_abc", "ses_infra_1"] },
    });
    expect(res.status_code).toBe(201);
    const payload = trigger.mock.calls[0][0].payload as Record<string, unknown>;
    expect(payload.sourceIds).toEqual(["ses_infra_1", "mem_abc"]);
    expect(payload.source).toBe("manual");
  });

  it("defaults to no sources and rejects malformed sourceIds", async () => {
    const { call, trigger } = setup();
    expect((await call("api::lesson-save", { body: { project: "infra", content: "No sources" } })).status_code).toBe(201);
    expect((trigger.mock.calls[0][0].payload as Record<string, unknown>).sourceIds).toBeUndefined();

    for (const sourceIds of ["ses_1", [42], ["has space"], Array.from({ length: 51 }, (_, i) => `ses_${i}`)]) {
      const res = await call("api::lesson-save", { body: { project: "infra", content: "Bad", sourceIds } });
      expect(res.status_code).toBe(400);
    }
    expect(trigger).toHaveBeenCalledTimes(1);
  });
});

describe("GET /agentmemory/audit filters", () => {
  it("passes operation, date range and target text to the audit query", async () => {
    const { call, trigger } = setup();
    const res = await call("api::audit", {
      query_params: { operation: "forget", dateFrom: "2026-09-01", dateTo: "2026-09-30T23:59:59Z", q: "mem_", limit: "200" },
    });
    expect(res.status_code).toBe(200);
    expect(trigger.mock.calls[0][0]).toEqual({
      function_id: "mem::audit-query",
      payload: { operation: "forget", dateFrom: "2026-09-01", dateTo: "2026-09-30T23:59:59Z", query: "mem_", limit: 200 },
    });
  });

  it("rejects an invalid date", async () => {
    const { call, trigger } = setup();
    expect((await call("api::audit", { query_params: { dateFrom: "not-a-date" } })).status_code).toBe(400);
    expect(trigger).not.toHaveBeenCalled();
  });
});


describe("REST mutation error classification", () => {
  const busy = "Observation writers are active; recovery made no changes. Retry after they finish.";
  it.each(["api::import", "api::forget"])("reports admission contention as HTTP409 for %s", async (id) => {
    for (const error of [new Error(busy), { message: busy }, new Error("invocation_failed: " + busy)]) {
      const { call, trigger } = setup();
      trigger.mockRejectedValueOnce(error);
      const result = await call(id, { body: id === "api::import" ? { exportData: {} } : { memoryId: "owned-memory", project: "infra" } });
      expect(result).toMatchObject({ status_code: 409, body: { success: false, code: "observation_writers_active", retryable: true } });
    }
  });
  it("reports the exact forget ownership denial without changing scope", async () => {
    const { call, trigger } = setup();
    trigger.mockRejectedValueOnce(new Error("Forget ownership mismatch"));
    expect(await call("api::forget", { body: { memoryId: "foreign-memory", project: "infra" } }))
      .toMatchObject({ status_code: 403, body: { success: false, code: "ownership_mismatch", retryable: false } });
  });
  it.each(["api::import", "api::forget"])("keeps unrecognized storage failures as errors for %s", async (id) => {
    const { call, trigger } = setup();
    trigger.mockRejectedValueOnce(new Error("Canonical flush failed"));
    await expect(call(id, { body: id === "api::import" ? { exportData: {} } : { memoryId: "owned-memory", project: "infra" } }))
      .rejects.toThrow("Canonical flush failed");
  });
});
