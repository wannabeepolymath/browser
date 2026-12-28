import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { WebContents } from "electron";
import { Runtime } from "../../packages/browser-runtime";
import { actionTimeout } from "../../packages/browser-runtime/containment";
import type { SessionDriver } from "../../packages/browser-runtime/driver";
import { Scheduler } from "../../packages/core";
import { until } from "../../tests/client";
import { driverClient } from "./driver-client";
import { fromDesktop, fromService, pipeReader } from "./driver-pipe";
import { actions } from "./hosted/actions";
import { driverEndpoint } from "./hosted/endpoint";
import { observations } from "./hosted/observe";
import { takeover } from "./hosted/takeover";

const original = { default: require("electron") };
afterAll(() => {
  mock.module("electron", () => original);
});
mock.module("electron", () => ({ BrowserWindow: class {}, session: {} }));
const windows = await import("./hosted/windows");
const { hostedDriver } = await import("./hosted/driver");

const url = "http://127.0.0.1:9000/";
function simulatedPage() {
  const debuggerClient = Object.assign(new EventEmitter(), { async sendCommand() {} });
  const wc = Object.assign(new EventEmitter(), {
    debugger: debuggerClient,
    isDestroyed: (): boolean => false,
  });
  const elements = {
    discard() {},
    reset() {},
    subframes: () => new Map<string, string>().keys(),
    async menu() {
      return [];
    },
    markInput: async () => undefined,
  };
  const control = takeover(wc as unknown as WebContents, elements);
  const emit = (name: string, data: object) => debuggerClient.emit("message", {}, name, data, "");
  return {
    window: { webContents: wc, elements, control, ...control },
    emit,
    log(value: string, timestamp = Date.now(), type = "log") {
      emit("Runtime.consoleAPICalled", { timestamp, type, args: [{ type: "string", value }] });
    },
    request(path: string, wallTime = Date.now() / 1000, method = "GET") {
      emit("Network.requestWillBeSent", {
        requestId: path,
        timestamp: 1,
        wallTime,
        request: { url: url + path, method },
      });
      emit("Network.loadingFinished", { requestId: path, timestamp: 2 });
    },
  };
}

let cleanup: () => Promise<void>;
afterEach(async () => {
  await cleanup();
  mock.restore();
});

async function pipe() {
  const requests = new PassThrough(),
    replies = new PassThrough({ highWaterMark: 1 });
  const client = driverClient(requests);
  let next: ReturnType<typeof simulatedPage>;
  spyOn(windows, "createHostedSession").mockReturnValue({
    openPage: async () => next.window,
    destroy: async () => {},
  } as unknown as ReturnType<typeof windows.createHostedSession>);
  const fail = () => {
    throw Error("broken pipe");
  };
  const endpoint = driverEndpoint(replies, fail, hostedDriver);
  const received = Promise.withResolvers<void>();
  requests.on(
    "data",
    pipeReader(
      fromService,
      () => {},
      (call) => {
        endpoint.receive(call);
        if (call.op === "setControl" && call.human) received.resolve();
      },
      fail,
    ),
  );
  replies.on(
    "data",
    pipeReader(fromDesktop, () => {}, client.receive, fail),
  );
  requests.write("ready\n");
  replies.write("token\n");
  cleanup = async () => {
    replies.resume();
    client.close(true);
    await endpoint.close();
  };
  const session = () => client.session([], fail);
  const first = await session();
  function prepare() {
    next = simulatedPage();
    return next;
  }
  async function open(owner: SessionDriver = first) {
    return { ...prepare(), page: await owner.openPage(() => {}) };
  }
  return { ...(await open()), replies, received: received.promise, open, session, client, prepare };
}

