import { lstatSync, mkdirSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { type DownloadEvidence, fileOrigin, maxDownloadName, maxDownloads } from "@browzer/protocol";
import type { DownloadItem, WebContents } from "electron";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { message } from "../../../packages/browser-runtime/diagnostics.ts";
import type { FileRequest } from "../../../packages/browser-runtime/input";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { Refusal } from "../../../packages/core/index.ts";
import type { DownloadSource } from "../driver-pipe";
import type { takeover } from "./takeover";

type Request = {
  id: string;
  multiple: boolean;
  generation: number;
  frameId: string;
  origin?: string;
  backendNodeId: number;
  session: string;
};

type Tree = { frame: { id: string; securityOrigin: string }; childFrames?: Tree[] };
function receiver(tree: Tree, id: string): string | undefined {
  if (tree.frame.id === id) return fileOrigin.safeParse(tree.frame.securityOrigin).data;
  for (const child of tree.childFrames ?? []) {
    const origin = receiver(child, id);
    if (origin) return origin;
  }
}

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
    if (
      method === "Page.frameNavigated" ||
      method === "Page.frameDetached" ||
      (method === "Page.navigatedWithinDocument" && data.frameId === pending?.frameId)
    )
      clear();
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
        const { backendNodeId, session, multiple, frameId } = current(id);
        const { frameTree } = await wc.debugger.sendCommand(
          "Page.getFrameTree",
          {},
          session || undefined,
        );
        const { node } = await wc.debugger.sendCommand(
          "DOM.describeNode",
          { backendNodeId },
          session || undefined,
        );
        const request = current(id);
        const origin = receiver(frameTree, frameId);
        if (request.origin && origin !== request.origin) throw new Refusal("stale", "Frame changed");
        if (origin) request.origin = origin;
        const attributes: string[] = node.attributes ?? [];
        const index = attributes.findIndex((key, i) => i % 2 === 0 && key === "accept");
        const accept = index < 0 ? "" : (attributes[index + 1] ?? "");
        const extensions = accept
          .split(",")
          .map((s) => s.trim())
          .filter((s) => /^\.[a-z0-9]+$/i.test(s))
          .map((s) => s.slice(1));
        return { multiple, extensions, fileOrigin: origin };
      });
    },
    async answerFiles(
      id: string,
      generation: number,
      choose: (hints: Pick<FileRequest, "multiple" | "extensions">) => Promise<string[] | null>,
      before?: (dispatch?: boolean) => void,
    ) {
      // Do not hold the input queue while a human chooses. Recheck both identities afterwards.
      const { multiple, extensions } = await this.fileHints(id, generation);
      const paths = (await choose({ multiple, extensions }))?.slice();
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

export function downloads(directory: string, allowed?: ReadonlySet<string>) {
  // Only take ownership of a fresh directory. Never remove a caller's existing files.
  if (!isAbsolute(directory)) throw Error("Expected an absolute download directory");
  mkdirSync(directory, { mode: 0o700 });
  // Dedicated partitions also receive events without an initiating page.
  const tabs = new Map<WebContents, ReturnType<typeof watch>>();
  function watch(wc: WebContents, control: ReturnType<typeof takeover>) {
    const folder = join(directory, crypto.randomUUID());
    let since = Date.now();
    let directoryId: string | undefined;
    const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
    function ownsFolder() {
      const current = stat(folder);
      return current?.isDirectory() && current.ino.toString() === directoryId;
    }
    const records: {
      path: string;
      name: string;
      origin: string;
      size: number;
      state: ReturnType<DownloadItem["getState"]>;
      generation: number;
      evidence: DownloadEvidence;
      source?: DownloadSource;
      item?: DownloadItem;
    }[] = [];
    const active = new Map<DownloadItem, Promise<void>>();
    function start(event: Electron.Event, item: DownloadItem) {
      if (control.human()) return event.preventDefault();
      const guid = crypto.randomUUID();
      const path = join(folder, guid);
      let origin: string, fileOrigin: string;
      try {
        const page = URL.parse(wc.getURL());
        origin = page?.origin ?? "null";
        const address = item.getURL();
        fileOrigin = new URL(address).origin;
        if (allowed) {
          const chain = item.getURLChain();
          const started = item.getStartTime() * 1000;
          if (
            wc.isDestroyed() ||
            page?.protocol !== "https:" ||
            !allowed.has(origin) ||
            item.getInitiatorOrigin() !== origin ||
            !Number.isFinite(started) ||
            started < since ||
            chain.at(-1) !== address ||
            !chain.every((hop) => {
              const url = URL.parse(hop);
              return (
                url?.origin === origin &&
                (url.protocol === "https:" || (chain.length === 1 && url.protocol === "blob:"))
              );
            })
          )
            return event.preventDefault();
        }
        if (!directoryId) {
          mkdirSync(folder, { mode: 0o700 });
          directoryId = stat(folder)?.ino.toString();
        }
        if (!ownsFolder()) return event.preventDefault();
        item.setSavePath(path);
      } catch {
        return event.preventDefault();
      }
      const name = item.getFilename();
      const label =
        message(name)
          .split(/[\\/]/)
          .pop()
          ?.replace(/[\p{Cc}\p{Cf}]/gu, "")
          .slice(0, maxDownloadName) || "download";
      const record: (typeof records)[number] = {
        item,
        path,
        name,
        origin: fileOrigin,
        size: 0,
        state: item.getState(),
        generation: control.owner().generation,
        evidence: { name: label, state: "in_progress", bytes: 0 },
      };
      if (records.length === maxDownloads) discard(records.shift());
      records.push(record);
      const { promise, resolve } = Promise.withResolvers<void>();
      active.set(item, promise);
      item.on("updated", () => {
        record.evidence.bytes = item.getReceivedBytes();
      });
      item.once("done", (_, state) => {
        active.delete(item);
        resolve();
        delete record.item;
        record.state = state;
        record.size = record.evidence.bytes = item.getReceivedBytes();
        record.evidence.state = "cancelled";
        if (!records.includes(record)) return discard(record);
        if (state !== "completed" || !directoryId) return;
        const file = stat(path);
        if (!file?.isFile()) return;
        record.evidence.state = "completed";
        const downloadId = crypto.randomUUID();
        record.evidence.downloadId = downloadId;
        record.source = {
          downloadId,
          guid,
          directory: folder,
          directoryId,
          origin: allowed ? record.origin : origin,
          name,
          bytes: record.size,
          fileId: `${file.ino}:${file.ctimeNs}`,
        };
      });
    }
    function discard(record: (typeof records)[number] | undefined) {
      record?.item?.cancel();
      if (record?.state === "completed" && ownsFolder()) rmSync(record.path, { force: true });
    }
    function current() {
      const { generation } = control.owner();
      return records.filter(
        (r) => r.generation === generation && (!allowed || allowed.has(r.origin)),
      );
    }
    const tab = {
      start,
      records,
      // A will-download event can arrive after a handback. Exclude the transition millisecond.
      controlChanged(human: boolean) {
        since = human ? Infinity : Date.now() + 1;
      },
      read: () => current().map((r) => r.evidence),
      download: (id: string) => current().find((r) => r.source?.downloadId === id)?.source,
      clear() {
        // Diagnostics stopped permanently. Refuse future shared saves without changing owner routing.
        if (allowed) tabs.delete(wc);
        for (const record of records.splice(0)) discard(record);
      },
      async destroy() {
        tabs.delete(wc);
        const stopped = [...active.values()];
        for (const item of active.keys()) item.cancel();
        await Promise.all(stopped);
        if (directoryId && ownsFolder()) await rm(folder, { recursive: true, force: true });
      },
    };
    tabs.set(wc, tab);
    return tab;
  }
  return {
    watch,
    records: () => [...tabs.values()].flatMap((tab) => tab.records),
    download(event: Electron.Event, item: DownloadItem, wc: WebContents) {
      const tab = tabs.get(wc);
      if (!tab) return event.preventDefault();
      tab.start(event, item);
    },
    destroy: cleanup(() => rm(directory, { recursive: true, force: true })),
  };
}
