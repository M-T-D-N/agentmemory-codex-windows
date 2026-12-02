import { randomBytes } from "node:crypto";
import type { IIIClient } from "iii-sdk";
import type { CaptureResult } from "../functions/capture.js";
import type { StateKV } from "../state/kv.js";
import { isBackfillPrompt } from "./prompt-ledger.js";
import { nativeDispositionOwner } from "../functions/legacy-native-hold.js";
import { advanceSessionActivity } from "../functions/session-lifecycle.js";
import { KV } from "../state/schema.js";
import type { CompressedObservation, HookPayload, Session } from "../types.js";
import { readObservationBodyBinding, sameLogicalBodyBinding, type LogicalBodyBinding } from "./body-binding.js";
import { captureEventScope, type CompletedEvent } from "./event-record.js";

export interface DurableCaptureReceipt {
  version: 1;
  durability: "file-flush-v1";
  storeId: string;
  project: string;
  sessionId: string;
  eventId: string;
  bodyDigest: string;
}

type IdentityRow = { schema: 1; storeId: string };
type StorePin = { scope: string; key: string; storeId: string };

export function createCaptureReceiptIssuer(sdk: IIIClient, kv: StateKV, pin?: StorePin) {
  // A private qualification pin is pre-provisioned by its owner. The normal worker
  // mints its own logical store identity without modifying that protected record.
  const scope = pin?.scope ?? "mem:capture:durable-store";
  const key = pin?.key ?? "identity-v1";
  let pinnedId = pin?.storeId;

  async function readIdentity(): Promise<string | undefined> {
    const row = await kv.get<IdentityRow>(scope, key);
    return row?.schema === 1 && typeof row.storeId === "string" && /^[a-f0-9]{64}$/.test(row.storeId)
      ? row.storeId : undefined;
  }

  async function identifyStore(): Promise<string | undefined> {
    if (pinnedId !== undefined) return (await readIdentity()) === pinnedId ? pinnedId : undefined;
    let id = await readIdentity();
    if (!id) {
      // expected omitted means insert only if absent. Simultaneous workers must
      // use the winning identity, and an existing malformed row stays untouched.
      await sdk.trigger({ function_id: "state::compare-and-set", payload: {
        scope, key, value: { schema: 1, storeId: randomBytes(32).toString("hex") },
      } });
      id = await readIdentity();
    }
    if (id && pinnedId === undefined) pinnedId = id;
    return id && id === pinnedId ? id : undefined;
  }

  async function confirm(result: CaptureResult, payload: HookPayload, binding?: LogicalBodyBinding): Promise<CaptureResult> {
    if (!binding || kv.usesManagedState !== true || kv.backend !== "file" ||
        result.status === "rejected" || result.state !== "completed") return result;
    const delegated = result.observationId === "" && result.skipped === true && result.reason === "native_source_managed";
    if (!delegated && (!result.observationId || result.skipped)) return result;
    const { eventId, observationId } = result;
    const { project, sessionId } = payload;
    try {
      if (kv.requiresWriteRecovery()) return result;
      const storeId = await identifyStore();
      if (!storeId) return result;
      // A successful storage barrier is required even when a replay finds an
      // existing event. A boot identifier or elapsed debounce window proves neither write.
      await kv.flush();
      const [event, session, observation] = await Promise.all([
        kv.get<CompletedEvent>(captureEventScope(binding.key), binding.key),
        kv.get<Session>(KV.sessions, sessionId),
        observationId ? kv.get<CompressedObservation & {eventId?: string}>(KV.observations(sessionId), observationId) : null,
      ]);
      if (!event || event.state !== undefined || event.deletedAt !== undefined ||
          event.key !== binding.key || event.eventId !== eventId || event.observationId !== observationId ||
          event.project !== project || event.sessionId !== sessionId || !sameLogicalBodyBinding(event.logicalBodyBinding, binding) ||
          session?.id !== sessionId || session.project !== project) return result;
      if (delegated) {
        const owner = nativeDispositionOwner(session, payload);
        // A current checkpoint cannot establish which source accepted an unbound historical event.
        if (event.disposition !== "native_source_managed" || event.nativeSourceRecovery !== undefined ||
            !owner || event.nativeDispositionOwner !== owner ||
            !(Date.parse(event.acceptedAt) <= Date.parse(event.completedAt))) return result;
        const prompt = (payload.data as {prompt?: unknown})?.prompt;
        if (payload.hookType === "prompt_submit" && typeof prompt === "string" && prompt && !isBackfillPrompt(payload.data) &&
            advanceSessionActivity(session, payload.timestamp, true, event.completedAt) !== session) return result;
        if (await readIdentity() !== storeId || kv.requiresWriteRecovery()) return result;
        return { ...result, dispositionReceipt: { version: 1, durability: "file-flush-v1", disposition: "native_source_managed",
          storeId, project, sessionId, eventId, bodyDigest: binding.sha256 } };
      }
      if (event.disposition !== undefined || observation?.id !== observationId || observation.sessionId !== sessionId || observation.captureKey !== binding.key ||
          (observation.project !== undefined && observation.project !== project) ||
          (observation.eventId !== undefined && observation.eventId !== eventId) || observation.emptyDeletion?.state === "deleted" ||
          !sameLogicalBodyBinding(readObservationBodyBinding(observation), binding)) return result;
      if (await readIdentity() !== storeId || kv.requiresWriteRecovery()) return result;
      return { ...result, captureReceipt: { version: 1, durability: "file-flush-v1", storeId, project, sessionId,
        eventId, bodyDigest: binding.sha256 } };
    } catch {
      // Existing capture responses remain usable. A client waiting for a durable
      // receipt retains its copy if an identity, read, or flush is unavailable.
      return result;
    }
  }

  async function matchesStore(expected: string): Promise<boolean> {
    if (!/^[0-9a-f]{64}$/.test(expected) || kv.usesManagedState !== true ||
        kv.backend !== "file" || kv.requiresWriteRecovery() ||
        (pinnedId !== undefined && pinnedId !== expected)) return false;
    try {
      return (await readIdentity()) === expected;
    } catch {
      return false;
    }
  }

  return { confirm, matchesStore };
}
