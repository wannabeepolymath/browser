import { join } from "node:path";
import { block, type Change, type Client, checkout, paths, update } from "./setup";

export type Connections = Record<Client, { action: Change } | { error: string }>;

export function connection(
  client: Client,
  root: string,
  launcher: typeof checkout,
  change: Change | "Check",
) {
  try {
    const action = update(client, root, launcher, change);
    if (action) return { action };
  } catch {
    // Never include client configuration or parser diagnostics in the renderer.
  }
  const example =
    client === "codex"
      ? block(launcher)
      : JSON.stringify({ mcpServers: { browzer: { type: "stdio", ...launcher } } }, null, 2);
  return {
    error: `Browzer left ${join(root, paths[client])} unchanged. To connect, merge this entry by hand. To disconnect, remove only the browzer entry.\n${example}`,
  };
}

// Electron doesn't have Bun.TOML. Run the same writer in the app's Bun.
if (import.meta.main) {
  const [, , root, target, change] = process.argv;
  if (!root) throw new Error("Missing home directory");
  const launcher = import.meta.path.endsWith(".js")
    ? {
        command: join(import.meta.dir, "bun"),
        args: ["--no-install", join(import.meta.dir, "mcp.js")],
      }
    : checkout;
  const result = {} as Connections;
  for (const client of Object.keys(paths) as Client[]) {
    const action = target === client ? (change as Change) : "Check";
    result[client] = connection(client, root, launcher, action);
  }
  console.log(JSON.stringify(result));
}
