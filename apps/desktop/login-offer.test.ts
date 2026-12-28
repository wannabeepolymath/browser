import { afterEach, expect, spyOn, test } from "bun:test";
import { DatabaseSync } from "node:sqlite";
import { openVault, type VaultCrypto } from "./vault";

const origin = "https://shop.example";
const binding = { windowId: 7, tabId: crypto.randomUUID(), origin, generation: 3 };
const login = { username: "ada@example.test", password: "fake-canary-new" };
const previous = { origin, username: login.username, password: "fake-canary-old" };
const sensitive = new Error(`${login.username} ${login.password}`);
const ok = { ok: true } as const;
const missing = { error: "not_found" } as const;
const flip = (value: string | Buffer) => Buffer.from(Buffer.from(value).map((b) => b ^ 0xa5));
let db: DatabaseSync | undefined;
afterEach(() => {
  db?.close();
  db = undefined;
});

async function fixture() {
  const { offerLogin, answerLogin, pendingLogins } = await import("./login");
  const state = { now: 1000, available: true, fail: false, auth: true as boolean | "throw" };
  const calls: string[] = [];
  const reasons: string[] = [];
  const encryption: VaultCrypto = {
    isAsyncEncryptionAvailable: async () => state.available,
    async encryptStringAsync(text) {
      if (state.fail) throw sensitive;
      return flip(text);
    },
    async decryptStringAsync(bytes) {
      return { result: flip(bytes).toString(), shouldReEncrypt: false };
    },
  };
  db = new DatabaseSync(":memory:");
  const vault = openVault(db, encryption, () => state.now);
  const deps = {
    vault: new Proxy(vault, {
      get(target, key) {
        return (...args: unknown[]) => {
          calls.push(String(key));
          return Reflect.apply(Reflect.get(target, key), target, args);
        };
      },
    }),
    pending: pendingLogins(() => state.now),
    async auth(reason: string) {
      calls.push("auth");
      reasons.push(reason);
      if (state.auth === "throw") throw sensitive;
      await Promise.resolve();
      if (state.auth) calls.push("approved");
      return state.auth;
    },
  } satisfies Parameters<typeof offerLogin>[0];
  const put = spyOn(deps.pending, "put");
  async function submit(input: unknown, current = binding) {
    const reply = await offerLogin(deps, current, input);
    expect(JSON.stringify(reply ?? null)).not.toContain("fake-canary");
    return reply;
  }
  async function offer(op: "save" | "update", input = login) {
    const reply = await submit(input);
    if (!reply) throw new Error("Missing login offer");
    expect(reply).toStrictEqual({ id: expect.any(String), origin, username: input.username, op });
    expect(reply.id).toBeTruthy();
    return reply.id;
  }
  async function answer(
    id: string,
    choice: "save" | "update" | "dismiss" | "never",
    current = binding,
  ) {
    calls.length = 0;
    const reply = await answerLogin(deps, id, current, choice);
    expect(JSON.stringify(reply)).not.toMatch(/fake-canary|ada@example\.test/);
    if ("error" in reply && reply.error === "not_found") expect(calls).toEqual([]);
    return reply;
  }
  return { vault, state, calls, reasons, put, submit, offer, answer };
}

test("Save offers expose only metadata and save exactly the new account once", async () => {
  const { vault, offer, answer, calls, reasons, put } = await fixture();
  const id = await offer("save");
  expect(put).toHaveBeenCalledTimes(1);
  expect(await vault.list()).toEqual([]);
  expect(await answer(id, "save")).toStrictEqual(ok);
  expect(calls).toContain("save");
  expect(reasons).toEqual([]);
  const entries = await vault.list();
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ origin, username: login.username });
  expect(await vault.password(entries[0]?.id ?? "")).toBe(login.password);
  expect(await answer(id, "save")).toStrictEqual(missing);
});

test("an identical login is silent and a different username gets a Save offer", async () => {
  const { vault, submit, put, offer } = await fixture();
  await vault.save({ origin, ...login });
  expect(await submit(login)).toBeUndefined();
  expect(put).not.toHaveBeenCalled();
  await offer("save", { ...login, username: "sam@example.test" });
  expect(await vault.list()).toHaveLength(1);
});

test("Update checks the owner once before changing only the matching account", async () => {
  const { vault, offer, answer, calls, reasons } = await fixture();
  const other = await vault.save({ ...previous, origin: "https://id.shop.example" });
  const account = await vault.save(previous);
  const id = await offer("update");
  expect(id).not.toBe(account.id);
  expect(await vault.password(account.id)).toBe(previous.password);
  expect(reasons).toEqual([]);
  expect(await answer(id, "update")).toStrictEqual(ok);
  expect(reasons).toHaveLength(1);
  expect(reasons[0]).toMatch(/\S/);
  expect(calls.slice(0, 2)).toEqual(["auth", "approved"]);
  expect(calls).toContain("update");
  expect(await vault.password(account.id)).toBe(login.password);
  expect(await vault.password(other.id)).toBe(previous.password);
});

test("refused and throwing owner checks consume Update offers without writing", async () => {
  const { vault, state, offer, answer, calls } = await fixture();
  const account = await vault.save(previous);
  for (const refusal of [false, "throw"] as const) {
    state.auth = refusal;
    const id = await offer("update");
    expect(await answer(id, "update")).toStrictEqual({ error: "auth_required" });
    expect(calls).toEqual(["auth"]);
    expect(await vault.password(account.id)).toBe(previous.password);
    expect(await answer(id, "update")).toStrictEqual(missing);
  }
});

