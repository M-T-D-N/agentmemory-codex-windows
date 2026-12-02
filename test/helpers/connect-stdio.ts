// Expected argv as consumed by a stdio MCP client on the host.
export const expectedStdioLauncher = process.platform === "win32"
  ? { command: "cmd", args: ["/c", "npx", "-y", "@agentmemory/mcp"] }
  : { command: "npx", args: ["-y", "@agentmemory/mcp"] };
