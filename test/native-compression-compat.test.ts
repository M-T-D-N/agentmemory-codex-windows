import { describe, expect, it } from "vitest";
import type { RawObservation } from "../src/types.js";
import { buildSyntheticCompression } from "../src/functions/compress-synthetic.js";
import { publicObservation } from "../src/functions/observation-source.js";

const base = { id: "obs-synthetic", sessionId: "s-synthetic", timestamp: "2026-01-01T00:00:00Z", raw: null };
const text = "첫 문장 " + "합성 문장 ".repeat(130) + "<private>fixture-private</private> 마지막🟦";
const visible = text.replace("<private>fixture-private</private>", "[REDACTED]");

describe("Windows capture and 0.9.33 compression", () => {
  for (const [name, data] of Object.entries({
    user: { hookType: "prompt_submit", userPrompt: text },
    assistant: { hookType: "post_tool_use", toolName: "assistant_response", toolOutput: text },
  } satisfies Record<string, Partial<RawObservation>>)) {
    it(`keeps the whole visible native ${name} turn and its source identity`, () => {
      const observation = buildSyntheticCompression({ ...base, ...data, captureKey: "native-test" });
      expect(observation.narrative).toBe(visible);
      expect(observation.source?.[name === "user" ? "userPrompt" : "toolOutput"]).toBe(visible);
      expect(observation).toMatchObject({ id: base.id, sessionId: base.sessionId, captureKey: "native-test" });
      expect(publicObservation(observation)).not.toHaveProperty("source");
    });
  }

  it("retains both ends of a generic assistant response within the summary budget", () => {
    const observation = buildSyntheticCompression({ ...base, hookType: "stop", assistantResponse: text });
    expect(observation.narrative).toMatch(/^첫 문장.*….*마지막🟦$/u);
    expect(observation.narrative.length).toBeLessThanOrEqual(400);
    expect(observation.source?.assistantResponse).toBe(visible);
  });

  it("preserves distinct tool fields when their private keys redact to the same label", () => {
    const input = { "<private>A</private>": 1, "<private>B</private>": 2, "[REDACTED]": 3 };
    const observation = buildSyntheticCompression({ ...base, hookType: "post_tool_use", toolName: "Read", toolInput: input });
    expect(Object.values(observation.source?.toolInput as Record<string, number>)).toEqual([1, 2, 3]);
    expect(observation.subtitle).toContain("3");
    expect(JSON.stringify(observation)).not.toContain("<private>");
  });
});