for (const state of ["destroyed", "failed", "closed", "alive", "gone"]) {
  test(`opening a page that is ${state} while Network.enable is pending`, async () => {
    const p = await pipe();
    const slots = new Scheduler({ tasks: 1, pages: 1 });
    const session = await Runtime.createSession(slots, p.client, { id: "agent" });
    try {
      const { window, log } = p.prepare();
      const wc = window.webContents;
      const held = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      wc.debugger.sendCommand = () => {
        started.resolve();
        return held.promise;
      };
      const opening = session.open();
      await started.promise;
      if (state === "alive") {
        held.resolve();
        const id = await opening;
        log("ready");
        expect((await session.diagnostics(id)).console).toEqual([{ type: "log", text: "ready" }]);
        return;
      }
      if (state === "destroyed" || state === "gone") wc.isDestroyed = () => true;
      if (state === "failed") Object.assign(window, { failure: Error("Renderer gone") });
      if (state === "closed" || state === "gone") wc.emit("destroyed");
      held.reject(Error("Target closed"));
      await expect(opening).rejects.toMatchObject({ code: "cancelled", dispatched: false });
      expect(session.tabs).toEqual([]);
      expect(slots.pages.tryAcquire()).toBeFunction();
      expect(await p.page.diagnostics()).toBeDefined();
    } finally {
      await session.close();
      expect(slots.tasks.tryAcquire()).toBeFunction();
    }
  });
}

async function buttonFixture() {
  const { window, emit } = (await pipe()).prepare();
  const wc = Object.assign(window.webContents, { getURL: () => url, getTitle: () => "Cart" });
  const replies: Record<string, object> = {
    "Page.getFrameTree": { frameTree: { frame: { id: "main" } } },
    "Page.createIsolatedWorld": { executionContextId: 1 },
    "Runtime.evaluate": { result: { value: "[]" } },
    "Accessibility.getFullAXTree": {
      nodes: [{ backendDOMNodeId: 2, role: { value: "button" }, name: { value: "Keep" } }],
    },
    "DOM.resolveNode": { object: { objectId: "button" } },
    "Runtime.callFunctionOn": { result: { value: '{"tag":"button","testId":"keep"}' } },
  };
  Object.assign(wc.debugger, { sendCommand: async (method: string) => replies[method] });
  const elements = observations(wc as unknown as WebContents);
  return { window, emit, elements, wc, replies };
}

for (const phase of ["inspection", "activation"]) {
  test(`hosted press deadline: stalled target lookup during ${phase}`, async () => {
    const { window, wc, replies, elements } = await buttonFixture();
    const driver = actions(wc as unknown as WebContents, elements, async () => true);
    Object.assign(window, { elements, driver });
    const page = await hostedDriver("", {}).openPage(() => {});
    const [button] = (await elements.snapshot()).elements;
    if (!button) throw Error("missing button");
    replies["Accessibility.getPartialAXTree"] = replies["Accessibility.getFullAXTree"] ?? {};
    replies["Runtime.callFunctionOn"] = {
      result: { value: JSON.stringify({ url, destination: url, testId: "keep", payload: "Keep" }) },
    };
    const clock = spyOn(performance, "now").mockReturnValue(0);
    const intervals = spyOn(globalThis, "setInterval");
    const timers = spyOn(globalThis, "setTimeout");
    if (phase === "activation") await page.inspectClick(0, button.ref);
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<never>();
    Object.defineProperty(replies, "Accessibility.getPartialAXTree", {
      get() {
        started.resolve();
        return held.promise;
      },
    });
    const listeners = () => [
      wc.listenerCount("did-stop-loading"),
      wc.debugger.listenerCount("message"),
    ];
    const baseline = listeners();
    const pending = (
      phase === "activation" ? page.activate(0, button.ref) : page.inspectClick(0, button.ref)
    ).catch((error) => error.code);
    try {
      await started.promise;
      clock.mockReturnValue(actionTimeout + 1);
      // Fire a one-shot deadline directly, or allow the existing 40 ms poll to see the clock.
      for (const [fire, ms] of timers.mock.calls) if (ms === actionTimeout) fire();
      const outcome = await Promise.race([pending, Bun.sleep(100).then(() => "still pending")]);
      expect(listeners()).toEqual(baseline);
      for (const result of [...intervals.mock.results, ...timers.mock.results])
        if (result.type === "return") expect(result.value.hasRef()).toBe(false);
      expect(outcome).toBe("denied");
    } finally {
      held.reject(Error("Renderer closed"));
      await pending;
    }
  });
}

