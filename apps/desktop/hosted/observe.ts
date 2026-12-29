import { createHash } from "node:crypto";
import type { TableResult } from "@browzer/protocol";
import type { WebContents } from "electron";
import type { ClickFacts } from "../../../packages/browser-runtime/driver";
import type { HumanInput, SelectOption } from "../../../packages/browser-runtime/input";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import * as dom from "../../../packages/browser-runtime/isolated.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { Refusal } from "../../../packages/core/index.ts";

type Facts = {
  [key: `table:${number}`]: TableResult | null;
  info: {
    tag: string;
    testId: string | null;
    file: boolean;
    canvas?: dom.Marker["canvas"];
    invalid?: dom.Marker["reason"];
    state?: dom.Marker["state"];
  };
  playwright: dom.ReviewTarget;
  dragReview: dom.ReviewTarget;
  submitReview: dom.ReviewTarget;
};
type Frame = { frameId: string; session: string | undefined; executionContextId: number };
type NodeRef = Frame & { backendNodeId: number; submit?: boolean };
type Tree = { frame: { id: string }; childFrames?: Tree[] };
type AX = {
  nodeId: string;
  childIds?: string[];
  ignored: boolean;
  backendDOMNodeId?: number;
  role: { value: string };
  name?: { value: string };
  value?: { value: unknown };
  properties?: { name: string; value: { value: unknown } }[];
};

const stale = () => new Refusal("stale", "Observe the page again");

type MenuInput = Extract<HumanInput, { kind: "options" | "select" }>;
// Check node identity, option identity and apply the selection in a single renderer turn.
function choose(input: MenuInput, generation: number, menuId: string) {
  const browzer = Reflect.get(globalThis, "browzer");
  const node = browzer.query(document, `select:${input.x},${input.y}`);
  const choices = node ? JSON.parse(browzer.query(node, "options").textContent) : [];
  if (input.kind === "options") {
    browzer.menu = { menuId, generation, node, choices };
    return choices.map((choice: SelectOption) => ({ ...choice, menuId }));
  }
  const menu = browzer.menu;
  if (
    !node ||
    menu?.node !== node ||
    menu.generation !== generation ||
    menu.menuId !== input.menuId
  )
    return "stale";
  const expected = menu.choices[input.index];
  if (!expected || expected.disabled) return "denied";
  const option = choices[input.index];
  if (
    !option ||
    option.disabled ||
    option.value !== expected.value ||
    option.label !== expected.label
  )
    return "stale";
  browzer.menu = undefined;
  node.selectedIndex = input.index;
  node.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  node.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}

