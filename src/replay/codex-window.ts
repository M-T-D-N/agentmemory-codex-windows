import { advancePhaselessFinal, beginPhaselessFinal, hasOpenUserTurn, phaseProofByteLimit } from "./codex-phaseless-final.js";
import { proveLegacyProgressDisplay } from "./codex-progress-cursor.js";
import { CodexReadBudget } from "./codex-read-budget.js";
import { createHash } from "node:crypto";
import type { CodexSourceHold } from "../types.js";
import { parseCodexRecordWithHolds, validateCodexSourceHolds } from "./codex-source-hold.js";
import type { CodexSourceIdentity } from "../functions/codex-source-identity.js";
import type { CodexSourceFile } from "../functions/codex-source-segments.js";
import { canonicalCodexCwd, codexSourceIdentityDigest, withReadOnlyCodexSource } from "../functions/codex-source-identity.js";
import { initialCodexParseState, pendingCodexMirrors, validCodexProgressCalls, type CodexNativeMessage, type CodexParseState } from "./codex-record.js";

export interface CodexSourceCursor {
  version: 1 | 2;
  fileIdentity: string;
  sourceIdentity: string;
  byteOffset: number;
  ordinal: number;
  anchor: string;
  parser: CodexParseState;
}

const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const maximumRecordBytes = 64 * 1024 * 1024;

export function validCodexCursorParser(parser: CodexParseState): boolean {
  const validParserCwd = (value: string) => {
    try { return canonicalCodexCwd(value) === value; } catch { return false; }
  };
  return !(!parser ||
        (parser.cwd !== undefined && (typeof parser.cwd !== "string" ||
          !validParserCwd(parser.cwd))) ||
        !Array.isArray(parser.finalDigests) || parser.finalDigests.length > 128 ||
        parser.finalDigests.some(value => typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) ||
        !Array.isArray(parser.userMessages) || !Array.isArray(parser.userMirrors) ||
        parser.userMessages.length > 256 || parser.userMirrors.length > 256 ||
        parser.userMessages.some(value => !value || !/^[a-f0-9]{64}$/.test(value.key) || !/^[a-f0-9]{64}$/.test(value.digest) ||
          (value.imageReadFailureDisplay !== undefined && (!value.imageReadFailureDisplay ||
            !/^[a-f0-9]{64}$/.test(value.imageReadFailureDisplay.digest) || typeof value.imageReadFailureDisplay.path !== "string" ||
            !value.imageReadFailureDisplay.path || value.imageReadFailureDisplay.path.length > 2048 || /[\r\n\0]/.test(value.imageReadFailureDisplay.path)))) ||
        parser.userMirrors.some(value => !value || typeof value.id !== "string" || !value.id || !/^[a-f0-9]{64}$/.test(value.digest) ||
          (value.localImagePaths !== undefined && (!Array.isArray(value.localImagePaths) || value.localImagePaths.length > 16 ||
            value.localImagePaths.some(path => typeof path !== "string" || !path || path.length > 2048 || /[\r\n\0]/.test(path))))) ||
        !Array.isArray(parser.finalMessages) || !Array.isArray(parser.finalMirrors) ||
        parser.finalMessages.length > 128 || parser.finalMirrors.length > 128 ||
        parser.finalMessages.some(value => !value || (value.id !== null && typeof value.id !== "string") || !/^[a-f0-9]{64}$/.test(value.digest) ||
          (value.displayDigest !== undefined && (typeof value.displayDigest !== "string" || !/^[a-f0-9]{64}$/.test(value.displayDigest)))) ||
        parser.finalMirrors.some(value => !value || typeof value.id !== "string" || !value.id || !/^[a-f0-9]{64}$/.test(value.digest)) ||
        !validCodexProgressCalls(parser.progressToolCalls) ||
        !Array.isArray(parser.userInputToolIds) || parser.userInputToolIds.length > 128 ||
        parser.userInputToolIds.some(value => typeof value !== "string" || !value || value.length > 512) ||
        typeof parser.normalUserSeen !== "boolean" ||
        typeof parser.normalSessionSeen !== "boolean" || typeof parser.internalTurn !== "boolean" ||
        (parser.turnId !== null && (typeof parser.turnId !== "string" || !parser.turnId.trim())));
}

