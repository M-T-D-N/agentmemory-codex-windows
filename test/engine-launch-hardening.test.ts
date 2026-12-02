import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { engineFlushWaitMs, engineSaveIntervalMs, engineStateConfigPaths } from "../src/cli/engine-config.js";
import { parse } from "yaml";
import { composeEnvironment } from "../src/cli/compose-control.js";
import { renderWorkerCompose } from "../src/cli/compose-project.js";

const read = (path: string) => readFileSync(join(import.meta.dirname, "..", path), "utf-8");

describe("engine state flush timing", () => {
  it("derives the interval from the Compose state config before the runtime file", () => {
    const paths = engineStateConfigPaths("/home/u/.agentmemory", "/data/iii-config.runtime.yaml");
    expect(paths[0]).toBe(join("/home/u/.agentmemory", "compose", "worker-compose.yaml"));
    expect(paths).toContain(join("/home/u/.agentmemory", "compose", "config", "state.yaml"));
    expect(paths.some((path) => path.includes("iii-state.yaml"))).toBe(false);
    expect(paths.at(-1)).toBe("/data/iii-config.runtime.yaml");
    const persisted = "id: iii-state\\nvalue:\\n  adapter:\\n    config:\\n      save_interval_ms: 2000\\n      store_method: file_based\\n";
    expect(engineSaveIntervalMs([persisted])).toBe(2000);
    expect(engineFlushWaitMs("file", [persisted])).toBe(3500);
    expect(engineFlushWaitMs("redis", [persisted])).toBe(0);
  });
});

describe("Worker Compose runtime configuration", () => {
  it("renders the registry workers and state flush interval without legacy config templates", () => {
    const rendered = renderWorkerCompose({
      ports: { restPort: 3211, viewerPort: 3213, enginePort: 49234 },
      dataDir: "/var/lib/agentmemory",
      projectRoot: "/opt/agentmemory",
      nodeBin: "/usr/bin/node",
      homeDir: "/home/u",
      linux: false,
    });
    expect(rendered).toContain("version: '0.22.22'");
    expect(rendered).toContain("version: '0.22.8'");
    expect(rendered).toContain("save_interval_ms: 2000");
    expect(parse(rendered).containers.state.config_override.adapter.config.file_path).toBe(join("/var/lib/agentmemory", "state_store.db"));
    expect(rendered).not.toContain("iii-config.yaml");
    expect(read("docker-compose.yml")).toContain('MALLOC_ARENA_MAX: "2"');
    expect(read("deploy/runtime/entrypoint.sh")).toContain('export MALLOC_ARENA_MAX="${MALLOC_ARENA_MAX:-2}"');
  });
});

describe("self-host deploy resource limits", () => {
  it("retains the deploy entrypoint open-file limit", () => {
    const entrypoint = read("deploy/runtime/entrypoint.sh");
    expect(entrypoint).toContain('current_nofile="$(ulimit -n)"');
    expect(entrypoint).toContain("ulimit -n 10240 2>/dev/null");
  });
});

describe("file and Redis durability under Worker Compose", () => {
  const options = { ports: { restPort: 3511, viewerPort: 3513, enginePort: 49534 },
    dataDir: join(process.cwd(), "synthetic-state"), homeDir: process.cwd(),
    projectRoot: process.cwd(), nodeBin: process.execPath };
  const adapter = (text: string) => parse(text).containers.state.config_override.adapter;

  it("configures the managed file store at the shipped default and takes explicit overrides", () => {
    expect(adapter(renderWorkerCompose(options)).config.save_interval_ms).toBe(2000);
    expect(adapter(renderWorkerCompose({ ...options, workerEnvironment: { AGENTMEMORY_STATE_SAVE_INTERVAL_MS: "9000" } }))
      .config.save_interval_ms).toBe(9000);
    expect(() => renderWorkerCompose({ ...options, workerEnvironment: { AGENTMEMORY_STATE_SAVE_INTERVAL_MS: "-1" } }))
      .toThrow(/AGENTMEMORY_STATE_SAVE_INTERVAL_MS/);
  });

  it("keeps Redis out of the file-store flush path and retains legacy readback defaults", () => {
    const rendered = renderWorkerCompose({ ...options, stateBackend: { kind: "redis", redisUrl: "redis://fixture.invalid:6379" } });
    expect(adapter(rendered)).toEqual({ name: "redis", config: { redis_url: "redis://fixture.invalid:6379" } });
    expect(engineFlushWaitMs("redis", [rendered])).toBe(0);
    expect(engineSaveIntervalMs(["store_method: file_based"])).toBe(5000);
    expect(engineFlushWaitMs("file", ["store_method: file_based\nsave_interval_ms: 9000"])).toBe(10500);
  });

  it("applies the current native Compose allocator policy and keeps the deployment override", () => {
    expect(composeEnvironment({}, options.dataDir).MALLOC_ARENA_MAX).toBe(process.platform === "linux" ? "2" : undefined);
    expect(composeEnvironment({ MALLOC_ARENA_MAX: "9" }, options.dataDir).MALLOC_ARENA_MAX)
      .toBe(process.platform === "linux" ? "2" : "9");
  });
});
