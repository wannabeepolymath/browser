import { join } from "node:path";

export function mcpLauncher(location: string | { command: string; cli: string }) {
  return typeof location === "string"
    ? { command: join(location, "bun"), args: ["--no-install", join(location, "mcp.js")] }
    : { command: location.command, args: ["--no-install", location.cli, "mcp"] };
}
