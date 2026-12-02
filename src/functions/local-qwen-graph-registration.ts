import type { IIIClient } from "iii-sdk";
import { getEnvVar, isLocalQwenProfile } from "../config.js";
import type { StateKV } from "../state/kv.js";
import type { MemoryProvider } from "../types.js";
import { registerGraphFunction } from "./graph.js";
import type { GraphSemanticPolicy } from "./graph-semantic-result.js";
import { classifyLocalQwenFailure } from "../providers/local-qwen-outcome.js";
import { LocalQwenProvider } from "../providers/local-qwen.js";

export function registerWorkerGraph(sdk: IIIClient, kv: StateKV, provider: MemoryProvider, shutdown: AbortSignal): void {
  if (!isLocalQwenProfile()) {
    registerGraphFunction(sdk, kv, provider);
    return;
  }
  const capabilities = (getEnvVar("AGENTMEMORY_PROVIDER_CAPABILITIES") ?? "")
    .split(",").map(value => value.trim().toLowerCase());
  const transport = new LocalQwenProvider(getEnvVar("AGENTMEMORY_LOCAL_QWEN_MODEL") || "auto", 2048, undefined, shutdown);
  const policy = bindExplicitLocalQwenGraph({ provider: "local-qwen", capabilities }, transport);
  registerGraphFunction(sdk, kv, provider, policy);
}

type GraphTransport = Pick<LocalQwenProvider, "compress">;
export function bindExplicitLocalQwenGraph(
  option: Readonly<{ provider: "local-qwen"; capabilities: readonly string[] }>,
  transport: GraphTransport | null,
): GraphSemanticPolicy {
  if (option.provider !== "local-qwen" || option.capabilities.length !== 1 || option.capabilities[0] !== "graph") {
    throw new Error("local-qwen requires exactly the explicit graph capability");
  }
  if (!transport) return { kind: "unavailable" };
  // LocalQwenProvider.compress already owns coordination and release.
  // This boundary never acquires a second qwen-use.lock and never calls a fallback.
  return {
    kind: "graph-only",
    route: {
      graph: (system, prompt) => transport.compress(system, prompt),
      classifyFailure: classifyLocalQwenFailure,
    },
  };
}

