import { expect, test } from "bun:test";
import type { WebContents } from "electron";
import {
  applySiteAppearance,
  readerCSS,
  siteAppearance,
  siteCSS,
  siteOrigin,
  siteStyle,
} from "./site-appearance";

const origin = "https://news.example:8443";
const style = {
  font: "serif",
  text: "#213140",
  background: "#fefeee",
  brightness: 95,
  contrast: 110,
  hide: "aside > .promo, #newsletter",
  css: "main.story p { color: #345 !important; line-height: 1.7; }\narticle { max-width: 40em }",
};
const sites = siteAppearance.parse({ origins: { [origin]: style } });

test("styles follow an exact web origin across paths, excluding internal and credential URLs", () => {
  const page = `${origin}/today?section=local#top`;
  expect(siteOrigin(page)).toBe(origin);
  const css = siteCSS(page, sites);
  for (const rule of [
    "font-family:serif",
    "color:#213140",
    "background-color:#fefeee",
    "brightness(95%) contrast(110%)",
    "aside > .promo, #newsletter{display:none",
    "color: #345 !important;",
    "line-height: 1.7 !important;",
    "max-width: 40em !important",
  ])
    expect(css).toContain(rule);
  for (const url of [
    "http://news.example:8443",
    "https://news.example",
    "https://sub.news.example:8443",
  ])
    expect(siteCSS(url, sites)).toBe("");
  for (const url of [
    "browzer://agents/",
    "article://id/",
    "file:///tmp/page",
    "https://user@news.example:8443",
  ]) {
    expect(siteCSS(url, { ...sites, mode: "dark" })).toBe("");
    expect(siteAppearance.safeParse({ origins: { [url]: style } }).success).toBe(false);
  }
  expect(siteAppearance.safeParse({ origins: { [page]: style } }).success).toBe(false);
});

test("site mode and pause override the website setting, with no CSS by default", () => {
  expect(siteCSS(origin, {})).toBe("");
  expect(siteCSS(origin, { mode: "dark" })).toContain("color-scheme:only dark");
  for (const override of [{ mode: "original" }, { ...style, paused: true }]) {
    const prefs = siteAppearance.parse({ mode: "light", origins: { [origin]: override } });
    expect(siteCSS(origin, prefs)).toBe("");
    expect(siteCSS("https://example.org", prefs)).toContain("color-scheme:only light");
  }
});

test("custom rules accept local styles and reject network, script and selector escapes", () => {
  expect(
    siteStyle.safeParse({ css: "h2, .title { text-align: left; font-weight: bold }" }).success,
  ).toBe(true);
  for (const css of [
    '@import "https://example.org";',
    "p{background-image:url(https://example.org)}",
    "p{color:u\\72l(x)}",
    "p{color:var(--remote)}",
    "p{color:expression(alert(1))}",
    "p{color:red; /* */ display:none}",
    "p{color:red} @font-face{font-family:x}",
    "[value]{color:blue}",
    "p{color:blue",
    "a".repeat(4097),
  ]) {
    expect(siteStyle.safeParse({ css }).success).toBe(false);
    expect(siteCSS(origin, { origins: { [origin]: { css } } })).toBe("");
  }
  for (const bad of [
    { hide: ".ad{color:red}" },
    { hide: "a:visited" },
    { hide: "#id," },
    { text: "#123456;display:none" },
    { font: "url(x)" },
    { brightness: 49 },
    { contrast: 151 },
  ])
    expect(siteStyle.safeParse(bad).success).toBe(false);
});

test("Reader keeps the existing type toggle and leaves defaults untouched", () => {
  expect(readerCSS(undefined, true)).toBe("");
  const prefs = siteAppearance.parse({ readerType: "modern", readerSpacing: "relaxed" });
  expect(readerCSS(prefs, true)).toContain("Charter,serif");
  expect(readerCSS(prefs, false)).toContain("Avenir,system-ui");
  expect(readerCSS(prefs, false)).toContain("line-height:1.95");
});

test("replace, reload, pause and navigate remove keys even when insertions settle out of order", async () => {
  let url = origin;
  let persistent = false;
  const removed: string[] = [];
  const pending: ((key: string) => void)[] = [];
  const wc = {
    session: { isPersistent: () => persistent },
    isDestroyed: () => false,
    getURL: () => url,
    insertCSS: (_: string, options: { cssOrigin: string }) => {
      expect(options.cssOrigin).toBe("user");
      return new Promise<string>((resolve) => pending.push(resolve));
    },
    removeInsertedCSS: async (key: string) => removed.push(key),
  } as unknown as WebContents;
  applySiteAppearance(wc, sites);
  expect(pending).toHaveLength(0);
  persistent = true;
  applySiteAppearance(wc, sites);
  applySiteAppearance(wc, sites);
  pending[1]?.("reload");
  pending[0]?.("stale");
  await Promise.resolve();
  applySiteAppearance(wc, { mode: "light" });
  pending[2]?.("light");
  await Promise.resolve();
  applySiteAppearance(wc, { mode: "light", origins: { [origin]: { paused: true } } });
  applySiteAppearance(wc, sites);
  url = "https://elsewhere.example";
  pending[3]?.("old-origin");
  await Promise.resolve();
  applySiteAppearance(wc, sites);
  expect(pending).toHaveLength(4);
  expect(removed).toEqual(["stale", "reload", "light", "old-origin"]);
});
