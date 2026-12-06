import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve, join, relative, win32 } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { TARGET_WITH_PRETRANSITION_HOLDS, runNativeCaptureE2e } from "./native-capture-e2e.mjs";
import { readNativeEvent, readPinnedNativeEventInput, boundedEventJson } from "./native-event-read.mjs";
import { saveUnconfirmedEvidence } from "./native-evidence-store.mjs";
import { stripCodexAmbientUiBlocks } from "../hooks/codex-visibility.mjs";
import { recallRequestText } from "../hooks/codex-turn.mjs";
import { promptDigest } from "../hooks/codex-recall-evidence.mjs";
import { createNativeDispatchBudget, MAX_NATIVE_GRAPH_REQUESTS, validateNativeFixture } from "./native-dispatch-budget.mjs";
import { createNativeFixtureStateReader } from "./native-fixture-state.mjs";
import { captureProtectedPreservation, verifyProtectedPreservation } from "./protected-preservation.mjs";
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const childPath = (root, path) => {
  const target = resolve(root, path); assert(!relative(resolve(root), target).startsWith(".."), "Path outside installation"); return target;
};
const nativeDependencies = {
  readFile, writeFile, fetch: (...args) => fetch(...args), save: saveUnconfirmedEvidence, secret: () => process.env.AGENTMEMORY_SECRET,
  loadDiagnostics: path => import(pathToFileURL(path)),
  registerWorker: async (packageRoot, engineUrl) => {
    const { registerWorker } = await import(pathToFileURL(join(packageRoot, "node_modules/iii-sdk/dist/index.mjs")));
    return registerWorker(engineUrl);
  },
};

