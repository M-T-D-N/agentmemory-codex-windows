import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { setImmediate as immediate } from "node:timers/promises";
import { createNativeDispatchBudget, validateNativeFixture, NativeDispatchBudgetError } from "../verification/native-dispatch-budget.mjs";
import { runNativeCaptureE2e, verifyNaturalCycleProof } from "../verification/native-capture-e2e.mjs";
import { naturalProof } from "./fixtures/natural-cycle-synthetic.mjs";

const limits = { capture: 9, discover: 10, drain: 10, status: 64, graph: 8, search: 1 };
function config() {
  const fixture = { isolationRoot: "X:/synthetic/tasks/native-01", installRoot: "X:/synthetic/tasks/native-01/install", workspaceRoot: "X:/synthetic/tasks/native-01/workspace", sourceRoot: "X:/synthetic/tasks/native-01/install/home/.codex", project: "native-fixture", sessionId: "synthetic-native-session", query: "SYNTHETIC_QUERY_MARKER", apiUrl: "http://127.0.0.1:12651/agentmemory/", engineUrl: "ws://127.0.0.1:58674/", sourceCommit: "1".repeat(40), releaseManifestHash: "2".repeat(64), runtime: "r100", ownerSid: "S-1-5-21-1001", installNonce: "3".repeat(32), workerPid: 1234, workerCreationFiletime: "134000000000000001" };
  return { fixture, observed: structuredClone(fixture), allowedRoot: "X:/synthetic/tasks", forbiddenRoots: ["X:/operating"], limits: { ...limits }, deadlineMs: 100 };
}
function harness(options = {}) {
  const cfg = options.config ?? config(), calls = [], records = [], time = { tick: 0 }, timers = new Map(); let next = 1, reads = 0;
  const dependencies = {
    now() { reads++; if (options.clockThrows && reads > 1) throw Error("RAW_SECRET_SENTINEL"); return time.tick; },
    schedule(fn, delay) { if (options.scheduleThrows) throw Error("RAW_SECRET_SENTINEL"); const id = next++; timers.set(id, { fn, at: time.tick + delay }); return id; },
    cancel(id) { if (options.cancelThrows) throw Error("RAW_SECRET_SENTINEL"); timers.delete(id); },
    record(event) { records.push(event); return options.record ? options.record(event, time) : true; },
    trigger(id, payload, opts) { calls.push({ id, payload, opts }); return options.trigger ? options.trigger(id, payload, opts) : { value: true }; },
    request(route, payload, opts) { calls.push({ route, payload, opts }); return options.request ? options.request(route, payload, opts) : { status: 200 }; },
  };
  const boundary = createNativeDispatchBudget(cfg, dependencies);
  return { boundary, cfg, calls, records, time, timers, advance(ms) { time.tick += ms; for (const [id, job] of [...timers]) if (job.at <= time.tick) { timers.delete(id); job.fn(); } } };
}
const scope = cfg => ({ fixture: cfg.fixture, observed: cfg.observed, allowedRoot: cfg.allowedRoot, forbiddenRoots: cfg.forbiddenRoots });
const capture = fixture => ({ project: fixture.project, sessionId: fixture.sessionId });
const search = fixture => ({ project: fixture.project, query: fixture.query, format: "full", limit: 10, trackAccess: false });
const graph = fixture => ({ project: fixture.project, startNodeId: "node_synthetic", maxDepth: 1, limit: 20 });
const checkedError = error => error instanceof NativeDispatchBudgetError && /^native_dispatch_budget:[a-z_]+$/.test(error.message) && !JSON.stringify(error).includes("RAW_SECRET_SENTINEL");
function call(h, kind) {
  if (kind === "capture") return h.boundary.trigger("mem::codex-source-capture", capture(h.cfg.fixture));
  if (kind === "discover" || kind === "drain") return h.boundary.trigger("mem::codex-source-" + kind, {});
  return h.boundary.request(kind === "status" ? "status?nativeLimit=100" : kind === "graph" ? "graph/query" : "search", kind === "status" ? undefined : kind === "graph" ? graph(h.cfg.fixture) : search(h.cfg.fixture));
}

