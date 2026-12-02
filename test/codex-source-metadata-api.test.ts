import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { registerApiTriggers } from "../src/triggers/api.js";
import { initializeCodexSourceCapture, captureCodexSourceWindow } from "../src/functions/codex-source-capture.js";
import { canonicalCodexCwd } from "../src/functions/codex-source-identity.js";
import { KV } from "../src/state/schema.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import type { Session } from "../src/types.js";

describe("authenticated metadata-only API with isolated native index and files", () => {
  let parent: string, root: string, kv: ReturnType<typeof state>, sdk: ReturnType<typeof mockSdk>, db: DatabaseSync;
  const sessionId = "api-metadata-synthetic", project = "synthetic-project", agentId = "codex-global";
  const oldPath = "sessions/rollout-api-old.jsonl", path = "archived_sessions/rollout-api-new.jsonl";
  const secret = "synthetic-metadata-secret", privateText = "SYNTHETIC_PRIVATE_BODY";
  const scope = { sessionId, project };
  function state() {
    return Object.assign(mockKV(), { initializeObservationRecovery: async () => {}, requiresWriteRecovery: () => false, flush: vi.fn(async () => {}) });
  }
  const call = (patch: Record<string, unknown> = {}, auth: string | null = "Bearer " + secret) => sdk.trigger("api::session::start", {
    headers: auth === null ? {} : { authorization: auth },
    body: { action: "initialize-source", ...scope, sourcePath: path, dryRun: true, metadataOnly: true, ...patch },
  }) as Promise<{ status_code: number; body: Record<string, any> }>;
  function nestedIds(spy: ReturnType<typeof vi.spyOn>) {
    return spy.mock.calls.map(call => typeof call[0] === "string" ? call[0] : (call[0] as { function_id: string }).function_id);
  }
  beforeEach(async () => {
    parent = await realpath(tmpdir()); root = await mkdtemp(join(parent, "metadata-api-"));
    await mkdir(join(root, "sessions")); await mkdir(join(root, "archived_sessions"));
    const cwd = "C:/synthetic-api-cwd", startedAt = "2026-01-01T00:00:00.000Z";
    await writeFile(join(root, oldPath), [
      { type: "session_meta", payload: { id: sessionId, source: "vscode", cwd, timestamp: startedAt } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "synthetic-api-turn" } },
      { type: "response_item", timestamp: "2026-01-01T00:00:01.000Z", payload: {
        type: "message", role: "user", id: "synthetic-user", content: [{ type: "input_text", text: privateText }] } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    kv = state(); await kv.set<Session>(KV.sessions, sessionId, { id: sessionId, project, agentId, cwd, startedAt, status: "active", observationCount: 0 });
    const managed = { sourceRoot: root, agentId }, input = { ...scope, sourcePath: oldPath, dryRun: true };
    const preview = await initializeCodexSourceCapture(kv as never, input, managed);
    await initializeCodexSourceCapture(kv as never, { ...input, dryRun: false, expectedVersion: preview.expectedVersion, reason: "synthetic initial seed" }, managed);
    await captureCodexSourceWindow(kv as never, scope, managed, { publish: async () => {} });
    await rename(join(root, oldPath), join(root, path));
    db = new DatabaseSync(join(root, "state_5.sqlite"));
    db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, source TEXT, thread_source TEXT, created_at_ms INTEGER, updated_at_ms INTEGER, archived INTEGER)");
    db.prepare("INSERT INTO threads VALUES(?,?,?,?,?,?,?,?)").run(sessionId, join(root, path), cwd, "vscode", "user", Date.parse(startedAt), Date.parse(startedAt) + 1000, 1);
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", root); vi.stubEnv("AGENT_ID", agentId);
    sdk = mockSdk({ looseTrigger: true });
    registerApiTriggers(sdk as never, kv as never, async () => ({ context: "", blocks: 0, tokens: 0 }), secret);
    kv.flush.mockClear();
  });
  afterEach(async () => {
    db?.close(); vi.restoreAllMocks(); vi.unstubAllEnvs();
    const actual = await realpath(root); if (!actual.startsWith(parent + sep)) throw Error("Synthetic fixture escaped task parent");
    await rm(actual, { recursive: true });
  });
  it("uses the authenticated existing endpoint for preview without writes or private fields", async () => {
    const before = structuredClone(kv.store), trigger = vi.spyOn(sdk, "trigger"), set = vi.spyOn(kv, "set");
    const result = await call();
    expect(result.status_code).toBe(200); expect(result.body).toMatchObject({ dryRun: true, metadataOnly: true, adopt: 0, missing: 0 });
    expect(result.body.expectedVersion).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(result)).not.toContain(privateText); expect(JSON.stringify(result)).not.toContain(root);
    expect(JSON.stringify(result)).not.toContain(path); expect(JSON.stringify(result)).not.toContain("synthetic-user");
    expect(set).not.toHaveBeenCalled(); expect(kv.store).toEqual(before);
    expect(nestedIds(trigger)).toEqual(["api::session::start", "mem::codex-source-initialize"]);
  });
  it("applies only after fresh mode-bound preview with no capture, graph or model trigger", async () => {
    const preview = await call(), original = structuredClone(await kv.get<Session>(KV.sessions, sessionId));
    const trigger = vi.spyOn(sdk, "trigger");
    const applied = await call({ dryRun: false, expectedVersion: preview.body.expectedVersion, reason: "synthetic reviewed metadata move" });
    expect(applied.status_code).toBe(200); expect(applied.body).toMatchObject({ metadataOnly: true, dryRun: false, initialized: true });
    const after = (await kv.get<Session>(KV.sessions, sessionId))!;
    expect(after.codexNativeCapture!.source.relativePath).toBe(path);
    const strip = (row: Session) => { const { codexNativeCapture, updatedAt, ...other } = row; return other; };
    expect(strip(after)).toEqual(strip(original!)); expect(canonicalCodexCwd(after.cwd)).toBe(canonicalCodexCwd(original!.cwd));
    expect(nestedIds(trigger)).toEqual(["api::session::start", "mem::codex-source-initialize"]);
  });
  it.each([null, "true", 1, {}, []])("rejects nonboolean metadataOnly %j before nested initialization", async flag => {
    const trigger = vi.spyOn(sdk, "trigger"), before = structuredClone(kv.store);
    expect((await call({ metadataOnly: flag })).status_code).toBe(400);
    expect(nestedIds(trigger)).toEqual(["api::session::start"]); expect(kv.store).toEqual(before);
  });
  it.each([null, "Bearer wrong"])("rejects absent or wrong auth before initializer", async auth => {
    const trigger = vi.spyOn(sdk, "trigger"), before = structuredClone(kv.store);
    expect((await call({}, auth)).status_code).toBe(401);
    expect(nestedIds(trigger)).toEqual(["api::session::start"]); expect(kv.store).toEqual(before);
  });
  it("rejects an apply alias and mixed broad repair options", async () => {
    const before = structuredClone(kv.store);
    expect((await call({ apply: true })).status_code).toBe(400);
    expect((await call({ reconcileDuplicates: true })).status_code).toBe(409);
    expect(kv.store).toEqual(before);
  });
  it.each([{ project: "foreign" }, { sessionId: "foreign" }, { sourcePath: oldPath }])("denies exact scope mismatch %j", async patch => {
    const before = structuredClone(kv.store), result = await call(patch);
    expect(result.status_code).toBe(409); expect(kv.store).toEqual(before);
    expect(result.body.error).not.toContain(root); expect(result.body.error).not.toContain(privateText);
  });
  it("sanitizes index failures without changing canonical state", async () => {
    db.exec("DROP TABLE threads"); const before = structuredClone(kv.store), result = await call();
    expect(result.status_code).toBe(409); expect(kv.store).toEqual(before);
    expect(result.body.error).toBe("Metadata-only source reconciliation rejected; no changes were requested");
    expect(JSON.stringify(result)).not.toContain(root);
  });
  it.each([undefined, false])("preserves broad initialize mode when metadataOnly is %j", async flag => {
    const result = await call({ metadataOnly: flag });
    expect(result.status_code).toBe(200); expect(result.body.dryRun).toBe(true);
    expect(result.body.metadataOnly).toBeUndefined();
  });
  it("does not accept the broad-mode preview version in the metadata-only branch", async () => {
    const broad = await call({ metadataOnly: false }), before = structuredClone(kv.store);
    const result = await call({ dryRun: false, expectedVersion: broad.body.expectedVersion, reason: "synthetic mode mismatch" });
    expect(result.status_code).toBe(409); expect(kv.store).toEqual(before);
  });
});
