import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CallbackResponse,
  OnBeforeRequestListenerDetails,
  Session,
  WebContents,
} from "electron";
import { buildBlocker } from "./blocking";
import { Tabs } from "./model";
import type { PageHandlers } from "./request-router";

const root = mkdtempSync(join(tmpdir(), "browzer-profiles-"));
let directory: string;
const original = { default: require("electron") };
const partitions = new Map<string, ReturnType<typeof partition>>();
function partition(name: string) {
  return Object.assign(new EventEmitter(), {
    name,
    clearData: mock(async () => {}),
    setUserAgent: mock((_ua: string) => {}),
    getUserAgent: () => "Mozilla/5.0 Electron/45.8.2 Chrome/150",
    protocol: {
      handle: mock((_scheme: string, _handler: (req: { url: string }) => Response) => {}),
    },
    setPermissionCheckHandler: mock((_handler: PageHandlers["check"]) => {}),
    setPermissionRequestHandler: mock((_handler: PageHandlers["request"]) => {}),
    webRequest: {
      onBeforeRequest: mock(
        (_handler: NonNullable<Parameters<Session["webRequest"]["onBeforeRequest"]>[0]>) => {},
      ),
      onHeadersReceived: mock((_handler: PageHandlers["headers"]) => {}),
    },
  });
}
mock.module("electron", () => ({
  app: { getPath: () => directory },
  session: {
    fromPartition(name: string) {
      if (!partitions.has(name)) partitions.set(name, partition(name));
      return partitions.get(name);
    },
  },
}));
const { Profile } = await import("./profile");
const stores: InstanceType<typeof Profile>["store"][] = [];
beforeEach(() => {
  directory = mkdtempSync(join(root, "test-"));
  partitions.clear();
});
afterAll(() => {
  for (const store of stores) store.db.close();
  rmSync(root, { recursive: true, force: true });
  mock.module("electron", () => original);
});

const blocker = buildBlocker("||ads.example.com^", "||metrics.example.net^");
const origin = "https://mail.example.org";
function setup(privateMode = false) {
  const wc = { getURL: () => origin + "/inbox", isDestroyed: () => false } as WebContents;
  const usage = { onBlock: mock(() => {}), downloads: 0 };
  const upgrade = mock(() => {});
  const ask = mock(() => {});
  const profile = new Profile(privateMode, () => {}, ask, {
    activity: new WeakMap([[wc, usage]]),
    upgrades: new WeakMap([[wc, upgrade]]),
    blocker: () => blocker,
  });
  stores.push(profile.store);
  const tabs = new Tabs();
  const shared = tabs.current;
  tabs.addSpace("Team", "Blue", true);
  const team = tabs.current;
  tabs.addSpace("Family", "Clay", true);
  return { profile, wc, usage, upgrade, ask, shared, team, family: tabs.current };
}

test("a regular profile starts with just the owner session and prior settings", () => {
  const { profile } = setup();
  expect(profile.session).toBe(partitions.get("persist:pages") as unknown as Session);
  expect(partitions.size).toBe(1);
  expect(profile.store.get("spacePartitions")).toBeUndefined();
  expect(profile.folder).toBe(directory);
});

test("shared pages use the owner jar and only those pages can use saved passwords", () => {
  const { profile, shared, team, family } = setup();
  const owner = profile.pageSession(shared);
  expect(owner).toBe(profile.session);
  expect(profile.canUsePasswords(owner)).toBeTrue();
  const work = profile.pageSession(team);
  const other = profile.pageSession(family);
  expect(work).not.toBe(owner);
  expect(work).not.toBe(other);
  expect(profile.canUsePasswords(work)).toBeFalse();
  expect(profile.pageSession(team)).toBe(work);
  expect([...partitions.keys()]).toEqual([
    "persist:pages",
    "persist:space-" + team.id,
    "persist:space-" + family.id,
  ]);
  expect(profile.store.get("spacePartitions")).toEqual([team.id, family.id]);
});

test("even a flagged private workspace stays in the single in-memory jar", async () => {
  const { profile, shared, team } = setup(true);
  expect(profile.pageSession(shared)).toBe(profile.session);
  expect(profile.pageSession(team)).toBe(profile.session);
  expect(profile.canUsePasswords(profile.session)).toBeFalse();
  expect(profile.store.get("spacePartitions")).toBeUndefined();
  await profile.clearData();
  expect(partitions.size).toBe(1);
  for (const [name, ses] of partitions) {
    expect(name.startsWith("persist:")).toBeFalse();
    expect(ses.clearData).toHaveBeenCalledTimes(1);
  }
});

