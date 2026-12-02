// Pure read/eligibility guard for the r293 retained forget ledger. Not activated.
// Caller must establish complete, owner-bound census; shape/freshness alone grants no custody.
import { createHash } from "node:crypto";
export const LEGACY_CODEX_EXCLUSIONS = "mem:codex:capture-exclusions";
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const legacyExclusionId = (sessionId: string, observationId?: string) =>
  hash(JSON.stringify(["codex-forget-v1", sessionId, observationId ?? null]));
const id = (x: unknown): x is string =>
  typeof x === "string" && x.length > 0 && x.length <= 512 && x === x.trim() && x !== "*";
const digest = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
const iso = (x: unknown): x is string => typeof x === "string" && x.length === 24 &&
  Number.isFinite(Date.parse(x)) && new Date(x).toISOString() === x;
type Kind = "user" | "assistant_final";
const kind = (x: unknown): x is Kind => x === "user" || x === "assistant_final";
type Match = { kind: "session" } | { kind: "source"; sourceKey: string } |
  { kind: "legacy"; messageKind: Kind; timestamp: string; textDigest: string } | { kind: "unresolved" };
type Row = { version: 1; id: string; sessionId: string; project: string; forgottenAt: string; observationId?: string; match: Match };
type Census = { scope: typeof LEGACY_CODEX_EXCLUSIONS; complete: true; expiresMs: number; entries: unknown[] };
type Candidate = {sessionId: string; project: string; observationId: string | null; sourceKey: string; messageKind: Kind; timestamp: string; textDigest: string};
export type Eligibility = "EXCLUDED" | "NO_MATCH" | "HOLD";

function fields(x: unknown, names: readonly string[]): x is Record<string, unknown> {
  if (!x || typeof x !== "object" || Object.getPrototypeOf(x) !== Object.prototype) return false;
  if (Reflect.ownKeys(x).length !== names.length) return false;
  return names.every(n => {
    const d = Object.getOwnPropertyDescriptor(x,n);
    return d !== undefined && Object.hasOwn(d,"value");
  });
}
export function parseLegacyExclusion(value: unknown): Row | null {
  const must = ["version","id","sessionId","project","forgottenAt","match"];
  const complete = value !== null && typeof value === "object" && Object.hasOwn(value,"observationId")
    ? [...must,"observationId"] : must;
  if (!fields(value,complete) || value.version !== 1 || !id(value.sessionId) || !id(value.project) ||
      !iso(value.forgottenAt) || (complete.length > must.length && !id(value.observationId)) ||
      !digest(value.id) || value.id !== legacyExclusionId(value.sessionId, value.observationId as string | undefined)) return null;
  const m = value.match;
  if (fields(m,["kind"]) && (m.kind === "session" || m.kind === "unresolved")) {
    if ((m.kind === "session") !== (value.observationId === undefined)) return null;
  } else if (fields(m,["kind","sourceKey"]) && m.kind === "source" && digest(m.sourceKey)) {
    if (!id(value.observationId)) return null;
  } else if (fields(m,["kind","messageKind","timestamp","textDigest"]) && m.kind === "legacy" &&
      kind(m.messageKind) && iso(m.timestamp) && digest(m.textDigest)) {
    if (!id(value.observationId)) return null;
  } else return null;
  return structuredClone(value) as unknown as Row;
}
function candidate(x: unknown): x is Candidate {
  return fields(x,["sessionId","project","observationId","sourceKey","messageKind","timestamp","textDigest"]) &&
    id(x.sessionId) && id(x.project) && (x.observationId === null || id(x.observationId)) &&
    digest(x.sourceKey) && kind(x.messageKind) && iso(x.timestamp) && digest(x.textDigest);
}
function census(x: unknown, now: number): x is Census {
  return fields(x,["scope","complete","expiresMs","entries"]) && x.scope === LEGACY_CODEX_EXCLUSIONS &&
    x.complete === true && Number.isSafeInteger(x.expiresMs) && (x.expiresMs as number) > now &&
    Array.isArray(x.entries) && x.entries.length <= 10000;
}
// Internal common keyed validator; no malformed unrelated row can silently
// become absence in either caller.
function completeRows(roster: Census, now: number): Row[] | null {
  const seen = new Set<string>();
  const rows: Row[] = [];
  // Validate the complete supplied census before deciding even an explicit exclusion.
  for (const entry of roster.entries) {
    if (!fields(entry,["key","value"]) || !digest(entry.key) || seen.has(entry.key)) return null;
    const row = parseLegacyExclusion(entry.value);
    if (!row || row.id !== entry.key || Date.parse(row.forgottenAt) > now) return null;
    seen.add(row.id); rows.push(row);
  }
  return rows;
}

// Ordinary HookPayload has no exact old message identity; conservatively
// withhold the entire matching session. NO_MATCH is an observation of the
// supplied census, not ownership or permission. This function issues nothing.
export function ordinaryObserveExclusionEligibility(roster: unknown, session: unknown, now: number): Eligibility {
  try {
    if (!Number.isSafeInteger(now) || now < 1 || !census(roster, now) ||
        !fields(session, ["sessionId", "project"]) || !id(session.sessionId) || !id(session.project)) return "HOLD";
    const rows = completeRows(roster, now);
    if (!rows) return "HOLD";
    const relevant = rows.filter(row => row.sessionId === session.sessionId);
    if (relevant.some(row => row.project !== session.project)) return "HOLD";
    return relevant.length ? "EXCLUDED" : "NO_MATCH";
  } catch { return "HOLD"; }
}

export function legacyCaptureEligibility(roster: unknown, target: unknown, now: number): Eligibility {
  try {
    if (!Number.isSafeInteger(now) || now < 1 || !census(roster,now) || !candidate(target)) return "HOLD";
    const rows = completeRows(roster, now);
    if (!rows) return "HOLD";
    if (Date.parse(target.timestamp) > now) return "HOLD";
    const related = rows.filter(r => r.sessionId === target.sessionId);
    if (related.some(r => r.project !== target.project)) return "HOLD";
    let denied = false;
    let uncertain = false;
    for (const row of related) {
      const sameId = row.observationId !== undefined && row.observationId === target.observationId;
      const m = row.match;
      if (sameId || (m.kind === "source" && m.sourceKey === target.sourceKey)) denied = true;
      if (m.kind === "session") {
        if (Date.parse(target.timestamp) <= Date.parse(row.forgottenAt)) denied = true;
        else uncertain = true; // No implicit resume after forget time.
      } else if (m.kind === "unresolved") uncertain = true;
      else if (m.kind === "legacy") {
        // Old positive window: kind, +/- 5s, digest. Old eligibility also
        // needed complete uniquely matched native inventory; not inferred here.
        if (m.messageKind === target.messageKind &&
            Math.abs(Date.parse(target.timestamp) - Date.parse(m.timestamp)) <= 5000 &&
            m.textDigest === target.textDigest) denied = true;
        else uncertain = true;
      }
    }
    return denied ? "EXCLUDED" : uncertain ? "HOLD" : "NO_MATCH";
  } catch { return "HOLD"; }
}
