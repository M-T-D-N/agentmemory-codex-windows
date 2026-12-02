import type { CaptureResult } from "../../src/functions/capture.js";

export const extensionHttpResponse: typeof fetch = async (url, options) => {
  if (String(url).endsWith("/agentmemory/observe")) {
    const { eventId } = JSON.parse(String(options?.body)) as { eventId: string };
    const result: CaptureResult = {
      status: "accepted", state: "completed", eventId, observationId: `obs_${eventId}`, attempts: 1,
    };
    return Response.json({
      ...result, bootId: "extensionTest01", acceptedAt: new Date().toISOString(), durableAfterMs: 3500,
    }, { status: 201 });
  }
  return Response.json({ status: "healthy", results: [] });
};
