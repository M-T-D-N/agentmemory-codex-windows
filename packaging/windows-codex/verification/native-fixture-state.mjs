import { validateNativeFixture, NativeDispatchBudgetError } from "./native-dispatch-budget.mjs";

const safeId = value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.@+~-]{0,127}$/.test(value);
const plain = value => value && Object.getPrototypeOf(value) === Object.prototype && !Object.getOwnPropertySymbols(value).length && Object.values(Object.getOwnPropertyDescriptors(value)).every(d => d.enumerable && Object.hasOwn(d, "value"));
const exact = (value, keys) => plain(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
const list = (value, max) => Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype && value.length > 0 && value.length <= max && Object.keys(value).length === value.length && !Object.getOwnPropertySymbols(value).length && Array.from({ length: value.length }, (_, i) => Object.getOwnPropertyDescriptor(value, String(i))).every(d => d && Object.hasOwn(d, "value"));
const error = code => new NativeDispatchBudgetError("state_" + code);
export function createNativeFixtureStateReader(config, dependencies) {
  if (!exact(config, ["scope", "plan", "deadlineMs"]) || !exact(dependencies, ["read", "now", "schedule", "cancel", "record"])) throw error("invalid_config");
  const fixture = validateNativeFixture(config.scope), plan = config.plan;
  if (!exact(plan, ["sessionIds", "scopes"]) || !list(plan.sessionIds, 4) || !plan.sessionIds.every(safeId) || new Set(plan.sessionIds).size !== plan.sessionIds.length || !plan.sessionIds.includes(fixture.sessionId) || !list(plan.scopes, 10)) throw error("invalid_plan");
  const specs = plan.scopes.map(spec => {
    if (!exact(spec, ["kind", "scope", "sessionId", "allowedIds", "rowCounts"]) || !["observations", "graph-results"].includes(spec.kind) || !list(spec.allowedIds, 100) || !spec.allowedIds.every(safeId) || new Set(spec.allowedIds).size !== spec.allowedIds.length || !list(spec.rowCounts, 20) || !spec.rowCounts.every(n => Number.isSafeInteger(n) && n >= 0 && n <= spec.allowedIds.length)) throw error("invalid_plan");
    if (!plan.sessionIds.includes(spec.sessionId) || spec.scope !== (spec.kind === "observations" ? "mem:obs:" : "mem:graph:results:") + spec.sessionId) throw error("invalid_plan");
    return structuredClone(spec);
  });
  if (new Set(specs.map(s => s.scope)).size !== specs.length || !specs.some(s => s.scope === "mem:obs:" + fixture.sessionId) || specs.reduce((sum, s) => sum + s.rowCounts.reduce((a, b) => a + b, 0), 0) > 400) throw error("invalid_plan");
  const observationIds = new Set(specs.filter(s => s.kind === "observations").flatMap(s => s.allowedIds));
  if (specs.some(s => s.kind === "graph-results" && s.allowedIds.some(id => !observationIds.has(id)))) throw error("invalid_plan");
  if (Object.values(dependencies).some(v => typeof v !== "function") || !Number.isSafeInteger(config.deadlineMs) || config.deadlineMs < 1 || config.deadlineMs > 600000) throw error("invalid_config");
  const { read, now, schedule, cancel, record } = dependencies;
  let tick = now(); if (!Number.isFinite(tick) || tick < 0) throw error("invalid_clock");
  if (!Number.isFinite(tick + config.deadlineMs)) throw error("invalid_clock");
  const deadline = tick + config.deadlineMs, counts = specs.map(() => 0), events = [];
  let state = "READY", pending = null, remoteMayContinue = false;
  const snapshot = () => Object.freeze({ state, counts: Object.freeze([...counts]), events: Object.freeze(events.map(e => Object.freeze({ ...e }))), physicalOwnershipProven: false, remoteCompletionConfirmed: false, remoteMayContinue, memoryOnly: true });
  const halt = code => { if (state === "READY") state = pending?.entered ? "UNKNOWN" : "FAILED"; if (pending?.entered) { remoteMayContinue = true; state = "UNKNOWN"; } pending?.controller.abort(); pending?.reject(error(code)); };
  const emit = (phase, scopeIndex, count = null) => {
    const entry = Object.freeze({ phase, scopeIndex, count, state }); events.push(entry);
    let ack; try { ack = record(entry); } catch { ack = false; }
    if (ack !== true) { if (ack && typeof ack.catch === "function") ack.catch(() => {}); halt("evidence_unacknowledged"); throw error("evidence_unacknowledged"); }
  };
  const fail = code => { halt(code); throw error(code); };
  const clock = () => { let value; try { value = now(); } catch { fail("invalid_clock"); } if (!Number.isFinite(value) || value < tick) fail("invalid_clock"); tick = value; if (tick >= deadline) fail("deadline"); };
  return Object.freeze({
    snapshot,
    stop() { halt("stopped"); return snapshot(); },
    async rows(scope, { signal } = {}) {
      if (state !== "READY") throw error("terminal_no_retry");
      clock(); const index = specs.findIndex(s => s.scope === scope), spec = specs[index];
      if (!spec || (signal !== undefined && !(signal instanceof AbortSignal)) || signal?.aborted || pending) fail("scope_or_state_refused");
      if (counts[index] >= spec.rowCounts.length) fail("budget_exceeded");
      const expectedRows = spec.rowCounts[counts[index]++]; emit("reserved", index); clock();
      let reject; const cancelled = new Promise((_, no) => { reject = no; }); cancelled.catch(() => {});
      const attempt = { entered: false, reject, controller: new AbortController() }; pending = attempt;
      const abort = () => halt("remote_completion_unknown"); let timer, scheduled = false;
      try {
        signal?.addEventListener("abort", abort, { once: true }); if (signal?.aborted) abort();
        timer = schedule(() => halt("remote_completion_unknown"), deadline - tick); scheduled = true;
        const work = Promise.resolve().then(() => {
          clock(); if (state !== "READY" || attempt.controller.signal.aborted) fail("terminal_no_retry");
          emit("dispatch_authorized", index); clock(); if (state !== "READY" || attempt.controller.signal.aborted) fail("terminal_no_retry");
          attempt.entered = true; return read(spec.scope, { signal: attempt.controller.signal });
        });
        const raw = await Promise.race([work, cancelled]); clock();
        if (state !== "READY" || !Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype || raw.length !== expectedRows) fail("row_count_or_state_mismatch");
        const seen = new Set(), rows = raw.map(item => {
          if (!plain(item)) fail("row_scope_mismatch");
          const row = Object.hasOwn(item, "value") ? item.value : item;
          if (!plain(row) || !safeId(row.id) || !spec.allowedIds.includes(row.id) || seen.has(row.id) || row.project !== fixture.project) fail("row_scope_mismatch");
          seen.add(row.id);
          if (row.sessionId !== spec.sessionId) fail("row_scope_mismatch");
          return structuredClone(row);
        });
        if (seen.size !== expectedRows) fail("row_count_or_state_mismatch");
        emit("rows_validated", index, rows.length); clock(); if (state !== "READY" || attempt.controller.signal.aborted) fail("terminal_no_retry");
        return rows;
      } catch { halt("read_failed_unknown"); emit("failed", index); throw error("read_failed_unknown"); }
      finally {
        signal?.removeEventListener("abort", abort);
        let cleanupFailed = false; if (scheduled) { try { cancel(timer); } catch { cleanupFailed = true; halt("cleanup_unknown"); } }
        if (pending === attempt) pending = null;
        if (cleanupFailed || state !== "READY") throw error("terminal_no_retry");
      }
    },
  });
}
