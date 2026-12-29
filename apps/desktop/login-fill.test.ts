import { afterEach, expect, spyOn, test } from "bun:test";
import { DatabaseSync } from "node:sqlite";
import { type Binding, pendingLogins } from "./login";
import { openVault, type VaultCrypto } from "./vault";

const origin = "https://shop.example";
const shop: Binding = { windowId: 7, tabId: crypto.randomUUID(), origin, generation: 3 };
const otherTab = { ...shop, tabId: crypto.randomUUID() };
const ada = { username: "ada@example.test", password: "fake-canary-moon" };
const sam = { username: "sam@example.test", password: "fake-canary-sun" };
const mail = "https://mail.example";
const flip = (value: string | Buffer) => Buffer.from(Buffer.from(value).map((b) => b ^ 0xa5));
type Choice = { id: string; username: string };

function choice(accounts: Choice[], username: string) {
  const account = accounts.find((item) => item.username === username);
  if (!account) throw new Error("Missing account choice");
  return account.id;
}

let db: DatabaseSync | undefined;
afterEach(() => {
  db?.close();
  db = undefined;
});

async function fixture() {
  const { fillAccounts, fillLogin } = await import("./login");
  const state = { now: 1000, available: true };
  const decrypted: string[] = [];
  const encryption: VaultCrypto = {
    isAsyncEncryptionAvailable: async () => state.available,
    encryptStringAsync: async (text) => flip(text),
    async decryptStringAsync(bytes) {
      const result = flip(bytes).toString();
      decrypted.push(result);
      return { result, shouldReEncrypt: false };
    },
  };
  db = new DatabaseSync(":memory:");
  const vault = openVault(db, encryption, () => state.now);
  const first = await vault.save({ origin, ...ada });
  const second = await vault.save({ origin, ...sam });
  const third = await vault.save({
    origin: mail,
    username: ada.username,
    password: "fake-canary-mail",
  });
  decrypted.length = 0;
  const password = spyOn(vault, "password");
  const deps = { vault, pending: pendingLogins(() => state.now) } satisfies Parameters<
    typeof fillAccounts
  >[0];
  const put = spyOn(deps.pending, "put");
  async function list(binding = shop): Promise<Choice[]> {
    const accounts = await fillAccounts(deps, binding);
    expect(JSON.stringify(accounts)).not.toContain("fake-canary");
    for (const account of accounts) {
      expect(account).toStrictEqual({ id: expect.any(String), username: expect.any(String) });
      expect(account.id).toBeTruthy();
      for (const saved of [first, second, third]) expect(account.id).not.toContain(saved.id);
    }
    return accounts;
  }
  const select = (id: string, binding = shop, stillCurrent = () => true) =>
    fillLogin(deps, id, binding, stillCurrent);
  async function refused(id: string, binding = shop) {
    const reads = password.mock.calls.length;
    const count = decrypted.length;
    expect(await select(id, binding)).toStrictEqual({ error: "not_found" });
    expect(password).toHaveBeenCalledTimes(reads);
    expect(decrypted).toHaveLength(count);
  }
  return { list, select, refused, vault, first, second, password, decrypted, state, put, deps };
}

test("the account list exposes only usernames and opaque choices for the exact HTTPS origin", async () => {
  const { list, password, decrypted } = await fixture();
  const accounts = await list();
  expect(accounts.map((a) => a.username).sort()).toEqual([ada.username, sam.username]);
  expect(decrypted.sort()).toEqual([ada.username, sam.username]);
  for (const origin of [
    "https://shop.example:8443",
    "https://www.shop.example",
    "http://shop.example",
  ]) {
    expect(await list({ ...shop, origin })).toStrictEqual([]);
  }
  expect(password).not.toHaveBeenCalled();
});