test("strict fixture accepts exact pinned binding but proves no physical ownership", () => {
  const h = harness(); assert.equal(validateNativeFixture(scope(h.cfg)).project, h.cfg.fixture.project);
  assert.equal(h.boundary.snapshot().physicalOwnershipProven, false);
  assert.equal(h.boundary.snapshot().workerSchedulerModelRequestsBounded, false);
  assert.equal(h.boundary.snapshot().memoryOnly, true); assert.equal(h.calls.length, 0);
});
for (const key of ["project", "sessionId", "query", "sourceCommit", "releaseManifestHash", "runtime", "ownerSid", "installNonce", "workerPid", "workerCreationFiletime", "sourceRoot", "workspaceRoot", "installRoot", "apiUrl", "engineUrl"]) {
  test("reject observed mismatch " + key + " before dispatch", () => {
    const cfg = config(); cfg.observed[key] = key === "workerPid" ? 999 : key.endsWith("Root") ? "X:/foreign" : "WRONG";
    assert.throws(() => harness({ config: cfg }), checkedError);
  });
}
for (const [name, edit] of [
  ["wildcard", c => { c.fixture.project = "*"; }], ["whitespace", c => { c.fixture.sessionId += " "; }],
  ["private-extra", c => { c.fixture.raw = "RAW_SECRET_SENTINEL"; }],
  ["source-outside", c => { c.fixture.sourceRoot = "X:/foreign/.codex"; }],
  ["dotdot", c => { c.fixture.installRoot = "X:/synthetic/tasks/native-01/../install"; }],
  ["workspace-overlap", c => { c.fixture.workspaceRoot = c.fixture.installRoot + "/workspace"; }],
  ["forbidden-root", c => { c.forbiddenRoots = ["X:/synthetic/tasks/native-01/install"]; }],
  ["forbidden-descendant", c => { c.forbiddenRoots = ["X:/synthetic/tasks/native-01/other/operating"]; }],
  ["sparse-forbidden", c => { c.forbiddenRoots = Array(1); }],
  ["hash-array-coercion", c => { c.fixture.sourceCommit = ["1".repeat(40)]; }],
  ["localhost", c => { c.fixture.apiUrl = "http://localhost:12651/agentmemory/"; }],
  ["off-host", c => { c.fixture.apiUrl = "http://192.0.2.1:12651/agentmemory/"; }],
  ["credentials", c => { c.fixture.apiUrl = "http://user:RAW_SECRET_SENTINEL@127.0.0.1:12651/agentmemory/"; }],
  ["query-url", c => { c.fixture.apiUrl += "?x=1"; }],
  ["encoded-path", c => { c.fixture.apiUrl = "http://127.0.0.1:12651/%61gentmemory/"; }],
  ["wrong-engine-protocol", c => { c.fixture.engineUrl = "http://127.0.0.1:58674/"; }],
  ["same-port", c => { c.fixture.engineUrl = "ws://127.0.0.1:12651/"; }],
]) test("strict fixture rejects " + name, () => { const cfg = config(); edit(cfg); assert.throws(() => harness({ config: cfg }), checkedError); });
test("fixture getter is rejected without reading it", () => {
  const cfg = config(); let read = 0; Object.defineProperty(cfg.fixture, "ownerSid", { enumerable: true, get() { read++; throw Error("RAW_SECRET_SENTINEL"); } });
  assert.throws(() => validateNativeFixture(scope(cfg)), checkedError); assert.equal(read, 0);
});
for (const kind of Object.keys(limits)) test("exact " + kind + " limit then excess dispatch zero", async () => {
  const cfg = config(), cap = kind === "search" ? 1 : 2; cfg.limits[kind] = cap; const h = harness({ config: cfg });
  for (let i = 0; i < cap; i++) await call(h, kind);
  assert.equal(h.boundary.snapshot().counts[kind], cap); assert.equal(h.calls.length, cap);
  await assert.rejects(async () => call(h, kind), checkedError);
  assert.equal(h.calls.length, cap); assert.equal(h.boundary.snapshot().counts[kind], cap);
  await assert.rejects(async () => call(h, "status"), checkedError); assert.equal(h.calls.length, cap);
});
test("zero limit rejects before callback and does not reserve a call", async () => {
  const cfg = config(); cfg.limits.capture = 0; const h = harness({ config: cfg });
  await assert.rejects(async () => call(h, "capture"), checkedError); assert.equal(h.calls.length, 0); assert.equal(h.boundary.snapshot().counts.capture, 0);
});
for (const invalid of [true, "1", -1, NaN, Infinity, 10]) test("invalid capture ceiling " + String(invalid), () => {
  const cfg = config(); cfg.limits.capture = invalid; assert.throws(() => harness({ config: cfg }), checkedError);
});
for (const invalid of [0, -1, Infinity, NaN, 0.5, 600001]) test("invalid deadline " + String(invalid), () => {
  const cfg = config(); cfg.deadlineMs = invalid; assert.throws(() => harness({ config: cfg }), checkedError);
});
for (const [name, action] of [
  ["other-capture-project", h => h.boundary.trigger("mem::codex-source-capture", { ...capture(h.cfg.fixture), project: "foreign" })],
  ["other-capture-session", h => h.boundary.trigger("mem::codex-source-capture", { ...capture(h.cfg.fixture), sessionId: "foreign" })],
  ["capture-extra", h => h.boundary.trigger("mem::codex-source-capture", { ...capture(h.cfg.fixture), force: true })],
  ["targeted-global-discover-not-supported", h => h.boundary.trigger("mem::codex-source-discover", { project: h.cfg.fixture.project })],
  ["unsupported-trigger", h => h.boundary.trigger("state::list", { scope: "mem:sessions" })],
  ["full-url-request", h => h.boundary.request("http://127.0.0.1:3111/agentmemory/status")],
  ["status-post", h => h.boundary.request("status?nativeLimit=100", {})],
  ["search-other-target", h => h.boundary.request("search", { ...search(h.cfg.fixture), project: "foreign" })],
  ["search-access-tracking", h => h.boundary.request("search", { ...search(h.cfg.fixture), trackAccess: true })],
  ["graph-discovery-other-project", h => h.boundary.request("graph/query", { project: "foreign", offset: 0, limit: 500 })],
  ["graph-discovery-fraction", h => h.boundary.request("graph/query", { project: h.cfg.fixture.project, offset: 0.5, limit: 500 })],
  ["graph-discovery-over-budget", h => h.boundary.request("graph/query", { project: h.cfg.fixture.project, offset: 4000, limit: 500 })],
  ["graph-discovery-mixed", h => h.boundary.request("graph/query", { ...graph(h.cfg.fixture), offset: 0 })],
  ["graph-other-target", h => h.boundary.request("graph/query", { ...graph(h.cfg.fixture), project: "foreign" })],
  ["graph-too-deep", h => h.boundary.request("graph/query", { ...graph(h.cfg.fixture), maxDepth: 2 })],
  ["graph-unbounded", h => h.boundary.request("graph/query", { ...graph(h.cfg.fixture), limit: 21 })],
  ["graph-id-path", h => h.boundary.request("graph/query", { ...graph(h.cfg.fixture), startNodeId: "X:/RAW_SECRET_SENTINEL" })],
  ["override-options", h => h.boundary.request("status?nativeLimit=100", undefined, { redirect: "follow" })],
  ["fake-signal", h => h.boundary.request("status?nativeLimit=100", undefined, { signal: { aborted: false } })],
]) test("payload/options refusal " + name + " dispatch zero", async () => { const h = harness(); await assert.rejects(async () => action(h), checkedError); assert.equal(h.calls.length, 0); });
test("payload/config mutation cannot rebind an admitted call", async () => {
  const cfg = config(), payload = capture(cfg.fixture), h = harness({ config: cfg });
  const p = h.boundary.trigger("mem::codex-source-capture", payload); payload.sessionId = "foreign"; cfg.limits.capture = 0; cfg.fixture.project = "foreign";
  await p; assert.equal(h.calls[0].payload.sessionId, "synthetic-native-session"); assert.equal(h.calls[0].payload.project, "native-fixture"); assert(Object.isFrozen(h.calls[0].payload)); assert.equal(h.boundary.snapshot().limits.capture, 9);
});
test("deadline equality rejects before callback", async () => {
  const h = harness(); h.advance(100); await assert.rejects(async () => call(h, "capture"), checkedError); assert.equal(h.calls.length, 0); assert.equal(h.boundary.snapshot().counts.capture, 0);
});
test("record time can exhaust deadline after reservation without dispatch", async () => {
  const h = harness({ record(event, time) { if (event.phase === "reserved") time.tick = 100; return true; } });
  await assert.rejects(async () => call(h, "capture"), checkedError); assert.equal(h.calls.length, 0); assert.equal(h.boundary.snapshot().counts.capture, 1);
});
test("record-time external abort after authorization cannot dispatch", async () => {
  const c = new AbortController(), h = harness({ record(event) { if (event.phase === "dispatch_authorized") c.abort("RAW_SECRET_SENTINEL"); return true; } });
  await assert.rejects(h.boundary.trigger("mem::codex-source-capture", capture(h.cfg.fixture), { signal: c.signal }), checkedError); assert.equal(h.calls.length, 0); assert.equal(h.boundary.snapshot().counts.capture, 1);
});
test("callback failure spends budget and cannot be retried or leak errors", async () => {
  const h = harness({ trigger() { throw Error("RAW_SECRET_SENTINEL"); } });
  await assert.rejects(async () => call(h, "capture"), checkedError); assert.equal(h.calls.length, 1); assert.equal(h.boundary.snapshot().counts.capture, 1); assert.equal(h.boundary.snapshot().state, "UNKNOWN");
  await assert.rejects(async () => call(h, "capture"), checkedError); assert.equal(h.calls.length, 1); assert(!JSON.stringify(h.boundary.snapshot()).includes("RAW_SECRET_SENTINEL"));
});
test("in-flight deadline rejects, requests cancellation, preserves UNKNOWN after late success", async () => {
  let finish; const h = harness({ trigger() { return new Promise(resolve => { finish = resolve; }); } });
  const pending = call(h, "capture"); await immediate(); h.advance(100); await assert.rejects(pending, checkedError);
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].opts.signal.aborted, true); assert.equal(h.boundary.snapshot().remoteMayContinue, true); assert.equal(h.boundary.snapshot().state, "UNKNOWN");
  finish({ late: true }); await immediate(); assert.equal(h.boundary.snapshot().state, "UNKNOWN"); assert.equal(h.boundary.snapshot().counts.capture, 1); assert.equal(h.boundary.snapshot().remoteCompletionConfirmed, false);
});
test("external signal before admission has zero callbacks", async () => {
  const c = new AbortController(); c.abort("RAW_SECRET_SENTINEL"); const h = harness();
  await assert.rejects(h.boundary.trigger("mem::codex-source-capture", capture(h.cfg.fixture), { signal: c.signal }), checkedError); assert.equal(h.calls.length, 0); assert.equal(h.boundary.snapshot().counts.capture, 0);
});
test("concurrent dispatch refuses second and leaves first remote work UNKNOWN", async () => {
  const h = harness({ trigger() { return new Promise(() => {}); } }); const p = call(h, "capture").then(() => false, checkedError); await immediate();
  await assert.rejects(async () => call(h, "status"), checkedError); assert.equal(await p, true); assert.equal(h.calls.length, 1); assert.equal(h.boundary.snapshot().counts.status, 0); assert.equal(h.boundary.snapshot().state, "UNKNOWN");
});
for (const mode of ["throw", "false", "promise"]) test("unacknowledged pre-dispatch evidence " + mode + " prevents callback", async () => {
  const h = harness({ record() { if (mode === "throw") throw Error("RAW_SECRET_SENTINEL"); if (mode === "promise") return Promise.resolve(true); return false; } });
  await assert.rejects(async () => call(h, "capture"), checkedError); assert.equal(h.calls.length, 0); assert.equal(h.boundary.snapshot().counts.capture, 1); assert(h.boundary.snapshot().events.some(e => e.phase === "recording_failed"));
});
test("post-callback recording failure preserves known callback event and refuses success", async () => {
  const h = harness({ record(e) { return e.phase !== "callback_resolved"; } });
  await assert.rejects(async () => call(h, "capture"), checkedError); assert.equal(h.calls.length, 1); assert.equal(h.boundary.snapshot().state, "UNKNOWN"); assert(h.boundary.snapshot().events.some(e => e.phase === "callback_resolved"));
});
test("recording work past deadline cannot accept callback result", async () => {
  const h = harness({ record(e, time) { if (e.phase === "callback_resolved") time.tick = 100; return true; } }); await assert.rejects(async () => call(h, "capture"), checkedError); assert.equal(h.boundary.snapshot().state, "UNKNOWN");
});
test("timer setup failure has zero dispatch and keeps reservation", async () => {
  const h = harness({ scheduleThrows: true }); await assert.rejects(async () => call(h, "capture"), checkedError); assert.equal(h.calls.length, 0); assert.equal(h.boundary.snapshot().counts.capture, 1);
});
test("timer cleanup failure cannot turn into success", async () => {
  const h = harness({ cancelThrows: true }); await assert.rejects(async () => call(h, "capture"), checkedError); assert.equal(h.calls.length, 1); assert.equal(h.boundary.snapshot().state, "UNKNOWN");
});
for (const mode of ["backwards", "throws"]) test("invalid clock " + mode + " prevents callback", async () => {
  const h = harness({ clockThrows: mode === "throws" }); if (mode === "backwards") h.time.tick = -1;
  await assert.rejects(async () => call(h, "capture"), checkedError); assert.equal(h.calls.length, 0);
});
test("stopped instance has no reset and never dispatches", async () => {
  const h = harness(); h.boundary.stop(); await assert.rejects(async () => call(h, "capture"), checkedError); assert.equal(h.calls.length, 0); assert.equal(h.boundary.reset, undefined); assert.equal(Object.isFrozen(h.boundary.snapshot()), true);
});

