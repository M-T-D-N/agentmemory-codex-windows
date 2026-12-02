import { createHash } from "node:crypto";
import { stableStringify } from "../capture/event-id.js";

export const METADATA_DIGEST_VERSION = "canonical-json-v1" as const;
const MAX_DEPTH = 64;
const MAX_NODES = 200_000;
const unsupported = (): never => { throw new Error("Unsupported metadata audit JSON value"); };

export function canonicalMetadataJson(value: unknown): string {
  const active = new Set<object>();
  let nodes = 0;
  const normalize = (item: unknown, depth: number): unknown => {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) return unsupported();
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "number") return Number.isFinite(item) ? item : unsupported();
    if (typeof item !== "object" || item === null) return unsupported();
    const prototype = Object.getPrototypeOf(item);
    if ((!Array.isArray(item) && prototype !== Object.prototype && prototype !== null) ||
        (Array.isArray(item) && prototype !== Array.prototype) ||
        Object.getOwnPropertySymbols(item).length || "toJSON" in item || active.has(item)) return unsupported();
    const descriptors = Object.getOwnPropertyDescriptors(item);
    if (Object.values(descriptors).some(property => property.get || property.set)) return unsupported();
    active.add(item);
    try {
      if (Array.isArray(item)) {
        if (item.length > MAX_NODES || Object.getOwnPropertyNames(item).some(key => key !== "length" &&
          (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= item.length || String(Number(key)) !== key))) return unsupported();
        const array: unknown[] = [];
        for (let i = 0; i < item.length; i++) {
          const element: unknown = descriptors[String(i)]?.value;
          array.push(normalize(element === undefined ? null : element, depth + 1));
        }
        return array;
      }
      const object = Object.create(null) as Record<string, unknown>;
      for (const key of Object.keys(item)) {
        const property: unknown = descriptors[key].value;
        if (property !== undefined) object[key] = normalize(property, depth + 1);
      }
      return object;
    } finally { active.delete(item); }
  };
  try { return stableStringify(normalize(value, 0)); } catch { return unsupported(); }
}

export const metadataAuditDigest = (value: unknown) =>
  createHash("sha256").update(canonicalMetadataJson(value)).digest("hex");
