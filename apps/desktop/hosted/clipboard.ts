import type { WebContents } from "electron";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { installClipboard } from "../../../packages/browser-runtime/containment.ts";

type Clipboard = { value?: { origin: string; text: string } };
const clipboards = new WeakMap<WebContents, Clipboard>();

export function registerClipboard(wc: WebContents, clipboard: Clipboard) {
  clipboards.set(wc, clipboard);
}

export function clearClipboard(clipboard: Clipboard) {
  delete clipboard.value;
}

export async function watchClipboard(wc: WebContents, human: () => boolean) {
  const clipboard = clipboards.get(wc);
  if (!clipboard) throw Error("Missing hosted clipboard");
  const client = wc.debugger;
  const send = client.sendCommand.bind(client);
  const key = `__write_${crypto.randomUUID().replaceAll("-", "")}`;
  const { frameTree } = await send("Page.getFrameTree");
  let main: { id: number; origin: string } | undefined;
  // Authenticate the owner and frame
  // in the browser process even though the shared init script rejects frame writes.
  client.on("message", (_, method, data, session) => {
    if (session) return;
    if (method === "Runtime.executionContextCreated") {
      const { auxData } = data.context;
      if (auxData?.isDefault && auxData.frameId === frameTree.frame.id) main = data.context;
    }
    if (
      method === "Runtime.executionContextsCleared" ||
      (method === "Runtime.executionContextDestroyed" && data.executionContextId === main?.id)
    )
      main = undefined;
    if (
      method === "Runtime.bindingCalled" &&
      data.name === key &&
      main &&
      main.id === data.executionContextId
    ) {
      const allowed = !human();
      if (allowed) clipboard.value = { origin: main.origin, text: data.payload };
      void send("Runtime.evaluate", {
        contextId: main.id,
        expression: `window["${key}"](${allowed})`,
      }).catch(() => {}); // The writing document may have navigated away.
    }
  });
  await send("Runtime.enable");
  await send("Runtime.addBinding", { name: key });
  // CDP bindings return void. Resolve writes in order with the browser's decision.
  const source = `(() => {
    const key = "${key}", post = window[key], replies=[];
    window[key] = text => new Promise(resolve=>{ replies.push(resolve); post(text) });
    (${installClipboard})(key);
    Object.defineProperty(window,key,{value:allowed=>replies.shift()?.(allowed)});
    addEventListener("keydown", e => {
      if (((e.metaKey || e.ctrlKey) && /^[cxv]$/i.test(e.key)) ||
          (e.key === "Insert" && (e.ctrlKey || e.shiftKey)) ||
          (e.key === "Delete" && e.shiftKey)) e.preventDefault();
    }, true);
  })()`;
  return (session?: string) =>
    send("Page.addScriptToEvaluateOnNewDocument", { source, runImmediately: true }, session);
}

// Same atomic edit as the Playwright-only selector in browser-runtime/page.ts.
// Resolve the exact target in an isolated world, never expose the text to page code on refusal.
function insert(this: Element, text: string) {
  if (!this.isConnected || !document.hasFocus() || document.activeElement !== this) return null;
  const editable =
    this instanceof HTMLTextAreaElement ||
    (this instanceof HTMLInputElement &&
      ["text", "search", "url", "tel", "email", "password"].includes(this.type));
  if (
    !(editable && !this.disabled && !this.readOnly) &&
    !(this instanceof HTMLElement && this.isContentEditable)
  )
    return null;
  return document.execCommand("insertText", false, text) ? location.origin : null;
}

export async function paste(
  { webContents: wc }: { webContents: WebContents },
  backendNodeId: number,
  before?: () => void,
) {
  const clip = clipboards.get(wc)?.value;
  const denied = Error("Paste requires task text and a focused editable target");
  if (!clip) throw denied;
  const send = wc.debugger.sendCommand.bind(wc.debugger);
  const { frameTree } = await send("Page.getFrameTree");
  const { executionContextId } = await send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "browzer-paste",
  });
  const { object } = await send("DOM.resolveNode", { backendNodeId, executionContextId });
  try {
    // Hidden documents have no OS focus. Emulate it only inside this renderer.
    await send("Emulation.setFocusEmulationEnabled", { enabled: true });
    before?.();
    const { result } = await send("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: String(insert),
      arguments: [{ value: clip.text }],
      returnByValue: true,
    });
    if (typeof result.value !== "string") throw denied;
    return { sourceOrigin: clip.origin, targetOrigin: result.value };
  } finally {
    await send("Emulation.setFocusEmulationEnabled", { enabled: false });
    await send("Runtime.releaseObject", { objectId: object.objectId });
  }
}
