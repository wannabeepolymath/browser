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
import {
  blockingStatus,
  canExempt,
  chatWidth,
  compactAgentNumbers,
  compactTabNames,
  destination,
  engines,
  exportMessage,
  external,
  findCount,
  home,
  incomingLink,
  loadFailure,
  newWindow,
  olderTabsLabel,
  paletteHint,
  resolve,
  restore,
  snapshot,
  staleAfter,
  Tabs,
  tabList,
  tabTitle,
  web,
} from "./model";
import { productName as storageName } from "./package.json";

test("the startup name pins the existing macOS Keychain account", () => {
  expect(storageName).toBe("Pool");
});

const url = "https://example.com/";
test("the shield keeps the full page count in its label and caps only the badge", () => {
  expect(blockingStatus(true, { blocked: 0, exempt: false })).toEqual({
    label: "Ad and tracker blocking is on. Nothing blocked on this page",
    summary: "Nothing blocked on this page",
    badge: "",
  });
  for (const blocked of [1, 99, 100]) {
    const summary =
      blocked === 1
        ? "1 ad or tracker blocked on this page"
        : `${blocked} ads and trackers blocked on this page`;
    expect(blockingStatus(true, { blocked, exempt: false })).toEqual({
      summary,
      label: summary,
      badge: blocked === 100 ? "99+" : String(blocked),
    });
  }
});
test("disabling blocking hides the badge and the global setting takes precedence", () => {
  const site = { blocked: 1, exempt: true };
  expect(blockingStatus(true, site)).toMatchObject({
    label: "Ad and tracker blocking is off for this site",
    badge: "",
  });
  expect(blockingStatus(false, site)).toMatchObject({
    label: "Ad and tracker blocking is off everywhere",
    badge: "",
  });
});
test("only a saved session upgrades internal addresses, keeping its web tabs", () => {
  const tabs = new Tabs();
  tabs.open(url);
  const old = "pool://agents/";
  tabs.open(old);
  expect(restore([tabs.state])[0]?.spaces[0]?.tabs.map((tab) => tab.url)).toEqual([
    home,
    url,
    "browzer://agents/",
  ]);
  expect(destination(old)).toBeFalse();
  expect(resolve(old, "DuckDuckGo")).toBeNull();
  tabs.active.url = "pool://chrome/";
  expect(restore([tabs.state])).toEqual([]);
});
test("search and browsing", () => {
  const go = (s: string) => resolve(s, "DuckDuckGo");
  expect(go(" example.com ")).toBe(url);
  expect(go("localhost:8080/test")).toBe("http://localhost:8080/test");
  expect(go("127.0.0.1:8080")).toBe("http://127.0.0.1:8080/");
  expect(go("c++ tutorial")).toBe("https://duckduckgo.com/?q=c%2B%2B%20tutorial");
  expect(go("browzer://history")).toBe("browzer://history/");
  expect(go("mailto:user@example.com")).toBe("mailto:user@example.com");
  expect(go("javascript:alert(1)")).toBeNull();
});
test("each search engine opens its own public results page", () => {
  expect(Object.keys(engines)).toEqual(["DuckDuckGo", "Google", "Bing", "Brave Search"]);
  const q = "tea & c++";
  expect(resolve(q, "Google")).toBe("https://www.google.com/search?q=tea%20%26%20c%2B%2B");
  expect(resolve(q, "Bing")).toBe("https://www.bing.com/search?q=tea%20%26%20c%2B%2B");
  expect(resolve(q, "DuckDuckGo")).toBe("https://duckduckgo.com/?q=tea%20%26%20c%2B%2B");
  expect(resolve(q, "Brave Search")).toBe("https://search.brave.com/search?q=tea%20%26%20c%2B%2B");
  // A saved choice from before Brave Search was added still parses.
  expect(preferences.parse({ ...defaults, engine: "Bing" }).engine).toBe("Bing");
});
test("macOS can open web links but cannot invoke searches, files or internal pages", () => {
  for (const [accepted, refused] of [
    ["https://example.org/book?q=one#two", "browzer://settings/"],
    ["http://localhost:8080/index.html", "file:///tmp/index.html"],
    ["https://example.org/page.htm", "/tmp/page.htm"],
    ["https://example.org/contact", "mailto:help@example.org"],
    ["https://example.org/account", "https://name@example.org/account"],
    ["https://example.org/login", "https://:pass@example.org/login"],
    ["https://example.org/files", "ftp://example.org/files"],
    ["https://example.org/", "view-source:https://example.org/"],
    ["http://example.org/docs", "example.org/docs"],
    ["https://example.org/search", "javascript:alert(1)"],
  ] as const) {
    expect(incomingLink(accepted)).toBe(accepted);
    expect(incomingLink(refused)).toBeNull();
  }
  const link = "https://example.org/read#page";
  expect(incomingLink("HTTPS://EXAMPLE.ORG/read#page")).toBe(link);
  expect(new Tabs(newWindow(link)).all.map((t) => t.url)).toEqual([link]);
});
test("scheme and origin boundaries", () => {
  for (const bad of [
    "file:///etc/passwd",
    "data:text/plain,ok",
    "browzer://chrome/",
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
  first.url = "browzer://chrome/";
  expect(restore([data])).toEqual([]);
});
test("workspace edits use creation rules and survive restore without switching", () => {
  const tabs = new Tabs();
  const original = tabs.current;
  const work = tabs.addSpace("Work", "Blue");
  const edit = (name: string, colour = "Clay") => ["editSpace", original.id, name, colour];
  for (const name of ["", "  ", "x".repeat(41)]) {
    expect(action.safeParse(edit(name)).success).toBeFalse();
    expect(action.safeParse(["create", name, "Blue"]).success).toBeFalse();
  }
  expect(action.safeParse(edit("Work", "Red")).success).toBeFalse();
  expect(action.safeParse(edit("x".repeat(40))).success).toBeTrue();
  expect(action.safeParse(["editSpace", "unknown", "Work", "Blue"]).success).toBeFalse();
  expect(action.safeParse(["deleteSpace", original.id]).success).toBeTrue();
  expect(action.safeParse(["deleteSpace", "unknown"]).success).toBeFalse();
  const parsed = action.parse(edit(" Work "));
  if (parsed[0] !== "editSpace") throw Error("Expected workspace edit");
  tabs.editSpace(parsed[1], parsed[2], parsed[3]);
  tabs.editSpace(crypto.randomUUID(), "Gone", "Gold");
  expect(original).toMatchObject({ name: "Work", colour: "Clay" });
  expect(tabs.current).toMatchObject({ name: "Work", colour: "Blue" });
  expect(tabs.active).toBe(work);
  expect(restore([snapshot(tabs.state)])[0]?.spaces[0]).toMatchObject({
    id: original.id,
    name: "Work",
    colour: "Clay",
  });
});

for (const current of [true, false]) {
  test(`delete a ${current ? "current" : "background"} workspace without losing tabs`, () => {
    const tabs = new Tabs();
    const first = tabs.current;
    const stayed = tabs.open(url);
    tabs.close(stayed.id);
    tabs.open(url);
    const pin = tabs.addSpace("Study", "Blue");
    pin.pinned = true;
    const source = tabs.current;
    const closed = tabs.open(url);
    const sleeper = tabs.open(url);
    sleeper.asleep = true;
    const watch = tabs.open("browzer://agents/");
    tabs.close(closed.id);
    const other = tabs.addSpace("Work", "Iris");
    tabs.open(url);
    if (current) tabs.select(watch.id);
    const active = tabs.active;
    const target = current ? first : tabs.current;
    const order = [...target.tabs, pin, sleeper, watch];
    tabs.deleteSpace(crypto.randomUUID());
    expect(tabs.state.spaces).toHaveLength(3);
    tabs.deleteSpace(source.id);
    expect(tabs.state.spaces.map((s) => s.name)).toEqual(["Personal", "Work"]);
    expect(tabs.state.current).toBe(target.id);
    expect(tabs.active).toBe(active);
    expect(target.tabs).toEqual(order);
    expect(target.tabs.at(-2)).toBe(sleeper);
    expect(sleeper.asleep).toBeTrue();
    expect(tabs.closed.map((b) => b.space)).toEqual([target.id, first.id]);
    const saved = snapshot(tabs.state);
    const [restored] = restore([saved]);
    expect(restored).toEqual(saved);
    expect(restored?.spaces.find((s) => s.id === target.id)?.tabs[2]?.pinned).toBeTrue();
    tabs.select(current ? other.id : first.active);
    tabs.reopen();
    expect(tabs.current).toBe(target);
    expect(target.tabs[3]?.id).toBe(closed.id);
  });
}

test("deleting the first workspace selects the next and protects the last one", () => {
  const tabs = new Tabs();
  const original = tabs.active;
  const second = tabs.addSpace("Travel", "Gold");
  tabs.select(original.id);
  tabs.deleteSpace(tabs.current.id);
  expect(tabs.current.name).toBe("Travel");
  expect(tabs.current.tabs).toEqual([second, original]);
  const saved = snapshot(tabs.state);
  tabs.deleteSpace(tabs.current.id);
  expect(snapshot(tabs.state)).toEqual(saved);
});

for (const removed of [false, true]) {
  const target = removed ? "current workspace when the original is gone" : "original workspace";
  test(`reopen selects the ${target}`, () => {
    const tabs = new Tabs();
    tabs.addSpace("Reading", "Iris");
    const original = tabs.current;
    const closed = tabs.open(url);
    tabs.close(closed.id);
    tabs.addSpace("Work", "Blue");
    const current = tabs.current;
    if (removed) tabs.state.spaces = tabs.state.spaces.filter((s) => s !== original);
    const reopened = tabs.reopen();
    expect(reopened?.id).toBe(closed.id);
    expect(tabs.current).toBe(removed ? current : original);
    expect(reopened).toBe(tabs.active);
    expect(tabs.current.tabs[1]).toBe(reopened);
  });
}
test("only inactive owner tabs sink after 12 hours, without changing stored order", () => {
  const tabs = new Tabs(),
    s = tabs.current;
  const fresh = tabs.open(url, true);
  const old = tabs.open(url, true);
  const audio = tabs.open(url, true);
  audio.audio = true;
  const pin = tabs.open(home, true);
  pin.pinned = true;
  const agents = tabs.open("browzer://agents/", true);
  const now = Date.now();
  for (const t of s.tabs) t.lastSelected = now - staleAfter;
  fresh.lastSelected = now;
  const order = s.tabs.slice();
  expect(staleAfter).toBe(43200000);
  expect(tabList(s, now - 1).stale).toEqual([]);
  expect(tabList(s, now).stale).toEqual([old]);
  expect(tabList(s, now).ordered.at(-1)).toBe(old);
  expect(s.tabs).toEqual(order);
  const ids = order.map((t) => t.id);
  expect(tabs.clearStale(crypto.randomUUID(), ids)).toEqual([]);
  expect(tabs.clearStale(s.id, ids)).toEqual([old.id]);
  expect(s.tabs).toEqual([tabs.active, fresh, audio, pin, agents]);
  expect(tabs.reopen()?.id).toBe(old.id);
  expect(tabs.active.lastSelected).toBeGreaterThanOrEqual(now);
  expect(tabs.undo).toBeNull();
});
test("batch Undo and individual reopen each recover all 30 tabs at their original positions", () => {
  const tabs = new Tabs(),
    s = tabs.current;
  const batch = Array.from({ length: 30 }, (_, i) => tabs.open(url + i, true));
  const fresh = tabs.open(home, true);
  const middle = batch[12];
  if (!middle) throw Error("Missing tab");
  tabs.move(fresh.id, middle.id);
  const order = s.tabs.map((t) => t.id);
  const clear = () => {
    for (const tab of s.tabs) if (tab !== fresh) tab.lastSelected = 0;
    tabs.clearStale(s.id, order);
    expect(s.tabs).toHaveLength(2);
    const undo = tabs.undo;
    if (!undo) throw Error("Missing Undo");
    return undo;
  };
  const first = clear();
  expect(tabs.undoClear(crypto.randomUUID())).toEqual([]);
  expect(tabs.undoClear(first.id)).toHaveLength(30);
  expect(s.tabs.map((t) => t.id)).toEqual(order);
  expect(tabList(s).stale).toEqual([]);
  expect(tabs.reopen()).toBeUndefined();
  const next = clear();
  next.expires = Date.now() - 1;
  expect(tabs.undoClear(next.id)).toEqual([]);
  for (const tab of batch) expect(tabs.reopen()?.id).toBe(tab.id);
  expect(s.tabs.map((t) => t.id)).toEqual(order);
  for (const tab of batch) tabs.close(tab.id);
  expect(tabs.closed).toHaveLength(25);
});
test("recent tabs skip private windows, new tabs and Agents, preserving the shortcut stack", () => {
  const tabs = new Tabs();
  const original = tabs.current;
  const first = tabs.open(url);
  first.pinned = true;
  tabs.sort();
  tabs.close(first.id);
  tabs.addSpace("Work", "Blue");
  const last = tabs.open(url + "latest");
  for (const t of [last, tabs.open(home), tabs.open("browzer://agents/")]) tabs.close(t.id);
  expect(tabs.recent(true)).toEqual([]);
  expect(tabs.recent(false).map((t) => t.id)).toEqual([last.id, first.id]);
  expect(tabs.reopen(crypto.randomUUID())).toBeUndefined();
  expect(tabs.reopen(first.id)).toMatchObject({ id: first.id, pinned: true, url });
  expect(tabs.current.tabs[0]).toBe(tabs.active);
  expect(tabs.current).toBe(original);
  expect(tabs.reopen(first.id)).toBeUndefined();
  expect(tabs.recent(false).map((t) => t.id)).toEqual([last.id]);
  expect(tabs.reopen()?.url).toBe("browzer://agents/");
  expect(new Tabs(restore([snapshot(tabs.state)])[0]).recent(false)).toEqual([]);
});
test("recent tabs flatten batches, cap at 25 and recover one without losing the rest", () => {
  const tabs = new Tabs();
  const batch = Array.from({ length: 30 }, (_, i) => tabs.open(url + i, true));
  const end = tabs.open();
  for (const t of batch) t.lastSelected = 0;
  const ids = batch.map((t) => t.id);
  tabs.clearStale(tabs.current.id, ids);
  const latest = tabs.open(url + "latest");
  tabs.close(latest.id);
  expect(tabs.recent(false).map((t) => t.id)).toEqual([latest.id, ...ids.slice(0, 24)]);
  expect(tabs.reopen(ids[10])?.id).toBe(ids[10]);
  expect(tabs.current.tabs.at(-1)).toBe(end);
  expect(tabs.reopen()?.id).toBe(latest.id);
  expect(tabs.undo).toBeNull();
  for (const id of ids) if (id !== ids[10]) expect(tabs.reopen()?.id).toBe(id);
  expect(tabs.recent(false)).toEqual([]);
});
test("older sessions start fresh, saved times survive until selected", () => {
  const tabs = new Tabs(),
    t = tabs.open(url, true);
  t.lastSelected = 1;
  const saved = snapshot(tabs.state);
  const copy = new Tabs(restore([saved])[0]);
  expect(tabList(copy.current).stale.map((t) => t.id)).toEqual([t.id]);
  copy.select(t.id);
  expect(tabList(copy.current).stale).toEqual([]);
  const legacy = JSON.parse(
    JSON.stringify(saved, (key, value) => (key === "lastSelected" ? undefined : value)),
  );
  expect(tabList(new Tabs(restore([legacy])[0]).current).stale).toEqual([]);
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
  const visit = { rowid: 1, url, time: 1, title: "Guide" };
  for (const [good, bad] of [
    [
      ["reopen", id],
      ["reopen", "invalid"],
    ],
    ...[{ rowid: 0 }, { rowid: 1.5 }, { url: home }, { time: "1" }, { title: 1 }].map((bad) => [
      ["deleteVisit", visit],
      ["deleteVisit", { ...visit, ...bad }],
    ]),
    [["connections"], ["connections", "other", "Repair"]],
    [
      ["connections", "codex", "Repair"],
      ["connections", "cursor", "Connect", "/tmp/home"],
    ],
    [
      ["command", "new"],
      ["command", "execute"],
    ],
    [
      ["navigate", url],
      ["navigate", ""],
    ],
    [
      ["background", url],
      ["background", home],
    ],
    [
      ["muteTab", id],
      ["muteTab", "unknown"],
    ],
    [
      ["close", id],
      ["close", "oops"],
    ],
    [
      ["clearStale", id, [id]],
      ["clearStale", id, ["bogus"]],
    ],
    [
      ["undoClear", id],
      ["undoClear", 42],
    ],
    [
      ["bounds", 230, 80, 392],
      ["bounds", -1, 99999, 8],
    ],
    [
      ["bounds", 0, 0, 8],
      ["bounds", 0, 0, -1],
    ],
    [
      ["command", "chat"],
      ["command", "startChat"],
    ],
    [
      ["bounds", 0, 0, 8],
      ["bounds", 0, 0],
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
test("existing bookmark destinations retain imported spelling while typed names are trimmed", () => {
  expect(action.parse(["folder", url, "  Research  "])).toEqual(["folder", url, "Research"]);
  for (const name of ["Research ", "   ", "📚".repeat(80)]) {
    const selection: ["folder", string, string, "existing"] = ["folder", url, name, "existing"];
    expect(action.parse(selection)).toEqual(selection);
  }
  expect(action.safeParse(["folder", url, "x".repeat(81)]).success).toBeFalse();
  expect(action.safeParse(["folder", url, "x".repeat(161), "existing"]).success).toBeFalse();
  expect(action.safeParse(["folder", "invalid", "Research", "existing"]).success).toBeFalse();
});

test("validated preferences, bookmark and permission changes", () => {
  const id = crypto.randomUUID();
  for (const [valid, invalid] of [
    [
      ["exemptSite", id, "news.example", true],
      ["exemptSite", id, "news.example", "false"],
    ],
    [
      ["exemptSite", id, "news.example", false],
      ["exemptSite", id, "", true],
    ],
    [
      ["exemptSite", id, "127.0.0.1", true],
      ["exemptSite", "stale", "127.0.0.1", true],
    ],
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
    [["makeDefault"], ["makeDefault", "file"]],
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
  expect(canImport(settings("browzer://settings/"))).toBeTrue();
  expect(canImport(settings("browzer://settings/", true))).toBeFalse();
  expect(canImport(settings("https://example.org/"))).toBeFalse();
  expect(canImport(settings("browzer://agents/"))).toBeFalse();
  expect(canImport(undefined)).toBeFalse();
});

test("older tab action counts only the tabs to close", () => {
  expect(olderTabsLabel(1)).toBe("Close 1 older tab");
  expect(olderTabsLabel(12)).toBe("Close 12 older tabs");
});

test("a failed navigation replaces the previous title only while the error is showing", () => {
  const page = { title: "Your reading list", url: "https://offline.test:1/notes" };
  expect(tabTitle({ ...page, error: "ERR_UNSAFE_PORT" })).toBe("offline.test:1");
  expect(tabTitle({ ...page, error: "ERR_NAME_NOT_RESOLVED" })).toBe("offline.test:1");
  expect(tabTitle(page)).toBe("Your reading list");
});

test("compact tabs distinguish matching titles without adding query strings to labels", () => {
  const pages = [
    { id: "a", title: "Library", url: "https://example.test/" },
    { id: "b", title: "Library", url: "https://example.test/books?q=one#start" },
    { id: "c", title: "Notes", url: "https://notes.test/post?id=2" },
    { id: "d", title: "New tab", url: home },
  ];
  expect([...compactTabNames(pages).values()]).toEqual([
    {
      position: 1,
      heading: "Library",
      subtitle: "/",
      title: "Library · example.test/",
      label: "Library · example.test/ · Tab 1",
    },
    {
      position: 2,
      heading: "Library",
      subtitle: "/books",
      title: "Library · example.test/books",
      label: "Library · example.test/books · Tab 2",
    },
    { title: "Notes", label: "Notes" },
    { title: "New tab", label: "New tab" },
  ]);
});

test("compact fallback icons follow picker order for repeated sites with different titles", () => {
  const a = { id: "a", title: "Books", url: "https://library.test/books?q=one" };
  const b = { id: "b", title: "Saved", url: "https://library.test/saved" };
  const c = { id: "c", title: "Books", url: "https://other.test/read" };
  const names = compactTabNames([b, c, a]);
  expect(names.get("b")?.position).toBe(1);
  expect(names.get("a")?.position).toBe(3);
  expect(names.get("c")?.position).toBeUndefined();
  expect(compactTabNames([a]).get("a")?.position).toBeUndefined();
});

test("compact tabs number matching fallback tiles across sites, including loading and failed pages", () => {
  const a = { id: "a", title: "Inbox", url: "https://www.app.test/inbox" };
  const b = { id: "b", title: "Docs", url: "https://api.test/v1" };
  const c = { id: "c", title: "Gallery", url: "https://art.test/" };
  const positions = (tabs: Parameters<typeof compactTabNames>[0]) =>
    [...compactTabNames(tabs).values()].map((entry) => entry.position);
  expect(positions([a, c, b])).toEqual([1, undefined, 3]);
  expect(positions([a, { ...b, icon: "docs" }])).toEqual([undefined, undefined]);
  expect(positions([{ ...b, icon: "docs", loading: true }, a])).toEqual([1, 2]);
  expect(positions([a, { ...b, icon: "docs", error: "ERR_FAILED" }])).toEqual([1, 2]);
  expect(positions([a, { ...b, icon: "docs", crashed: true }])).toEqual([1, 2]);
});

test("compact tabs distinguish identical site icons while preserving distinct ones", () => {
  const books = { id: "a", title: "Books", url: "https://library.test/books", icon: "book" };
  const notes = { id: "b", title: "Notes", url: "https://library.test/notes", icon: "note" };
  const saved = { ...books, id: "c", title: "Saved", url: "https://www.library.test/saved" };
  const other = { ...books, id: "d", url: "https://shop.test/books" };
  const positions = (tabs: (typeof books)[]) =>
    [...compactTabNames(tabs).values()].map((entry) => entry.position);
  expect(positions([saved, notes, books, other])).toEqual([1, undefined, 3, undefined]);
  expect(positions([notes, books, other])).toEqual([undefined, undefined, undefined]);
  expect(positions([books, saved, notes])).toEqual([1, 2, undefined]);
});

test("duplicate tab subtitles distinguish hosts, paths and otherwise identical pages", () => {
  const tabs = [
    { id: "a", title: "Inbox", url: "https://mail.test/inbox?token=private" },
    { id: "b", title: "Inbox", url: "https://mail.test/saved#message" },
    { id: "c", title: "Sent", url: "https://mail.test/sent" },
  ];
  const subtitles = () => [...compactTabNames(tabs).values()].map((item) => item.subtitle);
  expect(subtitles()).toEqual(["/inbox", "/saved", undefined]);
  tabs.push({ id: "d", title: "Inbox", url: "https://other.test/inbox" });
  expect(subtitles()).toEqual([
    "mail.test/inbox",
    "mail.test/saved",
    undefined,
    "other.test/inbox",
  ]);
  tabs.push({ id: "e", title: "Inbox", url: "https://mail.test/inbox#last" });
  expect(subtitles()[0]).toBe("Tab 1 · mail.test/inbox");
  expect(subtitles()[4]).toBe("Tab 5 · mail.test/inbox");
});

test("compact tabs handle missing, loading and repeated URL titles", () => {
  const url = "https://example.test/books?q=one#start";
  const names = compactTabNames([
    { id: "a", title: url, url },
    { id: "b", title: "", url: "https://example.test/books?q=two" },
    { id: "c", title: url, url: "https://example.test/books?q=one#end" },
    { id: "d", title: "Guide", url: "https://offline.test:8080/help", error: "ERR_FAILED" },
  ]);
  expect([...names.values()].map((item) => item.label)).toEqual([
    "example.test/books · Tab 1",
    "example.test/books · Tab 2",
    "example.test/books · Tab 3",
    "offline.test:8080",
  ]);
});

test("ordinary failures explain how loading stopped and still allow reload", () => {
  for (const [error, heading] of [
    ["ERR_NAME_NOT_RESOLVED", "Couldn’t find this site"],
    ["ERR_INTERNET_DISCONNECTED", "You’re offline"],
    ["ERR_TIMED_OUT", "This page took too long to respond"],
    ["ERR_CONNECTION_TIMED_OUT", "This page took too long to respond"],
    ["ERR_FAILED", "Couldn’t open this page"],
  ] as const) {
    expect(loadFailure({ error })).toEqual({ heading, reload: "Reload" });
  }
  expect(loadFailure({ crashed: true, error: "ERR_TIMED_OUT" }).heading).toBe(
    "This tab stopped responding",
  );
});

test("only an unsafe port replaces Reload with address guidance", () => {
  expect(loadFailure({ error: "ERR_UNSAFE_PORT" })).toEqual({
    heading: "Browzer blocked this port for safety",
    advice: "Check the address and port number.",
  });
  expect(loadFailure({ error: "ERR_CONNECTION_REFUSED" })).toEqual({
    heading: "Couldn’t open this page",
    reload: "Reload",
  });
  expect(loadFailure({ crashed: true })).toEqual({
    heading: "This tab stopped responding",
    reload: "Reload",
  });
});

test("palette action distinguishes matching names across result kinds", () => {
  expect(paletteHint("Tabs")).toBe("Switch to tab");
  expect(paletteHint("Commands")).toBe("Run");
  expect(paletteHint("Bookmarks")).toBe("Open");
  expect(paletteHint("History")).toBe("Open");
});

test("find shows only a result for the current nonempty query", () => {
  const match = { query: "pier", current: 3, total: 12 };
  expect(findCount("pier", match)).toBe("3 of 12");
  expect(findCount("pier", { ...match, current: 0, total: 0 })).toBe("No matches");
  expect(findCount("", match)).toBe("");
  expect(findCount("piers", match)).toBe("");
  expect(findCount("pier")).toBe("");
});

test("incomplete password exports lead with the omission", () => {
  expect(exportMessage({ omitted: 1, exported: 3 })).toBe(
    "1 saved login couldn't be read on this Mac and was left out. Exported 3 passwords.",
  );
  expect(exportMessage({ omitted: 2, exported: 1 })).toBe(
    "2 saved logins couldn't be read on this Mac and were left out. Exported 1 password.",
  );
  expect(exportMessage()).toBe("Passwords exported.");
});

import { canContinueHttp, httpsFallback, httpsUpgrade, preferences } from "./model";

test("blocking defaults on and site exceptions follow only the displayed tab and hostname", () => {
  expect(defaults.blocking).toBeTrue();
  expect(preferences.parse({ ...defaults, blocking: undefined }).blocking).toBeTrue();
  expect(preferences.parse({ ...defaults, blocking: false }).blocking).toBeFalse();
  const tab = new Tabs().open("https://news.example:443/story");
  expect(canExempt(tab, tab.id, "news.example")).toBeTrue();
  expect(canExempt(tab, crypto.randomUUID(), "news.example")).toBeFalse();
  expect(canExempt(tab, tab.id, "example")).toBeFalse();
  expect(canExempt({ ...tab, url: "browzer://news.example/" }, tab.id, "news.example")).toBeFalse();
  expect(canExempt({ ...tab, error: "HTTPS unavailable" }, tab.id, "news.example")).toBeFalse();
});

test("only top-level HTTP reads of public hostnames try HTTPS", () => {
  const upgrade = (url: string, method = "GET", resourceType = "mainFrame") =>
    httpsUpgrade({ url, method, resourceType }, true, new Set());
  for (const [skip, secure] of [
    ["localhost", "localhost.example"],
    ["api.localhost", "api.localhost.example"],
    ["printer.local.", "printer.local.example"],
    ["intranet", "intranet.example"],
    ["127.0.0.1", "127.0.0.1.example"],
    ["[::1]", "ipv6.example"],
  ] as const) {
    expect(upgrade(`http://${skip}:8080/docs`)).toBeUndefined();
    expect(upgrade(`http://${secure}:8080/docs`)).toBe(`https://${secure}:8080/docs`);
  }
  const request = {
    url: "http://shop.example/cart?q=1#bag",
    method: "GET",
    resourceType: "mainFrame",
  };
  expect(upgrade(request.url)).toBe("https://shop.example/cart?q=1#bag");
  expect(upgrade(url)).toBeUndefined();
  expect(upgrade(request.url, "POST")).toBeUndefined();
  expect(upgrade(request.url, "GET", "subFrame")).toBeUndefined();
  expect(httpsUpgrade(request, false, new Set())).toBeUndefined();
  expect(httpsUpgrade(request, true, new Set(["shop.example"]))).toBeUndefined();
  expect(defaults.httpsFirst).toBeTrue();
  expect(preferences.parse({ ...defaults, httpsFirst: undefined }).httpsFirst).toBeTrue();
  expect(preferences.parse({ ...defaults, httpsFirst: false }).httpsFirst).toBeFalse();
});

test("connection and certificate failures offer HTTP, offline and DNS failures do not", () => {
  for (const [ordinary, warning] of [
    [-105, -102],
    [-106, -202],
    [-137, -118],
    [-21, -7],
    [-109, -107],
    [-803, -113],
    [-20, -100],
    [-138, -101],
    [-199, -200],
    [-220, -219],
  ] as const) {
    expect(httpsFallback(url, url, ordinary)).toBeFalse();
    expect(httpsFallback(url, url, warning)).toBeTrue();
  }
});

test("only the attempted upgrade can offer HTTP, and only that warning can grant it", () => {
  const http = "http://example.com/";
  expect(httpsFallback(url, url, -102)).toBeTrue();
  expect(httpsFallback(url, url, -202)).toBeTrue();
  expect(httpsFallback(url, url, -3)).toBeFalse();
  expect(httpsFallback(url, url, -312)).toBeFalse();
  expect(httpsFallback(url, "https://other.example/", -102)).toBeFalse();
  expect(httpsFallback(url, `${http}login`)).toBeTrue();
  expect(httpsFallback(url, "http://other.example/")).toBeFalse();
  expect(httpsFallback(url, url)).toBeFalse();
  const tab = new Tabs().open(http);
  expect(canContinueHttp(tab, tab.id, http)).toBeFalse();
  tab.error = "HTTPS unavailable";
  expect(canContinueHttp(tab, tab.id, http)).toBeTrue();
  expect(canContinueHttp(tab, crypto.randomUUID(), http)).toBeFalse();
  expect(canContinueHttp(tab, tab.id, `${http}login`)).toBeFalse();
});

test("agent chat reserves half the space inside the browser frame for the page", () => {
  expect(chatWidth(384, 760 - 56 - 8)).toBe(348);
  expect(chatWidth(384, 761 - 56 - 8)).toBe(348);
  expect(chatWidth(230, 760)).toBe(320);
  expect(chatWidth(412.8, 1250)).toBe(413);
  expect(chatWidth(900, 901)).toBe(450);
});

test("old snapshots and ordinary workspaces keep the shared login default", () => {
  const personal = newWindow("https://mail.example/inbox");
  const tabs = new Tabs(restore([personal])[0]);
  expect(tabs.current.separateLogins).toBeUndefined();
  expect(action.parse(["create", "Reading", "Blue"])).toEqual(["create", "Reading", "Blue"]);
  tabs.addSpace("Reading", "Blue");
  expect(snapshot(tabs.state).spaces[1]).toEqual(tabs.current);
  expect(tabs.current.separateLogins).toBeUndefined();
});

test("only workspace creation can opt in, with a boolean and a generated id", () => {
  for (const mode of [true, false]) {
    const input = ["create", " Team ", "Blue", mode];
    expect(action.parse(input)).toEqual(["create", "Team", "Blue", mode]);
  }
  for (const mode of ["false", null, 1, "persist:pages"]) {
    expect(action.safeParse(["create", "Team", "Blue", mode]).success).toBeFalse();
  }
  const tabs = new Tabs();
  tabs.addSpace("Team", "Blue", true);
  const work = tabs.current;
  const edit = ["editSpace", work.id, "Support", "Clay"];
  expect(action.safeParse(edit).success).toBeTrue();
  expect(action.safeParse([...edit, false]).success).toBeFalse();
  tabs.editSpace(work.id, "Support", "Clay");
  const saved = snapshot(tabs.state);
  expect(new Tabs(restore([saved])[0]).current).toMatchObject({
    id: work.id,
    name: "Support",
    colour: "Clay",
    separateLogins: true,
  });
  const invalid = { ...work, separateLogins: "true" };
  expect(restore([{ ...saved, spaces: [invalid] }])).toEqual([]);
});

test("background and reopened tabs resolve their owning space, drag stays within it", () => {
  const tabs = new Tabs();
  const personal = tabs.active;
  const first = tabs.addSpace("Clients", "Blue", true);
  const work = tabs.current;
  const second = tabs.open("https://mail.example/inbox");
  tabs.move(second.id, personal.id);
  expect(work.tabs).toEqual([first, second]);
  tabs.move(second.id, first.id);
  expect(work.tabs).toEqual([second, first]);
  tabs.select(personal.id);
  expect(tabs.spaceFor(second)).toBe(work);
  expect(tabs.spaceFor(personal)).toBe(tabs.current);
  tabs.select(second.id);
  tabs.close(second.id);
  tabs.select(personal.id);
  const reopened = tabs.reopen(second.id);
  if (!reopened) throw Error("Expected to reopen the work tab");
  expect(tabs.spaceFor(reopened)).toBe(work);
  tabs.close(reopened.id);
  tabs.deleteSpace(work.id);
  const moved = tabs.reopen(second.id);
  if (!moved) throw Error("Expected to reopen the moved tab");
  expect(tabs.spaceFor(moved)).toBe(tabs.spaceFor(personal));
  expect(tabs.spaceFor(moved).separateLogins).toBeUndefined();
});

test("explicit false and edits keep an ordinary workspace shared", () => {
  const tabs = new Tabs();
  tabs.addSpace("Family", "Blue", false);
  expect(!!tabs.current.separateLogins).toBeFalse();
  tabs.editSpace(tabs.current.id, "Family travel", "Gold");
  expect(!!tabs.current.separateLogins).toBeFalse();
  const saved = new Tabs(restore([snapshot(tabs.state)])[0]);
  expect(saved.current.name).toBe("Family travel");
  expect(!!saved.current.separateLogins).toBeFalse();
});

test("undo for stale tabs follows a deleted separate workspace into its destination", () => {
  const tabs = new Tabs();
  const destination = tabs.current;
  const kept = tabs.addSpace("Work", "Blue", true);
  const old = tabs.open("https://mail.example.org/inbox", true);
  old.lastSelected = 1;
  expect(tabs.clearStale(tabs.current.id, [old.id])).toEqual([old.id]);
  const undo = tabs.undo;
  if (!undo) throw Error("Expected a live undo");
  tabs.deleteSpace(tabs.current.id);
  expect(tabs.current).toBe(destination);
  expect(tabs.undo).toEqual(undo);
  expect(tabs.undoClear(undo.id).map((t) => t.id)).toEqual([old.id]);
  expect(destination.tabs.slice(1).map((t) => t.id)).toEqual([kept.id, old.id]);
});

test("restore rejects later duplicate ids across windows without reserving rejected ids", () => {
  const a = new Tabs();
  a.addSpace("Work", "Blue", true);
  const b = new Tabs();
  b.addSpace("School", "Iris", true);
  const first = snapshot(a.state);
  const second = snapshot(b.state);
  expect(restore([first, second])).toEqual([first, second]);
  const repeated = { ...second, spaces: [...second.spaces, ...second.spaces] };
  expect(restore([first, repeated, second])).toEqual([first, second]);
  for (const duplicate of [a.current.id, a.active.id]) {
    const repeatedSpace = snapshot(b.state);
    const space = repeatedSpace.spaces.at(-1);
    if (!space) throw Error("Expected School");
    repeatedSpace.current = space.id = duplicate;
    const repeatedTab = snapshot(b.state);
    const work = repeatedTab.spaces.at(-1);
    const page = work?.tabs[0];
    if (!work || !page) throw Error("Missing tab");
    work.active = page.id = duplicate;
    for (const invalid of [repeatedSpace, repeatedTab])
      expect(restore([first, invalid, second])).toEqual([first, second]);
  }
});

test("agent verification keeps shared tabs local and leaves separate logins", () => {
  const tabs = new Tabs();
  const first = tabs.current;
  tabs.addSpace("Reading", "Gold");
  expect(tabs.verificationSpace).toBe(tabs.current);
  const reading = tabs.current;
  tabs.addSpace("Work", "Blue", true);
  expect(tabs.verificationSpace).toBe(first);
  tabs.deleteSpace(first.id);
  expect(tabs.verificationSpace).toBe(reading);
  tabs.deleteSpace(reading.id);
  expect(tabs.verificationSpace).toBeUndefined();
});
test("compact task tiles distinguish repeated sites and tabs without a site", () => {
  const single = { tabs: [{ id: "a", label: "www.stays.example" }] };
  const pair = {
    tabs: [
      { id: "b", label: "Tab 1" },
      { id: "c", label: "Tab 2" },
    ],
  };
  const another = { tabs: [{ id: "d", label: "stays.example" }] };
  expect([...compactAgentNumbers([single])]).toEqual([]);
  expect([...compactAgentNumbers([pair])]).toEqual([
    ["b", 1],
    ["c", 2],
  ]);
  expect([...compactAgentNumbers([single, pair, another])]).toEqual([
    ["a", 1],
    ["b", 2],
    ["c", 3],
    ["d", 4],
  ]);
});
