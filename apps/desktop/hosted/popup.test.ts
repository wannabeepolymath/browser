import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindowConstructorOptions, HandlerDetails, WebContents } from "electron";

const original = { default: require("electron") };
afterAll(() => { mock.module("electron", () => original); });
const noop = () => {};
const windows: BrowserWindowConstructorOptions[] = [];
let nextPage: FakePage | undefined;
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
  cleanupFinished = false;
  audioMuted = false;
  attached = false;
  rejectSetup = false;
  loads: string[] = [];
  debugger = Object.assign(new EventEmitter(), {
    attach: () => { this.attached = true; },
    isAttached: () => this.attached,
    detach: () => { this.attached = false; },
    sendCommand: mock(async (method: string, _params?: object) => {
      if (this.rejectSetup && method === "Page.enable") throw Error("setup failed");
      return { frameTree: { frame: { id: 1 } } };
    }),
  });
  open!: Parameters<WebContents["setWindowOpenHandler"]>[0];
  setWindowOpenHandler(handler: typeof this.open) { this.open = handler; }
  isDestroyed() { return this.destroyed; }
  async loadURL(to: string) { this.loads.push(to); }
  getURL() { return this.loads.at(-1) ?? ""; }
  navigate(isMainFrame = true, event = "will-frame-navigate") {
    const preventDefault = mock(noop);
    this.emit(event, { url, isMainFrame, preventDefault });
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
      this.webContents = options.webContents ?? nextPage ?? new FakePage();
      nextPage = undefined;
    }
    isDestroyed() { return this.webContents.destroyed; }
    destroy() {
      this.webContents.destroyed = true;
      this.webContents.emit("destroyed");
      this.webContents.cleanupFinished = true;
    }
  },
  session: { fromPartition: () => new Proxy(partition, { get: (p, k) => Reflect.get(p, k) ?? noop }) },
}));
const { createHostedSession } = await import("./windows");

