import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { prepareManagedServices } from "../node/managed-services.mjs";

const packageRoot = fileURLToPath(new URL("../../../", import.meta.url));
const ports = { engine: 52125, stream: 52126, rest: 52127, viewer: 52128 };
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "managed-services-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "data"));
  const prepare = () => prepareManagedServices(root, packageRoot, ports);
  prepare();
  const doc = name => join(root, "data", "configuration", name + ".yaml");
  return { root, doc, prepare, read: name => JSON.parse(readFileSync(doc(name), "utf8")) };
}
test("fresh configuration and restart keep the installed data paths and existing HTTP preferences", t => {
  const { root, doc, prepare, read } = setup(t);
  const engine = JSON.parse(readFileSync(join(root, "data", "iii-config.managed.yaml")));
  assert.equal(engine.workers[0].config.adapter.config.directory, join(root, "data", "configuration"));
  assert.deepEqual(engine.workers[1].config, { host: "127.0.0.1", port: ports.engine });
  assert.equal(read("state").value.adapter.config.file_path, join(root, "data", "state_store.db"));
  assert.equal(read("iii-stream").value.adapter.config.file_path, join(root, "data", "stream_store"));
  const http = read("http");
  http.value.default_timeout = 67000;
  const saved = JSON.stringify(http);
  writeFileSync(doc("http"), saved);
  prepare();
  assert.equal(readFileSync(doc("http"), "utf8"), saved);
});
test("restart refuses conflicting IDs, unexpected bind addresses and moved State storage", t => {
  const { doc, prepare, read } = setup(t);
  writeFileSync(doc("alias"), JSON.stringify(read("http")));
  assert.throws(prepare, /Duplicate persisted configuration ID/);
  rmSync(doc("alias"));
  const http = read("http");
  http.value.host = "0.0.0.0";
  writeFileSync(doc("http"), JSON.stringify(http));
  assert.throws(prepare, /Persisted listener/);
  http.value.host = "127.0.0.1";
  http.value.webhook_listener = { host: "127.0.0.1", port: 1234 };
  writeFileSync(doc("http"), JSON.stringify(http));
  assert.throws(prepare, /webhook/);
  http.value.webhook_listener = null;
  writeFileSync(doc("http"), JSON.stringify(http));
  const state = read("state");
  state.value.adapter.config.file_path = resolve(tmpdir(), "elsewhere");
  writeFileSync(doc("state"), JSON.stringify(state));
  assert.throws(prepare, /Persisted storage/);
  assert.equal(read("state").value.adapter.config.file_path, state.value.adapter.config.file_path);
});
