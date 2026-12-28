import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { importPasswords, parsePasswordCsv } from "./password-csv";
import { Store } from "./store";
import { openVault, type VaultCrypto } from "./vault";

let dir: string;
let store: Store;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "pool-vault-"));
});
afterEach(() => store.db.close());
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const origin = "https://shop.example";
const page = "https://SHOP.example:443/login?next=cart#top";
const login = { origin, username: "emi-user", password: "correct-horse" };
const other = { ...login, username: "sam-user", password: "blue-moon" };
const unavailable = { code: "unavailable" };
const invalid = { code: "invalid_origin" };
const refused = [
  "http://shop.example",
  "ftp://shop.example",
  "https://a:b@shop.example",
  "bad url",
];

// Reversible test bytes, deliberately different from the input.
const flip = (value: string | Buffer) => Buffer.from(Buffer.from(value).map((b) => b ^ 0xa5));

function fixture() {
  const path = join(dir, crypto.randomUUID());
  store = new Store(path);
  const state = { available: true, now: 1000, broken: new Set<string>() };
  function check(text: string) {
    if (state.broken.has(text))
      throw Object.assign(new Error(login.password), { username: login.username });
  }
  const encryption: VaultCrypto = {
    isAsyncEncryptionAvailable: async () => state.available,
    async encryptStringAsync(text) {
      check(text);
      return flip(text);
    },
    async decryptStringAsync(bytes) {
      const result = flip(bytes).toString();
      check(result);
      return { result, shouldReEncrypt: false };
    },
  };
  const open = () => openVault(store.db, encryption, () => state.now);
  const rows = () => store.db.prepare("SELECT * FROM passwords ORDER BY id").all();
  return { vault: open(), open, path, state, rows };
}

test("vault persists metadata and reads a password only by id", async () => {
  const { vault, path, open } = fixture();
  const { id, status } = await vault.save(login);
  expect(status).toBe("saved");
  expect(id).toBeTruthy();
  store.db.close();
  store = new Store(path);
  const reopened = open();
  expect(await reopened.list()).toEqual([
    { id, origin, username: login.username, createdAt: 1000, modifiedAt: 1000 },
  ]);
  expect(await reopened.password(id)).toBe(login.password);
});

test("vault canonicalizes HTTPS URLs and matches only the exact page origin", async () => {
  const { vault } = fixture();
  const { id } = await vault.save({ ...login, origin: page });
  const port = await vault.save({ ...login, origin: `${origin}:8443/account` });
  expect(port.id).not.toBe(id);
  expect(await vault.list(page)).toEqual([expect.objectContaining({ id, origin })]);
  expect(await vault.list(`${origin}:8443`)).toEqual([
    expect.objectContaining({ id: port.id, origin: `${origin}:8443` }),
  ]);
  for (const url of [
    "http://shop.example",
    "https://other.example",
    "https://id.shop.example",
    "https://example",
    `${origin}:8444`,
  ])
    expect(await vault.list(url)).toEqual([]);
});

test("vault refuses insecure, credentialed and invalid addresses", async () => {
  const { vault } = fixture();
  for (const origin of refused)
    await expect(vault.save({ ...login, origin })).rejects.toMatchObject(invalid);
  expect(await vault.list()).toEqual([]);
});

test("vault writes only the encrypted username and password bytes to SQLite", async () => {
  const { vault, path, rows } = fixture();
  await vault.save(login);
  const [row] = rows();
  for (const key of ["username", "password"] as const) {
    expect(row?.[key]).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(row?.[key] as Uint8Array)).toEqual(flip(login[key]));
    expect(readFileSync(path).includes(login[key])).toBe(false);
  }
});

test("vault refuses secret reads and all writes while encryption is unavailable", async () => {
  const { vault, state, rows } = fixture();
  const { id } = await vault.save(login);
  const blocked = "https://bank.example";
  await vault.setNeverSave(blocked, true);
  const before = rows();
  state.available = false;
  await expect(vault.list()).rejects.toMatchObject(unavailable);
  await expect(vault.list(origin)).rejects.toMatchObject(unavailable);
  await expect(vault.password(id)).rejects.toMatchObject(unavailable);
  await expect(vault.save(other)).rejects.toMatchObject(unavailable);
  await expect(vault.update(id, other.password)).rejects.toMatchObject(unavailable);
  await expect(vault.remove(id)).rejects.toMatchObject(unavailable);
  await expect(vault.setNeverSave(origin, true)).rejects.toMatchObject(unavailable);
  await expect(vault.setNeverSave(blocked, false)).rejects.toMatchObject(unavailable);
  expect(rows()).toEqual(before);
  state.available = true;
  expect(await vault.neverSave(origin)).toBe(false);
  expect(await vault.neverSave(blocked)).toBe(true);
  expect(await vault.password(id)).toBe(login.password);
});

