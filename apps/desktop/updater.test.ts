import { expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Control } from "./control";
import { updateMessage } from "./update-message";
import { hasDownloads, prepareUpdate, updater } from "./updater";

const digest = `sha256:${createHash("sha256").update("dmg").digest("hex")}`;
function fixture(
  version = "0.1.0",
  hidden = false,
  size = 3,
  body = "dmg",
  store = new Map<string, unknown>(),
) {
  const calls: string[] = [];
  const snapshots: string[] = [];
  let feed = "";
  const gate = { allowed: false, failInstall: false, failStorage: false, failPrepare: false };
  const leave = { allowed: true as boolean | Promise<boolean>, checks: 0 };
  const holds: boolean[] = [];
  const service = { failures: 0, held: false };
  const profile = (privateMode: boolean) => ({
    privateMode,
    items: new Map<string, Pick<Electron.DownloadItem, "getState" | "isPaused">>(),
  });
  const regular = profile(false);
  const guest = profile(true);
  const control = new Control("", () => {}, "/unused");
  Object.assign(control, {
    status: "connected",
    client: {
      async service_hold({ hold }: { hold: boolean }) {
        holds.push(hold);
        if (!hold && service.failures-- > 0) throw Error("release failed");
        service.held = hold;
        return { sessions: gate.allowed ? 0 : 1 };
      },
    },
  });
  const installer = Object.assign(new EventEmitter(), {
    setFeedURL({ url }: { url: string }) {
      feed = fileURLToPath(url);
    },
    checkForUpdates() {
      const data = JSON.parse(readFileSync(feed, "utf8"));
      const file = data.releases[0].updateTo;
      expect(file).toEqual({
        url: new URL("Browzer.zip", pathToFileURL(feed)).href,
        size: 7,
        sha256: createHash("sha256").update("archive").digest("hex"),
      });
      calls.push(
        data.currentRelease,
        readFileSync(new URL(file.url), "utf8"),
        (statSync(dirname(feed)).mode & 0o777).toString(8),
      );
      if (gate.failInstall) installer.emit("error", Error("synthetic"));
      else installer.emit("update-downloaded");
    },
    quitAndInstall() {
      calls.push("quit");
    },
  });
  const client = updater(
    version,
    hidden,
    store,
    {
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (token) => {
        if (gate.failStorage) throw Error(token);
        return Buffer.from("ciphertext");
      },
      decryptStringAsync: async () => ({ result: "synthetic", shouldReEncrypt: false }),
    },
    installer,
    async (url, options) => {
      calls.push(new Headers(options.headers).get("authorization") ?? "anonymous");
      if (url.endsWith("/latest"))
        return Response.json({
          tag_name: "v0.2.0",
          draft: false,
          prerelease: false,
          assets: [{ id: 123, size, digest, name: "Browzer-0.2.0-mac-arm64.dmg" }],
        });
      if (!body)
        return new Response(new ReadableStream({ pull: (c) => c.error(Error("synthetic")) }));
      return new Response(body);
    },
    async (dmg, zip) => {
      calls.push(readFileSync(dmg, "utf8"));
      fs.writeFileSync(zip, "archive");
      if (gate.failPrepare) throw Error("synthetic");
    },
    () => snapshots.push(JSON.stringify(client.state)),
    control,
    () => hasDownloads(regular, [{ profile: guest }]),
    async () => {
      leave.checks++;
      return leave.allowed;
    },
  );
  const owner = { leave, control, regular, guest, service };
  return { client, calls, snapshots, store, feed: () => feed, gate, holds, installer, ...owner };
}

test("stages a private local feed, cleans it and waits for permission to restart", async () => {
  const { client, calls, feed, snapshots, store, gate, holds } = fixture();
  await client.restart();
  client.later();
  expect(holds).toEqual([]);
  await Promise.all([client.check("synthetic"), client.check()]);
  expect(client.state.status).toBe("ready");
  expect(calls).toEqual(["Bearer synthetic", "Bearer synthetic", "dmg", "0.2.0", "archive", "700"]);
  expect(existsSync(dirname(feed()))).toBe(false);
  expect([...store.values()]).toEqual([Buffer.from("ciphertext").toString("base64")]);
  expect(snapshots.join()).not.toContain("synthetic");
  expect(snapshots.join()).toContain('"percent":100');
  await client.restart();
  expect(client.state.status).toBe("waiting");
  expect(updateMessage(client.state)).toBe("Waiting for agents to finish");
  expect(calls).not.toContain("quit");
  expect(holds).toEqual([true]);
  client.later();
  expect(holds).toEqual([true, false]);
  await client.check("");
  expect(client.state.configured).toBe(false);
  gate.allowed = true;
  await client.restart();
  expect(calls.at(-1)).toBe("quit");
});

