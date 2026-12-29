import { BrowserWindow, type Session, session } from "electron";
import type { Options } from "../../../packages/browser-runtime";
import type { FrameHandler, PreviewOptions } from "../../../packages/browser-runtime/preview";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { frameAllowed } from "../model.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { ownerHandlers, type PageHandlers } from "../request-router.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { actions, policyFacts } from "./actions.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { clearClipboard, registerClipboard } from "./clipboard.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { attachDebugger } from "./debugger.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { cleanup, downloads, watchFiles } from "./files.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { type NetworkOptions, restrictNetwork } from "./network.ts";

// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { observations } from "./observe.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { preview } from "./preview.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { takeover } from "./takeover.ts";

// ponytail: the fixed gap ignores owner activity. Pre-created spare windows could avoid the stall.
const creationGapMs = 30;

export function creationQueue(wait: (next: () => void) => void) {
  const pending = new Set<() => void>();
  let busy = false;
  function next() {
    const start = pending.values().next().value;
    busy = !!start;
    if (!start) return;
    pending.delete(start);
    start();
    // Only pace synchronous construction. Debugger setup can finish independently.
    wait(next);
  }
  return <T>(signal: AbortSignal, create: () => T) =>
    new Promise<T>((resolve, reject) => {
      signal.throwIfAborted();
      function cancel() {
        pending.delete(start);
        reject(signal.reason);
      }
      function start() {
        signal.removeEventListener("abort", cancel);
        try {
          resolve(create());
        } catch (error) {
          reject(error);
        }
      }
      pending.add(start);
      signal.addEventListener("abort", cancel, { once: true });
      if (!busy) next();
    });
}

const enqueue = creationQueue((next) => setTimeout(next, creationGapMs));

function restrictNavigation(event: Electron.Event<{ url: string; isMainFrame: boolean }>) {
  if (!frameAllowed(event.url, event.isMainFrame)) event.preventDefault();
}

export type Popup = { id: string; check: () => void };
export type HostedOptions = NetworkOptions & Pick<Options, "viewport">;

// Install before page handlers, in the same isolated world as the resolved click ref.
// Chromium's transient user activation alone also covers timers started by the click.
async function watchPopups(
  wc: Electron.WebContents,
  open: (popup: Popup) => Electron.WindowOpenHandlerResponse,
) {
  const name = "browzerPopupClick";
  const worldName = "browzer-observe";
  await wc.debugger.sendCommand("Runtime.addBinding", { name, executionContextName: worldName });
  await wc.debugger.sendCommand("Page.addScriptToEvaluateOnNewDocument", {
    worldName,
    source: `if (window === top) {
      addEventListener("click", e => {
        if (!e.isTrusted || e.button !== 0) return;
        ${name}("click");
        setTimeout(() => ${name}("end"), 0);
      }, true);
      addEventListener("submit", () => ${name}("end"), true);
    }`,
  });
  type Click = { context: number; active: boolean; url?: string; popup: Popup | undefined };
  let current: Click | undefined;
  wc.debugger.on("message", (_, method, data, session) => {
    if (!current || session || method !== "Runtime.bindingCalled") return;
    if (data.name === name && data.executionContextId === current.context)
      current.active = data.payload === "click";
  });
  wc.setWindowOpenHandler(({ url, postBody, frameName }) => {
    if (current?.active) {
      const click = current;
      current = undefined;
      if (!postBody && (!frameName || frameName.toLowerCase() === "_blank") && /^https?:/.test(url)) {
        if (click.popup) {
          const response = open(click.popup);
          if (response.action === "allow") click.url = url;
          return response;
        }
        click.url = url;
      }
    }
    return { action: "deny" };
  });
  return (context: number, popup?: Popup) => {
    const click: Click = { context, active: false, popup };
    current = click;
    return () => {
      current = undefined;
      return click.url;
    };
  };
}

