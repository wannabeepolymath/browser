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
import { preview } from "./hosted/preview";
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

test("hosted tab details redact private fields before clipping and crossing the pipe", async () => {
  const { window, page, replies } = await pipe();
  const bytes: Buffer[] = [];
  replies.on("data", (chunk) => bytes.push(chunk));
  Object.assign(window.webContents, {
    getURL: () => `${url}?note=private&${"x".repeat(2100)}`,
    getTitle: () => `Cart private ${"y".repeat(300)}`,
  });
  Object.assign(window.elements, { secrets: async () => ["private"] });
  expect(await page.metadata?.(0)).toEqual({
    url: `${url}?note=…&`.padEnd(2048, "x"),
    title: "Cart … ".padEnd(256, "y"),
  });
  const wire = Buffer.concat(bytes).toString();
  expect(wire).toContain("Cart …");
  expect(wire).not.toContain("private");
});

async function buttonFixture(selectId?: number) {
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
  Object.assign(wc.debugger, {
    async sendCommand(method: string, args: { backendNodeId: number }) {
      if (method === "DOM.describeNode" && selectId)
        return { node: { localName: args.backendNodeId === selectId ? "select" : "div" } };
      return replies[method];
    },
  });
  const elements = observations(wc as unknown as WebContents);
  return { window, emit, elements, wc, replies };
}

test("hosted snapshots show fixed field and playback states before the ref", async () => {
  const { replies, elements } = await buttonFixture();
  for (const [role, tag, state] of [
    ["textbox", "input", ""],
    ["textbox", "input", "filled"],
    ["Audio", "audio", "playing muted"],
    ["Video", "video", "paused"],
  ] as const) {
    const node = {
      backendDOMNodeId: 2,
      role: { value: role },
      name: { value: "Sample" },
      value: { value: role === "textbox" && state ? "Ω雪" : "" },
    };
    replies["Accessibility.getFullAXTree"] = { nodes: [node] };
    replies["Runtime.callFunctionOn"] = {
      result: { value: JSON.stringify({ tag, testId: null, state }) },
    };
    const view = await elements.snapshot();
    const line = [role, "Sample", state].filter(Boolean).join(" ");
    expect(view.text).toBe(`${line} [ref=${view.elements[0]?.ref}]\n`);
    expect(JSON.stringify(view)).not.toMatch(/[Ω雪]/);
  }
});

test("hosted native selects list only option and group labels, keeping typed text private", async () => {
  const { replies, elements } = await buttonFixture(2);
  const ax = (id: number, role: string, name: string, ...children: number[]) => ({
    nodeId: String(id),
    backendDOMNodeId: id,
    role: { value: role },
    name: { value: name },
    childIds: children.map(String),
    value: { value: "typed value" },
  });
  const flag = (name: string) => ({ properties: [{ name, value: { value: true } }] });
  replies["Runtime.evaluate"] = { result: { value: '["private-copy"]' } };
  const snapshot = async (...nodes: object[]) => {
    replies["Accessibility.getFullAXTree"] = { nodes };
    return (await elements.snapshot()).text.replace(/ \[ref=[^\]]+\]/g, "");
  };
  expect(
    await snapshot(
      ax(1, "RootWebArea", "", 3, 2, 4, 5, 6),
      { ...ax(2, "combobox", "Workshop", 7), ...flag("disabled") },
      ax(3, "textbox", "Name", 8),
      ax(4, "textbox", "Notes", 8),
      ax(5, "combobox", "Search", 8, 9),
      { ...ax(6, "listbox", "Custom", 10), value: undefined },
      ax(7, "MenuListPopup", "", 11, 12),
      ax(8, "StaticText", "typed value"),
      ax(9, "option", "Suggestion"),
      { ...ax(10, "option", "Custom choice"), value: undefined },
      { ...ax(11, "option", "Choose"), ...flag("selected") },
      ax(12, "group", "Morning", 15),
      { ...ax(15, "none", "", 13, 14), ignored: true },
      ax(13, "option", "Birds private-copy"),
      ax(14, "option", "Plants"),
    ),
  ).toBe(
    "textbox Name\ncombobox Workshop disabled\n option Choose selected\n group Morning\n  option Birds …\n  option Plants\ntextbox Notes\ncombobox Search\nlistbox Custom\noption Custom choice\n",
  );
  for (const count of [50, 51]) {
    const ids = Array.from({ length: count }, (_, i) => i + 10);
    const text = await snapshot(
      ax(2, "listbox", "Multiple", 3),
      { ...ax(3, "none", "", ...ids), ignored: true },
      ...ids.map((id) =>
        ax(id, "option", id === 10 ? `${"x".repeat(98)}private-copyEnd` : String(id)),
      ),
    );
    expect(text.match(/^ option /gm)).toHaveLength(50);
    expect(text).toMatch(/^ option x{98}…E$/m);
    expect(text.includes("typed value")).toBe(false);
    expect(text.split(" option 59\n")[1]).toBe(count === 51 ? " and 1 more options\n" : "");
  }
});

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

