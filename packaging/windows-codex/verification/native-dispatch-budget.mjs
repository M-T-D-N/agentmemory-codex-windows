import { win32 } from "node:path";

const KINDS = Object.freeze(["capture", "discover", "drain", "status", "graph", "search"]);
export const MAX_NATIVE_GRAPH_REQUESTS = 8;
const CEILINGS = Object.freeze({ capture: 9, discover: 10, drain: 10, status: 64, graph: MAX_NATIVE_GRAPH_REQUESTS, search: 1 });
const FIXTURE_KEYS = ["isolationRoot", "installRoot", "workspaceRoot", "sourceRoot", "project", "sessionId", "query", "apiUrl", "engineUrl", "sourceCommit", "releaseManifestHash", "runtime", "ownerSid", "installNonce", "workerPid", "workerCreationFiletime"];
const PATH_KEYS = ["isolationRoot", "installRoot", "workspaceRoot", "sourceRoot"];
const freeze = value => {
  if (value && typeof value === "object") { for (const child of Object.values(value)) freeze(child); Object.freeze(value); }
  return value;
};
const copy = value => structuredClone(value);
export class NativeDispatchBudgetError extends Error {
  constructor(code, evidence = null) {
    super("native_dispatch_budget:" + code);
    this.name = "NativeDispatchBudgetError";
    this.code = code;
    this.evidence = evidence;
  }
}
const invalid = () => { throw new NativeDispatchBudgetError("invalid_fixture"); };
function fields(value, required, optional = [], fail = invalid) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.getOwnPropertySymbols(value).length) fail();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (required.some(key => !Object.hasOwn(descriptors, key)) || Object.keys(descriptors).some(key => !required.includes(key) && !optional.includes(key))) fail();
  for (const d of Object.values(descriptors)) if (!d.enumerable || !Object.hasOwn(d, "value")) fail();
  return value;
}
function path(value) {
  if (typeof value !== "string" || value.length > 2048 || !/^[A-Za-z]:[\\/]/.test(value) || /[\x00-\x1f]/.test(value)) invalid();
  const parts = value.slice(3).split(/[\\/]/);
  if (!parts.length || parts.some(part => !part || part === "." || part === ".." || /[<>:"|?*]|[. ]$/.test(part))) invalid();
  return win32.normalize(value).replace(/\\+$/, "").toLowerCase();
}
const child = (root, value) => value !== root && !win32.relative(root, value).startsWith("..") && !win32.isAbsolute(win32.relative(root, value));
const overlaps = (a, b) => a === b || child(a, b) || child(b, a);
function endpoint(value, protocol, pathname) {
  if (typeof value !== "string") invalid();
  let u; try { u = new URL(value); } catch { invalid(); }
  if (u.href !== value || u.protocol !== protocol || u.hostname !== "127.0.0.1" || !u.port || u.username || u.password || u.search || u.hash || u.pathname !== pathname) invalid();
  return u;
}
export function validateNativeFixture(value) {
  fields(value, ["fixture", "observed", "allowedRoot", "forbiddenRoots"]);
  const { fixture, observed, allowedRoot, forbiddenRoots } = value;
  fields(fixture, FIXTURE_KEYS); fields(observed, FIXTURE_KEYS);
  const root = path(allowedRoot);
  if (!Array.isArray(forbiddenRoots) || Object.getPrototypeOf(forbiddenRoots) !== Array.prototype || !forbiddenRoots.length || forbiddenRoots.length > 8 || Object.keys(forbiddenRoots).length !== forbiddenRoots.length || Object.getOwnPropertySymbols(forbiddenRoots).length) invalid();
  for (let i = 0; i < forbiddenRoots.length; i++) { const d = Object.getOwnPropertyDescriptor(forbiddenRoots, String(i)); if (!d || !Object.hasOwn(d, "value")) invalid(); }
  const forbidden = forbiddenRoots.map(path), normalized = {};
  for (const key of PATH_KEYS) normalized[key] = path(fixture[key]);
  if (!child(root, normalized.isolationRoot) || !child(normalized.isolationRoot, normalized.installRoot) || !child(normalized.isolationRoot, normalized.workspaceRoot) || overlaps(normalized.installRoot, normalized.workspaceRoot) || normalized.sourceRoot !== win32.join(normalized.installRoot, "home", ".codex")) invalid();
  if (Object.values(normalized).some(value => forbidden.some(no => overlaps(value, no)))) invalid();
  for (const key of ["project", "sessionId", "query"]) if (typeof fixture[key] !== "string" || !fixture[key] || fixture[key].trim() !== fixture[key] || fixture[key].length > 512 || fixture[key].includes("*") || /[\x00-\x1f]/.test(fixture[key])) invalid();
  if (["sourceCommit", "releaseManifestHash", "runtime", "installNonce", "ownerSid"].some(key => typeof fixture[key] !== "string")) invalid();
  if (!/^[a-f0-9]{40}$/.test(fixture.sourceCommit) || !/^[a-f0-9]{64}$/.test(fixture.releaseManifestHash) || !/^r[1-9][0-9]{0,5}$/.test(fixture.runtime) || !/^[a-f0-9]{32}$/.test(fixture.installNonce) || !/^S-1-[0-9]+(?:-[0-9]+){1,15}$/.test(fixture.ownerSid) || !Number.isSafeInteger(fixture.workerPid) || fixture.workerPid < 1 || typeof fixture.workerCreationFiletime !== "string" || !/^[1-9][0-9]{0,19}$/.test(fixture.workerCreationFiletime)) invalid();
  const api = endpoint(fixture.apiUrl, "http:", "/agentmemory/"), engine = endpoint(fixture.engineUrl, "ws:", "/");
  if (api.port === engine.port) invalid();
  for (const key of FIXTURE_KEYS) {
    if (PATH_KEYS.includes(key) ? path(observed[key]) !== normalized[key] : observed[key] !== fixture[key]) invalid();
  }
  return freeze({ ...fixture, ...normalized });
}

// The module has no I/O. Supplied observations and evidence acknowledgments are not physical-ownership or durable-storage proofs.
export function createNativeDispatchBudget(config, dependencies) {
  fields(config, ["fixture", "observed", "allowedRoot", "forbiddenRoots", "limits", "deadlineMs"]);
  const fixture = validateNativeFixture({ fixture: config.fixture, observed: config.observed, allowedRoot: config.allowedRoot, forbiddenRoots: config.forbiddenRoots });
  fields(config.limits, KINDS);
  const limits = {};
  for (const kind of KINDS) {
    const n = config.limits[kind];
    if (!Number.isSafeInteger(n) || n < 0 || n > CEILINGS[kind]) throw new NativeDispatchBudgetError("invalid_limits");
    limits[kind] = n;
  }
  if (!Number.isSafeInteger(config.deadlineMs) || config.deadlineMs < 1 || config.deadlineMs > 600000) throw new NativeDispatchBudgetError("invalid_limits");
  fields(dependencies, ["trigger", "request", "now", "schedule", "cancel", "record"]);
  if (Object.values(dependencies).some(fn => typeof fn !== "function")) throw new NativeDispatchBudgetError("invalid_dependencies");
  const { trigger, request, now, schedule, cancel, record } = dependencies;
  const deadlineMs = config.deadlineMs;
  let tick; try { tick = now(); } catch { throw new NativeDispatchBudgetError("invalid_clock"); }
  if (typeof tick !== "number" || !Number.isFinite(tick) || tick < 0 || !Number.isFinite(tick + deadlineMs)) throw new NativeDispatchBudgetError("invalid_clock");
  const started = tick, deadline = tick + deadlineMs, counts = Object.fromEntries(KINDS.map(kind => [kind, 0])), journal = [];
  let state = "READY", failure = null, active = null, sequence = 0, callbackEnteredEver = false, remoteMayContinue = false;
  const snapshot = () => freeze(copy({ schema_version: 1, counts, limits, deadlineMs, elapsedMs: tick - started, state, failure, callbackEnteredEver, pendingCallback: active !== null, remoteCompletionConfirmed: false, remoteMayContinue, memoryOnly: true, physicalOwnershipProven: false, workerSchedulerModelRequestsBounded: false, events: journal }));
  const memory = (phase, category, code = null) => {
    const event = freeze({ sequence, phase, category, code, tick, counts: { ...counts }, state, remoteCompletionConfirmed: false });
    journal.push(event); return event;
  };
  const terminal = (code, attempt = active) => {
    if (state === "READY") { failure = code; state = attempt?.entered ? "UNKNOWN" : "FAILED"; }
    if (attempt?.entered) { remoteMayContinue = true; state = "UNKNOWN"; }
    if (attempt) { attempt.controller.abort(); attempt.rejectCancellation(new NativeDispatchBudgetError(failure ?? code)); }
  };
  const emit = (phase, category, code = null) => {
    const event = memory(phase, category, code);
    let acknowledged;
    try { acknowledged = record(event); } catch { acknowledged = false; }
    if (acknowledged !== true) {
      if (acknowledged && typeof acknowledged.catch === "function") acknowledged.catch(() => {});
      terminal("evidence_unacknowledged"); memory("recording_failed", category, "evidence_unacknowledged");
      throw new NativeDispatchBudgetError("evidence_unacknowledged", snapshot());
    }
  };
  const reject = (code, category = null) => { terminal(code); emit("rejected", category, code); throw new NativeDispatchBudgetError(code, snapshot()); };
  const clock = () => {
    let value; try { value = now(); } catch { reject("invalid_clock"); }
    if (typeof value !== "number" || !Number.isFinite(value) || value < tick) reject("invalid_clock");
    tick = value;
  };
  const body = (value, keys, category) => fields(value, keys, [], () => reject("scope_mismatch", category));
  const optionsSignal = options => {
    if (options === undefined) return undefined;
    fields(options, [], ["signal"], () => reject("invalid_options"));
    if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) reject("invalid_options");
    return options.signal;
  };
  async function dispatch(category, payload, signal, callback) {
    if (state !== "READY") throw new NativeDispatchBudgetError("terminal_no_retry", snapshot());
    clock();
    if (tick >= deadline) reject("deadline_before_dispatch", category);
    if (signal?.aborted) reject("aborted_before_dispatch", category);
    if (active) reject("concurrent_dispatch", category);
    if (counts[category] >= limits[category]) reject("budget_exceeded", category);
    counts[category]++; sequence++;
    emit("reserved", category);
    clock(); if (tick >= deadline) reject("deadline_before_dispatch", category);
    if (signal?.aborted) reject("aborted_before_dispatch", category);
    let rejectCancellation;
    const cancellation = new Promise((_, reject) => { rejectCancellation = reject; });
    cancellation.catch(() => {});
    const attempt = { entered: false, controller: new AbortController(), rejectCancellation };
    active = attempt;
    let timer, scheduled = false;
    const halt = code => {
      if (state !== "READY" || active !== attempt) return;
      terminal(code, attempt);
      try { emit("cancellation_requested", category, code); } catch { /* memory evidence remains available */ }
    };
    const onAbort = () => halt("external_abort");
    try {
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) halt("external_abort");
      try { timer = schedule(() => halt("deadline"), deadline - tick); scheduled = true; }
      catch { terminal("timer_unavailable", attempt); }
      const work = Promise.resolve().then(() => {
        if (state !== "READY" || attempt.controller.signal.aborted) throw new NativeDispatchBudgetError("terminal_no_retry");
        clock(); if (tick >= deadline) reject("deadline_before_dispatch", category);
        emit("dispatch_authorized", category);
        clock(); if (tick >= deadline) reject("deadline_before_dispatch", category);
        if (state !== "READY" || attempt.controller.signal.aborted) throw new NativeDispatchBudgetError(failure ?? "terminal_no_retry");
        attempt.entered = true; callbackEnteredEver = true;
        return callback(payload, { signal: attempt.controller.signal });
      });
      const result = await Promise.race([work, cancellation]);
      if (state !== "READY") throw new NativeDispatchBudgetError(failure ?? "terminal_no_retry");
      clock(); if (tick >= deadline) reject("deadline", category);
      emit("callback_resolved", category);
      clock(); if (tick >= deadline) reject("deadline", category);
      if (state !== "READY" || attempt.controller.signal.aborted) throw new NativeDispatchBudgetError(failure ?? "terminal_no_retry");
      return result;
    } catch {
      if (state === "READY") terminal("callback_failed_unknown", attempt);
      try { emit("failed", category, failure); } catch { /* preserve the first terminal state and journal */ }
      throw new NativeDispatchBudgetError(failure ?? "callback_failed_unknown", snapshot());
    } finally {
      signal?.removeEventListener("abort", onAbort);
      let cleanupFailed = false;
      if (scheduled) { try { cancel(timer); } catch { cleanupFailed = true; } }
      if (cleanupFailed) { terminal("timer_cleanup_unknown", attempt); memory("cleanup_failed", category, "timer_cleanup_unknown"); }
      if (active === attempt) active = null;
      if (cleanupFailed) throw new NativeDispatchBudgetError("timer_cleanup_unknown", snapshot());
      if (state !== "READY") throw new NativeDispatchBudgetError(failure ?? "terminal_no_retry", snapshot());
    }
  }
  return Object.freeze({
    trigger(id, value, options) {
      const signal = optionsSignal(options);
      let category, checked;
      if (id === "mem::codex-source-capture") {
        category = "capture"; body(value, ["project", "sessionId"], category);
        if (value.project !== fixture.project || value.sessionId !== fixture.sessionId) reject("scope_mismatch", category);
        checked = freeze({ project: value.project, sessionId: value.sessionId });
      } else if (id === "mem::codex-source-discover" || id === "mem::codex-source-drain") {
        category = id.endsWith("discover") ? "discover" : "drain"; body(value, [], category); checked = Object.freeze({});
      } else reject("unsupported_call");
      return dispatch(category, checked, signal, (payload, options) => trigger(id, payload, options));
    },
    request(route, value, options) {
      const signal = optionsSignal(options);
      let category, checked;
      if (route === "status?nativeLimit=100" && value === undefined) category = "status";
      else if (route === "search") {
        category = "search"; body(value, ["project", "query", "format", "limit", "trackAccess"], category);
        if (value.project !== fixture.project || value.query !== fixture.query || value.format !== "full" || value.limit !== 10 || value.trackAccess !== false) reject("scope_mismatch", category);
        checked = freeze({ ...value });
      } else if (route === "graph/query") {
        category = "graph";
        if (Object.hasOwn(value ?? {}, "offset")) {
          body(value, ["project", "offset", "limit"], category);
          if (value.limit !== 500 || !Number.isSafeInteger(value.offset) || value.offset < 0 ||
              value.offset % 500 !== 0 || value.offset >= 500 * MAX_NATIVE_GRAPH_REQUESTS) reject("scope_mismatch", category);
        } else {
          body(value, ["project", "startNodeId", "maxDepth", "limit"], category);
          if (typeof value.startNodeId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:@+~-]{0,255}$/.test(value.startNodeId) ||
              value.maxDepth !== 1 || value.limit !== 20) reject("scope_mismatch", category);
        }
        if (value.project !== fixture.project) reject("scope_mismatch", category);
        checked = freeze({ ...value });
      } else reject("unsupported_call");
      return dispatch(category, checked, signal, (payload, options) => request(route, payload, options));
    },
    stop() { if (state === "READY") { terminal("verification_stopped"); emit("stopped", null, "verification_stopped"); } return snapshot(); },
    snapshot,
  });
}