// Metadata production is explicit and separate from run. The existing verifier
// continues to check its independently fixed file pin once, without refreshing it.
export async function produceNativeRecallFilePin(config, dependencies = nativeDependencies) {
  assert(config && !Object.hasOwn(config, "fixture"), "Fixture pin production is unavailable");
  const json = async path => JSON.parse((await dependencies.readFile(path, "utf8")).replace(/^\uFEFF/, ""));
  const install = resolve(config.installRoot), installed = await json(join(install, "config/install-manifest.json"));
  const manifestBytes = await dependencies.readFile(join(config.releaseRoot, "release-manifest.json")), manifest = JSON.parse(manifestBytes);
  assert(installed.installation_status === "activated" && installed.release_revision === config.expectedRevision &&
    manifest.release_revision === config.expectedRevision && hash(manifestBytes) === installed.release_manifest_sha256?.toLowerCase(), "Recall pin candidate differs from the active installation");
  const workspace = await json(join(install, "config/codex-workspace.json"));
  const sourceRoot = workspace.codex_source_root ?? join(homedir(), ".codex");
  assert(win32.isAbsolute(sourceRoot) && typeof config.sourceRoot === "string" &&
    win32.resolve(config.sourceRoot).toLowerCase() === win32.resolve(sourceRoot).toLowerCase(), "Recall source root differs from the managed profile");
  const relative = join(installed.package_relative_path, "dist/diagnostics.mjs"), path = childPath(install, relative);
  const entry = manifest.immutable_files?.find(file => file.path === relative.replaceAll("\\", "/"));
  assert(entry && hash(await dependencies.readFile(path)) === entry.sha256.toLowerCase(), "Installed recall reader differs from the candidate manifest");
  const diagnostics = await dependencies.loadDiagnostics(path);
  return diagnostics.readNativeRecallFilePin({ sourceRoot, relativePath: config.relativePath, scope: config.scope });
}
export const runNativeOperatingE2e = (input, dependencies = nativeDependencies) => {
  assert(input.config && !Object.hasOwn(input.config, "fixture"), "Fixture CLI execution is unavailable");
  return executeOperating(input, dependencies);
};
export const runSyntheticNativeOperatingE2e = (input, dependencies) => {
  assert(input.fixturePlan?.executionMode === "synthetic-only" && Object.keys(input.fixturePlan).length === 3 && ["executionMode", "budget", "state"].every(key => Object.hasOwn(input.fixturePlan, key)), "Unverified fixture is unavailable");
  const required = ["readFile", "writeFile", "registerWorker", "fetch", "save", "secret", "now", "schedule", "cancel", "record"];
  assert(dependencies && Object.keys(dependencies).length === required.length && required.every(key => typeof dependencies[key] === "function"), "Injected synthetic effects are required");
  assert.equal(input.mode, "run");
  const b = input.fixturePlan.budget;
  const f = validateNativeFixture({ fixture: b.fixture, observed: b.observed, allowedRoot: b.allowedRoot, forbiddenRoots: b.forbiddenRoots });
  const c = input.config;
  for (const key of ["installRoot", "workspaceRoot", "sourceRoot", "project", "sessionId", "query", "apiUrl", "engineUrl"]) assert.equal(c[key], input.fixturePlan.budget.fixture[key], "Fixture configuration mismatch");
  assert.equal(c.expectedRevision, f.runtime);
  for (const [key, leaf] of [["releaseRoot", "release"], ["baselinePath", "baseline.json"], ["evidenceRoot", "evidence"]]) assert.equal(win32.normalize(c[key]).toLowerCase(), win32.join(f.workspaceRoot, leaf), "Fixture evidence path mismatch");
  const fixed = structuredClone(input);
  return executeOperating(fixed, dependencies, fixed.fixturePlan);
};
// Scoped HTTP responses carry the pinned graph epoch. Count discovery and ID lookups together.
function createActiveGraphReader(request, project, sessionId, signal, hints) {
  let epoch, revision;
  let used = 0;
  const page = async (params) => {
    signal.throwIfAborted();
    assert(used < MAX_NATIVE_GRAPH_REQUESTS, "Graph link unverified: graph request budget exhausted");
    used++;
    const response = await request("graph/query", { project, ...params }, { signal });
    assert.equal(response.status, 200, "Graph link unverified: active graph request failed");
    const value = response.body;
    const offset = params.offset ?? 0;
    assert(value && value.totalsExact === true && Array.isArray(value.nodes), "Graph link unverified: incomplete node inventory");
    assert(value.offset === offset && value.limit === params.limit, "Graph link unverified: wrong page bounds");
    assert(Number.isSafeInteger(value.totalNodes) && value.totalNodes >= offset &&
      value.nodes.length === Math.min(params.limit, value.totalNodes - offset), "Graph link unverified: incomplete node page");
    assert(typeof value.truncated === "boolean" &&
      (offset + value.nodes.length === value.totalNodes || value.truncated), "Graph link unverified: inconsistent pagination");
    const validEpoch = typeof value.graphEpoch === "string" && (value.graphEpoch === "" ||
      Number.isFinite(Date.parse(value.graphEpoch)) || /^generation:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.graphEpoch));
    assert(validEpoch && (epoch === undefined || value.graphEpoch === epoch), "Graph link unverified: active graph epoch changed or unavailable");
    assert(typeof value.graphRevision === "string" && /^[0-9a-f]{64}$/.test(value.graphRevision) &&
      (revision === undefined || value.graphRevision === revision), "Graph link unverified: active graph revision changed or unavailable");
    epoch = value.graphEpoch;
    revision = value.graphRevision;
    const ids = new Set();
    for (const node of value.nodes) {
      assert(node?.project === project && typeof node.id === "string" && node.id && !ids.has(node.id),
        "Graph link unverified: invalid scoped node page");
      ids.add(node.id);
    }
    return value;
  };
  const isLinked = (node, sourceId) => Array.isArray(node.sourceObservationIds) && node.sourceObservationIds.includes(sourceId);
  const confirm = async (sourceId, nodeId) => {
    const checked = await page({ startNodeId: nodeId, maxDepth: 1, limit: 20 });
    const verified = checked.nodes.filter(node => isLinked(node, sourceId) &&
      (hints === undefined || (Array.isArray(node.sourceSessionIds) && node.sourceSessionIds.includes(sessionId))));
    assert(verified.some(node => node.id === nodeId), "Queried graph node no longer links the exact project and source");
    return { nodes: verified.map(node => node.id), queried: checked.nodes.length };
  };
  return {
    async discover(sourceIds) {
      // Hints select an address only. Check the current scoped HTTP response on both sides of the receipt reads.
      if (hints !== undefined) {
        assert(hints && typeof hints === "object" && !Array.isArray(hints) &&
          Object.keys(hints).length === sourceIds.length && sourceIds.every(id =>
            Object.hasOwn(hints, id) && typeof hints[id] === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:@+~-]{0,255}$/.test(hints[id])),
          "Graph link unverified: valid hints for every exact source are required");
        const selected = new Map();
        for (const id of sourceIds) {
          await confirm(id, hints[id]);
          selected.set(id, hints[id]);
        }
        return { graphEpoch: epoch, graphRevision: revision, selected };
      }
      const limit = 500;
      let total;
      const seen = new Set();
      const selected = new Map();
      for (let offset = 0; ; offset += limit) {
        const result = await page({ offset, limit });
        assert(total === undefined || total === result.totalNodes, "Graph link unverified: source inventory changed between pages");
        total = result.totalNodes;
        for (const node of result.nodes) {
          assert(!seen.has(node.id), "Graph link unverified: repeated discovery page entry");
          seen.add(node.id);
          for (const id of sourceIds) {
            if (!selected.has(id) && isLinked(node, id)) selected.set(id, node.id);
          }
        }
        if (selected.size === sourceIds.length) return { graphEpoch: epoch, graphRevision: revision, selected };
        assert(offset + result.nodes.length < total, "No linked node verified for every source in the scoped graph");
      }
    },
    confirm,
  };
}

