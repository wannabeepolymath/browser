import { expect, test } from "bun:test";
import type { WebContents } from "electron";
import { actions } from "./actions";
import { observations } from "./observe";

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
