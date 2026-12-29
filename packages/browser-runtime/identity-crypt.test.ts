import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { identitySecrets, startService } from "../../apps/service";
import { connect } from "../sdk";
import { seal } from "./identity-crypt";
import { reserve } from "./identity";
import { Runtime } from "./index";

const marker = "private-storage-content";
const state = {
  cookies: ["session", "locale", "user"].map((name) => ({
    name,
    value: "cookie-secret",
    domain: "shop.test",
    path: "/",
    expires: -1,
    secure: true,
    httpOnly: true,
    sameSite: "Strict" as const,
  })),
  origins: ["https://shop.test", "https://mail.test"].map((origin) => ({
    origin,
    localStorage: [{ name: "cart", value: marker }],
    indexedDB: [
      {
        name: "inbox",
        version: 1,
        stores: [
          {
            name: "messages",
            autoIncrement: false,
            indexes: [],
            records: [{ key: 1, value: "email-body".repeat(16000) }],
          },
        ],
      },
    ],
  })),
};
const context = { storageState: async () => state };
const json = JSON.stringify(state);
const fail = async (): Promise<never> => {
  throw Error(marker);
};
let root: string, id: string, profileDir: string, plain: string, file: string, key: string | null;
const secrets = {
  get: async () => key,
  set: async (value: string) => {
    key = value;
  },
};
const open = (io?: Parameters<typeof reserve>[2]) =>
  reserve({ id, profileDir, secrets }, new Set(), io);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "crypt-"));
  id = crypto.randomUUID();
  profileDir = join(root, id);
  await mkdir(profileDir);
  plain = join(profileDir, "state.json");
  file = join(profileDir, "state.enc");
  key = null;
});
afterEach(() => rm(root, { recursive: true, force: true }));

test("concurrent first use shares one key, fresh nonces bind each file to its identity", async () => {
  const other = crypto.randomUUID();
  const a = await open();
  const b = await reserve({ id: other, profileDir: join(root, other), secrets }, new Set());
  const set = spyOn(secrets, "set");
  try {
    expect(await Promise.all([a.load(), b.load()])).toEqual([{}, {}]);
    expect(set).toHaveBeenCalledTimes(1);
  } finally {
    set.mockRestore();
  }
  const start = performance.now();
  await a.save(context);
  const loaded = await (await open()).load();
  expect(performance.now() - start).toBeLessThan(2000);
  expect(loaded.storageState).toEqual(state);
  const bytes = await readFile(file);
  expect(await readdir(profileDir)).toEqual(["state.enc"]);
  for (const value of [marker, "cookie-secret", "email-body"])
    expect(bytes.includes(value)).toBeFalse();
  await a.save(context);
  expect((await readFile(file)).subarray(17, -16)).not.toEqual(bytes.subarray(17, -16));
  await writeFile(join(root, other, "state.enc"), bytes);
  await expect(b.load()).rejects.toThrow(/authentication/);
  expect((await a.load()).storageState).toEqual(state);
});

test.each(["writeFile", "rename", "verify", "unlink", "success"])(
  "migration interruption at %s",
  async (step) => {
    await writeFile(plain, json);
    const io = { writeFile, rename, unlink, readFile: () => readFile(file) };
    if (step === "verify")
      io.readFile = async () => seal(Buffer.from(key as string, "hex"), id, Buffer.from("{}"));
    else if (step !== "success") Object.assign(io, { [step]: fail });
    const a = await open(io);
    if (step !== "success") {
      await expect(a.load()).rejects.toThrow(/saved sign-in/);
      expect(await readFile(plain, "utf8")).toBe(json);
      expect((await readdir(profileDir)).sort()).toEqual(
        step === "unlink" || step === "verify" ? ["state.enc", "state.json"] : ["state.json"],
      );
    }
    expect((await (await open()).load()).storageState).toEqual(state);
    expect(await readdir(profileDir)).toEqual(["state.enc"]);
    expect((await (await open()).load()).storageState).toEqual(state);
  },
);