const claimed = ["claim", "stale", "self-close", "lost", "detached"];
for (const outcome of [...claimed, "discard", "timeout", "claimed timeout", "session", "setup"]) {
  test(`native popup stays gated through debugger setup and service decision: ${outcome}`, async () => {
    const host = createHostedSession(join(tmpdir(), crypto.randomUUID()), {
      localOrigins: [origin], viewport: { width: 1280, height: 800 },
    });
    const opener = await host.openPage();
    const wc = opener.webContents as unknown as FakePage;
    const child = new FakePage();
    child.rejectSetup = outcome === "setup";
    const id = "popup:action";
    let stale = false;
    const check = () => { if (stale) throw Error("stale"); };
    const timers = spyOn(globalThis, "setTimeout");
    const cleared = spyOn(globalThis, "clearTimeout");
    try {
      const commands = () => child.debugger.sendCommand.mock.calls.map(([method]) => method);
      const worker = async () => {
        child.debugger.emit("message", {}, "Target.attachedToTarget", {
          targetInfo: { type: "worker" }, sessionId: "script",
        });
        await Promise.resolve();
      };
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
        webContents: child, show: true, focusable: true, width: 320, height: 240,
        webPreferences: { nodeIntegration: true },
      } as BrowserWindowConstructorOptions)).toBe(child as unknown as WebContents);
      expect(windows.at(-1)).toMatchObject({
        show: false, focusable: false, width: 1280, height: 800, webPreferences: { nodeIntegration: false },
      });
      expect(child.audioMuted).toBeTrue();
      expect(child.attached).toBeTrue();
      expect(commands()[0]).toBe("Target.setAutoAttach");
      expect(child.debugger.sendCommand.mock.calls[0]?.[1]).toMatchObject({ waitForDebuggerOnStart: true });
      expect(wc.loads).toEqual(["about:blank"]);
      expect(wc.debugger.sendCommand.mock.calls.map(([method]) => method)).toContain("Target.setAutoAttach");
      await worker();
      expect(commands()).not.toContain("Runtime.runIfWaitingForDebugger");
      expect(child.loads).toEqual([]);
      expect(child.navigate()).toBe(1);
      expect(child.navigate(false)).toBe(1);
      expect(child.navigate(true, "will-redirect")).toBe(1);
      expect(child.open(request).action).toBe("deny");
      expect(wc.open(request).action).toBe("deny");
      expect(finish()).toBe(url);
      const preventDefault = mock(noop);
      const save = mock(noop);
      const file = Object.assign(new EventEmitter(), {
        getURL: () => url,
        getFilename: () => "receipt.pdf",
        getState: () => "progressing",
        getReceivedBytes: () => 0,
        setSavePath: save,
        cancel(this: EventEmitter) { this.emit("done", {}, "cancelled"); },
      });
      download({ preventDefault }, file, child);
      expect(preventDefault).toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(await child.request()).toEqual({ cancel: true });
      await Bun.sleep(0);
      const index = timers.mock.calls.findIndex(([, ms]) => ms === 10_000);
      const timeout = timers.mock.calls[index]?.[0];
      if (outcome === "claimed timeout") await host.openPage(undefined, id);
      if (outcome.endsWith("timeout")) {
        if (typeof timeout !== "function") throw Error("No expiry");
        expect(cleared).not.toHaveBeenCalledWith(timers.mock.results[index]?.value);
        timeout();
      }
      if (outcome === "session") await host.destroy();
      if (outcome === "discard") await host.discardPopup(id);
      if (claimed.includes(outcome)) {
        expect(child.navigate()).toBe(1);
        const page = await host.openPage(undefined, id);
        expect(page.webContents).toBe(child as unknown as WebContents);
        await expect(host.openPage(undefined, id)).rejects.toThrow("Popup closed");
        expect(commands()).toContain("Page.setInterceptFileChooserDialog");
        expect(commands()).toContain("Runtime.addBinding");
        expect(child.navigate()).toBe(1);
        stale = outcome === "stale";
        const go = page.driver.act({ kind: "goto", url });
        if (stale) {
          await expect(go).rejects.toThrow("stale");
          expect(child.loads).toEqual([]);
          expect(child.navigate()).toBe(1);
          await page.destroy();
        } else if (outcome !== "claim") {
          await go;
          const reason = outcome === "lost" ? "replaced with devtools" : "target closed";
          child.debugger.emit("detach", {}, reason);
          if (outcome === "lost") expect(child.destroyed).toBeTrue();
          if (outcome === "self-close") {
            child.destroyed = true;
            child.emit("destroyed");
          }
          await new Promise<void>((done) => setImmediate(done));
          expect(!!page.failure).toBe(outcome !== "self-close");
        } else {
          await go;
          expect(child.loads).toEqual([url]);
          expect(cleared).toHaveBeenCalledWith(timers.mock.results[index]?.value);
          await worker();
          expect(commands()).toContain("Runtime.runIfWaitingForDebugger");
          expect(commands().filter((name) => name === "Target.setAutoAttach")).toHaveLength(1);
          child.debugger.emit("message", {}, "Target.attachedToTarget", {
            targetInfo: { type: "iframe" }, sessionId: "frame",
          });
          await Bun.sleep(0);
          expect(commands().slice(-3)).toEqual([
            "Page.setInterceptFileChooserDialog",
            "Target.setAutoAttach",
            "Runtime.runIfWaitingForDebugger",
          ]);
          stale = true; // The admitted tab is independent of the opener now.
          await page.driver.act({ kind: "goto", url });
          expect(child.loads).toEqual([url, url]);
          expect(child.navigate()).toBe(0);
          expect(await child.request()).toEqual({ cancel: false });
          download({ preventDefault }, file, child);
          expect(save).toHaveBeenCalledTimes(1);
          expect(preventDefault).toHaveBeenCalledTimes(1);
          expect(child.destroyed).toBeFalse();
          await page.destroy();
        }
      }
      expect(child.destroyed).toBeTrue();
      expect(await child.request()).toEqual({ cancel: false }); // No lingering bootstrap gate.
      await expect(host.openPage(undefined, id)).rejects.toThrow();
    } finally {
      timers.mockRestore();
      cleared.mockRestore();
      await host.destroy();
    }
  });
}

