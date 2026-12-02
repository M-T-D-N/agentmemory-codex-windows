import { listenForFetch } from "./helpers/http-port.js";
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { startViewerServer } from "../src/viewer/server.js";

const waitListening = (server: Server) => new Promise<void>((resolve) => server.listening ? resolve() : server.once("listening", resolve));
const close = (server: Server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });

describe("viewer request proxy", () => {
  let upstream: Server | undefined;
  let viewer: Server | undefined;
  afterEach(async () => { if (viewer) await close(viewer); if (upstream) await close(upstream); viewer = undefined; upstream = undefined; });

  it("forwards POST method, JSON body, content type and configured bearer", async () => {
    upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString("utf8");
      res.writeHead(req.method === "POST" && req.headers["content-type"] === "application/json" && req.headers.authorization === "Bearer proxy-secret" && body === '{"query":"smoke","limit":1}' ? 200 : 400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ query: body }));
    });
    await listenForFetch(upstream);
    const restPort = (upstream.address() as AddressInfo).port;
    viewer = startViewerServer(0, null, null, "proxy-secret", restPort);
    await new Promise<void>((resolve, reject) => viewer!.once("error", reject).once("listening", resolve));
    const port = (viewer.address() as AddressInfo).port;
    const response = await fetch(`http://127.0.0.1:${port}/agentmemory/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "smoke", limit: 1 }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ query: '{"query":"smoke","limit":1}' });
  });
  it("delivers a live event before the upstream ends and closes the stream on client abort", async () => {
    let disconnected!: () => void;
    const closed = new Promise<void>(resolve => { disconnected = resolve; });
    upstream = createServer((_req, res) => {
      res.once("close", disconnected);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: synthetic-viewer-event\n\n");
    });
    await listenForFetch(upstream);
    viewer = startViewerServer(0, null, null, undefined, (upstream.address() as AddressInfo).port);
    await waitListening(viewer);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]);
    try {
      const response = await fetch(`http://127.0.0.1:${(viewer.address() as AddressInfo).port}/agentmemory/viewer/events`, { signal });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      const first = await response.body!.getReader().read();
      expect(new TextDecoder().decode(first.value)).toBe("data: synthetic-viewer-event\n\n");
    } finally {
      controller.abort();
    }
    await closed;
  });

  it("returns a gateway timeout when upstream headers arrive and the body stalls", async () => {
    upstream = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.flushHeaders();
    });
    await listenForFetch(upstream);
    viewer = startViewerServer(0, null, null, undefined, (upstream.address() as AddressInfo).port);
    await waitListening(viewer);
    const response = await fetch(`http://127.0.0.1:${(viewer.address() as AddressInfo).port}/status`);
    expect(response.status).toBe(504);
    expect(await response.json()).toEqual({ error: "upstream timeout" });
  }, 15000);

  it("closes the pending non-streaming upstream body when the viewer caller disconnects", async () => {
    const headersSent = Promise.withResolvers<void>();
    const upstreamClosed = Promise.withResolvers<void>();
    upstream = createServer((_req, res) => {
      res.once("close", upstreamClosed.resolve);
      res.writeHead(200);
      res.flushHeaders();
      headersSent.resolve();
    });
    await listenForFetch(upstream);
    viewer = startViewerServer(0, null, null, undefined, (upstream.address() as AddressInfo).port);
    await waitListening(viewer);
    const controller = new AbortController();
    const request = fetch(`http://127.0.0.1:${(viewer.address() as AddressInfo).port}/status`, { signal: controller.signal });
    const cancelled = expect(request).rejects.toThrow();
    try {
      await headersSent.promise;
      controller.abort();
      await cancelled;
      await upstreamClosed.promise;
    } finally {
      controller.abort();
    }
  }, 3000);

  it("does not forward a viewer write to a redirected destination", async () => {
    let redirected = 0;
    upstream = createServer((req, res) => {
      if (req.url === "/unexpected") {
        redirected++;
        res.end();
        return;
      }
      res.writeHead(307, { location: "/unexpected" });
      res.end();
    });
    await listenForFetch(upstream);
    viewer = startViewerServer(0, null, null, "synthetic-secret", (upstream.address() as AddressInfo).port);
    await waitListening(viewer);
    const response = await fetch(`http://127.0.0.1:${(viewer.address() as AddressInfo).port}/agentmemory/search`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: "synthetic" }),
    });
    expect(response.status).toBe(502);
    expect(redirected).toBe(0);
  });

});
