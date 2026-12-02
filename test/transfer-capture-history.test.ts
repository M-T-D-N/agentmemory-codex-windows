import { describe, expect, it } from "vitest";
import { makeLogicalBodyBinding } from "../src/capture/body-binding.js";
import { captureEventScope, type CompletedEvent } from "../src/capture/event-record.js";
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { StateKV } from "../src/state/kv.js";
import { KV } from "../src/state/schema.js";
import type { CompressedObservation, ExportData, Session } from "../src/types.js";
import { VERSION } from "../src/version.js";
import { memoryEngine } from "./helpers/memory-engine.js";

const timestamp = "2026-12-01T12:00:00.000Z";
const durability = { requireDurability: true };
const session: Session = {
  id: "synthetic-session",
  project: "synthetic-project",
  cwd: "D:/synthetic",
  status: "completed",
  startedAt: timestamp,
  observationCount: 1,
};

type Transfer = "portable" | "windows-lifecycle";
type Call = Parameters<ReturnType<typeof memoryEngine>["trigger"]>[0];

function fixture(transfer: Transfer, managed = false) {
  const writes: Array<{ id: string; scope: string; key: string }> = [];
  const reads: Array<{ id: string; scope: string; offset?: number }> = [];
  const engine = memoryEngine(async (id, payload) => {
    if (id === "state::set" || id === "state::update" || id === "state::delete") {
      writes.push({ id, scope: payload.scope, key: payload.key });
    } else {
      reads.push({ id, scope: payload?.scope, offset: payload?.offset });
    }
  });
  const address = (scope: string, key: string) => JSON.stringify([scope, key]);
  const trigger = engine.trigger.bind(engine);
  engine.trigger = async (call: Call) => {
    if (call.function_id === "state::list_keys") {
      const keys = Array.from(engine.rows.keys(), key => JSON.parse(key) as [string, string])
        .filter(([scope]) => scope === call.payload.scope)
        .map(([, key]) => key);
      return { keys };
    }
    return trigger(call);
  };
  const state = new StateKV(engine as never, managed ? durability : {});
  registerExportImportFunction(engine as never, state, { transfer, blockReplace: false });
  return {
    writes,
    reads,
    snapshot: () => structuredClone(engine.rows),
    seed: (scope: string, key: string, value: unknown) =>
      engine.rows.set(address(scope, key), structuredClone(value)),
    row: (scope: string, key: string) => engine.rows.get(address(scope, key)),
    export: (payload: { maxSessions?: number; collections?: string[] } = {}) =>
      engine.trigger({ function_id: "mem::export", payload }),
    replace: (exportData: ExportData) =>
      engine.trigger({ function_id: "mem::import", payload: { exportData, strategy: "replace" } }),
  };
}

function observation(id: string, owner = session): CompressedObservation {
  return {
    id,
    sessionId: owner.id,
    project: owner.project,
    timestamp,
    type: "other",
    title: "Synthetic retained observation",
    narrative: "Synthetic retained body.",
    facts: [],
    concepts: [],
    files: [],
    importance: 5,
  };
}

function captured(f: ReturnType<typeof fixture>, bound: boolean) {
  const observationId = "obs_synthetic_capture";
  const eventId = "evc_000000000031";
  const binding = makeLogicalBodyBinding({
    hookType: "prompt_submit",
    sessionId: session.id,
    project: session.project,
    cwd: session.cwd,
    timestamp,
    data: { prompt: "Synthetic retained body." },
  }, eventId);
  if (!binding) throw Error("Invalid synthetic body binding");
  const { key } = binding;
  const scope = captureEventScope(key);
  const value = {
    ...observation(observationId),
    captureKey: key,
    ...(bound ? { logicalBodyBinding: binding } : {}),
  };
  const receipt: CompletedEvent = {
    key,
    eventId,
    sessionId: session.id,
    project: session.project,
    observationId,
    acceptedAt: timestamp,
    completedAt: timestamp,
    attempts: 1,
    ...(bound ? { logicalBodyBinding: binding } : {}),
  };
  f.seed(KV.sessions, session.id, session);
  f.seed(KV.observations(session.id), observationId, value);
  f.seed(scope, key, receipt);
  return { observationId, key, scope, value, receipt };
}

function isExport(value: unknown): value is ExportData {
  return !!value && typeof value === "object" && "exportedAt" in value &&
    "version" in value && "observations" in value;
}

function expectRefusal(result: PromiseSettledResult<unknown>, pattern: RegExp) {
  if (result.status === "rejected") {
    expect(String(result.reason)).toMatch(pattern);
  } else {
    expect(result.value).toMatchObject({ success: false, error: expect.stringMatching(pattern) });
  }
}

