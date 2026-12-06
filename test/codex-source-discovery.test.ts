import { seedCodexThreadIndex } from "./helpers/codex-index-fixture.js";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFile, appendFile, copyFile, mkdir, mkdtemp, realpath, rename, rm, rmdir, stat, utimes, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { zstdCompressSync, constants as zstdConstants } from "node:zlib";
import { join, resolve, sep } from "node:path";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { discoverCodexSession } from "../src/functions/codex-source-discovery.js";
import { captureCodexSourceWindow } from "../src/functions/codex-source-capture.js";
import { codexDiscoveryFailureReason, registerCodexSourceBacklog } from "../src/functions/codex-source-backlog.js";
import { canonicalCodexCwd } from "../src/functions/codex-source-identity.js";
import { readCodexThreadIndex, type CodexThreadCandidate } from "../src/functions/codex-source-index.js";
import { changeArchiveState, readArchiveVisibility } from "../src/functions/archive.js";
import { readCodexSourceStatus, isCodexDiscoveryReason } from "../src/functions/codex-source-status.js";
import * as codexWindows from "../src/replay/codex-window.js";
import { CodexCursorValidationError } from "../src/replay/codex-window.js";
import { CodexMetadataOnlyError } from "../src/functions/codex-source-metadata.js";
import { inspectCodexSource } from "../src/functions/codex-source-inspect.js";
import { metadataAuditDigest } from "../src/functions/metadata-audit-digest.js";
import { readCodexWindow } from "../src/replay/codex-window.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { KV } from "../src/state/schema.js";
import type { Session } from "../src/types.js";

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readdir: vi.fn(actual.readdir) };
});

vi.mock("../src/functions/codex-source-index.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/functions/codex-source-index.js")>();
  const readCodexThreadIndex = vi.fn(actual.readCodexThreadIndex);
  return { ...actual, readCodexThreadIndex, async *iterateCodexThreadIndex(...args: unknown[]) {
    const page = await readCodexThreadIndex(...args);
    for (let index = 0; index < page.entries.length; index++) yield {
      entry: page.entries[index], hasMore: index + 1 < page.entries.length || Boolean(page.nextAfterId),
    };
  } };
});

function discoveryKV() {
  let uncertain = false;
  return Object.assign(mockKV(), {
    initializeObservationRecovery: vi.fn(async () => {}),
    requiresWriteRecovery: () => uncertain,
    markWriteRecoveryRequired: () => { uncertain = true; },
    flush: vi.fn(async () => {}),
  });
}

