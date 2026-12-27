import { Refusal } from "@pool/core";
import type { Action, Observation } from "@pool/protocol";
import { type ElementHandle, type Page, selectors } from "playwright-core";

// A content-script selector runs in Playwright's isolated world. Detached spans transport
// serialized metadata via textContent without putting refs or review data into the page DOM.
function isolated() {
  const nodes = new Map<string, Element>();
  const metadata = (value: unknown) => {
    const result = document.createElement("span");
    result.textContent = JSON.stringify(value);
    return result;
  };
  function snapshot(prefix: string) {
    const old = new Map(Array.from(nodes, ([ref, node]) => [node, ref]));
    nodes.clear();
    const matches = document.querySelectorAll(
      "a,area[href],button,input,textarea,select,summary,canvas,[contenteditable],[role],[data-testid],h1,h2,h3",
    );
    const elements: Observation["elements"] = [];
    for (const node of matches) {
      if (!(node instanceof HTMLAreaElement) && !node.getClientRects().length) continue;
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

    return metadata({ url: location.href, title: document.title, elements });
  }
  function target(node: Element) {
    const control = node.closest("button,input,a[href],area[href]");
    let destination = location.href;
    let method = "",
      target = "";
    if (control instanceof HTMLButtonElement || control instanceof HTMLInputElement) {
      const form = control.form;
      if (form && (control.type === "submit" || control.type === "image")) {
        destination = control.hasAttribute("formaction") ? control.formAction : form.action;
        method = control.hasAttribute("formmethod") ? control.formMethod : form.method;
        target = control.hasAttribute("formtarget") ? control.formTarget : form.target;
      }
    } else if (control instanceof HTMLAnchorElement || control instanceof HTMLAreaElement) {
      destination = control.href;
      target = control.target;
    } else if (control instanceof SVGAElement) {
      destination = control.href.baseVal;
      target = control.target.baseVal;
    }
    const fields = Array.from(
      document.querySelectorAll<HTMLInputElement>("input,textarea,select"),
      (e) => [e.name, e.value, e.checked],
    );
    return {
      area: node instanceof HTMLAreaElement,
      url: location.href,
      testId: node.getAttribute("data-testid"),
      destination: new URL(String(destination), document.baseURI).href,
      // biome-ignore lint/performance/useDomNodeTextContent: bind approval to visible content only
      summary: document.body.innerText,
      payload: JSON.stringify([location.href, node.outerHTML, method, target, fields]),
    };
  }
  function query(_root: unknown, key: string) {
    if (key.startsWith("snapshot:")) return snapshot(key.slice(9));
    if (key.startsWith("focused:")) {
      const node = nodes.get(key.slice(8));
      if (!node || node !== document.activeElement) return null;
      const editable =
        node instanceof HTMLTextAreaElement ||
        (node instanceof HTMLInputElement &&
          ["text", "search", "url", "tel", "email", "password"].includes(node.type));
      return (editable && !node.disabled && !node.readOnly) ||
        (node instanceof HTMLElement && node.isContentEditable)
        ? node
        : null;
    }
    const review = key.startsWith("review:");
    const node = nodes.get(review ? key.slice(7) : key);
    if (!node?.isConnected) return null;
    return review ? metadata(target(node)) : node;
  }
  return {
    query,
    queryAll(root: unknown, key: string) {
      const result = query(root, key);
      return result ? [result] : [];
    },
  };
}

export const registered = selectors.register("poolnode", isolated, { contentScript: true });

export class Elements {
  #refs = new Set<string>();
  constructor(private page: Page) {
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) this.reset();
    });
  }
  reset() {
    this.#refs.clear();
  }
  async snapshot(): Promise<Observation> {
    const result = await this.page
      .locator(`poolnode=snapshot:${crypto.randomUUID()}`)
      .textContent();
    const observation: Observation = JSON.parse(String(result));
    this.#refs = new Set(observation.elements.map((e) => e.ref));
    return observation;
  }
  async get(ref: string) {
    const node = this.#refs.has(ref) && (await this.page.$(`poolnode=${ref}`));
    if (!node) throw new Refusal("stale", "Observe the page again");
    return node;
  }
  async focused(ref: string) {
    return (await this.page.locator(`poolnode=focused:${ref}`).count()) === 1;
  }
  async clickTarget(ref: string) {
    const result = await this.page.$(`poolnode=review:${ref}`);
    if (!result) throw new Refusal("stale", "Observe the page again");
    let target: {
      area: boolean;
      destination: string;
      url: string;
      testId: string | null;
      summary: string;
      payload: string;
    };
    try {
      target = JSON.parse(String(await result.textContent()));
    } finally {
      await result.dispose();
    }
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
