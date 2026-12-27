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
