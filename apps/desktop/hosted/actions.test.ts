import { expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { runInNewContext } from "node:vm";
import type { WebContents } from "electron";
import { actionTimeout } from "../../../packages/browser-runtime/containment";
import { actions } from "./actions";
import { observations } from "./observe";

function pointerFixture(mouse?: (type: string) => void) {
  const moves: string[] = [];
  const wc = {
    on() {},
    off() {},
    isLoading: () => false,
    debugger: {
      on() {},
      off() {},
      async sendCommand(name: string, params: { type: string; expression?: string }) {
        if (params.expression?.includes("setTimeout")) moves.push("grace");
        if (name === "Input.dispatchMouseEvent") mouse?.(params.type);
        if (name === "DOM.getContentQuads") return { quads: [[0, 0, 20, 0, 20, 20, 0, 20]] };
        moves.push(name);
      },
    },
  } as unknown as WebContents;
  const elements = observations(wc);
  elements.current = () => ({
    backendNodeId: 1,
    executionContextId: 1,
    frameId: "f",
    session: undefined,
  });
  elements.resolve = async () =>
    ({ destination: "https://shop.test" }) as Awaited<ReturnType<typeof elements.resolve>>;
  const { pointer, act } = actions(wc, elements, async () => true);
  return { elements, moves, pointer, act, wc };
}

test("a hosted click without requests skips the response grace step", async () => {
  const { elements, pointer, moves } = pointerFixture();
  elements.call = async () => true;
  const click = pointer("r", false);
  await click.hover();
  await click.dispatch();
  await Bun.sleep(0);
  expect(moves).not.toContain("grace");
});

test("only a successful hosted fill records the field for validation", async () => {
  const { elements, act } = pointerFixture();
  const document = {};
  class Input {
    ownerDocument = document;
    isConnected = true;
    matches = () => false;
    closest = () => null;
    checkVisibility = () => true;
    focus() {}
    select() {}
  }
  const field = new Input();
  Object.assign(document, { activeElement: field });
  const recorded: Input[] = [];
  const browzer = {
    query(el: Input, key: string) {
      if (key === "filled") recorded.push(el);
      return key === "paste:Ada";
    },
  };
  elements.call = async (_, fn, action) =>
    runInNewContext(`(${fn})`, { document, browzer, HTMLInputElement: Input }).call(field, action);
  const ref = "name";
  await act({ kind: "type", ref, text: "Ada" });
  await expect(act({ kind: "fill", ref, value: "failed" })).rejects.toMatchObject({
    code: "denied",
  });
  expect(recorded).toEqual([]);
  await act({ kind: "fill", ref, value: "Ada" });
  expect(recorded).toEqual([field]);
});

test("cancelling a stalled hosted hit check stops the wait and late replies cannot move the pointer", async () => {
  const hit = Promise.withResolvers<boolean>();
  let cancelled = false;
  const { elements, pointer, moves } = pointerFixture();
  let calls = 0;
  elements.call = async () => (++calls === 1 ? true : hit.promise);
  const input = pointer("r", false, () => {
    if (cancelled) throw Error("cancelled");
  });
  const waiting = input.hover().catch((error) => error);
  await Bun.sleep(10);
  expect(calls).toBe(2);
  cancelled = true;
  const result = await Promise.race([waiting, Bun.sleep(400)]);
  cancelled = false;
  hit.resolve(false);
  await Bun.sleep(100);
  expect(result).toMatchObject({ message: "cancelled" });
  expect(calls).toBe(2);
  expect(moves).toEqual([]);
});

test("hover never retries, and a click never retries a cover that appeared after hover", async () => {
  const { elements, pointer } = pointerFixture();
  const denied = { code: "denied" };
  let calls = 0;
  elements.call = async () => ++calls > 1;
  await expect(pointer("r", false, undefined, "hover").hover()).rejects.toMatchObject(denied);
  expect(calls).toBe(1);
  const click = pointer("r", false);
  await expect(click.dispatch()).rejects.toMatchObject(denied);
  await click.hover();
  calls = 0;
  await expect(click.inspect()).rejects.toMatchObject(denied);
  expect(calls).toBe(1);
});

test("the same deadline covers readiness, hover and the final press check", async () => {
  const { elements, pointer, moves } = pointerFixture();
  const clock = spyOn(performance, "now").mockReturnValue(0);
  try {
    const click = pointer("r", false);
    elements.call = async () => true;
    clock.mockReturnValue(4999);
    await click.hover();
    await click.inspect();
    clock.mockReturnValue(5000);
    await expect(click.dispatch()).rejects.toMatchObject({ code: "denied" });
    expect(moves).toEqual(["Input.dispatchMouseEvent"]);
    const late = pointer("r", false);
    elements.call = async () => {
      clock.mockReturnValue(10001);
      return true;
    };
    await expect(late.hover()).rejects.toMatchObject({ code: "denied" });
    expect(moves).toHaveLength(1);
  } finally {
    clock.mockRestore();
  }
});

test("a click waits for enablement and coverage before moving the pointer once", async () => {
  const { elements, pointer, moves } = pointerFixture();
  const probes = [false, true, false, true, true];
  elements.call = async () => probes.shift() ?? true;
  await pointer("r", false).hover();
  expect(probes).toEqual([]);
  expect(moves).toEqual(["Input.dispatchMouseEvent"]);
});

test("unknown references never dispatch input; valid navigation uses the existing policy", async () => {
  const sent: string[] = [];
  const wc = {
    debugger: { on() {}, sendCommand: async (name: string) => sent.push(name) },
    loadURL: async (url: string) => {
      sent.push(url);
    },
  } as unknown as WebContents;
  const { act } = actions(wc, observations(wc), async (url) => url.origin === "http://localhost");
  const ref = "missing";
  for (const action of [
    { kind: "click", ref },
    { kind: "hover", ref },
    { kind: "fill", ref, value: "a" },
    { kind: "press", ref, key: "Enter" },
    { kind: "type", ref, text: "a" },
    { kind: "select", ref, value: "a" },
    { kind: "scroll", ref, x: 0, y: 5 },
  ] as const)
    await expect(act(action)).rejects.toMatchObject({ code: "stale" });
  await expect(act({ kind: "goto", url: "http://127.0.0.1/" })).rejects.toMatchObject({
    code: "denied",
  });
  expect(sent).toEqual([]);
  await act({ kind: "goto", url: "http://localhost/" });
  expect(sent).toEqual(["http://localhost/"]);
});

function areaFixture(resolved: () => void) {
  let clicks = 0;
  const wc = {
    on() {},
    off() {},
    isLoading: () => false,
    debugger: {
      on() {},
      off() {},
      async sendCommand(name: string) {
        if (name === "DOM.resolveNode") {
          resolved();
          return { object: { objectId: "area" } };
        }
        if (name === "Runtime.callFunctionOn") clicks++;
        return { result: { value: true } };
      },
    },
  } as unknown as WebContents;
  const elements = observations(wc);
  const call = elements.call;
  // Use a fixed already-inspected target. Keep the real asynchronous node resolution.
  elements.current = () => ({
    backendNodeId: 1,
    executionContextId: 1,
    frameId: "f",
    session: undefined,
  });
  elements.call = (node, fn, value, _ref, check) => call(node, fn, value, undefined, check);
  const area = actions(wc, elements, async () => true).pointer("r", true);
  return { area, clicks: () => clicks };
}

test("image-map activation checks cancellation after resolving the area", async () => {
  let cancelled = false;
  const { area, clicks } = areaFixture(() => {
    cancelled = true;
  });
  await expect(
    area.dispatch(() => {
      if (cancelled) throw Error("cancelled");
    }),
  ).rejects.toThrow("cancelled");
  expect(clicks()).toBe(0);
  await area.dispatch();
  expect(clicks()).toBe(1);
});

for (const late of [false, true]) {
  test(`hosted press deadline: image-map resolution ${late ? "after" : "before"} expiry`, async () => {
    const clock = spyOn(performance, "now").mockReturnValue(0);
    try {
      const { area, clicks } = areaFixture(() =>
        clock.mockReturnValue(actionTimeout + (late ? 1 : -1)),
      );
      let committed = false;
      const result = await area
        .dispatch(() => {
          committed = true;
        })
        .catch((error) => error.code);
      expect({ result, committed, clicks: clicks() }).toEqual({
        result: late ? "denied" : undefined,
        committed: !late,
        clicks: late ? 0 : 1,
      });
    } finally {
      clock.mockRestore();
    }
  });
}

test("hosted press deadline: expiry after press still allows release", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(0);
  try {
    const events: string[] = [];
    const { elements, pointer } = pointerFixture((type) => {
      events.push(type);
      if (type === "mousePressed") clock.mockReturnValue(actionTimeout + 1);
    });
    elements.call = async () => true;
    const click = pointer("r", false);
    await click.hover();
    await click.inspect();
    await click.dispatch();
    expect(events).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
  } finally {
    clock.mockRestore();
  }
});

