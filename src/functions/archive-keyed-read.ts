import { archiveReadKey, archiveTargetDigest, validateArchiveState } from "./archive.js";
import { KV } from "../state/schema.js";
import type { ArchiveState, ArchiveTarget } from "../types.js";
import type { StateKV } from "../state/kv.js";
import { graphStoreOwner } from "../state/graph-generation.js";

type Store = Pick<StateKV, "get">;
export type ArchiveRead = (target: ArchiveTarget, project?: string) => Promise<boolean>;
type Floor = Pick<ArchiveState, "project" | "revision"> & { digest: string };
const verifiedTransfers = new WeakMap<object, ReadonlyMap<string, Floor>>();

function assertFloor(row: ArchiveState | null | undefined, floor: Floor): void {
  if (!row || row.project !== floor.project || row.revision < floor.revision ||
      (row.revision === floor.revision && archiveTargetDigest(row) !== floor.digest)) {
    throw Error("Retained archive state is missing or changed");
  }
}

export function assertRetainedArchiveRoster(store: object, states: ReadonlyMap<string, ArchiveState>): void {
  const floors = verifiedTransfers.get(graphStoreOwner(store));
  if (floors) for (const [key, floor] of floors) assertFloor(states.get(key), floor);
}

async function marker(kv: Store, key: string): Promise<ArchiveState | null> {
  const raw = await kv.get<ArchiveState>(KV.archiveStates, key);
  if (raw === null) return null;
  const state = validateArchiveState(raw);
  if (state.id !== key) throw Error("Archive key does not match the stored state");
  return state;
}

/** Read the canonical marker. An expected marker becoming absent is an error, even if State reports success. */
function createReader(kv: Store, retained: ReadonlyMap<string, Floor>): ArchiveRead {
  const isHidden: ArchiveRead = async (target, project) => {
    const key = archiveReadKey(target);
    const row = await marker(kv, key);
    const floor = retained.get(key);
    if (floor) assertFloor(row, floor);
    if (!row) return false;
    if (project !== undefined && row.project !== project) throw Error("Archive target project does not match");
    return row.state === "archived" || Boolean(row.importPendingDigest);
  };
  return async (target, project) => (target.kind === "observation" && await isHidden({ kind: "session", id: target.sessionId! }, project)) || isHidden(target, project);
}

/** For a new store selected by the installation owner. A transfer must use openTransferredArchiveRead. */
export function openFreshArchiveRead(kv: Store): ArchiveRead {
  return createReader(kv, new Map());
}

/** Use the verified predecessor floor for this store, including when the caller budgets individual reads. */
export function openArchiveRead(store: Store, reads: Store): ArchiveRead {
  return createReader(reads, verifiedTransfers.get(graphStoreOwner(store)) ?? new Map());
}

/** Source entries come from the independently verified, closed predecessor, never a destination State listing.
 * While the destination is quiescent, compare every predecessor marker before enabling this read handle.
 * This floor covers predecessor markers only. It does not attest to other scopes or later-created markers.
 */
export async function openTransferredArchiveRead(
  kv: Store, source: Readonly<Record<string, unknown>>, independentlyVerifiedDigest: string,
): Promise<ArchiveRead> {
  const retained = new Map<string, Floor>();
  if (!/^[a-f0-9]{64}$/.test(independentlyVerifiedDigest) || archiveTargetDigest(source) !== independentlyVerifiedDigest) {
    throw Error("Closed predecessor archive roster does not match its independent digest");
  }
  for (const [key, raw] of Object.entries(source)) {
    const expected = validateArchiveState(raw);
    if (expected.importPendingDigest) throw Error("Predecessor archive import is incomplete");
    if (retained.has(key) || expected.id !== key) throw Error("Invalid retained archive key");
    const digest = archiveTargetDigest(expected);
    const current = await marker(kv, key);
    if (!current || archiveTargetDigest(current) !== digest) throw Error("Transferred archive state differs from predecessor");
    retained.set(key, { project: expected.project, revision: expected.revision, digest });
  }
  verifiedTransfers.set(graphStoreOwner(kv), retained);
  return createReader(kv, retained);
}

