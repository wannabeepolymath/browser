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
import { prepareUpdate, updater } from "./updater";

const digest = `sha256:${createHash("sha256").update("dmg").digest("hex")}`;
function fixture(version = "0.1.0", hidden = false, size = 3, body = "dmg") {
  const store = new Map<string, unknown>();
  const calls: string[] = [];
  const snapshots: string[] = [];
  let feed = "";
  const gate = { allowed: false, failInstall: false, failStorage: false, failPrepare: false };
  const holds: boolean[] = [];
  const control = new Control("", () => {}, "/unused");
  Object.assign(control, {
    status: "connected",
    client: {
      async service_hold({ hold }: { hold: boolean }) {
        holds.push(hold);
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
    () => control.canRestart({ allowDisconnected: true }),
    () => control.cancelRestart(),
  );
  return { client, calls, snapshots, store, feed: () => feed, gate, holds, installer, control };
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
