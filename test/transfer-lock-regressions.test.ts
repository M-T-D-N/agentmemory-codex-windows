import { describe, expect, it, vi } from "vitest";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { changeArchiveState } from "../src/functions/archive.js";
import { registerExportImportFunction, importExportData } from "../src/functions/export-import.js";
import { graphObservationDigest } from "../src/functions/graph-observation-result.js";
import type { StateKV } from "../src/state/kv.js";
import { KV } from "../src/state/schema.js";
import type { ArchiveTarget, CompressedObservation, ExportData, GraphNode, GraphObservationResult, Memory, Session } from "../src/types.js";
import { CODEX_LIFECYCLE_EXPORT_VERSION, VERSION } from "../src/version.js";

const timestamp = "2026-09-13T00:00:00Z";
const empty: ExportData = { version: VERSION, exportedAt: timestamp, sessions: [], observations: {}, memories: [], summaries: [] };

describe("Windows lifecycle skip", () => {
  it.each(["receipt only", "receipt and existing graph row"] as const)(
    "preserves current graph completion and does not wake the graph worker (%s)", async kind => {
      const kv = mockKV() as unknown as StateKV;
      const wake = vi.fn();
      const session: Session = { id: "s", project: "p", cwd: "/p", status: "completed", startedAt: timestamp,
        observationCount: 1, semanticGraphCompletionVersion: 1, semanticGraphStatus: "complete" };
      const observation: CompressedObservation = { id: "o", sessionId: "s", timestamp, type: "decision", title: "fixture",
        narrative: "current graph source", facts: [], concepts: [], files: [], importance: 1 };
      const previousObservation = { ...observation, narrative: "older graph source" };
      const graphNode: GraphNode = { id: "n", type: "concept", name: "current node", project: "p", properties: {},
        sourceObservationIds: ["o"], sourceSessionIds: ["s"], createdAt: timestamp };
      const receipt: GraphObservationResult = { id: "o", version: 1, sessionId: "s", project: "p", graphEpoch: "",
        inputDigest: graphObservationDigest(observation), outcome: "extracted", analyzer: "fixture", completedAt: timestamp,
        importedGraphVerified: true };
      const previousReceipt = { ...receipt, inputDigest: graphObservationDigest(previousObservation), analyzer: "older fixture" };
      expect(previousReceipt.inputDigest).not.toBe(receipt.inputDigest);
      await kv.set(KV.sessions, "s", session);
      await kv.set(KV.observations("s"), "o", observation);
      await kv.set(KV.graphObservationResults("s"), "o", receipt);
      await kv.set(KV.graphNodes, "n", graphNode);

      const exportData: ExportData = { ...empty, version: CODEX_LIFECYCLE_EXPORT_VERSION, sessions: [session],
        observations: { s: [previousObservation] }, graphObservationResults: { s: [previousReceipt] },
        ...(kind === "receipt and existing graph row" ? { graphNodes: [{ ...graphNode, name: "older node" }], graphEdges: [] } : {}) };
      expect(await importExportData(kv, { strategy: "skip", exportData }, wake)).toMatchObject({ success: true });

      expect(await kv.get(KV.graphObservationResults("s"), "o")).toEqual(receipt);
      expect(await kv.get(KV.sessions, "s")).toEqual(session);
      expect(await kv.get(KV.observations("s"), "o")).toEqual(observation);
      expect(await kv.get(KV.graphNodes, "n")).toEqual(graphNode);
      expect(wake).not.toHaveBeenCalled();
    },
  );
});

describe("portable transfer lifecycle exclusion", () => {
  it.each(["export", "merge", "skip"] as const)("prevents archive apply during portable %s", async op => {
    const backing = mockKV();
    const kv = backing as unknown as StateKV;
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv, { transfer: "portable", blockReplace: false });
    const original: Memory = { id: "m", project: "p", title: "fixture", type: "fact", content: "original", sessionIds: [],
      version: 1, isLatest: true, concepts: [], files: [], createdAt: timestamp, updatedAt: timestamp, strength: 1 };
    const incoming: Memory = { ...original, id: op === "skip" ? "m-new" : "m", content: "portable import" };
    await kv.set(KV.memories, original.id, original);
    const archiveRequest = { action: "archive" as const, target: { kind: "memory", id: original.id } as ArchiveTarget, project: "p" };
    const preview = await changeArchiveState(kv, archiveRequest);

    let reached!: () => void;
    let resume!: () => void;
    const inventoryCaptured = new Promise<void>(resolve => { reached = resolve; });
    const paused = new Promise<void>(resolve => { resume = resolve; });
    const listGroups = backing.listGroups;
    vi.spyOn(backing, "listGroups").mockImplementationOnce(async () => {
      const groups = await listGroups();
      reached();
      await paused;
      return groups;
    });

    // Select the guard's immediate-refusal branch so the fixture needs no clock sleeps.
    vi.stubEnv("AGENTMEMORY_FORCE_PROXY", "false");
    const transfer = op === "export" ? sdk.trigger("mem::export", { collections: ["memories"] })
      : sdk.trigger("mem::import", { strategy: op, exportData: { ...empty, memories: [incoming] } });
    try {
      await Promise.race([inventoryCaptured, transfer.then(() => { throw Error("Transfer did not reach inventory read"); })]);
      await expect(changeArchiveState(kv, { ...archiveRequest, dryRun: false, expectedDigest: preview.expectedDigest,
        expectedRevision: preview.expectedRevision, reason: "fixture" })).rejects.toThrow(/recovery made no changes/i);
      expect(await kv.list(KV.archiveStates)).toEqual([]);
      expect(await kv.get(KV.memories, original.id)).toEqual(original);
    } finally {
      resume();
      await transfer.catch(() => {});
      vi.unstubAllEnvs();
    }

    if (op === "export") {
      expect(await transfer).toMatchObject({ memories: [original] });
    } else {
      expect(await transfer).toMatchObject({ success: true, memories: 1 });
      expect(await kv.get(KV.memories, incoming.id)).toMatchObject({ content: incoming.content });
    }
    const current = await changeArchiveState(kv, archiveRequest);
    expect(await changeArchiveState(kv, { ...archiveRequest, dryRun: false, expectedDigest: current.expectedDigest,
      expectedRevision: current.expectedRevision, reason: "fixture" })).toMatchObject({ success: true, changed: 1 });
    expect(await sdk.trigger("mem::export", { collections: ["memories"] })).toMatchObject({ success: false,
      code: "LEGACY_NATIVE_SESSION_HOLD" });
  });
});
