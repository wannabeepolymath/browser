import { realpathSync } from "node:fs";
import { join } from "node:path";

// Keep installed MCP entries stable when the versioned package directory changes.
export const projectBun = join(import.meta.dir, "../../node_modules/.bin/bun");

// Direct invocations and the browzer shebang can start in the user's global Bun.
export async function runWithProjectBun(entry: string) {
  if (process.execPath === realpathSync(projectBun)) return;
  const child = Bun.spawn([projectBun, "--no-install", entry, ...process.argv.slice(2)], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  process.once("SIGTERM", () => child.kill("SIGTERM"));
  process.once("SIGINT", () => child.kill("SIGINT"));
  process.exit(await child.exited);
}