function nativeScenario(options = {}) {
  const cfg = config(); cfg.deadlineMs = 10000;
  const narrative = "Synthetic native fixture text", target = { project: cfg.fixture.project, sessionId: cfg.fixture.sessionId, observationId: "obs_synthetic", sourceKey: "source_synthetic", query: cfg.fixture.query, narrativeDigest: createHash("sha256").update(JSON.stringify(narrative)).digest("hex") };
  let statusCalls = 0, naturalStartedAt; const saved = [];
  const h = harness({ config: cfg, trigger(id) {
    if (options.hang && id.endsWith("capture")) return new Promise(() => {});
    if (id.endsWith("capture")) return { sessionId: options.badCapture ? "wrong" : target.sessionId, status: "caught_up", bytesReadThrough: 10, snapshotBytes: 10, issue: null, sourceHoldCount: 0, unresolvedCaptureCount: 0, indexPending: false, inserted: 0, captured: 0 };
    if (id.endsWith("discover")) {
      if (options.discoveryThrows) throw Error("synthetic discovery transport failure");
      if (options.hangDiscovery) return new Promise(() => {});
      return options.discovery ?? { unknown: 0, failures: [], reconcileRequired: 0, reconciliation: [], cycleComplete: true };
    }
    return options.drain ?? { unknown: 0, failures: [], captureUnknown: 0, requiresReconciliation: 0, graphFailures: 0, discovery: { disabled: false, unknown: 0, reconcileRequired: 0, failures: [] }, captureCycleComplete: true };
  }, request(route) {
    if (route.startsWith("status")) {
      statusCalls++; naturalStartedAt ??= new Date().toISOString();
      if (options.profile && statusCalls >= 3 && options.discoveryThrows) throw Error("synthetic discovery transport failure");
      if (options.profile && statusCalls >= 3 && options.hangDiscovery) return new Promise(() => {});
      const discovery = options.discovery ?? { unknown: 0, failures: [], reconcileRequired: 0, reconciliation: [], cycleComplete: true };
      const drain = options.drain ?? { unknown: 0, failures: [], captureUnknown: 0, requiresReconciliation: 0, graphFailures: 0, discovery: { unknown: 0, reconcileRequired: 0, failures: [] }, captureCycleComplete: true };
      const naturalCycles = { version: 1, workerStartedAt: "2026-01-01T00:00:00Z", sequence: { discovery: statusCalls > 1 ? 1 : 0, capture: statusCalls > 1 ? 1 : 0 }, proofs: statusCalls > 1 ? [naturalProof("discovery", discovery, { startedAt: naturalStartedAt }), naturalProof("capture", drain, { startedAt: naturalStartedAt })] : [] };
      options.editNaturalCycles?.(naturalCycles,statusCalls);
      return { status: 200, body: { problems: options.problems ?? [], nativeCapture: { naturalCycles, issueCount: options.issueCount ?? 0, batch: { workerStartedAt: options.workerChange && statusCalls > 1 || options.workerChangeAt && statusCalls >= options.workerChangeAt ? "2099-01-01T00:00:00Z" : "2026-01-01T00:00:00Z", freshness: "current", cycleComplete: true, observedAt: new Date(Date.now() + 1000).toISOString() } } } };
    }
    if (route === "search") return { status: 200, body: { results: options.badSearch ? [] : [{ project: target.project, sessionId: target.sessionId, observation: { id: target.observationId, project: target.project, sessionId: target.sessionId, codexSource: { key: options.badSourceKey ? "wrong-source" : target.sourceKey }, narrative: options.badNarrative ? "changed text" : narrative } }] } };
    return { status: 200, body: { nodes: [{ id: "node_synthetic" }] } };
  } });
  const run = () => runNativeCaptureE2e({ profile: options.profile, target: options.emptyTarget ? {} : target, identity: { sourceCommit: cfg.fixture.sourceCommit, runtime: cfg.fixture.runtime, runtimeHash: "4".repeat(64), ...options.identity }, trigger: h.boundary.trigger, request: h.boundary.request, deadlineMs: options.coreTimeout ? 200 : 10000,
    verifyAdditional: options.noQualification ? undefined : async () => { if (options.badQualification) throw Error("synthetic qualification refusal"); const response = await h.boundary.request("graph/query", graph(cfg.fixture)); assert.equal(response.body.nodes[0].id, "node_synthetic"); return options.qualificationResult ? options.qualificationResult(target) : { synthetic_only: true, preserved: 1 }; },
    save: async record => { saved.push(structuredClone(record)); return options.badAcknowledgment ? { executionId: "wrong", resultHash: "a".repeat(64) } : { executionId: record.executionId, resultHash: "a".repeat(64) }; } });
  return { h, target, run, saved };
}
test("eight prelude captures and original genuine seven-stage code share one cumulative budget", async () => {
  const s = nativeScenario(); for (let n = 0; n < 8; n++) await s.h.boundary.trigger("mem::codex-source-capture", capture(s.h.cfg.fixture));
  const record = await s.run(); assert.equal(record.success, true);
  assert.deepEqual(Object.keys(record.stages), ["worker-start", "capture", "discovery", "drain", "search", "status", "qualification"]); assert(Object.values(record.stages).every(x => x.status === "passed"));
  assert.equal(s.h.boundary.snapshot().counts.capture, 9); assert.equal(s.h.boundary.snapshot().counts.discover, 1); assert.equal(s.h.boundary.snapshot().counts.drain, 1); assert.equal(s.h.boundary.snapshot().counts.search, 1); assert.equal(s.h.boundary.snapshot().counts.graph, 1);
  assert.equal(s.saved.length, 1); assert.equal(s.saved[0].storageState, "unconfirmed"); const count = s.h.calls.length;
  await assert.rejects(async () => call(s.h, "capture"), checkedError); assert.equal(s.h.calls.length, count); assert.equal(s.h.boundary.snapshot().counts.capture, 9);
});
for (const [option, stage] of [["badCapture", "capture"], ["workerChange", "capture"], ["badSearch", "search"], ["badQualification", "qualification"]]) test("original seven-stage refusal preserved: " + option, async () => {
  const s = nativeScenario({ [option]: true }); let failed;
  try { await s.run(); } catch (error) { failed = error; s.h.boundary.stop(); }
  assert(failed); assert.equal(failed.result.success, false); assert.equal(failed.result.failedStage, stage); assert.equal(s.saved.length, 1); assert.equal(s.saved[0].success, false);
  const count = s.h.calls.length; await assert.rejects(async () => call(s.h, "status"), checkedError); assert.equal(s.h.calls.length, count);
});
test("original core timeout evidence and remote cancellation UNKNOWN are preserved", async () => {
  const s = nativeScenario({ hang: true, coreTimeout: true }); let failed;
  try { await s.run(); } catch (error) { failed = error; s.h.boundary.stop(); }
  assert(failed); assert.equal(failed.result.success, false); assert.match(failed.result.remoteCancellation, /unconfirmed/); assert.equal(s.h.boundary.snapshot().state, "UNKNOWN"); assert.equal(s.h.boundary.snapshot().remoteCompletionConfirmed, false); assert.equal(s.h.boundary.snapshot().remoteMayContinue, true); assert.equal(s.h.boundary.snapshot().counts.capture, 1); assert.equal(s.saved.length, 1);
});

