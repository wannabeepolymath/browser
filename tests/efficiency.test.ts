import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lines } from "../packages/protocol";
import { openSession } from "../packages/sdk";
import { recordedAgent } from "./efficiency";

const hello = { connectionId: "c", agentId: "a", resumeToken: "r" };
const session = {
  id: "s",
  task: { id: "t", agent: { id: "a" }, state: "running" },
  identityId: null,
  mode: "private",
};
const tab = {
  id: "p",
  sessionId: "s",
  ownership: { controller: { id: "a" }, observers: [], generation: 0 },
};
const frame = (id: number, result: unknown) =>
  `{ "jsonrpc": "2.0", "id": ${id}, "result": ${JSON.stringify(result)} }\n`;
const failure = (id: number, code: string) =>
  `${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: code, data: { code, approvalId: "review" } } })}\n`;

async function withPeer(
  reply: (method: string, id: number) => string,
  run: (agent: Awaited<ReturnType<typeof recordedAgent>>) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "bz-peer-"));
  const socketPath = join(dir, "peer.sock");
  const server = createServer((socket) => {
    socket.on(
      "data",
      lines(
        4096,
        (line) => {
          const { method, id, params } = JSON.parse(line);
          socket.write(method === "hello" ? frame(id, hello) : reply(method, id ?? params.id));
        },
        () => socket.destroy(),
      ),
    );
  });
  try {
    server.listen(socketPath);
    await once(server, "listening");
    const agent = await recordedAgent(socketPath);
    try {
      await run(agent);
    } finally {
      await agent.client.close();
    }
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function payload(...values: unknown[]) {
  const lengths = values.map((v) => Buffer.byteLength(JSON.stringify(v)));
  return {
    resultBytes: lengths.reduce((sum, n) => sum + n, 0),
    estimatedTokens: lengths.reduce((sum, n) => sum + Math.ceil(n / 4), 0),
  };
}

test("counts actual frames, a refused action, SDK approval poll and retry, excluding hello", async () => {
  const approval = { id: "review", status: "approved", expiresAt: Date.now() + 60000 };
  const responses = [
    frame(2, session),
    frame(3, tab),
    failure(4, "approval_required"),
    frame(5, approval),
    frame(6, null),
    frame(7, null),
  ];
  await withPeer(
    (_, id) => responses[id - 2] ?? "",
    async ({ client, sample }) => {
      const task = await openSession(client, { waitForApproval: true });
      const page = await task.newPage();
      await page.submit("button");
      expect(sample).toThrow("Task did not complete");
      await task.complete();
      expect(sample()).toEqual({
        calls: 6,
        actionCalls: 2,
        responseBytes: Buffer.byteLength(responses.join("")),
        ...payload(session, tab, approval, null, null),
        wallMs: expect.any(Number),
      });
      expect(sample().wallMs).toBeGreaterThan(0);
    },
  );
});

test("counts coalesced out-of-order Unicode replies and rounds each result separately", async () => {
  const first = "🌊a";
  const second = "茶";
  const replies = [frame(2, session), "", frame(4, second) + frame(3, first), frame(5, null)];
  await withPeer(
    (_, id) => replies[id - 2] ?? "",
    async ({ client, sample }) => {
      await client.session_create();
      const text = () => client.action_run({ tabId: "p", generation: 0, action: { kind: "text" } });
      expect(await Promise.all([text(), text()])).toEqual([first, second]);
      await client.task_complete({ taskId: "t" });
      expect(sample()).toMatchObject({
        calls: 4,
        actionCalls: 2,
        responseBytes: Buffer.byteLength(replies.join("")),
        ...payload(session, first, second, null),
      });
    },
  );
});

test("cancelled calls count once each, only a remote cancellation has response bytes", async () => {
  const abort = new AbortController();
  await withPeer(
    (method, id) => {
      if (method === "session_create") return frame(id, session);
      if (method === "action_run") {
        abort.abort();
        return "";
      }
      if (method === "$/cancelRequest") return failure(id, "cancelled");
      return frame(id, null);
    },
    async ({ client, sample }) => {
      await client.session_create();
      for (let i = 0; i < 2; i++) {
        await expect(
          client.action_run({ tabId: "p", generation: 0, action: { kind: "text" } }, abort.signal),
        ).rejects.toMatchObject({ code: "cancelled" });
      }
      await client.task_complete({ taskId: "t" });
      expect(sample()).toMatchObject({
        calls: 4,
        actionCalls: 2,
        responseBytes: Buffer.byteLength(
          frame(2, session) + failure(3, "cancelled") + frame(5, null),
        ),
        ...payload(session, null),
      });
    },
  );
});
