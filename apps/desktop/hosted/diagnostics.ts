import { maxDiagnosticLabel as maxLabel } from "@browzer/protocol";
import type { WebContents } from "electron";
import type { Diagnostics } from "../../../packages/browser-runtime/diagnostics";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { append, maxMessage, message, sanitized } from "../../../packages/browser-runtime/diagnostics.ts";
import type { HumanInput } from "../../../packages/browser-runtime/input";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { editsPage } from "../../../packages/browser-runtime/input.ts";

import type { downloads } from "./files";

type Pending = { started: number; entry: Diagnostics["network"][number] };

type Argument = {
  type: string;
  subtype?: string;
  className?: string;
  value?: unknown;
  description?: string;
  unserializableValue?: string;
};

function argumentText(arg: Argument, thrown = false) {
  if (arg.subtype === "null") return "null";
  if (arg.type === "symbol") return arg.description;
  // Playwright stringifies parsed console values, but uses descriptions for exceptions.
  if (arg.type === "bigint") return thrown ? arg.description : "undefined";
  if (arg.type === "number" && arg.unserializableValue)
    return thrown ? arg.unserializableValue : String(Number(arg.unserializableValue));
  if (["string", "number", "boolean", "undefined"].includes(arg.type)) return String(arg.value);
  if (thrown) return (arg.className || arg.subtype || arg.type)?.slice(0, maxLabel);
}

export function hostedDiagnostics(downloadsOnly = false) {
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
    async watch(
      wc: WebContents,
      human: () => boolean,
      transfers?: ReturnType<ReturnType<typeof downloads>["watch"]>,
    ) {
      if (!pages) {
        if (downloadsOnly) transfers?.clear();
        return;
      }
      let log: Diagnostics | undefined = { console: [], errors: [], network: [] };
      const pending = new Map<string, Pending>();
      let paused = 0;
      let resumeAt = 0;
      function clear() {
        if (!log) return;
        pages?.delete(clear);
        log = undefined;
        pending.clear();
        if (!wc.isDestroyed()) {
          transfers?.clear();
          if (!downloadsOnly) void wc.debugger.sendCommand("Network.disable").catch(() => {});
        }
      }
      pages.add(clear);
      wc.once("destroyed", clear);
      const diagnostics = {
        networkActive: () => !!log,
        download(id: string) {
          if (log && !paused && !human()) return transfers?.download(id);
        },
        read() {
          if (!log || paused || human()) return;
          const downloads = transfers?.read() ?? [];
          return structuredClone(downloadsOnly || downloads.length ? { ...log, downloads } : log);
        },
        pause(generation: number) {
          paused = Math.max(paused, generation);
          pending.clear();
        },
        resume(generation: number) {
          if (generation <= paused) return;
          // Drop the entire handback millisecond. Wall-clock jumps can skew CDP timestamps.
          resumeAt = Date.now() + 1;
          paused = 0;
        },
      };
      if (downloadsOnly) return diagnostics;
      // OOPIFs need per-target request tracking.
      wc.debugger.on("message", (_, method, data, session) => {
        if (!log || session || paused) return;
        const { requestId, timestamp } = data;
        if (human()) {
          pending.delete(requestId);
          return;
        }
        if (
          resumeAt &&
          method.startsWith("Runtime.") &&
          (!Number.isFinite(timestamp) || timestamp < resumeAt)
        )
          return;
        if (
          resumeAt &&
          method === "Network.requestWillBeSent" &&
          (!Number.isFinite(data.wallTime) || data.wallTime < resumeAt / 1000)
        )
          return;
        if (method === "Runtime.consoleAPICalled") {
          const args: string[] = [];
          let length = 0;
          for (const arg of data.args) {
            const value = argumentText(arg);
            if (value === undefined) continue;
            length += value.length + (args.length ? 1 : 0);
            // A truncated URL could turn its credentials into an apparent hostname.
            const part = value.slice(0, maxMessage);
            args.push(value.length > maxMessage ? part.replace(/https?:\/\/\S*$/i, "[url]") : part);
            if (length >= maxMessage) break;
          }
          if (args.length)
            append(log.console, {
              type: data.type.slice(0, maxLabel),
              text: message(args.join(" ")),
            });
          return;
        }
        if (method === "Runtime.exceptionThrown") {
          const error = data.exceptionDetails.exception;
          if (!error) return;
          const text =
            error.subtype === "error" && typeof error.description === "string"
              ? error.description.split(/\r?\n[ \t]+at[ \t]+/, 1)[0].replace(/^\w*Error: /, "")
              : argumentText(error, true);
          if (text !== undefined) append(log.errors, message(text));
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
            entry: {
              url: sanitized(url),
              method: method.slice(0, maxLabel),
              status: null,
              durationMs: 0,
              failure: null,
            },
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
      return diagnostics;
    },
  };
}
