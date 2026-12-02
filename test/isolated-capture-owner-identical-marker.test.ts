import { test, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { DedupMap } from "../src/functions/dedup.js";
import { physicalSpoolKey, SPOOL_STORE_BINDING_SCOPE, SPOOL_STORE_BINDING_KEY } from "../src/functions/capture.js";
import { retainSent } from "../src/capture/spool.js";
import { startIsolatedCapture } from "./isolated-capture-owner-prototype-helper.js";

test.each([false, true])("same marker with owner replacement=%s", async swap => {
  const root = mkdtempSync(join(tmpdir(), "am-synthetic-two-stores-"));
  const dir = join(root, "queue");
  mkdirSync(dir);
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR", dir);
  vi.stubEnv("APPDATA", join(root, "roaming"));
  try {
    const url = "http://localhost:4813", storeId = "a".repeat(64);
    const a = mockKV(), b = mockKV(), facade = mockKV();
    const marker = { schema: 1, storeId };
    await a.set(SPOOL_STORE_BINDING_SCOPE, SPOOL_STORE_BINDING_KEY, marker);
    await b.set(SPOOL_STORE_BINDING_SCOPE, SPOOL_STORE_BINDING_KEY, marker);
    expect(await a.get(SPOOL_STORE_BINDING_SCOPE, SPOOL_STORE_BINDING_KEY))
      .toEqual(await b.get(SPOOL_STORE_BINDING_SCOPE, SPOOL_STORE_BINDING_KEY));
    const payload = { hookType: "post_tool_use", sessionId: "synthetic-two-stores", project: "synthetic", cwd: "/synthetic", timestamp: "2026-11-29T09:30:00Z", data: { tool_name: "Bash", tool_output: "synthetic" } };
    let current = a;
    const aw = vi.spyOn(a, "set"), bw = vi.spyOn(b, "set");
    facade.get = async (scope, key) => {
      const row = await current.get(scope, key);
      if (swap && key === payload.sessionId) current = b;
      return row;
    };
    facade.set = (scope, key, row) => current.set(scope, key, row);
    const boot = await startIsolatedCapture(mockSdk({ looseTrigger: true }) as never, facade as never, new DedupMap(), {
      restPort: 4813, qualificationTarget: { storeId, spoolDirectory: dir, physicalQueueKey: physicalSpoolKey({ url, dir })! },
    }, { currentGeneration: () => current });
    expect(retainSent(url, "evc_synthetic_two_stores", payload, { bootId: "c".repeat(24), durableAfterMs: 3500 }, { dir })).toBe(true);
    const original = readFileSync(join(dir, readdirSync(dir).find(name => name.endsWith(".jsonl"))!));
    const first = await boot.drainLocalSpool();
    expect(bw).not.toHaveBeenCalled();
    if (swap) {
      expect(current).toBe(b);
      expect(aw).not.toHaveBeenCalled();
      expect(first[0]).toMatchObject({ claimed: 1, held: "state-binding-changed", delivered: 0 });
      expect(await boot.drainLocalSpool()).toEqual([]);
      const retained = readdirSync(dir).filter(name => name.endsWith(".jsonl"));
      expect(retained).toHaveLength(1);
      expect(retained[0]).not.toContain(".sent-");
      expect(readFileSync(join(dir, retained[0]!))).toEqual(original);
      expect(bw).not.toHaveBeenCalled();
    } else {
      expect(first[0]).toMatchObject({ claimed: 1, delivered: 1 });
      expect(aw.mock.calls.some(([scope]) => scope === "mem:capture:inbox")).toBe(true);
    }
  } finally {
    vi.unstubAllEnvs();
  }
});