test("retry keeps admission held through quit and releases it on a relaunch error", async () => {
  const { client, calls, gate, holds, installer } = fixture();
  await client.check();
  const timers = spyOn(globalThis, "setTimeout");
  try {
    await client.restart();
    gate.allowed = true;
    const retry = timers.mock.calls.find(([, ms]) => ms === 15_000);
    if (!retry) throw Error("Missing restart retry");
    await retry[0]();
    expect(calls.at(-1)).toBe("quit");
    expect(holds).toEqual([true, true]);
    installer.emit("error", Error("relaunch failed"));
    expect(holds.at(-1)).toBe(false);
    expect(client.state.status).toBe("install");
  } finally {
    timers.mockRestore();
    client.later();
  }
});

test("a synchronous quit failure releases the hold", async () => {
  const { client, gate, holds, installer } = fixture();
  await client.check();
  gate.allowed = true;
  installer.quitAndInstall = () => {
    throw Error("quit failed");
  };
  await client.restart();
  expect(holds).toEqual([true, false]);
  expect(client.state.status).toBe("install");
});

test("a disconnected service does not delay restart", async () => {
  const { client, calls, holds, control } = fixture();
  Object.assign(control, { status: "disconnected", client: undefined });
  await client.check();
  await client.restart();
  expect(calls.at(-1)).toBe("quit");
  expect(holds).toEqual([]);
});

test("regular and private downloads delay restart until the next clear check", async () => {
  for (const paused of [false, true]) {
    const { client, calls, gate, holds, regular, guest } = fixture();
    gate.allowed = true;
    await client.check();
    const timers = spyOn(globalThis, "setTimeout");
    try {
      const pending = client.restart();
      const items = (paused ? guest : regular).items;
      items.set("report", { getState: () => "progressing", isPaused: () => paused });
      expect(updateMessage(client.state)).toBe("Preparing to restart…");
      await pending;
      expect(calls).not.toContain("quit");
      expect(updateMessage(client.state)).toBe("Waiting for downloads to finish");
      items.clear();
      const retry = timers.mock.calls.find(([, ms]) => ms === 15_000);
      if (!retry) throw Error("Missing download retry");
      await retry[0]();
      expect(updateMessage(client.state)).toBe("Preparing to restart…");
      expect(calls.at(-1)).toBe("quit");
      expect(holds).toEqual([true, true]);
    } finally {
      timers.mockRestore();
      client.later();
    }
  }
});

test("finished, cancelled and interrupted downloads allow restart", async () => {
  const { client, calls, gate, regular } = fixture();
  gate.allowed = true;
  for (const state of ["completed", "cancelled", "interrupted"] as const)
    regular.items.set(state, { getState: () => state, isPaused: () => false });
  await client.check();
  await client.restart();
  expect(calls.at(-1)).toBe("quit");
});

test("Later releases admission with downloads alone or alongside agents", async () => {
  const { client, guest, holds, gate, calls, control } = fixture();
  guest.items.set("report", { getState: () => "progressing", isPaused: () => false });
  await client.check();
  await client.restart();
  expect(updateMessage(client.state)).toBe("Waiting for agents and downloads to finish");
  client.later();
  expect(client.state.status).toBe("later");
  expect(client.state).not.toHaveProperty("waitingFor");
  gate.allowed = true;
  await client.restart();
  expect(calls).not.toContain("quit");
  client.later();
  expect(holds).toEqual([true, false, true, false]);
  spyOn(control, "canRestart").mockRejectedValueOnce(Error("offline"));
  await client.restart();
  expect(updateMessage(client.state)).toBe("Waiting for the agent service and downloads");
  client.later();
});