test("scoped discovery and ID rechecks spend the same eight graph calls", async () => {
  const h = harness();
  for (let i = 0; i < 8; i++) {
    const request = i % 2 ? graph(h.cfg.fixture) : { project: h.cfg.fixture.project, offset: i * 500, limit: 500 };
    await h.boundary.request("graph/query", request);
  }
  await assert.rejects(async () => h.boundary.request("graph/query", graph(h.cfg.fixture)), /budget_exceeded/);
  assert.equal(h.boundary.snapshot().counts.graph, 8);
});

const scopedProfile = "native-target-with-pretransition-holds-v1";
const scopedGraph = target => ({ freshGraph: { status: "verified-extraction", sourceId: target.observationId,
  sourceKey: target.sourceKey, nodes: ["node_synthetic"], graphEpoch: "generation:synthetic", graphRevision: "b".repeat(64),
  extraction: { version: 1, id: target.observationId, project: target.project, sessionId: target.sessionId, outcome: "extracted",
    completedAt: "2026-01-02T00:00:00Z", analyzer: "synthetic-only", graphEpoch: "generation:synthetic", inputDigest: "c".repeat(64),
    sourceKeyDigest: createHash("sha256").update(target.sourceKey).digest("hex") } } });
const scopedScenario = options => nativeScenario({ profile: scopedProfile, identity: { activationAt: "2026-01-01T00:00:00Z" },
  qualificationResult: scopedGraph, ...options });

