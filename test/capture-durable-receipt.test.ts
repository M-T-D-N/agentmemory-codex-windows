import { seedCodexThreadIndex } from "./helpers/codex-index-fixture.js";
import { closeSync, fsyncSync, openSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirmedCaptureStore } from "../src/capture/spool.js";
import { initializeCodexSourceCapture } from "../src/functions/codex-source-capture.js";
import { createCapture } from "../src/capture/client.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { makeLogicalBodyBinding } from "../src/capture/body-binding.js";
import { captureEventScope } from "../src/capture/event-record.js";
import { registerCaptureFunctions } from "../src/functions/capture.js";
import { registerObserveFunction } from "../src/functions/observe.js";
import { DedupMap } from "../src/functions/dedup.js";
import { StateKV } from "../src/state/kv.js";
import { KV } from "../src/state/schema.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import type { HookPayload } from "../src/types.js";

const payload: HookPayload = {
  hookType: "post_tool_use", project: "test-project", sessionId: "test-session", cwd: "/fixture",
  timestamp: "2026-12-01T00:00:00.000Z", data: { tool_name: "read", tool_input: { path: "sample" }, tool_output: "fixture" },
};
const eventId = "evc_durable_fixture_01";
const binding = makeLogicalBodyBinding(payload, eventId)!;
type Row = Record<string, unknown>;
function boot(memory = mockKV(), requireDurability = true, managedClose = false,
  qualification: {verifiedSpoolStoreId?: string; verifiedSpoolKeys?: ReadonlySet<string>} = {}) {
  const sdk = mockSdk({ looseTrigger: true });
  const state = new StateKV(sdk as never, { requireDurability, backend: "file" });
  const kv = { ...memory,
    usesManagedState: state.usesManagedState, backend: state.backend,
    requiresWriteRecovery: () => state.requiresWriteRecovery(), flush: () => state.flush(),
  };
  const flushed = vi.fn(async () => ({ durability: "file-flush-v1", flushedScopes: 1 }));
  const cas = vi.fn(async (arg: {scope: string; key: string; expected?: unknown; value: unknown}) => {
    expect(arg.expected).toBeUndefined();
    const current = kv.store.get(arg.scope)?.get(arg.key);
    if (current !== undefined) return { swapped: false, current };
    await kv.set(arg.scope, arg.key, arg.value);
    return { swapped: true };
  });
  sdk.registerFunction("state::flush", flushed);
  sdk.registerFunction("state::compare-and-set", cas);
  const local = registerObserveFunction(sdk as never, kv as never, new DedupMap());
  const controller = registerCaptureFunctions(sdk as never, kv as never, {
    captureLocal: local, ...qualification, ...(managedClose ? {managedClose: true as const} : {}),
  });
  registerApiTriggers(sdk as never, kv as never);
  const postWire = async (body: Row) =>
    await sdk.trigger("api::observe", { body }) as {status_code: number; body: Row};
  const post = async (body = payload, id = eventId) =>
    await sdk.trigger("api::observe", { body: { ...body, eventId: id } }) as {status_code: number; body: Row};
  return { kv, state, post, postWire, flushed, cas, controller };
}
afterEach(() => { vi.restoreAllMocks(); });

