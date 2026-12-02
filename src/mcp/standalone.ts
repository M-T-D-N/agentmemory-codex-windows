#!/usr/bin/env node
import { queryAudit, safeAudit } from "../functions/audit.js";

import { InMemoryKV } from "./in-memory-kv.js";
import { createStdioTransport } from "./transport.js";
import {
  startStreamableHttpServer,
  type StreamableHttpOptions,
  type StreamableHttpServer,
} from "./streamable-http.js";
import { installCrashHandlers } from "./crash-log.js";
import { getAllTools } from "./tools-registry.js";
import { getAgentId, getStandalonePersistPath, isAgentScopeIsolated, loadAgentScope } from "../config.js";
import { isSearchLayer, type SearchLayer } from "../state/search-layer.js";
import { memoryToObservation } from "../state/memory-utils.js";
import { buildRecallResponse } from "../functions/recall-response.js";
import { parseSearchExpansionIds, type SearchExpansionId } from "./search-arguments.js";
import type { Memory, SearchResult, Session } from "../types.js";
import { VERSION } from "../version.js";
import { generateId } from "../state/schema.js";
import { readVisibleSessionSummary } from "../functions/summary-visibility.js";
import { resolveReadAgentId } from "../functions/read-agent-scope.js";
import { parseSessionQuery, selectSessionPage, type SessionQuery } from "../functions/session-query.js";
import { readArchiveVisibility } from "../functions/archive.js";
import { normalizeRememberFields, normalizeStringList, rememberFieldsError, ttlExpiry } from "./remember-arguments.js";
import {
  resolveHandle,
  invalidateHandle,
  getAgentMemoryBaseUrl,
  isProxyRequired,
  ProxyCallError,
  type Handle,
  type ProxyHandle,
} from "./rest-proxy.js";

const IMPLEMENTED_TOOLS = new Set([
  "memory_save",
  "memory_recall",
  "memory_smart_search",
  "memory_sessions",
  "memory_export",
  "memory_audit",
  "memory_governance_delete",
]);

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];

const SERVER_INFO = {
  name: "agentmemory",
  version: VERSION,
};

const TOOLS_LIST_STARTUP_ATTEMPTS = 8;
const TOOLS_LIST_STARTUP_RETRY_DELAY_MS = 1_000;

let fallbackKv: InMemoryKV | undefined;
let modeAnnounced = false;

function getFallbackKv(): InMemoryKV {
  fallbackKv ??= new InMemoryKV(getStandalonePersistPath());
  return fallbackKv;
}

function displayAgentmemoryUrl(): string {
  // Match the literal-placeholder guard in rest-proxy.ts so log lines
  // don't show `${AGENTMEMORY_URL}` when an MCP host passed the
  // placeholder through unexpanded.
  const raw = process.env["AGENTMEMORY_URL"];
  if (!raw || (raw.startsWith("${") && raw.endsWith("}"))) {
    return "http://localhost:3111";
  }
  return raw;
}

function announceMode(handle: Handle): void {
  if (modeAnnounced) return;
  modeAnnounced = true;
  if (handle.mode === "proxy") {
    process.stderr.write(
      `[@agentmemory/mcp] proxying to agentmemory server at ${handle.baseUrl}\n`,
    );
  } else {
    const fullToolCount = getAllTools().length;
    process.stderr.write(
      `[@agentmemory/mcp] no server reachable at ${displayAgentmemoryUrl()}; running reduced LOCAL FALLBACK with ${IMPLEMENTED_TOOLS.size} of ${fullToolCount} tools. Start 'npx @agentmemory/agentmemory' (and point AGENTMEMORY_URL at it) to unlock all ${fullToolCount} tools.\n`,
    );
  }
}

function isRetryableToolsListStartupError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (!(error instanceof Error)) return false;
  return (
    /^GET \/agentmemory\/mcp\/tools -> 404\b/.test(error.message) ||
    /\b(?:ECONNREFUSED|ECONNRESET|EPIPE|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)\b/.test(
      error.message,
    )
  );
}