test("explicit scoped execution preserves failed global outputs while actually verifying the target", async () => {
  const discovery = { unknown: 2, failures: [{ sessionId: "other", error: "unknown" }], reconcileRequired: 1,
    reconciliation: [{ sessionId: "other", reason: "held" }], cycleComplete: false, originalField: { untouched: true } };
  const drain = { unknown: 1, failures: [{ sessionId: "other", error: "unresolved" }], captureUnknown: 1,
    requiresReconciliation: 1, graphFailures: 2, discovery, captureCycleComplete: false };
  const problems = [{ level: "warn", code: "native-discovery-attention", message: "synthetic raw warning" }];
  const s = scopedScenario({ discovery, drain, problems, issueCount: 1 });
  const result = await s.run();
  assert.equal(result.success, true); assert.equal(result.profile, scopedProfile);
  assert.equal(result.verificationScope, "scoped_profile_execution"); assert.equal(result.full_native_e2e, "not_qualified");
  assert.equal(result.targetVerified, true);
  for (const name of ["worker-start", "capture", "search", "qualification"]) assert.equal(result.stages[name].status, "passed");
  for (const name of ["discovery", "drain", "status"]) assert.equal(result.stages[name].status, "failed");
  assert.deepEqual(result.stages.discovery.result.naturalCycleProof.result, discovery); assert.deepEqual(result.stages.drain.result.naturalCycleProof.result, drain);
  assert.deepEqual(result.stages.status.result.problems, problems); assert.equal(result.stages.status.result.nativeCapture.issueCount, 1);
  assert.equal(s.h.boundary.snapshot().counts.discover, 0); assert.equal(s.h.boundary.snapshot().counts.drain, 0);
  assert.equal(s.h.boundary.snapshot().counts.search, 1); assert.equal(s.h.boundary.snapshot().counts.graph, 1);
  assert.equal(s.saved.length, 1); assert.equal(s.saved[0].success, false); assert.equal(s.saved[0].verificationPassed, true);
  assert.deepEqual(s.saved[0].stages.discovery.result.naturalCycleProof.result, discovery);
});