export interface CodexCursorDiagnostic {
  reason: "version" | "hold_mode" | "file_identity" | "source_identity" | "byte_offset" | "ordinal" | "anchor" | "parser";
  expectedDigest: string;
  observedDigest: string;
  snapshotBytes: number;
}

export class CodexCursorValidationError extends Error {
  constructor(readonly diagnostic: CodexCursorDiagnostic) {
    super("Codex source cursor is invalid, replaced or truncated; reconciliation is required");
    this.name = "CodexCursorValidationError";
  }
}

/** Reads a bounded snapshot only. The caller commits the returned cursor after
 * all accepted records have a canonical outcome, never merely after this read. */
export async function readCodexWindow(input: {
  sourceRoot: string; sourcePath: string; sessionId: string;
  signal?: AbortSignal; readBudget?: CodexReadBudget;
  sourceHolds?: CodexSourceHold[]; discoverSourceHolds?: boolean;
  cursor?: CodexSourceCursor; maxBytes?: number; maxMessages?: number; includeExcludedMessages?: boolean;
}) {
  if (input.discoverSourceHolds !== undefined && typeof input.discoverSourceHolds !== "boolean") throw Error("Invalid source hold review option");
  validateCodexSourceHolds(input.sourceHolds, input.sessionId);
  const maxBytes = input.maxBytes ?? 4 * 1024 * 1024;
  const maxMessages = input.maxMessages ?? 200;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 64 * 1024 * 1024 ||
      !Number.isSafeInteger(maxMessages) || maxMessages < 1 || maxMessages > 500 ||
      (input.includeExcludedMessages !== undefined && typeof input.includeExcludedMessages !== "boolean")) throw Error("Invalid Codex read bounds");
  return withReadOnlyCodexSource(input.sourceRoot, input.sourcePath, input.sessionId,
    (source, file) => readCodexWindowFromFile(input, source, file), input.readBudget ?? new CodexReadBudget({}, input.signal));
}

