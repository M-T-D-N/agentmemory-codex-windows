import type { HttpRequest } from "@iii-dev/helpers/http";
import type { inspectLegacyArchiveSnapshot } from "../functions/legacy-archive-eligibility.js";

type Response = { status_code: number; headers?: Record<string, string>; body: unknown };
type CheckAuth = (request: HttpRequest) => Response | null;
type Index = { sessionOf(observationId: string): string | undefined };

type CheckedArchive = Extract<ReturnType<typeof inspectLegacyArchiveSnapshot>, { kind: "checked_archive_snapshot" }>;
type BoundRow =
  | Readonly<{ kind: "missing_or_excluded" | "hold" }>
  | Readonly<{ kind: "exact_policy_candidate"; storageKey: string; id: string; sessionId: string }>;

declare const ownerAuthority: unique symbol;
export interface OwnerQualifiedLocateCensus {
  readonly [ownerAuthority]: true;
}
interface HeldLocateSnapshot {
  // Supplied only by a future capsule retaining immutable physical keyed,
  // scope/project/exclusion-proven source, never destination search index.
  readonly expiresAt: number;
  readonly archive: CheckedArchive;
  readExactObservation(id: string): BoundRow;
}
// Deliberately no issuer or raw-object conversion in this derivative. A
// branded type/caller boolean, even when forged in JS, cannot populate this.
const retained = new WeakMap<OwnerQualifiedLocateCensus, HeldLocateSnapshot>();

function parseIds(req: HttpRequest): string[] {
  const raw = req.query_params?.["ids"];
  return (Array.isArray(raw) ? raw.join(",") : String(raw ?? ""))
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
    .slice(0, 200);
}

const keysResponse = (sessions: Record<string, string>): Response => ({ status_code: 200, body: { sessions } });
const unavailable = (): Response => ({
  status_code: 409, body: { error: "Archive-qualified observation lookup unavailable", retryable: false },
});
const noIds = (): Response => ({ status_code: 400, body: { error: "ids required" } });

export function createObservationLocateHandlers(checkAuth: CheckAuth, getSearchIndex: () => Index) {
  return {
    async stock(req: HttpRequest): Promise<Response> {
      const authErr = checkAuth(req);
      if (authErr) return authErr;
      const ids = parseIds(req);
      if (ids.length === 0) return noIds();
      const index = getSearchIndex();
      const sessions: Record<string, string> = {};
      for (const id of ids) {
        const sessionId = index.sessionOf(id);
        if (sessionId && !id.startsWith("mem_") && sessionId !== "lesson") sessions[id] = sessionId;
      }
      return keysResponse(sessions);
    },

    // Same logical named read, never registered and never falls back to stock.
    async ownerLocal(req: HttpRequest, authority?: OwnerQualifiedLocateCensus): Promise<Response> {
      const authErr = checkAuth(req);
      if (authErr) return authErr;
      const scope = authority && retained.get(authority);
      const fresh = () => Boolean(scope && Number.isFinite(scope.expiresAt) && performance.now() < scope.expiresAt);
      if (!scope || !fresh()) return unavailable();
      try {
        const ids = parseIds(req);
        if (ids.length === 0) return noIds();
        const sessions = Object.create(null) as Record<string, string>;
        for (const id of ids) {
          if (!fresh()) return unavailable();
          if (id.startsWith("mem_")) continue;
          const row = scope.readExactObservation(id);
          if (row.kind === "missing_or_excluded") continue;
          if (row.kind !== "exact_policy_candidate" || row.storageKey !== id || row.id !== id ||
              typeof row.sessionId !== "string" || !row.sessionId) return unavailable();
          if (row.sessionId === "lesson") continue;
          const eligibility = scope.archive.classify({ kind: "observation", id, sessionId: row.sessionId });
          if (eligibility.kind === "hidden_by_verified_marker") continue;
          if (eligibility.kind !== "no_hidden_marker_in_supplied_snapshot") return unavailable();
          // Absence alone is not permission: the precondition is the retained
          // authority and this ID's exact, project/exclusion-reviewed row.
          sessions[id] = row.sessionId;
        }
        return fresh() ? keysResponse(sessions) : unavailable();
      } catch {
        return unavailable(); // Never emit partial results or distinguish which ID failed.
      }
    },
  };
}

