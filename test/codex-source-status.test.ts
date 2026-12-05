import { afterEach, describe, expect, it, vi } from "vitest";
import { mockKV } from "./helpers/mocks.js";
import { KV } from "../src/state/schema.js";
import type { CompressedObservation, Session } from "../src/types.js";
import { changeArchiveState } from "../src/functions/archive.js";
import { unresolvedCodexCapture } from "../src/replay/codex-unresolved-capture.js";
import { attachCodexCaptureBatch, readCodexSourceStatus } from "../src/functions/codex-source-status.js";
import * as qwenLifecycle from "../src/providers/local-qwen-lifecycle.js";

const session = (id: string, extra = {}): Session => ({ id, project: "p", agentId: "mine", cwd: "C:/source",
  startedAt: "2026-01-01T00:00:00Z", observationCount: 1, status: "active", codexNativeCapture: {
    version: 1, initializedAt: "2026-01-01T00:00:00Z", checkedAt: "2026-01-01T00:00:00Z",
    source: { sessionId: id, cwd: "C:/source", source: "cli", createdAt: "2026-01-01T00:00:00Z", relativePath: "private/path" },
    status: "caught_up", cursor: { byteOffset: 0 } as never,
  }, ...extra });

describe("current canonical native graph reporting", () => {
  afterEach(() => vi.restoreAllMocks());

  it("preserves disabled status without reading canonical state when no owner is configured", async () => {
    const kv = mockKV(), list = vi.spyOn(kv, "list");
    expect(await readCodexSourceStatus(kv as never, "")).toMatchObject({ status: "disabled", complete: true,
      currentGraph: { complete: false, failureSessions: null } });
    expect(list).not.toHaveBeenCalled();
  });

  it("measures current zero from the same canonical reads and excludes foreign, ambient and non-native sessions", async () => {
    const kv = mockKV();
    for (const [id, extra] of [
      ["done", { semanticGraphStatus: "complete", semanticGraphLastError: "old private failure" }],
      ["waiting", { semanticGraphStatus: "deferred", semanticGraphLastError: "local_qwen_deferred:slot_busy" }],
      ["waiting-empty", { semanticGraphStatus: "deferred" }],
      ["foreign", { agentId: "foreign", semanticGraphStatus: "deferred", semanticGraphLastError: "private error" }],
      ["ambient", { captureExcluded: true, captureExclusionReason: "codex_internal_prompt", semanticGraphStatus: "deferred", semanticGraphLastError: "private error" }],
      ["non-native", { codexNativeCapture: undefined, semanticGraphStatus: "deferred", semanticGraphLastError: "private error" }],
    ] as const) await kv.set(KV.sessions, id, session(id, extra));
    const before = structuredClone(kv.store), list = vi.spyOn(kv, "list"), get = vi.spyOn(kv, "get");
    const report = await readCodexSourceStatus(kv as never, "mine", { project: "p", limit: 1, offset: 500 });
    expect(report.currentGraph).toEqual({ scope: "current_canonical_managed_sessions", project: "p", complete: true,
      sessionCount: 3, failureSessions: 0, heldTransportHistorySessions: 0, deferredSessions: 2 });
    expect(list.mock.calls.map(call => call[0])).toEqual([KV.archiveStates, KV.sessions]);
    expect(get).not.toHaveBeenCalled(); expect(kv.store).toEqual(before);
    expect(JSON.stringify(report.currentGraph)).not.toContain("private");
  });

  it("does not hide a current failure behind a zero last-drain snapshot or pagination", async () => {
    const kv = mockKV();
    await kv.set(KV.sessions, "failed", session("failed", { semanticGraphStatus: "deferred", semanticGraphLastError: "private graph failure" }));
    await kv.set(KV.sessions, "other-project", session("other-project", { project: "q", semanticGraphStatus: "deferred", semanticGraphLastError: "private graph failure" }));
    const report = attachCodexCaptureBatch(await readCodexSourceStatus(kv as never, "mine", { project: "p", offset: 100 }), {
      pipeline: { discoveryIssues: 0, schedulerFailures: 0, graphFailures: 0, observedAt: null,
        discoveryCycleCompletedAt: null, discoveryIssueCount: 0, discoveryTargetCount: 0,
        discoveryDetailsComplete: true, discoveryRecords: [], nextOffset: null },
    });
    expect(report.pipeline?.graphFailures).toBe(0);
    expect(report.currentGraph).toMatchObject({ project: "p", complete: true, sessionCount: 1, failureSessions: 1 });
    expect((await readCodexSourceStatus(kv as never, "mine")).currentGraph).toMatchObject({ project: null, failureSessions: 2 });
    expect(JSON.stringify(report)).not.toContain("private");
  });

  it("separates held ECONNREFUSED only while the existing background policy is held", async () => {
    const kv = mockKV(), policy = vi.spyOn(qwenLifecycle, "localQwenBackgroundDeferral").mockReturnValue("background_held");
    for (const [id, error] of [["held", "local_qwen_transport_failed:ECONNREFUSED:127.0.0.1:8000"],
      ["reset", "local_qwen_transport_failed:ECONNRESET"], ["xml", "local_qwen_graph_xml_invalid"],
      ["yield", "local_qwen_deferred:foreground_requested"]]) {
      await kv.set(KV.sessions, id!, session(id!, { semanticGraphStatus: "deferred", semanticGraphLastError: error }));
    }
    const before = structuredClone(kv.store);
    expect((await readCodexSourceStatus(kv as never, "mine")).currentGraph).toMatchObject({
      failureSessions: 2, heldTransportHistorySessions: 1, deferredSessions: 1 });
    policy.mockReturnValue(undefined);
    expect((await readCodexSourceStatus(kv as never, "mine")).currentGraph).toMatchObject({
      failureSessions: 3, heldTransportHistorySessions: 0, deferredSessions: 1 });
    expect(kv.store).toEqual(before);
  });

  it("retires only archived unavailable sources while keeping available and pending-metadata archives visible", async () => {
    const kv = mockKV();
    for (const id of ["missing", "available", "pending-metadata"]) {
      const row = session(id, { semanticGraphStatus: "deferred", semanticGraphLastError: "private graph failure" });
      if (id !== "available") Object.assign(row.codexNativeCapture!, { status: "unknown", issue: "native_source_missing" });
      if (id === "pending-metadata") row.codexNativeCapture!.metadataIntent = { version: 99 } as never;
      await kv.set(KV.sessions, id, row); await archive(kv, { kind: "session", id });
    }
    expect((await readCodexSourceStatus(kv as never, "mine")).currentGraph).toMatchObject({
      complete: true, sessionCount: 2, failureSessions: 2 });
  });

  it.each([KV.archiveStates, KV.sessions])("reports unknown, never zero, when canonical %s reading fails", async scope => {
    const kv = mockKV(), list = kv.list;
    vi.spyOn(kv, "list").mockImplementation(async (...args) => { if (args[0] === scope) throw Error("private read failure"); return list(...args); });
    const report = await readCodexSourceStatus(kv as never, "mine");
    expect(report.currentGraph).toEqual({ scope: "current_canonical_managed_sessions", project: null, complete: false,
      sessionCount: null, failureSessions: null, heldTransportHistorySessions: null, deferredSessions: null });
    expect(JSON.stringify(report)).not.toContain("private");
  });
});
const archive = async (kv: ReturnType<typeof mockKV>, target: { kind: "session" | "observation"; id: string; sessionId?: string }) => {
  const request = { project: "p", target, action: "archive" as const };
  const preview = await changeArchiveState(kv as never, request);
  await changeArchiveState(kv as never, { ...request, dryRun: false, expectedDigest: preview.expectedDigest,
    expectedRevision: preview.expectedRevision, reason: "Reviewed exact historical original" });
};
async function closed(kv: ReturnType<typeof mockKV>, id: string) {
  const row = session(id);
  const observation = { id: `legacy-${id}`, sessionId: id, agentId: "mine", narrative: "private original content",
    title: "prompt_submit", type: "conversation", timestamp: "2026-01-01T00:00:00Z", confidence: 0.3, importance: 5 } as CompressedObservation;
  row.codexNativeCapture!.unresolvedCaptures = [unresolvedCodexCapture(observation, { sessionId: id, project: "p", agentId: "mine" })];
  await kv.set(KV.sessions, id, row);
  await kv.set(KV.observations(id), observation.id, observation);
  await archive(kv, { kind: "observation", sessionId: id, id: observation.id });
  return observation;
}
describe("read-only native capture reporting", () => {
  it("keeps pending metadata reconciliation visible even for an otherwise caught-up session", async () => {
    const kv = mockKV(), row = session("pending-metadata");
    row.codexNativeCapture!.metadataIntent = { version: 99 } as never;
    await kv.set(KV.sessions, row.id, row);
    const before = structuredClone(kv.store), result = await readCodexSourceStatus(kv as never, "mine");
    expect(result.issues).toContainEqual(expect.objectContaining({ sessionId: row.id,
      category: "requires_reconciliation", reason: "native_source_metadata_outcome_unknown" }));
    expect(kv.store).toEqual(before);
  });
  it("passes only fixed discovery reasons through the final status projection", async () => {
    const kv = mockKV(), before = structuredClone(kv.store);
    const base = await readCodexSourceStatus(kv as never, "mine");
    const keys = ["version", "hold_mode", "file_identity", "source_identity", "byte_offset", "ordinal", "anchor", "parser"];
    const safe = ["native_source_metadata_finalization_pending", ...keys.map(reason => `native_source_cursor_invalid_${reason}`), "native_source_missing",
      "indexed_source_identity_changed", "project_directory_unavailable", "existing_project_does_not_match_source",
      "prior_source_lifecycle_exists", "message_without_turn_context"];
    const project = (reasons: unknown[]) => attachCodexCaptureBatch(base, { pipeline: {
      scope: "server_discovery_and_graph", discoveryIssues: reasons.length, schedulerFailures: 0, graphFailures: 0,
      observedAt: "2026-01-01T00:00:00Z", discoveryCycleCompletedAt: "2026-01-01T00:00:00Z",
      discoveryIssueCount: reasons.length, discoveryTargetCount: reasons.length, discoveryDetailsComplete: true,
      discoveryRecords: reasons.map((reason, i) => ({ sessionId: `s${i}`, category: "discovery_unknown", reason,
        observedAt: "2026-01-01T00:00:00Z", path: "private/path", error: "private original" })), nextOffset: null,
    } });
    const allowed = project(safe);
    expect(allowed.pipeline!.discoveryRecords.map(row => row.reason)).toEqual(safe);
    expect(allowed.pipeline!.discoveryDetailsComplete).toBe(true);
    const rejected = project([...safe, "private_source_secret", "__proto__", "constructor", ["native_source_missing"], null]);
    expect(rejected.pipeline!.discoveryRecords.slice(safe.length).every(row => row.reason === "discovery_issue_unclassified")).toBe(true);
    expect(rejected.pipeline!.discoveryDetailsComplete).toBe(false);
    expect(project(["native_source_discovery_failed"]).pipeline!.discoveryDetailsComplete).toBe(false);
    expect(JSON.stringify([allowed, rejected])).not.toMatch(/private|secret|original|__proto__|constructor/);
    expect(kv.store).toEqual(before);
  });
  it("retains an unbound user message as an unresolved capture without exposing its text", async () => {
    const kv = mockKV(), row = session("unbound-user");
    Object.assign(row.codexNativeCapture!, { status: "unknown", issue: "message_without_turn_context" });
    await kv.set(KV.sessions, row.id, row);
    const before = structuredClone(kv.store);
    const report = await readCodexSourceStatus(kv as never, "mine");
    expect(report.status).toBe("attention");
    expect(report.issues).toContainEqual(expect.objectContaining({ sessionId: row.id,
      category: "capture_unknown", reason: "message_without_turn_context" }));
    expect(kv.store).toEqual(before);
  });
  it("reports exact numeric read budgets without private values or guessing a legacy reason", async () => {
    const kv = mockKV(), row = session("budget-stop");
    const usage = { physicalBytes: 10942208, decodedBytes: 0, elapsedMilliseconds: 30003,
      maxPhysicalBytes: 8589934592, maxDecodedBytes: 8589934592, maxMilliseconds: 30000, maxWindowBytes: 134217728 };
    Object.assign(row.codexNativeCapture!, { status: "unknown", issue: "native_source_read_budget_exceeded",
      readBudgetReason: "elapsed_time", readBudget: { ...usage, privatePath: "private/source" } });
    await kv.set(KV.sessions, row.id, row); const before = structuredClone(kv.store);
    const report = await readCodexSourceStatus(kv as never, "mine");
    expect(report.issues[0].readBudget).toEqual({ ...usage, reason: "elapsed_time" });
    expect(JSON.stringify(report)).not.toContain("private"); expect(kv.store).toEqual(before);
    delete row.codexNativeCapture!.readBudgetReason;
    expect((await readCodexSourceStatus(kv as never, "mine")).issues[0].readBudget).toEqual(usage);
    row.codexNativeCapture!.readBudgetReason = "private/source" as never;
    expect((await readCodexSourceStatus(kv as never, "mine")).issues[0].readBudget).toEqual(usage);
    for (const value of [-1, "private/source", Number.NaN, Number.POSITIVE_INFINITY]) {
      row.codexNativeCapture!.readBudget = { ...usage, physicalBytes: value } as never;
      const invalid = await readCodexSourceStatus(kv as never, "mine");
      expect(invalid.status).toBe("attention"); expect(invalid.issues[0].readBudget).toBeUndefined();
      expect(JSON.stringify(invalid)).not.toContain("private");
    }
  });
  it("exposes only validated cursor rejection metadata and preserves the warning and canonical state", async () => {
    const kv = mockKV(), row = session("cursor-stop");
    row.codexNativeCapture!.status = "reconcile_required";
    row.codexNativeCapture!.issue = "native_source_cursor_invalid";
    row.codexNativeCapture!.cursorDiagnostic = { reason: "file_identity", snapshotBytes: 4096,
      expectedDigest: "a".repeat(64), observedDigest: "b".repeat(64), privatePath: "private/source", original: "private text" } as never;
    await kv.set(KV.sessions, row.id, row); const before = structuredClone(kv.store);
    const report = await readCodexSourceStatus(kv as never, "mine");
    expect(report).toMatchObject({ status: "attention", uniqueSessionCount: 1 });
    expect(report.issues[0].cursorDiagnostic).toEqual({ reason: "file_identity", snapshotBytes: 4096,
      expectedDigest: "a".repeat(64), observedDigest: "b".repeat(64) });
    expect(JSON.stringify(report)).not.toContain("private"); expect(kv.store).toEqual(before);
    for (const patch of [{ reason: "private/source" }, { snapshotBytes: -1 }, { expectedDigest: "private original" }, { observedDigest: undefined }, { expectedDigest: ["a".repeat(64)] }]) {
      await kv.set(KV.sessions, row.id, { ...row, codexNativeCapture: { ...row.codexNativeCapture,
        cursorDiagnostic: { ...row.codexNativeCapture!.cursorDiagnostic, ...patch } } });
      const invalid = await readCodexSourceStatus(kv as never, "mine");
      expect(invalid.status).toBe("attention"); expect(invalid.issues[0].cursorDiagnostic).toBeUndefined();
      expect(JSON.stringify(invalid)).not.toContain("private");
    }
  });
  it("reports unsupported record type and boundary without source text or private paths", async () => {
    const kv = mockKV(), row = session("schema-stop");
    row.codexNativeCapture!.status = "unknown"; row.codexNativeCapture!.issue = "unsupported_response_type";
    row.codexNativeCapture!.recordDiagnostic = { ordinal: 12, byteOffset: 4096, recordType: "response_item", payloadType: "future_type", itemType: "private/path" };
    await kv.set(KV.sessions, row.id, row); const before = structuredClone(kv.store);
    const report = await readCodexSourceStatus(kv as never, "mine");
    expect(report.issues[0]).toMatchObject({ reason: "unsupported_response_type", record: { ordinal: 12, byteOffset: 4096, payloadType: "future_type" }, action: "update_adapter_and_retry_saved_cursor" });
    expect(JSON.stringify(report)).not.toContain("private/path"); expect(kv.store).toEqual(before);
  });
  it.each(["native_source_read_budget_exceeded", "native_capture_correspondence_changed", "native_observation_too_large"])("retains the precise capture reason %s", async issue => {
    const kv = mockKV(), row = session("precise");
    row.codexNativeCapture!.status = "unknown"; row.codexNativeCapture!.issue = issue;
    await kv.set(KV.sessions, row.id, row);
    expect((await readCodexSourceStatus(kv as never, "mine")).issues).toContainEqual(expect.objectContaining({ reason: issue }));
  });
  it("counts a stored source error and its failed RPC wrapper at the same time as one event", async () => {
    const kv = mockKV(), failed = session("same-event");
    failed.codexNativeCapture!.status = "unknown"; failed.codexNativeCapture!.issue = "native_source_read_failed";
    failed.codexNativeCapture!.lastFailure = { reason: "native_capture_rpc_failed", observedAt: failed.codexNativeCapture!.checkedAt! };
    await kv.set(KV.sessions, failed.id, failed);
    expect(await readCodexSourceStatus(kv as never, "mine")).toMatchObject({ uniqueSessionCount: 1, uniqueEventCount: 1,
      issueCount: 2, components: { unknownSessions: 1, failureSessions: 1 } });
    delete failed.codexNativeCapture!.checkedAt;
    expect((await readCodexSourceStatus(kv as never, "mine")).uniqueEventCount).toBeNull();
  });

  it("keeps closed 9+1+5 out of ordinary reporting and preserves explicit exact history", async () => {
    const kv = mockKV();
    for (let i = 0; i < 9; i++) await closed(kv, `reviewed-${i}`);
    const holder = session("held");
    holder.codexNativeCapture!.version = 2;
    holder.codexNativeCapture!.sourceHolds = [{ sessionId: holder.id, turnId: "held-turn", itemId: "held-item",
      ordinal: 1, byteOffset: 0, completionOrdinal: 2, completionByteOffset: 1, reason: "unmatched_user_display",
      recordDigest: "a".repeat(64), textDigest: "b".repeat(64), completionDigest: "c".repeat(64) }];
    await kv.set(KV.sessions, holder.id, holder);
    for (let i = 0; i < 5; i++) {
      const row = session(`archived-${i}`);
      row.codexNativeCapture!.status = "unknown"; row.codexNativeCapture!.issue = "native_source_missing";
      await kv.set(KV.sessions, row.id, row); await archive(kv, { kind: "session", id: row.id });
    }
    const before = structuredClone(kv.store);
    const report = await readCodexSourceStatus(kv as never, "mine");
    expect(report).toMatchObject({ readOnly: true, status: "checking", complete: true, uniqueSessionCount: 0, issueCount: 0, issues: [] });
    expect(report).not.toHaveProperty("history");
    expect(JSON.stringify(report)).not.toMatch(/private|reviewed|legacy|archived|sourceHolds/);
    const historical = await readCodexSourceStatus(kv as never, "mine", { includeHistory: true });
    expect(historical.history).toMatchObject({ archivedUnavailableSessions: 5, approvedSourceHolds: 1 });
    expect(historical.history?.reviewedLegacy).toHaveLength(9);
    expect(kv.store).toEqual(before);
  });
  it("keeps ordinary enrichment closed but reopens a changed source fingerprint or exact restored target", async () => {
    const kv = mockKV(), observation = await closed(kv, "reviewed");
    observation.importance = 10; observation.facts = ["normal enrichment"]; observation.concepts = ["normal"];
    expect((await readCodexSourceStatus(kv as never, "mine")).status).toBe("checking");
    observation.narrative = "new relevant original";
    expect((await readCodexSourceStatus(kv as never, "mine")).issues[0]).toMatchObject({ reason: "unresolved_capture_correspondence_changed" });
    observation.narrative = "private original content";
    const request = { project: "p", target: { kind: "observation" as const, sessionId: "reviewed", id: observation.id }, action: "restore" as const };
    const preview = await changeArchiveState(kv as never, request);
    await changeArchiveState(kv as never, { ...request, dryRun: false, expectedDigest: preview.expectedDigest,
      expectedRevision: preview.expectedRevision, reason: "Explicit historical review" });
    expect((await readCodexSourceStatus(kv as never, "mine")).issues[0]).toMatchObject({ reason: "unresolved_capture_requires_review" });
  });
  it("reports only new errors in mixed history, counts overlapping categories as one target, and pages distinct issues", async () => {
    const kv = mockKV(); await closed(kv, "closed");
    const failed = session("failed");
    failed.codexNativeCapture!.status = "unknown"; failed.codexNativeCapture!.issue = "native_capture_rpc_failed";
    await kv.set(KV.sessions, failed.id, failed);
    const report = await readCodexSourceStatus(kv as never, "mine", { limit: 1 });
    expect(report).toMatchObject({ components: { unknownSessions: 1, reconciliationSessions: 0, failureSessions: 1 },
      uniqueSessionCount: 1, uniqueEventCount: 1, issueCount: 2, nextOffset: 1, status: "attention" });
    const next = await readCodexSourceStatus(kv as never, "mine", { limit: 1, offset: 1 });
    expect(next.nextOffset).toBeNull();
    expect(next.issues[0].category).not.toBe(report.issues[0].category);
    expect(JSON.stringify([report, next])).not.toContain("private");
  });
  it("keeps absent-source history closed while showing a new source read failure on that exact target", async () => {
    const kv = mockKV(), row = session("archived");
    row.codexNativeCapture!.status = "unknown"; row.codexNativeCapture!.issue = "native_source_missing";
    await kv.set(KV.sessions, row.id, row); await archive(kv, { kind: "session", id: row.id });
    expect((await readCodexSourceStatus(kv as never, "mine")).issueCount).toBe(0);
    row.codexNativeCapture!.issue = "native_source_read_failed";
    expect((await readCodexSourceStatus(kv as never, "mine")).issues[0].reason).toBe("native_source_read_failed");
  });
  it("returns unavailable with unknown counts on archive failures or pending verification without leaking originals", async () => {
    const kv = mockKV(); await closed(kv, "reviewed");
    vi.spyOn(kv, "list").mockRejectedValueOnce(Error("private archive path"));
    expect(await readCodexSourceStatus(kv as never, "mine")).toMatchObject({ status: "unavailable", complete: false,
      components: null, uniqueSessionCount: null, issueCount: null, issues: [] });
    const rows = await kv.list<Record<string, unknown>>(KV.archiveStates);
    rows[0].importPendingDigest = "a".repeat(64);
    expect(await readCodexSourceStatus(kv as never, "mine")).toMatchObject({ status: "unavailable", complete: false });
  });
  it("does not treat a foreign owner or ambient capture as current work", async () => {
    const kv = mockKV();
    for (const extra of [{ agentId: "foreign" }, { captureExcluded: true, captureExclusionReason: "codex_internal_prompt" }]) {
      const row = session("outside", extra); row.codexNativeCapture!.status = "unknown";
      await kv.set(KV.sessions, row.id, row);
      expect((await readCodexSourceStatus(kv as never, "mine")).uniqueSessionCount).toBe(0);
    }
    await expect(readCodexSourceStatus(kv as never, "mine", { project: "*" })).rejects.toThrow("Invalid capture status selection");
  });
});


describe("bounded final-message conflict diagnostics", () => {
  it.each(["conflicting_final_message_identity", "conflicting_final_item_identity", "completion_without_matching_final_message",
    "previous_turn_has_unmatched_message_mirrors", "completion_has_unmatched_message_mirrors"])("preserves the non-sensitive reason %s", async reason => {
    const kv = mockKV(), row = session("citation-conflict");
    Object.assign(row.codexNativeCapture!, { status: "unknown", issue: reason,
      recordDiagnostic: { ordinal: 8, byteOffset: 1024, recordType: "response_item", payloadType: "message" } });
    await kv.set(KV.sessions, row.id, row); const before = structuredClone(kv.store);
    const result = await readCodexSourceStatus(kv as never, "mine");
    expect(result.issues[0]).toMatchObject({ reason, record: { ordinal: 8, byteOffset: 1024 }, action: "update_adapter_and_retry_saved_cursor" });
    expect(JSON.stringify(result)).not.toContain("private/path"); expect(kv.store).toEqual(before);
  });
});
