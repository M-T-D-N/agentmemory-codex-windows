import { vi } from "vitest";
import { KV } from "../../src/state/schema.js";

type Handler = (data: unknown) => Promise<unknown>;

export function currentAuditScope(): string {
  return KV.auditMonth(new Date().toISOString().slice(0, 7));
}

export function mockKV(store = new Map<string, Map<string, unknown>>()) {
  return {
    store,
    listGroups: async () => [...store.keys()],
    listKeys: async (scope: string) => [...(store.get(scope)?.keys() ?? [])],
    initializeObservationRecovery: async () => {},
    hasObservationRecovery: () => false,
    assertRecoveryImportAllowed: () => {},
    get: async <T>(scope: string, key: string): Promise<T | null> => {
      return (store.get(scope)?.get(key) as T) ?? null;
    },
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    },
    update: async <T>(
      scope: string,
      key: string,
      ops: Array<{ type: string; path: string; value?: unknown }>,
    ): Promise<T> => {
      const current = {
        ...((store.get(scope)?.get(key) as Record<string, unknown> | undefined) ?? {}),
      };
      for (const op of ops) {
        if (op.type !== "set" || op.path.includes(".")) {
          throw new Error(`Unsupported mock update operation: ${op.type} ${op.path}`);
        }
        current[op.path] = op.value;
      }
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, current);
      return current as T;
    },
    delete: async (scope: string, key: string): Promise<void> => {
      store.get(scope)?.delete(key);
    },
    list: async <T>(scope: string): Promise<T[]> => {
      const entries = store.get(scope);
      return entries ? (Array.from(entries.values()) as T[]) : [];
    },
  };
}

export function mockSdk(opts?: { looseTrigger?: boolean }) {
  const functions = new Map<string, Handler>();
  const looseTrigger = opts?.looseTrigger ?? false;
  return {
    fns: functions,
    registerFunction: (
      idOrOpts: string | { id: string },
      handler: Handler,
      _options?: Record<string, unknown>,
    ) => {
      const id = typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id;
      functions.set(id, handler);
    },
    registerTrigger: vi.fn(),
    trigger: async (
      idOrInput:
        | string
        | { function_id: string; payload: unknown; action?: unknown },
      data?: unknown,
    ) => {
      const id =
        typeof idOrInput === "string" ? idOrInput : idOrInput.function_id;
      const payload =
        typeof idOrInput === "string" ? data : (idOrInput.payload as unknown);
      const fn = functions.get(id);
      if (!fn) {
        // looseTrigger mirrors production fan-out where side-effect
        // triggers (cascade, events) may target functions another
        // module registers; tests exercising one module opt in.
        if (looseTrigger) return null;
        throw new Error(`No function: ${id}`);
      }
      return fn(payload);
    },
  };
}
