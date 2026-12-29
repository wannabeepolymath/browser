import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  type Mock,
  mock,
  spyOn,
  test,
} from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as files from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { runInNewContext } from "node:vm";
import { maxDownloads } from "@browzer/protocol";
import { type Client, connect } from "@browzer/sdk";
import type { Session, WebContents } from "electron";
import { Runtime } from "../../packages/browser-runtime";
import { startService } from "../service";
import { driverClient } from "./driver-client";
import { fromDesktop, fromService, pipeReader } from "./driver-pipe";
import * as clipboard from "./hosted/clipboard";
import { driverEndpoint } from "./hosted/endpoint";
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
      getURL: () => "https://reports.example.org/",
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

const site = "https://reports.example.org";
const fileURL = `${site}/export`;
function report(chain = [fileURL], initiator = site) {
  return Object.assign(new EventEmitter(), {
    setSavePath: mock((_path: string) => {}),
    getFilename: () => "report.csv",
    getURL: () => chain.at(-1) ?? fileURL,
    getURLChain: () => chain,
    getInitiatorOrigin: () => initiator,
    getStartTime: () => Date.now() / 1000,
    cancel(this: EventEmitter) {
      this.emit("done", {}, "cancelled");
    },
    getState: () => "progressing",
    getReceivedBytes: () => 42,
  });
}

