import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { Refusal } from "@browzer/core";
import { fileOrigin, type Ownership } from "@browzer/protocol";
import {
  type Browser,
  type CDPSession,
  type ElementHandle,
  type FileChooser,
  type Frame,
  type Page,
  type Request,
  type Response,
  selectors,
} from "playwright-core";
import { actionTimeout, contain, downloads } from "./containment";
import { type DestinationPolicy, expectNavigation, type intercept } from "./destinations";
import { diagnostics } from "./diagnostics";
import {
  activateReviewed,
  canvasPoint,
  checkClassification,
  dragFacts,
  type PageDriver,
  type PageEvent,
  pointerTarget,
  type SessionDriver,
} from "./driver";
import type { reserve } from "./identity";
import { IdentityError } from "./identity-crypt";
import type { Options } from "./index";
import { clearMenu, sendInput } from "./input";
import { isolated, pageMetadata } from "./isolated";
import { capture, Elements, redact, settleRequests } from "./page";
import type { Previews } from "./preview";

export const registered = selectors.register("browzernode", isolated, { contentScript: true });

// Read the document's security origin in the isolated world. A sandboxed
// frame can have a normal-looking URL but an opaque origin.
async function chooserOrigin(chooser: FileChooser) {
  const marker = await chooser.element().$("browzernode=fileOrigin");
  if (!marker) return;
  const value = await marker.textContent().finally(() => marker.dispose());
  return value ? fileOrigin.safeParse(JSON.parse(value)).data : undefined;
}

async function previewPoint(node: ElementHandle<Element>, key: string) {
  const marker = await node.$(`browzernode=${key}`);
  if (!marker) return;
  let point = await marker.textContent().finally(() => marker.dispose());
  for (let f = await node.ownerFrame(); f?.parentFrame(); f = f.parentFrame()) {
    const owner = await f.frameElement();
    const parent = await owner.$(`browzernode=frame:${point}`).finally(() => owner.dispose());
    if (!parent) return;
    point = await parent.textContent().finally(() => parent.dispose());
  }
  if (point) return JSON.parse(point) as [number, number];
}

function watchRequests(page: Page, signal?: AbortSignal, kind?: "navigation" | "scroll") {
  const requests = new WeakSet<Request>();
  const wait = settleRequests(
    (afterPaint) =>
      kind && afterPaint
        ? page.evaluate(
            () =>
              new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
          )
        : afterPaint
          ? page.evaluate(
              () =>
                new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0))),
            )
          : page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve))),
    (signal) => page.waitForLoadState("domcontentloaded", { signal }),
    kind,
  );
  function start(request: Request) {
    const type = request.resourceType();
    if (type !== "fetch" && type !== "xhr" && type !== "document") return;
    try {
      if (type === "document" && request.frame() !== page.mainFrame()) return;
    } catch {
      return; // A new child frame can request its document before it exists.
    }
    if (wait.start(type === "document")) requests.add(request);
  }
  function response(event: Response) {
    if (requests.has(event.request())) wait.response();
  }
  function finish(request: Request) {
    if (requests.delete(request)) wait.finish();
  }
  page.on("request", start);
  page.on("response", response);
  page.on("requestfinished", finish);
  page.on("requestfailed", finish);
  signal?.addEventListener("abort", wait.stop);
  wait.signal.addEventListener("abort", () => {
    signal?.removeEventListener("abort", wait.stop);
    page.off?.("request", start);
    page.off?.("response", response);
    page.off?.("requestfinished", finish);
    page.off?.("requestfailed", finish);
  });
  return wait;
}