describe.each(["windows-lifecycle", "portable"] as const)("%s replace capture receipts", transfer => {
  it.each([false, true])("preserves the capture on a round trip or refuses replacement of a locally bound original (bound=%s)", async bound => {
    const f = fixture(transfer, true);
    const capture = captured(f, bound);
    const first = await f.export();
    expect(isExport(first)).toBe(true);
    expect(first.observations[session.id][0]).toMatchObject({ id: capture.observationId, captureKey: capture.key });
    expect(first.observations[session.id][0]).not.toHaveProperty("logicalBodyBinding");

    if (bound) {
      const before = f.snapshot();
      const [result] = await Promise.allSettled([f.replace(first)]);
      expectRefusal(result, /locally bound|protected capture/i);
      expect(f.snapshot()).toEqual(before);
      expect(f.writes).toEqual([]);
    } else {
      expect(await f.replace(first)).toMatchObject({ success: true });
    }
    const local = f.row(KV.observations(session.id), capture.observationId);
    expect(local).toMatchObject({ id: capture.observationId, captureKey: capture.key });
    expect(local.logicalBodyBinding).toEqual(capture.value.logicalBodyBinding);
    expect(f.row(capture.scope, capture.key)).toEqual(capture.receipt);
    expect(f.writes.filter(write => write.scope === capture.scope)).toEqual([]);

    const again = await f.export();
    expect(isExport(again)).toBe(true);
    expect(again.observations[session.id][0]).toMatchObject({ id: capture.observationId, captureKey: capture.key });
    expect(again.observations[session.id][0]).not.toHaveProperty("logicalBodyBinding");
    expect(f.row(capture.scope, capture.key)).toEqual(capture.receipt);
  });

  it.each(["changed project", "changed key", "changed observation ID"])(
    "rejects an ambiguous replacement before mutation (%s)", async change => {
      const f = fixture(transfer, true);
      const capture = captured(f, false);
      const first = await f.export();
      expect(isExport(first)).toBe(true);
      const owner = change === "changed project" ? { ...session, project: "other-project" } : session;
      const incoming = {
        ...first.observations[session.id][0],
        project: owner.project,
        id: change === "changed observation ID" ? "obs_other" : capture.observationId,
        captureKey: change === "changed key" ? "cap_" + "b".repeat(40) : capture.key,
      };
      const before = f.snapshot();
      const [result] = await Promise.allSettled([f.replace({
        ...first,
        sessions: [owner],
        observations: { [session.id]: [incoming] },
      })]);
      expectRefusal(result, /capture|receipt|identity|owner|collision/i);
      expect(f.writes).toEqual([]);
      expect(f.snapshot()).toEqual(before);
    },
  );

  it("tombstones a genuinely removed capture and keeps the unrelated replacement", async () => {
    const f = fixture(transfer, true);
    const capture = captured(f, false);
    const other: Session = { ...session, id: "other-session", project: "other-project" };
    const replacement = observation("obs_unrelated", other);
    expect(await f.replace({
      version: VERSION,
      exportedAt: timestamp,
      sessions: [other],
      observations: { [other.id]: [replacement] },
      summaries: [],
      memories: [],
    })).toMatchObject({ success: true });
    expect(f.row(KV.observations(session.id), capture.observationId)).toBeUndefined();
    expect(f.row(capture.scope, capture.key)).toMatchObject({
      key: capture.key, observationId: capture.observationId, state: "deleted",
    });
    expect(f.row(KV.observations(other.id), replacement.id)).toMatchObject({ id: replacement.id });
  });
});

function seedHistory(f: ReturnType<typeof fixture>, state: "deleted" | "restored") {
  const count = 128;
  f.seed(KV.sessions, session.id, { ...session, observationCount: count + Number(state === "restored") });
  for (let i = 0; i < count; i++) {
    const row = observation("obs_filler_" + String(i).padStart(3, "0"));
    f.seed(KV.observations(session.id), row.id, row);
  }
  const row = observation("obs_recovery_history");
  f.seed(KV.observations(session.id), row.id, {
    ...row,
    narrative: "",
    emptyDeletion: {
      state,
      version: state === "deleted" ? 1 : 2,
      changedAt: timestamp,
      reason: "Synthetic empty observation fixture",
      auditId: "audit_synthetic_recovery",
    },
  } satisfies CompressedObservation);
}

describe("Windows lifecycle paged observation history", () => {
  it("cannot use an otherwise complete session page to replace a fresh store when history is omitted", async () => {
    const source = fixture("windows-lifecycle", true);
    seedHistory(source, "deleted");
    const destination = fixture("windows-lifecycle", true);
    const other: Session = { ...session, id: "destination-sentinel", observationCount: 0 };
    destination.seed(KV.sessions, other.id, other);
    const before = destination.snapshot();

    const [exported] = await Promise.allSettled([source.export({ maxSessions: 10 })]);
    if (exported.status === "fulfilled" && isExport(exported.value)) {
      const [replaced] = await Promise.allSettled([destination.replace(exported.value)]);
      expectRefusal(replaced, /replace|history|page|recovery/i);
    } else {
      expectRefusal(exported, /history|recovery|lifecycle/i);
    }
    expect(destination.writes).toEqual([]);
    expect(destination.snapshot()).toEqual(before);
    expect(source.writes).toEqual([]);
  });

  it("refuses a selected restored row on the second State page before later collections", async () => {
    const source = fixture("windows-lifecycle", true);
    seedHistory(source, "restored");
    const [exported] = await Promise.allSettled([source.export({
      maxSessions: 1,
      collections: ["sessions", "graphNodes"],
    })]);
    expectRefusal(exported, /history|restor|recovery|lifecycle/i);
    expect(source.reads).toContainEqual({ id: "state::list_page", scope: KV.observations(session.id), offset: 128 });
    expect(source.reads).not.toContainEqual({ id: "state::list_page", scope: KV.graphNodes, offset: 0 });
    expect(source.writes).toEqual([]);
  });
});
