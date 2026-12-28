import {
  type DownloadEvidence,
  maxDiagnosticLabel,
  maxDownloadName,
  maxDownloads,
} from "@browzer/protocol";
import type { BrowserContext, Page, Request } from "playwright-core";

type NetworkEntry = {
  url: string;
  method: string;
  status: number | null;
  durationMs: number;
  failure: string | null;
};
export type Diagnostics = {
  downloads?: DownloadEvidence[];
  console: { type: string; text: string }[];
  errors: string[];
  network: NetworkEntry[];
};

export function append<T>(list: T[], item: T) {
  if (list.length === 100) list.shift();
  list.push(item);
}
export function sanitized(url: string) {
  const u = new URL(url);
  return /^https?:$/.test(u.protocol) ? (u.origin + u.pathname).slice(0, 2048) : u.protocol;
}
export const maxMessage = 1024;
export const message = (s: string) =>
  s
    .replace(/https?:\/\/[^\s]+/gi, (url) => (URL.canParse(url) ? sanitized(url) : "[url]"))
    .slice(0, maxMessage);

type Transfer = { tab: symbol; record: DownloadEvidence; origin: string; name: string };
const downloads = new WeakMap<BrowserContext, Map<string, Transfer>>();

export function diagnostics(page: Page, visible: () => boolean) {
  let log: Diagnostics | undefined = { console: [], errors: [], network: [] };
  const context = page.context();
  const recent = downloads.get(context) ?? new Map<string, Transfer>();
  downloads.set(context, recent);
  const tab = Symbol();
  // Page events are scoped to the initiating tab. Browser events span all sessions.
  async function observeDownloads() {
    const cdp = await context.newCDPSession(page);
    cdp.on("Page.downloadWillBegin", ({ guid, suggestedFilename }) => {
      if (!log || !visible()) return;
      const name =
        message(suggestedFilename)
          .split(/[\\/]/)
          .pop()
          ?.replace(/[\p{Cc}\p{Cf}]/gu, "")
          .slice(0, maxDownloadName) || "download";
      const oldest = recent.keys().next();
      if (recent.size >= maxDownloads && !oldest.done) recent.delete(oldest.value);
      recent.set(guid, {
        tab,
        origin: new URL(page.url()).origin,
        name: suggestedFilename,
        record: { name, bytes: 0, state: "in_progress" },
      });
    });
    cdp.on("Page.downloadProgress", ({ guid, state, receivedBytes }) => {
      const item = recent.get(guid);
      if (!item || item.tab !== tab) return;
      if (!visible()) {
        recent.delete(guid);
        return;
      }
      if (state === "completed") item.record.downloadId ??= crypto.randomUUID();
      else delete item.record.downloadId;
      item.record.bytes = receivedBytes;
      item.record.state =
        state === "completed" ? state : state === "canceled" ? "cancelled" : "in_progress";
    });
    await cdp.send("Page.enable");
  }
  void observeDownloads().catch(() => {}); // A tab can close during attachment.
  const clear = () => {
    for (const [id, item] of recent) if (item.tab === tab) recent.delete(id);
  };
  page.once("close", clear);
  let pending = new WeakMap<Request, NetworkEntry>();
  page.on("console", (m) => {
    if (log && visible())
      append(log.console, { type: m.type().slice(0, maxDiagnosticLabel), text: message(m.text()) });
  });
  page.on("pageerror", (e) => {
    if (log && visible()) append(log.errors, message(e.message));
  });
  page.on("request", (r) => {
    if (log && visible())
      pending.set(r, {
        url: sanitized(r.url()),
        method: r.method().slice(0, maxDiagnosticLabel),
        status: null,
        durationMs: 0,
        failure: null,
      });
  });
  page.on("response", (r) => {
    const entry = pending.get(r.request());
    if (entry) entry.status = r.status();
  });
  const finish = (r: Request) => {
    if (!log || !visible()) return;
    const entry = pending.get(r);
    if (!entry) return;
    entry.failure = r.failure()?.errorText ?? null;
    entry.durationMs = Math.max(0, Math.round(r.timing().responseEnd));
    append(log.network, entry);
  };
  page.on("requestfinished", finish);
  page.on("requestfailed", finish);
  return {
    download(id: string) {
      if (log && visible())
        for (const [guid, { tab: owner, record, origin, name }] of recent)
          if (owner === tab && record.downloadId === id && record.state === "completed")
            return { guid, origin, name, bytes: record.bytes };
    },
    read() {
      if (!log) return;
      const records = [...recent.values()]
        .filter((item) => item.tab === tab)
        .map((item) => item.record);
      return structuredClone(records.length ? { ...log, downloads: records } : log);
    },
    stop() {
      clear();
      log = undefined;
      pending = new WeakMap();
    },
  };
}