test("dedicated hosts keep partition-wide denials and the private download path", async () => {
  const on = spyOn(partition, "on");
  const device = spyOn(partition, "setDevicePermissionHandler");
  const display = spyOn(partition, "setDisplayMediaRequestHandler");
  const path = spyOn(partition, "setDownloadPath");
  const host = createHostedSession(join(tmpdir(), crypto.randomUUID()));
  const { webContents } = await host.openPage();
  expect(webContents).toMatchObject({ session: partition });
  expect(Reflect.get(webContents, "disableBlinkFeatures")).not.toContain("WebUSB");
  expect(device).toHaveBeenCalledTimes(1);
  expect(display).toHaveBeenCalledTimes(1);
  expect(path).toHaveBeenCalledTimes(1);
  expect(networkCommands(webContents)).toEqual([]);
  const listener = on.mock.calls.find(([event]) => event === "will-download")?.[1];
  if (!listener) throw Error("Missing dedicated download handler");
  for (const wc of [undefined, {}]) {
    const preventDefault = mock(noop);
    const orphan = report();
    listener(
      { preventDefault } as unknown as Electron.Event,
      orphan as unknown as Electron.DownloadItem,
      wc as WebContents,
    );
    expect(preventDefault).toHaveBeenCalled();
    expect(orphan.setSavePath).not.toHaveBeenCalled();
    expect(host.downloads).toEqual([]);
  }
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
    const real = start(owner);
    expect([a.downloads, b.downloads]).toEqual([[], []]);
    const left = start(agent),
      right = start(other);
    expect(download).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledWith({}, real, owner);
    expect(real.setSavePath).not.toHaveBeenCalled();
    expect(left.setSavePath).toHaveBeenCalledWith(a.downloads[0]?.path);
    expect(right.setSavePath).toHaveBeenCalledWith(b.downloads[0]?.path);
    await a.destroy();
    expect(clips[0]?.value).toBeUndefined();
    expect(clips[1]?.value?.text).toBe("private");
    expect(a.downloads).toHaveLength(0);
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

test("shared site policy cancels unapproved downloads, raw partition sharing keeps private saves", async () => {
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

test("shared downloads require a live approved HTTPS page, initiator and complete same-origin chain", async () => {
  const events = new EventEmitter();
  const owner = Object.assign(events, { ...partition, on: events.on }) as unknown as Session;
  const ownerDownload = mock(noop);
  ownerHandlers(owner).download = ownerDownload;
  const other = `${site}:8443`;
  const allowed = new Set([site, other]);
  const dir = join(tmpdir(), crypto.randomUUID());
  const host = createHostedSession(
    dir,
    { sharedSites: { allowed, listeners: new WeakMap() } },
    owner,
  );
  try {
    const { webContents: wc, transfers, takeover } = await host.openPage();
    const send = (item: ReturnType<typeof report>) => {
      const preventDefault = mock(noop);
      events.emit("will-download", { preventDefault }, item, wc);
      return preventDefault;
    };
    const refuse = (item: ReturnType<typeof report>) => {
      expect(send(item)).toHaveBeenCalledTimes(1);
      expect(item.setSavePath).not.toHaveBeenCalled();
      expect(host.downloads).toEqual([]);
      expect(fs.readdirSync(dir)).toEqual([]);
    };
    for (const initiator of ["", "null", other]) refuse(report([fileURL], initiator));
    for (const url of [
      other,
      "http://reports.example.org",
      "file:///tmp/x",
      "data:,x",
      "ftp://reports.example.org/x",
      "bad",
      `blob:${other}/id`,
    ]) {
      refuse(report([url]));
      refuse(report([fileURL, url, fileURL]));
    }
    refuse(report([]));
    refuse(Object.assign(report(), { getURL: () => other }));
    refuse(report([`blob:${fileURL}`, fileURL]));
    refuse(report([fileURL, `blob:${fileURL}`]));
    refuse(Object.assign(report(), { getStartTime: () => 1 }));
    refuse(Object.assign(report(), { getStartTime: () => NaN }));
    refuse(Object.assign(report(), { getStartTime: () => Infinity }));
    const destroyed = spyOn(wc, "isDestroyed").mockReturnValue(true);
    refuse(report());
    destroyed.mockRestore();
    const page = spyOn(wc, "getURL").mockReturnValue(`blob:${fileURL}`);
    refuse(report());
    page.mockRestore();
    allowed.delete(site);
    refuse(report());
    allowed.add(site);
    const agent = report([`${site}/first`, fileURL]);
    expect(send(agent)).not.toHaveBeenCalled();
    const human = report();
    const visible = {} as WebContents;
    events.emit("will-download", {}, human, visible);
    expect(ownerDownload).toHaveBeenCalledTimes(1);
    expect(ownerDownload).toHaveBeenCalledWith({}, human, visible);
    expect(human.setSavePath).not.toHaveBeenCalled();
    expect(host.downloads).toHaveLength(1);
    expect(host.downloads[0]?.item).toBe(agent as unknown as Electron.DownloadItem);
    const saved = agent.setSavePath.mock.calls[0]?.[0];
    if (!saved) throw Error("Missing agent file");
    fs.writeFileSync(saved, "x".repeat(42));
    agent.emit("done", {}, "completed");
    const id = transfers.read()[0]?.downloadId;
    if (!id) throw Error("Missing file ID");
    expect(transfers.download(id)?.origin).toBe(site);
    allowed.delete(site);
    expect(transfers.download(id)).toBeUndefined();
    expect(transfers.read()).toEqual([]);
    allowed.add(site);
    await takeover();
    expect(send(report())).toHaveBeenCalledTimes(1);
    expect(transfers.download(id)).toBeUndefined();
    expect(ownerDownload).toHaveBeenCalledTimes(1);
  } finally {
    await host.destroy();
    expect(fs.existsSync(dir)).toBeFalse();
  }
});

test("an owner edit stops shared downloads on this, sibling and future tabs", async () => {
  const { hostedDriver } = await import("./hosted/driver");
  const events = new EventEmitter();
  const owner = Object.assign(events, { ...partition, on: events.on }) as unknown as Session;
  const ownerDownload = mock(noop);
  ownerHandlers(owner).download = ownerDownload;
  const register = spyOn(clipboard, "registerClipboard");
  const dir = join(tmpdir(), crypto.randomUUID());
  const session = hostedDriver(dir, {}, owner);
  const open = async () => {
    const page = await session.openPage(noop);
    const wc = register.mock.calls.at(-1)?.[0];
    if (!wc) throw Error("Missing shared page");
    return { page, wc };
  };
  try {
    if (!session.allowOrigin) throw Error("Missing shared driver");
    await session.allowOrigin(site);
    const first = await open();
    const sibling = await open();
    const send = first.wc.debugger.sendCommand as Mock<WebContents["debugger"]["sendCommand"]>;
    send.mockResolvedValue({ frameTree: { frame: { id: 1 } }, result: { value: "[]" } });
    await first.page.setControl(1, true);
    await first.page.humanInput(1, { kind: "text", text: "private" });
    await first.page.setControl(2, false);
    const later = await open();
    await Bun.sleep(2);
    for (const { wc, page } of [first, sibling, later]) {
      await expect(page.diagnostics()).resolves.toBeUndefined();
      const item = report();
      const preventDefault = mock(noop);
      events.emit("will-download", { preventDefault }, item, wc);
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(item.setSavePath).not.toHaveBeenCalled();
    }
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(ownerDownload).not.toHaveBeenCalled();
  } finally {
    await session.close();
  }
});

test("shared documents use live per-session origins, including subframes and redirects", async () => {
  const { hostedDriver } = await import("./hosted/driver");
  const { expectNavigation } = await import("./hosted/network");
  const registered = spyOn(clipboard, "registerClipboard");
  let before: NonNullable<Parameters<Session["webRequest"]["onBeforeRequest"]>[0]> = noop;
  const on = mock(partition.on);
  const owner = {
    ...partition,
    on,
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
    one.debugger.emit("message", {}, "Runtime.exceptionThrown", {
      exceptionDetails: { exception: { type: "string", value: "private" } },
    });
    expect(await first.diagnostics()).toEqual({
      console: [],
      network: [],
      errors: [],
      downloads: [],
    });
    await first.setControl(1, false);
    const started = Date.now() / 1000;
    await Bun.sleep(2);
    await first.setControl(2, false);
    const listener = on.mock.calls.find(([name]) => name === "will-download")?.[1];
    if (!listener) throw Error("No listener");
    await a.allowOrigin(site);
    const old = Object.assign(report(), { getStartTime: () => started });
    const cancel = mock(noop);
    listener(
      { preventDefault: cancel } as unknown as Electron.Event,
      old as unknown as Electron.DownloadItem,
      one,
    );
    expect(cancel).toHaveBeenCalled();
    await Bun.sleep(2);
    first.pauseDiagnostics?.(3);
    listener(
      { preventDefault: cancel } as unknown as Electron.Event,
      report() as unknown as Electron.DownloadItem,
      one,
    );
    expect(cancel).toHaveBeenCalledTimes(2);
    const commands = networkCommands(one);
    await a.stopDiagnostics();
    expect(networkCommands(one)).toEqual(commands);
    expect(networkCommands(two)).toEqual(bypass);
    expect(JSON.stringify(events)).not.toMatch(/private|secret/);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

describe("hosted downloads", () => {
  let dir: string, folder: string, tabId: string, sessionId: string;
  let agent: Client, owner: Client;
  let service: Awaited<ReturnType<typeof startService>>;
  let endpoint: ReturnType<typeof driverEndpoint>;
  let wc: WebContents, receive: PageHandlers["download"];
  let sharedTab: () => Promise<void>;
  const approved = "https://192.0.2.1";
  const denied = { code: "permission_denied" };
  const read = async () => (await agent.diagnostics({ tabId })).downloads;
  const send = (downloadId: string, approvalId?: string, generation = 0) =>
    agent.download_export({ tabId, generation, downloadId, approvalId });

  beforeEach(async () => {
    dir = fs.mkdtempSync(join(tmpdir(), "exports-"));
    folder = join(dir, "Browzer");
    const socketPath = join(dir, "service.sock");
    const controlToken = crypto.randomUUID();
    const requests = new PassThrough(),
      replies = new PassThrough();
    const hosted = driverClient(requests);
    const fail = () => hosted.close();
    const { hostedDriver } = await import("./hosted/driver");
    const shared = { ...partition, on: mock(partition.on) };
    endpoint = driverEndpoint(replies, fail, hostedDriver, shared as unknown as Session);
    requests.on("data", pipeReader(fromService, noop, endpoint.receive, fail));
    replies.on("data", pipeReader(fromDesktop, noop, hosted.receive, fail));
    requests.write("ready\n");
    replies.write("token\n");
    spyOn(Runtime, "start").mockResolvedValue({
      onDisconnect: noop,
      close: async () => {},
    } as unknown as Runtime);
    service = await startService({ socketPath, controlToken, hosted, downloads: dir });
    agent = await connect({ name: "agent", socketPath });
    owner = await connect({ name: "owner", socketPath, controlToken });
    const register = spyOn(clipboard, "registerClipboard");
    const on = spyOn(partition, "on");
    sessionId = (await agent.session_create({ engine: "hosted" })).id;
    tabId = (await agent.tab_create({ sessionId })).id;
    const page = register.mock.calls[0]?.[0];
    const listener = on.mock.calls.find(([event]) => event === "will-download")?.[1];
    if (!page || !listener) throw Error("Missing download listener");
    wc = page;
    receive = listener;
    sharedTab = async () => {
      sessionId = (await agent.session_create({ mode: "shared" })).id;
      tabId = (await agent.tab_create({ sessionId })).id;
      const sharedPage = register.mock.calls.at(-1)?.[0];
      const handler = shared.on.mock.calls.find(([event]) => event === "will-download")?.[1];
      if (!sharedPage || !handler) throw Error("Missing shared page");
      wc = sharedPage;
      receive = handler;
      spyOn(wc, "getURL").mockReturnValue(`${approved}/account`);
      const action = { kind: "goto", url: approved } as const;
      await expect(agent.action_run({ tabId, generation: 0, action })).rejects.toMatchObject({
        code: "approval_required",
      });
      const { approvalId } = await agent.approval_request({ sessionId });
      await owner.approval_decide({ approvalId, decision: "approve_once" });
    };
  });
  afterEach(async () => {
    await agent?.close();
    await owner?.close();
    await service?.close();
    await endpoint?.close();
    fs.rmSync(dir, { force: true, recursive: true });
  });

  function begin(bytes = 42, download = report()) {
    const item = Object.assign(download, {
      cancel: () => item.emit("done", {}, "cancelled"),
      getReceivedBytes: () => bytes,
      getFilename: () => "report.v1.csv",
    });
    receive(
      { preventDefault: noop } as Electron.Event,
      item as unknown as Electron.DownloadItem,
      wc,
    );
    const path = item.setSavePath.mock.calls[0]?.[0];
    if (!path) throw Error("Missing private path");
    fs.writeFileSync(path, "x".repeat(42));
    fs.truncateSync(path, bytes);
    item.emit("updated", {}, "progressing");
    return { path, item };
  }
  async function complete(bytes = 42) {
    const { path, item } = begin(bytes);
    item.emit("done", {}, "completed");
    const log = await agent.diagnostics({ tabId });
    const downloadId = log.downloads?.at(-1)?.downloadId;
    if (!downloadId) throw Error("Expected completion ID");
    expect(log.downloads?.at(-1)).toEqual({
      downloadId,
      state: "completed",
      name: "report.v1.csv",
      bytes,
    });
    expect(JSON.stringify(log)).not.toContain(basename(path));
    expect(downloadId).not.toBe(basename(path));
    return { path, downloadId };
  }
  async function review(downloadId: string, decision: "approve_once" | "reject") {
    await expect(send(downloadId)).rejects.toMatchObject({ code: "approval_required" });
    const { approvalId } = await agent.approval_request({ sessionId });
    await owner.approval_decide({ approvalId, decision });
    return approvalId;
  }

  for (const scheme of ["https", "blob"])
    test(`shared ${scheme} files stay private until each export is reviewed`, async () => {
      await sharedTab();
      const url =
        scheme === "https" ? `${approved}/report` : `blob:${approved}/${crypto.randomUUID()}`;
      const { path, item } = begin(42, report([url], approved));
      item.emit("done", {}, "completed");
      const [file] = (await read()) ?? [];
      const id = file?.downloadId;
      if (!id) throw Error("No shared download");
      expect(await agent.diagnostics({ tabId })).toEqual({
        console: [],
        network: [],
        errors: [],
        downloads: [{ name: "report.v1.csv", state: "completed", bytes: 42, downloadId: id }],
      });
      await expect(send(id)).rejects.toMatchObject({ code: "approval_required" });
      const { approvalId } = await agent.approval_request({ sessionId });
      expect((await owner.approvals_list())[0]?.review).toMatchObject({
        operation: "download_export",
        destination: approved,
        actionLabel: "report_v1.csv",
        details: "42 bytes",
        grantableOrigin: null,
      });
      expect(fs.existsSync(folder)).toBeFalse();
      await owner.approval_decide({ approvalId, decision: "approve_once" });
      const saved = await send(id, approvalId);
      expect(fs.readFileSync(saved.path, "utf8")).toBe("x".repeat(42));
      await expect(send(id, approvalId)).rejects.toMatchObject(denied);
      await review(id, "reject");
      await agent.session_close({ sessionId });
      expect(fs.existsSync(path)).toBeFalse();
      expect(fs.existsSync(saved.path)).toBeTrue();
    });

  test("shared takeover, handback, expiry and tab close invalidate exports", async () => {
    await sharedTab();
    const download = () => report([`${approved}/report`], approved);
    const { item } = begin(42, download());
    item.emit("done", {}, "completed");
    const id = (await read())?.[0]?.downloadId;
    if (!id) throw Error("No shared download");
    const approvalId = await review(id, "approve_once");
    const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
    try {
      await expect(send(id, approvalId)).rejects.toMatchObject(denied);
      expect(fs.existsSync(folder)).toBeFalse();
    } finally {
      clock.mockRestore();
    }
    const { generation } = await owner.takeover({ tabId });
    const started = Date.now() / 1000;
    const delayed = Object.assign(download(), { getStartTime: () => started });
    const { generation: back } = await owner.handback({ tabId, generation });
    const preventDefault = mock(noop);
    receive(
      { preventDefault } as unknown as Electron.Event,
      delayed as unknown as Electron.DownloadItem,
      wc,
    );
    expect(preventDefault).toHaveBeenCalled();
    await expect(send(id, undefined, back)).rejects.toMatchObject(denied);
    expect(await read()).toEqual([]);
    await Bun.sleep(2);
    const next = begin(42, download());
    next.item.emit("done", {}, "completed");
    expect(await read()).toHaveLength(1);
    await agent.tab_close({ tabId });
    expect(fs.existsSync(dirname(next.path))).toBeFalse();
  });

  test("a reviewed file uses the safe name and never replaces an existing file", async () => {
    const { downloadId } = await complete();
    const approvalId = await review(downloadId, "approve_once");
    fs.mkdirSync(folder);
    fs.writeFileSync(join(folder, "report_v1.csv"), "old");
    const saved = await send(downloadId, approvalId);
    expect(saved.path).toBe(join(folder, "report_v1 (2).csv"));
    expect(fs.readFileSync(saved.path, "utf8")).toBe("x".repeat(42));
    expect(fs.readFileSync(join(folder, "report_v1.csv"), "utf8")).toBe("old");
  });

  test("without approval nothing is published", async () => {
    const { downloadId } = await complete();
    await expect(send(crypto.randomUUID())).rejects.toMatchObject(denied);
    await expect(send(downloadId)).rejects.toMatchObject({ code: "approval_required" });
    await expect(send(downloadId, crypto.randomUUID())).rejects.toMatchObject({
      code: "approval_required",
    });
    expect(fs.existsSync(folder)).toBeFalse();
  });

  test("a refused review cannot publish", async () => {
    const { downloadId } = await complete();
    await expect(send(downloadId, await review(downloadId, "reject"))).rejects.toMatchObject(
      denied,
    );
    expect(fs.existsSync(folder)).toBeFalse();
  });

  for (const other of ["session", "tab"])
    test(`another ${other} cannot see or export an ID`, async () => {
      const { downloadId } = await complete();
      if (other === "session") sessionId = (await agent.session_create({ engine: "hosted" })).id;
      tabId = (await agent.tab_create({ sessionId })).id;
      expect(await read()).toBeUndefined();
      await expect(send(downloadId)).rejects.toMatchObject(denied);
    });

  test("handback retires old IDs and skips downloads during takeover", async () => {
    const { downloadId } = await complete();
    const { generation } = await owner.takeover({ tabId });
    const item = report();
    const preventDefault = mock(noop);
    receive(
      { preventDefault } as unknown as Electron.Event,
      item as unknown as Electron.DownloadItem,
      wc,
    );
    item.emit("done", {}, "completed");
    expect(preventDefault).toHaveBeenCalled();
    const back = await owner.handback({ tabId, generation });
    await expect(send(downloadId, undefined, back.generation)).rejects.toMatchObject(denied);
    expect(await read()).toBeUndefined();
    await complete();
  });

  test("a human edit on a sibling retires cached downloads", async () => {
    const { downloadId } = await complete();
    const { id } = await agent.tab_create({ sessionId });
    const { generation } = await owner.takeover({ tabId: id });
    await owner.human_input({ tabId: id, generation, input: { kind: "keyUp", key: "ArrowDown" } });
    await owner.handback({ tabId: id, generation });
    await expect(send(downloadId)).rejects.toMatchObject(denied);
    await expect(read()).rejects.toMatchObject(denied);
  });

  test("a closed tab loses its ID and its files", async () => {
    const { downloadId, path } = await complete();
    await agent.tab_close({ tabId });
    expect(fs.existsSync(dirname(path))).toBeFalse();
    await expect(send(downloadId)).rejects.toMatchObject({ code: "tab_not_found" });
  });

  for (const state of ["progressing", "cancelled", "interrupted"])
    test(`${state} has no export ID`, async () => {
      const { item, path } = begin();
      if (state !== "progressing") item.emit("done", {}, state);
      expect(await read()).toEqual([
        {
          name: "report.v1.csv",
          state: state === "progressing" ? "in_progress" : "cancelled",
          bytes: 42,
        },
      ]);
      await expect(send(basename(path))).rejects.toMatchObject(denied);
    });

  for (const kind of ["symlink", "moved", "directory link", "replacement", "hardlink"])
    test(`refuses changed source after review (${kind})`, async () => {
      const { path, downloadId } = await complete();
      const approvalId = await review(downloadId, "approve_once");
      const outside = join(dir, "outside");
      if (kind === "directory link") {
        fs.renameSync(dirname(path), outside);
        fs.symlinkSync(outside, dirname(path));
        const preventDefault = mock(noop);
        receive(
          { preventDefault } as unknown as Electron.Event,
          report() as unknown as Electron.DownloadItem,
          wc,
        );
        expect(preventDefault).toHaveBeenCalled();
      } else if (kind === "hardlink") fs.linkSync(path, outside);
      else {
        fs.renameSync(path, outside);
        if (kind === "symlink") fs.symlinkSync(outside, path);
        if (kind === "replacement") fs.writeFileSync(path, "z".repeat(42));
      }
      await expect(send(downloadId, approvalId)).rejects.toMatchObject(denied);
      expect(fs.existsSync(folder)).toBeFalse();
    });

  test("a missing file at completion never gets an ID", async () => {
    const { item, path } = begin();
    fs.unlinkSync(path);
    item.emit("done", {}, "completed");
    expect((await read())?.[0]?.downloadId).toBeUndefined();
  });

  test("refuses more than 100 MiB", async () => {
    await expect(send((await complete(100 * 1024 ** 2 + 1)).downloadId)).rejects.toMatchObject(
      denied,
    );
  });

  test("evicts old evidence and files even before the next diagnostics read", async () => {
    const { downloadId, path } = await complete();
    const slow = begin().item;
    const cancel = spyOn(slow, "cancel");
    for (let i = 0; i < maxDownloads; i++) begin().item.emit("done", {}, "completed");
    await expect(send(downloadId)).rejects.toMatchObject(denied);
    expect(fs.existsSync(path)).toBeFalse();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(await read()).toHaveLength(maxDownloads);
  });

  test("an unattributed download yields no record", async () => {
    const preventDefault = mock(noop);
    const item = report();
    receive(
      { preventDefault } as unknown as Electron.Event,
      item as unknown as Electron.DownloadItem,
      {} as WebContents,
    );
    item.emit("done", {}, "completed");
    expect(preventDefault).toHaveBeenCalled();
    expect(await read()).toBeUndefined();
  });
});