for (const profile of [undefined, "full"]) test("default/full discovery failure still stops before search and qualification: " + profile, async () => {
  const s = nativeScenario({ profile, discovery: { unknown: 1, failures: [], reconcileRequired: 0, reconciliation: [], cycleComplete: true } });
  await assert.rejects(s.run(), error => error.result.failedStage === "discovery" && error.result.success === false);
  assert.equal(s.h.boundary.snapshot().counts.search, 0); assert.equal(s.h.boundary.snapshot().counts.graph, 0);
  assert.equal(s.saved[0].profile, undefined); assert.equal(s.saved[0].verificationScope, undefined);
});

test("an incomplete scoped global cycle stays failed and is not repeated or relabelled complete", async () => {
  const s = scopedScenario({ discovery: { unknown: 0, failures: [], reconcileRequired: 0, reconciliation: [], cycleComplete: false } });
  const result = await s.run();
  assert.equal(result.stages.discovery.status, "failed"); assert.equal(result.stages.discovery.result.cycleComplete, false);
  assert.equal(s.h.boundary.snapshot().counts.discover, 0); assert.equal(s.h.boundary.snapshot().counts.drain, 0); assert.equal(result.targetVerified, true);
});

for (const [option, stage] of [["badCapture", "capture"], ["badSearch", "search"], ["badSourceKey", "search"],
  ["badNarrative", "search"], ["badQualification", "qualification"], ["discoveryThrows", "discovery"]]) {
  test("scoped execution cannot mask target or transport failure: " + option, async () => {
    const s = scopedScenario({ [option]: true });
    await assert.rejects(s.run(), error => error.result.failedStage === stage && error.result.success === false && error.result.targetVerified === false);
    assert.equal(s.saved.length, 1); assert.equal(s.saved[0].verificationPassed, undefined);
  });
}

