import { statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";

// pnpm also sets npm_execpath. The pack fixtures exercise npm's own archive format and flags.
export function localNpmCommand(): [string, ...string[]] {
  const cli = process.env.npm_execpath;
  if (cli && isAbsolute(cli) && basename(cli) === "npm-cli.js" && statSync(cli, { throwIfNoEntry: false })?.isFile()) {
    return [process.execPath, cli];
  }
  if (process.platform !== "win32") return ["npm"];

  // pnpm can supply a standalone Node while npm is installed separately on PATH.
  const pathDirs = (process.env.PATH ?? "").split(delimiter).map(dir => dir.replace(/^"(.*)"$/, "$1"));
  for (const dir of [dirname(process.execPath), ...pathDirs.filter(isAbsolute)]) {
    const npm = join(dir, "node_modules", "npm", "bin", "npm-cli.js");
    if (statSync(npm, { throwIfNoEntry: false })?.isFile()) return [process.execPath, npm];
  }
  throw new Error("The npm pack fixtures require an installed npm CLI.");
}
