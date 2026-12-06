import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { assertManagedHookSource, parseRecallTranscript, evidenceDigest } from "../hooks/codex-recall-evidence.mjs";

test("independent synthetic source and loopback contracts", async (t) => {
  const scratch = process.env.AGENTMEMORY_SYNTHETIC_TEST_ROOT;
  assert.ok(scratch && resolve(scratch) === scratch, "An explicit owned scratch root is required");
  assert.equal(process.env.AGENTMEMORY_INTEGRATION, "0");
  assert.equal(process.env.AGENTMEMORY_CURATE, "0");
  const root = mkdtempSync(join(scratch, "contracts-"));
  const codeHome = join(root, "codex");
  const projectA = "synthetic-aurora", projectB = "synthetic-borealis";
  const projects = [projectA, projectB];
  for (const name of ["codex", ...projects]) mkdirSync(join(root, name));
  const registry = join(root, "registry.json");
  writeFileSync(registry, JSON.stringify({ schema_version: 2,
    projects: projects.map(id => ({ id, path: id })) }));
  const keys = ["AGENTMEMORY_URL", "AGENTMEMORY_SECRET", "AGENTMEMORY_WORKSPACE_ROOT",
    "AGENTMEMORY_PROJECT_REGISTRY", "AGENTMEMORY_CODEX_SOURCE_ROOT", "CODEX_HOME"];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const requests = [], aborted = [];
  let mode = "normal";
  const original = project => ({ id: "shared-observation", project, sessionId: "shared-session",
    title: "prompt_submit", narrative: `Synthetic aurora valve evidence belongs to ${project}.`,
    codexSource: { kind: "user" }, timestamp: "2026-01-01T00:00:00Z" });
  const entry = project => ({ project, sessionId: "shared-session", obsId: "shared-observation",
    sourceKind: "user", score: 9, observation: original(project) });
  const server = createServer(async (request, response) => {
    try {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      const url = new URL(request.url, "http://127.0.0.1");
      const project = body.project ?? url.searchParams.get("project");
      requests.push({ path: url.pathname, project, mode, action: body.action, cwd: body.cwd });
      if (url.pathname === "/agentmemory/sessions" && mode.startsWith("scope-")) {
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ sessions: [], total: 0, collectionScopeChecked: mode !== "scope-old-server", captureScope: mode === "scope-old-server" ? undefined : mode.slice(6) })); return;
      }
      const lateOwner = mode.startsWith("late-");
      if (url.pathname === "/agentmemory/sessions" && url.searchParams.get("project") === "*" && (mode.startsWith("owner-") || lateOwner)) {
        const ownerLookups = requests.filter(row => row.mode === mode && row.path === url.pathname && row.project === "*").length;
        if (lateOwner && (ownerLookups === 1 || mode === "late-missing")) {
          response.setHeader("Content-Type", "application/json");
          response.end(JSON.stringify({ sessions: [], collectionScopeChecked: true })); return;
        }
        if (mode === "owner-unavailable") {
          response.writeHead(503); response.end("Synthetic owner unavailable"); return;
        }
        const id = mode === "owner-mismatch" ? "other-session" : "shared-session";
        response.setHeader("Content-Type", "application/json");
        const owner = { id, project: projectB, cwd: join(root, projectB), agentId: process.env.AGENT_ID || "synthetic-agent",
          codexNativeCapture: { version: 1, source: { sessionId: id } } };
        const owners = mode === "owner-duplicate" ? [owner, { ...owner, project: projectA }] : [owner];
        response.end(JSON.stringify({ collectionScopeChecked: true, sessions: owners.slice(0, Number(url.searchParams.get("limit"))),
          ...(mode === "owner-total" ? { total: 2 } : {}) }));
        return;
      }
      if ((lateOwner || mode === "owner-success") && url.pathname === "/agentmemory/session/start" && body.action === "capture-source") {
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ status: "caught_up", promptCaptured: true })); return;
      }
      if (url.pathname === "/agentmemory/search" && mode === "timeout") {
        response.once("close", () => aborted.push("search"));
        return;
      }
      if (url.pathname === "/agentmemory/search" && mode === "unavailable") {
        response.writeHead(503); response.end("synthetic unavailable"); return;
      }
      if (url.pathname === "/agentmemory/observe") {
        if (lateOwner) {
          response.setHeader("Content-Type", "application/json");
          response.end(JSON.stringify({ status: "accepted", state: "completed", skipped: true, reason: "native_source_managed" })); return;
        }
        response.writeHead(503); response.end("synthetic capture failure"); return;
      }
      const data = url.pathname === "/agentmemory/search"
        ? { format: "compact", truncated: false,
          results: [entry(project), entry(project === projectA ? projectB : projectA)]
            .map(({ observation, ...candidate }) => candidate),
          retrieval: { keyword: "available", vector: "not-requested" } }
        : url.pathname === "/agentmemory/smart-search"
          ? { mode: "expanded", truncated: false, results: [entry(project), entry(project === projectA ? projectB : projectA)] }
        : url.pathname === "/agentmemory/observations" ? { observations: [], total: 0, nextOffset: null }
        : url.pathname === "/agentmemory/sessions" ? { sessions: [], collectionScopeChecked: true }
        : url.pathname === "/agentmemory/session/exclude" ? { success: true, preservedActiveSession: true }
        : url.pathname === "/agentmemory/graph/query" ? { nodes: [], edges: [] }
        : url.pathname === "/agentmemory/memories" ? { memories: [] }
        : url.pathname === "/agentmemory/lessons" ? { lessons: [] }
        : url.pathname === "/agentmemory/graph/stats" ? { totalNodes: 0, totalEdges: 0 }
        : null;
      if (data === null) { response.writeHead(404); response.end(); return; }
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(data));
    } catch { response.destroy(); }
  });
  const started = new Date().toISOString();
  try {
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    process.env.AGENTMEMORY_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.AGENTMEMORY_SECRET = "";
    process.env.AGENTMEMORY_WORKSPACE_ROOT = root;
    process.env.AGENTMEMORY_PROJECT_REGISTRY = registry;
    process.env.AGENTMEMORY_CODEX_SOURCE_ROOT = codeHome;
    process.env.CODEX_HOME = codeHome;
    const product = await import(new URL("../hooks/codex-turn.mjs?independent-synthetic-contracts", import.meta.url));
    const query = "aurora valve";
    const recall = project => product.recallForTurn(query, project, "shared-session",
      { scope: { mode: "current", project } });

    await t.test("same path rebound to another session rejects old identity and accepts new identity", () => {
      const path = join(codeHome, "rebound.jsonl");
      const metadata = id => JSON.stringify({ type: "session_meta", payload: { id, session_id: id } }) + "\n";
      writeFileSync(path, metadata("synthetic-first"));
      const event = { session_id: "synthetic-first", transcript_path: path };
      assertManagedHookSource(event, process.env, true);
      writeFileSync(path, metadata("synthetic-second"));
      assert.throws(() => assertManagedHookSource(event, process.env, true),
        error => error.code === "AGENTMEMORY_SOURCE_BOUNDARY" && error.reason === "metadata_identity_mismatch");
      assertManagedHookSource({ ...event, session_id: "synthetic-second" }, process.env, true);
    });

    await t.test("equal observation IDs retain separate project provenance and compaction removes both", () => {
      const row = { type: "response_item", payload: { type: "function_call_output",
        output: JSON.stringify({ mode: "expanded", truncated: false, results: projects.map(entry) }) } };
      const parsed = parseRecallTranscript([JSON.stringify(row)], text => text);
      assert.equal(parsed.sources.length, 2);
      assert.deepEqual(parsed.sources.map(source => source.project), projects);
      assert.notEqual(evidenceDigest(entry(projectA)), evidenceDigest(entry(projectB)));
      const compacted = parseRecallTranscript([JSON.stringify(row), JSON.stringify({ type: "compacted" })], text => text);
      assert.deepEqual(compacted.sources, []);
    });

    await t.test("parallel loopback recalls cannot mix originals sharing observation and session IDs", async () => {
      const results = await Promise.all(projects.map(recall));
      for (const [index, result] of results.entries()) {
        assert.equal(result.status, "candidates");
        assert.match(result.context, new RegExp(projects[index]));
        assert.ok(!result.context.includes(projects[1 - index]));
        assert.ok(result.context.includes('"obsId":"shared-observation"'));
        assert.ok(result.context.includes('"sessionId":"shared-session"'));
      }
      assert.ok(requests.filter(row => row.path === "/agentmemory/smart-search").length >= 2);
      assert.ok(requests.every(row => row.project !== "*"));
    });

    async function submitPrompt(prompt = "aurora valve current project only") {
      const previousWrite = process.stdout.write;
      const output = [];
      try {
        process.stdout.write = function (chunk, ...args) {
          if (typeof chunk === "string" && chunk.startsWith('{"')) {
            output.push(chunk);
            const callback = args.find(value => typeof value === "function");
            if (callback) callback();
            return true;
          }
          return previousWrite.call(this, chunk, ...args);
        };
        await product.handleTurn({ session_id: "shared-session", turn_id: "synthetic-turn",
          cwd: join(root, projectA), prompt }, "UserPromptSubmit");
      } finally { process.stdout.write = previousWrite; }
      return JSON.parse(output.join(""));
    }

    await t.test("repeated voice and exec prompt/final hooks send no recall, capture, transcript or graph requests", async () => {
      const priorWrite = process.stdout.write, output = [];
      try {
        process.stdout.write = function(chunk, ...args) { output.push(String(chunk)); const callback=args.find(v=>typeof v==="function"); if(callback)callback();return true; };
        for (mode of ["scope-voice_not_collected", "scope-exec_not_collected"]) {
          const start = requests.length;
          for (let n=0;n<2;n++) {
            await product.handleTurn({ session_id:"shared-session",turn_id:"same-turn",cwd:join(root,projectA),
              prompt:"SYNTHETIC_NON_TEXT_SENTINEL" }, "UserPromptSubmit");
            await product.handleTurn({ session_id:"shared-session",turn_id:"same-turn",cwd:join(root,projectA),
              last_assistant_message:"SYNTHETIC_NON_TEXT_SENTINEL" }, "Stop");
          }
          assert.equal(requests.length-start,4);
          assert.ok(requests.slice(start).every(row=>row.path==="/agentmemory/sessions" && row.project==="*"));
        }
        assert.ok(!output.join("").includes("SYNTHETIC_NON_TEXT_SENTINEL"));
      } finally { process.stdout.write=priorWrite;mode="normal"; }
    });

    await t.test("unconfirmed or unknown scope replies keep recall and capture closed", async () => {
      try {
        for (mode of ["scope-old-server", "scope-unknown-similar"]) {
          const start=requests.length;
          await assert.rejects(product.nativeCaptureScope("shared-session"));
          assert.equal(requests.length-start,1);
          assert.equal(requests.at(-1).path,"/agentmemory/sessions");
        }
      } finally { mode="normal"; }
    });

    await t.test("hook preserves recalled original pointers when its synthetic capture endpoint fails", async () => {
      const outputValue = await submitPrompt();
      assert.match(outputValue.systemMessage, /수집/);
      assert.ok(outputValue.hookSpecificOutput.additionalContext.includes('"obsId":"shared-observation"'));
      assert.ok(!outputValue.hookSpecificOutput.additionalContext.includes(projectB));
      assert.equal(requests.at(-1).path, "/agentmemory/observe");
    });

    await t.test("native session keeps its owner for recall and capture after cwd changes", async () => {
      mode = "owner-present";
      const start = requests.length;
      const output = await submitPrompt();
      const calls = requests.slice(start);
      assert.match(output.systemMessage, /수집/);
      assert.ok(output.hookSpecificOutput.additionalContext.includes(`project="${projectB}"`));
      assert.ok(output.hookSpecificOutput.additionalContext.includes('"obsId":"shared-observation"'));
      assert.ok(!output.hookSpecificOutput.additionalContext.includes(projectA));
      assert.equal(calls.filter(row => row.path === "/agentmemory/sessions" && row.project === "*").length, 1);
      assert.ok(calls.some(row => row.path === "/agentmemory/search" && row.project === projectB));
      assert.ok(calls.some(row => row.action === "capture-source" && row.project === projectB));
      assert.ok(!calls.some(row => row.project === projectA || row.path === "/agentmemory/observe"));
    });

    await t.test("unknown or mismatched owner starts neither recall nor capture under cwd", async () => {
      for (mode of ["owner-unavailable", "owner-mismatch", "owner-duplicate", "owner-total"]) {
        const start = requests.length;
        await assert.rejects(submitPrompt());
        const calls = requests.slice(start);
        assert.ok(calls.some(row => row.path === "/agentmemory/sessions" && row.project === "*"));
        assert.ok(!calls.some(row => ["/agentmemory/search", "/agentmemory/smart-search", "/agentmemory/observe", "/agentmemory/session/start"].includes(row.path)));
      }
    });

    await t.test("late native ownership never emits provisional cwd evidence", async () => {
      for (mode of ["late-owner", "late-missing"]) {
        const start = requests.length;
        const output = await submitPrompt();
        const calls = requests.slice(start);
        const context = output.hookSpecificOutput.additionalContext;
        assert.ok(context.includes('status="unavailable"'));
        assert.ok(!context.includes(projectA) && !context.includes("shared-observation"));
        assert.equal(calls.filter(row => row.path === "/agentmemory/sessions" && row.project === "*").length, 2);
        const afterRegistration = calls.slice(calls.findIndex(row => row.path === "/agentmemory/observe") + 1);
        assert.ok(!afterRegistration.some(row => row.project === projectA));
        const targets = calls.filter(row => row.action === "capture-source").map(row => row.project);
        assert.deepEqual(targets, mode === "late-owner" ? [projectB] : []);
      }
    });

    await t.test("successful native capture scopes graph, curation, bypass and Stop to the owner", async () => {
      mode = "owner-success";
      const event = { session_id: "shared-session", turn_id: "synthetic-turn", cwd: join(root, projectA) };
      let start = requests.length;
      const output = await submitPrompt();
      let calls = requests.slice(start);
      assert.ok(output.hookSpecificOutput.additionalContext.includes(`project="${projectB}"`));
      for (const path of ["/agentmemory/graph/query", "/agentmemory/memories", "/agentmemory/lessons"])
        assert.ok(calls.some(row => row.path === path && row.project === projectB), path);
      assert.ok(!calls.some(row => row.project === projectA));
      start = requests.length;
      const bypassed = await submitPrompt("stop");
      assert.ok(bypassed.hookSpecificOutput.additionalContext.includes('status="bypassed"'));
      assert.ok(!requests.slice(start).some(row => row.path === "/agentmemory/search" || row.project === projectA));
      for (mode of ["owner-success", "late-stop", "owner-unavailable"]) {
        start = requests.length;
        const stop = product.handleTurn({ ...event, last_assistant_message: "synthetic final" }, "Stop");
        if (mode === "owner-unavailable") await assert.rejects(stop);
        else await stop;
        calls = requests.slice(start);
        assert.deepEqual(calls.filter(row => row.action === "capture-source").map(row => row.project),
          mode === "owner-unavailable" ? [] : [projectB]);
      }
    });

    await t.test("internal prompt exclusion uses the session owner's cwd and project", async () => {
      mode = "owner-success";
      const start = requests.length;
      await product.handleTurn({ session_id: "shared-session", turn_id: "synthetic-turn", cwd: join(root, projectA),
        prompt: "This is an app-generated request for a suggested next user message. The user did not write this message." }, "UserPromptSubmit");
      const calls = requests.slice(start);
      const exclusions = calls.filter(row => row.path === "/agentmemory/session/exclude");
      assert.deepEqual(exclusions.map(row => [row.project, row.cwd]), [[projectB, join(root, projectB)]]);
      assert.ok(!calls.some(row => row.path === "/agentmemory/search" || row.project === projectA));
    });

    await t.test("failed lookup after success never reuses earlier originals or reports no-match", async () => {
      mode = "unavailable";
      const result = await recall(projectA);
      assert.equal(result.status, "unavailable");
      assert.equal(result.context, null);
    });

    await t.test("real loopback response timeout is unavailable and aborts its owned request", async () => {
      mode = "timeout";
      const result = await recall(projectA);
      assert.equal(result.status, "unavailable");
      assert.equal(result.context, null);
      await new Promise(done => setTimeout(done, 30));
      assert.ok(aborted.includes("search"));
    });
  } finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    for (const key of keys) saved[key] === undefined ? delete process.env[key] : process.env[key] = saved[key];
    writeFileSync(join(scratch, "synthetic-contracts-trace.json"), JSON.stringify({
      started, completed: new Date().toISOString(), pid: process.pid, parentPid: process.ppid,
      executable: process.execPath, argv: process.argv, loopbackOnly: true, childProcessesStarted: 0,
      optionalLiveIntegration: "NOT_RUN gate=0", optionalLiveCuration: "NOT_RUN gate=0", requests, aborted,
    }, null, 2));
    rmSync(root, { recursive: true, force: true });
  }
});
