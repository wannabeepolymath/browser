import { expect, test } from "bun:test";
import { once } from "node:events";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyLists } from "../apps/desktop/bundle";
import { servicePaths } from "../apps/desktop/service-paths";
import { Client, StdioClientTransport, sharp } from "../apps/mcp/test-client";
import { version } from "../package.json";
import { lines, maxRequestBytes } from "../packages/protocol";
import { manifest, plist, stageDesktop, stageMcp } from "../scripts/package-mac";

test("the packaged manifest retains the startup Keychain name", () => {
  expect(manifest).toEqual({
    name: "browzer",
    version,
    productName: "Pool",
    main: "dist/main.cjs",
  });
});

test("Browzer declares web links only and leaves local files alone", () => {
  expect(plist.CFBundleURLTypes).toEqual([
    {
      CFBundleURLName: "com.wannabeepolymath.browzer.web",
      CFBundleTypeRole: "Viewer",
      CFBundleURLSchemes: ["http", "https"],
    },
  ]);
  expect(plist).not.toHaveProperty("CFBundleDocumentTypes");
});

test("development inherits Playwright settings and uses the checkout", () => {
  expect(servicePaths("/repo/apps/desktop")).toEqual({
    bun: "/repo/node_modules/.bin/bun",
    entry: "/repo/apps/desktop/service-child.ts",
    env: {},
  });
});

test("the packaged child and browser live outside the asar", () => {
  expect(servicePaths("/Resources/app.asar", "/Resources")).toEqual({
    bun: "/Resources/service/bun",
    entry: "/Resources/service/service-child.js",
    env: { PLAYWRIGHT_BROWSERS_PATH: "/Resources/service/browsers" },
  });
});

test("Squirrel can compare versions without an App Transport Security exception", () => {
  expect(plist).toMatchObject({
    CFBundleIdentifier: "com.wannabeepolymath.browzer",
    CFBundleVersion: version,
    CFBundleShortVersionString: manifest.version,
    ElectronSquirrelPreventDowngrades: true,
  });
  expect(plist.NSAppTransportSecurity).toEqual({});
});

test("the bundle and macOS staging preserve both lists and the notice byte for byte", async () => {
  const dir = await mkdtemp(join(tmpdir(), "stage-"));
  try {
    const desktop = join(import.meta.dir, "../apps/desktop");
    const dist = join(dir, "dist");
    const target = join(dir, "app/dist");
    await copyLists(desktop, dist);
    for (const file of ["main.cjs", "preload.cjs", "page.cjs", "chrome.js", "style.css"])
      await writeFile(join(dist, file), "");
    await stageDesktop(dist, target);
    for (const file of ["easylist.txt", "easyprivacy.txt", "NOTICE.txt"]) {
      const original = await readFile(join(desktop, "lists", file));
      expect((await readFile(join(target, "lists", file))).equals(original)).toBeTrue();
    }
  } finally {
    await rm(dir, { recursive: true });
  }
});

const onMac = process.platform === "darwin" && process.arch === "arm64";
for (const online of [true, false]) {
  test.skipIf(!onMac)(
    `staged MCP ${online ? "lists tools and converts screenshots" : "asks to open Browzer without starting a service"}`,
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "mcp stage-"));
      const path = join(dir, "b.sock");
      const client = new Client(
        { name: "staging", version: "1" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      const png = await sharp({ create: { width: 2, height: 3, channels: 3, background: "red" } })
        .png()
        .toBuffer();
      const service = createServer((socket) => {
        socket.on(
          "data",
          lines(
            maxRequestBytes,
            (line) => {
              const { id, method } = JSON.parse(line);
              const result =
                method === "hello"
                  ? { connectionId: "connection", agentId: "agent", resumeToken: "resume" }
                  : { base64: png.toString("base64") };
              socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
            },
            () => socket.destroy(),
          ),
        );
      });
      try {
        await stageMcp(dir);
        if (online) {
          const helper = join(dir, "connections.js");
          const run = Bun.spawnSync([
            process.execPath,
            "--no-install",
            helper,
            dir,
            "cursor",
            "Connect",
          ]);
          expect(JSON.parse(run.stdout.toString()).cursor.action).toBe("Remove");
          const config = JSON.parse(await readFile(join(dir, ".cursor/mcp.json"), "utf8"));
          expect(config.mcpServers.browzer).toEqual({
            type: "stdio",
            command: join(realpathSync(dir), "bun"),
            args: ["--no-install", join(realpathSync(dir), "mcp.js")],
          });
          await once(service.listen(path), "listening");
        }
        await client.connect(
          new StdioClientTransport({
            command: process.execPath,
            args: ["--no-install", join(dir, "mcp.js")],
            cwd: dir,
            env: { HOME: dir, BROWZER_SOCKET: path, PLAYWRIGHT_BROWSERS_PATH: dir },
          }),
        );
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name)).toContain("action_run");
        if (online) {
          const shot = await client.callTool({
            name: "action_run",
            arguments: { tabId: "tab", generation: 0, action: { kind: "screenshot" } },
          });
          expect(shot.content[0]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
          expect(shot.structuredContent).toEqual({
            result: { width: 2, height: 3, reduced: false },
          });
        } else {
          const status = await client.callTool({ name: "status", arguments: {} });
          expect(status.isError).toBeTrue();
          expect(status.structuredContent).toMatchObject({
            code: "engine_unavailable",
            message: expect.stringMatching(/open the Browzer app/i),
          });
          expect(existsSync(join(dir, "service.lock"))).toBeFalse();
        }
      } finally {
        await client.close();
        if (service.listening) await once(service.close(), "close");
        await rm(dir, { recursive: true });
      }
    },
    15000,
  );
}