async function waitForToolsListRetry(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, TOOLS_LIST_STARTUP_RETRY_DELAY_MS);
  });
}

async function fetchProxyToolsList(handle: ProxyHandle): Promise<unknown> {
  for (let attempt = 1; attempt <= TOOLS_LIST_STARTUP_ATTEMPTS; attempt++) {
    try {
      return await handle.call("/agentmemory/mcp/tools", { method: "GET" });
    } catch (error) {
      if (
        attempt === TOOLS_LIST_STARTUP_ATTEMPTS ||
        !isRetryableToolsListStartupError(error)
      ) {
        throw error;
      }
      await waitForToolsListRetry();
    }
  }
  throw new Error("AgentMemory tools/list startup retry exhausted");
}

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;
function parseLimit(raw: unknown, fallback = DEFAULT_LIMIT): number {
  if (typeof raw !== "number" && typeof raw !== "string") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), MAX_LIMIT);
}

function textResponse(payload: unknown, pretty = false): {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
} {
  return {
    content: [
      { type: "text", text: JSON.stringify(payload, null, pretty ? 2 : 0) },
    ],
  };
}

function isAuthenticationError(error: unknown): boolean {
  return error instanceof ProxyCallError && (error.status === 401 || error.status === 403);
}

interface Validated {
  tool: string;
  sessionQuery?: SessionQuery;
  content?: string;
  type?: string;
  concepts?: string[];
  files?: string[];
  ttlDays?: number;
  sourceObservationIds?: string[];
  project?: string;
  agentId?: string;
  query?: string;
  limit?: number;
  format?: "full" | "compact" | "narrative";
  tokenBudget?: number;
  targetLayer?: SearchLayer;
  cwd?: string;
  expandIds?: SearchExpansionId[];
  sessionId?: string;
  source?: string;
  includeLessons?: boolean;
  memoryIds?: string[];
  reason?: string;
}

function validate(toolName: string, args: Record<string, unknown>): Validated {
  if (!IMPLEMENTED_TOOLS.has(toolName)) {
    throw new Error(`Unknown tool: ${toolName}`);
  }
  const v: Validated = { tool: toolName };
  switch (toolName) {
    case "memory_save": {
      const content = args["content"];
      if (typeof content !== "string" || !content.trim()) {
        throw new Error("content is required");
      }
      v.content = content;
      v.type = (args["type"] as string) || "fact";
      const fieldError = rememberFieldsError(args);
      if (fieldError) throw new Error(fieldError);
      Object.assign(v, normalizeRememberFields(args));
      // The tool schema exposes project (and now agentId); dropping them
      // here silently broke project/agent scoping through the stdio
      // package specifically.
      if (typeof args["project"] === "string" && args["project"].trim()) {
        v.project = args["project"].trim();
      }
      if (typeof args["agentId"] === "string" && args["agentId"].trim()) {
        v.agentId = args["agentId"].trim();
      }
      return v;
    }
    case "memory_recall":
    case "memory_smart_search": {
      if (args.targetLayer !== undefined && !isSearchLayer(args.targetLayer)) {
        throw new Error("targetLayer must be one of: all, memory, observation");
      }
      v.targetLayer = args.targetLayer ?? "all";
      for (const field of ["project", "cwd", "agentId", "sessionId", "source"] as const) {
        if (args[field] !== undefined && typeof args[field] !== "string") {
          throw new Error(`${field} must be a string`);
        }
        if (typeof args[field] === "string" && args[field].trim()) v[field] = args[field].trim();
      }
      if (toolName === "memory_smart_search") {
        v.expandIds = parseSearchExpansionIds(args.expandIds);
        if (typeof args.includeLessons === "boolean") v.includeLessons = args.includeLessons;
      }
      const query = args["query"];
      if (typeof query !== "string" || !query.trim()) {
        if (!v.expandIds?.length) throw new Error("query is required unless expandIds is provided");
      } else {
        v.query = query.trim();
      }
      v.limit = parseLimit(args["limit"]);
      if (toolName === "memory_recall") {
        const format = typeof args.format === "string" ? args.format.trim().toLowerCase() : args.format ?? "full";
        if (format !== "full" && format !== "compact" && format !== "narrative") {
          throw new Error("format must be one of: full, compact, narrative");
        }
        v.format = format;
        if (args.token_budget !== undefined) {
          const budget = typeof args.token_budget === "string" ? Number(args.token_budget) : args.token_budget;
          if (typeof budget !== "number" || !Number.isInteger(budget) || budget < 1) {
            throw new Error("token_budget must be a positive integer");
          }
          v.tokenBudget = budget;
        }
      }
      return v;
    }
    case "memory_sessions": {
      const query = parseSessionQuery(args);
      if ("error" in query) throw new Error(query.error);
      v.sessionQuery = query;
      return v;
    }
    case "memory_governance_delete": {
      const ids = normalizeStringList(args["memoryIds"]);
      if (ids.length === 0) throw new Error("memoryIds is required");
      v.memoryIds = ids;
      v.reason = (args["reason"] as string) || "plugin skill request";
      return v;
    }
    case "memory_export": {
      return v;
    }
    case "memory_audit": {
      v.limit = parseLimit(args["limit"], 50);
      return v;
    }

    default:
      throw new Error(`Unknown tool: ${toolName}`);
  }
}

