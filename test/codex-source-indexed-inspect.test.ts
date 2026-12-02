import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { inspectCodexSource } from "../src/functions/codex-source-inspect.js";
import { initializeCodexSourceCapture, captureCodexSourceWindow } from "../src/functions/codex-source-capture.js";
import * as sourceIndex from "../src/functions/codex-source-index.js";
import { readCodexWindow } from "../src/replay/codex-window.js";
import { CodexReadBudget } from "../src/replay/codex-read-budget.js";
import { KV } from "../src/state/schema.js";
import type { Session } from "../src/types.js";

vi.mock("node:fs/promises", { spy: true });

describe("exact indexed source inspection", () => {
  const scope = { project: "synthetic-project", sessionId: "synthetic-indexed-session" };
  const sourcePath = "sessions/rollout-synthetic-indexed.jsonl";
  const startedAt = "2026-09-13T00:00:00.000Z";
  let root: string, parent: string, raw: Buffer;
  let kv: ReturnType<typeof mockKV>, sdk: ReturnType<typeof mockSdk>;
  const managed = () => ({ sourceRoot: root, agentId: "synthetic-owner" });
  const message = (n: number) => ({ type: "response_item", timestamp: new Date(Date.parse(startedAt) + 1000 * (n + 1)).toISOString(),
    payload: { type: "message", role: "user", id: `synthetic-message-${n}`, content: [{ type: "input_text", text: `SYNTHETIC_PRIVATE_BODY_${n}` }] } });
  function index(patch: Record<string, unknown> = {}) {
    const db = new DatabaseSync(join(root, "state_5.sqlite"));
    try {
      db.exec("DELETE FROM threads");
      const row = { id: scope.sessionId, rollout_path: join(root, sourcePath + ".zst"), cwd: root, source: "vscode", thread_source: "user",
        created_at_ms: Date.parse(startedAt), updated_at_ms: Date.parse(startedAt) + 10000, archived: 0, ...patch };
      db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(row.id, row.rollout_path, row.cwd, row.source,
        row.thread_source, row.created_at_ms, row.updated_at_ms, row.archived);
    } finally { db.close(); }
  }
  async function seed(count = 2) {
    raw = Buffer.from([{ type: "session_meta", payload: { id: scope.sessionId, source: "vscode", cwd: root, timestamp: startedAt } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "synthetic-turn" } },
      ...Array.from({ length: count }, (_, i) => message(i))].map(row => JSON.stringify(row)).join("\n") + "\n");
    await fs.writeFile(join(root, sourcePath), raw);
    await kv.set<Session>(KV.sessions, scope.sessionId, { id: scope.sessionId, project: scope.project, cwd: root, agentId: "synthetic-owner",
      startedAt, observationCount: 0, status: "active" });
    const plan = await initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: true }, managed());
    await initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: false, expectedVersion: plan.expectedVersion, reason: "synthetic fixture setup" }, managed());
    await captureCodexSourceWindow(kv as never, scope, managed());
    if (count > 200) await captureCodexSourceWindow(kv as never, scope, managed());
    expect(await kv.list(KV.observations(scope.sessionId))).toHaveLength(count);
    await fs.writeFile(join(root, sourcePath + ".zst"), zstdCompressSync(raw));
    await fs.unlink(join(root, sourcePath));
  }
  const call = (body: Record<string, unknown> = {}, authorization = "Bearer synthetic-test-key") =>
    sdk.trigger("api::session::start", { headers: { authorization }, body: { action: "inspect-source", ...scope, ...body } }) as Promise<any>;
  beforeEach(async () => {
    parent = await fs.realpath(tmpdir()); root = await fs.mkdtemp(join(parent, "indexed-inspection-"));
    await fs.mkdir(join(root, "sessions"));
    const db = new DatabaseSync(join(root, "state_5.sqlite"));
    try { db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, source TEXT, thread_source TEXT, created_at_ms INTEGER, updated_at_ms INTEGER, archived INTEGER)"); }
    finally { db.close(); }
    kv = mockKV(); sdk = mockSdk();
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", root); vi.stubEnv("AGENT_ID", "synthetic-owner"); vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
    await seed(); index();
    registerApiTriggers(sdk as never, kv as never, async () => { throw Error("No recall or provider allowed"); }, "synthetic-test-key");
  });
  afterEach(async () => {
    vi.resetAllMocks(); vi.restoreAllMocks(); vi.unstubAllEnvs();
    const actual = await fs.realpath(root); if (!actual.startsWith(parent + sep)) throw Error("Fixture escaped its owned scratch parent");
    await fs.rm(actual, { recursive: true });
  });
  it("inspects 212 synthetic originals through REST with no writes, cursor changes, private paths or mutation token", async () => {
    await seed(212);
    const before = structuredClone(kv.store), original = await fs.readFile(join(root, sourcePath + ".zst"));
    const writes = [vi.spyOn(kv, "set"), vi.spyOn(kv, "update"), vi.spyOn(kv, "delete")];
    const trigger = vi.spyOn(sdk, "trigger");
    const result = await call();
    expect(result).toMatchObject({ status_code: 200, body: { readOnly: true, indexedSource: true, status: "ready",
      completeNativeInventory: true, observationCount: 212, nativeMessageCount: 212, counts: { present: 212 }, unmatchedCaptureCount: 0, privateDetailsOmitted: true } });
    expect(result.body.sourceResolution.logicalPathSha256).toMatch(/^[a-f0-9]{64}$/);
    for (const privateValue of [root, sourcePath, "SYNTHETIC_PRIVATE_BODY", "synthetic-owner", "synthetic-test-key"]) expect(JSON.stringify(result)).not.toContain(privateValue);
    expect(result.body).not.toHaveProperty("source"); expect(result.body).not.toHaveProperty("expectedVersion");
    expect(trigger.mock.calls.map(([arg]) => typeof arg === "string" ? arg : arg.function_id)).toEqual(["api::session::start", "mem::codex-source-inspect"]);
    for (const write of writes) expect(write).not.toHaveBeenCalled();
    expect(kv.store).toEqual(before); expect(await fs.readFile(join(root, sourcePath + ".zst"))).toEqual(original);
  });
  it.each(["", "Bearer wrong"])("requires the existing API credential %s", async authorization => {
    const reads = vi.spyOn(kv, "get"); expect(await call({}, authorization)).toMatchObject({ status_code: 401 }); expect(reads).not.toHaveBeenCalled();
  });
  it.each([{ project: "other" }, { agentId: "other" }, { agentId: undefined }, { captureExcluded: true }])("denies canonical scope before index access %j", async patch => {
    const row = await kv.get<Session>(KV.sessions, scope.sessionId); await kv.set(KV.sessions, scope.sessionId, { ...row, ...patch });
    const read = vi.spyOn(sourceIndex, "readCodexThreadIndex"); expect(await call()).toMatchObject({ status_code: 409 }); expect(read).not.toHaveBeenCalled();
  });
  it.each([{ project: "*" }, { sessionId: "other" }, { sessionId: "" }, { limit: 0 }, { limit: 201 }])("rejects invalid exact identity or bounds %j", async patch => {
    const read = vi.spyOn(sourceIndex, "readCodexThreadIndex"); expect(await call(patch)).toMatchObject({ status_code: 409 }); expect(read).not.toHaveBeenCalled();
  });
  it.each([{ dryRun: false }, { expectedVersion: "f".repeat(64) }, { sourceRoot: "outside" }, { agentId: "other" }, { reconcileDuplicates: true }])("does not widen read-only input to mutation/control fields %j", async patch => {
    expect(await call(patch)).toMatchObject({ status_code: 400 });
  });
  it.each([{ source: "unknown", thread_source: null }, { id: "other-indexed-session" }, { cwd: "C:/synthetic-foreign-project" }])("fails closed on unknown/foreign index metadata %j", async patch => {
    index(patch); const before = structuredClone(kv.store);
    const open = vi.spyOn(fs, "open").mockRejectedValue(Error("Source access forbidden after rejected index")).mockClear();
    expect(await call()).toEqual({ status_code: 409, body: { success: false, error: "Indexed source inspection unavailable, changed or scope denied" } });
    expect(open).not.toHaveBeenCalled(); expect(kv.store).toEqual(before);
  });
  it("rejects a path rebound during inspection without returning either private path", async () => {
    const read = sourceIndex.readCodexThreadIndex; let count = 0;
    vi.spyOn(sourceIndex, "readCodexThreadIndex").mockImplementation(async (...args) => {
      const value = await read(...args); if (++count === 1) index({ rollout_path: join(root, "sessions/rollout-other.jsonl") }); return value;
    });
    const before = structuredClone(kv.store); const response = await call();
    expect(response).toMatchObject({ status_code: 409 }); expect(JSON.stringify(response)).not.toContain(root); expect(kv.store).toEqual(before);
  });
  it("rejects canonical version changes during inspection without changing observations", async () => {
    const read = sourceIndex.readCodexThreadIndex; let count = 0; const rows = structuredClone(await kv.list(KV.observations(scope.sessionId)));
    vi.spyOn(sourceIndex, "readCodexThreadIndex").mockImplementation(async (...args) => {
      const value = await read(...args); if (++count === 1) { const session = await kv.get<Session>(KV.sessions, scope.sessionId); await kv.set(KV.sessions, scope.sessionId, { ...session, updatedAt: "2026-10-01T00:00:00Z" }); } return value;
    });
    expect(await call()).toMatchObject({ status_code: 409 }); expect(await kv.list(KV.observations(scope.sessionId))).toEqual(rows);
  });
  it("keeps a changed native source identity blocked even when its messages match", async () => {
    const lines = raw.toString().trimEnd().split("\n"); const header = JSON.parse(lines[0]); header.payload.timestamp = "2026-09-14T00:00:00Z"; lines[0] = JSON.stringify(header);
    await fs.writeFile(join(root, sourcePath + ".zst"), zstdCompressSync(Buffer.from(lines.join("\n") + "\n")));
    const before = structuredClone(kv.store); expect(await call()).toMatchObject({ status_code: 409 }); expect(kv.store).toEqual(before);
  });
  it("reports mismatched native content as blocked and preserves every existing observation", async () => {
    const changed = raw.toString().replace("SYNTHETIC_PRIVATE_BODY_0", "SYNTHETIC_CHANGED_BODY_0");
    await fs.writeFile(join(root, sourcePath + ".zst"), zstdCompressSync(Buffer.from(changed)));
    const before = structuredClone(kv.store); const response = await call();
    expect(response).toMatchObject({ status_code: 200, body: { readOnly: true, status: "blocked" } }); expect(kv.store).toEqual(before);
  });
  it("rejects corrupt compressed data without exposing decoder paths or writing state", async () => {
    await fs.writeFile(join(root, sourcePath + ".zst"), "synthetic invalid compressed bytes"); const before = structuredClone(kv.store);
    expect(await call()).toEqual({ status_code: 409, body: { success: false, error: "Indexed source inspection unavailable, changed or scope denied" } }); expect(kv.store).toEqual(before);
  });
  it("enforces the real decoder expansion budget on a synthetic compressed source", async () => {
    const before = structuredClone(kv.store);
    await expect(inspectCodexSource(kv as never, scope, managed(), input => readCodexWindow({ ...input, readBudget: new CodexReadBudget({ maxDecodedBytes: 64 }) })))
      .rejects.toThrow("Indexed source inspection unavailable, changed or scope denied"); expect(kv.store).toEqual(before);
  });
  it("keeps mutating initialization separate and rejects a stale complete preview", async () => {
    const inspected = await call(); expect(inspected.body).not.toHaveProperty("expectedVersion");
    const plan = await initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: true }, managed());
    await fs.writeFile(join(root, sourcePath + ".zst"), zstdCompressSync(Buffer.concat([raw, Buffer.from(JSON.stringify(message(20)) + "\n")])));
    const before = structuredClone(kv.store);
    await expect(initializeCodexSourceCapture(kv as never, { ...scope, sourcePath, dryRun: false, expectedVersion: plan.expectedVersion, reason: "stale synthetic preview" }, managed())).rejects.toThrow("stale");
    expect(kv.store).toEqual(before);
    expect(await call({ action: "initialize-source", dryRun: false, expectedVersion: plan.expectedVersion, reason: "no implicit indexed mutation" })).toMatchObject({ status_code: 409 });
  });
  it("does not upgrade the existing metadata-only locate into a source-content verdict", async () => {
    const before = structuredClone(kv.store); expect(await call({ action: "locate-source" })).toMatchObject({ status_code: 200, body: { contentIdentityVerified: false, evidence: "index_and_file_metadata_only" } });
    expect(await call()).toMatchObject({ status_code: 200 }); expect(kv.store).toEqual(before);
  });
});
