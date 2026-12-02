import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

// The daemon holds its existing startup lock through preparation and startup.
function publish(path, value) {
  const text = JSON.stringify(value, null, 2) + "\n";
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isFile() || existing.isSymbolicLink()) throw new Error("Unexpected config file type: " + basename(path));
    if (readFileSync(path, "utf8") === text) return;
  }
  const temp = join(dirname(path), "." + randomUUID() + ".tmp");
  writeFileSync(temp, text, { flag: "wx" });
  try {
    renameSync(temp, path);
  } finally {
    if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
  }
}

export function prepareManagedServices(root, packageRoot, ports) {
  if (!isAbsolute(root) || !isAbsolute(packageRoot)) throw new Error("Expected absolute install and package roots");
  const { parse } = createRequire(join(packageRoot, "package.json"))("yaml");
  const used = [ports.engine, ports.stream, ports.rest, ports.viewer];
  if (used.some(p => !Number.isInteger(p) || p < 1 || p > 65535) || new Set(used).size !== used.length)
    throw new Error("Invalid managed service ports");
  const data = join(root, "data");
  const registry = join(data, "configuration");
  const stateStore = join(data, "state_store.db");
  const streamStore = join(data, "stream_store");
  for (const path of [data, registry, stateStore, streamStore]) {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) throw new Error("Unexpected data directory type: " + basename(path));
  }
  const kv = file_path => ({ adapter: { name: "kv", config: { store_method: "file_based", file_path } } });
  const bind = port => ({ host: "127.0.0.1", port });
  const state = kv(stateStore);
  const stream = { ...bind(ports.stream), ...kv(streamStore) };
  const http = {
    ...bind(ports.rest), default_timeout: 180000, webhook_listener: null,
    cors: {
      allowed_origins: [ports.rest, ports.viewer].flatMap(p => ["http://localhost:" + p, "http://127.0.0.1:" + p]),
      allowed_methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    },
  };
  const seeds = new Map([["http", http], ["state", state], ["iii-stream", stream]]);
  const found = new Set();
  if (lstatSync(registry, { throwIfNoEntry: false })) {
    for (const entry of readdirSync(registry, { withFileTypes: true })) {
      if (!entry.name.endsWith(".yaml")) continue;
      if (!entry.isFile() || entry.isSymbolicLink()) throw new Error("Unexpected configuration entry type");
      const document = parse(readFileSync(join(registry, entry.name), "utf8"));
      if (typeof document?.id !== "string" || !document.id || !Object.hasOwn(document, "value"))
        throw new Error("Invalid persisted configuration document: " + entry.name);
      const { id, value } = document;
      if (found.has(id)) throw new Error("Duplicate persisted configuration ID: " + id);
      found.add(id);
      const expected = seeds.get(id);
      if (!expected) continue;
      if (!value || typeof value !== "object") throw new Error("Invalid persisted configuration: " + id);
      if (id !== "state" && (value.host !== expected.host || value.port !== expected.port))
        throw new Error("Persisted listener differs from the installed endpoint: " + id);
      if (id === "http") {
        if (value.webhook_listener != null) throw new Error("Unexpected managed webhook listener");
      } else {
        const config = value.adapter?.config;
        if (value.adapter?.name !== "kv" || config?.store_method !== "file_based" ||
            typeof config.file_path !== "string" || !isAbsolute(config.file_path) ||
            resolve(config.file_path).toLowerCase() !== resolve(expected.adapter.config.file_path).toLowerCase())
          throw new Error("Persisted storage differs from the installed data directory: " + id);
      }
    }
  }
  // Never replace a user's entry because its filename happens to match a missing ID.
  for (const id of seeds.keys()) {
    if (!found.has(id) && lstatSync(join(registry, id + ".yaml"), { throwIfNoEntry: false }))
      throw new Error("Persisted configuration filename conflicts with ID: " + id);
  }
  mkdirSync(registry, { recursive: true });
  for (const [id, value] of seeds) {
    if (!found.has(id)) publish(join(registry, id + ".yaml"), { id, name: id, description: "AgentMemory local service", value });
  }
  publish(join(data, "iii-config.managed.yaml"), { workers: [
    { name: "configuration", config: { adapter: { name: "fs", config: { directory: registry } } } },
    { name: "iii-worker-manager", config: bind(ports.engine) },
    { name: "iii-stream", config: stream },
  ] });
  publish(join(data, "iii-http.managed.yaml"), http);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [root, packageRoot, ...portArgs] = process.argv.slice(2);
  if (portArgs.length !== 4) throw new Error("Expected engine, stream, REST and viewer ports");
  const [engine, stream, rest, viewer] = portArgs.map(Number);
  prepareManagedServices(root, packageRoot, { engine, stream, rest, viewer });
}
