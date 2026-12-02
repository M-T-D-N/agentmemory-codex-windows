import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { registerPortableTransfer } from "./portable-transfer.js";
import { registerWindowsTransfer } from "./windows-lifecycle-transfer.js";

export { ExportBudget } from "./export-options.js";
export { captureExportData, importExportData } from "./windows-lifecycle-transfer.js";

interface TransferOptions {
  transfer?: "portable" | "windows-lifecycle";
  blockReplace?: boolean;
  onObservationsImported?: () => void;
}

export function registerExportImportFunction(sdk: IIIClient, kv: StateKV, options: TransferOptions | (() => void) = {}): void {
  if (typeof options === "function") return registerWindowsTransfer(sdk, kv, options);
  if ((options.transfer ?? (process.platform === "win32" ? "windows-lifecycle" : "portable")) === "windows-lifecycle") {
    return registerWindowsTransfer(sdk, kv, options.onObservationsImported, options.blockReplace ?? true);
  }
  registerPortableTransfer(sdk, kv, { blockReplace: options.blockReplace ?? process.platform === "win32" });
}
