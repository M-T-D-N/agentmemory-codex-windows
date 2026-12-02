import { createCapture } from "../capture/client.js";
import { confirmRetainedSpool, drainSpool, reconcileSent, spoolSummary, type DrainResult, type SpoolSummary } from "../capture/spool.js";
import { CURL_AUTH_HEADER } from "../functions/status.js";

interface CaptureCommandOptions {
  base: string;
  args: string[];
  secret?: string;
  dirs?: string[];
  log?: (line: string) => void;
}

function headers(secret?: string): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json" };
  if (secret) h["Authorization"] = `Bearer ${secret}`;
  return h;
}

async function serverCapture(base: string, secret?: string): Promise<unknown> {
  try {
    const res = await fetch(`${base}/agentmemory/capture?limit=20`, {
      headers: headers(secret),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    return await res.json();
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export async function runCaptureCommand(options: CaptureCommandOptions): Promise<number> {
  const log = options.log ?? ((line: string) => console.log(line));
  const json = options.args.includes("--json");
  const drain = options.args.includes("--drain");
  const output: Record<string, unknown> = {};
  const [dir, ...earlierDirs] = options.dirs?.length ? options.dirs : [undefined];

  const sender = createCapture(options.base, async body => {
    const res = await fetch(`${options.base}/agentmemory/observe`, {
      method: "POST", redirect: "error", headers: headers(options.secret),
      body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }, { retentionDir: dir, onBoot(bootId) {
    for (const target of [dir,...earlierDirs]) reconcileSent(options.base, bootId, {dir:target});
  }});
  const drainDir = async (target?: string): Promise<DrainResult> => {
    const report = await drainSpool(options.base, sender.sendRecord, {dir:target});
    await confirmRetainedSpool(options.base, row => sender.sendRecord(row,true),
      {dir:target, useSavedProgress:true, ignoreBackoff:true});
    return report;
  };

  const earlier: Array<{ drain?: DrainResult; spool: SpoolSummary }> = [];
  if (drain) output["drain"] = await drainDir(dir);
  for (const target of earlierDirs) {
    const drained = drain ? await drainDir(target) : undefined;
    earlier.push({ drain: drained, spool: spoolSummary(options.base, { dir: target }) });
  }
  output["spool"] = spoolSummary(options.base, { dir });
  if (earlier.length > 0) output["earlierSpools"] = earlier;
  output["server"] = await serverCapture(options.base, options.secret);

  if (json) {
    log(JSON.stringify(output, null, 2));
    return 0;
  }

  const drainLine = (d: DrainResult): string =>
    d.skipped
      ? `Drain skipped: ${d.skipped === "locked" ? "another drain is running" : "nothing to send"}`
      : `Drained ${d.claimed}: ${d.delivered} stored, ${d.duplicates} already stored, ${d.rejected} rejected, ${d.expired} expired, ${d.remaining} still waiting${d.error ? ` (${d.error})` : ""}`;

  const spool = output["spool"] as SpoolSummary;
  if (drain) log(drainLine(output["drain"] as DrainResult));
  log(`Local spool: ${spool.enabled ? `${spool.records} waiting, ${spool.bytes} bytes` : "off (AGENTMEMORY_CAPTURE_SPOOL=false)"}`);
  const held = (s: SpoolSummary) => `${s.retained} retained (${s.retainedBytes} bytes), ${s.refused} refused (${s.refusedBytes} bytes)`;
  log(`  ${held(spool)}`);
  log(`  file: ${spool.path}`);
  log(`  limits: ${spool.maxBytes} bytes, ${spool.maxAgeHours} h`);
  log(`  totals: ${spool.stats.spooled} spooled, ${spool.stats.delivered} delivered, ${spool.stats.duplicates} duplicates, ${spool.stats.dropped} dropped, ${spool.stats.expired} expired`);
  if (spool.stats.lastDrainAt) log(`  last drain: ${spool.stats.lastDrainAt}`);
  if (spool.unreadable) log(`  unreadable spool files kept for retry: ${spool.unreadable}`);
  if (spool.stats.lastDropAt) log(`  last drop: ${spool.stats.lastDropAt} (${spool.stats.lastDropReason ?? "unknown"})`);
  for (const item of earlier) {
    log(`Earlier spool folder: ${item.spool.records} waiting, ${item.spool.bytes} bytes`);
    log(`  ${held(item.spool)}`);
    log(`  file: ${item.spool.path}`);
    if (item.drain) log(`  ${drainLine(item.drain)}`);
  }

  const server = output["server"] as {
    error?: string;
    capture?: { inbox?: { pending: number; retrying: number; dead: number; lastError: string | null } | null; sinceStart?: Record<string, number> } | null;
    items?: Array<{ eventId: string; status: string; attempts: number; lastError?: string; preview?: string }>;
  };
  if (server.error) {
    log(`Server: unreachable at ${options.base} (${server.error})`);
    return 0;
  }
  const inbox = server.capture?.inbox;
  log(`Server inbox: ${inbox ? `${inbox.pending} pending, ${inbox.retrying} retrying, ${inbox.dead} dead letters` : "unknown"}`);
  if (inbox?.lastError) log(`  last error: ${inbox.lastError}`);
  for (const item of server.items ?? []) {
    log(`  ${item.status.padEnd(8)} ${item.eventId} attempts=${item.attempts} ${item.preview ?? ""}`);
  }
  if (inbox && inbox.dead > 0) {
    log(`Retry dead letters: curl -X POST ${options.base}/agentmemory/capture/retry ${CURL_AUTH_HEADER} -H "Content-Type: application/json" -d '{"all":true}'`);
  }
  return 0;
}