test("missing, malformed and inaccessible keys never replace encrypted state", async () => {
  const a = await open();
  await a.load();
  await a.save(context);
  const bytes = await readFile(file);
  for (const value of [null, "", marker]) {
    key = value;
    await expect(a.load()).rejects.toThrow(/sign in again/);
    expect(key).toBe(value);
  }
  key = null;
  const other = crypto.randomUUID();
  const b = await reserve({ id: other, profileDir: join(root, other), secrets }, new Set());
  await expect(b.load()).rejects.toThrow(/sign in again/);
  expect(key).toBeNull();
  const locked = await reserve({ id, profileDir, secrets: { get: fail, set: fail } }, new Set());
  await expect(locked.load()).rejects.toThrow(/macOS Keychain/);
  await expect(locked.save(context)).rejects.toThrow(/macOS Keychain/);
  expect(await readFile(file)).toEqual(bytes);
  await rm(profileDir, { recursive: true });
  expect(await b.load()).toEqual({});
});

test("store failures leave legacy files untouched and never fall back to plain writes", async () => {
  await writeFile(plain, json);
  for (const store of [
    { ...secrets, get: fail },
    { ...secrets, set: fail },
  ]) {
    const a = await reserve({ id, profileDir, secrets: store }, new Set());
    await expect(a.load()).rejects.toThrow(
      /^Browzer could not unlock saved sign-ins from the macOS Keychain/,
    );
    expect(key).toBeNull();
    expect(await readFile(plain, "utf8")).toBe(json);
    expect(await readdir(profileDir)).toEqual(["state.json"]);
  }
  await writeFile(plain, marker);
  await expect((await open()).load()).rejects.toThrow(/^This saved sign-in.*invalid/);
  expect(await readFile(plain, "utf8")).toBe(marker);
});

test("corruption never falls back to leftover plaintext or echoes file contents", async () => {
  const a = await open();
  await a.load();
  await a.save(context);
  const bytes = await readFile(file);
  await writeFile(plain, json);
  for (const [bad, reason] of [
    [Buffer.alloc(0), /truncated/],
    [bytes.subarray(0, 30), /truncated/],
    [Buffer.from(bytes).fill(marker, 0, 4), /format/],
    [Buffer.from(bytes).fill(2, 4, 5), /version/],
    [Buffer.from(bytes).fill(marker, 20, 50), /authentication/],
    [Buffer.from(bytes).fill((bytes.at(-1) ?? 0) ^ 1, -1 + bytes.length), /authentication/],
  ] as const) {
    await writeFile(file, bad);
    const error = await a.load().catch((e) => e);
    expect(error.message).toMatch(reason);
    expect(error.message).not.toContain(marker);
    expect(await readFile(file)).toEqual(bad);
    expect(await readFile(plain, "utf8")).toBe(json);
  }
});

test("only normal launches construct the Keychain store", async () => {
  const factory = mock(() => secrets);
  const hidden = identitySecrets({ BROWZER_SMOKE_DIR: root }, factory);
  const restart = { BROWZER_SMOKE_DIR: root, BROWZER_TEST_IDENTITY_KEY: marker };
  expect(await identitySecrets(restart, factory).get()).toBe(marker);
  await hidden.set(marker);
  expect(await hidden.get()).toBe(marker);
  expect(factory).not.toHaveBeenCalled();
  expect(identitySecrets({}, factory)).toBe(secrets);
  expect(factory).toHaveBeenCalledTimes(1);
});

test("a locked store refuses sign-ins over RPC while ordinary sessions still open", async () => {
  const socketPath = join(root, "agent.sock"),
    controlToken = crypto.randomUUID();
  const stub = new Proxy({}, { get: (_, name) => name === "then" ? undefined : () => {} });
  const browser = {
    newContext: async () => stub,
    isConnected: () => true,
    once: () => {},
    close: async () => {},
  };
  const start = spyOn(Runtime, "start").mockImplementation(async (scheduler) =>
    Reflect.construct(Runtime, [browser, {}, scheduler]),
  );
  try {
    const service = await startService({
      socketPath,
      controlToken,
      secrets: { get: fail, set: fail },
    });
    try {
      const c = await connect({ name: "test", socketPath, controlToken });
      const identity = await c.identity_create({
        name: "test",
        colour: "blue",
        allowedAgents: [],
        allowedSites: ["https://shop.test"],
      });
      await expect(
        c.identity_open({ identityId: identity.id, url: "https://shop.test" }),
      ).rejects.toMatchObject({
        code: "permission_denied",
        message: expect.stringContaining("macOS Keychain"),
      });
      const session = await c.session_create();
      await c.session_close({ sessionId: session.id });
      await c.close();
    } finally {
      await service.close();
    }
  } finally {
    start.mockRestore();
  }
});
