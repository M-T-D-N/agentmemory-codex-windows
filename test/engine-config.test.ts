import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { parse } from "yaml";
import { COMPOSE_WORKER_VERSIONS, composeProjectPaths, renderWorkerCompose } from "../src/cli/compose-project.js";

describe("native Worker Compose runtime configuration", () => {
  it("pins state/http workers at the reviewed registry versions", () => {
    expect(COMPOSE_WORKER_VERSIONS).toEqual({ state: "0.22.22", http: "0.22.8" });
  });

  it("renders instance-specific worker ports and persistent state storage", () => {
    const rendered = renderWorkerCompose({
      ports: { restPort: 3211, viewerPort: 3213, enginePort: 49234 },
      dataDir: "/tmp/agentmemory",
      projectRoot: "/opt/agentmemory",
      nodeBin: "/usr/bin/node",
      homeDir: "/home/user",
      linux: false,
    });
    expect(rendered).toContain("worker: 'package://api.workers.iii.dev/state'");
    expect(rendered).toContain("version: '0.22.22'");
    expect(rendered).toContain("worker: 'package://api.workers.iii.dev/http'");
    expect(rendered).toContain("version: '0.22.8'");
    expect(rendered).toContain("port: 3211");
    expect(rendered).toContain("port: 49234");
    expect(parse(rendered).containers.state.config_override.adapter.config.file_path).toBe(join("/tmp/agentmemory", "state_store.db"));
    expect(rendered).toContain("namespace: agentmemory-3211");
    // The generated Compose project no longer emits the legacy engine config.
    expect(rendered).not.toContain("iii-config.yaml");
  });

  it("supports Redis state via Worker Compose", () => {
    const rendered = renderWorkerCompose({
      ports: { restPort: 3111, viewerPort: 3113, enginePort: 49134 },
      dataDir: "/tmp/am",
      projectRoot: "/opt/am",
      nodeBin: "node",
      homeDir: "/home/u",
      stateBackend: { kind: "redis", redisUrl: "redis://localhost:6379" },
      redisUrl: "redis://localhost:6379",
      linux: false,
    });
    expect(rendered).toContain("name: redis");
    expect(rendered).toContain("redis://localhost:6379");
    expect(rendered).not.toContain("store_method: file_based");
  });
});

describe("Worker Compose config boundaries", () => {
  const dataDir = join(process.cwd(), "synthetic owner's state");
  const options = { ports: { restPort: 3111, viewerPort: 3113, enginePort: 49134 }, dataDir,
    homeDir: dataDir, projectRoot: process.cwd(), nodeBin: process.execPath };
  const redis = (redisUrl?: string) => renderWorkerCompose({ ...options, stateBackend: { kind: "redis", redisUrl } });

  it("requires an explicit Redis URL and rejects unencoded control characters", () => {
    expect(() => redis()).toThrow(/requires AGENTMEMORY_REDIS_URL/);
    for (const url of ["redis://localhost:6379/0\n", "redis://:a\tb@localhost:6379"])
      expect(() => redis(url)).toThrow(/control character/);
  });

  it.each(["redis://:pa'ss@localhost:6379", "redis://:pa%27ss@localhost:6379"])(
    "preserves the exact Redis URL through YAML quoting (%s)", url => {
      const config = parse(redis(url));
      expect(config.containers.state.config_override.adapter).toEqual({ name: "redis", config: { redis_url: url } });
    },
  );

  it("keeps registry workers and ownership-scoped config on loopback", () => {
    const config = parse(renderWorkerCompose(options));
    expect(config.engine.url).toBe("ws://127.0.0.1:49134");
    expect(config.engine.workers["iii-worker-manager"]).toMatchObject({ host: "127.0.0.1", port: 49134 });
    expect(config.containers.http.config_override).toMatchObject({ host: "127.0.0.1", port: 3111 });
    expect(config.engine.workers.configuration.adapter.config.directory).toBe(composeProjectPaths(dataDir).configDir);
    expect(config.containers.state.config_override.adapter.config.file_path).toBe(join(dataDir, "state_store.db"));
  });
});
