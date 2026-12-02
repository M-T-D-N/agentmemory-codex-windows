import { decodeCursor, encodeCursor } from "../state/list-query.js";
import type { Session } from "../types.js";
import { resolveReadAgentId } from "./read-agent-scope.js";
import { isExcludedCodexAmbientSession } from "./observation-visibility.js";
import type { ArchiveVisibility } from "./archive.js";

export interface SessionQuery {
  project: string;
  sessionId?: string;
  agentId?: string;
  includeExcluded?: boolean;
  limit: number;
  offset: number;
  cursor?: string;
  order: "asc" | "desc";
}

export function parseSessionQuery(args: Record<string, unknown>): SessionQuery | { error: string } {
  const project = typeof args.project === "string" ? args.project.trim() : "";
  if (!project || project.length > 512) {
    return { error: "project is required; use '*' only for a deliberate cross-project read" };
  }
  for (const key of ["sessionId", "agentId"] as const) {
    const value = args[key];
    if (value !== undefined && (typeof value !== "string" || !value.trim() || value.length > 512)) {
      return { error: key + " must be a non-empty string of at most 512 characters" };
    }
  }
  for (const [key, minimum] of [["limit", 1], ["offset", 0]] as const) {
    const value = args[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum)) {
      return { error: key + " must be an integer >= " + minimum };
    }
  }
  if (args.includeExcluded !== undefined && typeof args.includeExcluded !== "boolean") {
    return { error: "includeExcluded must be a boolean" };
  }
  if (args.cursor !== undefined && (typeof args.cursor !== "string" || !isSessionCursor(args.cursor.trim()))) {
    return { error: "cursor must be a session continuation token" };
  }
  const sessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : undefined;
  if (args.includeExcluded === true && (project === "*" || !sessionId)) {
    return { error: "includeExcluded requires an exact project and sessionId" };
  }
  return { project, sessionId, cursor: typeof args.cursor === "string" ? args.cursor.trim() || undefined : undefined,
    agentId: typeof args.agentId === "string" ? args.agentId.trim() : undefined,
    includeExcluded: args.includeExcluded === true,
    limit: Math.min(500, typeof args.limit === "number" ? args.limit : 20),
    offset: typeof args.offset === "number" ? args.offset : 0, order: "desc",
  };
}

export function isSessionCursor(cursor: string): boolean {
  if (!cursor) return true;
  const pos = decodeCursor(cursor);
  return !!pos && ((typeof pos.key === "string" && typeof pos.id === "string" && !!pos.id)
    || (pos.offset !== undefined && Number.isSafeInteger(pos.offset) && pos.offset >= 0));
}

type SessionPosition = Pick<Session, "startedAt" | "id">;
function compareSessions(a: SessionPosition, b: SessionPosition, order: SessionQuery["order"]): number {
  const time = String(a.startedAt ?? "").localeCompare(String(b.startedAt ?? ""));
  return (order === "desc" ? -time : time) || a.id.localeCompare(b.id);
}

export function pageSessions<T extends SessionPosition>(
  ordered: T[], cursor: string | undefined, limit: number, offset: number, order: SessionQuery["order"],
) {
  const position = decodeCursor(cursor);
  let start = position?.offset ?? offset;
  if (position?.key !== undefined && position.id) {
    const boundary = { startedAt: position.key, id: position.id };
    const next = ordered.findIndex(row => compareSessions(row, boundary, order) > 0);
    start = next === -1 ? ordered.length : next;
  }
  const page = ordered.slice(start, start + limit);
  const last = page.at(-1);
  const nextOffset = last && start + page.length < ordered.length ? start + page.length : null;
  const nextCursor = nextOffset !== null && last ? encodeCursor({ key: last.startedAt ?? "", id: last.id }) : null;
  return { page, offset: start, nextOffset, nextCursor };
}

export function selectSessionPage(sessions: Session[], query: SessionQuery, archived?: ArchiveVisibility) {
  const filterAgent = resolveReadAgentId(query.agentId, "mem::sessions");
  const filtered = sessions
    .filter(s => s && typeof s.id === "string" && !!s.id.trim()
      && typeof s.project === "string" && !!s.project.trim())
    .filter(s => query.includeExcluded || !isExcludedCodexAmbientSession(s))
    .filter(s => !archived?.({ kind: "session", id: s.id }))
    .filter(s => query.project === "*" || s.project === query.project)
    .filter(s => !query.sessionId || s.id === query.sessionId)
    .filter(s => !filterAgent || s.agentId === filterAgent)
    .sort((a, b) => compareSessions(a, b, query.order));
  const paged = pageSessions(filtered, query.cursor, query.limit, query.offset, query.order);
  const page = paged.page.map(session => {
    const { summary: _summary, ...visible } = session;
    if (!archived?.hasArchivedObservations(session.id)) return visible;
    const { firstPrompt: _prompt, ...withoutArchivedPrompt } = visible;
    return withoutArchivedPrompt;
  });
  return { sessions: page, total: filtered.length, limit: query.limit, offset: paged.offset,
    nextOffset: paged.nextOffset, nextCursor: paged.nextCursor };
}
