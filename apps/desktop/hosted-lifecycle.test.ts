import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { PassThrough } from "node:stream";
import { type Client, connect } from "@browzer/sdk";
import { startService } from "@browzer/service";
import { Runtime } from "../../packages/browser-runtime";
import type { PageDriver } from "../../packages/browser-runtime/driver";
import { until } from "../../tests/client";
import { Control } from "./control";
import { driverClient } from "./driver-client";
import { fromDesktop, fromService, pipeReader } from "./driver-pipe";
import { driverEndpoint } from "./hosted/endpoint";

const url = "http://127.0.0.1:9000";
const hosted = { engine: "hosted" as const, localOrigins: [url] };
function fail(): void {
  throw Error("Broken driver pipe");
}

function desktop() {
  const remote = {
    sessions: 0,
    pages: 0,
    clicks: 0,
    rejectClose: false,
    opening: Promise.withResolvers<void>(),
    delay: undefined as PromiseWithResolvers<void> | undefined,
    lose: fail,
  };
  const create: Parameters<typeof driverEndpoint>[2] = () => {
    remote.sessions++;
    const pages = new Set<() => void>();
    return {
      async openPage(receive, effect) {
        if (remote.delay) {
          remote.opening.resolve();
          await remote.delay.promise;
        }
        remote.pages++;
        function close() {
          if (pages.delete(close)) {
            remote.pages--;
            receive({ type: "closed" });
          }
        }
        pages.add(close);
        remote.lose = () => receive({ type: "lost" });
        return {
          close: async () => close(),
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
          async activate() {
            effect?.();
            remote.clicks++;
            receive({ type: "lost" });
            return null;
          },
        } as unknown as PageDriver;
      },
      async stopDiagnostics() {},
      async close() {
        for (const close of pages) close();
        remote.sessions--;
        if (remote.rejectClose) throw Error("Failed to clear partition");
      },
    };
  };
  return { remote, create };
}

let cleanup: () => Promise<void>;
afterEach(() => cleanup());

async function start() {
  const dir = mkdtempSync("/tmp/browzer-lifecycle-");
  const options = { socketPath: `${dir}/s`, controlToken: crypto.randomUUID() };
  const requests = new PassThrough(),
    replies = new PassThrough();
  const driver = driverClient(requests);
  const { remote, create } = desktop();
  const endpoint = driverEndpoint(replies, fail, create);
  const hello = () => {};
  requests.on("data", pipeReader(fromService, hello, endpoint.receive, fail));
  replies.on("data", pipeReader(fromDesktop, hello, driver.receive, fail));
  replies.once("end", () => driver.close());
  requests.write("ready\n");
  replies.write("token\n");
  const headless = { available: true, session: async () => desktop().create("", {}) };
  const launch = spyOn(Runtime, "start").mockImplementation(
    async (scheduler) =>
      ({
        onDisconnect() {},
        async close() {},
        session: (...args: Parameters<Runtime["session"]>) =>
          Runtime.createSession(scheduler, headless, ...args),
      }) as unknown as Runtime,
  );
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  cleanup = async () => {
    remote.delay?.resolve();
    launch.mockRestore();
    replies.resume();
    driver.close();
    await service?.close();
    await endpoint.close();
    rmSync(dir, { recursive: true, force: true });
  };
  service = await startService({ ...options, hosted: driver });
  const c = await connect({ socketPath: options.socketPath, name: "agent" });
  const human = await connect({ ...options, name: "human" });
  return { c, human, service, remote, replies, driver };
}

async function tab(c: Client) {
  const { id: sessionId } = await c.session_create(hosted);
  const { id: tabId } = await c.tab_create({ sessionId });
  return { sessionId, tabId };
}

async function admitted(limit: number, open: () => Promise<unknown>) {
  for (let i = 0; i < limit; i++) {
    try {
      await open();
    } catch (error) {
      expect(error).toMatchObject({ code: "busy" });
      return i;
    }
  }
  return limit;
}

async function pages(c: Client) {
  const { id: sessionId } = await c.session_create();
  return admitted(20, () => c.tab_create({ sessionId }));
}

function promptly<T>(work: Promise<T>) {
  return Promise.race([work, Bun.sleep(1000).then(() => "pending")]);
}

test("rejected hosted cleanup reports failure and releases page capacity", async () => {
  const { c, remote, driver } = await start();
  const { sessionId } = await tab(c);
  remote.rejectClose = true;
  await expect(c.session_close({ sessionId })).rejects.toMatchObject({ code: "action_failed" });
  expect(remote.pages).toBe(0);
  expect(await pages(c)).toBe(20);
  expect(driver.available).toBe(true);
});

test("an unanswered hosted open times out, releases admission and allows shutdown before its late reply", async () => {
  const { c, service, remote, replies, driver } = await start();
  replies.pause();
  const timers = spyOn(globalThis, "setTimeout");
  const opening = c.session_create(hosted).catch((e) => e.code);
  try {
    await until(() => replies.readableLength > 0);
    expect(remote.sessions).toBe(1);
    // Fire the actual service request deadline without waiting ten seconds.
    const deadline = timers.mock.calls.find(([, ms]) => ms === 10000);
    if (!deadline) throw Error("Missing request deadline");
    deadline[0]();
  } finally {
    timers.mockRestore();
  }
  const code = await promptly(opening);
  const slots = await admitted(5, () => c.session_create());
  await c.stop_all();
  const afterStop = await admitted(5, () => c.session_create());
  await c.stop_all();
  expect((await c.status()).counts.sessions).toBe(0);
  const closed = await promptly(service.close().then(() => true));
  expect(driver.available).toBe(true);
  replies.resume();
  await until(() => remote.sessions === 0);
  expect([code, slots, afterStop, closed]).toEqual(["timeout", 5, 5, true]);
});

