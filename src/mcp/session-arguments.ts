import { parseSessionQuery } from "../functions/session-query.js";

export function parseSessionArguments(args: Record<string, unknown>): Record<string, string> {
  const query = parseSessionQuery(args);
  if ("error" in query) throw new Error(query.error);
  const params: Record<string, string> = { project: query.project, limit: String(query.limit) };
  if (query.offset) params.offset = String(query.offset);
  if (query.cursor) params.cursor = query.cursor;
  if (query.sessionId) params.sessionId = query.sessionId;
  if (query.agentId) params.agentId = query.agentId;
  if (query.includeExcluded) params.includeExcluded = "true";
  return params;
}
