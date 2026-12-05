import { createHash } from "node:crypto";

// Codex Desktop 26.1120.6357.0 .vite/build/app-server-host.js (SHA-256 1a271280…)
// and webview/assets/async/49792.d8d33ace73.js (c08e1425…) use the same template.
const desktopTemplate = {
  head: "cad54aebe7841aeaab43e79e89bdba7c2acd9ee24a979c8099ecf4f0c5e06df7",
  tail: "d517811432c5794569c85f9fc3a756447feef60a58f59b98b11ce677964a6453",
};
const headLength = 1561;
const tailLength = 191;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");


const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const unsigned = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function matchesForkWireMetadata(value: unknown, messageId: string, turnId: string): boolean {
  const metadata = asRecord(value);
  if (!metadata) return false;
  const hasAttribution = Object.hasOwn(metadata, "mcp_attribution");
  if (Object.keys(metadata).length !== 5 + Number(hasAttribution) + Number(metadata.model_search_state !== undefined) ||
      (metadata.model_search_state !== undefined && metadata.model_search_state !== "unused") ||
      metadata.client_authored !== false || !unsigned(metadata.history_sequence) ||
      !unsigned(metadata.sampled_through_sequence) || !unsigned(metadata.user_input_order)) return false;

  const retained = asRecord(metadata.retained_source), source = asRecord(retained?.id);
  // This self-reference identifies the displayed item. complete:false does not prove complete retained user text.
  if (!retained || Object.keys(retained).length !== 3 || retained.complete !== false ||
      typeof retained.revision !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(retained.revision) ||
      !source || Object.keys(source).length !== 3 || source.role !== "user" ||
      source.message_id !== messageId || source.turn_id !== turnId) return false;

  if (!hasAttribution) return true;
  const attribution = asRecord(metadata.mcp_attribution);
  if (!attribution || Object.keys(attribution).length !== 2 || attribution.status !== "complete" ||
      !Array.isArray(attribution.sources) || !attribution.sources.length) return false;
  return attribution.sources.every((entry: unknown) => {
    const source = asRecord(entry);
    return source !== null && typeof source.server_name === "string" && typeof source.tool_name === "string" &&
      typeof source.first_turn_id === "string" && Object.entries(source).every(([key, value]) =>
        ["server_name", "tool_name", "first_turn_id", "plugin_id", "connector_id"].includes(key) && typeof value === "string");
  });
}

// The caller passes a parent read from this user fork's own, verified header.
// The optional fingerprints let tests exercise the same matcher with public synthetic text.
export function matchesCodexDesktopForkEnvelope(
  row: Record<string, unknown>, payload: Record<string, unknown>, fork: { parentId: string; wireOrdinal: number },
  template = desktopTemplate,
): boolean {
  const { parentId, wireOrdinal } = fork;
  if (!uuid.test(parentId) || row.type !== "response_item" || Object.keys(row).length !== 5 ||
      !unsigned(wireOrdinal) || row.ordinal !== wireOrdinal ||
      typeof row.timestamp !== "string" || !Number.isFinite(Date.parse(row.timestamp)) ||
      payload.type !== "message" || payload.role !== "user" || Object.keys(payload).length !== 5 ||
      typeof payload.id !== "string" || !payload.id.startsWith("msg_") || !uuid.test(payload.id.slice(4)) ||
      !Array.isArray(payload.content) || payload.content.length !== 1) return false;
  const recording = payload.internal_chat_message_metadata_passthrough;
  if (recording === null || typeof recording !== "object" || Array.isArray(recording)) return false;
  const meta = recording as Record<string, unknown>;
  if (Object.keys(meta).length !== 3 || typeof meta.turn_id !== "string" ||
      !/^auto-compact-(?:0|[1-9][0-9]{0,19})$/.test(meta.turn_id) ||
      typeof meta.create_time !== "number" || !Number.isFinite(meta.create_time) ||
      !Array.isArray(meta.content_item_kinds) || meta.content_item_kinds.length !== 1 ||
      meta.content_item_kinds[0] !== "unknown" || !matchesForkWireMetadata(row.metadata, payload.id, meta.turn_id)) return false;
  const part = payload.content[0];
  if (!part || typeof part !== "object" || Object.keys(part).length !== 2 || part.type !== "input_text" ||
      typeof part.text !== "string") return false;
  const text = part.text;
  // Both supported JSON slots fit within 128 characters, independent of the message's contents.
  if (text.length <= headLength + tailLength || text.length > headLength + 128 + tailLength ||
      sha256(text.slice(0, headLength)) !== template.head || sha256(text.slice(-tailLength)) !== template.tail) return false;
  const middle = text.slice(headLength, -tailLength);
  let slot;
  try { slot = JSON.parse(middle); } catch { return false; }
  if (slot?.threadId !== parentId || typeof slot.hostId !== "string") return false;
  // Only the verified local literal and the observed remote-control environment ID form.
  if (slot.hostId !== "local" && !/^remote-control:env_[a-z]_[0-9a-f]{32}$/.test(slot.hostId)) return false;
  return middle === JSON.stringify({ threadId: parentId, hostId: slot.hostId });
}
