import { listenForFetch } from "./helpers/http-port.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

let server: Server;
let port: number;
const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
let observeDelayMs = 0;

function runHook(
  payload: Record<string, unknown>,
  scriptName = "session-end.mjs",
  extraEnv: Record<string, string> = {},
): Promise<number> {
  const name = basename(scriptName);
  const scripts = process.env.AGENTMEMORY_HOOK_TEST_DIR ?? join("plugin", "scripts");
  const script = resolve(scripts, name);
  if (!existsSync(script)) throw new Error("Build the hook fixture before testing: " + script);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      env: { ...process.env, AGENTMEMORY_URL: `http://127.0.0.1:${port}`, ...extraEnv },
    });
    child.on("exit", (code) => resolve(code ?? 1));
    child.once("error", reject);
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

describe("session-end transcript prompt backfill", () => {
  let dir: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "am-transcript-"));
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try {
          posts.push({ path: req.url ?? "", body: JSON.parse(body || "{}") });
        } catch {
          posts.push({ path: req.url ?? "", body: {} });
        }
        setTimeout(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("{}");
        }, (req.url ?? "").includes("/observe") ? observeDelayMs : 0);
      });
    });
    await listenForFetch(server);
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("posts each user_query from a Cursor transcript before session end", async () => {
    posts.length = 0;
    const transcript = join(dir, "t1.jsonl");
    writeFileSync(
      transcript,
      [
        JSON.stringify({
          role: "user",
          message: {
            content: [
              {
                type: "text",
                text: "<timestamp>Sunday</timestamp>\n<user_query>\nfirst prompt here\n</user_query>",
              },
            ],
          },
        }),
        JSON.stringify({
          role: "assistant",
          message: { content: [{ type: "text", text: "answer" }] },
        }),
        JSON.stringify({
          role: "user",
          message: {
            content: [{ type: "text", text: "bare second prompt" }],
          },
        }),
        "",
      ].join("\n"),
    );

    const code = await runHook({
      session_id: "ses_t1",
      hook_event_name: "sessionEnd",
      workspace_roots: ["/tmp"],
      reason: "completed",
      transcript_path: transcript,
    });
    expect(code).toBe(0);

    const observes = posts.filter((p) => p.path.includes("/observe"));
    expect(observes.map((p) => (p.body.data as { prompt: string }).prompt)).toEqual([
      "first prompt here",
      "bare second prompt",
    ]);
    for (const p of observes) {
      expect(p.body.hookType).toBe("prompt_submit");
      expect(p.body.sessionId).toBe("ses_t1");
      expect((p.body.data as { backfill?: unknown }).backfill).toBe(true);
    }
    const endIndex = posts.findIndex((p) => p.path.includes("/session/end"));
    expect(endIndex).toBeGreaterThanOrEqual(0);
    for (let i = 0; i < posts.length; i++) {
      if (posts[i].path.includes("/observe")) expect(i).toBeLessThan(endIndex);
    }
  });

  it("hands the work to a detached worker so the hook exits inside the 1.5 s SessionEnd budget", async () => {
    posts.length = 0;
    const transcript = join(dir, "handoff.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "user", message: { role: "user", content: "handoff prompt" } }) + "\n");
    observeDelayMs = 2500;
    const started = Date.now();
    const code = await runHook({ session_id: "ses_handoff", hook_event_name: "SessionEnd", transcript_path: transcript });
    expect(code).toBe(0);
    expect(Date.now() - started).toBeLessThan(1500);
    const deadline = Date.now() + 10_000;
    while (!posts.some((p) => p.path.includes("/session/end")) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    observeDelayMs = 0;
    const prompts = posts.filter((p) => p.path.includes("/observe")).map((p) => (p.body.data as { prompt: string }).prompt);
    expect(prompts).toEqual(["handoff prompt"]);
    const end = posts.find((p) => p.path.includes("/session/end"));
    expect(end?.body).toMatchObject({ sessionId: "ses_handoff", final: true });
  }, 20_000);

  it("runs the Claude Code SessionEnd work inline inside the detached worker", async () => {
    posts.length = 0;
    const transcript = join(dir, "worker.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "user", message: { role: "user", content: "worker prompt" } }) + "\n");
    const code = await runHook(
      { session_id: "ses_worker", hook_event_name: "SessionEnd", transcript_path: transcript },
      undefined,
      { AGENTMEMORY_SESSION_END_WORKER: "1" },
    );
    expect(code).toBe(0);
    expect(posts.filter((p) => p.path.includes("/observe")).map((p) => (p.body.data as { prompt: string }).prompt)).toEqual(["worker prompt"]);
    expect(posts.some((p) => p.path.includes("/session/end"))).toBe(true);
  });

  it("posts prompts from a Claude Code transcript, skipping tool results", async () => {
    posts.length = 0;
    const transcript = join(dir, "t-cc.jsonl");
    writeFileSync(
      transcript,
      [
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "bare claude code prompt" },
        }),
        JSON.stringify({
          message: { role: "user", content: "nested role only" },
        }),
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "answer" }] },
        }),
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                content: [{ type: "text", text: "tool output, not a prompt" }],
              },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "follow-up after the tool" },
        }),
        JSON.stringify({
          type: "user",
          isSidechain: true,
          message: { role: "user", content: "subagent instruction" },
        }),
        "",
      ].join("\n"),
    );

    const code = await runHook({
      session_id: "ses_cc",
      hook_event_name: "sessionEnd",
      reason: "completed",
      transcript_path: transcript,
    });
    expect(code).toBe(0);

    const observes = posts.filter((p) => p.path.includes("/observe"));
    expect(observes.map((p) => (p.body.data as { prompt: string }).prompt)).toEqual([
      "bare claude code prompt",
      "nested role only",
      "follow-up after the tool",
    ]);
  });

  it("skips Claude Code records the user did not type", async () => {
    posts.length = 0;
    const transcript = join(dir, "t-cc-harness.jsonl");
    const userLine = (content: string, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ type: "user", ...extra, message: { role: "user", content } });
    writeFileSync(
      transcript,
      [
        userLine("typed by the user"),
        userLine("Base directory for this skill: /tmp/skill", { isMeta: true }),
        userLine("This session is being continued from a previous conversation.", {
          isCompactSummary: true,
        }),
        userLine("<command-name>/clear</command-name>"),
        userLine("<command-message>review</command-message>"),
        userLine("<local-command-stdout>done</local-command-stdout>"),
        userLine("<local-command-caveat>Caveat: generated locally</local-command-caveat>"),
        userLine("<task-notification><task-id>b1</task-id></task-notification>"),
        userLine("<system-reminder>context</system-reminder>"),
        userLine("<ci-monitor-event>build passed</ci-monitor-event>"),
        userLine("[Request interrupted by user]"),
        userLine("<bash-input>export API_TOKEN=secret && ls</bash-input>"),
        userLine("<bash-stdout>file.txt</bash-stdout><bash-stderr></bash-stderr>"),
        userLine("<bash-stderr>ls: no such file</bash-stderr>"),
        userLine('<cross-session-message from="other-session">status?</cross-session-message>'),
        userLine('<scheduled-task name="daily-check">run the check</scheduled-task>'),
        "",
      ].join("\n"),
    );

    await runHook({
      session_id: "ses_cc_harness",
      hook_event_name: "sessionEnd",
      reason: "completed",
      transcript_path: transcript,
    });

    const observes = posts.filter((p) => p.path.includes("/observe"));
    expect(observes.map((p) => (p.body.data as { prompt: string }).prompt)).toEqual([
      "typed by the user",
    ]);
  });

  it("gives a backfilled Claude Code prompt the event id of its live capture", async () => {
    posts.length = 0;
    const transcript = join(dir, "t-cc-live.jsonl");
    writeFileSync(
      transcript,
      [
        JSON.stringify({
          type: "user",
          promptId: "8f1d2c3b-0000-4000-8000-000000000001",
          timestamp: "2026-10-03T10:00:00.000Z",
          message: { role: "user", content: "same prompt twice" },
        }),
        "",
      ].join("\n"),
    );

    await runHook(
      {
        session_id: "ses_cc_live",
        hook_event_name: "UserPromptSubmit",
        prompt: "same prompt twice",
        prompt_id: "8f1d2c3b-0000-4000-8000-000000000001",
        transcript_path: transcript,
      },
      "plugin/scripts/prompt-submit.mjs",
    );
    await runHook({
      session_id: "ses_cc_live",
      hook_event_name: "sessionEnd",
      reason: "completed",
      transcript_path: transcript,
    });

    const observes = posts.filter((p) => p.path.includes("/observe"));
    expect(observes).toHaveLength(2);
    expect(observes[0].body.eventId).toBeTruthy();
    expect(observes[1].body.eventId).toBe(observes[0].body.eventId);
    expect(observes[1].body.timestamp).toBe("2026-10-03T10:00:00.000Z");
  });

  it("caps backfill at 50 prompts even within a single transcript record", async () => {
    posts.length = 0;
    const transcript = join(dir, "t-cap.jsonl");
    const spoolDir = mkdtempSync(join(dir, "cap-spool-"));
    const blocks = Array.from({ length: 60 }, (_, i) => ({
      type: "text",
      text: `<user_query>\nprompt number ${i}\n</user_query>`,
    }));
    writeFileSync(
      transcript,
      JSON.stringify({ role: "user", message: { content: blocks } }) + "\n",
    );

    const code = await runHook({
      session_id: "ses_cap",
      hook_event_name: "sessionEnd",
      reason: "completed",
      transcript_path: transcript,
    }, undefined, { AGENTMEMORY_CAPTURE_SPOOL_DIR: spoolDir });
    expect(code).toBe(0);
    // The mock sends no durable receipt. All 50 must persist even if the HTTP budget expires.
    const records = readdirSync(spoolDir)
      .filter(name => name.startsWith(`local-${port}.`) && name.endsWith(".jsonl"))
      .flatMap(name => readFileSync(join(spoolDir, name), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)));
    const expected = Array.from({ length: 50 }, (_, i) => `prompt number ${i}`);
    expect(records.map(row => row.body.data.prompt).sort()).toEqual([...expected].sort());
    expect(records.every(row => row.body.sessionId === "ses_cap" && row.eventId === row.body.eventId)).toBe(true);
    expect(new Set(records.map(row => row.eventId)).size).toBe(50);
    const observed = posts.filter(p => p.path === "/agentmemory/observe");
    expect(observed.map(p => (p.body.data as { prompt: string }).prompt)).toEqual(expected.slice(0, observed.length));
    expect(posts.at(-1)?.path).toBe("/agentmemory/session/end");
  }, 15_000);

  it("preserves the whole batch before the first delayed observe and ends within one batch timeout", async () => {
    posts.length = 0;
    const directory = mkdtempSync(join(dir, "slow-batch-"));
    const transcript = join(dir, "slow.jsonl");
    const prompts = ["slow first", "slow second", "slow third"];
    writeFileSync(transcript, prompts.map(content => JSON.stringify({ type: "user", message: { content } })).join("\n"));
    observeDelayMs = 6000;
    try {
      const started = Date.now();
      const completion = runHook({ session_id: "ses_slow_batch", hook_event_name: "sessionEnd", transcript_path: transcript },
        "session-end.mjs", { AGENTMEMORY_CAPTURE_SPOOL_DIR: directory });
      const waitUntil = Date.now() + 3000;
      while (!posts.length && Date.now() < waitUntil) await new Promise(resolve => setTimeout(resolve, 10));
      expect(posts.map(row => row.path)).toEqual(["/agentmemory/observe"]);
      const pending = readdirSync(directory).filter(name => name.startsWith(`local-${port}.draining-`) && name.endsWith(".jsonl"))
        .flatMap(name => readFileSync(join(directory, name), "utf8").trim().split("\n").map(line => JSON.parse(line)));
      expect(pending.map(row => row.body.data.prompt).sort()).toEqual(prompts);
      expect(new Set(pending.map(row => row.eventId)).size).toBe(3);
      expect(await completion).toBe(0);
      expect(Date.now() - started).toBeLessThan(5500);
      expect(posts.map(row => row.path)).toEqual(["/agentmemory/observe", "/agentmemory/session/end"]);
    } finally { observeDelayMs = 0; }
  }, 15_000);

  it("keeps the explicit online-only backfill concurrent and creates no spool", async () => {
    posts.length = 0;
    const directory = mkdtempSync(join(dir, "online-batch-"));
    const transcript = join(dir, "online.jsonl");
    const prompts = ["online first", "online second", "online third"];
    writeFileSync(transcript, prompts.map(content => JSON.stringify({ type: "user", message: { content } })).join("\n"));
    observeDelayMs = 1700;
    try {
      expect(await runHook({ session_id: "ses_online_batch", hook_event_name: "sessionEnd", transcript_path: transcript },
        "session-end.mjs", { AGENTMEMORY_CAPTURE_SPOOL: "false", AGENTMEMORY_CAPTURE_SPOOL_DIR: directory })).toBe(0);
      const observed = posts.filter(p => p.path === "/agentmemory/observe");
      expect(observed.map(p => (p.body.data as { prompt: string }).prompt).sort()).toEqual(prompts);
      expect(posts.at(-1)?.path).toBe("/agentmemory/session/end");
      expect(readdirSync(directory)).toEqual([]);
    } finally { observeDelayMs = 0; }
  });

  it("ends the session if the spool is unavailable without claiming a delivery", async () => {
    posts.length = 0;
    const unavailable = join(dir, "not-a-directory");
    writeFileSync(unavailable, "unchanged");
    const transcript = join(dir, "unavailable.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "user", message: { content: "synthetic pending prompt" } }));
    expect(await runHook({ session_id: "ses_spool_unavailable", hook_event_name: "sessionEnd", transcript_path: transcript },
      "session-end.mjs", { AGENTMEMORY_CAPTURE_SPOOL_DIR: unavailable })).toBe(0);
    expect(posts.map(row => row.path)).toEqual(["/agentmemory/session/end"]);
    expect(readFileSync(unavailable, "utf8")).toBe("unchanged");
  });

  it("skips backfill cleanly when transcript_path is absent or unreadable", async () => {
    posts.length = 0;
    expect(
      await runHook({
        session_id: "ses_t2",
        hook_event_name: "sessionEnd",
        reason: "completed",
      }),
    ).toBe(0);
    expect(
      await runHook({
        session_id: "ses_t3",
        hook_event_name: "sessionEnd",
        reason: "completed",
        transcript_path: join(dir, "missing.jsonl"),
      }),
    ).toBe(0);
    expect(posts.filter((p) => p.path.includes("/observe"))).toHaveLength(0);
    expect(
      posts.filter((p) => p.path.includes("/session/end")),
    ).toHaveLength(2);
  });
});