test("hosted actions mark only successful watched targets and return no coordinates", async () => {
  const { wc, elements, replies } = await buttonFixture();
  const contents = wc as unknown as WebContents;
  Object.assign(wc, { isLoading: () => false });
  replies["DOM.getContentQuads"] = { quads: [[10, 20, 40, 20, 40, 80, 10, 80]] };
  const { act, pointer } = actions(contents, elements, async () => true);
  const [button] = (await elements.snapshot()).elements;
  if (!button) throw Error("missing button");
  const { ref } = button;
  let reads = 0;
  elements.call = async (_, __, value) => {
    if (value !== "center") return true;
    reads++;
    return "[34,56]";
  };
  const steps = [
    { kind: "hover", ref },
    { kind: "fill", ref, value: "Ada" },
    { kind: "type", ref, text: " Lovelace" },
    { kind: "select", ref, value: "birds" },
    { kind: "press", ref, key: "Backspace" },
    { kind: "scroll", ref, x: 0, y: 5 },
  ] as const;
  const points: number[][] = [];
  for (const step of steps) expect(await act(step)).toBeUndefined();
  expect(reads).toBe(0);
  const options = { width: 640, height: 480, quality: 70 };
  const stop = await preview(
    contents,
    { ...options, onPointer: (...p) => points.push(p) },
    () => false,
    () => {},
  );
  try {
    await pointer(ref, false).hover();
    expect(points).toEqual([]);
    for (const step of steps) expect(await act(step)).toBeUndefined();
    expect(points).toEqual([[25, 50], ...Array(4).fill([34, 56])]);
    elements.call = async (_, __, key) => (key === "center" ? null : true);
    await act(steps[3]);
    elements.call = async () => false;
    await expect(act(steps[1])).rejects.toMatchObject({ code: "denied" });
    expect(reads).toBe(4);
    expect(points).toHaveLength(5);
  } finally {
    await stop();
  }
});

test("only a direct non-form click carries its popup through the activation reply", async () => {
  const { window, page } = await pipe();
  for (const kind of ["click", "submit", "form"]) {
    const facts = { url, details: "click", submits: kind === "form" };
    Object.assign(window.elements, {
      main: () => ({ executionContextId: 3 }),
      consume: () => (kind === "submit" ? { ref: "bound", facts } : { facts }),
    });
    Object.assign(window, {
      capturePopup: (id: number) => () => `${url}${id}`,
      driver: {
        clickTarget: async () => facts,
        pointer: () => ({
          async hover() {},
          inspect: async () => facts,
          dispatch: async (before: () => void) => before(),
        }),
      },
    });
    const scope = { signal: new AbortController().signal, defer() {}, check() {}, popup: "" };
    expect(await page.activate(0, "r", undefined, undefined, scope)).toBeNull();
    expect(scope.popup).toBe(kind === "click" ? `${url}3` : "");
  }
});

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
    details: '["Send","digest1"]',
  };
  let stored: unknown;
  let current = facts;
  let presses = 0;
  Object.assign(window.elements, {
    main() {},
    call: async (_: unknown, fn: string, key: string, _ref: string, check: () => void) => {
      check();
      return fn.includes("dragPoint") && key === "drag" ? "[51,61]" : true;
    },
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
          return { x: 22, y: 31 };
        },
      }),
    },
  });
  const wc = window.webContents as unknown as WebContents;
  Object.assign(window, {
    preview: (options: Parameters<typeof preview>[1], handler: Parameters<typeof preview>[3]) =>
      preview(wc, options, () => false, handler),
  });
  const points: number[][] = [];
  const onPointer = (x: number, y: number) => points.push([x, y]);
  const stop = await page.preview({ width: 640, height: 480, quality: 70, onPointer }, () => {});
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
  const drag = { kind: "drag", from: "start", to: "send" } as const;
  await page.inspectClick(0, drag);
  await page.activate(0, drag);
  expect(points).toHaveLength(2);
  expect(points[0]).toEqual([22, 31]);
  expect(points[1]).toEqual([51, 61]);
  await stop();
  expect(JSON.stringify(await page.diagnostics())).not.toContain("pointer");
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

