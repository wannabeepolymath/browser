import type { BrowserContext, CDPSession, Page } from "playwright-core";

export async function contain(context: BrowserContext, dialogs: "accept" | "dismiss") {
  context.setDefaultTimeout(5000);
  await context.grantPermissions([]);
  // Browser-side interception covers routable navigations across the entire context.
  // The headless shell itself has no desktop external-protocol dispatcher.
  await context.route(
    (url) => !["http:", "https:", "about:", "data:", "blob:"].includes(url.protocol),
    (route) => route.abort("blockedbyclient"),
  );
  context.on("dialog", (dialog) => void dialog[dialogs]().catch(() => {}));
  context.on("page", (page) => {
    page.on("filechooser", (chooser) => void chooser.setFiles([]).catch(() => {}));
  });

  let clipboard: { origin: string; text: string } | undefined;
  const binding = `__write_${crypto.randomUUID().replaceAll("-", "")}`;
  await context.exposeBinding(binding, ({ page, frame }, text: unknown) => {
    if (frame !== page.mainFrame() || typeof text !== "string") return false;
    clipboard = { origin: new URL(frame.url()).origin, text };
    return true;
  });
  await context.addInitScript((key) => {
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
  }, binding);
  return () => clipboard;
}

// Chromium writes directly to the session directory with GUID filenames, ignoring page paths.
export async function downloads(browser: CDPSession, page: Page, dir: string) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { targetInfo } = await cdp.send("Target.getTargetInfo");
    if (!targetInfo.browserContextId) throw new Error("Missing isolated context");
    await browser.send("Browser.setDownloadBehavior", {
      behavior: "allowAndName",
      browserContextId: targetInfo.browserContextId,
      downloadPath: dir,
      eventsEnabled: true,
    });
  } finally {
    await cdp.detach();
  }
}
