import { Refusal } from "@browzer/core";
import type { Action, Consequence, SnapshotDelta } from "@browzer/protocol";
import type { ElementHandle, Locator, Page } from "playwright-core";

import type { Aria, Marker, ReviewTarget } from "./isolated";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { cleanTable, describe, formatReview, markFields, redact } from "./isolated.ts";

export { redact };

export type ClickInfo = {
  site: string;
  name: string;
  nameConsequence: Consequence | "account" | null;
  destination: string;
  ambiguous: boolean;
  link: boolean;
  submits: boolean;
  method: string;
  implicitWrite: boolean;
  password: boolean;
  payment: boolean;
};

export async function boundedFrame(frame: Promise<unknown>, ms = 250) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timeout = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([frame, limit]);
  } finally {
    clearTimeout(timeout);
  }
}

// One action owns one window. Only the next read waits, never dispatch or its completion.
export function settleRequests(
  frame: (afterPaint: boolean) => Promise<unknown>,
  loaded: (signal: AbortSignal) => Promise<unknown>,
  kind: "click" | "navigation" | "scroll" = "click",
) {
  const end = new AbortController();
  const done = Promise.withResolvers<void>();
  const timer = setTimeout(stop, 3000);
  let accepting = true,
    seen = false,
    navigation = false,
    followed = false,
    responseUntil = 0,
    pending = 0;
  let drained: (() => void) | undefined;
  function stop() {
    clearTimeout(timer);
    end.abort();
    drained?.();
    done.resolve();
  }
  // A fetch handler can dispatch its next request at headers, before loadingFinished.
  function response() {
    if (!followed) responseUntil = performance.now() + 50;
  }
  function start(document: boolean) {
    if (end.signal.aborted || (document && kind !== "click")) return false;
    if (!accepting) {
      if (followed || performance.now() >= responseUntil) return false;
      followed = true;
    }
    seen = true;
    navigation ||= document;
    pending++;
    return true;
  }
  function finish() {
    if (--pending === 0) drained?.();
  }
  function drain() {
    accepting = false;
    if (pending && !end.signal.aborted)
      return new Promise<void>((resolve) => {
        drained = resolve;
      });
  }
  async function settle(frameSeen: boolean) {
    if (end.signal.aborted) return;
    // Navigation already awaited load. Only outstanding requests and new ones count.
    if (kind === "navigation") seen = pending > 0;
    // IntersectionObserver can dispatch after the animation frame callbacks.
    if (!frameSeen) await boundedFrame(frame(kind !== "click")).catch(() => {});
    if (!seen || end.signal.aborted) return;
    // Reopen just once for requests issued by the response handler.
    await drain();
    if (end.signal.aborted) return;
    accepting = !followed;
    followed = true;
    await boundedFrame(frame(true), 50).catch(() => {});
    await drain();
    if (navigation && !end.signal.aborted) await loaded(end.signal);
  }
  return {
    start,
    response,
    finish,
    stop,
    signal: end.signal,
    done: done.promise,
    dispatched: (frameSeen = false) => {
      void settle(frameSeen).then(stop, stop);
    },
  };
}

const stale = () => new Refusal("stale", "Observe the page again");

