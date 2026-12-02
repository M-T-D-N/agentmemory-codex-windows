import { TriggerAction, type IIIClient } from "iii-sdk";
import { KV } from "../state/schema.js";
import { StateKV } from "../state/kv.js";
import { getMaxBytes } from "../utils/image-store.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { logger } from "../logger.js";
import type { StateScope, StateScopeKey } from "../types.js";

const DISK_SIZE_KEY: StateScopeKey = "system:currentDiskSize";
type Delta = { deltaBytes: number };
type CounterRun =
  | { kind: "invalid_delta" | "not_issued" | "unknown" }
  | { kind: "counter_kv_acked" | "quota_fanout_unqualified"; currentTotal: number };

export type OwnerLocalDiskDeltaResult =
  | Readonly<{ kind: "counter_kv_acked"; currentTotal: number }>
  | Readonly<{ kind: "hold"; reason: "quota_fanout_unqualified" }>
  | Readonly<{ kind: "not_issued"; reason: "invalid_delta" | "deadline" }>
  | Readonly<{ kind: "unknown"; reason: "counter_outcome_unconfirmed" }>;

function matchingCounterReply(reply: unknown, prior: number | null, next: number): boolean {
  if (!reply || typeof reply !== "object" || Object.getPrototypeOf(reply) !== Object.prototype ||
      Reflect.ownKeys(reply).length !== 2) return false;
  const oldValue = Object.getOwnPropertyDescriptor(reply, "old_value");
  const newValue = Object.getOwnPropertyDescriptor(reply, "new_value");
  return Boolean(oldValue && newValue && Object.hasOwn(oldValue, "value") && Object.hasOwn(newValue, "value") &&
    oldValue.value === prior && newValue.value === next);
}

export function registerDiskSizeManager(sdk: IIIClient, kv: StateKV): {
  /** Uncalled owner-only seam. The caller must retain this original awaitable;
   * no rollback, retry, State durability, or whole-observe closure is implied. */
  applyOwnerLocalDelta(data: Delta, absoluteDeadline: number): Promise<OwnerLocalDiskDeltaResult>;
} {
  async function apply(data: Delta, deadline?: number): Promise<CounterRun> {
    const captured = data?.deltaBytes;
    if (typeof captured !== "number" || !isFinite(captured)) {
      return { kind: "invalid_delta" };
    }
    // Freeze the issued numeric effect for the owner route after validation.
    const ownerDelta = deadline === undefined ? undefined : captured;
    const live = () => deadline === undefined || performance.now() < deadline;
    return withKeyedLock<CounterRun>(DISK_SIZE_KEY, async () => {
      if (!live()) return { kind: "not_issued" };
      const previous = await kv.get<StateScope[typeof DISK_SIZE_KEY]>(KV.state, DISK_SIZE_KEY);
      if (!live()) return { kind: "not_issued" };
      if (deadline !== undefined && previous !== null && (!Number.isFinite(previous) || previous < 0)) {
        return { kind: "unknown" };
      }
      const currentTotal = previous || 0;
      let newTotal = currentTotal + (ownerDelta ?? data.deltaBytes);
      if (deadline !== undefined && !Number.isFinite(newTotal)) return { kind: "unknown" };
      if (newTotal < 0) newTotal = 0;
      if (!live()) return { kind: "not_issued" };
      const reply: unknown = await kv.set<StateScope[typeof DISK_SIZE_KEY]>(KV.state, DISK_SIZE_KEY, newTotal);
      if (!live() || (deadline !== undefined && !matchingCounterReply(reply, previous, newTotal))) {
        return { kind: "unknown" };
      }

      if ((ownerDelta ?? data.deltaBytes) > 0 && newTotal > getMaxBytes()) {
        if (!live()) return { kind: "unknown" };
        const cleanup = sdk.trigger({
          function_id: "mem::image-quota-cleanup",
          payload: {},
          action: TriggerAction.Void(),
        });
        // Preserve the effect and ordering. A Void promise does not attest
        // completion, in either mode. Avoid an unhandled rejection on the
        // private path where an explicit HOLD already tells the owner.
        if (deadline !== undefined) void cleanup.catch(() => {});
        logger.info("Disk quota exceeded, cleanup triggered", {
          currentBytes: newTotal,
          maxBytes: getMaxBytes(),
        });
        return { kind: "quota_fanout_unqualified", currentTotal: newTotal };
      }
      return live() ? { kind: "counter_kv_acked", currentTotal: newTotal } : { kind: "unknown" };
    });
  }

  sdk.registerFunction(
    "mem::disk-size-delta",
    async (data: { deltaBytes: number }) => {
      if (typeof data?.deltaBytes !== "number" || !isFinite(data.deltaBytes)) {
        return { success: false, error: "deltaBytes must be a finite number" };
      }

      return withKeyedLock(DISK_SIZE_KEY, async () => {
        const currentTotal =
          (await kv.get<StateScope[typeof DISK_SIZE_KEY]>(KV.state, DISK_SIZE_KEY)) || 0;
        let newTotal = currentTotal + data.deltaBytes;

        if (newTotal < 0) newTotal = 0;

        await kv.set<StateScope[typeof DISK_SIZE_KEY]>(KV.state, DISK_SIZE_KEY, newTotal);

        if (data.deltaBytes > 0 && newTotal > getMaxBytes()) {
          sdk.trigger({
            function_id: "mem::image-quota-cleanup",
            payload: {},
            action: TriggerAction.Void(),
          });
          logger.info("Disk quota exceeded, cleanup triggered", {
            currentBytes: newTotal,
            maxBytes: getMaxBytes(),
          });
        }

        return { success: true, currentTotal: newTotal };
      });
    },
  );

  return {
    async applyOwnerLocalDelta(data, absoluteDeadline) {
      const remaining = absoluteDeadline - performance.now();
      if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 60_000) {
        return { kind: "not_issued", reason: "deadline" };
      }
      try {
        const result = await apply(data, absoluteDeadline);
        if (result.kind === "counter_kv_acked" && "currentTotal" in result) {
          // Existing key-lock cleanup runs after the callback; it is part of
          // the retained promise and can overrun the owner's original budget.
          return performance.now() < absoluteDeadline ? { kind: "counter_kv_acked", currentTotal: result.currentTotal } :
            { kind: "unknown", reason: "counter_outcome_unconfirmed" };
        }
        if (result.kind === "quota_fanout_unqualified") return { kind: "hold", reason: "quota_fanout_unqualified" };
        if (result.kind === "invalid_delta") return { kind: "not_issued", reason: "invalid_delta" };
        if (result.kind === "not_issued") return { kind: "not_issued", reason: "deadline" };
      } catch {
        // Includes a failed or lost State ACK after a possible issue. The
        // owner must park the attempt, not retry or assume it never wrote.
      }
      return { kind: "unknown", reason: "counter_outcome_unconfirmed" };
    },
  };
}
