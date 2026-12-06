import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { registerApiTriggers } from "../src/triggers/api.js";
import { initializeCodexSourceCapture, captureCodexSourceWindow } from "../src/functions/codex-source-capture.js";
import { canonicalCodexCwd } from "../src/functions/codex-source-identity.js";
import { sessionLifecycleLockKey } from "../src/functions/session-lifecycle.js";
import { withKeyedLock } from "../src/state/keyed-mutex.js";
import { ObservationRecoveryBusyError, withObservationRecovery, withObservationWrite } from "../src/state/observation-write.js";
import { KV } from "../src/state/schema.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import type { Session } from "../src/types.js";
import { metadataAuditDigest } from "../src/functions/metadata-audit-digest.js";

describe("authenticated metadata-only API with isolated native index and files", () => {
  let parent: string, root: string, kv: ReturnType<typeof state>, sdk: ReturnType<typeof mockSdk>, db: DatabaseSync;
  const sessionId = "api-metadata-synthetic", project = "synthetic-project", agentId = "codex-global";
  const oldPath = "sessions/rollout-api-old.jsonl", path = "archived_sessions/rollout-api-new.jsonl";
  const secret = "synthetic-metadata-secret", privateText = "SYNTHETIC_PRIVATE_BODY";
  const scope = { sessionId, project };
  const contentionMessage = "Metadata-only source reconciliation blocked by lock contention before session work; this request made no changes; existing pending state was not inspected";
  function state() {
    let uncertain = false;
    const base=mockKV();
    return Object.assign(base, { initializeObservationRecovery: async () => {}, requiresWriteRecovery: () => uncertain,
      listPage:async(group:string,offset=0)=>{const rows=[...(base.store.get(group)??new Map())].sort(([a],[b])=>a.localeCompare(b));const next=Math.min(rows.length,offset+2);return {entries:rows.slice(offset,next).map(([key,value])=>({key,value})),total:rows.length,next_offset:next<rows.length?next:null};},
      markWriteRecoveryRequired: () => { uncertain = true; }, flush: vi.fn(async () => {}) });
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
  it.each(["metadata-lock", "session-lock", "writer-barrier"] as const)(
    "preserves fixed initial %s diagnostics through the official HTTP 409 response", async kind => {
      const preview = await call(), before = structuredClone(kv.store), set = vi.spyOn(kv, "set"), get = vi.spyOn(kv, "get");
      const attempt = () => call({ dryRun: false, expectedVersion: preview.body.expectedVersion, reason: "synthetic contention" });
      const result = await (kind === "metadata-lock" ? withKeyedLock(`codex-source-metadata:${sessionId}`, attempt)
        : kind === "session-lock" ? withKeyedLock(sessionLifecycleLockKey(sessionId), attempt)
        : withObservationRecovery(attempt));
      expect(result).toEqual({ status_code: 409, body: { success: false, error: contentionMessage } });
      expect(get.mock.calls).toEqual([[KV.sessions, sessionId]]); expect(set).not.toHaveBeenCalled(); expect(kv.flush).not.toHaveBeenCalled();
      expect(kv.store).toEqual(before); expect(kv.requiresWriteRecovery()).toBe(false);
      for (const value of [root, path, oldPath, privateText, sessionId, project, agentId]) expect(result.body.error).not.toContain(value);
    });
  it.each(["metadata-lock", "session-lock", "writer-barrier"] as const)(
    "does not disclose %s contention to an authenticated foreign project", async kind => {
      const preview = await call(), before = structuredClone(kv.store), set = vi.spyOn(kv, "set");
      const attempt = () => call({ project: "foreign-synthetic-project", dryRun: false,
        expectedVersion: preview.body.expectedVersion, reason: "synthetic foreign contention" });
      const result = await (kind === "metadata-lock" ? withKeyedLock(`codex-source-metadata:${sessionId}`, attempt)
        : kind === "session-lock" ? withKeyedLock(sessionLifecycleLockKey(sessionId), attempt)
        : withObservationRecovery(attempt));
      expect(result).toEqual({ status_code: 409, body: { success: false, error: "Metadata-only source reconciliation rejected; no changes were requested" } });
      expect(set).not.toHaveBeenCalled(); expect(kv.flush).not.toHaveBeenCalled(); expect(kv.store).toEqual(before);
    });
  it.each([null, "Bearer wrong"])("checks %j auth before disclosing or checking a contended session scope", async auth => {
    const before = structuredClone(kv.store), get = vi.spyOn(kv, "get"), set = vi.spyOn(kv, "set"), trigger = vi.spyOn(sdk, "trigger");
    const result = await withKeyedLock(`codex-source-metadata:${sessionId}`, () => call({}, auth));
    expect(result.status_code).toBe(401); expect(result.body.error).not.toContain("lock contention");
    expect(nestedIds(trigger)).toEqual(["api::session::start"]); expect(get).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled(); expect(kv.flush).not.toHaveBeenCalled(); expect(kv.store).toEqual(before);
  });
  it("reports actual active-writer contention without automatically retrying initialization", async () => {
    const preview = await call(), before = structuredClone(kv.store), set = vi.spyOn(kv, "set");
    vi.stubEnv("AGENTMEMORY_FORCE_PROXY", "false");
    let ready!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { ready = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const competing = withObservationWrite(async () => { ready(); await held; });
    await entered;
    try {
      const trigger = vi.spyOn(sdk, "trigger");
      const result = await call({ dryRun: false, expectedVersion: preview.body.expectedVersion, reason: "synthetic writer contention" });
      expect(result).toEqual({ status_code: 409, body: { success: false, error: contentionMessage } });
      expect(nestedIds(trigger)).toEqual(["api::session::start", "mem::codex-source-initialize"]);
      expect(set).not.toHaveBeenCalled(); expect(kv.flush).not.toHaveBeenCalled(); expect(kv.store).toEqual(before);
    } finally { release(); await competing; }
  });
  it("does not expose a busy error from entered session work as lock contention", async () => {
    const preview = await call(), before = structuredClone(kv.store), set = vi.spyOn(kv, "set"), get = vi.spyOn(kv, "get");
    vi.spyOn(kv, "initializeObservationRecovery").mockRejectedValueOnce(new ObservationRecoveryBusyError());
    const result = await call({ dryRun: false, expectedVersion: preview.body.expectedVersion, reason: "synthetic injected busy" });
    expect(result).toEqual({ status_code: 409, body: { success: false, error: "Metadata-only source reconciliation rejected; no changes were requested" } });
    expect(get).not.toHaveBeenCalled(); expect(set).not.toHaveBeenCalled(); expect(kv.flush).not.toHaveBeenCalled(); expect(kv.store).toEqual(before);
  });
  it("preserves unknown outcome through HTTP after a busy error following an intent write", async () => {
    const preview = await call(), set = vi.spyOn(kv, "set");
    kv.flush.mockRejectedValueOnce(new ObservationRecoveryBusyError());
    const result = await call({ dryRun: false, expectedVersion: preview.body.expectedVersion, reason: "synthetic postwrite busy" });
    expect(result).toEqual({ status_code: 409, body: { success: false, error: "Metadata-only source reconciliation outcome is unknown; preserve evidence and do not automatically retry" } });
    expect(set).toHaveBeenCalledOnce(); expect(kv.flush).toHaveBeenCalledOnce(); expect(kv.requiresWriteRecovery()).toBe(true);
    const row = await kv.get<Session>(KV.sessions, sessionId);
    expect(row!.codexNativeCapture!.source.relativePath).toBe(oldPath);
    expect(row!.codexNativeCapture!.metadataIntent).toBeDefined();
  });
  it("keeps another session's metadata lock isolated from this request", async () => {
    const result = await withKeyedLock("codex-source-metadata:other-synthetic-session", () => call());
    expect(result.status_code).toBe(200); expect(result.body.metadataOnly).toBe(true);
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
  async function retainAuditedIntent(){
    const preview=await call(),set=kv.set.bind(kv);let intent:unknown;
    const spy=vi.spyOn(kv,"set").mockImplementation(async(...args)=>{const value=args[2] as Session;if(args[0]===KV.sessions&&value.codexNativeCapture?.metadataIntent)intent=structuredClone(value.codexNativeCapture.metadataIntent);return set(...args);});
    const result=await call({dryRun:false,expectedVersion:preview.body.expectedVersion,reason:"synthetic original relocation"});spy.mockRestore();expect(result.status_code).toBe(200);expect(intent).toBeDefined();
    const current=(await kv.get<Session>(KV.sessions,sessionId))!;current.codexNativeCapture!.metadataIntent=intent as never;
    return metadataAuditDigest(intent);
  }
  it("routes authenticated finalize-audited preview/apply without repeating relocation or audit",async()=>{
    const pendingVersion=await retainAuditedIntent(),mode={metadataOnlyMode:"finalize-audited"};
    const preview=await call({...mode,expectedVersion:pendingVersion});expect(preview.status_code).toBe(200);expect(preview.body.metadataOnlyMode).toBe("finalize-audited");
    const before=structuredClone(kv.store),set=vi.spyOn(kv,"set"),trigger=vi.spyOn(sdk,"trigger");
    const result=await call({...mode,dryRun:false,expectedVersion:preview.body.expectedVersion,reason:"synthetic reviewed finalization"});
    expect(result.status_code).toBe(200);expect(result.body).toMatchObject({metadataOnlyMode:"finalize-audited",metadataUpdated:false,initialized:true});
    expect(set).toHaveBeenCalledOnce();expect(set.mock.calls[0][0]).toBe(KV.sessions);
    const expected=structuredClone(before.get(KV.sessions)!.get(sessionId)) as Session;delete expected.codexNativeCapture!.metadataIntent;
    expect(await kv.get(KV.sessions,sessionId)).toEqual(expected);
    for(const [scope,rows]of before)if(scope!==KV.sessions)expect(kv.store.get(scope)).toEqual(rows);
    expect(nestedIds(trigger)).toEqual(["api::session::start","mem::codex-source-initialize"]);
    expect(JSON.stringify(result)).not.toContain(privateText);expect(JSON.stringify(result)).not.toContain(root);
  });
  it.each(["legacy-to-finalize","finalize-to-legacy"])("rejects API %s preview crossing",async direction=>{
    const pendingVersion=await retainAuditedIntent();
    const preview=await call({expectedVersion:pendingVersion,...(direction==="finalize-to-legacy"?{metadataOnlyMode:"finalize-audited"}:{})});
    expect(preview.status_code).toBe(200);const before=structuredClone(kv.store),set=vi.spyOn(kv,"set");
    const result=await call({dryRun:false,expectedVersion:preview.body.expectedVersion,reason:"synthetic wrong mode",...(direction==="legacy-to-finalize"?{metadataOnlyMode:"finalize-audited"}:{})});
    expect(result.status_code).toBe(409);expect(set).not.toHaveBeenCalled();expect(kv.store).toEqual(before);
  });
  it.each([null,true,"other"])("rejects invalid finalize mode %j before nested initialization",async mode=>{
    const before=structuredClone(kv.store),trigger=vi.spyOn(sdk,"trigger");
    expect((await call({metadataOnlyMode:mode})).status_code).toBe(400);expect(nestedIds(trigger)).toEqual(["api::session::start"]);expect(kv.store).toEqual(before);
  });
  it("checks auth and exact scope before any opt-in finalization",async()=>{
    const pendingVersion=await retainAuditedIntent(),before=structuredClone(kv.store),set=vi.spyOn(kv,"set");
    expect((await call({metadataOnlyMode:"finalize-audited",expectedVersion:pendingVersion},null)).status_code).toBe(401);
    expect((await call({metadataOnlyMode:"finalize-audited",expectedVersion:pendingVersion,project:"foreign"})).status_code).toBe(409);
    expect((await call({metadataOnlyMode:"finalize-audited",metadataOnly:false})).status_code).toBe(400);
    expect(set).not.toHaveBeenCalled();expect(kv.store).toEqual(before);
  });
});
