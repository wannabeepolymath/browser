import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { description } from "@browzer/protocol";
import { Client, StdioClientTransport } from "./test-client";

const args = ["--no-install", join(import.meta.dir, "mcp.ts"), "--saved-task"];
const token = crypto.randomUUID();
const tools = [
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
] as const;

test("a single-use handoff only exposes operations on its existing session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bound-"));
  const socketPath = join(dir, "service.sock");
  const env = { BROWZER_SOCKET: socketPath, BROWZER_TASK_TOKEN: token };
  const session = {
    id: "s",
    mode: "private",
    identityId: null,
    task: { id: "s", agent: { id: "agent" }, state: "running" },
  };
  const tab = {
    id: "t",
    sessionId: "s",
    ownership: { generation: 0, controller: { id: "agent" }, observers: [] },
  };
  const calls: string[] = [];
  const url = "http://127.0.0.1:8000/".padEnd(1500, "x");
  const listings: unknown[] = [];
  let used = false;
  let sessions = [session];
  const server = createServer((socket) => {
    createInterface({ input: socket }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      calls.push(method);
      const send = (body: object) =>
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...body })}\n`);
      if (method === "hello") {
        if (used || params.resumeToken !== token || params.controlToken)
          return send({ error: { data: { code: "unauthorized", message: token } } });
        used = true;
        return send({
          result: {
            agentId: "agent",
            connectionId: "connection",
            resumeToken: crypto.randomUUID(),
          },
        });
      }
      if (method === "tab_list") listings.push(params);
      const results: Record<string, unknown> = {
        session_list: sessions,
        session_resume: session,
        session_status: session,
        tab_list: [params.details ? { ...tab, url } : tab],
        approval_request: { approvalId: "a" },
        approval_status: { id: "a", status: "approved", expiresAt: 123 },
        action_run: "Page content",
        task_progress: null,
      };
      send({ result: results[method] });
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const client = new Client({ name: "fake", version: "1" });
  const call = (name: string, input: Record<string, unknown>) =>
    client.callTool({ name, arguments: input });
  async function refused(vars: Record<string, string>) {
    const proc = Bun.spawn([process.execPath, ...args], {
      env: vars,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 2000,
    });
    proc.stdin.end();
    const [code, out, err] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(out).toBe("");
    expect(err).not.toContain(token);
    expect(code).toBe(1);
  }
  try {
    await refused({ BROWZER_SOCKET: socketPath });
    await refused({ ...env, BROWZER_TASK_TOKEN: "invalid" });
    expect(calls).toEqual([]);
    for (sessions of [[], [session, session]]) {
      used = false;
      await refused(env);
    }
    sessions = [session];
    used = false;
    await client.connect(new StdioClientTransport({ command: process.execPath, args, env }));
    const catalog = await client.listTools();
    expect(catalog.tools.map((t) => t.name)).toEqual([...tools]);
    expect(catalog.tools.map((t) => t.description)).toEqual(tools.map(description));
    expect(JSON.stringify(catalog)).not.toContain(token);
    expect(calls.at(-1)).toBe("session_resume");
    const action = { tabId: "t", generation: 0, action: { kind: "text" } };
    for (const [name, params] of [
      ["session_status", { sessionId: "other" }],
      ["task_progress", { taskId: "other", message: "Reading" }],
      ["action_run", { ...action, tabId: "other" }],
      ["approval_status", { approvalId: "other" }],
    ] as const) {
      expect((await call(name, params)).structuredContent).toMatchObject({
        code: "permission_denied",
      });
      expect(calls).not.toContain(name);
    }
    expect((await call("action_run", action)).structuredContent).toEqual({
      result: "Page content",
      truncated: false,
    });
    expect(listings).toEqual([{ sessionId: "s" }, { sessionId: "s" }]);
    const listed = await call("tab_list", { sessionId: "s" });
    expect(listings.at(-1)).toEqual({ sessionId: "s", details: true });
    expect(listed.structuredContent).toMatchObject({
      result: [{ ...tab, url: url.slice(0, 1024) }],
      truncated: true,
      notice: expect.stringContaining("truncated"),
    });
    expect((await call("task_progress", { taskId: "s", message: "Reading" })).isError).toBeFalsy();
    expect((await call("approval_request", { sessionId: "s" })).isError).toBeFalsy();
    expect((await call("approval_status", { approvalId: "a" })).isError).toBeFalsy();
    await refused(env);
    expect(calls.filter((name) => name === "hello")).toHaveLength(4);
  } finally {
    await client.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 10000);
