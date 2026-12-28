import type { WebContents } from "electron";
import type { Diagnostics } from "../../../packages/browser-runtime/diagnostics";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { append, message, sanitized } from "../../../packages/browser-runtime/diagnostics.ts";
import type { HumanInput } from "../../../packages/browser-runtime/input";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { editsPage } from "../../../packages/browser-runtime/input.ts";

type Pending = { started: number; entry: Diagnostics["network"][number] };

export function hostedDiagnostics() {
  let pages: Set<() => void> | undefined = new Set();
  function stop() {
    for (const clear of pages ?? []) clear();
    pages = undefined;
  }
  return {
    stop,
    before(input: HumanInput | readonly string[] | null, effect?: (dispatch?: boolean) => void) {
      return (dispatch = true) => {
        effect?.(dispatch);
        if (dispatch && input && (!("kind" in input) || editsPage(input))) stop();
      };
    },
    async watch(wc: WebContents, human: () => boolean) {
      if (!pages) return () => undefined;
      let log: Diagnostics | undefined = { console: [], errors: [], network: [] };
      const pending = new Map<string, Pending>();
      function clear() {
        if (!log) return;
        pages?.delete(clear);
        log = undefined;
        pending.clear();
        if (!wc.isDestroyed()) void wc.debugger.sendCommand("Network.disable").catch(() => {});
      }
      pages.add(clear);
      wc.once("destroyed", clear);
      // OOPIFs need per-target request tracking. Downloads need attribution to the initiating page.
      wc.debugger.on("message", (_, method, data, session) => {
        if (!log || session) return;
        const { requestId, timestamp } = data;
        if (human()) {
          pending.delete(requestId);
          return;
        }
        if (method === "Runtime.consoleAPICalled") {
          const args: string[] = [];
          for (const { value } of data.args) {
            if (["string", "number", "boolean"].includes(typeof value)) args.push(String(value));
          }
          if (args.length) append(log.console, { type: data.type, text: message(args.join(" ")) });
          return;
        }
        if (method === "Runtime.exceptionThrown") {
          const error = data.exceptionDetails.exception;
          if (error?.subtype === "error" && typeof error.description === "string")
            append(
              log.errors,
              message(error.description.split("\n", 1)[0].replace(/^\w*Error: /, "")),
            );
          return;
        }
        if (!requestId || typeof requestId !== "string") return;
        const item = pending.get(requestId);
        if (item && method === "Network.responseReceived") item.entry.status = data.response.status;
        if (
          item &&
          (method === "Network.loadingFinished" ||
            method === "Network.loadingFailed" ||
            (method === "Network.requestWillBeSent" && data.redirectResponse))
        ) {
          pending.delete(requestId);
          item.entry.durationMs = Math.max(0, Math.round((timestamp - item.started) * 1000));
          if (method === "Network.loadingFailed") item.entry.failure = message(data.errorText);
          if (data.redirectResponse) item.entry.status = data.redirectResponse.status;
          append(log.network, item.entry);
        }
        if (method === "Network.requestWillBeSent") {
          pending.delete(requestId);
          const { url, method } = data.request;
          if (!URL.canParse(url)) return;
          const oldest = pending.keys().next();
          if (pending.size >= 100 && !oldest.done) pending.delete(oldest.value);
          pending.set(requestId, {
            started: timestamp,
            entry: { url: sanitized(url), method, status: null, durationMs: 0, failure: null },
          });
        }
      });
      await wc.debugger
        .sendCommand("Network.enable", {
          maxPostDataSize: 0,
          maxTotalBufferSize: 0,
          maxResourceBufferSize: 0,
        })
        .catch(clear);
      return () => (log && !human() ? structuredClone(log) : undefined);
    },
  };
}
