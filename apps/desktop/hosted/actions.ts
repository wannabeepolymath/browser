import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { Action } from "@browzer/protocol";
import type { WebContents } from "electron";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { actionTimeout } from "../../../packages/browser-runtime/containment.ts";
import type { DestinationPolicy } from "../../../packages/browser-runtime/destinations";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { canvasPoint, type ClickFacts } from "../../../packages/browser-runtime/driver.ts";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { boundedFrame, settleRequests } from "../../../packages/browser-runtime/page.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { Refusal } from "../../../packages/core/index.ts";
import type { observations } from "./observe";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { pointerFor } from "./preview.ts";

export type HostedAction =
  | Extract<Action, { kind: "goto" | "back" | "forward" | "reload" | "fill" | "select" | "scroll" }>
  | { kind: "click" | "hover"; ref: string }
  | { kind: "type"; ref: string; text: string }
  | { kind: "press"; ref: string; key: string };

type Point = { x: number; y: number };

// Policy needs the origin. Only the local navigation guard needs the private URL.
export function policyFacts<T extends ClickFacts>(facts: T) {
  return facts.maskedDestination === undefined
    ? facts
    : { ...facts, destination: new URL(facts.destination).origin };
}

// Runs in the observation's isolated world with the exact original node as receiver.
function interact(this: HTMLElement, action: HostedAction & { point?: Point; prepare?: boolean }) {
  if (this.ownerDocument !== document || !this.isConnected) return;
  const range = action.kind === "fill" && this instanceof HTMLInputElement && this.type === "range";
  if (action.prepare) {
    if (Reflect.get(globalThis, "browzer").query(this, "file")) return "file";
    if (!range) return true;
  }
  if (action.kind === "scroll") {
    this.scrollBy(action.x, action.y);
    return true;
  }
  if (action.kind === "click") {
    if (!Reflect.get(globalThis, "browzer").enabled(this)) return false;
    if (this instanceof HTMLAreaElement) return true;
  }
  if (
    this.matches(":disabled") ||
    this.closest("[inert]") ||
    !this.checkVisibility({ visibilityProperty: true })
  )
    return false;
  if (action.kind === "click" || action.kind === "hover") {
    if (!action.point) {
      this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      return true;
    }
    const { x, y } = action.point;
    let hit = document.elementFromPoint(x, y);
    while (hit && !this.contains(hit)) {
      const inner = hit.shadowRoot?.elementFromPoint(x, y);
      if (!inner || inner === hit) return false;
      hit = inner;
    }
    return !!hit;
  }
  const { query } = Reflect.get(globalThis, "browzer");
  const changed = () => {
    query(this, "filled");
    this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    this.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  };
  if (range) {
    const editable = () => !this.readOnly && Reflect.get(globalThis, "browzer").enabled(this);
    if (action.prepare) {
      if (!editable()) return false;
      this.focus();
    }
    if (!this.matches(":focus") || !editable()) return false;
    if (action.prepare) return true;
    this.value = action.value.trim();
    return changed();
  }
  if (action.kind === "select" && this instanceof HTMLSelectElement) {
    const choices = JSON.parse(query(this, "options").textContent);
    const index = choices.findIndex(
      (o: HTMLOptionElement) => o.value === action.value || o.label === action.value,
    );
    if (index < 0 || choices[index].disabled) return false;
    this.selectedIndex = index;
    return changed();
  }
  this.focus();
  if (document.activeElement !== this) return false;
  if (action.kind === "press") return true;
  if (action.kind === "fill" || action.kind === "type") {
    if (action.kind === "fill") {
      if (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) this.select();
      else if (this.isContentEditable) document.execCommand("selectAll");
    }
    const value = action.kind === "type" ? action.text : action.value;
    const inserted = !!query(this, `paste:${encodeURIComponent(value)}`);
    if (inserted && action.kind === "fill") query(this, "filled");
    return inserted;
  }
  return false;
}

export function keyEvent(key: string) {
  const text = key.length === 1 ? key : key === "Enter" ? "\r" : "";
  const codes: Record<string, number> = {
    Enter: 13,
    Shift: 16,
    Control: 17,
    Alt: 18,
    Meta: 91,
    Home: 36,
    End: 35,
    PageUp: 33,
    PageDown: 34,
    Tab: 9,
    Backspace: 8,
    Escape: 27,
    ArrowLeft: 37,
    ArrowUp: 38,
    ArrowRight: 39,
    ArrowDown: 40,
    Delete: 46,
  };
  const windowsVirtualKeyCode =
    key.length === 1 ? key.toUpperCase().charCodeAt(0) : Object.hasOwn(codes, key) && codes[key];
  if (!windowsVirtualKeyCode) throw new Refusal("invalid_request", "Unknown key");
  return { key, text, windowsVirtualKeyCode };
}

