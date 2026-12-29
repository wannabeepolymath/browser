import { fileAdvice, type Observation, type TableResult } from "@browzer/protocol";

type Invalid = "missing" | "format" | "range" | "other";

// A content-script selector runs in Playwright's isolated world. Detached spans transport
// serialized metadata via textContent without putting refs or review data into the page DOM.
export function isolated() {
  const nodes = new Map<string, Element>();
  // Keep field identities in the isolated document, never a transcript of host input.
  const edited = new Set<HTMLElement>();
  const agentFilled = new WeakMap<Element, string>();
  let reviewed: Element | undefined;
  let point: [number, number] | undefined;
  function moved(e: PointerEvent) {
    if (e.isTrusted) point = [e.clientX, e.clientY];
  }
  function* ancestors(el: Element | null, slots = false) {
    while (el) {
      yield el;
      el =
        (slots ? el.assignedSlot : null) ??
        el.parentElement ??
        (el.getRootNode() as ShadowRoot).host;
    }
  }
  function translated(el: Element) {
    const { transform, scale, rotate } = getComputedStyle(el);
    if (el.currentCSSZoom !== 1) return false;
    if (scale !== "none" && scale !== "1") return false;
    if (rotate !== "none" && rotate !== "0deg") return false;
    if (transform === "none") return true;
    const matrix = new DOMMatrix(transform);
    matrix.m41 = matrix.m42 = matrix.m43 = 0;
    return matrix.isIdentity;
  }
  function blocked(el: Element, target: Element) {
    // Native :disabled on controls already accounts for a fieldset's first legend.
    return (
      el.matches("[inert]") ||
      (el.matches(":disabled") && (el === target || !(el instanceof HTMLFieldSetElement)))
    );
  }
  function enabled(node: Element) {
    let aria: boolean | undefined;
    for (const el of ancestors(node)) {
      if (blocked(el, node)) return false;
      const value = el.getAttribute("aria-disabled")?.toLowerCase();
      if (value === "true" || value === "false") aria ??= value === "false";
    }
    return aria ?? true;
  }
  function hit(root: Element, at = point) {
    if (!at || !enabled(root)) return null;
    let [x, y] = at;
    if (root instanceof HTMLIFrameElement) {
      const box = root.getBoundingClientRect(),
        css = getComputedStyle(root);
      x += box.left + root.clientLeft + Number.parseFloat(css.paddingLeft);
      y += box.top + root.clientTop + Number.parseFloat(css.paddingTop);
    }
    let el = document.elementFromPoint(x, y);
    while (el?.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (inner === el) break;
      el = inner;
    }
    let found = false;
    for (; el; el = el.parentElement ?? (el.getRootNode() as ShadowRoot).host) {
      if (el === root) found = true;
      if (blocked(el, root)) return null;
      if (root instanceof HTMLIFrameElement) {
        const { transform, scale, rotate } = getComputedStyle(el);
        if (el.currentCSSZoom !== 1 || scale !== "none" || rotate !== "none") return null;
        if (transform !== "none") {
          const m = new DOMMatrixReadOnly(transform);
          if (!m.is2D || m.a !== 1 || m.b !== 0 || m.c !== 0 || m.d !== 1) return null;
        }
      }
    }
    if (!found) return null;
    if (root instanceof HTMLIFrameElement) return metadata([x, y]);
    // Playwright click positions are relative to the padding box after hover.
    const box = root.getBoundingClientRect(),
      css = getComputedStyle(root);
    return metadata([
      x,
      y,
      {
        x: x - box.left - Number.parseInt(css.borderLeftWidth, 10),
        y: y - box.top - Number.parseInt(css.borderTopWidth, 10),
      },
    ]);
  }
  const metadata = (value: unknown) => {
    const result = document.createElement("span");
    result.textContent = JSON.stringify(value);
    return result;
  };
  function* documentFields() {
    const roots: (Document | ShadowRoot)[] = [document];
    for (const root of roots) {
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) roots.push(el.shadowRoot);
        if (
          el instanceof HTMLInputElement ||
          el instanceof HTMLTextAreaElement ||
          el instanceof HTMLSelectElement
        )
          yield el;
      }
    }
  }
  function sensitive(e: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement) {
    return (
      e.type === "password" ||
      e.type === "file" ||
      /(?:^|\s)cc-/i.test(e.autocomplete) ||
      /^(card|card[-_ ]?number|cvv|cvc)$/i.test(e.name || e.id)
    );
  }
  const implicitField = (e: Element): e is HTMLInputElement =>
    e instanceof HTMLInputElement &&
    /^(text|search|tel|url|email|password|date|month|week|time|datetime-local|number)$/.test(
      e.type,
    );
  const submitButton = (e: Element | null): e is HTMLButtonElement | HTMLInputElement =>
    (e instanceof HTMLButtonElement || e instanceof HTMLInputElement) &&
    (e.type === "submit" || e.type === "image");
  function submitTarget(source: Element) {
    if (!source.isConnected || !enabled(source)) return null;
    if (source instanceof HTMLElement && edited.has(source)) return null;
    if (source.matches("a[*|href],area[href]") || submitButton(source)) return source;
    if (!implicitField(source) || sensitive(source) || !source.form) return null;
    const form = source.form;
    // form.elements omits image submitters. Include external form= controls in tree order.
    const tree = source.getRootNode() as Document | ShadowRoot;
    for (const el of tree.querySelectorAll<HTMLInputElement | HTMLButtonElement>("button,input")) {
      if (el.form === form && submitButton(el)) return enabled(el) ? el : null;
    }
    return Array.from(form.elements).filter(implicitField).length === 1 ? source : null;
  }
  let submission: { source: Element; node: Element } | undefined;
  function target(node: Element, implicit = false, drag = false) {
    const linkSelector = "a[*|href],area[href]";
    // A drop never activates a link or submits a form. Review and mask the page URL.
    const link = drag ? null : node.closest(linkSelector);
    const activation = drag ? null : node.closest(`button,input,label,${linkSelector}`);
    const control = activation instanceof HTMLLabelElement ? activation.control : activation;
    const ancestor = control?.closest(linkSelector) ?? link;
    const ambiguous =
      (activation instanceof HTMLLabelElement && !!link && !!control) ||
      !!node.querySelector("button,input,a[*|href],select,textarea");
    let destination = location.href === "about:srcdoc" ? document.baseURI : location.href;
    let method = "",
      target = "";
    let submitter: [string, string] | undefined;
    if (implicit && node instanceof HTMLInputElement && node.form) {
      destination = node.form.action;
      method = node.form.method;
      target = node.form.target;
    } else if (submitButton(control) && control.form) {
      const form = control.form;
      submitter = [control.name, control.value];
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
    const container =
      form ??
      ancestors(node).find(
        (el): el is HTMLElement =>
          el instanceof HTMLElement && el.matches('form,dialog,[role="dialog"]'),
      );
    // biome-ignore lint/performance/useDomNodeTextContent: only rendered terms belong in the review
    const terms = container ? container.innerText : "";
    const pairs: string[] = [],
      masked: string[] = [];
    const fields = [];
    for (const e of documentFields()) {
      if (["hidden", "button", "submit", "reset", "image"].includes(e.type)) continue;
      const label = e.name || e.getAttribute("aria-label") || e.id || e.type;
      const values =
        e instanceof HTMLSelectElement
          ? Array.from(e.selectedOptions, (o) => o.value)
          : e instanceof HTMLInputElement && e.files
            ? Array.from(e.files, (f) => f.name)
            : [e.value];
      const privateField = sensitive(e);
      if (privateField) masked.push(...values.filter(Boolean));
      // Mask echoes from the whole document, but bind only the transaction's fields.
      if (
        container instanceof HTMLFormElement && e.form
          ? e.form !== container
          : container && !ancestors(e).some((el) => el === container)
      )
        continue;
      const toggle = e instanceof HTMLInputElement && (e.type === "checkbox" || e.type === "radio");
      fields.push([label, values, toggle && e.checked]);
      if (privateField) continue;
      pairs.push(
        `${label}: ${values.join(", ")}${toggle ? (e.checked ? " (checked)" : " (unchecked)") : ""}`,
      );
    }
    return {
      area: node instanceof HTMLAreaElement,
      implicit,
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
      masked,
      summary: [terms, ...pairs].filter(Boolean).join("\n"),
      payload: JSON.stringify([destination, ambiguous, method, target, submitter, terms, fields]),
    };
  }
  const table = 'table,[role~="table" i],[role~="grid" i]';
  const row = 'tr,[role~="row" i]';
  const cell =
    'th,td,[role~="cell" i],[role~="gridcell" i],[role~="columnheader" i],[role~="rowheader" i]';
  const fields =
    'input,textarea,select,[contenteditable]:not([contenteditable=false]),[role~="textbox" i],[role~="searchbox" i],[role~="combobox" i],[role~="spinbutton" i]';
  function visible(el: Element) {
    return el.checkVisibility({ visibilityProperty: true }) && !el.closest(fields);
  }
  function rendered(el: Element) {
    if (el instanceof HTMLElement && !el.querySelector(fields) && visible(el))
      // biome-ignore lint/performance/useDomNodeTextContent: preserve rendered whitespace
      return el.innerText.trim();
    const words = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const { parentElement, textContent } = walker.currentNode;
      if (parentElement && visible(parentElement)) words.push(textContent);
    }
    return words.join(" ").replace(/\s+/g, " ").trim();
  }
  function readTable(el: Element, offset: number, listing = false) {
    const body = [...el.querySelectorAll(row)].filter((r) => r.closest(table) === el && visible(r));
    const cells = (r: Element) =>
      [...r.querySelectorAll(cell)].filter((c) => c.closest(row) === r && visible(c));
    const [first] = body;
    const head = body.filter((r) => r.closest("thead")?.closest(table) === el);
    const headers = first && cells(first);
    if (first && !head.length && headers?.length && headers.every((c) => c.matches("th")))
      head.push(first);
    const total = body.length - head.length;
    const pending: { until: number; text: string }[] = [];
    function expand(r: Element, index: number) {
      const values: string[] = [];
      for (const [i, span] of pending.entries())
        if (span && span.until > index) values[i] = span.text;
      let i = 0;
      for (const cell of cells(r)) {
        while (values[i] !== undefined) i++;
        const text = rendered(cell);
        const width = cell instanceof HTMLTableCellElement ? cell.colSpan : 1;
        const height = cell instanceof HTMLTableCellElement ? cell.rowSpan || total : 1;
        for (let j = 0; j < width; j++, i++) {
          values[i] = text;
          if (height > 1) pending[i] = { until: index + height, text };
        }
      }
      return Array.from(values, (v) => v ?? "");
    }
    let clipped = false;
    // ponytail: Keep whole cells when a single row overflows. Cell offsets could recover the rest.
    function fit(values: string[], budget: number) {
      for (const [i, value] of values.entries()) {
        budget -= JSON.stringify(value).length + 1;
        if (budget < 0) {
          clipped = true;
          return values.slice(0, i);
        }
      }
      return values;
    }
    // ponytail: Last header tier supplies column names. Join tiers for grouped headers later.
    const columns = fit(head.map(expand).at(-1) ?? [], 7900);
    pending.length = 0;
    const rows: string[][] = [];
    if (listing) return { columns, total, rows, offset, truncated: false };
    let remaining = 15800 - JSON.stringify(columns).length;
    for (const [i, r] of body.filter((r) => !head.includes(r)).entries()) {
      const values = expand(r, i);
      if (i < offset) continue;
      const fitted = fit(values, remaining - 2);
      if (fitted !== values) {
        if (!rows.length) rows.push(fitted);
        break;
      }
      rows.push(values);
      remaining -= JSON.stringify(values).length + 1;
    }
    const nextOffset = offset + rows.length;
    const more = nextOffset < total;
    const truncated = clipped || more;
    return {
      columns,
      total,
      rows,
      offset,
      truncated,
      ...(more && { nextOffset }),
    };
  }
  let dragSource: Element | undefined;
  function center(el: Element) {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2,
      y = r.top + r.height / 2;
    return hit(el, [x, y]) ? { clientX: x, clientY: y } : null;
  }
  // ponytail: Visible main-document centers only. Untrusted DOM events never enter
  // Chromium's native drag loop or share mouse state with other tabs.
  function drag(from: Element, to: Element, watched: boolean) {
    const start = center(from),
      end = center(to);
    if (!start || !end) return null;
    const options = { bubbles: true, cancelable: true, composed: true, view: window };
    if (from instanceof HTMLElement && from.draggable) {
      const dataTransfer = new DataTransfer();
      const send = (el: Element, type: string) =>
        el.dispatchEvent(
          new DragEvent(type, { ...options, ...(el === from ? start : end), dataTransfer }),
        );
      if (send(from, "dragstart")) {
        send(to, "dragenter");
        if (!send(to, "dragover")) send(to, "drop");
        send(from, "dragend");
      }
    } else {
      function send(el: EventTarget, phase: string, at: MouseEventInit) {
        const init = { ...options, ...at, buttons: phase === "up" ? 0 : 1 };
        // ponytail: Synthetic IDs have no active device. Native pointer capture is unsupported.
        const pointer = {
          ...init,
          pointerId: 0x7fffffff,
          pointerType: "mouse",
          isPrimary: true,
          button: phase === "move" ? -1 : 0,
        };
        el.dispatchEvent(new PointerEvent(`pointer${phase}`, pointer));
        el.dispatchEvent(new MouseEvent(`mouse${phase}`, init));
      }
      send(from, "down", start);
      for (let i = 1; i <= 8; i++) {
        const clientX = start.clientX + ((end.clientX - start.clientX) * i) / 8;
        const clientY = start.clientY + ((end.clientY - start.clientY) * i) / 8;
        const el = document.elementFromPoint(clientX, clientY) ?? document;
        send(el, "move", { clientX, clientY });
      }
      send(to, "up", end);
    }
    return metadata(watched ? [end.clientX, end.clientY] : true);
  }
  function isField(el: Element) {
    return (
      el instanceof HTMLInputElement ||
      el instanceof HTMLSelectElement ||
      el instanceof HTMLTextAreaElement
    );
  }
  function invalid(el: Element): Invalid | undefined {
    if (!isField(el)) return;
    if (
      !el.matches(":user-invalid") &&
      (agentFilled.get(el) !== el.value ||
        !el.willValidate ||
        el.form?.noValidate ||
        el.validity.valid)
    )
      return;
    const v = el.validity;
    if (v.valueMissing) return "missing";
    if (v.patternMismatch || v.typeMismatch) return "format";
    if (v.tooLong || v.tooShort || v.rangeUnderflow || v.rangeOverflow || v.stepMismatch)
      return "range";
    return "other";
  }
  function query(root: unknown, key: string): Element | null {
    // Snapshot eligibility only. Do not add agent-filled fields to the human edit set.
    if (key === "populated") {
      for (const field of documentFields())
        if (sensitive(field) && field.value) return metadata(true);
      return metadata(false);
    }
    if (key === "sensitive")
      return metadata(
        (root instanceof HTMLInputElement ||
          root instanceof HTMLTextAreaElement ||
          root instanceof HTMLSelectElement) &&
          sensitive(root),
      );
    if (key === "tables") {
      const tables = [];
      for (const key of nodes.keys()) if (key.startsWith("xt")) nodes.delete(key);
      for (const el of document.querySelectorAll(table)) {
        if (!visible(el)) continue;
        const ref = `xt${crypto.getRandomValues(new Uint32Array(4)).join("-")}`;
        nodes.set(ref, el);
        const { columns, total } = readTable(el, 0, true);
        const caption = el.querySelector(":scope > caption");
        tables.push({ ref, caption: caption ? rendered(caption) : columns.join(" "), total });
        // ponytail: First 20 main-document tables. Page the index for larger directories.
        if (tables.length === 20) break;
      }
      return metadata({ tables });
    }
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
    if (key === "center") {
      const at = center(root);
      return at && metadata([at.clientX, at.clientY]);
    }
    if (key === "hoverPoint") return hit(root);
    if (key === "filled") {
      if (isField(root)) agentFilled.set(root, root.value);
      return null;
    }
    if (key === "dragSource" || key === "dragTarget") {
      if (window !== top || !center(root)) return null;
      if (key === "dragSource") dragSource = root;
      return metadata(true);
    }
    if (key === "drag" || key === "dragPoint") {
      const from = dragSource;
      dragSource = undefined;
      return from ? drag(from, root, key === "dragPoint") : null;
    }
    if (key.startsWith("table:"))
      return metadata(root.matches(table) ? readTable(root, Number(key.slice(6))) : null);
    if (key === "submit") {
      const node = submitTarget(root);
      submission = node ? { source: root, node } : undefined;
      return node;
    }
    if (key === "submitted") return submission?.source === root ? submission.node : null;
    const submitting = key === "submitReview" || key === "submitRecheck" || key === "requestSubmit";
    if (submitting && (submission?.node !== root || submitTarget(submission.source) !== root))
      return null;
    if (key === "requestSubmit") {
      if (root !== reviewed || !implicitField(root) || !root.form) return null;
      submission = undefined;
      HTMLFormElement.prototype.requestSubmit.call(root.form);
      return metadata(true);
    }
    const file = root instanceof HTMLInputElement && root.type === "file";
    if (key === "file") return file ? root : null;
    if (key === "fileOrigin") return file ? metadata(window.origin) : null;
    if (key === "info") {
      // Validation tracks agent edits. Presence follows the live value, including autofill.
      let state: Marker["state"];
      if (implicitField(root) || root instanceof HTMLTextAreaElement) {
        if (root.value) state = "filled";
      } else if (root instanceof HTMLMediaElement) {
        state = `${root.paused ? "paused" : "playing"}${root.muted ? " muted" : ""}`;
      }
      let canvas: Marker["canvas"];
      if (root instanceof HTMLCanvasElement && ancestors(root, true).every(translated)) {
        const box = root.getBoundingClientRect();
        const css = getComputedStyle(root);
        const left = Number.parseFloat(css.borderLeftWidth);
        const top = Number.parseFloat(css.borderTopWidth);
        canvas = {
          x: box.left + left,
          y: box.top + top,
          width: box.width - left - Number.parseFloat(css.borderRightWidth),
          height: box.height - top - Number.parseFloat(css.borderBottomWidth),
        };
      }
      return metadata({
        canvas,
        state,
        invalid: invalid(root),
        file,
        tag: root.localName,
        testId: root.getAttribute("data-testid"),
      });
    }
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
    if (key === "hit") return root === reviewed ? hit(root) : null;
    if (key.startsWith("frame:")) return hit(root, JSON.parse(key.slice(6)));
    if (key === "playwright" || key === "submitReview" || key === "watchHover") {
      point = undefined;
      window.addEventListener("pointermove", moved, { capture: true, once: true });
      if (key === "watchHover") return null;
    }
    if ((key === "recheck" || key === "submitRecheck") && root !== reviewed) return null;
    // Image maps have no layout box and skip the normal hit test.
    if (key === "recheck" && root instanceof HTMLAreaElement && !enabled(root)) return null;
    reviewed = root;
    return metadata(target(root, submitting && implicitField(root), key === "dragReview"));
  }
  return {
    enabled,
    query,
    queryAll(root: unknown, key: string) {
      const result = query(root, key);
      return result ? [result] : [];
    },
  };
}