describe("file-backed completed capture receipts at the registered observe endpoint", () => {
  it("confirms the committed input and reissues its receipt after response loss and worker replacement", async () => {
    const owner = boot();
    const disk = mockKV();
    owner.flushed.mockImplementation(async () => {
      // Replace volatile State with a snapshot taken only at a successful flush.
      for (const [scope, rows] of structuredClone(owner.kv.store)) disk.store.set(scope, rows);
      return { durability: "file-flush-v1", flushedScopes: 1 };
    });
    const first = await owner.post();
    expect(first.status_code).toBe(201);
    const expected = { version: 1, durability: "file-flush-v1", storeId: expect.stringMatching(/^[0-9a-f]{64}$/),
      project: payload.project, sessionId: payload.sessionId, eventId, bodyDigest: binding.sha256 };
    expect(first.body.captureReceipt).toEqual(expected);
    expect(owner.flushed).toHaveBeenCalled();
    expect(owner.cas).toHaveBeenCalledTimes(1);
    const replacement = boot(disk);
    const replay = await replacement.post();
    expect(replay.status_code).toBe(200);
    expect(replay.body).toMatchObject({ status: "duplicate", observationId: first.body.observationId });
    expect(replay.body.captureReceipt).toEqual(first.body.captureReceipt);
    expect(replay.body.bootId).not.toBe(first.body.bootId);
    expect(replacement.cas).not.toHaveBeenCalled();
    expect(await replacement.kv.list(KV.observations(payload.sessionId))).toHaveLength(1);
    const other = await boot().post();
    expect(other.body.captureReceipt).not.toEqual(first.body.captureReceipt);
  });

  it("returns a retryable failure with the original event ID only for addressed dispatch errors", async () => {
    const sdk = mockSdk({ looseTrigger: true });
    const failure = new TypeError("synthetic worker dispatch failure");
    const dispatch = vi.fn(async () => { throw failure; });
    sdk.registerFunction("mem::capture", dispatch);
    registerApiTriggers(sdk as never, mockKV() as never);
    const capture = { ...payload, eventId };
    const post = (body: Row) => sdk.trigger("api::observe", { body });

    expect(await post({ expectedStoreId: "a".repeat(64), capture })).toEqual({
      status_code: 503,
      body: { status: "rejected", eventId, retryable: true, error: "Store-addressed capture outcome is unconfirmed" },
    });
    await expect(post(capture)).rejects.toBe(failure);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("holds an addressed replay before any write to a replacement store", async () => {
    const original = boot();
    const first = await original.post();
    const storeId = (first.body.captureReceipt as Row).storeId;
    const captured = { ...payload, eventId: "evc_pinned_original_only" };
    const wire = { expectedStoreId: storeId, capture: captured };
    const other = boot();
    const held = await other.postWire(wire);
    expect(held.status_code).toBe(503);
    expect(held.body).toMatchObject({ eventId: captured.eventId, retryable: true });
    expect(other.kv.store.size).toBe(0);
    expect(other.cas).not.toHaveBeenCalled();
    expect(other.flushed).not.toHaveBeenCalled();

    const accepted = await original.postWire(wire);
    expect(accepted.status_code).toBe(201);
    expect(accepted.body.captureReceipt).toMatchObject({ storeId, eventId: captured.eventId });
    expect((await original.postWire(wire)).status_code).toBe(200);
    expect(await original.kv.list(KV.observations(payload.sessionId))).toHaveLength(2);
    const mixed = await other.postWire({ ...captured, ...wire });
    expect(mixed.status_code).toBe(400);
    expect(other.kv.store.size).toBe(0);
  });

  it("selects one durable identity for competing capture workers and preserves malformed identity records", async () => {
    const shared = mockKV();
    const a = boot(shared), b = boot(shared);
    const [first, second] = await Promise.all([
      a.post(payload, "evc_simultaneous_A"),
      b.post({...payload, sessionId: "second-session"}, "evc_simultaneous_B"),
    ]);
    expect(first.body.captureReceipt).toBeDefined();
    expect(second.body.captureReceipt).toMatchObject({storeId: (first.body.captureReceipt as Row).storeId});
    const {scope, key} = [...a.cas.mock.calls, ...b.cas.mock.calls][0]![0];
    const malformed = {schema: 1, storeId: "invalid"};
    await shared.set(scope, key, malformed);
    const replacement = boot(shared);
    expect((await replacement.post(payload, "evc_simultaneous_A")).body).not.toHaveProperty("captureReceipt");
    expect(await shared.get(scope, key)).toEqual(malformed);
  });

  it("requires the pre-provisioned logical store when starting with a private spool pin", async () => {
    const pinned = "9".repeat(64);
    const memory = mockKV();
    const scope = "mem:capture:private-store-binding", key = "identity-v1";
    const owner = boot(memory, true, false, {verifiedSpoolStoreId: pinned});
    expect((await owner.post()).body).not.toHaveProperty("captureReceipt");
    expect(await memory.get(scope, key)).toBeNull();
    await memory.set(scope, key, {schema: 1, storeId: pinned});
    expect((await owner.post()).body.captureReceipt).toMatchObject({storeId: pinned});
    expect(owner.cas).not.toHaveBeenCalled();
    const incomplete = boot(memory, true, false, {verifiedSpoolKeys: new Set(["fixture"])});
    expect((await incomplete.post()).body).not.toHaveProperty("captureReceipt");
    expect(incomplete.cas).not.toHaveBeenCalled();
  });

  it("does not confirm an unqualified backend, pending input, or the private close prototype", async () => {
    const portable = boot(mockKV(), false);
    expect((await portable.post()).body).toMatchObject({status: "accepted", state: "completed"});
    expect((await portable.post()).body).not.toHaveProperty("captureReceipt");
    expect(portable.flushed).not.toHaveBeenCalled();
    expect(portable.cas).not.toHaveBeenCalled();
    const owner = boot();
    await owner.kv.set(KV.captureInbox, binding.key, { eventId, status: "retrying", observationId: "obs_not_stored" });
    expect((await owner.post()).body).toMatchObject({ status: "duplicate", state: "retrying" });
    expect((await owner.post()).body).not.toHaveProperty("captureReceipt");
    expect(owner.flushed).not.toHaveBeenCalled();
    const closed = boot(mockKV(), true, true);
    const native = await closed.post();
    expect(native.body).not.toHaveProperty("captureReceipt");
    expect(native.body).not.toHaveProperty("bootId");
  });

  it.each(["throw", "wrong capability"])("withholds proof when the State flush reports %s", async mode => {
    const owner = boot();
    if (mode === "throw") owner.flushed.mockRejectedValue(new Error("synthetic flush failed"));
    else owner.flushed.mockResolvedValue({ durability: "unconfirmed", flushedScopes: 0 });
    const first = await owner.post();
    expect(first.body).toMatchObject({status: "accepted", state: "completed"});
    expect(first.body).not.toHaveProperty("captureReceipt");
    expect(owner.state.requiresWriteRecovery()).toBe(true);
    expect((await owner.post()).body).not.toHaveProperty("captureReceipt");
  });

  it("withholds proof when the State identity changes during flush", async () => {
    const owner = boot();
    const result = await owner.post();
    expect(result.body).toHaveProperty("captureReceipt");
    const {scope, key} = owner.cas.mock.calls[0]![0];
    owner.flushed.mockImplementation(async () => {
      await owner.kv.set(scope, key, {schema: 1, storeId: "0".repeat(64)});
      return {durability: "file-flush-v1", flushedScopes: 0};
    });
    expect((await owner.post()).body).not.toHaveProperty("captureReceipt");
    expect((await owner.post()).body).not.toHaveProperty("captureReceipt");
    expect(owner.cas).toHaveBeenCalledTimes(1);
  });

  it("detects a store replacement during the final canonical observation read", async () => {
    const owner = boot();
    const original = await owner.post();
    expect(original.body).toHaveProperty("captureReceipt");
    const { scope, key } = owner.cas.mock.calls[0]![0];
    const get = owner.kv.get.bind(owner.kv);
    let afterFlush = false;
    owner.flushed.mockImplementation(async () => {
      afterFlush = true;
      return {durability: "file-flush-v1", flushedScopes: 0};
    });
    vi.spyOn(owner.kv, "get").mockImplementation(async (group, item) => {
      const row = await get(group, item);
      if (afterFlush && group === KV.observations(payload.sessionId)) {
        await owner.kv.set(scope, key, {schema: 1, storeId: "1".repeat(64)});
      }
      return row;
    });
    expect((await owner.post()).body).not.toHaveProperty("captureReceipt");
  });

  it.each(["request body", "event id", "event project", "event session", "event body", "session project", "observation body", "deleted"])(
    "withholds proof when the %s differs from the completed event", async kind => {
      const owner = boot();
      const {body} = await owner.post();
      expect(body).toHaveProperty("captureReceipt");
      const eventRow = (await owner.kv.get<Row>(captureEventScope(binding.key), binding.key))!;
      const session = (await owner.kv.get<Row>(KV.sessions, payload.sessionId))!;
      const observation = (await owner.kv.get<Row>(KV.observations(payload.sessionId), String(body.observationId)))!;
      const changed = {...binding, sha256: "b".repeat(64)};
      if (kind === "event id") eventRow.eventId = "evc_unrelated";
      if (kind === "event project") eventRow.project = "different-project";
      if (kind === "event session") eventRow.sessionId = "different-session";
      if (kind === "event body") eventRow.logicalBodyBinding = changed;
      if (kind === "session project") session.project = "different-project";
      if (kind === "observation body") observation.logicalBodyBinding = changed;
      if (kind === "deleted") eventRow.state = "deleted";
      const replay = await owner.post(kind === "request body" ? {...payload, data: { tool_output: "changed" }} : payload);
      expect(replay.body).not.toHaveProperty("captureReceipt");
    },
  );
});

describe("client and registered observe", () => {
  const url = "http://127.0.0.1:23917";
  const clients: ReturnType<typeof createCapture>[] = [];
  const roots: string[] = [];

  function useSpool() {
    const root = mkdtempSync(join(tmpdir(), "capture-client-observe-"));
    roots.push(root);
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR", root);
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL", "true");
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "65536");
    return root;
  }
  function sender(post: Parameters<typeof createCapture>[1]) {
    const c = createCapture(url, post);
    clients.push(c);
    return c;
  }
  async function submit(owner: ReturnType<typeof boot>, wire: Row) {
    const response = await owner.postWire(wire);
    return { status: response.status_code, body: response.body };
  }
  function pendingFile(root: string) {
    const files = readdirSync(root).filter(n => n === "local-23917.jsonl" ||
      (n.startsWith("local-23917.draining-") && n.endsWith(".jsonl")));
    expect(files).toHaveLength(1);
    return readFileSync(join(root, files[0]!));
  }
  function retained(root: string) {
    const paths = readdirSync(root).filter(n => n.includes(".sent-") && n.endsWith(".jsonl"));
    return { files: paths.length, bytes: paths.reduce((n, f) => n + statSync(join(root, f)).size, 0) };
  }
  afterEach(() => {
    for (const client of clients.splice(0)) client.stop();
    vi.unstubAllEnvs();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("replays the original on-disk body after a lost response and releases exactly one confirmed observation", async () => {
    const root = useSpool();
    const owner = boot(), disk = mockKV();
    owner.flushed.mockImplementation(async () => {
      for (const [scope, rows] of structuredClone(owner.kv.store)) disk.store.set(scope, rows);
      return { durability: "file-flush-v1", flushedScopes: 1 };
    });
    const observations = async (o: ReturnType<typeof boot>) => o.kv.list(KV.observations(payload.sessionId));
    const responses: { status: number; body: Row }[] = [];
    const wires: Row[] = [];
    const first = sender(async wire => {
      wires.push(wire);
      responses.push(await submit(owner, wire));
      first.stop();
      throw new Error("Synthetic lost response after the registered API finished");
    });
    first.enqueue({ ...payload, eventId });
    await first.flush();
    expect(responses.map(r => r.status)).toEqual([201]);
    expect(responses[0]!.body.captureReceipt).toMatchObject({ eventId, bodyDigest: binding.sha256 });
    const pending = first.status();
    expect(pending).toMatchObject({ records: 1, retained: 0, refused: 0 });
    const raw = pendingFile(root);
    expect(raw.length).toBe(pending.bytes);
    expect(JSON.parse(raw.toString("utf8")).body).toEqual(wires[0]);
    expect(await observations(owner)).toHaveLength(1);
    const next = boot(disk);
    const restarted = sender(async wire => {
      wires.push(wire);
      const result = await submit(next, wire);
      responses.push(result);
      return result;
    });
    await restarted.flush();
    expect(wires).toHaveLength(2);
    expect(wires[1]).toEqual(wires[0]);
    expect(responses.map(r => r.status)).toEqual([201, 200]);
    expect(responses[1]!.body).toMatchObject({
      status: "duplicate", observationId: responses[0]!.body.observationId, captureReceipt: responses[0]!.body.captureReceipt,
    });
    expect(await observations(next)).toHaveLength(1);
    expect(restarted.status()).toMatchObject({ records: 0, bytes: 0, retained: 0, retainedBytes: 0, refused: 0 });
    expect(retained(root)).toEqual({ files: 0, bytes: 0 });
    process.stdout.write("joined-response-loss " + JSON.stringify({ pendingBytes: raw.length, statuses: responses.map(r => r.status), observations: (await observations(next)).length, finalBytes: restarted.status().bytes }) + "\n");
  });

  it("recovers saturated legacy sent space only after the same retained bodies get real registered receipts", async () => {
    const root = useSpool();
    const memory = mockKV(), portable = boot(memory, false);
    const receiptless = sender(wire => submit(portable, wire));
    const records = Array.from({ length: 5 }, (_, i) => ({
      ...payload, eventId: "evc_capacity_fixture_" + i,
      data: { tool_name: "read", tool_input: { path: "sample-" + i }, tool_output: "entry-" + i + " " + "x".repeat(14500) },
    }));
    for (const item of records.slice(0, 4)) {
      receiptless.enqueue(item);
      await receiptless.flush();
    }
    const before = retained(root);
    const originalFiles = readdirSync(root).filter(n => n.includes(".sent-")).sort().map(n => readFileSync(join(root, n)));
    expect(before.files).toBe(4);
    expect(before.bytes).toBeGreaterThan(49152);
    expect(receiptless.status()).toMatchObject({ retained: 4, records: 0, retainedBytes: before.bytes });
    receiptless.enqueue(records[4]!);
    await receiptless.flush();
    expect(receiptless.status().error).toContain("could not be queued");
    expect(retained(root)).toEqual(before);
    expect(await portable.kv.list(KV.observations(payload.sessionId))).toHaveLength(4);
    receiptless.stop();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3 * 60 * 60_000);
    const unsupported = sender(wire => submit(portable, wire));
    await unsupported.flush();
    expect(unsupported.status().retainedCheck).toMatchObject({ checked: 1, released: 0 });
    expect(retained(root)).toEqual(before);
    unsupported.stop();
    const shadow = boot();
    let wrongBodyWasProven = false;
    const invalid = sender(async wire => {
      const r = await submit(shadow, { ...wire, data: { tool_name: "read", tool_output: "different fixture" } });
      const proof = r.body.captureReceipt as Row;
      wrongBodyWasProven = r.status === 201 && proof.eventId === wire.eventId &&
        proof.bodyDigest !== makeLogicalBodyBinding(wire as unknown as HookPayload, wire.eventId)!.sha256;
      return r;
    });
    await invalid.flush();
    expect(wrongBodyWasProven).toBe(false);
    expect(retained(root)).toEqual(before);
    // A new client shares the previous process's ten-minute proof backoff.
    clock.mockReturnValue(Date.now() + 11 * 60_000);
    await invalid.flush();
    expect(wrongBodyWasProven).toBe(true);
    expect(invalid.status().retainedCheck).toMatchObject({ checked: 1, released: 0 });
    expect(retained(root)).toEqual(before);
    expect(readdirSync(root).filter(n => n.includes(".sent-")).sort().map(n => readFileSync(join(root, n)))).toEqual(originalFiles);
    invalid.stop();
    clock.mockReturnValue(Date.now() + 11 * 60_000);
    const qualified = boot(memory);
    const responses: { status: number; id: unknown; digest: unknown }[] = [];
    const verified = sender(async wire => {
      const r = await submit(qualified, wire);
      const proof = r.body.captureReceipt as Row | undefined;
      responses.push({ status: r.status, id: proof?.eventId, digest: proof?.bodyDigest });
      return r;
    });
    await verified.flush();
    await verified.flush();
    expect(responses.map(r => r.id).sort()).toEqual(records.slice(0, 4).map(r => r.eventId).sort());
    for (const record of records.slice(0, 4)) {
      expect(responses).toContainEqual({ status: 200, id: record.eventId, digest: makeLogicalBodyBinding(record, record.eventId)!.sha256 });
    }
    expect(retained(root)).toEqual({ files: 0, bytes: 0 });
    expect(verified.status()).toMatchObject({ records: 0, bytes: 0, retained: 0, retainedBytes: 0, refused: 0 });
    verified.enqueue(records[4]!);
    await verified.flush();
    expect(responses.at(-1)).toMatchObject({ status: 201, id: records[4]!.eventId });
    expect(await qualified.kv.list(KV.observations(payload.sessionId))).toHaveLength(5);
    expect(verified.status()).toMatchObject({ records: 0, bytes: 0, retained: 0, retainedBytes: 0, refused: 0 });
    process.stdout.write("joined-capacity " + JSON.stringify({ legacyFiles: before.files, legacyBytes: before.bytes, unqualified: unsupported.status().retainedCheck, verified: responses.map(r => r.status), finalBytes: verified.status().retainedBytes }) + "\n");
  });

  it.each(["store", "body"])("keeps the original pending file on a different %s", async variant => {
    const root = useSpool();
    const target = boot();
    let route = target, changeBody = false;
    const responses: { status: number; body: Row }[] = [];
    const c = sender(async wire => {
      const forwarded = changeBody ? { ...wire, capture: { ...(wire.capture as Row), data: { tool_name: "read", tool_output: "changed fixture" } } } : wire;
      const r = await submit(route, forwarded);
      responses.push(r);
      return r;
    });
    c.enqueue({ ...payload, eventId });
    await c.flush();
    const first = responses[0]!.body.captureReceipt as Row;
    expect(first).toMatchObject({ bodyDigest: binding.sha256, storeId: expect.stringMatching(/^[0-9a-f]{64}$/) });
    if (variant === "store") route = boot();
    else changeBody = true;
    const next = { ...payload, eventId: "evc_distinct_fixture_next", data: { tool_name: "read", tool_input: { path: "other" }, tool_output: "fixture" } };
    c.enqueue(next);
    await c.flush();
    const expected = makeLogicalBodyBinding(next, next.eventId)!;
    const last = responses.at(-1)!;
    if (variant === "store") {
      expect(last).toMatchObject({ status: 503, body: { eventId: next.eventId, retryable: true } });
      expect(last.body.captureReceipt).toBeUndefined();
      expect(route.kv.store.size).toBe(0);
    } else {
      expect(last.body.captureReceipt).toMatchObject({ storeId: first.storeId, eventId: next.eventId, project: next.project, sessionId: next.sessionId });
      expect((last.body.captureReceipt as Row).bodyDigest).not.toBe(expected.sha256);
    }
    const before = c.status();
    expect(before).toMatchObject({ records: 1, retained: 0, refused: 0 });
    const original = JSON.parse(pendingFile(root).toString("utf8"));
    expect(original.body).toEqual(next);
    expect(original.storeId).toBe(first.storeId);
    route = target;
    changeBody = false;
    await c.flush();
    if (variant === "store") {
      expect(c.status()).toMatchObject({ records: 0, bytes: 0, retained: 0 });
      expect(responses.at(-1)!.body.captureReceipt).toMatchObject({ bodyDigest: expected.sha256, storeId: first.storeId });
    } else {
      expect(c.status().records).toBe(1);
      expect(JSON.parse(pendingFile(root).toString("utf8")).body).toEqual(next);
      expect(responses.at(-1)!.body.captureReceipt).toBeUndefined();
    }
    expect(await target.kv.list(KV.observations(payload.sessionId))).toHaveLength(2);
    process.stdout.write("joined-mismatch " + JSON.stringify({ variant, pinnedBytesPreserved: before.bytes, finalRecords: c.status().records, statuses: responses.map(r => r.status) }) + "\n");
  });

  it("reaches a valid second legacy row when the first row has a genuine receipt for the wrong body", async () => {
    const root = useSpool(), memory = mockKV(), portable = boot(memory, false);
    const original = sender(wire => submit(portable, wire));
    const ids = ["evc_legacy_first", "evc_legacy_second"];
    for (const id of ids) {
      original.enqueue({ ...payload, eventId: id, data: { tool_name: "read", tool_input: { path: id }, tool_output: id } });
      await original.flush();
    }
    original.stop();
    const files = readdirSync(root).filter(n => n.includes(".sent-")).map(n => join(root, n));
    expect(files).toHaveLength(2);
    // Recreate the older multi-line layout with both actual legacy records, byte for byte.
    const rows = files.map(f => readFileSync(f)).sort((a, b) => {
      return String(JSON.parse(a.toString()).eventId).localeCompare(String(JSON.parse(b.toString()).eventId));
    });
    for (const f of files) renameSync(f, f + ".input");
    const legacy = files[0]!;
    writeFileSync(legacy, Buffer.concat(rows), { flag: "wx" });
    const start = Date.now() + 3 * 60 * 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const expected = boot(memory), altered = boot();
    const seen: unknown[] = [];
    let wrongProof: { eventId: unknown; issued: unknown; expected: string } | undefined;
    const probe = sender(async wire => {
      seen.push(wire.eventId);
      if (wire.eventId === ids[0]) {
        const response = await submit(altered, { ...wire, data: { tool_output: "different fixture" } });
        const proof = response.body.captureReceipt as Row | undefined;
        wrongProof = { eventId: proof?.eventId, issued: proof?.bodyDigest, expected: makeLogicalBodyBinding(wire as unknown as HookPayload, ids[0])!.sha256 };
        return response;
      }
      return submit(expected, wire);
    });
    await probe.flush();
    expect(seen).toEqual([ids[0]]);
    expect(wrongProof).toMatchObject({ eventId: ids[0], issued: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(wrongProof!.issued).not.toBe(wrongProof!.expected);
    expect(readFileSync(legacy)).toEqual(Buffer.concat(rows));
    expect(probe.status()).toMatchObject({ retained: 2, retainedCheck: { checked: 1, released: 0 } });
    clock.mockReturnValue(start + 11 * 60_000);
    await probe.flush();
    expect(seen).toEqual(ids);
    expect(readFileSync(legacy)).toEqual(rows[0]);
    expect(probe.status()).toMatchObject({ retained: 1, retainedBytes: rows[0]!.length, retainedCheck: { checked: 1, released: 1 } });
    expect(await expected.kv.list(KV.observations(payload.sessionId))).toHaveLength(2);
    process.stdout.write("joined-multiline " + JSON.stringify({ rowsBefore: rows.length, rowsAfter: probe.status().retained, firstRowBytes: rows[0]!.length, checked: seen.length, released: probe.status().retainedCheck?.released }) + "\n");
  });
});

describe("durable native hook dispositions", () => {
  const native = {...payload, hookType: "prompt_submit" as const, cwd:"C:/synthetic/project",
    data:{prompt:"hook preview only", codex_turn_id:"turn-receipt"}};
  const event = "evc_native_disposition";
  const sourcePath="sessions/rollout-synthetic.jsonl";
  const id = "codex-synthetic-owner";
  async function registered() {
    const root=mkdtempSync(join(tmpdir(),"am-disposition-"));
    mkdirSync(join(root,"sessions"));
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT",root);
    vi.stubEnv("AGENT_ID",id);
    const owner=boot();
    const startedAt="2020-01-01T00:00:00Z";
    await owner.kv.set(KV.sessions,native.sessionId,{id:native.sessionId,project:native.project,cwd:native.cwd,
      agentId:id,startedAt,lastActivityAt:startedAt,observationCount:0,status:"active"});
    writeFileSync(join(root,sourcePath),JSON.stringify({type:"session_meta",payload:{
      id:native.sessionId,source:"vscode",cwd:native.cwd,timestamp:startedAt,
    }})+"\n");
    seedCodexThreadIndex(root, { id:native.sessionId, cwd:native.cwd, startedAt }, sourcePath);
    const managed={sourceRoot:root,agentId:id};
    const args={project:native.project,sessionId:native.sessionId,sourcePath};
    const plan=await initializeCodexSourceCapture(owner.kv as never,{...args,dryRun:true},managed);
    await initializeCodexSourceCapture(owner.kv as never,{...args,dryRun:false,
      expectedVersion:plan.expectedVersion,reason:"synthetic ownership proof"},managed);
    return owner;
  }
  afterEach(()=>vi.unstubAllEnvs());
  it("frees a lost delegated response on cold replay and admits a subsequent ordinary capture", async()=>{
    let owner=await registered();
    const root=mkdtempSync(join(tmpdir(),"am-disposition-spool-"));
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR",root);
    const snapshot=join(root,"synthetic-state.snapshot");
    owner.flushed.mockImplementation(async()=>{
      const fd=openSync(snapshot,"w");
      try {
        writeFileSync(fd,JSON.stringify([...owner.kv.store].map(([scope,rows])=>[scope,[...rows]])));
        fsyncSync(fd);
      } finally { closeSync(fd); }
      return {durability:"file-flush-v1",flushedScopes:1};
    });
    let lose=true;
    const replies:Row[]=[];
    const client=()=>createCapture("http://127.0.0.1:21301", async wire=>{
      const res=await owner.postWire(wire); replies.push(res.body);
      if(lose) throw Error("synthetic dropped HTTP reply");
      return {status:res.status_code,body:res.body};
    });
    let sender=client(); await sender.deliverPrepared(sender.prepare({...native,eventId:event}));
    expect(sender.status().records).toBe(1);
    expect(replies[0]).toMatchObject({observationId:"",skipped:true,reason:"native_source_managed",
      dispositionReceipt:{version:1,durability:"file-flush-v1",disposition:"native_source_managed",eventId:event,
        bodyDigest:makeLogicalBodyBinding(native,event)!.sha256,storeId:expect.stringMatching(/^[a-f0-9]{64}$/)}});
    expect(replies[0]).not.toHaveProperty("captureReceipt");
    const cold=mockKV();
    for(const [scope,rows] of JSON.parse(readFileSync(snapshot,"utf8"))) cold.store.set(scope,new Map(rows));
    expect(await cold.list(KV.observations(native.sessionId))).toEqual([]);
    owner=boot(cold);lose=false;sender=client();await sender.flush();
    expect(sender.status()).toMatchObject({records:0,retained:0,refused:0});
    expect(replies[1]).toMatchObject({status:"duplicate",skipped:true,observationId:"",dispositionReceipt:replies[0]!.dispositionReceipt});
    expect(await owner.kv.list(KV.observations(native.sessionId))).toEqual([]);
    await sender.deliverPrepared(sender.prepare({...payload,sessionId:"ordinary-session",eventId:"evc_ordinary_after"}));
    expect(replies.at(-1)).toHaveProperty("captureReceipt");
    expect(sender.status()).toMatchObject({records:0,retained:0,refused:0});
    expect(await owner.kv.list(KV.observations("ordinary-session"))).toHaveLength(1);
  });
  it("refuses a silent missing live projection, but accepts a deliberate projection no-op",async()=>{
    const owner=await registered();
    const original=owner.kv.set.bind(owner.kv);
    const untouched=await owner.kv.get<any>(KV.sessions,native.sessionId);
    vi.spyOn(owner.kv,"set").mockImplementation(async(scope,key,value)=>{
      if(scope!==KV.sessions) await original(scope,key,value);
    });
    const missing=await owner.post(native,event);
    expect(missing.body).toMatchObject({skipped:true,reason:"native_source_managed"});
    expect(missing.body).not.toHaveProperty("dispositionReceipt");
    expect((await owner.post(native,event)).body).not.toHaveProperty("dispositionReceipt");
    expect(await owner.kv.get(KV.sessions,native.sessionId)).toEqual(untouched);
    const projected={...native,hookType:"post_tool_use" as const,data:{codex_turn_id:"turn-projection",tool_name:"assistant_response",tool_output:"short hook preview"}};
    const noop=await owner.post(projected,event+"-noop");
    expect(noop.body).toHaveProperty("dispositionReceipt");
    expect(noop.body).not.toHaveProperty("captureReceipt");
    expect(await owner.kv.list(KV.observations(native.sessionId))).toEqual([]);
  });
  it("holds a missing completion row and an unavailable disk barrier",async()=>{
    const owner=await registered();
    const original=owner.kv.set.bind(owner.kv);
    const target=makeLogicalBodyBinding(native,event)!;
    vi.spyOn(owner.kv,"set").mockImplementation(async(scope,key,value)=>{
      if(scope!==captureEventScope(target.key) || key!==target.key) await original(scope,key,value);
    });
    expect((await owner.post(native,event)).body).not.toHaveProperty("dispositionReceipt");
    owner.flushed.mockRejectedValueOnce(Error("synthetic disk failed"));
    expect((await owner.post(native,event+"-barrier")).body).not.toHaveProperty("dispositionReceipt");
  });
  it("requires the same registered source, scope, logical binding and live completion marker on replay",async()=>{
    const owner=await registered();
    const first=await owner.post(native,event);
    const proof=first.body.dispositionReceipt as Row;
    expect(proof).toHaveProperty("disposition","native_source_managed");
    const rec={eventId:event,body:{...native,eventId:event},storeId:proof.storeId as string};
    expect(confirmedCaptureStore(rec,first.body)).toBe(rec.storeId);
    for(const changed of [{disposition:"stored"},{project:"alien"},{sessionId:"another"},{eventId:"other"},{bodyDigest:"0".repeat(64)},{storeId:"1".repeat(64)}])
      expect(confirmedCaptureStore(rec,{...first.body,dispositionReceipt:{...proof,...changed}})).toBeNull();
    for(const changed of [{reason:"other"},{skipped:false},{observationId:"manufactured"},{state:"retrying"},{captureReceipt:proof}])
      expect(confirmedCaptureStore(rec,{...first.body,...changed})).toBeNull();
    expect(confirmedCaptureStore(rec,{...first.body,dispositionReceipt:undefined,captureReceipt:proof})).toBeNull();
    expect((await owner.post({...native,data:{...native.data,prompt:"another input"}},event)).body).not.toHaveProperty("dispositionReceipt");
    const b=makeLogicalBodyBinding(native,event)!,scope=captureEventScope(b.key);
    const done=await owner.kv.get<any>(scope,b.key);
    expect(done.nativeDispositionOwner).toMatch(/^[a-f0-9]{64}$/);
    const session=await owner.kv.get<any>(KV.sessions,native.sessionId);
    for(const changed of [{status:"unknown"},{metadataIntent:{}},{cursor:{...session.codexNativeCapture.cursor,sourceIdentity:"wrong"}}]){
      await owner.kv.set(KV.sessions,native.sessionId,{...session,codexNativeCapture:{...session.codexNativeCapture,...changed}});
      expect((await owner.post(native,event)).body).not.toHaveProperty("dispositionReceipt");
    }
    await owner.kv.set(KV.sessions,native.sessionId,session);
    await owner.kv.set(scope,b.key,{...done,nativeDispositionOwner:"0".repeat(64)});
    expect((await owner.post(native,event)).body).not.toHaveProperty("dispositionReceipt");
    const {nativeDispositionOwner:_old,...legacy}=done;
    await owner.kv.set(scope,b.key,legacy);
    expect((await owner.post(native,event)).body).not.toHaveProperty("dispositionReceipt");
    await owner.kv.set(scope,b.key,{...legacy,acceptedAt:"2000-01-01T00:00:00Z"});
    expect((await owner.post(native,event)).body).not.toHaveProperty("dispositionReceipt");
    await owner.kv.set(scope,b.key,{...done,state:"deleted"});
    expect((await owner.post(native,event)).body).not.toHaveProperty("dispositionReceipt");
    expect(await owner.kv.list(KV.observations(native.sessionId))).toEqual([]);
  });

  it("holds an unbound legacy event after an earlier-dated replacement source reuses the project, session and cwd", async () => {
    const owner = await registered();
    const spool = mkdtempSync(join(tmpdir(), "am-unbound-owner-"));
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR", spool);
    const responses: Row[] = [];
    let lose = true;
    const sender = createCapture("http://127.0.0.1:21303", async wire => {
      const result = await owner.postWire(wire);
      responses.push(result.body);
      if (lose) throw Error("synthetic lost response");
      return {status: result.status_code, body: result.body};
    });
    const item = {...native, eventId: event};
    await sender.deliverPrepared(sender.prepare(item));
    expect(responses[0]).toHaveProperty("dispositionReceipt");
    expect(sender.status().records).toBe(1);
    const stored = makeLogicalBodyBinding(native,event)!;
    const scope = captureEventScope(stored.key);
    const row = await owner.kv.get<any>(scope, stored.key);
    const {nativeDispositionOwner, ...legacy} = row;
    expect(nativeDispositionOwner).toMatch(/^[a-f0-9]{64}$/);
    await owner.kv.set(scope, stored.key, legacy);

    // Initialize another real source for the same logical session. Restore its
    // earlier registration time, as happens when a historical store is loaded.
    const session = await owner.kv.get<any>(KV.sessions,native.sessionId);
    const {codexNativeCapture: previous, ...base} = session;
    const root = process.env.AGENTMEMORY_CODEX_SOURCE_ROOT!;
    const changed = "sessions/rollout-replacement.jsonl";
    const createdAt = "2020-02-01T00:00:00Z";
    writeFileSync(join(root,changed),JSON.stringify({type:"session_meta",payload:{
      id:native.sessionId,source:"vscode",cwd:native.cwd,timestamp:createdAt,
    }})+"\n");
    await owner.kv.set(KV.sessions,native.sessionId,base);
    const args = {project:native.project,sessionId:native.sessionId,sourcePath:changed};
    const managed = {sourceRoot:root,agentId:id};
    const preview = await initializeCodexSourceCapture(owner.kv as never,{...args,dryRun:true},managed);
    await initializeCodexSourceCapture(owner.kv as never,{...args,dryRun:false,expectedVersion:preview.expectedVersion,reason:"synthetic replaced source"},managed);
    const replacement = await owner.kv.get<any>(KV.sessions,native.sessionId);
    expect(replacement.codexNativeCapture.cursor.sourceIdentity).not.toEqual(previous.cursor.sourceIdentity);
    await owner.kv.set(KV.sessions,native.sessionId,{...replacement,codexNativeCapture:{
      ...replacement.codexNativeCapture,initializedAt:createdAt,
    }});
    expect(Date.parse(createdAt)).toBeLessThan(Date.parse(legacy.acceptedAt));
    lose = false;
    await sender.flush();
    const replay = responses[1]!;
    expect(replay).toMatchObject({status:"duplicate",observationId:"",skipped:true});
    expect(replay).not.toHaveProperty("dispositionReceipt");
    expect(replay).not.toHaveProperty("captureReceipt");
    expect(confirmedCaptureStore({eventId:event,body:item},replay)).toBeNull();
    vi.spyOn(Date,"now").mockReturnValue(Date.now()+600_001);
    await sender.flush();
    expect(responses.slice(1).every(response => !response.dispositionReceipt && !response.captureReceipt)).toBe(true);
    const {records,retained} = sender.status();
    expect(records+retained).toBe(1);
    expect(await owner.kv.get(scope,stored.key)).toEqual(legacy);
    expect(await owner.kv.list(KV.observations(native.sessionId))).toEqual([]);
    const copies = readdirSync(spool).filter(name=>name.endsWith(".jsonl")).flatMap(name=>
      readFileSync(join(spool,name),"utf8").split("\n").filter(Boolean).map(line=>JSON.parse(line)));
    expect(copies.filter(rec=>rec.eventId===event).map(rec=>rec.body)).toEqual([item]);
  });

  it("recovers a spool saturated by receiptless delegations with a recorded owner before admitting the next ordinary input",async()=>{
    const enrolled=await registered();
    const root=mkdtempSync(join(tmpdir(),"am-disposition-full-"));
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR",root);
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES","65536");
    const state=mockKV();
    for(const [scope,rows] of structuredClone(enrolled.kv.store)) state.store.set(scope,rows);
    let current=boot(state,false);
    let sent=0;
    const sender=createCapture("http://127.0.0.1:21302",async wire=>{
      sent++;const result=await current.postWire(wire);
      return {status:result.status_code,body:result.body};
    });
    const filler="s".repeat(14400);
    for(let i=0;i<4;i++) {
      const item={...native,eventId:event+i,data:{...native.data,padding:filler,codex_turn_id:"turn-"+i}};
      await sender.deliverPrepared(sender.prepare(item));
      const binding=makeLogicalBodyBinding(item,item.eventId)!;
      expect(await state.get(captureEventScope(binding.key),binding.key)).toMatchObject({
        nativeDispositionOwner:expect.stringMatching(/^[a-f0-9]{64}$/),
      });
    }
    const full=sender.status();
    expect(full).toMatchObject({records:0,retained:4});
    expect(full.retainedBytes).toBeGreaterThan(49152);
    const next={...payload,eventId:"evc_admitted_after_full",sessionId:"other-session",
      data:{tool_name:"read",tool_input:{path:"fixture"},tool_output:filler}};
    expect(await sender.deliverPrepared(sender.prepare(next))).toBe("dropped");
    expect(sent).toBe(4);
    current=boot(state);
    vi.spyOn(Date,"now").mockReturnValue(Date.now()+600_001);
    await sender.flush();
    await sender.flush();
    expect(sender.status()).toMatchObject({records:0,retained:0,retainedBytes:0});
    expect(await sender.deliverPrepared(sender.prepare(next))).toBe("delivered");
    expect(await state.list(KV.observations(native.sessionId))).toHaveLength(0);
    expect(await state.list(KV.observations(next.sessionId))).toHaveLength(1);
    process.stdout.write("delegation-capacity "+JSON.stringify({cap:65536,retainedBefore:full.retained,
      bytesBefore:full.retainedBytes,retainedAfter:sender.status().retained,nextObservations:1})+"\n");
  });

});
