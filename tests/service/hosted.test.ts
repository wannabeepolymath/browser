import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli } from "../../apps/cli/setup";
import { Client as Mcp, StdioClientTransport } from "../../apps/mcp/test-client";
import { startService } from "../../apps/service";
import { Runtime } from "../../packages/browser-runtime";
import type { PageEvent, SessionDriver } from "../../packages/browser-runtime/driver";
import { type Client, connect } from "../../packages/sdk";
import { openStore } from "../../packages/storage";
import { until } from "../client";

const url = "http://127.0.0.1:9000";
const log = (engine: string) => ({
  console: [{ type: "log", text: `${engine} ready` }],
  errors: [],
  network: [{ url: `${url}/${engine}`, method: "GET", status: 200, durationMs: 25, failure: null }],
});
const hosted = { engine: "hosted" } as const;
function fake(engine: "hosted" | "headless") {
  const sessions = new Set<() => void>();
  return {
    available: true,
    origins: [] as readonly string[],
    clicks: 0,
    read: async () => "Visit",
    loseOnClick: false,
    disconnect() {
      this.available = false;
      for (const lose of sessions) lose();
    },
    async session(origins: readonly string[], lost: () => void): Promise<SessionDriver> {
      this.origins = origins;
      const pages = new Set<(e: PageEvent) => void>();
      const close = async () => {
        sessions.delete(lose);
        for (const receive of pages) receive({ type: "closed" });
        pages.clear();
      };
      const lose = () => {
        void close();
        lost();
      };
      sessions.add(lose);
      return {
        close,
        stopDiagnostics: async () => {},
        openPage: async (receive) => {
          pages.add(receive);
          return {
            async close() {
              if (pages.delete(receive)) receive({ type: "closed" });
            },
            execute: async (_, action) =>
              action.kind === "snapshot"
                ? { url, title: "Visit", text: "Book", truncated: false, elements: [] }
                : action.kind === "text"
                  ? this.read()
                  : "Visit",
            inspectClick: async () => ({
              url,
              site: url,
              name: "Book visit",
              destination: url,
              testId: null,
              details: "09:00",
              submits: true,
              ambiguous: false,
              link: false,
              method: "post",
              implicitWrite: false,
              nameConsequence: "purchase",
              payment: false,
              password: false,
            }),
            activate: async (_, _ref, _expected, before) => {
              before?.();
              this.clicks++;
              if (this.loseOnClick) this.disconnect();
              return null;
            },
            setControl: async () => {},
            humanInput: async () => undefined,
            answerFiles: async () => {},
            preview: async () => async () => {},
            diagnostics: async () => log(engine),
          };
        },
      };
    },
  };
}

let desktop: ReturnType<typeof fake>, headless: ReturnType<typeof fake>;
let c: Client, human: Client, service: Awaited<ReturnType<typeof startService>>, dir: string;
let stopHeadless: () => void, restore: () => void;
async function start(withDesktop = true) {
  desktop = fake("hosted");
  headless = fake("headless");
  dir = mkdtempSync(join(tmpdir(), "pool-hosted-"));
  const options = { socketPath: `${dir}/pool.sock`, controlToken: crypto.randomUUID() };
  const launch = spyOn(Runtime, "start").mockImplementation(
    async (scheduler) =>
      ({
        onDisconnect(fn: () => void) {
          stopHeadless = fn;
        },
        retire: async () => {},
        close: async () => {},
        session: (...args: Parameters<Runtime["session"]>) =>
          Runtime.createSession(scheduler, headless, ...args),
      }) as unknown as Runtime,
  );
  restore = () => launch.mockRestore();
  service = await startService({ ...options, ...(withDesktop && { hosted: desktop }) });
  human = await connect({ ...options, name: "human" });
  c = await connect({ socketPath: options.socketPath, name: "agent" });
}
afterEach(async () => {
  restore();
  await c?.close();
  await human?.close();
  await service?.close();
  rmSync(dir, { recursive: true, force: true });
});

