import { createHash } from "node:crypto";
import { KV } from "../state/schema.js";

/** Legacy r293 scope. Not a v0.9.32 registered mutation or query. */
export const LEGACY_ARCHIVE_STATE_SCOPE = "mem:archive:states";
const SCOPES = {
  memory: KV.memories, semantic: KV.semantic, procedural: KV.procedural,
  lesson: KV.lessons, session: KV.sessions, graph_node: KV.graphNodes, graph_edge: KV.graphEdges,
} as const;
type TargetKind = keyof typeof SCOPES | "observation";
type Target = Readonly<{ kind: TargetKind; id: string; sessionId?: string }>;
type HoldReason = "invalid_project" | "scope_or_format_unknown" | "snapshot_bound" |
  "invalid_archive_row" | "duplicate_storage_key" | "pending_import" | "ownership_unverified" |
  "original_unavailable" | "original_digest_mismatch";
type Hold = Readonly<{ kind: "hold"; reason: HoldReason }>;
type Visibility =
  | Readonly<{ kind: "hidden_by_verified_marker" }>
  | Readonly<{ kind: "no_hidden_marker_in_supplied_snapshot" }>
  | Hold;

/**
 * Read-only, already materialized input from one owner-qualified, stable keyed
 * snapshot for one exact project. External completeness and physical authority
 * are not established here. The lookup must not be backed by live State RPCs;
 * no re-resolving legacy graph generations through the destination adapter.
 */
export interface LegacyArchiveSnapshotView {
  readonly scope: typeof LEGACY_ARCHIVE_STATE_SCOPE;
  readonly entries: readonly Readonly<{ storageKey: string; value: unknown }>[];
  getOriginal(scope: string, key: string): unknown;
}

const hold = (reason: HoldReason): Hold => Object.freeze({ kind: "hold", reason });
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const isHash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const exact = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 512 &&
  v.trim() === v && v !== "*" && !/[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(v);
const simple = (v: unknown): v is Record<string, unknown> => {
  if (!v || typeof v !== "object" || Object.getPrototypeOf(v) !== Object.prototype) return false;
  return Reflect.ownKeys(v).every(k => typeof k === "string" &&
    Object.getOwnPropertyDescriptor(v, k)?.enumerable === true &&
    Object.hasOwn(Object.getOwnPropertyDescriptor(v, k)!, "value"));
};
const only = (obj: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));
const INVALID_STORAGE = Symbol("invalid-storage");
function denseValues(v: unknown, max: number): unknown[] | typeof INVALID_STORAGE {
  if (!Array.isArray(v) || Object.getPrototypeOf(v) !== Array.prototype ||
      v.length > max || Reflect.ownKeys(v).length !== v.length + 1) return INVALID_STORAGE;
  const values: unknown[] = [];
  for (let i = 0; i < v.length; i++) {
    const d = Object.getOwnPropertyDescriptor(v, String(i));
    if (!d?.enumerable || !Object.hasOwn(d,"value")) return INVALID_STORAGE;
    values.push(d.value);
  }
  return values;
}
const targetOf = (v: unknown): Target | null => {
  if (!simple(v) || typeof v.kind !== "string" || !exact(v.id)) return null;
  if (v.kind === "observation") {
    return only(v, ["id","kind","sessionId"]) && exact(v.sessionId) ?
      { kind: "observation", id: v.id, sessionId: v.sessionId } : null;
  }
  return Object.hasOwn(SCOPES, v.kind) && only(v, ["id","kind"]) ? { kind: v.kind as keyof typeof SCOPES, id: v.id } : null;
};
const keyOf = (t: Target) => digest(JSON.stringify([t.kind, t.id, t.sessionId ?? null]));
const scopeOf = (t: Target) => t.kind === "observation" ? KV.observations(t.sessionId!) : SCOPES[t.kind];
const deleted = (row: Record<string, unknown>) => row.deleted === true ||
  (simple(row.emptyDeletion) && row.emptyDeletion.state === "deleted");
const datesMatch = (v: unknown) => typeof v === "string" && v.length === 24 &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const baseFields = ["version","id","target","project","state","revision","changedAt","reason","auditId","targetDigest"] as const;

/** r293 canonical compact key-sort digest over JSON, with explicit bounds and
 * no accessors, toJSON invocation, non-JSON values, cyclic or sparse input. */
function originalDigest(value: unknown): { hash: string; size: number } {
  let chars = 0, nodes = 0;
  const charge = (s: string) => {
    chars += s.length;
    if (chars > 256 * 1024) throw new Error("bound");
    return s;
  };
  function encode(v: unknown, depth: number): string {
    if (++nodes > 8192 || depth > 16) throw new Error("bound");
    if (v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) {
      return charge(JSON.stringify(v));
    }
    if (typeof v === "string" && v.length <= 256 * 1024 && !/[\uD800-\uDFFF]/u.test(v)) {
      return charge(JSON.stringify(v));
    }
    if (Array.isArray(v)) {
      if (v.length > 2048 || Reflect.ownKeys(v).length !== v.length + 1) throw new Error("array");
      charge("[]"); chars += Math.max(0, v.length - 1);
      const parts: string[] = [];
      for (let i=0;i<v.length;i++) {
        const d = Object.getOwnPropertyDescriptor(v, String(i));
        if (!d || !d.enumerable || !Object.hasOwn(d,"value")) throw new Error("array");
        parts.push(encode(d.value, depth + 1));
      }
      return "[" + parts.join(",") + "]";
    }
    if (!simple(v)) throw new Error("record");
    const keys = Object.keys(v).sort();
    if (keys.length > 2048 || keys.some(k => k.length > 512 || /[\uD800-\uDFFF]/u.test(k))) throw new Error("keys");
    charge("{}"); chars += Math.max(0, keys.length - 1);
    return "{" + keys.map(k => charge(JSON.stringify(k) + ":") + encode(v[k], depth + 1)).join(",") + "}";
  }
  const bytes = encode(value,0);
  const size = Buffer.byteLength(bytes);
  if (size > 256 * 1024) throw new Error("bound");
  return { hash: digest(bytes), size };
}

