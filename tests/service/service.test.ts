import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { startService } from "../../apps/service";
import {
  type Action,
  type ErrorCode,
  maxRequestBytes,
  type Observation,
} from "../../packages/protocol";
import { type Client, connect } from "../../packages/sdk";
import { openStore } from "../../packages/storage";
import { until } from "../client";
import { startFixtureServer } from "../fixtures/server";

describe("service", () => {
  let dir: string;
  let socketPath: string;
  const controlToken = crypto.randomUUID();
  const options = { name: "same" };
  const clients: Client[] = [];
  let service: Awaited<ReturnType<typeof startService>>;
  let site: Awaited<ReturnType<typeof startFixtureServer>>;
  let human: Client;
  async function agent(extra: Partial<Parameters<typeof connect>[0]> = {}) {
    const client = await connect({ ...options, socketPath, ...extra });
    clients.push(client);
    return client;
  }
  async function refused(p: Promise<unknown>, code: ErrorCode) {
    expect(
      await p.then(
        () => null,
        (error) => error,
      ),
    ).toMatchObject({ code });
  }
  async function page(client: Client, path = "/form") {
    const session = await client.session_create();
    const sessionId = session.id;
    const { id: tabId } = await client.tab_create({ sessionId });
    const run = (action: Action, generation = 0, signal?: AbortSignal) =>
      client.action_run({ tabId, generation, action }, signal);
    await run({ kind: "goto", url: site.url + path });
    async function observe(generation = 0) {
      const result = (await run({ kind: "snapshot" }, generation)) as Observation;
      return (testId: string) => {
        const el = result.elements.find((e) => e.testId === testId);
        if (!el) throw new Error(`Missing fixture element ${testId}`);
        return el.ref;
      };
    }
    async function pending(ref: string, generation = 0) {
      await refused(run({ kind: "click", ref }, generation), "approval_required");
      return client.approval_request({ sessionId });
    }
    async function approve(ref: string, generation = 0) {
      const a = await pending(ref, generation);
      await human.approval_decide({ ...a, decision: "approve_once" });
      return a;
    }
    return { sessionId, tabId, run, observe, pending, approve };
  }

  beforeAll(async () => {
    dir = mkdtempSync("/tmp/pool-service-");
    socketPath = `${dir}/pool.sock`;
    site = await startFixtureServer();
    service = await startService({ socketPath, controlToken, graceMs: 700, approvalMs: 700 });
    human = await connect({ ...options, socketPath, controlToken });
  });
  afterEach(async () => {
    await human.stop_all();
    await Promise.all(clients.splice(0).map((c) => c.close()));
  });
  afterAll(async () => {
    try {
      await human?.close();
      await service?.close();
    } finally {
      await site?.close();
      if (dir) rmSync(dir, { force: true, recursive: true });
    }
  });

  test("same label, separate principals on every session, tab and task operation", async () => {
    const a = await agent(),
      b = await agent();
    const x = await page(a),
      y = await page(b, "/shop");
    expect(a.agentId).not.toBe(b.agentId);
    expect((await a.session_list()).map((s) => s.id)).toEqual([x.sessionId]);
    expect((await b.session_list()).map((s) => s.id)).toEqual([y.sessionId]);
    expect(await x.run({ kind: "text" })).toContain("Contact details");
    expect(await y.run({ kind: "text" })).toContain("Field supplies");
    const by = { sessionId: x.sessionId };
    for (const method of [
      "session_status",
      "session_pause",
      "session_resume",
      "session_close",
      "tab_create",
      "tab_list",
    ] as const)
      await refused(b[method](by), "session_not_found");
    const tab = { tabId: x.tabId };
    await refused(b.tab_close(tab), "tab_not_found");
    await refused(b.control_status(tab), "tab_not_found");
    await refused(
      b.action_run({ ...tab, generation: 0, action: { kind: "text" } }),
      "tab_not_found",
    );
    await refused(b.task_complete({ taskId: x.sessionId }), "session_not_found");
    await a.session_pause(by);
    await refused(x.run({ kind: "text" }), "session_paused");
    await a.session_resume(by);
    expect((await a.tab_list(by))[0]?.id).toBe(x.tabId);
    await a.tab_close(tab);
    expect(await a.tab_list(by)).toEqual([]);
    await a.task_complete({ taskId: x.sessionId });
    expect((await human.tasks_list()).find((t) => t.id === x.sessionId)?.state).toBe("completed");
  });

  test("closing tabs and sessions removes only their persisted tabs", async () => {
    const a = await agent();
    const { id: sessionId } = await a.session_create();
    const one = await a.tab_create({ sessionId });
    const two = await a.tab_create({ sessionId });
    const db = openStore(`${dir}/pool.sqlite`);
    try {
      expect(db.tabs.get(one.id)).toEqual(one);
      await a.tab_close({ tabId: one.id });
      expect(db.tabs.get(one.id)).toBeNull();
      expect(db.tabs.get(two.id)).toEqual(two);
      await a.session_close({ sessionId });
      expect(db.tabs.get(two.id)).toBeNull();
    } finally {
      db.close();
    }
  });

  test("token gates human reads, identity and grant management and subscriptions", async () => {
    const a = await agent(),
      other = await agent({ controlToken: "wrong" });
    await refused(a.tasks_list(), "unauthorized");
    await refused(other.approvals_list(), "unauthorized");
    await refused(a.events_subscribe().next(), "unauthorized");
    expect((await human.agents_list()).some((t) => t.id === a.agentId)).toBe(true);
    const input = {
      name: "Work",
      colour: "blue",
      allowedSites: [site.url],
      allowedAgents: [a.agentId],
    };
    await refused(a.identity_create(input), "unauthorized");
    await refused(
      human.identity_create({ ...input, allowedSites: ["file:///tmp"] }),
      "invalid_request",
    );
    const identity = await human.identity_create(input);
    expect(await human.identity_list()).toEqual([identity]);
    const grant = {
      agentId: a.agentId,
      operation: "identity" as const,
      resources: [identity.id],
      expiresAt: Date.now() + 10000,
      reusable: false,
    };
    await refused(a.grant_create(grant), "unauthorized");
    await refused(human.grant_create({ ...grant, expiresAt: Date.now() - 1 }), "invalid_request");
    const g = await human.grant_create(grant);
    expect(await human.grants_list()).toEqual([g]);
    await human.grant_revoke({ grantId: g.id });
    expect(await human.grants_list()).toEqual([]);
    await refused(a.session_create({ identityId: identity.id }), "permission_denied");
    await human.identity_delete({ identityId: identity.id });
    expect(await human.identity_list()).toEqual([]);
    const { id: taskId } = await a.session_create({ dialogs: "dismiss" });
    const stream = human.events_subscribe({ taskId });
    const next = stream.next();
    await human.status();
    await a.task_progress({ taskId, message: "Reading schedule" });
    expect((await next).value).toMatchObject({ taskId, message: "Reading schedule" });
    await stream.return?.();
    expect((await human.events_list({ taskId })).at(-1)?.message).toBe("Reading schedule");
  });

  test("review binds the exact purchase once and waiting never blocks another task", async () => {
    const a = await agent(),
      b = await agent();
    const shop = await page(a, "/shop"),
      other = await page(b);
    let ref = await shop.observe();
    for (const name of ["add-book", "checkout"]) {
      await shop.approve(ref(name));
      await shop.run({ kind: "click", ref: ref(name) });
    }
    ref = await shop.observe();
    for (const [name, value] of Object.entries({
      card: "4242424242424242",
      expiry: "12/40",
      cvv: "123",
    }))
      await shop.run({ kind: "fill", ref: ref(name), value });
    const order = ref("place-order");
    const first = await shop.pending(order);
    expect((await human.approvals_list())[0]?.id).toBe(first.approvalId);
    await refused(b.approval_status(first), "permission_denied");
    await refused(a.approval_decide({ ...first, decision: "approve_once" }), "unauthorized");
    expect((await a.approval_status(first)).status).toBe("pending");
    await refused(shop.run({ kind: "text" }), "approval_required");
    expect(await other.run({ kind: "text" })).toContain("Contact details");
    await human.approval_decide({ ...first, decision: "approve_once" });
    const changed = await shop.pending(ref("clear"));
    await human.approval_decide({ ...changed, decision: "reject" });
    const generation = (await a.control_status({ tabId: shop.tabId })).generation;
    ref = await shop.observe(generation);
    const confirmed = await shop.approve(ref("place-order"), generation);
    await shop.run({ kind: "click", ref: ref("place-order") }, generation);
    expect((await a.approval_status(confirmed)).status).toBe("consumed");
    await refused(
      human.approval_decide({ ...confirmed, decision: "approve_once" }),
      "permission_denied",
    );
    await refused(
      shop.run({ kind: "click", ref: ref("place-order") }, generation),
      "approval_required",
    );
    const orders = async () => await (await fetch(`${site.url}/shop/api/orders`)).json();
    await until(async () => ((await orders()) as unknown[]).length === 1);
    expect(await orders()).toEqual([{ id: "order-1", items: ["book"] }]);
    expect(JSON.stringify(await human.events_list({ taskId: shop.sessionId }))).not.toContain(
      "4242424242424242",
    );
  });

  test("approved clicks expire, expired decisions cannot authorize an action", async () => {
    const a = await agent();
    const shop = await page(a, "/shop");
    const ref = (await shop.observe())("add-pen");
    const approval = await shop.approve(ref);
    await Bun.sleep(750);
    expect((await a.approval_status(approval)).status).toBe("denied");
    const pending = await shop.pending(ref);
    await Bun.sleep(750);
    await refused(
      human.approval_decide({ ...pending, decision: "approve_once" }),
      "permission_denied",
    );
    expect(
      await shop.run({ kind: "text" }, (await a.control_status({ tabId: shop.tabId })).generation),
    ).toContain("Items 0");
  });

  test("takeover cancels the queue and handback requires a fresh observation", async () => {
    const a = await agent();
    const p = await page(a);
    const tab = { tabId: p.tabId };
    await a.handoff_request({ ...tab, reason: "Review the workshop" });
    await refused(a.takeover(tab), "unauthorized");
    const first = refused(p.run({ kind: "wait", ms: 400 }), "cancelled");
    const queued = refused(p.run({ kind: "text" }), "cancelled");
    await a.status();
    await human.takeover(tab);
    await queued;
    await refused(p.run({ kind: "snapshot" }, 1), "not_owner");
    await refused(a.tab_close(tab), "not_owner");
    const { generation } = await human.handback(tab);
    await first;
    await refused(p.run({ kind: "snapshot" }), "stale_snapshot");
    const scroll = { kind: "scroll" as const, x: 0, y: 10 };
    await refused(p.run(scroll, generation), "stale_snapshot");
    await p.observe(generation);
    await p.run(scroll, generation);
    const screenshot = await p.run({ kind: "screenshot", width: 100 }, generation);
    expect(screenshot).toMatchObject({ base64: expect.stringMatching(/^iVBOR/) });
    await a.session_close({ sessionId: p.sessionId });
  });

  test("only the human can release a human pause, including after another pause or reconnect", async () => {
    const a = await agent();
    const p = await page(a);
    const by = { sessionId: p.sessionId };
    await a.session_pause(by);
    await human.session_pause(by);
    await refused(a.session_resume(by), "permission_denied");
    await a.session_pause(by);
    await refused(a.session_resume(by), "permission_denied");
    await refused(p.run({ kind: "text" }), "session_paused");
    const resumed = await a.reconnect();
    clients.push(resumed);
    await refused(resumed.session_resume(by), "permission_denied");
    expect((await human.session_resume(by)).task.state).toBe("running");
    await resumed.session_pause(by);
    await resumed.session_resume(by);
    expect(
      await resumed.action_run({ tabId: p.tabId, generation: 0, action: { kind: "text" } }),
    ).toContain("Contact details");
  });

  test("takeover prevents the agent from closing the session until handback", async () => {
    const a = await agent();
    const p = await page(a);
    const by = { sessionId: p.sessionId };
    const tab = { tabId: p.tabId };
    await human.takeover(tab);
    await refused(a.session_close(by), "not_owner");
    expect((await a.control_status(tab)).controller).toBe("human");
    await human.handback(tab);
    await a.session_close(by);
    await refused(a.session_status(by), "session_not_found");
  });

  test("takeover protects sibling tabs and task completion, including during a pause", async () => {
    const a = await agent();
    const by = { sessionId: (await a.session_create()).id };
    const tab = { tabId: (await a.tab_create(by)).id };
    const sibling = { tabId: (await a.tab_create(by)).id };
    const task = { taskId: by.sessionId };
    await human.takeover(tab);
    await refused(a.tab_close(sibling), "not_owner");
    await refused(a.task_complete(task), "not_owner");
    await a.session_pause(by);
    await refused(a.session_close(by), "not_owner");
    await a.session_resume(by);
    await human.handback(tab);
    await a.tab_close(sibling);
    await a.task_complete(task);
    expect((await human.tasks_list()).find((t) => t.id === task.taskId)?.state).toBe("completed");
  });

  test("the human can close a taken-over tab or the whole session", async () => {
    const a = await agent();
    const by = { sessionId: (await a.session_create()).id };
    const tab = { tabId: (await a.tab_create(by)).id };
    const sibling = { tabId: (await a.tab_create(by)).id };
    await human.takeover(tab);
    await human.tab_close(tab);
    expect((await a.session_status(by)).task.state).toBe("running");
    await human.takeover(sibling);
    await human.session_close(by);
    await refused(a.session_status(by), "session_not_found");
  });

  test("cancelling a queued action during takeover keeps the sibling page open", async () => {
    const a = await agent();
    const p = await page(a);
    const sibling = await a.tab_create({ sessionId: p.sessionId });
    const controller = new AbortController();
    const waiting = refused(p.run({ kind: "wait", ms: 400 }), "cancelled");
    const queued = refused(p.run({ kind: "text" }, 0, controller.signal), "cancelled");
    await a.status();
    await human.takeover({ tabId: sibling.id });
    controller.abort();
    await Promise.all([waiting, queued]);
    await human.handback({ tabId: sibling.id });
    const { generation } = await a.control_status({ tabId: p.tabId });
    expect(await p.run({ kind: "text" }, generation)).toContain("Contact details");
  });

  test("takeover survives expiry of a disconnected agent until the last handback", async () => {
    const a = await agent();
    const by = { sessionId: (await a.session_create()).id };
    const tab = { tabId: (await a.tab_create(by)).id };
    const sibling = { tabId: (await a.tab_create(by)).id };
    await human.takeover(tab);
    await human.takeover(sibling);
    await a.close();
    await Bun.sleep(800);
    await refused(agent({ resumeToken: a.resumeToken }), "unauthorized");
    await human.tab_close(tab);
    expect((await human.status()).counts.tabs).toBe(1);
    await human.handback(sibling);
    expect((await human.status()).counts.sessions).toBe(0);
  });

  test("emergency stops end human-controlled sessions and leave nothing to resume", async () => {
    const a = await agent();
    for (const all of [false, true]) {
      const by = { sessionId: (await a.session_create()).id };
      await human.takeover({ tabId: (await a.tab_create(by)).id });
      await human.session_pause(by);
      if (all) await a.stop_all();
      else await a.stop_task({ taskId: by.sessionId });
      await refused(a.session_resume(by), "session_not_found");
      await refused(human.session_resume(by), "session_not_found");
    }
  });

  test("disconnect pauses, tokens rotate, and expired sessions close", async () => {
    const a = await agent();
    const p = await page(a);
    const by = { sessionId: p.sessionId };
    const fresh = await agent();
    await a.close();
    await refused(fresh.session_resume(by), "session_not_found");
    const resumed = await a.reconnect();
    clients.push(resumed);
    expect(resumed.agentId).toBe(a.agentId);
    expect(resumed.connectionId).not.toBe(a.connectionId);
    await refused(agent({ resumeToken: a.resumeToken }), "unauthorized");
    expect((await resumed.session_status(by)).task.state).toBe("paused");
    await resumed.session_resume(by);
    expect(
      await resumed.action_run({ tabId: p.tabId, generation: 0, action: { kind: "text" } }),
    ).toContain("Contact details");
    await resumed.close();
    await until(async () => (await human.status()).counts.sessions === 0);
    await refused(agent({ resumeToken: resumed.resumeToken }), "unauthorized");
  });

  test("cancel one request, enforce capacity, then emergency stop from another connection", async () => {
    const a = await agent(),
      b = await agent();
    const p = await page(a);
    const controller = new AbortController();
    const waiting = refused(p.run({ kind: "wait", ms: 300 }, 0, controller.signal), "cancelled");
    await a.status();
    controller.abort();
    await waiting;
    const { limits } = await b.status();
    for (let i = 1; i < limits.tasks; i++) await b.session_create();
    await refused(a.session_create(), "busy");
    await a.stop_task({ taskId: p.sessionId });
    await b.session_create();
    expect((await b.status()).counts.sessions).toBe(limits.tasks);
    await a.stop_all();
    expect((await b.status()).counts.sessions).toBe(0);
    expect((await human.tasks_list()).filter((t) => t.state === "running")).toEqual([]);
  });

  test("private socket, exclusive startup and bounded JSON-RPC", async () => {
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);
    await expect(startService({ socketPath })).rejects.toThrow();
    function raw(line: string) {
      return new Promise<string>((resolve, reject) => {
        const s = createConnection(socketPath, () => s.write(line));
        s.on("error", reject);
        s.once("data", (buf) => {
          resolve(JSON.parse(buf.toString()).error.data.code);
          s.destroy();
        });
      });
    }
    expect(await raw("malformed\n")).toBe("invalid_request");
    expect(await raw('{"jsonrpc":"2.0","method":"__proto__","id":1}\n')).toBe("invalid_request");
    expect(await raw("x".repeat(maxRequestBytes + 1))).toBe("invalid_request");
    expect(
      await raw(
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session_create", params: { agentId: "custom" } })}\n`,
      ),
    ).toBe("invalid_request");
    expect((await human.status()).healthy).toBe(true);
  });

  test("CLI and Node use the same socket and return machine-readable results", async () => {
    const a = await agent();
    const s = await a.session_create();
    async function cli(args: string[], code = 0) {
      const proc = Bun.spawn(args, {
        env: { ...process.env, POOL_SOCKET: socketPath, POOL_CONTROL_TOKEN: controlToken },
        stdout: "pipe",
        stderr: "pipe",
      });
      const out = await new Response(code ? proc.stderr : proc.stdout).json();
      expect(await proc.exited).toBe(code);
      return out;
    }
    const pool = [process.execPath, "apps/cli/index.ts", "--json"];
    expect(await cli([...pool, "service", "status"])).toMatchObject({ healthy: true });
    expect(await cli([...pool, "tasks", "list"])).toContainEqual(s.task);
    expect(await cli([...pool, "call", "approval_decide", "{}"], 1)).toEqual({
      error: { code: "invalid_request" },
    });
    if (Bun.which("node")) {
      expect(
        await cli([
          "node",
          "--input-type=module",
          "-e",
          `
      import {connect} from "./packages/sdk/index.ts";
      const c=await connect({name:"node"}); console.log(JSON.stringify(await c.status())); await c.close();
    `,
        ]),
      ).toMatchObject({ healthy: true });
    }
  });
});

