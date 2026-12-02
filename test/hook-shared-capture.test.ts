import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const scriptsDir = process.env.AGENTMEMORY_HOOK_TEST_DIR ?? join(__dirname, "..", "plugin", "scripts");
const captureHooks = [
  "notification",
  "post-tool-failure",
  "post-tool-use",
  "prompt-submit",
  "session-end",
  "stop",
  "subagent-start",
  "subagent-stop",
  "task-completed",
];

describe("shared capture module in plugin/scripts", () => {
  it("ships the shared capture and replay functions under a stable name", async () => {
    const url = pathToFileURL(join(scriptsDir, "_capture.mjs")).href;
    const shared = await import(/* @vite-ignore */ url);
    expect(shared.captureObservation).toBeTypeOf("function");
    expect(shared.runDrainChild).toBeTypeOf("function");
  });

  it.each(captureHooks)("%s imports the shared module instead of inlining it", (hook) => {
    const source = readFileSync(join(scriptsDir, `${hook}.mjs`), "utf-8");
    expect(source).toMatch(/from "\.\/_capture\.mjs";/);
    expect(source).not.toContain("//#region src/capture/spool.ts");
    expect(source).not.toContain("//#region src/hooks/_capture.ts");
  });

  it("leaves hooks that do not capture self-contained", () => {
    for (const hook of ["session-start", "pre-tool-use", "pre-compact"]) {
      expect(existsSync(join(scriptsDir, `${hook}.mjs`))).toBe(true);
      expect(readFileSync(join(scriptsDir, `${hook}.mjs`), "utf-8")).not.toContain("_capture.mjs");
    }
  });

  it("ships only hook scripts that the plugin registers", () => {
    const registered = readFileSync(join(scriptsDir, "..", "hooks", "hooks.json"), "utf-8");
    expect(existsSync(join(scriptsDir, "post-commit.mjs"))).toBe(false);
    expect(registered).not.toContain("post-commit");
  });
});
