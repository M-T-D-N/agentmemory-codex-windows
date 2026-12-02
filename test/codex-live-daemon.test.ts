import { afterAll, afterEach, describe, expect, it } from "vitest";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, cpSync, copyFileSync, chmodSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { readChildIdentity, stopOwnedChild, type ChildIdentity } from "./helpers/owned-child.js";
import { delimiter, join, resolve } from "node:path";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { III_PINNED_VERSION } from "../src/version.js";
import { getAllTools } from "../src/mcp/tools-registry.js";

const root = resolve(__dirname, "..");
const engineBin = [
  process.env.AGENTMEMORY_TEST_III,
  ...(process.env.PATH ?? "").split(delimiter).map((directory) => join(directory, process.platform === "win32" ? "iii.exe" : "iii")),
].filter((candidate): candidate is string => Boolean(candidate)).map((candidate) => resolve(candidate)).find((candidate) => {
  try {
    return execFileSync(candidate, ["--version"], { encoding: "utf8", timeout: 3000 }).trim() === III_PINNED_VERSION;
  } catch {
    return false;
  }
});
if (process.env.AGENTMEMORY_REQUIRE_LIVE_TESTS === "1" && !engineBin) {
  throw new Error(`Live plugin tests require iii ${III_PINNED_VERSION}; set AGENTMEMORY_TEST_III to the pinned engine binary.`);
}
const cliPath = join(root, "dist/cli.mjs");
let activeRuntime: { port: number; env: NodeJS.ProcessEnv; cli: ChildProcess } | undefined;
const children = new Set<ChildProcess>();
const owners = new Map<ChildProcess, ChildIdentity>();
const processEvents: object[] = [];
let sandbox: string;

async function stop(child: ChildProcess) {
  const owner = owners.get(child);
  if (!owner) throw Error("Fixture child has no verified startup identity");
  await stopOwnedChild(child, owner, readChildIdentity, event => processEvents.push(event));
  children.delete(child);
  owners.delete(child);
}

async function cleanupRuntime(): Promise<void> {
  const runtime = activeRuntime;
  if (!runtime) return;
  const runtimeDir = runtime.env.AGENTMEMORY_RUNTIME_DIR;
  if (!runtimeDir || runtimeDir !== join(sandbox, "home", ".agentmemory")) {
    throw new Error("Fixture runtime metadata is outside its recorded home");
  }
  if (existsSync(join(runtimeDir, "engine-state.json"))) {
    // The CLI verifies the recorded daemon, port and Compose file before signalling.
    execFileSync(process.execPath, [cliPath, "stop", "--port", String(runtime.port)], {
      cwd: sandbox, env: runtime.env, stdio: "pipe", timeout: 100_000,
    });
    if (existsSync(join(runtimeDir, "engine-state.json"))) {
      throw new Error("Fixture daemon metadata survived CLI stop");
    }
  }
  if (children.has(runtime.cli)) await stop(runtime.cli);
  activeRuntime = undefined;
}

afterAll(() => {
  if (process.env.AGENTMEMORY_LIVE_PROCESS_REPORT) writeFileSync(process.env.AGENTMEMORY_LIVE_PROCESS_REPORT,
    JSON.stringify({ events: processEvents, remainingChildren: children.size }, null, 2));
});

afterEach(async () => {
  await cleanupRuntime();
  await Promise.all([...children].map(stop));
  if (sandbox) rmSync(sandbox, { recursive: true, force: true });
});

async function unusedPorts() {
  const listeners = Array.from({ length: 4 }, () => createServer());
  try {
    await Promise.all(listeners.map((s) => new Promise<void>((done, reject) => s.once("error", reject).listen(0, "127.0.0.1", done))));
    return listeners.map((s) => (s.address() as { port: number }).port);
  } finally {
    await Promise.all(listeners.map((s) => new Promise<void>((done) => s.close(() => done()))));
  }
}

function launch(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, { cwd, env, stdio: "pipe" });
  children.add(child);
  const owner = readChildIdentity(child.pid!);
  if (!owner || owner.parent !== process.pid || resolve(owner.executable).toLowerCase() !== resolve(command).toLowerCase()) {
    processEvents.push({ phase: "startup-identity-unverified", pid: child.pid });
    throw Error("Fixture child startup identity cannot be verified; retaining fixture without signalling");
  }
  owners.set(child, owner);
  processEvents.push({ phase: "start", identity: owner });
  let diagnostic = "";
  const record = (data: Buffer) => { diagnostic = (diagnostic + data.toString()).slice(-6000); };
  child.stdout.on("data", record);
  child.stderr.on("data", record);
  return { child, diagnostic: () => diagnostic };
}

