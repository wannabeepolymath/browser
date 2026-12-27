import { lstatSync, mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { DownloadItem, Session, WebContents } from "electron";
import type { FileRequest } from "../../../packages/browser-runtime/input";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { Refusal } from "../../../packages/core/index.ts";
import type { takeover } from "./takeover";

type Request = {
  id: string;
  multiple: boolean;
  generation: number;
  frameId: string;
  backendNodeId: number;
  session: string;
};

export function watchFiles(
  wc: WebContents,
  control: ReturnType<typeof takeover>,
  mark: (file: Request, check?: () => void) => Promise<void>,
) {
  let pending: Request | undefined;
  const clear = () => {
    pending = undefined;
  };
  wc.once("destroyed", clear);
  wc.debugger.once("detach", clear);
  wc.debugger.on("message", (_, method, data, session) => {
    if (method === "Page.frameNavigated" || method === "Page.frameDetached") clear();
    if (method !== "Page.fileChooserOpened") return;
    clear();
    const generation = control.generation();
    if (data.backendNodeId && generation !== undefined)
      pending = {
        id: crypto.randomUUID(),
        multiple: data.mode === "selectMultiple",
        frameId: data.frameId,
        backendNodeId: data.backendNodeId,
        session,
        generation,
      };
  });
  function current(id: string) {
    if (!pending || pending.id !== id || pending.generation !== control.generation())
      throw new Refusal("stale", "Stale file request");
    return pending;
  }
  return {
    pendingFiles() {
      if (pending && pending.generation === control.generation())
        return { id: pending.id, multiple: pending.multiple };
    },
    fileHints(id: string, generation: number) {
      return control.asHuman(generation, async () => {
        const { backendNodeId, session, multiple } = current(id);
        const { node } = await wc.debugger.sendCommand(
          "DOM.describeNode",
          { backendNodeId },
          session || undefined,
        );
        current(id);
        const attributes: string[] = node.attributes ?? [];
        const index = attributes.findIndex((key, i) => i % 2 === 0 && key === "accept");
        const accept = index < 0 ? "" : (attributes[index + 1] ?? "");
        const extensions = accept
          .split(",")
          .map((s) => s.trim())
          .filter((s) => /^\.[a-z0-9]+$/i.test(s))
          .map((s) => s.slice(1));
        return { multiple, extensions };
      });
    },
    async answerFiles(
      id: string,
      generation: number,
      choose: (hints: Pick<FileRequest, "multiple" | "extensions">) => Promise<string[] | null>,
      before?: (dispatch?: boolean) => void,
    ) {
      // Do not hold the input queue while a human chooses. Recheck both identities afterwards.
      const hints = await this.fileHints(id, generation);
      const paths = (await choose(hints))?.slice();
      return control.asHuman(generation, async () => {
        const request = current(id);
        if (!paths) {
          before?.();
          return clear();
        }
        if (
          !paths.length ||
          (!request.multiple && paths.length > 1) ||
          paths.some((p) => !isAbsolute(p) || !lstatSync(p, { throwIfNoEntry: false })?.isFile())
        )
          throw new Refusal("invalid_request", "Expected individual files");
        await mark(request, () => before?.(false));
        current(id);
        before?.();
        await wc.debugger.sendCommand(
          "DOM.setFileInputFiles",
          { backendNodeId: request.backendNodeId, files: paths },
          request.session || undefined,
        );
        if (pending === request) clear();
      });
    },
  };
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
