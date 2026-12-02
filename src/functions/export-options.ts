import type { ExportData } from "../types.js";
import { SAFE_PAYLOAD_BYTES, payloadByteLength } from "../state/frame-guard.js";

export interface ExportOptions {
  maxSessions?: number;
  offset?: number;
  collectionLimit?: number;
  collectionOffset?: number;
  collections?: string | string[];
}

const supportedCollections = new Set([
  "sessions", "memories", "summaries", "graphNodes", "graphEdges", "semanticMemories", "proceduralMemories",
  "actions", "actionEdges", "sentinels", "sketches", "crystals", "facets", "lessons", "insights", "routines",
  "signals", "checkpoints", "accessLogs",
]);

export function parseExportOptions(input: unknown, transport: "query" | "json"): ExportOptions | { error: string; success: false } {
  if (input === undefined) return {};
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { success: false, error: "export options must be an object" };
  }
  const args = input as Record<string, unknown>;
  const options: ExportOptions = {};
  for (const key of ["maxSessions", "offset", "collectionLimit", "collectionOffset"] as const) {
    const raw = args[key];
    if (raw === undefined) continue;
    const value = transport === "query" && typeof raw === "string" && raw.trim() ? Number(raw) : raw;
    const minimum = key === "maxSessions" || key === "collectionLimit" ? 1 : 0;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
      return { success: false, error: key + (minimum ? " must be a positive safe integer" : " must be a non-negative safe integer") };
    }
    options[key] = value;
  }
  if (args.collections !== undefined) {
    if (typeof args.collections === "string") options.collections = args.collections;
    else if (transport === "json" && Array.isArray(args.collections) && args.collections.every(name => typeof name === "string")) {
      options.collections = args.collections;
    } else return { success: false, error: "Invalid export collection selection" };
    const names = (typeof options.collections === "string" ? options.collections.split(",") : options.collections).map(name => name.trim());
    if (names.some(name => name !== "" && !supportedCollections.has(name))) return { success: false, error: "Unknown export collection selection" };
    if (Array.isArray(options.collections)) options.collections = names;
  }
  return options;
}

export class ExportBudget {
  bytes = 0;

  constructor(private readonly limit = SAFE_PAYLOAD_BYTES) {}

  fits(items: readonly unknown[], key = ""): boolean {
    this.bytes += key.length + 6;
    for (const item of items) {
      this.bytes += payloadByteLength(item) + 1;
      if (this.bytes > this.limit) return false;
    }
    return this.bytes <= this.limit;
  }
}

export function importRefusal(strategy: unknown, data: ExportData, blockReplace: boolean) {
  if (strategy !== undefined && strategy !== "merge" && strategy !== "skip" && strategy !== "replace") {
    return { success: false as const, code: "IMPORT_STRATEGY_INVALID", error: "Use merge, replace, or skip." };
  }
  if (strategy !== "replace") return;
  if (blockReplace) return { success: false as const, code: "IMPORT_REPLACE_INVENTORY_UNVERIFIED",
    error: "Replace import is disabled until the Windows store inventory can be verified." };
  const page = data.pagination;
  if (data.collectionPagination !== undefined || (page !== undefined && (
    !page || page.offset !== 0 || page.hasMore !== false || !Number.isSafeInteger(page.limit) || page.limit <= 0 ||
    !Array.isArray(data.sessions) || page.total !== data.sessions.length || page.total > page.limit
  ))) return { success: false as const, error: "replace needs a complete export; this one is a page or a selection of collections" };
}