for (const separate of [false, true]) {
  test(`same page protections apply once (separate = ${separate})`, async () => {
    const { profile, wc, usage, upgrade, ask, team, shared } = setup();
    const space = separate ? team : shared;
    const ses = profile.pageSession(space) as unknown as ReturnType<typeof partition>;
    profile.pageSession(space);
    expect(ses.setUserAgent).toHaveBeenCalledTimes(1);
    expect(ses.setUserAgent).toHaveBeenCalledWith("Mozilla/5.0 Chrome/150");
    expect(ses.protocol.handle).toHaveBeenCalledTimes(1);
    const [scheme, handler] = ses.protocol.handle.mock.calls[0]!;
    expect(scheme).toBe("browzer");
    expect(handler({ url: "browzer://new/" }).headers.get("Content-Security-Policy")).toContain(
      "default-src 'none'",
    );
    expect(handler({ url: "browzer://chrome/" }).status).toBe(404);
    expect(ses.setPermissionCheckHandler).toHaveBeenCalledTimes(1);
    expect(ses.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
    const check = ses.setPermissionCheckHandler.mock.calls[0]![0];
    const request = ses.setPermissionRequestHandler.mock.calls[0]![0];
    const top = { isMainFrame: true, requestingUrl: origin };
    profile.store.grant(origin, "location", "allow");
    expect(check(wc, "geolocation", origin, top as Parameters<typeof check>[3])).toBeTrue();
    expect(
      check(wc, "geolocation", "https://elsewhere.example", top as Parameters<typeof check>[3]),
    ).toBeFalse();
    request(wc, "geolocation", () => {}, top as Parameters<typeof request>[3]);
    expect(ask).toHaveBeenCalledTimes(1);
    const denied = mock(() => {});
    request(wc, "geolocation", denied, { ...top, isMainFrame: false } as Parameters<
      typeof request
    >[3]);
    expect(denied).toHaveBeenCalledWith(false);
    expect(ses.webRequest.onHeadersReceived).toHaveBeenCalledTimes(1);
    expect(ses.webRequest.onBeforeRequest).toHaveBeenCalledTimes(1);
    const filter = ses.webRequest.onBeforeRequest.mock.calls[0]![0];
    const load = (url: string, resourceType = "script") =>
      new Promise<CallbackResponse>((done) =>
        filter(
          { webContents: wc, url, resourceType, method: "GET" } as OnBeforeRequestListenerDetails,
          done,
        ),
      );
    expect(await load("http://mail.example.org/inbox", "mainFrame")).toEqual({
      redirectURL: origin + "/inbox",
    });
    expect(upgrade).toHaveBeenCalledTimes(1);
    const ad = "https://ads.example.com/sale.js";
    expect(await load(ad)).toEqual({ cancel: true });
    expect(usage.onBlock).toHaveBeenCalledTimes(1);
    profile.exemptHosts.add("mail.example.org");
    expect(await load(ad)).toEqual({ cancel: false });
    profile.exemptHosts.clear();
    profile.prefs = { ...profile.prefs, blocking: false };
    expect(await load(ad)).toEqual({ cancel: false });
    expect(ses.listenerCount("will-download")).toBe(1);
    const item = Object.assign(new EventEmitter(), {
      getInitiatorOrigin: () => origin,
      getURL: () => origin + "/file",
      getFilename: () => "report.pdf",
      getReceivedBytes: () => 0,
      getTotalBytes: () => 10,
      setSavePath: mock(() => {}),
    });
    ses.emit("will-download", {}, item, wc);
    expect(item.setSavePath).toHaveBeenCalledWith(join(directory, "report.pdf"));
    expect(usage.downloads).toBe(1);
    item.emit("done", {}, "completed");
    expect(usage.downloads).toBe(0);
    expect(profile.store.downloads[0]?.state).toBe("completed");
    const preventDefault = mock(() => {});
    ses.emit(
      "will-download",
      { preventDefault },
      { ...item, getInitiatorOrigin: () => "https://elsewhere.example" },
      wc,
    );
    expect(preventDefault).toHaveBeenCalledTimes(1);
  });
}

test("clear reaches cold partitions even after session snapshots are discarded", async () => {
  const { profile, team, family } = setup();
  profile.pageSession(team);
  profile.pageSession(family);
  profile.store.clear();
  partitions.clear();
  const { profile: next } = setup();
  await next.clearData();
  expect([...partitions.keys()]).toEqual([
    "persist:pages",
    "persist:space-" + team.id,
    "persist:space-" + family.id,
  ]);
  for (const ses of partitions.values()) expect(ses.clearData).toHaveBeenCalledTimes(1);
  await next.clearData();
  for (const ses of partitions.values()) expect(ses.clearData).toHaveBeenCalledTimes(2);
});

test("delete clears just the removed partition and forgets it only after success", async () => {
  const { profile, team, family, shared } = setup();
  profile.pageSession(team);
  profile.pageSession(family);
  const ses = partitions.get("persist:space-" + team.id)!;
  await profile.deletePartition(shared);
  expect(profile.store.get("spacePartitions")).toEqual([team.id, family.id]);
  ses.clearData.mockRejectedValueOnce(Error("busy"));
  await expect(profile.deletePartition(team)).rejects.toThrow("busy");
  expect(profile.store.get("spacePartitions")).toEqual([team.id, family.id]);
  const gate = Promise.withResolvers<void>();
  ses.clearData.mockReturnValueOnce(gate.promise);
  const deleting = profile.deletePartition(team);
  expect(profile.store.get("spacePartitions")).toEqual([team.id, family.id]);
  gate.resolve();
  await deleting;
  expect(profile.store.get("spacePartitions")).toEqual([family.id]);
  await profile.clearData();
  expect(ses.clearData).toHaveBeenCalledTimes(2);
  expect(partitions.get("persist:space-" + family.id)?.clearData).toHaveBeenCalledTimes(1);
  expect(partitions.get("persist:pages")?.clearData).toHaveBeenCalledTimes(1);
});
