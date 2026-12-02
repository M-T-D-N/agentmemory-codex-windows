import { registerObservationWriter } from "../state/observation-write.js";
import type { IIIClient } from "iii-sdk";
import { hasObservationBodyBinding } from "./observation-source.js";
import { markCaptureEventDeleted } from "../capture/event-record.js";
import type { Memory, CompressedObservation, Session } from "../types.js";
import { KV } from "../state/schema.js";
import { StateKV, collectAll } from "../state/kv.js";
import { deleteMemoryUnderLock, sharesMemoryScope, supersededAt } from "../state/memory-utils.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { unindexObservationSession } from "../state/obs-index.js";
import { recordAudit } from "./audit.js";
import { deleteAccessLog } from "./access-tracker.js";
import { deleteFacetsForTargets } from "./facets.js";
import { getSearchIndex, vectorIndexRemove, flushIndexSave } from "./search.js";
import { logger } from "../logger.js";
import { readArchiveCleanupProtection } from "./archive.js";

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const CONTRADICTION_THRESHOLD = 0.9;

interface AutoForgetResult {
  ttlExpired: string[];
  contradictions: Array<{
    memoryA: string;
    memoryB: string;
    similarity: number;
  }>;
  lowValueObs: string[];
  boundObservationsHeld: number;
  dryRun: boolean;
}

