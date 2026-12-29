import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindowConstructorOptions, HandlerDetails, WebContents } from "electron";

const original = { default: require("electron") };
afterAll(() => { mock.module("electron", () => original); });
const noop = () => {};
const windows: BrowserWindowConstructorOptions[] = [];
type Before = NonNullable<Parameters<Electron.WebRequest["onBeforeRequest"]>[0]>;
let before: Before;
let download: (event: object, item: object, wc: FakePage) => void;
const origin = "http://127.0.0.1:8181";
const url = origin + "/account";
const partition = {
  webRequest: {
    onBeforeRequest(listener: Before) { before = listener; },
    onHeadersReceived: noop,
  },
  on(name: string, listener: typeof download) {
    if (name === "will-download") download = listener;
  },
};
class FakePage extends EventEmitter {
  destroyed = false;
  attached = false;
  rejectSetup = false;
  loads: string[] = [];
  debugger = Object.assign(new EventEmitter(), {
    attach: () => { this.attached = true; },
    isAttached: () => this.attached,
    detach: () => { this.attached = false; },
    sendCommand: mock(async (method: string) => {
      if (this.rejectSetup && method === "Page.enable") throw Error("setup failed");
      return { frameTree: { frame: { id: 1 } } };
    }),
  });
  open!: Parameters<WebContents["setWindowOpenHandler"]>[0];
  setWindowOpenHandler(handler: typeof this.open) { this.open = handler; }
  isDestroyed() { return this.destroyed; }
  async loadURL(to: string) { this.loads.push(to); }
  getURL() { return this.loads.at(-1) ?? ""; }
  navigate() {
    const preventDefault = mock(noop);
    this.emit("will-frame-navigate", { url, isMainFrame: true, preventDefault });
    return preventDefault.mock.calls.length;
  }
  request() {
    return new Promise((done) =>
      before({ webContents: this, url, resourceType: "script" } as unknown as Electron.OnBeforeRequestListenerDetails, done),
    );
  }
}
mock.module("electron", () => ({
  BrowserWindow: class {
    webContents: FakePage;
    constructor(options: BrowserWindowConstructorOptions & { webContents?: FakePage }) {
      windows.push(options);
      this.webContents = options.webContents ?? new FakePage();
    }
    isDestroyed() { return this.webContents.destroyed; }
    destroy() {
      this.webContents.destroyed = true;
      this.webContents.emit("destroyed");
    }
  },
  session: { fromPartition: () => new Proxy(partition, { get: (p, k) => Reflect.get(p, k) ?? noop }) },
}));
const { createHostedSession } = await import("./windows");

for (const outcome of ["claim", "discard", "timeout", "session", "setup", "stale"]) {
  test(`native popup stays gated through debugger setup and service decision: ${outcome}`, async () => {
    const host = createHostedSession(join(tmpdir(), crypto.randomUUID()), { localOrigins: [origin] });
    const opener = await host.openPage();
    const wc = opener.webContents as unknown as FakePage;
    const child = new FakePage();
    child.rejectSetup = outcome === "setup";
    const id = "popup:action";
    let stale = false;
    const check = () => { if (stale) throw Error("stale"); };
    const timers = spyOn(globalThis, "setTimeout");
    try {
      const finish = opener.capturePopup(4, { id, check });
      const request = { url, frameName: "_blank" } as HandlerDetails;
      wc.debugger.emit("message", {}, "Runtime.bindingCalled", {
        name: "browzerPopupClick", executionContextId: 4, payload: "click",
      });
      const response = wc.open(request);
      expect(response.action).toBe("allow");
      expect(response.outlivesOpener).toBeTrue();
      expect(response.overrideBrowserWindowOptions).toMatchObject({
        show: false, focusable: false, webPreferences: { disableDialogs: true, sandbox: true },
      });
      expect(response.createWindow?.({
        webContents: child, show: true, focusable: true, webPreferences: { nodeIntegration: true },
      } as BrowserWindowConstructorOptions)).toBe(child as unknown as WebContents);
      expect(windows.at(-1)).toMatchObject({
        show: false, focusable: false, webPreferences: { nodeIntegration: false },
      });
      expect(child.attached).toBeTrue();
      expect(child.loads).toEqual([]);
      expect(child.navigate()).toBe(1);
      expect(child.open(request).action).toBe("deny");
      expect(wc.open(request).action).toBe("deny");
      expect(finish()).toBe(url);
      const preventDefault = mock(noop);
      download({ preventDefault }, {}, child);
      expect(preventDefault).toHaveBeenCalled();
      expect(await child.request()).toEqual({ cancel: true });
      await Bun.sleep(0);
      const timeout = timers.mock.calls.find(([, ms]) => ms === 10_000)?.[0];
      if (outcome === "timeout") {
        if (typeof timeout !== "function") throw Error("No expiry");
        timeout();
      }
      if (outcome === "session") await host.destroy();
      if (outcome === "discard") await host.discardPopup(id);
      if (outcome === "claim" || outcome === "stale") {
        expect(child.navigate()).toBe(1);
        const page = await host.openPage(undefined, id);
        expect(page.webContents).toBe(child as unknown as WebContents);
        expect(child.navigate()).toBe(1);
        stale = outcome === "stale";
        const go = page.driver.act({ kind: "goto", url });
        if (stale) {
          await expect(go).rejects.toThrow("stale");
          expect(child.loads).toEqual([]);
          expect(child.navigate()).toBe(1);
          await page.destroy();
        } else {
          await go;
          expect(child.loads).toEqual([url]);
          expect(child.navigate()).toBe(0);
          expect(await child.request()).toEqual({ cancel: false });
          expect(child.destroyed).toBeFalse();
          await page.destroy();
        }
      }
      expect(child.destroyed).toBeTrue();
      await expect(host.openPage(undefined, id)).rejects.toThrow();
    } finally {
      timers.mockRestore();
      await host.destroy();
    }
  });
}
