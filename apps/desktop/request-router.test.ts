import { expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import type {
  CallbackResponse,
  OnBeforeRequestListenerDetails,
  Session,
  WebContents,
} from "electron";
import { buildBlocker } from "./blocking";
import { restrictNetwork } from "./hosted/network";
import { defaults } from "./model";
import { filterRequests } from "./request-router";

const story = "https://news.example.org/story";
const local = "http://127.0.0.1:8020";
const blocker = buildBlocker("||ads.example.com^", "||metrics.example.net^");

function page() {
  return Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    getURL: () => story,
  }) as unknown as WebContents;
}

function setup() {
  let listener: NonNullable<Parameters<Session["webRequest"]["onBeforeRequest"]>[0]>;
  const onBeforeRequest = mock((...args: unknown[]) => {
    // As in Electron, a second registration replaces the first.
    listener = args.at(-1) as typeof listener;
  });
  const session = { webRequest: { onBeforeRequest } } as unknown as Session;
  const owner = page();
  const exemptHosts = new Set<string>();
  const start = mock(() => {});
  const onBlock = mock(() => {});
  const install = () =>
    filterRequests(
      { session, prefs: defaults, exemptHosts, allowedHttp: new Set() },
      new WeakMap([[owner, { onBlock }]]),
      new WeakMap([[owner, start]]),
      () => blocker,
    );
  function request(wc: WebContents | undefined, url: string, resourceType = "mainFrame") {
    return new Promise<CallbackResponse>((done) =>
      listener(
        { webContents: wc, url, method: "GET", resourceType } as OnBeforeRequestListenerDetails,
        done,
      ),
    );
  }
  return { session, onBeforeRequest, owner, install, request, exemptHosts, start, onBlock };
}

for (const first of ["owner", "hosted"]) {
  test(`one listener preserves both policies when ${first} installs first`, async () => {
    const { session, onBeforeRequest, owner, install, request, start } = setup();
    const agent = page();
    if (first === "owner") install();
    const network = restrictNetwork(session, { allowedSites: [local] });
    network.register(agent);
    if (first === "hosted") install();
    const http = "http://news.example.org/story";
    expect(await request(owner, http)).toEqual({ redirectURL: story });
    expect(start).toHaveBeenCalledWith(http, story);
    expect(await request(agent, local)).toEqual({ cancel: true });
    expect(onBeforeRequest).toHaveBeenCalledTimes(1);
  });
}

test("owner loads, blocking and live site exemptions survive hosted registration", async () => {
  const { session, owner, install, request, exemptHosts, onBlock } = setup();
  install();
  restrictNetwork(session, {}).register(page());
  expect(await request(owner, story)).toEqual({});
  expect(await request(owner, "https://news.example.org/app.js", "script")).toEqual({
    cancel: false,
  });
  const ad = "https://ads.example.com/slot.js";
  expect(await request(owner, ad, "script")).toEqual({ cancel: true });
  exemptHosts.add("news.example.org");
  expect(await request(owner, ad, "script")).toEqual({ cancel: false });
  expect(onBlock).toHaveBeenCalledTimes(1);
  expect(await request(owner, "wss://news.example.org/live", "webSocket")).toEqual({});
  owner.isDestroyed = () => true;
  expect(await request(owner, "http://news.example.org/story")).toEqual({});
});

test("hosted policies follow page identity, even for the same top-level site", async () => {
  const { session, install, request, onBeforeRequest } = setup();
  const first = page();
  const second = page();
  const origin = "https://1.1.1.1";
  restrictNetwork(session, { allowedSites: [origin] }).register(first);
  restrictNetwork(session, { allowedSites: [local], localOrigins: [local] }).register(second);
  install();
  expect(await request(first, `${origin}/help`)).toEqual({ cancel: false });
  expect(await request(first, local)).toEqual({ cancel: true });
  expect(await request(second, local)).toEqual({ cancel: false });
  expect(await request(second, `${origin}/help`)).toEqual({ cancel: true });
  expect(await request(first, "ws://127.0.0.1:8020/events", "webSocket")).toEqual({ cancel: true });
  expect(onBeforeRequest).toHaveBeenCalledTimes(1);
});

test("workers, unknown pages and destroyed registrations fall back to the owner", async () => {
  const { session, install, request } = setup();
  const agent = page();
  restrictNetwork(session, {}).register(agent);
  install();
  expect(await request(undefined, local, "xhr")).toEqual({});
  expect(await request(page(), local)).toEqual({});
  expect(await request(agent, local)).toEqual({ cancel: true });
  agent.emit("destroyed");
  expect(await request(agent, local)).toEqual({});
});

test("owner worker script and fetch stay available beside a shared login page", async () => {
  const { session, owner, install, request } = setup();
  install();
  const agent = page();
  const origin = "https://127.0.0.1:8020";
  restrictNetwork(session, {
    localOrigins: [origin],
    sharedSites: { allowed: new Set(), listeners: new WeakMap() },
  }).register(agent);
  expect(await request(agent, `${origin}/account`)).toEqual({ cancel: true });
  expect(await request(owner, `${origin}/sw.js`, "script")).toEqual({ cancel: false });
  expect(await request(undefined, `${origin}/status`, "xhr")).toEqual({});
  expect(await request(owner, `${origin}/account`)).toEqual({});
});

test("dedicated hosted partitions keep their own worker and unattributed navigation policy", async () => {
  const { session, request } = setup();
  restrictNetwork(session, { localOrigins: [local] });
  expect(await request(undefined, local, "xhr")).toEqual({ cancel: false });
  expect(await request(undefined, "http://127.0.0.1:8030", "xhr")).toEqual({ cancel: true });
  expect(await request(undefined, local)).toEqual({ cancel: true });
});

test("ordinary hosted site restrictions copy hostname entries and retain port matching", async () => {
  const { session, request } = setup();
  const agent = page();
  const allowedSites = ["1.1.1.1"];
  restrictNetwork(session, { allowedSites }).register(agent);
  allowedSites[0] = "8.8.8.8";
  expect(await request(agent, "https://1.1.1.1:8443/article")).toEqual({ cancel: false });
  expect(await request(agent, "https://8.8.8.8/")).toEqual({ cancel: true });
});

test("shared bootstrap admits only the initial main frame blank and checks the live set after policy", async () => {
  const { session, request } = setup();
  const wc = page();
  const allowed = new Set<string>(["1.1.1.1"]);
  restrictNetwork(session, { sharedSites: { allowed, listeners: new WeakMap() } }).register(wc);
  expect(await request(wc, "about:blank")).toEqual({ cancel: false });
  expect(await request(wc, "about:blank", "subFrame")).toEqual({ cancel: true });
  expect(await request(wc, "data:text/html,x")).toEqual({ cancel: true });
  const origin = "https://1.1.1.1";
  expect(await request(wc, origin)).toEqual({ cancel: true });
  const pending = request(wc, origin);
  allowed.add(origin);
  expect(await pending).toEqual({ cancel: false });
});
