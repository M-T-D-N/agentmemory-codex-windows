import type { CodexSourceFile } from "../functions/codex-source-segments.js";
import { codexProgressDisplay, codexProgressToolCall, pendingCodexMirrors, type CodexParseState } from "./codex-record.js";

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

// Lines strictly before a persisted, newline-aligned cursor. Never seek using a
// second handle or outside the caller's lookback; an incomplete first line is discarded.
export async function* previousRows(file: CodexSourceFile, end: number, maxBytes: number) {
  const first = Math.max(0, end - maxBytes);
  const decode = new TextDecoder("utf-8", { fatal: true });
  let parts: Buffer[] = [];
  for (let pos = end; pos > first;) {
    const length = Math.min(64 * 1024, pos - first);
    const block = Buffer.allocUnsafe(length);
    const { bytesRead } = await file.read(block, 0, length, pos - length);
    if (bytesRead !== length) return;
    let right = length;
    if (pos === end && block[--right] !== 10) return;
    pos -= length;
    while (right > 0) {
      const lf = block.lastIndexOf(10, right - 1);
      parts.push(block.subarray(lf + 1, right));
      if (lf < 0) break;
      let row: unknown;
      try { row = JSON.parse(decode.decode(parts.length === 1 ? parts[0] : Buffer.concat(parts.reverse()))); }
      catch { return; }
      yield row;
      parts = [];
      right = lf;
    }
  }
  if (first === 0 && parts.length) {
    let line: unknown;
    try { line = JSON.parse(decode.decode(Buffer.concat(parts.reverse()))); }
    catch { return; }
    yield line;
  }
}

// r294 could persist this single tool display as an unmatched final mirror.
// The canonical turn parser still decides the completion or next-turn boundary.
export async function proveLegacyProgressDisplay(file: CodexSourceFile, end: number, ordinal: number,
  parser: CodexParseState, boundary: unknown, maxBytes: number, sessionId: string): Promise<CodexParseState | undefined> {
  const row = record(boundary), payload = record(row?.payload);
  const completesTurn = payload?.type === "task_complete" && payload.turn_id === parser.turnId;
  const startsNextTurn = payload?.type === "task_started" && typeof payload.turn_id === "string" &&
    payload.turn_id.length > 0 && payload.turn_id.length <= 512 && payload.turn_id.trim() === payload.turn_id &&
    payload.turn_id !== parser.turnId;
  if (!parser.turnId || row?.type !== "event_msg" || (!completesTurn && !startsNextTurn) ||
      parser.progressToolCalls !== undefined) return;
  const candidates = parser.finalMirrors.filter(m => /^call_[A-Za-z0-9_-]+$/.test(m.id) &&
    !parser.finalDigests.includes(m.digest) && !parser.finalMessages.some(f =>
      f.id === m.id || f.digest === m.digest || f.displayDigest === m.digest));
  if (candidates.length !== 1) return;
  const mirror = candidates[0];
  const repaired = { ...parser, finalMirrors: parser.finalMirrors.filter(m => m !== mirror) };
  if (pendingCodexMirrors(repaired)) return;

  let foundDisplay = false, foundCall = false, foundStart = false;
  for await (const value of previousRows(file, end, maxBytes)) {
    const lineOrdinal = ordinal--;
    const prior = record(value), p = record(prior?.payload);
    if (!prior || !p || lineOrdinal < 1) return;
    if (prior.type === "session_meta" || lineOrdinal === 1)
      return foundStart && lineOrdinal === 1 && prior.type === "session_meta" && p.id === sessionId ? repaired : undefined;
    if (foundStart) {
      // A repeated task_started with the same id does not reset the native parser.
      // Prove the preceding turn or the owned header before accepting this start.
      if (p.turn_id === parser.turnId || p.call_id === mirror.id || record(p.item)?.id === mirror.id) return;
      if (typeof p.turn_id === "string" && p.turn_id.trim() &&
          (prior.type === "turn_context" || prior.type === "event_msg" &&
            (p.type === "task_started" || p.type === "task_complete"))) return repaired;
      continue;
    }
    if (p.turn_id !== undefined && p.turn_id !== parser.turnId) return;
    if (prior.type === "event_msg") {
      if (p.type === "task_started") {
        if (p.turn_id !== parser.turnId || !foundDisplay || !foundCall) return;
        foundStart = true;
        continue;
      }
      if (p.type === "task_complete" || p.type === "turn_aborted") return;
      const item = record(p.item);
      if (p.type === "item_completed" && item?.id === mirror.id) {
        if (foundDisplay || p.turn_id !== parser.turnId || codexProgressDisplay(item)?.digest !== mirror.digest) return;
        foundDisplay = true;
      }
    } else if (prior.type === "response_item") {
      if (p.id === mirror.id && p.type === "message") return;
      if (p.call_id === mirror.id && p.type !== "function_call_output" && p.type !== "custom_tool_call_output") {
        if (!foundDisplay || foundCall || codexProgressToolCall(p)?.digest !== mirror.digest) return;
        foundCall = true;
      }
    }
  }
}