// Match graphObservationDigest(sanitizeCodexProcessingObservation(row)) in the installed worker.
function nativeGraphInput(source, project, sessionId, sourceId) {
  assert(source?.project === project && source.sessionId === sessionId && source.id === sourceId &&
    !source.deleted && source.emptyDeletion?.state !== "deleted" &&
    typeof source.codexSource?.key === "string" && source.codexSource.key.length &&
    typeof source.title === "string" && typeof source.narrative === "string" && typeof source.type === "string" &&
    Array.isArray(source.concepts) && Array.isArray(source.files), "Graph link unverified: canonical native observation unavailable");
  const visible = stripCodexAmbientUiBlocks(source.narrative);
  const projection = { id: source.id, title: source.title, narrative: visible.trim() ? visible : source.narrative,
    concepts: source.concepts, files: source.files, type: source.type };
  return { sourceKeyDigest: hash(source.codexSource.key), inputDigest: hash(JSON.stringify({ version: 1, sessionId, ...projection })),
    totalLength: JSON.stringify(projection).length };
}
async function executeOperating({ mode, config, executionId, nativeInput }, dependencies, fixturePlan = null) {
  const { readFile, writeFile, registerWorker, fetch, save, secret } = dependencies;
  const scoped = config.profile === TARGET_WITH_PRETRANSITION_HOLDS;
  assert(config.profile === undefined || config.profile === "full" || scoped, "Unsupported operating qualification profile");
  let scopedApi, scopedEngine;
  if (scoped) {
    scopedApi = new URL(config.apiUrl ?? "http://127.0.0.1:3111/agentmemory/");
    scopedEngine = new URL(config.engineUrl ?? "ws://127.0.0.1:49134");
    for (const [url, protocol, path] of [[scopedApi, "http:", "/agentmemory/"], [scopedEngine, "ws:", "/"]]) {
      assert(url.protocol === protocol && ["127.0.0.1", "[::1]"].includes(url.hostname) && url.href === url.origin + path,
        "Scoped operating verification requires exact loopback endpoints");
    }
    if (mode === "run") {
      assert(typeof executionId === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(executionId),
        "An explicit execution ID is required for the scoped run");
      assert(!fixturePlan && config.requireFreshGraph === true && nativeInput, "A fresh native original is required for the scoped run");
      assert(config.nativeEventPin?.session_id === config.sessionId && config.nativeEventPin.project === config.project &&
        config.nativeEventPin.executionId === executionId, "Native event pin does not match the requested execution");
    }
  }
  const json = async path => JSON.parse(await readFile(path, "utf8"));
  let sdk, budget, stateReader, rawRequest;
  try {
    const install = resolve(config.installRoot);
    if (fixturePlan) {
      const scope = { fixture: fixturePlan.budget.fixture, observed: fixturePlan.budget.observed, allowedRoot: fixturePlan.budget.allowedRoot, forbiddenRoots: fixturePlan.budget.forbiddenRoots };
      const common = { now: dependencies.now, schedule: dependencies.schedule, cancel: dependencies.cancel, record: dependencies.record };
      budget = createNativeDispatchBudget(fixturePlan.budget, { ...common, trigger: (id, payload, options) => sdk.trigger({ function_id: id, payload }, options), request: (...args) => rawRequest(...args) });
      stateReader = createNativeFixtureStateReader({ scope, plan: fixturePlan.state, deadlineMs: fixturePlan.budget.deadlineMs }, { ...common, read: (scope, options) => sdk.trigger({ function_id: "state::list", payload: { scope } }, options) });
    }
  const installed = await json(join(install, "config/install-manifest.json"));
  let preservationOptions, before, baselineSha256;
  if (scoped) {
    const serviceConfig = await json(join(install, "data/iii-config.managed.yaml"));
    const managers = serviceConfig.workers.filter(worker => worker.name === "iii-worker-manager");
    assert(managers.length === 1, "Installed engine configuration is ambiguous");
    const httpConfig = await json(join(install, "data/iii-http.managed.yaml"));
    for (const [endpoint, listener] of [[scopedEngine, managers[0].config], [scopedApi, httpConfig]]) {
      const host = endpoint.hostname === "[::1]" ? "::1" : endpoint.hostname;
      assert(listener?.host === host && Number.isInteger(listener.port) && listener.port === Number(endpoint.port || 80),
        "Scoped verifier endpoint differs from the installed listener");
    }
    assert(installed.installation_status === "activated" && /^[a-f0-9]{64}$/.test(config.preservationPredecessorManifestSha256 ?? ""),
      "An activated installation and pinned predecessor manifest are required");
    preservationOptions = { selectionBytes: await readFile(config.selectionPath), expectedSelectionSha256: config.preservationSelectionSha256 };
    assert(hash(preservationOptions.selectionBytes) === preservationOptions.expectedSelectionSha256, "PRESERVATION_SELECTION_PIN_MISMATCH");
    const installedManifest = installed.release_manifest_sha256.toLowerCase();
    if (mode === "baseline") {
      assert(installedManifest === config.preservationPredecessorManifestSha256, "Preservation baseline requires the expected predecessor");
    } else {
      const bytes = await readFile(config.baselinePath);
      baselineSha256 = hash(bytes);
      assert(baselineSha256 === config.preservationBaselineSha256, "PRESERVATION_BASELINE_PIN_MISMATCH");
      before = JSON.parse(bytes);
      assert(installedManifest !== config.preservationPredecessorManifestSha256 &&
        before.manifestSha256 === config.preservationPredecessorManifestSha256 && before.release && before.release !== installed.release_revision &&
        Date.parse(before.at) < Date.parse(installed.verified_at_utc), "Preservation baseline must predate this activation on the pinned predecessor");
    }
  }
  const packageRoot = childPath(install, installed.package_relative_path);
  sdk = await registerWorker(packageRoot, config.engineUrl ?? "ws://127.0.0.1:49134");
  const trigger = budget?.trigger ?? ((id, payload) => sdk.trigger({ function_id: id, payload }));
  const rows = stateReader ? (...args) => stateReader.rows(...args) : async scope => (await trigger("state::list", { scope })).map(row => row.value ?? row);
  const preservationReader = {
    get: (scope, key, { signal }) => sdk.trigger({ function_id: "state::get", payload: { scope, key } }, { signal }),
    readAuthCiphertext: ({ signal }) => readFile(join(install, "config/secret.dpapi"), { signal }),
  };
  if (mode === "baseline") {
    if (scoped) {
      const snapshot = await captureProtectedPreservation(preservationOptions, preservationReader, AbortSignal.timeout(config.deadlineMs ?? 300000));
      const current = await json(join(install, "config/install-manifest.json"));
      for (const key of ["installation_status", "release_revision", "release_manifest_sha256", "verified_at_utc"]) {
        assert(current[key] === installed[key], "Predecessor changed during preservation baseline");
      }
      const at = new Date().toISOString();
      assert(Date.parse(installed.verified_at_utc) <= Date.parse(at), "Predecessor activation must precede preservation baseline");
      const bytes = Buffer.from(JSON.stringify({ at, release: installed.release_revision, manifestSha256: config.preservationPredecessorManifestSha256, protectedPreservation: snapshot }, null, 2));
      await writeFile(config.baselinePath, bytes, { flag: "wx" });
      return { baseline: config.baselinePath, baselineSha256: hash(bytes), observations: snapshot.sessions.reduce((n, s) => n + s.observations.length, 0) };
    }
    const selection = await json(config.selectionPath); const sessions = [];
    for (const selected of selection.rows) {
      const current = await rows("mem:obs:" + selected.id), byId = new Map(current.map(row => [row.id, row]));
      sessions.push({ id: selected.id, identities: selected.identities.map(prior => { const row = byId.get(prior.id); assert(row, "Baseline observation missing"); return { id: row.id, narrativeDigest: hash(JSON.stringify(row.narrative) ?? "undefined"), source: row.codexSource, deleted: row.deleted }; }) });
    }
    await writeFile(config.baselinePath, JSON.stringify({ at: new Date().toISOString(), release: installed.release_revision, authHash: hash(await readFile(join(install, "config/secret.dpapi"))), sessions }, null, 2), { flag: "wx" });
    return { baseline: config.baselinePath, observations: sessions.reduce((n, s) => n + s.identities.length, 0) };
  } else {
    assert.equal(mode, "run");
    const manifestBytes = await readFile(join(config.releaseRoot, "release-manifest.json")), manifest = JSON.parse(manifestBytes);
    assert.equal(installed.installation_status, "activated"); assert.equal(installed.release_revision, config.expectedRevision);
    assert.equal(hash(manifestBytes), installed.release_manifest_sha256.toLowerCase());
    const workerRelative = join(installed.package_relative_path, "dist/index.mjs"), runtimeHash = hash(await readFile(childPath(install, workerRelative)));
    assert.equal(runtimeHash, hash(await readFile(join(config.releaseRoot, "payload", workerRelative))));
    const identity = { sourceCommit: manifest.source_commit, runtime: installed.release_revision, runtimeHash, releaseManifestHash: hash(manifestBytes), node: process.version,
      verifierHash: hash(await readFile(new URL("./native-capture-e2e.mjs", import.meta.url))), operatingWrapperHash: hash(await readFile(new URL(import.meta.url))), activationAt: installed.verified_at_utc,
      gitHead: { status: "not-queried", reason: "Qualified release identity verified by installed manifest and payload bytes" } };
    rawRequest = async (route, body, { signal } = {}) => {
      const response = await fetch((config.apiUrl ?? "http://127.0.0.1:3111/agentmemory/") + route, { method: body ? "POST" : "GET", ...(scoped ? { redirect: "error" } : {}), headers: { authorization: "Bearer " + secret(), "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000) });
      return { status: response.status, body: await response.json() };
    };
    if (fixturePlan) {
      assert.equal(identity.sourceCommit, fixturePlan.budget.fixture.sourceCommit);
      assert.equal(identity.releaseManifestHash, fixturePlan.budget.fixture.releaseManifestHash);
    }
    const request = budget?.request ?? rawRequest;
    let observations, row, natural, naturalExtraction, localQwen, expectedWorkerStartedAt, automaticRecall;
    let verificationQuery = config.query;
    if (scoped) {
      const pin = config.nativeEventPin;
      assert.equal(pin.activated_at, identity.activationAt, "Native original belongs to a different activation");
      const { native, query } = await readPinnedNativeEventInput(nativeInput, pin);
      assert(config.query === undefined || query === config.query, "Native verification query differs");
      verificationQuery = query;
      const statusBefore = await request("status?nativeLimit=100");
      expectedWorkerStartedAt = statusBefore.body?.nativeCapture?.batch?.workerStartedAt;
      assert(statusBefore.status === 200 && typeof expectedWorkerStartedAt === "string" && Number.isFinite(Date.parse(expectedWorkerStartedAt)),
        "Operating worker identity unavailable before native preflight");
      const canonicalGet = (scope, key) => sdk.trigger({ function_id: "state::get", payload: { scope, key } }, { signal: AbortSignal.timeout(20000) });
      natural = await readNativeEvent({ native, query, project: config.project, sessionId: config.sessionId,
        agentId: pin.agent_id, activatedAt: identity.activationAt }, { canonicalGet, request: async ({ method, path, body }) => {
        const response = await fetch(new URL(path, scopedApi.origin), { method, redirect: "error", signal: AbortSignal.timeout(60000),
          headers: { authorization: "Bearer " + secret(), ...(body ? { "content-type": "application/json" } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}) });
        return boundedEventJson(response);
      } });
      const id = "obs_codex_" + natural.native_original.source_key;
      assert.equal(id, pin.observation_id, "Natural observation differs from the event pin");
      assert(id !== config.existingGraphObservationId, "Fresh and preserved graph samples require distinct native observations");
      row = await canonicalGet("mem:obs:" + config.sessionId, id);
      assert(row?.codexSource?.key === natural.observation.source_key && hash(row.narrative) === natural.observation.body_sha256,
        "Natural observation changed before qualification");
      // The app's user item ID and the rollout message ID can differ on the same real turn.
      const recallPin = pin.recall, user = native.user;
      assert(recallPin && user?.id === recallPin.ui_message_id && typeof user.id === "string" && user.id.length > 0 &&
        user.textTruncated === false && typeof user.text === "string" && user.text.trim() &&
        user.text.length < native.maxOutputCharsPerItem && hash(user.text) === recallPin.body_sha256 &&
        /^obs_codex_[a-f0-9]{64}$/.test(recallPin.observation_id), "Native user input differs from its recall pin");
      const session = await canonicalGet("mem:sessions", config.sessionId);
      const userRow = await canonicalGet("mem:obs:" + config.sessionId, recallPin.observation_id);
      const requestText = recallRequestText(user.text);
      assert(requestText && userRow?.id === recallPin.observation_id && userRow?.codexSource?.kind === "user" && typeof userRow.narrative === "string" &&
        hash(userRow.narrative) === userRow.codexSource.textDigest &&
        Date.parse(userRow.timestamp) >= Math.max(Date.parse(identity.activationAt), native.turn.startedAt * 1000) &&
        Date.parse(userRow.timestamp) <= Date.parse(row.timestamp), "Canonical user input is outside the pinned turn");
      const workspace = await json(join(install, "config/codex-workspace.json"));
      const sourceRoot = workspace.codex_source_root ?? join(homedir(), ".codex");
      assert(win32.isAbsolute(sourceRoot) && typeof config.sourceRoot === "string" &&
        win32.resolve(config.sourceRoot).toLowerCase() === win32.resolve(sourceRoot).toLowerCase(),
        "Recall source root differs from the managed profile");
      const diagnosticRelative = join(installed.package_relative_path, "dist/diagnostics.mjs");
      const diagnosticPath = childPath(install, diagnosticRelative);
      const diagnosticEntry = manifest.immutable_files?.find(file => file.path === diagnosticRelative.replaceAll("\\", "/"));
      assert(diagnosticEntry && hash(await readFile(diagnosticPath)) === diagnosticEntry.sha256.toLowerCase(),
        "Installed recall reader differs from the candidate manifest");
      const diagnostics = await dependencies.loadDiagnostics(diagnosticPath);
      automaticRecall = await diagnostics.readNativeRecallProof({
        sourceRoot, relativePath: session?.codexNativeCapture?.source?.relativePath,
        scope: { sessionId: config.sessionId, project: config.project, agentId: pin.agent_id,
          cwd: session?.cwd, sourceIdentityDigest: recallPin.source_identity_sha256 },
        session, observation: userRow,
        userPin: { turnId: native.turn.id, uiItemId: user.id, observationId: userRow.id, bodyDigest: hash(user.text), promptDigest: promptDigest(requestText) },
        filePin: { dev: recallPin.dev, ino: recallPin.ino },
      }, AbortSignal.timeout(10000));
      assert(diagnostics.isNativeRecallProof(automaticRecall), "Missing native recall source evidence");
      // Discovery and drain can schedule graph work. The sample must already be complete before either can run.
      const expected = nativeGraphInput(row, config.project, config.sessionId, id);
      naturalExtraction = await canonicalGet("mem:graph:results:" + config.sessionId, id);
      assert(naturalExtraction?.version === 1 && naturalExtraction.id === id && naturalExtraction.project === config.project &&
        naturalExtraction.sessionId === config.sessionId && naturalExtraction.outcome === "extracted" &&
        naturalExtraction.importedGraphVerified === undefined && naturalExtraction.sourceKeyDigest === expected.sourceKeyDigest &&
        naturalExtraction.inputDigest === expected.inputDigest && typeof naturalExtraction.graphEpoch === "string" &&
        typeof naturalExtraction.analyzer === "string" && naturalExtraction.analyzer.length > 0 &&
        Date.parse(naturalExtraction.completedAt) >= Date.parse(row.timestamp) &&
        Date.parse(naturalExtraction.completedAt) <= Date.now(), "Ordinary local extraction of the exact source has not been observed");
      assert(naturalExtraction.coverage === undefined, "Scoped Qwen proof requires a single full-input extraction");
      const runId = naturalExtraction.extractionRunId;
      assert(typeof runId === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(runId),
        "Native extraction has no run identity");
      const params = new URLSearchParams({ operation: "observe", q: id, dateFrom: identity.activationAt, limit: "100" });
      const auditPage = await request("audit?" + params);
      assert.equal(auditPage.status, 200, "Qwen audit query failed");
      const audit = auditPage.body.entries?.find(entry => entry.functionId === "mem::graph-extract" && Array.isArray(entry.targetIds) &&
        entry.targetIds.includes(id) && entry.details?.sessionId === config.sessionId && entry.details.project === config.project &&
        entry.details.extractionRunId === runId && entry.details.semanticCompleted === true && entry.details.processingCompleted === true &&
        !entry.details.semanticError && entry.details.providerRuntime?.provider === "local-qwen" &&
        entry.details.providerRuntime.fingerprint === naturalExtraction.analyzer && typeof entry.details.providerRuntime.model === "string" &&
        /qwen/i.test(entry.details.providerRuntime.model) && Date.parse(entry.timestamp) >= Date.parse(naturalExtraction.completedAt) &&
        Date.parse(entry.timestamp) <= Date.now());
      assert(audit, "No matching post-extraction local Qwen audit for the native observation");
      localQwen = { provider: "local-qwen", analyzer: naturalExtraction.analyzer, model: audit.details.providerRuntime.model,
        auditedAt: audit.timestamp, completedAt: naturalExtraction.completedAt, observationId: id, extractionRunId: runId };
      observations = [row, await canonicalGet("mem:obs:" + config.sessionId, config.existingGraphObservationId)];
      assert(observations[1], "Preserved graph observation missing");
    } else {
      for (let n = 0; n < 8; n++) { const value = await trigger("mem::codex-source-capture", { project: config.project, sessionId: config.sessionId }); assert(!value.issue); if (value.status === "caught_up") break; }
      observations = await rows("mem:obs:" + config.sessionId);
      row = observations.filter(row => row.codexSource && row.narrative.includes(config.query)).sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0];
    }
    assert(row, "Actual requested native source has not been collected");
    const verifyAdditional = async ({ signal, observeWorker }) => {
      let preserved = 0, protectedPreservation;
      if (scoped) {
        const verified = await verifyProtectedPreservation({ ...preservationOptions, before: before.protectedPreservation }, preservationReader, signal);
        protectedPreservation = { ...verified, selectionSha256: before.protectedPreservation.selectionSha256, baselineSha256 };
        preserved = protectedPreservation.observations;
      } else {
        const baseline = await json(config.baselinePath);
        for (const session of baseline.sessions) {
          const byId = new Map((await rows("mem:obs:" + session.id, { signal })).map(row => [row.id, row]));
          for (const prior of session.identities) { const current = byId.get(prior.id); assert(current); assert.equal(hash(JSON.stringify(current.narrative) ?? "undefined"), prior.narrativeDigest); assert.deepEqual(current.codexSource, prior.source); assert.deepEqual(current.deleted, prior.deleted); preserved++; }
          signal.throwIfAborted();
        }
        assert(hash(await readFile(join(install, "config/secret.dpapi"))) === baseline.authHash, "Authentication preservation mismatch");
      }
      const resultScope = "mem:graph:results:" + config.sessionId;
      const readOne = async (scope, sourceId) => stateReader
        ? (await rows(scope, { signal })).find(item => item.id === sourceId)
        : await sdk.trigger({ function_id: "state::get", payload: { scope, key: sourceId } }, { signal });
      const existingId = config.existingGraphObservationId;
      const sourceIds = [existingId];
      if (config.requireFreshGraph) {
        assert(existingId !== row.id, "Fresh and preserved graph samples require distinct native observations");
        // A pending extraction may legitimately publish a new graph revision.
        for (;;) {
          const pending = await readOne(resultScope, row.id);
          assert(!pending || pending.outcome === "extracted", "Fresh source has no successful extraction");
          const chunk = pending?.coverage;
          const processing = chunk?.version === 1 && Number.isSafeInteger(chunk.nextOffset) && Number.isSafeInteger(chunk.totalLength) &&
            chunk.nextOffset > 0 && chunk.nextOffset < chunk.totalLength;
          if (pending && !processing) break;
          signal.throwIfAborted(); await observeWorker();
          await delay(1000, undefined, { signal });
        }
        sourceIds.push(row.id);
      }
      const active = createActiveGraphReader(request, config.project, config.sessionId, signal, config.graphNodeHints);
      const { graphEpoch, graphRevision, selected } = await active.discover(sourceIds);
      // Read both canonical receipts after discovery and before the revision-bound ID rechecks.
      const graph = async (sourceId, fresh) => {
        const result = await readOne(resultScope, sourceId);
        assert(result?.outcome === "extracted", "Graph extraction unverified: canonical result unavailable");
        assert(result.version === 1 && result.id === sourceId && result.project === config.project &&
          result.sessionId === config.sessionId && result.importedGraphVerified !== false && typeof result.analyzer === "string" &&
          result.analyzer.length > 0 && Number.isFinite(Date.parse(result.completedAt)), "Graph extraction source identity mismatch");
        if (fresh) {
          assert(result.importedGraphVerified === undefined, "Graph extraction unverified: restored receipt cannot establish a fresh local extraction");
          assert(Date.parse(result.completedAt) >= Date.parse(identity.activationAt), "Extraction predates this activation");
        }
        assert(result.graphEpoch === graphEpoch, "Graph extraction unverified: receipt epoch differs from the active graph");
        const initial = observations.find(item => item.id === sourceId);
        const current = await readOne("mem:obs:" + config.sessionId, sourceId);
        const expected = nativeGraphInput(current, config.project, config.sessionId, sourceId);
        const selected = nativeGraphInput(initial, config.project, config.sessionId, sourceId);
        assert(current.narrative === initial.narrative && expected.sourceKeyDigest === selected.sourceKeyDigest && expected.inputDigest === selected.inputDigest,
          "Graph extraction unverified: observation changed during verification");
        assert(result.inputDigest === expected.inputDigest, "Graph extraction unverified: input digest mismatch");
        if (result.coverage !== undefined) {
          assert(result.coverage?.version === 1 && result.coverage.totalLength === expected.totalLength &&
            result.coverage.nextOffset === expected.totalLength, "Graph extraction unverified: incomplete input coverage");
        }
        if (fresh || result.sourceKeyDigest !== undefined) {
          assert(result.sourceKeyDigest === expected.sourceKeyDigest, "Graph extraction unverified: source key digest missing or mismatched");
        }
        const status = result.sourceKeyDigest === undefined ? "current-linked-node" : "verified-extraction";
        const evidence = { status, sourceId, sourceKey: current.codexSource.key, graphEpoch, graphRevision };
        if (status === "verified-extraction") {
          evidence.extraction = { version: 1, id: sourceId, sessionId: config.sessionId, project: config.project,
            outcome: "extracted", completedAt: result.completedAt, analyzer: result.analyzer, graphEpoch,
            ...(scoped && fresh ? { extractionRunId: result.extractionRunId } : {}),
            inputDigest: expected.inputDigest, sourceKeyDigest: expected.sourceKeyDigest,
            ...(result.importedGraphVerified === true ? { importedGraphVerified: true } : {}),
            ...(result.coverage ? { coverage: { version: 1, nextOffset: expected.totalLength, totalLength: expected.totalLength } } : {}) };
        }
        return evidence;
      };
      const preservedGraph = await graph(existingId, false);
      const freshGraph = config.requireFreshGraph ? await graph(row.id, true) : null;
      for (const evidence of [preservedGraph, freshGraph].filter(Boolean)) {
        Object.assign(evidence, await active.confirm(evidence.sourceId, selected.get(evidence.sourceId)));
      }
      if (scoped) {
        const extraction = freshGraph.extraction;
        for (const key of ["extractionRunId", "completedAt", "analyzer", "inputDigest", "sourceKeyDigest", "graphEpoch"]) {
          assert.equal(extraction[key], naturalExtraction[key], "Observed extraction changed during qualification");
        }
      }
      return { preserved, authenticationPreserved: true, existingGraph: preservedGraph, freshGraph: freshGraph ?? { status: "not-executed", reason: "Qwen startup not authorized" },
        ...(scoped ? { natural, automaticRecall, localQwen, protectedPreservation } : {}) };
    };
    const result = await runNativeCaptureE2e({ executionId, profile: config.profile, expectedWorkerStartedAt, deadlineMs: config.deadlineMs ?? 300000, identity,
      target: { project: config.project, sessionId: config.sessionId, observationId: row.id, sourceKey: row.codexSource.key, query: verificationQuery, narrativeDigest: hash(JSON.stringify(row.narrative)) }, trigger, request, verifyAdditional,
      save: (record, context) => save(config.evidenceRoot, record, context) });
    return fixturePlan ? { result, budget: budget.snapshot(), stateReads: stateReader.snapshot(), actualFixtureExecutionAllowed: false, physicalOwnershipProven: false, durableOnceOnlyProven: false, workerSchedulerModelRequestsBounded: false } : result;
  }
  } catch (error) {
    if (fixturePlan) {
      try { budget?.stop(); } catch { /* retain the first failure */ }
      stateReader?.stop();
      error.fixtureEvidence = { budget: budget?.snapshot() ?? null, stateReads: stateReader?.snapshot() ?? null, actualFixtureExecutionAllowed: false };
    }
    throw error;
  } finally { sdk?.shutdown(); }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [mode, configPath, executionId] = process.argv.slice(2);
  try {
    const config = JSON.parse(await readFile(configPath, "utf8"));
    if (mode === "pin-recall") {
      assert(executionId === undefined, "A current file pin does not accept a historical execution identity");
      console.log("NATIVE_FILE_PIN " + JSON.stringify(await produceNativeRecallFilePin(config)));
    } else {
      const result = await runNativeOperatingE2e({ mode, config, executionId,
        ...(mode === "run" && config.profile === TARGET_WITH_PRETRANSITION_HOLDS ? { nativeInput: process.stdin } : {}) });
      console.log(mode === "baseline" ? JSON.stringify(result) : "NATIVE_EVIDENCE " + JSON.stringify(result.storage));
    }
  } catch (error) { console.error(JSON.stringify({ error: error.message, result: error.result ?? null })); process.exitCode = 1; }
}
