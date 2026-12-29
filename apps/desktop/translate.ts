import { execFile } from "node:child_process";
import { BlockList, isIP } from "node:net";
import { join } from "node:path";
import { isLocal } from "../../packages/browser-runtime/destinations";
import { web } from "./model";

// destinations() resolves names over DNS. Menu availability must stay entirely local.
const privateIPs = new BlockList();
for (const [ip, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["224.0.0.0", 3],
  ["::", 127],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const)
  privateIPs.addSubnet(ip, bits, ip.includes(":") ? "ipv6" : "ipv4");

export function canTranslate(address: string, privateMode: boolean) {
  if (privateMode || !web(address)) return false;
  const url = new URL(address);
  if (isLocal(url)) return false;
  const host = url.hostname.replace(/^\[|\]$|\.$/g, "");
  if (isIP(host)) return !privateIPs.check(host, host.includes(":") ? "ipv6" : "ipv4");
  return host.includes(".") && !host.endsWith(".local");
}

export function translationPath(root: string, resources?: string) {
  const dir = resources ? join(resources, "../Helpers") : join(root, "dist");
  return join(dir, "Translate.app/Contents/MacOS/Translate");
}

export function runTranslation(file: string, input: string, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      file,
      { signal, timeout: 300_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin?.on("error", reject).end(input);
  });
}

const limit = 60_000;

// Runs in an isolated world. Preserve inline phrases, skipping controls and editable content.
function renderedText(max: number) {
  const walker = document.createTreeWalker(
    document.body,
    NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
  );
  let block: Element | null = null;
  let text = "";
  while (text.length <= max && walker.nextNode()) {
    const node = walker.currentNode;
    if (node instanceof HTMLBRElement) block = null;
    if (node.nodeType !== Node.TEXT_NODE) continue;
    let el = node.parentElement;
    if (
      !el ||
      el.closest(
        'input,textarea,select,output,script,style,noscript,[contenteditable],[role~="textbox" i],[role~="searchbox" i],[role~="combobox" i],[role~="spinbutton" i]',
      )
    )
      continue;
    // A display:contents wrapper has no box, but its text can still be visible.
    if (getComputedStyle(el).visibility !== "visible") continue;
    while (el.parentElement && getComputedStyle(el).display === "contents") el = el.parentElement;
    if (!el.checkVisibility({ opacityProperty: true })) continue;
    const raw = node.nodeValue ?? "";
    if (raw.length > max) return raw.slice(0, max + 1);
    const fragment = raw.replace(/\s+/g, " ");
    while (el.parentElement && ["inline", "contents"].includes(getComputedStyle(el).display))
      el = el.parentElement;
    if (block !== el && text) text += "\n";
    text += fragment;
    block = el;
  }
  return text.slice(0, max + 1);
}

export const translationCode = `(${renderedText})(${limit})`;

export async function translatePage(
  target: string,
  signal: AbortSignal,
  read: () => Promise<unknown>,
  run: (input: string, signal: AbortSignal) => Promise<string>,
): Promise<{ html?: string; message?: string } | undefined> {
  try {
    const text = await read();
    if (signal.aborted) return;
    if (typeof text !== "string") throw Error();
    if (text.length > limit) return { message: "This page is too long to translate." };
    if (!text.trim()) return { message: "No visible text to translate." };
    const paragraphs = text
      .split("\n")
      .map((p) => p.trim())
      .filter(Boolean);
    const output = JSON.parse(await run(JSON.stringify({ target, paragraphs }), signal));
    if (signal.aborted || output === "cancelled") return;
    if (output === "language")
      return { message: "Apple Translation can’t translate this language pair." };
    if (
      Array.isArray(output) &&
      output.length === paragraphs.length &&
      output.every((p) => typeof p === "string" && p.trim())
    ) {
      const body = output
        .map(
          (p: string) =>
            `<p dir="auto">${p.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</p>`,
        )
        .join("");
      return { html: `<!doctype html><header>Translated on this Mac</header>${body}` };
    }
  } catch {
    // Never surface page text, process diagnostics or native error descriptions.
  }
  if (!signal.aborted)
    return {
      message: "Couldn’t translate this page. Check your language downloads and try again.",
    };
}
