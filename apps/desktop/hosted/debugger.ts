import type { WebContents } from "electron";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { watchClipboard } from "./clipboard.ts";

export async function attachDebugger(
  wc: WebContents,
  human: () => boolean,
  fail: (error: Error) => void,
  sharedLogin: boolean,
) {
  const client = wc.debugger;
  client.attach();
  client.once("detach", (_, reason) => fail(Error(`Debugger detached: ${reason}`)));
  wc.once("render-process-gone", (_, { reason }) => fail(Error(`Renderer gone: ${reason}`)));
  const send = client.sendCommand.bind(client);
  await wc.loadURL("about:blank");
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
    await send(
      "Target.setAutoAttach",
      {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: "iframe" }, { type: "worker" }],
      },
      session,
    );
  }
  client.on("message", (_, method, data) => {
    const { sessionId } = data;
    if (method === "Target.attachedToTarget")
      void (data.targetInfo.type === "iframe" ? intercept(sessionId) : Promise.resolve())
        .then(() => send("Runtime.runIfWaitingForDebugger", {}, sessionId))
        .catch(fail);
  });
  await intercept();
}
