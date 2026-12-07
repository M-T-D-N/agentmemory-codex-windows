import { createHash, randomUUID } from "node:crypto";

export const cycleDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export type CycleKind = "discovery" | "capture";
export interface CycleInventory { count: number; digest: string; scope: string }
export function cycleInventory(ids: Iterable<string>, scope: string): CycleInventory {
  const hash = createHash("sha256"); let count = 0;
  for (const id of ids) { hash.update(JSON.stringify(id) + "\n"); count++; }
  return { count, digest: hash.digest("hex"), scope: cycleDigest(scope) };
}
export interface NaturalCycleProof {
  version: 1; kind: CycleKind; workerStartedAt: string; runId: string; sequence: number;
  startedAt: string; completedAt: string; inventory: CycleInventory; visited: number; pages: number;
  visitedSha256: string; boundarySha256: string; scopeStable: boolean; coverageComplete: boolean;
  failureCount: number; failureSha256: string; result: Record<string, unknown>;
}
type Active = { runId: string; sequence: number; startedAt: string; inventory: CycleInventory;
  visited: number; pages: number; expectedBoundary: string | null; hash: ReturnType<typeof createHash>;
  boundarySha256: string; failureCount: number; failureSha256: string; counts: Record<string, number> };
const sameInventory = (a: CycleInventory, b: CycleInventory) => a.count === b.count && a.digest === b.digest && a.scope === b.scope;
const counters = ["unknown", "reconcileRequired", "captureUnknown", "requiresReconciliation", "graphFailures"] as const;

export class NaturalCycleTracker {
  readonly workerStartedAt = new Date().toISOString();
  private token: string | null = null;
  private active: Partial<Record<CycleKind, Active>> = {};
  private sequence = { discovery: 0, capture: 0 };
  private history: NaturalCycleProof[] = [];
  beginOperation() { this.token = randomUUID(); return this.token; }
  endOperation() { this.token = null; }
  authorized(token: unknown) { return typeof token === "string" && token === this.token; }
  private failure(value: Active, reason: unknown) {
    value.failureCount++; value.failureSha256 = cycleDigest([value.failureSha256, reason]);
  }
  interfere() {
    for (const value of Object.values(this.active)) this.failure(value, "external_cursor_interference");
  }
  has(kind: CycleKind) { return this.active[kind] !== undefined; }
  start(kind: CycleKind, inventory: CycleInventory) {
    if (this.active[kind]) { this.failure(this.active[kind], "overlapping_cycle"); this.abort(kind); }
    this.active[kind] = { runId: randomUUID(), sequence: ++this.sequence[kind], startedAt: new Date().toISOString(), inventory,
      visited: 0, pages: 0, expectedBoundary: null, hash: createHash("sha256"), boundarySha256: cycleDigest(null),
      failureCount: 0, failureSha256: cycleDigest(null), counts: {} };
  }
  page(kind: CycleKind, input: { before: string | null; after: string | null; ids: string[];
    complete: boolean; result: Record<string, unknown>; finalInventory?: CycleInventory }) {
    const value = this.active[kind]; if (!value) return;
    if (input.before !== value.expectedBoundary || (!input.complete && input.ids.length === 0)) this.failure(value, "page_boundary_gap");
    for (const id of input.ids) { value.hash.update(JSON.stringify(id) + "\n"); value.visited++; }
    value.pages++;
    value.expectedBoundary = input.after;
    value.boundarySha256 = cycleDigest([value.boundarySha256, value.pages, cycleDigest(input.before), cycleDigest(input.after), input.ids.length, cycleDigest(input.result)]);
    for (const field of counters) {
      const count = input.result[field];
      if (count !== undefined && (!Number.isSafeInteger(count) || (count as number) < 0)) this.failure(value, "invalid_page_counter");
      else if (typeof count === "number") value.counts[field] = (value.counts[field] ?? 0) + count;
    }
    const failures = input.result.failures;
    const reconciliation = input.result.reconciliation;
    if (Array.isArray(failures) && failures.length) this.failure(value, ["page_failures", cycleDigest(failures)]);
    if (Array.isArray(reconciliation) && reconciliation.length) this.failure(value, ["page_reconciliation", cycleDigest(reconciliation)]);
    if (counters.some(field => Number(input.result[field] ?? 0) !== 0)) this.failure(value, "page_issue_counter");
    const nested = input.result.discovery as Record<string, unknown> | undefined;
    if (nested && (nested.disabled === true || Number(nested.unknown ?? 0) !== 0 || Number(nested.reconcileRequired ?? 0) !== 0 || Array.isArray(nested.failures) && nested.failures.length))
      this.failure(value, ["nested_discovery_failure", cycleDigest(nested)]);
    if (input.complete) this.finish(kind, input.finalInventory);
  }
  private finish(kind: CycleKind, finalInventory?: CycleInventory) {
    const value = this.active[kind]; if (!value) return;
    const visitedSha256 = value.hash.digest("hex"), scopeStable = !!finalInventory && sameInventory(value.inventory, finalInventory);
    const coverageComplete = scopeStable && value.pages > 0 && value.visited === value.inventory.count && visitedSha256 === value.inventory.digest;
    if (!coverageComplete) this.failure(value, "cycle_inventory_incomplete_or_changed");
    const failures = value.failureCount ? [{ reason: "natural_cycle_failed", sha256: value.failureSha256 }] : [];
    const result = { unknown: value.counts.unknown ?? 0, failures,
      ...(kind === "discovery" ? { reconcileRequired: value.counts.reconcileRequired ?? 0, reconciliation: [], cycleComplete: coverageComplete }
        : { captureUnknown: value.counts.captureUnknown ?? 0, requiresReconciliation: value.counts.requiresReconciliation ?? 0,
          graphFailures: value.counts.graphFailures ?? 0, discovery: { unknown: 0, reconcileRequired: 0, failures: [] }, captureCycleComplete: coverageComplete }) };
    this.history.push({ version: 1, kind, workerStartedAt: this.workerStartedAt, runId: value.runId, sequence: value.sequence,
      startedAt: value.startedAt, completedAt: new Date().toISOString(), inventory: value.inventory, visited: value.visited, pages: value.pages,
      visitedSha256, boundarySha256: value.boundarySha256, scopeStable, coverageComplete,
      failureCount: value.failureCount, failureSha256: value.failureSha256, result });
    if (this.history.length > 16) this.history.shift();
    delete this.active[kind];
  }
  abort(kind: CycleKind) { const value = this.active[kind]; if (value) { this.failure(value, "natural_operation_failed"); this.finish(kind); } }
  abortAll() { this.abort("discovery"); this.abort("capture"); }
  snapshot() { return structuredClone({ version: 1, workerStartedAt: this.workerStartedAt, sequence: this.sequence, proofs: this.history }); }
}
const trackers = new WeakMap<object, NaturalCycleTracker>();
export function naturalCycleTracker(sdk: object) {
  let tracker = trackers.get(sdk); if (!tracker) { tracker = new NaturalCycleTracker(); trackers.set(sdk, tracker); }
  return tracker;
}
