import { describe, it, expect } from "vitest";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { redactCredentialUrls, runtimeConfigPath } from "../src/cli/engine-launch.js";
import { composeNamespace, composeProjectPaths, renderWorkerCompose } from "../src/cli/compose-project.js";
import { runtimeMetadataPath } from "../src/runtime-paths.js";

describe("engine runtime metadata paths", () => {
  it("scopes the legacy runtime config path to its resolved data directory", () => {
    expect(runtimeConfigPath("/var/lib/agentmemory/instance-1")).toBe(join("/var/lib/agentmemory/instance-1", "iii-config.runtime.yaml"));
  });
});

describe("credential URL redaction", () => {
  it("masks credentials without touching the rest of the message", () => {
    expect(redactCredentialUrls("Failed redis://user:s3cr3t@localhost:6379"))
      .toBe("Failed redis://***@localhost:6379");
  });
  it("leaves text with no credentials untouched", () => {
    expect(redactCredentialUrls("engine exited with code 1")).toBe("engine exited with code 1");
  });
});

describe("active engine launch path resolution", () => {
  const dataDir = resolve("fixtures", "engine owner's state");
  const home = resolve("fixtures", "engine owner's home");
  const projectRoot = resolve("fixtures", "engine owner's package");
  const ports = { restPort: 3511, viewerPort: 3513, enginePort: 49534 };

  it("separates per-user runtime metadata from per-instance Compose files", () => {
    const override = resolve("fixtures", "runtime override");
    const paths = composeProjectPaths(dataDir);
    expect(runtimeMetadataPath("worker.pid", { home, env: {} })).toBe(join(home, ".agentmemory", "worker.pid"));
    expect(runtimeMetadataPath("worker.pid", { home, env: { AGENTMEMORY_RUNTIME_DIR: override } })).toBe(join(override, "worker.pid"));
    expect(paths.file).toBe(join(dataDir, "compose", "worker-compose.yaml"));
    expect(paths.configDir).toBe(join(dataDir, "compose", "config"));
    expect(paths.stateDir).toBe(join(dataDir, "compose-state"));
  });

  it("round-trips paths containing apostrophes and scopes engines by REST port", () => {
    const render = (restPort: number) => parse(renderWorkerCompose({ ports: { ...ports, restPort },
      dataDir, projectRoot, homeDir: home, nodeBin: process.execPath }));
    const config = render(ports.restPort);
    expect(config.namespace).toBe(composeNamespace(ports.restPort));
    expect(config.namespace).not.toBe(render(ports.restPort + 10).namespace);
    expect(config.containers.agentmemory.worker).toBe("path://" + projectRoot);
    expect(config.containers.state.config_override.adapter.config.file_path).toBe(join(dataDir, "state_store.db"));
    expect(config.containers.agentmemory.environment).toMatchObject({
      III_REST_PORT: String(ports.restPort), III_VIEWER_PORT: String(ports.viewerPort),
      III_ENGINE_PORT: String(ports.enginePort),
    });
  });
});
