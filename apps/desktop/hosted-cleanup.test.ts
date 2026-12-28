import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as files from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as clipboard from "./hosted/clipboard";

const clearData = mock(async () => {});
const noop = () => {};
const partition = {
  clearData,
  on: noop,
  webRequest: { onBeforeRequest: noop, onHeadersReceived: noop },
  setPermissionCheckHandler: noop,
  setPermissionRequestHandler: noop,
  setDevicePermissionHandler: noop,
  setDisplayMediaRequestHandler: noop,
  setDownloadPath: noop,
};
const original = { default: require("electron") };
afterAll(() => {
  mock.module("electron", () => original);
});
mock.module("electron", () => ({
  BrowserWindow: class {},
  session: { fromPartition: () => partition },
}));
const { createHostedSession } = await import("./hosted/windows");
afterEach(() => {
  mock.restore();
  clearData.mockClear();
});
function setup() {
  spyOn(fs, "mkdirSync").mockImplementation(() => undefined);
  const remove = spyOn(files, "rm").mockResolvedValue(undefined);
  const clear = spyOn(clipboard, "clearClipboard");
  const host = createHostedSession(join(tmpdir(), `browzer-sim-${crypto.randomUUID()}`));
  return { host, remove, clear };
}

test("concurrent destroy waits for one directory removal and one partition clear", async () => {
  const { host, remove } = setup();
  const gate = Promise.withResolvers<void>();
  remove.mockReturnValueOnce(gate.promise);
  const first = host.destroy();
  await Bun.sleep(0);
  const second = host.destroy();
  await Bun.sleep(0);
  expect(Bun.peek.status(second)).toBe("pending");
  gate.resolve();
  await Promise.all([first, second]);
  expect([clearData.mock.calls.length, remove.mock.calls.length]).toEqual([1, 1]);
  expect(second).toBe(first);
});
test("failed removal still clears session and can be retried", async () => {
  const { host, remove, clear } = setup();
  const error = Error("filesystem error");
  remove.mockRejectedValueOnce(error);
  await expect(host.destroy()).rejects.toBe(error);
  const afterFailure = [clear.mock.calls.length, clearData.mock.calls.length];
  await host.destroy();
  expect([...afterFailure, remove.mock.calls.length, clearData.mock.calls.length]).toEqual([
    1, 1, 2, 1,
  ]);
});
test("single destroy finishes cleanup once", async () => {
  const { host, remove, clear } = setup();
  await host.destroy();
  expect([remove.mock.calls.length, clear.mock.calls.length, clearData.mock.calls.length]).toEqual([
    1, 1, 1,
  ]);
});