test.each(["headless", "hosted"] as const)(
  "text waits use visible reads in order on %s",
  async (engine) => {
    await start();
    const { id: sessionId } = await c.session_create({ engine });
    const { id: tabId } = await c.tab_create({ sessionId });
    const driver = engine === "hosted" ? desktop : headless;
    const read = spyOn(driver, "read");
    const request = { tabId, generation: 0 };
    const wait = (text: string, timeoutMs?: number) =>
      c.action_run({ ...request, action: { kind: "wait", text, timeoutMs } });
    expect(await c.action_run({ ...request, action: { kind: "wait", ms: 0 } })).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(await wait("isi", 1000)).toEqual({ met: true });
    expect(read).toHaveBeenCalledTimes(1);
    const secret = "Order U2459";
    read.mockResolvedValueOnce("Loading").mockResolvedValueOnce(secret);
    const changed = wait(secret);
    const queued = c.action_run({ ...request, action: { kind: "text" } });
    expect(await changed).toEqual({ met: true });
    expect(await queued).toBe("Visit");
    expect(read).toHaveBeenCalledTimes(4);
    expect(await wait("visit", 40)).toEqual({ met: false });
    await Bun.sleep(300);
    expect(read).toHaveBeenCalledTimes(5);
    const history = await human.events_list({ taskId: sessionId });
    expect(history.filter((e) => e.kind === "wait")).toHaveLength(8);
    expect(JSON.stringify(history)).not.toContain(secret);
    using db = new Database(join(dir, "pool.sqlite"));
    expect(JSON.stringify(db.query("SELECT * FROM actions").all())).not.toContain(secret);
  },
);

test("text wait validates mutually exclusive inputs and bounds", async () => {
  await start();
  const { id: sessionId } = await c.session_create();
  const { id: tabId } = await c.tab_create({ sessionId });
  const wait = (args: object) =>
    c.action_run({ tabId, generation: 0, action: { kind: "wait", ...args } as never });
  const text = "x".repeat(1024);
  headless.read = async () => text;
  for (const args of [
    {},
    { text: "" },
    { text: `${text}x` },
    { text, ms: 0 },
    { text, ms: -1 },
    { ms: 0, timeoutMs: 1 },
    { text, timeoutMs: 0 },
    { text, timeoutMs: 1.5 },
    { text, timeoutMs: 30001 },
    { text, url },
  ])
    await expect(wait(args)).rejects.toMatchObject({ code: "invalid_request" });
  expect(await wait({ text, timeoutMs: 30000 })).toEqual({ met: true });
});

test.each(["takeover", "stop", "pause", "close", "abort", "timeout"])(
  "text wait releases a stalled read on %s",
  async (reason) => {
    await start();
    const { id: sessionId } = await c.session_create(hosted);
    const { id: tabId } = await c.tab_create({ sessionId });
    const stalled = Promise.withResolvers<string>();
    const read = spyOn(desktop, "read").mockReturnValueOnce(stalled.promise);
    const controller = new AbortController();
    const action = {
      kind: "wait",
      text: "Visit",
      timeoutMs: reason === "timeout" ? 100 : 30000,
    } as const;
    const waiting = c
      .action_run({ tabId, generation: 0, action }, controller.signal)
      .catch((e) => e.code);
    await until(() => read.mock.calls.length > 0);
    const startTime = performance.now();
    try {
      if (reason === "takeover") {
        const { settled, generation } = await human.takeover({ tabId });
        expect(settled).toBeTrue();
        await expect(c.action_run({ tabId, generation, action })).rejects.toMatchObject({
          code: "not_owner",
        });
        const back = await human.handback({ tabId, generation });
        await expect(
          c.action_run({ tabId, generation: back.generation, action }),
        ).rejects.toMatchObject({ code: "stale_snapshot" });
        await c.action_run({ tabId, generation: back.generation, action: { kind: "snapshot" } });
        expect(await c.action_run({ tabId, generation: back.generation, action })).toEqual({
          met: true,
        });
      } else if (reason === "stop") await c.stop_task({ taskId: sessionId });
      else if (reason === "pause") await c.session_pause({ sessionId });
      else if (reason === "close") await c.tab_close({ tabId });
      else if (reason === "abort") controller.abort();
      expect(await waiting).toEqual(reason === "timeout" ? { met: false } : "cancelled");
      expect(performance.now() - startTime).toBeLessThan(2000);
      if (reason === "pause") {
        await c.session_resume({ sessionId });
        const { generation } = await c.control_status({ tabId });
        expect(await c.action_run({ tabId, generation, action })).toEqual({ met: true });
      }
    } finally {
      stalled.resolve("Visit");
    }
  },
  3500,
);