function mcp(script: string, cwd: string, env: NodeJS.ProcessEnv) {
  const { child, diagnostic } = launch(process.execPath, [script], cwd, env);
  let id = 0;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  const fail = () => {
    for (const wait of pending.values()) { clearTimeout(wait.timer); wait.reject(new Error(diagnostic() || "MCP exited")); }
    pending.clear();
  };
  child.once("error", fail);
  child.once("exit", fail);
  createInterface({ input: child.stdout }).on("line", (line) => {
    const value = JSON.parse(line);
    const wait = pending.get(value.id);
    if (wait) { clearTimeout(wait.timer); pending.delete(value.id); wait.resolve(value); }
  });
  const request = (method: string, params = {}): Promise<any> => new Promise((resolve, reject) => {
    const next = ++id;
    const timer = setTimeout(() => { pending.delete(next); reject(new Error(`MCP timed out: ${method}`)); }, 20_000);
    pending.set(next, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: next, method, params }) + "\n");
  });
  const tool = async (name: string, args = {}) => {
    const reply = await request("tools/call", { name, arguments: { project: "smoke-alpha", ...args } });
    expect(reply.error).toBeUndefined();
    expect(reply.result.isError, JSON.stringify(reply.result)).not.toBe(true);
    return JSON.parse(reply.result.content[0].text);
  };
  return { child, request, tool };
}

