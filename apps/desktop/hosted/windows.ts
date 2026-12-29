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

export type HostedOptions = NetworkOptions & Pick<Options, "viewport">;

export function createHostedSession(directory: string, options: HostedOptions = {}, shared?: Session) {
  const partition = shared ?? session.fromPartition(crypto.randomUUID());
  if (shared) ownerHandlers(shared);
  const { allows, register } = restrictNetwork(partition, options);
  const files = downloads(directory);
  const sharedLogin = !!options.sharedSites;
  const download: PageHandlers["download"] = sharedLogin
    ? (event) => event.preventDefault()
    : files.download;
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
    partition.on("will-download", files.download);
  }
  const clipboard = {};

  const pages = new Set<() => Promise<void>>();
  const clear = cleanup(async () => {
    clearClipboard(clipboard);
    if (!shared) await partition.clearData();
  });
  const finish = cleanup(async () => {
    const closed = await Promise.allSettled([
      files.destroy(),
      ...Array.from(pages, (close) => close()),
    ]);
    const [cleared] = await Promise.allSettled([clear()]);
    for (const result of [...closed, cleared])
      if (result.status === "rejected") throw result.reason;
  });
  const lifetime = new AbortController();
  const host = {
    downloads: files.records,
    async openPage() {
      const win = new BrowserWindow({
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
      });
      win.excludedFromShownWindowsMenu = true;
      const wc = win.webContents;
      register(wc, { check, request, headers, download });
      registerClipboard(wc, clipboard);
      wc.audioMuted = true;
      wc.setWindowOpenHandler(() => ({ action: "deny" }));
      wc.on("will-prevent-unload", (event) => event.preventDefault());
      wc.on("will-frame-navigate", restrictNavigation);
      wc.on("will-redirect", restrictNavigation);
      // Window destruction can return before its contents are gone.
      const closed = new Promise<void>((resolve) =>
        wc.once("destroyed", () => {
          pages.delete(destroy);
          resolve();
        }),
      );
      let failure: Error | undefined;
      let closing = false;
      function destroy() {
        if (closing) return closed;
        closing = true;
        if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach();
        if (!win.isDestroyed()) win.destroy();
        return closed;
      }
      pages.add(destroy);
      const elements = observations(wc);
      const control = takeover(wc, elements);
      const chooser = watchFiles(wc, control, elements.markInput);
      const driver = actions(wc, elements, allows);
      try {
        await attachDebugger(wc, control.human, (error) => {
          if (closing || wc.isDestroyed()) return;
          failure = error;
          void destroy();
        }, sharedLogin);
      } catch (error) {
        await destroy();
        throw error;
      }
      return {
        webContents: wc,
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
    },
    destroy() {
      lifetime.abort(Error("Hosted session closed"));
      return finish();
    },
  };
  return {
    ...host,
    openPage(signal?: AbortSignal) {
      const alive = lifetime.signal;
      return enqueue(signal ? AbortSignal.any([alive, signal]) : alive, host.openPage);
    },
  };
}