test.each(["before poll", "during read"])(
  "text wait rechecks policy when approval is requested %s",
  async (stage) => {
    await start();
    const { id: sessionId } = await c.session_create({ ...hosted, localOrigins: [url] });
    const { id: tabId } = await c.tab_create({ sessionId });
    const other = await c.tab_create({ sessionId });
    const read = spyOn(desktop, "read");
    const pending = Promise.withResolvers<string>();
    if (stage === "during read") read.mockReturnValueOnce(pending.promise);
    const waiting = c
      .action_run({
        tabId,
        generation: 0,
        action: { kind: "wait", text: "Booked", timeoutMs: 1500 },
      })
      .catch((e) => e.code);
    await until(() => read.mock.calls.length > 0);
    await expect(
      c.action_run({ tabId: other.id, generation: 0, action: { kind: "click", ref: "book" } }),
    ).rejects.toMatchObject({ code: "approval_required" });
    pending.resolve("Booked");
    expect(await waiting).toBe("cancelled");
    expect(read).toHaveBeenCalledTimes(1);
  },
);

test("text wait obeys the same session pause as a direct read during sibling takeover", async () => {
  await start();
  const { id: sessionId } = await c.session_create();
  const { id: tabId } = await c.tab_create({ sessionId });
  const other = await c.tab_create({ sessionId });
  const read = spyOn(headless, "read").mockResolvedValueOnce("Loading");
  const tab = { tabId, generation: 0 };
  const waiting = c
    .action_run({ ...tab, action: { kind: "wait", text: "Visit", timeoutMs: 1500 } })
    .catch((e) => e.code);
  await until(() => read.mock.calls.length > 0);
  const period = await human.takeover({ tabId: other.id });
  const direct = () => c.action_run({ ...tab, action: { kind: "text" } });
  await expect(direct()).rejects.toMatchObject({ code: "session_paused" });
  expect(await waiting).toBe("session_paused");
  expect(read).toHaveBeenCalledTimes(1);
  await human.handback({ tabId: other.id, generation: period.generation });
  expect(await direct()).toBe("Visit");
});

test("revoking a sign-in stops only its agent’s matching sessions and explains why", async () => {
  await start();
  const db = openStore(join(dir, "pool.sqlite"));
  try {
    for (const id of ["work", "other"])
      db.identities.create({
        id,
        name: id,
        colour: "blue",
        allowedSites: [url],
        allowedAgents: [],
        lastUsed: null,
        provisional: false,
        profileDir: join(dir, id),
      });
  } finally {
    db.close();
  }
  const grant = (
    agentId: string,
    resources: string[],
    operation: "identity" | "upload" = "identity",
  ) =>
    human.grant_create({
      agentId,
      resources,
      operation,
      expiresAt: Date.now() + 60000,
      reusable: true,
    });
  const work = await grant(c.agentId, ["work"]);
  await grant(c.agentId, ["other"]);
  const target = await c.session_create({ identityId: "work" });
  const other = await c.session_create({ identityId: "other" });
  const temporary = await c.session_create();
  for (const unrelated of [
    await grant(human.agentId, ["work"]),
    await grant(c.agentId, ["work"], "upload"),
  ]) {
    await human.grant_revoke({ grantId: unrelated.id });
    expect((await c.session_status({ sessionId: target.id })).task.state).toBe("running");
  }
  await c.session_pause({ sessionId: target.id });
  await human.grant_revoke({ grantId: work.id });
  expect((await c.session_list()).map((s) => s.id)).toEqual([other.id, temporary.id]);
  expect((await human.tasks_list()).find((t) => t.id === target.id)?.result).toBeUndefined();
  expect((await human.events_list({ taskId: target.id })).at(-1)).toMatchObject({
    state: "cancelled",
    message: "Stopped because sign-in access was revoked.",
  });
  await expect(c.session_create({ identityId: "work" })).rejects.toMatchObject({
    code: "permission_denied",
  });
  await grant(c.agentId, ["work"]);
  const replacement = await c.session_create({ identityId: "work" });
  await human.grant_revoke({ grantId: work.id });
  await c.session_close({ sessionId: replacement.id });
  const login = await human.identity_open({ identityId: "work", url, localOrigins: [url] });
  const access = await grant(human.agentId, ["work"]);
  await human.grant_revoke({ grantId: access.id });
  expect((await human.session_list()).some((s) => s.id === login.session.id)).toBeTrue();
});

