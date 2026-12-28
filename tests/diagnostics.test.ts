import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { diagnostics } from "../packages/browser-runtime/diagnostics";
import { operations } from "../packages/protocol";

test("headless diagnostics keep history readable with long methods and console types", () => {
  const page = Object.assign(new EventEmitter(), {
    context: () => ({ newCDPSession: async (target: EventEmitter) => target }),
    send: async () => {},
  });
  const log = diagnostics(page as unknown as Parameters<typeof diagnostics>[0], () => true);
  const long = `${"X".repeat(32)}OVERFLOW`;
  for (const method of ["GET", long, "POST"]) {
    const request = {
      method: () => method,
      url: () => "https://shop.test/cart",
      failure: () => null,
      timing: () => ({ responseEnd: 12 }),
    };
    page.emit("request", request);
    page.emit("requestfinished", request);
  }
  for (const type of ["info", long])
    page.emit("console", { type: () => type, text: () => "ready" });
  const result = operations.diagnostics.output.parse(log.read());
  expect(result.network.map((entry) => entry.method)).toEqual(["GET", "X".repeat(32), "POST"]);
  expect(result.console).toEqual([
    { type: "info", text: "ready" },
    { type: "X".repeat(32), text: "ready" },
  ]);
});
