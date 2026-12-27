import { BrowserWindow, session } from "electron";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { frameAllowed } from "../model.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { type NetworkOptions, restrictNetwork } from "./network.ts";

function restrictNavigation(event: Electron.Event<{ url: string; isMainFrame: boolean }>) {
  if (!frameAllowed(event.url, event.isMainFrame)) event.preventDefault();
}

export function createHostedSession(options: NetworkOptions = {}) {
  const partition = session.fromPartition(crypto.randomUUID());
  restrictNetwork(partition, options);
  partition.setPermissionCheckHandler(() => false);
  partition.setPermissionRequestHandler((_, __, done) => done(false));
  partition.setDevicePermissionHandler(() => false);
  partition.setDisplayMediaRequestHandler((_, done) => done(null));
  partition.on("will-download", (event) => event.preventDefault());

  const pages = new Set<() => Promise<void>>();
  let destroyed = false;
  return {
    openPage() {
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
      function destroy() {
        if (!win.isDestroyed()) win.destroy();
        return closed;
      }
      pages.add(destroy);
      return { webContents: wc, destroy };
    },
    async destroy() {
      destroyed = true;
      await Promise.all(Array.from(pages, (close) => close()));
      await partition.clearData();
    },
  };
}