for (const read of ["diagnostics", "snapshot"]) {
  test(`a ${read} read between inspection and activation after child navigation`, async () => {
    const { window, emit, elements } = await buttonFixture();
    const driver = {
      clickTarget: async () => ({ url, details: "Keep" }),
      pointer: () => ({
        async hover() {},
        inspect: async () => ({ url, details: "Keep" }),
        dispatch: async (before: () => void) => before(),
      }),
    };
    Object.assign(window, { elements, driver, snapshot: elements.snapshot });
    const page = await hostedDriver("", {}).openPage(() => {});
    const [button] = (await elements.snapshot()).elements;
    if (!button) throw Error("missing button");
    await expect(page.activate(0, button.ref)).rejects.toMatchObject({ code: "stale" });
    await page.inspectClick(0, button.ref);
    emit("Page.navigatedWithinDocument", { frameId: "child" });
    if (read === "diagnostics") {
      await page.diagnostics();
      expect(await page.activate(0, button.ref)).toBeNull();
    } else await page.execute(0, { kind: "snapshot" });
    await expect(page.activate(0, button.ref)).rejects.toMatchObject({ code: "stale" });
  });
}

test("only masked destinations cross the pipe, including changes after hover", async () => {
  const { page, window, replies } = await pipe();
  let wire = "";
  replies.on("data", (chunk) => {
    wire += chunk;
  });
  const site = new URL(url).origin;
  const facts = {
    site,
    url,
    testId: null,
    name: "Send",
    nameConsequence: "send",
    method: "post",
    ambiguous: false,
    submits: true,
    link: false,
    implicitWrite: false,
    password: true,
    payment: false,
    destination: `${url}send/private-123`,
    maskedDestination: `${url}send/…`,
    details: "digest1",
  };
  let stored: unknown;
  let current = facts;
  let presses = 0;
  Object.assign(window.elements, {
    main() {},
    retain(_ref: string, _url: string, next: unknown) {
      stored = next;
    },
    consume: () => ({ facts: stored }),
  });
  Object.assign(window, {
    driver: {
      clickTarget: async () => facts,
      pointer: () => ({
        async hover() {},
        inspect: async () => current,
        async dispatch(before: () => void) {
          before();
          presses++;
        },
      }),
    },
  });
  const inspected = await page.inspectClick(0, "send");
  const { details, destination, method } = inspected;
  const expected = { details, destination, method };
  expect(destination).toBe(site);
  expect(inspected.maskedDestination).toBe(facts.maskedDestination);
  expect(await page.activate(0, "send", expected)).toBeNull();
  for (const change of [{ details: "different" }, { destination: "https://elsewhere.test" }]) {
    await page.inspectClick(0, "send");
    expect(await page.activate(0, "send", { ...expected, ...change })).not.toBeNull();
  }
  // A hover matching an older approval cannot recover a URL from a different inspection.
  current = { ...facts, details: "older" };
  await page.inspectClick(0, "send");
  expect(await page.activate(0, "send", { ...expected, details: "older" })).not.toBeNull();
  current = { ...facts, destination: `${url}send/private-456`, details: "digest2" };
  await page.inspectClick(0, "send");
  expect(await page.activate(0, "send", expected)).toMatchObject({
    changed: { destination: site, details: "digest2", maskedDestination: facts.maskedDestination },
  });
  await page.inspectClick(0, "send");
  await expect(page.activate(0, "send")).rejects.toMatchObject({ code: "stale_snapshot" });
  expect(presses).toBe(1);
  expect(wire).not.toContain("private-");
});

async function blockedTakeover() {
  const p = await pipe();
  p.log("before");
  p.request("before");
  p.replies.pause();
  const read = p.page.diagnostics();
  await until(() => p.replies.readableLength > 0 && p.replies.writableNeedDrain);
  const taking = p.page.setControl(1, true);
  await p.received;
  p.log("during");
  p.request("during");
  p.replies.resume();
  const [snapshot] = await Promise.all([read, taking]);
  return { ...p, snapshot };
}

const before = {
  console: [{ type: "log", text: "before" }],
  errors: [],
  network: [{ url: url + "before", method: "GET", status: null, durationMs: 1000, failure: null }],
};

