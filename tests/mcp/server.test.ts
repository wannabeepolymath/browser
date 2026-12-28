import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { cli } from "../../apps/cli/setup";
import { Client, StdioClientTransport } from "../../apps/mcp/test-client";
import { startService } from "../../apps/service";
import { Slots } from "../../packages/core";
import {
  type Action,
  type Observation,
  type Operation,
  type Output,
  operations,
  rpcError,
} from "../../packages/protocol";
import { type Client as Agent, connect } from "../../packages/sdk";
import { until } from "../client";
import { startFixtureServer } from "../fixtures/server";

const info = { name: "same", version: "1.0" };
const controlToken = crypto.randomUUID();
const expected = Object.entries(operations)
  .filter(([name, op]) => op.role !== "human" && !["stop_task", "stop_all"].includes(name))
  .map(([name]) => name)
  .sort();
function env(socketPath: string) {
  return {
    POOL_SOCKET: socketPath,
    POOL_CONTROL_TOKEN: controlToken,
    POOL_RESUME_TOKEN: "never-use",
  };
}

async function modern(socketPath: string) {
  const client = new Client(info, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--no-install", cli, "mcp"],
    env: env(socketPath),
  });
  await client.connect(transport);
  return client;
}
const call = (c: Client, name: string, args: Record<string, unknown> = {}) =>
  c.callTool({ name, arguments: args });
async function ok<K extends Operation>(c: Client, name: K, args: Record<string, unknown> = {}) {
  const resp = await call(c, name, args);
  expect(resp.isError).toBeFalsy();
  return (resp.structuredContent as { result: Output<K> }).result;
}

test("modern tools describe every public operation and its identifiers before connecting", async () => {
  const c = await modern("/unused");
  try {
    expect(c.getProtocolEra()).toBe("modern");
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name)).toEqual(expected);
    for (const t of tools) {
      const op = operations[t.name as Operation];
      expect(t.description).not.toBe(t.name.replaceAll("_", " "));
      expect(t.description?.split(" ").length).toBeGreaterThan(5);
      for (const key of t.inputSchema.required ?? []) {
        if (key.endsWith("Id") || key === "generation") expect(t.description).toContain(key);
      }
      expect(t.annotations).toMatchObject({
        readOnlyHint: op.readOnly,
        destructiveHint: op.consequential,
        openWorldHint: t.name === "action_run",
      });
      expect(t.inputSchema.type).toBe("object");
      expect(t.outputSchema?.type).toBe("object");
    }
    const tool = (name: string) => tools.find((t) => t.name === name);
    const create = tool("session_create")?.description;
    expect(create).toMatch(/result.id.*sessionId.*result.task.id.*taskId/);
    expect(create?.split(/\s+/).length).toBeLessThan(80);
    expect(create).toMatch(
      /headless.*clicks and fills.*frames.*saved sign-ins.*download export.*popup tabs.*automatic dialog acceptance.*viewport/i,
    );
    expect(tool("tab_create")?.description).toMatch(
      /result.id.*tabId.*result.ownership.generation/,
    );
    expect(tool("approval_status")?.description).toMatch(/waitMs.*Unix.*milliseconds/);
    expect(tool("control_status")?.description).toMatch(/controller.id.*task.agent.id/);
    expect(tool("session_create")?.inputSchema.properties?.localOrigins).toMatchObject({
      description: expect.stringMatching(/localhost.*127.0.0.1.*headless.*port.*no path/i),
    });
    const action = tool("action_run");
    expect(action?.description).toMatch(/session.*no snapshots.*approval_status/);
    expect(action?.description).toMatch(/fill.*filtering.*wait.*absent: true/);
    expect(action?.description).toMatch(/disabled.*result\.text.*without replacing.*refs/);
    expect(action?.inputSchema.properties?.generation).toMatchObject({
      description: expect.stringMatching(/ownership.generation.*control_status/),
    });
    const schema = JSON.stringify(action?.inputSchema);
    for (const phrase of [
      "case-sensitive",
      "immediately",
      "absent",
      "new snapshot",
      "fill",
      "verify",
    ])
      expect(schema.toLowerCase()).toContain(phrase);
  } finally {
    await c.close();
  }
});

