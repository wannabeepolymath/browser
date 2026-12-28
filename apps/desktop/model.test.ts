import { expect, test } from "bun:test";
import {
  action,
  canImport,
  chromeURL,
  decision,
  query,
  requested,
  sameSite,
  trusted,
} from "./contract";
import { destination, external, home, resolve, restore, snapshot, Tabs, web } from "./model";

const url = "https://example.com/";
test("search and browsing", () => {
  const go = (s: string) => resolve(s, "DuckDuckGo");
  expect(go(" example.com ")).toBe(url);
  expect(go("localhost:8080/test")).toBe("http://localhost:8080/test");
  expect(go("127.0.0.1:8080")).toBe("http://127.0.0.1:8080/");
  expect(go("c++ tutorial")).toBe("https://duckduckgo.com/?q=c%2B%2B%20tutorial");
  expect(go("pool://history")).toBe("pool://history/");
  expect(go("mailto:user@example.com")).toBe("mailto:user@example.com");
  expect(go("javascript:alert(1)")).toBeNull();
});
test("scheme and origin boundaries", () => {
  for (const bad of [
    "file:///etc/passwd",
    "data:text/plain,ok",
    "pool://chrome/",
    "javascript:alert(1)",
    "view-source:file:///foo",
    "https://a:b@example.com/",
  ]) {
    expect(destination(bad)).toBeFalse();
    expect(external(bad)).toBeNull();
  }
  expect(destination(`view-source:${url}`)).toBeTrue();
  expect(destination(home)).toBeTrue();
  expect(web(home)).toBeFalse();
  expect(web(url)).toBeTrue();
  expect(external("tel:5551234")).toBeTruthy();
});
test("workspaces restore independently, closed tabs return to their workspace", () => {
  const tabs = new Tabs();
  const a = tabs.active,
    b = tabs.open(url),
    c = tabs.open(url, true);
  tabs.move(c.id, a.id);
  expect(tabs.current.tabs).toEqual([c, a, b]);
  b.pinned = true;
  b.audio = true;
  tabs.sort();
  expect(tabs.current.tabs[0]).toBe(b);
  tabs.close(b.id);
  tabs.addSpace("Travel", "Blue");
  const travel = tabs.active;
  tabs.reopen();
  expect(tabs.active.id).toBe(b.id);
  expect(tabs.active.pinned).toBeTrue();
  expect(tabs.active.audio).toBeUndefined();
  tabs.select(travel.id);
  const data = snapshot(tabs.state);
  const copy = new Tabs(restore([data])[0]);
  expect(copy.active.id).toBe(travel.id);
  copy.close(travel.id);
  expect(copy.active.url).toBe(home);
  expect(copy.all).toHaveLength(4);
  expect(restore([{ ...data, current: crypto.randomUUID() }])).toEqual([]);
  const first = data.spaces[0]?.tabs[0];
  if (!first) throw Error("No saved tab");
  first.url = "pool://chrome/";
  expect(restore([data])).toEqual([]);
});
test("permissions fail closed for unknown types, cross-origin requests, subframes and mixed decisions", () => {
  expect(requested("clipboard-read")).toEqual([]);
  expect(requested("media", ["unknown"])).toEqual([]);
  expect(requested("media", ["audio", "video"])).toEqual(["microphone", "camera"]);
  expect(requested("geolocation")).toEqual(["location"]);
  expect(requested("notifications")).toEqual(["notifications"]);
  expect(sameSite(url, `${url}chat`, true)).toBeTrue();
  expect(sameSite(url, "https://other.example", true)).toBeFalse();
  expect(sameSite(url, url, false)).toBeFalse();
  expect(decision([], url, [])).toBe("block");
  expect(decision([], url, ["popups"])).toBe("ask");
  const grants = [
    { origin: url, right: "camera", decision: "allow" },
    { origin: url, right: "microphone", decision: "block" },
  ] as const;
  expect(decision([...grants], url, ["camera"])).toBe("allow");
  expect(decision([...grants], url, ["camera", "microphone"])).toBe("block");
});
test("only chrome main frame and structured messages", () => {
  const owner = {},
    frame = {};
  expect(trusted(owner, owner, frame, frame, chromeURL)).toBeTrue();
  expect(trusted(owner, {}, frame, frame, chromeURL)).toBeFalse();
  expect(trusted(owner, owner, frame, {}, chromeURL)).toBeFalse();
  expect(trusted(owner, owner, frame, frame, url)).toBeFalse();
  const id = crypto.randomUUID();
  for (const [good, bad] of [
    [
      ["command", "new"],
      ["command", "execute"],
    ],
    [
      ["navigate", url],
      ["navigate", ""],
    ],
    [
      ["close", id],
      ["close", "oops"],
    ],
    [
      ["bounds", 230, 80],
      ["bounds", -1, 99999],
    ],
    [
      ["answer", id, "allow"],
      ["answer", id, true],
    ],
    [
      ["download", id, "show"],
      ["download", "/tmp/file", "show"],
    ],
    [
      ["remove", url],
      ["remove", "file:///foo"],
    ],
    [
      ["create", "Work", "Clay"],
      ["create", " ", "Clay"],
    ],
    [
      ["find", "a", "next"],
      ["find", "a", "next", {}],
    ],
  ]) {
    expect(action.safeParse(good).success).toBeTrue();
    expect(action.safeParse(bad).success).toBeFalse();
  }
  expect(query.safeParse("search").success).toBeTrue();
  expect(query.safeParse({}).success).toBeFalse();
});

