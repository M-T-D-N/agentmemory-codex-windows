import { test, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { DedupMap } from "../src/functions/dedup.js";
import { physicalSpoolKey } from "../src/functions/capture.js";
import { startIsolatedCapture } from "./isolated-capture-admission-helper.js";

test.each(["valid","wrong-store","no-store","lost-controller","changed-controller","no-controller","read-error","wrong-queue"])("isolated pre-registration admission: %s", async kind => {
  const home = mkdtempSync(join(tmpdir(),"capture-bind-unit-"));
  const dir=join(home,"queues"), other=join(home,"elsewhere");
  mkdirSync(dir); mkdirSync(other);
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR",dir);
  vi.stubEnv("APPDATA",join(home,"roaming"));
  try {
    const path=kind==="wrong-queue"?other:dir;
    const storeId="a".repeat(64);
    const sdk=mockSdk();
    const kv=mockKV();
    let generation: object|null = kind==="no-controller"?null:{};
    const read=vi.spyOn(kv,"get").mockImplementation(async () => {
      if (kind==="read-error") throw new Error("READ_FAILED");
      if (kind==="lost-controller") generation=null;
      if (kind==="changed-controller") generation={};
      return kind==="no-store"?null:({ schema:1, storeId:kind==="wrong-store"?"b".repeat(64):storeId } as never);
    });
    const started=startIsolatedCapture(sdk as never,kv as never,new DedupMap(),
      {restPort:4813,qualificationTarget:{storeId,spoolDirectory:path,physicalQueueKey:physicalSpoolKey({url:"http://localhost:4813",dir:path})!}},
      {currentGeneration:()=>generation});
    if (kind==="valid") {
      await started;
      expect(sdk.fns.size).toBeGreaterThan(0);
    } else {
      await expect(started).rejects.toThrow({
       "wrong-store":"ISOLATED_STORE_MISMATCH","no-store":"ISOLATED_STORE_MISMATCH","lost-controller":"ISOLATED_CONTROLLER_CHANGED",
       "changed-controller":"ISOLATED_CONTROLLER_CHANGED","no-controller":"ISOLATED_CONTROLLER_NOT_READY",
       "read-error":"READ_FAILED","wrong-queue":"CAPTURE_QUALIFICATION_TARGET_CHANGED"
      }[kind]);
      expect(sdk.fns.size).toBe(0);
      if(kind==="no-controller")expect(read).not.toHaveBeenCalled();
    }
  } finally {vi.unstubAllEnvs();}
});