for (const failure of ["ordinary", "handler", "listener", "transfers", "ownership", "shutdown"]) {
  test(`native popup setup leaves no live window after ${failure}`, async () => {
    const host = createHostedSession(join(tmpdir(), crypto.randomUUID()), { localOrigins: [origin] });
    const child = new FakePage();
    const fail = () => { throw Error("sync failure"); };
    const id = "popup:late";
    try {
      if (failure === "ordinary") {
        child.setWindowOpenHandler = fail;
        nextPage = child;
        await expect(host.openPage()).rejects.toThrow("sync failure");
      } else {
        const opener = await host.openPage();
        const wc = opener.webContents as unknown as FakePage;
        let valid = true;
        const finish = opener.capturePopup(4, { id, check() { if (!valid) fail(); } });
        wc.debugger.emit("message", {}, "Runtime.bindingCalled", {
          name: "browzerPopupClick", executionContextId: 4, payload: "click",
        });
        const response = wc.open({ url, frameName: "" } as HandlerDetails);
        expect(response.action).toBe("allow");
        if (failure === "ownership") valid = false;
        if (failure === "shutdown") await host.destroy();
        if (failure === "handler") child.setWindowOpenHandler = fail;
        if (failure === "listener") child.on("newListener", (event) => {
          if (event === "will-redirect") fail();
        });
        const uuid = failure === "transfers" ? spyOn(crypto, "randomUUID").mockImplementationOnce(fail) : undefined;
        try {
          expect(response.createWindow?.({ webContents: child } as BrowserWindowConstructorOptions))
            .toBe(child as unknown as WebContents);
        } finally {
          uuid?.mockRestore();
        }
        finish();
        await expect(host.openPage(undefined, id)).rejects.toThrow("Popup closed");
      }
      expect(child.destroyed).toBeTrue();
      expect(child.cleanupFinished).toBeTrue();
      expect(child.attached).toBeFalse();
      expect(await child.request()).toEqual({ cancel: false });
    } finally {
      nextPage = undefined;
      await host.destroy();
    }
  });
}

test("non-popup debugger loss still closes a live page immediately", async () => {
  const host = createHostedSession(join(tmpdir(), crypto.randomUUID()));
  const timers = spyOn(globalThis, "setTimeout");
  try {
    const page = await host.openPage();
    expect(timers.mock.calls.some(([, ms]) => ms === 10_000)).toBeFalse();
    const wc = page.webContents as unknown as FakePage;
    wc.debugger.emit("detach", {}, "target closed");
    expect(wc.destroyed).toBeTrue();
    expect(page.failure).toBeInstanceOf(Error);
  } finally {
    timers.mockRestore();
    await host.destroy();
  }
});

for (const reason of ["ownership", "shutdown"]) {
  test(`a trusted click loses permission before native creation on ${reason}`, async () => {
    const host = createHostedSession(join(tmpdir(), crypto.randomUUID()));
    const page = await host.openPage();
    const wc = page.webContents as unknown as FakePage;
    try {
      const finish = page.capturePopup(42, {
        id: "popup:stale",
        check() { if (reason === "ownership") throw Error("stale"); },
      });
      wc.debugger.emit("message", {}, "Runtime.bindingCalled", {
        name: "browzerPopupClick", executionContextId: 42, payload: "click",
      });
      if (reason === "shutdown") await host.destroy();
      expect(wc.open({ url, frameName: "" } as HandlerDetails).action).toBe("deny");
      expect(finish()).toBeUndefined();
    } finally {
      await host.destroy();
    }
  });
}
