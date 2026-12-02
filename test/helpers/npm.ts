import { basename, dirname, join } from "node:path";

// pnpm also sets npm_execpath. The pack fixtures exercise npm's own archive format and flags.
export function localNpmCommand(): [string, ...string[]] {
  const cli = process.env.npm_execpath;
  if (cli && basename(cli) === "npm-cli.js") return [process.execPath, cli];
  if (process.platform === "win32") return [process.execPath, join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")];
  return ["npm"];
}
