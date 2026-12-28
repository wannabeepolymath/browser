import { expect, spyOn, test } from "bun:test";
import type { WebContents } from "electron";
import { actions } from "./actions";
import { observations } from "./observe";

function pointerFixture() {
  const moves: string[] = [];
  const wc = {
    debugger: {
      on() {},
      async sendCommand(name: string) {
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
  return { elements, moves, pointer: actions(wc, elements, async () => true).pointer };
}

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

test("image-map activation checks cancellation after resolving the area", async () => {
  let cancelled = false;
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
          cancelled = true;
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
  await expect(
    area.dispatch(() => {
      if (cancelled) throw Error("cancelled");
    }),
  ).rejects.toThrow("cancelled");
  expect(clicks).toBe(0);
  await area.dispatch();
  expect(clicks).toBe(1);
});
