import { describe, expect, it } from "vitest";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { checkBearerAuth } from "../src/http.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { registerMcpEndpoints } from "../src/mcp/server.js";
import { startViewerServer } from "../src/viewer/server.js";

const token = "upstream-hardening-fixture";

describe("managed upstream request hardening", () => {
  it("rejects invalid export bounds before REST or MCP can request an unbounded backup", async () => {
    const functions = new Map<string, (input: unknown) => any>();
    const calls: unknown[] = [];
    const sdk = {
      registerFunction: (id: string, handler: (input: unknown) => any) => functions.set(id, handler),
      registerTrigger: () => {},
      trigger: async (call: unknown) => { calls.push(call); return { version: "synthetic" }; },
    };
    registerApiTriggers(sdk as never, {} as never, token);
    registerMcpEndpoints(sdk as never, {} as never, token);
    const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
    const http = (options: object) => functions.get("api::export")!({ headers, query_params: options });
    const mcp = (options: object) => functions.get("mcp::tools::call")!({ headers, body: { name: "memory_export", arguments: options } });
    for (const options of [{ maxSessions: 0 }, { offset: -1 }, { collectionLimit: 1.5 }, { collectionOffset: Number.MAX_SAFE_INTEGER + 1 }]) {
      expect((await mcp(options)).status_code).toBe(400);
      expect((await http(Object.fromEntries(Object.entries(options).map(([key, n]) => [key, String(n)])))).status_code).toBe(400);
    }
    expect((await mcp({ collections: null })).status_code).toBe(400);
    expect(calls).toHaveLength(0);
    expect((await http({ offset: "0", maxSessions: "2", collections: "" })).status_code).toBe(200);
    expect((await mcp({ offset: 0, maxSessions: 2, collections: "" })).status_code).toBe(200);
    expect(calls).toEqual(Array(2).fill({ function_id: "mem::export", payload: { offset: 0, maxSessions: 2, collections: "" } }));
  });

  it.each(["portable", "windows"])("retains the bearer in the %s API registration", async registration => {
    const functions = new Map<string, (input: unknown) => unknown>();
    const sdk = {
      registerFunction: (id: string, handler: (input: unknown) => unknown) => functions.set(id, handler),
      registerTrigger: () => {},
    };
    if (registration === "portable") registerApiTriggers(sdk as never, {} as never, token);
    else registerApiTriggers(sdk as never, {} as never, async () => ({ context: "", blocks: 0, tokens: 0 }), token);
    const middleware = functions.get("middleware::api-auth")!;
    for (const authorization of [undefined, "Bearer wrong-fixture"]) {
      expect(await middleware({ request: { method: "POST", headers: { authorization, "content-type": "application/json" } } }))
        .toMatchObject({ action: "respond", response: { status_code: 401 } });
    }
    expect(await middleware({ request: { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" } } }))
      .toEqual({ action: "continue" });
  });

  it.each([
    [{ authorization: "Bearer " + token, origin: "https://write-test.invalid", "content-type": "application/json" }, 403],
    [{ authorization: "Bearer " + token, "content-type": "text/plain" }, 415],
  ])("checks writes in the real registered hook middleware", async (headers, status) => {
    const functions = new Map<string, (input: unknown) => unknown>();
    const sdk = {
      registerFunction: (id: string, handler: (input: unknown) => unknown) => functions.set(id, handler),
      registerTrigger: () => {},
    };
    registerApiTriggers(sdk as never, {} as never, (() => ({})) as never, token);
    const result = await functions.get("middleware::api-auth")!({ request: { method: "POST", headers } });
    expect(result).toMatchObject({ action: "respond", response: { status_code: status } });
  });

  it("rejects a browser write from an unrelated origin even with a valid bearer", () => {
    expect(checkBearerAuth({ method: "POST", headers: { authorization: "Bearer " + token, origin: "https://write-test.invalid", "content-type": "application/json" } } as never, token)?.status_code).toBe(403);
  });
  it("rejects non-JSON request bodies", () => {
    expect(checkBearerAuth({ method: "POST", headers: { authorization: "Bearer " + token, "content-type": "text/plain; application/json" } } as never, token)?.status_code).toBe(415);
  });
  it("keeps authenticated non-browser JSON clients working", () => {
    expect(checkBearerAuth({ method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" } } as never, token)).toBeNull();
  });
  it("keeps bearer authentication required", () => {
    expect(checkBearerAuth({ method: "POST", headers: { authorization: "Bearer incorrect", "content-type": "application/json" } } as never, token)?.status_code).toBe(401);
  });
  it("blocks unsafe writes before the real viewer proxy attaches its bearer", async () => {
    let forwarded = 0;
    const upstream = createServer((req, res) => {
      forwarded++;
      req.resume();
      req.on("end", () => { res.writeHead(204); res.end(); });
    });
    let viewer: Server | undefined;
    const listen = async (server: Server) => {
      if (!server.listening) await new Promise<void>(resolve => server.once("listening", resolve));
      return (server.address() as AddressInfo).port;
    };
    const close = (server: Server) => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    const send = (port: number, headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/agentmemory/remember", method: "POST", headers }, res => {
        res.resume();
        res.once("end", () => resolve(res.statusCode ?? 0));
      });
      req.once("error", reject);
      req.end("{}");
    });
    try {
      let restPort: number | undefined;
      // OS-selected ports can be on fetch's forbidden-port list. Select the
      // fixture endpoint before the assertions, retaining fetch's protection.
      for (let attempt = 0; attempt < 8; attempt++) {
        upstream.listen(0, "127.0.0.1");
        const candidate = await listen(upstream);
        try {
          const probe = await fetch(`http://127.0.0.1:${candidate}/fixture-ready`, { signal: AbortSignal.timeout(1000) });
          expect(probe.status).toBe(204); await probe.text();
          restPort = candidate; forwarded = 0; break;
        } catch (error) {
          if (!(error instanceof Error) || !(error.cause instanceof Error) || error.cause.message !== "bad port") throw error;
          await close(upstream);
        }
      }
      if (restPort === undefined) throw Error("No fetch-compatible fixture port was assigned");
      viewer = startViewerServer(0, {} as never, {} as never, token, restPort);
      const port = await listen(viewer);
      expect(await send(port, { origin: "https://write-test.invalid", "content-type": "application/json" })).toBe(403);
      expect(forwarded).toBe(0);
      expect(await send(port, { "content-type": "application/x-www-form-urlencoded" })).toBe(415);
      expect(forwarded).toBe(0);
      expect(await send(port, { origin: "http://127.0.0.1:" + port, "content-type": "application/json; charset=utf-8" })).toBe(204);
      expect(forwarded).toBe(1);
      expect(await send(port, { "content-type": "application/json" })).toBe(204);
      expect(forwarded).toBe(2);
    } finally {
      if (viewer) await close(viewer);
      if (upstream.listening) await close(upstream);
    }
  });
});
