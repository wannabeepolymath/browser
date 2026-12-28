import { Refusal } from "@pool/core";
import type { Action, Observation } from "@pool/protocol";
import { type ElementHandle, type Locator, type Page, selectors } from "playwright-core";

import { type Aria, describe, isolated, redact } from "./isolated";

export { redact } from "./isolated";

export type ClickInfo = {
  site: string;
  name: string;
  destination: string;
  ambiguous: boolean;
  link: boolean;
  submits: boolean;
  method: string;
  implicitWrite: boolean;
  password: boolean;
  payment: boolean;
};

export const registered = selectors.register("poolnode", isolated, { contentScript: true });
const reviewTextLimit = 4096;

const stale = () => new Refusal("stale", "Observe the page again");

export class Elements {
  #refs = new Map<string, Locator>();
  constructor(private page: Page) {
    page.on("framenavigated", () => this.reset());
  }
  reset() {
    this.#refs = new Map();
  }
  #touched = false;
  async markInput(file?: ElementHandle) {
    this.#touched = true;
    if (file) return (await file.$("poolnode=mark"))?.dispose();
    await Promise.all(this.page.frames().map((f) => f.locator("poolnode=mark").textContent()));
  }
  async privateValues(): Promise<string[]> {
    if (!this.#touched) return [];
    const lists = await Promise.all(
      this.page
        .frames()
        .map(
          async (f) =>
            JSON.parse(String(await f.locator("poolnode=private").textContent())) as string[],
        ),
    );
    return [...new Set(lists.flat())].sort((a, b) => b.length - a.length);
  }
  async snapshot(scope?: string): Promise<Observation> {
    const root = scope ? this.#refs.get(scope) : this.page;
    if (!root || (scope && !(await this.#refs.get(scope)?.count()))) throw stale();
    this.reset();
    const refs = this.#refs;
    const tree = (await root.ariaSnapshotJSON({ mode: "ai" })) as Aria[];
    if (!scope)
      tree.push(...JSON.parse(String(await this.page.locator("poolnode=extras").textContent())));
    const secrets = await this.privateValues();
    const info: Promise<void>[] = [];
    const observation = describe(
      tree,
      this.page.url(),
      await this.page.title(),
      secrets,
      (ref, key, el) => {
        const locator = key.startsWith("x")
          ? this.page.locator(`poolnode=${key}`)
          : this.page.getByRef(key);
        refs.set(ref, locator);
        info.push(
          locator
            .locator("poolnode=info")
            .textContent({ timeout: 750 })
            .then((data) => {
              if (data) {
                Object.assign(el, JSON.parse(data));
                el.tag = redact(el.tag, secrets);
                if (el.testId) el.testId = redact(el.testId, secrets).slice(0, 100);
              }
            })
            .catch(() => {}),
        );
      },
    );
    await Promise.all(info);
    if (refs !== this.#refs) throw stale();
    return observation;
  }
  async get(ref: string) {
    const locator = this.#refs.get(ref);
    const node = locator && (await locator.elementHandle().catch(() => null));
    if (!node) throw stale();
    if (this.#refs.get(ref) !== locator) {
      await node.dispose().catch(() => {});
      throw stale();
    }
    return node as ElementHandle<Element>;
  }
  async paste(node: ElementHandle<Element>, clip: { origin: string; text: string } | undefined) {
    const result = clip && (await node.$(`poolnode=paste:${encodeURIComponent(clip.text)}`));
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
  inspector(node: ElementHandle<Element>, ref: string) {
    // A sibling navigation expires agent refs, but this click still owns its node.
    const refs = this.#refs;
    return (recheck = false) => this.#clickTarget(node, ref, refs, recheck);
  }
  async #clickTarget(
    node: ElementHandle<Element>,
    ref: string,
    refs: Map<string, Locator>,
    recheck: boolean,
  ) {
    const locator = refs.get(ref);
    if (!locator) throw stale();
    // Recompute the accessible name in Playwright's isolated world on every retry.
    const [accessible] = (await locator.ariaSnapshotJSON({ mode: "ai", depth: 1 })) as Aria[];
    const name = accessible?.name ?? "";
    // A scoped tree replaces Playwright's ref table. Restore siblings without issuing
    // any new agent refs. A renamed element may receive a new Playwright id.
    await this.page.ariaSnapshotJSON({ mode: "ai" });
    if (refs.get(ref) !== locator) throw stale();
    const result = await node.$(recheck ? "poolnode=recheck" : "poolnode=playwright");
    if (!result) throw new Refusal("stale", "Observe the page again");
    let target: Omit<ClickInfo, "site" | "name"> & {
      area: boolean;
      url: string;
      testId: string | null;
      summary: string;
      payload: string;
      masked?: string[];
    };
    try {
      target = JSON.parse(String(await result.textContent()));
    } finally {
      await result.dispose();
    }
    if (accessible?.ref && !ref.endsWith(`-${accessible.ref}`)) {
      const updated = this.page.getByRef(accessible.ref);
      if ((await updated.locator("poolnode=same").count()) === 1) refs.set(ref, updated);
    }
    if (!/^https?:/.test(target.destination)) throw new Refusal("denied", "External protocol");
    const { payload, summary, masked = [], ...rest } = target;
    const secrets = [...(await this.privateValues()), ...masked].sort(
      (a, b) => b.length - a.length,
    );
    return {
      ...rest,
      name: redact(name, secrets),
      site: new URL(this.page.url()).origin,
      details: JSON.stringify([
        redact([name, summary].filter(Boolean).join("\n"), secrets).slice(0, reviewTextLimit),
        new Bun.CryptoHasher("sha256").update(JSON.stringify([payload, name])).digest("hex"),
      ]),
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