for (const edit of [
  q => { delete q.freshGraph; }, q => { q.freshGraph.status = "not-executed"; }, q => { q.freshGraph.sourceId = "other"; },
  q => { q.freshGraph.sourceKey = "other"; }, q => { q.freshGraph.nodes = []; },
  q => { q.freshGraph.extraction.sessionId = "other"; }, q => { q.freshGraph.extraction.inputDigest = ["c".repeat(64)]; },
  q => { q.freshGraph.extraction.completedAt = "2025-01-01T00:00:00Z"; }, q => { q.freshGraph.extraction.importedGraphVerified = true; },
  q => { q.freshGraph.extraction.coverage = { version: 1, nextOffset: 9, totalLength: 10 }; },
  q => { q.freshGraph.extraction.coverage = { version: 1, nextOffset: 10, totalLength: 10 }; },
  q => { q.freshGraph.extraction.graphEpoch = "other"; },
]) test("scoped execution rejects incomplete or mismatched fresh graph proof " + edit.toString(), async () => {
  const s = scopedScenario({ qualificationResult(target) { const q = scopedGraph(target); edit(q); return q; } });
  await assert.rejects(s.run(), error => error.result.failedStage === "qualification" && error.result.success === false);
});

test("scoped execution keeps worker restart fatal even during a failed global stage", async () => {
  const s = scopedScenario({ workerChangeAt: 3, discovery: { unknown: 1, failures: [] } });
  await assert.rejects(s.run(), error => error.result.failedStage === "discovery" && error.result.success === false);
  assert.equal(s.h.boundary.snapshot().counts.search, 0); assert.equal(s.h.boundary.snapshot().counts.graph, 0);
});

