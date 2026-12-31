import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FiltersEngine } from "@ghostery/adblocker";
import { applyFilterRules, type Blocker, buildBlocker, loadBlocker, shouldBlock } from "./blocking";
import { action } from "./contract";

test("filter saves can identify a reply without changing the rule text", () => {
  const text = "||metrics.example.net^\n@@||metrics.example.net/video";
  const request = crypto.randomUUID();
  expect(action.parse(["filterRules", text])).toEqual(["filterRules", text]);
  expect(action.parse(["filterRules", text, request])).toEqual(["filterRules", text, request]);
  expect(action.safeParse(["filterRules", text, "stale"]).success).toBeFalse();
});

const ads = `||ads.example.com^
/sponsored/banner/
||cdn.example.com^$script
@@||ads.example.com/player.js$script,domain=news.example.org`;
const privacy = "||metrics.example.net^$third-party";
const blocker = buildBlocker(ads, privacy);
const ad = {
  url: "https://ads.example.com/slot.js",
  resourceType: "script",
  documentUrl: "https://news.example.org/story",
  enabled: true,
  exemptHosts: new Set<string>(),
} as const;

for (const [name, change] of Object.entries({
  disabled: { enabled: false },
  navigation: { resourceType: "mainFrame" },
  websocket: { url: "wss://ads.example.com/slot.js", resourceType: "webSocket" },
  internal: { documentUrl: "browzer://history/" },
  unattributed: { documentUrl: undefined },
  malformed: { documentUrl: "https://" },
  exempt: { exemptHosts: new Set(["news.example.org"]) },
  exception: { url: "https://ads.example.com/player.js" },
} as const)) {
  test(`${name} allows a request that would otherwise be blocked`, () => {
    expect(shouldBlock(blocker, { ...ad, ...change })).toBeFalse();
    expect(shouldBlock(blocker, ad)).toBeTrue();
  });
}

test("exceptions and third-party rules use the top-level site", () => {
  const url = "https://metrics.example.net/pixel";
  expect(shouldBlock(blocker, { ...ad, url })).toBeTrue();
  expect(shouldBlock(blocker, { ...ad, url, documentUrl: "https://example.net/" })).toBeFalse();
  expect(
    shouldBlock(blocker, {
      ...ad,
      url: "https://ads.example.com/player.js",
      documentUrl: "https://other.org/",
    }),
  ).toBeTrue();
  expect(shouldBlock(blocker, { ...ad, exemptHosts: new Set(["ads.example.com"]) })).toBeTrue();
});

test("path and resource type rules work over HTTP and HTTPS", () => {
  const url = "http://cdn.example.com/app.js";
  expect(shouldBlock(blocker, { ...ad, url })).toBeTrue();
  expect(shouldBlock(blocker, { ...ad, url, resourceType: "image" })).toBeFalse();
  expect(
    shouldBlock(blocker, { ...ad, url: "https://news.example.org/sponsored/banner/1" }),
  ).toBeTrue();
  expect(shouldBlock(blocker, { ...ad, url: "https://news.example.org/banner/1" })).toBeFalse();
});

test("redirects, parameter rewrites, and CSP rules never become blocks", () => {
  const rules = `news.example.org##.banner
||ads.example.com^$redirect=noopjs
||ads.example.com^$removeparam=id
||ads.example.com^$csp=script-src 'none'`;
  const engine = buildBlocker(`${ads}\n${rules}`, privacy);
  expect(shouldBlock(engine, ad)).toBeTrue();
  const other = buildBlocker(`||other.example.org^\n${rules}`, privacy);
  if (other === "unavailable") throw Error("missing fixture");
  expect(other.getFilters().networkFilters).toHaveLength(2);
  expect(other.config).toMatchObject({
    loadCosmeticFilters: false,
    loadGenericCosmeticsFilters: false,
    enableHtmlFiltering: false,
    enableMutationObserver: false,
    enablePushInjectionsOnNavigationEvents: false,
  });
  expect(shouldBlock(other, { ...ad, url: `${ad.url}?id=1` })).toBeFalse();
});

test("missing or unusable lists fail open, even when the other list matches", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lists-"));
  try {
    expect(await loadBlocker(dir)).toBe("unavailable");
    const lists = join(import.meta.dir, "lists");
    for (const name of ["easylist.txt", "easyprivacy.txt"]) {
      const other = name === "easylist.txt" ? "easyprivacy.txt" : "easylist.txt";
      await writeFile(join(dir, other), await Bun.file(join(lists, other)).bytes());
      await writeFile(join(dir, name), ads);
      expect(await loadBlocker(dir)).toBe("unavailable");
    }
  } finally {
    await rm(dir, { recursive: true });
  }
  expect(buildBlocker(ads, "! comments only")).toBe("unavailable");
  expect(buildBlocker("", privacy)).toBe("unavailable");
  expect(shouldBlock("unavailable", ad)).toBeFalse();
  expect(shouldBlock(blocker, ad)).toBeTrue();
});

test("engine construction errors leave blocking unavailable", () => {
  const update = spyOn(FiltersEngine.prototype, "update").mockImplementation(() => {
    throw Error("indexing failed");
  });
  try {
    expect(buildBlocker(ads, privacy)).toBe("unavailable");
  } finally {
    update.mockRestore();
  }
});

test("an unexpected error during matching lets the request through", () => {
  const engine = buildBlocker(ads, privacy);
  if (engine === "unavailable") throw Error("missing fixture");
  engine.match = () => {
    throw Error("match failed");
  };
  expect(shouldBlock(engine, ad)).toBeFalse();
});