test("vault preserves an undecryptable row and keeps other logins usable", async () => {
  const { vault, state, rows } = fixture();
  const bad = await vault.save(login);
  const good = await vault.save(other);
  const before = rows();
  state.broken.add(login.password).add(login.username);
  await expect(vault.password(bad.id)).rejects.toMatchObject({ code: "undecryptable" });
  expect(await vault.list()).toContainEqual(
    expect.objectContaining({ id: good.id, username: other.username }),
  );
  expect(await vault.password(good.id)).toBe(other.password);
  expect(rows()).toEqual(before);
  state.broken.clear();
  expect(await vault.password(bad.id)).toBe(login.password);
});

test("vault preserves duplicates until explicit update and deletes only the selected id", async () => {
  const { vault, state } = fixture();
  const { id } = await vault.save(login);
  const second = await vault.save(other);
  state.now = 2000;
  expect(await vault.save({ ...login, origin: page, password: "new-pass" })).toEqual({
    id,
    status: "exists",
  });
  expect(await vault.password(id)).toBe(login.password);
  state.now = 3000;
  await vault.update(id, "new-pass");
  expect(await vault.password(id)).toBe("new-pass");
  await vault.remove(second.id);
  expect(await vault.password(second.id)).toBeUndefined();
  expect(await vault.list()).toEqual([
    { id, origin, username: login.username, createdAt: 1000, modifiedAt: 3000 },
  ]);
});

test("never-save uses the same canonical origins and can be cleared", async () => {
  const { vault } = fixture();
  for (const url of refused)
    await expect(vault.setNeverSave(url, true)).rejects.toMatchObject(invalid);
  await vault.setNeverSave(page, true);
  expect(await vault.neverSave(origin)).toBe(true);
  expect(await vault.neverSave(`${origin}:8443`)).toBe(false);
  await vault.setNeverSave(origin, false);
  expect(await vault.neverSave(page)).toBe(false);
});

test("vault errors omit secrets even when the provider echoes them", async () => {
  const { vault, state, rows } = fixture();
  const { id } = await vault.save(login);
  const before = rows();
  state.broken.add(login.password);
  for (const attempt of [
    () => vault.save({ ...login, origin: "https://emi-user:correct-horse@shop.example" }),
    () => vault.save({ ...login, origin: "https://book.example" }),
    () => vault.update(id, login.password),
    () => vault.password(id),
  ]) {
    const error = await attempt().catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    const details = inspect(error, { depth: null, showHidden: true, customInspect: false });
    expect(details).not.toContain(login.username);
    expect(details).not.toContain(login.password);
  }
  expect(rows()).toEqual(before);
});

const csv = `url,username,password
${page},emi-user,changed
${origin},sam-user,blue-moon
${origin},no-password,
http://shop.example,skipped,plain-http`;

test("import uses vault save, counts every outcome and leaves existing passwords alone", async () => {
  const { vault } = fixture();
  const { id } = await vault.save(login);
  const save = spyOn(vault, "save");
  expect(await importPasswords(vault, parsePasswordCsv(csv))).toEqual({
    imported: 1,
    duplicates: 1,
    skipped: 2,
  });
  expect(save).toHaveBeenCalledTimes(2);
  expect(await vault.password(id)).toBe(login.password);
  const added = (await vault.list()).find((e) => e.username === other.username);
  if (!added) throw Error("Missing imported login");
  expect(await vault.password(added.id)).toBe(other.password);
});

test("import refuses to write any row without encryption", async () => {
  const { vault, rows, state } = fixture();
  state.available = false;
  await expect(importPasswords(vault, parsePasswordCsv(csv))).rejects.toMatchObject(unavailable);
  expect(rows()).toEqual([]);
});
