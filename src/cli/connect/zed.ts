import { join } from "node:path";
import { createJsonMcpAdapter } from "./json-mcp-adapter.js";
import { resolveZedConfigDir } from "./util.js";

// Zed uses context_servers in its settings.json. On Windows the config is
// under roaming AppData; on macOS and Linux it is under ~/.config/zed.
const zedConfigDir = resolveZedConfigDir();
const settingsPath = join(zedConfigDir, "settings.json");

export const adapter = createJsonMcpAdapter({
  name: "zed",
  displayName: "Zed",
  detectDir: zedConfigDir,
  configPath: settingsPath,
  wrapperKey: "context_servers",
  docs: "https://github.com/rohitg00/agentmemory#other-agents",
  protocolNote:
    "→ Using MCP via %APPDATA%/Zed/settings.json on Windows or ~/.config/zed/settings.json on macOS and Linux (key: context_servers).",
});
