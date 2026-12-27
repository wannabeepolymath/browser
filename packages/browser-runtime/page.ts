import { Refusal } from "@pool/core";
import type { Action, Observation } from "@pool/protocol";
import { type ElementHandle, type Locator, type Page, selectors } from "playwright-core";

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

// A content-script selector runs in Playwright's isolated world. Detached spans transport
// serialized metadata via textContent without putting refs or review data into the page DOM.
function isolated() {
  const nodes = new Map<string, Element>();
  // Keep field identities in the isolated document, never a transcript of host input.
  const edited = new Set<HTMLElement>();
  let reviewed: Element | undefined;
  const metadata = (value: unknown) => {
    const result = document.createElement("span");
    result.textContent = JSON.stringify(value);
    return result;
  };
  function target(node: Element) {
    const linkSelector = "a[*|href],area[href]";
    const link = node.closest(linkSelector);
    const activation = node.closest(`button,input,label,${linkSelector}`);
    const control = activation instanceof HTMLLabelElement ? activation.control : activation;
    const ancestor = control?.closest(linkSelector) ?? link;
    const ambiguous =
      (activation instanceof HTMLLabelElement && !!link && !!control) ||
      !!node.querySelector("button,input,a[*|href],select,textarea");
    let destination = location.href === "about:srcdoc" ? document.baseURI : location.href;
    let method = "",
      target = "";
    if (
      (control instanceof HTMLButtonElement || control instanceof HTMLInputElement) &&
      control.form &&
      (control.type === "submit" || control.type === "image")
    ) {
      const form = control.form;
      destination = control.hasAttribute("formaction") ? control.formAction : form.action;
      method = control.hasAttribute("formmethod") ? control.formMethod : form.method;
      target = control.hasAttribute("formtarget") ? control.formTarget : form.target;
    } else if (ancestor instanceof HTMLAnchorElement || ancestor instanceof HTMLAreaElement) {
      destination = ancestor.href;
      target = ancestor.target;
    } else if (ancestor instanceof SVGAElement) {
      destination = ancestor.href.baseVal;
      target = ancestor.target.baseVal;
    }
    destination = new URL(destination, document.baseURI).href;
    const form =
      control instanceof HTMLButtonElement || control instanceof HTMLInputElement
        ? control.form
        : node.closest("form");
    const controls = Array.from(form?.elements ?? []);
    const inputs = controls.filter((e): e is HTMLInputElement => e instanceof HTMLInputElement);
    const fields = Array.from(
      document.querySelectorAll<HTMLInputElement>("input,textarea,select"),
      (e) => [e.name, e.value, e.checked],
    );
    return {
      area: node instanceof HTMLAreaElement,
      url: location.href,
      testId: node.getAttribute("data-testid"),
      destination,
      ambiguous,
      link: !!ancestor && !method,
      submits: !!method,
      method,
      // A form with only unnamed edits and no action cannot send those edits by native GET.
      implicitWrite:
        !!form &&
        !form.hasAttribute("action") &&
        !form.hasAttribute("method") &&
        !control?.hasAttribute("formmethod") &&
        controls.some((e) => e instanceof HTMLTextAreaElement) &&
        !controls.some((e) => e.hasAttribute("name")),
      password: inputs.some((e) => e.type === "password"),
      payment: inputs.some(
        (e) =>
          /(?:^|\s)cc-/i.test(e.autocomplete) ||
          (e.inputMode === "numeric" && /^(card|cardnumber|cvv|cvc)$/i.test(e.name || e.id)),
      ),
      // Keep visible transaction terms, excluding unrelated page updates.
      // biome-ignore lint/performance/useDomNodeTextContent: include only rendered terms
      summary: form?.innerText ?? "",
      payload: JSON.stringify([
        location.href,
        node.outerHTML,
        destination,
        ancestor?.outerHTML,
        control?.outerHTML,
        method,
        target,
        fields,
      ]),
    };
  }
  function query(root: unknown, key: string): Element | null {
    if (key === "mark") {
      if (root instanceof HTMLInputElement && root.type === "file") {
        edited.add(root);
        return metadata(null);
      }
      let el = document.activeElement;
      while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
      if (
        document.hasFocus() &&
        el instanceof HTMLElement &&
        (el.isContentEditable ||
          el instanceof HTMLInputElement ||
          el instanceof HTMLTextAreaElement)
      )
        edited.add(el);
      return metadata(null);
    }
    if (key === "private") {
      const values = [];
      for (const el of edited) {
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          values.push(el.value);
          if (el instanceof HTMLInputElement && el.files)
            for (const f of el.files) values.push(f.name);
        } else {
          // biome-ignore lint/performance/useDomNodeTextContent: rendered line breaks matter
          values.push(el.innerText);
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) values.push(walker.currentNode.textContent);
        }
      }
      return metadata(values.filter(Boolean));
    }
    if (key.startsWith("select:")) {
      const [x, y] = key.slice(7).split(",").map(Number);
      const el = document.elementFromPoint(x ?? 0, y ?? 0);
      return el instanceof HTMLSelectElement && !el.matches(":disabled") ? el : null;
    }
    if (key === "options" && root instanceof HTMLSelectElement)
      return metadata(
        Array.from(root.options, (o) => ({
          label: o.label,
          value: o.value,
          selected: o.selected,
          disabled: o.matches(":disabled"),
        })),
      );
    if (key === "extras") {
      // AI snapshots omit image-map links, zero-size status outputs and some labels.
      nodes.clear();
      const extra = [];
      for (const el of document.querySelectorAll(
        "area[href],output:empty,label[data-testid],a[*|href]:not([href])",
      )) {
        if (!(el instanceof HTMLAreaElement) && !el.getClientRects().length) continue;
        const ref = `x${nodes.size}`;
        nodes.set(ref, el);
        extra.push({
          ref,
          role: el.localName,
          name: el.getAttribute("aria-label") ?? el.textContent ?? "",
        });
        if (nodes.size === 100) break;
      }
      return metadata(extra);
    }
    if (key.startsWith("x")) {
      const el = nodes.get(key);
      return el?.isConnected ? el : null;
    }
    if (!(root instanceof Element) || !root.isConnected) return null;
    if (key === "info")
      return metadata({
        tag: root.localName,
        testId: root.getAttribute("data-testid"),
      });
    if (key.startsWith("paste:")) {
      if (!document.hasFocus() || root !== document.activeElement) return null;
      const editable =
        root instanceof HTMLTextAreaElement ||
        (root instanceof HTMLInputElement &&
          ["text", "search", "url", "tel", "email", "password"].includes(root.type));
      if (
        !(editable && !root.disabled && !root.readOnly) &&
        !(root instanceof HTMLElement && root.isContentEditable)
      )
        return null;
      // No yield to page script between the focus check and the text edit.
      return document.execCommand("insertText", false, decodeURIComponent(key.slice(6)))
        ? metadata(location.origin)
        : null;
    }
    if (key === "same") return root === reviewed ? root : null;
    reviewed = root;
    return metadata(target(root));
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

