import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";

const integer = value => Number.isSafeInteger(value) && value >= 0;
export const TARGET_WITH_PRETRANSITION_HOLDS = "native-target-with-pretransition-holds-v1";
export function verifyNaturalCycleProof(proof, { kind, worker, startedAt, completedAt, clean = true }) {
  const hex = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  const time = value => typeof value === "string" && Number.isFinite(Date.parse(value));
  assert(proof?.version === 1 && proof.kind === kind && proof.workerStartedAt === worker &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(proof.runId), "Natural cycle identity unverified");
  assert(Number.isSafeInteger(proof.sequence) && proof.sequence > 0 &&
    [proof.pages, proof.visited, proof.inventory?.count, proof.failureCount].every(integer) &&
    [proof.inventory?.digest, proof.inventory?.scope, proof.visitedSha256, proof.boundarySha256, proof.failureSha256].every(hex), "Natural cycle coverage missing");
  assert(time(proof.startedAt) && time(proof.completedAt) && Date.parse(startedAt) <= Date.parse(proof.startedAt) &&
    Date.parse(proof.startedAt) <= Date.parse(proof.completedAt) && Date.parse(proof.completedAt) <= Date.parse(completedAt), "Natural cycle outside execution window");
  assert(proof.result && typeof proof.result === "object", "Natural cycle aggregate missing");
  if (clean) assert(proof.pages > 0 && proof.scopeStable === true && proof.coverageComplete === true && proof.inventory.count === proof.visited &&
    proof.inventory.digest === proof.visitedSha256 && proof.failureCount === 0, "Natural cycle incomplete or failed");
  return proof;
}
export async function runNativeCaptureE2e({ target, identity, trigger, request, save, verifyAdditional, profile, expectedWorkerStartedAt, deadlineMs = 120000, executionId = randomUUID() }) {
  const scoped = profile === TARGET_WITH_PRETRANSITION_HOLDS;
  assert(profile === undefined || profile === "full" || scoped, "Unsupported native verification profile");
  assert(target.project && target.sessionId && target.observationId && target.sourceKey && target.narrativeDigest);
  assert(identity.sourceCommit && identity.runtime && identity.runtimeHash);
  if (scoped) {
    assert.equal(typeof verifyAdditional, "function", "Scoped target qualification is required");
    assert(Number.isFinite(Date.parse(identity.activationAt)), "Scoped target activation identity is required");
  }
  const recordedTarget = scoped ? {
    project: target.project, sessionId: target.sessionId, observationId: target.observationId,
    sourceKey: target.sourceKey, narrativeDigest: target.narrativeDigest,
    queryDigest: createHash("sha256").update(target.query).digest("hex"),
  } : target;
  const record = { executionId, startedAt: new Date().toISOString(), identity, target: recordedTarget, success: false, stages: {},
    ...(scoped ? { profile, verificationScope: "scoped_profile_execution", full_native_e2e: "not_qualified", targetVerified: false } : {}) };
  let active;
  const controller = new AbortController();
  const deadline = Date.now() + deadlineMs;
  const operationDeadline = deadline - Math.min(1000, Math.max(1, deadlineMs / 5));
  const bounded = async (work, at, label, timeoutController = controller) => {
    const remaining = at - Date.now();
    if (remaining <= 0) throw Error(label + " deadline exceeded");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { timeoutController.abort(); record.remoteCancellation = "requested; completion unconfirmed for adapters without cancellation support"; reject(Error(label + " deadline exceeded")); }, remaining);
      Promise.resolve().then(work).then(value => { clearTimeout(timer); if (Date.now() >= at) reject(Error(label + " deadline exceeded")); else resolve(value); }, error => { clearTimeout(timer); reject(error); });
    });
  };
  const step = async (name, work) => {
    active = name; record.stages[name] = { status: "pending", startedAt: new Date().toISOString() };
    const result = await bounded(work, operationDeadline, name); record.stages[name] = { ...record.stages[name], status: "passed", completedAt: new Date().toISOString(), result }; return result;
  };
  let workerIdentity;
  let initialNaturalCycles;
  const checkWorker = response => {
    assert.equal(response.status, 200);
    const worker = response.body?.nativeCapture?.batch?.workerStartedAt;
    assert(typeof worker === "string" && Number.isFinite(Date.parse(worker)), "Missing or invalid worker identity");
    if (expectedWorkerStartedAt !== undefined) assert.equal(worker, expectedWorkerStartedAt, "Worker restarted since the native preflight");
    if (workerIdentity === undefined) { workerIdentity = worker; record.workerIdentity = worker; }
    else assert.equal(worker, workerIdentity, "Worker restarted during this execution");
    record.workerChecks ??= [];
    const check = { at: new Date().toISOString(), worker };
    if (record.workerChecks.length < 64) record.workerChecks.push(check); else record.workerChecks[63] = check;
    if (scoped && initialNaturalCycles === undefined) initialNaturalCycles = structuredClone(response.body?.nativeCapture?.naturalCycles);
    return response;
  };
  const observeWorker = async () => checkWorker(await bounded(() => request("status?nativeLimit=100", undefined, { signal: controller.signal }), operationDeadline, "worker status"));
  const scopedGlobalStep = async (name, work, check) => {
    let raw, validating = false;
    try {
      return await step(name, async () => {
        raw = structuredClone(await work());
        await observeWorker();
        validating = true;
        check(raw);
        return raw;
      });
    } catch (error) {
      if (!validating || !(error instanceof assert.AssertionError) || controller.signal.aborted) throw error;
      record.stages[name] = { ...record.stages[name], status: "failed", completedAt: new Date().toISOString(),
        result: raw, error: error.message };
      return raw;
    }
  };
  const cycle = async (id, check, complete) => {
    let value;
    do {
      value = await bounded(() => trigger(id, {}, { signal: controller.signal }), operationDeadline, id); check(value);
      await observeWorker();
      if (complete(value)) return value;
      if (id === "mem::codex-source-drain") {
        const response = await bounded(() => request("status?nativeLimit=100", undefined, { signal: controller.signal }), operationDeadline, "cycle status");
        checkWorker(response);
        assert(Array.isArray(response.body.problems) && !response.body.problems.some(p => ["warn", "error"].includes(p.level)));
        assert.equal(response.body.nativeCapture.issueCount, 0);
        const batch = response.body.nativeCapture.batch;
        assert.equal(batch.freshness, "current");
        if (batch.workerStartedAt) {
          assert.equal(batch.workerStartedAt, workerIdentity, "Worker restarted during cycle proof");
          if (Date.parse(batch.lastCycleCompletedAt) >= Date.parse(record.startedAt)) return { ...value, captureCycleComplete: true,
            completedCycleEvidence: { workerStartedAt: batch.workerStartedAt, completedAt: batch.lastCycleCompletedAt, latestBatchComplete: batch.cycleComplete } };
        }
      }
      assert(Date.now() < operationDeadline, id + " cycle incomplete before deadline");
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (true);
  };
  const clean = value => {
    assert(value && typeof value === "object" && value.disabled !== true, "disabled/missing pipeline");
    assert.equal(value.unknown, 0); assert.deepEqual(value.failures, []);
  };
  const observeNaturalCycle = async kind => {
    assert(initialNaturalCycles?.version === 1 && initialNaturalCycles.workerStartedAt === workerIdentity &&
      integer(initialNaturalCycles.sequence?.[kind]), "Natural cycle observer unavailable");
    let observed = initialNaturalCycles.sequence[kind];
    for (;;) {
      const response = await observeWorker(), state = response.body?.nativeCapture?.naturalCycles;
      assert(state?.version === 1 && state.workerStartedAt === workerIdentity && Array.isArray(state.proofs) && state.proofs.length <= 16 &&
        integer(state.sequence?.[kind]) && state.sequence[kind] >= observed, "Natural cycle observer changed");
      const proofs = state.proofs.filter(proof => proof.kind === kind && proof.sequence >= observed).sort((a, b) => a.sequence - b.sequence);
      assert(new Set(proofs.map(proof => proof.sequence)).size === proofs.length &&
        new Set(proofs.map(proof => proof.runId)).size === proofs.length, "Duplicate natural cycle history");
      const eligible = proofs.filter(proof => Date.parse(proof.startedAt) >= Date.parse(record.startedAt));
      if (eligible.length) {
        const proof = eligible[0];
        assert(proof.sequence <= observed + 1, "Natural cycle history gap");
        verifyNaturalCycleProof(proof, { kind, worker: workerIdentity, startedAt: record.startedAt, completedAt: new Date().toISOString(), clean: false });
        return { ...structuredClone(proof.result), naturalCycleProof: structuredClone(proof) };
      }
      if (state.sequence[kind] > observed + 1) throw Error("Natural cycle history gap");
      for (const proof of proofs) if (Date.parse(proof.startedAt) < Date.parse(record.startedAt)) observed = Math.max(observed, proof.sequence);
      assert(Date.now() < operationDeadline, "Natural cycle observation deadline exceeded");
      await new Promise(resolve => setTimeout(resolve, Math.min(5000, Math.max(1, operationDeadline - Date.now()))));
    }
  };
  try {
    await step("worker-start", observeWorker);
    await step("capture", async () => {
      const value = await trigger("mem::codex-source-capture", { project: target.project, sessionId: target.sessionId }, { signal: controller.signal });
      assert.equal(value.sessionId, target.sessionId); assert.equal(value.status, "caught_up");
      assert(integer(value.bytesReadThrough) && integer(value.snapshotBytes)); assert.equal(value.bytesReadThrough, value.snapshotBytes);
      assert.equal(value.issue, null); assert.equal(value.sourceHoldCount, 0); assert.equal(value.unresolvedCaptureCount, 0); assert.equal(value.indexPending, false);
      assert(integer(value.inserted) && integer(value.captured)); await observeWorker(); return value;
    });
    const checkDiscovery = value => { clean(value); assert.equal(value.reconcileRequired, 0); assert.deepEqual(value.reconciliation, []); };
    const checkDrain = value => {
      clean(value); assert.equal(value.captureUnknown, 0); assert.equal(value.requiresReconciliation, 0); assert.equal(value.graphFailures, 0);
      assert(value.discovery && value.discovery.disabled !== true); assert.equal(value.discovery.unknown, 0); assert.equal(value.discovery.reconcileRequired, 0);
      if (value.discovery.failures !== undefined) assert.deepEqual(value.discovery.failures, []);
    };
    if (scoped) {
      await scopedGlobalStep("discovery", () => observeNaturalCycle("discovery"), value => {
        verifyNaturalCycleProof(value.naturalCycleProof, { kind: "discovery", worker: workerIdentity, startedAt: record.startedAt, completedAt: new Date().toISOString() });
        checkDiscovery(value); assert.equal(value.cycleComplete, true, "Global discovery cycle incomplete");
      });
      await scopedGlobalStep("drain", () => observeNaturalCycle("capture"), value => {
        verifyNaturalCycleProof(value.naturalCycleProof, { kind: "capture", worker: workerIdentity, startedAt: record.startedAt, completedAt: new Date().toISOString() });
        checkDrain(value); assert.equal(value.captureCycleComplete, true, "Global capture cycle incomplete");
      });
    } else {
      await step("discovery", () => cycle("mem::codex-source-discover", checkDiscovery, value => value.cycleComplete === true));
      await step("drain", () => cycle("mem::codex-source-drain", checkDrain, value => value.captureCycleComplete === true));
    }
    await step("search", async () => {
      const response = await request("search", { project: target.project, query: target.query, format: "full", limit: 10, trackAccess: false }, { signal: controller.signal });
      assert.equal(response.status, 200); assert(Array.isArray(response.body.results));
      const found = response.body.results.find(row => row.project === target.project && row.sessionId === target.sessionId && row.observation?.id === target.observationId);
      assert(found, "Exact source observation absent from search");
      assert.equal(found.observation.project, target.project); assert.equal(found.observation.sessionId, target.sessionId);
      assert.equal(found.observation.codexSource?.key, target.sourceKey);
      assert.equal(createHash("sha256").update(JSON.stringify(found.observation.narrative)).digest("hex"), target.narrativeDigest);
      await observeWorker(); return { observationId: found.observation.id, sourceKey: found.observation.codexSource.key };
    });
    const readStatus = async () => {
      const response = await request("status?nativeLimit=100", undefined, { signal: controller.signal }); checkWorker(response);
      return response.body;
    };
    const checkStatus = value => {
      assert(Array.isArray(value.problems));
      assert(!value.problems.some(problem => ["warn", "error"].includes(problem.level)), "Actionable diagnostic failure");
      assert.equal(value.nativeCapture.issueCount, 0); assert.equal(value.nativeCapture.batch.freshness, "current");
      assert.equal(typeof value.nativeCapture.batch.cycleComplete, "boolean");
      assert.equal(record.stages.drain.result.captureCycleComplete, true);
      assert(Date.parse(value.nativeCapture.batch.observedAt) >= Date.parse(record.startedAt), "Old collection cycle");
    };
    if (scoped) await scopedGlobalStep("status", readStatus, checkStatus);
    else await step("status", async () => { const value = await readStatus(); checkStatus(value); return value; });
    if (verifyAdditional) await step("qualification", async () => {
      const result = await verifyAdditional({ signal: controller.signal, observeWorker });
      if (scoped) {
        const fresh = result?.freshGraph, extraction = fresh?.extraction;
        assert(fresh?.status === "verified-extraction" && fresh.sourceId === target.observationId && fresh.sourceKey === target.sourceKey,
          "Scoped target fresh graph source proof is required");
        assert(Array.isArray(fresh.nodes) && fresh.nodes.length > 0 && fresh.nodes.every(node => typeof node === "string" && node.length > 0),
          "Scoped target linked graph nodes are required");
        assert(typeof fresh.graphEpoch === "string" &&
          typeof fresh.graphRevision === "string" && /^[a-f0-9]{64}$/.test(fresh.graphRevision) && extraction?.graphEpoch === fresh.graphEpoch,
          "Scoped target active graph generation is unverified");
        assert(extraction?.version === 1 && extraction.id === target.observationId && extraction.project === target.project &&
          extraction.sessionId === target.sessionId && extraction.outcome === "extracted" && extraction.importedGraphVerified === undefined &&
          extraction.sourceKeyDigest === createHash("sha256").update(target.sourceKey).digest("hex") &&
          typeof extraction.inputDigest === "string" && /^[a-f0-9]{64}$/.test(extraction.inputDigest) && typeof extraction.analyzer === "string" && extraction.analyzer.length > 0 &&
          Date.parse(extraction.completedAt) >= Date.parse(identity.activationAt), "Scoped target fresh extraction identity is unverified");
        assert(extraction.coverage === undefined, "Scoped Qwen proof requires a single full-input extraction");
      }
      await observeWorker(); return result;
    });
    if (scoped) record.targetVerified = true;
    record.verificationPassed = true; record.exitCode = null; record.storageState = "unconfirmed";
  } catch (error) {
    record.success = false; record.exitCode = 1; record.failedStage = active;
    record.error = error instanceof Error ? error.message : String(error);
    if (active) record.stages[active] = { ...record.stages[active], status: "failed", error: record.error };
  }
  record.completedAt = new Date().toISOString();
  try {
    const snapshot = JSON.parse(JSON.stringify(record));
    const saveController = new AbortController();
    const prepared = await bounded(() => save(snapshot, { signal: saveController.signal }), deadline, "save", saveController);
    if (record.verificationPassed) {
      assert(prepared?.executionId === record.executionId && /^[a-f0-9]{64}$/i.test(prepared.resultHash), "Missing execution-bound storage acknowledgment");
      record.storage = prepared; record.storageState = "prepared"; record.success = true; record.exitCode = 0;
    }
  } catch (error) {
    record.success = false; record.exitCode = 1; record.saveError = String(error);
  }
  if (!record.success) { const error = Error(record.error ?? record.saveError); error.result = record; throw error; }
  return record;
}
