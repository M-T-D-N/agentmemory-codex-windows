export type LocalQwenDeferredKind = "foreground_deferred" | "cancelled";
export class LocalQwenDeferred extends Error {
  readonly kind: LocalQwenDeferredKind;
  constructor(kind: LocalQwenDeferredKind) {
    super(kind === "foreground_deferred" ? "local_qwen_deferred:foreground_requested" : "local_qwen_deferred:shutdown");
    this.kind = kind;
  }
}
export function classifyLocalQwenFailure(error: unknown): LocalQwenDeferredKind | "unknown" {
  // In particular, AggregateError can hide a cleanup/lease ambiguity.
  // No message, nested cause, or third-party property is sufficient.
  if (error instanceof LocalQwenDeferred) return error.kind;
  return "unknown";
}

