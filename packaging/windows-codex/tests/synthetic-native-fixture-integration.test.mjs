import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { resolve, join } from "node:path";
import { setImmediate as immediate } from "node:timers/promises";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runNativeOperatingE2e, runSyntheticNativeOperatingE2e } from "../verification/native-operating-e2e.mjs";
import { createNativeFixtureStateReader } from "../verification/native-fixture-state.mjs";
import { naturalProof } from "./fixtures/natural-cycle-synthetic.mjs";
const hash = value => createHash("sha256").update(value).digest("hex");
const clone = value => structuredClone(value);
function assertNoAuthFingerprints(value) {
  const diagnostic = JSON.stringify(value);
  for (const bytes of ["SYNTHETIC_AUTH_OPAQUE_BYTES", "SYNTHETIC_AUTH_CHANGED"]) {
    assert(!diagnostic.includes(hash(bytes)), "Authentication fingerprint must not be exported");
  }
}
const EPOCH = "generation:00000000-0000-4000-8000-000000000001";
const NEXT_EPOCH = "generation:00000000-0000-4000-8000-000000000002";
function fullPage(query, nodes, totalNodes = nodes.length) {
  const offset = query.offset ?? 0;
  return { graphRevision: "a".repeat(64), graphEpoch: EPOCH, totalsExact: true, offset, limit: query.limit, totalNodes,
    nodes, truncated: offset + nodes.length < totalNodes };
}
const linkedNodes = observations => observations.map((o, index) => ({
  id: index ? "node_new" : "node_old", project: o.project, sourceObservationIds: [o.id],
}));
function scenario(options = {}) {
  const fixture = { isolationRoot: "X:/synthetic/tasks/native-01", installRoot: "X:/synthetic/tasks/native-01/install", workspaceRoot: "X:/synthetic/tasks/native-01/workspace", sourceRoot: "X:/synthetic/tasks/native-01/install/home/.codex", project: "native-fixture", sessionId: "synthetic-native-session", query: "SYNTHETIC_QUERY_MARKER", apiUrl: "http://127.0.0.1:12651/agentmemory/", engineUrl: "ws://127.0.0.1:58674/", sourceCommit: "1".repeat(40), releaseManifestHash: "", runtime: "r100", ownerSid: "S-1-5-21-1001", installNonce: "3".repeat(32), workerPid: 1234, workerCreationFiletime: "134000000000000001" };
  const manifest = Buffer.from(JSON.stringify({ source_commit: fixture.sourceCommit, immutable_files: [
    { path: "runtime/pkg/dist/diagnostics.mjs", sha256: hash("synthetic diagnostics module") },
  ] })); fixture.releaseManifestHash = hash(manifest);
  const config = { installRoot: fixture.installRoot, workspaceRoot: fixture.workspaceRoot, sourceRoot: fixture.sourceRoot, releaseRoot: fixture.workspaceRoot + "/release", baselinePath: fixture.workspaceRoot + "/baseline.json", selectionPath: fixture.workspaceRoot + "/selection.json", evidenceRoot: fixture.workspaceRoot + "/evidence", project: fixture.project, sessionId: fixture.sessionId, query: fixture.query, engineUrl: fixture.engineUrl, apiUrl: fixture.apiUrl, expectedRevision: fixture.runtime, deadlineMs: options.coreTimeout ? 200 : 10000, existingGraphObservationId: "obs_existing", requireFreshGraph: true };
  const old = { id: "obs_existing", project: fixture.project, sessionId: fixture.sessionId, title: "Synthetic title 🌱", type: "discovery", files: [], concepts: ["fixture"], narrative: "Synthetic preserved old text", timestamp: "2026-01-01T00:00:00Z", codexSource: { key: "source_old" }, deleted: false };
  const fresh = { ...clone(old), id: "obs_fresh", narrative: options.ambient ? '<agentmemory-ambient-ui-state>UI</agentmemory-ambient-ui-state>' + fixture.query : fixture.query, timestamp: "2026-01-02T00:00:00Z", codexSource: { key: "source_new" } };
  const observations = [old, fresh], secretBytes = Buffer.from("SYNTHETIC_AUTH_OPAQUE_BYTES");
  const baseline = { authHash: hash(secretBytes), sessions: [{ id: fixture.sessionId, identities: [{ id: old.id, narrativeDigest: hash(JSON.stringify(old.narrative)), source: clone(old.codexSource), deleted: false }] }] };
  const scopes = [
    { kind: "observations", scope: "mem:obs:" + fixture.sessionId, sessionId: fixture.sessionId, allowedIds: observations.map(x => x.id), rowCounts: [2, 2, 2, 2] },
    { kind: "graph-results", scope: "mem:graph:results:" + fixture.sessionId, sessionId: fixture.sessionId, allowedIds: observations.map(x => x.id), rowCounts: options.pendingFreshReads ? [1, 2, 2, 2] : [2, 2, 2] },
  ];
  const budget = { fixture, observed: clone(fixture), allowedRoot: "X:/synthetic/tasks", forbiddenRoots: ["X:/operating"], limits: { capture: 9, discover: 10, drain: 10, status: 64, graph: 8, search: 1 }, deadlineMs: 1000 };
  const input = { mode: "run", config, executionId: "synthetic-execution", fixturePlan: { executionMode: "synthetic-only", budget, state: { sessionIds: [fixture.sessionId], scopes } } };
  const calls = { sdk: [], http: [], reads: [], writes: [], saved: [], records: [], connects: 0, shutdowns: 0, secrets: 0 }, clock = { now: 0 }, timers = new Map(); let timerId = 0, captures = 0, obsReads = 0, resultReads = 0;
  const files = new Map();
  const key = path => path instanceof URL ? path.href : resolve(path);
  const put = (path, value) => files.set(key(path), Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value)));
  put(join(config.installRoot, "config/install-manifest.json"), { package_relative_path: "runtime/pkg", installation_status: "activated", release_revision: fixture.runtime, release_manifest_sha256: fixture.releaseManifestHash, verified_at_utc: "2026-01-01T00:00:00Z" });
  put(join(config.releaseRoot, "release-manifest.json"), manifest);
  put(join(config.installRoot, "runtime/pkg/dist/index.mjs"), Buffer.from("SYNTHETIC_RUNTIME_ONLY")); put(join(config.releaseRoot, "payload/runtime/pkg/dist/index.mjs"), Buffer.from("SYNTHETIC_RUNTIME_ONLY"));
  put(config.baselinePath, baseline); put(config.selectionPath, { rows: [{ id: fixture.sessionId, identities: [{ id: old.id }] }] });
  put(join(config.installRoot, "config/secret.dpapi"), secretBytes);
  put(join(config.installRoot, "data/iii-config.managed.yaml"), { workers: [{ name: "iii-worker-manager", config: { host: "127.0.0.1", port: 58674 } }] });
  put(join(config.installRoot, "data/iii-http.managed.yaml"), { host: "127.0.0.1", port: 12651 });
  put(new URL("../verification/native-capture-e2e.mjs", import.meta.url), Buffer.from("SYNTHETIC_CORE_BYTES")); put(new URL("../verification/native-operating-e2e.mjs", import.meta.url), Buffer.from("SYNTHETIC_WRAPPER_BYTES"));
  const stateRows = scope => {
    if (scope === scopes[0].scope) {
      obsReads++; const result = clone(observations);
      if (obsReads > 1 && options.mutation) { if (options.mutation === "narrative") result[0].narrative += " changed"; if (options.mutation === "source") result[0].codexSource.key = "changed"; if (options.mutation === "deleted") result[0].deleted = true; }
      return options.editRows ? options.editRows(result, scope, obsReads) : result;
    }
    if (scope === scopes[1].scope) {
      resultReads++;
      options.onResultRead?.(resultReads);
      const available = resultReads <= (options.pendingFreshReads ?? 0) ? [old] : observations;
      return available.map(o => {
      const projection = { id: o.id, title: o.title, narrative: o.id === fresh.id ? fixture.query : old.narrative, concepts: o.concepts, files: o.files, type: o.type };
      const totalLength = JSON.stringify(projection).length;
      const result = { version: 1, analyzer: "synthetic-local-provider", id: o.id, project: fixture.project, sessionId: fixture.sessionId,
        outcome: options.noGraph ? "excluded" : "extracted", completedAt: options.oldFreshGraph && o.id === fresh.id ? "2025-01-01T00:00:00Z" : "2026-02-01T00:00:00Z",
        graphEpoch: EPOCH, sourceKeyDigest: hash(o.codexSource.key), inputDigest: hash(JSON.stringify({ version: 1, sessionId: o.sessionId, ...projection })),
        coverage: { version: 1, nextOffset: totalLength, totalLength } };
      return options.resultRow?.(result, o) ?? result;
      });
    }
    if (options.legacyState) return clone(observations);
    throw Error("UNDECLARED_SYNTHETIC_STATE_SCOPE");
  };
  const dependencies = {
    async readFile(path, encoding) { calls.reads.push(key(path)); if (!files.has(key(path))) throw Error("UNDECLARED_SYNTHETIC_FILE"); let bytes = files.get(key(path)); if (options.authChanged && key(path) === key(join(config.installRoot, "config/secret.dpapi"))) bytes = Buffer.from("SYNTHETIC_AUTH_CHANGED"); return typeof encoding === "string" ? bytes.toString(encoding) : Buffer.from(bytes); },
    async writeFile(path, data, flags) { calls.writes.push({ path: key(path), flags }); assert.equal(flags.flag, "wx"); assert(!files.has(key(path)) || key(path) === key(config.baselinePath)); put(path, Buffer.from(data)); },
    async registerWorker(packageRoot, engineUrl) { calls.connects++; assert.equal(packageRoot, resolve(config.installRoot, "runtime/pkg")); assert.equal(engineUrl, config.engineUrl); return {
      trigger({ function_id: id, payload }, context) {
        calls.sdk.push({ id, payload: clone(payload), signal: context?.signal });
        if (id === "state::get") {
          assert(scopes.some(spec=>spec.scope===payload.scope));
          return Promise.resolve(stateRows(payload.scope).find(row => row.id === payload.key) ?? null);
        }
        if (id === "state::list") { if (options.hangState) return new Promise(() => {}); return Promise.resolve(stateRows(payload.scope)); }
        if (id.endsWith("capture")) {
          captures++; if (options.captureFailure === captures) throw Error("RAW_CALLBACK_SECRET"); if (options.hangCore && captures === 9) return new Promise(() => {}); if (options.hangPrelude && captures === 1) return new Promise(() => {});
          return Promise.resolve({ sessionId: options.badCoreTarget && captures === 9 ? "foreign" : fixture.sessionId, status: captures < 9 ? "collecting" : "caught_up", bytesReadThrough: 10, snapshotBytes: 10, issue: null, sourceHoldCount: 0, unresolvedCaptureCount: 0, indexPending: false, inserted: 0, captured: 0 });
        }
        if (id.endsWith("discover")) return Promise.resolve({ unknown: 0, failures: [], reconcileRequired: 0, reconciliation: [], cycleComplete: true });
        if (id.endsWith("drain")) return Promise.resolve({ unknown: 0, failures: [], captureUnknown: 0, requiresReconciliation: 0, graphFailures: 0, discovery: { disabled: false, unknown: 0, reconcileRequired: 0, failures: [] }, captureCycleComplete: true });
        throw Error("UNDECLARED_SYNTHETIC_TRIGGER");
      }, shutdown() { calls.shutdowns++; },
    }; },
    async fetch(url, init) { calls.http.push({ url, method: init.method, signal: init.signal }); assert.equal(init.headers.authorization, "Bearer SYNTHETIC_REQUEST_TOKEN"); let body;
      if (url === fixture.apiUrl + "status?nativeLimit=100") body = { problems: [], nativeCapture: { issueCount: 0, batch: { workerStartedAt: "2026-01-01T00:00:00Z", freshness: "current", cycleComplete: true, observedAt: new Date(Date.now() + 1000).toISOString() } } };
      else if (url === fixture.apiUrl + "search") body = { results: options.noSearch ? [] : [{ project: fixture.project, sessionId: fixture.sessionId, observation: clone(fresh) }] };
      else if (url === fixture.apiUrl + "graph/query") {
        const query = JSON.parse(init.body);
        assert.equal(query.project, fixture.project);
        if (options.graphQuery) body = options.graphQuery(query, observations);
        else {
          const nodes = options.noGraphQueryNodes ? [] : linkedNodes(observations).filter(n=>!query.startNodeId || n.id===query.startNodeId);
          body = fullPage(query,nodes);
        }
      }
      else throw Error("UNDECLARED_SYNTHETIC_HTTP");
      return { status: 200, async json() { return body; } };
    },
    secret() { calls.secrets++; return "SYNTHETIC_REQUEST_TOKEN"; },
    async save(root, record) { assert.equal(root, config.evidenceRoot); calls.saved.push(clone(record)); return options.noStorageAck ? {} : { executionId: record.executionId, resultHash: "a".repeat(64) }; },
    now() { return clock.now; }, schedule(fn, delay) { const id = ++timerId; timers.set(id, { fn, at: clock.now + delay }); return id; }, cancel(id) { timers.delete(id); }, record(event) { calls.records.push(clone(event)); return true; },
  };
  return { input, dependencies, calls, files, baseline, observations, scopes, clock, timers, put, stateRows, run: () => runSyntheticNativeOperatingE2e(input, dependencies), advance(ms) { clock.now += ms; for (const [id, timer] of [...timers]) if (timer.at <= clock.now) { timers.delete(id); timer.fn(); } } };
}
const captureCalls = s => s.calls.sdk.filter(c => c.id === "mem::codex-source-capture");