test("Never consumes the offer and suppresses future offers for the site", async () => {
  const { offer, answer, submit, vault, reasons, put } = await fixture();
  const id = await offer("save");
  expect(await answer(id, "never")).toStrictEqual(ok);
  expect(await vault.neverSave(origin)).toBeTrue();
  expect(await submit(login)).toBeUndefined();
  expect(put).toHaveBeenCalledTimes(1);
  expect(await answer(id, "save")).toStrictEqual(missing);
  expect(await vault.list()).toEqual([]);
  expect(reasons).toEqual([]);
});

test("Dismiss discards only this offer and leaves future saving enabled", async () => {
  const { offer, answer, vault, reasons } = await fixture();
  const id = await offer("save");
  expect(await answer(id, "dismiss")).toStrictEqual(ok);
  expect(await answer(id, "save")).toStrictEqual(missing);
  expect(await vault.list()).toEqual([]);
  expect(await vault.neverSave(origin)).toBeFalse();
  expect(await offer("save")).not.toBe(id);
  expect(reasons).toEqual([]);
});

test("only nonempty strings within the inclusive username and password limits qualify", async () => {
  const { submit, put, offer, vault } = await fixture();
  const max = { username: "a".repeat(256), password: login.password.padEnd(1024, "p") };
  for (const input of [
    null,
    { ...login, username: "" },
    { ...login, password: "" },
    { ...login, username: 42 },
    { ...login, password: 42 },
    { ...login, username: `${max.username}b` },
    { ...login, password: `${max.password}q` },
  ]) {
    expect(await submit(input)).toBeUndefined();
  }
  expect(put).not.toHaveBeenCalled();
  await offer("save", { username: "a", password: "x" });
  await offer("save", max);
  expect(await vault.list()).toEqual([]);
});

test("foreign tabs, stale generations and invented ids leave the real offer usable", async () => {
  const { offer, answer } = await fixture();
  const id = await offer("save");
  const foreign = { ...binding, tabId: crypto.randomUUID() };
  const stale = { ...binding, generation: 2 };
  expect(await answer(id, "save", foreign)).toStrictEqual(missing);
  expect(await answer(id, "save", stale)).toStrictEqual(missing);
  expect(await answer(crypto.randomUUID(), "save")).toStrictEqual(missing);
  expect(await answer(id, "save")).toStrictEqual(ok);
});

test("a newer submission in the same tab replaces only the previous offer", async () => {
  const { offer, answer, vault } = await fixture();
  const first = await offer("save");
  const second = await offer("save", { ...login, username: "sam@example.test" });
  expect(await answer(first, "save")).toStrictEqual(missing);
  expect(await answer(second, "save")).toStrictEqual(ok);
  expect((await vault.list()).map((entry) => entry.username)).toEqual(["sam@example.test"]);
});

test("an offer expires at 30 seconds but remains usable a millisecond before", async () => {
  const { offer, answer, state, vault } = await fixture();
  const expired = await offer("save");
  state.now += 30_000;
  expect(await answer(expired, "save")).toStrictEqual(missing);
  expect(await vault.list()).toEqual([]);
  const fresh = await offer("save");
  state.now += 29_999;
  expect(await answer(fresh, "save")).toStrictEqual(ok);
});

for (const change of ["deleted", "changed"] as const) {
  test(`Update refuses a login ${change} elsewhere after the offer`, async () => {
    const { vault, offer, answer, calls } = await fixture();
    const account = await vault.save(previous);
    const id = await offer("update");
    // Two writes can have the same modifiedAt. Only the password changes here.
    if (change === "deleted") await vault.remove(account.id);
    else await vault.update(account.id, "fake-canary-elsewhere");
    expect(await answer(id, "update")).toStrictEqual({ error: "conflict" });
    expect(calls).not.toContain("update");
    expect(calls).not.toContain("save");
    expect(await vault.password(account.id)).toBe(
      change === "deleted" ? undefined : "fake-canary-elsewhere",
    );
  });
}

test("Save succeeds without duplicating a login saved elsewhere after the offer", async () => {
  const { vault, offer, answer } = await fixture();
  const id = await offer("save");
  const account = await vault.save({ origin, ...login });
  expect(await answer(id, "save")).toStrictEqual(ok);
  expect(await vault.list()).toHaveLength(1);
  expect(await vault.password(account.id)).toBe(login.password);
});

for (const same of [true, false]) {
  test(`two windows answer Save for the same new account with ${same ? "matching" : "different"} passwords`, async () => {
    const { offer, submit, answer, state, vault, reasons } = await fixture();
    const other = { ...binding, windowId: 8, tabId: crypto.randomUUID() };
    const password = same ? login.password : previous.password;
    const first = await offer("save");
    const second = await submit({ username: login.username, password }, other);
    if (second?.op !== "save") throw new Error("Missing second Save offer");
    expect(await answer(second.id, "save", other)).toStrictEqual(ok);
    const saved = await vault.list();
    expect(saved).toHaveLength(1);
    state.now++;
    const reply = await answer(first, "save");
    expect(await vault.list()).toStrictEqual(saved);
    expect(await vault.password(saved[0]?.id ?? "")).toBe(password);
    expect(reasons).toEqual([]);
    expect(reply).toStrictEqual(same ? ok : { error: "conflict" });
  });
}

test("unavailable crypto suppresses offers and a later encryption failure returns a fixed error", async () => {
  const { state, vault, submit, offer, answer, put } = await fixture();
  state.available = false;
  expect(await submit(login)).toBeUndefined();
  expect(put).not.toHaveBeenCalled();
  state.available = true;
  const id = await offer("save");
  state.fail = true;
  expect(await answer(id, "save")).toStrictEqual({ error: "unavailable" });
  expect(await vault.list()).toEqual([]);
});