function localFallbackNotice(persisted: boolean) {
  const store = persisted
    ? "the local fallback file, which the server does not read"
    : "this process's in-memory fallback store, which is lost when the process exits";
  return {
    storage: "local",
    warning: `agentmemory server at ${displayAgentmemoryUrl()} did not confirm this call, so it ran against ${store}.`,
  };
}

async function liveLocalMemories(kvInstance: InMemoryKV, now = Date.now()): Promise<Memory[]> {
  const memories = await kvInstance.list<Memory>("mem:memories");
  const expired = memories.filter((memory) => memory.forgetAfter && Date.parse(memory.forgetAfter) <= now);
  if (expired.length === 0) return memories;
  for (const memory of expired) {
    if (!(await kvInstance.delete("mem:memories", memory.id))) continue;
    await safeAudit(kvInstance as never, "delete", "mem::auto-forget", [memory.id], {
      resource: "memory",
      reason: "auto-forget TTL",
      timestamp: memory.forgetAfter,
      storage: "local",
    });
  }
  kvInstance.persist();
  const expiredSet = new Set(expired);
  return memories.filter((memory) => !expiredSet.has(memory));
}

async function handleLocal(
  v: Validated,
  kvInstance: InMemoryKV,
): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> {
  switch (v.tool) {
    case "memory_save": {
      if (v.sourceObservationIds?.length) {
        throw new Error("Saving sourceObservationIds requires the AgentMemory worker to verify the official observations");
      }
      const id = generateId("mem");
      const isoNow = new Date().toISOString();
      await kvInstance.set("mem:memories", id, {
        id,
        type: v.type,
        title: (v.content || "").slice(0, 80),
        content: v.content,
        concepts: v.concepts,
        files: v.files,
        createdAt: isoNow,
        updatedAt: isoNow,
        strength: 7,
        version: 1,
        isLatest: true,
        sessionIds: [],
        ...(v.ttlDays !== undefined && { forgetAfter: ttlExpiry(v.ttlDays) ?? undefined }),
        ...(v.project !== undefined && { project: v.project }),
        ...((v.agentId ?? getAgentId()) !== undefined && { agentId: v.agentId ?? getAgentId() }),
      });
      const persisted = kvInstance.persist();
      return textResponse({ saved: id, ...localFallbackNotice(persisted) });
    }

    case "memory_recall":
    case "memory_smart_search": {
      const isolated = isAgentScopeIsolated();
      const agentId = v.agentId === "*" ? undefined : v.agentId ?? (isolated ? getAgentId() : undefined);
      if (isolated && v.agentId !== "*" && !agentId) {
        throw new Error("AGENTMEMORY_AGENT_SCOPE=isolated requires an agentId; pass '*' to read across agents");
      }
      const query = (v.query || "").toLowerCase();
      const limit = v.limit ?? DEFAULT_LIMIT;
      const all = v.targetLayer === "observation" ? [] : await liveLocalMemories(kvInstance);
      const sessions = v.project || v.cwd ? await kvInstance.list<Session>("mem:sessions") : [];
      const sessionsById = new Map(sessions.map((session) => [session.id, session]));
      const archived = await readArchiveVisibility(kvInstance);
      const scoped = all.filter((memory) => {
        if (archived({ kind: "memory", id: memory.id }) || memory.isLatest === false || (agentId && memory.agentId !== agentId)) return false;
        const linkedSessions = (memory.sessionIds ?? []).map((id) => sessionsById.get(id));
        if (v.project && v.project !== "*" && (memory.project ? memory.project !== v.project : !linkedSessions.some((session) => session?.project === v.project))) return false;
        if (v.cwd && !linkedSessions.some((session) => session?.cwd === v.cwd)) return false;
        return true;
      });
      if (v.tool === "memory_smart_search" && v.expandIds?.length) {
        const ids = v.expandIds.map((entry) => typeof entry === "string" ? entry : entry.obsId);
        const byId = new Map(scoped.map((memory) => [memory.id, memory]));
        const eligible = ids.filter((id) => byId.has(id));
        const results = eligible.slice(0, 20).map((id) => {
          const observation = memoryToObservation(byId.get(id)!);
          return { obsId: id, sessionId: observation.sessionId, observation, layer: "memory" };
        });
        return textResponse({ mode: "expanded", results, truncated: eligible.length > 20 }, true);
      }
      const results = scoped.filter((memory) => {
        const text = [memory.title, memory.content, ...(memory.files ?? []), ...(memory.concepts ?? []), ...(memory.sessionIds ?? []), memory.id]
          .join(" ").toLowerCase();
        return query.split(/\s+/).every((word) => text.includes(word));
      }).slice(0, limit);
      if (v.tool === "memory_recall") {
        const matches: SearchResult[] = results.map((memory) => {
          const observation = memoryToObservation(memory);
          return { sessionId: observation.sessionId, observation, score: 1, layer: "memory" };
        });
        return textResponse(buildRecallResponse(matches, v.format ?? "full", v.tokenBudget), true);
      }
      return textResponse({ mode: "compact", results: results.map((memory) => ({
        ...memory, type: "decision", memoryType: memory.type, obsId: memory.id, sessionId: memory.sessionIds?.[0] ?? "memory", layer: "memory",
      })) }, true);
    }

    case "memory_sessions": {
      const query = v.sessionQuery!;
      const archived = await readArchiveVisibility(kvInstance);
      const result = selectSessionPage(await kvInstance.list<Session>("mem:sessions"), query, archived);
      const agentId = resolveReadAgentId(query.agentId, "memory_sessions");
      const sessions = [];
      for (let start = 0; start < result.sessions.length; start += 10) {
        sessions.push(...await Promise.all(result.sessions.slice(start, start + 10).map(async session => {
          const summary = await readVisibleSessionSummary(kvInstance, session, archived, agentId);
          return summary ? { ...session, summary } : session;
        })));
      }
      return textResponse({ ...result, sessions }, true);
    }

    case "memory_governance_delete": {
      let deleted = 0;
      for (const id of v.memoryIds || []) {
        const existing = await kvInstance.get("mem:memories", id);
        if (existing) {
          await kvInstance.delete("mem:memories", id);
          deleted++;
        }
      }
      const persisted = kvInstance.persist();
      return textResponse({
        deleted,
        requested: (v.memoryIds || []).length,
        reason: v.reason,
        ...localFallbackNotice(persisted),
      });
    }

    case "memory_audit": {
      const result = await queryAudit(kvInstance as never, { limit: v.limit ?? 50 });
      return textResponse(result, true);
    }

    default:
      throw new Error(`Unknown tool: ${v.tool}`);
  }
}