export function registerAutoForgetFunction(sdk: IIIClient, kv: StateKV): void {
  registerObservationWriter(sdk, "mem::auto-forget",
    async (data: { dryRun?: boolean }): Promise<AutoForgetResult> => {
      const dryRun = data?.dryRun ?? false;
      const now = Date.now();
      const { releaseImageRef } = await import("./image-refs.js");

      const result: AutoForgetResult = {
        ttlExpired: [],
        contradictions: [],
        lowValueObs: [],
        boundObservationsHeld: 0,
        dryRun,
      };

      const protectedArchive = await readArchiveCleanupProtection(kv);
      const memories = (await collectAll<Memory>(kv, KV.memories)).filter(mem => !protectedArchive({ kind: "memory", id: mem.id }));
      const deletedIds = new Set<string>();
      const facetIds = new Set<string>();
      try {
        for (const mem of memories) {
          if (mem.forgetAfter) {
            const expiry = new Date(mem.forgetAfter).getTime();
            if (now > expiry) {
              if (!dryRun) {
                const removed = await deleteMemoryUnderLock(kv, KV.memories, mem.id, async current =>
                  Boolean(current.forgetAfter && Date.parse(current.forgetAfter) < now) &&
                  !(await readArchiveCleanupProtection(kv))({ kind: "memory", id: mem.id }));
                if (!removed) continue;
                if (removed.imageRef) await releaseImageRef(kv, sdk, mem.id, removed.imageRef);
                facetIds.add(mem.id);
                await recordAudit(kv, "delete", "mem::auto-forget", [mem.id], {
                  resource: "memory",
                  reason: "auto-forget TTL",
                  timestamp: mem.forgetAfter,
                });
                await deleteAccessLog(kv, mem.id);
                getSearchIndex().remove(mem.id);
                vectorIndexRemove(mem.id);
              }
              result.ttlExpired.push(mem.id);
              deletedIds.add(mem.id);
            }
          }
        }
      } finally {
        await deleteFacetsForTargets(kv, facetIds);
      }

      const latestMemories = memories
        .filter((m) => m.isLatest !== false && !deletedIds.has(m.id))
        .sort(
          (a, b) =>
            new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
        )
        .slice(0, 1000);

      const tokenCache = new Map<string, Set<string>>();
      for (const mem of latestMemories) {
        tokenCache.set(
          mem.id,
          new Set(
            mem.content
              .toLowerCase()
              .split(/\s+/)
              .filter((t) => t.length > 2),
          ),
        );
      }

      const memById = new Map(latestMemories.map((m) => [m.id, m]));
      const conceptIndex = new Map<string, string[]>();
      for (const mem of latestMemories) {
        const concepts = mem.concepts || [];
        for (const c of concepts) {
          const key = c.toLowerCase();
          if (!conceptIndex.has(key)) conceptIndex.set(key, []);
          conceptIndex.get(key)!.push(mem.id);
        }
      }

      const compared = new Set<string>();
      for (const [, memIds] of conceptIndex) {
        for (let i = 0; i < memIds.length; i++) {
          for (let j = i + 1; j < memIds.length; j++) {
            const key =
              memIds[i] < memIds[j]
                ? `${memIds[i]}|${memIds[j]}`
                : `${memIds[j]}|${memIds[i]}`;
            if (compared.has(key)) continue;
            compared.add(key);
            if (!sharesMemoryScope(memById.get(memIds[i])!, memById.get(memIds[j])!)) continue;

            const setA = tokenCache.get(memIds[i])!;
            const setB = tokenCache.get(memIds[j])!;
            let intersection = 0;
            if (setA.size === 0 && setB.size === 0) continue;
            if (setA.size === 0 || setB.size === 0) continue;
            for (const word of setA) {
              if (setB.has(word)) intersection++;
            }
            const sim =
              intersection / (setA.size + setB.size - intersection);

            if (sim > CONTRADICTION_THRESHOLD) {
              const memA = memById.get(memIds[i])!;
              const memB = memById.get(memIds[j])!;
              if (!memA.project?.trim() || !memA.agentId?.trim() || memA.project !== memB.project || memA.agentId !== memB.agentId) continue;
              await withKeyedLock("mem:remember", async () => {
                const [currentA, currentB] = await Promise.all([
                  kv.get<Memory>(KV.memories, memA.id), kv.get<Memory>(KV.memories, memB.id),
                ]);
                const currentProtection = await readArchiveCleanupProtection(kv);
                if (!currentA || !currentB || currentA.isLatest === false || currentB.isLatest === false
                  || currentA.content !== memA.content || currentB.content !== memB.content
                  || currentA.project !== memA.project || currentB.project !== memB.project
                  || currentA.agentId !== memA.agentId || currentB.agentId !== memB.agentId
                  || currentA.createdAt !== memA.createdAt || currentB.createdAt !== memB.createdAt
                  || currentProtection({ kind: "memory", id: memA.id }) || currentProtection({ kind: "memory", id: memB.id })) return;
                result.contradictions.push({
                  memoryA: memA.id,
                  memoryB: memB.id,
                  similarity: sim,
                });

                if (!dryRun) {
                  const older =
                    new Date(memA.createdAt).getTime() <
                      new Date(memB.createdAt).getTime()
                      ? currentA
                      : currentB;
                  await kv.set(KV.memories, older.id, { ...older, isLatest: false, updatedAt: supersededAt(older.updatedAt, new Date().toISOString()) });
                  getSearchIndex().remove(older.id);
                  vectorIndexRemove(older.id);
                  await flushIndexSave();
                  await recordAudit(kv, "forget", "mem::auto-forget", [older.id], {
                    resource: "memory",
                    reason: "auto-forget contradiction",
                    olderId: older.id,
                    similarity: sim,
                  });
                }
              });
            }
          }
        }
      }

      const sessions = (await kv.list<Session>(KV.sessions)).filter(session => !kv.hasObservationRecovery(session.id) && !protectedArchive({ kind: "session", id: session.id }));
      const obsPerSession: CompressedObservation[][] = [];
      for (let batch = 0; batch < sessions.length; batch += 10) {
        const chunk = sessions.slice(batch, batch + 10);
        const results = await Promise.all(
          chunk.map((s) =>
            kv
              .list<CompressedObservation>(KV.observations(s.id))
              .catch(() => [] as CompressedObservation[]),
          ),
        );
        obsPerSession.push(...results);
      }
      for (let i = 0; i < sessions.length; i++) {
        for (const obs of obsPerSession[i]) {
          if (!obs.timestamp) continue;
          const age = now - new Date(obs.timestamp).getTime();
          if (age > 180 * MS_PER_DAY && (obs.importance ?? 5) <= 2) {
            if (hasObservationBodyBinding(obs)) {
              result.boundObservationsHeld++;
              continue;
            }
            if (dryRun) result.lowValueObs.push(obs.id);
            else {
              let removed: CompressedObservation | null = null;
              try {
                removed = await withKeyedLock(`obs:${sessions[i].id}`, async () => {
                  const current = await kv.get<CompressedObservation>(KV.observations(sessions[i].id), obs.id);
                  if (!current?.timestamp) return null;
                  if (hasObservationBodyBinding(current)) {
                    result.boundObservationsHeld++;
                    return null;
                  }
                  const currentAge = now - new Date(current.timestamp).getTime();
                  if (!(currentAge > 180 * MS_PER_DAY && (current.importance ?? 5) <= 2)) return null;
                  await markCaptureEventDeleted(kv, current);
                  await kv.delete(KV.observations(sessions[i].id), obs.id);
                  getSearchIndex().remove(obs.id);
                  vectorIndexRemove(obs.id);
                  return current;
                });
              } catch {
                logger.warn("Auto-forget observation cleanup failed");
              }
              if (removed) {
                result.lowValueObs.push(obs.id);
                await unindexObservationSession(kv, obs.id).catch(() => {});
                if (removed.imageData) await releaseImageRef(kv, sdk, obs.id, removed.imageData);
                if (removed.imageRef && removed.imageRef !== removed.imageData) {
                  await releaseImageRef(kv, sdk, obs.id, removed.imageRef);
                }
                await recordAudit(kv, "delete", "mem::auto-forget", [obs.id], {
                  resource: "observation",
                  reason: "auto-forget low-value observation",
                  sessionId: sessions[i].id,
                  timestamp: obs.timestamp,
                });
              }
            }
          }
        }
      }

      if (!dryRun && (result.ttlExpired.length > 0 || result.lowValueObs.length > 0 || result.contradictions.length > 0)) {
        await flushIndexSave();
      }

      logger.info("Auto-forget complete", {
        ttlExpired: result.ttlExpired.length,
        contradictions: result.contradictions.length,
        lowValueObs: result.lowValueObs.length,
        boundObservationsHeld: result.boundObservationsHeld,
        dryRun,
      });
      return result;
    },
  );
}
