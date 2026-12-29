import { join } from "node:path";

export function mcpLauncher(location: string | { command: string; cli: string }) {
  return typeof location === "string"
    ? { command: join(location, "bun"), args: ["--no-install", join(location, "mcp.js")] }
    : { command: location.command, args: ["--no-install", location.cli, "mcp"] };
}

export const savedTools = new Set<string>([
  "action_run",
  "approval_request",
  "approval_status",
  "control_status",
  "diagnostics",
  "download_export",
  "handoff_request",
  "session_status",
  "tab_close",
  "tab_create",
  "tab_list",
  "task_complete",
  "task_progress",
]);