export type Reader = { agent: string; generation: number; since?: string | undefined };
type Baseline = { agent: string; generation: number; id: string; lines: string[] };
export class Elements {
  baseline: Baseline | undefined;
  #frames = 0;
  #refs = new Map<string, Locator>();
  constructor(private page: Page) {
    page.on("framenavigated", () => this.reset());
    page.on("close", () => this.reset());
    const changed = () => {
      this.#frames++;
      this.baseline = undefined;
    };
    page.on("frameattached", changed);
    page.on("framedetached", changed);
  }
  reset() {
    this.baseline = undefined;
    this.#refs = new Map();
  }
  #touched = false;
  async markInput(file?: ElementHandle) {
    this.baseline = undefined;
    this.#touched = true;
    if (file) return (await file.$("browzernode=mark"))?.dispose();
    await Promise.all(this.page.frames().map((f) => f.locator("browzernode=mark").textContent()));
  }
  async privateValues(): Promise<string[]> {
    if (!this.#touched) return [];
    const lists = await Promise.all(
      this.page
        .frames()
        .map(
          async (f) =>
            JSON.parse(String(await f.locator("browzernode=private").textContent())) as string[],
        ),
    );
    return [...new Set(lists.flat())].sort((a, b) => b.length - a.length);
  }
  async beforeEdit(node: ElementHandle<Element>) {
    if (!this.baseline) return;
    const result = await node.$("browzernode=sensitive").catch(() => null);
    if ((await result?.textContent().catch(() => null)) !== "false") this.baseline = undefined;
    await result?.dispose().catch(() => {});
  }
  async snapshot(scope?: string, reader?: Reader) {
    const root = scope ? this.#refs.get(scope) : this.page;
    if (!root || (scope && !(await this.#refs.get(scope)?.count()))) throw stale();
    const previous = this.baseline;
    const frames = this.#frames;
    this.reset();
    const refs = this.#refs;
    const tree = (await root.ariaSnapshotJSON({ mode: "ai" })) as Aria[];
    if (!scope)
      tree.push(...JSON.parse(String(await this.page.locator("browzernode=extras").textContent())));
    const secrets = await this.privateValues();
    const info: Promise<void>[] = [];
    const markers: Marker[] = [];
    const lines: string[] = [],
      refLines: number[] = [];
    const observation = describe(
      tree,
      this.page.url(),
      await this.page.title(),
      secrets,
      (ref, key, el, at, line) => {
        const locator = key.startsWith("x")
          ? this.page.locator(`browzernode=${key}`)
          : this.page.getByRef(key);
        refs.set(ref, locator);
        info.push(
          locator
            .locator("browzernode=info")
            .textContent({ timeout: 750 })
            .then((data) => {
              if (data) {
                const { invalid, state, file, canvas, ...facts } = JSON.parse(data);
                if (invalid || state || file || canvas)
                  markers.push({ at, line, reason: invalid, state, file, canvas });
                Object.assign(el, facts);
                el.tag = redact(el.tag, secrets);
                if (el.testId) el.testId = redact(el.testId, secrets).slice(0, 100);
              }
            })
            .catch(() => {}),
        );
      },
      { lines, refLines },
    );
    await Promise.all(info);
    markFields(observation, markers, secrets, lines);
    const eligible = reader && !scope && !observation.truncated && !secrets.length;
    const clean =
      eligible &&
      (
        await Promise.all(
          this.page.frames().map((frame) =>
            frame
              .locator("browzernode=populated")
              .textContent()
              .catch(() => null),
          ),
        )
      ).every((value) => value === "false");
    if (refs !== this.#refs) throw stale();
    if (!clean || frames !== this.#frames) return observation;
    const { agent, generation, since } = reader;
    this.baseline = { agent, generation, id: observation.id, lines };
    if (
      !previous ||
      previous.id !== since ||
      previous.agent !== agent ||
      previous.generation !== generation
    )
      return observation;

    const old = previous.lines;
    const limit = Math.min(old.length, lines.length);
    let prefix = 0,
      suffix = 0;
    while (prefix < limit && old[prefix] === lines[prefix]) prefix++;
    while (suffix < limit - prefix && old.at(-1 - suffix) === lines.at(-1 - suffix)) suffix++;
    const { text: _, ...metadata } = observation;
    const delta: SnapshotDelta = {
      ...metadata,
      truncated: false,
      prefix,
      suffix,
      lines: lines.slice(prefix, lines.length - suffix),
      refLines,
    };
    return Buffer.byteLength(JSON.stringify(delta)) < Buffer.byteLength(JSON.stringify(observation))
      ? delta
      : observation;
  }
  async table(node?: ElementHandle<Element>, offset = 0) {
    const refs = this.#refs;
    const data = await (node ?? this.page).$(`browzernode=${node ? `table:${offset}` : "tables"}`);
    if (!data) throw stale();
    try {
      const raw = JSON.parse(String(await data.textContent()));
      if (!raw) throw new Refusal("invalid_request", "The referenced element is not a table.");
      const result = cleanTable(raw, await this.privateValues(), refs);
      if (refs !== this.#refs) throw stale();
      if ("tables" in result)
        for (const { ref } of result.tables) refs.set(ref, this.page.locator(`browzernode=${ref}`));
      return result;
    } finally {
      await data.dispose();
    }
  }
  async get(ref: string, signal?: AbortSignal) {
    const locator = this.#refs.get(ref);
    const node = locator && (await locator.elementHandle(signal && { signal }).catch(() => null));
    if (!node) throw stale();
    if (this.#refs.get(ref) !== locator) {
      await node.dispose().catch(() => {});
      throw stale();
    }
    return node as ElementHandle<Element>;
  }
  async paste(node: ElementHandle<Element>, clip: { origin: string; text: string } | undefined) {
    const result = clip && (await node.$(`browzernode=paste:${encodeURIComponent(clip.text)}`));
    if (!result)
      throw new Refusal("denied", "Paste requires task text and a focused editable target");
    try {
      return {
        sourceOrigin: clip.origin,
        targetOrigin: JSON.parse(String(await result.textContent())) as string,
      };
    } finally {
      await result.dispose();
    }
  }
  async requestSubmit(ref: string) {
    // Return a count in the isolated world. A navigation can destroy the context
    // before Playwright adopts a returned element handle.
    if ((await this.#refs.get(ref)?.locator("browzernode=requestSubmit").count()) !== 1)
      throw stale();
  }
  inspector(node: ElementHandle<Element>, ref: string, signal: AbortSignal, submit = false) {
    // A sibling navigation expires agent refs, but this click still owns its node.
    const refs = this.#refs;
    return (mode: "playwright" | "recheck" | "dragReview") =>
      this.#clickTarget(node, ref, refs, mode, signal, submit);
  }
  async #clickTarget(
    node: ElementHandle<Element>,
    ref: string,
    refs: Map<string, Locator>,
    mode: "playwright" | "recheck" | "dragReview",
    signal: AbortSignal,
    submit: boolean,
  ) {
    const locator = refs.get(ref);
    if (!locator) throw stale();
    // Recompute the accessible name in Playwright's isolated world on every retry.
    const resolved = submit ? locator.locator("browzernode=submitted") : locator;
    const [accessible] = (await resolved.ariaSnapshotJSON({
      mode: "ai",
      depth: 1,
      signal,
    })) as Aria[];
    const name = accessible?.name ?? "";
    // A scoped tree replaces Playwright's ref table. Restore siblings without issuing
    // any new agent refs. A renamed element may receive a new Playwright id.
    await this.page.ariaSnapshotJSON({ mode: "ai", signal });
    if (refs.get(ref) !== locator) throw stale();
    const key = submit ? (mode === "recheck" ? "submitRecheck" : "submitReview") : mode;
    const result = await node.$(`browzernode=${key}`);
    if (!result) throw new Refusal("stale", "Observe the page again");
    let target: ReviewTarget;
    try {
      target = JSON.parse(String(await result.textContent()));
    } finally {
      await result.dispose();
    }
    if (!submit && accessible?.ref && !ref.endsWith(`-${accessible.ref}`)) {
      const updated = this.page.getByRef(accessible.ref);
      if ((await updated.locator("browzernode=same").count()) === 1) refs.set(ref, updated);
    }
    if (!/^https?:/.test(target.destination)) throw new Refusal("denied", "External protocol");
    return {
      ...formatReview(target, name, await this.privateValues(), (data) =>
        new Bun.CryptoHasher("sha256").update(data).digest("hex"),
      ),
      site: new URL(this.page.url()).origin,
    };
  }
}
export async function capture(
  page: Page,
  action: Extract<Action, { kind: "screenshot" }>,
  node?: ElementHandle<Element>,
) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { cssContentSize, cssLayoutViewport: v } = await cdp.send("Page.getLayoutMetrics");
    const box = node
      ? await node.evaluate((el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          return { x: x + scrollX, y: y + scrollY, width, height };
        })
      : action.fullPage
        ? cssContentSize
        : { x: v.pageX, y: v.pageY, width: v.clientWidth, height: v.clientHeight };
    const scale = Math.min(
      (action.width ?? Infinity) / box.width,
      (action.height ?? Infinity) / box.height,
      1,
    );
    const result = await cdp.send("Page.captureScreenshot", {
      clip: { ...box, scale },
      captureBeyondViewport: true,
    });
    return Buffer.from(result.data, "base64");
  } finally {
    await cdp.detach().catch(() => {});
  }
}
