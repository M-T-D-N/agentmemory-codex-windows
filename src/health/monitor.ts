import { WorkerMutationLifecycle } from "../worker-lifecycle.js";
import { availableParallelism } from "node:os";
import { getHeapStatistics } from "node:v8";
import type { IIIClient } from "iii-sdk";
import type { HealthSnapshot } from "../types.js";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import { evaluateHealth } from "./thresholds.js";
import { graphQueryIndexAvailable } from "../functions/graph-query-index.js";
import { getLiveEventsStats } from "../viewer/live-events.js";

export function cpuCoreCount(): number {
  const count = availableParallelism();
  return count > 0 ? count : 1;
}

export function normalizeCpuPercent(
  singleCorePercent: number,
  coreCount: number = cpuCoreCount(),
): number {
  const cores = coreCount > 0 ? coreCount : 1;
  return singleCorePercent / cores;
}

export function registerHealthMonitor(
  sdk: IIIClient,
  kv: StateKV,
  options: { maintainGraphQueryIndex?: boolean; lifecycle?: WorkerMutationLifecycle } = {},
): { stop: () => Promise<void> } {
  const lifecycle = options.lifecycle ?? new WorkerMutationLifecycle();
  let pending: Promise<unknown> | undefined;
  const probes = new Set<Promise<void>>();
  let prevCpuUsage = process.cpuUsage();
  let prevCpuTime = Date.now();
  let stopped = false;
  let collecting = false;
  let graphRecovery: Promise<void> | undefined;
  let graphRetryAt = 0;
  let graphRecoveryError: string | undefined;

  async function collectHealth(): Promise<HealthSnapshot> {
    const mem = process.memoryUsage();
    const heapSizeLimit = getHeapStatistics().heap_size_limit;
    const currentCpu = process.cpuUsage();
    const now = Date.now();
    const uptime = process.uptime();

    const elapsedMs = now - prevCpuTime;
    const userDelta = currentCpu.user - prevCpuUsage.user;
    const systemDelta = currentCpu.system - prevCpuUsage.system;
    const cpuPercent =
      elapsedMs > 0 ? ((userDelta + systemDelta) / 1000 / elapsedMs) * 100 : 0;
    prevCpuUsage = currentCpu;
    prevCpuTime = now;

    const startMark = performance.now();
    await new Promise((resolve) => setImmediate(resolve));
    const eventLoopLagMs = performance.now() - startMark;

    let workers: HealthSnapshot["workers"] = [];
    try {
      const result = await sdk.trigger<
        unknown,
        { workers?: HealthSnapshot["workers"] }
      >({ function_id: "engine::workers::list", payload: {} });
      if (result?.workers) workers = result.workers;
    } catch {}

    const KV_PROBE_TIMEOUT = 5000;
    let kvConnectivity: { status: string; latencyMs?: number; error?: string };
    const kvStart = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const probe = lifecycle.run(async () => {
        await kv.set(KV.health, "_probe", { ts: Date.now() });
        await kv.get(KV.health, "_probe");
      });
      probes.add(probe);
      void probe.then(() => probes.delete(probe), () => probes.delete(probe));
      await Promise.race([
        probe,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timeout")), KV_PROBE_TIMEOUT);
        }),
      ]);
      kvConnectivity = { status: "ok", latencyMs: Math.round((performance.now() - kvStart) * 100) / 100 };
    } catch {
      kvConnectivity = { status: "error", error: "kv_probe_failed", latencyMs: Math.round((performance.now() - kvStart) * 100) / 100 };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    const cpuCapacity = cpuCoreCount();
    let graphQueryIndex: HealthSnapshot["graphQueryIndex"];
    if (options.maintainGraphQueryIndex && kv.usesManagedState) {
      try {
        const available = await graphQueryIndexAvailable(kv);
        if (available && !graphRecovery) {
          graphRecoveryError = undefined;
          graphRetryAt = 0;
        }
        if (!available && !stopped && !graphRecovery && kvConnectivity.status === "ok" && Date.now() >= graphRetryAt) {
          // The registered writer rechecks under the graph lock. Keep one
          // invocation outstanding; a slow rebuild is never a retry signal.
          let retryDelayMs = 300_000;
          graphRecovery = sdk.trigger<unknown, { success: boolean; error?: string; skipped?: string }>({
            function_id: "mem::graph-snapshot-rebuild",
            payload: { onlyIfIndexUnavailable: true },
          }).then(result => {
            if (!result?.success) throw new Error(result?.error ?? "Graph query index recovery failed");
            if (result.skipped === "graph_writer_busy") retryDelayMs = 30_000;
            graphRecoveryError = undefined;
          }).catch(error => {
            graphRecoveryError = error instanceof Error ? error.message : String(error);
          }).finally(() => {
            graphRecovery = undefined;
            graphRetryAt = Date.now() + retryDelayMs;
          });
        }
        graphQueryIndex = {
          status: graphRecovery ? "recovering" : available ? "ready" : graphRecoveryError ? "error" : "unavailable",
          ...(graphRecoveryError ? { lastError: graphRecoveryError } : {}),
          ...(!available && !graphRecovery && graphRetryAt > Date.now()
            ? { nextRetryAt: new Date(graphRetryAt).toISOString() } : {}),
        };
      } catch (error) {
        graphQueryIndex = { status: "error", lastError: error instanceof Error ? error.message : String(error) };
      }
    }
    const snapshot: HealthSnapshot = {
      connectionState: sdk.getConnectionState?.() ?? "unknown",
      liveEvents: getLiveEventsStats(),
      workers,
      memory: {
        heapUsed: mem.heapUsed,
        heapTotal: mem.heapTotal,
        heapSizeLimit,
        heapLimit: heapSizeLimit,
        rss: mem.rss,
        external: mem.external,
      },
      cpu: {
        userMicros: currentCpu.user,
        systemMicros: currentCpu.system,
        percent: Math.round(normalizeCpuPercent(cpuPercent, cpuCapacity) * 100) / 100,
        cores: cpuCapacity,
        ...(kv.usesManagedState ? {
          corePercent: Math.round(cpuPercent * 100) / 100,
          availableParallelism: cpuCapacity,
        } : {}),
      },
      eventLoopLagMs,
      uptimeSeconds: uptime,
      kvConnectivity,
      ...(graphQueryIndex ? { graphQueryIndex } : {}),
      status: "healthy",
      alerts: [],
    };

    const evaluated = evaluateHealth(snapshot);
    snapshot.status = evaluated.status;
    snapshot.alerts = evaluated.alerts;
    snapshot.notes = evaluated.notes;

    await kv.set(KV.health, "latest", snapshot).catch(() => {});
    return snapshot;
  }

  const collect = () => {
    if (stopped || collecting) return;
    collecting = true;
    pending = lifecycle.runRoot(collectHealth);
    void pending.catch(() => {}).finally(() => { collecting = false; });
  };
  collect();
  const interval = setInterval(collect, 30_000);
  interval.unref();

  return {
    stop: async () => {
      stopped = true;
      clearInterval(interval);
      await Promise.allSettled([pending, graphRecovery]);
      while (probes.size) await Promise.allSettled([...probes]);
    },
  };
}

export async function getLatestHealth(
  kv: StateKV,
): Promise<HealthSnapshot | null> {
  return kv.get<HealthSnapshot>(KV.health, "latest");
}
