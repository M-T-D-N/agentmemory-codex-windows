import { registerBootCapture, type VerifiedQualificationTarget } from "../src/functions/capture-boot-owner-prototype.js";
import { SPOOL_STORE_BINDING_SCOPE, SPOOL_STORE_BINDING_KEY } from "../src/functions/capture.js";

export async function startIsolatedCapture(
  sdk: Parameters<typeof registerBootCapture>[0],
  kv: Parameters<typeof registerBootCapture>[1],
  dedup: Parameters<typeof registerBootCapture>[2],
  options: { restPort: number; qualificationTarget: VerifiedQualificationTarget },
  controller: { currentGeneration(): object | null },
) {
  const generation = controller.currentGeneration();
  if (generation === null) throw new Error("ISOLATED_CONTROLLER_NOT_READY");
  const target = Object.freeze({ ...options.qualificationTarget });
  const restPort = options.restPort;
  const marker = await kv.get<{schema: number; storeId: string}>(SPOOL_STORE_BINDING_SCOPE, SPOOL_STORE_BINDING_KEY);
  if (controller.currentGeneration() !== generation) throw new Error("ISOLATED_CONTROLLER_CHANGED");
  if (marker?.schema !== 1 || marker.storeId !== target.storeId) throw new Error("ISOLATED_STORE_MISMATCH");
  return registerBootCapture(sdk, kv, dedup, { restPort, qualificationTarget: target, verifiedOwnerIsCurrent: () => controller.currentGeneration() === generation });
}
