import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import {
  getAllTools,
  getVisibleTools,
} from "../src/mcp/tools-registry.js";

// The default must expose every registered tool. Do not couple this check to
// a fixed count: upstream additions and the downstream provenance tool are
// independently useful capabilities, not slots in a numerical contract.
describe("MCP tool surface default (#553)", () => {
  const ORIG = process.env["AGENTMEMORY_TOOLS"];
  beforeEach(() => {
    delete process.env["AGENTMEMORY_TOOLS"];
  });
  afterEach(() => {
    if (ORIG === undefined) delete process.env["AGENTMEMORY_TOOLS"];
    else process.env["AGENTMEMORY_TOOLS"] = ORIG;
  });

  it("default returns the complete registered surface", () => {
    const visible = getVisibleTools();
    const all = getAllTools();
    expect(visible.length).toBe(all.length);
    expect(visible.map((tool) => tool.name)).toContain("memory_lesson_delete");
    expect(visible.map((tool) => tool.name)).toContain("memory_graph_upsert");
    expect(visible.map((tool) => tool.name)).toContain(
      "memory_graph_provenance_reconcile",
    );
    expect(visible.map((tool) => tool.name)).toContain("memory_graph_purge");
    expect(new Set(visible.map((tool) => tool.name)).size).toBe(visible.length);
  });

  it("AGENTMEMORY_TOOLS=all returns the same full set", () => {
    process.env["AGENTMEMORY_TOOLS"] = "all";
    expect(getVisibleTools().length).toBe(getAllTools().length);
  });

  it("AGENTMEMORY_TOOLS=core returns the 9 essential tools", () => {
    process.env["AGENTMEMORY_TOOLS"] = "core";
    const names = new Set(getVisibleTools().map((t) => t.name));
    expect(names.size).toBe(9);
    for (const t of [
      "memory_save",
      "memory_recall",
      "memory_consolidate",
      "memory_smart_search",
      "memory_sessions",
      "memory_diagnose",
      "memory_lesson_save",
      "memory_lesson_recall",
      "memory_reflect",
    ]) {
      expect(names.has(t)).toBe(true);
    }
  });

  it("plugin MCP uses its bundled bridge and the user's plugin options", () => {
    const cfg = JSON.parse(readFileSync("plugin/.mcp.json", "utf-8"));
    expect(cfg.mcpServers.agentmemory).toEqual({
      command: "node",
      args: ["${CLAUDE_PLUGIN_ROOT}/scripts/plugin-bridge.mjs"],
      env: {
        CLAUDE_PLUGIN_OPTION_AGENTMEMORY_URL: "${user_config.agentmemory_url}",
        CLAUDE_PLUGIN_OPTION_AGENTMEMORY_SECRET: "${user_config.agentmemory_secret}",
      },
    });
    const manifest = JSON.parse(readFileSync("plugin/.claude-plugin/plugin.json", "utf-8"));
    expect(manifest.userConfig.agentmemory_secret).toMatchObject({ type: "string", sensitive: true });
    expect(manifest.userConfig.agentmemory_url).toMatchObject({ type: "string" });
    expect(manifest.userConfig.agentmemory_url).not.toHaveProperty("default");
  });
});
