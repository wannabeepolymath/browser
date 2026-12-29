import { afterAll, afterEach, expect, type Mock, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as files from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import type { Session, WebContents } from "electron";
import * as clipboard from "./hosted/clipboard";
import { ownerHandlers, type PageHandlers } from "./request-router";

const clearData = mock(async () => {});
const noop = () => {};
const partition = {
  clearData,
  on: (_event: string, _download: PageHandlers["download"]) => {},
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
  BrowserWindow: class {
    constructor(options: Electron.BrowserWindowConstructorOptions) {
      Object.assign(this.webContents, options.webPreferences);
    }
    webContents = Object.assign(new EventEmitter(), {
      debugger: Object.assign(new EventEmitter(), {
        attach: noop,
        isAttached: () => false,
        sendCommand: mock(async () => ({ frameTree: { frame: { id: 1 } } })),
      }),
      loadURL: noop,
      setWindowOpenHandler: mock(noop),
      isDestroyed: () => false,
    });
    isDestroyed = () => false;
    destroy = () => this.webContents.emit("destroyed");
  },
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

function networkCommands(wc: WebContents) {
  const send = wc.debugger.sendCommand as Mock<WebContents["debugger"]["sendCommand"]>;
  return send.mock.calls.filter(
    ([name]) => name.startsWith("Network.") || name === "Runtime.runIfWaitingForDebugger",
  );
}

test("a hosted native request needs a live trusted main-frame click in the matching isolated context", async () => {
  const { host } = setup();
  const { webContents: wc, capturePopup } = await host.openPage();
  const open = (wc.setWindowOpenHandler as Mock<WebContents["setWindowOpenHandler"]>).mock.calls.at(
    -1,
  )?.[0];
  const script = (
    wc.debugger.sendCommand as Mock<WebContents["debugger"]["sendCommand"]>
  ).mock.calls.find(
    ([method, params]) =>
      method === "Page.addScriptToEvaluateOnNewDocument" &&
      params &&
      Reflect.get(params, "worldName") === "browzer-observe",
  )?.[1];
  if (!open || !script) throw Error("Missing popup handler");
  const url = "https://example.org/news";
  const request = (details = {}) => {
    expect(open({ url, frameName: "_blank", ...details } as Electron.HandlerDetails)).toEqual({
      action: "deny",
    });
  };
  const bindings = new Map<string, (e: object) => void>();
  let expire = () => {};
  const signal = (payload: string, extra = {}, session = "", method = "Runtime.bindingCalled") => {
    const event = { name: "browzerPopupClick", executionContextId: 3, payload, ...extra };
    (wc.debugger as EventEmitter).emit("message", {}, method, event, session);
  };
  const window = {};
  const childListener = mock(noop);
  runInNewContext(Reflect.get(script, "source"), {
    window,
    top: {},
    addEventListener: childListener,
  });
  expect(childListener).not.toHaveBeenCalled();
  runInNewContext(Reflect.get(script, "source"), {
    window,
    top: window,
    browzerPopupClick: signal,
    setTimeout: (end: () => void) => {
      expire = end;
    },
    addEventListener: (name: string, fn: (e: object) => void) => bindings.set(name, fn),
  });
  const click = (isTrusted = true, button = 0) => bindings.get("click")?.({ isTrusted, button });
  click();
  request();
  for (const attempt of [
    () => click(false),
    () => click(true, 1),
    () => signal("click", { executionContextId: 4 }),
    () => signal("click", {}, "frame"),
    () => signal("click", { name: "other" }),
    () => signal("click", {}, "", "Runtime.consoleAPICalled"),
    () => {
      click();
      expire();
    },
    () => {
      click();
      bindings.get("submit")?.({});
    },
  ]) {
    const finish = capturePopup(3);
    attempt();
    request();
    expect(finish()).toBeUndefined();
  }
  for (const details of [{ frameName: "named" }, { postBody: {} }, { url: "data:,no" }, {}]) {
    const finish = capturePopup(3);
    click();
    request(details);
    request({ url: "https://example.org/second" });
    expect(finish()).toBe(Object.keys(details).length ? undefined : url);
  }
  await host.destroy();
});

function report() {
  return Object.assign(new EventEmitter(), {
    setSavePath: mock(noop),
    getFilename: () => "report.csv",
    getURL: () => "https://reports.example.org/export",
    getState: () => "progressing",
    getReceivedBytes: () => 42,
  });
}

test("dedicated hosts keep partition-wide denials and the private download path", async () => {
  const on = spyOn(partition, "on");
  const device = spyOn(partition, "setDevicePermissionHandler");
  const display = spyOn(partition, "setDisplayMediaRequestHandler");
  const path = spyOn(partition, "setDownloadPath");
  const { host } = setup();
  const { webContents } = await host.openPage();
  expect(webContents).toMatchObject({ session: partition });
  expect(Reflect.get(webContents, "disableBlinkFeatures")).not.toContain("WebUSB");
  expect(device).toHaveBeenCalledTimes(1);
  expect(display).toHaveBeenCalledTimes(1);
  expect(path).toHaveBeenCalledTimes(1);
  expect(networkCommands(webContents)).toEqual([]);
  const listener = on.mock.calls.find(([event]) => event === "will-download")?.[1];
  if (!listener) throw Error("Missing dedicated download handler");
  const item = report();
  listener({} as Electron.Event, item as unknown as Electron.DownloadItem, webContents);
  item.emit("done", {}, "completed");
  expect(item.setSavePath).toHaveBeenCalledWith(host.downloads[0]?.path);
  expect(host.downloads[0]).toMatchObject({ name: "report.csv", size: 42, state: "completed" });
  await host.destroy();
});

for (const first of ["hosted", "owner"]) {
  test(`shared pages keep separate handlers when ${first} installs first`, async () => {
    let check: PageHandlers["check"] = () => false;
    let request: PageHandlers["request"] = noop;
    let headers: PageHandlers["headers"] = noop;
    const events = new EventEmitter();
    let before: NonNullable<Parameters<Session["webRequest"]["onBeforeRequest"]>[0]> = noop;
    const shared = Object.assign(events, {
      ...partition,
      on: events.on,
      setDownloadPath: mock(noop),
      setDevicePermissionHandler: mock(noop),
      setDisplayMediaRequestHandler: mock(noop),
      setPermissionCheckHandler: mock((fn: typeof check) => {
        check = fn;
      }),
      setPermissionRequestHandler: mock((fn: typeof request) => {
        request = fn;
      }),
      webRequest: {
        onBeforeRequest: (fn: typeof before) => {
          before = fn;
        },
        onHeadersReceived: mock((fn: typeof headers) => {
          headers = fn;
        }),
      },
    });
    const ses = shared as unknown as Session;
    const owner = {} as WebContents;
    const download = mock(noop);
    const ownerHeaders = mock(noop);
    const install = () => {
      const handlers = ownerHandlers(ses);
      handlers.check = () => true;
      handlers.request = (_, __, done) => done(true);
      handlers.download = download;
      handlers.headers = ownerHeaders;
    };
    if (first === "owner") install();
    const registered = spyOn(clipboard, "registerClipboard");
    const create = () => createHostedSession(join(tmpdir(), crypto.randomUUID()), {}, ses);
    const a = create(),
      b = create();
    const agent = (await a.openPage()).webContents;
    const other = (await b.openPage()).webContents;
    if (first === "hosted") install();
    const clips = registered.mock.calls.map(([, clip]) => clip);
    expect(clips[0]).not.toBe(clips[1]);
    for (const clip of clips) clip.value = { origin: "https://meet.example.org", text: "private" };
    expect(agent.session).toBe(ses);
    expect(Reflect.get(agent, "additionalArguments") ?? []).not.toContain("--browzer-owner");
    expect(Reflect.get(agent, "disableBlinkFeatures")).toContain("WebUSB,WebHID,Serial");
    const respond = mock(noop);
    before(
      {
        resourceType: "mainFrame",
        url: "http://127.0.0.1/",
      } as Electron.OnBeforeRequestListenerDetails,
      respond,
    );
    expect(respond).toHaveBeenCalledWith({});
    for (const wc of [owner, agent, other, null]) {
      const allow = wc === owner || wc === null;
      const origin = "https://meet.example.org";
      expect(
        check(wc, "media", origin, {
          isMainFrame: true,
          mediaType: "video",
        } as Electron.PermissionCheckHandlerHandlerDetails),
      ).toBe(allow);
      const done = mock(noop);
      request(wc as WebContents, "media", done, {
        requestingUrl: origin,
        isMainFrame: true,
        mediaTypes: ["video"],
      });
      expect(done).toHaveBeenCalledWith(allow);
      const responseHeaders: Record<string, string[]> = { "Feature-Policy": ["camera *"] };
      headers(
        {
          webContents: wc as WebContents,
          resourceType: "mainFrame",
          responseHeaders,
        } as Electron.OnHeadersReceivedListenerDetails,
        noop,
      );
      expect(Object.hasOwn(responseHeaders, "Feature-Policy")).toBe(allow);
      expect(Object.hasOwn(responseHeaders, "Permissions-Policy")).toBe(!allow);
      if (!allow)
        expect(responseHeaders["Permissions-Policy"]?.[0]).toContain(
          "display-capture=(), hid=(), serial=(), usb=()",
        );
    }
    expect(ownerHeaders).toHaveBeenCalledTimes(2);
    for (const fn of [
      shared.setPermissionCheckHandler,
      shared.setPermissionRequestHandler,
      shared.webRequest.onHeadersReceived,
    ])
      expect(fn).toHaveBeenCalledTimes(1);
    for (const fn of [
      shared.setDevicePermissionHandler,
      shared.setDisplayMediaRequestHandler,
      shared.setDownloadPath,
    ])
      expect(fn).not.toHaveBeenCalled();
    const start = (wc: WebContents) => {
      const item = Object.assign(new EventEmitter(), {
        setSavePath: mock(noop),
        getURL: () => "https://meet.example.org/file",
        getFilename: () => "slides.pdf",
        getState: () => "progressing",
        getReceivedBytes: () => 0,
        cancel: mock(() => {
          item.emit("done", {}, "cancelled");
        }),
      });
      events.emit("will-download", {}, item, wc);
      return item;
    };
    const real = start(owner),
      left = start(agent),
      right = start(other);
    expect(download).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledWith({}, real, owner);
    expect(real.setSavePath).not.toHaveBeenCalled();
    expect(left.setSavePath).toHaveBeenCalledWith(a.downloads[0]?.path);
    expect(right.setSavePath).toHaveBeenCalledWith(b.downloads[0]?.path);
    await a.destroy();
    expect(clips[0]?.value).toBeUndefined();
    expect(clips[1]?.value?.text).toBe("private");
    expect(left.cancel).toHaveBeenCalledTimes(1);
    expect(right.cancel).not.toHaveBeenCalled();
    await b.destroy();
    expect(clips[1]?.value).toBeUndefined();
    expect(right.cancel).toHaveBeenCalledTimes(1);
    expect(real.cancel).not.toHaveBeenCalled();
    expect(clearData).not.toHaveBeenCalled();
    await expect(clipboard.watchClipboard(owner, () => false)).rejects.toThrow(
      "Missing hosted clipboard",
    );
  });
}

test("shared site policy cancels downloads, raw partition sharing keeps private saves", async () => {
  const events = new EventEmitter();
  const owner = Object.assign(events, { ...partition, on: events.on }) as unknown as Session;
  const ownerDownload = mock(noop);
  ownerHandlers(owner).download = ownerDownload;
  const create = (options = {}) =>
    createHostedSession(join(tmpdir(), crypto.randomUUID()), options, owner);
  const raw = create();
  const shared = create({ sharedSites: { allowed: new Set(), listeners: new WeakMap() } });
  try {
    const page = (await shared.openPage()).webContents;
    const preventDefault = mock(noop);
    const blocked = report();
    events.emit("will-download", { preventDefault }, blocked, page);
    blocked.emit("done", {}, "cancelled");
    expect(blocked.setSavePath).not.toHaveBeenCalled();
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(shared.downloads).toEqual([]);
    expect(ownerDownload).not.toHaveBeenCalled();
    const item = report();
    events.emit("will-download", { preventDefault }, item, (await raw.openPage()).webContents);
    item.emit("done", {}, "completed");
    expect(item.setSavePath).toHaveBeenCalledWith(raw.downloads[0]?.path);
    expect(preventDefault).toHaveBeenCalledTimes(1);
  } finally {
    await Promise.all([raw.destroy(), shared.destroy()]);
  }
});

test("shared documents use live per-session origins, including subframes and redirects", async () => {
  const { hostedDriver } = await import("./hosted/driver");
  const { expectNavigation } = await import("./hosted/network");
  const registered = spyOn(clipboard, "registerClipboard");
  let before: NonNullable<Parameters<Session["webRequest"]["onBeforeRequest"]>[0]> = noop;
  const owner = {
    ...partition,
    webRequest: {
      onHeadersReceived: noop,
      onBeforeRequest: (fn: typeof before) => {
        before = fn;
      },
    },
  } as unknown as Session;
  const create = () => hostedDriver(join(tmpdir(), crypto.randomUUID()), {}, owner);
  const a = create(),
    b = create();
  const events: unknown[] = [];
  const origin = "https://1.1.1.1";
  try {
    const first = await a.openPage((e) => events.push(e));
    await b.openPage((e) => events.push(e));
    const [one, two] = registered.mock.calls.map(([wc]) => wc);
    if (!one || !two) throw Error("missing pages");
    expect(one.session).toBe(owner);
    const bypass: ReturnType<typeof networkCommands> = [
      ["Network.enable", {}, undefined],
      ["Network.setBypassServiceWorker", { bypass: true }, undefined],
    ];
    for (const wc of [one, two]) expect(networkCommands(wc)).toEqual(bypass);
    one.debugger.emit("message", {}, "Target.attachedToTarget", {
      targetInfo: { type: "iframe" },
      sessionId: "child",
    });
    await Bun.sleep(0);
    expect(networkCommands(one)).toEqual([
      ...bypass,
      ["Network.enable", {}, "child"],
      ["Network.setBypassServiceWorker", { bypass: true }, "child"],
      ["Runtime.runIfWaitingForDebugger", {}, "child"],
    ]);
    const preventDefault = mock(noop);
    for (const url of [origin, "blob:https://1.1.1.1/value", "data:text/html,x"])
      one.emit("will-frame-navigate", { url, isMainFrame: false, preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(2);
    const request = (url: string, resourceType = "mainFrame", webContents = one) =>
      new Promise<boolean | undefined>((resolve) =>
        before(
          {
            url,
            resourceType,
            webContents,
            method: "GET",
          } as Electron.OnBeforeRequestListenerDetails,
          (r) => resolve(r.cancel),
        ),
      );
    expect(await request(`${origin}/private?q=secret`)).toBeTrue();
    expect(await request(origin, "subFrame")).toBeTrue();
    expect(events).toEqual(Array(2).fill({ type: "siteBlocked", origin }));
    expect(await request(origin, "script")).toBeFalse();
    expect(await request("http://127.0.0.1", "image")).toBeTrue();
    if (!a.allowOrigin) throw Error("missing shared driver");
    await a.allowOrigin(origin);
    expectNavigation(one, origin, "GET");
    expect(await request("https://8.8.8.8/private")).toBeTrue();
    expect(events.at(-1)).toEqual({ type: "siteBlocked", origin: "https://8.8.8.8" });
    const firstHop = expectNavigation(one, `${origin}/article`, "GET");
    expect(await request(`${origin}/article`)).toBeFalse();
    expect(await request("https://8.8.8.8/private")).toBeTrue();
    expect(firstHop.guard.refused).toBeFalse();
    const changed = expectNavigation(one, `${origin}/article`, "GET");
    expect(await request(`${origin}/different`)).toBeTrue();
    expect(changed.guard.refused).toBeTrue();
    await a.allowOrigin("https://127.0.0.1");
    expect(await request("https://127.0.0.1")).toBeTrue();
    expect(await request("about:blank")).toBeTrue();
    expect(await request(origin, "subFrame")).toBeFalse();
    expect(await request(origin, "mainFrame", two)).toBeTrue();
    for (const url of [
      `${origin}:8443`,
      "http://1.1.1.1",
      "https://8.8.8.8",
      "data:text/html,x",
      `blob:${origin}/x`,
      "about:blank",
    ])
      expect(await request(url, "subFrame")).toBeTrue();
    expect(events).toContainEqual({ type: "siteBlocked", origin: `${origin}:8443` });
    one.debugger.emit("message", {}, "Network.requestWillBeSent", {
      requestId: "private",
      request: { url: `${origin}/private`, method: "GET" },
    });
    one.debugger.emit("message", {}, "Runtime.consoleAPICalled", {
      type: "log",
      args: [{ type: "string", value: "secret" }],
    });
    expect(await first.diagnostics()).toBeUndefined();
    expect(JSON.stringify(events)).not.toMatch(/private|secret/);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});
