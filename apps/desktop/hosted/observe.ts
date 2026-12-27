import { createHash } from "node:crypto";
import type { WebContents } from "electron";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import * as dom from "../../../packages/browser-runtime/isolated.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { Refusal } from "../../../packages/core/index.ts";

type Facts = {
  info: { tag: string; testId: string | null };
  review: Omit<import("../../../packages/browser-runtime/page").ClickInfo, "name" | "site"> & {
    area: boolean;
    url: string;
    testId: string | null;
    summary: string;
    payload: string;
  };
};
type Frame = { frameId: string; session: string | undefined; executionContextId: number };
type NodeRef = Frame & { backendNodeId: number };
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

export function observations(wc: WebContents) {
  // ponytail: Hosted takeover doesn't exist yet. Supply private values here when it does.
  const secrets: string[] = [];
  const send = wc.debugger.sendCommand.bind(wc.debugger);
  const sessions = new Map<string, string>();
  let refs = new Map<string, NodeRef>();
  wc.debugger.on("message", (_, method, data) => {
    if (method === "Target.attachedToTarget" && data.targetInfo.type === "iframe")
      sessions.set(data.sessionId, data.targetInfo.targetId);
    if (method === "Target.detachedFromTarget") sessions.delete(data.sessionId);
    if (
      ["Page.frameNavigated", "Page.navigatedWithinDocument", "Page.frameDetached"].includes(method)
    )
      refs = new Map();
  });

  function current(ref: string) {
    const node = refs.get(ref);
    if (!node) throw stale();
    return node;
  }
  async function call(node: NodeRef, functionDeclaration: string, value: unknown, ref?: string) {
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
      const { result } = await send(
        "Runtime.callFunctionOn",
        {
          objectId: object.objectId,
          returnByValue: true,
          arguments: [{ value }],
          functionDeclaration,
        },
        session,
      );
      if (result.value === undefined) throw stale();
      return result.value;
    } finally {
      await send("Runtime.releaseObject", { objectId: object.objectId }, session).catch(() => {});
    }
  }

  async function facts<K extends keyof Facts>(node: NodeRef, key: K): Promise<Facts[K]> {
    const data = await call(
      node,
      `function(key) {
      return this.ownerDocument===document && globalThis.pool.query(this,key)?.textContent
    }`,
      key,
    );
    if (!data) throw stale();
    return JSON.parse(data);
  }

  async function snapshot() {
    const current = (refs = new Map<string, NodeRef>());
    const frames: { frame: Frame; nodes: AX[] }[] = [];
    async function read({ frame, childFrames }: Tree, session?: string) {
      const frameId = frame.id;
      const { executionContextId } = await send(
        "Page.createIsolatedWorld",
        { frameId, worldName: "pool-observe" },
        session,
      );
      const { exceptionDetails } = await send(
        "Runtime.evaluate",
        {
          contextId: executionContextId,
          expression: `Object.defineProperty(globalThis, "pool", {value:(${dom.isolated})(),configurable:true}); void 0`,
        },
        session,
      );
      if (exceptionDetails) throw stale();
      const { nodes } = await send("Accessibility.getFullAXTree", { frameId }, session);
      frames.push({ frame: { session, frameId, executionContextId }, nodes });
      for (const child of childFrames ?? [])
        if (![...sessions.values()].includes(child.frame.id)) await read(child, session);
    }
    for (const session of [undefined, ...sessions.keys()])
      await read((await send("Page.getFrameTree", {}, session)).frameTree, session);

    const ids: NodeRef[] = [];
    function* items(): Generator<dom.Aria | string> {
      for (const { frame, nodes } of frames) {
        const tree = new Map(nodes.map((n) => [n.nodeId, n]));
        const stack = [nodes[0]];
        while (stack.length) {
          const node = stack.pop();
          if (!node) continue;
          const role = node.role.value;
          if (role === "StaticText") {
            if (!node.ignored) yield node.name?.value ?? "";
            continue;
          }
          // Never repeat text underneath an editable control as ordinary page text.
          if (!["textbox", "searchbox", "combobox", "spinbutton"].includes(role))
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
          yield entry;
        }
      }
    }
    const info: Promise<void>[] = [];
    const view = dom.describe(items(), wc.getURL(), wc.getTitle(), secrets, (ref, key, el) => {
      const node = ids[Number(key.slice(1)) - 1];
      if (!node) throw stale();
      current.set(ref, node);
      info.push(
        facts(node, "info").then(({ tag, testId }) => {
          el.tag = tag;
          el.testId = testId === null ? null : dom.redact(testId, secrets).slice(0, 100);
        }),
      );
    });
    await Promise.all(info);
    if (current !== refs) throw stale();
    return view;
  }
  async function resolve(ref: string, frameId?: string) {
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
      const { payload, summary, ...target } = await facts(node, "review");
      if (!ax || ax.ignored || ax.backendDOMNodeId !== backendNodeId || refs.get(ref) !== node)
        throw stale();
      const name = ax.name?.value ?? "";
      const editable = ax.properties?.some((p) => p.name === "editable") ?? false;
      return {
        ...node,
        ...target,
        role: ax.role.value,
        name: dom.redact(name, secrets),
        details: JSON.stringify([
          dom.redact([name, summary].filter(Boolean).join("\n"), secrets),
          createHash("sha256")
            .update(JSON.stringify([payload, name]))
            .digest("hex"),
        ]),
        editable,
        site: new URL(wc.getURL()).origin,
      };
    } catch {
      throw stale();
    }
  }
  return {
    snapshot,
    resolve,
    current,
    call,
    reset() {
      refs = new Map();
    },
  };
}
