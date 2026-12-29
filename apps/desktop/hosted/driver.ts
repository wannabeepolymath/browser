import type { Action } from "@browzer/protocol";
import type { Session, WebContents } from "electron";
import type { HostedClickScope } from "../../../packages/browser-runtime";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { pageMetadata } from "../../../packages/browser-runtime/isolated.ts";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { actionTimeout } from "../../../packages/browser-runtime/containment.ts";
import type {
  PageDriver,
  PageEvent,
  SessionDriver,
} from "../../../packages/browser-runtime/driver";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { activateReviewed, canvasPoint, checkClassification, dragFacts, pointerTarget } from "../../../packages/browser-runtime/driver.ts";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { Refusal } from "../../../packages/core/index.ts";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { policyFacts } from "./actions.ts";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { paste } from "./clipboard.ts";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { pointerFor } from "./preview.ts";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { hostedDiagnostics } from "./diagnostics.ts";
import type { HostedOptions, Popup } from "./windows";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { expectNavigation } from "./network.ts";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { createHostedSession } from "./windows.ts";

type Page = Awaited<ReturnType<ReturnType<typeof createHostedSession>["openPage"]>>;

type Receive = (event: PageEvent) => void;
type Effect = (dispatch?: boolean) => void;

type Activation = PageDriver["activate"];
export type HostedPageDriver = Omit<PageDriver, "activate"> & {
  activate(
    generation: number,
    ref: Parameters<Activation>[1],
    expected?: Parameters<Activation>[2],
    before?: () => void,
    scope?: Partial<HostedClickScope> & { native?: Popup },
  ): ReturnType<Activation>;
  discardClick?(): void;
  stopSettling?(): void;
  pauseDiagnostics?(generation: number): void;
};

