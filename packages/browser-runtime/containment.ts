import type { BrowserContext, CDPSession, Page } from "playwright-core";
import type { DestinationPolicy } from "./destinations";

export const actionTimeout = 5000;

export async function contain(
  context: BrowserContext,
  dialogs: "accept" | "dismiss",
  canWrite: (page: Page) => boolean,
  policy: DestinationPolicy,
) {
  context.setDefaultTimeout(actionTimeout);
  context.setDefaultNavigationTimeout(30000);
  await context.grantPermissions([]);
  // Browser-side interception covers routable navigations across the entire context.
  // The headless shell itself has no desktop external-protocol dispatcher.
  await context.route(
    (url) => !["http:", "https:", "about:", "data:", "blob:"].includes(url.protocol),
    (route) => route.abort("blockedbyclient"),
  );
  await context.routeWebSocket("**/*", async (socket) => {
    const url = new URL(socket.url());
    url.protocol = url.protocol === "wss:" ? "https:" : "http:";
    if (await policy(url, false)) socket.connectToServer();
    else await socket.close();
  });
  context.on("dialog", (dialog) => void dialog[dialogs]().catch(() => {}));
  let clipboard: { origin: string; text: string } | undefined;
  const binding = `__write_${crypto.randomUUID().replaceAll("-", "")}`;
  await context.exposeBinding(binding, ({ page, frame }, text: unknown) => {
    if (!canWrite(page) || frame !== page.mainFrame() || typeof text !== "string") return false;
    clipboard = { origin: new URL(frame.url()).origin, text };
    return true;
  });
  await context.addInitScript(installClipboard, binding);
  await context.addInitScript(() => {
    const allowed = (url: string) =>
      !url || url === "about:blank" || /^https?:$/.test(new URL(url, location.href).protocol);
    const open = window.open;
    window.open = (url, ...args) =>
      allowed(String(url ?? "")) ? open.call(window, url, ...args) : null;
    for (const name of ["click", "auxclick", "submit"])
      addEventListener(
        name,
        (e) => {
          if (!(e.target instanceof Element)) return;
          const url = e.target.closest("a")?.href ?? e.target.closest("form")?.action;
          if (url && !allowed(url)) e.preventDefault();
        },
        true,
      );
  });
  return () => clipboard;
}

export function installClipboard(key: string) {
  const write = Reflect.get(window, key);
  Reflect.deleteProperty(window, key);
  const denied = () => new DOMException("Task clipboard access denied", "NotAllowedError");
  Object.defineProperty(Navigator.prototype, "clipboard", {
    value: Object.freeze({
      readText: async () => {
        throw denied();
      },
      writeText: async (value: string) => {
        if (window !== top || !(await write(String(value)))) throw denied();
      },
    }),
  });
  const exec = Document.prototype.execCommand;
  Document.prototype.execCommand = function (command, ...args) {
    return /^(copy|cut|paste)$/i.test(command) ? false : exec.call(this, command, ...args);
  };
  for (const name of ["copy", "cut", "paste"])
    addEventListener(name, (e) => e.preventDefault(), true);
}

// Chromium writes directly to the session directory with GUID filenames, ignoring page paths.
export async function downloads(browser: CDPSession, browserContextId: string, dir: string) {
  await browser.send("Browser.setDownloadBehavior", {
    behavior: "allowAndName",
    browserContextId,
    downloadPath: dir,
    eventsEnabled: true,
  });
}