test("startup waits even before the owner connects, external and absent clients allow restart", async () => {
  for (const status of ["starting", "external", "connected"]) {
    const { client, calls, control, holds } = fixture();
    Object.assign(control, { status });
    if (status === "connected") Object.assign(control, { client: undefined });
    await client.check();
    await client.restart();
    expect(calls.includes("quit")).toBe(status !== "starting");
    if (status === "starting")
      expect(updateMessage(client.state)).toBe("Waiting for the agent service");
    client.later();
    expect(holds).toEqual([]);
    if (status === "starting") {
      Object.assign(control, { client: undefined });
      expect(await control.canRestart({ allowDisconnected: true })).toBeFalse();
    }
  }
});

for (const [outcome, expected] of Object.entries({
  released: [true, false, false, false],
  exhausted: [true, false, false, false],
  restarted: [true, false, true],
  disconnected: [true, false],
})) {
  test(`failed hold release: ${outcome}`, async () => {
    const { client, control, holds, service } = fixture();
    const release = spyOn(control, "cancelRestart");
    await client.check();
    await client.restart();
    service.failures = outcome === "released" ? 2 : 5;
    const start = performance.now();
    client.later();
    expect(client.state.status).toBe("later");
    expect(holds).toEqual([true, false]);
    if (outcome === "restarted") await client.restart();
    if (outcome === "disconnected") Object.assign(control, { client: undefined });
    await release.mock.results[0]?.value;
    expect(holds).toEqual(expected);
    if (outcome === "released") expect(performance.now() - start).toBeGreaterThan(400);
    expect(service.held).toBe(outcome !== "released");
    service.failures = 0;
    client.later();
  });
}

test("installer errors after staging are visible and retryable", async () => {
  for (const later of [false, true]) {
    const { client, installer } = fixture();
    installer.emit("error", Error("unrelated"));
    expect(client.state.status).toBe("idle");
    await client.check();
    if (later) client.later();
    installer.emit("error", Error("staging lost"));
    expect(client.state.status).toBe("install");
    await client.check();
    expect(client.state.status).toBe("ready");
  }
});

test("manual and scheduled checks leave a staged update alone", async () => {
  const { client, calls } = fixture();
  await client.check();
  const staged = [...calls];
  for (const status of ["ready", "later"] as const) {
    await client.check();
    await client.check("replacement");
    expect(calls).toEqual(staged);
    expect(client.state.status).toBe(status);
    client.later();
  }
});

test("a fresh updater checks again with the same saved settings", async () => {
  const { client, store } = fixture();
  await client.check("synthetic");
  client.later();
  const fresh = fixture("0.2.0", false, 3, "dmg", store);
  await fresh.client.check();
  expect(fresh.calls).toEqual(["Bearer synthetic"]);
  expect(fresh.client.state.status).toBe("current");
});

test("bad downloads and failed preparation leave no staging files or installer calls", async () => {
  const dirs = () => readdirSync(tmpdir()).filter((n) => n.startsWith("browzer-update-"));
  const before = dirs();
  for (const [size, body, status] of [
    [3, "bad", "mismatch"],
    [4, "dmg", "mismatch"],
    [3, "long", "tooLarge"],
    [3, "", "interrupted"],
    [536870913, "dmg", "tooLarge"],
  ] as const) {
    const { client, feed, snapshots, calls } = fixture("0.1.0", false, size, body);
    await client.check();
    expect(client.state.status).toBe(status);
    expect(calls.length).toBe(size > 536870912 ? 1 : 2);
    expect(snapshots.join()).not.toContain("synthetic");
    expect(feed()).toBe("");
    expect(dirs()).toEqual(before);
  }
  const { client, feed, gate, calls } = fixture();
  gate.failPrepare = true;
  await client.check();
  expect(calls.at(-1)).toBe("dmg");
  expect(client.state.status).toBe("install");
  expect(feed()).toBe("");
  expect(dirs()).toEqual(before);
});

test("check space for the DMG and ZIP before downloading", async () => {
  const { client, calls } = fixture();
  const disk = fs.statfsSync(tmpdir());
  const space = spyOn(fs, "statfsSync").mockReturnValueOnce({ ...disk, bsize: 1, bavail: 5 });
  try {
    await client.check();
    expect(client.state.status).toBe("install");
    expect(calls).toEqual(["anonymous"]);
    space.mockReturnValueOnce({ ...disk, bsize: 1, bavail: 6 });
    await client.check();
    expect(client.state.status).toBe("ready");
  } finally {
    space.mockRestore();
  }
});

