import { afterAll, beforeEach, expect, mock, spyOn, test } from "bun:test";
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

function first<T>(calls: T[]): T {
  const call = calls[0];
  if (!call) throw Error("Expected a registered handler");
  return call;
}
const blocker = buildBlocker("||ads.example.com^", "||metrics.example.net^");
const origin = "https://mail.example.org";
function setup(privateMode = false) {
  const wc = { getURL: () => origin + "/inbox", isDestroyed: () => false } as WebContents;
  const usage = { onBlock: mock(() => {}), downloads: 0 };
  const upgrade = mock(() => {});
  const ask = mock((_wc: WebContents, _needs: string[], done: (allowed: boolean) => void) =>
    done(false),
  );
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
  const register = spyOn(profile.store, "set");
  const work = profile.pageSession(team);
  const other = profile.pageSession(family);
  expect(work).not.toBe(owner);
  expect(work).not.toBe(other);
  expect(profile.canUsePasswords(work)).toBeFalse();
  expect(profile.pageSession(team)).toBe(work);
  expect(register).toHaveBeenCalledTimes(2);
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
  await profile.clearData([]);
  expect(partitions.size).toBe(1);
  for (const [name, ses] of partitions) {
    expect(name.startsWith("persist:")).toBeFalse();
    expect(ses.clearData).toHaveBeenCalledTimes(1);
  }
});

