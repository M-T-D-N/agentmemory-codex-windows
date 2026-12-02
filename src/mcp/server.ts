import { parseExportOptions } from "../functions/export-options.js";
import { attachCodexCaptureBatch, readCodexSourceStatus } from "../functions/codex-source-status.js";
import { currentMemoryHeads } from "../state/memory-utils.js";
import { LESSON_SOURCE_IDS_MAX, normalizeLessonSourceIds } from "../functions/lessons.js";
import type { IIIClient } from "iii-sdk";
import type { HttpRequest as ApiRequest } from "@iii-dev/helpers/http";
import type { StateKV } from "../state/kv.js";
import { collectAll } from "../state/kv.js";
import { KV } from "../state/schema.js";
import { parseSessionArguments } from "./session-arguments.js";
import { selectSessionPage } from "../functions/session-query.js";
import { readVisibleSessionSummary } from "../functions/summary-visibility.js";
import { resolveReadAgentId } from "../functions/read-agent-scope.js";
import { readArchiveVisibility } from "../functions/archive.js";
import { archiveOperationError, parseArchiveToolInput } from "../functions/archive-tools.js";
import type {
  SessionSummary,
  Memory,
  Session,
} from "../types.js";
import { getAllTools, getVisibleTools } from "./tools-registry.js";
import { parseSearchExpansionIds } from "./search-arguments.js";
import { normalizeRememberFields, normalizeStringList as parseCsvList, rememberFieldsError } from "./remember-arguments.js";
import { isSearchLayer } from "../state/search-layer.js";
import { insightHttpResponse } from "../state/insight-response.js";
import { slotsDisabledResponse } from "../triggers/api.js";
import { isSlotsEnabled } from "../functions/slots.js";
import { getAgentId, isAgentScopeIsolated } from "../config.js";
import { isExcludedCodexAmbientSession } from "../functions/observation-visibility.js";
import {
  asNonEmptyString,
  checkBearerAuth as checkAuth,
  type HttpResponse as McpResponse,
} from "../http.js";
import { MCP_HTTP_PATH, createMcpHttpHandler } from "./http-endpoint.js";

function asNumber(value: unknown, fallback?: number): number | undefined {
  const n = Number(value);
  if (Number.isFinite(n)) return n;
  return fallback;
}

function parseStrictCsvList(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (typeof value === "string") {
    const entries = value.split(",").map((item) => item.trim());
    return entries.every(Boolean) ? [...new Set(entries)] : null;
  }
  if (!Array.isArray(value)) return null;
  const entries = value.map((item) =>
    typeof item === "string" ? item.trim() : "",
  );
  return entries.every(Boolean) ? [...new Set(entries)] : null;
}

function parseTrackAccess(
  value: unknown,
):
  | { valid: true; value: boolean }
  | { valid: false; response: McpResponse } {
  if (value === undefined) return { valid: true, value: true };
  if (typeof value === "boolean") return { valid: true, value };
  return {
    valid: false,
    response: {
      status_code: 400,
      body: { error: "trackAccess must be a boolean" },
    },
  };
}

function parseAgentId(
  value: unknown,
):
  | { valid: true; value: string | undefined }
  | { valid: false; response: McpResponse } {
  if (value === undefined) return { valid: true, value: undefined };
  if (typeof value === "string" && value.trim() && value.length <= 512) {
    return { valid: true, value: value.trim() };
  }
  return {
    valid: false,
    response: {
      status_code: 400,
      body: { error: "agentId must be a non-empty string of at most 512 characters" },
    },
  };
}

function mcpToolResult(result: unknown, isError = false): McpResponse {
  return {
    status_code: 200,
    body: {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      ...(isError ? { isError: true } : {}),
    },
  };
}

type GraphProvenanceTargetPayload = {
  kind: "node" | "edge";
  id: string;
  sources: Array<{ sessionId: string; observationIds: string[] }>;
  expectedUpdatedAt?: string;
};

function parseGraphProvenanceTargets(
  value: unknown,
): GraphProvenanceTargetPayload[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 100) return null;
  const targets: GraphProvenanceTargetPayload[] = [];
  for (const rawTarget of value) {
    if (!rawTarget || typeof rawTarget !== "object" || Array.isArray(rawTarget)) {
      return null;
    }
    const target = rawTarget as Record<string, unknown>;
    const kind = target.kind;
    const id = asNonEmptyString(target.id);
    if ((kind !== "node" && kind !== "edge") || !id) return null;
    if (!Array.isArray(target.sources) || target.sources.length === 0 || target.sources.length > 50) {
      return null;
    }
    const sources: GraphProvenanceTargetPayload["sources"] = [];
    for (const rawSource of target.sources) {
      if (!rawSource || typeof rawSource !== "object" || Array.isArray(rawSource)) {
        return null;
      }
      const source = rawSource as Record<string, unknown>;
      const sessionId = asNonEmptyString(source.sessionId);
      if (
        !sessionId ||
        !Array.isArray(source.observationIds) ||
        source.observationIds.length === 0 ||
        source.observationIds.length > 200
      ) {
        return null;
      }
      const observationIds = source.observationIds.map(asNonEmptyString);
      if (observationIds.some((observationId) => observationId === undefined)) return null;
      sources.push({ sessionId, observationIds: observationIds as string[] });
    }
    const expectedUpdatedAt = target.expectedUpdatedAt === undefined
      ? undefined
      : asNonEmptyString(target.expectedUpdatedAt);
    if (target.expectedUpdatedAt !== undefined && !expectedUpdatedAt) return null;
    targets.push({
      kind,
      id,
      sources,
      ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
    });
  }
  return targets;
}

const SLOT_TOOL_NAMES = new Set(
  getAllTools().filter((t) => t.name.startsWith("memory_slot_")).map((t) => t.name),
);

function isSlotTool(name: string): boolean {
  return SLOT_TOOL_NAMES.has(name);
}

