import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { listenForFetch } from "./helpers/http-port.js";
import { KV } from "../src/state/schema.js";

vi.mock("../src/logger.js", () => ({logger: {info: vi.fn(), warn: vi.fn(), error: vi.fn()}}));

function example(sessionId: string) {
  return {eventId: "evc_running_spool_01", project: "spool-fixture", sessionId, cwd: "/fixture",
    hookType: "post_tool_use" as const, timestamp: "2026-12-01T03:14:15.000Z",
    data: {tool_name: "Bash", tool_input: {command: "echo synthetic"}, tool_output: sessionId}};
}
async function start(port: number, interval: number, kv: ReturnType<typeof mockKV>) {
  vi.resetModules();
  const dir = mkdtempSync(join(tmpdir(), "am-timer-queue-"));
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR", dir);
  vi.stubEnv("AGENTMEMORY_CAPTURE_RETRY_INTERVAL_MS", String(interval));
  vi.stubEnv("AGENTMEMORY_URL", `http://127.0.0.1:${port}`);
  vi.stubEnv("AGENTMEMORY_SECRET", "synthetic-loopback-only");
  const { registerCaptureFunctions } = await import("../src/functions/capture.js");
  const { registerObserveFunction } = await import("../src/functions/observe.js");
  const { DedupMap } = await import("../src/functions/dedup.js");
  const sdk = mockSdk({looseTrigger: true});
  const captureLocal = registerObserveFunction(sdk as never, kv as never, new DedupMap());
  const controller = registerCaptureFunctions(sdk as never, kv as never, {restPort: port, captureLocal, durableAfterMs: 3500});
  await controller.drainLocalSpool();
  controller.start();
  return {dir, sdk, controller};
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

it.each([false, true])("replays the final timed-out hook while its worker stays running (already observed: %s)", async alreadyObserved => {
  const kv = mockKV();
  const event = example("last-hook");
  const posts: unknown[] = [];
  let authenticated = false;
  const requestReceived = Promise.withResolvers<void>();
  const resumeSweep = Promise.withResolvers<void>();
  let delivery: Promise<string> | undefined;
  const responseTimeout = new AbortController();
  let worker: Awaited<ReturnType<typeof start>> | undefined;
  const server = createServer(async (req, res) => {
    if (req.url !== "/agentmemory/observe" || req.method !== "POST") {res.writeHead(404).end(); return;}
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    authenticated = req.headers.authorization === "Bearer synthetic-loopback-only";
    if (alreadyObserved) await worker!.sdk.trigger("mem::capture", {payload:body,eventId:body.eventId});
    posts.push(body);
    requestReceived.resolve();
    // Deliberately leave the HTTP response unanswered until the hook's own deadline.
  });
  await listenForFetch(server);
  const port = (server.address() as {port:number}).port;
  const url = `http://127.0.0.1:${port}`;
  try {
    worker = await start(port, 400, kv);
    // Hold one real periodic sweep until we inspect the queue left by the lost response.
    // Restore list before waiting so that HTTP ingress can still persist the first observation.
    let sweepStarted = false;
    const list = kv.list;
    kv.list = async scope => {
      if (scope === KV.captureInbox) {
        kv.list = list;
        sweepStarted = true;
        await resumeSweep.promise;
      }
      return list(scope);
    };
    await vi.waitFor(() => expect(sweepStarted).toBe(true), {timeout:5000});
    const { captureObservation } = await import("../src/hooks/_capture.js");
    const { spoolSummary } = await import("../src/capture/spool.js");
    // Exercise loss of an accepted request, independently of the time needed to open the socket.
    const responseBudgetMs = 160;
    const watchdog = AbortSignal.timeout(10_000);
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(
      AbortSignal.any([watchdog, responseTimeout.signal]),
    );
    delivery = captureObservation(event, responseBudgetMs);
    try {
      expect(timeout).toHaveBeenCalledWith(responseBudgetMs);
    } finally { timeout.mockRestore(); }
    await Promise.race([requestReceived.promise, delivery.then(() => { throw new Error("Hook finished before the server received the request"); })]);
    expect(authenticated).toBe(true);
    expect(posts).toEqual([event]);
    expect(kv.store.get(KV.observations(event.sessionId))?.size ?? 0).toBe(alreadyObserved ? 1 : 0);
    const deadline = AbortSignal.timeout(responseBudgetMs);
    deadline.addEventListener("abort", () => responseTimeout.abort(deadline.reason), {once:true});
    expect(await delivery).toBe("spooled");
    expect(deadline.aborted).toBe(true);
    expect(watchdog.aborted).toBe(false);
    expect(spoolSummary(url,{dir:worker.dir})).toMatchObject({records:1, retained:0});
    resumeSweep.resolve();
    // This unbound store retains the accepted row until it can prove durable storage.
    await vi.waitFor(() => expect(spoolSummary(url,{dir:worker!.dir})).toMatchObject({records:0, retained:1}), {timeout:5000, interval:30});
    const observations = [...(kv.store.get(KV.observations(event.sessionId))?.values() ?? [])];
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({sessionId:event.sessionId, timestamp:event.timestamp});
    const events = [...kv.store].filter(([scope]) => scope.startsWith("mem:capture:events:"))
      .flatMap(([,rows]) => [...rows.values()]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({eventId:event.eventId, project:event.project, sessionId:event.sessionId,
      observationId: (observations[0] as {id:string}).id});
    expect(posts).toHaveLength(1);
  } finally {
    responseTimeout.abort();
    resumeSweep.resolve();
    await delivery?.catch(() => {});
    await worker?.controller.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 20_000);

it("backs off an unavailable regular queue while checking due .sent proof, and stops with the worker", async () => {
  vi.useFakeTimers();
  const kv = Object.assign(mockKV(), {usesManagedState:true});
  const port = 42826;
  const url = `http://localhost:${port}`;
  const worker = await start(port, 1000, kv);
  const { appendSpool, retainSent, spoolSummary } = await import("../src/capture/spool.js");
  const regular = example("unavailable"), retained = example("awaiting-proof");
  const reads: number[] = [], proofReads: number[] = [];
  const get = kv.get;
  kv.get = async (scope,key) => {
    if (scope === KV.sessions && key === regular.sessionId) { reads.push(Date.now()); throw Error("synthetic State unavailable"); }
    if (scope === KV.sessions && key === retained.sessionId) proofReads.push(Date.now());
    return get(scope,key);
  };
  try {
    expect(appendSpool(url,regular.eventId,regular,"timeout",{dir:worker.dir}).spooled).toBe(true);
    for (let i=0; i<2; i++) await vi.advanceTimersByTimeAsync(1000);
    expect(reads.length).toBeGreaterThan(0);
    const before = reads.length;
    expect(retainSent(url,retained.eventId,retained,worker.controller.durability()!,{dir:worker.dir,now:Date.now()-120_000})).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(reads).toHaveLength(before);
    expect(proofReads.length).toBeGreaterThan(0);
    expect(spoolSummary(url,{dir:worker.dir}).records).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(reads.length).toBeGreaterThan(before);
  } finally { await worker.controller.stop(); }
  const afterStop = reads.length;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(reads).toHaveLength(afterStop);
});

it.each(["sweep", "retained", "regular"])("stopping during %s starts no further regular observations", async phase => {
  vi.useFakeTimers();
  const kv = Object.assign(mockKV(), {usesManagedState:true});
  const port = 42836, url = `http://localhost:${port}`;
  const worker = await start(port, 1000, kv);
  const { appendSpool, retainSent } = await import("../src/capture/spool.js");
  const last = example("must-remain"), first = example("in-flight"), kept = example("checking-proof");
  if (phase === "regular") appendSpool(url,first.eventId,first,"offline",{dir:worker.dir});
  appendSpool(url,last.eventId,last,"http-429",{dir:worker.dir});
  if (phase === "retained") {
    expect(retainSent(url,kept.eventId,kept,worker.controller.durability()!,
      {dir:worker.dir,now:Date.now()-120_000})).toBe(true);
  }
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let blocked = false, dispatches = 0;
  const list = kv.list, get = kv.get;
  kv.list = async scope => {
    if (phase === "sweep" && scope === KV.captureInbox) { blocked = true; await gate; }
    return list(scope);
  };
  kv.get = async (scope,key) => {
    if (scope === KV.sessions) {
      if (key === last.sessionId) dispatches++;
      if ((phase === "retained" && key === kept.sessionId) || (phase === "regular" && key === first.sessionId)) {
        blocked = true;
        await gate;
      }
    }
    return get(scope,key);
  };
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(blocked).toBe(true);
    const stopping = worker.controller.stop();
    release();
    await stopping;
    expect(dispatches).toBe(0);
    const records = readdirSync(worker.dir).filter(name => name.endsWith(".jsonl") && !name.includes(".sent-"))
      .flatMap(name => readFileSync(join(worker.dir,name),"utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)));
    expect(records).toContainEqual(expect.objectContaining({body:expect.objectContaining({sessionId:last.sessionId}), attempts:0}));
  } finally { release(); await worker.controller.stop(); }
});

it("leaves regular and retained evidence untouched with spooling disabled", async () => {
  vi.useFakeTimers();
  const kv = Object.assign(mockKV(), {usesManagedState:true});
  const port = 42846, url = `http://localhost:${port}`, event = example("disabled");
  const worker = await start(port,1000,kv);
  try {
    const {appendSpool,retainSent}=await import("../src/capture/spool.js");
    expect(appendSpool(url,event.eventId,event,"timeout",{dir:worker.dir}).spooled).toBe(true);
    expect(retainSent(url,event.eventId,event,worker.controller.durability()!,{dir:worker.dir,now:Date.now()-120_000})).toBe(true);
    const snapshot = () => readdirSync(worker.dir).sort().map(n => [n,readFileSync(join(worker.dir,n),"utf8")]);
    const before = snapshot();
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL","false");
    await vi.advanceTimersByTimeAsync(3000);
    expect(snapshot()).toEqual(before);
    expect(kv.store.get(KV.observations(event.sessionId))?.size ?? 0).toBe(0);
  } finally { await worker.controller.stop(); }
});
