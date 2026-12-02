export type SemanticStatus = "not_requested" | "not_available" | "foreground_deferred" | "cancelled" | "unknown" | "completed";
export type SemanticFailure = Extract<SemanticStatus, "foreground_deferred" | "cancelled" | "unknown">;
export interface GraphSemanticRoute {
  graph(systemPrompt: string, userPrompt: string): Promise<string>;
  classifyFailure(error: unknown): SemanticFailure;
}
export type GraphSemanticPolicy = { kind: "unavailable" } | { kind: "graph-only"; route: GraphSemanticRoute };
export async function semanticGraph<T extends {nodes: unknown[]; edges: unknown[]}>(
  requested: boolean,
  policy: GraphSemanticPolicy,
  systemPrompt: string,
  prompt: () => string,
  parse: (raw: string) => T,
): Promise<{status: SemanticStatus; parsed?: T}> {
  if (!requested) return { status: "not_requested" };
  if (policy.kind === "unavailable") return { status: "not_available" };
  let body: string;
  try { body = await policy.route.graph(systemPrompt, prompt()); }
  catch (err) {
    let status: SemanticFailure = "unknown";
    try {
      const candidate = policy.route.classifyFailure(err);
      if (candidate === "foreground_deferred" || candidate === "cancelled") status = candidate;
    } catch { /* classification uncertainty is never semantic success */ }
    return { status };
  }
  try {
    const parsed = parse(body);
    // The existing permissive XML extractor accepts malformed and empty output as no deltas.
    // Without a separately validated empty-result schema, neither is semantic completion.
    if (parsed.nodes.length || parsed.edges.length) return { status: "completed", parsed };
  } catch { /* no logging of untrusted model output */ }
  return { status: "unknown" };
}

