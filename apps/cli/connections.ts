import { join } from "node:path";
import { mcpLauncher } from "./launcher";
import { block, type Change, type Client, checkout, paths, setupHint, update } from "./setup";

export type Connections = Record<Client, { action: Change; hint?: string } | { error: string }>;

export function connection(
  client: Client,
  root: string,
  launcher: typeof checkout,
  change: Change | "Check",
): Connections[Client] {
  try {
    const action = update(client, root, launcher, change);
    if (action === "Remove" && client !== "cursor") return { action, hint: setupHint(client) };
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
  const launcher = import.meta.path.endsWith(".js") ? mcpLauncher(import.meta.dir) : checkout;
  const result = {} as Connections;
  for (const client of Object.keys(paths) as Client[]) {
    const action = target === client ? (change as Change) : "Check";
    result[client] = connection(client, root, launcher, action);
  }
  console.log(JSON.stringify(result));
}
