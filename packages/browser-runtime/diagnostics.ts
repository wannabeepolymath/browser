import type { Page, Request } from "playwright-core";

type NetworkEntry = {
  url: string;
  method: string;
  status: number | null;
  durationMs: number;
  failure: string | null;
};
export type Diagnostics = {
  console: { type: string; text: string }[];
  errors: string[];
  network: NetworkEntry[];
};

function append<T>(list: T[], item: T) {
  if (list.length === 100) list.shift();
  list.push(item);
}
function sanitized(url: string) {
  const u = new URL(url);
  return /^https?:$/.test(u.protocol) ? (u.origin + u.pathname).slice(0, 2048) : u.protocol;
}
const message = (s: string) =>
  s
    .replace(/https?:\/\/[^\s]+/gi, (url) => (URL.canParse(url) ? sanitized(url) : "[url]"))
    .slice(0, 1024);

export function diagnostics(page: Page, visible: () => boolean) {
  let log: Diagnostics | undefined = { console: [], errors: [], network: [] };
  let pending = new WeakMap<Request, NetworkEntry>();
  page.on("console", (m) => {
    if (log && visible()) append(log.console, { type: m.type(), text: message(m.text()) });
  });
  page.on("pageerror", (e) => {
    if (log && visible()) append(log.errors, message(e.message));
  });
  page.on("request", (r) => {
    if (log && visible())
      pending.set(r, {
        url: sanitized(r.url()),
        method: r.method(),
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
    read: () => structuredClone(log),
    stop() {
      log = undefined;
      pending = new WeakMap();
    },
  };
}