async function adapt(
  page: Page,
  receive: Receive,
  logs: ReturnType<typeof hostedDiagnostics>,
  shared: boolean,
  effect?: Effect,
): Promise<HostedPageDriver> {
  const checkPending = () => effect?.(false);
  const { webContents: wc, control, elements } = page;
  wc.once("destroyed", () => {
    page.driver?.stopSettling?.();
    elements.discard();
    receive({ type: page.failure ? "lost" : "closed" });
  });
  wc.on("did-navigate", (_, url) =>
    receive({ type: "navigation", origin: /^https?:/.test(url) ? new URL(url).origin : "null" }),
  );
  wc.debugger.on("message", (_, method) => {
    if (method !== "Page.fileChooserOpened") return;
    const request = page.pendingFiles();
    const generation = control.generation();
    if (!request || generation === undefined) return;
    void page.fileHints(request.id, generation).then(
      (hints) => {
        if (page.pendingFiles()?.id === request.id)
          receive({ type: "chooser", request: { ...request, ...hints } });
      },
      () => {},
    ); // Navigation or handback can invalidate the chooser.
  });
  function check(generation: number) {
    if (wc.isDestroyed()) throw new Refusal("closed", "Page closed");
    if (generation !== control.owner().generation) {
      elements.discard();
      throw new Refusal("stale", "Ownership changed");
    }
  }
  const screenshot = async (action: Extract<Action, { kind: "screenshot" }>) => {
    if ((await elements.secrets()).length)
      throw new Refusal("denied", "Private fields are still populated");
    // CDP captures beyond the viewport can leave hidden pages without preview frames.
    const { cssContentSize: content, cssLayoutViewport: v } =
      await wc.debugger.sendCommand("Page.getLayoutMetrics");
    const box = action.ref
      ? await elements.call(
          elements.main(action.ref),
          `function(){
            const r=this.getBoundingClientRect(), x=Math.floor(r.x), y=Math.floor(r.y);
            return {x,y,width:Math.ceil(r.right)-x,height:Math.ceil(r.bottom)-y};
          }`,
          null,
          action.ref,
        )
      : action.fullPage
        ? content
        : undefined;
    if (
      box &&
      (box.x < 0 ||
        box.y < 0 ||
        box.width <= 0 ||
        box.height <= 0 ||
        box.x + box.width > v.clientWidth ||
        box.y + box.height > v.clientHeight)
    )
      throw new Refusal("denied", "Capture exceeds viewport");
    checkPending();
    const image = await wc.capturePage(box);
    // capturePage can return device pixels. Input and preview use CSS pixels.
    const { width, height } = box ?? { width: v.clientWidth, height: v.clientHeight };
    const scale = Math.min(
      (action.width ?? Infinity) / width,
      (action.height ?? Infinity) / height,
      1,
    );
    return image
      .resize({
        width: Math.max(1, Math.round(width * scale)),
        height: Math.max(1, Math.round(height * scale)),
      })
      .toPNG();
  };
  const diagnostics = await logs.watch(wc, control.human, page.transfers);
  const needsNetwork = () => !shared && !diagnostics?.networkActive();
  if (wc.isDestroyed() || page.failure) throw new Refusal("closed", "Page closed");
  return {
    ...(diagnostics && { download: diagnostics.download }),
    async metadata(generation) {
      // This read can finish during a later generation's click inspection.
      const current = () => !wc.isDestroyed() && !control.human() && control.owner().generation === generation;
      if (!current()) return;
      const url = wc.getURL();
      const secrets = await elements.secrets();
      if (current() && url === wc.getURL()) return pageMetadata(url, wc.getTitle(), secrets);
    },
    pauseDiagnostics: (generation) => {
      page.transfers?.controlChanged(true);
      diagnostics?.pause(generation);
    },
    discardClick: elements.discard,
    stopSettling: () => page.driver?.stopSettling?.(),
    async execute(generation, action, allowed, _acquireCapture, signal) {
      elements.discard();
      check(generation);
      if (action.kind === "snapshot" || action.kind === "table" || action.kind === "text") {
        const settling = action.kind !== "table" && !action.poll && page.driver?.settledRead?.();
        if (settling) {
          await settling;
          checkPending();
          check(generation);
        }
        const read = () => {
          if (action.kind === "snapshot") return page.snapshot(action.ref);
          if (action.kind === "table") return control.agent(elements.table, "read")(action.ref, action.offset);
          return control.agent(elements.text)(action.ref);
        };
        const retry = elements.retryOnReplacement();
        try {
          return await read();
        } catch (error) {
          if (!retry(error)) throw error;
          check(generation);
          checkPending();
          signal?.throwIfAborted();
          allowed?.();
          if (process.env.BROWZER_SMOKE_DIR) wc.emit("browzer-read-retry", action.kind);
          return read();
        }
      }
      return control.agent(async () => {
        check(generation);
        if ("ref" in action && action.ref) elements.main(action.ref);
        switch (action.kind) {
          case "screenshot": {
            const image = await screenshot(action);
            check(generation);
            return image;
          }
          case "paste":
            return paste(page, elements.main(action.ref).backendNodeId, effect);
          case "hover":
            await page.driver.act({ kind: "hover", ref: action.ref }, effect);
            return undefined;
          case "fill":
          case "select":
            await page.driver.act(action, effect);
            return undefined;
          case "back":
          case "forward":
          case "reload":
          case "goto":
          case "scroll":
            await page.driver.act(action, effect, needsNetwork);
            return undefined;
          default:
            throw new Refusal("invalid_request", "Unsupported driver action");
        }
      })();
    },
    async setControl(generation, human) {
      page.driver?.stopSettling?.();
      elements.discard();
      const old = control.owner().generation;
      if (generation === old && human === control.human()) return check(generation);
      check(generation - 1);
      if (human) {
        diagnostics?.pause(generation);
        await page.takeover();
      } else if (control.human()) {
        await page.handback(old, checkPending);
        diagnostics?.resume(generation);
      } else control.transferAgent();
      page.transfers?.controlChanged(human);
      check(generation);
    },
    async humanInput(generation, input) {
      elements.discard();
      check(generation);
      return (await page.humanInput(input, generation, logs.before(input, effect))) ?? undefined;
    },
    async answerFiles(generation, id, paths) {
      elements.discard();
      check(generation);
      await page.answerFiles(id, generation, async () => paths, logs.before(paths, effect));
    },
    preview(options, frame) {
      elements.discard();
      return page.preview(options, frame);
    },
    async diagnostics() {
      return diagnostics?.read();
    },
    close: page.destroy,
    async inspectClick(generation, input, _scope, submit) {
      const { target, offset } = pointerTarget(input);
      elements.discard();
      check(generation);
      return control.agent(async () => {
        const ref = typeof target === "string" ? target : target.to;
        elements.main(ref);
        if (typeof target !== "string") elements.main(target.from);
        const deadline = performance.now() + actionTimeout;
        if (offset)
          canvasPoint(offset, await page.driver.preparation(checkPending, deadline).bounded(elements.canvas(ref)));
        const node = submit
          ? await page.driver
              .preparation(checkPending, deadline)
              .bounded(elements.submitTarget(ref))
          : undefined;
        const bound = node && elements.bind(node);
        try {
          const { area, implicit, ...facts } = await page.driver.clickTarget(
            bound?.ref ?? ref,
            checkPending,
            deadline,
            typeof target !== "string",
          );
          const review =
            typeof target === "string"
              ? facts
              : dragFacts(await page.driver.clickTarget(target.from, checkPending, deadline, true), facts);
          check(generation);
          elements.retain(ref, facts.url, review, node);
          return policyFacts(review);
        } finally {
          bound?.expire();
        }
      })();
    },
    async activate(generation, activation, expected, beforeDispatch, scope) {
      const { target: inputRef, offset } = pointerTarget(activation);
      check(generation);
      return control.agent(async () => {
        let ref = typeof inputRef === "string" ? inputRef : inputRef.to;
        const retained = elements.consume(ref);
        try {
          // An approved submit must never fall back to clicking the source field.
          if (retained && "ref" in retained) ref = retained.ref;
          else if (expected?.submit) throw new Refusal("stale", "Observe the page again");
          elements.main(ref);
          const deadline = performance.now() + actionTimeout;
          const target = await page.driver.clickTarget(ref, checkPending, deadline, typeof inputRef !== "string");
          check(generation);
          if (typeof inputRef !== "string") {
            if (!retained?.facts) throw new Refusal("stale", "Observe the page again");
            const { area, implicit, ...to } = target;
            const from = await page.driver.clickTarget(inputRef.from, checkPending, deadline, true);
            const latest = dragFacts(from, to);
            checkClassification(retained.facts, latest);
            if (expected && latest.details !== expected.details)
              return { changed: policyFacts(latest) };
            const query = "function(key){return !!browzer.query(this,key)}";
            for (const [id, key] of [[inputRef.from, "dragSource"], [ref, "dragTarget"]] as const) {
              if (!(await elements.call(elements.main(id), query, key, id, checkPending)))
                throw new Refusal("denied", "Target unavailable");
            }
            const notify = pointerFor(wc);
            const dispatch = notify ? "function(){return browzer.query(this,'dragPoint')?.textContent ?? null}" : query;
            const delivered = await elements.call(elements.main(ref), dispatch, "drag", ref, () => {
              check(generation);
              effect?.();
              beforeDispatch?.();
            });
            if (!delivered) throw new Refusal("outcome_unknown", "Drag result lost");
            if (notify) notify(...(JSON.parse(delivered) as [number, number]));
            return null;
          }
          const input = page.driver.pointer(
            ref,
            target.area,
            checkPending,
            "click",
            deadline,
            target.implicit,
            offset,
          );
          let pressed = false;
          const dispatch = async () => {
            const notify = !expected?.submit && pointerFor(wc);
            let finish: (() => string | undefined) | undefined;
            try {
              const point = await input.dispatch(() => {
                check(generation);
                // The submit operation binds a temporary ref, even for a link.
                if (scope && !target.submits && ref === inputRef)
                  finish = page.capturePopup(elements.main(ref).executionContextId, scope.native);
                effect?.();
                beforeDispatch?.();
                pressed = true;
              }, needsNetwork);
              if (notify && point) notify(point.x, point.y);
            } finally {
              const popup = finish?.();
              if (scope && popup) scope.popup = popup;
            }
          };
          if (!expected) {
            if (!retained?.facts) throw new Refusal("stale", "Observe the page again");
            await input.hover(checkPending);
            const { area, implicit, ...latest } = await input.inspect();
            checkClassification(retained.facts, latest);
            await dispatch();
            return null;
          }
          // Recover the full URL only from the inspection whose digest was approved.
          const original = retained?.facts;
          if (
            original?.maskedDestination !== undefined &&
            expected.details === original.details &&
            expected.destination === policyFacts(original).destination
          )
            expected = { ...expected, destination: original.destination };
          const result = await activateReviewed(expected, {
            dispatch,
            hover: () => input.hover(checkPending),
            mainFrame: true,
            async inspect() {
              const { area, implicit, ...facts } = await input.inspect();
              return facts;
            },
            check: () => check(generation),
            expectNavigation: (destination, method) => expectNavigation(wc, destination, method),
          }).catch((error) => {
            // Reviewed dispatch assumes a press was sent. Area resolution can fail before it.
            if (!pressed && error.code === "outcome_unknown")
              throw new Refusal("denied", "Target unavailable");
            throw error;
          });
          return result && { changed: policyFacts(result.changed) };
        } finally {
          retained?.expire?.();
        }
      })();
    },
  };
}