test("a cloned diagnostics reply still arrives unchanged during takeover", async () => {
  expect((await blockedTakeover()).snapshot).toEqual(before);
});

test("takeover hides console and requests while a prior reply blocks the pipe", async () => {
  const { page } = await blockedTakeover();
  await page.setControl(2, false);
  expect(await page.diagnostics()).toEqual(before);
});

test("handback filters delayed messages and requests by their time of origin", async () => {
  const p = await pipe();
  await p.page.setControl(1, true);
  const during = Date.now();
  await until(() => Date.now() > during);
  await p.page.setControl(2, false);
  const returned = Date.now();
  await until(() => Date.now() > returned);
  // Runtime uses epoch milliseconds, Network.wallTime uses epoch seconds.
  p.log("late", during);
  p.request("late", during / 1000);
  p.log("agent");
  p.request("agent");
  const log = await p.page.diagnostics();
  expect({
    console: log?.console.map((e) => e.text),
    network: log?.network.map((e) => e.url),
  }).toEqual({ console: ["agent"], network: [url + "agent"] });
});

test("handback withholds a console message with no timestamp", async () => {
  const p = await pipe();
  await p.page.setControl(1, true);
  await p.page.setControl(2, false);
  p.emit("Runtime.consoleAPICalled", { type: "log", args: [{ type: "string", value: "unknown" }] });
  expect((await p.page.diagnostics())?.console).toEqual([]);
});

test("agent logs and requests stay on their page and resume immediately after handback", async () => {
  const p = await pipe();
  const sibling = await p.open();
  sibling.log("sibling");
  sibling.request("sibling");
  p.log("before");
  p.request("before");
  expect(await p.page.diagnostics()).toEqual(before);
  await p.page.setControl(1, true);
  await p.page.setControl(2, false);
  const after = Date.now() + 1;
  p.log("after", after);
  p.request("after", after / 1000);
  const log = await p.page.diagnostics();
  expect(log?.console.map((e) => e.text)).toEqual(["before", "after"]);
  expect(log?.network.map((e) => e.url)).toEqual([url + "before", url + "after"]);
});

test("typing permanently stops this session including sibling and future pages", async () => {
  const p = await pipe();
  const sibling = await p.open(),
    other = await p.open(await p.session());
  other.log("before");
  other.request("before");
  sibling.log("buffered");
  await p.page.setControl(1, true);
  expect((await sibling.page.diagnostics())?.console).toHaveLength(1);
  await p.page.humanInput(1, { kind: "text", text: "private" });
  await p.page.setControl(2, false);
  for (const tab of [p, sibling, await p.open()]) {
    tab.log("later");
    expect(await tab.page.diagnostics()).toBeUndefined();
  }
  expect(await other.page.diagnostics()).toEqual(before);
});

test("diagnostics preserve null, undefined and thrown strings", async () => {
  const p = await pipe();
  p.emit("Runtime.consoleAPICalled", {
    type: "log",
    args: [{ type: "object", subtype: "null", value: null }, { type: "undefined" }],
  });
  p.emit("Runtime.exceptionThrown", {
    exceptionDetails: { exception: { type: "string", value: "oops" } },
  });
  expect(await p.page.diagnostics()).toEqual({
    console: [{ type: "log", text: "null undefined" }],
    errors: ["oops"],
    network: [],
  });
});

test.each(["method", "type"])("diagnostics bound the returned %s", async (field) => {
  const p = await pipe();
  const long = "X".repeat(65536);
  if (field === "method") p.request("visit", undefined, long);
  else p.log("ok", undefined, long);
  const log = await p.page.diagnostics();
  const value = field === "method" ? log?.network[0]?.method : log?.console[0]?.type;
  expect(value).toBe(long.slice(0, 32));
});

test("a full history of long methods remains readable through the pipe", async () => {
  const p = await pipe();
  const method = "X".repeat(170000);
  for (let i = 0; i < 100; i++) p.request(String(i), undefined, method);
  expect((await p.page.diagnostics())?.network).toHaveLength(100);
});