describe("source discovery without a prior Codex hook", () => {
  let parent: string, root: string, cwd: string, candidate: CodexThreadCandidate, kv: ReturnType<typeof discoveryKV>;
  const stamp = "2026-09-13T00:00:00.000Z";
  const projectForCwd = vi.fn(() => "registered-project");
  const managed = () => ({ sourceRoot: root, agentId: "codex-main", projectForCwd });
  const header = (extra = {}) => ({ type: "session_meta", payload: { id: candidate.sessionId, source: "vscode", cwd, timestamp: stamp, ...extra } });
  const user = { type: "response_item", timestamp: "2026-09-13T00:00:01.000Z", payload: {
    type: "message", role: "user", id: "user-1", content: [{ type: "input_text", text: "Implement the agreed parser change" }],
  } };
  const assistant = { type: "response_item", timestamp: "2026-09-13T00:00:02.000Z", payload: {
    type: "message", role: "assistant", phase: "final", id: "assistant-1", content: [{ type: "output_text", text: "The parser change passed its regression check" }],
  } };
  const writeSource = async (rows: unknown[]) => writeFile(join(root, candidate.sourcePath), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  beforeEach(async () => {
    await mkdir(tmpdir(), { recursive: true }); parent = await realpath(tmpdir());
    root = await mkdtemp(join(parent, "codex-discovery-")); cwd = join(root, "project");
    await mkdir(cwd); await mkdir(join(root, "sessions"));
    candidate = { status: "candidate", sessionId: "new-task", sourcePath: "sessions/rollout-new.jsonl", cwd: canonicalCodexCwd(cwd),
      source: "vscode", threadSource: "user", createdAt: "2026-09-13T00:00:01.000Z", updatedAt: "2026-09-13T00:00:02.000Z", archived: false };
    seedCodexThreadIndex(root, {id:candidate.sessionId,cwd,startedAt:stamp}, candidate.sourcePath);
    vi.mocked(readCodexThreadIndex).mockImplementation((await vi.importActual<typeof import("../src/functions/codex-source-index.js")>("../src/functions/codex-source-index.js")).readCodexThreadIndex);
    kv = discoveryKV(); projectForCwd.mockClear();
    await writeSource([header(), { type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } }, user, assistant]);
  });
  afterEach(async () => {
    vi.unstubAllEnvs(); vi.mocked(readCodexThreadIndex).mockReset();
    const actual = await realpath(root);
    if (!actual.startsWith(parent + sep)) throw Error("Discovery test cleanup escaped its owned directory");
    await rm(actual, { recursive: true, force: true });
  });

  it("keeps an indexed archived absent source closed until the same physical source actually returns", async () => {
    await discoverCodexSession(kv as never, candidate, managed());
    const scope = { sessionId: candidate.sessionId, project: "registered-project" };
    await captureCodexSourceWindow(kv as never, scope, managed());
    const original = await readFile(join(root, candidate.sourcePath));
    const heldSource = join(root, "held-original.jsonl");
    await rename(join(root, candidate.sourcePath), heldSource);
    await expect(captureCodexSourceWindow(kv as never, scope, managed())).rejects.toThrow();
    const request = { project: scope.project, target: { kind: "session" as const, id: scope.sessionId }, action: "archive" as const };
    const preview = await changeArchiveState(kv as never, request);
    await changeArchiveState(kv as never, { ...request, dryRun: false, expectedDigest: preview.expectedDigest,
      expectedRevision: preview.expectedRevision, reason: "Reviewed unavailable historical source" });
    const before = structuredClone(kv.store);
    expect(await discoverCodexSession(kv as never, candidate, managed())).toEqual({ status: "managed" });
    expect(kv.store).toEqual(before);
    expect((await readCodexSourceStatus(kv as never, "codex-main")).issueCount).toBe(0);
    await rename(heldSource, join(root, candidate.sourcePath));
    expect(await readFile(join(root, candidate.sourcePath))).toEqual(original);
    expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "relocated" });
    expect((await kv.get<Session>(KV.sessions, scope.sessionId))!.codexNativeCapture).toMatchObject({ status: "pending" });
    expect((await readArchiveVisibility(kv as never))({ kind: "session", id: scope.sessionId })).toBe(true);
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await kv.list(KV.observations(scope.sessionId))).toHaveLength(2);
  });
  it("surfaces an actually changed returned source while preserving the archived original", async () => {
    await discoverCodexSession(kv as never, candidate, managed());
    const scope = { sessionId: candidate.sessionId, project: "registered-project" };
    await captureCodexSourceWindow(kv as never, scope, managed());
    await rm(join(root, candidate.sourcePath));
    await expect(captureCodexSourceWindow(kv as never, scope, managed())).rejects.toThrow();
    const request = { project: scope.project, target: { kind: "session" as const, id: scope.sessionId }, action: "archive" as const };
    const preview = await changeArchiveState(kv as never, request);
    await changeArchiveState(kv as never, { ...request, dryRun: false, expectedDigest: preview.expectedDigest,
      expectedRevision: preview.expectedRevision, reason: "Reviewed historical source" });
    const originals = await kv.list(KV.observations(scope.sessionId));
    await writeSource([header({ timestamp: "2026-09-14T00:00:00Z" }), user, assistant]);
    const result = await discoverCodexSession(kv as never, candidate, managed());
    expect(result).toMatchObject({ status: "reconcile_required", reason: "returned_source_requires_reconciliation" });
    expect((await readCodexSourceStatus(kv as never, "codex-main")).status).toBe("attention");
    expect(await kv.list(KV.observations(scope.sessionId))).toEqual(originals);
    expect((await readArchiveVisibility(kv as never))({ kind: "session", id: scope.sessionId })).toBe(true);
  });
  it("creates one canonical session at the source timestamp and lets native capture ingest each message once", async () => {
    expect(await discoverCodexSession(kv as never, candidate, managed())).toEqual({ status: "created", project: "registered-project" });
    const session = await kv.get<Session>(KV.sessions, candidate.sessionId);
    expect(session).toMatchObject({ project: "registered-project", agentId: "codex-main", startedAt: stamp, lastActivityAt: user.timestamp, observationCount: 0,
      semanticGraphCompletionVersion: 1, codexNativeCapture: { status: "pending", cursor: { byteOffset: 0, ordinal: 0 } } });
    expect(projectForCwd).toHaveBeenCalledWith(cwd);
    expect(await discoverCodexSession(kv as never, candidate, managed())).toEqual({ status: "managed" });
    const scope = { sessionId: candidate.sessionId, project: "registered-project" };
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 2, status: "caught_up" });
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await kv.list(KV.observations(candidate.sessionId))).toHaveLength(2);
  });
  it("accepts a captured cwd transition and its archive move without transferring project ownership", async () => {
    const nextCwd = join(root, "next-project");
    await appendFile(join(root, candidate.sourcePath), JSON.stringify({ type: "turn_context", payload: { turn_id: "turn-1", cwd: nextCwd } }) + "\n");
    await discoverCodexSession(kv as never, candidate, managed());
    const scope = { sessionId: candidate.sessionId, project: "registered-project" };
    await captureCodexSourceWindow(kv as never, scope, managed());
    const before = structuredClone(kv.store);
    projectForCwd.mockClear();
    const transitioned = { ...candidate, cwd: canonicalCodexCwd(nextCwd) };
    expect(await discoverCodexSession(kv as never, transitioned, managed())).toEqual({ status: "managed" });
    expect(kv.store).toEqual(before);
    expect(await discoverCodexSession(kv as never, { ...transitioned, cwd: canonicalCodexCwd(join(root, "unproven")) }, managed()))
      .toEqual({ status: "managed" });
    expect(await discoverCodexSession(kv as never, { ...transitioned, source: "cli" }, managed()))
      .toEqual({ status: "reconcile_required" });
    expect(await discoverCodexSession(kv as never, transitioned, { ...managed(), agentId: "another-agent" }))
      .toEqual({ status: "reconcile_required" });
    await mkdir(join(root, "archived_sessions"));
    const archived = { ...transitioned, sourcePath: "archived_sessions/rollout-new.jsonl", archived: true };
    await rename(join(root, candidate.sourcePath), join(root, archived.sourcePath));
    expect(await discoverCodexSession(kv as never, archived, managed())).toMatchObject({ status: "relocated" });
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await kv.get(KV.sessions, candidate.sessionId)).toMatchObject({ cwd, project: scope.project,
      codexNativeCapture: { source: { cwd }, cursor: { parser: { cwd: transitioned.cwd } } } });
    expect(await kv.list(KV.observations(candidate.sessionId))).toHaveLength(2);
    expect(projectForCwd).not.toHaveBeenCalled();
  });
  it("keeps an unused missing source pending and discovers it when the original appears", async () => {
    await rm(join(root, candidate.sourcePath));
    candidate.hasConversationEvidence = false;
    expect(await discoverCodexSession(kv as never, candidate, managed())).toEqual({ status: "pending", reason: "source_not_created" });
    expect(await kv.list(KV.sessions)).toEqual([]);
    await writeSource([header(), { type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } }, user, assistant]);
    expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "created" });
    expect(await captureCodexSourceWindow(kv as never, { sessionId: candidate.sessionId, project: "registered-project" }, managed()))
      .toMatchObject({ inserted: 2, status: "caught_up" });
  });
  it.each(["used", "unknown", "observation", "summary", "forget", "session"])("does not suppress a missing source with %s evidence", async kind => {
    await rm(join(root, candidate.sourcePath));
    if (kind !== "unknown") candidate.hasConversationEvidence = kind === "used";
    if (kind === "observation") await kv.set(KV.observations(candidate.sessionId), "old", { id: "old" });
    if (kind === "summary") await kv.set(KV.summaries, candidate.sessionId, { sessionId: candidate.sessionId });
    if (kind === "forget") await kv.set(KV.codexCaptureExclusions, "old", { sessionId: candidate.sessionId });
    if (kind === "session") await kv.set(KV.sessions, candidate.sessionId, { id: candidate.sessionId, cwd, project: "registered-project", agentId: "codex-main" });
    await expect(discoverCodexSession(kv as never, candidate, managed())).rejects.toThrow(/ENOENT/);
  });
  it("preserves inherited conversation eligibility when creating a fork's zero-position cursor", async () => {
    await writeSource([header({ session_id: candidate.sessionId, history_mode: "paginated", forked_from_id: "parent-task",
      forked_from_ordinal_exclusive: 10, history_base: { thread_id: "parent-task", end_ordinal_exclusive: 10, end_byte_offset: 1000 } }),
      { type: "event_msg", timestamp: stamp, payload: { type: "task_started", turn_id: "own-turn" } }, assistant]);
    expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "created" });
    expect(await captureCodexSourceWindow(kv as never, { sessionId: candidate.sessionId, project: "registered-project" }, managed()))
      .toMatchObject({ inserted: 1, status: "caught_up" });
    expect(await kv.list(KV.observations(candidate.sessionId))).toHaveLength(1);
  });
  it.each([false, true])("advances a created task past a tool-only first window (existing=%s)", async existing => {
    candidate.threadSource = "agent_created_thread";
    const prefix = { type: "response_item", payload: { type: "function_call_output", output: "x".repeat(16 * 1024 * 1024) } };
    await writeSource([header({ thread_source: "agent_created_thread" }),
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } }, prefix, assistant]);
    if (existing) await kv.set(KV.sessions, candidate.sessionId, { id: candidate.sessionId, project: "registered-project",
      agentId: "codex-main", cwd, startedAt: stamp, updatedAt: stamp, status: "active", observationCount: 0 });
    expect(await discoverCodexSession(kv as never, candidate, managed()))
      .toMatchObject({ status: existing ? "initialized" : "created" });
    const scope = { sessionId: candidate.sessionId, project: "registered-project" };
    let inserted = 0;
    for (let i = 0; i < 3; i++) {
      const result = await captureCodexSourceWindow(kv as never, scope, managed());
      inserted += result.inserted;
      if (result.status === "caught_up") break;
    }
    expect(inserted).toBe(1);
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await kv.list(KV.observations(candidate.sessionId))).toHaveLength(1);
  });
  it("preserves cursor, observations and graph provenance across archive and restore with an absent worktree", async () => {
    await discoverCodexSession(kv as never, candidate, managed());
    const scope = { sessionId: candidate.sessionId, project: "registered-project" };
    await captureCodexSourceWindow(kv as never, scope, managed());
    const captured = structuredClone(await kv.list(KV.observations(candidate.sessionId)));
    const graph = { id: "node", project: scope.project, sourceSessionIds: [scope.sessionId], sourceObservationIds: captured.map((row: any) => row.id) };
    await kv.set(KV.graphNodes, graph.id, graph);
    const cursor = (await kv.get<Session>(KV.sessions, candidate.sessionId))!.codexNativeCapture!.cursor;
    const extra = { ...user, timestamp: "2026-09-13T00:00:03.000Z", payload: { ...user.payload, id: "user-2" } };
    await appendFile(join(root, candidate.sourcePath), JSON.stringify(extra) + "\n");
    await mkdir(join(root, "archived_sessions"));
    const originalPath = candidate.sourcePath;
    const archived = { ...candidate, sourcePath: "archived_sessions/rollout-new.jsonl", archived: true };
    await rename(join(root, originalPath), join(root, archived.sourcePath));
    await rmdir(cwd);
    expect(await discoverCodexSession(kv as never, archived, managed())).toMatchObject({ status: "relocated" });
    const moved = (await kv.get<Session>(KV.sessions, candidate.sessionId))!;
    expect(moved.codexNativeCapture!.cursor).toEqual(cursor);
    expect(moved.project).toBe(scope.project);
    expect(await kv.list(KV.observations(scope.sessionId))).toEqual(captured);
    expect(await kv.get(KV.graphNodes, graph.id)).toEqual(graph);
    expect(await kv.list(KV.archiveStates)).toEqual([]);
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 1, status: "caught_up" });
    await rename(join(root, archived.sourcePath), join(root, originalPath));
    await mkdir(cwd);
    expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "relocated" });
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await kv.list(KV.observations(scope.sessionId))).toHaveLength(3);
    expect(await kv.get(KV.graphNodes, graph.id)).toEqual(graph);
  });
  it.each([false, true])("does not transfer a cursor to a copied source when host cwd changed: %s", async changedCwd => {
    await discoverCodexSession(kv as never, candidate, managed());
    await captureCodexSourceWindow(kv as never, { sessionId: candidate.sessionId, project: "registered-project" }, managed());
    await mkdir(join(root, "archived_sessions"));
    const archived = { ...candidate, sourcePath: "archived_sessions/rollout-new.jsonl", archived: true,
      ...(changedCwd ? { cwd: canonicalCodexCwd(join(root, "host-resume-directory")) } : {}) };
    const before = structuredClone(kv.store);
    await copyFile(join(root, candidate.sourcePath), join(root, archived.sourcePath));
    await expect(discoverCodexSession(kv as never, archived, managed())).rejects.toThrow("cursor is invalid");
    expect(kv.store).toEqual(before);
  });
  it("relocates the proven original when the index cwd changed beyond the saved parser cursor", async () => {
    await discoverCodexSession(kv as never, candidate, managed());
    const scope = { sessionId: candidate.sessionId, project: "registered-project" };
    await captureCodexSourceWindow(kv as never, scope, managed());
    const before = (await kv.get<Session>(KV.sessions, candidate.sessionId))!;
    expect(before.codexNativeCapture!.cursor.parser.cwd).toBeUndefined();
    const extra = { ...user, payload: { ...user.payload, id: "user-after-resume" } };
    await appendFile(join(root, candidate.sourcePath), JSON.stringify(extra) + "\n");
    await mkdir(join(root, "archived_sessions"));
    const moved = { ...candidate, sourcePath: "archived_sessions/rollout-new.jsonl",
      cwd: canonicalCodexCwd(join(root, "host-resume-directory")) };
    await rename(join(root, candidate.sourcePath), join(root, moved.sourcePath));
    expect(await discoverCodexSession(kv as never, moved, managed())).toMatchObject({ status: "relocated" });
    expect(await kv.get(KV.sessions, candidate.sessionId)).toMatchObject({ project: before.project, cwd: before.cwd,
      codexNativeCapture: { cursor: before.codexNativeCapture!.cursor } });
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 1, status: "caught_up" });
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 0 });
    const captured = (await kv.get<Session>(KV.sessions, candidate.sessionId))!;
    await kv.set(KV.sessions, candidate.sessionId, { ...captured, cwd: join(root, "wrong-owner-directory") });
    const conflicting = structuredClone(kv.store);
    expect(await discoverCodexSession(kv as never, moved, managed())).toEqual({ status: "reconcile_required" });
    expect(kv.store).toEqual(conflicting);
  });
  it.each([false, true])("compares relocated source values after engine key reordering (changed=%s)", async changed => {
    await discoverCodexSession(kv as never, candidate, managed());
    await captureCodexSourceWindow(kv as never, { sessionId: candidate.sessionId, project: "registered-project" }, managed());
    const session = (await kv.get<Session>(KV.sessions, candidate.sessionId))!;
    const source = session.codexNativeCapture!.source;
    session.codexNativeCapture!.source = Object.fromEntries(Object.entries(source).sort(([a], [b]) => a.localeCompare(b))) as typeof source;
    expect(JSON.stringify(session.codexNativeCapture!.source)).not.toBe(JSON.stringify(source));
    if (changed) session.codexNativeCapture!.source.createdAt = "2026-09-12T00:00:00Z";
    await kv.set(KV.sessions, candidate.sessionId, session);
    const before = structuredClone(kv.store);
    await mkdir(join(root, "archived_sessions"));
    const archived = { ...candidate, sourcePath: "archived_sessions/rollout-new.jsonl", archived: true };
    await rename(join(root, candidate.sourcePath), join(root, archived.sourcePath));
    const result = await discoverCodexSession(kv as never, archived, managed());
    if (changed) {
      expect(result).toMatchObject({ status: "reconcile_required", reason: "relocated_source_identity_changed" });
      expect(kv.store).toEqual(before);
    } else {
      expect(result).toMatchObject({ status: "relocated" });
      const moved = (await kv.get<Session>(KV.sessions, candidate.sessionId))!;
      expect(moved.codexNativeCapture!.cursor).toEqual(session.codexNativeCapture!.cursor);
      expect(moved.codexNativeCapture!.source.relativePath).toBe(archived.sourcePath);
      expect(await captureCodexSourceWindow(kv as never, { sessionId: candidate.sessionId, project: "registered-project" }, managed()))
        .toMatchObject({ inserted: 0, status: "caught_up" });
    }
  });
  it("initializes a proven hook session after its worktree was cleaned up", async () => {
    await kv.set(KV.sessions, candidate.sessionId, { id: candidate.sessionId, project: "registered-project", cwd,
      agentId: "codex-main", status: "completed", startedAt: stamp, observationCount: 0 });
    await rmdir(cwd);
    expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "initialized", project: "registered-project" });
    expect(projectForCwd).not.toHaveBeenCalled();
    expect(await captureCodexSourceWindow(kv as never, { sessionId: candidate.sessionId, project: "registered-project" }, managed()))
      .toMatchObject({ inserted: 2, status: "caught_up" });
  });
  it("serializes concurrent relocation and retries a lost write acknowledgement without advancing capture", async () => {
    await discoverCodexSession(kv as never, candidate, managed());
    const before = (await kv.get<Session>(KV.sessions, candidate.sessionId))!;
    await mkdir(join(root, "archived_sessions"));
    const archived = { ...candidate, sourcePath: "archived_sessions/rollout-new.jsonl", archived: true };
    await rename(join(root, candidate.sourcePath), join(root, archived.sourcePath));
    const originalSet = kv.set;
    let fail = true;
    kv.set = async (scope, id, value) => {
      const result = await originalSet(scope, id, value);
      if (fail && scope === KV.sessions) { fail = false; throw Error("relocation acknowledgement lost"); }
      return result;
    };
    const results = await Promise.allSettled([
      discoverCodexSession(kv as never, archived, managed()), discoverCodexSession(kv as never, archived, managed()),
    ]);
    expect(results.filter(row => row.status === "rejected")).toHaveLength(1);
    expect(results.find(row => row.status === "fulfilled")).toMatchObject({ value: { status: "managed" } });
    expect((await kv.get<Session>(KV.sessions, candidate.sessionId))!.codexNativeCapture!.cursor).toEqual(before.codexNativeCapture!.cursor);
    expect(await captureCodexSourceWindow(kv as never, { sessionId: candidate.sessionId, project: "registered-project" }, managed()))
      .toMatchObject({ inserted: 2, status: "caught_up" });
    expect(await discoverCodexSession(kv as never, archived, managed())).toMatchObject({ status: "managed" });
  });
  it("keeps an absent unowned worktree unresolved and rejects conflicting existing project evidence", async () => {
    await rmdir(cwd);
    expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "unknown", reason: "project_directory_unavailable" });
    expect(await kv.list(KV.sessions)).toEqual([]);
    await kv.set(KV.sessions, candidate.sessionId, { id: candidate.sessionId, project: "different-project", cwd: join(root, "different-worktree"),
      agentId: "codex-main", status: "completed", startedAt: stamp, observationCount: 0 });
    expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "reconcile_required" });
    expect(await kv.get(KV.sessions, candidate.sessionId)).not.toHaveProperty("codexNativeCapture");
  });
  it("serializes concurrent discovery without resetting an established cursor", async () => {
    const results = await Promise.all([discoverCodexSession(kv as never, candidate, managed()), discoverCodexSession(kv as never, candidate, managed())]);
    expect(results.map(row => row.status).sort()).toEqual(["created", "managed"]);
    await captureCodexSourceWindow(kv as never, { sessionId: candidate.sessionId, project: "registered-project" }, managed());
    const before = await kv.get(KV.sessions, candidate.sessionId);
    await discoverCodexSession(kv as never, candidate, managed());
    expect(await kv.get(KV.sessions, candidate.sessionId)).toEqual(before);
  });
  it("does not migrate a legacy owner or revive an excluded session", async () => {
    const legacy = { id: candidate.sessionId, project: "old-project", cwd, status: "completed", observationCount: 12 };
    await kv.set(KV.sessions, candidate.sessionId, legacy);
    expect(await discoverCodexSession(kv as never, candidate, managed())).toEqual({ status: "reconcile_required" });
    expect(await kv.get(KV.sessions, candidate.sessionId)).toEqual(legacy);
    await kv.set(KV.sessions, candidate.sessionId, { ...legacy, captureExcluded: true });
    expect(await discoverCodexSession(kv as never, candidate, managed())).toEqual({ status: "excluded" });
    expect(projectForCwd).not.toHaveBeenCalled();
  });
  it("initializes and relocates an existing session with a proven later cwd while preserving its project", async () => {
    const originalCwd = join(root, "earlier-project");
    await writeSource([header({ cwd: originalCwd }), { type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
      { type: "turn_context", payload: { turn_id: "turn-1", cwd } }, user, assistant]);
    await kv.set(KV.sessions, candidate.sessionId, { id: candidate.sessionId, project: "registered-project", cwd,
      agentId: "codex-main", status: "active", startedAt: stamp, observationCount: 0 });
    expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "initialized" });
    const scope = { sessionId: candidate.sessionId, project: "registered-project" };
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 2, status: "caught_up" });
    const rows = await kv.list(KV.observations(candidate.sessionId));
    await mkdir(join(root, "archived_sessions"));
    const sourcePath = "archived_sessions/rollout-new.jsonl";
    await rename(join(root, candidate.sourcePath), join(root, sourcePath));
    expect(await discoverCodexSession(kv as never, { ...candidate, sourcePath, archived: true }, managed())).toMatchObject({ status: "relocated" });
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await kv.list(KV.observations(candidate.sessionId))).toEqual(rows);
    expect(await kv.get(KV.sessions, candidate.sessionId)).toMatchObject({ project: scope.project, cwd,
      codexNativeCapture: { source: { cwd: originalCwd, relativePath: sourcePath }, captureCwd: candidate.cwd } });
  });
  it("keeps a same-zstd relocation without archived index authorization closed", async () => {
    const original = await readFile(join(root, candidate.sourcePath));
    await rm(join(root, candidate.sourcePath));
    const packed = zstdCompressSync(original);
    await writeFile(join(root, candidate.sourcePath + ".zst"), packed);
    const scope = { sessionId: candidate.sessionId, project: "registered-project" };
    await discoverCodexSession(kv as never, candidate, managed());
    await captureCodexSourceWindow(kv as never, scope, managed());
    const cursor = structuredClone((await kv.get<Session>(KV.sessions, candidate.sessionId))!.codexNativeCapture!.cursor);
    expect(cursor!.fileIdentity.startsWith("zstd:")).toBe(true);
    await mkdir(join(root, "archived_sessions"));
    const moved = { ...candidate, sourcePath: "archived_sessions/rollout-same-zstd.jsonl", archived: false };
    await rename(join(root, candidate.sourcePath + ".zst"), join(root, moved.sourcePath + ".zst"));
    expect(await readFile(join(root, moved.sourcePath + ".zst"))).toEqual(packed);
    await expect(captureCodexSourceWindow(kv as never, scope, managed())).rejects.toMatchObject({ code: "ENOENT" });
    const before = structuredClone(kv.store);
    const observations = structuredClone(await kv.list(KV.observations(candidate.sessionId), { includeDeleted: true }));
    let rejected: unknown;
    try { await discoverCodexSession(kv as never, moved, managed()); } catch (error) { rejected = error; }
    expect(rejected).toBeInstanceOf(CodexCursorValidationError);
    expect((rejected as CodexCursorValidationError).diagnostic.reason).toBe("file_identity");
    expect(kv.store).toEqual(before);
    expect((await kv.get<Session>(KV.sessions, candidate.sessionId))!.codexNativeCapture!.cursor).toEqual(cursor);
    expect(await kv.list(KV.observations(candidate.sessionId), { includeDeleted: true })).toEqual(observations);
    expect(codexDiscoveryFailureReason(rejected)).toBe("native_source_cursor_invalid_file_identity");
  });
  async function movedCompressedSource() {
    const original = await readFile(join(root, candidate.sourcePath));
    await writeFile(join(root, candidate.sourcePath + ".zst"), zstdCompressSync(original));
    await rm(join(root, candidate.sourcePath));
    const scope = { sessionId: candidate.sessionId, project: "registered-project" };
    await discoverCodexSession(kv as never, candidate, managed());
    await captureCodexSourceWindow(kv as never, scope, managed());
    const captured = (await kv.get<Session>(KV.sessions, scope.sessionId))!;
    await kv.set(KV.sessions, scope.sessionId, { ...captured, status: "completed", endedAt: stamp,
      lastActivityAt: stamp, summary: "synthetic preserved summary", semanticGraphStatus: "complete" });
    await kv.set(KV.graphNodes, "synthetic-preserved-node", { id: "synthetic-preserved-node", project: scope.project });
    await mkdir(join(root, "archived_sessions"));
    const moved = { ...candidate, sourcePath: "archived_sessions/rollout-same-zstd.jsonl", archived: true };
    await rename(join(root, candidate.sourcePath + ".zst"), join(root, moved.sourcePath + ".zst"));
    const page = () => ({ version: 5 as const, checkedAt: stamp, nextAfterId: null, entries: [moved] });
    vi.mocked(readCodexThreadIndex).mockImplementation(async () => page());
    return { scope, moved, page, original };
  }
  async function archiveTransition(returning: boolean, movedCwd = false) {
    if (movedCwd) {
      await writeSource([header({ cwd: join(root, "original-header-project") }),
        { type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
        { type: "turn_context", payload: { turn_id: "turn-1", cwd } }, user, assistant]);
      await kv.set(KV.sessions, candidate.sessionId, { id: candidate.sessionId, project: "registered-project", cwd,
        agentId: "codex-main", status: "active", startedAt: stamp, observationCount: 0 });
    }
    await mkdir(join(root, "archived_sessions"));
    if (returning) {
      const archived = { ...candidate, sourcePath: "archived_sessions/rollout-return-zstd.jsonl", archived: true };
      await rename(join(root, candidate.sourcePath), join(root, archived.sourcePath)); candidate = archived;
    }
    const original = await readFile(join(root, candidate.sourcePath));
    await writeFile(join(root, candidate.sourcePath + ".zst"), zstdCompressSync(original));
    await rm(join(root, candidate.sourcePath));
    const scope = { sessionId: candidate.sessionId, project: "registered-project" };
    await discoverCodexSession(kv as never, candidate, managed());
    await captureCodexSourceWindow(kv as never, scope, managed());
    const before = structuredClone((await kv.get<Session>(KV.sessions, scope.sessionId))!);
    if (movedCwd) expect(before.codexNativeCapture).toMatchObject({ captureCwd: candidate.cwd });
    const moved = { ...candidate, sourcePath: returning ? "sessions/rollout-return-zstd.jsonl" :
      "archived_sessions/rollout-new.jsonl", archived: !returning };
    await rename(join(root, candidate.sourcePath + ".zst"), join(root, moved.sourcePath + ".zst"));
    const page = () => ({ version: 5 as const, checkedAt: stamp, nextAfterId: null, entries: [moved] });
    vi.mocked(readCodexThreadIndex).mockImplementation(async () => page());
    return { scope, moved, page, before, original };
  }
  it.each([false, true])("strict archive transition preserves a proven capture cwd (returning=%s)", async returning => {
    const { scope, moved, before } = await archiveTransition(returning, !returning);
    const originalStore = structuredClone(kv.store);
    expect(await discoverCodexSession(kv as never, moved, managed())).toEqual({ status: "relocated", project: scope.project });
    const after = structuredClone((await kv.get<Session>(KV.sessions, scope.sessionId))!);
    expect(after.codexNativeCapture!.source).toEqual({ ...before.codexNativeCapture!.source, relativePath: moved.sourcePath });
    expect(after.codexNativeCapture!.cursor).toEqual({ ...before.codexNativeCapture!.cursor,
      fileIdentity: after.codexNativeCapture!.cursor!.fileIdentity });
    expect(after.codexNativeCapture!.cursor!.fileIdentity).not.toBe(before.codexNativeCapture!.cursor!.fileIdentity);
    expect(after.codexNativeCapture!.captureCwd).toBe(before.codexNativeCapture!.captureCwd);
    after.updatedAt = before.updatedAt; after.codexNativeCapture = before.codexNativeCapture;
    expect(after).toEqual(before);
    for (const [group, rows] of originalStore) if (group !== KV.sessions && !group.startsWith("mem:audit")) expect(kv.store.get(group)).toEqual(rows);
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await kv.list(KV.observations(scope.sessionId))).toEqual([...originalStore.get(KV.observations(scope.sessionId))!.values()]);
  });
  it.each(["absent", "mismatch", "parser", "header", "index"] as const)(
    "rejects an unproven capture cwd during archive transition: %s", async fault => {
      const { scope, moved, original } = await archiveTransition(false, true);
      const state = (await kv.get<Session>(KV.sessions, scope.sessionId))!.codexNativeCapture!;
      if (fault === "absent") delete state.captureCwd;
      if (fault === "mismatch") state.captureCwd = join(root, "different-project");
      if (fault === "parser") state.cursor!.parser.cwd = canonicalCodexCwd(state.source.cwd);
      if (fault === "header") await writeFile(join(root, moved.sourcePath + ".zst"), zstdCompressSync(
        original.toString().replace("original-header-project", "replaced-header-project")));
      if (fault === "index") vi.mocked(readCodexThreadIndex).mockResolvedValue({ version: 5, checkedAt: stamp,
        nextAfterId: null, entries: [{ ...moved, cwd: canonicalCodexCwd(state.source.cwd) }] });
      const before = structuredClone(kv.store), writes = vi.spyOn(kv, "set");
      if (fault === "absent" || fault === "mismatch") {
        expect(await discoverCodexSession(kv as never, moved, managed())).toEqual({ status: "reconcile_required" });
      } else await expect(discoverCodexSession(kv as never, moved, managed())).rejects.toMatchObject({ code: "metadata_only_rejected" });
      expect(kv.store).toEqual(before); expect(writes).not.toHaveBeenCalled();
    });
  it.each(["basename", "archived", "duplicate", "content", "cursor", "owner", "scope"] as const)(
    "keeps an unproven compressed archive return closed: %s", async fault => {
      const { scope, moved, page, original } = await archiveTransition(true);
      if (fault === "basename") {
        await rename(join(root, moved.sourcePath + ".zst"), join(root, "sessions/rollout-different.jsonl.zst"));
        moved.sourcePath = "sessions/rollout-different.jsonl";
      }
      if (fault === "archived") moved.archived = true;
      if (fault === "duplicate") vi.mocked(readCodexThreadIndex).mockImplementation(async () => ({ ...page(), entries: [moved, moved] }));
      if (fault === "content") await writeFile(join(root, moved.sourcePath + ".zst"), zstdCompressSync(
        original.toString().replace("Implement the agreed parser change", "Replace the agreed parser change")));
      if (fault === "cursor") (await kv.get<Session>(KV.sessions, scope.sessionId))!.codexNativeCapture!.cursor!.anchor = "0".repeat(64);
      if (fault === "owner") (await kv.get<Session>(KV.sessions, scope.sessionId))!.agentId = "different-owner";
      if (fault === "scope") moved.cwd = canonicalCodexCwd(join(root, "different-project"));
      const before = structuredClone(kv.store), writes = vi.spyOn(kv, "set");
      if (fault === "owner") expect(await discoverCodexSession(kv as never, moved, managed())).toEqual({ status: "reconcile_required" });
      else await expect(discoverCodexSession(kv as never, moved, managed())).rejects.toBeInstanceOf(Error);
      expect(kv.store).toEqual(before); expect(writes).not.toHaveBeenCalled();
    });
  it.each([0, 1, 2, 3, 4])("rejects archive return flag drift after %i index reads before writing", async changedAfterReads => {
    const { moved, page } = await archiveTransition(true);
    let reads = 0;
    vi.mocked(readCodexThreadIndex).mockImplementation(async () => ({ ...page(),
      entries: [{ ...moved, archived: ++reads > changedAfterReads }] }));
    const before = structuredClone(kv.store), writes = vi.spyOn(kv, "set");
    await expect(discoverCodexSession(kv as never, moved, managed())).rejects.toMatchObject({ code: "metadata_only_rejected" });
    expect(kv.store).toEqual(before); expect(writes).not.toHaveBeenCalled();
  });

  it("rebinds a complete unchanged compressed archive while preserving observations, activity and graph state", async () => {
    const { scope, moved } = await movedCompressedSource();
    const before = structuredClone(kv.store), original = structuredClone((await kv.get<Session>(KV.sessions, scope.sessionId))!);
    expect(await discoverCodexSession(kv as never, moved, managed())).toEqual({ status: "relocated", project: scope.project });
    const after = structuredClone((await kv.get<Session>(KV.sessions, scope.sessionId))!);
    expect(after.codexNativeCapture!.source).toEqual({ ...original.codexNativeCapture!.source, relativePath: moved.sourcePath });
    expect(after.codexNativeCapture!.cursor).toEqual({ ...original.codexNativeCapture!.cursor,
      fileIdentity: after.codexNativeCapture!.cursor!.fileIdentity });
    expect(after.codexNativeCapture!.cursor!.fileIdentity).not.toBe(original.codexNativeCapture!.cursor!.fileIdentity);
    after.updatedAt = original.updatedAt; after.codexNativeCapture = original.codexNativeCapture;
    expect(after).toEqual(original);
    for (const [group, rows] of before) if (group !== KV.sessions && !group.startsWith("mem:audit")) expect(kv.store.get(group)).toEqual(rows);
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await kv.list(KV.observations(scope.sessionId))).toEqual([...before.get(KV.observations(scope.sessionId))!.values()]);
  });
  it.each(["content", "session", "owner", "cursor", "index-race"] as const)(
    "preserves canonical state when compressed relocation has %s disagreement", async fault => {
      const { scope, moved, page, original } = await movedCompressedSource();
      if (fault === "content") await writeFile(join(root, moved.sourcePath + ".zst"), zstdCompressSync(
        original.toString().replace("Implement the agreed parser change", "Replace the agreed parser change")));
      if (fault === "session") await writeFile(join(root, moved.sourcePath + ".zst"), zstdCompressSync(
        original.toString().replace('"id":"new-task"', '"id":"another-task"')));
      if (fault === "owner") (await kv.get<Session>(KV.sessions, scope.sessionId))!.agentId = "another-owner";
      if (fault === "cursor") (await kv.get<Session>(KV.sessions, scope.sessionId))!.codexNativeCapture!.cursor!.anchor = "0".repeat(64);
      if (fault === "index-race") {
        let reads = 0;
        vi.mocked(readCodexThreadIndex).mockImplementation(async () => ({ ...page(),
          entries: [{ ...moved, updatedAt: ++reads > 2 ? "2026-09-14T00:00:00.000Z" : moved.updatedAt }] }));
      }
      const before = structuredClone(kv.store);
      if (fault === "owner") expect(await discoverCodexSession(kv as never, moved, managed())).toEqual({ status: "reconcile_required" });
      else await expect(discoverCodexSession(kv as never, moved, managed())).rejects.toBeInstanceOf(CodexMetadataOnlyError);
      expect(kv.store).toEqual(before);
    });
  it.each([0, 1, 2, 3, 4])("rejects archive status lost after %i index reads without canonical or audit writes", async changedAfterReads => {
    const { moved, page } = await movedCompressedSource();
    let reads = 0;
    vi.mocked(readCodexThreadIndex).mockImplementation(async () => ({ ...page(),
      entries: [{ ...moved, archived: ++reads <= changedAfterReads }] }));
    const before = structuredClone(kv.store), writes = vi.spyOn(kv, "set");
    await expect(discoverCodexSession(kv as never, moved, managed())).rejects.toMatchObject({ code: "metadata_only_rejected" });
    expect(kv.store).toEqual(before);
    expect(writes).not.toHaveBeenCalled();
  });
  it("holds repeated automatic relocation after an uncertain session write", async () => {
    const { moved } = await movedCompressedSource();
    let attempts = 0;
    vi.spyOn(kv, "set").mockImplementation(async () => {
      attempts++; kv.markWriteRecoveryRequired(); throw Error("synthetic uncertain backend write");
    });
    let failure: unknown;
    try { await discoverCodexSession(kv as never, moved, managed()); } catch (error) { failure = error; }
    expect(failure).toMatchObject({ code: "metadata_only_unknown" });
    expect(codexDiscoveryFailureReason(failure)).toBe("native_source_metadata_outcome_unknown");
    await expect(discoverCodexSession(kv as never, moved, managed())).rejects.toMatchObject({ code: "metadata_only_rejected" });
    expect(attempts).toBe(1);
  });
  it.each([false, true])("recovers a relocated source with simultaneous compression transition (compressed=%s)", async compressed => {
    const original = await readFile(join(root, candidate.sourcePath));
    await mkdir(join(root, "archived_sessions"));
    if (compressed) {
      await rm(join(root, candidate.sourcePath));
      candidate = { ...candidate, sourcePath: "archived_sessions/rollout-new.jsonl", archived: true };
      await writeFile(join(root, candidate.sourcePath + ".zst"), zstdCompressSync(original));
    }
    const scope = { sessionId: candidate.sessionId, project: "registered-project" };
    await discoverCodexSession(kv as never, candidate, managed());
    await captureCodexSourceWindow(kv as never, scope, managed());
    const rows = await kv.list(KV.observations(candidate.sessionId));
    expect(rows).toHaveLength(2);
    await rm(join(root, candidate.sourcePath + (compressed ? ".zst" : "")));
    const moved = { ...candidate, sourcePath: compressed ? "sessions/rollout-returned.jsonl" : "archived_sessions/rollout-moved.jsonl", archived: !compressed };
    const newUser = { ...user, timestamp: "2026-09-13T00:00:03.000Z", payload: { ...user.payload, id: "user-2", content: [{ type: "input_text", text: "Verify the restored conversation after reopening it" }] } };
    const continued = Buffer.concat([original, Buffer.from(JSON.stringify(newUser) + "\n")]);
    await writeFile(join(root, moved.sourcePath + (compressed ? "" : ".zst")), compressed ? continued : zstdCompressSync(continued));
    await expect(captureCodexSourceWindow(kv as never, scope, managed())).rejects.toMatchObject({ code: "ENOENT" });
    expect(await discoverCodexSession(kv as never, moved, managed())).toMatchObject({ status: "initialized" });
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 1, status: "caught_up" });
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 0, status: "caught_up" });
    for (const row of rows) expect(await kv.get(KV.observations(candidate.sessionId), row.id)).toEqual(row);
  });
  async function archivedContinuationFixture(privacy = false, currentOnly = false, pairs = 1, currentPairs = 0, priorCompressed = false) {
    const basePath = "sessions/rollout-new-task-base.jsonl";
    if (pairs > 1) await writeSource([header(), ...Array.from({ length: pairs }, (_, i) => [
      { type: "event_msg", payload: { type: "task_started", turn_id: "large-turn-" + i } },
      { ...user, payload: { ...user.payload, id: "large-user-" + i,
        content: [{ type: "input_text", text: "Implement the agreed parser change " + i }] } },
      { ...assistant, payload: { ...assistant.payload, id: "large-final-" + i } },
    ]).flat()]);
    if (privacy) await writeSource([header(), { type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
      user, { ...assistant, payload: { ...assistant.payload, content: [{ type: "output_text", text: "identifier_sk-" + "a".repeat(32) }] } }]);
    const base = await readFile(join(root, candidate.sourcePath));
    await rename(join(root, candidate.sourcePath), join(root, basePath));
    if (priorCompressed) {
      await writeFile(join(root, basePath + ".zst"), zstdCompressSync(base));
      await rename(join(root, basePath), join(root, "held-prior-before-compression.jsonl"));
    }
    await utimes(join(root, basePath + (priorCompressed ? ".zst" : "")), new Date(stamp), new Date(stamp));
    await writeSource([{ ...header(), payload: { ...header().payload, session_id: candidate.sessionId,
      timestamp: "2026-09-13T02:00:00Z", history_mode: "paginated",
        history_base: { thread_id: candidate.sessionId, end_ordinal_exclusive: base.toString().split("\n").length - 1, end_byte_offset: base.length } } },
      ...Array.from({ length: currentPairs }, (_, i) => [
        { type: "event_msg", payload: { type: "task_started", turn_id: "current-turn-" + i } },
        { ...user, payload: { ...user.payload, id: "current-user-" + i,
          content: [{ type: "input_text", text: "Current agreed parser change " + i }] } },
        { ...assistant, payload: { ...assistant.payload, id: "current-final-" + i } },
      ]).flat()]);
    const scope = { sessionId: candidate.sessionId, project: "registered-project" };
    await discoverCodexSession(kv as never, candidate, managed());
    for (let i = 0; i < 8; i++) {
      const result = await captureCodexSourceWindow(kv as never, scope, managed());
      if (result.status === "caught_up") break;
      if (i === 7) throw Error("Synthetic large fixture did not finish capture");
    }
    if (privacy) {
      const rows = await kv.list<any>(KV.observations(candidate.sessionId));
      const row = rows.find(row => row.codexSource.nativeMessageId === "assistant-1");
      const narrative = "identifier_[REDACTED_SECRET]";
      await kv.set(KV.observations(candidate.sessionId), row.id, { ...row, narrative,
        codexSource: { ...row.codexSource, textDigest: createHash("sha256").update(narrative).digest("hex") } });
    }
    const preserved = (await kv.get<Session>(KV.sessions, candidate.sessionId))!;
    Object.assign(preserved, { status: "completed", startedAt: "2024-01-01T00:00:00Z", updatedAt: "2024-02-02T00:00:00Z",
      lastActivityAt: "2024-03-03T00:00:00Z", endedAt: "2024-04-04T00:00:00Z", semanticGraphStatus: "complete",
      semanticGraphLastAttemptAt: "2024-05-05T00:00:00Z", semanticGraphAnalyzer: "existing-analyzer",
      semanticGraphThroughObservationId: "existing-graph-cursor", semanticGraphLastError: "existing-stable-diagnostic",
      semanticGraphDeferredReason: "existing-deferred-reason", semanticGraphBootstrapSkipped: 7,
      semanticGraphBackfillThroughObservationId: "existing-backfill-cursor", deleted: false, deletedAt: "2024-06-06T00:00:00Z" });
    preserved.codexNativeCapture!.indexPending = true;
    const initial = structuredClone(preserved);
    const rows = structuredClone(await kv.list(KV.observations(candidate.sessionId)));
    await mkdir(join(root, "archived_sessions"));
    if (!currentOnly) await rename(join(root, basePath + (priorCompressed ? ".zst" : "")),
      join(root, "archived_sessions", "rollout-new-task-base.jsonl" + (priorCompressed ? ".zst" : "")));
    await rename(join(root, candidate.sourcePath), join(root, "archived_sessions", "rollout-new.jsonl"));
    const oldCandidate = candidate;
    candidate = { ...candidate, sourcePath: "archived_sessions/rollout-new.jsonl", archived: true };
    vi.mocked(readCodexThreadIndex).mockResolvedValue({ entries: [candidate] } as never);
    const tail = JSON.stringify({ type: "event_msg", payload: { type: "token_count", padding: "" } });
    await appendFile(join(root, candidate.sourcePath), tail.slice(0, -3) + "x".repeat(4399 - Buffer.byteLength(tail) - 1) + tail.slice(-3) + "\n");
    return { scope, initial: initial!, rows, oldCandidate, basePath, baseBytes: base };
  }
  async function transport46Fixture(priorWasZstd = false) {
    const fixture = await archivedContinuationFixture(false, false, 4, 0, priorWasZstd);
    const base = join(root, "archived_sessions", "rollout-new-task-base.jsonl");
    if (!priorWasZstd) {
      await writeFile(base + ".zst", zstdCompressSync(await readFile(base)), {flag:"wx"});
      await rename(base, join(root,"held-plain-prior.jsonl"));
    }
    const session = (await kv.get<Session>(KV.sessions,candidate.sessionId))!;
    session.codexNativeCapture!.status="unknown";session.codexNativeCapture!.issue="native_source_missing";
    const {DatabaseSync}=await import("node:sqlite");
    const db=new DatabaseSync(join(root,"state_5.sqlite"));
    try {
      db.exec("ALTER TABLE threads ADD COLUMN has_user_event INTEGER; ALTER TABLE threads ADD COLUMN tokens_used INTEGER; ALTER TABLE threads ADD COLUMN first_user_message TEXT");
      const updated = db.prepare("UPDATE threads SET rollout_path=?, cwd=?, source=?, thread_source=?, created_at_ms=?, updated_at_ms=?, archived=?, has_user_event=?, tokens_used=?, first_user_message=? WHERE id=?")
        .run(join(root,candidate.sourcePath),cwd,"vscode","user",Date.parse(candidate.createdAt),Date.parse(candidate.updatedAt),1,1,1,"SYNTHETIC PRIVATE INPUT",candidate.sessionId);
      expect(updated.changes).toBe(1);
    }finally{db.close();}
    const actualIndex=await vi.importActual<typeof import("../src/functions/codex-source-index.js")>("../src/functions/codex-source-index.js");
    vi.mocked(readCodexThreadIndex).mockImplementation(actualIndex.readCodexThreadIndex);
    candidate=(await actualIndex.readCodexThreadIndex(root,{sessionId:candidate.sessionId,limit:1})).entries[0] as CodexThreadCandidate;
    return {...fixture,base,index:actualIndex.readCodexThreadIndex};
  }
  it.each([false,true])("transport46: reads real indexed opened mixed transport and preserves reconciliation (original-zstd=%s)",async originalZstd=>{
    const {scope,rows}=await transport46Fixture(originalZstd),before=structuredClone(kv.store),set=vi.spyOn(kv,"set");
    const result=await discoverCodexSession(kv as never,candidate,managed());
    expect(result).toEqual({status:"reconcile_required",reason:"archived_continuation_transport_requires_reconciliation"});
    expect(isCodexDiscoveryReason(result.reason)).toBe(true);
    const inspected=await inspectCodexSource(kv as never,{...scope,sourcePath:candidate.sourcePath,includeTransports:true},managed());
    expect(inspected).toMatchObject({status:"ready",sourceTransports:{current:"plain",prior:"zstd"},transportEvidence:"opened_current_and_prior"});
    expect(Object.keys((inspected as any).sourceTransports).sort()).toEqual(["current","prior"]);
    expect(JSON.stringify((inspected as any).sourceTransports)).not.toContain(root);
    expect(set).not.toHaveBeenCalled();expect(kv.store).toEqual(before);expect(await kv.list(KV.observations(candidate.sessionId))).toEqual(rows);
    const {inspectCodexSource:inspect}=await import("../src/functions/codex-source-inspect.js");
    await expect(inspect(kv as never,scope,managed())).rejects.toThrow("Indexed source inspection unavailable");
  });
  it("binds full EOF proof to both physical byte streams and the stored parser state", async () => {
    const { scope, base } = await transport46Fixture();
    const input = { ...scope, sourcePath: candidate.sourcePath, includeTransports: true, verifyEof: true };
    const current = join(root, candidate.sourcePath);
    const expectedBytes = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");
    const { cursor, caughtUp } = await readCodexWindow({ sourceRoot: root, sourcePath: candidate.sourcePath, sessionId: scope.sessionId, includeExcludedMessages: true });
    expect(caughtUp).toBe(true);
    const expected = { currentSha256: await expectedBytes(current), priorSha256: await expectedBytes(base + ".zst"), cursorSha256: metadataAuditDigest(cursor) };
    const inspect = () => inspectCodexSource(kv as never, input, managed());
    expect(await inspect()).toMatchObject({ eofProof: { ...expected, matchesStoredCursor: false } });
    const owner = (await kv.get<Session>(KV.sessions, scope.sessionId))!;
    owner.codexNativeCapture!.cursor = structuredClone(cursor);
    expect(await inspect()).toMatchObject({ eofProof: { ...expected, matchesStoredCursor: true } });
    owner.codexNativeCapture!.cursor!.ordinal--;
    expect(await inspect()).toMatchObject({ eofProof: { ...expected, matchesStoredCursor: false } });
    owner.codexNativeCapture!.cursor = structuredClone(cursor);
    owner.codexNativeCapture!.cursor.parser.finalDigests.push(createHash("sha256").update("synthetic parser state").digest("hex"));
    expect(await inspect()).toMatchObject({ eofProof: { ...expected, matchesStoredCursor: false } });
    expect(await inspectCodexSource(kv as never, { ...input, verifyEof: false }, managed())).not.toHaveProperty("eofProof");
    await appendFile(current, '{"type":');
    expect(await inspect()).not.toHaveProperty("eofProof");
  });
  it("rejects EOF evidence if the current file grows after parsing", async () => {
    const { scope } = await transport46Fixture();
    const originalList = kv.list;
    let appended = false;
    kv.list = async <T>(key: string, ...args: any[]) => {
      if (!appended && key === KV.observations(scope.sessionId)) {
        appended = true;
        await appendFile(join(root, candidate.sourcePath), "\n");
      }
      return (originalList as any)(key, ...args) as Promise<T[]>;
    };
    await expect(inspectCodexSource(kv as never, {
      ...scope, sourcePath: candidate.sourcePath, includeTransports: true, verifyEof: true,
    }, managed())).rejects.toThrow("Continuation transport inspection unavailable");
    expect(appended).toBe(true);
  });
  it.each(["owner","project","index-id","index-source","index-path","index-cwd","index-read","index-race","prior-read","source-metadata","current-replaced-during-read"])(
    "transport46: no diagnostic success when binding/read fails: %s",async kind=>{
      const {scope,base,index}=await transport46Fixture();
      let input={...scope,sourcePath:candidate.sourcePath,includeTransports:true};let reads=0;
      const indexReader:typeof readCodexThreadIndex=async(...args)=>{
        reads++;if(kind==="index-read")throw Error("PRIVATE_DIAGNOSTIC_SENTINEL");
        const value=await index(...args);
        if(kind==="index-race"&&reads===2)return {...value,entries:[{...candidate,sourcePath:"archived_sessions/rollout-other.jsonl"}]};
        return value;
      };
      if(kind==="owner")(await kv.get<Session>(KV.sessions,candidate.sessionId))!.agentId="other";
      if(kind==="project")input={...input,project:"different"};
      if(kind.startsWith("index-")&&!["index-read","index-race"].includes(kind)){
        const {DatabaseSync}=await import("node:sqlite"),db=new DatabaseSync(join(root,"state_5.sqlite"));
        try{if(kind==="index-id")db.exec("UPDATE threads SET id='other-synthetic-id'");if(kind==="index-source")db.exec("UPDATE threads SET source='exec'");
          if(kind==="index-path")db.exec("UPDATE threads SET rollout_path='C:/outside/rollout-other.jsonl'");
          if(kind==="index-cwd")db.exec("UPDATE threads SET cwd='C:/other'");}finally{db.close();}
      }
      if(kind==="prior-read")await writeFile(base+".zst",Buffer.from("invalid compressed synthetic file"));
      if(kind==="source-metadata")await writeFile(join(root,candidate.sourcePath),(await readFile(join(root,candidate.sourcePath),"utf8")).replace('"source":"vscode"','"source":"cli"'));
      if(kind==="current-replaced-during-read"){
        const list=kv.list;let replaced=false;
        kv.list=async<T>(scope:string,...args:any[])=>{
          if(!replaced&&scope===KV.observations(candidate.sessionId)){
            replaced=true;const path=join(root,candidate.sourcePath),prior=await stat(path);
            await rename(path,path+".held-original");await copyFile(path+".held-original",path);await utimes(path,prior.atime,prior.mtime);
            expect((await stat(path)).ino).not.toBe(prior.ino);
          }
          return (list as any)(scope,...args) as Promise<T[]>;
        };
      }
      const before=structuredClone(kv.store),set=vi.spyOn(kv,"set");
      await expect(inspectCodexSource(kv as never,input,managed(),undefined,indexReader)).rejects.toThrow("Continuation transport inspection unavailable, changed or scope denied");
      if(kind==="owner"||kind==="project")expect(reads).toBe(0);
      expect(set).not.toHaveBeenCalled();expect(kv.store).toEqual(before);
    });
  it("rejects invalid indexed inspection inputs before reading state or opening the source", async () => {
    const get = vi.spyOn(kv, "get");
    const readIndex = vi.fn<typeof readCodexThreadIndex>();
    const scope = { project: "registered-project", sessionId: candidate.sessionId };
    for (const options of [{}, { includeTransports: true, sourcePath: candidate.sourcePath }]) {
      const input = { ...scope, ...options };
      for (const limit of [0, -1, 201, 1.5, "1", null]) {
        await expect(inspectCodexSource(kv as never, { ...input, limit: limit as number }, managed(), undefined, readIndex))
          .rejects.toThrow("scope denied");
      }
      await expect(inspectCodexSource(kv as never, input, { ...managed(), sourceRoot: "" }, undefined, readIndex))
        .rejects.toThrow("scope denied");
    }
    expect(get).not.toHaveBeenCalled();
    expect(readIndex).not.toHaveBeenCalled();
  });

  it("transport46: exposes the bounded diagnostic through the authenticated existing REST action",async()=>{
    const {scope}=await transport46Fixture();
    const before=structuredClone(kv.store),sdk=mockSdk();
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT",root);vi.stubEnv("AGENT_ID","codex-main");vi.stubEnv("AGENTMEMORY_AGENT_SCOPE","isolated");
    registerApiTriggers(sdk as never,kv as never,async()=>{throw Error("NO_PROVIDER_CALL");},"synthetic-key-46");
    const call=(extra:Record<string,unknown>={},authorization="Bearer synthetic-key-46")=>sdk.trigger("api::session::start",{
      headers:{authorization},body:{action:"inspect-source",...scope,sourcePath:candidate.sourcePath,includeTransports:true,...extra}}) as Promise<any>;
    expect(await call({},"")).toMatchObject({status_code:401});
    expect(await call({verifyEof:true},"")).toMatchObject({status_code:401});
    for (const options of [{verifyEof:"true"},{verifyEof:true,includeTransports:false},{verifyEof:true,sourcePath:undefined}]) {
      expect(await call(options)).toMatchObject({status_code:400});
    }
    const verified = await call({verifyEof:true});
    expect(verified).toMatchObject({status_code:200,body:{eofProof:{matchesStoredCursor:false}}});
    expect(Object.keys(verified.body.eofProof).sort()).toEqual(["currentSha256","cursorSha256","matchesStoredCursor","priorSha256"]);
    expect(verified.body).not.toHaveProperty("verifiedCursorSha256");
    for(const body of [{includeTransports:"true"},{sourcePath:undefined},{sourceRoot:"untrusted"},{expectedVersion:"x"}])expect(await call(body)).toMatchObject({status_code:400});
    const response=await call();expect(response).toMatchObject({status_code:200,body:{sourceTransports:{current:"plain",prior:"zstd"},privateDetailsOmitted:true}});
    for(const forbidden of [root,candidate.sourcePath,"SYNTHETIC PRIVATE INPUT","synthetic-key-46"])expect(JSON.stringify(response)).not.toContain(forbidden);
    expect(response.body).not.toHaveProperty("source");expect(response.body).not.toHaveProperty("expectedVersion");expect(kv.store).toEqual(before);
  });
  it("transport46: does not accept injected transport fields as opened evidence",async()=>{
    const {scope}=await transport46Fixture();
    const fake:typeof readCodexWindow=async options=>({...await readCodexWindow(options),sourceTransports:{current:"plain",prior:"plain"}});
    const result=await inspectCodexSource(kv as never,{...scope,sourcePath:candidate.sourcePath},managed(),fake);
    expect(result).not.toHaveProperty("sourceTransports");expect(result).not.toHaveProperty("transportEvidence");
    await expect(inspectCodexSource(kv as never,{...scope,sourcePath:candidate.sourcePath,includeTransports:true},managed(),fake)).rejects.toThrow("original reader");
  });
  it("transport46: keeps a zstd current outside the plain-current automatic classification",async()=>{
    await transport46Fixture(true);
    const current=join(root,candidate.sourcePath);
    await writeFile(current+".zst",zstdCompressSync(await readFile(current)),{flag:"wx"});
    await rename(current,join(root,"held-current-before-compression.jsonl"));
    const before=structuredClone(kv.store),set=vi.spyOn(kv,"set");
    expect(await discoverCodexSession(kv as never,candidate,managed())).toEqual({status:"reconcile_required",reason:"source_identity_changed"});
    expect(set).not.toHaveBeenCalled();expect(kv.store).toEqual(before);
  });
  it("transport46: a same-inode recompression with restored mtime cannot prove historic compressed bytes",async()=>{
    const {base,basePath,baseBytes,initial}=await transport46Fixture(true),current=join(root,candidate.sourcePath);
    const oldPhysical=await stat(base+".zst"),oldBytes=await readFile(base+".zst");
    let rewritten=zstdCompressSync(baseBytes,{params:{[zstdConstants.ZSTD_c_compressionLevel]:1}});
    if(rewritten.equals(oldBytes))rewritten=zstdCompressSync(baseBytes,{params:{[zstdConstants.ZSTD_c_compressionLevel]:19}});
    expect(rewritten.equals(oldBytes)).toBe(false);
    await writeFile(base+".zst",rewritten);await utimes(base+".zst",oldPhysical.atime,oldPhysical.mtime);
    const changed=await stat(base+".zst"),currentStat=await stat(current),head=await readFile(current);
    expect([changed.dev,changed.ino,changed.mtimeMs]).toEqual([oldPhysical.dev,oldPhysical.ino,oldPhysical.mtimeMs]);
    const metadata=JSON.parse(head.subarray(0,head.indexOf(10)).toString()),saved=initial.codexNativeCapture!;
    const continuation={endOrdinalExclusive:saved.source.continuation!.endOrdinalExclusive,endByteOffset:saved.source.continuation!.endByteOffset};
    const inferred=createHash("sha256").update(JSON.stringify([[basePath,changed.dev,changed.ino,baseBytes.length,changed.mtimeMs],
      currentStat.dev,currentStat.ino,head.indexOf(10)+1,metadata.payload.timestamp,continuation])).digest("hex");
    expect(inferred).toBe(saved.cursor!.fileIdentity);
    const before=structuredClone(kv.store);
    expect(await discoverCodexSession(kv as never,candidate,managed())).toEqual({status:"reconcile_required",reason:"archived_continuation_transport_requires_reconciliation"});
    expect(kv.store).toEqual(before);
  });
  it.each([false, true])("preserves a plain archived continuation origin and metadata-only +4399 tail (privacy=%s)", async privacy => {
    const { scope, initial, rows } = await archivedContinuationFixture(privacy);
    const beforeArchive = structuredClone(await kv.list(KV.archiveStates));
    const beforeGraph = structuredClone(await kv.list(KV.graphNodes));
    expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "relocated" });
    const current = (await kv.get<Session>(KV.sessions, candidate.sessionId))!;
    const { codexNativeCapture: originalCapture, ...originalSemantic } = initial;
    const { codexNativeCapture: currentCapture, ...currentSemantic } = current;
    expect(currentSemantic).toEqual(originalSemantic);
    expect(currentCapture!.initializedAt).toBe(originalCapture!.initializedAt);
    expect(currentCapture!.indexPending).toBe(true);
    expect(current.codexNativeCapture!.cursor!.byteOffset - initial.codexNativeCapture!.cursor!.byteOffset).toBe(4399);
    expect(current.codexNativeCapture!.cursor!.parser).toEqual(initial.codexNativeCapture!.cursor!.parser);
    expect(current.codexNativeCapture!.cursor!.ordinal).toBe(initial.codexNativeCapture!.cursor!.ordinal + 1);
    expect(current.codexNativeCapture!.cursor!.byteOffset).toBeGreaterThan(0);
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "managed" });
    expect(await kv.list(KV.observations(candidate.sessionId))).toEqual(rows);
    expect(await kv.list(KV.archiveStates)).toEqual(beforeArchive);
    expect(await kv.list(KV.graphNodes)).toEqual(beforeGraph);
    const audits = [...kv.store.values()].flatMap(scope => [...scope.values()]) as any[];
    const applied = audits.filter(row => row.functionId === "mem::codex-source-discover" && row.details.phase === "source-relocation");
    expect(applied).toHaveLength(1);
    expect(applied[0].details).toMatchObject({ missing: 0, adopt: 0, recoverRaw: 0, linkDuplicateCaptures: 0,
      sourceHoldCount: 0, unresolvedCaptureCount: 0, retainedSourceMessageCount: 0 });
    expect(applied[0].details.historicalPrivacyPreserved).toHaveLength(privacy ? 1 : 0);
    await appendFile(join(root, candidate.sourcePath), JSON.stringify({ ...user, payload: { ...user.payload, id: "after-relocation" } }) + "\n");
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 1, status: "caught_up" });
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 0, status: "caught_up" });
    for (const row of rows as any[]) expect(await kv.get(KV.observations(candidate.sessionId), row.id)).toEqual(row);
  });
  it.each(["normal", "same-inode-drift", "same-stat-semantic", "replaced-current"])(
    "bounds full discovery scans across over-200-message inventory windows: %s", async kind => {
      const { rows } = await archivedContinuationFixture(false, false, 215);
      expect(rows).toHaveLength(430);
      const before = structuredClone(kv.store);
      const base = join(root, "archived_sessions", "rollout-new-task-base.jsonl");
      const current = join(root, candidate.sourcePath);
      vi.mocked(readdir).mockClear();
      let windows = 0, tails = 0;
      const actual = codexWindows.readCodexWindowFromFile;
      const reader = vi.spyOn(codexWindows, "readCodexWindowFromFile").mockImplementation(async (...args) => {
        const result = await actual(...args);
        if (args[0].maxMessages === 1) tails++;
        if (args[0].maxMessages === 200) {
          windows++;
          if (windows === 1 && kind !== "normal") {
            if (kind === "replaced-current") { await rename(current, current + ".held"); await copyFile(current + ".held", current); }
            else {
              const old = await stat(base);
              await writeFile(base, (await readFile(base, "utf8")).replace("Implement the agreed parser change 214", "Implement the broken parser change 214"));
              if (kind === "same-stat-semantic") {
                await utimes(base, old.atime, old.mtime);
                const now = await stat(base);
                expect([now.dev, now.ino, now.size, now.mtimeMs]).toEqual([old.dev, old.ino, old.size, old.mtimeMs]);
              } else expect((await stat(base)).ino).toBe(old.ino);
            }
          }
        }
        return result;
      });
      try {
        if (kind === "normal") expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "relocated" });
        else {
          await expect(discoverCodexSession(kv as never, candidate, managed())).rejects.toThrow();
          expect(kv.store).toEqual(before);
        }
        const rootReads = vi.mocked(readdir).mock.calls.filter(([path]) =>
          [join(root, "sessions"), join(root, "archived_sessions")].includes(resolve(String(path)))).length;
        // One unique-candidate traversal at open and one just before commit;
        // neither full traversal nor original-tail read scales with windows.
        expect(rootReads).toBe(kind === "normal" ? 4 : 2);
        expect(tails).toBe(kind === "normal" ? 2 : 1);
        if (kind === "normal") expect(windows).toBe(6);
        console.info("archived-continuation-scalability", JSON.stringify({ kind, messages: rows.length, inventoryWindows: windows, rootReads, tailReads: tails }));
      } finally { reader.mockRestore(); }
    });

  it("uses the existing normal relocation path when only the current continuation moves", async () => {
    const { initial, scope, rows } = await archivedContinuationFixture(false, true);
    expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "relocated" });
    const current = (await kv.get<Session>(KV.sessions, candidate.sessionId))!;
    expect(current).toEqual({ ...initial, codexNativeCapture: { ...initial.codexNativeCapture!,
      source: { ...initial.codexNativeCapture!.source, relativePath: candidate.sourcePath }, status: "pending", issue: undefined } });
    expect(current.codexNativeCapture!.cursor).toEqual(initial.codexNativeCapture!.cursor);
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await kv.list(KV.observations(candidate.sessionId))).toEqual(rows);
  });
  it("keeps the existing compressed-supported transition when only the current continuation moves", async () => {
    const { scope, rows } = await archivedContinuationFixture(false, true);
    const path = join(root, candidate.sourcePath);
    await writeFile(path + ".zst", zstdCompressSync(await readFile(path)));
    await rm(path);
    await expect(captureCodexSourceWindow(kv as never, scope, managed())).rejects.toThrow();
    expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "initialized" });
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 0, status: "caught_up" });
    expect(await kv.list(KV.observations(candidate.sessionId))).toEqual(rows);
  });
  it("accepts the real SQLite discovery candidate when metadata-only selection omits optional conversation evidence", async () => {
    await archivedContinuationFixture();
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(root, "state_5.sqlite"));
    try {
      db.exec("ALTER TABLE threads ADD COLUMN has_user_event INTEGER; ALTER TABLE threads ADD COLUMN tokens_used INTEGER; ALTER TABLE threads ADD COLUMN first_user_message TEXT");
      const updated = db.prepare("UPDATE threads SET rollout_path=?, cwd=?, source=?, thread_source=?, created_at_ms=?, updated_at_ms=?, archived=?, has_user_event=?, tokens_used=?, first_user_message=? WHERE id=?")
        .run(join(root,candidate.sourcePath),cwd,"vscode","user",Date.parse(candidate.createdAt),Date.parse(candidate.updatedAt),1,1,10,"synthetic private prompt",candidate.sessionId);
      expect(updated.changes).toBe(1);
    } finally { db.close(); }
    const actual = await vi.importActual<typeof import("../src/functions/codex-source-index.js")>("../src/functions/codex-source-index.js");
    const discovered = await actual.readCodexThreadIndex(root, { sessionId: candidate.sessionId, limit: 1 });
    candidate = discovered.entries[0] as CodexThreadCandidate;
    expect(candidate.hasConversationEvidence).toBe(true);
    const before = await readFile(join(root, "state_5.sqlite"));
    vi.mocked(readCodexThreadIndex).mockImplementation(actual.readCodexThreadIndex);
    const indexed = await actual.readCodexThreadIndex(root, { sessionId: candidate.sessionId, limit: 1, metadataOnly: true });
    expect(indexed.entries[0]).not.toHaveProperty("hasConversationEvidence");
    expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "relocated" });
    expect(await readFile(join(root, "state_5.sqlite"))).toEqual(before);
    expect(JSON.stringify(indexed)).not.toContain("synthetic private prompt");
  });
  it.each(["native_source_missing", "native_source_cursor_invalid"])("recovers only the recognized stopped plain archive state: %s", async issue => {
    const { scope } = await archivedContinuationFixture();
    const session = (await kv.get<Session>(KV.sessions, candidate.sessionId))!;
    session.codexNativeCapture!.status = issue === "native_source_missing" ? "unknown" : "reconcile_required";
    session.codexNativeCapture!.issue = issue;
    if (issue === "native_source_cursor_invalid") session.codexNativeCapture!.cursorDiagnostic = {
      reason: "file_identity", expectedDigest: "a".repeat(64), observedDigest: "b".repeat(64), snapshotBytes: 1 };
    expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "relocated" });
    expect(await captureCodexSourceWindow(kv as never, scope, managed())).toMatchObject({ inserted: 0, status: "caught_up" });
  });
  it.each(["base-copy", "current-copy", "old-current", "old-base", "changed-base", "changed-base-same-stat", "changed-current", "changed-bounds",
    "new-message", "duplicate-message", "unknown-tail", "partial-tail", "pending-intent", "wrong-owner", "wrong-project",
    "wrong-source", "arbitrary-path", "index-changed", "apply-index-changed", "apply-source-changed", "bad-anchor", "bad-parser", "changed-created", "changed-uuid", "changed-cwd", "holds", "unresolved", "wrong-index-owner", "apply-pending-intent", "apply-new-message", "apply-metadata-changed", "after-inventory-source-changed"])(
    "keeps a plain archived continuation closed without mutation: %s", async kind => {
      const { oldCandidate, basePath } = await archivedContinuationFixture();
      const path = join(root, candidate.sourcePath), base = join(root, "archived_sessions", "rollout-new-task-base.jsonl");
      const mutateText = async (path: string, before: string, after: string) => writeFile(path, (await readFile(path, "utf8")).replace(before, after));
      if (kind === "base-copy" || kind === "current-copy") {
        const target = kind === "base-copy" ? base : path;
        await rename(target, target + ".held"); await copyFile(target + ".held", target);
      }
      if (kind === "old-current") await copyFile(path, join(root, oldCandidate.sourcePath));
      if (kind === "old-base") await copyFile(base, join(root, basePath));
      if (kind === "changed-base") await mutateText(base, "agreed parser", "broken parser");
      if (kind === "changed-base-same-stat") {
        const before = await stat(base);
        await mutateText(base, "agreed parser", "broken parser");
        await utimes(base, before.atime, before.mtime);
        const after = await stat(base);
        expect([after.dev, after.ino, after.size, after.mtimeMs]).toEqual([before.dev, before.ino, before.size, before.mtimeMs]);
      }
      if (kind === "changed-current") await mutateText(path, '"source":"vscode"', '"source":"cli"');
      if (kind === "changed-created") await mutateText(path, "2026-09-13T02:00:00Z", "2026-09-13T03:00:00Z");
      if (kind === "changed-uuid") await mutateText(path, '"id":"new-task"', '"id":"other-id"');
      if (kind === "changed-cwd") await mutateText(path, '"cwd":', '"cwd":"other", "discarded":');
      if (kind === "changed-bounds") await mutateText(path, '"end_ordinal_exclusive":4', '"end_ordinal_exclusive":3');
      if (kind === "new-message" || kind === "duplicate-message") await appendFile(path,
        JSON.stringify({ ...user, payload: { ...user.payload, id: kind === "new-message" ? "new-user" : "user-1" } }) + "\n");
      if (kind === "unknown-tail") await appendFile(path, JSON.stringify({ type: "response_item", payload: { type: "future_type" } }) + "\n");
      if (kind === "partial-tail") await appendFile(path, '{"type":');
      const session = (await kv.get<Session>(KV.sessions, candidate.sessionId))!;
      if (kind === "holds") session.codexNativeCapture!.sourceHolds = [{}] as never;
      if (kind === "unresolved") session.codexNativeCapture!.unresolvedCaptures = [{}] as never;
      if (kind === "wrong-index-owner") candidate = { ...candidate, cwd: "different-owner" };
      if (kind === "pending-intent") session.codexNativeCapture!.metadataIntent = {} as never;
      if (kind === "wrong-owner") session.agentId = "other-owner";
      if (kind === "wrong-project") session.project = "*";
      if (kind === "wrong-source") candidate = { ...candidate, source: "cli" };
      if (kind === "bad-anchor") session.codexNativeCapture!.cursor!.anchor = "f".repeat(64);
      if (kind === "bad-parser") session.codexNativeCapture!.cursor!.parser.normalSessionSeen = false;
      if (kind === "arbitrary-path") {
        await rename(path, join(root, "archived_sessions", "rollout-unrelated.jsonl"));
        candidate = { ...candidate, sourcePath: "archived_sessions/rollout-unrelated.jsonl" };
      }
      vi.mocked(readCodexThreadIndex).mockResolvedValue({ entries: [candidate] } as never);
      if (kind === "index-changed") vi.mocked(readCodexThreadIndex).mockResolvedValue({ entries: [oldCandidate] } as never);
      if (["apply-index-changed", "apply-source-changed", "apply-pending-intent", "apply-new-message", "apply-metadata-changed"].includes(kind)) {
        let calls = 0;
        vi.mocked(readCodexThreadIndex).mockImplementation(async () => {
          calls++;
          if (calls === 2) {
            if (kind === "apply-index-changed") return { entries: [oldCandidate] } as never;
            if (kind === "apply-source-changed") { await rename(path, path + ".held"); await copyFile(path + ".held", path); }
            if (kind === "apply-pending-intent") session.codexNativeCapture!.metadataIntent = {} as never;
            if (kind === "apply-new-message") await appendFile(path, JSON.stringify({ ...user, payload: { ...user.payload, id: "during-apply" } }) + "\n");
            if (kind === "apply-metadata-changed") await appendFile(path, JSON.stringify({ type: "event_msg", payload: { type: "token_count" } }) + "\n");
          }
          return { entries: [candidate] } as never;
        });
      }
      if (kind === "after-inventory-source-changed") {
        const list = kv.list; let calls = 0;
        kv.list = async <T>(scope: string) => {
          if (scope === KV.codexCaptureExclusions && ++calls === 2) {
            await rename(path, path + ".held"); await copyFile(path + ".held", path);
          }
          return list<T>(scope);
        };
      }
      const before = structuredClone(kv.store);
      const result = await discoverCodexSession(kv as never, candidate, managed()).catch(() => ({ status: "reconcile_required" }));
      expect(result.status).toBe("reconcile_required");
      if (kind === "apply-pending-intent") {
        const expected = before.get(KV.sessions)!.get(candidate.sessionId) as Session;
        expected.codexNativeCapture!.metadataIntent = {} as never;
      }
      expect(kv.store).toEqual(before);
    });
  it("preserves both plain segments when existing conversations also occur in the current segment", async () => {
    const { rows } = await archivedContinuationFixture(false, false, 4, 4);
    expect(rows).toHaveLength(16);
    expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "relocated" });
    expect(await kv.list(KV.observations(candidate.sessionId))).toEqual(rows);
  });

  it.each(["prior", "current"] as const)("rejects same-stat %s conversation mutation after the relocation audit before any session write", async segment => {
    const { initial, rows } = await archivedContinuationFixture(false, false, 4, 4);
    const basePath = join(root, "archived_sessions", "rollout-new-task-base.jsonl");
    const currentPath = join(root, candidate.sourcePath);
    const path = segment === "prior" ? basePath : currentPath;
    await utimes(path, new Date(stamp), new Date(stamp));
    const bytes = await readFile(path), original = await stat(path);
    const marker = Buffer.from(segment === "prior" ? "Implement the agreed parser change 0" : "Current agreed parser change 0");
    const offset = bytes.indexOf(marker);
    expect(offset).toBeGreaterThan(0);
    const logicalOffset = segment === "prior" ? offset
      : (await stat(basePath)).size + offset - bytes.indexOf(10) - 1;
    expect(logicalOffset + marker.length).toBeLessThan(initial.codexNativeCapture!.cursor!.byteOffset - 256);
    const before = structuredClone(kv.store), set = kv.set;
    let sessionWrites = 0, nonAuditWrites = 0, changed = false;
    kv.set = async (scope, key, value) => {
      if (scope === KV.sessions) sessionWrites++;
      if (!scope.startsWith("mem:audit")) nonAuditWrites++;
      const result = await set(scope, key, value), audit = value as any;
      if (audit.functionId === "mem::codex-source-discover" && audit.details?.phase === "source-relocation") {
        const altered = Buffer.from(bytes);
        Buffer.from(marker.toString().replace("agreed", "broken")).copy(altered, offset);
        await writeFile(path, altered); await utimes(path, original.atime, original.mtime);
        const after = await stat(path);
        expect([after.dev, after.ino, after.size, after.mtimeMs]).toEqual([original.dev, original.ino, original.size, original.mtimeMs]);
        expect(createHash("sha256").update(await readFile(path)).digest("hex"))
          .not.toBe(createHash("sha256").update(bytes).digest("hex"));
        changed = true;
      }
      return result;
    };
    let error: unknown;
    try { await discoverCodexSession(kv as never, candidate, managed()); } catch (caught) { error = caught; }
    expect(changed).toBe(true);
    console.info("archive-content-precommit", JSON.stringify({ segment, changed, rejected: Boolean(error), sessionWrites, nonAuditWrites }));
    expect(error).toBeTruthy();
    expect(codexDiscoveryFailureReason(error)).toBe("native_source_correspondence_unverified");
    expect(sessionWrites).toBe(0);
    expect(nonAuditWrites).toBe(0);
    expect(await kv.list(KV.observations(candidate.sessionId))).toEqual(rows);
    const nonAudit = (store: typeof kv.store) => new Map([...store].filter(([scope]) => !scope.startsWith("mem:audit")));
    expect(nonAudit(kv.store)).toEqual(nonAudit(before));
  });

  it("rejects source replacement during the relocation audit without dispatching a session write", async () => {
    await archivedContinuationFixture();
    const path = join(root, candidate.sourcePath);
    const before = structuredClone(await kv.get(KV.sessions, candidate.sessionId));
    const rows = structuredClone(await kv.list(KV.observations(candidate.sessionId)));
    const set = kv.set; let sessionWrites = 0;
    kv.set = async (scope, key, value) => {
      if (scope === KV.sessions) sessionWrites++;
      const result = await set(scope, key, value);
      const audit = value as any;
      if (audit.functionId === "mem::codex-source-discover" && audit.details?.phase === "source-relocation") {
        await rename(path, path + ".held"); await copyFile(path + ".held", path);
      }
      return result;
    };
    let error: unknown;
    try { await discoverCodexSession(kv as never, candidate, managed()); } catch (caught) { error = caught; }
    expect(error).toBeTruthy();
    expect(codexDiscoveryFailureReason(error)).toBe("native_source_correspondence_unverified");
    expect(sessionWrites).toBe(0);
    expect(await kv.get(KV.sessions, candidate.sessionId)).toEqual(before);
    expect(await kv.list(KV.observations(candidate.sessionId))).toEqual(rows);
  });
  it("does not replace the original archived continuation cursor when its official apply audit fails", async () => {
    await archivedContinuationFixture();
    const before = structuredClone(kv.store), set = kv.set;
    kv.set = async (scope, key, value) => {
      if (scope === KV.auditMonth(new Date().toISOString().slice(0, 7))) throw Error("synthetic audit unavailable");
      return set(scope, key, value);
    };
    await expect(discoverCodexSession(kv as never, candidate, managed())).rejects.toThrow("synthetic audit unavailable");
    expect(kv.store).toEqual(before);
  });

  it.each([false, true])("reconciles a compressed continuation base only with unchanged canonical evidence (changed=%s)", async changed => {
    const basePath = "sessions/rollout-new-task-base.jsonl";
    const original = await readFile(join(root, candidate.sourcePath));
    await rename(join(root, candidate.sourcePath), join(root, basePath));
    const continued = { ...header(), payload: { ...header().payload, session_id: candidate.sessionId, timestamp: "2026-09-13T02:00:00Z",
      history_mode: "paginated", history_base: { thread_id: candidate.sessionId,
        end_ordinal_exclusive: 4, end_byte_offset: original.length } } };
    await writeSource([continued]);
    const scope = {sessionId:candidate.sessionId,project:"registered-project"};
    await discoverCodexSession(kv as never,candidate,managed());
    await captureCodexSourceWindow(kv as never,scope,managed());
    const rows=await kv.list(KV.observations(candidate.sessionId));
    expect(rows).toHaveLength(2);
    const archived = changed ? Buffer.from(original.toString().replace("agreed parser", "broken parser")) : original;
    expect(archived.length).toBe(original.length);
    await writeFile(join(root,basePath+".zst"),zstdCompressSync(archived));
    await rm(join(root,basePath));
    await appendFile(join(root,candidate.sourcePath),JSON.stringify({...user,payload:{...user.payload,id:"continued-user"}})+"\n");
    await expect(captureCodexSourceWindow(kv as never,scope,managed())).rejects.toThrow("reconciliation");
    const before=structuredClone(kv.store);
    if(changed) {
      await expect(discoverCodexSession(kv as never,candidate,managed())).rejects.toThrow("correspondence");
      expect(kv.store).toEqual(before);
    } else {
      expect(await discoverCodexSession(kv as never,candidate,managed())).toMatchObject({status:"initialized"});
      expect(await captureCodexSourceWindow(kv as never,scope,managed())).toMatchObject({inserted:1,status:"caught_up"});
      expect(await captureCodexSourceWindow(kv as never,scope,managed())).toMatchObject({inserted:0,status:"caught_up"});
      for(const row of rows) expect(await kv.get(KV.observations(candidate.sessionId),row.id)).toEqual(row);
    }
  });
  it("transitions an already captured hook message only after exact correspondence, preserving its ID and content", async () => {
    await kv.set(KV.sessions, candidate.sessionId, { id: candidate.sessionId, project: "registered-project", cwd,
      agentId: "codex-main", status: "active", startedAt: stamp, observationCount: 1 });
    const observation = { id: "existing-hook-id", sessionId: candidate.sessionId, project: "registered-project", agentId: "codex-main",
      timestamp: user.timestamp, type: "conversation", title: "prompt_submit", narrative: user.payload.content[0].text,
      facts: ["original fact"], concepts: [], files: [], importance: 9 };
    await kv.set(KV.observations(candidate.sessionId), observation.id, observation);
    expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "initialized" });
    expect(await kv.get(KV.observations(candidate.sessionId), observation.id)).toMatchObject({ ...observation, codexSource: { nativeMessageId: "user-1" } });
    expect(await captureCodexSourceWindow(kv as never, { sessionId: candidate.sessionId, project: "registered-project" }, managed()))
      .toMatchObject({ inserted: 1, status: "caught_up" });
    expect(await kv.list(KV.observations(candidate.sessionId))).toHaveLength(2);
  });
  it("does not switch an owned hook session when its stored observation has no proven source match", async () => {
    await kv.set(KV.sessions, candidate.sessionId, { id: candidate.sessionId, project: "registered-project", cwd,
      agentId: "codex-main", status: "active", startedAt: stamp, observationCount: 1 });
    await kv.set(KV.observations(candidate.sessionId), "unmatched", { id: "unmatched", sessionId: candidate.sessionId,
      project: "registered-project", agentId: "codex-main", timestamp: user.timestamp, type: "conversation",
      title: "prompt_submit", narrative: "Unrelated preserved content", facts: [], concepts: [], files: [], importance: 5 });
    await expect(discoverCodexSession(kv as never, candidate, managed())).rejects.toThrow("correspondence");
    expect(await kv.get(KV.sessions, candidate.sessionId)).not.toHaveProperty("codexNativeCapture");
    expect(await kv.list(KV.observations(candidate.sessionId))).toHaveLength(1);
  });
  it.each(["forget", "observation", "summary"])("does not recreate a session with prior %s state", async kind => {
    if (kind === "forget") await kv.set(KV.codexCaptureExclusions, "fixture", { sessionId: candidate.sessionId });
    if (kind === "observation") await kv.set(KV.observations(candidate.sessionId), "old", { id: "old", sessionId: candidate.sessionId });
    if (kind === "summary") await kv.set(KV.summaries, candidate.sessionId, { sessionId: candidate.sessionId });
    expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "reconcile_required", reason: "prior_source_lifecycle_exists" });
    expect(await kv.get(KV.sessions, candidate.sessionId)).toBeNull();
  });
  it("keeps fork inheritance and a moved project unresolved rather than guessing", async () => {
    await writeSource([header({ forked_from_id: "parent-task" }), user]);
    await expect(discoverCodexSession(kv as never, candidate, managed())).rejects.toThrow("Forked");
    await writeSource([header({ cwd: join(root, "earlier-project") }), user]);
    expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "reconcile_required" });
    expect(await kv.get(KV.sessions, candidate.sessionId)).toBeNull();
  });
  it("leaves empty originals and unsupported first records visible without creating empty sessions", async () => {
    await writeSource([header()]);
    expect(await discoverCodexSession(kv as never, candidate, managed())).toEqual({ status: "pending", reason: "no_conversation_messages" });
    await writeSource([header(), { type: "future_record", payload: {} }]);
    expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "unknown" });
    expect(await kv.get(KV.sessions, candidate.sessionId)).toBeNull();
  });
  it("resumes after a failed session write without claiming capture progress", async () => {
    const originalSet = kv.set;
    kv.set = async (scope, key, value) => { if (scope === KV.sessions) throw Error("write interrupted"); return originalSet(scope, key, value); };
    await expect(discoverCodexSession(kv as never, candidate, managed())).rejects.toThrow("interrupted");
    expect(await kv.list(KV.observations(candidate.sessionId))).toEqual([]);
    kv.set = originalSet;
    expect(await discoverCodexSession(kv as never, candidate, managed())).toMatchObject({ status: "created" });
  });
  it("connects discovery to the source drain using the same registered project resolver as hooks", async () => {
    const now = vi.spyOn(Date, "now");
    const startedAt = Date.now(); now.mockReturnValue(startedAt);
    try {
    const registry = join(root, "project-repositories.json");
    await writeFile(registry, JSON.stringify({ schema_version: 1, projects: [{ id: "registry-id", path: "project" }] }));
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", root); vi.stubEnv("AGENTMEMORY_WORKSPACE_ROOT", root);
    vi.stubEnv("AGENTMEMORY_PROJECT_REGISTRY", registry);
    vi.mocked(readCodexThreadIndex).mockResolvedValue({ version: 5, checkedAt: stamp, entries: [candidate], nextAfterId: null });
    const sdk = mockSdk(); registerCodexSourceBacklog(sdk as never, kv as never, () => "codex-main");
    sdk.registerFunction("mem::codex-source-capture", input => captureCodexSourceWindow(kv as never, input as never, managed()));
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ discovery: { created: 1, cycleComplete: true }, inserted: 2 });
    expect(await kv.get(KV.sessions, candidate.sessionId)).toMatchObject({ project: "registry-id", observationCount: 2 });
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ inserted: 0 });
    expect(vi.mocked(readCodexThreadIndex)).toHaveBeenCalledTimes(1);
    await mkdir(join(root, "archived_sessions"));
    const moved = { ...candidate, sourcePath: "archived_sessions/rollout-new.jsonl", archived: true };
    await rename(join(root, candidate.sourcePath), join(root, moved.sourcePath));
    vi.mocked(readCodexThreadIndex).mockResolvedValue({ version: 5, checkedAt: stamp, entries: [moved], nextAfterId: null });
    now.mockReturnValue(startedAt + 60_000);
    expect(await sdk.trigger("mem::codex-source-drain", {})).toMatchObject({ discovery: { relocated: 1, reconcileRequired: 0 }, inserted: 0 });
    } finally { now.mockRestore(); }
  });
  it("advances past failed sources at the inspection limit so a later new task is still discovered", async () => {
    const registry = join(root, "project-repositories.json");
    await writeFile(registry, JSON.stringify({ projects: [{ id: "registry-id", path: "project" }] }));
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", root); vi.stubEnv("AGENTMEMORY_WORKSPACE_ROOT", root);
    vi.stubEnv("AGENTMEMORY_PROJECT_REGISTRY", registry);
    const entries = [...Array.from({ length: 8 }, (_, i) => ({ ...candidate, sessionId: `blocked-${i}`, sourcePath: `sessions/rollout-missing-${i}.jsonl` })), candidate];
    vi.mocked(readCodexThreadIndex).mockImplementation(async (_root, input = {}) => ({ version: 5, checkedAt: stamp,
      entries: entries.filter(row => !input.afterId || row.sessionId > input.afterId), nextAfterId: null }));
    const sdk = mockSdk(); registerCodexSourceBacklog(sdk as never, kv as never, () => "codex-main");
    expect(await sdk.trigger("mem::codex-source-discover", {})).toMatchObject({ scanned: 8, unknown: 8, created: 0, cycleComplete: false });
    expect(await sdk.trigger("mem::codex-source-discover", {})).toMatchObject({ scanned: 1, created: 1, cycleComplete: true });
    expect(vi.mocked(readCodexThreadIndex).mock.calls[1][1]).toMatchObject({ afterId: "blocked-7" });
    expect(await kv.list(KV.sessions)).toHaveLength(1);
  });
  it("continues initialized capture when the thread index is temporarily unavailable", async () => {
    await discoverCodexSession(kv as never, candidate, managed());
    vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", root); vi.stubEnv("AGENTMEMORY_WORKSPACE_ROOT", root);
    vi.stubEnv("AGENTMEMORY_PROJECT_REGISTRY", join(root, "unused-registry.json"));
    vi.mocked(readCodexThreadIndex).mockRejectedValue(Error("index is locked"));
    const sdk = mockSdk(); registerCodexSourceBacklog(sdk as never, kv as never, () => "codex-main");
    sdk.registerFunction("mem::codex-source-capture", input => captureCodexSourceWindow(kv as never, input as never, managed()));
    const result = await sdk.trigger("mem::codex-source-drain", {});
    expect(result).toMatchObject({ unknown: 1, inserted: 2,
      discovery: { failures: [{ error: "native_source_discovery_failed" }] } });
    expect(JSON.stringify(result)).not.toContain("index is locked");
  });
});
