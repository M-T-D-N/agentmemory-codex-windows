import { createHash } from "node:crypto";
import type { HookPayload } from "../types.js";
import { isValidEventId } from "./event-id.js";

const VERSION = "agentmemory.capture.logical-body.v1" as const;
export interface LogicalBodyBinding { version: typeof VERSION; key: string; sha256: string; }

function canonical(value: unknown, budget: {count: number}, level = 0): string {
  if (++budget.count > 20000 || level > 40) throw new Error("Body binding budget exceeded");
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0) || (Number.isInteger(value) && !Number.isSafeInteger(value))) throw new Error("Unsupported number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (Object.keys(value).length !== value.length) throw new Error("Sparse or decorated array");
    return "[" + value.map(v => canonical(v, budget, level + 1)).join(",") + "]";
  }
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const obj = value as Record<string, unknown>;
    return "{" + Object.keys(obj).sort().map(k => JSON.stringify(k) + ":" + canonical(obj[k], budget, level + 1)).join(",") + "}";
  }
  throw new Error("Unsupported JSON field");
}

export function makeLogicalBodyBinding(payload: HookPayload, eventId: unknown): LogicalBodyBinding | undefined {
  if (!isValidEventId(eventId)) return undefined;
  const { project, sessionId, hookType, cwd, timestamp, data } = payload;
  if (![project, sessionId, hookType, cwd, timestamp].every(v => typeof v === "string" && v.trim() && !v.includes("\0"))) return undefined;
  try {
    const hash = (s: string) => createHash("sha256").update(s).digest("hex");
    const key = "cap_" + hash([project, sessionId, eventId].join("\0")).slice(0, 40);
    const text = canonical({ key, eventId, project, sessionId, hookType, cwd, timestamp, data }, { count: 0 });
    if (Buffer.byteLength(text) > 512 * 1024) return undefined;
    return { version: VERSION, key, sha256: hash(VERSION + "\0" + text) };
  } catch { return undefined; }
}

export function sameLogicalBodyBinding(a: LogicalBodyBinding | undefined, b: LogicalBodyBinding | undefined): boolean {
  return !!a && !!b && a.version === VERSION && b.version === VERSION && a.key === b.key &&
    /^cap_[a-f0-9]{40}$/.test(a.key) && /^[a-f0-9]{64}$/.test(a.sha256) && a.sha256 === b.sha256;
}

export function readObservationBodyBinding(value: object): LogicalBodyBinding | undefined {
  return (value as { logicalBodyBinding?: LogicalBodyBinding }).logicalBodyBinding;
}
