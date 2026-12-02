import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { parse, stringify } from "yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeWorkerCompose } from "../src/cli/compose-project.js";

const nodeScript = resolve("packaging/windows-codex/node/read-compose-source.mjs");
const trustedPackage = resolve(".");
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const put = (path: string, content: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

describe.skipIf(process.platform !== "win32")("stopped Windows Compose adoption", () => {
  let root: string;
  beforeAll(() => { root = mkdtempSync(join(tmpdir(), "am-compose-")); });
  afterAll(() => { if (root && dirname(root) === resolve(tmpdir())) rmSync(root, { recursive: true }); });

  async function fixture(mode: "local" | "registry") {
    const base = mkdtempSync(join(root, "case-"));
    const data = join(base, "정원 영상");
    const pkg = join(base, "package");
    const bin = join(base, "bin");
    mkdirSync(pkg);
    const versions = { state: "0.22.22", http: "0.22.8" };
    const workerPins = {
      state: { version: versions.state, sha256: hash("state") },
      http: { version: versions.http, sha256: hash("http") },
    };
    const ports = { restPort: 14201, viewerPort: 14203, enginePort: 60224 };
    for (const name of ["state", "http"]) put(join(bin, name + ".exe"), name);
    put(join(data, "state_store.db", "synthetic.bin"), "synthetic persisted state");
    put(join(data, "capture-spool", "local-14201.jsonl"), "synthetic pending event");
    put(join(data, "secret"), "synthetic-only");
    const project = writeWorkerCompose({
      dataDir: data, projectRoot: pkg, homeDir: base, windows: true, ports,
      nodeBin: process.execPath, workerBinDir: mode === "local" ? bin : undefined,
      workerBinDirIsAbsolute: mode === "local", workerEnvironment: { AGENTMEMORY_SECRET: "synthetic-only" },
    });
    if (mode === "registry") {
      const containers: Record<string, unknown> = {};
      for (const name of ["state", "http"] as const) {
        const target = "x86_64-pc-windows-msvc", version = versions[name], archive = hash("archive-" + name);
        containers[name] = {
          worker: "package://api.workers.iii.dev/" + name, requested: version,
          resolved: { name, type: "binary", version, artifacts: { [target]: { sha256: archive, url: "https://example.invalid/unused" } } },
        };
        put(join(project.stateDir, "packages", [name, version, target, archive].join("-"), name + ".exe"), name);
      }
      put(join(dirname(project.file), "worker-compose.lock"), stringify({ version: 1, containers }));
    }
    const lock = join(project.stateDir, "compose-" + hash(win32.toNamespacedPath(project.file)).slice(0, 8),
      "agentmemory-14201", "engine.lock");
    put(lock, "");
    const { inspectComposeSource } = await import(pathToFileURL(nodeScript).href);
    const inspect = () => inspectComposeSource({ data, sourcePackage: pkg, trustedPackage, workerPins, expectedSecret: "synthetic-only" });
    return { base, data, project, lock, inspect };
  }

  it.each(["local", "registry"] as const)("recognizes generated %s source after state.json is removed", async mode => {
    const f = await fixture(mode);
    const result = f.inspect();
    expect(result.workerMode).toBe(mode);
    expect(result.namespaceLock).toBe(f.lock);
    expect(result.images).toHaveLength(2);
    expect(result.rest).toBe(14201);
    expect(JSON.stringify(result)).not.toContain("synthetic-only");
    expect(existsSync(join(dirname(f.lock), "state.json"))).toBe(false);
  });

  it.each(["foreign store", "redis", "external http", "different credential", "tampered PE"])("holds %s", async reason => {
    const f = await fixture("registry");
    const doc = parse(readFileSync(f.project.file, "utf8"));
    if (reason === "foreign store") doc.containers.state.config_override.adapter.config.file_path = f.base;
    if (reason === "redis") doc.containers.state.config_override.adapter.name = "redis";
    if (reason === "external http") doc.containers.http.config_override.host = "0.0.0.0";
    if (reason === "different credential") doc.containers.agentmemory.environment.AGENTMEMORY_SECRET = "not-the-selected-source";
    if (reason === "tampered PE") writeFileSync(f.inspect().images[0], "other-worker");
    put(f.project.file, stringify(doc));
    expect(f.inspect).toThrow();
  });

  it.each([["local-14201.lock", String(process.pid)], ["local-14201.drain.lock", "unknown"]])(
    "holds %s before either destination is populated", async (name, owner) => {
      const f = await fixture("registry");
      const roots = ["backup", "managed"].map(part => join(f.base, part));
      roots.forEach(dir => mkdirSync(dir));
      put(join(f.data, "capture-spool", name), owner + "\n");
      const result = spawnSync(process.execPath, [nodeScript, "--copy", f.data, ...roots], { encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/spool lock owner|owns the capture spool lock/);
      expect(roots.every(dir => !existsSync(join(dir, "state_store.db")))).toBe(true);
    },
  );

  it("copies the state and pending event independently and refuses a preoccupied destination", async () => {
    const f = await fixture("registry");
    const backup = join(f.base, "backup"), target = join(f.base, "managed");
    mkdirSync(backup); mkdirSync(target);
    const run = () => spawnSync(process.execPath, [nodeScript, "--copy", f.data, backup, target], { encoding: "utf8" });
    const formerOwner = spawnSync(process.execPath, ["-e", "process.exitCode = 0"]);
    expect(formerOwner.status).toBe(0);
    const lockName = "capture-spool/local-14201.lock";
    put(join(f.data, lockName), String(formerOwner.pid) + "\n");
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).files).toBe(2);
    expect(existsSync(join(f.data, lockName))).toBe(true);
    expect([backup, target].every(dir => !existsSync(join(dir, lockName)))).toBe(true);
    for (const relative of ["state_store.db/synthetic.bin", "capture-spool/local-14201.jsonl"]) {
      const files = [f.data, backup, target].map(dir => join(dir, relative));
      expect(new Set(files.map(path => statSync(path, { bigint: true }).ino)).size).toBe(3);
      expect(new Set(files.map(path => hash(readFileSync(path)))).size).toBe(1);
    }
    for (const name of ["compose", "compose-state", "secret"]) expect(existsSync(join(target, name))).toBe(false);
    writeFileSync(join(target, "state_store.db", "synthetic.bin"), "protected existing destination");
    expect(run().status).toBe(1);
    expect(readFileSync(join(target, "state_store.db", "synthetic.bin"), "utf8")).toBe("protected existing destination");
    const hardlinked = join(f.base, "preexisting");
    mkdirSync(join(hardlinked, "state_store.db"), { recursive: true });
    linkSync(join(f.data, "state_store.db", "synthetic.bin"), join(hardlinked, "state_store.db", "synthetic.bin"));
    const empty = join(f.base, "empty"); mkdirSync(empty);
    const rejected = spawnSync(process.execPath, [nodeScript, "--copy", f.data, empty, hardlinked]);
    expect(rejected.status).toBe(1);
    expect(existsSync(join(empty, "state_store.db"))).toBe(false);
  });
});
