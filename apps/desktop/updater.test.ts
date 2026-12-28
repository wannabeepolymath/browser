import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { updater } from "./updater";

const digest = `sha256:${createHash("sha256").update("zip").digest("hex")}`;
function fixture(version = "0.1.0", hidden = false, size = 3, body = "zip") {
  const store = new Map<string, unknown>();
  const calls: string[] = [];
  const snapshots: string[] = [];
  let feed = "";
  const gate = { allowed: false, failInstall: false, failStorage: false };
  const installer = Object.assign(new EventEmitter(), {
    setFeedURL({ url }: { url: string }) {
      feed = fileURLToPath(url);
    },
    checkForUpdates() {
      const data = JSON.parse(readFileSync(feed, "utf8"));
      const file = data.releases[0].updateTo;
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
          assets: [{ id: 123, size, digest, name: "Browzer-0.2.0-mac-arm64.zip" }],
        });
      if (!body)
        return new Response(new ReadableStream({ pull: (c) => c.error(Error("synthetic")) }));
      return new Response(body);
    },
    () => snapshots.push(JSON.stringify(client.state)),
    async () => gate.allowed,
  );
  return { client, calls, snapshots, store, feed: () => feed, gate };
}

test("stages a private local feed, cleans it and waits for permission to restart", async () => {
  const { client, calls, feed, snapshots, store, gate } = fixture();
  await Promise.all([client.check("synthetic"), client.check()]);
  expect(client.state.status).toBe("ready");
  expect(calls).toEqual(["Bearer synthetic", "Bearer synthetic", "0.2.0", "zip", "700"]);
  expect(existsSync(dirname(feed()))).toBe(false);
  expect([...store.values()]).toEqual([Buffer.from("ciphertext").toString("base64")]);
  expect(snapshots.join()).not.toContain("synthetic");
  expect(snapshots.join()).toContain('"percent":100');
  await client.restart();
  expect(client.state.status).toBe("waiting");
  expect(calls).not.toContain("quit");
  client.later();
  await client.check("");
  expect(client.state.configured).toBe(false);
  gate.allowed = true;
  await client.restart();
  expect(calls.at(-1)).toBe("quit");
});

test("corrupt, oversized and interrupted ZIPs leave no staging files or installer calls", async () => {
  const dirs = () => readdirSync(tmpdir()).filter((n) => n.startsWith("browzer-update-"));
  const before = dirs();
  for (const [size, body, status] of [
    [3, "bad", "mismatch"],
    [3, "long", "tooLarge"],
    [3, "", "interrupted"],
    [536870913, "zip", "tooLarge"],
  ] as const) {
    const { client, feed, snapshots, calls } = fixture("0.1.0", false, size, body);
    await client.check();
    expect(client.state.status).toBe(status);
    expect(calls.length).toBe(size > 536870912 ? 1 : 2);
    expect(snapshots.join()).not.toContain("synthetic");
    expect(feed()).toBe("");
    expect(dirs()).toEqual(before);
  }
});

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
