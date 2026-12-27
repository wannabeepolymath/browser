import { Refusal } from "@pool/core";
import type { Action, Observation } from "@pool/protocol";
import type { ElementHandle, JSHandle, Page } from "playwright-core";

// Keep DOM identity in the renderer. A replacement node never inherits the previous node's ref.
export class Elements {
  #nodes: JSHandle<Map<string, Element>> | undefined;
  constructor(private page: Page) {
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) this.reset();
    });
  }

  reset() {
    void this.#nodes?.dispose().catch(() => {});
    this.#nodes = undefined;
  }

  async snapshot(): Promise<Observation> {
    this.#nodes ??= await this.page.evaluateHandle(() => new Map<string, Element>());
    return this.#nodes.evaluate(
      (nodes, prefix) => {
        const old = new Map(Array.from(nodes, ([ref, node]) => [node, ref]));
        nodes.clear();
        const matches = document.querySelectorAll(
          "a,button,input,textarea,select,summary,canvas,[contenteditable],[role],[data-testid],h1,h2,h3",
        );
        const elements: Observation["elements"] = [];
        for (const node of matches) {
          if (!node.getClientRects().length) continue;
          const ref: string = old.get(node) ?? `${prefix}-${elements.length}`;
          nodes.set(ref, node);
          const label =
            node.getAttribute("aria-label") ??
            (node as HTMLInputElement).labels?.[0]?.textContent ??
            node.textContent ??
            "";
          elements.push({
            ref,
            tag: node.localName,
            label: label.trim().slice(0, 100),
            testId: node.getAttribute("data-testid"),
          });
          if (elements.length === 250) break;
        }
        return { url: location.href, title: document.title, elements };
      },
      crypto.randomUUID().slice(0, 8),
    );
  }

  async get(ref: string) {
    const h = await this.#nodes?.evaluateHandle((nodes, key) => {
      const node = nodes.get(key);
      return node?.isConnected ? node : null;
    }, ref);
    const node = h?.asElement();
    if (!node) {
      await h?.dispose();
      throw new Refusal("stale", "Observe the page again");
    }
    return node as ElementHandle<Element>;
  }
}

export async function clickTarget(element: ElementHandle<Element>) {
  const target = await element.evaluate((node) => {
    const link = node.closest("a");
    const form = node.closest("form");
    const destination =
      link?.href || node.getAttribute("formaction") || form?.action || location.href;
    const fields = Array.from(
      document.querySelectorAll<HTMLInputElement>("input,textarea,select"),
      (e) => [e.name, e.value, e.checked],
    );
    return {
      url: location.href,
      testId: node.getAttribute("data-testid"),
      destination: new URL(destination, location.href).href,
      // biome-ignore lint/performance/useDomNodeTextContent: bind approval to visible content only
      summary: document.body.innerText,
      payload: JSON.stringify([location.href, node.outerHTML, fields]),
    };
  });
  if (!/^https?:/.test(target.destination)) throw new Refusal("denied", "External protocol");
  const { payload, summary, ...rest } = target;
  return {
    ...rest,
    details: JSON.stringify([
      summary,
      new Bun.CryptoHasher("sha256").update(payload).digest("hex"),
    ]),
  };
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
