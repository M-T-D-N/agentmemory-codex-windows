import { readArchiveVisibility } from "./archive.js";
import { resolveReadAgentId } from "./read-agent-scope.js";
import type { IIIClient } from "iii-sdk";
import type { CompressedObservation, Session } from "../types.js";
import { KV } from "../state/schema.js";
import { StateKV } from "../state/kv.js";
import { ensureProjectSessionIndex, getProjectSessionIndex } from "../state/session-index.js";
import { recordAudit } from "./audit.js";
import { recordAccessBatch } from "./access-tracker.js";
import { logger } from "../logger.js";
import {
  isExcludedCodexAmbientSession,
  sanitizeCodexAmbientObservation,
} from "./observation-visibility.js";

const SESSION_LOAD_CONCURRENCY = 4;
const MAX_HISTORY_SESSIONS = 15;

async function projectSessions(
  kv: StateKV,
  project: string,
  currentSessionId: string,
): Promise<Session[]> {
  const entries = await getProjectSessionIndex(kv, project);
  if (entries === null) {
    const scanned = (await kv.list<Session>(KV.sessions)).filter((s) => s.project === project);
    await ensureProjectSessionIndex(
      kv,
      project,
      scanned.map((s) => ({
        id: s.id,
        startedAt: s.startedAt,
        ...(s.agentId ? { agentId: s.agentId } : {}),
      })),
    ).catch(() => {});
    return scanned;
  }
  const candidates = entries
    .filter((entry) => entry.id !== currentSessionId)
    .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
  const sessions: Session[] = [];
  for (let offset = 0; offset < candidates.length && sessions.length < MAX_HISTORY_SESSIONS; offset += MAX_HISTORY_SESSIONS) {
    const fetched = await Promise.all(
      candidates
        .slice(offset, offset + MAX_HISTORY_SESSIONS)
        .map((entry) => kv.get<Session>(KV.sessions, entry.id).catch(() => null)),
    );
    for (const session of fetched) {
      if (session !== null && session.project === project && sessions.length < MAX_HISTORY_SESSIONS) sessions.push(session);
    }
  }
  return sessions;
}

interface FileHistory {
  file: string;
  observations: Array<{
    sessionId: string;
    obsId: string;
    type: string;
    title: string;
    narrative: string;
    importance: number;
    timestamp: string;
  }>;
}

export function registerFileIndexFunction(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction("mem::file-context", 
    async (
      data: { sessionId?: string; files?: string[]; project?: string; agentId?: string } | undefined,
    ) => {
      if (data?.project !== undefined && (typeof data.project !== "string" || !data.project.trim())) throw Error("project must be a non-empty string");
      const sessionId =
        data && typeof data.sessionId === "string" ? data.sessionId.trim() : "";
      const normalizedProject =
        typeof data?.project === "string" ? data.project.trim() : undefined;
      const files = Array.isArray(data?.files)
        ? data!.files
            .map((file) => (typeof file === "string" ? file.trim() : ""))
            .filter(Boolean)
        : [];
      if (files.length === 0) {
        await recordAudit(kv, "observe", "mem::file-context", [sessionId || "unknown"], {
          error: "invalid_payload",
          hasSessionId: !!sessionId,
          hasProject: !!normalizedProject,
          fileCount: files.length,
        });
        return { context: "", files: [] };
      }
      const results: FileHistory[] = [];
      const archived = await readArchiveVisibility(kv);
      const agentId = resolveReadAgentId(data?.agentId, "mem::file-context");

      const sessions = normalizedProject && normalizedProject !== "*"
        ? await projectSessions(kv, normalizedProject, sessionId)
        : await kv.list<Session>(KV.sessions);
      let otherSessions = sessionId
        ? sessions.filter(
            (session) =>
              session.id !== sessionId && !isExcludedCodexAmbientSession(session),
          )
        : sessions.filter(
            (session) => !isExcludedCodexAmbientSession(session),
          );
      otherSessions = otherSessions.filter(s => !archived({ kind: "session", id: s.id }) && (agentId === undefined || s.agentId === agentId));
      if (normalizedProject && normalizedProject !== "*") {
        otherSessions = otherSessions.filter((s) => s.project === normalizedProject);
      }
      otherSessions = otherSessions
        .sort(
          (a, b) =>
            new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
        )
        .slice(0, MAX_HISTORY_SESSIONS);

      const obsCache = new Map<string, CompressedObservation[]>();
      let next = 0;
      const loadNext = async (): Promise<void> => {
        while (next < otherSessions.length) {
          const session = otherSessions[next++];
          const observations = await kv.list<CompressedObservation>(
            KV.observations(session.id),
          );
          obsCache.set(
            session.id,
            observations
              .map((observation) => sanitizeCodexAmbientObservation(observation))
              .filter(
                (observation): observation is CompressedObservation => observation !== null && !archived({ kind: "observation", id: observation.id, sessionId: session.id }) && (agentId === undefined || observation.agentId === agentId),
              ),
          );
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(SESSION_LOAD_CONCURRENCY, otherSessions.length) }, loadNext),
      );

      for (const file of files) {
        const history: FileHistory = { file, observations: [] };
        const normalizedFile = file.replace(/^\.\//, "");

        for (const session of otherSessions) {
          const observations = obsCache.get(session.id) || [];

          for (const obs of observations) {
            if (!obs.files || !obs.title) continue;
            const matches = obs.files.some(
              (f) =>
                f === file ||
                f === normalizedFile ||
                f.endsWith(`/${normalizedFile}`) ||
                normalizedFile.endsWith(`/${f}`),
            );
            if (matches && obs.importance >= 4) {
              history.observations.push({
                sessionId: session.id,
                obsId: obs.id,
                type: obs.type,
                title: obs.title,
                narrative: obs.narrative,
                importance: obs.importance,
                timestamp: obs.timestamp,
              });
            }
          }
        }

        history.observations.sort((a, b) => b.importance - a.importance);
        history.observations = history.observations.slice(0, 5);

        if (history.observations.length > 0) {
          results.push(history);
        }
      }

      if (results.length === 0) {
        return { context: "" };
      }

      const lines: string[] = ["<agentmemory-file-context>"];
      for (const fh of results) {
        lines.push(`## ${fh.file}`);
        for (const obs of fh.observations) {
          lines.push(`- [${obs.type}] ${obs.title}: ${obs.narrative}`);
        }
      }
      lines.push("</agentmemory-file-context>");

      const accessedIds: string[] = [];
      for (const fh of results) {
        for (const obs of fh.observations) accessedIds.push(obs.obsId);
      }
      void recordAccessBatch(kv, accessedIds);

      const context = lines.join("\n");
      logger.info("File context generated", {
        files: files.length,
        results: results.length,
      });
      return { context };
    },
  );
}
