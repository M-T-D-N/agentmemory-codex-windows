import { test, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { DedupMap } from "../src/functions/dedup.js";
import { physicalSpoolKey, SPOOL_STORE_BINDING_SCOPE, SPOOL_STORE_BINDING_KEY } from "../src/functions/capture.js";
import { retainSent } from "../src/capture/spool.js";
import { startIsolatedCapture } from "./isolated-capture-owner-prototype-helper.js";

test.each(["unchanged", "lost-before-drain", "lost-during-marker-check"])("checks the original owner at drain: %s", async mode => {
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
    const snapshot = () => Object.fromEntries(readdirSync(dir).map(name => [name, readFileSync(join(dir, name)).toString("base64")]));
    const before = snapshot();
    if (mode === "lost-before-drain") generation = null;
    if (mode === "lost-during-marker-check") {
      const get = kv.get.bind(kv);
      kv.get = async (scope, key) => {
        const row = await get(scope, key);
        if (scope === SPOOL_STORE_BINDING_SCOPE && key === SPOOL_STORE_BINDING_KEY) generation = null;
        return row;
      };
    }
    const writes = vi.spyOn(kv, "set");
    const result = await boot.drainLocalSpool();
    if (mode === "unchanged") expect(result[0]).toMatchObject({ claimed: 1, delivered: 1 });
    else {
      expect(result).toEqual([]);
      expect(snapshot()).toEqual(before);
      expect(writes).not.toHaveBeenCalled();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});