test("hosted idle clicks use the existing dispatch frame once", async () => {
  const { elements, wc } = pointerFixture();
  const send = wc.debugger.sendCommand;
  let frames = 0;
  wc.debugger.sendCommand = (name, params, session) => {
    if (name !== "Runtime.evaluate") return send(name, params, session);
    frames++;
    return new Promise(() => {});
  };
  elements.call = async () => true;
  const click = actions(wc, elements, async () => true).pointer("r", false);
  await click.hover();
  const done = click.dispatch().then(() => true);
  expect(await Promise.race([done, Bun.sleep(500)])).toBe(true);
  expect(frames).toBe(1);
});

test("overlapping hosted click and scroll share temporary Network until both finish", async () => {
  const events = new EventEmitter();
  const start = (requestId: string) =>
    events.emit("message", {}, "Network.requestWillBeSent", { requestId, type: "Fetch" });
  const { wc, elements, moves } = pointerFixture(type => {
    if (type === "mouseReleased") start("click");
  });
  Object.assign(wc, { isDestroyed: () => false, debugger: Object.assign(events, {
    sendCommand: wc.debugger.sendCommand,
  }) });
  elements.call = async (_node, _fn, action, _ref, before) => {
    before?.();
    if ((action as { kind: string }).kind === "scroll") start("scroll");
    return true;
  };
  const driver = actions(wc, elements, async () => true);
  const click = driver.pointer("r", false);
  await click.hover();
  await click.dispatch(undefined, () => true);
  await driver.act({ kind: "scroll", ref: "r", x: 0, y: 20 }, undefined, () => true);
  const read = driver.settledRead()?.then(() => "ready");
  events.emit("message", {}, "Network.loadingFinished", { requestId: "scroll" });
  const early = await Promise.race([read, Bun.sleep(20)]);
  const network = () => moves.filter(m => m.startsWith("Network."));
  const during = network();
  events.emit("message", {}, "Network.loadingFinished", { requestId: "click" });
  expect(early).toBeUndefined();
  expect(during).toEqual(["Network.enable"]);
  expect(await read).toBe("ready");
  expect(network()).toEqual(["Network.enable", "Network.disable"]);

  // A real navigation retires all prior waits, even if Chromium never sends loadingFailed.
  await driver.act({ kind: "scroll", ref: "r", x: 0, y: 20 }, undefined, () => true);
  wc.loadURL = async () => {};
  await driver.act({ kind: "goto", url: "http://127.0.0.1/" }, undefined, () => true);
  await Promise.race([driver.settledRead(), Bun.sleep(200)]);
  expect(driver.settledRead()).toBeUndefined();
  expect(moves.at(-1)).toBe("Network.disable");
});

