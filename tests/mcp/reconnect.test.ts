import { expect, test } from "bun:test";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { cli } from "../../apps/cli/setup";
import { Client, StdioClientTransport } from "../../apps/mcp/test-client";
import { lines, maxRequestBytes } from "../../packages/protocol";

for (const replace of [false, true]) {
  test(`MCP shares one reconnect after ${replace ? "service replacement" : "socket loss"} without replaying clicks`, async () => {
    const dir = mkdtempSync("/tmp/browzer-reconnect-");
    const socketPath = `${dir}/browzer.sock`;
    const hellos: (string | undefined)[] = [];
    let clicks = 0;
    const service = createServer((socket) => {
      socket.on(
        "data",
        lines(
          maxRequestBytes,
          (line) => {
            const { id, method, params } = JSON.parse(line);
            const send = (body: object) =>
              socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...body })}\n`);
            const error = (code: string) =>
              send({ error: { code: -32000, message: code, data: { code } } });
            if (method === "hello") {
              hellos.push(params.resumeToken);
              if (replace && params.resumeToken) return error("unauthorized");
              return send({
                result: {
                  connectionId: crypto.randomUUID(),
                  agentId: "agent",
                  resumeToken: "resume",
                },
              });
            }
            if (method === "action_run") {
              clicks++;
              return socket.destroy();
            }
            if (method === "diagnostics") return error("permission_denied");
            if (method === "tab_create") return error("timeout");
            send({ result: [] });
          },
          () => socket.destroy(),
        ),
      );
    });
    const client = new Client(
      { name: "reconnect", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    const call = async (name: string, args = {}) =>
      (await client.callTool({ name, arguments: args })).structuredContent;
    try {
      await once(service.listen(socketPath), "listening");
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ["--no-install", cli, "mcp"],
          env: { BROWZER_SOCKET: socketPath, PLAYWRIGHT_BROWSERS_PATH: dir },
        }),
      );
      expect(await call("diagnostics", { tabId: "tab" })).toMatchObject({
        code: "permission_denied",
        message: expect.stringMatching(/refused diagnostics.*owner/),
      });
      expect(await call("tab_create", { sessionId: "session" })).toMatchObject({ code: "timeout" });
      expect(await call("session_list")).toEqual({ result: [] });
      expect(hellos).toEqual([undefined]);
      expect(
        await call("action_run", {
          tabId: "tab",
          generation: 0,
          action: { kind: "click", ref: "checkout" },
        }),
      ).toMatchObject({ code: "outcome_unknown" });
      if (replace) await once(service.close(), "close");
      const calls = Promise.all([call("session_list"), call("session_list")]);
      if (replace) {
        await Bun.sleep(200);
        await once(service.listen(socketPath), "listening");
      }
      expect(await calls).toEqual([{ result: [] }, { result: [] }]);
      expect(hellos).toEqual(replace ? [undefined, "resume", undefined] : [undefined, "resume"]);
      expect(existsSync(`${dir}/service.lock`)).toBe(false);
      expect(clicks).toBe(1);
    } finally {
      await client.close();
      if (service.listening) await once(service.close(), "close");
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