type HostedSessionDriver = Omit<SessionDriver, "openPage"> & {
  openPage(
    receive: Receive,
    effect?: Effect,
    signal?: AbortSignal,
    popup?: string,
  ): Promise<HostedPageDriver>;
  discardPopup?(id: string): Promise<void>;
};

export function hostedDriver(
  directory: string,
  options: HostedOptions,
  owner?: Session,
): HostedSessionDriver {
  const allowed = new Set<string>();
  const listeners = new WeakMap<WebContents, (origin: string) => void>();
  const session = createHostedSession(
    directory,
    owner ? { ...options, sharedSites: { allowed, listeners } } : options,
    owner,
  );
  // Ordinary diagnostics retain network paths and page-controlled messages.
  const logs = hostedDiagnostics(!!owner);
  return {
    ...(owner && {
      async allowOrigin(origin: string) {
        allowed.add(origin);
      },
    }),
    discardPopup: session.discardPopup,
    async openPage(receive, effect, signal, popup) {
      const page = await session.openPage(signal, popup);
      if (owner) {
        const wc = page.webContents;
        listeners.set(wc, (origin) => receive({ type: "siteBlocked", origin }));
        // Inline documents can navigate without a network request. Bootstrap is complete.
        wc.on("will-frame-navigate", (event) => {
          if (URL.parse(event.url)?.protocol !== "https:") event.preventDefault();
        });
      }
      return adapt(page, receive, logs, !!owner, effect);
    },
    stopDiagnostics: async () => logs.stop(),
    close: session.destroy,
  };
}