test("private clicks, navigation and scroll borrow Network only when diagnostics have stopped", async () => {
  const original = { default: require("electron") };
  mock.module("electron", () => ({ BrowserWindow: class {}, session: {} }));
  const windows = await import("./windows");
  const { hostedDriver } = await import("./driver");
  const { wc, elements, moves } = pointerFixture();
  Object.assign(wc, { once() {}, isDestroyed: () => false, async loadURL() {} });
  const driver = actions(wc, elements, async () => true);
  const facts = { destination: "https://shop.test", details: undefined };
  Object.assign(elements, { main: elements.current, consume: () => ({ facts }) });
  elements.call = async (_node, _fn, _value, _ref, before) => {
    before?.();
    return true;
  };
  const control = { human: () => false, owner: () => ({ generation: 0 }), agent: (fn: unknown) => fn };
  const create = spyOn(windows, "createHostedSession").mockReturnValue({
    openPage: async () => ({ webContents: wc, driver, control, elements }),
  } as unknown as ReturnType<typeof windows.createHostedSession>);
  try {
    const session = hostedDriver("", {});
    const page = await session.openPage(() => {});
    const commands = async (p: typeof page) => {
      moves.length = 0;
      await p.activate(0, "r");
      await driver.settledRead();
      await p.execute(0, { kind: "goto", url: "https://shop.test/" });
      await driver.settledRead();
      await p.execute(0, { kind: "scroll", ref: "r", x: 0, y: 100 });
      await driver.settledRead();
      return moves.filter(m => m.startsWith("Network."));
    };
    const active = await commands(page);
    await session.stopDiagnostics();
    const stopped = await commands(page);
    const later = await commands(await session.openPage(() => {}));
    const borrowed = Array(3).fill(["Network.enable", "Network.disable"]).flat();
    expect({ active, stopped, later }).toEqual({ active: [], stopped: borrowed, later: borrowed });
    wc.loadURL = async () => { throw Error("cancelled"); };
    await expect(page.execute(0, { kind: "goto", url: "https://shop.test/" })).rejects.toThrow("cancelled");
    expect(driver.settledRead()).toBeUndefined();
    expect(moves.at(-1)).toBe("Network.disable");
  } finally {
    create.mockRestore();
    mock.module("electron", () => original);
  }
});
