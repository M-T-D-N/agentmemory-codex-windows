import { getSearchIndex } from "../src/functions/search.js";
import { archiveTargetAddress } from "../src/functions/archive.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerApiTriggers } from "../src/triggers/api.js";
import { mockKV } from "./helpers/mocks.js";

type Handler = (data: unknown) => Promise<unknown>;
const readContext = vi.fn(async () => ({ context: "", blocks: 0, tokens: 0 }));

function apiSdk() {
  const functions = new Map<string, Handler>();
  const downstream: Array<{ functionId: string; payload: unknown }> = [];
  return {
    downstream,
    registerFunction: (idOrOpts: string | { id: string }, handler: Handler) => {
      functions.set(typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id, handler);
    },
    registerTrigger: vi.fn(),
    trigger: async (
      idOrInput: string | { function_id: string; payload: unknown },
      data?: unknown,
    ) => {
      const functionId =
        typeof idOrInput === "string" ? idOrInput : idOrInput.function_id;
      const payload =
        typeof idOrInput === "string" ? data : idOrInput.payload;
      const handler = functions.get(functionId);
      if (handler) return handler(payload);
      downstream.push({ functionId, payload });
      return { success: true };
    },
  };
}

describe("REST exact-project and provenance boundaries", () => {
  let sdk: ReturnType<typeof apiSdk>;
  let kv: ReturnType<typeof mockKV>;

  beforeEach(() => {
    sdk = apiSdk();
    kv = mockKV();
    readContext.mockClear();
    registerApiTriggers(sdk as never, kv as never, readContext);
  });

  it("whitelists automatic retrieval policy and non-reinforcing exact original expansion", async () => {
    expect(await sdk.trigger("api::search", {body:{query:"rounding",project:"billing",retrievalPolicy:"automatic",arbitrary:"drop"}})).toMatchObject({status_code:200});
    expect(sdk.downstream.at(-1)).toMatchObject({payload:{retrievalPolicy:"automatic"}});
    expect(sdk.downstream.at(-1)?.payload).not.toHaveProperty("arbitrary");
    expect(await sdk.trigger("api::search", {body:{query:"rounding",project:"billing",retrievalPolicy:"unbounded"}})).toMatchObject({status_code:400});
    expect(await sdk.trigger("api::smart-search", {body:{project:"billing",expandIds:[{obsId:"obs",sessionId:"session"}],exactExpansion:true,trackAccess:false}})).toMatchObject({status_code:200});
    expect(sdk.downstream.at(-1)).toMatchObject({payload:{exactExpansion:true,trackAccess:false,project:"billing"}});
    expect(await sdk.trigger("api::smart-search", {body:{project:"billing",expandIds:["obs"],trackAccess:"false"}})).toMatchObject({status_code:400});
  });

  it("forwards explicit source-kind selection and rejects an invalid selector before search", async () => {
    expect(await sdk.trigger("api::search", { body: { query: "rounding", project: "*", sourceKind: "user", searchMode: "keyword" } })).toMatchObject({ status_code: 200 });
    expect(sdk.downstream.at(-1)).toMatchObject({ functionId: "mem::search", payload: { sourceKind: "user", project: "*", searchMode: "keyword" } });
    const count = sdk.downstream.length;
    expect(await sdk.trigger("api::search", { body: { query: "rounding", project: "*", sourceKind: "other" } })).toMatchObject({ status_code: 400 });
    expect(await sdk.trigger("api::search", { body: { query: "rounding", project: "*", searchMode: "other" } })).toMatchObject({ status_code: 400 });
    expect(sdk.downstream.length).toBe(count);
  });

  it("carries explicit session and observation provenance through REST remember", async () => {
    const sources = [{ sessionId: "source-session", observationIds: ["source-observation"] }];
    expect(await sdk.trigger("api::remember", { body: { project: "project-a", content: "Preserve the decision's original evidence", sources, ignored: "drop" } })).toMatchObject({ status_code: 201 });
    expect(sdk.downstream.at(-1)).toEqual({ functionId: "mem::remember", payload: { project: "project-a", content: "Preserve the decision's original evidence", concepts: [], files: [], sources } });
  });

  it("preserves the official non-reinforcing search option and rejects non-boolean values", async () => {
    const response = await sdk.trigger("api::search", { body: { query: "source", project: "project-a", trackAccess: false } });
    expect(response).toMatchObject({ status_code: 200 });
    expect(sdk.downstream.at(-1)).toMatchObject({ functionId: "mem::search", payload: { project: "project-a", trackAccess: false } });
    const count = sdk.downstream.length;
    expect(await sdk.trigger("api::search", { body: { query: "source", project: "project-a", trackAccess: "false" } })).toMatchObject({ status_code: 400 });
    expect(sdk.downstream).toHaveLength(count);
  });

  it("whitelists timeline payload, forwards zero and offset, and rejects unsafe page inputs", async () => {
    const response = await sdk.trigger("api::timeline", { body: {
      anchor: "needle", project: " project-a ", before: 0, after: 0, offset: 100,
      trackAccess: false, ignored: "must not reach mem::timeline",
    } });
    expect(response).toMatchObject({ status_code: 200 });
    expect(sdk.downstream.at(-1)).toEqual({
      functionId: "mem::timeline",
      payload: { anchor: "needle", project: "project-a", before: 0, after: 0,
        offset: 100, trackAccess: false },
    });
    const count = sdk.downstream.length;
    for (const name of ["before", "after", "offset"]) {
      for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "0", null]) {
        const bad = await sdk.trigger("api::timeline", {
          body: { anchor: "needle", [name]: value },
        });
        expect(bad).toMatchObject({ status_code: 400 });
      }
    }
    expect(await sdk.trigger("api::timeline", {
      body: { anchor: "needle", trackAccess: "false" },
    })).toMatchObject({ status_code: 400 });
    expect(await sdk.trigger("api::timeline", {
      body: { anchor: "needle", project: " " },
    })).toMatchObject({ status_code: 400 });
    expect(sdk.downstream).toHaveLength(count);
    await sdk.trigger("api::timeline", { body: { anchor: "needle", project: "*" } });
    expect(sdk.downstream.at(-1)).toMatchObject({
      functionId: "mem::timeline", payload: { project: "*" },
    });
  });
  it("emits native warnings on aggregate state changes without consuming ordinary health reads", async () => {
    const protectedSdk = apiSdk();
    let source = { status: "attention", captureIssues: 1, sourceUnavailable: 0, consecutiveFailures: 1, lastAttemptAt: "first" };
    const protectedKv = { ...mockKV(), requiresWriteRecovery: () => false };
    registerApiTriggers(protectedSdk as never, protectedKv as never, readContext, "test-secret", undefined, undefined, undefined, () => source);
    const read = () => protectedSdk.trigger("api::liveness", { query_params: { notify: "true" }, headers: { authorization: "Bearer test-secret" } });
    expect(await protectedSdk.trigger("api::liveness", { query_params: { notify: "true" }, headers: {} })).toMatchObject({ status_code: 401 });
    expect(await protectedSdk.trigger("api::liveness", {})).toMatchObject({ body: { nativeCapture: source } });
    expect(await read()).toMatchObject({ body: { notificationChanged: true } });
    source = { ...source, lastAttemptAt: "later", consecutiveFailures: 2 };
    expect(await read()).toMatchObject({ body: { notificationChanged: false } });
    source = { ...source, captureIssues: 2 };
    expect(await read()).toMatchObject({ body: { notificationChanged: true } });
    source = { ...source, sourceUnavailable: 1 };
    expect(await read()).toMatchObject({ body: { notificationChanged: true } });
    expect(await read()).toMatchObject({ body: { notificationChanged: false } });
    source = { ...source, status: "checking", captureIssues: 0, consecutiveFailures: 0 };
    expect(await read()).toMatchObject({ body: { notificationChanged: true } });
    source = { ...source, status: "attention", captureIssues: 1 };
    expect(await read()).toMatchObject({ body: { notificationChanged: true } });
    expect(protectedSdk.downstream).toEqual([]);
  });

  it("calls context directly for REST context and session start", async () => {
    const context = (await sdk.trigger("api::context", {
      body: { sessionId: "session-context", project: "project-a" },
    })) as { status_code: number };
    const start = (await sdk.trigger("api::session::start", {
      body: {
        sessionId: "session-start",
        project: "project-a",
        cwd: "/project-a",
      },
    })) as { status_code: number };

    expect(context.status_code).toBe(200);
    expect(start.status_code).toBe(200);
    expect(readContext).toHaveBeenNthCalledWith(1, {
      sessionId: "session-context",
      project: "project-a",
    });
    expect(readContext).toHaveBeenNthCalledWith(2, {
      sessionId: "session-start",
      project: "project-a",
    });
    expect(sdk.downstream.map(({ functionId }) => functionId)).not.toContain(
      "mem::context",
    );
  });

  it("fails closed when session end targets an unknown session", async () => {
    const response = (await sdk.trigger("api::session::end", {
      body: { sessionId: "missing-session" },
    })) as { status_code: number; body: unknown };

    expect(response).toEqual({
      status_code: 200,
      body: { success: true, skipped: true, reason: "session_missing_or_incomplete" },
    });
    await expect(kv.get("mem:sessions", "missing-session")).resolves.toBeNull();
    expect(sdk.downstream).toEqual([]);
  });

  it("completes an existing session before publishing the stop lifecycle", async () => {
    await kv.set("mem:sessions", "session-end", {
      id: "session-end",
      project: "project-a",
      cwd: "/project-a",
      startedAt: "2026-01-01T00:00:00.000Z",
      status: "active",
      observationCount: 3,
    });

    const response = (await sdk.trigger("api::session::end", {
      body: { sessionId: "session-end" },
    })) as { status_code: number; body: unknown };

    expect(response).toEqual({ status_code: 200, body: { success: true, ended: true } });
    expect(await kv.get<Record<string, unknown>>("mem:sessions", "session-end"))
      .toMatchObject({ status: "completed", observationCount: 3 });
    expect(sdk.downstream).toEqual([
      { functionId: "event::session::stopped", payload: { sessionId: "session-end" } },
    ]);
  });

  it.each([
    ["api::search", { body: { query: "memory" } }],
    ["api::smart-search", { body: { query: "memory" } }],
    ["api::lesson-list", { query_params: {} }],
    ["api::lesson-search", { body: { query: "lesson" } }],
  ])("rejects missing project at %s", async (functionId, request) => {
    const response = (await sdk.trigger(functionId, request)) as {
      status_code: number;
    };
    expect(response.status_code).toBe(400);
    expect(sdk.downstream).toEqual([]);
  });

  it("forwards exact project and deliberate wildcard reads", async () => {
    await sdk.trigger("api::search", {
      body: { query: "memory", project: "project-a" },
    });
    await sdk.trigger("api::lesson-search", {
      body: { query: "lesson", project: "*", limit: 3 },
    });
    expect(sdk.downstream).toEqual([
      expect.objectContaining({
        functionId: "mem::search",
        payload: expect.objectContaining({ project: "project-a" }),
      }),
      expect.objectContaining({
        functionId: "mem::lesson-recall",
        payload: expect.objectContaining({ project: "*", limit: 3 }),
      }),
    ]);
  });

  it("forwards only the exact physical graph purge contract", async () => {
    const response = (await sdk.trigger("api::graph-project-purge", {
      body: {
        project: "project-a",
        nodeIds: ["gn_a"],
        edgeIds: ["ge_a"],
        reason: "replace stale graph",
        force: true,
      },
      headers: {},
    })) as { status_code: number };

    expect(response.status_code).toBe(200);
    expect(sdk.downstream).toEqual([
      {
        functionId: "mem::graph-project-purge",
        payload: {
          project: "project-a",
          nodeIds: ["gn_a"],
          edgeIds: ["ge_a"],
          reason: "replace stale graph",
        },
      },
    ]);
  });

  it.each(["retire", "restore"])("forwards graph lifecycle action %s", async (action) => {
    await sdk.trigger("api::graph-provenance-reconcile", { body: {
      action, project: "project-a", reason: "review", dryRun: true,
      targets: [{ kind: "edge", id: "ge_a", expectedUpdatedAt: "version", sources: [{ sessionId: "s", observationIds: ["obs_a"] }] }],
    }, headers: {} });
    expect(sdk.downstream[0]).toMatchObject({ payload: { action } });
  });

  it("whitelists exact graph provenance correction targets", async () => {
    const response = (await sdk.trigger("api::graph-provenance-reconcile", {
      body: {
        project: "project-a",
        targets: [
          {
            kind: "node",
            id: "gn_a",
            sources: [
              {
                sessionId: "session-a",
                observationIds: ["obs-a"],
                injected: true,
              },
            ],
            expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
            force: true,
          },
        ],
        reason: "remove unrelated source",
        dryRun: true,
        force: true,
      },
      headers: {},
    })) as { status_code: number };

    expect(response.status_code).toBe(200);
    expect(sdk.downstream).toEqual([
      {
        functionId: "mem::graph-provenance-reconcile",
        payload: {
          project: "project-a",
          targets: [
            {
              kind: "node",
              id: "gn_a",
              sources: [
                { sessionId: "session-a", observationIds: ["obs-a"] },
              ],
              expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
          reason: "remove unrelated source",
          dryRun: true,
        },
      },
    ]);
  });

  it("rejects malformed or unauthenticated graph provenance correction", async () => {
    const malformed = (await sdk.trigger("api::graph-provenance-reconcile", {
      body: {
        project: "project-a",
        targets: [{ kind: "node", id: "gn_a", sources: "obs-a" }],
        reason: "bad target",
      },
      headers: {},
    })) as { status_code: number };
    expect(malformed.status_code).toBe(400);
    expect(sdk.downstream).toEqual([]);

    const protectedSdk = apiSdk();
    registerApiTriggers(protectedSdk as never, mockKV() as never, readContext, "test-secret");
    const unauthorized = (await protectedSdk.trigger(
      "api::graph-provenance-reconcile",
      {
        body: {
          project: "project-a",
          targets: [
            {
              kind: "node",
              id: "gn_a",
              sources: [
                { sessionId: "session-a", observationIds: ["obs-a"] },
              ],
            },
          ],
          reason: "remove unrelated source",
        },
        headers: {},
      },
    )) as { status_code: number };
    expect(unauthorized.status_code).toBe(401);
    expect(protectedSdk.downstream).toEqual([]);
  });

  it("rejects incomplete or unauthenticated physical graph purge requests", async () => {
    const incomplete = (await sdk.trigger("api::graph-project-purge", {
      body: { project: "project-a", reason: "missing inventories" },
      headers: {},
    })) as { status_code: number };
    expect(incomplete.status_code).toBe(400);
    expect(sdk.downstream).toEqual([]);

    const protectedSdk = apiSdk();
    registerApiTriggers(
      protectedSdk as never,
      mockKV() as never,
      readContext,
      "test-secret",
    );
    const unauthorized = (await protectedSdk.trigger("api::graph-project-purge", {
      body: {
        project: "project-a",
        nodeIds: [],
        edgeIds: [],
        reason: "replace stale graph",
      },
      headers: {},
    })) as { status_code: number };
    expect(unauthorized.status_code).toBe(401);
    expect(protectedSdk.downstream).toEqual([]);
  });

  it.each([
    { sourceIds: "obs_1" },
    { sources: { sessionId: "ses_1", observationIds: ["obs_1"] } },
  ])("rejects malformed lesson provenance without dispatch", async (malformed) => {
    const response = (await sdk.trigger("api::lesson-save", {
      body: { content: "verified lesson", project: "project-a", ...malformed },
    })) as { status_code: number };
    expect(response.status_code).toBe(400);
    expect(sdk.downstream).toEqual([]);
  });

  it("paginates exact-project visible sessions and observations", async () => {
    await kv.set("mem:sessions", "s1", {
      id: "s1",
      project: "project-a",
      cwd: "/a",
      startedAt: "2026-01-01T00:00:00Z",
      status: "completed",
      observationCount: 2,
    });
    await kv.set("mem:sessions", "s2", {
      id: "s2",
      project: "project-b",
      cwd: "/b",
      startedAt: "2026-01-02T00:00:00Z",
      status: "completed",
      observationCount: 0,
    });
    await kv.set("mem:sessions", "s3", {
      id: "s3",
      project: "project-a",
      cwd: "/a",
      startedAt: "2026-01-03T00:00:00Z",
      status: "completed",
      observationCount: 0,
      captureExcluded: true,
    });
    await kv.set("mem:obs:s1", "o1", {
      id: "o1",
      sessionId: "s1",
      timestamp: "2026-01-01T00:01:00Z",
      type: "conversation",
      title: "prompt_submit",
      facts: [],
      narrative: "normal user prompt",
      concepts: [],
      files: [],
      importance: 5,
    });
    await kv.set("mem:obs:s1", "o2", {
      id: "o2",
      sessionId: "s1",
      timestamp: "2026-01-01T00:02:00Z",
      type: "other",
      title: "assistant_response",
      facts: [],
      narrative: '<x source="ambient-ui-state">internal</x>',
      concepts: [],
      files: [],
      importance: 1,
    });

    const sessions = (await sdk.trigger("api::sessions", {
      query_params: { project: "project-a", limit: "1", offset: "0" },
    })) as { status_code: number; body: { sessions: Array<{ id: string }>; total: number } };
    expect(sessions.status_code).toBe(200);
    expect(sessions.body.total).toBe(1);
    expect(sessions.body.sessions.map((session) => session.id)).toEqual(["s1"]);

    const sessionsWithExcluded = (await sdk.trigger("api::sessions", {
      query_params: {
        project: "project-a",
        sessionId: "s3",
        includeExcluded: "true",
        limit: "1",
      },
    })) as {
      status_code: number;
      body: { sessions: Array<{ id: string }>; total: number };
    };
    expect(sessionsWithExcluded.status_code).toBe(200);
    expect(sessionsWithExcluded.body.total).toBe(1);
    expect(sessionsWithExcluded.body.sessions.map((session) => session.id)).toEqual([
      "s3",
    ]);

    const wildcardWithExcluded = (await sdk.trigger("api::sessions", {
      query_params: { project: "*", includeExcluded: "true" },
    })) as { status_code: number };
    expect(wildcardWithExcluded.status_code).toBe(400);

    const missingSessionIdWithExcluded = (await sdk.trigger("api::sessions", {
      query_params: { project: "project-a", includeExcluded: "true" },
    })) as { status_code: number };
    expect(missingSessionIdWithExcluded.status_code).toBe(400);

    const observations = (await sdk.trigger("api::observations", {
      query_params: { sessionId: "s1", project: "project-a", limit: "10" },
    })) as { status_code: number; body: { observations: Array<{ id: string }>; total: number } };
    expect(observations.status_code).toBe(200);
    expect(observations.body.total).toBe(1);
    expect(observations.body.observations.map((observation) => observation.id)).toEqual(["o1"]);
  });

  it("keeps legacy rows with missing sort timestamps readable", async () => {
    await kv.set("mem:sessions", "legacy-session", {
      id: "legacy-session",
      project: "project-a",
      cwd: "/a",
      status: "completed",
      observationCount: 1,
    } as never);
    await kv.set("mem:obs:legacy-session", "legacy-observation", {
      id: "legacy-observation",
      sessionId: "legacy-session",
      type: "conversation",
      title: "prompt_submit",
      facts: [],
      narrative: "legacy normal user prompt",
      concepts: [],
      files: [],
      importance: 5,
    } as never);

    const sessions = (await sdk.trigger("api::sessions", {
      query_params: { project: "project-a" },
    })) as { status_code: number; body: { sessions: Array<{ id: string }> } };
    const observations = (await sdk.trigger("api::observations", {
      query_params: { sessionId: "legacy-session", project: "project-a" },
    })) as { status_code: number; body: { observations: Array<{ id: string }> } };

    expect(sessions.status_code).toBe(200);
    expect(sessions.body.sessions.map((session) => session.id)).toEqual(["legacy-session"]);
    expect(observations.status_code).toBe(200);
    expect(observations.body.observations.map((observation) => observation.id)).toEqual([
      "legacy-observation",
    ]);
  });

  it("keeps excluded sessions out of commit views and graph derivation", async () => {
    const baseSession = {
      project: "project-a",
      cwd: "/a",
      startedAt: "2026-01-01T00:00:00Z",
      status: "completed",
      observationCount: 1,
    };
    await kv.set("mem:sessions", "visible-session", {
      ...baseSession,
      id: "visible-session",
    });
    await kv.set("mem:sessions", "internal-session", {
      ...baseSession,
      id: "internal-session",
      captureExcluded: true,
    });
    await kv.set("mem:commits", "abc123", {
      sha: "abc123",
      sessionIds: ["visible-session", "internal-session"],
      linkedAt: "2026-01-01T00:10:00Z",
    });
    const baseObservation = {
      timestamp: "2026-01-01T00:01:00Z",
      type: "discovery",
      facts: [],
      concepts: [],
      files: [],
      importance: 5,
    };
    await kv.set("mem:obs:visible-session", "visible-observation", {
      ...baseObservation,
      id: "visible-observation",
      sessionId: "visible-session",
      title: "visible observation",
      narrative: "visible",
    });
    await kv.set("mem:obs:internal-session", "internal-observation", {
      ...baseObservation,
      id: "internal-observation",
      sessionId: "internal-session",
      title: "internal observation",
      narrative: "internal",
    });

    const lookup = (await sdk.trigger("api::session::by-commit", {
      query_params: { sha: "abc123" },
    })) as {
      body: {
        commit: { sessionIds: string[] };
        sessions: Array<{ id: string }>;
      };
    };
    const commits = (await sdk.trigger("api::commits", {
      query_params: {},
    })) as { body: { commits: Array<{ sessionIds: string[] }> } };
    const graphBuild = (await sdk.trigger("api::graph-build", {
      body: { batchSize: 25 },
    })) as { body: { sessions: number; batches: number } };

    expect(lookup.body.commit.sessionIds).toEqual(["visible-session"]);
    expect(lookup.body.sessions.map((session) => session.id)).toEqual([
      "visible-session",
    ]);
    expect(commits.body.commits[0].sessionIds).toEqual(["visible-session"]);
    expect(graphBuild.body.sessions).toBe(1);
    expect(graphBuild.body.batches).toBe(1);
    expect(sdk.downstream).toEqual([
      {
        functionId: "mem::graph-extract",
        payload: {
          project: "project-a",
          sessionId: "visible-session",
          observations: [expect.objectContaining({ id: "visible-observation" })],
        },
      },
    ]);
  });

  it("does not let an internal prompt exclude a session that already has normal capture", async () => {
    await kv.set("mem:sessions", "session-excluded", {
      id: "session-excluded",
      project: "project-a",
      cwd: "/a",
      startedAt: "2026-01-01T00:00:00Z",
      status: "active",
      observationCount: 7,
      codexCaptureTurnId: "accepted-turn",
    });

    const response = (await sdk.trigger("api::session::exclude", {
      body: {
        sessionId: "session-excluded",
        project: "project-a",
        cwd: "/a",
        reason: "codex_internal_prompt",
        turnId: "unrelated-internal-turn",
      },
    })) as { status_code: number; body: { success: boolean } };
    const session = await kv.get<Record<string, unknown>>(
      "mem:sessions",
      "session-excluded",
    );
    const auditRows = await kv.list<Record<string, unknown>>(`mem:audit:${new Date().toISOString().slice(0, 7)}`);

    expect(response.status_code).toBe(200);
    expect(response.body.success).toBe(true);
    expect(session).toMatchObject({
      status: "active",
      observationCount: 7,
    });
    expect(session?.captureExcluded).toBeUndefined();
    expect(auditRows).toEqual([]);
    expect(response.body).toMatchObject({
      preservedActiveSession: true,
    });
  });

  it("excludes an exact owned session before any normal capture", async () => {
    await kv.set("mem:sessions", "session-internal-only", {
      id: "session-internal-only",
      project: "project-a",
      cwd: "/a",
      startedAt: "2026-01-01T00:00:00Z",
      status: "active",
      observationCount: 0,
    });

    const response = (await sdk.trigger("api::session::exclude", {
      body: {
        sessionId: "session-internal-only",
        project: "project-a",
        cwd: "/a",
        reason: `codex_internal_${"x".repeat(200)}`,
      },
    })) as { status_code: number; body: { success: boolean } };
    const session = await kv.get<Record<string, unknown>>(
      "mem:sessions",
      "session-internal-only",
    );
    const auditRows = await kv.list<Record<string, unknown>>(`mem:audit:${new Date().toISOString().slice(0, 7)}`);

    expect(response.status_code).toBe(200);
    expect(response.body.success).toBe(true);
    expect(session).toMatchObject({ captureExcluded: true });
    expect(String(session?.captureExclusionReason)).toHaveLength(128);
    expect(auditRows).toEqual([
      expect.objectContaining({
        operation: "session_exclude",
        functionId: "api::session::exclude",
        targetIds: ["session-internal-only"],
      }),
    ]);
  });

  it("rejects unauthenticated session exclusion when an API secret is configured", async () => {
    const protectedSdk = apiSdk();
    const protectedKv = mockKV();
    registerApiTriggers(
      protectedSdk as never,
      protectedKv as never,
      readContext,
      "test-secret",
    );
    await protectedKv.set("mem:sessions", "session-protected", {
      id: "session-protected",
      project: "project-a",
      cwd: "/a",
      startedAt: "2026-01-01T00:00:00Z",
      status: "active",
      observationCount: 0,
    });

    const middlewareResponse = (await protectedSdk.trigger(
      "middleware::api-auth",
      { request: { headers: {} } },
    )) as { action: string; response: { status_code: number } };
    const session = await protectedKv.get<Record<string, unknown>>(
      "mem:sessions",
      "session-protected",
    );
    const excludeTrigger = protectedSdk.registerTrigger.mock.calls
      .map(([trigger]) => trigger as {
        function_id?: string;
        config?: { middleware_function_ids?: string[] };
      })
      .find((trigger) => trigger.function_id === "api::session::exclude");

    expect(middlewareResponse).toMatchObject({
      action: "respond",
      response: { status_code: 401 },
    });
    expect(excludeTrigger?.config?.middleware_function_ids).toEqual([
      "middleware::api-auth",
    ]);
    expect(session?.captureExcluded).toBeUndefined();
  });

  it.each([
    ["missing", { sessionId: "unknown", project: "project-a", cwd: "/a", reason: "internal" }, 404],
    ["project mismatch", { sessionId: "session-owned", project: "project-b", cwd: "/a", reason: "internal" }, 409],
    ["cwd mismatch", { sessionId: "session-owned", project: "project-a", cwd: "/b", reason: "internal" }, 409],
  ])("rejects session exclusion for %s", async (_case, body, statusCode) => {
    await kv.set("mem:sessions", "session-owned", {
      id: "session-owned",
      project: "project-a",
      cwd: "/a",
      startedAt: "2026-01-01T00:00:00Z",
      status: "active",
      observationCount: 0,
    });

    const response = (await sdk.trigger("api::session::exclude", { body })) as {
      status_code: number;
    };
    const session = await kv.get<Record<string, unknown>>("mem:sessions", "session-owned");

    expect(response.status_code).toBe(statusCode);
    expect(session?.captureExcluded).toBeUndefined();
  });
  it("routes validated upstream event IDs through capture and rejects invalid IDs", async () => {
    let captured: unknown;
    sdk.registerFunction("mem::capture", async payload => {
      captured = payload;
      return { status: "accepted", state: "completed", eventId: "ev_fixture_030", observationId: "obs_capture", attempts: 1 };
    });
    const payload = { hookType: "post_tool_use", sessionId: "capture-session", project: "billing", cwd: "/repo", timestamp: "2026-01-01T00:00:00Z", data: { toolName: "Read" } };
    expect(await sdk.trigger("api::observe", { body: { ...payload, eventId: "ev_fixture_030", arbitrary: "drop" } }))
      .toMatchObject({ status_code: 201, body: { status: "accepted", eventId: "ev_fixture_030" } });
    expect(captured).toEqual({ payload, eventId: "ev_fixture_030" });
    captured = undefined;
    expect(await sdk.trigger("api::observe", { body: { ...payload, eventId: "bad id" } })).toMatchObject({ status_code: 400 });
    expect(captured).toBeUndefined();
  });

  it("locates observations only within project, agent, archive and exclusion boundaries", async () => {
    const ids = ["visible", "wrong-project", "wrong-agent", "archived", "excluded"];
    for (const id of ids) {
      await kv.set("mem:sessions", "session-" + id, {
        id: "session-" + id, project: id === "wrong-project" ? "other" : "billing",
        cwd: "/repo", startedAt: "2026-01-01T00:00:00Z", status: "active", observationCount: 1,
        agentId: id === "wrong-agent" ? "agent-b" : "agent-a",
        ...(id === "excluded" ? { captureExcluded: true } : {}),
      });
      await kv.set("mem:obs:session-" + id, id, {
        id, sessionId: "session-" + id, timestamp: "2026-01-01T00:00:00Z",
        type: "discovery", title: "ordinary observation", narrative: "normal content",
        facts: [], concepts: [], files: [], importance: 3, agentId: "agent-a",
      });
    }
    const target = { kind: "observation" as const, id: "archived", sessionId: "session-archived" };
    const address = archiveTargetAddress(target);
    await kv.set("mem:archive:states", address.key, {
      version: 1, id: address.key, target, project: "billing", state: "archived", revision: 1,
      changedAt: "2026-01-01T00:00:00Z", reason: "test archive", auditId: "audit-fixture",
      targetDigest: "a".repeat(64),
    });
    const spy = vi.spyOn(getSearchIndex(), "sessionOf").mockImplementation(id => "session-" + id);
    try {
      expect(await sdk.trigger("api::observations-locate", { query_params: { ids: ids.join(","), project: "billing", agentId: "agent-a" } }))
        .toEqual({ status_code: 200, body: { sessions: { visible: "session-visible" } } });
      expect(await sdk.trigger("api::observations-locate", { query_params: { ids: "visible" } })).toMatchObject({ status_code: 400 });
    } finally { spy.mockRestore(); }
  });

});