test("scoped execution keeps global transport timeout and remote cancellation unconfirmed", async () => {
  const s = scopedScenario({ hangDiscovery: true, coreTimeout: true });
  await assert.rejects(s.run(), error => error.result.failedStage === "discovery" && error.result.success === false && /unconfirmed/.test(error.result.remoteCancellation));
  assert.equal(s.h.boundary.snapshot().counts.search, 0); assert.equal(s.h.boundary.snapshot().counts.graph, 0);
});

for (const options of [{ noQualification: true }, { emptyTarget: true }, { identity: {} }, { profile: "native-target-with-pretransition-holds-v2" }]) {
  test("scoped prerequisites cannot dispatch without a target, qualifier, activation or exact profile: " + JSON.stringify(options), async () => {
    const s = scopedScenario(options); await assert.rejects(s.run()); assert.equal(s.h.calls.length, 0); assert.equal(s.saved.length, 0);
  });
}

test("scoped target proof still requires execution-bound storage acknowledgment", async () => {
  const s = scopedScenario({ badAcknowledgment: true });
  await assert.rejects(s.run(), error => error.result.success === false && error.result.targetVerified === true && error.result.storageState === "unconfirmed");
});

for (const [name,edit] of [
  ["missing coverage",p=>{p.visited--;}], ["duplicate coverage",p=>{p.visited++;}],
  ["intermediate failure",p=>{p.failureCount=1;}], ["restart",p=>{p.workerStartedAt="2026-01-02T00:00:00Z";}],
  ["outside execution",p=>{p.startedAt="2025-12-31T00:00:00Z";}],
]) test("natural proof refuses " + name,()=>{
  const proof=naturalProof("discovery",{}), now=new Date().toISOString(); edit(proof);
  assert.throws(()=>verifyNaturalCycleProof(proof,{kind:"discovery",worker:"2026-01-01T00:00:00Z",startedAt:"2026-01-01T00:00:00Z",completedAt:now}));
});

test("scoped observation retains the first failed natural cycle and never selects a later success",async()=>{
  const s=scopedScenario({editNaturalCycles(state,n){
    if(n<2)return;
    const first=state.proofs[0]; first.failureCount=1;
    const later=structuredClone(first);later.failureCount=0;later.sequence=2;later.runId="33333333-3333-4333-8333-333333333333";
    state.proofs.push(later);state.sequence.discovery=2;
  }});
  const record=await s.run();
  assert.equal(record.stages.discovery.status,"failed");assert.equal(record.stages.discovery.result.naturalCycleProof.sequence,1);
  assert.equal(record.stages.discovery.result.naturalCycleProof.failureCount,1);
  assert.equal(s.h.boundary.snapshot().counts.discover,0);assert.equal(s.h.boundary.snapshot().counts.drain,0);
});
for(const mode of ["gap","duplicate"])test("scoped observation refuses natural history "+mode,async()=>{
  const s=scopedScenario({editNaturalCycles(state,n){if(n<2)return;
    if(mode==="gap"){state.proofs[0].sequence=2;state.sequence.discovery=2;}
    else state.proofs.push(structuredClone(state.proofs[0]));
  }});
  await assert.rejects(s.run(),error=>error.result.failedStage==="discovery"&&/history/.test(error.result.error));
  assert.equal(s.h.boundary.snapshot().counts.discover,0);assert.equal(s.h.boundary.snapshot().counts.drain,0);
});