test("a deliberate pick decrypts exactly that account and consumes the whole set", async () => {
  const { list, select, refused, second, password, decrypted } = await fixture();
  const accounts = await list();
  const id = choice(accounts, sam.username);
  decrypted.length = 0;
  expect(await select(id)).toStrictEqual(sam);
  expect(password.mock.calls).toEqual([[second.id]]);
  expect(decrypted).toEqual([sam.password]);
  await refused(id);
  await refused(choice(accounts, ada.username));
  expect(await select(choice(await list(), ada.username))).toStrictEqual(ada);
});

test("even a sole account requires a pick and uses its own site's password", async () => {
  const { list, select, password } = await fixture();
  const binding = { ...shop, origin: mail };
  const accounts = await list(binding);
  expect(accounts).toHaveLength(1);
  expect(password).not.toHaveBeenCalled();
  expect(await select(choice(accounts, ada.username), binding)).toStrictEqual({
    username: ada.username,
    password: "fake-canary-mail",
  });
});

test("two picks started together can release only one credential", async () => {
  const { list, select, password } = await fixture();
  const accounts = await list();
  const first = select(choice(accounts, ada.username));
  const second = select(choice(accounts, sam.username));
  expect(await Promise.all([first, second])).toStrictEqual([ada, { error: "not_found" }]);
  expect(password).toHaveBeenCalledTimes(1);
});

test("invented ids, vault ids and foreign bindings leave both tabs' choices usable", async () => {
  const { list, select, refused, first } = await fixture();
  const id = choice(await list(), ada.username);
  const other = choice(await list(otherTab), sam.username);
  await refused(crypto.randomUUID());
  await refused(first.id);
  await refused(other, shop);
  await refused(id, otherTab);
  await refused(id, { ...shop, generation: shop.generation + 1 });
  await refused(id, { ...shop, windowId: 8 });
  await refused(id, { ...shop, origin: mail });
  expect(await select(id)).toStrictEqual(ada);
  expect(await select(other, otherTab)).toStrictEqual(sam);
});

test("listing again gives fresh ids and invalidates every previous choice", async () => {
  const { list, select, refused } = await fixture();
  const old = await list();
  const current = await list();
  expect(new Set([...old, ...current].map((a) => a.id)).size).toBe(4);
  for (const { id } of old) await refused(id);
  expect(await select(choice(current, ada.username))).toStrictEqual(ada);
});

test("choices expire exactly 30 seconds after listing", async () => {
  const { list, select, refused, state } = await fixture();
  const id = choice(await list(), ada.username);
  const other = choice(await list(otherTab), sam.username);
  state.now += 29_999;
  expect(await select(id)).toStrictEqual(ada);
  state.now++;
  await refused(other, otherTab);
});

test("a tab change during decryption withholds the credential and consumes all choices", async () => {
  const { list, select, refused, decrypted, password, first } = await fixture();
  const accounts = await list();
  const id = choice(accounts, ada.username);
  const checks: boolean[] = [];
  const stillCurrent = () => {
    const active = !decrypted.includes(ada.password);
    checks.push(active);
    return active;
  };
  expect(await select(id, shop, stillCurrent)).toStrictEqual({ error: "stale" });
  expect(password.mock.calls).toEqual([[first.id]]);
  expect(checks.at(-1)).toBeFalse();
  await refused(id);
  await refused(choice(accounts, sam.username));
});

test("a deleted account cannot be filled even if the same username is saved again", async () => {
  const { list, select, vault, first } = await fixture();
  const id = choice(await list(), ada.username);
  await vault.remove(first.id);
  const replacement = { ...ada, password: "fake-canary-replaced" };
  await vault.save({ origin, ...replacement });
  expect(await select(id)).toStrictEqual({ error: "not_found" });
  expect(await select(choice(await list(), ada.username))).toStrictEqual(replacement);
});

test("a password edit on the same account is reflected at selection time", async () => {
  const { list, select, vault, first } = await fixture();
  const id = choice(await list(), ada.username);
  const password = "fake-canary-updated";
  await vault.update(first.id, password);
  expect(await select(id)).toStrictEqual({ username: ada.username, password });
});

