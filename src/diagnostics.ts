/** Import-safe metadata helpers. Importing this module never starts a worker.
 * File access occurs only when an exported read helper is explicitly called.
 * The package root and hashed runtime chunks are executable worker internals.
 */
export {
  canonicalCodexCwd,
  parseCodexSourceIdentity,
  readCodexSourceIdentity,
  type CodexSourceIdentity,
} from "./functions/codex-source-identity.js";

export { readNativeRecallProof, readNativeRecallFilePin, isNativeRecallProof, NativeRecallProofError,
  type NativeRecallProofInput, type NativeRecallProof, type NativeRecallFailure,
  type NativeRecallFilePinInput, type NativeRecallFilePin } from "./functions/codex-native-recall-proof.js";
