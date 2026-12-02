import { test, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { KV } from "../src/state/schema.js";
import { DedupMap } from "../src/functions/dedup.js";
import { physicalSpoolKey, SPOOL_STORE_BINDING_SCOPE, SPOOL_STORE_BINDING_KEY } from "../src/functions/capture.js";
import { retainSent } from "../src/capture/spool.js";
import { startIsolatedCapture } from "./isolated-capture-owner-prototype-helper.js";

test.each(["session-read", "inbox-write"] as const)("holds further effects when the owner expires during %s", async (phase) => {
  const root = mkdtempSync(join(tmpdir(), "am-owner-disconnect-witness-"));
  const dir = join(root, "queue");
  mkdirSync(dir);
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR", dir);
  vi.stubEnv("APPDATA", join(root, "roaming"));
  try {
    const url = "http://localhost:4813", storeId = "a".repeat(64);
    const kv = mockKV();
    const sdk = mockSdk({ looseTrigger: true });
    let generation: object | null = {};
    await kv.set(SPOOL_STORE_BINDING_SCOPE, SPOOL_STORE_BINDING_KEY, { schema: 1, storeId });
    const boot = await startIsolatedCapture(sdk as never, kv as never, new DedupMap(), {
      restPort: 4813, qualificationTarget: { storeId, spoolDirectory: dir, physicalQueueKey: physicalSpoolKey({ url, dir })! },
    }, { currentGeneration: () => generation });
    const payload = { hookType: "post_tool_use", sessionId: "synthetic-session", project: "synthetic-project", cwd: "/synthetic", timestamp: "2026-11-29T06:50:00Z", data: { tool_name: "Bash", tool_output: "synthetic" } };
    expect(retainSent(url, "evc_synthetic_disconnect", payload, { bootId: "c".repeat(24), durableAfterMs: 3500 }, { dir })).toBe(true);
    const get = kv.get.bind(kv);
    let expiredAtSessionRead = false;
    kv.get = async (scope, key) => {
      const row = await get(scope, key);
      if (phase === "session-read" && key === payload.sessionId && !expiredAtSessionRead) {
        expiredAtSessionRead = true;
        generation = null;
      }
      return row;
    };
    const set = kv.set.bind(kv);
    const writesAfterOwnerLoss: string[] = [];
    const inbox: string[] = [];
    kv.set = async (scope, key, row) => {
      if (generation === null) writesAfterOwnerLoss.push(scope);
      const result = await set(scope, key, row);
      if (scope === "mem:capture:inbox") {
        inbox.push(key);
        if (phase === "inbox-write") generation = null;
      }
      return result;
    };
    const result = await boot.drainLocalSpool();
    expect(expiredAtSessionRead).toBe(phase === "session-read");
    expect(inbox).toHaveLength(phase === "session-read" ? 0 : 1);
    expect(await kv.list(KV.observations(payload.sessionId))).toEqual([]);
    expect(writesAfterOwnerLoss).toEqual([]);
    expect(result[0]?.delivered).toBe(0);
    expect(result[0]).toMatchObject({ claimed: 1, held: "state-binding-changed", delivered: 0 });
  } finally {
    vi.unstubAllEnvs();
  }
});