export function registerMcpEndpoints(
  sdk: IIIClient,
  kv: StateKV,
  secret?: string,
  nativeSourceStatus?: (page?: { limit?: number; offset?: number }) => unknown,
): void {
  const slotsEnabled = isSlotsEnabled();
  const listTools =
    async (req: ApiRequest): Promise<McpResponse> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const tools = getVisibleTools().filter((t) => slotsEnabled || !isSlotTool(t.name));
      return { status_code: 200, body: { tools } };
    };
  sdk.registerFunction("mcp::tools::list", listTools);
  sdk.registerTrigger({
    type: "http",
    function_id: "mcp::tools::list",
    config: { api_path: "/agentmemory/mcp/tools", http_method: "GET" },
  });

  const callTool =
    async (
      req: ApiRequest<{
        name: string;
        arguments: Record<string, unknown>;
        agentId?: string;
        agentScope?: string;
      }>,
    ): Promise<McpResponse> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;

      if (!req.body || typeof req.body.name !== "string") {
        return { status_code: 400, body: { error: "name is required" } };
      }

      const { name, arguments: args = {} } = req.body;

      const bridgeAgent = parseAgentId(req.body.agentId);
      if (!bridgeAgent.valid) return bridgeAgent.response;
      const proxyAgentId = bridgeAgent.value;
      const proxyIsolated = req.body.agentScope === "isolated";
      if ((req.body.agentScope !== undefined && req.body.agentScope !== "shared" && !proxyIsolated)
          || proxyAgentId === "*" || (proxyIsolated && !proxyAgentId)) {
        return { status_code: 400, body: { error: "invalid MCP bridge agent identity" } };
      }

      if (isSlotTool(name) && !slotsEnabled) return slotsDisabledResponse();

      try {
        switch (name) {
          case "memory_recall": {
            if (args.sourceKind !== undefined && args.sourceKind !== "user" && args.sourceKind !== "assistant") {
              return { status_code: 400, body: { error: "sourceKind must be user or assistant" } };
            }
            if (args.targetLayer !== undefined && !isSearchLayer(args.targetLayer)) {
              return { status_code: 400, body: { error: "targetLayer must be one of: all, memory, observation" } };
            }
            for (const field of ["project", "cwd", "agentId"] as const) {
              if (args[field] !== undefined && typeof args[field] !== "string") {
                return { status_code: 400, body: { error: `${field} must be a string` } };
              }
            }
            if (typeof args.query !== "string" || !args.query.trim()) {
              return {
                status_code: 400,
                body: { error: "query is required for memory_recall" },
              };
            }
            const project = asNonEmptyString(args.project);
            if (!project) {
              return {
                status_code: 400,
                body: { error: "project is required for memory_recall" },
              };
            }
            const format =
              typeof args.format === "string" ? args.format.trim().toLowerCase() : "full";
            if (!["full", "compact", "narrative"].includes(format)) {
              return {
                status_code: 400,
                body: {
                  error: "format must be one of: full, compact, narrative",
                },
              };
            }
            const tokenBudget = asNumber(args.token_budget);
            if (
              args.token_budget !== undefined &&
              (!Number.isInteger(tokenBudget) || (tokenBudget ?? 0) < 1)
            ) {
              return {
                status_code: 400,
                body: { error: "token_budget must be a positive integer" },
              };
            }
            const trackAccess = parseTrackAccess(args.trackAccess);
            if (!trackAccess.valid) return trackAccess.response;
            const agentId = parseAgentId(args.agentId);
            if (!agentId.valid) return agentId.response;
            const result = await sdk.trigger({ function_id: "mem::search", payload: {
              query: args.query,
              sourceKind: args.sourceKind,
              limit: typeof args.limit === "number" ? args.limit : 10,
              format,
              token_budget: tokenBudget,
              agentId: agentId.value,
              project,
              trackAccess: trackAccess.value,
              callerAgentId: proxyIsolated ? proxyAgentId : undefined,
              cwd: asNonEmptyString(args.cwd),
              targetLayer: args.targetLayer ?? "all",
            } });
            const text = JSON.stringify(result, null, 2);
            return {
              status_code: 200,
              body: {
                content: [
                  { type: "text", text },
                ],
              },
            };
          }

          case "memory_compress_file": {
            if (typeof args.filePath !== "string" || !args.filePath.trim()) {
              return {
                status_code: 400,
                body: { error: "filePath is required for memory_compress_file" },
              };
            }
            const result = await sdk.trigger({
              function_id: "mem::compress-file",
              payload: { filePath: args.filePath.trim() },
            });
            return {
              status_code: 200,
              body: {
                content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
              },
            };
          }

          case "memory_save": {
            if (typeof args.content !== "string" || !args.content.trim()) {
              return {
                status_code: 400,
                body: { error: "content is required for memory_save" },
              };
            }
            const project = asNonEmptyString(args.project);
            if (!project || project === "*") {
              return {
                status_code: 400,
                body: {
                  error:
                    "exact project is required for memory_save; '*' is read-only",
                },
              };
            }
            const fieldError = rememberFieldsError(args);
            if (fieldError) return { status_code: 400, body: { error: fieldError } };
            const type = (args.type as string) || "fact";

            const saveAgentId =
              typeof args.agentId === "string" && args.agentId.trim().length > 0
                ? (args.agentId as string).trim()
                : undefined;

            const result = await sdk.trigger({ function_id: "mem::remember", payload: {
              content: args.content,
              type,
              ...normalizeRememberFields(args),
              ...(project !== undefined && { project }),
              ...(saveAgentId !== undefined && { agentId: saveAgentId }),
              ...(proxyAgentId !== undefined && { callerAgentId: proxyAgentId }),
            } });
            if (
              result &&
              typeof result === "object" &&
              (result as { success?: boolean }).success === false
            ) {
              return mcpToolResult(result, true);
            }
            return mcpToolResult(result);
          }

          case "memory_file_history": {
            const agentId = parseAgentId(args.agentId);
            if (!agentId.valid) return agentId.response;
            if (typeof args.files !== "string" || !args.files.trim()) {
              return {
                status_code: 400,
                body: { error: "files is required for memory_file_history" },
              };
            }
            const fileList = parseCsvList(args.files);
            if (!fileList.length) {
              return {
                status_code: 400,
                body: { error: "files must contain at least one valid path" },
              };
            }
            if (args.project !== undefined && (typeof args.project !== "string" || !args.project.trim())) return { status_code: 400, body: { error: "project must be a non-empty string" } };
            const payload: { sessionId?: string; project?: string; agentId?: string; files: string[] } = { files: fileList };
            if (agentId.value !== undefined) payload.agentId = agentId.value;
            if (args.project !== undefined) payload.project = args.project as string;
            const sessionId = asNonEmptyString(args.sessionId);
            if (sessionId) payload.sessionId = sessionId;
            const result = await sdk.trigger({
              function_id: "mem::file-context",
              payload,
            });
            return {
              status_code: 200,
              body: {
                content: [
                  {
                    type: "text",
                    text:
                      (result as { context: string }).context ||
                      "No history found.",
                  },
                ],
              },
            };
          }

          case "memory_patterns": {
            const agentId = parseAgentId(args.agentId);
            if (!agentId.valid) return agentId.response;
            const result = await sdk.trigger({ function_id: "mem::patterns", payload: {
              agentId: agentId.value,
              project: args.project as string,
          ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
            } });
            return {
              status_code: 200,
              body: {
                content: [
                  { type: "text", text: JSON.stringify(result, null, 2) },
                ],
              },
            };
          }

          case "memory_sessions": {
            let query: Record<string, string>;
            try { query = parseSessionArguments(args); }
            catch (error) {
              const message = error instanceof Error ? error.message : "Invalid session query";
              return { ...mcpToolResult({ error: message }, true), status_code: 400 };
            }
            const result = await sdk.trigger({
              function_id: "api::sessions",
              payload: {
                headers: req.headers,
                query_params: proxyIsolated ? { ...query, callerAgentId: proxyAgentId } : query,
              },
            }) as McpResponse;
            if (result.status_code !== 200) return result;
            return mcpToolResult(result.body);
          }
          case "memory_archive": {
            let payload;
            try { payload = parseArchiveToolInput(args); }
            catch (error) { return mcpToolResult({ error: error instanceof Error ? error.message : "Invalid archive request" }, true); }
            try {
              const result = await sdk.trigger({ function_id: "mem::archive", payload });
              return mcpToolResult(result, Boolean(result && typeof result === "object" && (result as { success?: boolean }).success === false));
            } catch (error) { return mcpToolResult(archiveOperationError(error), true); }
          }

          case "memory_smart_search": {
            if (args.targetLayer !== undefined && !isSearchLayer(args.targetLayer)) {
              return { status_code: 400, body: { error: "targetLayer must be one of: all, memory, observation" } };
            }
            for (const field of ["project", "agentId", "sessionId", "source"] as const) {
              if (args[field] !== undefined && typeof args[field] !== "string") {
                return { status_code: 400, body: { error: `${field} must be a string` } };
              }
            }
            const expandIds = parseSearchExpansionIds(args.expandIds);
            if ((typeof args.query !== "string" || !args.query.trim()) && expandIds.length === 0) {
              return {
                status_code: 400,
                body: { error: "query or expandIds is required for memory_smart_search" },
              };
            }
            const project = asNonEmptyString(args.project);
            if (!project) {
              return {
                status_code: 400,
                body: { error: "project is required for memory_smart_search" },
              };
            }
            const limit = Math.max(1, Math.min(100, asNumber(args.limit, 10) ?? 10));
            const trackAccess = parseTrackAccess(args.trackAccess);
            if (!trackAccess.valid) return trackAccess.response;
            const agentId = parseAgentId(args.agentId);
            if (!agentId.valid) return agentId.response;
            const result = await sdk.trigger({
              function_id: "mem::smart-search",
              payload: {
                query: asNonEmptyString(args.query),
                expandIds,
                limit,
                project,
                agentId: agentId.value,
                trackAccess: trackAccess.value,
                callerAgentId: proxyIsolated ? proxyAgentId : undefined,
                sessionId: asNonEmptyString(args.sessionId),
                source: asNonEmptyString(args.source),
                includeLessons: typeof args.includeLessons === "boolean" ? args.includeLessons : undefined,
                targetLayer: args.targetLayer ?? "all",
              },
            });
            return {
              status_code: 200,
              body: {
                content: [
                  { type: "text", text: JSON.stringify(result, null, 2) },
                ],
              },
            };
          }

          case "memory_vision_search": {
            const queryText = typeof args.queryText === "string" ? args.queryText : undefined;
            const queryImageRef = typeof args.queryImageRef === "string" ? args.queryImageRef : undefined;
            const queryImageBase64 = typeof args.queryImageBase64 === "string" ? args.queryImageBase64 : undefined;
            if (!queryText && !queryImageRef && !queryImageBase64) {
              return {
                status_code: 400,
                body: { error: "queryText, queryImageRef, or queryImageBase64 required" },
              };
            }
            const topK = Math.max(1, Math.min(50, asNumber(args.topK, 10) ?? 10));
            const sessionId = typeof args.sessionId === "string" ? args.sessionId : undefined;
            const result = await sdk.trigger({
              function_id: "mem::vision-search",
              payload: { queryText, queryImageRef, queryImageBase64, topK, sessionId },
            });
            return {
              status_code: 200,
              body: {
                content: [
                  { type: "text", text: JSON.stringify(result, null, 2) },
                ],
              },
            };
          }

          case "memory_timeline": {
            const agentId = parseAgentId(args.agentId);
            if (!agentId.valid) return agentId.response;
            if (typeof args.anchor !== "string" || !args.anchor.trim()) {
              return {
                status_code: 400,
                body: { error: "anchor is required for memory_timeline" },
              };
            }
            const trackAccess = parseTrackAccess(args.trackAccess);
            if (!trackAccess.valid) return trackAccess.response;
            for (const name of ["before", "after", "offset"] as const) {
              const value = args[name];
              if (value !== undefined && (typeof value !== "number"
                || !Number.isSafeInteger(value) || value < 0)) {
                return { status_code: 400, body: { error: name + " must be a non-negative safe integer" } };
              }
            }
            if (args.project !== undefined && (typeof args.project !== "string" || !args.project.trim())) {
              return { status_code: 400, body: { error: "project must be a non-empty string" } };
            }
            const result = await sdk.trigger({ function_id: "mem::timeline", payload: {
              agentId: agentId.value,
              anchor: args.anchor,
              project: typeof args.project === "string" ? args.project.trim() : undefined,
              before: args.before as number | undefined,
              after: args.after as number | undefined,
              offset: args.offset as number | undefined,
              trackAccess: trackAccess.value,
            } });
            return {
              status_code: 200,
              body: {
                content: [
                  { type: "text", text: JSON.stringify(result, null, 2) },
                ],
              },
            };
          }

          case "memory_profile": {
            const agentId = parseAgentId(args.agentId);
            if (!agentId.valid) return agentId.response;
            if (typeof args.project !== "string" || !args.project.trim()) {
              return {
                status_code: 400,
                body: { error: "project is required for memory_profile" },
              };
            }
            const result = await sdk.trigger({ function_id: "mem::profile", payload: {
              agentId: agentId.value,
              project: args.project,
              refresh: args.refresh === true || args.refresh === "true",
            } });
            return {
              status_code: 200,
              body: {
                content: [
                  { type: "text", text: JSON.stringify(result, null, 2) },
                ],
              },
            };
          }

          case "memory_export": {
            const exportPayload = parseExportOptions(args, "json");
            if ("error" in exportPayload) return { ...mcpToolResult(exportPayload, true), status_code: 400 };
            const result = await sdk.trigger({ function_id: "mem::export", payload: exportPayload });
            const outcome = result as {success?: boolean; code?: string} | null;
            return {
              status_code: 200,
              body: {
                ...(outcome?.success === false ? { isError:true } : {}),
                content: [
                  { type: "text", text: JSON.stringify(result, null, 2) },
                ],
              },
            };
          }

          case "memory_relations": {
            if (typeof args.memoryId !== "string" || !args.memoryId.trim()) {
              return {
                status_code: 400,
                body: { error: "memoryId is required for memory_relations" },
              };
            }
            const rawMaxHops = Number(args.maxHops);
            const rawMinConf = Number(args.minConfidence);
            const result = await sdk.trigger({ function_id: "mem::get-related", payload: {
              memoryId: args.memoryId,
              maxHops: Number.isFinite(rawMaxHops) ? rawMaxHops : 2,
              minConfidence: Number.isFinite(rawMinConf)
                ? Math.max(0, Math.min(1, rawMinConf))
                : 0,
            } });
            return {
              status_code: 200,
              body: {
                content: [
                  { type: "text", text: JSON.stringify(result, null, 2) },
                ],
              },
            };
          }

          case "memory_claude_bridge_sync": {
            const direction = (args.direction as string) || "write";
            const funcId =
              direction === "read"
                ? "mem::claude-bridge-read"
                : "mem::claude-bridge-sync";
            try {
              const result = await sdk.trigger({
                function_id: funcId,
                payload: {},
              });
              return {
                status_code: 200,
                body: {
                  content: [
                    { type: "text", text: JSON.stringify(result, null, 2) },
                  ],
                },
              };
            } catch {
              return {
                status_code: 200,
                body: {
                  content: [
                    {
                      type: "text",
                      text: "Claude bridge not enabled. Set CLAUDE_MEMORY_BRIDGE=true",
                    },
                  ],
                  isError: true,
                },
              };
            }
          }

          case "memory_graph_upsert": {
            const result = await sdk.trigger({
              function_id: "mem::graph-upsert",
              payload: {
                project: args.project,
                sources: args.sources,
                sharedSources: args.sharedSources,
                nodes: args.nodes,
                edges: args.edges,
              },
            });
            if (
              result &&
              typeof result === "object" &&
              (result as { success?: boolean }).success === false
            ) {
              return mcpToolResult(result, true);
            }
            return mcpToolResult(result);
          }

          case "memory_graph_provenance_reconcile": {
            const project = asNonEmptyString(args.project);
            const reason = asNonEmptyString(args.reason);
            const targets = parseGraphProvenanceTargets(args.targets);
            if (!project || project === "*" || !reason || !targets) {
              return {
                status_code: 400,
                body: {
                  error:
                    "exact project, non-empty reason, and valid targets are required for memory_graph_provenance_reconcile",
                },
              };
            }
            if (args.dryRun !== undefined && typeof args.dryRun !== "boolean") {
              return {
                status_code: 400,
                body: { error: "dryRun must be a boolean" },
              };
            }
            const result = await sdk.trigger({
              function_id: "mem::graph-provenance-reconcile",
              payload: {
                project,
                targets,
                reason,
                dryRun: args.dryRun,
                action: args.action,
              },
            });
            if (
              result &&
              typeof result === "object" &&
              (result as { success?: boolean }).success === false
            ) {
              return mcpToolResult(result, true);
            }
            return mcpToolResult(result);
          }

          case "memory_graph_purge": {
            const project = asNonEmptyString(args.project);
            const reason = asNonEmptyString(args.reason);
            if (!project || project === "*" || !reason) {
              return {
                status_code: 400,
                body: {
                  error:
                    "exact project and non-empty reason are required for memory_graph_purge",
                },
              };
            }
            if (!Array.isArray(args.nodeIds) || !Array.isArray(args.edgeIds)) {
              return {
                status_code: 400,
                body: { error: "nodeIds and edgeIds must be arrays" },
              };
            }
            const result = await sdk.trigger({
              function_id: "mem::graph-project-purge",
              payload: {
                project,
                nodeIds: args.nodeIds,
                edgeIds: args.edgeIds,
                reason,
              },
            });
            if (
              result &&
              typeof result === "object" &&
              (result as { success?: boolean }).success === false
            ) {
              return mcpToolResult(result, true);
            }
            return mcpToolResult(result);
          }

          case "memory_graph_query": {
            try {
              const payload: {
                startNodeId?: string;
                nodeType?: string;
                maxDepth?: number;
                query?: string;
                project: string;
                limit?: number;
                offset?: number;
                edgeLimit?: number;
                edgeOffset?: number;
              } = { project: "" };
              const startNodeId = asNonEmptyString(args.startNodeId);
              const nodeType = asNonEmptyString(args.nodeType);
              const query = asNonEmptyString(args.query);
              const project = asNonEmptyString(args.project);
              const maxDepth = asNumber(args.maxDepth);
              const limit = asNumber(args.limit);
              const offset = asNumber(args.offset);
              const edgeLimit = asNumber(args.edgeLimit);
              const edgeOffset = asNumber(args.edgeOffset);
              if (!project) {
                return {
                  status_code: 400,
                  body: { error: "project is required for memory_graph_query" },
                };
              }
              payload.project = project;
              if (startNodeId) payload.startNodeId = startNodeId;
              if (nodeType) payload.nodeType = nodeType;
              if (query) payload.query = query;
              if (maxDepth !== undefined) payload.maxDepth = Math.max(1, Math.min(5, maxDepth));
              if (limit !== undefined) payload.limit = Math.max(1, Math.min(5000, limit));
              if (offset !== undefined) payload.offset = Math.max(0, offset);
              if (edgeLimit !== undefined) {
                payload.edgeLimit = Math.max(1, Math.min(1000, edgeLimit));
              }
              if (edgeOffset !== undefined) payload.edgeOffset = Math.max(0, edgeOffset);
              const result = await sdk.trigger({
                function_id: "mem::graph-query",
                payload,
              });
              return {
                status_code: 200,
                body: {
                  content: [
                    { type: "text", text: JSON.stringify(result, null, 2) },
                  ],
                },
              };
            } catch (error) {
              return {
                status_code: 503,
                body: {
                  error:
                    error instanceof Error
                      ? error.message
                      : "Knowledge graph query failed",
                },
              };
            }
          }

          case "memory_consolidate": {
            try {
              const result = await sdk.trigger({ function_id: "mem::consolidate-pipeline", payload: {
                tier: args.tier as string,
              } });
              if (
                result &&
                typeof result === "object" &&
                (result as { success?: boolean }).success === false
              ) {
                return {
                  status_code: 503,
                  body: result,
                };
              }
              return {
                status_code: 200,
                body: {
                  content: [
                    { type: "text", text: JSON.stringify(result, null, 2) },
                  ],
                },
              };
            } catch (error) {
              return {
                status_code: 503,
                body: {
                  error:
                    error instanceof Error
                      ? error.message
                      : "Consolidation failed",
                },
              };
            }
          }

          case "memory_team_share": {
            if (
              typeof args.itemId !== "string" ||
              typeof args.itemType !== "string"
            ) {
              return {
                status_code: 400,
                body: { error: "itemId and itemType are required" },
              };
            }
            try {
              const result = await sdk.trigger({ function_id: "mem::team-share", payload: {
                itemId: args.itemId,
                itemType: args.itemType,
              } });
              return {
                status_code: 200,
                body: {
                  content: [
                    { type: "text", text: JSON.stringify(result, null, 2) },
                  ],
                },
              };
            } catch {
              return {
                status_code: 200,
                body: {
                  content: [
                    {
                      type: "text",
                      text: "Team memory not enabled. Set TEAM_ID and USER_ID",
                    },
                  ],
                  isError: true,
                },
              };
            }
          }

          case "memory_team_feed": {
            try {
              const result = await sdk.trigger({ function_id: "mem::team-feed", payload: {
                limit: typeof args.limit === "number" ? args.limit : 20,
              } });
              return {
                status_code: 200,
                body: {
                  content: [
                    { type: "text", text: JSON.stringify(result, null, 2) },
                  ],
                },
              };
            } catch {
              return {
                status_code: 200,
                body: {
                  content: [
                    {
                      type: "text",
                      text: "Team memory not enabled. Set TEAM_ID and USER_ID",
                    },
                  ],
                  isError: true,
                },
              };
            }
          }

          case "memory_audit": {
            try {
              const result = await sdk.trigger({ function_id: "mem::audit-query", payload: {
                operation: args.operation as string,
                limit: typeof args.limit === "number" ? args.limit : 50,
              } });
              return {
                status_code: 200,
                body: {
                  content: [
                    { type: "text", text: JSON.stringify(result, null, 2) },
                  ],
                },
              };
            } catch {
              return {
                status_code: 200,
                body: {
                  content: [{ type: "text", text: "Audit query failed" }],
                  isError: true,
                },
              };
            }
          }

          case "memory_governance_delete": {
            if (typeof args.memoryIds !== "string") {
              return {
                status_code: 400,
                body: { error: "memoryIds is required" },
              };
            }
            const ids = (args.memoryIds as string)
              .split(",")
              .map((id) => id.trim())
              .filter(Boolean);
            try {
              const result = await sdk.trigger({ function_id: "mem::governance-delete", payload: {
                memoryIds: ids,
                reason: args.reason as string,
                project: args.project,
              } });
              return {
                status_code: 200,
                body: {
                  content: [
                    { type: "text", text: JSON.stringify(result, null, 2) },
                  ],
                },
              };
            } catch {
              return {
                status_code: 200,
                body: {
                  content: [{ type: "text", text: "Governance delete failed" }],
                  isError: true,
                },
              };
            }
          }

          case "memory_snapshot_create": {
            try {
              const result = await sdk.trigger({ function_id: "mem::snapshot-create", payload: {
                message: args.message as string,
              } });
              return {
                status_code: 200,
                body: {
                  content: [
                    { type: "text", text: JSON.stringify(result, null, 2) },
                  ],
                },
              };
            } catch {
              return {
                status_code: 200,
                body: {
                  content: [
                    {
                      type: "text",
                      text: "Snapshots not enabled. Set SNAPSHOT_ENABLED=true",
                    },
                  ],
                  isError: true,
                },
              };
            }
          }

          case "memory_action_create": {
            if (typeof args.title !== "string" || !args.title.trim()) {
              return {
                status_code: 400,
                body: { error: "title is required" },
              };
            }
            if (args.agentId !== undefined && typeof args.agentId !== "string") {
              return { status_code: 400, body: { error: "agentId must be a string" } };
            }
            const creatorId = typeof args.agentId === "string" ? args.agentId.trim() : "";
            if (creatorId.length > 128) {
              return { status_code: 400, body: { error: "agentId must be at most 128 characters" } };
            }
            const edges: Array<{ type: string; targetActionId: string }> = [];
            if (typeof args.requires === "string" && args.requires.trim()) {
              for (const id of args.requires.split(",").map((s: string) => s.trim()).filter(Boolean)) {
                edges.push({ type: "requires", targetActionId: id });
              }
            }
            const tags = typeof args.tags === "string" && args.tags.trim()
              ? args.tags.split(",").map((t: string) => t.trim()).filter(Boolean)
              : [];
            const actionResult = await sdk.trigger({ function_id: "mem::action-create", payload: {
              title: args.title,
              description: args.description,
              priority: args.priority,
              project: args.project,
              tags,
              parentId: args.parentId,
              edges: edges.length > 0 ? edges : undefined,
              createdBy: creatorId || proxyAgentId || getAgentId(),
            } });
            return {
              status_code: 200,
              body: {
                content: [
                  { type: "text", text: JSON.stringify(actionResult, null, 2) },
                ],
              },
            };
          }

          case "memory_action_update": {
            if (typeof args.actionId !== "string" || !args.actionId.trim()) {
              return {
                status_code: 400,
                body: { error: "actionId is required" },
              };
            }
            const updateResult = await sdk.trigger({ function_id: "mem::action-update", payload: {
              actionId: args.actionId,
              status: args.status,
              result: args.result,
              priority: args.priority,
            } });
            return {
              status_code: 200,
              body: {
                content: [
                  { type: "text", text: JSON.stringify(updateResult, null, 2) },
                ],
              },
            };
          }

          case "memory_frontier": {
            const frontierResult = await sdk.trigger({ function_id: "mem::frontier", payload: {
              project: args.project,
              agentId: args.agentId,
              limit: args.limit,
            } });
            return {
              status_code: 200,
              body: {
                content: [
                  { type: "text", text: JSON.stringify(frontierResult, null, 2) },
                ],
              },
            };
          }

          case "memory_next": {
            const nextResult = await sdk.trigger({ function_id: "mem::next", payload: {
              project: args.project,
              agentId: args.agentId,
            } });
            return {
              status_code: 200,
              body: {
                content: [
                  { type: "text", text: JSON.stringify(nextResult, null, 2) },
                ],
              },
            };
          }

          case "memory_lease": {
            if (
              typeof args.actionId !== "string" ||
              typeof args.agentId !== "string" ||
              typeof args.operation !== "string"
            ) {
              return {
                status_code: 400,
                body: { error: "actionId, agentId, and operation are required" },
              };
            }
            const op = args.operation as string;
            let leaseResult;
            if (op === "acquire") {
              leaseResult = await sdk.trigger({ function_id: "mem::lease-acquire", payload: {
                actionId: args.actionId,
                agentId: args.agentId,
                ttlMs: args.ttlMs,
              } });
            } else if (op === "release") {
              leaseResult = await sdk.trigger({ function_id: "mem::lease-release", payload: {
                actionId: args.actionId,
                agentId: args.agentId,
                result: args.result,
              } });
            } else if (op === "renew") {
              leaseResult = await sdk.trigger({ function_id: "mem::lease-renew", payload: {
                actionId: args.actionId,
                agentId: args.agentId,
                ttlMs: args.ttlMs,
              } });
            } else {
              return {
                status_code: 400,
                body: { error: "operation must be acquire, release, or renew" },
              };
            }
            return {
              status_code: 200,
              body: {
                content: [
                  { type: "text", text: JSON.stringify(leaseResult, null, 2) },
                ],
              },
            };
          }

          case "memory_routine_run": {
            if (typeof args.routineId !== "string") {
              return {
                status_code: 400,
                body: { error: "routineId is required" },
              };
            }
            const runResult = await sdk.trigger({ function_id: "mem::routine-run", payload: {
              routineId: args.routineId,
              project: args.project,
              initiatedBy: args.initiatedBy,
            } });
            return {
              status_code: 200,
              body: {
                content: [
                  { type: "text", text: JSON.stringify(runResult, null, 2) },
                ],
              },
            };
          }

          case "memory_signal_send": {
            if (
              typeof args.from !== "string" ||
              typeof args.content !== "string"
            ) {
              return {
                status_code: 400,
                body: { error: "from and content are required" },
              };
            }
            const sigResult = await sdk.trigger({ function_id: "mem::signal-send", payload: {
              from: args.from,
              to: args.to,
              content: args.content,
              type: args.type,
              replyTo: args.replyTo,
            } });
            return {
              status_code: 200,
              body: {
                content: [
                  { type: "text", text: JSON.stringify(sigResult, null, 2) },
                ],
              },
            };
          }

          case "memory_signal_read": {
            if (typeof args.agentId !== "string") {
              return {
                status_code: 400,
                body: { error: "agentId is required" },
              };
            }
            const readResult = await sdk.trigger({ function_id: "mem::signal-read", payload: {
              agentId: args.agentId,
              unreadOnly: args.unreadOnly === true || args.unreadOnly === "true",
              threadId: args.threadId,
              limit: args.limit,
            } });
            return {
              status_code: 200,
              body: {
                content: [
                  { type: "text", text: JSON.stringify(readResult, null, 2) },
                ],
              },
            };
          }

          case "memory_checkpoint": {
            const cpOp = args.operation as string;
            if (!cpOp) {
              return {
                status_code: 400,
                body: { error: "operation is required" },
              };
            }
            let cpResult;
            if (cpOp === "create") {
              const linkedIds = typeof args.linkedActionIds === "string" && args.linkedActionIds.trim()
                ? args.linkedActionIds.split(",").map((s: string) => s.trim())
                : [];
              cpResult = await sdk.trigger({ function_id: "mem::checkpoint-create", payload: {
                name: args.name,
                description: args.description,
                type: args.type,
                linkedActionIds: linkedIds,
              } });
            } else if (cpOp === "resolve") {
              if (typeof args.checkpointId !== "string" || !args.checkpointId.trim()) {
                return {
                  status_code: 400,
                  body: { error: "checkpointId is required for resolve operation" },
                };
              }
              cpResult = await sdk.trigger({ function_id: "mem::checkpoint-resolve", payload: {
                checkpointId: args.checkpointId,
                status: args.status,
              } });
            } else if (cpOp === "list") {
              cpResult = await sdk.trigger({ function_id: "mem::checkpoint-list", payload: {
                status: args.status,
                type: args.type,
              } });
            } else {
              return {
                status_code: 400,
                body: { error: "operation must be create, resolve, or list" },
              };
            }
            return {
              status_code: 200,
              body: {
                content: [
                  { type: "text", text: JSON.stringify(cpResult, null, 2) },
                ],
              },
            };
          }

          case "memory_mesh_sync": {
            const meshResult = await sdk.trigger({ function_id: "mem::mesh-sync", payload: {
              peerId: args.peerId,
              direction: args.direction,
            } });
            return {
              status_code: 200,
              body: {
                content: [
                  { type: "text", text: JSON.stringify(meshResult, null, 2) },
                ],
              },
            };
          }

          case "memory_sentinel_create": {
            let snlConfig: Record<string, unknown> = {};
            if (typeof args.config === "object" && args.config !== null) {
              snlConfig = args.config as Record<string, unknown>;
            } else if (typeof args.config === "string" && args.config.trim()) {
              try { snlConfig = JSON.parse(args.config); } catch { return { status_code: 400, body: { error: "invalid config JSON" } }; }
            }
            const snlLinked = parseCsvList(args.linkedActionIds);
            const expiresInMs = asNumber(args.expiresInMs);
            const name = asNonEmptyString(args.name);
            const type = asNonEmptyString(args.type);
            const payload: {
              name?: string;
              type?: string;
              config: Record<string, unknown>;
              linkedActionIds?: string[];
              expiresInMs?: number;
            } = { config: snlConfig };
            if (name) payload.name = name;
            if (type) payload.type = type;
            if (snlLinked.length) payload.linkedActionIds = snlLinked;
            if (expiresInMs !== undefined) payload.expiresInMs = Math.max(0, expiresInMs);
            const snlResult = await sdk.trigger({
              function_id: "mem::sentinel-create",
              payload,
            });
            return { status_code: 200, body: { content: [{ type: "text", text: JSON.stringify(snlResult, null, 2) }] } };
          }

          case "memory_sentinel_trigger": {
            let snlTrigPayload: unknown;
            if (args.result !== undefined && args.result !== null) {
              if (typeof args.result === "string") {
                try { snlTrigPayload = JSON.parse(args.result); } catch { return { status_code: 400, body: { error: "invalid result JSON" } }; }
              } else {
                snlTrigPayload = args.result;
              }
            }
            const sentinelId = asNonEmptyString(args.sentinelId);
            if (!sentinelId) {
              return {
                status_code: 400,
                body: { error: "sentinelId is required for memory_sentinel_trigger" },
              };
            }
            const snlTrigResult = await sdk.trigger({ function_id: "mem::sentinel-trigger", payload: {
              sentinelId,
              result: snlTrigPayload,
            } });
            return { status_code: 200, body: { content: [{ type: "text", text: JSON.stringify(snlTrigResult, null, 2) }] } };
          }

          case "memory_sketch_create": {
            const title = asNonEmptyString(args.title);
            if (!title) {
              return {
                status_code: 400,
                body: { error: "title is required for memory_sketch_create" },
              };
            }
            const sketchPayload = {
              title,
              description: asNonEmptyString(args.description),
              expiresInMs: asNumber(args.expiresInMs),
              project: asNonEmptyString(args.project),
            };
            const skResult = await sdk.trigger({
              function_id: "mem::sketch-create",
              payload: sketchPayload,
            });
            return { status_code: 200, body: { content: [{ type: "text", text: JSON.stringify(skResult, null, 2) }] } };
          }

          case "memory_sketch_promote": {
            const sketchId = asNonEmptyString(args.sketchId);
            if (!sketchId) {
              return {
                status_code: 400,
                body: { error: "sketchId is required for memory_sketch_promote" },
              };
            }
            const skpResult = await sdk.trigger({ function_id: "mem::sketch-promote", payload: {
              sketchId,
              project: args.project,
            } });
            return { status_code: 200, body: { content: [{ type: "text", text: JSON.stringify(skpResult, null, 2) }] } };
          }

          case "memory_crystallize": {
            if (typeof args.actionIds !== "string" || !args.actionIds.trim()) {
              return { status_code: 400, body: { error: "actionIds is required" } };
            }
            const crysIds = args.actionIds.split(",").map((s: string) => s.trim()).filter(Boolean);
            const crysResult = await sdk.trigger({ function_id: "mem::crystallize", payload: {
              actionIds: crysIds,
              project: args.project,
              sessionId: args.sessionId,
            } });
            return { status_code: 200, body: { content: [{ type: "text", text: JSON.stringify(crysResult, null, 2) }] } };
          }

          case "memory_diagnose": {
            const diagCats = typeof args.categories === "string" && args.categories.trim()
              ? args.categories.split(",").map((s: string) => s.trim()).filter(Boolean)
              : undefined;
            const diagResult = await sdk.trigger({ function_id: "mem::diagnose", payload: { categories: diagCats } });
            return { status_code: 200, body: { content: [{ type: "text", text: JSON.stringify(diagResult, null, 2) }] } };
          }

          case "memory_heal": {
            const healCats = typeof args.categories === "string" && args.categories.trim()
              ? args.categories.split(",").map((s: string) => s.trim()).filter(Boolean)
              : undefined;
            const healResult = await sdk.trigger({ function_id: "mem::heal", payload: {
              categories: healCats,
              dryRun: args.dryRun === true || args.dryRun === "true",
            } });
            return { status_code: 200, body: { content: [{ type: "text", text: JSON.stringify(healResult, null, 2) }] } };
          }

          case "memory_facet_tag": {
            const fctResult = await sdk.trigger({ function_id: "mem::facet-tag", payload: {
              targetId: args.targetId,
              targetType: args.targetType,
              dimension: args.dimension,
              value: args.value,
            } });
            return { status_code: 200, body: { content: [{ type: "text", text: JSON.stringify(fctResult, null, 2) }] } };
          }

          case "memory_facet_query": {
            if (args.matchAll !== undefined && typeof args.matchAll !== "string") {
              return { status_code: 400, body: { error: "matchAll must be a string" } };
            }
            if (args.matchAny !== undefined && typeof args.matchAny !== "string") {
              return { status_code: 400, body: { error: "matchAny must be a string" } };
            }
            const fqAll = typeof args.matchAll === "string" && args.matchAll.trim()
              ? args.matchAll.split(",").map((s: string) => s.trim()).filter(Boolean)
              : undefined;
            const fqAny = typeof args.matchAny === "string" && args.matchAny.trim()
              ? args.matchAny.split(",").map((s: string) => s.trim()).filter(Boolean)
              : undefined;
            const fqResult = await sdk.trigger({ function_id: "mem::facet-query", payload: {
              matchAll: fqAll,
              matchAny: fqAny,
              targetType: args.targetType,
            } });
            return { status_code: 200, body: { content: [{ type: "text", text: JSON.stringify(fqResult, null, 2) }] } };
          }

          case "memory_verify": {
            if (!args.id || typeof args.id !== "string") {
              return { status_code: 400, body: { error: "id is required" } };
            }
            const project = asNonEmptyString(args.project);
            if (!project) {
              return { status_code: 400, body: { error: "project is required" } };
            }
            const verifyResult = await sdk.trigger({ function_id: "mem::verify", payload: { id: args.id, project } });
            return mcpToolResult(
              verifyResult,
              Boolean(
                verifyResult &&
                typeof verifyResult === "object" &&
                (verifyResult as { success?: boolean }).success === false,
              ),
            );
          }

          case "memory_lesson_save": {
            if (typeof args.content !== "string" || !args.content.trim()) {
              return { status_code: 400, body: { error: "content is required" } };
            }
            const project = asNonEmptyString(args.project);
            if (!project || project === "*") {
              return {
                status_code: 400,
                body: {
                  error:
                    "exact project is required for memory_lesson_save; '*' is read-only",
                },
              };
            }
            const lessonTags = typeof args.tags === "string" && args.tags.trim()
              ? args.tags.split(",").map((t: string) => t.trim()).filter(Boolean)
              : [];
            const sourceIds = parseStrictCsvList(args.sourceIds);
            if (sourceIds === null) {
              return {
                status_code: 400,
                body: { error: "sourceIds must contain only non-empty strings" },
              };
            }
            if (args.sources !== undefined && !Array.isArray(args.sources)) {
              return { status_code: 400, body: { error: "sources must be an array" } };
            }
            const normalizedSourceIds = normalizeLessonSourceIds(sourceIds);
            if (normalizedSourceIds === null) return { status_code: 400, body: { error: "sourceIds must contain at most " + LESSON_SOURCE_IDS_MAX + " valid IDs" } };
            const lessonSaveResult = await sdk.trigger({ function_id: "mem::lesson-save", payload: {
              content: args.content,
              context: args.context || "",
              confidence: args.confidence,
              project,
              tags: lessonTags,
              source: "manual",
              sourceIds: normalizedSourceIds,
              sources: args.sources,
            } });
            if (
              lessonSaveResult &&
              typeof lessonSaveResult === "object" &&
              (lessonSaveResult as { success?: boolean }).success === false
            ) {
              return mcpToolResult(lessonSaveResult, true);
            }
            return mcpToolResult(lessonSaveResult);
          }

          case "memory_lesson_recall": {
            if (typeof args.query !== "string" || !args.query.trim()) {
              return { status_code: 400, body: { error: "query is required" } };
            }
            const project = asNonEmptyString(args.project);
            if (!project) {
              return {
                status_code: 400,
                body: { error: "project is required for memory_lesson_recall" },
              };
            }
            const lessonRecallResult = await sdk.trigger({ function_id: "mem::lesson-recall", payload: {
              query: args.query,
              project,
              minConfidence: args.minConfidence,
              limit: args.limit,
            } });
            return { status_code: 200, body: { content: [{ type: "text", text: JSON.stringify(lessonRecallResult, null, 2) }] } };
          }

          case "memory_lesson_delete": {
            if (typeof args.lessonId !== "string" || !args.lessonId.trim()) {
              return { status_code: 400, body: { error: "lessonId is required" } };
            }
            const lessonDeleteResult = await sdk.trigger({ function_id: "mem::lesson-delete", payload: {
              lessonId: args.lessonId.trim(),
              project: args.project,
            } });
            return { status_code: 200, body: { content: [{ type: "text", text: JSON.stringify(lessonDeleteResult, null, 2) }] } };
          }

          case "memory_reflect": {
            const reflectResult = await sdk.trigger({ function_id: "mem::reflect", payload: {
              project: args.project,
              maxClusters: args.maxClusters,
            } });
            return insightHttpResponse(reflectResult, true);
          }

          case "memory_insight_list": {
            const insightListResult = await sdk.trigger({ function_id: "mem::insight-list", payload: {
              project: args.project,
              minConfidence: args.minConfidence,
              limit: args.limit,
            } });
            return insightHttpResponse(insightListResult, true);
          }

          case "memory_obsidian_export": {
            const exportTypes = typeof args.types === "string" && args.types.trim()
              ? args.types.split(",").map((t: string) => t.trim()).filter(Boolean)
              : undefined;
            const obsidianResult = await sdk.trigger({ function_id: "mem::obsidian-export", payload: {
              vaultDir: args.vaultDir,
              types: exportTypes,
            } });
            return { status_code: 200, body: { content: [{ type: "text", text: JSON.stringify(obsidianResult, null, 2) }] } };
          }

          case "memory_slot_list": {
            const result = await sdk.trigger({ function_id: "mem::slot-list", payload: { project: args.project, scope: args.scope } });
            return {
              status_code: 200,
              body: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] },
            };
          }

          case "memory_slot_get": {
            const label = asNonEmptyString(args.label);
            if (!label) return { status_code: 400, body: { error: "label required" } };
            const result = await sdk.trigger({ function_id: "mem::slot-get", payload: { label, project: args.project, scope: args.scope } });
            return {
              status_code: 200,
              body: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] },
            };
          }

          case "memory_slot_create": {
            const label = asNonEmptyString(args.label);
            if (!label) return { status_code: 400, body: { error: "label required" } };
            const payload: Record<string, unknown> = { label, project: args.project };
            if (typeof args.content === "string") payload.content = args.content;
            if (typeof args.description === "string") payload.description = args.description;
            if (typeof args.sizeLimit === "number") payload.sizeLimit = args.sizeLimit;
            // Accept boolean and string-boolean forms; MCP clients bind either
            // depending on their JSON schema wrapper.
            if (args.pinned === false || args.pinned === "false") payload.pinned = false;
            else if (args.pinned === true || args.pinned === "true") payload.pinned = true;
            if (args.scope !== undefined) payload.scope = args.scope;
            const result = await sdk.trigger({ function_id: "mem::slot-create", payload });
            return {
              status_code: 200,
              body: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] },
            };
          }

          case "memory_slot_append": {
            const label = asNonEmptyString(args.label);
            const text = typeof args.text === "string" ? args.text : null;
            if (!label || !text) return { status_code: 400, body: { error: "label and text required" } };
            const result = await sdk.trigger({ function_id: "mem::slot-append", payload: { label, text, project: args.project, scope: args.scope } });
            return {
              status_code: 200,
              body: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] },
            };
          }

          case "memory_slot_replace": {
            const label = asNonEmptyString(args.label);
            if (!label || typeof args.content !== "string") {
              return { status_code: 400, body: { error: "label and content (string) required" } };
            }
            const result = await sdk.trigger({ function_id: "mem::slot-replace", payload: { label, content: args.content, project: args.project, scope: args.scope } });
            return {
              status_code: 200,
              body: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] },
            };
          }

          case "memory_slot_delete": {
            const label = asNonEmptyString(args.label);
            if (!label) return { status_code: 400, body: { error: "label required" } };
            const result = await sdk.trigger({ function_id: "mem::slot-delete", payload: { label, project: args.project, scope: args.scope } });
            return {
              status_code: 200,
              body: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] },
            };
          }

          case "memory_commit_lookup": {
            const sha = asNonEmptyString(args.sha);
            if (!sha) return { status_code: 400, body: { error: "sha required" } };
            const link = await kv.get(KV.commits, sha);
            if (!link) {
              return {
                status_code: 200,
                body: { content: [{ type: "text", text: JSON.stringify({ commit: null, sessions: [] }, null, 2) }] },
              };
            }
            const linkRecord = link as { sessionIds?: string[] };
            const fetched = await Promise.all(
              (linkRecord.sessionIds ?? []).map((sid) =>
                kv.get<Session>(KV.sessions, sid),
              ),
            );
            const sessions = fetched.filter(
              (session): session is Session =>
                session !== null && !isExcludedCodexAmbientSession(session),
            );
            const visibleLink = {
              ...(link as Record<string, unknown>),
              sessionIds: sessions.map((session) => session.id),
            };
            return {
              status_code: 200,
              body: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({ commit: visibleLink, sessions }, null, 2),
                  },
                ],
              },
            };
          }

          case "memory_commits": {
            const branch = typeof args.branch === "string" ? args.branch : undefined;
            const repo = typeof args.repo === "string" ? args.repo : undefined;
            const limit = Math.max(1, Math.min(500, asNumber(args.limit, 100) ?? 100));
            const all = await kv.list(KV.commits);
            const visibleSessionIds = new Set(
              (await kv.list<Session>(KV.sessions))
                .filter((session) => !isExcludedCodexAmbientSession(session))
                .map((session) => session.id),
            );
            const filtered = (all as Array<{ branch?: string; repo?: string; linkedAt?: string }>)
              .filter((c) => !branch || c.branch === branch)
              .filter((c) => !repo || c.repo === repo)
              .sort((a, b) => ((a.linkedAt ?? "") < (b.linkedAt ?? "") ? 1 : -1))
              .slice(0, limit)
              .map((commit) => {
                const sessionIds = Array.isArray(
                  (commit as { sessionIds?: unknown }).sessionIds,
                )
                  ? ((commit as { sessionIds: string[] }).sessionIds ?? []).filter(
                      (sessionId) => visibleSessionIds.has(sessionId),
                    )
                  : [];
                return { ...commit, sessionIds };
              });
            return {
              status_code: 200,
              body: { content: [{ type: "text", text: JSON.stringify({ commits: filtered }, null, 2) }] },
            };
          }

          default:
            return {
              status_code: 400,
              body: { error: `Unknown tool: ${name}` },
            };
        }
      } catch (err) {
        return {
          status_code: 500,
          body: {
            error: "Internal error",
          },
        };
      }
    };
  sdk.registerFunction("mcp::tools::call", callTool);
  sdk.registerTrigger({
    type: "http",
    function_id: "mcp::tools::call",
    config: { api_path: "/agentmemory/mcp/call", http_method: "POST" },
  });

  const MCP_RESOURCES = [
    {
      uri: "agentmemory://status",
      name: "Agent Memory Status",
      description: "Current session count, memory count, and health status",
      mimeType: "application/json",
    },
    {
      uri: "agentmemory://project/{name}/profile",
      name: "Project Profile",
      description:
        "Top concepts, frequently modified files, and conventions for a project",
      mimeType: "application/json",
    },
    {
      uri: "agentmemory://project/{name}/recent",
      name: "Recent Sessions",
      description: "Last 5 session summaries for a project",
      mimeType: "application/json",
    },
    {
      uri: "agentmemory://memories/latest",
      name: "Latest Memories",
      description: "Top 10 latest memories with their type and strength",
      mimeType: "application/json",
    },
    {
      uri: "agentmemory://graph/stats",
      name: "Knowledge Graph Stats",
      description: "Node and edge counts by type in the knowledge graph",
      mimeType: "application/json",
    },
    {
      uri: "agentmemory://team/{id}/profile",
      name: "Team Profile",
      description: "Team memory profile with shared concepts and patterns",
      mimeType: "application/json",
    },
  ];

  const listResources =
    async (req: ApiRequest): Promise<McpResponse> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      return { status_code: 200, body: { resources: MCP_RESOURCES } };
    };
  sdk.registerFunction("mcp::resources::list", listResources);
  sdk.registerTrigger({
    type: "http",
    function_id: "mcp::resources::list",
    config: { api_path: "/agentmemory/mcp/resources", http_method: "GET" },
  });

  const readResource =
    async (req: ApiRequest<{ uri: string; agentId?: string }>): Promise<McpResponse> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;

      const uri = req.body?.uri;
      if (!uri || typeof uri !== "string") {
        return { status_code: 400, body: { error: "uri is required" } };
      }

      try {
        if (uri === "agentmemory://status") {
          const countScope = async (scope: string): Promise<number> =>
            typeof kv.count === "function"
              ? kv.count(scope)
              : (await kv.list(scope)).length;
          // Codex ambient and capture-excluded sessions cannot be identified from keys alone.
          const sessions = await kv.list<Session>(KV.sessions);
          const sessionCount = sessions.filter(session => session && !isExcludedCodexAmbientSession(session)).length;
          const memoryCount = await countScope(KV.memories);
          const healthCount = await countScope(KV.health).catch(() => 0);
          return {
            status_code: 200,
            body: {
              contents: [
                {
                  uri,
                  mimeType: "application/json",
                  text: JSON.stringify({
                    ...(process.env.AGENTMEMORY_CODEX_SOURCE_ROOT ? {
                      nativeCapture: attachCodexCaptureBatch(await readCodexSourceStatus(kv, getAgentId() ?? ""), nativeSourceStatus?.()),
                    } : {}),
                    sessionCount,
                    memoryCount,
                    healthStatus:
                      healthCount > 0 ? "available" : "no-data",
                  }),
                },
              ],
            },
          };
        }

        const projectProfileMatch = uri.match(
          /^agentmemory:\/\/project\/(.+)\/profile$/,
        );
        if (projectProfileMatch) {
          let projectName: string;
          try {
            projectName = decodeURIComponent(projectProfileMatch[1]);
          } catch {
            return {
              status_code: 400,
              body: { error: "Invalid percent-encoding in URI" },
            };
          }
          const profile = await sdk.trigger({ function_id: "mem::profile", payload: {
            project: projectName,
          } });
          return {
            status_code: 200,
            body: {
              contents: [
                {
                  uri,
                  mimeType: "application/json",
                  text: JSON.stringify(profile),
                },
              ],
            },
          };
        }

        const projectRecentMatch = uri.match(
          /^agentmemory:\/\/project\/(.+)\/recent$/,
        );
        if (projectRecentMatch) {
          let projectName: string;
          try {
            projectName = decodeURIComponent(projectRecentMatch[1]);
          } catch {
            return {
              status_code: 400,
              body: { error: "Invalid percent-encoding in URI" },
            };
          }
          const archived = await readArchiveVisibility(kv);
          const agentId = resolveReadAgentId(req.body?.agentId, "project/recent");
          const sessions = selectSessionPage(await kv.list<Session>(KV.sessions), {
            project: projectName, agentId: req.body?.agentId, limit: Number.MAX_SAFE_INTEGER,
            offset: 0, order: "desc",
          }, archived).sessions;
          const byId = new Map(sessions.map(session => [session.id, session]));
          const candidates = (await kv.list<SessionSummary>(KV.summaries))
            .filter(summary => byId.has(summary.sessionId))
            .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
          const filtered: SessionSummary[] = [];
          for (const candidate of candidates) {
            const summary = await readVisibleSessionSummary(kv, byId.get(candidate.sessionId)!, archived, agentId, candidate);
            if (summary) filtered.push(summary);
            if (filtered.length === 5) break;
          }
          return {
            status_code: 200,
            body: {
              contents: [
                {
                  uri,
                  mimeType: "application/json",
                  text: JSON.stringify(filtered),
                },
              ],
            },
          };
        }

        if (uri === "agentmemory://memories/latest") {
          const archived = await readArchiveVisibility(kv);
          const agentId = resolveReadAgentId(req.body?.agentId, "memories/latest");
          const memories = await collectAll<Memory>(kv, KV.memories);
          const latest = currentMemoryHeads(memories)
            .filter((m) => m.isLatest && !archived({ kind: "memory", id: m.id })
              && (agentId === undefined || m.agentId === agentId))
            .sort(
              (a, b) =>
                new Date(b.updatedAt).getTime() -
                new Date(a.updatedAt).getTime(),
            )
            .slice(0, 10)
            .map((m) => ({
              id: m.id,
              title: m.title,
              type: m.type,
              strength: m.strength,
            }));
          return {
            status_code: 200,
            body: {
              contents: [
                {
                  uri,
                  mimeType: "application/json",
                  text: JSON.stringify(latest),
                },
              ],
            },
          };
        }

        if (uri === "agentmemory://graph/stats") {
          try {
            const stats = await sdk.trigger({
              function_id: "mem::graph-stats",
              payload: {},
            });
            return {
              status_code: 200,
              body: {
                contents: [
                  {
                    uri,
                    mimeType: "application/json",
                    text: JSON.stringify(stats),
                  },
                ],
              },
            };
          } catch {
            return {
              status_code: 200,
              body: {
                contents: [
                  {
                    uri,
                    mimeType: "application/json",
                    text: JSON.stringify({
                      totalNodes: null,
                      totalEdges: null,
                      nodesByType: {},
                      edgesByType: {},
                      fromSnapshot: false,
                      fromIndex: false,
                      available: false,
                      coverage: "unknown",
                      warning: "Graph stats are unavailable. Check agentmemory graph-index status.",
                    }),
                  },
                ],
              },
            };
          }
        }

        const teamProfileMatch = uri.match(
          /^agentmemory:\/\/team\/(.+)\/profile$/,
        );
        if (teamProfileMatch) {
          try {
            const teamId = decodeURIComponent(teamProfileMatch[1]);
            const items = await kv.list(KV.teamShared(teamId));
            return {
              status_code: 200,
              body: {
                contents: [
                  {
                    uri,
                    mimeType: "application/json",
                    text: JSON.stringify({
                      teamId,
                      sharedItems: items.length,
                    }),
                  },
                ],
              },
            };
          } catch {
            return {
              status_code: 200,
              body: {
                contents: [
                  {
                    uri,
                    mimeType: "application/json",
                    text: JSON.stringify({
                      teamId: teamProfileMatch[1],
                      sharedItems: 0,
                    }),
                  },
                ],
              },
            };
          }
        }

        return {
          status_code: 404,
          body: { error: `Unknown resource: ${uri}` },
        };
      } catch {
        return { status_code: 500, body: { error: "Internal error" } };
      }
    };
  sdk.registerFunction("mcp::resources::read", readResource);
  sdk.registerTrigger({
    type: "http",
    function_id: "mcp::resources::read",
    config: {
      api_path: "/agentmemory/mcp/resources/read",
      http_method: "POST",
    },
  });

  const MCP_PROMPTS = [
    {
      name: "recall_context",
      description:
        "Search observations and memories to build context for a task",
      arguments: [
        {
          name: "task_description",
          description: "What you are working on",
          required: true,
        },
      ],
    },
    {
      name: "session_handoff",
      description:
        "Generate a handoff summary for continuing work in a new session",
      arguments: [
        {
          name: "session_id",
          description: "Session ID to hand off from",
          required: true,
        },
      ],
    },
    {
      name: "detect_patterns",
      description: "Detect recurring patterns across sessions for a project",
      arguments: [
        {
          name: "project",
          description: "Project path to analyze (optional)",
          required: false,
        },
      ],
    },
  ];

  const listPrompts =
    async (req: ApiRequest): Promise<McpResponse> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      return { status_code: 200, body: { prompts: MCP_PROMPTS } };
    };
  sdk.registerFunction("mcp::prompts::list", listPrompts);
  sdk.registerTrigger({
    type: "http",
    function_id: "mcp::prompts::list",
    config: { api_path: "/agentmemory/mcp/prompts", http_method: "GET" },
  });

  const getPrompt =
    async (
      req: ApiRequest<{ name: string; arguments?: Record<string, string> }>,
    ): Promise<McpResponse> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;

      const promptName = req.body?.name;
      if (!promptName || typeof promptName !== "string") {
        return { status_code: 400, body: { error: "name is required" } };
      }

      const promptArgs = req.body?.arguments || {};

      try {
        switch (promptName) {
          case "recall_context": {
            const taskDesc = promptArgs.task_description;
            if (typeof taskDesc !== "string" || !taskDesc.trim()) {
              return {
                status_code: 400,
                body: {
                  error:
                    "task_description argument is required and must be a string",
                },
              };
            }
            // #817: mem::search now enforces agent-scope upstream when
            // AGENTMEMORY_AGENT_SCOPE=isolated, so the search half of
            // this prompt is safe by default.
            const searchResult = await sdk
              .trigger({
                function_id: "mem::search",
                payload: { query: taskDesc, limit: 10 },
              })
              .catch(() => ({ results: [] }));
            const archived = await readArchiveVisibility(kv);
            const memories = await collectAll<Memory>(kv, KV.memories);
            // #817: also filter the memory list. recall_context's
            // second source is the latest-memory feed, which leaks
            // cross-agent rows when isolated mode is on. Mirror the
            // search-side filter explicitly here; the upstream filter
            // doesn't apply to a raw kv.list.
            //
            // Fail-closed: if isolated mode is on but no AGENT_ID is
            // available, return an empty `relevant` array rather than
            // letting every memory through. The mem::search call
            // above already throws in this case, but the kv.list feed
            // is a separate path that has to enforce isolation on its
            // own.
            const isolated = isAgentScopeIsolated();
            const activeAgentId = isolated ? getAgentId() : undefined;
            const relevant =
              isolated && activeAgentId === undefined
                ? []
                : memories
                    .filter((m) => m.isLatest)
                    .filter((m) => !archived({ kind: "memory", id: m.id }))
                    .filter(
                      (m) =>
                        activeAgentId === undefined ||
                        m.agentId === activeAgentId,
                    )
                    .slice(0, 5);
            return {
              status_code: 200,
              body: {
                messages: [
                  {
                    role: "user",
                    content: {
                      type: "text",
                      text: `Here is relevant context from past sessions for the task: "${taskDesc}"\n\n## Past Observations\n${JSON.stringify(searchResult, null, 2)}\n\n## Relevant Memories\n${JSON.stringify(relevant, null, 2)}`,
                    },
                  },
                ],
              },
            };
          }

          case "session_handoff": {
            const sessionId = promptArgs.session_id;
            if (typeof sessionId !== "string" || !sessionId.trim()) {
              return {
                status_code: 400,
                body: {
                  error: "session_id argument is required and must be a string",
                },
              };
            }
            const session = await kv.get<Session>(KV.sessions, sessionId);
            const parsedAgent = parseAgentId(promptArgs.agentId);
            if (!parsedAgent.valid) return parsedAgent.response;
            const agentId = resolveReadAgentId(parsedAgent.value, "session_handoff");
            const archived = await readArchiveVisibility(kv);
            const visible = session && selectSessionPage([session], {
              project: "*", sessionId, agentId: parsedAgent.value, limit: 1, offset: 0, order: "desc",
            }, archived).sessions[0];
            if (!visible) {
              return { status_code: 404, body: { error: "session not found" } };
            }
            const summary = await readVisibleSessionSummary(kv, visible, archived, agentId);
            return {
              status_code: 200,
              body: {
                messages: [
                  {
                    role: "user",
                    content: {
                      type: "text",
                      text: `## Session Handoff\n\n### Session\n${JSON.stringify(visible, null, 2)}\n\n### Summary\n${JSON.stringify(summary || "No summary available", null, 2)}`,
                    },
                  },
                ],
              },
            };
          }

          case "detect_patterns": {
            if (
              promptArgs.project !== undefined &&
              typeof promptArgs.project !== "string"
            ) {
              return {
                status_code: 400,
                body: { error: "project argument must be a string" },
              };
            }
            const result = await sdk.trigger({ function_id: "mem::patterns", payload: {
              project: promptArgs.project || undefined,
            } });
            return {
              status_code: 200,
              body: {
                messages: [
                  {
                    role: "user",
                    content: {
                      type: "text",
                      text: `## Pattern Analysis\n\n${JSON.stringify(result, null, 2)}`,
                    },
                  },
                ],
              },
            };
          }

          default:
            return {
              status_code: 400,
              body: { error: `Unknown prompt: ${promptName}` },
            };
        }
      } catch {
        return { status_code: 500, body: { error: "Internal error" } };
      }
    };
  sdk.registerFunction("mcp::prompts::get", getPrompt);
  sdk.registerTrigger({
    type: "http",
    function_id: "mcp::prompts::get",
    config: { api_path: "/agentmemory/mcp/prompts/get", http_method: "POST" },
  });

  const knownTools = new Set(getAllTools().map((t) => t.name));
  sdk.registerFunction(
    "mcp::http",
    createMcpHttpHandler({
      secret,
      isKnownTool: (name) => knownTools.has(name),
      rest: { listTools, callTool, listResources, readResource, listPrompts, getPrompt },
    }),
  );
  for (const http_method of ["POST", "GET", "DELETE"]) {
    sdk.registerTrigger({
      type: "http",
      function_id: "mcp::http",
      config: { api_path: MCP_HTTP_PATH, http_method },
    });
  }
}