test("documented parent and child forward the pinned run ID and original input privately", async () => {
  const scratch = process.env.AGENTMEMORY_SYNTHETIC_TEST_ROOT;
  assert(scratch && resolve(scratch) === scratch);
  const root = await mkdtemp(join(scratch, "native-parent-input-"));
  const bytes = value => Buffer.from(JSON.stringify(value));
  const file = async (name, value) => {
    const path = join(root, name);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, value, { flag: "wx" });
  };
  try {
    const selection = bytes({ rows: [{ id: "fixture", identities: [{ id: "first" }] }] });
    const predecessor = hash("previous synthetic manifest"), release = bytes({ source_commit: "1".repeat(40) });
    const activatedAt = "2026-01-01T00:00:00Z";
    const baseline = bytes({ release: "r99", manifestSha256: predecessor, at: "2025-12-31T00:00:00Z" });
    const executionId = "00000000-0000-4000-8000-000000000099", query = "SYNTHETIC_PRIVATE_INPUT";
    const config = {
      profile: "native-target-with-pretransition-holds-v1", project: "project", sessionId: "session", requireFreshGraph: true,
      installRoot: join(root, "install"), selectionPath: join(root, "selection.json"), baselinePath: join(root, "baseline.json"),
      releaseRoot: join(root, "release"), evidenceRoot: join(root, "receipts"), expectedRevision: "r100",
      preservationPredecessorManifestSha256: predecessor, preservationSelectionSha256: hash(selection), preservationBaselineSha256: hash(baseline),
      apiUrl: "http://127.0.0.1:1/agentmemory/", engineUrl: "ws://127.0.0.1:1/", query: "intentionally_different",
      nativeEventPin: { activated_at: activatedAt, project: "project", session_id: "session", executionId, native_message_id: "m", native_turn_id: "t",
        turn_started_at_epoch_seconds: 1, turn_completed_at_epoch_seconds: 2, body_sha256: hash(query), query_sha256: hash(query) },
    };
    await file("config.json", bytes(config)); await file("selection.json", selection); await file("baseline.json", baseline);
    await file("release/release-manifest.json", release);
    await file("install/data/iii-config.managed.yaml", bytes({ workers: [{ name: "iii-worker-manager", config: { host: "127.0.0.1", port: 1 } }] }));
    await file("install/data/iii-http.managed.yaml", bytes({ host: "127.0.0.1", port: 1 }));
    await file("install/config/install-manifest.json", bytes({ installation_status: "activated", release_revision: "r100",
      release_manifest_sha256: hash(release), verified_at_utc: activatedAt, package_relative_path: "pkg" }));
    await file("release/payload/pkg/dist/index.mjs", "synthetic runtime"); await file("install/pkg/dist/index.mjs", "synthetic runtime");
    await file("install/pkg/node_modules/iii-sdk/dist/index.mjs", "export const registerWorker = () => ({ shutdown() {} });");
    const cli = fileURLToPath(new URL("../verification/run-native-capture-e2e.mjs", import.meta.url));
    const native = { sessionId: "session", message: { id: "m", text: query }, turn: { id: "t", startedAt: 1, completedAt: 2 } };
    for (const [input, reason] of [[bytes({ native, query }), "Native verification query differs"],
      [bytes({ native: { ...native, sessionId: query }, query }), "Native input differs from its event pin"], [Buffer.from(query + "INVALID"), "Invalid native event JSON"]]) {
      const result = spawnSync(process.execPath, [cli, "run", join(root, "config.json")], { input, encoding: "utf8", timeout: 12000, windowsHide: true });
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert(result.stderr.includes(reason), result.stderr);
      assert(!(result.stderr + result.stdout).includes(query));
      assert(!result.stdout.includes("confirmed"));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function prepareProtectedBaseline(t, s) {
  const { config } = s.input;
  const selection = { rows: [39, 1, 11, 34].map((count, i) => ({ id: "held-" + i,
    identities: Array.from({ length: count }, (_, j) => ({ id: `held-${i}-${j}` })) })) };
  const state = new Map();
  for (const session of selection.rows) {
    state.set(session.id, { id: session.id, project: config.project });
    for (const item of session.identities) state.set(item.id, { ...item, sessionId: session.id, project: config.project, narrative: "synthetic preserved text" });
  }
  const register = s.dependencies.registerWorker;
  s.dependencies.registerWorker = async (...args) => {
    const sdk = await register(...args);
    return { ...sdk, trigger(call, options) {
      const { scope, key } = call.payload;
      if (call.function_id === "state::get") {
        if (scope === "mem:archive:states") return state.get(key) ?? null;
        if ((scope === "mem:sessions" && state.has(key)) || scope.startsWith("mem:obs:held-")) return state.get(key) ?? null;
      }
      return sdk.trigger(call, options);
    } };
  };
  const installPath = join(config.installRoot, "config/install-manifest.json");
  const activated = JSON.parse(await s.dependencies.readFile(installPath, "utf8"));
  config.preservationPredecessorManifestSha256 = hash("synthetic predecessor manifest");
  config.preservationSelectionSha256 = hash(JSON.stringify(selection));
  s.put(config.selectionPath, selection);
  s.put(installPath, { ...activated, release_revision: "r99", release_manifest_sha256: config.preservationPredecessorManifestSha256, verified_at_utc: "2025-12-29T00:00:00Z" });
  config.baselinePath = join(config.workspaceRoot, "protected-predecessor.json");
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2025-12-31T00:00:00Z") });
  try {
    const receipt = await runNativeOperatingE2e({ mode: "baseline", config }, s.dependencies);
    assert.equal(receipt.observations, 85);
    assert.equal(receipt.baselineSha256, hash(await s.dependencies.readFile(config.baselinePath)));
    config.preservationBaselineSha256 = receipt.baselineSha256;
  } finally {
    t.mock.timers.reset();
    s.put(installPath, activated);
  }
  return state;
}

test("scoped operating entry checks the natural original and the matching local Qwen event", async t => {
  for (const fault of ["wrong app user", "other user text", "wrong recall root", "different recall reader", "unissued recall", null, "matching configured query", "different configured query", "missing execution", "empty execution", "remote engine", "remote API", "remote baseline", "different local engine", "different local REST", "different selection", "different baseline", "later baseline", "protected archive changed", "graph pending", "missing analyzer", "partial coverage", "last excerpt", "wrong provider", "array model", "wrong fingerprint", "different observation", "late audit", "different extraction", "changed worker", "replaced extraction"]) {
    await t.test(fault ?? "matching event", async t => {
      const firstRun = "00000000-0000-4000-8000-000000000011", otherRun = "00000000-0000-4000-8000-000000000012";
      let dispatched = false, statusCalls = 0, naturalStartedAt;
      const s = scenario({ ambient: true, resultRow(result) {
        result.extractionRunId = fault === "replaced extraction" && dispatched ? otherRun : firstRun;
        if (fault === "partial coverage") result.coverage.nextOffset--;
        else if (fault !== "last excerpt") delete result.coverage;
        if (fault === "missing analyzer") delete result.analyzer;
        return result;
      } });
      const { config } = s.input;
      const executionId = fault === "missing execution" ? undefined : fault === "empty execution" ? "" : "00000000-0000-4000-8000-000000000001";
      const fresh = s.observations[1];
      const messageId = "synthetic-final", turnId = "synthetic-turn", agentId = "synthetic-user";
      const sourceKey = hash(JSON.stringify(["codex-native-v1", config.sessionId, "assistant_final", messageId]));
      fresh.id = "obs_codex_" + sourceKey;
      fresh.agentId = agentId;
      fresh.codexSource = { version: 1, kind: "assistant_final", key: sourceKey, nativeMessageId: messageId,
        timestamp: fresh.timestamp, textDigest: hash(fresh.narrative) };
      const time = Date.parse(fresh.timestamp) / 1000;
      const user = { id: "app-user-item", text: "Synthetic plain user prompt", textTruncated: false };
      const userRow = { ...fresh, narrative: user.text, id: "obs_codex_" + hash("synthetic wire user key"),
        codexSource: { kind: "user", nativeMessageId: "rollout-user-id", textDigest: hash(user.text) } };
      const sessionRow = { id: config.sessionId, cwd: "X:/synthetic", agentId, project: config.project,
        codexNativeCapture: { source: { relativePath: "sessions/synthetic.jsonl" } } };
      const sourceDigest = hash("synthetic source identity");
      const native = { provider: "codex-app-read-thread", synthetic: false, sessionId: config.sessionId, maxOutputCharsPerItem: 1024,
        turn: { id: turnId, startedAt: time, completedAt: time, status: "completed" },
        user, message: { id: messageId, phase: "final_answer", text: fresh.narrative, textTruncated: false } };
      config.profile = "native-target-with-pretransition-holds-v1";
      if (!["missing execution", "empty execution", "remote engine", "remote API", "remote baseline"].includes(fault)) {
        const held = await prepareProtectedBaseline(t, s);
        if (fault === "different selection") config.preservationSelectionSha256 = hash("different selection");
        if (fault === "different baseline") config.preservationBaselineSha256 = hash("different baseline");
        if (fault === "later baseline") {
          const b = JSON.parse(await s.dependencies.readFile(config.baselinePath));
          s.put(config.baselinePath, { ...b, at: "2026-01-02T01:00:00Z" });
          config.preservationBaselineSha256 = hash(await s.dependencies.readFile(config.baselinePath));
        }
        if (fault === "protected archive changed") {
          const key = hash(JSON.stringify(["session", "held-0", null]));
          held.set(key, { version: 1, id: key, target: { kind: "session", id: "held-0" }, project: config.project, state: "archived",
            revision: 1, changedAt: "2026-01-02T00:00:00Z", reason: "synthetic archive", auditId: "test", targetDigest: hash("baseline") });
        }
      }
      if (fault === "remote engine" || fault === "remote baseline") config.engineUrl = "ws://example.invalid/";
      if (fault === "remote API") config.apiUrl = "http://example.invalid/agentmemory/";
      if (fault === "different local engine") config.engineUrl = "ws://127.0.0.1:58675/";
      if (fault === "different local REST") config.apiUrl = "http://127.0.0.1:12652/agentmemory/";
      config.nativeEventPin = { session_id: config.sessionId, native_message_id: messageId, native_turn_id: turnId,
        turn_started_at_epoch_seconds: time, turn_completed_at_epoch_seconds: time, query_sha256: hash(config.query),
        body_sha256: hash(fresh.narrative), agent_id: agentId, activated_at: "2026-01-01T00:00:00Z",
        observation_id: fresh.id, project: config.project, executionId,
        recall: { ui_message_id: user.id, observation_id: userRow.id, body_sha256: hash(user.text),
          source_identity_sha256: sourceDigest, dev: "7", ino: "12345678901234567890" } };
      if (fault === "wrong app user") config.nativeEventPin.recall.ui_message_id = userRow.codexSource.nativeMessageId;
      if (fault === "other user text") userRow.narrative = "other";
      s.put(join(config.installRoot, "config/codex-workspace.json"), { codex_source_root: fault === "wrong recall root" ? "X:/other" : config.sourceRoot });
      const diagnosticsPath = join(config.installRoot, "runtime/pkg/dist/diagnostics.mjs");
      s.put(diagnosticsPath, Buffer.from(fault === "different recall reader" ? "changed" : "synthetic diagnostics module"));
      const proof = { kind: "codex-native-recall-prefix-v1", hookStatus: "candidates", wholeTurnVerified: false };
      s.dependencies.loadDiagnostics = async path => {
        assert.equal(path, resolve(diagnosticsPath));
        return { async readNativeRecallProof(input) {
          assert.equal(input.userPin.turnId, turnId); assert.equal(input.userPin.observationId, userRow.id);
          assert.equal(input.userPin.bodyDigest, hash(user.text)); assert.equal(input.userPin.promptDigest, hash(user.text));
          assert.equal(input.scope.sourceIdentityDigest, sourceDigest);
          assert.equal(input.observation.codexSource.nativeMessageId, "rollout-user-id");
          assert.equal(input.session.id, config.sessionId); assert.equal(dispatched, false);
          return proof;
        }, isNativeRecallProof: value => value === proof && fault !== "unissued recall" };
      };
      const fetchFixture = s.dependencies.fetch, registerFixture = s.dependencies.registerWorker;
      s.dependencies.fetch = async (url, init) => {
        const path = new URL(url).pathname;
        if (path.endsWith("/status") && ++statusCalls === 1 && fault === "changed worker") {
          return Response.json({ nativeCapture: { batch: { workerStartedAt: "2025-12-31T23:59:59Z" } } });
        }
        if (path.endsWith("/status")) {
          const response=await fetchFixture(String(url),init), body=await response.json();
          if(dispatched) naturalStartedAt??=new Date().toISOString();
          const discovery={unknown:0,failures:[],reconcileRequired:0,reconciliation:[],cycleComplete:true};
          const capture={unknown:0,failures:[],captureUnknown:0,requiresReconciliation:0,graphFailures:0,discovery:{unknown:0,reconcileRequired:0,failures:[]},captureCycleComplete:true};
          body.nativeCapture.naturalCycles={version:1,workerStartedAt:body.nativeCapture.batch.workerStartedAt,
            sequence:{discovery:dispatched?1:0,capture:dispatched?1:0},proofs:dispatched?[
              naturalProof("discovery",discovery,{startedAt:naturalStartedAt}),naturalProof("capture",capture,{startedAt:naturalStartedAt})]:[]};
          return Response.json(body);
        }
        if (path.endsWith("/sessions")) return Response.json({ total: 1, sessions: [{ id: config.sessionId, project: config.project, agentId }] });
        if (path.endsWith("/observations")) return Response.json({ observations: [fresh] });
        if (path.endsWith("/search") && JSON.parse(init.body).format === "compact") {
          return Response.json({ format: "compact", truncated: false, results: [{ obsId: fresh.id, sessionId: config.sessionId, project: config.project, sourceKind: "assistant" }] });
        }
        if (path.endsWith("/audit") && fault === "late audit" && !dispatched) return Response.json({ entries: [] });
        if (path.endsWith("/audit")) return Response.json({ entries: [{ id: "audit_synthetic", functionId: "mem::graph-extract",
          targetIds: [fault === "different observation" ? "other-id" : fresh.id],
          timestamp: "2026-02-01T00:00:01Z", details: { sessionId: config.sessionId, project: config.project, semanticCompleted: true,
            processingCompleted: true, extractionRunId: fault === "different extraction" ? otherRun : firstRun,
            providerRuntime: { provider: fault === "wrong provider" ? "other" : "local-qwen",
              model: fault === "array model" ? ["synthetic-qwen"] : "synthetic-qwen", fingerprint: fault === "wrong fingerprint" ? "different" : "synthetic-local-provider" } } }] });
        return fetchFixture(String(url), init);
      };
      s.dependencies.registerWorker = async (...args) => {
        const sdk = await registerFixture(...args);
        return { ...sdk, async trigger(call, opts) {
          if (call.function_id === "state::get" && call.payload.scope === "mem:sessions" && call.payload.key === config.sessionId) return sessionRow;
          if (call.function_id === "state::get" && call.payload.scope === "mem:obs:" + config.sessionId && call.payload.key === userRow.id) return userRow;
          if (call.function_id === "mem::codex-source-capture") {
            dispatched = true;
            s.calls.sdk.push({ id: call.function_id });
            return { sessionId: config.sessionId, status: "caught_up", bytesReadThrough: 10, snapshotBytes: 10, issue: null,
              sourceHoldCount: 0, unresolvedCaptureCount: 0, indexPending: false, inserted: 0, captured: 0 };
          }
          if (fault === "graph pending" && call.function_id === "state::get" && call.payload.scope.startsWith("mem:graph:results:")) return null;
          return sdk.trigger(call, opts);
        } };
      };
      const query = config.query;
      if (!fault) delete config.query;
      if (fault === "different configured query") config.query = "OTHER_SYNTHETIC_MARKER";
      const result = runNativeOperatingE2e({ mode: fault === "remote baseline" ? "baseline" : "run", executionId, config,
        nativeInput: [Buffer.from(JSON.stringify({ native, query }))] }, s.dependencies);
      if (fault === "missing execution" || fault === "empty execution") {
        await assert.rejects(result, /execution ID/i);
        assert.equal(s.calls.connects, 0);
        assert.equal(s.calls.saved.length, 0);
      } else if (fault === "remote engine" || fault === "remote API" || fault === "remote baseline") {
        await assert.rejects(result, /exact loopback endpoints/);
        assert.equal(s.calls.connects, 0);
        assert.equal(s.calls.secrets, 0);
      } else if (fault === "different local engine" || fault === "different local REST") {
        await assert.rejects(result, /differs from the installed listener/);
        assert.equal(s.calls.connects, 1);
        assert.equal(dispatched, false);
      } else if (["wrong app user", "other user text", "wrong recall root", "different recall reader", "unissued recall"].includes(fault)) {
        await assert.rejects(result, /recall pin|outside the pinned turn|differs from the managed profile|differs from the candidate manifest|Missing native recall/);
        assert.equal(dispatched, false);
      } else if (fault === "different configured query") {
        await assert.rejects(result, /Native verification query differs/);
        assert.equal(dispatched, false);
        assert.equal(statusCalls, 0);
      } else if (["different selection", "different baseline", "later baseline"].includes(fault)) {
        await assert.rejects(result, /PIN_MISMATCH|must predate/);
        assert.equal(dispatched, false);
      } else if (fault === "protected archive changed") {
        await assert.rejects(result, /PRESERVATION_ARCHIVE_CHANGED/);
      } else if (fault === "graph pending" || fault === "partial coverage" || fault === "last excerpt" || fault === "missing analyzer") {
        await assert.rejects(result, /Ordinary local extraction|single full-input extraction/);
        assert(!s.calls.sdk.some(call => call.id.startsWith("mem::codex-source-")));
      } else if (fault === "replaced extraction" || fault === "changed worker") {
        await assert.rejects(result, error => {
          assert.match(error.message, /extraction changed|Worker restarted/i);
          assert(error.result);
          assert(!JSON.stringify(error.result).includes(query));
          return true;
        });
        assert.equal(dispatched, fault === "replaced extraction");
      } else if (fault && fault !== "matching configured query") {
        await assert.rejects(result, /No matching post-extraction local Qwen audit/);
        assert.equal(dispatched, false);
      } else {
        const record = await result;
        if (!fault) assert(!JSON.stringify(config).includes(query));
        assert.equal(record.full_native_e2e, "not_qualified");
        assert.deepEqual(record.stages.qualification.result.natural.automatic_collection.triggered_capture, false);
        assert.equal(record.stages.qualification.result.localQwen.observationId, fresh.id);
        assert.deepEqual(record.stages.qualification.result.automaticRecall, proof);
        assert.equal(record.stages.qualification.result.localQwen.extractionRunId, firstRun);
        assert.equal(record.stages.qualification.result.protectedPreservation.observations, 85);
        assert.equal(record.stages.qualification.result.protectedPreservation.selectionSha256, hash(await s.dependencies.readFile(config.selectionPath)));
        assert.equal(record.stages.qualification.result.protectedPreservation.baselineSha256, hash(await s.dependencies.readFile(config.baselinePath)));
        assert.equal(record.stages.qualification.result.protectedPreservation.wholeDatabaseEquivalence, false);
        assertNoAuthFingerprints(record);
      }
      for (const record of s.calls.saved) {
        assert.equal(record.target.queryDigest, hash(query));
        assert(!Object.hasOwn(record.target, "query"));
        assert(!JSON.stringify(record).includes(fresh.narrative));
        assert(!JSON.stringify(record).includes(query));
      }
    });
  }
});
const scopeConfig = s => ({ scope: { fixture: s.input.fixturePlan.budget.fixture, observed: s.input.fixturePlan.budget.observed, allowedRoot: s.input.fixturePlan.budget.allowedRoot, forbiddenRoots: s.input.fixturePlan.budget.forbiddenRoots }, plan: s.input.fixturePlan.state, deadlineMs: 1000 });
function stateHarness(options = {}) { const s = scenario(options), reads = []; const reader = createNativeFixtureStateReader(scopeConfig(s), { read(scope) { reads.push(scope); return options.read ? options.read(scope) : s.stateRows(scope); }, now: s.dependencies.now, schedule: s.dependencies.schedule, cancel: s.dependencies.cancel, record: s.dependencies.record }); return { s, reads, reader }; }

test("real operating prelude/core/qualifier use one budget and real seven-stage assertions", async () => {
  const s = scenario(), value = await s.run(); assert.equal(value.result.success, true); assert.equal(value.budget.counts.capture, 9); assert.equal(captureCalls(s).length, 9);
  assertNoAuthFingerprints({ result: value, saved: s.calls.saved });
  assert.deepEqual(Object.keys(value.result.stages), ["worker-start", "capture", "discovery", "drain", "search", "status", "qualification"]); assert(Object.values(value.result.stages).every(v => v.status === "passed"));
  assert.equal(value.result.stages.qualification.result.preserved, 1); assert.equal(value.result.stages.qualification.result.authenticationPreserved, true); assert.equal(value.result.stages.qualification.result.existingGraph.sourceId, "obs_existing"); assert.equal(value.result.stages.qualification.result.freshGraph.sourceId, "obs_fresh");
  assert.equal(value.budget.counts.graph, 3); assert.deepEqual(value.stateReads.counts, [4, 3]); assert.equal(s.calls.saved.length, 1); assert.equal(s.calls.saved[0].storageState, "unconfirmed"); assert.equal(value.result.storageState, "prepared"); assert.equal(s.calls.shutdowns, 1); assert.equal(s.calls.writes.length, 0);
  for (const key of ["actualFixtureExecutionAllowed", "physicalOwnershipProven", "durableOnceOnlyProven", "workerSchedulerModelRequestsBounded"]) assert.equal(value[key], false);
  assert(s.calls.sdk.filter(c => c.id !== "state::list").every(c => c.signal instanceof AbortSignal)); assert.equal(s.timers.size, 0);
});
test("core ninth capture cannot bypass prelude reservation", async () => {
  const s = scenario(); s.input.fixturePlan.budget.limits.capture = 8; let error; try { await s.run(); } catch (e) { error = e; }
  assert.equal(captureCalls(s).length, 8); assert.equal(error.result.failedStage, "capture"); assert.equal(error.fixtureEvidence.budget.counts.capture, 8); assert.equal(s.calls.saved[0].success, false); assert.equal(s.calls.saved.length, 1);
});
test("zero prelude budget dispatches zero SDK capture or HTTP calls", async () => {
  const s = scenario(); s.input.fixturePlan.budget.limits.capture = 0; await assert.rejects(s.run()); assert.equal(captureCalls(s).length, 0); assert.equal(s.calls.http.length, 0); assert.equal(s.calls.saved.length, 0); assert.equal(s.calls.shutdowns, 1);
});
test("prelude callback failure is terminal and retains evidence without refund or retry", async () => {
  const s = scenario({ captureFailure: 2 }); let error; try { await s.run(); } catch (e) { error = e; }
  assert.equal(captureCalls(s).length, 2); assert.equal(error.fixtureEvidence.budget.counts.capture, 2); assert.equal(error.fixtureEvidence.budget.state, "UNKNOWN"); assert(error.fixtureEvidence.budget.events.length > 0); assert(!JSON.stringify(error.fixtureEvidence).includes("RAW_CALLBACK_SECRET")); assert.equal(s.calls.http.length, 0); assert.equal(s.calls.shutdowns, 1);
});
test("prelude deadline leaves remote completion UNKNOWN and sends no core retry", async () => {
  const s = scenario({ hangPrelude: true }); const pending = s.run().catch(e => e); await immediate(); s.advance(1000); const error = await pending;
  assert.equal(captureCalls(s).length, 1); assert.equal(captureCalls(s)[0].signal.aborted, true); assert.equal(error.fixtureEvidence.budget.state, "UNKNOWN"); assert.equal(error.fixtureEvidence.budget.remoteCompletionConfirmed, false); assert.equal(error.fixtureEvidence.budget.remoteMayContinue, true); assert.equal(s.calls.saved.length, 0);
});
test("original core deadline retains original failed evidence and cancellation uncertainty", async () => {
  const s = scenario({ hangCore: true, coreTimeout: true }); let error; try { await s.run(); } catch (e) { error = e; }
  assert.equal(captureCalls(s).length, 9); assert.equal(error.result.failedStage, "capture"); assert.match(error.result.remoteCancellation, /unconfirmed/); assert.equal(error.fixtureEvidence.budget.state, "UNKNOWN"); assert.equal(error.fixtureEvidence.budget.remoteMayContinue, true); assert.equal(s.calls.saved.length, 1); assert.equal(s.calls.saved[0].success, false); assert.equal(s.calls.sdk.filter(c => c.id.endsWith("discover")).length, 0);
});
for (const [name, edit] of [
  ["missing-plan", s => { delete s.input.fixturePlan; }], ["real-mode", s => { s.input.fixturePlan.executionMode = "real"; }], ["unverified-observer", s => { s.input.fixturePlan.budget.observed.installNonce = "4".repeat(32); }], ["wrong-project", s => { s.input.config.project = "foreign"; }], ["wrong-source", s => { s.input.config.sourceRoot += "/other"; }], ["foreign-baseline", s => { s.input.config.baselinePath = "X:/operating/private.json"; }], ["foreign-evidence", s => { s.input.config.evidenceRoot = "X:/operating/evidence"; }], ["proof-boolean-is-not-authority", s => { s.input.fixturePlan.physicalOwnershipVerified = true; }], ["unbounded-state-plan", s => { s.input.fixturePlan.state.scopes[0].rowCounts = []; }], ["missing-effect", s => { delete s.dependencies.fetch; }],
]) test("fixture admission fail-closed before any I/O: " + name, async () => { const s = scenario(); edit(s); await assert.rejects(async () => s.run()); assert.equal(s.calls.connects, 0); assert.equal(s.calls.reads.length, 0); assert.equal(s.calls.sdk.length, 0); assert.equal(s.calls.http.length, 0); });
test("CLI/nonfixture entry refuses fixture marker before I/O", async () => { const s = scenario(); s.input.config.fixture = {}; await assert.rejects(async () => runNativeOperatingE2e(s.input, s.dependencies)); assert.equal(s.calls.connects, 0); assert.equal(s.calls.reads.length, 0); });
for (const [name, options, stage] of [["original-exact-target", { badCoreTarget: true }, "capture"], ["exact-search", { noSearch: true }, "search"], ["source-content-preservation", { mutation: "narrative" }, "qualification"], ["source-identity-preservation", { mutation: "source" }, "qualification"], ["tombstone-preservation", { mutation: "deleted" }, "qualification"], ["opaque-auth-preservation", { authChanged: true }, "qualification"], ["existing-automatic-graph", { noGraph: true }, "qualification"], ["fresh-graph-activation", { oldFreshGraph: true }, "qualification"], ["graph-query-link", { noGraphQueryNodes: true }, "qualification"]]) test("original preservation/qualification refusal retained: " + name, async () => {
  const s = scenario(options); let error; try { await s.run(); } catch (e) { error = e; }
  assert.equal(error.result.failedStage, stage); assert.equal(error.result.success, false); assert.equal(s.calls.saved.length, 1); assert.equal(s.calls.saved[0].success, false); assert.notEqual(error.fixtureEvidence.budget.state, "READY");
  if (options.authChanged) {
    assert.equal(error.result.error, "Authentication preservation mismatch");
    assertNoAuthFingerprints({ message: error.message, result: error.result, saved: s.calls.saved });
  }
});
test("missing execution-bound save acknowledgement still refuses success", async () => { const s = scenario({ noStorageAck: true }); let error; try { await s.run(); } catch (e) { error = e; } assert.equal(error.result.success, false); assert.match(error.result.saveError, /storage acknowledgment/); assert.equal(s.calls.saved.length, 1); });
test("state exact scope and counts admitted and then exhausted without another callback", async () => {
  const h = stateHarness(); const scope = h.s.scopes[0].scope; for (let n = 0; n < 4; n++) assert.equal((await h.reader.rows(scope)).length, 2); await assert.rejects(h.reader.rows(scope)); assert.equal(h.reads.length, 4); assert.deepEqual(h.reader.snapshot().counts, [4, 0]);
});
for (const scope of ["mem:obs:foreign", "mem:sessions", "mem:obs:*", "mem:graph:edges", "mem:graph:nodes", "mem:graph:results:foreign"]) test("other state scope is refused before SDK: " + scope, async () => { const h = stateHarness(); await assert.rejects(h.reader.rows(scope)); assert.equal(h.reads.length, 0); await assert.rejects(h.reader.rows(h.s.scopes[0].scope)); assert.equal(h.reads.length, 0); });
for (const [name, edit] of [
  ["wrong-count", rows => rows.slice(1)], ["duplicate", rows => [rows[0], clone(rows[0])]], ["foreign-project", rows => rows.map(x => ({ ...x, project: "foreign" }))], ["foreign-session", rows => rows.map(x => ({ ...x, sessionId: "foreign" }))], ["foreign-id", rows => rows.map(x => ({ ...x, id: "foreign" }))], ["sparse", () => Array(2)], ["getters", rows => { Object.defineProperty(rows[0], "project", { enumerable: true, get() { throw Error("RAW_SECRET"); } }); return rows; }],
]) test("state row validation rejects and never retries: " + name, async () => { const h = stateHarness({ editRows: edit }); await assert.rejects(h.reader.rows(h.s.scopes[0].scope)); assert.equal(h.reads.length, 1); await assert.rejects(h.reader.rows(h.s.scopes[0].scope)); assert.equal(h.reads.length, 1); assert.equal(h.reader.snapshot().state, "UNKNOWN"); assert(!JSON.stringify(h.reader.snapshot()).includes("RAW_SECRET")); });
test("state callback timeout preserves reservation and remote UNKNOWN", async () => { const h = stateHarness({ read() { return new Promise(() => {}); } }); const p = h.reader.rows(h.s.scopes[0].scope).catch(e => e); await immediate(); h.s.advance(1000); assert(await p instanceof Error); assert.equal(h.reads.length, 1); assert.equal(h.reader.snapshot().state, "UNKNOWN"); assert.equal(h.reader.snapshot().remoteMayContinue, true); assert.equal(h.reader.snapshot().remoteCompletionConfirmed, false); await assert.rejects(h.reader.rows(h.s.scopes[0].scope)); assert.equal(h.reads.length, 1); });
test("nonfixture run preserves existing path and complete qualifier without fixture restrictions", async () => { const s = scenario(); const result = await runNativeOperatingE2e(s.input, s.dependencies); assert.equal(result.success, true); assert.equal(result.stages.qualification.result.preserved, 1); assert.equal(captureCalls(s).length, 9); assert.equal(s.calls.saved.length, 1); assert.equal(s.calls.records.length, 0); assert.equal(s.calls.shutdowns, 1); });
test("operating path finds exact source links in the active generation through authenticated project pages", async () => {
  const pages = [];
  const s = scenario({ graphQuery(query, observations) {
    const linked = observations.map(o => ({ id: "rotated-" + o.id, project: o.project, sourceObservationIds: [o.id] }));
    if (query.startNodeId) return fullPage(query, linked.filter(n => n.id === query.startNodeId));
    pages.push(query.offset);
    const decoys = Array.from({ length: query.limit }, (_, i) => ({ id: "decoy-" + i, project: query.project, sourceObservationIds: ["unrelated"] }));
    return fullPage(query, query.offset === 0 ? decoys : linked, decoys.length + linked.length);
  } });
  const result = await runNativeOperatingE2e(s.input, s.dependencies);
  const { existingGraph, freshGraph } = result.stages.qualification.result;
  assert.deepEqual(existingGraph.nodes, ["rotated-obs_existing"]); assert.equal(existingGraph.sourceKey, "source_old");
  assert.deepEqual(freshGraph.nodes, ["rotated-obs_fresh"]); assert.equal(freshGraph.sourceKey, "source_new");
  assert.deepEqual(pages, [0, 500]);
  assert.deepEqual(s.calls.sdk.filter(c => c.id === "state::get").map(c => [c.payload.scope,c.payload.key]), [[s.scopes[1].scope,"obs_fresh"],[s.scopes[1].scope,"obs_existing"],[s.scopes[0].scope,"obs_existing"],[s.scopes[1].scope,"obs_fresh"],[s.scopes[0].scope,"obs_fresh"]]);
  assert(!s.calls.sdk.some(c => c.id === "state::list" && c.payload.scope.startsWith("mem:graph:")));
});
for (const change of ["source", "project"]) test("operating receipt rejects a reused node ID after its active " + change + " changes", async () => {
  const s = scenario({ graphQuery(query, observations) {
    const first = observations[0];
    const node = { id: "reused", project: first.project, sourceObservationIds: [first.id] };
    if (query.startNodeId && change === "source") node.sourceObservationIds = ["unrelated"];
    if (query.startNodeId && change === "project") node.project = "foreign";
    return fullPage(query,query.startNodeId ? [node] : [node,linkedNodes(observations)[1]]);
  } });
  await assert.rejects(runNativeOperatingE2e(s.input, s.dependencies), /Queried graph node no longer links|invalid scoped node page/);
  assert.equal(s.calls.saved.length, 1); assert.equal(s.calls.saved[0].success, false); assert.equal(s.calls.shutdowns, 1);
});
test("nonfixture baseline preserves wx output and SDK cleanup", async () => { const s = scenario(); const result = await runNativeOperatingE2e({ ...s.input, mode: "baseline" }, s.dependencies); assert.equal(result.observations, 1); assert.equal(s.calls.writes.length, 1); assert.equal(s.calls.writes[0].flags.flag, "wx"); assert.equal(s.calls.saved.length, 0); assert.equal(s.calls.http.length, 0); assert.equal(captureCalls(s).length, 0); assert.equal(s.calls.shutdowns, 1); });

for (const [name, mutate] of [
  ["epoch", result => { result.graphEpoch = NEXT_EPOCH; }],
  ["sourceKey", result => { result.sourceKeyDigest = hash("a different key"); }],
  ["revision", result => { result.inputDigest = hash("earlier content"); }],
  ["partial-coverage", result => { result.coverage.nextOffset--; }],
  ["foreign-length", result => { result.coverage.nextOffset++; result.coverage.totalLength++; }],
  ["restored-verified", result => { result.importedGraphVerified = true; }],
  ["unverified-import", result => { result.importedGraphVerified = false; }],
  ["legacy-fresh", result => { delete result.sourceKeyDigest; }],
]) test("rejects fresh receipt with incompatible " + name, async () => {
  const s = scenario({ resultRow(result) { if (result.id === "obs_fresh") mutate(result); return result; } });
  await assert.rejects(s.run());
  assert.equal(s.calls.saved[0].success, false);
  assert.equal(s.calls.saved[0].failedStage, "qualification");
});
test("a legacy receipt can establish an existing current link only", async () => {
  const s = scenario({ resultRow(result) { if (result.id === "obs_existing") delete result.sourceKeyDigest; return result; } });
  const stage = (await s.run()).result.stages.qualification.result;
  assert.equal(stage.existingGraph.status, "current-linked-node");
  assert(!Object.hasOwn(stage.existingGraph, "extraction"));
  assert.equal(stage.freshGraph.status, "verified-extraction");
});
for (const field of ["revision","source key"]) test("rereads current " + field + " from the exact native observation", async () => {
  const s = scenario({ editRows(rows, scope, ordinal) {
    if (ordinal >= 4) {
      if (field === "revision") rows[1].title += " changed";
      else rows[1].codexSource.key += "_changed";
    }
    return rows;
  } });
  await assert.rejects(s.run(), /observation changed during verification/);
  assert.equal(s.calls.saved[0].success, false);
});
for (const when of ["discovery","recheck"]) {
  for (const [name, mutate] of [
    ["offset", p => { p.offset++; }], ["limit", p => { p.limit--; }], ["short", p => { p.totalNodes++; }],
    ["overfull", p => { p.totalNodes = 0; }], ["fraction", p => { p.totalNodes = .5; }],
    ["unknown-total", p => { delete p.totalsExact; }], ["inexact", p => { p.totalsExact = false; }],
    ["missing-epoch", p => { delete p.graphEpoch; }], ["duplicate-node", p => { p.nodes.push(p.nodes[0]); p.totalNodes++; }],
  ]) test("rejects a matching node on an invalid " + when + " page: " + name, async () => {
    const s = scenario({ graphQuery(q, observations) {
      const nodes = linkedNodes(observations).filter(n => !q.startNodeId || q.startNodeId === n.id);
      const p = fullPage(q,nodes);
      if (Boolean(q.startNodeId) === (when === "recheck")) mutate(p);
      return p;
    } });
    await assert.rejects(s.run(), /Graph link unverified/);
    assert.equal(s.calls.http.filter(c=>c.url.endsWith("graph/query")).length, when === "discovery" ? 1 : 2);
  });
}
test("rejects a generation switch between discovery and recheck", async () => {
  const s = scenario({ graphQuery(q, observations) {
    const p = fullPage(q, linkedNodes(observations));
    if (q.startNodeId) p.graphEpoch = NEXT_EPOCH;
    return p;
  } });
  await assert.rejects(s.run(), /epoch changed/);
});
for (const mode of ["synthetic","operating-wrapper"]) test("shared graph call limit stops " + mode + " before dispatch nine", async () => {
  const s = scenario({ graphQuery(q, observations) {
    if (q.startNodeId) return fullPage(q, linkedNodes(observations).slice(0,1));
    const page = Array.from({length:q.limit}, (_, i) => ({ id: "decoy-"+(q.offset+i), project:q.project, sourceObservationIds:[] }));
    if (q.offset===0) page[0]=linkedNodes(observations)[0];
    return fullPage(q,page,10000);
  } });
  await assert.rejects(mode === "synthetic" ? s.run() : runNativeOperatingE2e(s.input,s.dependencies), /unverified: graph request budget exhausted/);
  assert.equal(s.calls.http.filter(c=>c.url.endsWith("graph/query")).length,8);
  assert.equal(s.calls.saved[0].success,false);
});
test("source projection strips ambient UI and measures UTF-16 coverage", async () => {
  const s=scenario({ ambient:true });
  assert.equal((await s.run()).result.stages.qualification.result.freshGraph.status, "verified-extraction");
});

test("an explicitly empty legacy epoch binds a new source-key receipt", async () => {
  const s = scenario({ resultRow(r) { r.graphEpoch = ""; return r; }, graphQuery(q, observations) {
    return { ...fullPage(q, linkedNodes(observations)), graphEpoch: "" };
  } });
  assert.equal((await s.run()).result.stages.qualification.result.freshGraph.graphEpoch,"");
});
for (const reason of ["changed count","overlapping IDs","early last page"]) test("discovery rejects " + reason + " even when the next page links", async () => {
  const s = scenario({ graphQuery(q, observations) {
    if (q.offset === 0) {
      const rows = Array.from({length:500},(_, i)=>({id:"previous-"+i,project:q.project,sourceObservationIds:[]}));
      return {...fullPage(q,rows,502),truncated:reason !== "early last page"};
    }
    const rows = linkedNodes(observations);
    if (reason === "changed count") rows.push({id:"new",project:q.project,sourceObservationIds:[]});
    else if (reason === "overlapping IDs") rows[1].id="previous-0";
    return fullPage(q,rows,500+rows.length);
  } });
  await assert.rejects(s.run(),/Graph link unverified/);
  assert.equal(s.calls.saved[0].success,false);
});
test("only the bound extraction fields appear in qualification evidence", async () => {
  const s=scenario({ resultRow(r) { r.unexpected="SYNTHETIC_PRIVATE_EXTRA";r.coverage.extra=r.unexpected;return r; } });
  const result=(await s.run()).result;
  assert(!JSON.stringify(result).includes("SYNTHETIC_PRIVATE_EXTRA"));
});

for (const mode of ["synthetic","operating-wrapper"]) test("same epoch and count cannot combine disjoint node revisions in " + mode, async () => {
  const observed = [];
  const s = scenario({ graphQuery(q, observations) {
    const rows = linkedNodes(observations);
    const revision = (q.offset === 0 ? "a" : "b").repeat(64);
    observed.push(revision);
    const nodes = q.offset === 0
      ? [rows[0], ...Array.from({length:499}, (_,i) => ({ id:"old-page-"+i, project:q.project, sourceObservationIds:[] }))]
      : [rows[1]];
    return { ...fullPage(q, nodes, 501), graphRevision: revision };
  } });
  const run = mode === "synthetic" ? s.run() : runNativeOperatingE2e(s.input,s.dependencies);
  await assert.rejects(run,/active graph revision changed or unavailable/);
  assert.equal(observed.length,2);
  assert.equal(s.calls.saved[0].success,false);
});
for (const at of ["discovery","first ID","last ID"]) test("missing graph revision at " + at + " leaves qualification incomplete", async () => {
  let graphCalls=0;
  const s=scenario({graphQuery(q,observations){
    graphCalls++;
    const page=fullPage(q,linkedNodes(observations).filter(n=> !q.startNodeId || q.startNodeId===n.id));
    if (graphCalls==={"discovery":1,"first ID":2,"last ID":3}[at]) delete page.graphRevision;
    return page;
  }});
  await assert.rejects(s.run(),/revision changed or unavailable/);
  assert.equal(s.calls.saved[0].success,false);
});
test("a new publication between the two ID rechecks invalidates both proofs", async () => {
  const s=scenario({graphQuery(q,observations){
    const nodes=linkedNodes(observations);
    const p=fullPage(q,nodes.filter(n=> !q.startNodeId || q.startNodeId===n.id));
    if(q.startNodeId===nodes[1].id) p.graphRevision="b".repeat(64);
    return p;
  }});
  await assert.rejects(s.run(),/revision changed or unavailable/);
  assert.equal(s.calls.http.filter(c=>c.url.endsWith("graph/query")).length,3);
});
test("ordinary Qwen progression waits for the fresh receipt before opening the joint revision", async () => {
  const order = [];
  const s=scenario({pendingFreshReads:1, onResultRead(ordinal){order.push(ordinal===1?"pending":"ready");},
    graphQuery(q,observations){
      order.push(q.startNodeId ? "ID" : "discover");
      const nodes=linkedNodes(observations);
      return { ...fullPage(q,nodes.filter(n=>!q.startNodeId || q.startNodeId===n.id)), graphRevision:"b".repeat(64) };
    }});
  const { result,budget }=await s.run();
  const {existingGraph,freshGraph}=result.stages.qualification.result;
  assert.deepEqual(order,["pending","ready","discover","ready","ready","ID","ID"]);
  assert.equal(existingGraph.graphRevision,"b".repeat(64));
  assert.equal(freshGraph.graphRevision,existingGraph.graphRevision);
  assert.equal(budget.counts.graph,3);
});
test("a fresh receipt replaced after readiness is verified from canonical state inside the window", async()=>{
  let fetching=false;
  const s=scenario({graphQuery(q,observations){fetching=true;return fullPage(q,linkedNodes(observations));},
    resultRow(r){if(fetching && r.id==="obs_fresh")r.inputDigest=hash("changed while verifying");return r;}});
  await assert.rejects(s.run(),/input digest mismatch/);
  assert.equal(s.calls.saved[0].success,false);
});

test("a partially extracted source finishes before the revision window opens", async () => {
  let reads=0, discoveries=0;
  const s=scenario({ resultRow(result) {
    if(result.id==="obs_fresh" && ++reads===1) result.coverage.nextOffset--;
    return result;
  }, graphQuery(q,observations) {
    assert(reads>=2);
    if(q.offset===0) discoveries++;
    return fullPage(q,linkedNodes(observations).filter(n=>!q.startNodeId||q.startNodeId===n.id));
  }});
  s.scopes[1].rowCounts.push(2);
  assert.equal((await s.run()).result.success,true);
  assert.equal(discoveries,1);
});

function wideGraphHintScenario(change = () => {}) {
  const queries = [];
  const s = scenario({ graphQuery(q, observations) {
    queries.push(q);
    const [old, fresh] = linkedNodes(observations).map(n => ({...n, sourceSessionIds:[observations[0].sessionId]}));
    const other = i => ({id:"other_"+i, project:old.project, sourceSessionIds:[], sourceObservationIds:[]});
    // Old and fresh links lie at opposite ends of a 4002-node exact graph.
    const byIndex = i => i === 0 ? old : i === 4001 ? fresh : other(i);
    const rows = q.startNodeId ? [old, fresh].filter(n => n.id === q.startNodeId) :
      Array.from({length:Math.min(q.limit,4002-q.offset)}, (_,i) => byIndex(q.offset+i));
    const reply = fullPage(q,rows,q.startNodeId ? rows.length : 4002);
    change(reply,q,queries.length);
    return reply;
  }});
  s.input.config.graphNodeHints = {obs_existing:"node_old",obs_fresh:"node_new"};
  return {s,queries};
}

test("exact graph hints join mixed-age source nodes outside one bounded project inventory", async () => {
  const {s,queries}=wideGraphHintScenario();
  const {result,budget}=await s.run();
  assert.deepEqual(queries.map(q=>q.startNodeId),["node_old","node_new","node_old","node_new"]);
  assert.equal(budget.counts.graph,4);
  assert.equal(result.stages.qualification.result.freshGraph.sourceId,"obs_fresh");
  assert.equal(result.stages.qualification.result.existingGraph.sourceId,"obs_existing");
});

test("exact graph hints cannot attest a neighbor or another session", async () => {
  for(const alter of [
    reply=>{reply.nodes[0].id="a_neighbor";},
    reply=>{reply.nodes[0].sourceSessionIds=["foreign"];},
    reply=>{reply.nodes[0].sourceObservationIds=["other"];},
  ]){
    const {s}=wideGraphHintScenario((reply,_q,n)=>{if(n===2)alter(reply);});
    await assert.rejects(s.run(),/hint|exact project and source/);
    assert.equal(s.calls.saved.at(-1)?.verificationPassed,undefined);
  }
});

test("exact graph hints require both selected IDs and preserve the revision across final confirmation", async () => {
  const invalid=wideGraphHintScenario();
  invalid.s.input.config.graphNodeHints={obs_existing:"node_old",other:"node_new"};
  await assert.rejects(invalid.s.run(),/hint/);
  assert.equal(invalid.queries.length,0);
  const changed=wideGraphHintScenario((reply,_q,n)=>{if(n===4)reply.graphRevision="e".repeat(64);});
  await assert.rejects(changed.s.run(),/revision changed or unavailable/);
  assert.equal(changed.queries.length,4);
});
