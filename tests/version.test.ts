import { expect, test } from "bun:test";
import { cli } from "../apps/cli/setup";
import { desktopVersion } from "../apps/desktop/version";
import { Client, StdioClientTransport } from "../apps/mcp/test-client";
import { version } from "../package.json";

test("CLI, MCP handshake and desktop use the release version without starting a service", async () => {
  const command = process.execPath;
  const result = Bun.spawnSync([command, cli, "--version"]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString().trim()).toBe(version);
  const client = new Client(
    { name: "version-test", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  try {
    await client.connect(new StdioClientTransport({ command, args: [cli, "mcp"] }));
    expect(client.getServerVersion()?.version).toBe(version);
  } finally {
    await client.close();
  }
  expect(desktopVersion({ isPackaged: false, getVersion: () => "45.8.2" })).toBe(version);
  expect(desktopVersion({ isPackaged: true, getVersion: () => "2.3.4" })).toBe("2.3.4");
});
