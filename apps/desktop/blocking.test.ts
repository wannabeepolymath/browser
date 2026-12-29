import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FiltersEngine } from "@ghostery/adblocker";
import { buildBlocker, loadBlocker, shouldBlock } from "./blocking";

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
