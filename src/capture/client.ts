import { scrubSpoolBody, captureWireBody, confirmedCaptureStore, confirmRetainedSpool, CLIENT_WRITE_AHEAD, isClientPending, spoolPolicy, appendSpool, drainSpool, parseSentMark, reconcileSent, retainReplay, shouldRetryMissingSentMark, sendOutcome, spoolSummary, type DrainSendOutcome, type SpoolRecord, type RetainedCursor } from "./spool.js";
import { scrubRecord, stripPrivateData } from "../functions/privacy.js";

export function cleanCapture(value: unknown): unknown {
  if (typeof value === "string") {
    try { return JSON.stringify(cleanCapture(JSON.parse(value))); } catch { return stripPrivateData(value); }
  }
  if (Array.isArray(value)) return value.map(cleanCapture);
  if (value && typeof value === "object") return scrubRecord(Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    /(?:password|passwd|secret|token|credential|authorization|apikey|secretkey|privatekey|accesskey)$/i.test(key.replace(/[_-]/g, "")) ? "[REDACTED_SECRET]" : cleanCapture(item),
  ])), { scrubKeys: true });
  return value;
}

type Response = { status: number; body: unknown };
type CaptureBody = Record<string, unknown> & { eventId: string };
type PreparedCapture = { mode: "online"; body: CaptureBody } | { mode: "queued"; claim: string } | { mode: "dropped" };
type CaptureOutcome = "delivered" | "duplicate" | "rejected" | "spooled" | "dropped";

export function createCapture(url: string, post: (body: Record<string, unknown>) => Promise<Response>,
  options: { retentionDir?: string; onBoot?: (bootId: string) => void } = {}) {
  const pending = new Set<Promise<unknown>>();
  let draining: Promise<unknown> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let error: string | undefined;

  let observedStore: string | undefined;
  async function send(record: SpoolRecord, proofOnly = false): Promise<DrainSendOutcome> {
    let result: Response;
    try { result = await post(captureWireBody(record)); }
    catch { return "retry"; }
    if (record.storeId && (result.status === 400 || result.status === 503)) return "defer-record";
    const guarded = isClientPending(record) || record.bootId !== undefined;
    const outcome = sendOutcome(result.status, result.body, record.eventId, guarded);
    if (outcome === "delivered" || outcome === "duplicate") {
      const storeId = confirmedCaptureStore(record, result.body);
      if (storeId) { observedStore = storeId; nextRetainedCheck = 0; return { confirmed: outcome, storeId }; }
      if (proofOnly || record.storeId) return "defer-record";
      const mark = parseSentMark(result.body);
      if (mark) {
        if (options.onBoot) options.onBoot(mark.bootId);
        else reconcileSent(url, mark.bootId);
        return retainReplay(url, record.eventId, record.body, mark, outcome, options.retentionDir);
      }
      if (shouldRetryMissingSentMark(result.status, result.body)) return "retry";
      if (guarded) return "defer-record";
    }
    return outcome;
  }
  function track(work: Promise<unknown>) {
    const safe = work.catch(() => { error = "Capture spool is unavailable; check disk space and permissions."; });
    pending.add(safe);
    void safe.finally(() => pending.delete(safe));
    return safe;
  }
  let enqueuedDuringDrain = false;
  let nextRetainedCheck = 0;
  let retainedCursor: RetainedCursor | undefined;
  let retainedCheck: { checked: number; released: number; held?: boolean } | undefined;
  function replay() {
    if (stopped || draining || !spoolPolicy().enabled) return draining;
    draining = track((async () => {
      do {
        enqueuedDuringDrain = false;
        const result = await drainSpool(url, send, { maxRecords: 100, deadlineMs: 600 });
        if (Date.now() >= nextRetainedCheck) {
          const checked = await confirmRetainedSpool(url, record => send(record, true), { cursor: retainedCursor, useSavedProgress: true, ignoreBackoff: observedStore !== undefined, maxRecords: observedStore ? 8 : 1 });
          retainedCursor = checked.cursor;
          if (checked.checked || checked.held) retainedCheck = { checked: checked.checked, released: checked.released, held: checked.held };
          if (checked.held && !checked.released) nextRetainedCheck = Date.now() + 10 * 60_000;
        }
        if (result.rejected) error = "Capture was rejected; check the daemon URL and retained refusal.";
      } while (enqueuedDuringDrain && !stopped);
    })()).finally(() => { draining = undefined; if (enqueuedDuringDrain && !stopped) void replay(); });
    return draining;
  }
  function prepare(body: CaptureBody): PreparedCapture {
    try {
      const clean = Object.hasOwn(body, "data") ? { ...body, data: cleanCapture(body.data) } : body;
      if (!spoolPolicy().enabled) {
        const wire = scrubSpoolBody(clean);
        if (wire.eventId !== body.eventId) return { mode: "dropped" };
        return { mode: "online", body: wire as CaptureBody };
      }
      const saved = appendSpool(url, body.eventId, clean, CLIENT_WRITE_AHEAD, { storeId: observedStore });
      if (saved.spooled && saved.claim) return { mode: "queued", claim: saved.claim };
    } catch { /* The replay record must exist before transport. */ }
    error = "Capture could not be queued; check /agentmemory-status.";
    return { mode: "dropped" };
  }

  async function online(body: CaptureBody): Promise<CaptureOutcome> {
    try {
      const reply = await post(body);
      const outcome = sendOutcome(reply.status, reply.body, body.eventId);
      if (outcome === "delivered" || outcome === "duplicate") return outcome;
      if (outcome === "rejected") { error = "Capture rejected; capture spool is disabled."; return outcome; }
    } catch { /* Direct transport cannot replay a lost response. */ }
    error = "Capture delivery unconfirmed; capture spool is disabled.";
    return "dropped";
  }

  let directTail = Promise.resolve();
  function deliverPrepared(prepared: PreparedCapture): Promise<CaptureOutcome> {
    if (prepared.mode === "dropped") return Promise.resolve("dropped");
    if (prepared.mode === "online") return online(prepared.body);
    const action = async (): Promise<CaptureOutcome> => {
      if (draining) await draining;
      const result = await drainSpool(url, send, { claim: prepared.claim });
      if (result.held || result.remaining || result.skipped) return "spooled";
      if (result.duplicates) return "duplicate";
      if (result.delivered) return "delivered";
      return result.rejected ? "rejected" : "spooled";
    };
    const work = directTail.then(action);
    directTail = work.then(() => {}, () => {});
    return work;
  }

  return {
    prepare, deliverPrepared, sendRecord: send,
    hasConfirmedStore: () => observedStore !== undefined,
    enqueue(body: CaptureBody) {
      const prepared = prepare(body);
      if (prepared.mode === "online") { track(online(prepared.body)); return; }
      if (prepared.mode === "dropped") { void replay(); return; }
      if (draining) enqueuedDuringDrain = true;
      else void replay();
    },
    start() {
      stopped = false;
      if (!timer) { timer = setInterval(replay, 10_000); timer.unref(); }
      void replay();
    },
    replay,
    async flush() { await Promise.allSettled([...pending]); await replay(); },
    stop() { stopped = true; clearInterval(timer); timer = undefined; },
    status() { return { ...spoolSummary(url), error, retainedCheck }; },
  };
}
