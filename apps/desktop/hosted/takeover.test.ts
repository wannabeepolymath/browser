import { expect, test } from "bun:test";
import type { WebContents } from "electron";
import { takeover } from "./takeover";

test("stale input, delayed handback and a failed release never admit an agent", async () => {
  const events: string[] = [];
  let fail = true;
  const gate = Promise.withResolvers<void>();
  const wc = {
    debugger: {
      async sendCommand(command: string, p: { type: string }) {
        if (command.startsWith("Input.")) events.push(p.type);
        if (p.type === "keyUp") {
          if (fail) throw Error("release failed");
          await gate.promise;
        }
      },
    },
  } as unknown as WebContents;
  const page = takeover(wc, {
    reset() {},
    async menu() {
      return [];
    },
    subframes: () => new Map<string, string>().keys(),
    async markInput() {},
  });
  const observe = page.agent(async () => events.push("snapshot"), "read");
  const { generation: old } = await page.takeover();
  const { generation } = await page.takeover();
  await expect(page.humanInput({ kind: "down", x: 1, y: 2 }, old)).rejects.toMatchObject({
    code: "stale",
  });
  expect(events).toEqual([]);
  await page.humanInput({ kind: "keyDown", key: "Shift" }, generation);
  await expect(page.handback(generation)).rejects.toThrow("release failed");
  await expect(observe()).rejects.toMatchObject({ code: "denied" });
  fail = false;
  const leaving = page.handback(generation);
  await expect(observe()).rejects.toMatchObject({ code: "denied" });
  const late = page.humanInput({ kind: "text", text: "late" }, generation);
  gate.resolve();
  await leaving;
  await expect(late).rejects.toMatchObject({ code: "stale" });
  await observe();
  expect(events).toEqual(["keyDown", "keyUp", "keyUp", "snapshot"]);
});

test("only current human input marks private fields, before dispatch", async () => {
  const calls: string[] = [];
  const wc = {
    debugger: {
      async sendCommand(command: string) {
        calls.push(command);
      },
    },
  } as unknown as WebContents;
  const page = takeover(wc, {
    reset() {},
    async menu() {
      return [];
    },
    subframes: () => new Map<string, string>().keys(),
    async markInput() {
      calls.push("mark");
    },
  });
  const { generation } = await page.takeover();
  calls.length = 0;
  await expect(
    page.humanInput({ kind: "paste", text: "old" }, generation - 1),
  ).rejects.toMatchObject({ code: "stale" });
  await page.humanInput({ kind: "paste", text: "new" }, generation);
  expect(calls).toEqual(["mark", "Input.insertText"]);
});
