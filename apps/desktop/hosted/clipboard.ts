import type { Session, WebContents } from "electron";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { installClipboard } from "../../../packages/browser-runtime/containment.ts";

const clips = new WeakMap<Session, { origin: string; text: string }>();

export function clearClipboard(session: Session) {
  clips.delete(session);
}

export async function watchClipboard(wc: WebContents) {
  const client = wc.debugger;
  const send = client.sendCommand.bind(client);
  const key = `__write_${crypto.randomUUID().replaceAll("-", "")}`;
  const { frameTree } = await send("Page.getFrameTree");
  let main: { id: number; origin: string } | undefined;
  // Only hosted (agent-controlled) pages get this binding. Authenticate the frame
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
    )
      clips.set(wc.session, { origin: main.origin, text: data.payload });
  });
  await send("Runtime.enable");
  await send("Runtime.addBinding", { name: key });
  // CDP sends a string and returns void. Adapt that to the shared write callback.
  const source = `(() => {
    const key = "${key}", post = window[key];
    window[key] = text => { post(text); return true };
    (${installClipboard})(key);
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
) {
  const clip = clips.get(wc.session);
  const denied = Error("Paste requires task text and a focused editable target");
  if (!clip) throw denied;
  const send = wc.debugger.sendCommand.bind(wc.debugger);
  const { frameTree } = await send("Page.getFrameTree");
  const { executionContextId } = await send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "pool-paste",
  });
  const { object } = await send("DOM.resolveNode", { backendNodeId, executionContextId });
  try {
    // Hidden documents have no OS focus. Emulate it only inside this renderer.
    await send("Emulation.setFocusEmulationEnabled", { enabled: true });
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