type Aria = {
  role: string;
  ref?: string;
  name?: string;
  text?: string;
  children?: (Aria | string)[];
  checked?: boolean;
  disabled?: boolean;
  selected?: boolean;
  expanded?: boolean;
};

const stale = () => new Refusal("stale", "Observe the page again");

// ponytail: Exact matches in the current document only. Later documents, transformed or
// encoded copies and 1–2 character values aren't reliably protected (masking tiny strings
// mangles unrelated text and can reveal them by position). For stronger privacy, withhold
// observations until the human releases the session.
export function redact(text: string, values: string[]) {
  for (const value of values) text = text.replaceAll(value, "…");
  return text;
}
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
    const observation: Observation = {
      url: redact(this.page.url(), secrets).slice(0, 2048),
      title: redact(await this.page.title(), secrets).slice(0, 256),
      text: "",
      truncated: false,
      elements: [],
    };
    // Playwright may reuse eN across tabs, documents and snapshots. Only issue scoped keys.
    const prefix = crypto.randomUUID().slice(0, 12);
    const info: Promise<void>[] = [];
    let remaining = 16000 - JSON.stringify(observation).length;
    function visit(nodes: (Aria | string)[], page: Page, depth = 0) {
      for (const item of nodes) {
        const n = typeof item === "string" ? { role: "text", text: item } : item;
        const ref = n.ref && `${prefix}-${n.ref}`;
        const value = ["textbox", "searchbox", "combobox", "spinbutton"].includes(n.role)
          ? ""
          : n.text;
        const name = redact(n.name ?? "", secrets);
        const text = redact(value ?? "", secrets);
        const description = [
          " ".repeat(depth) + n.role,
          n.ref?.startsWith("x") ? name.slice(0, 100) : name,
          text,
          n.disabled && "disabled",
          n.checked && "checked",
          n.selected && "selected",
          n.expanded && "expanded",
        ]
          .filter(Boolean)
          .join(" ");
        const line = `${description}${ref ? ` [ref=${ref}]` : ""}\n`;
        const label = (name || text).slice(0, 100);
        const cost = line.length + (ref ? label.length + 180 : 0);
        if (cost > remaining) {
          observation.truncated = true;
          observation.text += description.slice(0, remaining);
          return;
        }
        remaining -= cost;
        observation.text += line;
        if (ref && n.ref) {
          const locator = n.ref.startsWith("x")
            ? page.locator(`poolnode=${n.ref}`)
            : page.getByRef(n.ref);
          refs.set(ref, locator);
          const el: Observation["elements"][number] = { ref, label, tag: n.role, testId: null };
          observation.elements.push(el);
          info.push(
            locator
              .locator("poolnode=info")
              .textContent({ timeout: 750 })
              .then((data) => {
                if (data) {
                  Object.assign(el, JSON.parse(data));
                  if (el.testId) el.testId = redact(el.testId, secrets).slice(0, 100);
                }
              })
              .catch(() => {}),
          );
        }
        if (n.children) visit(n.children, page, depth + 1);
        if (observation.truncated) return;
      }
    }
    visit(tree, this.page);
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
  async clickTarget(node: ElementHandle<Element>, ref: string) {
    const refs = this.#refs;
    const locator = refs.get(ref);
    if (!locator) throw stale();
    // Recompute the accessible name in Playwright's isolated world on every retry.
    const [accessible] = (await locator.ariaSnapshotJSON({ mode: "ai", depth: 1 })) as Aria[];
    const name = accessible?.name ?? "";
    // A scoped tree replaces Playwright's ref table. Restore siblings without issuing
    // any new agent refs. A renamed element may receive a new Playwright id.
    await this.page.ariaSnapshotJSON({ mode: "ai" });
    if (this.#refs.get(ref) !== locator) throw stale();
    const result = await node.$("poolnode=review");
    if (!result) throw new Refusal("stale", "Observe the page again");
    let target: Omit<ClickInfo, "site" | "name"> & {
      area: boolean;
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
    if (accessible?.ref && !ref.endsWith(`-${accessible.ref}`)) {
      const updated = this.page.getByRef(accessible.ref);
      if ((await updated.locator("poolnode=same").count()) === 1) refs.set(ref, updated);
    }
    if (!/^https?:/.test(target.destination)) throw new Refusal("denied", "External protocol");
    const { payload, summary, ...rest } = target;
    const secrets = await this.privateValues();
    return {
      ...rest,
      name: redact(name, secrets),
      site: new URL(this.page.url()).origin,
      details: JSON.stringify([
        redact([name, summary].filter(Boolean).join("\n"), secrets),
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
