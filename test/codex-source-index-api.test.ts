import { InvocationError } from "iii-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { readCodexWindowFromFile } from "../src/replay/codex-window.js";
import type { CodexSourceFile } from "../src/functions/codex-source-segments.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { KV } from "../src/state/schema.js";
import * as identity from "../src/functions/codex-source-identity.js";
import * as compressed from "../src/functions/codex-source-compressed.js";
import * as frames from "../src/functions/codex-source-zstd-frames.js";
import * as capture from "../src/functions/codex-source-capture.js";
import { lookupCodexSourceIndex, type readCodexThreadIndex } from "../src/functions/codex-source-index.js";
import { metadataAuditDigest } from "../src/functions/metadata-audit-digest.js";

vi.mock("node:fs/promises", { spy: true });

describe("authenticated exact source-index metadata lookup", () => {
  let root: string, parent: string, dbPath: string;
  let kv: ReturnType<typeof mockKV>, sdk: ReturnType<typeof mockSdk>;
  const request = { action: "locate-source", project: "synthetic-project", sessionId: "synthetic-session" };
  const sourcePath = "archived_sessions/rollout-synthetic.jsonl";
  function register(secret: string | undefined = "synthetic-test-key") {
    sdk = mockSdk();
    registerApiTriggers(sdk as never, kv as never, async () => { throw Error("No recall allowed"); }, secret);
  }
  const call = (body: Record<string, unknown> = {}, authorization = "Bearer synthetic-test-key") =>
    sdk.trigger("api::session::start", { headers: { authorization }, body: { ...request, ...body } }) as Promise<any>;
  function index(changes: Record<string, unknown> = {}) {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("DELETE FROM threads");
      const row = { id: request.sessionId, rollout_path: join(root, sourcePath + ".zst"), cwd: root,
        source: "vscode", thread_source: "user", created_at_ms: 1000, updated_at_ms: 2000, archived: 1, ...changes };
      db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        row.id, row.rollout_path, row.cwd, row.source, row.thread_source, row.created_at_ms, row.updated_at_ms,
        row.archived, "SYNTHETIC_PRIVATE_TITLE", "SYNTHETIC_PRIVATE_BODY", 1, 3);
    } finally { db.close(); }
  }
  beforeEach(async () => {
    parent = await fs.realpath(tmpdir()); root = await fs.mkdtemp(join(parent, "source-index-api-"));
    dbPath = join(root, "state_5.sqlite");
    const db = new DatabaseSync(dbPath);
    try { db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, source TEXT,
      thread_source TEXT, created_at_ms INTEGER, updated_at_ms INTEGER, archived INTEGER, title TEXT,
      first_user_message TEXT, has_user_event INTEGER, tokens_used INTEGER)`); } finally { db.close(); }
    index();
    await fs.mkdir(join(root, "archived_sessions"));
    // Deliberately not zstd or JSON: success must not depend on opening/decoding this file.
    await fs.writeFile(join(root, sourcePath + ".zst"), "SYNTHETIC_PRIVATE_ROLLOUT");
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", root);
    vi.stubEnv("AGENT_ID", "synthetic-owner");
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
    kv = mockKV();
    await kv.set(KV.sessions, request.sessionId, { id: request.sessionId, project: request.project,
      agentId: "synthetic-owner", cwd: root, status: "active", title: "SYNTHETIC_PRIVATE_SESSION",
      codexNativeCapture: { source: { sessionId: request.sessionId, relativePath: "sessions/rollout-synthetic.jsonl" } } });
    register();
  });
  afterEach(async () => {
    vi.resetAllMocks(); vi.restoreAllMocks(); vi.unstubAllEnvs();
    if (root) {
      const actual = await fs.realpath(root);
      if (!actual.startsWith(parent + sep)) throw Error("Fixture cleanup escaped its owned parent");
      await fs.rm(actual, { recursive: true });
    }
  });
  async function savedCapture(patch: Record<string, unknown> = {}) {
    const row = await kv.get<any>(KV.sessions, request.sessionId);
    await kv.set(KV.sessions, request.sessionId, { ...row, codexNativeCapture: {
      source: { sessionId: request.sessionId, relativePath: sourcePath }, cursor: { version: 1, fileIdentity: "12:34" },
      cursorDiagnostic: { reason: "file_identity", expectedDigest: "SYNTHETIC_PRIVATE_DIGEST", observedDigest: "SYNTHETIC_PRIVATE_DIGEST" }, ...patch,
    } });
  }
  async function producerIdentity(format: "plain_file" | "zstd", dev: number, ino: number, mtimeMs: number) {
    const createdAt = "1970-01-01T00:00:01.000Z";
    const source = { sessionId: request.sessionId, relativePath: sourcePath, cwd: root, source: "vscode" as const, createdAt };
    const bytes = Buffer.from(JSON.stringify({ type: "session_meta", payload: {
      id: request.sessionId, source: source.source, cwd: root, timestamp: createdAt,
    } }) + "\n");
    const physicalBytes = format === "zstd" ? zstdCompressSync(bytes) : bytes;
    const file: CodexSourceFile = {
      stat: async () => ({ dev, ino, size: physicalBytes.length, mtimeMs }),
      read: async (buffer, offset, length, position) => ({ bytesRead: physicalBytes.copy(buffer, offset, position, position + length), buffer }),
    };
    const read = async (logical: CodexSourceFile) => {
      const input = { sourceRoot: root, sourcePath, sessionId: request.sessionId };
      const generated = await readCodexWindowFromFile(input, source, logical);
      expect(generated).toMatchObject({ issue: null, caughtUp: true });
      const replayed = await readCodexWindowFromFile({ ...input, cursor: generated.cursor }, source, logical);
      expect(replayed.cursor).toEqual(generated.cursor);
      return generated.cursor.fileIdentity;
    };
    return format === "zstd" ? compressed.withCodexCompressedFile(file, join(root, "SYNTHETIC_PRIVATE_PHYSICAL.zst"), read) : read(file);
  }
  it("connects the official API to the exact index function without body access, state writes or private output", async () => {
    const bytes = await fs.readFile(dbPath), store = structuredClone(kv.store);
    const open = vi.spyOn(fs, "open").mockRejectedValue(Error("Rollout open forbidden"));
    const header = vi.spyOn(identity, "withReadOnlyCodexPhysicalSource").mockRejectedValue(Error("Header read forbidden"));
    const trigger = vi.spyOn(sdk, "trigger");
    const writes = [vi.spyOn(kv, "set"), vi.spyOn(kv, "update"), vi.spyOn(kv, "delete")];
    const list = vi.spyOn(kv, "list");
    const forbidden = [vi.spyOn(identity, "withReadOnlyCodexSource"), vi.spyOn(compressed, "withCodexCompressedFile"),
      vi.spyOn(frames, "decodeCodexZstdFrame"), vi.spyOn(capture, "initializeCodexSourceCapture"), vi.spyOn(capture, "captureCodexSourceWindow")];
    const sql = vi.spyOn(DatabaseSync.prototype, "prepare");
    const result = await call();
    expect(result).toMatchObject({ status_code: 200, body: { readOnly: true, status: "indexed", sessionId: request.sessionId,
      project: request.project, contentIdentityVerified: false, evidence: "index_and_file_metadata_only",
      location: "archived_sessions", indexedArchived: true, differsFromRecordedPath: true, files: { jsonl: false, zstd: true } } });
    expect(result.body.logicalPathSha256).toMatch(/^[a-f0-9]{64}$/);
    for (const privateValue of [root, sourcePath, "SYNTHETIC_PRIVATE", "synthetic-owner", "synthetic-test-key"]) {
      expect(JSON.stringify(result)).not.toContain(privateValue);
    }
    expect(trigger.mock.calls.map(([arg]) => typeof arg === "string" ? arg : arg.function_id)).toEqual([
      "api::session::start", "mem::codex-source-index"]);
    expect(sql.mock.calls.flat().join(" ")).not.toMatch(/first_user_message|tokens_used|has_user_event|\btitle\b/i);
    expect(open).not.toHaveBeenCalled(); expect(header).not.toHaveBeenCalled(); expect(list).not.toHaveBeenCalled();
    for (const reader of forbidden) expect(reader).not.toHaveBeenCalled();
    expect(result.body.captureMetadata).toEqual({ recordedPathMatchesIndexed: false, storedCursorRepresentation: "unknown",
      indexedTransport: "zstd", hasContinuation: false, savedCursorReason: null });
    for (const write of writes) expect(write).not.toHaveBeenCalled();
    expect(kv.store).toEqual(store); expect(await fs.readFile(dbPath)).toEqual(bytes);
  });
  it.each(["", "Bearer wrong", "synthetic-test-key"])("rejects unauthenticated access: %s", async authorization => {
    const get = vi.spyOn(kv, "get");
    expect(await call({}, authorization)).toMatchObject({ status_code: 401 }); expect(get).not.toHaveBeenCalled();
  });
  it("requires a configured secret and source root", async () => {
    register(""); expect(await call()).toMatchObject({ status_code: 503 });
    register(); vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", ""); expect(await call()).toMatchObject({ status_code: 503 });
  });
  it.each([{ sessionId: "*" }, { project: "*" }, { sessionId: "" }, { project: " x " }, { sessionId: null },
    { sessionId: "x\n" }, { afterId: "x" }, { limit: 1 }, { sourceRoot: "outside" }, { sourcePath: "outside" }, { agentId: "other" }])(
    "rejects broad or caller-controlled selection %j", async body => {
      const get = vi.spyOn(kv, "get"); expect(await call(body)).toMatchObject({ status_code: 400 }); expect(get).not.toHaveBeenCalled();
    });
  it.each([{ project: "other" }, { agentId: "other" }, { agentId: undefined }, { captureExcluded: true }, { id: "different" }])(
    "checks canonical scope before reading the index %j", async change => {
      const session = await kv.get<any>(KV.sessions, request.sessionId);
      await kv.set(KV.sessions, request.sessionId, { ...session, ...change });
      const read = vi.spyOn(fs, "readdir");
      expect(await call()).toMatchObject({ status_code: 409 }); expect(read).not.toHaveBeenCalled();
    });
  it("scoped cwd reason rejects a stable owned mismatch without reading the source or revealing private metadata", async () => {
    index({ cwd: join(root, "private-other-project") });
    const store = structuredClone(kv.store), bytes = await fs.readFile(dbPath);
    const writes = [vi.spyOn(kv, "set"), vi.spyOn(kv, "update"), vi.spyOn(kv, "delete"), vi.spyOn(kv, "list")];
    const open = vi.spyOn(fs, "open").mockRejectedValue(Error("Source body forbidden"));
    const actual = (await vi.importActual<typeof fs>("node:fs/promises")).lstat;
    const stat = vi.spyOn(fs, "lstat").mockImplementation((async (path: string) => {
      if (/rollout-synthetic\.jsonl/.test(String(path))) throw Error("Source existence forbidden");
      return actual(path);
    }) as typeof fs.lstat);
    const result = await call();
    expect(result).toEqual({ status_code: 409, body: { success: false, error: "Source index lookup unavailable or scope denied",
      reason: "native_source_index_cwd_mismatch" } });
    for (const value of [root, "private-other-project", sourcePath, "synthetic-owner", "SYNTHETIC_PRIVATE"]) expect(JSON.stringify(result)).not.toContain(value);
    expect(open).not.toHaveBeenCalled(); expect(stat.mock.calls.every(([path]) => !String(path).includes("rollout-synthetic"))).toBe(true);
    for (const write of writes) expect(write).not.toHaveBeenCalled();
    expect(kv.store).toEqual(store); expect(await fs.readFile(dbPath)).toEqual(bytes);
  });
  // Model the documented decoded invocation error with the public constructor.
  // This is a transport-shape mock, not a real RPC or SDK serializer execution.
  function useInvocationErrorTransportMock(options: { functionId?: string; code?: string; plainShape?: boolean } = {}) {
    const handler = sdk.fns.get("mem::codex-source-index")!;
    sdk.fns.set("mem::codex-source-index", async input => {
      try { return await handler(input); }
      catch (error) {
        const shape = { code: options.code ?? "invocation_failed", message: error instanceof Error ? error.message : String(error),
          function_id: "functionId" in options ? options.functionId : "mem::codex-source-index",
          stacktrace: error instanceof Error ? error.stack : undefined };
        if (options.plainShape) throw { ...shape, message: `${shape.code}: ${shape.message}` };
        throw new InvocationError(shape);
      }
    });
  }
  const genericDenied = { status_code: 409, body: { success: false, error: "Source index lookup unavailable or scope denied" } };
  it("scoped cwd reason recognizes the documented InvocationError shape and keeps the lookup rejected", async () => {
    index({ cwd: join(root, "private-other-project") }); useInvocationErrorTransportMock();
    const before = structuredClone(kv.store);
    const writes = [vi.spyOn(kv, "set"), vi.spyOn(kv, "update"), vi.spyOn(kv, "delete")];
    await expect(sdk.trigger("mem::codex-source-index", request)).rejects.toMatchObject({
      name: "InvocationError", code: "invocation_failed", function_id: "mem::codex-source-index",
      message: "invocation_failed: native_source_index_cwd_mismatch", stacktrace: undefined });
    expect(await call()).toEqual({ ...genericDenied, body: { ...genericDenied.body, reason: "native_source_index_cwd_mismatch" } });
    for (const write of writes) expect(write).not.toHaveBeenCalled(); expect(kv.store).toEqual(before);
  });
  it("scoped cwd reason transport-shape mock preserves a successful lookup", async () => {
    useInvocationErrorTransportMock(); const before = structuredClone(kv.store);
    expect(await call()).toMatchObject({ status_code: 200, body: { status: "indexed", readOnly: true } });
    expect(kv.store).toEqual(before);
  });
  it.each(["other-function", "missing-function", "other-code", "plain-shape"])(
    "scoped cwd reason stays generic for an untrusted invocation shape: %s", async kind => {
      index({ cwd: join(root, "private-other-project") });
      useInvocationErrorTransportMock(kind === "other-function" ? { functionId: "mem::other" }
        : kind === "missing-function" ? { functionId: undefined }
        : kind === "other-code" ? { code: "TIMEOUT" } : { plainShape: true });
      const before = structuredClone(kv.store);
      expect(await call()).toEqual(genericDenied); expect(kv.store).toEqual(before);
    });
  it.each(["unregistered", "owner", "project", "excluded"])("scoped cwd reason stays generic outside verified ownership: %s", async kind => {
    index({ cwd: join(root, "private-other-project") });
    const row = await kv.get<any>(KV.sessions, request.sessionId);
    if (kind === "unregistered") await kv.delete(KV.sessions, request.sessionId);
    else await kv.set(KV.sessions, request.sessionId, { ...row,
      ...(kind === "owner" ? { agentId: "other" } : kind === "project" ? { project: "other" } : { captureExcluded: true }) });
    useInvocationErrorTransportMock(); const writes = [vi.spyOn(kv, "set"), vi.spyOn(kv, "update"), vi.spyOn(kv, "delete")];
    expect(await call()).toEqual(genericDenied);
    for (const write of writes) expect(write).not.toHaveBeenCalled();
  });
  it.each(["owner", "project", "cwd", "status", "updatedAt", "cursor", "source", "intent"])(
    "scoped cwd reason stays generic when canonical state changes: %s", async kind => {
      index({ cwd: join(root, "private-other-project") });
      const get = kv.get; let reads = 0;
      vi.spyOn(kv, "get").mockImplementation(async (scope, key) => {
        const row = await get<any>(scope, key);
        if (scope !== KV.sessions || ++reads !== 2) return row;
        const next = structuredClone(row);
        if (kind === "owner") next.agentId = "other";
        if (kind === "project") next.project = "other";
        if (kind === "cwd") next.cwd = join(root, "changed");
        if (kind === "status") next.status = "completed";
        if (kind === "updatedAt") next.updatedAt = "2026-01-01T00:00:00Z";
        if (kind === "cursor") next.codexNativeCapture.cursor = { version: 1, fileIdentity: "1:2" };
        if (kind === "source") next.codexNativeCapture.source.relativePath = "sessions/rollout-changed.jsonl";
        if (kind === "intent") next.codexNativeCapture.metadataIntent = { version: 1 };
        return next;
      });
      useInvocationErrorTransportMock(); expect(await call()).toEqual(genericDenied);
    });
  it.each(["cwd", "path", "id", "pagination"])("scoped cwd reason stays generic when the exact index binding changes: %s", async kind => {
    const entry = { status: "candidate", sessionId: request.sessionId, sourcePath, cwd: identity.canonicalCodexCwd(join(root, "private-other-project")),
      source: "vscode", threadSource: "user", createdAt: "1970-01-01T00:00:01.000Z", updatedAt: "1970-01-01T00:00:02.000Z", archived: true };
    const page = { version: 5, entries: [entry], nextAfterId: null, checkedAt: "1970-01-01T00:00:03.000Z" }; let reads = 0;
    const reader = async () => { reads++; const next = structuredClone(page);
      if (reads === 2) {
        if (kind === "cwd") next.entries[0].cwd = identity.canonicalCodexCwd(root);
        if (kind === "path") next.entries[0].sourcePath = "sessions/rollout-changed.jsonl";
        if (kind === "id") next.entries[0].sessionId = "other";
        if (kind === "pagination") next.nextAfterId = "other" as never;
      } return next;
    };
    sdk.fns.set("mem::codex-source-index", () => lookupCodexSourceIndex(kv as never, request,
      { sourceRoot: root, agentId: "synthetic-owner" }, undefined, reader as unknown as typeof readCodexThreadIndex));
    useInvocationErrorTransportMock(); expect(await call()).toEqual(genericDenied); expect(reads).toBe(2);
  });
  it.each(["raw", "wrapped", "getter", "prior-owned-error"])("scoped cwd reason rejects dependency errors imitating its wire marker: %s", async kind => {
    let error: unknown = Error("native_source_index_cwd_mismatch");
    if (kind === "wrapped") error = new InvocationError({ code: "invocation_failed", function_id: "mem::codex-source-index", message: "native_source_index_cwd_mismatch" });
    if (kind === "getter") { error = Error("unused"); Object.defineProperty(error, "message", { get: () => "native_source_index_cwd_mismatch" }); }
    if (kind === "prior-owned-error") {
      index({ cwd: join(root, "private-other-project") });
      try { await lookupCodexSourceIndex(kv as never, request, { sourceRoot: root, agentId: "synthetic-owner" }); } catch (caught) { error = caught; }
    }
    vi.spyOn(kv, "get").mockRejectedValue(error); useInvocationErrorTransportMock();
    expect(await call()).toEqual(genericDenied);
    await expect(sdk.trigger("mem::codex-source-index", request)).rejects.not.toHaveProperty("message", "invocation_failed: native_source_index_cwd_mismatch");
  });

  it("returns a generic scope denial when a dependency rejects with a plain object", async () => {
    vi.spyOn(kv, "get").mockRejectedValue({ message: "unexpected dependency result" });
    await expect(lookupCodexSourceIndex(kv as never, request, { sourceRoot: root, agentId: "synthetic-owner" }))
      .rejects.toThrow("Source index scope denied");
  });

  it("honors cancellation while confirming the last session read", async () => {
    index({ cwd: join(root, "other-project") });
    const controller = new AbortController();
    const get = kv.get;
    let reads = 0;
    vi.spyOn(kv, "get").mockImplementation(async (scope, key) => {
      const row = await get(scope, key);
      if (scope === KV.sessions && ++reads === 2) controller.abort();
      return row;
    });
    await expect(lookupCodexSourceIndex(kv as never, request, { sourceRoot: root, agentId: "synthetic-owner" }, controller.signal))
      .rejects.toThrow("Native source shutdown requested");
  });

  it("does not return another session when the exact ID is absent", async () => {
    index({ id: "other-session" });
    expect(await call()).toMatchObject({ status_code: 200, body: { status: "not_indexed" } });
  });
  it("keeps unknown placeholder sources unknown without opening their header", async () => {
    index({ source: "unknown", thread_source: null });
    const header = vi.spyOn(identity, "withReadOnlyCodexPhysicalSource").mockRejectedValue(Error("Forbidden"));
    expect(await call()).toMatchObject({ status_code: 200, body: { status: "unknown", reason: "unsupported_source" } });
    expect(header).not.toHaveBeenCalled();
  });
  it("distinguishes missing, plain and coexisting files without claiming successful decompression", async () => {
    await fs.unlink(join(root, sourcePath + ".zst"));
    expect(await call()).toMatchObject({ body: { files: { jsonl: false, zstd: false }, contentIdentityVerified: false } });
    await fs.writeFile(join(root, sourcePath), "not-json");
    expect(await call()).toMatchObject({ body: { files: { jsonl: true, zstd: false } } });
    await fs.writeFile(join(root, sourcePath + ".zst"), "not-zstd");
    expect(await call()).toMatchObject({ body: { files: { jsonl: true, zstd: true } } });
  });
  it("masks filesystem errors", async () => {
    const { lstat: stat } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.spyOn(fs, "lstat").mockImplementation((async (path: string) => {
      if (String(path).endsWith(".zst")) throw Object.assign(Error("EACCES private-home private-token"), { code: "EACCES" });
      return stat(path);
    }) as typeof fs.lstat);
    expect(await call()).toEqual({ status_code: 409, body: { success: false, error: "Source index lookup unavailable or scope denied" } });
  });
  it("rejects a junction in the indexed source path", async () => {
    const target = join(root, "synthetic-target"), link = join(root, "archived_sessions", "linked");
    await fs.mkdir(target); await fs.symlink(target, link, process.platform === "win32" ? "junction" : "dir");
    index({ rollout_path: join(link, "rollout-synthetic.jsonl") });
    expect(await call()).toMatchObject({ status_code: 409 });
  });
  it("reports an invalid out-of-root index path without exposing or following it", async () => {
    index({ rollout_path: join(root, "..", "private-other", "rollout-synthetic.jsonl") });
    expect(await call()).toMatchObject({ body: { status: "unknown", reason: "invalid_thread_path" } });
  });
  it("does not turn malformed exact internal lookups into index enumeration", async () => {
    const read = vi.spyOn(fs, "readdir");
    await expect(sdk.trigger("mem::codex-source-index", { sessionId: request.sessionId })).rejects.toThrow();
    await expect(sdk.trigger("mem::codex-source-index", { ...request, afterId: "other" })).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });
  it("rejects a canonical owner change during the lookup", async () => {
    const get = kv.get; let reads = 0;
    vi.spyOn(kv, "get").mockImplementation(async (scope, key) => {
      const row = await get<any>(scope, key);
      return scope === KV.sessions && ++reads > 1 ? { ...row, agentId: "other" } : row;
    });
    expect(await call()).toMatchObject({ status_code: 409 });
  });
  it("returns only the opaque pending metadata review version through exact authenticated lookup", async () => {
    const row = await kv.get<any>(KV.sessions, request.sessionId);
    const intent = { version: 1, expectedVersion: "a".repeat(64), previousMetadataDigest: "b".repeat(64),
      nextMetadataDigest: "c".repeat(64), createdAt: "2026-01-01T00:00:00Z" };
    row.codexNativeCapture.metadataIntent = intent;
    const before = structuredClone(kv.store), result = await call();
    expect(result).toMatchObject({ status_code: 200, body: { captureMetadata: { pendingMetadataVersion: metadataAuditDigest(intent) } } });
    expect(JSON.stringify(result)).not.toMatch(/SYNTHETIC_PRIVATE|previousMetadataDigest|nextMetadataDigest|createdAt/);
    expect(kv.store).toEqual(before);
  });
  it.each(["version", "hold_mode", "file_identity", "source_identity", "byte_offset", "ordinal", "anchor", "parser"])(
    "returns only the fixed saved diagnostic category %s", async reason => {
      await savedCapture({ cursorDiagnostic: { reason, expectedDigest: "SYNTHETIC_PRIVATE_DIGEST", observedDigest: "SYNTHETIC_PRIVATE_DIGEST" } });
      const before = structuredClone(kv.store), list = vi.spyOn(kv, "list");
      const result = await call();
      expect(result).toMatchObject({ status_code: 200, body: { readOnly: true, contentIdentityVerified: false,
        captureMetadata: { recordedPathMatchesIndexed: true, storedCursorRepresentation: "plain_file", indexedTransport: "zstd", hasContinuation: false, savedCursorReason: reason } } });
      expect(Object.keys(result.body.captureMetadata).sort()).toEqual(["recordedPathMatchesIndexed", "storedCursorRepresentation", "indexedTransport", "hasContinuation", "savedCursorReason"].sort());
      expect(JSON.stringify(result)).not.toContain("SYNTHETIC_PRIVATE");
      expect(JSON.stringify(result)).not.toMatch(/"(?:expectedDigest|observedDigest|fileIdentity|anchor|parserState)"\s*:/);
      expect(list).not.toHaveBeenCalled(); expect(kv.store).toEqual(before);
    });
  it.each(["plain", "zstd", "both", "none"])("reports indexed transport %s only from file metadata", async transport => {
    await savedCapture();
    if (transport !== "zstd" && transport !== "both") await fs.unlink(join(root, sourcePath + ".zst"));
    if (transport === "plain" || transport === "both") await fs.writeFile(join(root, sourcePath), "SYNTHETIC_PRIVATE_NOT_JSON");
    expect(await call()).toMatchObject({ status_code: 200, body: { contentIdentityVerified: false,
      captureMetadata: { indexedTransport: transport, storedCursorRepresentation: "plain_file" } } });
  });
  it("recognizes the opaque zstd tuple without decoding or returning its encoded path", async () => {
    const fileIdentity = "zstd:" + JSON.stringify([join(root, "SYNTHETIC_PRIVATE_PHYSICAL.zst"), 12, 34, 500, 123.25]);
    await savedCapture({ cursor: { version: 2, fileIdentity, anchor: "SYNTHETIC_PRIVATE_ANCHOR", parser: { text: "SYNTHETIC_PRIVATE_PARSER" } } });
    const before = structuredClone(kv.store), result = await call();
    expect(result).toMatchObject({ status_code: 200, body: { captureMetadata: { storedCursorRepresentation: "zstd", hasContinuation: false } } });
    expect(JSON.stringify(result)).not.toContain("SYNTHETIC_PRIVATE");
    expect(JSON.stringify(result)).not.toMatch(/"(?:fileIdentity|anchor|parser)"\s*:/);
    expect(JSON.stringify(result)).not.toContain("123.25");
    expect(kv.store).toEqual(before);
  });
  it("recognizes only a valid continuation reference and composite identity", async () => {
    await savedCapture({ source: { sessionId: request.sessionId, relativePath: sourcePath,
      continuation: { endOrdinalExclusive: 2, endByteOffset: 100, sourcePath: "sessions/rollout-SYNTHETIC_PRIVATE_BASE.jsonl" } },
      cursor: { version: 1, fileIdentity: "a".repeat(64) } });
    const result = await call();
    expect(result).toMatchObject({ status_code: 200, body: { captureMetadata: { storedCursorRepresentation: "continuation", hasContinuation: true } } });
    expect(JSON.stringify(result)).not.toContain("SYNTHETIC_PRIVATE");
  });
  const numericSnapshots = [
    { label: "small", dev: 7, ino: 42, mtimeMs: 123.25 },
    { label: "max-safe", dev: 7, ino: Number.MAX_SAFE_INTEGER, mtimeMs: 123.25 },
    { label: "2pow53-inode", dev: 7, ino: Number.MAX_SAFE_INTEGER + 1, mtimeMs: 123.25 },
    { label: "rounded-u64-inode", dev: 7, ino: Number(18446744073709551615n), mtimeMs: 123.25 },
    { label: "2pow53-dev", dev: Number.MAX_SAFE_INTEGER + 1, ino: 42, mtimeMs: 123.25 },
    { label: "canonical-exponent", dev: 7, ino: 1e21, mtimeMs: 123.25 },
    { label: "fractional-mantissa-integer-exponent", dev: 7, ino: 1.2345678901234568e21, mtimeMs: 123.25 },
    { label: "mtime-exponent", dev: 7, ino: 42, mtimeMs: 1e-7 },
    { label: "negative-mtime-exponent", dev: 7, ino: 42, mtimeMs: -1e-7 },
  ];
  it.each(numericSnapshots.flatMap(snapshot => (["plain_file", "zstd"] as const).map(format => ({ format, ...snapshot }))))
    ("recognizes producer $format numeric identity ($label)", async ({ format, dev, ino, mtimeMs }) => {
      const open = vi.spyOn(fs, "open").mockRejectedValue(Error("Physical source open forbidden"));
      const physical = vi.spyOn(identity, "withReadOnlyCodexPhysicalSource").mockRejectedValue(Error("Physical source reader forbidden"));
      const reader = vi.spyOn(identity, "withReadOnlyCodexSource").mockRejectedValue(Error("Source reader forbidden"));
      const fileIdentity = await producerIdentity(format, dev, ino, mtimeMs);
      await savedCapture({ cursor: { version: 1, fileIdentity } });
      const before = structuredClone(kv.store);
      const writes = [vi.spyOn(kv, "set"), vi.spyOn(kv, "update"), vi.spyOn(kv, "delete"), vi.spyOn(kv, "list")];
      const result = await call();
      expect(result).toMatchObject({ status_code: 200, body: { readOnly: true, contentIdentityVerified: false,
        captureMetadata: { storedCursorRepresentation: format, hasContinuation: false } } });
      expect(Object.keys(result.body.captureMetadata).sort()).toEqual(["recordedPathMatchesIndexed", "storedCursorRepresentation", "indexedTransport", "hasContinuation", "savedCursorReason"].sort());
      expect(JSON.stringify(result)).not.toContain("SYNTHETIC_PRIVATE");
      expect(JSON.stringify(result)).not.toMatch(/"(?:fileIdentity|anchor|parser|expectedDigest|observedDigest)"\s*:/);
      expect(open).not.toHaveBeenCalled(); expect(physical).not.toHaveBeenCalled(); expect(reader).not.toHaveBeenCalled();
      for (const write of writes) expect(write).not.toHaveBeenCalled();
      expect(kv.store).toEqual(before);
    });
  it.each([undefined, null, "12", "zstd:private", "12:-1", "12:34:56", "01:2", ["12:34"], "a".repeat(64),
    'zstd:["opaque",1,2,3,"4"]', 'zstd:["opaque",1,2,-3,4]', 'zstd:["",1,2,3,4]', 'zstd:["opaque",1,2,3,4]private', "9007199254740993:2", "7:18446744073709551615", "+1:2", "1.0:2", "-0:2", "NaN:2", "Infinity:2", "1e21:2", "1E+21:2", "1e+309:2", "1e-7:2", "1:1e+0",
    'zstd:["opaque",9007199254740993,2,3,4]', 'zstd:["opaque",1e21,2,3,4]', 'zstd:["opaque",+1,2,3,4]',
    'zstd:["opaque",01,2,3,4]', 'zstd:["opaque",1.0,2,3,4]', 'zstd:["opaque",NaN,2,3,4]', 'zstd:["opaque",Infinity,2,3,4]',
    'zstd:["opaque",0.1,2,3,4]', 'zstd:["opaque",1,2,3,1.0]', 'zstd:["opaque",1,2,3,-0]', 'zstd:["opaque",1,2,3,1E-7]',
    'zstd:["opaque",1,2,3,1e+309]', 'zstd:["opaque",1,2,1e-7,4]', 'zstd:["opaque",1,2,3]', 'zstd:["opaque",1,2,3,4,5]',
    'zstd:["opaque",null,2,3,4]', 'zstd:["opaque",true,2,3,4]', 'zstd:["opaque",1,2,3,+1]'])(
    "keeps a malformed or nonordinary saved identity unknown (%j)", async fileIdentity => {
      await savedCapture({ cursor: { version: 1, fileIdentity } });
      expect(await call()).toMatchObject({ status_code: 200, body: { captureMetadata: { storedCursorRepresentation: "unknown", hasContinuation: false } } });
    });
  it.each([undefined, null, 0, 3, "1", [1]])("keeps invalid cursor version unknown (%j)", async version => {
    await savedCapture({ cursor: { version, fileIdentity: "12:34" } });
    expect(await call()).toMatchObject({ body: { captureMetadata: { storedCursorRepresentation: "unknown" } } });
  });
  it.each([null, [], {}, { endOrdinalExclusive: 0, endByteOffset: 1 }, { endOrdinalExclusive: 1, endByteOffset: "1" },
    { endOrdinalExclusive: 1, endByteOffset: 1, extra: "SYNTHETIC_PRIVATE" },
    { endOrdinalExclusive: 1, endByteOffset: 1, sourcePath: "../SYNTHETIC_PRIVATE" }])(
    "does not call malformed continuation metadata a plain cursor (%j)", async continuation => {
      await savedCapture({ source: { sessionId: request.sessionId, relativePath: sourcePath, continuation } });
      const result = await call();
      expect(result).toMatchObject({ body: { captureMetadata: { storedCursorRepresentation: "unknown", hasContinuation: null } } });
      expect(JSON.stringify(result)).not.toContain("SYNTHETIC_PRIVATE");
    });
  it("keeps valid continuation with an incompatible ordinary identity unknown", async () => {
    await savedCapture({ source: { sessionId: request.sessionId, relativePath: sourcePath,
      continuation: { endOrdinalExclusive: 2, endByteOffset: 100 } } });
    expect(await call()).toMatchObject({ body: { captureMetadata: { storedCursorRepresentation: "unknown", hasContinuation: true } } });
  });
  it.each([undefined, null, "SYNTHETIC_PRIVATE", "__proto__", "constructor", ["file_identity"], { reason: "file_identity" }])(
    "omits an unrecognized saved reason (%j)", async reason => {
      await savedCapture({ cursorDiagnostic: { reason } });
      const result = await call();
      expect(result).toMatchObject({ body: { captureMetadata: { savedCursorReason: null } } });
      expect(JSON.stringify(result)).not.toMatch(/SYNTHETIC_PRIVATE|__proto__|constructor/);
    });
  it.each(["capture", "source", "cursor", "recordedPath"])("represents missing saved %s metadata explicitly", async missing => {
    await savedCapture(); const row = await kv.get<any>(KV.sessions, request.sessionId);
    if (missing === "capture") delete row.codexNativeCapture;
    else if (missing === "recordedPath") delete row.codexNativeCapture.source.relativePath;
    else delete row.codexNativeCapture[missing];
    const result = await call();
    expect(result.status_code).toBe(200);
    expect(result.body.captureMetadata.recordedPathMatchesIndexed).toBe(missing === "cursor" ? true : null);
    expect(result.body.captureMetadata.storedCursorRepresentation).toBe(missing === "recordedPath" ? "plain_file" : "unknown");
    expect(result.body.captureMetadata.hasContinuation).toBe(["capture", "source"].includes(missing) ? null : false);
  });
  it("reports unknown indexed transport when the exact index entry is absent", async () => {
    await savedCapture(); index({ id: "different" });
    expect(await call()).toMatchObject({ body: { status: "not_indexed", captureMetadata: {
      recordedPathMatchesIndexed: null, indexedTransport: "unknown", storedCursorRepresentation: "plain_file" } } });
  });
  it.each(["path", "cursorIdentity", "cursorVersion", "continuation", "savedReason", "cwd", "sourceSession"])(
    "rejects in-place canonical classification changes (%s) without writes", async field => {
      await savedCapture({ source: { sessionId: request.sessionId, relativePath: sourcePath,
        continuation: { endOrdinalExclusive: 2, endByteOffset: 100 } }, cursor: { version: 1, fileIdentity: "a".repeat(64) } });
      const get = kv.get; let reads = 0;
      vi.spyOn(kv, "get").mockImplementation(async (scope, key) => {
        const row = await get<any>(scope, key);
        if (scope === KV.sessions && ++reads === 2) {
          if (field === "path") row.codexNativeCapture.source.relativePath = "sessions/rollout-SYNTHETIC_PRIVATE.jsonl";
          if (field === "cursorIdentity") row.codexNativeCapture.cursor.fileIdentity = "b".repeat(64);
          if (field === "cursorVersion") row.codexNativeCapture.cursor.version = 2;
          if (field === "continuation") row.codexNativeCapture.source.continuation.endByteOffset++;
          if (field === "savedReason") row.codexNativeCapture.cursorDiagnostic.reason = "anchor";
          if (field === "cwd") row.cwd = join(root, "SYNTHETIC_PRIVATE_CWD");
          if (field === "sourceSession") row.codexNativeCapture.source.sessionId = "SYNTHETIC_PRIVATE_OTHER";
        }
        return row;
      });
      const writes = [vi.spyOn(kv, "set"), vi.spyOn(kv, "update"), vi.spyOn(kv, "delete"), vi.spyOn(kv, "list")];
      expect(await call()).toEqual({ status_code: 409, body: { success: false, error: "Source index lookup unavailable or scope denied" } });
      for (const write of writes) expect(write).not.toHaveBeenCalled();
    });
  it("rejects a real index path change between metadata queries without source reads", async () => {
    const { lstat } = await vi.importActual<typeof fs>("node:fs/promises"); let changed = false;
    vi.spyOn(fs, "lstat").mockImplementation((async (path: string) => {
      const result = await lstat(path);
      if (!changed && String(path) === join(root, sourcePath + ".zst")) {
        changed = true; index({ rollout_path: join(root, "sessions/rollout-SYNTHETIC_PRIVATE_CHANGED.jsonl.zst") });
      }
      return result;
    }) as typeof fs.lstat);
    expect(await call()).toMatchObject({ status_code: 409 }); expect(changed).toBe(true);
  });
  it.each(["sourcePath", "cwd", "source", "sessionId", "createdAt", "updatedAt", "archived"])(
    "rejects an injected index page mutated in-place (%s)", async field => {
      await savedCapture();
      const entry: Record<string, unknown> = { status: "candidate", sessionId: request.sessionId, sourcePath,
        cwd: identity.canonicalCodexCwd(root), source: "vscode", threadSource: "user", createdAt: "1970-01-01T00:00:01.000Z",
        updatedAt: "1970-01-01T00:00:02.000Z", archived: true };
      const page = { version: 5, checkedAt: "1970-01-01T00:00:03.000Z", entries: [entry], nextAfterId: null };
      let reads = 0;
      const readIndex = vi.fn(async () => {
        if (++reads === 2) entry[field] = field === "archived" ? false : "SYNTHETIC_PRIVATE_CHANGED";
        return page;
      });
      const before = structuredClone(kv.store);
      const writes = [vi.spyOn(kv, "set"), vi.spyOn(kv, "update"), vi.spyOn(kv, "delete"), vi.spyOn(kv, "list")];
      await expect(lookupCodexSourceIndex(kv as never, request, { sourceRoot: root, agentId: "synthetic-owner" }, undefined,
        readIndex as unknown as typeof readCodexThreadIndex)).rejects.toThrow("Source index binding changed");
      expect(readIndex).toHaveBeenCalledTimes(2);
      for (const [, input] of readIndex.mock.calls as unknown as Array<[string, object]>) expect(input).toEqual({ sessionId: request.sessionId, limit: 1, metadataOnly: true, signal: undefined });
      for (const write of writes) expect(write).not.toHaveBeenCalled(); expect(kv.store).toEqual(before);
    });

});