for (const mode of ["private", "shared", "separate"]) {
  test(`same page protections apply once (${mode})`, async () => {
    const { profile, wc, usage, upgrade, ask, team, shared } = setup(mode === "private");
    const space = mode === "separate" ? team : shared;
    const ses = profile.pageSession(space) as unknown as ReturnType<typeof partition>;
    profile.pageSession(space);
    expect(ses.setUserAgent).toHaveBeenCalledTimes(1);
    expect(ses.setUserAgent).toHaveBeenCalledWith("Mozilla/5.0 Chrome/150");
    expect(ses.protocol.handle).toHaveBeenCalledTimes(1);
    const [scheme, handler] = first(ses.protocol.handle.mock.calls);
    expect(scheme).toBe("browzer");
    expect(handler({ url: "browzer://new/" }).headers.get("Content-Security-Policy")).toContain(
      "default-src 'none'",
    );
    expect(handler({ url: "browzer://new/" }).headers.get("Content-Security-Policy")).toContain(
      "frame-ancestors 'none'",
    );
    expect(handler({ url: "browzer://chrome/" }).status).toBe(404);
    expect(ses.setPermissionCheckHandler).toHaveBeenCalledTimes(1);
    expect(ses.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
    const check = first(ses.setPermissionCheckHandler.mock.calls)[0];
    const request = first(ses.setPermissionRequestHandler.mock.calls)[0];
    const top = { isMainFrame: true, requestingUrl: origin };
    profile.store.grant(origin, "location", "allow");
    expect(check(wc, "geolocation", origin, top)).toBeTrue();
    expect(check(wc, "geolocation", "https://elsewhere.example", top)).toBeFalse();
    for (const allowed of [false, true]) {
      ask.mockImplementationOnce((_wc, _needs, done) => done(allowed));
      const answer = mock(() => {});
      request(wc, "geolocation", answer, top as Parameters<typeof request>[3]);
      expect(answer).toHaveBeenCalledTimes(1);
      expect(answer).toHaveBeenCalledWith(allowed);
    }
    expect(ask).toHaveBeenCalledTimes(2);
    const denied = mock(() => {});
    request(wc, "geolocation", denied, { ...top, isMainFrame: false } as Parameters<
      typeof request
    >[3]);
    expect(denied).toHaveBeenCalledWith(false);
    expect(ses.webRequest.onHeadersReceived).toHaveBeenCalledTimes(1);
    expect(ses.webRequest.onBeforeRequest).toHaveBeenCalledTimes(1);
    const filter = first(ses.webRequest.onBeforeRequest.mock.calls)[0];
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
    profile.allowedHttp.add("mail.example.org");
    expect(await load("http://mail.example.org/inbox", "mainFrame")).toEqual({});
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
    expect(usage.downloads).toBe(mode === "private" ? 0 : 1);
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
    ses.emit("will-download", { defaultPrevented: true }, item, wc);
    expect(usage.downloads).toBe(0);
    item.emit("done", {}, "cancelled");
    ses.emit("will-download", {}, item, { getURL: () => origin, isDestroyed: () => false });
    item.emit("done", {}, "completed");
  });
}

test("clear reaches cold partitions even after session snapshots are discarded", async () => {
  const { profile, team, family } = setup();
  profile.pageSession(team);
  profile.pageSession(family);
  profile.store.clear();
  expect(profile.store.get("spacePartitions")).toEqual([team.id, family.id]);
  profile.store.set("spacePartitions", [team.id, "not-a-space", family.id, team.id]);
  partitions.clear();
  const { profile: next } = setup();
  await next.clearData([team, family]);
  expect([...partitions.keys()]).toEqual([
    "persist:pages",
    "persist:space-" + team.id,
    "persist:space-" + family.id,
  ]);
  for (const ses of partitions.values()) expect(ses.clearData).toHaveBeenCalledTimes(1);
  await next.clearData([team, family]);
  for (const ses of partitions.values()) expect(ses.clearData).toHaveBeenCalledTimes(2);
});

test("delete clears just the removed partition and forgets it only after success", async () => {
  const { profile, team, family, shared } = setup();
  profile.pageSession(team);
  profile.pageSession(family);
  const ses = partitions.get("persist:space-" + team.id);
  if (!ses) throw Error("Missing work partition");
  await profile.deletePartition(shared);
  expect(partitions.size).toBe(3);
  expect(profile.store.get("spacePartitions")).toEqual([team.id, family.id]);
  ses.clearData.mockRejectedValueOnce(Error("busy"));
  await expect(profile.deletePartition(team)).rejects.toThrow("busy");
  expect(profile.store.get("spacePartitions")).toEqual([team.id, family.id]);
  const gate = Promise.withResolvers<void>();
  ses.clearData.mockReturnValueOnce(gate.promise);
  const deleting = profile.deletePartition(team);
  expect(profile.clearing.size).toBe(1);
  expect(profile.store.get("spacePartitions")).toEqual([team.id, family.id]);
  gate.resolve();
  await deleting;
  expect(profile.clearing.size).toBe(0);
  expect(profile.store.get("spacePartitions")).toEqual([family.id]);
  await profile.clearData([family]);
  expect(ses.clearData).toHaveBeenCalledTimes(2);
  expect(partitions.get("persist:space-" + family.id)?.clearData).toHaveBeenCalledTimes(1);
  expect(partitions.get("persist:pages")?.clearData).toHaveBeenCalledTimes(1);
  // If Electron returns a new object the profile must not retain the deleted one.
  partitions.delete("persist:space-" + team.id);
  expect(profile.pageSession(team)).not.toBe(ses as unknown as Session);
});

test("a missing list or another preference type never becomes a partition name", async () => {
  const { profile } = setup();
  profile.store.set("spacePartitions", { obsolete: true });
  partitions.clear();
  await setup().profile.clearData([]);
  expect([...partitions.keys()]).toEqual(["persist:pages"]);
});

test("a failed registration cannot open an untracked persistent jar", () => {
  const { profile, team } = setup();
  spyOn(profile.store, "set").mockImplementationOnce(() => {
    throw Error("disk full");
  });
  expect(() => profile.pageSession(team)).toThrow("disk full");
  expect([...partitions.keys()]).toEqual(["persist:pages"]);
  profile.pageSession(team);
  expect(profile.store.get("spacePartitions")).toEqual([team.id]);
});

test("private windows have distinct nonpersistent sessions", () => {
  const a = setup(true);
  const b = setup(true);
  expect(a.profile.session).not.toBe(b.profile.session);
  expect([...partitions.keys()].every((name) => !name.startsWith("persist:"))).toBeTrue();
});

test("startup forgets only successfully cleared orphan partitions", async () => {
  const { profile, team, family } = setup();
  profile.pageSession(team);
  profile.pageSession(family);
  partitions.clear();
  const next = setup().profile;
  await next.clearData([team], "orphans");
  expect(next.store.get("spacePartitions")).toEqual([team.id]);
  expect(partitions.has("persist:space-" + team.id)).toBeFalse();
  expect(partitions.get("persist:pages")?.clearData).not.toHaveBeenCalled();
  expect(partitions.get("persist:space-" + family.id)?.clearData.mock.calls).toEqual([[]]);
  await next.clearData([], "orphans");
  expect(next.store.get("spacePartitions")).toEqual([]);
  expect(partitions.get("persist:space-" + team.id)?.clearData.mock.calls).toEqual([[]]);
});

for (const mode of ["all", "orphans"] as const) {
  test(`${mode} retries orphan cleanup after a failure and keeps live registrations`, async () => {
    const { profile, team, family } = setup();
    profile.pageSession(team);
    profile.pageSession(family);
    const orphan = partitions.get("persist:space-" + family.id);
    if (!orphan) throw Error("Missing family session");
    orphan.clearData.mockRejectedValueOnce(Error("busy"));
    await expect(profile.clearData([team], mode)).rejects.toThrow("busy");
    expect(profile.store.get("spacePartitions")).toEqual([team.id, family.id]);
    await profile.clearData([team]);
    expect(profile.store.get("spacePartitions")).toEqual([team.id]);
    expect(orphan.clearData.mock.calls).toEqual([[], []]);
    for (const name of ["persist:pages", "persist:space-" + team.id])
      expect(partitions.get(name)?.clearData.mock.calls).toEqual(mode === "all" ? [[], []] : [[]]);
  });
}
