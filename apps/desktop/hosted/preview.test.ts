import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { preview } from "./preview";

function page() {
  const commands: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    async sendCommand(name: string) {
      commands.push(name);
    },
  });
  const wc = Object.assign(new EventEmitter(), {
    debugger: client,
    isDestroyed: () => false,
  }) as unknown as WebContents;
  return {
    wc,
    commands,
    frame: () =>
      client.emit("message", {}, "Page.screencastFrame", {
        data: "AQ==",
        sessionId: 2,
        metadata: { deviceWidth: 800, deviceHeight: 600, timestamp: 10 },
      }),
  };
}
const options = { width: 400, height: 300, quality: 60 };
test("preview priority, duplicates and slot cleanup across pages", async () => {
  const a = page(),
    b = page(),
    c = page();
  const start = (target: typeof a, priority: number, human = false) =>
    preview(
      target.wc,
      { ...options, priority },
      () => human,
      () => {},
    );
  const one = await start(a, 0, true);
  const two = await start(b, 2);
  try {
    await expect(start(a, 4)).rejects.toMatchObject({ code: "denied" });
    await expect(start(c, 1)).rejects.toMatchObject({ code: "denied" });
    const three = await start(c, 3);
    expect(b.commands).toContain("Page.stopScreencast");
    expect(a.commands).not.toContain("Page.stopScreencast");
    c.wc.emit("destroyed");
    await three();
    await (await start(b, 0))();
  } finally {
    await one();
    await two();
  }
});
test("preview waits for the consumer and rejects out-of-bounds options", async () => {
  const p = page();
  for (const change of [{ width: 4097 }, { height: 0 }, { quality: 101 }]) {
    await expect(
      preview(
        p.wc,
        { ...options, ...change },
        () => false,
        () => {},
      ),
    ).rejects.toMatchObject({ code: "invalid_request" });
  }
  const gate = Promise.withResolvers<void>();
  let n = 0;
  const stop = await preview(
    p.wc,
    options,
    () => false,
    async () => {
      n++;
      await gate.promise;
    },
  );
  p.frame();
  p.frame();
  expect(n).toBe(1);
  gate.resolve();
  await Bun.sleep(0);
  p.frame();
  expect(n).toBe(2);
  await stop();
  p.frame();
  expect(n).toBe(2);
});