export function playwrightPage(
  page: Page,
  clipboard: Awaited<ReturnType<typeof contain>>,
  ownership: (driver: PageDriver) => Ownership | undefined,
  previews: Previews,
  collectDiagnostics: boolean,
  onEdit: () => void,
  receive: (event: PageEvent) => void,
) {
  const human = () => ownership(driver)?.controller === "human";
  const elements = new Elements(page);
  const log = collectDiagnostics ? diagnostics(page, () => !human()) : undefined;
  const keys = new Set<string>();
  const buttons = new Set<"left" | "middle" | "right">();
  const settling = new Set<ReturnType<typeof settleRequests>>();
  function stopSettling(except?: ReturnType<typeof settleRequests>) {
    for (const watch of settling) if (watch !== except) watch.stop();
  }
  function begin(signal?: AbortSignal, kind?: "navigation" | "scroll") {
    if (!kind) stopSettling();
    const watch = watchRequests(page, signal, kind);
    settling.add(watch);
    watch.signal.addEventListener("abort", () => settling.delete(watch));
    return watch;
  }
  let closing = false;
  let pending: { id: string; chooser: FileChooser; frame?: Frame; url?: string } | undefined;
  function check(expected: number) {
    if (ownership(driver)?.generation !== expected) throw new Refusal("stale", "Ownership changed");
  }
  page.on("filechooser", async (chooser) => {
    if (!human()) {
      // Interception already suppresses the picker. setFiles([]) clears the owner's selection.
      void chooser
        .element()
        .dispose()
        .catch(() => {});
      return;
    }
    const id = crypto.randomUUID();
    pending = { id, chooser };
    const accept = await chooser
      .element()
      .getAttribute("accept")
      .catch(() => null);
    const frame = await chooser
      .element()
      .ownerFrame()
      .catch(() => null);
    const origin = frame ? await chooserOrigin(chooser).catch(() => undefined) : undefined;
    if (pending?.id !== id || page.isClosed() || frame?.isDetached()) return;
    if (frame) {
      pending.frame = frame;
      pending.url = frame.url();
    }
    const extensions = (accept ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => /^\.[a-z0-9]+$/i.test(s))
      .map((s) => s.slice(1));
    receive({
      type: "chooser",
      request: { id, multiple: chooser.isMultiple(), extensions, fileOrigin: origin },
    });
  });
  function navigated() {
    const url = new URL(page.url());
    receive({ type: "navigation", origin: /^https?:$/.test(url.protocol) ? url.origin : "null" });
  }
  navigated();
  page.on("framedetached", (frame) => {
    if (pending?.frame === frame) pending = undefined;
  });
  page.on("framenavigated", (frame) => {
    pending = undefined;
    if (frame === page.mainFrame()) navigated();
  });
  page.once("close", () => {
    stopSettling();
    receive({ type: "closed" });
  });
  page.once("crash", () => receive({ type: "lost" }));
  const driver: PageDriver = {
    async metadata(generation) {
      check(generation);
      const url = page.url();
      const [title, secrets] = await Promise.all([page.title(), elements.privateValues()]);
      check(generation);
      if (url === page.url()) return pageMetadata(url, title, secrets);
    },
    async releaseInputs() {
      for (const key of keys) {
        await page.keyboard.up(key);
        keys.delete(key);
      }
      for (const button of buttons) {
        await page.mouse.up({ button });
        buttons.delete(button);
      }
    },
    async setControl() {
      stopSettling();
      elements.reset();
      clearMenu(page);
      pending = undefined;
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
    async answerFiles(expected, requestId, paths, signal) {
      check(expected);
      if (pending?.id !== requestId) throw new Refusal("stale", "File chooser expired");
      const { chooser, frame, url } = pending;
      if (!paths) {
        pending = undefined;
        return;
      }
      if (frame) {
        const owner = await chooser.element().ownerFrame();
        check(expected);
        signal?.throwIfAborted();
        if (
          pending?.id !== requestId ||
          frame !== owner ||
          frame.isDetached() ||
          frame.url() !== url
        )
          throw new Refusal("stale", "File chooser expired");
      }
      if (
        !paths.length ||
        (!chooser.isMultiple() && paths.length > 1) ||
        paths.some((p) => !isAbsolute(p) || !lstatSync(p, { throwIfNoEntry: false })?.isFile())
      )
        throw new Refusal("invalid_request", "Choose individual files");
      signal?.throwIfAborted();
      await chooser.setFiles(paths);
      if (pending?.id === requestId) pending = undefined;
      onEdit();
      // A change handler can already have navigated away from the edited document.
      await elements.markInput(chooser.element()).catch(() => {});
    },
    download: (id) => log?.download(id),
    diagnostics: async () => log?.read(),
    preview: (options, onFrame) => previews.start(page, options, human, onFrame),
    close() {
      stopSettling();
      closing = true;
      return page.close();
    },
    async execute(expected, action, allowed, acquireCapture, signal, reader) {
      check(expected);
      async function dispatch(run: () => Promise<unknown>) {
        const watch = begin(signal, action.kind === "scroll" ? "scroll" : "navigation");
        try {
          const response = await run();
          // A scroll or empty history traversal still owes the previous page read.
          if (action.kind !== "scroll" && response !== null) stopSettling(watch);
          watch.dispatched();
          return undefined;
        } catch (error) {
          watch.stop();
          throw error;
        }
      }
      if (
        settling.size &&
        (action.kind === "snapshot" || (action.kind === "text" && !action.poll))
      ) {
        await Promise.all(Array.from(settling, (watch) => watch.done));
        signal?.throwIfAborted();
        check(expected);
        allowed?.();
      }
      switch (action.kind) {
        case "goto":
          return dispatch(() => page.goto(action.url));
        case "back":
          return dispatch(() => page.goBack());
        case "forward":
          return dispatch(() => page.goForward());
        case "reload":
          return dispatch(() => page.reload());
        case "snapshot":
          return elements.snapshot(action.ref, reader);
      }
      const node = action.ref ? await elements.get(action.ref) : undefined;
      try {
        check(expected);
        allowed?.();
        switch (action.kind) {
          case "table":
            return await elements.table(node, action.offset);
          case "text": {
            const text = node ? await node.innerText() : await page.innerText("body");
            return redact(text, await elements.privateValues());
          }
          case "scroll":
            await dispatch(() =>
              node
                ? node.evaluate((el, { x, y }) => el.scrollBy(x, y), action)
                : page.evaluate(({ x, y }) => window.scrollBy(x, y), action),
            );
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
        const notify = previews.pointer(page);
        if (notify && action.kind === "hover") {
          await node.$("browzernode=watchHover").catch(() => null);
          check(expected);
          allowed?.();
        }
        if (action.kind === "paste" || action.kind === "fill" || action.kind === "select") {
          if (action.kind === "fill") {
            const file = await node.$("browzernode=file");
            if (file) {
              await file.dispose();
              throw new Refusal("invalid_request", "Only the owner can choose files");
            }
          }
          await elements.beforeEdit(node);
          check(expected);
          allowed?.();
        }
        switch (action.kind) {
          case "paste":
            return await elements.paste(node, clipboard());
          case "fill":
          case "select":
            if (action.kind === "fill") await node.fill(action.value);
            else await node.selectOption(action.value);
            // An edit can navigate away before we record it in the original document.
            await node.$("browzernode=filled").catch(() => null);
            break;
          case "hover":
            await node.hover(signal ? { signal } : {});
            break;
        }
        if (notify) {
          const key = action.kind === "hover" ? "hoverPoint" : "center";
          const point = await previewPoint(node, key).catch(() => null);
          if (point) notify(point[0], point[1]);
        }
      } finally {
        await node?.dispose().catch(() => {});
      }
    },
    async inspectClick(owner, input, scope, submit) {
      const { target, offset } = pointerTarget(input);
      check(owner);
      if (!scope) throw new Refusal("stale", "Missing click scope");
      const ref = typeof target === "string" ? target : target.to;
      const source = await elements.get(ref, scope.signal);
      scope.defer(() => source.dispose());
      const node = submit ? await source.$("browzernode=submit") : source;
      if (!node) {
        const info = await source.$("browzernode=info");
        if (info) {
          scope.defer(() => info.dispose());
          if (JSON.parse(String(await info.textContent())).tag === "form")
            throw new Refusal("invalid_request", "Expected a field or submit button");
        }
        throw new Refusal("denied", "No available submit target");
      }
      if (submit) scope.defer(() => node.dispose());
      scope.check();
      const stale = () => new Refusal("stale", "Observe the page again");
      const failed = (error: unknown): never => {
        if (error instanceof Refusal) throw error;
        throw stale();
      };
      const inspect = elements.inspector(node, ref, scope.signal, submit);
      if (typeof target !== "string") {
        const from = await elements.get(target.from, scope.signal);
        scope.defer(() => from.dispose());
        const origin = elements.inspector(from, target.from, scope.signal);
        const read = async () =>
          dragFacts(
            await origin("dragReview").catch(failed),
            await inspect("dragReview").catch(failed),
          );
        const facts = await read();
        scope.dispatch = async (expected, before) => {
          const latest = await read();
          checkClassification(facts, latest);
          if (expected && latest.details !== expected.details) return { changed: latest };
          for (const [el, key] of [
            [from, "dragSource"],
            [node, "dragTarget"],
          ] as const) {
            const ok = await el.$(`browzernode=${key}`).catch(failed);
            if (!ok) throw stale();
            scope.defer(() => ok.dispose());
          }
          check(owner);
          before?.();
          try {
            const notify = previews.pointer(page);
            const result = await node.$(notify ? "browzernode=dragPoint" : "browzernode=drag");
            if (!result) throw stale();
            scope.defer(() => result.dispose());
            if (notify) {
              const point = await result.textContent().catch(() => null);
              if (point) notify(...(JSON.parse(point) as [number, number]));
            }
          } catch {
            throw new Refusal("outcome_unknown", "Drag result lost");
          }
          return null;
        };
        return facts;
      }
      const checkPoint = async (at: { x: number; y: number }) => {
        const info = await node.$("browzernode=info").catch(failed);
        if (!info) throw stale();
        scope.defer(() => info.dispose());
        canvasPoint(at, JSON.parse(String(await info.textContent())).canvas);
      };
      const read = (recheck = false) => inspect(recheck ? "recheck" : "playwright").catch(failed);
      if (offset) await checkPoint(offset);
      const facts = await read();
      check(owner);
      const main = page.url();
      scope.dispatch = async (expected, before) => {
        const frame = await node.ownerFrame().catch(() => null);
        const current = () => {
          scope.check();
          check(owner);
          if (page.url() !== main || frame?.url() !== facts.url || frame.isDetached())
            throw stale();
        };
        current();
        // Abort and takeover must stop pointer movement while waiting. A URL change
        // can still allow hover on an agent-owned tab. Recheck it before clicking.
        const hover = async () => {
          if (facts.area || facts.implicit) return;
          const options = { signal: scope.signal };
          try {
            await node.waitForElementState("enabled", options);
            await node.hover(offset ? { ...options, position: offset } : options);
          } catch {
            current();
            // A canvas shrinking under the pointer can make Playwright time out in hover.
            if (offset) await checkPoint(offset);
            throw stale();
          }
          current();
        };
        let report: (() => void) | undefined;
        let position: { x: number; y: number };
        const recheck = async () => {
          const latest = await read(true);
          if (offset) await checkPoint(offset);
          if (facts.area || facts.implicit) return latest;
          const hit = await node.$("browzernode=hit").catch(() => null);
          if (!hit) throw stale();
          scope.defer(() => hit.dispose());
          let point = await hit.textContent();
          position = JSON.parse(String(point))[2];
          // A hover handler can move the canvas underneath the pointer.
          if (
            offset &&
            (Math.abs(position.x - offset.x) >= 1 || Math.abs(position.y - offset.y) >= 1)
          )
            throw stale();
          for (let f = frame; f?.parentFrame(); f = f.parentFrame()) {
            const owner = await f.frameElement();
            scope.defer(() => owner.dispose());
            const parent = await owner.$(`browzernode=frame:${point}`);
            if (!parent) throw stale();
            scope.defer(() => parent.dispose());
            point = await parent.textContent();
          }
          const notify = !submit && previews.pointer(page);
          if (notify && point) {
            const [x, y] = JSON.parse(point);
            report = () => notify(x, y);
          }
          return latest;
        };
        // A cover arriving after the hit check can still steal the press. Proving
        // delivery across that gap would require an in-page event witness.
        const dispatch = async () => {
          const watch = begin(scope.signal);
          try {
            if (facts.implicit) {
              // requestSubmit queues a navigation outside Playwright's pointer wait.
              const navigation = frame
                ?.waitForNavigation({ waitUntil: "commit", timeout: actionTimeout })
                .catch(() => {});
              await elements.requestSubmit(ref);
              await navigation;
            } else if (facts.area) await node.dispatchEvent("click");
            else await node.click({ position, force: true, scroll: "none" });
            watch.dispatched();
            report?.();
            // A close can end Playwright's navigation wait before the close event.
            if (!closing && !page.isClosed()) return;
          } catch {
            // Even a browse click may have already reached the site.
          }
          watch.stop();
          throw new Refusal("outcome_unknown", "Click result lost");
        };
        if (expected) {
          const result = await activateReviewed(
            expected,
            {
              mainFrame: frame === page.mainFrame(),
              hover,
              inspect: recheck,
              check: current,
              expectNavigation: (destination, method) =>
                expectNavigation(page, destination, method),
              dispatch,
            },
            before,
          );
          // A renamed button may now mean a different operation. Let the next
          // observation trigger classification instead of reusing the old one.
          if (result && !facts.link && !facts.submits) throw stale();
          return result;
        }
        await hover();
        const latest = await recheck();
        current();
        checkClassification(facts, latest);
        before?.();
        await dispatch();
        return null;
      };
      return facts;
    },
    async activate(owner, _ref, expected, before, scope) {
      check(owner);
      if (!scope?.dispatch) throw new Refusal("stale", "Missing inspected target");
      return scope.dispatch(expected, before);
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
  const opening = browser.newContext({
    ...(viewport && { viewport }),
    ...(await identity?.load()),
    acceptDownloads: false,
    // Fetch interception is keyed by frame, which cannot cover worker-originated requests.
    serviceWorkers: "block",
  });
  const context = await opening.catch((error) => {
    if (identity) throw new IdentityError();
    throw error;
  });
  try {
    const writable = new WeakMap<Page, () => boolean>();
    const clipboard = await contain(
      context,
      options.dialogs ?? "dismiss",
      (page) => writable.get(page)?.() ?? false,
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
        ownership: (driver: PageDriver) => Ownership | undefined,
      ): SessionDriver {
        context.on("close", lost);
        let logs: Set<() => void> | undefined = new Set();
        function track(page: Page, receive: Receive) {
          const { driver, stop } = playwrightPage(
            page,
            clipboard,
            ownership,
            previews,
            !!logs,
            onEdit,
            receive,
          );
          writable.set(page, () => {
            const owner = ownership(driver);
            return !!owner && owner.controller !== "human";
          });
          logs?.add(stop);
          page.once("close", () => logs?.delete(stop));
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
            if (!logs) return;
            for (const stop of logs) stop();
            logs = undefined;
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
