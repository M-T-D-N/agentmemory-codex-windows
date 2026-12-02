
import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import type { DedupMap } from "./dedup.js";
import { registerObserveFunction } from "./observe.js";
import { hasServerSpoolTarget, physicalSpoolKey, registerCaptureFunctions } from "./capture-owner-prototype.js";

export type VerifiedQualificationTarget = Readonly<{
  spoolDirectory: string;
  physicalQueueKey: string;
  storeId: string;
}>;

export function registerBootCapture(sdk: IIIClient, kv: StateKV, dedup: DedupMap, options: {
  restPort: number; maxObservationsPerSession?: number; qualificationTarget?: VerifiedQualificationTarget; verifiedOwnerIsCurrent?: () => boolean;
}) {
  // This value is supplied explicitly by the isolated caller after independent
  // process/store validation. Production startup does not infer it from env.
  const target = options.qualificationTarget;
  let guarded = {};
  if (target !== undefined) {
    const realKey = physicalSpoolKey({url: `http://localhost:${options.restPort}`, dir: target.spoolDirectory});
    if (!/^[0-9a-f]{64}$/.test(target.storeId) || realKey === null || realKey !== target.physicalQueueKey || !hasServerSpoolTarget(options.restPort, realKey)) {
      throw new Error("CAPTURE_QUALIFICATION_TARGET_CHANGED");
    }
    guarded = {verifiedSpoolKeys: new Set([target.physicalQueueKey]), verifiedSpoolStoreId: target.storeId, verifiedSpoolOwnerIsCurrent: options.verifiedOwnerIsCurrent};
  }
  const captureLocal = registerObserveFunction(sdk, kv, dedup, options.maxObservationsPerSession);
  return registerCaptureFunctions(sdk, kv, {restPort: options.restPort, captureLocal, ...guarded});
}