interface ProxiedAgentIdentity {
  agentId?: string;
  agentScope?: "shared" | "isolated";
}

function proxiedAgentIdentity(): ProxiedAgentIdentity {
  const scope = loadAgentScope();
  if (!scope) {
    if (isAgentScopeIsolated()) throw new Error("An isolated MCP bridge requires an exact AGENT_ID");
    return {};
  }
  return { agentId: scope.agentId, agentScope: scope.mode };
}

async function handleProxyGeneric(
  toolName: string,
  args: Record<string, unknown>,
  handle: ProxyHandle,
): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> {
  // Forward to the server's full MCP surface so non-Claude clients can
  // reach all 57 tools (lessons, sentinels, slots, signals, graph, …)
  // instead of being capped at the 7 IMPLEMENTED_TOOLS set baked into
  // this shim. The server validates arguments per tool.
  const result = (await handle.call("/agentmemory/mcp/call", {
    method: "POST",
    body: JSON.stringify({ name: toolName, arguments: args, ...proxiedAgentIdentity() }),
  })) as {
    content?: Array<{ type: string; text: string }>;
    error?: unknown;
    isError?: boolean;
  } | null;
  if (result?.error) throw new Error(String(result.error));
  if (result && Array.isArray(result.content)) {
    const response: {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    } = { content: result.content };
    if (result.isError === true) response.isError = true;
    for (const block of result.content) {
      if (block?.type !== "text" || typeof block.text !== "string") continue;
      try {
        const payload = JSON.parse(block.text) as {
          success?: boolean;
          error?: unknown;
        };
        if (payload?.success === false || payload?.error) {
          response.isError = true;
        }
      } catch {
        // Non-JSON text is valid MCP content. HTTP status remains authoritative.
      }
    }
    return response;
  }
  return textResponse(result, true);
}