test("the owner sees bounded redacted task objectives and results after completion", async () => {
  await start();
  const limit = "a".repeat(120);
  for (const bad of [`${limit}x`, " \t "]) {
    await expect(c.session_create({ objective: bad })).rejects.toMatchObject({
      code: "invalid_request",
    });
  }
  const { id, task } = await c.session_create({
    objective: "Find\u202ehttps://owner.test/p?q=private",
  });
  expect(task.objective).toBe("Find https://owner.test");
  for (const bad of [`${limit}x`, " \t "]) {
    await expect(c.task_complete({ taskId: id, result: bad })).rejects.toMatchObject({
      code: "invalid_request",
    });
  }
  expect((await c.session_status({ sessionId: id })).task.result).toBeUndefined();
  await c.task_complete({ taskId: id, result: "Found\nhttps://owner.test/private" });
  const result = "Found https://owner.test";
  expect(await human.tasks_list()).toMatchObject([
    { id, state: "completed", objective: task.objective, result },
  ]);
  expect((await human.events_list({ taskId: id })).at(-1)).toMatchObject({
    state: "completed",
    message: result,
  });
  using db = new Database(join(dir, "pool.sqlite"));
  expect(db.query("SELECT objective, result FROM tasks WHERE id=?").get(id)).toEqual({
    objective: task.objective,
    result,
  });
  const next = await c.session_create({ objective: limit });
  await c.task_complete({ taskId: next.id, result: limit });
  expect((await human.tasks_list()).at(-1)).toMatchObject({ objective: limit, result: limit });
  const bare = await c.session_create();
  await c.task_complete({ taskId: bare.id });
  expect((await human.tasks_list()).at(-1)?.result).toBeUndefined();
});

test("MCP exposes owner-facing objective and result fields", async () => {
  await start();
  const client = new Mcp(
    { name: "notes", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cli, "mcp"],
        env: { POOL_SOCKET: join(dir, "pool.sock") },
      }),
    );
    const { tools } = await client.listTools();
    for (const name of ["session_create", "task_complete"])
      expect(tools.find((t) => t.name === name)?.description).toContain("owner");
    const objective = "Check delivery";
    const result = "Ready on Friday";
    const reply = await client.callTool({ name: "session_create", arguments: { objective } });
    const {
      result: { id: taskId },
    } = reply.structuredContent as { result: { id: string } };
    await client.callTool({ name: "task_complete", arguments: { taskId, result } });
    expect(await human.tasks_list()).toMatchObject([{ id: taskId, objective, result }]);
  } finally {
    await client.close();
  }
});

test("startup removes only finished tasks whose last event is over 30 days old", async () => {
  await start();
  const agent = { id: c.agentId };
  await c.close();
  await human.close();
  await service.close();
  const day = 86400000;
  const old = Date.now() - 31 * day;
  const db = openStore(join(dir, "pool.sqlite"));
  try {
    for (const state of [
      "completed",
      "failed",
      "cancelled",
      "running",
      "paused",
      "outcome_unknown",
    ] as const) {
      db.tasks.create({ id: state, state, agent });
      db.events.append({ type: "state", taskId: state, state, at: old });
    }
    db.tasks.create({ id: "recent", state: "completed", agent });
    for (const at of [old, Date.now() - 29 * day])
      db.events.append({ type: "state", taskId: "recent", state: "completed", at });
    db.tasks.create({ id: "booking", state: "running", agent });
    db.actions.create({
      id: "buy",
      taskId: "booking",
      consequential: true,
      request: { tabId: "shop", generation: 0, action: { kind: "click", ref: "book" } },
    });
    db.actions.dispatch("buy", old);
    db.tasks.update("booking", "cancelled");
    db.events.append({ type: "state", taskId: "booking", state: "cancelled", at: old });
  } finally {
    db.close();
  }
  const options = { socketPath: join(dir, "pool.sock"), controlToken: crypto.randomUUID() };
  service = await startService(options);
  human = await connect({ ...options, name: "owner" });
  const tasks = await human.tasks_list();
  expect(tasks.map((t) => t.id).sort()).toEqual([
    "booking",
    "outcome_unknown",
    "paused",
    "recent",
    "running",
  ]);
  expect(tasks.find((t) => t.id === "booking")?.state).toBe("outcome_unknown");
  for (const taskId of ["completed", "failed", "cancelled"])
    expect(await human.events_list({ taskId })).toEqual([]);
  for (const { id: taskId } of tasks)
    expect((await human.events_list({ taskId }))[0]?.at).toBe(old);
});