test.skipIf(process.platform !== "darwin")(
  "prepare a real DMG and refuse a linked app",
  async () => {
    for (const link of [false, true]) {
      const dir = fs.mkdtempSync(join(tmpdir(), "browzer-image-"));
      const src = join(dir, "src");
      const dmg = join(dir, "test.dmg");
      const zip = join(dir, "test.zip");
      const mount = `${dmg}.mount`;
      console.log({ dmg, mount });
      try {
        fs.mkdirSync(src);
        const name = link ? "target" : "Browzer.app";
        fs.mkdirSync(join(src, name));
        fs.writeFileSync(join(src, name, "dummy"), "test");
        if (link) fs.symlinkSync(name, join(src, "Browzer.app"));
        execFileSync("hdiutil", ["create", "-srcfolder", src, dmg]);
        if (link) await expect(prepareUpdate(dmg, zip)).rejects.toThrow("top-level");
        else {
          await prepareUpdate(dmg, zip);
          expect(execFileSync("unzip", ["-p", zip, "Browzer.app/dummy"]).toString()).toBe("test");
        }
      } finally {
        const mounted = execFileSync("hdiutil", ["info"]).toString().includes(dmg);
        if (mounted) execFileSync("hdiutil", ["detach", "-force", mount]);
        fs.rmSync(dir, { recursive: true, force: true });
        expect(mounted).toBe(false);
      }
    }
  },
  60_000,
);

test("development and hidden runs skip even manual checks, credentials and restarts", async () => {
  for (const { client, calls, store, feed } of [fixture(""), fixture("0.1.0", true)]) {
    await client.check("synthetic");
    await client.restart();
    expect(client.state.status).toBe("unavailable");
    expect(calls).toEqual([]);
    expect(store.size).toBe(0);
    expect(feed()).toBe("");
  }
});

test("provider errors stay private and a failed handoff can retry", async () => {
  const { client, gate, snapshots, calls, feed } = fixture();
  gate.failStorage = true;
  await client.check("synthetic");
  expect(client.state.status).toBe("storage");
  expect(client.state.configured).toBe(false);
  expect(calls).toEqual([]);
  gate.failStorage = false;
  gate.failInstall = true;
  await client.check("synthetic");
  expect(client.state.status).toBe("install");
  expect(existsSync(dirname(feed()))).toBe(false);
  expect(snapshots.join()).not.toContain("synthetic");
  gate.failInstall = false;
  await client.check();
  expect(client.state.status).toBe("ready");
});

test("Stay releases admission and leaves the update ready to retry", async () => {
  const { client, gate, leave, calls, holds, guest } = fixture();
  await client.check();
  await client.restart();
  expect(leave.checks).toBe(0);
  client.later();
  gate.allowed = true;
  guest.items.set("draft", { getState: () => "progressing", isPaused: () => true });
  await client.restart();
  expect(leave.checks).toBe(0);
  client.later();
  guest.items.clear();
  leave.allowed = false;
  await client.restart();
  expect(client.state.status).toBe("ready");
  expect(holds).toEqual([true, false, true, false, true, false]);
  expect(calls).not.toContain("quit");
  leave.allowed = true;
  await client.restart();
  expect(leave.checks).toBe(2);
  expect(calls.at(-1)).toBe("quit");
  expect(holds.at(-1)).toBe(true);
});

for (const restart of [false, true]) {
  test(`Later invalidates a pending close (restart again: ${restart})`, async () => {
    const { client, gate, leave, calls, holds } = fixture();
    await client.check();
    gate.allowed = true;
    const pending = Promise.withResolvers<boolean>();
    leave.allowed = pending.promise;
    const first = client.restart();
    await Bun.sleep(0);
    expect(leave.checks).toBe(1);
    client.later();
    expect(holds).toEqual([true, false]);
    if (restart) {
      gate.allowed = false;
      await client.restart();
    }
    pending.resolve(true);
    await first;
    expect(client.state.status).toBe(restart ? "waiting" : "later");
    expect(calls).not.toContain("quit");
    client.later();
  });
}
