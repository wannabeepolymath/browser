import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { PassThrough, type Writable } from "node:stream";
import { type Client, connect } from "@browzer/sdk";
import { startService } from "@browzer/service";
import { Runtime } from "../../packages/browser-runtime";
import { until } from "../../tests/client";
import { Control } from "./control";
import { driverClient } from "./driver-client";
import {
  type DriverRequest,
  type DriverResponse,
  fromDesktop,
  fromService,
  pipeReader,
} from "./driver-pipe";
import { driverEndpoint } from "./hosted/endpoint";

const url = "http://127.0.0.1:9000";
const hosted = { engine: "hosted" as const, localOrigins: [url] };
const noop = () => {};
let cleanup: () => Promise<void>;
afterEach(() => cleanup());

function simulated(holdControl = false) {
  const held = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  function wait() {
    started.resolve();
    return held.promise;
  }
  const remote = {
    sessions: 0,
    pages: 0,
    effects: 0,
    controls: 0,
    failures: 0,
    lose: noop,
    navigate: noop,
    holdAction: false,
    holdClose: false,
    rejectClose: false,
  };
  const create: Parameters<typeof driverEndpoint>[2] = () => {
    remote.sessions++;
    const pages = new Set<() => void>();
    return {
      stopDiagnostics: wait,
      async close() {
        if (remote.holdClose) await wait();
        for (const close of pages) close();
        remote.sessions--;
        if (remote.rejectClose) throw Error("Failed to clear partition");
      },
      async openPage(receive, effect) {
        remote.pages++;
        function close() {
          if (!pages.delete(close)) return;
          remote.pages--;
          receive({ type: "closed" });
        }
        pages.add(close);
        remote.lose = () => receive({ type: "lost" });
        remote.navigate = () => receive({ type: "navigation", origin: url });
        async function input() {
          effect?.();
          remote.effects++;
          remote.lose();
          return undefined;
        }
        return {
          close: () => wait().then(close),
          async execute(_, action) {
            if (action.kind === "scroll") effect?.();
            if (remote.holdAction) await wait();
            return action.kind === "text" ? "ok" : undefined;
          },
          diagnostics: async () => undefined,
          preview: async () => wait,
          async setControl() {
            remote.controls++;
            if (holdControl) await wait();
          },
          humanInput: input,
          answerFiles: input,
          inspectClick: async () => ({
            url,
            site: url,
            name: "Book",
            destination: url,
            testId: null,
            details: "9am",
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
            remote.effects++;
            await wait();
            return null;
          },
        };
      },
    };
  };
  return { create, remote, started: started.promise, release: held.resolve };
}

function desktop(output: Writable, holdControl = false) {
  const peer = simulated(holdControl);
  const fail = () => peer.remote.failures++;
  return { ...peer, endpoint: driverEndpoint(output, fail, peer.create), fail };
}

function pipe() {
  const requests = new PassThrough(),
    replies = new PassThrough();
  const driver = driverClient(requests, 500);
  const peer = desktop(replies);
  const sent: string[] = [];
  function send(call: DriverRequest) {
    sent.push(call.op);
    peer.endpoint.receive(call);
  }
  const drop = { remaining: 0 };
  function receive(reply: DriverResponse) {
    if ("id" in reply && drop.remaining > 0) drop.remaining--;
    else driver.receive(reply);
  }
  requests.on("data", pipeReader(fromService, noop, send, peer.fail));
  replies.on(
    "data",
    pipeReader(fromDesktop, noop, receive, () => driver.close()),
  );
  requests.write("ready\n");
  replies.write("token\n");
  cleanup = async () => {
    peer.release();
    replies.resume();
    driver.close();
    await peer.endpoint.close();
  };
  return { ...peer, driver, replies, sent, drop };
}

async function start() {
  const p = pipe();
  const dir = mkdtempSync("/tmp/browzer-pending-");
  const options = { socketPath: `${dir}/s`, controlToken: crypto.randomUUID() };
  const headless = { available: true, session: async () => simulated().create("", {}) };
  const launch = spyOn(Runtime, "start").mockImplementation(
    async (scheduler) =>
      ({
        onDisconnect() {},
        async close() {},
        session: (...args: Parameters<Runtime["session"]>) =>
          Runtime.createSession(scheduler, headless, ...args),
      }) as unknown as Runtime,
  );
  const dispose = cleanup;
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  cleanup = async () => {
    launch.mockRestore();
    await dispose();
    await service?.close();
    rmSync(dir, { recursive: true, force: true });
  };
  service = await startService({ ...options, hosted: p.driver });
  const c = await connect({ socketPath: options.socketPath, name: "agent" });
  const human = await connect({ ...options, name: "desktop" });
  return { ...p, service, c, human };
}

async function tab(c: Client) {
  const { id: sessionId } = await c.session_create(hosted);
  const { id: tabId } = await c.tab_create({ sessionId });
  return { sessionId, tabId };
}

test("a full pipe still closes a sibling remotely and stays within shared limits", async () => {
  const { c, human, sent, release, remote } = await start();
  const victim = await tab(c);
  const { tabId, sessionId } = await tab(c);
  const calls = Array.from({ length: 64 }, () => c.tab_close({ tabId }).catch((e) => e.code));
  await until(() => sent.filter((op) => op === "closePage").length === 64);
  const result = await human.session_close({ sessionId: victim.sessionId }).catch((e) => e.code);
  const closes = sent.filter((op) => op === "closeSession").length;
  release();
  await Promise.all(calls);
  for (let i = 0; i < 4; i++) await c.session_create(hosted);
  for (let i = 0; i < 20; i++) await c.tab_create({ sessionId });
  const { counts } = await c.status();
  const actual = [remote.sessions, remote.pages];
  await c.stop_all();
  expect({ result, closes, actual, left: [remote.sessions, remote.pages] }).toEqual({
    result: null,
    closes: 1,
    actual: [counts.sessions, counts.tabs],
    left: [0, 0],
  });
  expect(remote.failures).toBe(0);
});

for (const count of [0, 63]) {
  test(`cancelled open closes remotely with ${count} other calls pending`, async () => {
    const { driver, release, remote } = pipe();
    const sibling = await driver.session([], noop);
    const calls = Array.from({ length: count }, () => sibling.stopDiagnostics());
    const stop = new AbortController();
    const opening = driver.session([], noop, stop.signal);
    expect(remote.sessions).toBe(2);
    stop.abort();
    await expect(opening).rejects.toMatchObject({ name: "AbortError" });
    release();
    await Promise.all(calls);
    await sibling.stopDiagnostics();
    expect(remote).toMatchObject({ failures: 0, sessions: 1 });
    expect(driver.available).toBe(true);
  });
}

for (const op of ["human_input", "files_answer"] as const) {
  test(`loss after dispatch of ${op} reports outcome unknown`, async () => {
    const { c, human, remote } = await start();
    const { tabId } = await tab(c);
    const { generation } = await human.takeover({ tabId });
    const result =
      op === "human_input"
        ? human.human_input({ tabId, generation, input: { kind: "text", text: "a" } })
        : human.files_answer({ tabId, generation, requestId: "chooser", paths: null });
    const code = await result.catch((e) => e.code);
    expect(remote.effects).toBe(1);
    expect(code).toBe("outcome_unknown");
  });
}

test("loss during stopPreview frees all 64 endpoint slots for a sibling", async () => {
  const { driver, remote, release } = pipe();
  const sibling = await driver.session([], noop);
  const session = await driver.session([], noop);
  const page = await session.openPage(noop);
  const stop = await page.preview({ width: 100, height: 100, quality: 70 }, noop);
  const stopping = stop();
  remote.lose();
  await expect(stopping).rejects.toMatchObject({ code: "engine_unavailable" });
  const calls = Array.from({ length: 64 }, () => sibling.stopDiagnostics().catch((e) => e.code));
  expect(remote.failures).toBe(0);
  release();
  expect(await Promise.all(calls)).toEqual(Array(64).fill(undefined));
  expect(driver.available).toBe(true);
});

function bounded(work: Promise<unknown>, ms = 1000) {
  return Promise.race([work.then(() => "done"), Bun.sleep(ms).then(() => "pending")]);
}

for (const event of ["closed", "navigation"]) {
  test(`late ${event} event after page timeout leaves both engines running`, async () => {
    const { c, human, driver, replies, remote, release } = await start();
    const sibling = await tab(c);
    const headless = await c.session_create();
    const head = await c.tab_create({ sessionId: headless.id });
    const { sessionId, tabId } = await tab(c);

    // Buffer real endpoint messages in order, including the close event before its reply.
    replies.pause();
    release();
    const work = event === "closed" ? c.tab_close({ tabId }) : c.tab_create({ sessionId });
    const outcome = work.catch((error) => error.code);
    if (event === "navigation") {
      await until(() => replies.readableLength > 0);
      remote.navigate();
    }
    expect(await outcome).toBe("timeout");
    replies.resume();
    await until(() => replies.readableLength === 0);

    const read = (tabId: string) =>
      c.action_run({ tabId, generation: 0, action: { kind: "text" } }).catch((e) => e.code);
    const tasks = await human.tasks_list();
    const state = (id: string) => tasks.find((task) => task.id === id)?.state;
    expect({
      available: driver.available,
      hosted: [state(sibling.sessionId), await read(sibling.tabId)],
      headless: [state(headless.id), await read(head.id)],
    }).toEqual({ available: true, hosted: ["running", "ok"], headless: ["running", "ok"] });
    expect(remote).toMatchObject({ sessions: 1, pages: 1 });
    expect((await c.status()).counts).toMatchObject({ sessions: 2, tabs: 2 });
  });

  test(`${event} for a never-opened page still invalidates the pipe after a timeout`, async () => {
    const { driver, replies, drop } = pipe();
    const session = await driver.session([], noop);
    drop.remaining = 2;
    await expect(session.openPage(noop)).rejects.toMatchObject({ code: "timeout" });
    expect(driver.available).toBe(true);
    const message = fromDesktop.schema.parse({
      v: 1,
      sequence: 1,
      event,
      pageId: crypto.randomUUID(),
      ...(event === "navigation" && { origin: url }),
    });
    replies.write(`${JSON.stringify(message)}\n`);
    expect(driver.available).toBe(false);
  });
}

test("a prompt remote close failure reaches the caller and leaves a sibling usable", async () => {
  const { c, remote, driver } = await start();
  const { sessionId } = await tab(c);
  const { tabId } = await tab(c);
  remote.rejectClose = true;
  await expect(c.session_close({ sessionId })).rejects.toMatchObject({ code: "action_failed" });
  remote.rejectClose = false;
  expect(driver.available).toBe(true);
  expect(await c.action_run({ tabId, generation: 0, action: { kind: "text" } })).toBe("ok");
});

test("stop_all succeeds when both page open and session close replies are withheld", async () => {
  const { c, human, remote, replies } = await start();
  const { id: sessionId } = await c.session_create(hosted);
  replies.pause();
  const opening = c.tab_create({ sessionId }).catch(noop);
  await until(() => remote.pages === 1 && replies.readableLength > 0);
  const result = await c.stop_all().catch((e) => e.code);
  expect(remote).toMatchObject({ sessions: 0, pages: 0 });
  expect(await human.tasks_list()).toMatchObject([{ id: sessionId, state: "cancelled" }]);
  expect(result).toBeNull();
  replies.resume();
  await opening;
});

for (const kind of ["text", "scroll", "preview stop"] as const) {
  test(`service shutdown finishes after session close with ${kind} still pending`, async () => {
    const { c, human, service, remote, started } = await start();
    const { tabId, sessionId } = await tab(c);
    remote.holdAction = true;
    const work =
      kind === "preview stop"
        ? human.preview_unsubscribe(await human.preview_subscribe({ tabId }))
        : c.action_run({
            tabId,
            generation: 0,
            action: kind === "text" ? { kind } : { kind, x: 0, y: 50 },
          });
    void work.catch(noop);
    await started;
    expect(await c.session_close({ sessionId })).toBeNull();
    expect(remote).toMatchObject({ sessions: 0, pages: 0 });
    expect(await bounded(service.close())).toBe("done");
  });
}

for (const stalled of [false, true]) {
  test(`desktop quit with no child and ${stalled ? "stalled" : "responsive"} cleanup`, async () => {
    const { driver, endpoint, remote } = pipe();
    const session = await driver.session([], noop);
    await session.openPage(noop);
    remote.holdClose = stalled;
    const control = new Control(import.meta.dir, noop);
    Object.assign(control, { endpoint, cleanupMs: 50 });
    expect(await bounded(control.close())).toBe("done");
    if (!stalled) expect(remote).toMatchObject({ sessions: 0, pages: 0 });
  });
}

for (const op of ["openPage", "closeSession"]) {
  test(`stop_all and shutdown finish without the ${op} reply`, async () => {
    const { c, service, drop, remote } = await start();
    const { id: sessionId } = await c.session_create(hosted);
    if (op === "closeSession") await c.tab_create({ sessionId });
    drop.remaining = 1;
    if (op === "openPage") {
      void c.tab_create({ sessionId }).catch(noop);
      await until(() => drop.remaining === 0);
    }
    const stopped = await bounded(c.stop_all());
    expect(drop.remaining).toBe(0);
    expect(remote.sessions).toBe(0);
    let slots = 0;
    if (op === "openPage") {
      const { id: sessionId } = await c.session_create(hosted);
      const opens = Array.from({ length: 20 }, () => c.tab_create({ sessionId }));
      slots = (await Promise.allSettled(opens)).filter((r) => r.status === "fulfilled").length;
    }
    const closed = await bounded(service.close());
    expect([stopped, closed, slots]).toEqual(["done", "done", op === "openPage" ? 20 : 0]);
  });
}

test("exceeding 1024 unanswered retired IDs fails the pipe and preserves effect uncertainty", async () => {
  const { driver, drop, remote } = pipe();
  const session = await driver.session([], noop);
  const page = await session.openPage(noop);
  drop.remaining = Infinity;
  const read = page.execute(0, { kind: "text" }).catch((e) => e.code);
  const effect = page.activate(0, "book").catch((e) => e.code);
  await until(() => remote.effects === 1);
  for (let i = 0; i <= 512 && driver.available; i++) {
    const stop = new AbortController();
    const opening = driver.session([], noop, stop.signal).catch(noop);
    stop.abort();
    await opening;
  }
  expect(remote.failures).toBe(0);
  expect(driver.available).toBe(false);
  expect(await Promise.all([read, effect])).toEqual(["engine_unavailable", "outcome_unknown"]);
});

test("a retired reply is accepted once and its duplicate invalidates the pipe", async () => {
  const { driver, replies } = pipe();
  const stop = new AbortController();
  const line = once(replies, "data");
  const opening = driver.session([], noop, stop.signal);
  stop.abort();
  await expect(opening).rejects.toMatchObject({ name: "AbortError" });
  const [reply] = await line;
  expect(driver.available).toBe(true);
  replies.write(reply);
  expect(driver.available).toBe(false);
});

for (const [shutdown, action, state] of [
  ["ordinary quit", "takeover", "cancelled"],
  ["ordinary quit", "approved click", "outcome_unknown"],
  ["ordinary quit", "read", "cancelled"],
  ["unexpected EOF", "read", "failed"],
]) {
  test(`${shutdown} during pending ${action} records the hosted task state`, async () => {
    const dir = mkdtempSync("/tmp/browzer-pending-");
    const socketPath = `${dir}/s`,
      controlToken = crypto.randomUUID();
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
    const control = new Control(import.meta.dir, noop, socketPath);
    const { endpoint, release, remote, fail, started } = desktop(child.stdin, true);
    Object.assign(control, { child, endpoint });
    cleanup = async () => {
      release();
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
    const c = await connect({ name: "agent", socketPath });
    const { sessionId, tabId } = await tab(c);
    if (action === "read") {
      remote.holdAction = true;
      void c.action_run({ tabId, generation: 0, action: { kind: "text" } }).catch(noop);
      await started;
    } else if (action === "takeover") {
      await client.takeover({ tabId });
      await until(() => remote.controls === 1);
    } else {
      const click = () =>
        c.action_run({ tabId, generation: 0, action: { kind: "click", ref: "book" } });
      await expect(click()).rejects.toMatchObject({ code: "approval_required" });
      const approval = await c.approval_request({ sessionId });
      await client.approval_decide({ ...approval, decision: "approve_once" });
      void click().catch(noop);
      await until(() => remote.effects === 1);
    }
    if (shutdown === "ordinary quit") await control.close();
    else child.stdin.end();
    expect((await exited)[0]).toBe(0);
    expect(remote.failures).toBe(0);
    using db = new Database(`${dir}/browzer.sqlite`, { readonly: true });
    const task = db.query("SELECT state FROM tasks WHERE id=?").get(sessionId);
    expect(task).toEqual({ state });
  }, 15000);
}