test("unavailable encryption returns a fixed error and recovery requires a fresh list", async () => {
  const { list, select, refused, state } = await fixture();
  const id = choice(await list(), ada.username);
  state.available = false;
  expect(await select(id)).toStrictEqual({ error: "unavailable" });
  state.available = true;
  await refused(id);
  expect(await select(choice(await list(), ada.username))).toStrictEqual(ada);
});

test("empty lists store nothing and clear any previous choices for that tab", async () => {
  const { list, refused, put, vault, first, second } = await fixture();
  expect(await list({ ...shop, origin: "https://empty.example" })).toStrictEqual([]);
  expect(put).not.toHaveBeenCalled();
  await refused(crypto.randomUUID(), { ...shop, origin: "https://empty.example" });
  const id = choice(await list(), ada.username);
  await vault.remove(first.id);
  await vault.remove(second.id);
  put.mockClear();
  expect(await list()).toStrictEqual([]);
  expect(put).not.toHaveBeenCalled();
  await refused(id);
});

test("never-save leaves previously saved accounts available for explicit fill", async () => {
  const { vault, list, select } = await fixture();
  await vault.setNeverSave(origin, true);
  expect(await select(choice(await list(), sam.username))).toStrictEqual(sam);
  expect(await vault.neverSave(origin)).toBeTrue();
});

test("code choices require a key and expire with the binding", async () => {
  const { fillAccounts, fillLogin } = await import("./login");
  const { vault, first, state } = await fixture();
  const deps = { vault, pending: pendingLogins<import("./login").FillAccounts>(() => state.now) };
  const offer = () => fillAccounts(deps, shop, true);
  expect(await offer()).toEqual([]);
  await vault.setCode(first.id, { key: "Zm9vYmFy", algorithm: "SHA1", period: 30, digits: 6 });
  const pick = async () => choice(await offer(), ada.username);
  expect(await fillLogin(deps, await pick(), shop, () => false)).toEqual({ error: "stale" });
  const expired = await pick();
  state.now += 30000;
  expect(await fillLogin(deps, expired, shop, () => true)).toEqual({ error: "not_found" });
  expect(await fillLogin(deps, await pick(), shop, () => true)).toEqual({
    password: (await vault.code(first.id))?.code ?? "",
  });
});

for (const otp of [false, true]) {
  test(`Touch ID consumes a ${otp ? "code" : "password"} choice before prompting and checks again before reading`, async () => {
    const { fillAccounts, fillLogin } = await import("./login");
    const { deps, vault, first, password, state } = await fixture();
    await vault.setCode(first.id, { key: "Zm9vYmFy", algorithm: "SHA1", period: 30, digits: 6 });
    const code = spyOn(vault, "code");
    const pick = async () => choice(await fillAccounts(deps, shop, otp), ada.username);
    let current = true;
    let prompts = 0;
    const select = (id: string, auth: () => Promise<boolean>, enabled = true) =>
      fillLogin(deps, id, shop, () => current, { enabled, auth });
    for (const result of ["declined", "cancelled", "expired", "navigated"]) {
      const id = await pick();
      const attempt = select(id, async () => {
        prompts++;
        if (result === "cancelled") throw new Error("cancel");
        if (result === "expired") state.now += 30_000;
        if (result === "navigated") current = false;
        return result !== "declined";
      });
      expect(await select(id, async () => true)).toEqual({ error: "not_found" });
      expect(await attempt).toEqual({ error: "stale" });
      expect(password).not.toHaveBeenCalled();
      expect(code).not.toHaveBeenCalled();
      current = true;
    }
    expect(prompts).toBe(4);
    const expected = otp ? { password: (await vault.code(first.id))?.code ?? "" } : ada;
    const approve = async () => {
      prompts++;
      return true;
    };
    expect(await select(await pick(), approve)).toEqual(expected);
    expect(prompts).toBe(5);
    expect(await select(await pick(), approve, false)).toEqual(expected);
    expect(prompts).toBe(5);
  });
}