export function inspectLegacyArchiveSnapshot(input: LegacyArchiveSnapshotView, project: unknown):
  Hold | Readonly<{ kind: "checked_archive_snapshot"; classify(target: unknown): Visibility }> {
  if (!exact(project)) return hold("invalid_project");
  try {
    if (input?.scope !== LEGACY_ARCHIVE_STATE_SCOPE || !Array.isArray(input.entries) ||
        typeof input.getOriginal !== "function") return hold("scope_or_format_unknown");
    const entries = denseValues(input.entries, 256);
    if (entries === INVALID_STORAGE) return hold("snapshot_bound");
    let reads = 0, contentBytes = 0;
    const original = (scope: string, key: string) => {
      if (++reads > 2048) throw new Error("bound");
      return input.getOriginal(scope, key);
    };
    function ownedSession(id: string): boolean {
      const s = original(KV.sessions,id);
      return simple(s) && s.id === id && s.project === project && !deleted(s);
    }
    const hidden = new Set<string>();
    const keyed = new Set<string>();
    for (const e of entries) {
      if (!simple(e) || !only(e,["storageKey","value"]) || !isHash(e.storageKey) || !simple(e.value)) return hold("invalid_archive_row");
      if (keyed.has(e.storageKey)) return hold("duplicate_storage_key");
      keyed.add(e.storageKey);
      const row = e.value;
      const pending = Object.hasOwn(row,"importPendingDigest");
      if (!only(row,pending ? [...baseFields,"importPendingDigest"] : baseFields)) return hold("invalid_archive_row");
      const t = targetOf(row.target);
      if (!t || row.id !== e.storageKey || keyOf(t) !== e.storageKey || row.version !== 1 ||
          !exact(row.project) || !exact(row.auditId) || !isHash(row.targetDigest) || !datesMatch(row.changedAt) ||
          (row.state !== "archived" && row.state !== "restored") ||
          typeof row.revision !== "number" || !Number.isSafeInteger(row.revision) || row.revision < 1 ||
          typeof row.reason !== "string" || !row.reason.trim() || row.reason.length > 1000 ||
          (pending && !isHash(row.importPendingDigest))) return hold("invalid_archive_row");
      if (row.project !== project) return hold("ownership_unverified");
      if (pending) return hold("pending_import");
      const data = original(scopeOf(t), t.id);
      if (!simple(data) || data.id !== t.id || deleted(data)) return hold("original_unavailable");
      if (t.kind === "observation") {
        if (data.sessionId !== t.sessionId || (data.project !== undefined && data.project !== project) ||
            !ownedSession(t.sessionId!)) return hold("ownership_unverified");
      } else {
        const owner = data.project;
        if (owner !== undefined && owner !== project) return hold("ownership_unverified");
        let provenance = false;
        // Where present, both independent legacy source-session fields must
        // agree with the claimed project; no conflicting alternate provenance.
        for (const ids of [data.sessionIds,data.sourceSessionIds]) {
          if (ids === undefined) continue;
          const sessionIds = denseValues(ids, 256);
          if (sessionIds === INVALID_STORAGE || !sessionIds.length) return hold("ownership_unverified");
          for (const id of new Set(sessionIds)) {
            if (!exact(id) || !ownedSession(id)) return hold("ownership_unverified");
          }
          provenance = true;
        }
        if (owner === undefined && !provenance) return hold("ownership_unverified");
      }
      const checked = originalDigest(data);
      contentBytes += checked.size;
      if (contentBytes > 4 * 1024 * 1024) return hold("snapshot_bound");
      if (checked.hash !== row.targetDigest) return hold("original_digest_mismatch");
      if (row.state === "archived") hidden.add(e.storageKey);
    }
    return Object.freeze({
      kind: "checked_archive_snapshot",
      classify(value: unknown): Visibility {
        try {
          const t = targetOf(value);
          if (!t) return hold("invalid_archive_row");
          if (hidden.has(keyOf(t)) || (t.kind === "observation" && hidden.has(keyOf({kind:"session",id:t.sessionId!})))) {
            return Object.freeze({ kind: "hidden_by_verified_marker" });
          }
          // No marker is not "visible" until all surrounding app visibility,
          // exclusions, project/agent and actual source-read gates qualify.
          return Object.freeze({ kind: "no_hidden_marker_in_supplied_snapshot" });
        } catch { return hold("invalid_archive_row"); }
      },
    });
  } catch {
    return hold("scope_or_format_unknown");
  }
}
