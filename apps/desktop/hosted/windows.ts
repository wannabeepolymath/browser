import { BrowserWindow, session } from "electron";
import type { FrameHandler, PreviewOptions } from "../../../packages/browser-runtime/preview";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { frameAllowed } from "../model.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { actions } from "./actions.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { clearClipboard } from "./clipboard.ts";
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

function restrictNavigation(event: Electron.Event<{ url: string; isMainFrame: boolean }>) {
  if (!frameAllowed(event.url, event.isMainFrame)) event.preventDefault();
}

export function createHostedSession(directory: string, options: NetworkOptions = {}) {
  const partition = session.fromPartition(crypto.randomUUID());
  const allows = restrictNetwork(partition, options);
  partition.setPermissionCheckHandler(() => false);
  partition.setPermissionRequestHandler((_, __, done) => done(false));
  partition.setDevicePermissionHandler(() => false);
  partition.setDisplayMediaRequestHandler((_, done) => done(null));
  // Also disable native video controls' PiP entry point in the document policy.
  partition.webRequest.onHeadersReceived(({ resourceType, responseHeaders }, done) => {
    if (resourceType !== "mainFrame" || !responseHeaders) return done({});
    const key =
      Object.keys(responseHeaders).find((k) => k.toLowerCase() === "permissions-policy") ??
      "Permissions-Policy";
    // A malformed structured dictionary discards the entire modern header.
    // Chromium 156 parses Feature-Policy independently, first declaration wins.
    if (responseHeaders[key]) {
      const legacy =
        Object.keys(responseHeaders).find((k) => k.toLowerCase() === "feature-policy") ??
        "Feature-Policy";
      const deny = "picture-in-picture 'none'";
      const policy = [deny, ...(responseHeaders[legacy] ?? [])].join(", ");
      // PermissionsPolicyParser ignores declarations exceeding 64 KiB.
      responseHeaders[legacy] = [policy.length > 65536 ? deny : policy];
    }
    responseHeaders[key] = [...(responseHeaders[key] ?? []), "picture-in-picture=()"];
    done({ responseHeaders });
  });
  const files = downloads(partition, directory);

  const pages = new Set<() => Promise<void>>();
  const clear = cleanup(async () => {
    clearClipboard(partition);
    await partition.clearData();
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
  let destroyed = false;
  return {
    downloads: files.records,
    async openPage() {
      if (destroyed) throw Error("Hosted session closed");
      const win = new BrowserWindow({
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
          disableBlinkFeatures:
            "FileSystemAccessLocal,DocumentPictureInPictureAPI,WebBluetooth,NavigatorContentUtils",
          disableHtmlFullscreenWindowResize: true,
        },
      });
      win.excludedFromShownWindowsMenu = true;
      const wc = win.webContents;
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
        });
      } catch (error) {
        await destroy();
        throw error;
      }
      return {
        webContents: wc,
        ...chooser,
        preview: (options: PreviewOptions, handler: FrameHandler) =>
          preview(wc, options, control.human, handler),
        takeover: control.takeover,
        handback: control.handback,
        humanInput: control.humanInput,
        snapshot: control.agent(elements.snapshot, "read"),
        resolve: control.agent(elements.resolve),
        act: control.agent(driver.act),
        clickTarget: control.agent(driver.clickTarget),
        destroy,
        get failure() {
          return failure;
        },
      };
    },
    destroy() {
      destroyed = true;
      return finish();
    },
  };
}
