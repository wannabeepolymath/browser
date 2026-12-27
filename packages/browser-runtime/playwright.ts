import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { Refusal } from "@pool/core";
import type { Browser, CDPSession, FileChooser, Page } from "playwright-core";
import { contain, downloads } from "./containment";
import { type DestinationPolicy, expectNavigation, type intercept } from "./destinations";
import { diagnostics } from "./diagnostics";
import { activateReviewed, type PageDriver, type PageEvent, type SessionDriver } from "./driver";
import type { reserve } from "./identity";
import type { Options } from "./index";
import { clearMenu, sendInput } from "./input";
import { capture, Elements, redact } from "./page";
import type { Previews } from "./preview";

function playwrightPage(
  page: Page,
  clipboard: Awaited<ReturnType<typeof contain>>,
  writable: Set<Page>,
  previews: Previews,
  collectDiagnostics: boolean,
  onEdit: () => void,
  receive: (event: PageEvent) => void,
) {
  let generation = 0;
  let human = false;
  const elements = new Elements(page);
  const log = collectDiagnostics ? diagnostics(page, () => !human) : undefined;
  const keys = new Set<string>();
  const buttons = new Set<"left" | "middle" | "right">();
  let pending: { id: string; chooser: FileChooser } | undefined;
  function check(expected: number) {
    if (generation !== expected) throw new Refusal("stale", "Ownership changed");
  }
  writable.add(page);
  page.on("filechooser", async (chooser) => {
    if (!human) {
      void chooser.setFiles([]).catch(() => {});
      return;
    }
    const id = crypto.randomUUID();
    pending = { id, chooser };
    const accept = await chooser
      .element()
      .getAttribute("accept")
      .catch(() => null);
    if (pending?.id !== id || page.isClosed()) return;
    const extensions = (accept ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => /^\.[a-z0-9]+$/i.test(s))
      .map((s) => s.slice(1));
    receive({ type: "chooser", request: { id, multiple: chooser.isMultiple(), extensions } });
  });
  function navigated() {
    const url = new URL(page.url());
    receive({ type: "navigation", origin: /^https?:$/.test(url.protocol) ? url.origin : "null" });
  }
  navigated();
  page.on("framenavigated", (frame) => {
    pending = undefined;
    if (frame === page.mainFrame()) navigated();
  });
  page.once("close", () => {
    writable.delete(page);
    receive({ type: "closed" });
  });
  page.once("crash", () => receive({ type: "lost" }));
  const driver: PageDriver = {
    async setControl(next, isHuman, signal) {
      if (next === generation && human === isHuman) return;
      check(next - 1);
      if (human && !isHuman) {
        for (const key of keys) {
          await page.keyboard.up(key);
          keys.delete(key);
          signal?.throwIfAborted();
        }
        for (const button of buttons) {
          await page.mouse.up({ button });
          buttons.delete(button);
          signal?.throwIfAborted();
        }
        check(next - 1);
      }
      generation = next;
      human = isHuman;
      elements.reset();
      clearMenu(page);
      pending = undefined;
      if (human) writable.delete(page);
      else writable.add(page);
    },
    async humanInput(expected, input, signal) {
      check(expected);
      if (input.kind === "keyDown" || input.kind === "text" || input.kind === "paste")
        await elements.markInput();
      signal?.throwIfAborted();
      check(expected);
      const result = await sendInput(page, input, () => {
        signal?.throwIfAborted();
        check(expected);
        onEdit();
      });
      if (input.kind === "keyDown") keys.add(input.key);
      if (input.kind === "keyUp") keys.delete(input.key);
      if (input.kind === "down") buttons.add(input.button ?? "left");
      if (input.kind === "up") buttons.delete(input.button ?? "left");
      return result ?? undefined;
    },
    async answerFiles(expected, requestId, paths) {
      check(expected);
      if (pending?.id !== requestId) throw new Refusal("stale", "File chooser expired");
      const { chooser } = pending;
      if (
        paths &&
        (!paths.length ||
          (!chooser.isMultiple() && paths.length > 1) ||
          paths.some((p) => !isAbsolute(p) || !lstatSync(p, { throwIfNoEntry: false })?.isFile()))
      )
        throw new Refusal("invalid_request", "Choose individual files");
      await chooser.setFiles(paths ?? []);
      if (pending?.id === requestId) pending = undefined;
      if (paths) {
        onEdit();
        // A change handler can already have navigated away from the edited document.
        await elements.markInput(chooser.element()).catch(() => {});
      }
    },
    diagnostics: async () => log?.read(),
    preview: (options, onFrame) => previews.start(page, options, () => human, onFrame),
    close: () => page.close(),
    async execute(expected, action, allowed, acquireCapture) {
      check(expected);
      switch (action.kind) {
        case "goto":
          await page.goto(action.url);
          return;
        case "back":
          await page.goBack();
          return;
        case "forward":
          await page.goForward();
          return;
        case "reload":
          await page.reload();
          return;
        case "snapshot":
          return elements.snapshot(action.ref);
      }
      const node = action.ref ? await elements.get(action.ref) : undefined;
      try {
        check(expected);
        allowed?.();
        switch (action.kind) {
          case "text": {
            const text = node ? await node.innerText() : await page.innerText("body");
            return redact(text, await elements.privateValues());
          }
          case "scroll":
            if (node) await node.evaluate((el, { x, y }) => el.scrollBy(x, y), action);
            else await page.evaluate(({ x, y }) => window.scrollBy(x, y), action);
            return;
          case "screenshot": {
            const release = await acquireCapture?.();
            try {
              allowed?.();
              if ((await elements.privateValues()).length)
                throw new Refusal("denied", "Private fields are still populated");
              check(expected);
              allowed?.();
              const image = await capture(page, action, node);
              check(expected);
              return image;
            } finally {
              release?.();
            }
          }
        }
        if (!node) throw new Refusal("stale", "Missing target");
        switch (action.kind) {
          case "paste":
            return await elements.paste(node, clipboard());
          case "fill":
            await node.fill(action.value);
            return;
          case "select":
            await node.selectOption(action.value);
            return;
          case "hover":
            await node.hover();
            return;
        }
      } finally {
        await node?.dispose().catch(() => {});
      }
    },
    async inspectClick(expected, ref) {
      check(expected);
      const node = await elements.get(ref);
      try {
        const facts = await elements.clickTarget(node, ref);
        check(expected);
        return facts;
      } finally {
        await node.dispose().catch(() => {});
      }
    },
    async activate(owner, ref, expected, beforeDispatch, allowed, completed) {
      check(owner);
      const node = await elements.get(ref);
      try {
        allowed?.();
        const { area } = await elements.clickTarget(node, ref);
        const dispatch = () => (area ? node.dispatchEvent("click") : node.click());
        if (!expected) {
          check(owner);
          beforeDispatch?.();
          await dispatch();
          completed?.();
          return null;
        }
        const frame = await node.ownerFrame();
        check(owner);
        allowed?.();
        const result = await activateReviewed(
          expected,
          {
            mainFrame: frame === page.mainFrame(),
            hover: async () => {
              if (!area) await node.hover();
            },
            inspect: () => elements.clickTarget(node, ref),
            check: () => {
              check(owner);
              allowed?.();
            },
            expectNavigation: (destination, method) => expectNavigation(page, destination, method),
            dispatch,
          },
          beforeDispatch,
        );
        if (!result) completed?.();
        return result;
      } finally {
        await node.dispose().catch(() => {});
      }
    },
  };
  return { driver, stop: () => log?.stop() };
}