test("session creation persists the task and session together or neither", async () => {
  await start();
  using db = new Database(`${dir}/pool.sqlite`);
  const { id } = await c.session_create(hosted);
  const rows = db.query(
    "SELECT tasks.id, sessions.taskId FROM tasks LEFT JOIN sessions ON tasks.id=sessions.taskId",
  );
  expect(rows.all()).toEqual([{ id, taskId: id }]);
  db.run(
    "CREATE TRIGGER reject_session BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'test'); END",
  );
  await expect(c.session_create(hosted)).rejects.toMatchObject({ code: "action_failed" });
  expect(rows.all()).toEqual([{ id, taskId: id }]);
});

test("standalone service never falls back for a hosted request", async () => {
  await start(false);
  expect((await c.status()).hostedAvailable).toBe(false);
  await expect(c.session_create(hosted)).rejects.toMatchObject({ code: "engine_unavailable" });
  await c.session_create();
  expect((await c.session_list()).map((s) => s.engine)).toEqual(["headless"]);
});
test("hosted options are explicit, scoped to live sessions and independent of headless recovery", async () => {
  await start();
  for (const unsupported of [
    { identity: "id" },
    { identityId: "id" },
    { viewport: { width: 800, height: 600 } },
    { dialogs: "accept" as const },
  ])
    await expect(c.session_create({ ...hosted, ...unsupported })).rejects.toMatchObject({
      code: "invalid_request",
    });
  const { id: sessionId } = await c.session_create({
    engine: "headless",
    viewport: { width: 800, height: 600 },
    dialogs: "accept",
  });
  const { id: tabId } = await c.tab_create({ sessionId });
  expect(await c.diagnostics({ tabId })).toEqual(log("headless"));
  await c.session_close({ sessionId });
  stopHeadless();
  const s = await c.session_create({ ...hosted, dialogs: "dismiss", localOrigins: [url] });
  expect(desktop.origins).toEqual([url]);
  expect((await c.session_list()).map((s) => s.engine)).toEqual(["hosted"]);
  expect(await c.status()).toMatchObject({ engine: "stopped", hostedAvailable: true });
  const t = await c.tab_create({ sessionId: s.id });
  const tab = { tabId: t.id };
  expect(await c.diagnostics(tab)).toEqual(log("hosted"));
  const { generation } = await human.takeover(tab);
  await expect(c.diagnostics(tab)).rejects.toMatchObject({ code: "not_owner" });
  await human.handback({ ...tab, generation });
  expect(await c.diagnostics(tab)).toEqual(log("hosted"));
});
test("mixed engines share admission and release slots after hosted loss", async () => {
  await start();
  const { limits } = await c.status();
  const { id: sessionId } = await c.session_create();
  const { id: tabId } = await c.tab_create({ sessionId });
  const s = await c.session_create(hosted);
  for (let i = 2; i < limits.tasks; i++) await c.session_create(hosted);
  for (let i = 1; i < limits.pages; i++) await c.tab_create({ sessionId: s.id });
  await expect(c.tab_create({ sessionId })).rejects.toMatchObject({ code: "busy" });
  await expect(c.session_create()).rejects.toMatchObject({ code: "busy" });
  await expect(c.session_create(hosted)).rejects.toMatchObject({
    code: "busy",
    capacity: { resource: "sessions", limit: limits.tasks },
  });
  await expect(c.tab_create({ sessionId: s.id })).rejects.toMatchObject({ code: "busy" });
  desktop.disconnect();
  await until(async () => (await c.session_list()).length === 1);
  expect((await c.status()).hostedAvailable).toBe(false);
  await expect(c.session_create(hosted)).rejects.toMatchObject({ code: "engine_unavailable" });
  expect(await c.action_run({ tabId, generation: 0, action: { kind: "text" } })).toBe("Visit");
  for (let i = 1; i < limits.pages; i++) await c.tab_create({ sessionId });
  for (let i = 1; i < limits.tasks; i++) await c.session_create();
  expect((await human.tasks_list()).find((t) => t.id === s.id)?.state).toBe("failed");
});
test.each([false, true])(
  "hosted takeover and one-shot approval with loss during dispatch %s",
  async (loss) => {
    await start();
    const { id: sessionId } = await c.session_create({ ...hosted, localOrigins: [url] });
    const { id: tabId } = await c.tab_create({ sessionId });
    const { generation } = await human.takeover({ tabId });
    const action = { kind: "click", ref: "book" } as const;
    await expect(c.action_run({ tabId, generation, action })).rejects.toMatchObject({
      code: "not_owner",
    });
    const back = await human.handback({ tabId, generation });
    const byTab = { tabId, generation: back.generation };
    const click = () => c.action_run({ ...byTab, action });
    await expect(click()).rejects.toMatchObject({ code: "stale_snapshot" });
    await c.action_run({ ...byTab, action: { kind: "snapshot" } });
    await expect(click()).rejects.toMatchObject({
      code: "approval_required",
      approvalId: expect.any(String),
    });
    const approval = await c.approval_request({ sessionId });
    await human.approval_decide({ ...approval, decision: "approve_once" });
    desktop.loseOnClick = loss;
    if (loss) {
      await expect(click()).rejects.toMatchObject({ code: "outcome_unknown" });
      expect((await human.tasks_list()).find((t) => t.id === sessionId)?.state).toBe(
        "outcome_unknown",
      );
    } else {
      await click();
      expect((await c.approval_status(approval)).status).toBe("consumed");
      await expect(click()).rejects.toMatchObject({ code: "approval_required" });
    }
    expect(desktop.clicks).toBe(1);
    expect(headless.clicks).toBe(0);
  },
);

