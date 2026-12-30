import type { WebContents } from "electron";
import { z } from "zod";

export function siteOrigin(value: string) {
  const url = URL.parse(value);
  if (url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password)
    return url.origin;
}

// Only simple selectors, joined by spaces, child combinators or commas.
// No attributes, pseudo-classes, escapes, comments or arbitrary CSS functions.
function selector(value: string) {
  return value
    .split(/\s*[,>]\s*|\s+/)
    .every(
      (part) => /^(?:[a-zA-Z][\w-]*|\*)?(?:[.#][a-zA-Z_][\w-]*)*$/.test(part) && part.length > 0,
    );
}
const declarations = [
  /^(?:color|background-color|border-color)\s*:\s*(?:#[\da-f]{3}|#[\da-f]{6}|[a-z]+)$/i,
  /^(?:font-size|line-height|letter-spacing|word-spacing|margin|padding|max-width|border-radius|opacity)\s*:\s*-?\d+(?:\.\d+)?(?:px|em|rem|%)?$/i,
  /^font-weight\s*:\s*(?:[1-9]00|normal|bold)$/i,
  /^text-align\s*:\s*(?:left|center|right|justify)$/i,
  /^display\s*:\s*(?:none|block|inline)$/i,
];

function localCSS(css: string) {
  const rules = css.trim().split("}");
  if (rules.pop() !== "") return false;
  return rules.every((rule) => {
    const [target, body, extra] = rule.split("{");
    if (!target || !body || extra !== undefined || !selector(target.trim())) return false;
    return body
      .trim()
      .replace(/;$/, "")
      .split(";")
      .every((line) => {
        const value = line
          .trim()
          .replace(/!important$/i, "")
          .trimEnd();
        return declarations.some((pattern) => pattern.test(value));
      });
  });
}

const mode = z.enum(["original", "light", "dark"]);
const color = z.string().regex(/^#[\da-f]{6}$/i);
export const siteStyle = z.strictObject({
  paused: z.boolean().optional(),
  mode: mode.optional(),
  font: z.enum(["sans-serif", "serif", "monospace"]).optional(),
  text: color.optional(),
  background: color.optional(),
  brightness: z.int().min(50).max(150).optional(),
  contrast: z.int().min(50).max(150).optional(),
  hide: z
    .string()
    .trim()
    .max(512)
    .refine((s) => !s || selector(s))
    .optional(),
  css: z.string().max(4096).refine(localCSS).optional(),
});
export type SiteStyle = z.infer<typeof siteStyle>;
export const siteAppearance = z.strictObject({
  mode: mode.optional(),
  readerType: z.enum(["classic", "modern", "book"]).optional(),
  readerSpacing: z.enum(["compact", "normal", "relaxed"]).optional(),
  origins: z
    .record(
      z
        .string()
        .max(512)
        .refine((s) => siteOrigin(s) === s),
      siteStyle,
    )
    .optional(),
});
export type Sites = z.infer<typeof siteAppearance>;

export function readerCSS(sites: Sites | undefined, serif: boolean) {
  const family = {
    classic: "",
    modern: serif ? "Charter,serif" : "Avenir,system-ui",
    book: serif ? "Palatino,serif" : "Optima,sans-serif",
  }[sites?.readerType ?? "classic"];
  const spacing = sites?.readerSpacing ?? "normal";
  const line = { compact: 1.4, normal: 1.65, relaxed: 1.95 }[spacing];
  if (!family && spacing === "normal") return "";
  return `body{${family ? `font-family:${family};` : ""}line-height:${line}}`;
}

export function siteCSS(url: string, sites: Sites | undefined) {
  const origin = siteOrigin(url);
  if (!origin || !sites) return "";
  const style = siteStyle.safeParse(sites.origins?.[origin] ?? {}).data;
  if (!style || style.paused) return "";
  const mode = style.mode ?? sites.mode;
  const tint = mode === "light" || mode === "dark";
  const text = style.text ?? (tint && "CanvasText");
  const background = style.background ?? (tint && "Canvas");
  const { brightness = 100, contrast = 100 } = style;
  const rules = [];
  if (tint) rules.push(`:root{color-scheme:only ${mode} !important}`);
  if (background)
    rules.push(
      `:where(html,body,main,article,section,aside,nav,header,footer,dialog){background-color:${background} !important}`,
    );
  if (text) {
    rules.push(`:where(body,body *){color:${text} !important}`);
    if (!style.text) rules.push(":where(a:any-link,a:any-link *){color:LinkText !important}");
  }
  if (style.font) rules.push(`:where(body,body *){font-family:${style.font} !important}`);
  if (brightness !== 100 || contrast !== 100)
    rules.push(`:root{filter:brightness(${brightness}%) contrast(${contrast}%) !important}`);
  if (style.css)
    rules.push(
      style.css.replace(/!important/gi, "").replace(/([^;{}\s])\s*(?=[;}])/g, "$1 !important"),
    );
  if (style.hide) rules.push(`${style.hide}{display:none !important}`);
  return rules.join("\n");
}

const inserted = new WeakMap<WebContents, { key?: string }>();

// Called for owner tab views only. A replacement can arrive before Electron
// returns the previous key, including on a reload of the very same URL.
export function applySiteAppearance(wc: WebContents, sites: Sites | undefined): void {
  if (wc.isDestroyed() || !wc.session.isPersistent()) return;
  const previous = inserted.get(wc);
  const current: { key?: string } = {};
  inserted.set(wc, current);
  const remove = (key: string) => {
    if (!wc.isDestroyed()) void wc.removeInsertedCSS(key).catch(() => {});
  };
  if (previous?.key) remove(previous.key);
  const url = wc.getURL();
  const css = siteCSS(url, sites);
  if (!css) return;
  void wc
    .insertCSS(css, { cssOrigin: "user" })
    .then((key) => {
      if (
        inserted.get(wc) === current &&
        !wc.isDestroyed() &&
        siteOrigin(wc.getURL()) === siteOrigin(url)
      )
        current.key = key;
      else remove(key);
    })
    .catch(() => {});
}
