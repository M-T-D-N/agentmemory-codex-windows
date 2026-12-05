import { getGraphGeneration } from "../state/graph-generation.js";
import { createHash } from "node:crypto";
import type { CompressedObservation, GraphObservationResult, Session } from "../types.js";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import { toGraphExtractionObservation } from "../prompts/graph-extraction.js";

export interface GraphCompletionContext {
  epoch: string;
  results: Map<string, GraphObservationResult>;
}
export function graphObservationDigest(observation: CompressedObservation): string {
  return createHash("sha256").update(JSON.stringify({ version: 1, sessionId: observation.sessionId,
    ...toGraphExtractionObservation(observation) })).digest("hex");
}
export function graphSourceKeyDigest(observation: CompressedObservation): string | undefined {
  const key = observation.codexSource?.key;
  return typeof key === "string" && key.length > 0 ? createHash("sha256").update(key, "utf8").digest("hex") : undefined;
}
export function graphObservationComplete(session: Session, observation: CompressedObservation, context?: GraphCompletionContext): boolean {
  const row = context?.results.get(observation.id);
  return Boolean(row && row.version === 1 && row.importedGraphVerified !== false && row.sessionId === session.id && row.project === session.project && row.graphEpoch === context!.epoch &&
    // Existing complete rows remain valid for backlog deduplication. They cannot attest to a fresh Codex source key.
    (row.sourceKeyDigest === undefined || row.sourceKeyDigest === graphSourceKeyDigest(observation)) &&
    row.inputDigest === graphObservationDigest(observation) && (!row.coverage || row.coverage.nextOffset === row.coverage.totalLength && row.coverage.totalLength === JSON.stringify(toGraphExtractionObservation(observation)).length));
}
function validGraphEpoch(value: unknown): value is string {
  return typeof value === "string" && (value === "" || Number.isFinite(Date.parse(value)) ||
    /^generation:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value));
}
export function validateGraphObservationResult(row: GraphObservationResult, session: Session): GraphObservationResult {
  if (!row || row.version !== 1 || row.sessionId !== session.id || row.project !== session.project ||
      typeof row.id !== "string" || !row.id || row.id === "*" || row.id.includes("\0") || row.id.trim() !== row.id || row.id.length > 512 ||
      typeof row.inputDigest !== "string" || !/^[a-f0-9]{64}$/.test(row.inputDigest) ||
      (row.extractionRunId !== undefined && (typeof row.extractionRunId !== "string" ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(row.extractionRunId))) ||
      (row.sourceKeyDigest !== undefined && (typeof row.sourceKeyDigest !== "string" || !/^[a-f0-9]{64}$/.test(row.sourceKeyDigest))) ||
      !validGraphEpoch(row.graphEpoch) ||
      typeof row.completedAt !== "string" || !Number.isFinite(Date.parse(row.completedAt)) ||
      typeof row.analyzer !== "string" || !row.analyzer || !["extracted", "excluded"].includes(row.outcome) ||
      row.importedGraphVerified !== undefined && typeof row.importedGraphVerified !== "boolean" ||
      row.coverage !== undefined && (!row.coverage || row.coverage.version !== 1 ||
        !Number.isSafeInteger(row.coverage.nextOffset) || !Number.isSafeInteger(row.coverage.totalLength) ||
        row.coverage.nextOffset <= 0 || row.coverage.totalLength <= 0 || row.coverage.nextOffset > row.coverage.totalLength)) throw Error("Invalid graph observation completion record");
  return row;
}
export async function readGraphCompletionEpoch(kv: StateKV): Promise<string> {
  const generation = await getGraphGeneration(kv);
  if (generation !== null) return "generation:" + generation;
  const snapshot = await kv.get<{ resetAt?: string }>(KV.graphSnapshot, "current");
  const epoch = snapshot?.resetAt ?? "";
  if (!validGraphEpoch(epoch)) throw Error("Invalid graph completion epoch");
  return epoch;
}
export async function readGraphCompletionContext(kv: StateKV, session: Session, graphEpoch?: string): Promise<GraphCompletionContext | undefined> {
  if (session.semanticGraphCompletionVersion === undefined) return undefined;
  if (session.semanticGraphCompletionVersion !== 1) throw Error("Unsupported graph observation completion version");
  const epoch = graphEpoch ?? await readGraphCompletionEpoch(kv);
  if (!validGraphEpoch(epoch)) throw Error("Invalid graph completion epoch");
  const results = new Map<string, GraphObservationResult>();
  for (const row of await kv.list<GraphObservationResult>(KV.graphObservationResults(session.id))) {
    validateGraphObservationResult(row, session);
    if (results.has(row.id)) throw Error("Duplicate graph observation completion record");
    results.set(row.id, row);
  }
  return { epoch, results };
}
