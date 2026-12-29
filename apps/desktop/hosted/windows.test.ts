import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { driverEndpoint } from "./endpoint";

const original = { default: require("electron") };
afterAll(() => { mock.module("electron", () => original); });
const noop = () => {};
const construct = mock(() => { throw Error("native"); });
const partition = { webRequest: { onBeforeRequest: noop, onHeadersReceived: noop } };
mock.module("electron", () => ({
  BrowserWindow: class { constructor() { construct(); } },
  session: { fromPartition: () => new Proxy(partition, { get: (p, k) => Reflect.get(p, k) ?? noop }) },
}));
const { creationQueue } = await import("./windows");

function setup() {
  const ticks: (() => void)[] = [];
  const queue = creationQueue((next) => ticks.push(next));
  const seen: number[] = [];
  const open = (id: number, signal = new AbortController().signal) =>
    queue(signal, () => seen.push(id));
  return { open, advance: () => ticks.shift()?.(), seen, queue };
}

test("the first window starts immediately and each gap admits one in order", async () => {
  const { open, advance, seen } = setup();
  const all = Promise.all([open(1), open(2), open(3)]);
  expect(seen).toEqual([1]);
  advance();
  expect(seen).toEqual([1, 2]);
  advance();
  expect(await all).toEqual([1, 2, 3]);
  advance();
  expect(await open(4)).toBe(4);
});

test("aborts skip a queued window without taking a turn or delaying the next", async () => {
  const { open, advance, seen } = setup();
  const stop = new AbortController();
  await open(1);
  const cancelled = open(2, stop.signal);
  const next = open(3);
  stop.abort(Error("closed"));
  await expect(cancelled).rejects.toThrow("closed");
  await expect(open(4, stop.signal)).rejects.toThrow("closed");
  advance();
  expect(await next).toBe(2);
  expect(seen).toEqual([1, 3]);
});

test("a constructor throwing still yields the main thread before the next turn", async () => {
  const { open, advance, seen, queue } = setup();
  await expect(queue(new AbortController().signal, () => { throw Error("failed"); })).rejects.toThrow("failed");
  const next = open(1);
  expect(seen).toEqual([]);
  advance();
  expect(await next).toBe(1);
});

test("direct and piped opens share a queue and cancelled pages never reach Electron", async () => {
  const { hostedDriver } = await import("./driver");
  const direct = hostedDriver(join(tmpdir(), crypto.randomUUID()), {});
  const endpoint = driverEndpoint(new PassThrough(), noop, hostedDriver);
  const base = { v: 1, sessionId: "test", generation: 0 } as const;
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(() => 0 as never);
  try {
    await expect(direct.openPage(noop)).rejects.toThrow("native");
    const closed = direct.openPage(noop);
    endpoint.receive({ ...base, op: "openSession", id: "s", options: {} });
    for (const id of ["cancel", "close", "control", "keep"])
      endpoint.receive({ ...base, op: "openPage", id, pageId: id });
    endpoint.receive({ v: 1, op: "cancel", id: "cancel" });
    endpoint.receive({ ...base, op: "closePage", id: "c", pageId: "close" });
    endpoint.receive({ ...base, op: "setControl", generation: 1, human: true, id: "t", pageId: "control" });
    endpoint.receive({ ...base, op: "closePage", sessionId: "other", id: "x", pageId: "keep" });
    endpoint.receive({ ...base, op: "setControl", human: true, id: "y", pageId: "keep" });
    endpoint.receive({ ...base, op: "closePage", generation: 1, id: "z", pageId: "keep" });
    endpoint.receive({ ...base, op: "setControl", generation: 1, human: false, id: "n", pageId: "keep" });
    await Promise.all([direct.close(), expect(closed).rejects.toThrow("Hosted session closed")]);
    expect(construct).toHaveBeenCalledTimes(1);
    timers.mock.calls[0]?.[0]();
    timers.mock.calls[1]?.[0]();
    expect(construct).toHaveBeenCalledTimes(2);
  } finally {
    timers.mockRestore();
    await Promise.all([direct.close(), endpoint.close()]);
  }
});