export function createHostedSession(directory: string, options: HostedOptions = {}, shared?: Session) {
  const partition = shared ?? session.fromPartition(crypto.randomUUID());
  if (shared) ownerHandlers(shared);
  const { allows, register, gated } = restrictNetwork(partition, options);
  const files = downloads(directory, options.sharedSites?.allowed);
  const download: PageHandlers["download"] = (event, item, wc) => {
    if (gated.has(wc)) return event.preventDefault();
    files.download(event, item, wc);
  };
  const sharedLogin = !!options.sharedSites;
  const check = () => false;
  const request: PageHandlers["request"] = (_, __, done) => done(false);
  // Also disable native video controls' PiP entry point in the document policy.
  const headers: PageHandlers["headers"] = ({ resourceType, responseHeaders }, done) => {
    if (resourceType !== "mainFrame" || !responseHeaders) return done({});
    // Never combine site dictionaries with this denial. Invalid, oversized or
    // differently cased fields can otherwise erase it. Child policies still apply.
    for (const key of Object.keys(responseHeaders))
      if (/^(permissions|feature)-policy$/i.test(key)) delete responseHeaders[key];
    responseHeaders["Permissions-Policy"] = [
      "picture-in-picture=(), camera=(), microphone=(), geolocation=()" +
        (shared ? ", display-capture=(), hid=(), serial=(), usb=()" : ""),
    ];
    done({ responseHeaders });
  };
  if (!shared) {
    partition.setPermissionCheckHandler(check);
    partition.setPermissionRequestHandler(request);
    partition.setDevicePermissionHandler(() => false);
    partition.setDisplayMediaRequestHandler((_, done) => done(null));
    partition.webRequest.onHeadersReceived(headers);
    partition.setDownloadPath(directory);
    partition.on("will-download", download);
  }
  const clipboard = {};

  const pages = new Set<() => Promise<void>>();
  const clear = cleanup(async () => {
    clearClipboard(clipboard);
    if (!shared) await partition.clearData();
  });
  const finish = cleanup(async () => {
    const closed = await Promise.allSettled(Array.from(pages, (close) => close()));
    const cleared = await Promise.allSettled([clear(), files.destroy()]);
    for (const result of [...closed, ...cleared])
      if (result.status === "rejected") throw result.reason;
  });
  const lifetime = new AbortController();
  const windowOptions: Electron.BrowserWindowConstructorOptions = {
    ...(options.viewport && {
      width: options.viewport.width,
      height: options.viewport.height,
      useContentSize: true,
      frame: false,
      enableLargerThanScreen: true,
    }),
    show: false,
    focusable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hiddenInMissionControl: true,
    paintWhenInitiallyHidden: true,
    webPreferences: {
      session: partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      disableDialogs: true,
      // Device grants have only an origin, no page. Leave the owner's grants alone.
      disableBlinkFeatures:
        "FileSystemAccessLocal,DocumentPictureInPictureAPI,WebBluetooth,NavigatorContentUtils" +
        (shared ? ",WebUSB,WebHID,Serial" : ""),
      disableHtmlFullscreenWindowResize: true,
    },
  };
  const popups = new Map<string, ReturnType<typeof createPage>>();
  function open(popup: Popup): Electron.WindowOpenHandlerResponse {
    try {
      lifetime.signal.throwIfAborted();
      popup.check();
    } catch {
      return { action: "deny" };
    }
    return {
      action: "allow",
      outlivesOpener: true,
      overrideBrowserWindowOptions: windowOptions,
      createWindow(options) {
        // Electron supplies the native browsing context here, but omits the field
        // from BrowserWindowConstructorOptions. Ignore every renderer option.
        const webContents = (options as { webContents: Electron.WebContents }).webContents;
        const trusted = { ...windowOptions, webContents };
        const win = new BrowserWindow(trusted);
        const contents = win.webContents;
        try {
          const child = createPage(win, popup);
          popups.set(popup.id, child);
          // No caller awaits setup if admission is refused or the service disconnects.
          void child.ready.catch(() => {});
        } catch {
          // createPage destroyed the window. Electron still needs its native contents.
        }
        return contents;
      },
    };
  }
  function createPage(win: BrowserWindow, popup?: Popup) {
    try {
      // The opener or session may have changed since the window-open handler ran.
      lifetime.signal.throwIfAborted();
      popup?.check();
      return setup(win, popup);
    } catch (error) {
      gated.delete(win.webContents);
      win.destroy();
      throw error;
    }
  }
  function setup(win: BrowserWindow, popup?: Popup) {
    win.excludedFromShownWindowsMenu = true;
    const wc = win.webContents;
    register(wc, { check, request, headers, download });
    registerClipboard(wc, clipboard);
    wc.audioMuted = true;
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    wc.on("will-prevent-unload", (event) => event.preventDefault());
    // Renderer navigations can be served by a service worker without webRequest.
    // Cancel the native attempt before createWindow returns, then let the normal
    // approved goto load the same URL into this exact browsing context.
    if (popup) gated.add(wc);
    function navigate(event: Electron.Event<{ url: string; isMainFrame: boolean }>) {
      if (gated.has(wc)) event.preventDefault();
      else restrictNavigation(event);
    }
    wc.on("will-frame-navigate", navigate);
    wc.on("will-redirect", navigate);
    let failure: Error | undefined;
    let closing = false;
    function destroy() {
      if (closing) return closed.promise;
      closing = true;
      if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach();
      if (!win.isDestroyed()) win.destroy();
      return closed.promise;
    }
    function admit() {
      if (!popup) return;
      popup.check();
      gated.delete(wc);
      popup = undefined;
      clearTimeout(expiry);
    }
    const elements = observations(wc);
    const control = takeover(wc, elements);
    const chooser = watchFiles(wc, control, elements.markInput);
    const driver = actions(wc, elements, allows, admit);
    // Finish synchronous setup before publishing any cleanup state. Window
    // destruction can return before its contents are gone.
    const closed = Promise.withResolvers<void>();
    let expiry: ReturnType<typeof setTimeout> | undefined;
    let transfers: ReturnType<typeof files.watch> | undefined;
    wc.once("destroyed", () => {
      clearTimeout(expiry);
      gated.delete(wc);
      if (popup) popups.delete(popup.id);
      void transfers?.destroy().then(closed.resolve, closed.reject).finally(() => pages.delete(destroy));
    });
    transfers = files.watch(wc, control);
    if (popup) expiry = setTimeout(() => void destroy(), 10_000);
    pages.add(destroy);
    return { destroy, ready: prepare(transfers) };
    async function prepare(transfers: ReturnType<typeof files.watch>) {
      let capturePopup;
      try {
        await attachDebugger(wc, control.human, (error) => {
          if (closing || wc.isDestroyed()) return;
          failure = error;
          void destroy();
        }, sharedLogin, popup ? () => gated.has(wc) : undefined);
        capturePopup = await watchPopups(wc, open);
      } catch (error) {
        await destroy();
        throw error;
      }
      return {
        webContents: wc,
        transfers,
        capturePopup,
        elements,
        control,
        driver,
        ...chooser,
        preview: (options: PreviewOptions, handler: FrameHandler) =>
          preview(wc, options, control.human, handler),
        takeover: control.takeover,
        handback: control.handback,
        humanInput: control.humanInput,
        snapshot: control.agent(elements.snapshot, "read"),
        resolve: control.agent(elements.resolve),
        act: control.agent(driver.act),
        clickTarget: control.agent(async (ref: string) =>
          policyFacts(await driver.clickTarget(ref)),
        ),
        destroy,
        get failure() {
          return failure;
        },
      };
    }
  }
  return {
    destroy() {
      lifetime.abort(Error("Hosted session closed"));
      return finish();
    },
    async discardPopup(id: string) {
      await popups.get(id)?.destroy();
    },
    get downloads() {
      return files.records();
    },
    async openPage(signal?: AbortSignal, popup?: string) {
      const alive = lifetime.signal;
      if (popup) {
        const child = popups.get(popup);
        if (!child) throw Error("Popup closed");
        popups.delete(popup);
        return child.ready;
      }
      return enqueue(signal ? AbortSignal.any([alive, signal]) : alive, () =>
        createPage(new BrowserWindow(windowOptions)).ready,
      );
    },
  };
}
