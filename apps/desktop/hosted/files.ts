import { lstatSync } from "node:fs";
import type { WebContents } from "electron";

type Page = { webContents: WebContents };
type Request = { id: string; multiple: boolean; backendNodeId: number; session: string };
const pending = new WeakMap<WebContents, Request>();

export function watchFiles(wc: WebContents) {
  const clear = () => pending.delete(wc);
  wc.once("destroyed", clear);
  wc.debugger.once("detach", clear);
  wc.debugger.on("message", (_, method, data, session) => {
    if (method === "Page.frameNavigated" || method === "Page.frameDetached") clear();
    if (method !== "Page.fileChooserOpened") return;
    clear();
    if (data.backendNodeId)
      pending.set(wc, {
        id: crypto.randomUUID(),
        multiple: data.mode === "selectMultiple",
        backendNodeId: data.backendNodeId,
        session,
      });
  });
}

export function pendingFiles({ webContents }: Page) {
  const request = pending.get(webContents);
  return request && { id: request.id, multiple: request.multiple };
}

export async function answerFiles({ webContents: wc }: Page, id: string, paths: string[] | null) {
  const request = pending.get(wc);
  if (!request || request.id !== id) throw Error("Stale file request");
  if (
    paths &&
    (!paths.length ||
      (!request.multiple && paths.length > 1) ||
      paths.some((p) => !lstatSync(p).isFile()))
  )
    throw Error("Expected individual files");
  pending.delete(wc);
  if (!paths) return; // Chromium already delivered a trusted cancellation during interception.
  await wc.debugger.sendCommand(
    "DOM.setFileInputFiles",
    { backendNodeId: request.backendNodeId, files: paths },
    request.session || undefined,
  );
}