test("bundled lists block ad serving and allow first-party code", async () => {
  const engine = await loadBlocker(join(import.meta.dir, "lists"));
  expect(shouldBlock(engine, { ...ad, url: "https://ad.doubleclick.net/ads.js" })).toBeTrue();
  expect(shouldBlock(engine, { ...ad, url: "https://news.example.org/app.js" })).toBeFalse();
});

test("personal rules replace one another without changing the cached lists", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rules-"));
  const load = () => loadBlocker(join(import.meta.dir, "lists"), join(dir, "cache"));
  const script = { ...ad, url: "https://news.example.org/app.js" };
  const listed = { ...ad, url: "https://ad.doubleclick.net/ads.js" };
  try {
    const base = await load();
    let current = base;
    const save = (text: string) =>
      applyFilterRules(base, text, (next) => {
        current = next;
      });
    expect(shouldBlock(current, script)).toBeFalse();
    expect(shouldBlock(current, listed)).toBeTrue();
    expect(save("||news.example.org/app.js$script\n@@||ad.doubleclick.net/ads.js$script")).toBe(
      "2 rules saved",
    );
    expect(shouldBlock(current, script)).toBeTrue();
    expect(shouldBlock(current, listed)).toBeFalse();
    expect(
      shouldBlock(current, { ...script, exemptHosts: new Set(["news.example.org"]) }),
    ).toBeFalse();
    expect(shouldBlock(current, { ...script, enabled: false })).toBeFalse();
    expect(save("||other.example.org^")).toBe("1 rule saved");
    expect(shouldBlock(current, script)).toBeFalse();
    expect(shouldBlock(current, listed)).toBeTrue();
    expect(shouldBlock(await load(), script)).toBeFalse();
    expect(save("")).toBe("0 rules saved");
    expect(current).toBe(base);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("only supported network rules count as saved, ignoring comments and blank lines", () => {
  const text = `! My rules

||other.example.org^
||ads.example.com^$unknown
news.example.org##.banner
||ads.example.com^$redirect=noopjs
||ads.example.com^$removeparam=id
||ads.example.com^$csp=script-src 'none'
||ads.example.com^$replace=/a/b/g
@@||ads.example.com^$generichide
@@||ads.example.com^$specifichide`;
  expect(applyFilterRules(blocker, text, () => {})).toBe(
    "1 rule saved, 8 lines not understood. Check line 4.",
  );
});

test("filter feedback uses physical line numbers only where the engine supplies them", () => {
  const feedback: unknown[] = [];
  const save = (text: string) =>
    applyFilterRules(blocker, text, (_, skipped, line) => {
      feedback.push([skipped, line]);
    });
  expect(save("! Allow analytics\r\n\r\n||ads.example^$unknown\r\n||other.example^")).toBe(
    "1 rule saved, 1 line not understood. Check line 3.",
  );
  expect(save("example.org##.banner")).toBe("0 rules saved, 1 line not understood");
  expect(save("! My rules\n||ads.example^$script")).toBe("1 rule saved");
  expect(feedback).toEqual([
    [1, 3],
    [1, undefined],
    [0, undefined],
  ]);
});

test("the UTF-8 limit and failed builds leave the last save intact", () => {
  let current: Blocker = blocker;
  let saved = "";
  const save = (text: string, base = blocker) =>
    applyFilterRules(base, text, (next) => {
      saved = text;
      current = next;
    });
  const rules = "||other.example.org^\n||bad.example^$unknown\n! café";
  const exact = rules + " ".repeat(256 * 1024 - Buffer.byteLength(rules));
  expect(save(exact)).toBe("1 rule saved, 1 line not understood. Check line 2.");
  const previous = current;
  expect(save(`${exact}x`)).toBe("Use 256 KB or less. Remove 1 byte. Your rules haven’t changed.");
  expect(save(`${exact}é`)).toBe("Use 256 KB or less. Remove 2 bytes. Your rules haven’t changed.");
  expect(save("", "unavailable")).toContain("Couldn’t load");
  const update = spyOn(FiltersEngine.prototype, "update").mockImplementation(() => {
    throw Error("indexing failed");
  });
  try {
    expect(save("@@||ads.example.com^")).toContain("Couldn’t apply");
  } finally {
    update.mockRestore();
  }
  expect(saved).toBe(exact);
  expect(current).toBe(previous);
  expect(shouldBlock(current, { ...ad, url: "https://other.example.org/app.js" })).toBeTrue();
  expect(shouldBlock(current, ad)).toBeTrue();
});

test("only a readable cache matching both snapshots skips rebuilding", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blocker-"));
  const lists = join(import.meta.dir, "lists");
  const cache = join(dir, "engine");
  const build = spyOn(FiltersEngine.prototype, "update");
  async function check(path = cache) {
    const engine = await loadBlocker(lists, path);
    const url = "http://analytics.localhost:8080/collect.js";
    expect(shouldBlock(engine, { ...ad, url })).toBeTrue();
    expect(shouldBlock(engine, { ...ad, url: "http://127.0.0.1:8080/collect.js" })).toBeFalse();
    if (engine === "unavailable") throw Error("missing engine");
    return engine;
  }
  try {
    await check();
    const cached = await check();
    expect(build).toHaveBeenCalledTimes(1);
    for (const list of ["easylist", "easyprivacy"]) {
      const hash = cached.lists.get(list);
      if (!hash) throw Error("missing hash");
      cached.lists.set(list, "stale");
      await writeFile(cache, cached.serialize());
      cached.lists.set(list, hash);
      await check();
    }
    await writeFile(cache, "truncated");
    await check();
    await check(join(dir, "missing", "engine"));
    expect(build).toHaveBeenCalledTimes(5);
  } finally {
    build.mockRestore();
    await rm(dir, { recursive: true });
  }
}, 15000);
