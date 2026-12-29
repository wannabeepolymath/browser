import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from ".";

test("disconnected submit, click and drag have uncertain outcomes with or without observe", async () => {
  const dir = mkdtempSync(join(tmpdir(), "disconnect-"));
  const socketPath = join(dir, "test.sock");
  const server = createServer((socket) => {
    socket.once("data", () => {
      socket.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { agentId: "a", connectionId: "c", resumeToken: "r" } })}\n`,
      );
      socket.once("data", () => socket.end());
    });
  });
  try {
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    for (const action of [
      { kind: "submit", ref: "r2" },
      { kind: "click", ref: "r2" },
      { kind: "drag", from: "r1", to: "r2" },
      { kind: "hover", ref: "r2" },
    ] as const) {
      for (const options of [{}, { observe: "snapshot" }] as const) {
        const client = await connect({ socketPath, name: "orders" });
        await expect(
          client.action_run({ tabId: "t", generation: 0, action, ...options }),
        ).rejects.toMatchObject({
          code: action.kind === "hover" ? "action_failed" : "outcome_unknown",
        });
        await client.closed;
      }
    }
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