test("SIGKILL after dispatch leaves one booking and an unknown outcome on restart", async () => {
  const dir = mkdtempSync("/tmp/pool-restart-");
  const socketPath = `${dir}/pool.sock`;
  const controlToken = crypto.randomUUID();
  const site = await startFixtureServer();
  const env = {
    ...process.env,
    TMPDIR: dir,
    POOL_SOCKET: socketPath,
    POOL_CONTROL_TOKEN: controlToken,
  };
  const start = () =>
    Bun.spawn([process.execPath, "apps/service/index.ts"], {
      env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
  // A navigation holds the Playwright click open while the fixture commits and drops its response.
  // The normal /booking button uses async fetch, so its click can finish before the POST arrives.
  const bookUrl = `${site.url}/booking/api/bookings`;
  const slot = "09:00";
  const hold = (await (
    await fetch(`${site.url}/booking/api/hold?drop=1`, {
      method: "POST",
      body: JSON.stringify({ slot }),
    })
  ).json()) as { id: string };
  let submits = 0;
  const release = Promise.withResolvers<void>();
  const form = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.method === "GET")
        return new Response('<form method="post"><button data-testid="book">Book</button></form>', {
          headers: { "Content-Type": "text/html" },
        });
      submits++;
      const submission = await fetch(`${bookUrl}?drop=1`, {
        method: "POST",
        body: JSON.stringify({ slot, holdId: hold.id }),
      });
      // fetch resolves on headers. Keep the browser navigation pending through SIGKILL,
      // even if the fixture has already dropped the response body.
      await submission.body?.cancel();
      await release.promise;
      return new Response("Done");
    },
  });
  const bookings = async () => (await (await fetch(bookUrl)).json()) as unknown[];
  let child = start();
  const clients: Client[] = [];
  async function ready() {
    for (let i = 0; i < 150 && child.exitCode === null; i++) {
      if (existsSync(socketPath)) {
        try {
          const c = await connect({ name: "crash", socketPath, controlToken });
          clients.push(c);
          return c;
        } catch {
          /* stale socket until restart */
        }
      }
      await Bun.sleep(50);
    }
    throw new Error("Service did not start");
  }
  const gone = () =>
    !Bun.spawnSync(["ps", "-axo", "command="])
      .stdout.toString()
      .split("\n")
      .some((line) => line.includes("--user-data-dir=") && line.includes(dir));
  try {
    const c = await ready();
    const { id: sessionId } = await c.session_create();
    const { id: other } = await c.session_create();
    const { id: paused } = await c.session_create();
    await c.session_pause({ sessionId: paused });
    const { id: tabId } = await c.tab_create({ sessionId });
    const run = (action: Action) => c.action_run({ tabId, generation: 0, action });
    await run({ kind: "goto", url: `http://127.0.0.1:${form.port}` });
    const snap = (await run({ kind: "snapshot" })) as Observation;
    const ref = snap.elements.find((e) => e.testId === "book")?.ref;
    if (!ref) throw new Error("Missing booking control");
    const click = () => run({ kind: "click", ref });
    await expect(click()).rejects.toMatchObject({ code: "approval_required" });
    const a = await c.approval_request({ sessionId });
    await c.approval_decide({ ...a, decision: "approve_once" });
    const result = click().catch((error) => error);
    await until(async () => (await bookings()).length === 1);
    expect(gone()).toBe(false);
    child.kill("SIGKILL");
    await child.exited;
    release.resolve();
    expect(await result).toMatchObject({ code: "cancelled" });
    await until(gone);
    child = start();
    const recovered = await ready();
    const tasks = await recovered.tasks_list();
    expect(tasks.find((t) => t.id === sessionId)?.state).toBe("outcome_unknown");
    expect(tasks.find((t) => t.id === other)?.state).toBe("recovering");
    expect(tasks.find((t) => t.id === paused)?.state).toBe("paused");
    expect((await recovered.events_list({ taskId: paused })).at(-1)?.state).toBe("paused");
    expect(await recovered.session_list()).toEqual([]);
    expect(submits).toBe(1);
    expect(site.bookingAttempts).toBe(1);
    expect((await bookings()).length).toBe(1);
    await recovered.stop_all();
    expect((await recovered.tasks_list()).find((t) => t.id === paused)?.state).toBe("cancelled");
    expect((await recovered.tasks_list()).find((t) => t.id === sessionId)?.state).toBe(
      "outcome_unknown",
    );
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    expect(existsSync(socketPath)).toBe(false);
  } finally {
    release.resolve();
    if (child.exitCode === null) child.kill("SIGTERM");
    await child.exited;
    await Promise.all(clients.map((c) => c.close()));
    await form.stop(true);
    await site.close();
    await until(gone);
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("without a configured control token, public status works and human access stays disabled", async () => {
  const dir = mkdtempSync("/tmp/pool-token-");
  const socketPath = `${dir}/pool.sock`;
  const service = await startService({ socketPath });
  try {
    const c = await connect({ socketPath, name: "desktop", controlToken: crypto.randomUUID() });
    try {
      expect((await c.status()).healthy).toBe(true);
      await expect(c.tasks_list()).rejects.toMatchObject({ code: "unauthorized" });
      await c.stop_all();
    } finally {
      await c.close();
    }
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