export function actions(
  wc: WebContents,
  elements: ReturnType<typeof observations>,
  allows: DestinationPolicy,
  admit?: () => void,
) {
  const send = wc.debugger.sendCommand.bind(wc.debugger);
  // Overlapping actions keep independent deadlines but share the debugger's Network domain.
  const settling = new Map<ReturnType<typeof settleRequests>, boolean>();
  const borrowingNetwork = () => [...settling.values()].includes(true);
  function stopSettling() {
    for (const wait of settling.keys()) wait.stop();
  }
  async function mainContext() {
    const { frameTree } = await send("Page.getFrameTree");
    const { executionContextId } = await send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: "browzer-observe",
    });
    return executionContextId;
  }
  function watchRequests(
    target: ReturnType<typeof elements.current> | "navigation" | "scroll",
    temporaryNetwork = false,
  ) {
    if (target !== "scroll") stopSettling();
    const node = typeof target === "string" ? undefined : target;
    const client = wc.debugger;
    if (temporaryNetwork && !borrowingNetwork()) void send("Network.enable", {
      maxPostDataSize: 0, maxTotalBufferSize: 0, maxResourceBufferSize: 0,
    }).catch(() => {});
    const requests = new Set<string>();
    let documentId: string | undefined;
    const wait = settleRequests(
      async () => send("Runtime.evaluate", {
        contextId: node?.executionContextId ?? await mainContext(),
        expression: node
          ? "new Promise(r=>requestAnimationFrame(()=>setTimeout(r,0)))"
          : "new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))",
        awaitPromise: true,
      }, node?.session),
      async (signal) => {
        if (wc.isLoading()) await once(wc, "did-stop-loading", { signal });
      },
      typeof target === "string" ? target : "click",
    );
    function network(
      _: unknown,
      method: string,
      data: { requestId: string; frameId: string; type: string; redirectResponse?: unknown },
      session?: string,
    ) {
      if (!data.requestId) return;
      const id = `${session ?? ""}:${data.requestId}`;
      if (method === "Network.requestWillBeSent") {
        if (data.redirectResponse || requests.has(id)) return;
        const document = data.type === "Document" && data.frameId === node?.frameId;
        if ((document || data.type === "Fetch" || data.type === "XHR") && wait.start(document)) {
          if (document) documentId = id;
          requests.add(id);
        }
      } else if (method === "Network.responseReceived" && requests.has(id)) {
        wait.response();
      } else if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
        if (requests.delete(id)) wait.finish();
      }
    }
    // A document replacement can discard the old renderer's outstanding fetches
    // without delivering their loadingFinished events.
    function committed() {
      for (const id of requests) if (id !== documentId && requests.delete(id)) wait.finish();
    }
    client.on("message", network);
    wc.on("did-navigate", committed);
    wait.signal.addEventListener("abort", () => {
      client.off("message", network);
      settling.delete(wait);
      if (temporaryNetwork && !borrowingNetwork() && !wc.isDestroyed())
        void send("Network.disable", {}).catch(() => {});
      wc.off("did-navigate", committed);
    });
    settling.set(wait, temporaryNetwork);
    return wait;
  }
  async function check(url: string) {
    if (!(await allows(new URL(url), true))) throw new Refusal("denied", "Destination blocked");
  }
  function clickTarget(ref: string, checkPending?: () => void, deadline?: number, drag = false) {
    return preparation(checkPending, deadline).bounded(readTarget(ref, drag));
  }
  async function readTarget(ref: string, drag = false) {
    const { session, frameId, executionContextId, backendNodeId, submit, editable, role, ...info } =
      await elements.resolve(ref, undefined, drag);
    if (!/^https?:/.test(info.destination)) throw new Refusal("denied", "External protocol");
    if (
      info.area &&
      !(await elements.call(elements.current(ref), String(interact), { kind: "click", ref }, ref))
    )
      throw new Refusal("denied", "Target unavailable");
    return info;
  }
  async function act(
    action: HostedAction,
    before?: (dispatch?: boolean) => void,
    needsNetwork?: () => boolean,
  ) {
    if (!needsNetwork) return perform(action, before);
    let watch: ReturnType<typeof settleRequests> | undefined;
    try {
      await perform(action, (dispatch) => {
        before?.(dispatch);
        if (dispatch !== false)
          watch = watchRequests(action.kind === "scroll" ? "scroll" : "navigation", needsNetwork());
      });
      watch?.dispatched();
    } catch (error) {
      watch?.stop();
      throw error;
    }
  }
  async function perform(action: HostedAction, before?: (dispatch?: boolean) => void) {
    if (action.kind === "goto") {
      await check(action.url);
      before?.();
      admit?.();
      await wc.loadURL(action.url);
      return;
    }
    const history = wc.navigationHistory;
    if (action.kind === "back" || action.kind === "forward" || action.kind === "reload") {
      if (
        (action.kind === "back" && !history.canGoBack()) ||
        (action.kind === "forward" && !history.canGoForward())
      )
        return;
      before?.();
      const done = once(wc, "did-stop-loading", { signal: AbortSignal.timeout(30000) });
      if (action.kind === "reload") wc.reload();
      else if (action.kind === "back") history.goBack();
      else history.goForward();
      await done;
      return;
    }
    if (action.kind === "scroll" && !action.ref) {
      const executionContextId = await mainContext();
      before?.();
      await send("Runtime.evaluate", {
        contextId: executionContextId,
        expression: `scrollBy(...${JSON.stringify([action.x, action.y])})`,
      });
      return;
    }
    if (!("ref" in action) || !action.ref) throw new Refusal("stale", "Missing target");
    const ref = action.ref;
    const node = elements.current(ref);
    const { session } = node;
    if (action.kind === "click" || action.kind === "hover") {
      const deadline = performance.now() + actionTimeout;
      const target =
        action.kind === "click" ? await clickTarget(ref, undefined, deadline) : undefined;
      if (target) await preparation(undefined, deadline).bounded(check(target.destination));
      const input = pointer(ref, target?.area ?? false, undefined, action.kind, deadline);
      await input.hover(before);
      if (!target) return;
      if (!isDeepStrictEqual(target, await input.inspect()))
        throw new Refusal("stale", "Target changed");
      // The click point is for the owner's preview only; an action returns nothing.
      await input.dispatch();
      return;
    }
    const editing = action.kind === "fill" || action.kind === "type";
    if (editing) await send("Emulation.setFocusEmulationEnabled", { enabled: true }, session);
    try {
      if (action.kind === "fill") {
        // Focus can redirect or disable a slider. Check it before committing the value write.
        const prepare = { kind: "fill", prepare: true };
        const ready = await elements.call(node, String(interact), prepare, ref, () => before?.(false));
        if (ready === "file") throw new Refusal("invalid_request", "Only the owner can choose files");
        if (!ready) throw new Refusal("denied", "Target unavailable");
      }
      if (!(await elements.call(node, String(interact), action, ref, before)))
        throw new Refusal("denied", "Target unavailable");
    } finally {
      if (editing) await send("Emulation.setFocusEmulationEnabled", { enabled: false }, session);
    }
    if (action.kind === "press") {
      const { key, text, windowsVirtualKeyCode } = keyEvent(action.key);
      elements.current(ref);
      await send(
        "Input.dispatchKeyEvent",
        { type: "keyDown", key, text, windowsVirtualKeyCode },
        session,
      );
      await send("Input.dispatchKeyEvent", { type: "keyUp", key, windowsVirtualKeyCode }, session);
      await settled(node);
    } else if (wc.isLoading()) {
      await once(wc, "did-stop-loading", { signal: AbortSignal.timeout(30000) });
    }
    const notify = action.kind !== "scroll" && pointerFor(wc);
    if (notify) {
      const query = "function(key){return browzer.query(this,key)?.textContent ?? null}";
      const point = await elements.call(node, query, "center", ref).catch(() => null);
      if (point) notify(...(JSON.parse(point) as [number, number]));
    }
  }

  async function settled(node: ReturnType<typeof elements.current>, click = false) {
    const { session } = node;
    // Let the renderer process the input and its navigation request before observing again.
    const frame = send(
      "Runtime.evaluate",
      {
        contextId: node.executionContextId,
        expression: "new Promise(resolve=>requestAnimationFrame(resolve))",
        awaitPromise: true,
      },
      session,
    ).catch((error) => {
      if (
        !/Cannot find context|Execution context was destroyed|Inspected target navigated/i.test(
          String(error),
        )
      )
        throw error;
    });

    await (click ? boundedFrame(frame) : frame);
    if (wc.isLoading()) await once(wc, "did-stop-loading", { signal: AbortSignal.timeout(30000) });
  }

  const unavailable = () => new Refusal("denied", "Target unavailable");
  function preparation(checkPending?: () => void, deadline = performance.now() + actionTimeout) {
    let committed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    function check() {
      if (stopped || performance.now() >= deadline) throw unavailable();
      checkPending?.();
    }
    // CDP replies can stall. Race only preparation, never a press, and stop any
    // late probe before it can scroll or move the pointer after ownership changes.
    async function bounded<T>(work: Promise<T>) {
      const stop = Promise.withResolvers<never>();
      function poll() {
        try {
          check();
          timer = setTimeout(poll, Math.min(40, deadline - performance.now()));
        } catch (error) {
          stopped = true;
          stop.reject(error);
        }
      }
      poll();
      try {
        const result = await Promise.race([work, stop.promise]);
        if (!committed) check();
        return result;
      } finally {
        clearTimeout(timer);
      }
    }
    function commit(before?: () => void) {
      check();
      before?.();
      committed = true;
      clearTimeout(timer);
    }
    return { check, bounded, commit };
  }

  function pointer(
    ref: string,
    area: boolean,
    checkPending?: () => void,
    kind: "click" | "hover" = "click",
    deadline?: number,
    implicit = false,
    offset?: Point,
  ) {
    const node = elements.current(ref);
    const { session, backendNodeId } = node;
    let point: Point;
    const { check, bounded, commit } = preparation(checkPending, deadline);
    function available(at?: Point) {
      return elements.call(node, String(interact), { kind, ref, point: at }, ref, check);
    }
    async function candidate() {
      if (offset) return canvasPoint(offset, await elements.canvas(ref));
      const { quads } = await send("DOM.getContentQuads", { backendNodeId }, session);
      const q = quads[0];
      if (!q) throw new Refusal("stale", "Observe the page again");
      return { x: (q[0] + q[4]) / 2, y: (q[1] + q[5]) / 2 };
    }
    async function position() {
      for (;;) {
        check();
        if (await available()) {
          const at = await candidate();
          if (await available(at)) return at;
        }
        if (kind !== "click") throw unavailable();
        await delay(40);
      }
    }
    return {
      async hover(before?: () => void) {
        if (area || implicit) return;
        point = await bounded(position());
        elements.current(ref);
        before?.();
        await bounded(
          send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y }, session),
        );
        if (kind === "hover") pointerFor(wc)?.(point.x, point.y);
      },
      async inspect() {
        const target = await bounded(readTarget(ref));
        // After hover there are no retries: check the exact point we will press.
        if (offset && !isDeepStrictEqual(point, await bounded(candidate())))
          throw unavailable();
        if (!area && !implicit && !(await bounded(available(point)))) throw unavailable();
        return target;
      },
      async dispatch(beforeDispatch?: () => void, needsNetwork?: () => boolean) {
        if (!area && !implicit && !point) throw unavailable();
        check();
        elements.current(ref);
        // Chromium can queue form submission until after the next animation frame.
        // Keep the request guard installed until that navigation finishes.
        let pending = false;
        function navigation(
          _: unknown,
          name: string,
          data: { frameId: string; disposition: string },
        ) {
          if (
            name === "Page.frameRequestedNavigation" &&
            data.frameId === node.frameId &&
            data.disposition === "currentTab"
          )
            pending = true;
        }
        const stopped = () => {
          pending = false;
        };
        let watch: ReturnType<typeof settleRequests> | undefined;
        function dispatch() {
          beforeDispatch?.();
          watch = watchRequests(node, needsNetwork?.());
        }
        wc.debugger.on("message", navigation);
        wc.on("did-stop-loading", stopped);
        try {
          if (area || implicit) {
            const activate = implicit
              ? 'function(){return browzer.query(this,"requestSubmit")?.textContent}'
              : "function(){this.click();return true}";
            await bounded(
              elements.call(node, activate, null, ref, () => {
                commit(dispatch);
              }),
            );
          } else {
            dispatch();
            for (const type of ["mousePressed", "mouseReleased"])
              await send(
                "Input.dispatchMouseEvent",
                { type, x: point.x, y: point.y, button: "left", clickCount: 1 },
                session,
              );
          }
          await settled(node, true);
          if (pending) await once(wc, "did-stop-loading", { signal: AbortSignal.timeout(30000) });
          watch?.dispatched(true); // settled(node) already awaited the dispatch frame.
          return point;
        } catch (error) {
          watch?.stop();
          throw error;
        } finally {
          wc.debugger.off("message", navigation);
          wc.off("did-stop-loading", stopped);
        }
      },
    };
  }
  return {
    act, clickTarget, pointer, preparation,
    settledRead: () => settling.size ? Promise.all(Array.from(settling.keys(), wait => wait.done)) : undefined,
    stopSettling,
  };
}
