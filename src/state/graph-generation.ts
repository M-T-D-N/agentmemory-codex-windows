import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { StateKV } from "./kv.js";
import { KV } from "./schema.js";
import { afterKeyedLock } from "./keyed-mutex.js";
import { initializeGraphIndex } from "./graph-retrieval-index.js";

const CONTROL_SCOPE = KV.graphControl;
const CONTROL_KEY = "generation";
const GRAPH_SCOPES = new Set<string>([
  KV.graphNodes, KV.graphEdges, KV.graphEdgeHistory, KV.graphSnapshot,
  KV.graphNameIndex, KV.graphEdgeKey, KV.graphNodeDegree, KV.graphMembership,
  KV.graphQueryDocuments, KV.graphQueryAdjacency, KV.graphQueryManifest,
  KV.graphRetrievalControl, KV.graphRetrievalData, KV.graphIndexMigration, KV.graphIndexManifest,
]);
export const GRAPH_INDEX_DATA_SHARDS = 64;
const retrievalShards = new Set(Array.from({ length: GRAPH_INDEX_DATA_SHARDS }, (_, index) => KV.graphRetrievalDataShard(index)));

export function isGraphRetrievalShard(scope: string, generation: string | null): boolean {
  if (generation === null) return retrievalShards.has(scope);
  const suffix = ":generation:" + generation;
  return scope.endsWith(suffix) && retrievalShards.has(scope.slice(0, -suffix.length));
}

type ReadStore = Pick<StateKV, "get">;
const pinned = new AsyncLocalStorage<{ kv: ReadStore; generation: string | null }>();
const views = new WeakMap<object, { target: ReadStore; id: string | null }>();

export function isVisibleAfterReset(entry: { stale?: boolean; createdAt?: unknown }, resetAt?: string | null): boolean {
  if (entry.stale) return false;
  if (resetAt == null) return true;
  return typeof entry.createdAt === "string" && Date.parse(entry.createdAt) >= Date.parse(resetAt);
}

export function graphStoreOwner<T extends object>(kv: T): T {
  // graphView wraps its original store without changing its interface.
  return (views.get(kv)?.target ?? kv) as T;
}
type GraphChange = "reset" | "snapshot" | "nodes" | "edges";
let onGraphChange: ((kind: GraphChange) => Promise<void>) | null = null;

export function setGraphGenerationListener(listener: typeof onGraphChange): void {
  onGraphChange = listener;
}

// The engine's legacy scope subscriptions cannot follow a rotated namespace.
export async function notifyGraphGenerationChange(kv: StateKV, scope: string, key: string): Promise<void> {
  if (!onGraphChange) return;
  const kind: GraphChange | undefined = scope === CONTROL_SCOPE && key === CONTROL_KEY ? "reset"
    : scope.startsWith(`${KV.graphSnapshot}:generation:`) ? "snapshot"
    : scope.startsWith(`${KV.graphNodes}:generation:`) ? "nodes"
    : scope.startsWith(`${KV.graphEdges}:generation:`) ? "edges" : undefined;
  if (!kind) return;
  if (afterKeyedLock("graph:persist", () => notifyGraphGenerationChange(kv, scope, key), scope)) return;
  if (kind !== "reset" && afterKeyedLock(`graph:retrieval:${scope.slice(scope.lastIndexOf(":generation:") + 12)}`,
    () => notifyGraphGenerationChange(kv, scope, key), scope)) return;
  if (afterKeyedLock("graph:viewer-events", () => notifyGraphGenerationChange(kv, scope, key), scope)) return;
  try {
    const current = await generation(kv);
    if (kind !== "reset" && !scope.endsWith(`:generation:${current}`)) return;
    await pinned.exit(() => onGraphChange!(kind));
  } catch {
    // Viewer delivery must not turn a committed state write into a failed mutation.
  }
}

export async function isLegacyGraphState(kv: StateKV): Promise<boolean> {
  return await generation(kv) === null;
}

export async function getGraphGeneration(kv: ReadStore): Promise<string | null> {
  const view = views.get(kv);
  if (view) return view.id;
  const context = pinned.getStore();
  return context?.kv === kv ? context.generation : generation(kv);
}

