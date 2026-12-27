import type { WebContents } from "electron";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { watchClipboard } from "./clipboard.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { watchFiles } from "./files.ts";

export async function attachDebugger(wc: WebContents, fail: (error: Error) => void) {
  const client = wc.debugger;
  client.attach();
  watchFiles(wc);
  client.once("detach", (_, reason) => fail(Error(`Debugger detached: ${reason}`)));
  wc.once("render-process-gone", (_, { reason }) => fail(Error(`Renderer gone: ${reason}`)));
  const send = client.sendCommand.bind(client);
  await wc.loadURL("about:blank");
  const installClipboard = await watchClipboard(wc);
  async function intercept(session?: string) {
    await send("Page.enable", {}, session);
    await send("Accessibility.enable", {}, session);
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
