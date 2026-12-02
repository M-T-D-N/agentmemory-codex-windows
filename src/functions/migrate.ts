import { registerObservationWriter } from "../state/observation-write.js";
import type { IIIClient } from "iii-sdk";
import { addSessionToProjectIndex } from "../state/session-index.js";
import { resolve } from "node:path";
import { homedir } from "node:os";
import { KV, generateId } from "../state/schema.js";
import { StateKV, collectAll } from "../state/kv.js";
import { resolveMemoryProject } from "../state/memory-utils.js";
import { confinePath } from "./path-guard.js";
import { indexObservationSession } from "../state/obs-index.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import type {
  Memory,
  Session,
  CompressedObservation,
  SessionSummary,
} from "../types.js";
import { logger } from "../logger.js";

const ALLOWED_DIRS = [resolve(homedir(), ".agentmemory")];

// Infer a memory project only when every associated session resolves to one project.
export async function inferMemoryProjects(
  kv: StateKV,
  dryRun = false,
): Promise<{ updated: number; skipped: number; ambiguous: number }> {
  const memories = await collectAll<Memory>(kv, KV.memories);
  const sessionIds = new Set(
    memories.filter((memory) => !memory.project)
      .flatMap((memory) => memory.sessionIds ?? []),
  );
  const sessions = new Map<string, Session>();
  for (const sessionId of sessionIds) {
    const session = await kv.get<Session>(KV.sessions, sessionId);
    if (session) sessions.set(sessionId, session);
  }

  let updated = 0;
  let skipped = 0;
  let ambiguous = 0;
  const updates: Array<{ memory: Memory; project: string }> = [];

  for (const memory of memories) {
    if (memory.project) {
      skipped++;
      continue;
    }

    const resolution = resolveMemoryProject(memory, sessions);
    if (resolution.status !== "inferable") {
      ambiguous++;
      continue;
    }

    updates.push({ memory, project: resolution.project });
    updated++;
  }

  if (!dryRun) {
    for (const { memory, project } of updates) {
      await kv.set(KV.memories, memory.id, { ...memory, project });
    }
  }

  logger.info("inferMemoryProjects complete", { updated, skipped, ambiguous, dryRun });
  return { updated, skipped, ambiguous };
}

export function registerMigrateFunction(sdk: IIIClient, kv: StateKV): void {
  registerObservationWriter(sdk, "mem::migrate",
    async (data: { dbPath?: string; step?: string; dryRun?: boolean }) => {
      // In-place KV migration steps (no SQLite dependency).
      if (data.step === "infer-memory-projects") {
        const dryRun = data.dryRun ?? false;
        logger.info("Migration step: infer-memory-projects", { dryRun });
        const result = await inferMemoryProjects(kv, dryRun);
        return { success: true, step: "infer-memory-projects", ...result };
      }

      if (!data.dbPath) {
        return {
          success: false,
          error: "Either step or dbPath is required",
        };
      }

      logger.info("Migration started", { dbPath: data.dbPath });

      const confined = await confinePath(data.dbPath, ALLOWED_DIRS);
      if (!confined.ok) {
        return {
          success: false,
          error: `Path not allowed. Must be under: ${ALLOWED_DIRS.join(", ")}`,
        };
      }

      let Database: any;
      try {
        // @ts-expect-error optional dependency
        Database = (await import("better-sqlite3")).default;
      } catch {
        return {
          success: false,
          error:
            "better-sqlite3 not installed. Run: npm install better-sqlite3",
        };
      }

      const fs = await import("node:fs");
      if (!fs.existsSync(confined.path)) {
        return { success: false, error: `Database not found: ${data.dbPath}` };
      }

      let db: any;
      try {
        db = Database(confined.path, { readonly: true });
        let sessionCount = 0;
        let obsCount = 0;
        let summaryCount = 0;

        const sessions = db
          .prepare("SELECT * FROM sessions ORDER BY created_at DESC")
          .all() as any[];
        let observations: any[] = [];
        try {
          observations = db
            .prepare("SELECT * FROM observations ORDER BY created_at ASC")
            .all() as any[];
        } catch {
          try {
            observations = db
              .prepare(
                "SELECT * FROM compressed_observations ORDER BY created_at ASC",
              )
              .all() as any[];
          } catch {
            logger.warn("No observation tables found");
          }
        }

        let summaries: any[] = [];
        try {
          summaries = db
            .prepare("SELECT * FROM session_summaries")
            .all() as any[];
        } catch {
          logger.warn("No summaries table found");
        }

        kv.assertRecoveryImportAllowed({ sessions, observations, summaries });
        for (const row of sessions) {
          const session: Session = {
            id: row.session_id || row.id,
            project: row.project_path || row.project || "unknown",
            cwd: row.cwd || row.project_path || "",
            startedAt:
              row.created_at || row.started_at || new Date().toISOString(),
            endedAt: row.ended_at || row.updated_at,
            status: "completed",
            observationCount: 0,
          };
          await withKeyedLock("obs:" + session.id, () => kv.set(KV.sessions, session.id, session));
          await addSessionToProjectIndex(kv, session.project, session);
          sessionCount++;
        }

        for (const row of observations) {
          const sessionId = row.session_id || "migrated";
          const obs: CompressedObservation = {
            id: row.id || generateId("mig"),
            sessionId,
            timestamp: row.created_at || new Date().toISOString(),
            type: row.type || "other",
            title: row.title || row.summary || "Migrated observation",
            subtitle: row.subtitle,
            facts: safeJsonParse(row.facts, []),
            narrative: row.narrative || row.content || "",
            concepts: safeJsonParse(row.concepts, []),
            files: safeJsonParse(row.files, []),
            importance: row.importance || 5,
          };
          await kv.set(KV.observations(sessionId), obs.id, obs);
          await indexObservationSession(kv, obs.id, sessionId);
          obsCount++;
        }

        for (const row of summaries) {
          const summary: SessionSummary = {
            sessionId: row.session_id,
            project: row.project || "unknown",
            createdAt: row.created_at || new Date().toISOString(),
            title: row.title || "Migrated session",
            narrative: row.narrative || row.summary || "",
            keyDecisions: safeJsonParse(row.key_decisions, []),
            filesModified: safeJsonParse(row.files_modified, []),
            concepts: safeJsonParse(row.concepts, []),
            observationCount: row.observation_count || 0,
          };
          await kv.set(KV.summaries, row.session_id, summary);
          summaryCount++;
        }

        logger.info("Migration complete", {
          sessionCount,
          obsCount,
          summaryCount,
        });
        return { success: true, sessionCount, obsCount, summaryCount };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error("Migration failed", { error: msg });
        return { success: false, error: "Migration failed" };
      } finally {
        try {
          if (db) db.close();
        } catch {}
      }
    },
  );
}

function safeJsonParse<T>(value: unknown, fallback: T): T {
  if (Array.isArray(value)) return value as T;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}
