import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { handleToolCall } from "../src/mcp/standalone.js";
import { registerMcpEndpoints } from "../src/mcp/server.js";
import { resetHandleForTests } from "../src/mcp/rest-proxy.js";


type Payload = Record<string, unknown>;
type McpResponse = { status_code: number; body: Record<string, unknown> };

function captureSdk() {
  const functions = new Map<string, (req: unknown) => Promise<McpResponse>>();
  const payloads: Payload[] = [];
  return {
    registerFunction: (
      id: string | { id: string },
      handler: (req: unknown) => Promise<McpResponse>,
    ) => {
      functions.set(typeof id === "string" ? id : id.id, handler);
    },
    registerTrigger: () => {},
    trigger: async (input: { function_id: string; payload: Payload }): Promise<unknown> => {
      if (input.function_id === "mem::remember") payloads.push(input.payload);
      return { success: true };
    },
    payloads,
    fn: (id: string) => functions.get(id)!,
  };
}

const kvStub = {
  get: async () => null,
  set: async (_s: string, _k: string, d: unknown) => d,
  delete: async () => {},
  list: async () => [],
};

function installFetch(handler: (url: string, init?: RequestInit) => Response) {
  const fn = vi.fn(async (url: string | URL, init?: RequestInit) =>
    handler(url.toString(), init),
  );
  vi.stubGlobal("fetch", fn);
  return fn;
}

