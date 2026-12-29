import { BrowserWindow, session } from "electron";
import type { Options } from "../../../packages/browser-runtime";
import type { FrameHandler, PreviewOptions } from "../../../packages/browser-runtime/preview";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { frameAllowed } from "../model.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { actions, policyFacts } from "./actions.ts";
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

export type HostedOptions = NetworkOptions & Pick<Options, "viewport">;

export function createHostedSession(directory: string, options: HostedOptions = {}) {
  const partition = session.fromPartition(crypto.randomUUID());
  const { allows, register } = restrictNetwork(partition, options);
  partition.setPermissionCheckHandler(() => false);
  partition.setPermissionRequestHandler((_, __, done) => done(false));
  partition.setDevicePermissionHandler(() => false);
  partition.setDisplayMediaRequestHandler((_, done) => done(null));
  // Also disable native video controls' PiP entry point in the document policy.
  partition.webRequest.onHeadersReceived(({ resourceType, responseHeaders }, done) => {
    if (resourceType !== "mainFrame" || !responseHeaders) return done({});
    // Never combine site dictionaries with this denial. Invalid, oversized or
    // differently cased fields can otherwise erase it. Child policies still apply.
    for (const key of Object.keys(responseHeaders))
      if (/^(permissions|feature)-policy$/i.test(key)) delete responseHeaders[key];
    responseHeaders["Permissions-Policy"] = [
      "picture-in-picture=(), camera=(), microphone=(), geolocation=()",
    ];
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
          disableBlinkFeatures:
            "FileSystemAccessLocal,DocumentPictureInPictureAPI,WebBluetooth,NavigatorContentUtils",
          disableHtmlFullscreenWindowResize: true,
        },
      });
      win.excludedFromShownWindowsMenu = true;
      const wc = win.webContents;
      register(wc);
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
      destroyed = true;
      return finish();
    },
  };
}
