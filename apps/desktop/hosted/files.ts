import { lstatSync, mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { DownloadItem, Session, WebContents } from "electron";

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
      paths.some((p) => !isAbsolute(p) || !lstatSync(p).isFile()))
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

// Share in-flight and completed work, but allow a failed cleanup to be retried.
export function cleanup(run: () => Promise<void>) {
  let pending: Promise<void> | undefined;
  return () =>
    (pending ??= Promise.resolve()
      .then(run)
      .catch((error) => {
        pending = undefined;
        throw error;
      }));
}

export function downloads(partition: Session, directory: string) {
  // Only take ownership of a fresh directory. Never remove a caller's existing files.
  if (!isAbsolute(directory)) throw Error("Expected an absolute download directory");
  mkdirSync(directory, { mode: 0o700 });
  partition.setDownloadPath(directory);
  const records: {
    path: string;
    name: string;
    origin: string;
    size: number;
    state: ReturnType<DownloadItem["getState"]>;
  }[] = [];
  const active = new Map<DownloadItem, Promise<void>>();
  let closed = false;
  partition.on("will-download", (event, item) => {
    if (closed) return event.preventDefault();
    const path = join(directory, crypto.randomUUID());
    item.setSavePath(path);
    const record = {
      path,
      name: item.getFilename(),
      origin: new URL(item.getURL()).origin,
      size: 0,
      state: item.getState(),
    };
    records.push(record);
    const { promise, resolve } = Promise.withResolvers<void>();
    active.set(item, promise);
    item.once("done", (_, state) => {
      record.state = state;
      record.size = item.getReceivedBytes();
      active.delete(item);
      resolve();
    });
  });
  const remove = cleanup(async () => {
    const stopped = [...active.values()];
    for (const item of active.keys()) item.cancel();
    await Promise.all(stopped);
    await rm(directory, { recursive: true, force: true });
  });
  return {
    records,
    destroy() {
      closed = true;
      return remove();
    },
  };
}