export function observations(wc: WebContents) {
  const send = wc.debugger.sendCommand.bind(wc.debugger);
  const sessions = new Map<string, string>();
  // A frame commit replaces its document. Fragment navigation and ownership
  // changes also clear refs, but neither permits repeating a read.
  let revision = 0;
  const replaced = stale();
  let refs = new Map<string, NodeRef>();
  let inspected:
    | { ref: string; node: NodeRef; url: string; facts?: ClickFacts | undefined }
    | undefined;
  function discard() {
    inspected = undefined;
  }
  wc.debugger.on("message", (_, method, data) => {
    if (method === "Page.frameNavigated") revision++;
    if (method === "Target.attachedToTarget" && data.targetInfo.type === "iframe")
      sessions.set(data.sessionId, data.targetInfo.targetId);
    if (method === "Target.detachedFromTarget") sessions.delete(data.sessionId);
    if (
      ["Page.frameNavigated", "Page.navigatedWithinDocument", "Page.frameDetached"].includes(method)
    ) {
      refs = new Map();
      if (inspected && (data.frameId ?? data.frame?.id) === inspected.node.frameId) discard();
    }
  });

  function current(ref: string) {
    const node = refs.get(ref);
    if (!node) throw stale();
    return node;
  }
  async function call(
    node: NodeRef,
    functionDeclaration: string,
    value: unknown,
    ref?: string,
    before?: () => void,
    returnNode = false,
  ) {
    const { session, backendNodeId, executionContextId } = node;
    const { object } = await send(
      "DOM.resolveNode",
      { backendNodeId, executionContextId },
      session,
    ).catch(() => {
      throw stale();
    });
    try {
      if (ref && current(ref) !== node) throw stale();
      before?.();
      const { result } = await send(
        "Runtime.callFunctionOn",
        {
          objectId: object.objectId,
          returnByValue: !returnNode,
          arguments: [{ value }],
          functionDeclaration,
        },
        session,
      );
      if (returnNode && result.objectId) {
        const handle = { objectId: result.objectId };
        try {
          return (await send("DOM.describeNode", handle, session)).node.backendNodeId;
        } finally {
          await send("Runtime.releaseObject", handle, session).catch(() => {});
        }
      }
      if (result.value === undefined) throw stale();
      return result.value;
    } finally {
      await send("Runtime.releaseObject", { objectId: object.objectId }, session).catch(() => {});
    }
  }

  async function submitTarget(ref: string): Promise<NodeRef> {
    const source = main(ref);
    const backendNodeId = await call(
      source,
      'function(){return browzer.query(this,"submit")}',
      null,
      ref,
      undefined,
      true,
    );
    if (main(ref) !== source) throw stale();
    if (!backendNodeId) {
      if ((await facts(source, "info")).tag === "form")
        throw new Refusal("invalid_request", "Expected a field or submit button");
      throw new Refusal("denied", "No available submit target");
    }
    return { ...source, backendNodeId, submit: true };
  }

  // A temporary driver-only ref lets the normal click path use the resolved node
  // without replacing the agent's field ref or requiring the button in the snapshot.
  function bind(node: NodeRef) {
    const ref = crypto.randomUUID();
    const snapshot = refs;
    snapshot.set(ref, node);
    return { ref, expire: () => snapshot.delete(ref) };
  }

  async function facts<K extends keyof Facts>(node: NodeRef, key: K): Promise<Facts[K]> {
    const data = await call(
      node,
      `function(key) {
      return this.ownerDocument===document && globalThis.browzer.query(this,key)?.textContent
    }`,
      key,
    );
    if (!data) throw stale();
    return JSON.parse(data);
  }

  async function worlds() {
    const frames: Frame[] = [];
    async function read({ frame, childFrames }: Tree, session?: string) {
      const frameId = frame.id;
      const { executionContextId } = await send(
        "Page.createIsolatedWorld",
        { frameId, worldName: "browzer-observe" },
        session,
      );
      const { exceptionDetails } = await send(
        "Runtime.evaluate",
        {
          contextId: executionContextId,
          // Keep the shared selector's edited field identities alive for this document.
          expression: `globalThis.browzer ??= (${dom.isolated})(); void 0`,
        },
        session,
      );
      if (exceptionDetails) throw stale();
      frames.push({ session, frameId, executionContextId });
      for (const child of childFrames ?? [])
        if (![...sessions.values()].includes(child.frame.id)) await read(child, session);
    }
    for (const session of [undefined, ...sessions.keys()])
      await read((await send("Page.getFrameTree", {}, session)).frameTree, session);
    return frames;
  }

  async function menu(
    input: MenuInput,
    generation: number,
    before?: () => void,
  ): Promise<SelectOption[] | undefined> {
    if (
      !Number.isFinite(input.x) ||
      !Number.isFinite(input.y) ||
      (input.kind === "select" && !input.menuId)
    )
      throw new Refusal("invalid_request", "Expected menu identifier and point");
    const [main] = await worlds();
    if (!main) throw stale();
    before?.();
    const { result } = await send("Runtime.callFunctionOn", {
      executionContextId: main.executionContextId,
      functionDeclaration: String(choose),
      arguments: [{ value: input }, { value: generation }, { value: crypto.randomUUID() }],
      returnByValue: true,
    });
    if (result.value === true) return;
    if (Array.isArray(result.value)) return result.value;
    if (result.value === "denied") throw new Refusal("denied", "Option unavailable");
    throw new Refusal("stale", "Open the menu again");
  }

  async function query(frame: Frame, key: "mark" | "private" | "tables") {
    const { result } = await send(
      "Runtime.evaluate",
      {
        contextId: frame.executionContextId,
        expression: `browzer.query(document,"${key}").textContent`,
      },
      frame.session,
    );
    if (typeof result.value !== "string") throw stale();
    return JSON.parse(result.value);
  }

  async function markInput(file?: { frameId: string; backendNodeId: number }, check?: () => void) {
    const frames = await worlds();
    check?.();
    if (!file) return void (await Promise.all(frames.map((frame) => query(frame, "mark"))));
    const frame = frames.find((f) => f.frameId === file.frameId);
    if (!frame) throw stale();
    await call(
      { ...frame, backendNodeId: file.backendNodeId },
      'function(){return browzer.query(this,"mark")?.textContent}',
      null,
      undefined,
      check,
    );
  }

  async function privateValues(frames: Frame[]): Promise<string[]> {
    const lists: string[][] = await Promise.all(frames.map((frame) => query(frame, "private")));
    return [...new Set(lists.flat())].sort((a, b) => b.length - a.length);
  }

  let top: string | undefined;
  function main(ref: string) {
    const node = current(ref);
    if (node.frameId !== top) throw new Refusal("denied", "Target unavailable");
    return node;
  }
  async function snapshot(scope?: string) {
    const start = revision;
    const root = scope ? main(scope) : undefined;
    const current = (refs = new Map<string, NodeRef>());
    const contexts = await worlds();
    top = contexts[0]?.frameId;
    const frames: { frame: Frame; nodes: AX[] }[] = [];
    for (const frame of contexts) {
      if (root && root.frameId !== frame.frameId) continue;
      const { nodes } = await send(
        "Accessibility.getFullAXTree",
        { frameId: frame.frameId },
        frame.session,
      );
      frames.push({ frame, nodes });
    }
    const secrets = await privateValues(contexts);

    const ids: NodeRef[] = [];
    function selectOptions(node: AX, frame: Frame, tree: Map<string, AX>) {
      let count = 0;
      const choices = (parent: AX): dom.Aria[] => {
        const result: dom.Aria[] = [];
        for (const id of parent.childIds ?? []) {
          const child = tree.get(id);
          if (!child) continue;
          const kind = child.role.value;
          // Chromium wraps listbox and optgroup children in ignored nodes.
          if (kind === "MenuListPopup" || (kind === "none" && child.ignored))
            result.push(...choices(child));
          else if (!child.ignored && (kind === "option" || kind === "group")) {
            const include = count < 50;
            if (kind === "option") count++;
            const children = kind === "group" ? choices(child) : undefined;
            if (!include) continue;
            const choice: dom.Aria = {
              role: kind,
              name: dom.redact(child.name?.value ?? "", secrets).slice(0, 100),
            };
            if (node.role.value === "listbox" && child.backendDOMNodeId)
              choice.ref = `e${ids.push({ ...frame, backendNodeId: child.backendDOMNodeId })}`;
            for (const { name, value } of child.properties ?? [])
              if (name === "disabled" || name === "selected") choice[name] = value.value === true;
            if (children) choice.children = children;
            result.push(choice);
          }
        }
        return result;
      };
      const options = choices(node);
      if (count > 50) options.push({ role: `and ${count - 50} more options` });
      return options;
    }
    const isMenu = (n: AX) => n.role.value === "combobox" || n.role.value === "listbox";
    const selects = new Set<AX>();
    function* items(probe?: Promise<void>[]): Generator<dom.Aria | string> {
      for (const { frame, nodes } of frames) {
        const tree = new Map(nodes.map((n) => [n.nodeId, n]));
        const start = root
          ? nodes.find((n) => n.backendDOMNodeId === root.backendNodeId)
          : nodes[0];
        if (root && !start) throw stale();
        const stack = [start];
        while (stack.length) {
          const node = stack.pop();
          if (!node) continue;
          const role = node.role.value;
          if (role === "StaticText") {
            if (!node.ignored) yield node.name?.value ?? "";
            continue;
          }
          const menu = isMenu(node);
          if (probe && menu && !node.ignored && node.backendDOMNodeId && node.childIds?.length) {
            probe.push(
              send(
                "DOM.describeNode",
                { backendNodeId: node.backendDOMNodeId },
                frame.session,
              ).then(({ node: domNode }) => {
                if (domNode.localName === "select") selects.add(node);
              }),
            );
          }
          // Skip text under editable controls and Chromium’s internal media controls.
          if (
            !(probe && menu) &&
            !selects.has(node) &&
            !["textbox", "searchbox", "combobox", "spinbutton", "Video", "Audio"].includes(role)
          )
            for (const id of (node.childIds ?? []).toReversed()) stack.push(tree.get(id));
          if (
            node.ignored ||
            !node.backendDOMNodeId ||
            ["RootWebArea", "ListMarker", "generic", "none"].includes(role)
          )
            continue;
          const entry: dom.Aria = {
            role,
            name: node.name?.value ?? "",
            text: String(node.value?.value ?? ""),
            ref: `e${ids.push({ ...frame, backendNodeId: node.backendDOMNodeId })}`,
          };
          for (const { name, value } of node.properties ?? [])
            if (
              name === "disabled" ||
              name === "checked" ||
              name === "selected" ||
              name === "expanded"
            )
              entry[name] = value.value === true || value.value === "true";
          if (selects.has(node)) {
            entry.text = "";
            entry.children = selectOptions(node, frame, tree);
          }
          yield entry;
        }
      }
    }
    // Probe only menus that can fit in this scope, before their options consume space.
    if (frames.some(({ nodes }) => nodes.some(isMenu))) {
      const checks: Promise<void>[] = [];
      dom.describe(items(checks), "", "", secrets, () => {});
      await Promise.all(checks);
      ids.length = 0;
    }
    const info: Promise<void>[] = [];
    const markers: dom.Marker[] = [];
    const view = dom.describe(items(), wc.getURL(), wc.getTitle(), secrets, (ref, key, el, at, line) => {
      const node = ids[Number(key.slice(1)) - 1];
      if (!node) throw stale();
      current.set(ref, node);
      info.push(
        facts(node, "info").then(({ tag, testId, invalid, state, file, canvas }) => {
          if (invalid || state || file || canvas)
            markers.push({ at, line, reason: invalid, state, file, canvas });
          el.tag = dom.redact(tag, secrets).slice(0, 100);
          el.testId = testId === null ? null : dom.redact(testId, secrets).slice(0, 100);
        }),
      );
    });
    await Promise.all(info);
    dom.markFields(view, markers, secrets);
    if (start !== revision) throw replaced;
    if (current !== refs) throw stale();
    return view;
  }
  async function resolve(ref: string, frameId?: string, drag = false) {
    const node = refs.get(ref);
    if (!node || (frameId !== undefined && frameId !== node.frameId)) throw stale();
    const { session, backendNodeId } = node;
    try {
      const { nodes } = await send(
        "Accessibility.getPartialAXTree",
        { backendNodeId, fetchRelatives: false },
        session,
      );
      const ax: AX | undefined = nodes[0];
      const target = await facts(node, drag ? "dragReview" : node.submit ? "submitReview" : "playwright");
      const secrets = await privateValues(await worlds());
      if (!ax || ax.ignored || ax.backendDOMNodeId !== backendNodeId || refs.get(ref) !== node)
        throw stale();
      const name = ax.name?.value ?? "";
      const editable = ax.properties?.some((p) => p.name === "editable") ?? false;
      return {
        ...node,
        ...dom.formatReview(target, name, secrets, (data) =>
          createHash("sha256").update(data).digest("hex"),
        ),
        testId: target.testId === null ? null : dom.redact(target.testId, secrets),
        role: ax.role.value,
        editable,
        site: new URL(wc.getURL()).origin,
      };
    } catch {
      throw stale();
    }
  }
  return {
    retryOnReplacement() {
      const start = revision;
      return (error: unknown) =>
        start !== revision &&
        (error === replaced ||
          (error instanceof Error && error.message === "Cannot find context with specified id"));
    },
    snapshot,
    main,
    discard,
    canvas: async (ref: string) => (await facts(main(ref), "info")).canvas,
    submitTarget,
    bind,
    retain(ref: string, url: string, facts?: ClickFacts, node = main(ref)) {
      // Only main-frame clicks are supported, so the frame and page URLs must agree.
      inspected = { ref, node, url, facts };
    },
    consume(ref: string) {
      const target = inspected;
      discard();
      if (!target || target.ref !== ref) return;
      if (target.url !== wc.getURL() || target.node.frameId !== top) throw stale();
      if (target.node.submit) return { facts: target.facts, ...bind(target.node) };
      if (refs.has(ref)) return { facts: target.facts };
      // Re-resolve this exact backend node through the usual AX and connected-DOM checks.
      const snapshot = refs;
      snapshot.set(ref, target.node);
      return { facts: target.facts, expire: () => snapshot.delete(ref) };
    },
    secrets: async () => privateValues(await worlds()),
    async table(ref?: string, offset = 0) {
      const start = revision;
      const snapshot = refs;
      const contexts = await worlds();
      const frame = contexts[0];
      if (!frame) throw stale();
      top = frame.frameId;
      const raw = ref ? await facts(main(ref), `table:${offset}`) : await query(frame, "tables");
      if (!raw) throw new Refusal("invalid_request", "The referenced element is not a table.");
      const result = dom.cleanTable(raw, await privateValues(contexts), snapshot);
      if ("tables" in result) {
        const { root } = await send("DOM.getDocument", { depth: 0 });
        const doc = { ...frame, backendNodeId: root.backendNodeId };
        for (const { ref } of result.tables) {
          const lookup = "function(k){return browzer.query(this,k)}";
          const backendNodeId = await call(doc, lookup, ref, undefined, undefined, true);
          if (!backendNodeId) throw stale();
          snapshot.set(ref, { ...frame, backendNodeId });
        }
      }
      if (start !== revision) throw replaced;
      if (snapshot !== refs) throw stale();
      return result;
    },
    async text(ref?: string) {
      const start = revision;
      let value: string;
      if (ref) value = await call(main(ref), "function(){return this.innerText}", null, ref);
      else {
        const [frame] = await worlds();
        if (!frame) throw stale();
        const { result } = await send("Runtime.evaluate", {
          contextId: frame.executionContextId,
          expression: "document.body.innerText",
        });
        if (typeof result.value !== "string") throw stale();
        value = result.value;
      }
      const secrets = await privateValues(await worlds());
      if (start !== revision) throw replaced;
      return dom.redact(value, secrets);
    },
    menu,
    markInput,
    subframes: () => sessions.keys(),
    resolve,
    current,
    call,
    reset() {
      discard();
      refs = new Map();
    },
  };
}