import { filePath } from "./download";
import { defaults, frameAllowed } from "./model";

test("page frame policy distinguishes document navigation and embedded content", () => {
  for (const address of [
    "data:text/plain,test",
    "blob:https://example.com/video",
    "about:srcdoc",
    "about:blank",
  ]) {
    expect(frameAllowed(address, true)).toBeFalse();
    expect(frameAllowed(address, false)).toBeTrue();
  }
  for (const main of [true, false]) {
    expect(frameAllowed(url, main)).toBeTrue();
    expect(frameAllowed(chromeURL, main)).toBeFalse();
    expect(frameAllowed("file:///etc", main)).toBeFalse();
  }
});
test("download filenames stay in the chosen directory without replacing an existing file", () => {
  expect(filePath("/Downloads", "docs.pdf", () => false)).toBe("/Downloads/docs.pdf");
  expect(filePath("/Downloads", "../../docs.pdf", (p) => p.endsWith("docs.pdf"))).toBe(
    "/Downloads/docs (1).pdf",
  );
  expect(filePath("/Downloads", "..", () => false)).toBe("/Downloads/download");
});
test("validated preferences, bookmark and permission changes", () => {
  const id = crypto.randomUUID();
  for (const [valid, invalid] of [
    [
      ["prefs", defaults],
      ["prefs", { ...defaults, folder: "/tmp" }],
    ],
    [
      ["prefs", { ...defaults, layout: "horizontal" }],
      ["prefs", { ...defaults, layout: "invalid" }],
    ],
    [
      ["move", id, id],
      ["move", id, 1234],
    ],
    [
      ["folder", url, "Travel"],
      ["folder", url, "x".repeat(81)],
    ],
    [
      ["revoke", url, "camera"],
      ["revoke", url, "clipboard-read"],
    ],
    [["ready"], ["ready", null]],
    [["focusPage"], ["focusPage", id]],
  ]) {
    expect(action.safeParse(valid).success).toBeTrue();
    expect(action.safeParse(invalid).success).toBeFalse();
  }
});

test("only trusted regular settings windows can import", () => {
  const settings = (url: string, privateMode = false) => ({
    profile: { privateMode },
    tabs: { active: { url } },
  });
  expect(canImport(settings("pool://settings/"))).toBeTrue();
  expect(canImport(settings("pool://settings/", true))).toBeFalse();
  expect(canImport(settings("https://example.org/"))).toBeFalse();
  expect(canImport(settings("pool://agents/"))).toBeFalse();
  expect(canImport(undefined)).toBeFalse();
});