test("hosted loss ends a sibling page open and releases capacity before its late reply", async () => {
  const { c, remote, driver, replies } = await start();
  const { sessionId } = await tab(c);
  remote.delay = Promise.withResolvers<void>();
  const opening = c.tab_create({ sessionId }).catch((e) => e.code);
  await remote.opening.promise;
  remote.lose();
  await until(async () => !(await c.session_list()).length);
  const code = await promptly(opening);
  const slots = await pages(c);
  const reply = once(replies, "data");
  remote.delay.resolve();
  await reply;
  expect(remote).toMatchObject({ pages: 0, sessions: 0 });
  expect((await c.status()).counts.tabs).toBe(slots);
  expect(driver.available).toBe(true);
  expect(code).toMatch(/^(cancelled|engine_unavailable)$/);
  expect(slots).toBe(20);
});

for (const orderly of [true, false]) {
  test(orderly
    ? "desktop quit cancels active hosted tasks"
    : "unexpected desktop EOF fails active hosted tasks", async () => {
    const dir = mkdtempSync("/tmp/browzer-quit-");
    const socketPath = `${dir}/s`,
      controlToken = crypto.randomUUID();
    // Exercise the real service-child stdin/exit handlers without launching Chromium.
    const script = `
      import { Runtime } from "../../packages/browser-runtime";
      Runtime.start = async () => ({ onDisconnect() {}, async close() {} });
      await import("./service-child.ts");
    `;
    const child = spawn(process.execPath, ["-e", script], {
      cwd: import.meta.dir,
      env: {
        ...process.env,
        BROWZER_SOCKET: socketPath,
        BROWZER_TEST_SERVICE: "1",
        TMPDIR: dir,
        PLAYWRIGHT_BROWSERS_PATH: dir,
      },
    });
    const { pid } = child;
    const exited = once(child, "exit");
    const control = new Control(import.meta.dir, () => {}, socketPath);
    const { remote, create } = desktop();
    const endpoint = driverEndpoint(child.stdin, fail, create);
    Object.assign(control, { child, endpoint });
    cleanup = async () => {
      await control.close();
      rmSync(dir, { recursive: true, force: true });
    };
    const ready = Promise.withResolvers<string>();
    child.stdout.on("data", pipeReader(fromService, ready.resolve, endpoint.receive, fail));
    child.stdin.write(`${controlToken}\n`);
    expect(await Promise.race([ready.promise, exited])).toBe("ready");
    const client = await connect({ name: "desktop", socketPath, controlToken });
    Object.assign(control, { client, status: "connected" });
    expect(pid).toBe((await client.status()).pid);
    const { sessionId } = await tab(await connect({ name: "agent", socketPath }));
    if (orderly) await control.close();
    else child.stdin.end();
    expect((await exited)[0]).toBe(0);
    await endpoint.close();
    expect(remote.pages).toBe(0);
    using db = new Database(`${dir}/browzer.sqlite`, { readonly: true });
    const task = db.query("SELECT state FROM tasks WHERE id=?").get(sessionId);
    expect(task).toEqual({ state: orderly ? "cancelled" : "failed" });
  }, 15000);
}

test("unexpected driver loss releases session and page capacity", async () => {
  const { c, human, replies } = await start();
  const { sessionId } = await tab(c);
  replies.end();
  await until(async () => !(await c.session_list()).length);
  expect(await human.tasks_list()).toMatchObject([{ id: sessionId, state: "failed" }]);
  expect(await pages(c)).toBe(20);
  expect(await admitted(4, () => c.session_create())).toBe(4);
});

test("hosted creation counts against shared limits until successful close", async () => {
  const { c, remote } = await start();
  const { sessionId } = await tab(c);
  expect(await pages(c)).toBe(19);
  expect(await admitted(4, () => c.session_create())).toBe(3);
  await c.session_close({ sessionId });
  expect(remote).toMatchObject({ sessions: 0, pages: 0 });
  const head = await c.session_create();
  await c.tab_create({ sessionId: head.id });
  expect((await c.status()).counts).toMatchObject({ sessions: 5, tabs: 20 });
});

test("hosted loss during a dispatched click leaves its outcome unknown", async () => {
  const { c, human, remote } = await start();
  const { sessionId, tabId } = await tab(c);
  const click = () =>
    c.action_run({ tabId, generation: 0, action: { kind: "click", ref: "book" } });
  await expect(click()).rejects.toMatchObject({ code: "approval_required" });
  const approval = await c.approval_request({ sessionId });
  await human.approval_decide({ ...approval, decision: "approve_once" });
  await expect(click()).rejects.toMatchObject({ code: "outcome_unknown" });
  expect(remote.clicks).toBe(1);
  expect(await human.tasks_list()).toMatchObject([{ id: sessionId, state: "outcome_unknown" }]);
});
