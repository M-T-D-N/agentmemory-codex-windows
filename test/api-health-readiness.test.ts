import { afterEach, describe, expect, it, vi } from "vitest";
import { registerApiTriggers } from "../src/triggers/api.js";
import { createWorkerRuntimeShutdown } from "../src/worker-runtime-shutdown.js";
import { WorkerMutationLifecycle } from "../src/worker-lifecycle.js";
import { managedShutdownBridge } from "../src/shutdown-bridge.js";
import type { WorkerShutdownStatus } from "../src/shutdown.js";
import { KV } from "../src/state/schema.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

const secret = "SYNTHETIC_HEALTH_SECRET";
const privateError = "SYNTHETIC_PRIVATE_INIT_ERROR_C:/private/source";
const gate = () => {
  let resolve!: () => void, reject!: (reason: Error) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};
function controller(lifecycle = new WorkerMutationLifecycle({ managed: true }),
  overrides: Partial<Parameters<typeof createWorkerRuntimeShutdown>[0]> = {}) {
  return createWorkerRuntimeShutdown({ managed: true, lifecycle, stopTimers() {}, stopProducers: [],
    persistIndexes: async () => {}, flushWrites: async () => {}, closeTransports: async () => {},
    clearPidfile() {}, exit: vi.fn(), markFailedExit: vi.fn(), warn: vi.fn(), ...overrides });
}
function setup(shutdownStatus?: () => WorkerShutdownStatus | undefined, dependencyStatus: string | null = "healthy") {
  const kv = Object.assign(mockKV(), { requiresWriteRecovery: () => false });
  if (dependencyStatus !== null) kv.store.set(KV.health, new Map([["latest", { status: dependencyStatus }]]));
  const sdk = mockSdk({ looseTrigger: true });
  registerApiTriggers(sdk as never, kv as never, async () => ({ context: "", blocks: 0, tokens: 0 }),
    secret, undefined, undefined, undefined, undefined, undefined, shutdownStatus);
  const writes = { set: vi.spyOn(kv, "set"), update: vi.spyOn(kv, "update"), delete: vi.spyOn(kv, "delete") };
  const call = () => sdk.trigger("api::health", { headers: { authorization: "Bearer " + secret } }) as
    Promise<{ status_code: number; body: Record<string, any> }>;
  return { call, sdk, kv, writes };
}
afterEach(() => {
  vi.restoreAllMocks();
  const bridge = managedShutdownBridge(); bridge.request = undefined; bridge.requested = false;
  bridge.stoppers = []; bridge.listeners.clear();
});
describe("production health handler waits for its real lifecycle callback", () => {
  it("keeps delayed initialization starting503 and publishes real running200 only after completion", async () => {
    const held = gate(), lifecycle = new WorkerMutationLifecycle({ managed: true });
    let shutdown: ReturnType<typeof controller> | undefined;
    const initializing = lifecycle.run(async () => { await held.promise; shutdown = controller(lifecycle); });
    const status = vi.fn(() => shutdown?.status()), api = setup(status);
    try {
      for (let i = 0; i < 2; i++) {
        const response = await api.call(); expect(response.status_code).toBe(503);
        expect(response.body.status).toBe("starting"); expect(response.body.health.status).toBe("healthy");
        expect(response.body).not.toHaveProperty("shutdown");
      }
      expect(status).toHaveBeenCalledTimes(2);
    } finally { held.resolve(); await initializing; }
    const response = await api.call(); expect(response.status_code).toBe(200);
    expect(response.body).toMatchObject({ status: "healthy", shutdown: { state: "running" } });
    expect(response.body.shutdown).toEqual(shutdown!.status()); expect(status).toHaveBeenCalledTimes(3);
    for (const write of Object.values(api.writes)) expect(write).not.toHaveBeenCalled();
  });
  it("cannot become ready after an initialization rejection without a controller", async () => {
    const held = gate(), lifecycle = new WorkerMutationLifecycle({ managed: true });
    let shutdown: ReturnType<typeof controller> | undefined;
    const initializing = lifecycle.run(async () => { await held.promise; shutdown = controller(lifecycle); });
    const outcome = initializing.catch(() => "failed");
    const api = setup(() => shutdown?.status());
    expect((await api.call()).status_code).toBe(503);
    held.reject(new Error(privateError)); expect(await outcome).toBe("failed");
    const response = await api.call(); expect(response.status_code).toBe(503);
    expect(response.body.status).toBe("starting"); expect(response.body).not.toHaveProperty("shutdown");
    for (const value of [secret, privateError, "C:/private/source"]) expect(JSON.stringify(response)).not.toContain(value);
    for (const write of Object.values(api.writes)) expect(write).not.toHaveBeenCalled();
  });
  it.each(["healthy", "critical", "degraded"])("cannot report ready from a cached %s snapshot without its controller", async cached => {
    const response = await setup(() => undefined, cached).call();
    expect(response.status_code).toBe(503); expect(response.body.status).toBe("starting");
    expect(response.body).not.toHaveProperty("shutdown");
  });
  it.each(["healthy", null])("preserves callback-absent compatibility with snapshot %s", async cached => {
    const response = await setup(undefined, cached).call(); expect(response.status_code).toBe(200);
    expect(response.body.status).toBe("healthy"); expect(response.body).not.toHaveProperty("shutdown");
  });
  it("uses one undefined callback snapshot for both verdict and body", async () => {
    const real = controller(), status = vi.fn<() => WorkerShutdownStatus | undefined>()
      .mockReturnValueOnce(undefined).mockImplementation(() => real.status());
    const response = await setup(status).call(); expect(status).toHaveBeenCalledTimes(1);
    expect(response.status_code).toBe(503); expect(response.body.status).toBe("starting");
    expect(response.body).not.toHaveProperty("shutdown");
  });
  it("uses one running callback snapshot for both verdict and body", async () => {
    const real = controller(), status = vi.fn<() => WorkerShutdownStatus | undefined>()
      .mockReturnValueOnce(real.status()).mockReturnValue(undefined);
    const response = await setup(status).call(); expect(status).toHaveBeenCalledTimes(1);
    expect(response.status_code).toBe(200); expect(response.body.shutdown.state).toBe("running");
  });
  it("preserves the real stopping and stopped responses", async () => {
    const held = gate(), real = controller(undefined, { stopProducers: [() => held.promise] });
    const api = setup(real.status), stopping = real.request();
    try {
      const response = await api.call(); expect(response.status_code).toBe(503);
      expect(response.body).toMatchObject({ status: "stopping", shutdown: { state: "stopping" } });
    } finally { held.resolve(); await stopping; }
    const stopped = await api.call(); expect(stopped.status_code).toBe(503);
    expect(stopped.body).toMatchObject({ status: "stopping", shutdown: { state: "stopped" } });
  });
  it("preserves a real failed shutdown and its fixed safe failure reasons", async () => {
    const real = controller(undefined, { flushWrites: async () => { throw Error(privateError); } });
    await real.request(); const response = await setup(real.status).call();
    expect(response.status_code).toBe(503);
    expect(response.body).toMatchObject({ status: "shutdown_failed", shutdown: { state: "failed" } });
    expect(JSON.stringify(response)).not.toContain(privateError);
  });
  it.each([["critical", 503], ["degraded", 200]] as const)("preserves dependency %s policy after actual running", async (dependency, code) => {
    const real = controller(), response = await setup(real.status, dependency).call();
    expect(response.status_code).toBe(code); expect(response.body.status).toBe(dependency);
    expect(response.body.shutdown.state).toBe("running");
  });
  it("keeps the health route under existing auth middleware without new writes or provider calls", async () => {
    const api = setup(() => undefined);
    const registration = api.sdk.registerTrigger.mock.calls.find(([input]) => input.function_id === "api::health")![0];
    expect(registration.config).toMatchObject({ api_path: "/agentmemory/health", http_method: "GET", middleware_function_ids: ["middleware::api-auth"] });
    const auth = await api.sdk.trigger("middleware::api-auth", { request: { headers: {} } });
    expect(auth).toMatchObject({ action: "respond", response: { status_code: 401 } });
    const response = await api.call(); expect(JSON.stringify(response)).not.toContain(secret);
    for (const write of Object.values(api.writes)) expect(write).not.toHaveBeenCalled();
  });
  it("preserves livez's existing response outside the stronger health boundary", async () => {
    const api = setup(() => undefined);
    const response = await api.sdk.trigger("api::liveness", { headers: {} }) as { status_code: number; body: Record<string, unknown> };
    expect(response.status_code).toBe(200); expect(response.body.status).toBe("ok");
    expect(response.body).not.toHaveProperty("shutdown");
  });
});