describe.skipIf(!engineBin).each(["codex", "copilot", "antigravity"] as const)("%s plugin against the pinned iii daemon", (host) => {
  it("authenticates locally, captures and recovers hooks, shares memory, and persists across restart", async () => {
    // vitest.config.ts isolates user configuration for the entire test process.
    expect(homedir()).toContain("agentmemory-test-home-");
    if (!engineBin) throw new Error("Pinned iii engine binary is required");
    expect(execFileSync(engineBin, ["--version"], { encoding: "utf8" }).trim()).toBe(III_PINNED_VERSION);
    sandbox = mkdtempSync(join(tmpdir(), "agentmemory-live-plugin-"));
    const home = join(sandbox, "home");
    const binDir = join(home, ".agentmemory", "bin");
    mkdirSync(binDir, { recursive: true });
    const isolatedEngine = join(binDir, process.platform === "win32" ? "iii.exe" : "iii");
    copyFileSync(engineBin, isolatedEngine);
    chmodSync(isolatedEngine, 0o755);
    const [restPort, viewerPort, enginePort, metricsPort] = await unusedPorts();
    const base = `http://127.0.0.1:${restPort}`;
    const stateDir = join(sandbox, "state");
    const secretPath = join(home, ".agentmemory", "secret");
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => ["PATH", "SYSTEMROOT", "LANG"].includes(key)));
    const path = `${binDir}${delimiter}${inherited.PATH ?? ""}`;
    const env: NodeJS.ProcessEnv = { ...inherited, PATH: path, HOME: home, USERPROFILE: home, TMPDIR: tmpdir(), TEMP: tmpdir(),
      AGENTMEMORY_URL: base, AGENTMEMORY_DATA_DIR: stateDir,
      III_ENGINE_URL: `ws://127.0.0.1:${enginePort}`, III_REST_PORT: String(restPort),
      III_VIEWER_PORT: String(viewerPort), AGENTMEMORY_METRICS_PORT: String(metricsPort), III_TELEMETRY_ENABLED: "false",
      AGENTMEMORY_RUNTIME_DIR: join(home, ".agentmemory"), AGENTMEMORY_AUTO_COMPRESS: "false",
      AGENTMEMORY_INJECT_CONTEXT: "false", AGENTMEMORY_TOOLS: "all", AGENTMEMORY_DISABLE_COMPOSE_RESTART: "1",
      EMBEDDING_PROVIDER: "none", LLM_PROVIDER: "none", CI: "1", AGENTMEMORY_FINALIZE_IDLE_MS: "0",
      AGENTMEMORY_ENGINE_READY_TIMEOUT_MS: "300000", AGENTMEMORY_READY_TIMEOUT_MS: "300000" };
    const daemon = async () => {
      const cli = launch(process.execPath, [cliPath, "--port", String(restPort)], sandbox, env);
      activeRuntime = { port: restPort, env, cli: cli.child };
      const deadline = Date.now() + 300_000;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`${base}/agentmemory/livez`, { signal: AbortSignal.timeout(1000) });
          if (res.ok) {
            await res.body?.cancel();
            if (readFileSync(secretPath, "utf8").trim()) return { cli: cli.child };
          }
          await res.body?.cancel();
        } catch {}
        if (cli.child.exitCode !== null) break;
        await delay(250);
      }
      let composeLog = "";
      try { composeLog = readFileSync(join(home, ".agentmemory", `compose-${restPort}.log`), "utf8"); } catch {}
      throw new Error(`Compose daemon failed to become ready:\n${cli.diagnostic()}\n${composeLog.slice(-6000)}`);
    };
    const outputDir = join(sandbox, "packages");
    if (host === "codex") {
      const packageScript = join(root, "scripts/plugins/package-codex.mjs");
      if (!existsSync(packageScript)) throw new Error("Missing Codex packaging entry point: " + packageScript);
      execFileSync(process.execPath, [packageScript], { cwd: root, timeout: 30_000, stdio: "pipe",
        env: { ...env, AGENTMEMORY_PLUGIN_OUT_DIR: outputDir } });
    }
    const packaged = host === "codex" ? join(outputDir, "agentmemory-codex-local") : join(sandbox, `${host} plugin`);
    if (host !== "codex") cpSync(join(root, "plugin"), packaged, { recursive: true });
    const configPath = join(packaged, ".mcp.json");
    const mcpConfig = JSON.parse(readFileSync(configPath, "utf8")).mcpServers.agentmemory;
    const bridge = resolve(packaged, mcpConfig.args[0].replaceAll("${CLAUDE_PLUGIN_ROOT}", packaged));
    const codex = mcp(bridge, packaged, env);
    await codex.request("initialize", { protocolVersion: "2025-11-25" });
    expect((await codex.request("tools/list")).error).toBeDefined();
    await daemon();
    const anonymous = await fetch(`${base}/agentmemory/mcp/tools`);
    expect(anonymous.status).toBe(401);
    await anonymous.body?.cancel();
    const claude = mcp(join(root, "dist/standalone.mjs"), sandbox, env);
    await claude.request("initialize", { protocolVersion: "2025-11-25" });
    expect((await codex.request("tools/list")).result.tools).toHaveLength(getAllTools().filter((t) => !t.name.startsWith("memory_slot_")).length);
    expect((await codex.request("resources/list")).result.resources).toHaveLength(3);
    expect((await codex.request("resources/templates/list")).result.resourceTemplates).toHaveLength(3);
    expect((await codex.request("prompts/list")).result.prompts).toHaveLength(3);
    const token = `pluginprobe${Date.now()}`;
    const saved = await codex.tool("memory_save", { content: `${token}: use cursor pagination to avoid offset scans.`, concepts: token, project: "smoke-alpha" });
    expect(JSON.stringify(await claude.tool("memory_smart_search", { query: token }))).toContain(token);
    const savedByClaude = await claude.tool("memory_save", { content: `${token} shared handoff from Claude.`, concepts: token });
    expect(JSON.stringify(await codex.tool("memory_smart_search", { query: token }))).toContain("shared handoff");
    const cwd = join(sandbox, "smoke-alpha");
    mkdirSync(cwd);
    const sessionId = `ses_${token}`;
    let step = 0;
    const hook = async (name: string, input: Record<string, unknown>) => {
      const event = { "session-start": "PreInvocation", "post-tool-use": "PostToolUse", stop: host === "antigravity" ? "Stop" : host === "codex" ? "Stop" : "SessionEnd" }[name];
      const args = host === "antigravity"
        ? [join(packaged, "scripts/antigravity-bridge.mjs"), event!]
        : [join(packaged, `scripts/${host === "copilot" && name === "stop" ? "session-end" : name}.mjs`)];
      const { child, diagnostic } = launch(process.execPath, args, cwd, env);
      child.stdout.resume();
      const exit = new Promise<number | null>((done) => child.once("exit", done));
      const payload: Record<string, unknown> = { session_id: sessionId, cwd, ...input };
      if (host === "copilot") {
        for (const [from, to] of Object.entries({ session_id: "sessionId", tool_name: "toolName", tool_input: "toolArgs", tool_use_id: "toolUseId" })) {
          if (payload[from] !== undefined) { payload[to] = payload[from]; delete payload[from]; }
        }
        if (payload.tool_response !== undefined) {
          payload.toolResult = { resultType: "success", textResultForLlm: payload.tool_response };
          delete payload.tool_response;
        }
      }
      if (host === "codex" && name === "stop") payload.session_id = sessionId;
      if (host === "copilot" && name === "stop") { payload.sessionId = sessionId; delete payload.session_id; }
      if (host === "antigravity") {
        payload.conversationId = sessionId;
        payload.workspacePaths = [cwd];
        payload.invocationNum = 0;
        payload.fullyIdle = true;
        delete payload.session_id;
        delete payload.cwd;
        if (payload.tool_name) {
          payload.stepIdx = step++;
          payload.toolCall = { name: "run_command", args: { CommandLine: (payload.tool_input as { cmd: string }).cmd } };
          delete payload.tool_name;
          delete payload.tool_input;
          delete payload.tool_response;
          delete payload.tool_use_id;
        }
      }
      child.stdin.end(JSON.stringify(payload));
      const code = await exit;
      expect(code, diagnostic()).toBe(0);
    };
    await hook("session-start", {});
    await hook("post-tool-use", { tool_name: "exec_command", tool_input: { cmd: "cat sample.txt" }, tool_response: "synthetic captured output" });
    await hook("stop", {});
    const sessions = JSON.stringify(await codex.tool("memory_sessions"));
    expect(sessions).toContain(sessionId);
    expect(sessions).toContain("completed");
    expect(sessions).toMatch(/observationCount["\\]*\s*:\s*[1-9]/);
    await codex.tool("memory_lesson_save", { content: `${token} run tests once in CI.`, project: "smoke-alpha" });
    expect(JSON.stringify(await codex.tool("memory_lesson_recall", { query: token, project: "smoke-alpha" }))).toContain("run tests once");
    const status = await codex.request("resources/read", { uri: "agentmemory://status" });
    expect(status.result.contents[0].uri).toBe("agentmemory://status");
    const prompt = await codex.request("prompts/get", { name: "recall_context", arguments: { task_description: token } });
    expect(prompt.result.messages.length).toBeGreaterThan(0);
    await delay(1000);
    await cleanupRuntime();
    const failed = await codex.request("tools/call", { name: "memory_save", arguments: { content: "must not fallback" } });
    expect(failed.result.isError).toBe(true);
    const offlineMarker = `offlinecapture${Date.now()}`;
    await hook("post-tool-use", { tool_use_id: offlineMarker, tool_name: "exec_command",
      tool_input: { cmd: `echo ${offlineMarker}` }, tool_response: offlineMarker });
    const capture = (drain = false) => JSON.parse(execFileSync(process.execPath,
      [join(root, "dist/cli.mjs"), "capture", "--port", String(restPort), "--json", ...(drain ? ["--drain"] : [])],
      { cwd: sandbox, env, encoding: "utf8", timeout: 20_000 }));
    expect(capture().spool.records).toBe(1);
    await daemon();
    await expect.poll(() => capture(true).spool.records, { timeout: 15_000 }).toBe(0);
    const recovered = capture();
    expect(recovered.spool.stats.delivered).toBe(1);
    expect(recovered.spool.records).toBe(0);
    await expect.poll(async () => (await codex.tool("memory_smart_search", { query: offlineMarker })).results.length,
      { timeout: 15_000 }).toBe(1);
    const found = await codex.tool("memory_smart_search", { query: offlineMarker });
    const expanded = await codex.tool("memory_smart_search", { query: offlineMarker, expandIds: found.results[0].obsId });
    expect(JSON.stringify(expanded)).toContain(offlineMarker);
    expect(JSON.stringify(await codex.tool("memory_smart_search", { query: token }))).toContain(token);
    const ids = [saved.id ?? saved.memory?.id, savedByClaude.id ?? savedByClaude.memory?.id];
    expect(ids.every((id) => typeof id === "string")).toBe(true);
    await codex.tool("memory_governance_delete", { memoryIds: ids.join(","), reason: "synthetic smoke cleanup" });
    const remaining = JSON.stringify(await codex.tool("memory_smart_search", { query: token }));
    for (const id of ids) expect(remaining).not.toContain(id);
    await stop(codex.child);
    await stop(claude.child);
    await cleanupRuntime();
  }, 600_000);
});
