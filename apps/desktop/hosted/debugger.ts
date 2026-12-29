import type { WebContents } from "electron";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { watchClipboard } from "./clipboard.ts";

export async function attachDebugger(
  wc: WebContents,
  human: () => boolean,
  fail: (error: Error) => void,
  sharedLogin: boolean,
  gated?: () => boolean,
) {
  const client = wc.debugger;
  client.attach();
  client.once("detach", (_, reason) => {
    const lost = () => fail(Error(`Debugger detached: ${reason}`));
    // A native popup's window.close() detaches just before "destroyed".
    // Let that event settle, then fail any target that is still live.
    if (gated && reason === "target closed") setImmediate(lost);
    else lost();
  });
  wc.once("render-process-gone", (_, { reason }) => fail(Error(`Renderer gone: ${reason}`)));
  const send = client.sendCommand.bind(client);
  const pauseTargets = (session?: string) =>
    send(
      "Target.setAutoAttach",
      {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: "iframe" }, { type: "worker" }],
      },
      session,
    );
  client.on("message", (_, method, data) => {
    const { sessionId } = data;
    // Keep workers of a provisional document paused until that document is
    // destroyed by the trusted navigation (or the popup is discarded).
    if (method === "Target.attachedToTarget" && !gated?.())
      void (data.targetInfo.type === "iframe" ? intercept(sessionId) : Promise.resolve())
        .then(() => send("Runtime.runIfWaitingForDebugger", {}, sessionId))
        .catch(fail);
  });
  // The native initial document already exists and carries the live opener.
  // Ask Chromium to pause workers synchronously, before returning createWindow.
  if (gated) await pauseTargets();
  else await wc.loadURL("about:blank");
  const installClipboard = await watchClipboard(wc, human);
  async function intercept(session?: string) {
    // Page-less worker requests use the owner's rules. Keep document and resource
    // loads on the hosted page, including each paused out-of-process frame.
    if (sharedLogin) {
      // Chromium accepts the bypass without enabling Network but ignores it.
      await send("Network.enable", {}, session);
      await send("Network.setBypassServiceWorker", { bypass: true }, session);
    }
    await send("Page.enable", {}, session);
    await send("Accessibility.enable", {}, session);
    // print and video PiP have no Blink runtime switch. Remove their native
    // functions before page scripts run, including on paused out-of-process frames.
    await send(
      "Page.addScriptToEvaluateOnNewDocument",
      {
        runImmediately: true,
        source: `(() => {
        const off = { value: undefined, writable: false, configurable: false };
        Object.defineProperty(window, "print", off);
        Object.defineProperty(HTMLVideoElement.prototype, "requestPictureInPicture", off);
      })()`,
      },
      session,
    );
    await installClipboard(session);
    await send("Page.setInterceptFileChooserDialog", { enabled: true, cancel: true }, session);
    if (!gated || session) await pauseTargets(session);
  }
  await intercept();
}