export function pinGraphStateGeneration<T extends ReadStore>(kv: T, id: string | null): T {
  if (views.get(kv)?.id === id) return kv;
  return graphView(graphStoreOwner(kv), id);
}

export async function readActiveGraphGeneration(kv: ReadStore): Promise<string | null> {
  return generation(graphStoreOwner(kv));
}

async function generation(kv: ReadStore): Promise<string | null> {
  const value = await kv.get<unknown>(CONTROL_SCOPE, CONTROL_KEY);
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) {
    throw new Error("Invalid graph generation");
  }
  return value;
}

export function physicalScope(scope: string, id: string | null): string {
  return id !== null && isGenerationScoped(scope) ? `${scope}:generation:${id}` : scope;
}

export function isGenerationScoped(scope: string): boolean {
  return GRAPH_SCOPES.has(scope) || retrievalShards.has(scope);
}

/** Used by StateKV so every graph consumer respects reset, including fallback reads. */
export async function resolveGraphScope(kv: StateKV, scope: string): Promise<string> {
  if (!isGenerationScoped(scope)) return scope;
  const context = pinned.getStore();
  const id = context?.kv === kv ? context.generation : await generation(kv);
  return physicalScope(scope, id);
}

/** Pin an operation before any awaits: late writes remain in its original generation. */
export async function pinGraphState(kv: StateKV): Promise<StateKV> {
  if (views.has(kv)) return kv;
  const id = await generation(kv);
  return graphView(kv, id);
}

function graphView<T extends ReadStore>(kv: T, id: string | null): T {
  const methods = new Set(["get", "set", "update", "delete", "list", "listKeys", "getMany", "iterate", "listPage"]);
  const view = new Proxy(kv, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof property !== "string" || typeof value !== "function" || !methods.has(property)) return value;
      const ctx = { kv: target, generation: id };
      if (property === "iterate") {
        return (scope: string, ...args: unknown[]) => {
          const inner = pinned.run(ctx, () =>
            (value as (s: string, ...a: unknown[]) => AsyncGenerator<unknown[]>).call(target, physicalScope(scope, id), ...args),
          );
          return {
            [Symbol.asyncIterator]() { return this; },
            next: (...a: unknown[]) => pinned.run(ctx, () => inner.next(...(a as []))),
            return: (v?: unknown) => pinned.run(ctx, () => inner.return!(v)),
            throw: (e?: unknown) => pinned.run(ctx, () => inner.throw!(e)),
          };
        };
      }
      return (scope: string, ...args: unknown[]) => pinned.run(
        ctx,
        () => value.call(target, physicalScope(scope, id), ...args),
      );
    },
  });
  views.set(view, { target: kv, id });
  return view;
}

/** Initialize first, publish last; failures cannot expose a half-reset graph. */
export async function resetGraphGeneration(kv: StateKV, snapshot: unknown, initialize?: (fresh: StateKV) => Promise<void>): Promise<void> {
  const id = randomUUID();
  const owner = graphStoreOwner(kv);
  const fresh = graphView(owner, id);
  await fresh.set(KV.graphSnapshot, "current", snapshot);
  await initializeGraphIndex(fresh, { status: "ready" });
  if (initialize) await initialize(fresh);
  await owner.set(CONTROL_SCOPE, CONTROL_KEY, id);
}

export async function replaceGraphGeneration<T>(kv: StateKV, initialize: (fresh: StateKV) => Promise<T>): Promise<T> {
  const pinnedState = await pinGraphState(kv);
  const target = graphStoreOwner(kv);
  const previous = views.get(pinnedState)!.id;
  const id = randomUUID();
  const fresh = graphView(target, id);
  await initializeGraphIndex(fresh, { status: "ready" });
  const result = await initialize(fresh);
  // A delayed import cannot replace a reset that happened after it was pinned.
  if (await generation(target) === previous) {
    await target.set(CONTROL_SCOPE, CONTROL_KEY, id);
  }
  return result;
}