test("loss while opening never publishes a failed session", async () => {
  await start();
  const open = desktop.session.bind(desktop);
  desktop.session = async (origins, lost) => {
    const driver = await open(origins, lost);
    desktop.disconnect();
    return driver;
  };
  await expect(c.session_create(hosted)).rejects.toMatchObject({ code: "engine_unavailable" });
  expect(await c.session_list()).toEqual([]);
  expect(await human.tasks_list()).toEqual([]);
  await c.session_create();
});

test("CLI and MCP select hosted and MCP returns diagnostics for both engines", async () => {
  await start();
  const env = { POOL_SOCKET: `${dir}/pool.sock` };
  const proc = Bun.spawn(
    [process.execPath, cli, "--json", "call", "session_create", JSON.stringify(hosted)],
    { env, stdout: "pipe" },
  );
  expect(await proc.exited).toBe(0);
  const session = await new Response(proc.stdout).json();
  expect(await human.session_list()).toMatchObject([{ id: session.id, engine: "hosted" }]);
  const client = new Mcp(
    { name: "test", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const call = async (name: string, args: object) =>
    (await client.callTool({ name, arguments: { ...args } })).structuredContent as {
      result: { id: string };
    };
  try {
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], env }),
    );
    const tools = (await client.listTools()).tools;
    const description = tools.find((t) => t.name === "session_create")?.description;
    expect(description).toMatch(/headless.*hostedAvailable.*dismiss.*identity.*viewport/);
    expect(description).not.toContain("In-app diagnostics are unavailable");
    for (const engine of ["hosted", "headless"]) {
      const {
        result: { id: sessionId },
      } = await call("session_create", { engine });
      const {
        result: { id: tabId },
      } = await call("tab_create", { sessionId });
      expect(
        await call("action_run", { tabId, generation: 0, action: { kind: "wait", text: "Visit" } }),
      ).toMatchObject({ result: { met: true } });
      const response = await call("diagnostics", { tabId });
      expect(response).toMatchObject({ result: log(engine) });
    }
  } finally {
    await client.close();
  }
});