export async function readCodexWindowFromFile(input: Parameters<typeof readCodexWindow>[0], source: CodexSourceIdentity, file: CodexSourceFile) {
  const approvedHolds = validateCodexSourceHolds(input.sourceHolds, input.sessionId);
  const holdMode = input.discoverSourceHolds === true || approvedHolds.length > 0;
  const sourceHolds: CodexSourceHold[] = [];
  const maxBytes = input.maxBytes ?? 4 * 1024 * 1024;
  const maxMessages = input.maxMessages ?? 200;
    const snapshot = await file.stat();
    const fileIdentity = snapshot.identity ?? `${snapshot.dev}:${snapshot.ino}`;
    const sourceIdentity = codexSourceIdentityDigest(source);
    const anchorAt = async (offset: number) => {
      const bytes = Buffer.alloc(Math.min(256, offset));
      const { bytesRead } = await file.read(bytes, 0, bytes.length, offset - bytes.length);
      if (bytesRead !== bytes.length) throw Error("Codex source changed during cursor verification");
      return hash(bytes);
    };
    const previous = input.cursor;
    const rejectCursor = (reason: CodexCursorDiagnostic["reason"], expected: unknown, observed: unknown): never => {
      throw new CodexCursorValidationError({ reason, expectedDigest: hash(JSON.stringify(expected) ?? "undefined"),
        observedDigest: hash(JSON.stringify(observed) ?? "undefined"), snapshotBytes: snapshot.size });
    };
    if (previous) {
      if (previous.version !== 1 && previous.version !== 2) rejectCursor("version", [1, 2], previous.version);
      if (previous.version === 2 && !holdMode) rejectCursor("hold_mode", true, holdMode);
      if (previous.fileIdentity !== fileIdentity) rejectCursor("file_identity", previous.fileIdentity, fileIdentity);
      if (previous.sourceIdentity !== sourceIdentity) rejectCursor("source_identity", previous.sourceIdentity, sourceIdentity);
      if (!Number.isSafeInteger(previous.byteOffset) || previous.byteOffset < 0 || previous.byteOffset > snapshot.size)
        rejectCursor("byte_offset", { minimum: 0, maximum: snapshot.size, safeInteger: true }, previous.byteOffset);
      if (!Number.isSafeInteger(previous.ordinal) || previous.ordinal < 0) rejectCursor("ordinal", { minimum: 0, safeInteger: true }, previous.ordinal);
      const observedAnchor = await anchorAt(previous.byteOffset);
      if (previous.anchor !== observedAnchor) rejectCursor("anchor", previous.anchor, observedAnchor);
    }
    if (previous && !validCodexCursorParser(previous.parser)) {
      rejectCursor("parser", "valid bounded Codex parse state", previous.parser);
    }
    let offset = previous?.byteOffset ?? 0;
    let ordinal = previous?.ordinal ?? 0;
    let parser = previous?.parser ?? initialCodexParseState(Boolean(source.fork));
    let readOffset = offset;
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    const start = offset;
    const messages: CodexNativeMessage[] = [];
    const legacyMessages: CodexNativeMessage[] = [];
    const legacyUserItems: Array<{ turnId: string; id: string; textDigest: string; localImagePaths?: string[] }> = [];
    const excluded: Record<string, number> = {};
    let issue: { reason: string; ordinal: number; byteOffset: number; recordType?: string; payloadType?: string; itemType?: string } | null = null;
    let incompleteTail = false;
    let phaseProof: ReturnType<typeof beginPhaselessFinal>;
    scan: while (readOffset < snapshot.size) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, snapshot.size - readOffset));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, readOffset);
      if (!bytesRead) throw Error("Codex source shrank during bounded read");
      readOffset += bytesRead;
      const bytes = chunk.subarray(0, bytesRead);
      let lineStart = 0;
      for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, lineStart)) {
        const lineBytes = pendingBytes + end - lineStart;
        if (lineBytes > maximumRecordBytes) {
          issue = { reason: "record_exceeds_supported_size", ordinal: ordinal + 1, byteOffset: offset }; break scan;
        }
        const tail = bytes.subarray(lineStart, end);
        const line = pendingBytes ? Buffer.concat([...pending, tail], lineBytes) : tail;
        let value: unknown;
        try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line).replace(/^\uFEFF/, "")); }
        catch { issue = { reason: "invalid_jsonl_record", ordinal: ordinal + 1, byteOffset: offset }; break scan; }
        if (source.fork && ordinal > 0) {
          const timestamp = (value as { timestamp?: unknown } | null)?.timestamp;
          if (typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp)) || Date.parse(timestamp) < Date.parse(source.createdAt)) {
            issue = { reason: "fork_record_precedes_or_lacks_own_history_timestamp", ordinal: ordinal + 1, byteOffset: offset }; break scan;
          }
        }
        const context = { sessionId: source.sessionId, ordinal: ordinal + 1, byteOffset: offset,
          desktopUserFork: source.fork && file.desktopUserForkParentId === source.fork.parentSessionId
            ? { parentId: source.fork.parentSessionId, wireOrdinal: source.fork.endOrdinalExclusive + ordinal } : undefined,
          includeExcludedMessages: input.includeExcludedMessages };
        const options = { sourceHolds: approvedHolds, discoverSourceHolds: input.discoverSourceHolds };
        if (phaseProof) {
          if (offset + lineBytes + 1 - phaseProof.start.byteOffset > phaseProofByteLimit) break scan;
          const step = advancePhaselessFinal(phaseProof, value, context, options);
          if (!step) break scan;
          if (step.done) {
            if (!await hasOpenUserTurn(file, phaseProof.start.byteOffset, phaseProof.turnId)) break scan;
            parser = step.state;
            messages.push(step.message);
            for (const reason of phaseProof.excluded) excluded[reason] = (excluded[reason] ?? 0) + 1;
            sourceHolds.push(...step.holds);
            validateCodexSourceHolds(sourceHolds, input.sessionId);
            phaseProof = undefined;
          }
        } else {
          let parsed = parseCodexRecordWithHolds(value, context, parser, options);
          if (parsed.result.status === "unknown" &&
              (parsed.result.reason === "completion_has_unmatched_message_mirrors" ||
                parsed.result.reason === "previous_turn_has_unmatched_message_mirrors") &&
              previous?.version === 1 && !holdMode && previous.byteOffset === offset && !snapshot.identity && !source.continuation && !source.fork) {
            const repaired = await proveLegacyProgressDisplay(file, offset, ordinal, parser, value, maximumRecordBytes, source.sessionId);
            if (repaired) {
              const current = await file.stat();
              if (current.size === snapshot.size && current.mtimeMs === snapshot.mtimeMs)
                parsed = parseCodexRecordWithHolds(value, context, repaired, options);
            }
          }
          const result = parsed.result;
          sourceHolds.push(...parsed.holds);
          validateCodexSourceHolds(sourceHolds, input.sessionId);
          if (result.status === "unknown") {
            if (result.reason === "unclassified_assistant_item_phase" && lineBytes < phaseProofByteLimit) {
              phaseProof = beginPhaselessFinal(value, context, parser);
            }
            if (!phaseProof) {
              const diagnosticType = (value: unknown) => typeof value === "string" && /^[A-Za-z_]{1,64}$/.test(value) ? value : undefined;
              const row = value as { type?: unknown; payload?: { type?: unknown; item?: { type?: unknown } } } | null;
              issue = { reason: result.reason, ordinal: ordinal + 1, byteOffset: offset,
                recordType: diagnosticType(row?.type), payloadType: diagnosticType(row?.payload?.type), itemType: diagnosticType(row?.payload?.item?.type) };
              break scan;
            }
          } else {
            parser = result.state;
            if (result.status === "message") messages.push(result.message);
            else {
              excluded[result.reason] = (excluded[result.reason] ?? 0) + 1;
              if (result.legacyMessage) legacyMessages.push(result.legacyMessage);
              if (result.legacyUserItem) legacyUserItems.push(result.legacyUserItem);
            }
          }
        }
        offset += lineBytes + 1;
        ordinal++;
        pending = [];
        pendingBytes = 0;
        lineStart = end + 1;
        if (!phaseProof && (offset - start >= maxBytes || messages.length + legacyMessages.length >= maxMessages)) break scan;
      }
      if (lineStart < bytes.length) {
        pending.push(bytes.subarray(lineStart));
        pendingBytes += bytes.length - lineStart;
      }
      if (phaseProof && offset + pendingBytes - phaseProof.start.byteOffset > phaseProofByteLimit) break;
      if (pendingBytes > maximumRecordBytes) {
        issue = { reason: "record_exceeds_supported_size", ordinal: ordinal + 1, byteOffset: offset }; break;
      }
      if (readOffset === snapshot.size && pendingBytes) incompleteTail = true;
    }
    if (phaseProof) {
      offset = phaseProof.start.byteOffset;
      ordinal = phaseProof.start.ordinal - 1;
      issue = { reason: "unclassified_assistant_item_phase", ordinal: ordinal + 1, byteOffset: offset,
        recordType: "event_msg", payloadType: "item_completed", itemType: "AgentMessage" };
    }
    const cursor: CodexSourceCursor = { version: holdMode ? 2 : 1, fileIdentity, sourceIdentity, byteOffset: offset,
      ordinal, anchor: await anchorAt(offset), parser };
    const current = await file.stat();
    if (current.size < snapshot.size || (current.size === snapshot.size && current.mtimeMs !== snapshot.mtimeMs)) {
      throw Error("Codex source was rewritten during bounded read");
    }
    const waitingForPrimary = pendingCodexMirrors(parser);
    return { source, messages, excluded, ...(holdMode ? { sourceHolds } : {}), ...(input.includeExcludedMessages ? { legacyMessages, legacyUserItems } : {}), issue, incompleteTail, waitingForPrimary, snapshotBytes: snapshot.size,
      caughtUp: issue === null && !incompleteTail && !waitingForPrimary && offset === snapshot.size, cursor };
}