type Receive = (event: PageEvent) => void;
export async function playwrightSession(
  browser: Browser,
  cdp: CDPSession,
  previews: Previews,
  attach: Awaited<ReturnType<typeof intercept>>,
  policy: DestinationPolicy,
  identity: Awaited<ReturnType<typeof reserve>> | undefined,
  options: Options,
) {
  const { viewport } = options;
  const context = await browser.newContext({
    ...(viewport && { viewport }),
    ...(await identity?.load()),
    acceptDownloads: false,
    // Fetch interception is keyed by frame, which cannot cover worker-originated requests.
    serviceWorkers: "block",
  });
  try {
    const writable = new Set<Page>();
    const clipboard = await contain(
      context,
      options.dialogs ?? "dismiss",
      (page) => writable.has(page),
      policy,
    );
    const close = () => context.close();
    return {
      testContext: () => context,
      close,
      connect(
        directory: string,
        popup: (opener: PageDriver, adopt: (receive: Receive) => PageDriver) => boolean,
        lost: () => void,
        onEdit: () => void,
      ): SessionDriver {
        context.on("close", lost);
        const logs = new Set<() => void>();
        let disabled = false;
        function track(page: Page, receive: Receive) {
          const { driver, stop } = playwrightPage(
            page,
            clipboard,
            writable,
            previews,
            !disabled,
            onEdit,
            receive,
          );
          logs.add(stop);
          page.once("close", () => logs.delete(stop));
          page.on("popup", (child) => {
            const discard = () => child.close().catch(() => {});
            if (
              !popup(driver, (events) => {
                void attach(child, policy).catch(discard);
                return track(child, events);
              })
            )
              void discard();
          });
          return driver;
        }
        return {
          async openPage(receive) {
            const page = await context.newPage();
            try {
              await downloads(cdp, await attach(page, policy), directory);
              return track(page, receive);
            } catch (error) {
              await page.close().catch(() => {});
              throw error;
            }
          },
          async stopDiagnostics() {
            disabled = true;
            for (const stop of logs) stop();
          },
          ...(identity && { saveIdentity: () => identity.save(context) }),
          close,
        };
      },
    };
  } catch (error) {
    await context.close();
    throw error;
  }
}
