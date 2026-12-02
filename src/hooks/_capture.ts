import { spawn } from "node:child_process";
import { hookAuthHeaders, reportBlockedTransport, resolveHookEndpoint } from "./_endpoint.js";
import { deriveEventId, hasHostIdentity } from "../capture/event-id.js";
import { createCapture } from "../capture/client.js";
import { spoolPolicy, spoolHasDueRetained, confirmRetainedSpool, drainInProgress, drainSpool, reconcileSent, spoolHasRecords, spoolReadDirs } from "../capture/spool.js";

export { stripPrivateData } from "../functions/privacy.js";

const ENDPOINT = resolveHookEndpoint();
export const REST_URL = ENDPOINT.url;
const DRAIN_CHILD_ENV = "AGENTMEMORY_CAPTURE_DRAIN_CHILD";
const DRAIN_MAX_RECORDS = 500;
const DRAIN_DEADLINE_MS = 20_000;
const DRAIN_REQUEST_TIMEOUT_MS = 5000;

export type CaptureOutcome = "delivered" | "duplicate" | "rejected" | "spooled" | "dropped";

export interface ObserveBody {
  hookType: string;
  sessionId: string;
  project: string;
  cwd: string;
  timestamp: string;
  data: unknown;
  eventId?: string;
}

export function authHeaders(): Record<string, string> {
  return hookAuthHeaders(ENDPOINT);
}

export function transportBlocked(): boolean {
  return reportBlockedTransport(ENDPOINT);
}

export function withEventId(
  body: ObserveBody,
  host: Record<string, unknown>,
  content?: unknown,
  options: { stable?: boolean } = {},
): ObserveBody {
  const source = options.stable || hasHostIdentity(host) ? host : { ...host, timestamp: body.timestamp };
  return {
    ...body,
    eventId: deriveEventId(body.hookType, body.sessionId, source, content ?? body.data),
  };
}

function hookCapture(timeoutMs: number, signal?: AbortSignal) {
  return createCapture(REST_URL, async body => {
    if (transportBlocked()) throw new Error("insecure transport");
    const response = await fetch(`${REST_URL}/agentmemory/observe`, {
      method: "POST", redirect: "error", headers: authHeaders(), body: JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(timeoutMs),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, { onBoot(bootId) {
    for (const dir of spoolReadDirs()) reconcileSent(REST_URL, bootId, { dir });
  } });
}

function startDrainChild(): void {
  if (process.env[DRAIN_CHILD_ENV] === "1") return;
  if (!process.argv[1] || drainInProgress(REST_URL)) return;
  try {
    const child = spawn(process.execPath, [process.argv[1]], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, [DRAIN_CHILD_ENV]: "1" },
    });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

export async function captureObservations(bodies: ObserveBody[], timeoutMs: number): Promise<CaptureOutcome[]> {
  if (transportBlocked()) return bodies.map(() => "dropped");
  const budget = AbortSignal.timeout(timeoutMs);
  const sender = hookCapture(timeoutMs, budget);
  const prepared = bodies.map(body => sender.prepare({
    ...body, eventId: body.eventId ?? deriveEventId(body.hookType, body.sessionId, null, body.data),
  }));
  if (!spoolPolicy().enabled) return Promise.all(prepared.map(item => sender.deliverPrepared(item)));

  // Publish the entire transcript first. Share one drain owner and one HTTP budget
  // so that a slow observe cannot postpone session/end by a timeout per prompt.
  const outcomes: CaptureOutcome[] = [];
  for (const item of prepared) {
    outcomes.push(item.mode === "queued" && budget.aborted ? "spooled" : await sender.deliverPrepared(item));
  }
  const accepted = outcomes.some(outcome => outcome === "delivered" || outcome === "duplicate");
  const checkRetained = sender.hasConfirmedStore() || prepared.some(item => item.mode === "dropped");
  if (spoolReadDirs().some(dir =>
    (accepted && spoolHasRecords(REST_URL, dir)) || (checkRetained && spoolHasDueRetained(REST_URL, dir))
  )) startDrainChild();
  return outcomes;
}

export async function captureObservation(body: ObserveBody, timeoutMs: number): Promise<CaptureOutcome> {
  const [outcome] = await captureObservations([body], timeoutMs);
  return outcome!;
}

export function isDrainChild(): boolean {
  return process.env[DRAIN_CHILD_ENV] === "1";
}

export async function runDrainChild(): Promise<void> {
  if (!spoolPolicy().enabled) return;
  const sender = hookCapture(DRAIN_REQUEST_TIMEOUT_MS);
  for (const dir of spoolReadDirs()) {
    // Published legacy acknowledgements use the active queue before the earlier copy retires.
    await drainSpool(REST_URL, sender.sendRecord, { dir, maxRecords: DRAIN_MAX_RECORDS, deadlineMs: DRAIN_DEADLINE_MS }).catch(() => undefined);
    if (spoolHasDueRetained(REST_URL, dir)) {
      await confirmRetainedSpool(REST_URL, row => sender.sendRecord(row, true), { dir, useSavedProgress: true });
    }
  }
}