describe("MCP over stdio", () => {
  let dir: string;
  let socketPath: string;
  let service: Awaited<ReturnType<typeof startService>>;
  let site: Awaited<ReturnType<typeof startFixtureServer>>;
  let human: Agent;
  let c: Client;
  beforeAll(async () => {
    dir = mkdtempSync("/tmp/pool-mcp-");
    socketPath = `${dir}/pool.sock`;
    site = await startFixtureServer();
    service = await startService({ socketPath, controlToken, graceMs: 500, approvalMs: 1500 });
    human = await connect({ socketPath, name: "human", controlToken });
    c = await modern(socketPath);
  });
  afterEach(async () => {
    await human?.stop_all();
  });
  afterAll(async () => {
    await c?.close();
    await human?.close();
    await service?.close();
    await site?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("modern tools reject malformed input and hide privileged operations", async () => {
    expect((await ok(c, "status")).healthy).toBe(true);
    expect((await call(c, "session_create", { controlToken })).isError).toBe(true);
    expect(
      (
        await call(c, "action_run", {
          tabId: "missing",
          generation: 0,
          action: { kind: "goto", url: "file:///private" },
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await call(c, "action_run", {
          tabId: "missing",
          generation: 0,
          action: { kind: "eval", value: "secret" },
        })
      ).isError,
    ).toBe(true);
    expect(await ok(c, "session_list")).toEqual([]);
    expect((await human.agents_list()).some((a) => a.name === info.name)).toBe(true);
    for (const name of ["approval_decide", "stop_all", "stop_task", "human_input"])
      await expect(call(c, name)).rejects.toThrow();
  });

  test("legacy initialize, list, call, protocol-only stdout and EOF with disconnect grace", async () => {
    const child = Bun.spawn([process.execPath, cli, "mcp"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: env(socketPath),
    });
    const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    async function rpc(id: number, method: string, params = {}) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      await child.stdin.flush();
      while (!buffer.includes("\n")) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("Unexpected EOF");
        buffer += chunk.value;
      }
      const split = buffer.indexOf("\n");
      const response = JSON.parse(buffer.slice(0, split));
      buffer = buffer.slice(split + 1);
      expect(response).toMatchObject({ jsonrpc: "2.0", id });
      return response.result;
    }
    try {
      const protocolVersion = "2025-11-25";
      expect(
        await rpc(1, "initialize", { protocolVersion, capabilities: {}, clientInfo: info }),
      ).toMatchObject({ protocolVersion });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      );
      expect((await rpc(2, "tools/list")).tools.map((t: { name: string }) => t.name)).toEqual(
        expected,
      );
      const session = await rpc(3, "tools/call", { name: "session_create", arguments: {} });
      expect(session.structuredContent.result.id).toBeString();
      expect((await human.status()).counts.sessions).toBe(1);
      await child.stdin.end();
      expect(await child.exited).toBe(0);
      expect(buffer).toBe("");
      expect((await reader.read()).done).toBe(true);
      expect(await new Response(child.stderr).text()).toBe("");
      await until(async () => (await human.status()).counts.sessions === 0);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  });

  async function page(client: Client, path: string) {
    const { id: sessionId, task } = await ok(client, "session_create", {
      localOrigins: [site.url],
    });
    const {
      id: tabId,
      ownership: { generation },
    } = await ok(client, "tab_create", { sessionId });
    const run = (action: Action) => ok(client, "action_run", { tabId, generation, action });
    const raw = (action: Action) => call(client, "action_run", { tabId, generation, action });
    await run({ kind: "goto", url: site.url + path });
    async function snapshot() {
      const value = (await run({ kind: "snapshot" })) as Observation;
      return (id: string) => {
        const ref = value.elements.find((el) => el.testId === id)?.ref;
        if (!ref) throw new Error(`Missing ${id}`);
        return ref;
      };
    }
    return { task, tabId, sessionId, generation, run, raw, snapshot };
  }

  test("same labels have different principals and explicit ids isolate interleaved calls", async () => {
    const other = await modern(socketPath);
    try {
      const x = await page(c, "/form"),
        y = await page(other, "/shop");
      expect(x.task.agent.id).not.toBe(y.task.agent.id);
      expect(await x.run({ kind: "text" })).toContain("Contact details");
      expect(await y.run({ kind: "text" })).toContain("Field supplies");
      for (const [client, foreign] of [
        [c, y],
        [other, x],
      ] as const) {
        expect(
          await call(client, "session_status", { sessionId: foreign.sessionId }),
        ).toMatchObject({ isError: true, structuredContent: { code: "session_not_found" } });
        expect(
          await call(client, "action_run", {
            tabId: foreign.tabId,
            generation: 0,
            action: { kind: "text" },
          }),
        ).toMatchObject({ isError: true, structuredContent: { code: "tab_not_found" } });
      }
      const z = await page(c, "/article");
      expect(await x.run({ kind: "text" })).toContain("Contact details");
      const handoff = await call(c, "handoff_request", { tabId: z.tabId, reason: "Review" });
      expect(handoff.structuredContent).toEqual({ result: null, pending: true, tabId: z.tabId });
      expect((await ok(c, "control_status", { tabId: z.tabId })).controller).toEqual(x.task.agent);
    } finally {
      await other.close();
    }
  });

  test("only session admission gives the session limit and unchanged retry advice", async () => {
    const { limits } = await human.status();
    const { id: sessionId } = await ok(c, "session_create");
    const slots = spyOn(Slots.prototype, "tryAcquire").mockReturnValueOnce(undefined);
    try {
      expect((await call(c, "tab_create", { sessionId })).structuredContent).toEqual({
        code: "busy",
        message: "Check service status and available capacity before retrying.",
      });
    } finally {
      slots.mockRestore();
    }
    await ok(c, "tab_create", { sessionId });
    for (let i = 1; i < limits.tasks; i++) await human.session_create();
    const busy = await call(c, "session_create", { localOrigins: [site.url] });
    expect(busy.structuredContent).toEqual({
      code: "busy",
      capacity: { resource: "sessions", limit: limits.tasks },
      message: expect.stringMatching(/All 5 agent sessions.*same arguments.*Do not change/),
    });
    expect(busy.isError).toBe(true);
    const legacy = rpcError.pick({ code: true, approvalId: true });
    expect(legacy.parse(busy.structuredContent)).toEqual({ code: "busy" });
  });

  test.each(["reject", "expire"])(
    "%s gives denial advice only after the decision",
    async (mode) => {
      const p = await page(c, "/shop");
      const ref = await p.snapshot();
      await p.run({ kind: "click", ref: ref("add-book") });
      const click = await p.raw({ kind: "click", ref: ref("checkout") });
      const { approvalId } = rpcError.parse(click.structuredContent);
      if (!approvalId) throw new Error("Missing approval id");
      const status = () => call(c, "approval_status", { approvalId });
      const pending = (await status()).structuredContent as { result: Output<"approval_status"> };
      expect(pending).toMatchObject({ result: { status: "pending" } });
      expect(pending).not.toHaveProperty("notice");
      if (mode === "reject") await human.approval_decide({ approvalId, decision: "reject" });
      else await Bun.sleep(new Date(pending.result.expiresAt));
      expect((await status()).structuredContent).toMatchObject({
        result: { status: "denied" },
        notice: expect.stringMatching(
          /Do not retry.*session_close.*person.*declined.*timed out.*automatic.*guess/,
        ),
      });
    },
  );

  test("shop task, single-use approval, screenshot and stale refs", async () => {
    const { tools } = await c.listTools();
    const description = tools.find((tool) => tool.name === "action_run")?.description;
    const guidance =
      /approval_required.*no snapshots.*approval_status.*same ref exactly once.*stale_snapshot/;
    expect(description).toMatch(guidance);
    const p = await page(c, "/shop");
    let ref = await p.snapshot();
    async function click(id: string, immediate = false) {
      const action = { kind: "click" as const, ref: ref(id) };
      async function decide() {
        for await (const event of human.events_subscribe({ taskId: p.task.id })) {
          if (event.type !== "state" || event.operation !== "approval_request") continue;
          const { approvalId } = event;
          if (!approvalId) throw new Error("Missing approval id");
          await human.approval_decide({ approvalId, decision: "approve_once" });
          return approvalId;
        }
      }
      const decision = immediate ? decide() : undefined;
      if (immediate) await human.status(); // Ensure the subscription is live before the click.
      const response = p.raw(action);
      const decidedId = await decision;
      const pending = await response;
      expect(pending).toMatchObject({
        isError: true,
        structuredContent: { code: "approval_required", message: expect.stringMatching(guidance) },
      });
      const { approvalId } = rpcError.parse(pending.structuredContent);
      if (!approvalId) throw new Error("Missing approval id on action fault");
      const approval = { approvalId };
      if (immediate) expect(decidedId).toBe(approvalId);
      else {
        expect(await ok(c, "approval_request", { sessionId: p.sessionId })).toEqual(approval);
        expect((await ok(c, "approval_status", approval)).status).toBe("pending");
        await human.approval_decide({ ...approval, decision: "approve_once" });
      }
      const approved = (await call(c, "approval_status", approval)).structuredContent;
      expect(approved).toMatchObject({ result: { status: "approved" } });
      expect(approved).not.toHaveProperty("notice");
      await p.run(action);
      expect((await ok(c, "approval_status", approval)).status).toBe("consumed");
    }
    await p.run({ kind: "click", ref: ref("add-book") });
    await click("checkout", true);
    ref = await p.snapshot();
    for (const [id, value] of Object.entries({
      card: "4242424242424242",
      expiry: "12/40",
      cvv: "123",
    }))
      await p.run({ kind: "fill", ref: ref(id), value });
    await click("place-order");
    await until(async () => String(await p.run({ kind: "text" })).includes("Order confirmed"));
    expect((await ok(c, "diagnostics", { tabId: p.tabId })).network.length).toBeGreaterThan(0);
    const shot = await p.raw({ kind: "screenshot" });
    expect(shot.content[0]).toMatchObject({
      type: "image",
      mimeType: "image/jpeg",
      data: expect.stringMatching(/^\/9j\//),
    });
    expect(Buffer.byteLength(JSON.stringify(shot))).toBeLessThan(2 * 1024 * 1024);
    expect(shot.structuredContent).toMatchObject({ result: { reduced: false } });
    expect(await (await fetch(`${site.url}/shop/api/orders`)).json()).toEqual([
      { id: "order-1", items: ["book"] },
    ]);
    await p.run({ kind: "reload" });
    const stale = await p.raw({ kind: "click", ref: ref("add-book") });
    expect(stale.structuredContent).not.toMatchObject({ message: expect.stringMatching(guidance) });
    expect(stale).toMatchObject({
      isError: true,
      structuredContent: {
        code: "stale_snapshot",
        message: expect.stringContaining("take a new snapshot"),
      },
    });
  });

  test("progress token and cancellation reach a stalled navigation without closing the tab", async () => {
    const p = await page(c, "/slow");
    const abort = new AbortController();
    const progress: number[] = [];
    const request = c.callTool(
      {
        name: "action_run",
        arguments: {
          tabId: p.tabId,
          generation: p.generation,
          action: { kind: "goto", url: `${site.url}/slow/api/never` },
        },
      },
      {
        signal: abort.signal,
        onprogress: (event) => {
          progress.push(event.progress);
          abort.abort();
        },
        timeout: 5000,
      },
    );
    await expect(request).rejects.toThrow();
    expect(progress).toEqual([1]);
    expect(await ok(c, "tab_list", { sessionId: p.sessionId })).toHaveLength(1);
    await ok(c, "tab_close", { tabId: p.tabId });
    expect((await ok(c, "status")).healthy).toBe(true);
  });
});

async function coldStart(count: number) {
  const dir = mkdtempSync("/tmp/pool-cold-");
  const socketPath = `${dir}/pool.sock`;
  const clients: Promise<Client>[] = [];
  let pid: number | undefined;
  try {
    // Hold the shared read lock that another SQLite opener briefly needs during startup.
    using reader = count > 1 ? new Database(`${dir}/service.lock`) : undefined;
    reader?.run("BEGIN");
    reader?.query("SELECT * FROM sqlite_master").all();
    for (let i = 0; i < count; i++) clients.push(modern(socketPath));
    const connected = await Promise.all(clients);
    // A failed caller must not race cleanup against another caller still launching the service.
    const starts = await Promise.allSettled(connected.map((client) => call(client, "status")));
    const first = starts.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    const notices = first.filter((r) => JSON.stringify(r.structuredContent).includes("Started"));
    expect(notices).toHaveLength(1);
    const duplicate = Bun.spawn([process.execPath, "apps/service/index.ts"], {
      env: env(socketPath),
      stderr: "pipe",
      timeout: 20000,
    });
    expect(await duplicate.exited).toBe(0);
    expect(await new Response(duplicate.stderr).text()).toBe("");
    clients.push(modern(socketPath));
    for (const client of await Promise.all(clients))
      expect((await call(client, "status")).structuredContent).not.toHaveProperty("notice");
    const probe = await connect({ name: "probe", socketPath, controlToken });
    try {
      pid = (await probe.status()).pid;
      for (const result of first)
        expect(result.structuredContent).toMatchObject({ result: { healthy: true, pid } });
      await expect(probe.agents_list()).rejects.toMatchObject({ code: "unauthorized" });
    } finally {
      await probe.close();
    }
  } finally {
    try {
      if (pid === undefined && existsSync(socketPath)) {
        const probe = await connect({ name: "cleanup", socketPath });
        pid = (await probe.status().finally(() => probe.close())).pid;
      }
      if (pid !== undefined && existsSync(socketPath)) {
        process.kill(pid, "SIGTERM");
        await until(() => !existsSync(socketPath));
      }
    } finally {
      await Promise.allSettled(clients.map(async (client) => (await client).close()));
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

test(
  "cold start announces the detached service once and strips inherited credentials",
  () => coldStart(1),
  30000,
);

test(
  "four simultaneous cold starts share a single service and announcement",
  () => coldStart(4),
  30000,
);