export async function handleToolCall(
  toolName: string,
  args: Record<string, unknown>,
  kvInstance?: InMemoryKV,
): Promise<{
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}> {
  const handle = await resolveHandle();
  announceMode(handle);

  if (handle.mode === "proxy") {
    try {
      return await handleProxyGeneric(toolName, args, handle);
    } catch (err) {
      process.stderr.write(
        `[@agentmemory/mcp] proxy call failed for ${toolName}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      invalidateHandle();
      if (toolName === "memory_export" && !isAuthenticationError(err)) {
        if (err instanceof ProxyCallError && [400, 409, 413].includes(err.status)) {
          const body = err.body as { success?: boolean; isError?: boolean; content?: Array<{ type: string; text: string }> } | null;
          if (body?.isError === true && Array.isArray(body.content)) return { content: body.content, isError: true };
          if (body?.success === false) return { ...textResponse(body, true), isError: true };
        }
        return { ...textResponse({ success: false, code: "PORTABLE_EXPORT_WORKER_UNAVAILABLE",
          error: "Portable export failed at the AgentMemory worker; no local fallback was used." }, true), isError: true };
      }
      // Once the server passed livez, never reinterpret a failed official
      // write/read as permission to create or read a second local store.
      throw err;
    }
  }

  if (!IMPLEMENTED_TOOLS.has(toolName)) {
    throw new Error(
      `Unknown tool: ${toolName} (local fallback supports only ${[...IMPLEMENTED_TOOLS].join(", ")}; start an agentmemory server and set AGENTMEMORY_URL to use the full tool set)`,
    );
  }

  const validated = validate(toolName, args);
  if (isProxyRequired()) {
    throw new Error(
      `Official AgentMemory server unavailable at ${getAgentMemoryBaseUrl()}; local fallback is disabled`,
    );
  }
  if (toolName === "memory_export") {
    return { ...textResponse({ success: false, code: "PORTABLE_EXPORT_WORKER_REQUIRED",
      error: "Portable export requires the AgentMemory worker; local fallback is not a complete backup." }, true), isError: true };
  }
  return handleLocal(validated, kvInstance ?? getFallbackKv());
}

export async function handleToolsList(): Promise<{ tools: unknown[] }> {
  const debug = process.env["AGENTMEMORY_DEBUG"] === "1" || process.env["AGENTMEMORY_DEBUG"] === "true";
  const handle = await resolveHandle();
  announceMode(handle);
  if (debug) {
    process.stderr.write(
      `[@agentmemory/mcp] tools/list: handle.mode=${handle.mode}${handle.mode === "proxy" ? ` baseUrl=${handle.baseUrl}` : ""}\n`,
    );
  }
  if (handle.mode === "proxy") {
    try {
      const remote = (await fetchProxyToolsList(handle)) as {
        tools?: unknown;
      } | null;
      if (debug) {
        const shape = remote === null
          ? "null"
          : typeof remote !== "object"
            ? typeof remote
            : `keys=${Object.keys(remote as object).join(",")} toolsType=${Array.isArray((remote as { tools?: unknown }).tools) ? `array(len=${((remote as { tools: unknown[] }).tools).length})` : typeof (remote as { tools?: unknown }).tools}`;
        process.stderr.write(
          `[@agentmemory/mcp] tools/list: remote response shape: ${shape}\n`,
        );
      }
      if (remote && Array.isArray(remote.tools)) {
        if (debug) {
          process.stderr.write(
            `[@agentmemory/mcp] tools/list: returning ${remote.tools.length} tools from server\n`,
          );
        }
        return { tools: remote.tools };
      }
      if (isProxyRequired()) {
        throw new Error("AgentMemory server returned an invalid tools/list response");
      }
      process.stderr.write(
        `[@agentmemory/mcp] tools/list: server returned unexpected shape (no .tools array); falling back to local IMPLEMENTED_TOOLS list. Set AGENTMEMORY_DEBUG=1 to inspect response.\n`,
      );
    } catch (err) {
      invalidateHandle();
      if (isAuthenticationError(err) || isProxyRequired()) throw err;
      process.stderr.write(
        `[@agentmemory/mcp] tools/list proxy failed: ${err instanceof Error ? err.message : String(err)}${isProxyRequired() ? "" : "; falling back to local list"}\n`,
      );
    }
  }
  if (isProxyRequired()) {
    throw new Error(
      `Official AgentMemory server unavailable at ${getAgentMemoryBaseUrl()}; local tools/list fallback is disabled`,
    );
  }
  const fallback = getAllTools().filter((t) => IMPLEMENTED_TOOLS.has(t.name));
  if (debug) {
    process.stderr.write(
      `[@agentmemory/mcp] tools/list: returning ${fallback.length} local fallback tools (${fallback.map((t) => t.name).join(",")})\n`,
    );
  }
  return { tools: fallback };
}

export async function handleMcpRequest(
  method: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  switch (method) {
    case "initialize": {
      const requested = (params as { protocolVersion?: unknown } | undefined)
        ?.protocolVersion;
      const protocolVersion =
        typeof requested === "string" &&
        SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];
      return {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: {
          name: SERVER_INFO.name,
          version: SERVER_INFO.version,
        },
      };
    }

    case "notifications/initialized":
      return {};

    case "tools/list":
      return handleToolsList();

    case "tools/call": {
      const toolName = params.name as string;
      const toolArgs = (params.arguments as Record<string, unknown>) || {};
      try {
        return await handleToolCall(toolName, toolArgs);
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    }

    default:
      throw new Error(`Unknown method: ${method}`);
  }
}

export function startAgentMemoryStreamableHttpServer(
  options: Omit<StreamableHttpOptions, "handler">,
): Promise<StreamableHttpServer> {
  return startStreamableHttpServer({ ...options, handler: handleMcpRequest });
}

if (process.env["AGENTMEMORY_MCP_EMBEDDED"] !== "true") {
  installCrashHandlers({ persist: () => fallbackKv?.persist() });
  const stop = () => {
    fallbackKv?.persist();
    process.exit(0);
  };
  const transport = createStdioTransport(handleMcpRequest, { onDisconnect: stop });
  process.stderr.write(
    `[@agentmemory/mcp] Standalone MCP server v${SERVER_INFO.version} starting...\n`,
  );
  transport.start();

  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