// Commands 3/4 initialize the isolated helper and read the body. Commands 7/8
// initialize it again and collect private values. At 5/6 both halves succeed.
const missing = "Cannot find context with specified id";
async function reading(at: number[], onChange?: () => void, same = false) {
  const p = await pipe();
  const { window, emit } = p.prepare();
  const wc = Object.assign(window.webContents, { getURL: () => url, getTitle: () => "" });
  const retries: string[] = [];
  wc.on("browzer-read-retry", (kind) => retries.push(kind));
  let command = 0;
  let effects = 0;
  let doc = 1;
  const replace = () => {
    doc++;
    emit(same ? "Page.navigatedWithinDocument" : "Page.frameNavigated", { frame: { id: "main" } });
    onChange?.();
  };
  Object.assign(wc.debugger, {
    async sendCommand(method: string, args: { contextId: number; expression: string }) {
      if (method.startsWith("Network.")) return;
      if (at.includes(++command)) replace();
      const body = doc === 1 ? "review human-edit" : "confirmed fresh-edit";
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: doc };
      if (method === "Accessibility.getFullAXTree")
        return { nodes: [{ role: { value: "StaticText" }, name: { value: body } }] };
      if (method === "DOM.getDocument") return { root: { backendNodeId: 1 } };
      if (method !== "Runtime.evaluate") throw Error(method);
      if (args.contextId !== doc) throw Error(missing);
      if (at.includes(-command)) replace(); // Commit after evaluation, before response delivery.
      if (args.expression.includes('"private"'))
        return { result: { value: JSON.stringify([doc === 1 ? "human-edit" : "fresh-edit"]) } };
      return { result: { value: args.expression.includes('"tables"') ? '{"tables":[]}' : body } };
    },
  });
  const elements = observations(wc as unknown as WebContents);
  Object.assign(window, {
    elements,
    snapshot: window.control.agent(elements.snapshot, "read"),
    driver: {
      async act(_: unknown, effect: () => void) {
        effect();
        effects++;
      },
    },
  });
  const direct = (check?: () => void) => hostedDriver("", {}).openPage(() => {}, check);
  return {
    client: p.client,
    direct,
    control: window.control,
    counts: () => [command, effects],
    retries,
  };
}

for (const [kind, at] of [
  ["wait", 3],
  ["wait", 4],
  ["wait", 7],
  ["wait", 8],
  ["text", 4],
  ["text", 5],
  ["text", 6],
  ["snapshot", 5],
  ["snapshot", -5],
  ["observe", 5],
  ["table", 4],
  ["table", 6],
] as const) {
  test(`hosted ${kind} restarts the entire read on document replacement at command ${at}`, async () => {
    const p = await reading([at]);
    const agent = { id: "a" };
    const session = await Runtime.createSession(new Scheduler(), p.client, agent);
    try {
      const tab = { tabId: await session.open(), generation: 0 };
      const request =
        kind === "observe"
          ? { action: { kind: "scroll", x: 0, y: 1 }, observe: "snapshot" }
          : { action: kind === "wait" ? { kind, text: "confirmed" } : { kind } };
      const result = await session.run(agent, { ...tab, ...request });
      const snapshot = { text: "text confirmed …\n" };
      if (kind === "text") expect(result).toBe("confirmed …");
      if (kind === "table") expect(result).toEqual({ tables: [] });
      if (kind === "wait") expect(result).toEqual({ met: true });
      if (kind === "snapshot") expect(result).toMatchObject(snapshot);
      if (kind === "observe") expect(result).toMatchObject({ observation: snapshot });
      expect(p.counts()[1]).toBe(kind === "observe" ? 1 : 0);
      const read = kind === "wait" ? "text" : kind === "observe" ? "snapshot" : kind;
      expect(p.retries).toEqual(process.env.BROWZER_SMOKE_DIR ? [read] : []);
    } finally {
      await session.close();
    }
  });
}

test("one stable read masks the original human edit and never retries", async () => {
  const p = await reading([]);
  expect(await (await p.direct()).execute(0, { kind: "text" })).toBe("review …");
  expect(p.counts()).toEqual([8, 0]);
});

test("a second replacement between body and redaction cannot leak a mixed result", async () => {
  const p = await reading([3, 8]);
  await expect((await p.direct()).execute(0, { kind: "text" })).rejects.toMatchObject({
    code: "stale",
  });
  expect(p.counts()).toEqual([11, 0]);
});

for (const [reason, message] of Object.entries({
  twice: missing,
  other: `${missing} (other)`,
  abort: "abort",
  transfer: "Ownership changed",
  pending: "stop",
  allowed: "stop",
  same: missing,
  object: missing,
})) {
  test(`hosted read stops on ${reason}`, async () => {
    const cancel = new AbortController();
    const p = await reading(
      [3, 6],
      () => {
        if (reason === "transfer") p.control.transferAgent();
        if (reason === "abort") cancel.abort(Error("abort"));
        if (reason === "other") throw Error(message);
        if (reason === "object") throw { message: missing };
      },
      reason === "same",
    );
    const stop = () => {
      throw Error("stop");
    };
    const page = await p.direct(reason === "pending" ? stop : undefined);
    const read = page.execute(
      0,
      { kind: "text" },
      reason === "allowed" ? stop : undefined,
      undefined,
      cancel.signal,
    );
    await expect(read).rejects.toThrow(message);
    expect(p.counts()[0]).toBe(reason === "twice" ? 6 : 3);
  });
}