async function bridgedMcpCall(
  tool: string,
  args: Payload,
): Promise<Payload | undefined> {
  let sent: Payload | undefined;
  installFetch((url, init) => {
    if (url.endsWith("/agentmemory/livez")) return new Response("ok", { status: 200 });
    if (url.endsWith("/agentmemory/mcp/call")) {
      sent = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({ content: [{ type: "text", text: "{}" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  });
  await handleToolCall(tool, args);
  return sent;
}

async function bridgedOperation(tool: string, args: Payload): Promise<Payload> {
  const body = await bridgedMcpCall(tool, { project: "test-project", ...args });
  expect(body).toBeDefined();
  const sdk = captureSdk();
  let observed: Payload | undefined;
  sdk.trigger = async ({ function_id, payload }) => {
    observed = payload;
    return function_id === "api::sessions"
      ? { status_code: 200, body: { sessions: [] } } : { success: true };
  };
  registerMcpEndpoints(sdk as never, kvStub as never);
  const response = await sdk.fn("mcp::tools::call")({ method: "POST", headers: {}, body });
  expect(response.status_code).toBe(200);
  expect(observed).toBeDefined();
  return observed!;
}

function bridgedRememberBody(args: Payload) { return bridgedOperation("memory_save", args); }
function bridgedSearchBody(args: Payload) { return bridgedOperation("memory_recall", args); }
async function bridgedSessionQuery(args: Payload) {
  return (await bridgedOperation("memory_sessions", args)).query_params as Record<string, string>;
}

describe("MCP bridge proxy forwards agent identity", () => {
  const ORIG_ID = process.env["AGENT_ID"];
  const ORIG_SCOPE = process.env["AGENTMEMORY_AGENT_SCOPE"];

  beforeEach(() => {
    resetHandleForTests();
    vi.stubEnv("AGENTMEMORY_URL", "http://localhost:3111");
    vi.stubEnv("AGENTMEMORY_SECRET", undefined);
    process.env["AGENT_ID"] = "";
    process.env["AGENTMEMORY_AGENT_SCOPE"] = "";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetHandleForTests();
    if (ORIG_ID === undefined) delete process.env["AGENT_ID"];
    else process.env["AGENT_ID"] = ORIG_ID;
    if (ORIG_SCOPE === undefined) delete process.env["AGENTMEMORY_AGENT_SCOPE"];
    else process.env["AGENTMEMORY_AGENT_SCOPE"] = ORIG_SCOPE;
  });

  it("generic proxy lane puts bridge AGENT_ID + scope in the /agentmemory/mcp/call payload", async () => {
    process.env["AGENT_ID"] = "agent-delta";
    process.env["AGENTMEMORY_AGENT_SCOPE"] = "shared";
    const sent = await bridgedMcpCall("memory_lesson_save", {
      title: "Always pin lockfiles",
      content: "...",
    });
    expect(sent).toBeDefined();
    expect(sent!["agentId"]).toBe("agent-delta");
    expect(sent!["agentScope"]).toBe("shared");
    expect(sent!["arguments"]).toEqual({
      title: "Always pin lockfiles",
      content: "...",
    });
  });

  it("generic proxy lane without AGENT_ID sends no identity fields", async () => {
    const sent = await bridgedMcpCall("memory_lesson_save", { title: "t", content: "c" });
    expect(sent).toBeDefined();
    expect(sent!["agentId"]).toBeUndefined();
    expect(sent!["agentScope"]).toBeUndefined();
  });

  it("generic lane keeps an explicit per-call agentId in arguments over the env identity", async () => {
    process.env["AGENT_ID"] = "agent-delta";
    process.env["AGENTMEMORY_AGENT_SCOPE"] = "shared";
    const sent = await bridgedMcpCall("memory_action_create", {
      title: "ship the fix",
      agentId: "agent-gamma",
    });
    expect(sent).toBeDefined();
    expect((sent!["arguments"] as Payload)["agentId"]).toBe("agent-gamma");
    expect(sent!["agentId"]).toBe("agent-delta");
  });

  it("bridged memory_save stamps the bridge AGENT_ID on the REST remember payload", async () => {
    process.env["AGENT_ID"] = "agent-delta";
    process.env["AGENTMEMORY_AGENT_SCOPE"] = "shared";
    const sent = await bridgedRememberBody({ content: "reach the server tagged" });
    expect(sent).toBeDefined();
    expect(sent!["agentId"]).toBeUndefined();
    expect(sent!["callerAgentId"]).toBe("agent-delta");
  });

  it("bridged memory_save keeps an explicit per-call agentId", async () => {
    process.env["AGENT_ID"] = "agent-delta";
    const sent = await bridgedRememberBody({
      content: "explicit identity wins",
      agentId: "agent-gamma",
    });
    expect(sent!["agentId"]).toBe("agent-gamma");
  });

  it("bridged memory_save without AGENT_ID sends no agentId (legacy)", async () => {
    const sent = await bridgedRememberBody({ content: "legacy unscoped" });
    expect(sent).toBeDefined();
    expect(sent!["agentId"]).toBeUndefined();
    expect(sent!["callerAgentId"]).toBeUndefined();
  });

  it("isolated scope scopes bridged recall to the bridge agent", async () => {
    process.env["AGENT_ID"] = "agent-delta";
    process.env["AGENTMEMORY_AGENT_SCOPE"] = "isolated";
    const sent = await bridgedSearchBody({ query: "auth bug" });
    expect(sent!["agentId"]).toBeUndefined();
    expect(sent!["callerAgentId"]).toBe("agent-delta");
  });

  it("a configured AGENT_ID of * is never sent as the explicit wildcard", async () => {
    process.env["AGENT_ID"] = "*";
    process.env["AGENTMEMORY_AGENT_SCOPE"] = "isolated";
    await expect(bridgedMcpCall("memory_recall", { project: "test-project", query: "test" }))
      .rejects.toThrow("AGENT_ID must be an exact owner");
  });

  it("shared scope leaves bridged recall unfiltered like the local lane", async () => {
    process.env["AGENT_ID"] = "agent-delta";
    process.env["AGENTMEMORY_AGENT_SCOPE"] = "shared";
    const sent = await bridgedSearchBody({ query: "auth bug" });
    expect(sent!["agentId"]).toBeUndefined();
  });

  it("server-side mcp::tools::call attributes a proxied shared-scope save", async () => {
    const sdk = captureSdk();
    registerMcpEndpoints(sdk as never, kvStub as never);
    const res = await sdk.fn("mcp::tools::call")({
      headers: {},
      body: {
        name: "memory_save",
        arguments: { project: "test-project", content: "proxied write" },
        agentId: "agent-delta",
        agentScope: "shared",
      },
    });
    expect(res.status_code).toBe(200);
    expect(sdk.payloads[0]!["agentId"]).toBeUndefined();
    expect(sdk.payloads[0]!["callerAgentId"]).toBe("agent-delta");
  });

  it("server-side mcp::tools::call keeps explicit arguments agentId over the proxied identity", async () => {
    const sdk = captureSdk();
    registerMcpEndpoints(sdk as never, kvStub as never);
    const res = await sdk.fn("mcp::tools::call")({
      headers: {},
      body: {
        name: "memory_save",
        arguments: { project: "test-project", content: "explicit wins", agentId: "agent-gamma" },
        agentId: "agent-delta",
        agentScope: "shared",
      },
    });
    expect(res.status_code).toBe(200);
    expect(sdk.payloads[0]!["agentId"]).toBe("agent-gamma");
  });

  it("server-side mcp::tools::call without proxied identity stays legacy (no agentId)", async () => {
    const sdk = captureSdk();
    registerMcpEndpoints(sdk as never, kvStub as never);
    const res = await sdk.fn("mcp::tools::call")({
      headers: {},
      body: { name: "memory_save", arguments: { project: "test-project", content: "legacy" } },
    });
    expect(res.status_code).toBe(200);
    expect(sdk.payloads[0]!["agentId"]).toBeUndefined();
  });

  it("rejects missing, wildcard and oversized isolated bridge owners before reading state", async () => {
    const sdk = captureSdk();
    registerMcpEndpoints(sdk as never, kvStub as never);
    const dispatch = vi.spyOn(sdk, "trigger");
    for (const agentId of [undefined, "*", "x".repeat(513)]) {
      const result = await sdk.fn("mcp::tools::call")({
        method: "POST", headers: {},
        body: { name: "memory_recall", arguments: { project: "test-project", query: "test" }, agentId, agentScope: "isolated" },
      });
      expect(result.status_code).toBe(400);
    }
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("server-side mcp::tools::call scopes proxied recall only under isolated scope", async () => {
    const sdk = captureSdk();
    registerMcpEndpoints(sdk as never, kvStub as never);
    const searches: Payload[] = [];
    sdk.trigger = async (input: { function_id: string; payload: Payload }) => {
      if (input.function_id === "mem::search") searches.push(input.payload);
      return { results: [] };
    };
    const res = await sdk.fn("mcp::tools::call")({
      headers: {},
      body: {
        name: "memory_recall",
        arguments: { project: "test-project", query: "auth bug" },
        agentId: "agent-delta",
        agentScope: "isolated",
      },
    });
    expect(res.status_code).toBe(200);
    expect(searches[0]!["agentId"]).toBeUndefined();
    expect(searches[0]!["callerAgentId"]).toBe("agent-delta");
  });

  it("isolated scope scopes bridged memory_sessions to the bridge agent", async () => {
    process.env["AGENT_ID"] = "agent-delta";
    process.env["AGENTMEMORY_AGENT_SCOPE"] = "isolated";
    const query = await bridgedSessionQuery({});
    expect(query.agentId).toBeUndefined();
    expect(query.callerAgentId).toBe("agent-delta");
  });

  it("bridged memory_sessions keeps an explicit agentId and the wildcard", async () => {
    process.env["AGENT_ID"] = "agent-delta";
    process.env["AGENTMEMORY_AGENT_SCOPE"] = "isolated";
    expect((await bridgedSessionQuery({ agentId: "agent-gamma" })).agentId).toBe("agent-gamma");
    expect((await bridgedSessionQuery({ agentId: "*" })).agentId).toBe("*");
  });

  it("shared scope leaves bridged memory_sessions unfiltered", async () => {
    process.env["AGENT_ID"] = "agent-delta";
    process.env["AGENTMEMORY_AGENT_SCOPE"] = "shared";
    const query = await bridgedSessionQuery({});
    expect(query.agentId).toBeUndefined();
    expect(query.callerAgentId).toBeUndefined();
  });

  it("server-side mcp::tools::call sends no caller filter for a shared bridge", async () => {
    const sdk = captureSdk();
    registerMcpEndpoints(sdk as never, kvStub as never);
    const searches: Payload[] = [];
    sdk.trigger = async (input: { function_id: string; payload: Payload }) => {
      if (input.function_id === "mem::search") searches.push(input.payload);
      return { results: [] };
    };
    const res = await sdk.fn("mcp::tools::call")({
      headers: {},
      body: {
        name: "memory_recall",
        arguments: { project: "test-project", query: "auth bug" },
        agentId: "agent-delta",
        agentScope: "shared",
      },
    });
    expect(res.status_code).toBe(200);
    expect(searches[0]!["agentId"]).toBeUndefined();
    expect(searches[0]!["callerAgentId"]).toBeUndefined();
  });

  it("server-side memory_action_create records the proxied identity as creator", async () => {
    const sdk = captureSdk();
    registerMcpEndpoints(sdk as never, kvStub as never);
    const actions: Payload[] = [];
    sdk.trigger = async (input: { function_id: string; payload: Payload }) => {
      if (input.function_id === "mem::action-create") actions.push(input.payload);
      return { success: true, action: { id: "act_1" } };
    };
    const call = (args: Payload) => sdk.fn("mcp::tools::call")({
      headers: {},
      body: { name: "memory_action_create", arguments: args, agentId: "agent-delta", agentScope: "shared" },
    });
    expect((await call({ title: "ship the fix" })).status_code).toBe(200);
    expect((await call({ title: "ship the fix", agentId: "agent-gamma" })).status_code).toBe(200);
    expect(actions[0]!["createdBy"]).toBe("agent-delta");
    expect(actions[1]!["createdBy"]).toBe("agent-gamma");
  });
});
