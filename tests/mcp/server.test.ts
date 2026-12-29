import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
    BROWZER_SOCKET: socketPath,
    BROWZER_TEST_SERVICE: "1",
    BROWZER_CONTROL_TOKEN: controlToken,
    BROWZER_RESUME_TOKEN: "never-use",
    // An accidental service launch from MCP must never find a browser.
    PLAYWRIGHT_BROWSERS_PATH: dirname(socketPath),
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
  const c = await modern(join(tmpdir(), `unused-${crypto.randomUUID()}.sock`));
  try {
    expect(c.getProtocolEra()).toBe("modern");
    const result = await call(c, "task_complete", { taskId: "t", result: "private".repeat(20) });
    expect(result.isError).toBeTrue();
    expect(result.structuredContent).toEqual({
      code: "invalid_request",
      message: "result: at most 120 characters",
    });
    expect(JSON.stringify(result)).not.toContain("private");
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name)).toEqual(expected);
    // tab_list describes the optional URL and title.
    expect(Bun.SHA256.hash(JSON.stringify(tools.map((t) => t.description)), "hex")).toBe(
      "9be2a21c035430e6ac74aebc049781e573076d40de99c52cd75c60808da90e28",
    );
    const annotations = {
      session_create: "add",
      session_status: "read",
      profile_list: "read",
      session_list: "read",
      session_pause: "destructive",
      session_resume: "add",
      session_close: "destructive",
      tab_create: "add",
      tab_list: "read",
      tab_close: "destructive",
      diagnostics: "read",
      download_export: "add",
      action_run: "web",
      approval_request: "read",
      approval_status: "read",
      handoff_request: "add",
      control_status: "read",
      task_progress: "add",
      task_complete: "destructive",
      status: "read",
    };
    expect(Object.keys(annotations).sort()).toEqual(expected);
    for (const t of tools) {
      expect(t.description).not.toBe(t.name.replaceAll("_", " "));
      expect(t.description?.split(" ").length).toBeGreaterThan(5);
      for (const key of t.inputSchema.required ?? []) {
        if (key.endsWith("Id") || key === "generation") expect(t.description).toContain(key);
      }
      const effect = annotations[t.name as keyof typeof annotations];
      expect(t.annotations).toMatchObject({
        readOnlyHint: effect === "read",
        destructiveHint: effect === "destructive" || effect === "web",
        openWorldHint: effect === "web",
      });
      expect(t.inputSchema.type).toBe("object");
      expect(t.outputSchema?.type).toBe("object");
    }
    const tool = (name: string) => tools.find((t) => t.name === name);
    expect(tool("diagnostics")?.description).toMatch(
      /name, bytes, state .*in_progress.*completed.*cancelled.*downloadId.*Trust the download state.*network.*ERR_ABORTED/,
    );
    const create = tool("session_create")?.description;
    expect(create).toMatch(/engine=headless.*status.*hostedAvailable.*engine=hosted/);
    expect(create).toContain("Browzer app");
    expect(create).toContain("asks the owner per HTTPS site");
    expect(create).toMatch(/result.id.*sessionId.*result.task.id.*taskId/);
    expect(create?.split(/\s+/).length).toBeLessThan(80);
    expect(create).toMatch(
      /headless.*dialogs=dismiss.*profile.*identity.*prompt\(\) throws.*popup tab per click.*shared saves only same-origin HTTPS or blob downloads.*iframe clicks or fills.*viewport/i,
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
    expect(action?.description).toMatch(/canvas.*offset.*CSS pixels.*top-left/i);
    expect(action?.description).toMatch(/session.*no snapshots.*approval_status/);
    expect(action?.description).toMatch(
      /other tabs.*snapshot, text, table or wait with text.*Other actions wait/,
    );
    expect(action?.description).toMatch(
      /retry the reviewed action unchanged.*before starting another consequential action/,
    );
    expect(action?.description).toMatch(/fill.*filtering.*wait.*absent: true/);
    expect(action?.description).toMatch(/disabled.*result\.text.*without replacing.*refs/);
    expect(action?.inputSchema.properties?.generation).toMatchObject({
      description: expect.stringMatching(/ownership.generation.*control_status/),
    });
    expect(action?.outputSchema?.properties).toHaveProperty("nextOffset");
    const schema = JSON.stringify(action?.inputSchema);
    expect(schema).toContain("nextOffset");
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
    dir = mkdtempSync(join(tmpdir(), "browzer-mcp-"));
    socketPath = `${dir}/browzer.sock`;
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

  async function page(client: Client, path: string, origin = site.url) {
    const { id: sessionId, task } = await ok(client, "session_create", {
      localOrigins: [origin],
    });
    const {
      id: tabId,
      ownership: { generation },
    } = await ok(client, "tab_create", { sessionId });
    const run = (action: Action) => ok(client, "action_run", { tabId, generation, action });
    const raw = (action: Action) => call(client, "action_run", { tabId, generation, action });
    await run({ kind: "goto", url: origin + path });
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

  test("tab_list identifies both loopback pages and excludes another session", async () => {
    const { sessionId, tabId, snapshot } = await page(c, "/");
    const ref = (await snapshot())("link-form");
    const second = await ok(c, "tab_create", { sessionId });
    const url = `${site.url}/drag`;
    await ok(c, "action_run", { tabId: second.id, generation: 0, action: { kind: "goto", url } });
    await page(c, "/shop");
    expect(await ok(c, "tab_list", { sessionId })).toMatchObject([
      { id: tabId, url: `${site.url}/`, title: "Browser test sites" },
      { id: second.id, url, title: "Board" },
    ]);
    // Listing must not replace the caller's snapshot refs.
    expect(await ok(c, "action_run", { tabId, generation: 0, action: { kind: "text", ref } })).toBe(
      "form",
    );
  });

  test("tab_list redacts human input from the title and URL just like a snapshot", async () => {
    const { sessionId, tabId } = await page(c, "/quiet?note=muted");
    const { generation } = await human.takeover({ tabId });
    await human.human_input({ tabId, generation, input: { kind: "text", text: "muted" } });
    const back = await human.handback({ tabId, generation });
    const view = await ok(c, "action_run", {
      tabId,
      generation: back.generation,
      action: { kind: "snapshot" },
    });
    const details = {
      url: `${site.url}/quiet?note=…`,
      title: "Check focus, dialogs and … playback.",
    };
    expect(view).toMatchObject(details);
    expect(await ok(c, "tab_list", { sessionId })).toMatchObject([details]);
  });

  test("text continues through a long page and a cut snapshot explains how to narrow it", async () => {
    const text = Array.from({ length: 5000 }, (_, i) => `row-${i}`).join(" ");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(`<main>${text}</main>`, { headers: { "Content-Type": "text/html" } }),
    });
    try {
      const p = await page(c, "/", server.url.origin);
      for (const offset of [0, 16000, 32000, text.length + 1]) {
        const response = await p.raw({ kind: "text", ...(offset && { offset }) });
        const truncated = offset + 16000 < text.length;
        expect(response.structuredContent).toEqual({
          result: text.slice(offset, offset + 16000),
          truncated,
          ...(truncated && { nextOffset: offset + 16000 }),
        });
      }
      expect((await p.raw({ kind: "snapshot" })).structuredContent).toMatchObject({
        truncated: true,
        notice: expect.stringMatching(/narrower ref/i),
      });
    } finally {
      await server.stop(true);
    }
  });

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
        result: { status: "denied", reason: mode === "expire" ? "expired" : "rejected" },
        notice: expect.stringMatching(
          mode === "expire"
            ? /owner did not answer in time.*Do not retry/
            : /Do not retry.*session_close/,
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

test("MCP waits for Browzer without starting a service and retries on the same connection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "browzer-cold-"));
  const socketPath = join(dir, "browzer.sock");
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  let client: Client | undefined;
  try {
    client = await modern(socketPath);
    const start = performance.now();
    const response = await call(client, "status");
    const elapsed = performance.now() - start;
    expect(response.isError).toBeTrue();
    expect(rpcError.parse(response.structuredContent)).toMatchObject({
      code: "engine_unavailable",
      message: expect.stringMatching(/Browzer is not open.*owner.*open the Browzer app.*retry/i),
    });
    expect(elapsed).toBeGreaterThanOrEqual(4500);
    expect(elapsed).toBeLessThan(7500);
    // Even a failed standalone launch would have created service.lock.
    expect(readdirSync(dir)).toEqual([]);

    const retry = call(client, "status");
    await Bun.sleep(200);
    service = await startService({ socketPath, controlToken });
    expect((await retry).structuredContent).toEqual({
      result: expect.objectContaining({ healthy: true, pid: process.pid }),
    });
    const owner = await connect({ name: "owner", socketPath, controlToken });
    try {
      await owner.session_create();
      expect(await ok(client, "session_list")).toEqual([]);
    } finally {
      await owner.close();
    }
  } finally {
    await client?.close();
    await service?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("a late handshake cannot extend the MCP startup deadline or leave a client open", async () => {
  const dir = mkdtempSync(join(tmpdir(), "browzer-late-"));
  const socketPath = join(dir, "browzer.sock");
  let peer: Socket | undefined;
  const server = createServer((socket) => {
    peer = socket;
    socket.resume();
  });
  let client: Client | undefined;
  try {
    client = await modern(socketPath);
    const start = performance.now();
    const response = call(client, "status");
    await Bun.sleep(2000);
    server.listen(socketPath);
    expect((await response).structuredContent).toMatchObject({ code: "engine_unavailable" });
    expect(performance.now() - start).toBeLessThan(6500);
    const result = { connectionId: crypto.randomUUID(), agentId: "agent", resumeToken: "resume" };
    peer?.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result })}\n`);
    await until(() => peer?.destroyed === true);
  } finally {
    peer?.destroy();
    server.close();
    await client?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 12000);

test("MCP uses an explicitly started standalone service", async () => {
  const dir = mkdtempSync(join(tmpdir(), "browzer-standalone-"));
  const socketPath = join(dir, "browzer.sock");
  let client: Client | undefined;
  let pid: number | undefined;
  try {
    const child = Bun.spawn([process.execPath, cli, "--json", "service", "start"], {
      env: {
        ...process.env,
        BROWZER_SOCKET: socketPath,
        BROWZER_TEST_SERVICE: "1",
        BROWZER_CONTROL_TOKEN: "",
        BROWZER_RESUME_TOKEN: "",
      },
      stdout: "pipe",
    });
    expect(await child.exited).toBe(0);
    const status = operations.status.output.parse(await new Response(child.stdout).json());
    pid = status.pid;
    expect(pid).toBeGreaterThan(1);
    const duplicate = Bun.spawn([process.execPath, "apps/service/index.ts"], {
      env: env(socketPath),
      stderr: "pipe",
      timeout: 20000,
    });
    expect(await duplicate.exited).toBe(0);
    expect(await new Response(duplicate.stderr).text()).toBe("");
    client = await modern(socketPath);
    expect(await ok(client, "status")).toMatchObject({
      pid,
      healthy: true,
      hostedAvailable: false,
    });
    const { id } = await ok(client, "session_create");
    expect(await ok(client, "session_list")).toMatchObject([{ id }]);
    await ok(client, "session_close", { sessionId: id });
  } finally {
    await client?.close();
    if (pid && pid > 1 && existsSync(socketPath)) {
      process.kill(pid, "SIGTERM");
      await until(() => !existsSync(socketPath));
    }
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("shared navigation guidance over CLI and MCP", async () => {
  const socketPath = join(tmpdir(), `rpc-${crypto.randomUUID()}`);
  const blockedOrigin = "https://example.com";
  const message = "Open Browzer to use your sign-ins, then try again.";
  const approvalId = "review";
  const request = { tabId: "t", generation: 0, action: { kind: "goto", url: blockedOrigin } };
  let reply: object = {};
  const server = createServer((socket) =>
    socket.on("data", (line) => {
      const { id, method } = JSON.parse(line.toString());
      const hello = { result: { agentId: "a", connectionId: "c", resumeToken: "r" } };
      const body = method === "hello" ? hello : reply;
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...body })}\n`);
    }),
  );
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const client = await modern(socketPath);
  const run = async (name = "action_run", args: object = request, json = false) => {
    const cmd = [process.execPath, cli, "call", name, JSON.stringify(args)];
    if (json) cmd.push("--json");
    const child = Bun.spawn(cmd, { env: env(socketPath), stdout: "pipe", stderr: "pipe" });
    return new Response((await child.exited) ? child.stderr : child.stdout).text();
  };
  try {
    for (const data of [
      { code: "mode_unavailable" },
      { code: "mode_unavailable", message },
      { code: "invalid_request" },
      { code: "invalid_request", message: "Choose one login mode." },
      { code: "outcome_unknown", blockedOrigin },
      { code: "approval_required", approvalId },
      { code: "approval_required", approvalId, blockedOrigin },
    ]) {
      reply = { error: { data } };
      const output = JSON.parse(await run("action_run", request, true));
      if (data.code === "approval_required")
        expect(output.hint).toMatch(
          /has not run.*repeat.*earlier approval.*expired.*reviewed tab.*new tabs.*other tabs.*browzer call approval_status.*review.*30000/i,
        );
      else expect(output).not.toHaveProperty("hint");
      expect(output.error).toEqual(data);
    }
    for (const [data, expected] of [
      [{ code: "approval_required", approvalId }, /approval_status.*review.*unchanged/],
      [{ code: "permission_denied" }, /Do not retry/],
      [{ code: "outcome_unknown", blockedOrigin }, /goto on that site/],
      [{ code: "mode_unavailable", message }, /Open Browzer to use your sign-ins/],
    ] as const) {
      reply = { error: { data } };
      expect(await run()).toMatch(expected);
      const result = await call(client, "action_run", request);
      expect(result.structuredContent).toMatchObject(data);
      expect(rpcError.parse(result.structuredContent).message).toMatch(expected);
    }
    const refused = { code: "permission_denied", message: "This file type cannot be exported." };
    reply = { error: { data: refused } };
    const file = { tabId: "t", generation: 0, downloadId: crypto.randomUUID() };
    expect(await run("download_export", file)).toContain(refused.message);
    expect(JSON.parse(await run("download_export", file, true)).error).toEqual(refused);
    expect((await call(client, "download_export", file)).structuredContent).toEqual(refused);
    const plain = await run();
    expect(plain).toBe("browzer: permission_denied. Do not retry.\n"); // no session, so the mode is unknown
    expect(plain).not.toContain(refused.message);
    expect(JSON.parse(await run("action_run", request, true)).error).toEqual({
      code: refused.code,
    });
    reply = { error: { data: { code: "action_failed", message: "Private detail" } } };
    expect(await run("download_export", file)).not.toContain("Private detail");
    const hints = { pending: "again", approved: "unchanged", denied: "Do not", consumed: "Verify" };
    for (const [status, advice] of Object.entries(hints)) {
      reply = { result: { status, id: approvalId, expiresAt: Date.now() + 15000 } };
      expect(await run("approval_status", { approvalId })).toContain(advice);
      const result = JSON.parse(await run("approval_status", { approvalId }, true));
      if (status === "pending")
        expect(result.next).toMatch(/1[0-5] seconds.*again.*approval_status/);
      else if (status === "approved")
        expect(result.next).toMatch(/unchanged.*1[0-5] seconds remaining/);
      else expect(result.next ?? "").not.toContain("seconds");
      const mcp = (await call(client, "approval_status", { approvalId })).structuredContent;
      if (status === "denied")
        expect(mcp).toMatchObject({ notice: expect.stringMatching(/Do not retry.*guess/) });
      else expect(mcp).not.toHaveProperty("notice");
    }
    for (const [reason, words] of Object.entries({
      rejected: /owner refused.*Do not retry/i,
      expired: /owner did not answer in time.*not performed.*Do not retry/i,
      cancelled: /withdrawn/,
    })) {
      reply = { result: { status: "denied", reason, id: approvalId, expiresAt: Date.now() } };
      expect(await run("approval_status", { approvalId })).toMatch(words);
      expect(JSON.parse(await run("approval_status", { approvalId }, true)).next).toMatch(words);
      const mcp = (await call(client, "approval_status", { approvalId })).structuredContent;
      expect(mcp).toMatchObject({
        notice: expect.stringMatching(
          reason === "expired" ? words : /Do not retry.*session_close.*guess/,
        ),
      });
    }
    const snapshot = { id: "s", url: "", title: "", text: "Book", truncated: true, elements: [] };
    for (const result of [
      snapshot,
      { actionResult: null, observation: snapshot },
      { actionResult: snapshot, blockedOrigin },
      { ...snapshot, truncated: false },
    ]) {
      reply = { result };
      const parsed = JSON.parse(await run("action_run", request, true));
      if ("actionResult" in result || result.truncated) expect(parsed.next).toMatch(/text.*ref/);
      else expect(parsed).toEqual(result);
    }
    const task = { id: "t", agent: { id: "a" }, state: "running" };
    reply = { result: { id: "t", task, mode: "private", identityId: null } };
    const live = await run("session_status", { sessionId: "t" }, true);
    expect(JSON.parse(live)).not.toHaveProperty("next");
    reply = { result: { blockedOrigin, actionResult: null } };
    const data = (await call(client, "action_run", request)).structuredContent;
    expect(data).toEqual({ result: null, blockedOrigin, notice: expect.stringContaining("goto") });
  } finally {
    await client.close();
    server.close();
  }
}, 20000);