export type Aria = {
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

// ponytail: Exact matches in the current document only. Later documents, transformed or
// encoded copies and 1–2 character values aren't reliably protected (masking tiny strings
// mangles unrelated text and can reveal them by position). For stronger privacy, withhold
// observations until the human releases the session.
export function redact(text: string, values: string[]) {
  for (const value of values) text = text.replaceAll(value, "…");
  return text;
}

export function cleanTable(result: TableResult, secrets: string[], refs: Map<string, unknown>) {
  // The field-skipping walk inserts spaces between nodes and folds whitespace.
  // Keep exact-match context, then withhold a cell if a reformatted copy remains.
  const compact = (text: string) => text.replace(/\s+/g, "");
  const privateText = secrets.map(compact).filter(Boolean);
  const clean = (value: string) => {
    const masked = redact(value, secrets);
    const joined = compact(masked);
    return privateText.some((text) => joined.includes(text)) ? "…" : masked;
  };
  if ("tables" in result) {
    for (const key of refs.keys()) if (key.startsWith("xt")) refs.delete(key);
    for (const t of result.tables) t.caption = clean(t.caption).slice(0, 100);
  } else {
    result.columns = result.columns.map(clean);
    result.rows = result.rows.map((row) => row.map(clean));
  }
  return result;
}

export type ReviewTarget = Omit<import("./page").ClickInfo, "name" | "site" | "nameConsequence"> & {
  area: boolean;
  implicit?: boolean;
  url: string;
  testId: string | null;
  summary: string;
  payload: string;
  masked?: string[];
};

// Only a leading account action, never a mention inside a help title.
const accountAction =
  /^\s*(?:(?:sign|log)(?:\s*out|\s+off)|switch\s+accounts?|change\s+account|(?:use|add)\s+another\s+account)(?=$|[\s\p{P}])/iu;

// Both engines classify the original accessible name before it leaves the driver.
function classifyName(name: string): import("./page").ClickInfo["nameConsequence"] {
  if (/\b(buy|pay|purchase|order|checkout|subscribe|book)\b/i.test(name)) return "purchase";
  if (/\b(send|post|publish|transfer)\b/i.test(name)) return "send";
  if (/\b(delete|remove)\b/i.test(name)) return "delete";
  if (/\b(confirm|submit)\b/i.test(name)) return "submit";
  if (accountAction.test(name)) return "account";
  return null;
}

const reviewTextLimit = 4096;

export function formatReview(
  target: ReviewTarget,
  name: string,
  privateValues: string[],
  hash: (data: string) => string,
) {
  const { payload, summary, masked = [], ...rest } = target;
  const secrets = [...privateValues, ...masked].sort((a, b) => b.length - a.length);
  // The approval card derives site identity from this URL. Keep the real origin.
  const url = new URL(rest.destination);
  const destination = url.href;
  url.username = url.password = "";
  const origin = url.origin === "null" ? "" : url.origin;
  const path = url.href.slice(origin.length);
  function spansOrigin(address: string) {
    const boundary = address.length - path.length;
    return secrets.some((value) => {
      const start = address.lastIndexOf(value, boundary - 1);
      return start >= 0 && start + value.length > boundary;
    });
  }
  const privatePath =
    spansOrigin(url.href) || (destination !== url.href && spansOrigin(destination));
  // Restore the structural slash when the mask consumed it.
  const shown = redact(path, secrets).replace(/^…/, "/…");
  const maskedDestination =
    origin + (origin && (privatePath || !shown.startsWith("/")) ? "/…" : shown);
  const shownName = redact(name, secrets);
  return {
    ...rest,
    ...(maskedDestination !== rest.destination && { maskedDestination }),
    name: shownName,
    nameMasked: shownName !== name,
    nameConsequence: classifyName(name),
    details: JSON.stringify([
      redact([name, summary].filter(Boolean).join("\n"), secrets).slice(0, reviewTextLimit),
      hash(JSON.stringify([payload, name])),
    ]),
  };
}

export type Marker = {
  at: number;
  line: number;
  state?: "filled" | `${"playing" | "paused"}${"" | " muted"}` | undefined;
  reason?: Invalid | undefined;
  file?: boolean;
  canvas?: { x: number; y: number; width: number; height: number } | undefined;
};

// Metadata can resolve out of order. Use only positions recorded by the renderer.
export function markFields(
  view: Observation,
  markers: Marker[],
  secrets: string[] = [],
  lines?: string[],
) {
  const size = (n: number) => Number(n.toFixed(2));
  for (const { at, line, reason, state, file, canvas } of markers.sort((a, b) => b.at - a.at)) {
    const marker =
      (canvas
        ? redact(` canvas ${size(canvas.width)}×${size(canvas.height)} CSS px`, secrets)
        : "") +
      (reason ? ` invalid:${reason}` : "") +
      (state ? ` ${state}` : "") +
      (file ? ` ${fileAdvice()}` : "");
    view.text = view.text.slice(0, at) + marker + view.text.slice(at);
    if (lines) lines[line] += marker;
  }
}

export function pageMetadata(url: string, title: string, secrets: string[]) {
  return {
    url: redact(url, secrets).slice(0, 2048),
    title: redact(title, secrets).slice(0, 256),
  };
}

export function describe(
  tree: Iterable<Aria | string>,
  url: string,
  title: string,
  secrets: string[],
  remember: (
    ref: string,
    key: string,
    el: Observation["elements"][number],
    at: number,
    line: number,
  ) => void,
  layout?: { lines: string[]; refLines: number[] },
) {
  const observation: Omit<Observation, "id"> = {
    ...pageMetadata(url, title, secrets),
    text: "",
    truncated: false,
    elements: [],
  };
  // Playwright may reuse eN across tabs, documents and snapshots. Only issue scoped keys.
  const prefix = crypto.randomUUID().slice(0, 12);
  let remaining = 16000 - JSON.stringify(observation).length;
  // Page text can contain newlines and marker lookalikes. Record the real
  // marker positions while rendering, before adding them to the descriptions.
  function append(description: string, ending: string, ref?: string) {
    layout?.lines.push(...description.split("\n"));
    if (layout && ref) layout.refLines.push(layout.lines.length - 1);
    observation.text += description + ending;
  }
  function visit(nodes: Iterable<Aria | string>, depth = 0) {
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
      const ending = ref ? ` [ref=${ref}]\n` : "\n";
      const label = (name || text).slice(0, 100);
      const cost = description.length + ending.length + (ref ? label.length + 180 : 0);
      if (cost > remaining) {
        observation.truncated = true;
        append(description.slice(0, remaining), "");
        return;
      }
      remaining -= cost;
      append(description, ending, ref);
      if (ref && n.ref) {
        const el: Observation["elements"][number] = { ref, label, tag: n.role, testId: null };
        observation.elements.push(el);
        const at = observation.text.length - ending.length;
        remember(ref, n.ref, el, at, (layout?.lines.length ?? 0) - 1);
      }
      if (n.children) visit(n.children, depth + 1);
      if (observation.truncated) return;
    }
  }
  visit(tree);
  return { ...observation, id: crypto.randomUUID() };
}
